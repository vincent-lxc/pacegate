import { spawn } from "node:child_process";
import type { Turn } from "./report.ts";

export async function runCodex(input: {
  cwd: string;
  prompt: string;
  model: string;
  effort?: string;
  readOnly: boolean;
  sessionId?: string;
  role: string;
  signal: AbortSignal;
}): Promise<{ turn: Turn; sessionId?: string }> {
  const started = performance.now();
  const args = ["--sandbox", input.readOnly ? "read-only" : "workspace-write",
    "--ask-for-approval", "never", "exec"];
  if (input.sessionId) args.push("resume", input.sessionId);
  args.push("--json", "--model", input.model);
  if (input.effort) args.push("-c", `model_reasoning_effort=${JSON.stringify(input.effort)}`);
  args.push("-");
  const child = spawn("codex", args, { cwd: input.cwd, signal: input.signal, stdio: ["pipe", "pipe", "pipe"] });
  let sessionId = input.sessionId;
  let reply = "";
  let stderr = "";
  let usage: Turn["usage"];
  let pending = "";
  let completed = false;
  const consume = (line: string) => {
    try {
      const event = JSON.parse(line);
      if (event.type === "thread.started" && typeof event.thread_id === "string") sessionId = event.thread_id;
      if (event.type === "item.completed" && event.item?.type === "agent_message" && typeof event.item.text === "string") {
        reply += (reply ? "\n\n" : "") + event.item.text;
      }
      if (event.type === "turn.completed") {
        usage = event.usage;
        completed = true;
      }
      if (event.type === "turn.failed" && typeof event.error?.message === "string") stderr += event.error.message;
    } catch {
      // Ignore non-event output.
    }
  };
  child.stdout.setEncoding("utf8").on("data", (chunk: string) => {
    const lines = (pending + chunk).split("\n");
    pending = lines.pop()!;
    lines.forEach(consume);
  });
  child.stderr.setEncoding("utf8").on("data", (chunk: string) => { stderr = (stderr + chunk).slice(-8000); });
  child.stdin.on("error", () => { /* A failed child may close stdin early. */ });
  const code = await new Promise<number | null>((resolve, reject) => {
    child.once("error", reject);
    child.once("close", resolve);
    child.stdin.end(input.prompt);
  });
  consume(pending);
  const ok = code === 0 && completed;
  return {
    sessionId,
    turn: {
      role: input.role, model: input.model, effort: input.effort, elapsedMs: performance.now() - started,
      ok, reply: ok ? reply : [reply, stderr || `Codex exited with status ${code}`].filter(Boolean).join("\n"),
      usage,
    },
  };
}
