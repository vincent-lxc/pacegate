import { afterEach, describe, expect, it, vi } from "vitest";
import {
  createPaceHelmHost,
  createSessionLifecycle,
  type WorkerResolvedRoute,
} from "../../packages/core/index.ts";
import type { HarnessHostAdapter, ThreadLifecycleSnapshot, TurnExecutionPolicy } from "../../packages/shared/contracts.ts";
import { createBaseLifecycleDeps, createTempDirTracker } from "./lifecycle-test-helpers.ts";

const dirs = createTempDirTracker("pacehelm-worker-route-");

afterEach(() => {
  dirs.cleanup();
  vi.restoreAllMocks();
});

function mockConfirmIsolatedJudge(lifecycle: ReturnType<typeof createSessionLifecycle>): void {
  vi.spyOn(lifecycle.judge, "decidePreTurn").mockResolvedValue({
    layer: "layer1a_edge",
    provider: "test-judge",
    model: "test-flash",
    latencyMs: 5,
    intentClarity: "clear_actionable",
    clarityP: 0.95,
    topicShiftP: 0.05,
    planConfirmedP: 0.95,
    needsIsolatedExecP: 0.95,
    taskDifficulty: "complex",
    taskDifficultyP: 0.9,
    executionKind: "workspace_build",
    verificationTier: "checkpoint",
    clarifyAction: "confirm_and_execute",
    clarifyContinueP: 0.02,
    circuitBroken: false,
  });
}

