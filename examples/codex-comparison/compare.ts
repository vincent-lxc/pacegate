import { execFileSync, spawn } from "node:child_process";
import { chmodSync, mkdtempSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { z } from "zod";
import { SessionLifecycleEngine, SessionLifecycleJudgeClient, SessionLifecycleStore } from "../../packages/core/index.ts";
import type { TurnExecutionPolicy } from "../../packages/shared/index.ts";
import { runCodex } from "./codex.ts";
import { renderReport, type Result } from "./report.ts";

const configSchema = z.object({
  title: z.string().min(1),
  model: z.string().min(1),
  effort: z.enum(["low", "medium", "high", "xhigh"]).optional(),
  workerModels: z.array(z.string().min(1)).default([]),
  turns: z.array(z.string().min(1)).min(1),
  check: z.tuple([z.string().min(1)], z.string()),
  repository: z.string().min(1).optional(),
  reverse: z.boolean().default(false),
});

type Config = z.infer<typeof configSchema>;
type Job = { id: string; text: string; policy?: TurnExecutionPolicy; readOnly?: boolean; role: string };
const git = (cwd: string, ...args: string[]) => execFileSync("git", args, {
  cwd, encoding: "utf8", maxBuffer: 32 * 1024 * 1024,
});
const diff = (cwd: string) => {
  git(cwd, "add", "-N", "--", ".");
  return git(cwd, "diff", "--no-ext-diff", "--no-textconv", "HEAD", "--");
};
function init(cwd: string) {
  git(cwd, "init", "--quiet");
  git(cwd, "add", "--force", "--", ".");
  git(cwd, "-c", "user.name=PaceGate", "-c", "user.email=pacegate@example.invalid",
    "-c", "commit.gpgsign=false", "-c", "core.hooksPath=/dev/null", "commit", "--quiet", "--allow-empty", "-m", "Comparison baseline");
}

async function acceptance(cwd: string, [command, ...args]: Config["check"], signal: AbortSignal) {
  const child = spawn(command, args, { cwd, signal, stdio: ["ignore", "pipe", "pipe"] });
  let output = "";
  for (const stream of [child.stdout, child.stderr]) {
    stream.setEncoding("utf8").on("data", (chunk: string) => { output = (output + chunk).slice(-16000); });
  }
  const code = await new Promise<number | null>((resolve, reject) => {
    child.once("error", reject);
    child.once("close", resolve);
  });
  return { passed: code === 0, text: `Exit status: ${code}\n${output}` };
}

async function compareGroup(name: string, cwd: string, dataDir: string, config: Config, signal: AbortSignal) {
  const started = performance.now();
  const result: Result = { name, status: "Incomplete", elapsedMs: 0, turns: [], events: [], diff: "", check: "Not run" };
  const sessions = new Map<string, string>();
  const exchanges = new Map<string, Array<{ role: "user" | "assistant"; text: string }>>();
  const jobs: Job[] = [];
  const botId = "comparison";
  const store = new SessionLifecycleStore(dataDir);
  store.updateToggles({ enabled: true, clarify: true, isolatedExec: true, verify: true, autoRoute: true, autoFresh: true });
  let sequence = 0;
  const engine = new SessionLifecycleEngine({
    store,
    judge: new SessionLifecycleJudgeClient({
      gatewayBaseUrl: () => null,
      gatewayToken: () => null,
      localDecide: async ({ phase, state }) => {
        const confirmed = /confirm(?:ed)? the plan|go ahead/i.test(String(state.currentMessage ?? ""));
        const planning = /\bplan\b|\bclarif/i.test(String(state.currentMessage ?? ""));
        return { ok: true, provider: "local", model: "comparison-rules", answers: {
          intentClarity: { choice: planning && !confirmed ? "ambiguous_needs_plan" : "clear_actionable", pTop: 0.93 },
          topicShift: { p: 0 },
          planConfirmed: { p: confirmed && phase === "clarifying" ? 0.99 : 0 },
          needsIsolatedExec: { p: confirmed ? 0.95 : 0 },
          taskDifficulty: { choice: planning || confirmed ? "complex" : "standard", pTop: 0.9 },
          verificationTier: { choice: "checkpoint", pTop: 0.95 },
        } };
      },
    }),
    getRecentExchanges: (id) => exchanges.get(id) ?? [],
    getContextUsagePct: () => ({ pct: null }),
    getWorkspaceDir: () => cwd,
    getThreadRuntime: () => ({
      driverKind: "codex", instanceId: "openai", model: config.model, place: "local", contextPct: null,
      offeredEffortLevels: ["low", "medium", "high", "xhigh"],
      catalogModels: [...new Set([config.model, ...config.workerModels])].map((id) => ({
        id, provider: "openai", effortLevels: ["low", "medium", "high", "xhigh"],
      })),
    }),
    hasWorkspaceDiff: () => Boolean(diff(cwd)),
    startFresh: () => ({ id: `fresh-${++sequence}` }),
    spawnEphemeralWorker: async ({ brief, policy, onWorkerCreated }) => {
      const workerThreadId = `worker-${++sequence}`;
      onWorkerCreated?.(workerThreadId);
      jobs.push({ id: workerThreadId, text: brief, policy, role: "Worker" });
      return { workerThreadId };
    },
    sendToWorker: async ({ workerThreadId, text, policy }) => {
      jobs.push({ id: workerThreadId, text, policy, role: "Worker follow-up" });
      return true;
    },
    runIndependentAudit: async ({ prompt, timeoutMs }) => {
      const { turn } = await runCodex({ cwd, prompt, model: config.model, readOnly: true, role: "Audit",
        signal: AbortSignal.any([signal, AbortSignal.timeout(timeoutMs)]) });
      result.turns.push(turn);
      return turn.ok ? { text: turn.reply, provider: "openai", model: turn.model } : null;
    },
    deleteWorkerTask: (_bot, id) => { sessions.delete(id); },
    appendMainNotice: (_bot, _id, message) => { result.events.push(message); },
    scheduleWarmCompact: () => {},
    interruptWorker: async () => {},
    replayWithPriorContext: async () => {},
    broadcastState: (_id, snapshot) => {
      const event = `Phase: ${snapshot.phase}; verification: ${snapshot.isolatedTask?.verificationReport?.verdict ?? "—"}`;
      if (result.events.at(-1) !== event) result.events.push(event);
    },
  });

  async function execute(job: Job, paced: boolean) {
    const { sessionId, turn } = await runCodex({
      cwd, prompt: [job.policy?.volatileInstruction, job.text].filter(Boolean).join("\n\n"),
      model: job.policy?.modelOverride?.model ?? config.model, effort: job.policy?.effortOverride ?? config.effort,
      readOnly: job.readOnly ?? false, sessionId: sessions.get(job.id), role: job.role, signal,
    });
    result.turns.push(turn);
    if (sessionId) sessions.set(job.id, sessionId);
    if (!paced) return;
    const history = exchanges.get(job.id) ?? [];
    history.push({ role: "user", text: job.text }, { role: "assistant", text: turn.reply });
    exchanges.set(job.id, history);
    await engine.afterTurn({ botId, threadId: job.id, ok: turn.ok, stopped: false, replyText: turn.reply });
  }

  try {
    const threadId = "main";
    const paced = name === "PaceGate + Codex";
    for (const text of config.turns) {
      signal.throwIfAborted();
      if (!paced) {
        await execute({ id: threadId, text, role: "Direct" }, false);
      } else {
        const outcome = await engine.beforeUserTurn({ botId, threadId, text });
        if (outcome.autoFreshDividerId) sessions.delete(threadId);
        if (outcome.kind === "proceed") {
          await execute({ id: threadId, text, policy: outcome.policy,
            readOnly: outcome.planReadOnly, role: outcome.planReadOnly ? "Read-only planning" : "Main" }, true);
        }
        while (jobs.length) await execute(jobs.shift()!, true);
      }
      if (result.turns.at(-1)?.ok === false) break;
    }
    result.diff = diff(cwd);
    const check = await acceptance(cwd, config.check, signal);
    result.check = check.text;
    result.status = result.turns.some((turn) => !turn.ok) ? "Agent call failed"
      : check.passed ? "Acceptance passed" : "Acceptance failed";
  } catch (error) {
    result.status = signal.aborted ? "Cancelled" : "Run failed";
    result.events.push(error instanceof Error ? error.message : String(error));
  } finally {
    result.elapsedMs = performance.now() - started;
  }
  return result;
}

const fixture = {
  small: { title: "Fix Celsius conversion", turns: ["Fix the Celsius to Fahrenheit conversion in temperature.mjs."], expected: "32" },
  planning: { title: "Clarify and add a display mode", turns: [
    "Plan a temperature display feature. Ask what output format I need before editing.",
    "I confirm the plan. Go ahead and make temperature.mjs print exactly 32 °F for zero Celsius.",
  ], expected: "32 °F" },
};

async function main() {
  const [source, model] = process.argv.slice(2);
  if (!source || process.argv.includes("--help")) {
    console.log("Usage: pnpm compare <config.json> | pnpm compare <small|planning> <model>");
    return;
  }
  const demo = source === "small" || source === "planning" ? fixture[source] : undefined;
  const config = configSchema.parse(demo ? {
    ...demo, model, check: [process.execPath, "-e",
      `const {execFileSync}=require("node:child_process"); if(execFileSync(process.execPath,["temperature.mjs"],{encoding:"utf8"}).trim()!==${JSON.stringify(demo.expected)})process.exit(1);`],
  } : JSON.parse(readFileSync(source, "utf8")));
  if (!demo && !config.repository) throw new Error("A custom comparison requires a Git repository.");
  const version = execFileSync("codex", ["--version"], { encoding: "utf8" }).trim();
  const root = mkdtempSync(path.join(tmpdir(), "pacegate-comparison-"));
  chmodSync(root, 0o700);
  const repository = config.repository && path.resolve(config.repository);
  const revision = repository ? git(repository, "rev-parse", "HEAD").trim() : "Built-in fixture";
  const archive = path.join(root, "baseline.tar");
  if (repository) git(repository, "archive", "--format=tar", "-o", archive, revision);
  const controller = new AbortController();
  process.once("SIGINT", () => controller.abort());
  process.once("SIGTERM", () => controller.abort());
  const groups = [{ name: "Direct Codex", dir: "direct" }, { name: "PaceGate + Codex", dir: "pacegate" }];
  if (config.reverse) groups.reverse();
  for (const { dir } of groups) {
    const cwd = path.join(root, dir);
    mkdirSync(cwd);
    if (repository) execFileSync("tar", ["-xf", archive, "-C", cwd]);
    else writeFileSync(path.join(cwd, "temperature.mjs"), "const fahrenheit = c => c * 9 / 5;\nconsole.log(fahrenheit(0));\n");
    init(cwd);
  }
  const results: Result[] = [];
  console.log(`${version} · requested model ${config.model} · source ${repository ?? "built-in fixture"} (${revision})\nOutput: ${root}`);
  for (const { name, dir } of groups) {
    console.log(`Running ${name}…`);
    results.push(await compareGroup(name, path.join(root, dir), path.join(root, "state"), config, controller.signal));
  }
  const report = path.join(root, "report.html");
  const metadata = `${version} · ${revision} · Execution order: ${results.map((result) => result.name).join(" → ")}. Model labels are CLI requests.`;
  writeFileSync(report, renderReport(config.title, metadata, results));
  writeFileSync(path.join(root, "report.json"), JSON.stringify({ config, metadata, results }, null, 2));
  console.log(report);
  process.exitCode = controller.signal.aborted ? 130 : results.every((result) => result.status === "Acceptance passed") ? 0 : 1;
}

main().catch((error: unknown) => {
  console.error(error instanceof Error ? error.message : String(error));
  process.exitCode = 1;
});
