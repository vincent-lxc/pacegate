import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { SessionLifecycleJudgeClient } from "../../packages/core/judge-client.ts";
import { SessionLifecycleEngine } from "../../packages/core/lifecycle-engine.ts";
import { SessionLifecycleStore } from "../../packages/core/state-store.ts";

const tempDirs: string[] = [];

afterEach(() => {
  for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

describe("SessionLifecycleEngine verification workspace resolution", () => {
  it("resolves L1 verification cwd from workerThreadId before mainThreadId so worker artifacts pass", async () => {
    const root = mkdtempSync(join(tmpdir(), "lifecycle-cwd-"));
    tempDirs.push(root);
    const dataDir = join(root, "data");
    const mainDir = join(root, "main-workspace");
    const workerDir = join(root, "worker-workspace");
    mkdirSync(mainDir, { recursive: true });
    mkdirSync(workerDir, { recursive: true });
    writeFileSync(join(workerDir, "result.txt"), "verified worker deliverable\n");

    const store = new SessionLifecycleStore(dataDir);
    store.patchThread("th-main", {
      phase: "awaiting_fix",
      isolatedTask: {
        mainThreadId: "th-main",
        workerThreadId: "th-worker",
        brief: "Create result.txt",
        status: "awaiting_fix",
        recentSteps: [],
        verificationTier: "checkpoint",
        summary: "Created `result.txt` cleanly.",
        updatedAt: Date.now(),
      },
    });

    const seenLookups: string[] = [];
    const judge = new SessionLifecycleJudgeClient({
      gatewayBaseUrl: () => null,
      gatewayToken: () => null,
    });
    const engine = new SessionLifecycleEngine({
      store,
      judge,
      getRecentExchanges: () => [],
      getContextUsagePct: () => ({ pct: 10 }),
      hasWorkspaceDiff: () => false,
      getWorkspaceDir: (_botId, threadId) => {
        seenLookups.push(threadId);
        return threadId === "th-worker" ? workerDir : mainDir;
      },
      startFresh: () => null,
      spawnEphemeralWorker: async () => null,
      sendToWorker: async () => false,
      deleteWorkerTask: () => {},
      appendMainNotice: () => {},
      scheduleWarmCompact: () => {},
      interruptWorker: async () => {},
      replayWithPriorContext: async () => {},
      broadcastState: () => {},
    });

    const next = await engine.reverifyIsolated("bot-1", "th-main");
    expect(seenLookups[0]).toBe("th-worker");
    expect(next.isolatedTask?.verificationReport?.verdict).toBe("pass");
  });
});