describe("Worker resolvedRoute passthrough (single-broadcast isolated card registration)", () => {
  it("writes resolvedRoute fields via onWorkerCreated in a single lifecycle.state broadcast", async () => {
    const broadcasts: ThreadLifecycleSnapshot[] = [];
    const resolvedPolicy: TurnExecutionPolicy = {
      planReadOnly: false,
      modelOverride: {
        model: "model-alpha",
        tier: "flagship",
        reason: "balanced:complex:m#1:single_channel_fast_path:score=0.912",
        instanceId: "inst-alpha",
        routeKey: "inst-alpha::model-alpha",
        decisionId: "dec-worker-1",
      },
      variantOverride: "high",
    };
    const resolvedRoute: WorkerResolvedRoute = {
      routeModel: "model-alpha",
      routeInstanceId: "inst-alpha",
      routeTier: "flagship",
      routeVariant: "high",
      policy: resolvedPolicy,
    };

    const lc = createSessionLifecycle(
      createBaseLifecycleDeps(dirs.makeTempDir(), {
        getThreadMeta: () => ({
          driverKind: "driver-a",
          model: "model-main",
          place: "local",
          contextPct: 10,
          instanceId: "inst-main",
        }),
        getThreadRuntime: () => ({
          driverKind: "driver-a",
          instanceId: "inst-main",
          model: "model-main",
          place: "local",
          contextPct: 10,
          offeredEffortLevels: ["low", "medium", "high"],
        }),
        broadcastLifecycle: (ev) => {
          if (ev.type === "lifecycle.state" && ev.snapshot) {
            broadcasts.push(ev.snapshot);
          }
        },
        spawnEphemeralWorker: async ({ onWorkerCreated }) => {
          onWorkerCreated?.("worker-1", resolvedRoute);
          return { workerThreadId: "worker-1", resolvedRoute };
        },
      }),
    );

    try {
      mockConfirmIsolatedJudge(lc);
      lc.store.patchThread("main-1", { phase: "clarifying", clarifyingRounds: 2, turnsSinceFreshOrCompact: 2 });

      const outcome = await lc.beforeUserTurn({
        botId: "bot-1",
        threadId: "main-1",
        text: "Proceed with the implementation",
      });

      expect(outcome.kind).toBe("handled_by_worker");
      expect(outcome.workerThreadId).toBe("worker-1");
      expect(outcome.policy).toEqual(resolvedPolicy);
      expect(broadcasts).toHaveLength(1);
      expect(broadcasts[0]?.isolatedTask).toMatchObject({
        workerThreadId: "worker-1",
        routeModel: "model-alpha",
        routeInstanceId: "inst-alpha",
        routeTier: "flagship",
        routeEffort: "high",
        routeVariant: "high",
      });
      expect(lc.store.getThread("main-1").lastTurnPolicy).toEqual(resolvedPolicy);
    } finally {
      lc.close();
    }
  });

  it("applies resolvedRoute from spawnEphemeralWorker return value when onWorkerCreated is not invoked and clears stripped effort", async () => {
    const broadcasts: ThreadLifecycleSnapshot[] = [];
    const lc = createSessionLifecycle(
      createBaseLifecycleDeps(dirs.makeTempDir(), {
        getThreadRuntime: () => ({
          driverKind: "driver-a",
          instanceId: "inst-main",
          model: "model-main",
          place: "local",
          contextPct: 10,
          offeredEffortLevels: ["low", "medium", "high"],
        }),
        broadcastLifecycle: (ev) => {
          if (ev.type === "lifecycle.state" && ev.snapshot) {
            broadcasts.push(ev.snapshot);
          }
        },
        spawnEphemeralWorker: async () => ({
          workerThreadId: "worker-return-only",
          resolvedRoute: {
            routeModel: "model-no-effort",
            routeInstanceId: "inst-beta",
            routeTier: "balanced",
            routeEffort: undefined,
            routeVariant: undefined,
          },
        }),
      }),
    );

    try {
      mockConfirmIsolatedJudge(lc);
      lc.store.patchThread("main-2", { phase: "clarifying", clarifyingRounds: 2, turnsSinceFreshOrCompact: 2 });

      const outcome = await lc.beforeUserTurn({
        botId: "bot-1",
        threadId: "main-2",
        text: "Confirm and build",
      });

      expect(outcome.kind).toBe("handled_by_worker");
      expect(broadcasts).toHaveLength(1);
      const card = broadcasts[0]?.isolatedTask;
      expect(card).toMatchObject({
        workerThreadId: "worker-return-only",
        routeModel: "model-no-effort",
        routeInstanceId: "inst-beta",
        routeTier: "balanced",
      });
      expect(card?.routeEffort).toBeUndefined();
      expect(card?.routeVariant).toBeUndefined();
    } finally {
      lc.close();
    }
  });

  it("stays backward compatible when resolvedRoute is omitted and forwards resolvedRoute through createPaceHelmHost", async () => {
    const broadcasts: ThreadLifecycleSnapshot[] = [];
    const adapter: HarnessHostAdapter = {
      getAuthContext: () => ({ gatewayBaseUrl: null, controlPlaneUrl: null, userToken: null }),
      getThreadContext: () => ({
        driverKind: "driver-a",
        instanceId: "inst-main",
        model: "model-main",
        place: "local",
        contextPct: 10,
      }),
      getRecentExchanges: () => [],
      hasWorkspaceDiff: () => false,
      startFresh: () => null,
      spawnIsolatedWorker: async ({ mainThreadId, onWorkerCreated }) => {
        if (mainThreadId === "main-adapter") {
          const resolved: WorkerResolvedRoute = {
            routeModel: "model-via-adapter",
            routeInstanceId: "inst-gamma",
            routeTier: "balanced",
            routeEffort: "medium",
          };
          onWorkerCreated?.("worker-adapter", resolved);
          return { workerThreadId: "worker-adapter", resolvedRoute: resolved };
        }
        onWorkerCreated?.("worker-legacy");
        return { workerThreadId: "worker-legacy" };
      },
      sendToWorker: async () => true,
      deleteWorkerTask: () => {},
      interruptWorker: async () => {},
      scheduleWarmCompact: () => {},
      appendMainNotice: () => {},
      broadcastLifecycle: (ev) => {
        if (ev.type === "lifecycle.state" && ev.snapshot) broadcasts.push(ev.snapshot);
      },
    };

    const host = createPaceHelmHost({
      dataDir: dirs.makeTempDir(),
      adapter,
      botIdForMainThread: () => "bot-1",
      runTurn: async () => ({ id: "m-1", at: Date.now(), role: "assistant", kind: "text", text: "ok" }),
      readBody: async () => ({}),
      json: () => {},
      pass: Symbol("pass"),
      mayChat: () => true,
      isOwnerOrAdmin: () => true,
    });

    try {
      mockConfirmIsolatedJudge(host.lifecycle);
      host.lifecycle.store.patchThread("main-adapter", { phase: "clarifying", clarifyingRounds: 2, turnsSinceFreshOrCompact: 2 });
      const resAdapter = await host.lifecycle.beforeUserTurn({
        botId: "bot-1",
        threadId: "main-adapter",
        text: "Confirm and execute",
      });
      expect(resAdapter.kind).toBe("handled_by_worker");
      expect(host.lifecycle.store.getThread("main-adapter").isolatedTask).toMatchObject({
        workerThreadId: "worker-adapter",
        routeModel: "model-via-adapter",
        routeInstanceId: "inst-gamma",
        routeTier: "balanced",
        routeEffort: "medium",
      });

      host.lifecycle.store.patchThread("main-legacy", { phase: "clarifying", clarifyingRounds: 2, turnsSinceFreshOrCompact: 2 });
      const resLegacy = await host.lifecycle.beforeUserTurn({
        botId: "bot-1",
        threadId: "main-legacy",
        text: "Confirm and execute",
      });
      expect(resLegacy.kind).toBe("handled_by_worker");
      expect(host.lifecycle.store.getThread("main-legacy").isolatedTask).toMatchObject({
        workerThreadId: "worker-legacy",
        routeModel: "model-main",
        routeInstanceId: "inst-main",
      });
      expect(broadcasts).toHaveLength(2);
    } finally {
      host.lifecycle.close();
    }
  });
});
