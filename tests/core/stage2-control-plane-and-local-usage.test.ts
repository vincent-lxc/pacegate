import type { IncomingMessage, ServerResponse } from "node:http";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  createPaceGateHost,
  createSessionLifecycle,
  PACEGATE_LIFECYCLE_EXT_ROUTES,
  PACEGATE_LIFECYCLE_READ_EXT_ROUTES,
  SESSION_LIFECYCLE_LOCAL_USAGE_PATH,
} from "../../packages/core/index.ts";
import { SessionLifecycleStore } from "../../packages/core/state-store.ts";
import type { HarnessHostAdapter, InstanceLocalUsageSnapshot, ManagedRoutingStateView } from "../../packages/shared/index.ts";

const createdDirs: string[] = [];

function makeTempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "pacegate-stage2-"));
  createdDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (createdDirs.length > 0) {
    rmSync(createdDirs.pop()!, { recursive: true, force: true });
  }
});

async function invokeRoute(
  lifecycle: ReturnType<typeof createSessionLifecycle>,
  method: string,
  pathWithQuery: string,
  auth: unknown = { allow: true },
) {
  const url = new URL(`http://127.0.0.1${pathWithQuery}`);
  let outStatus = 0;
  let outBody: unknown = null;
  const handled = await lifecycle.handleRoute({
    req: {} as IncomingMessage,
    res: {} as ServerResponse,
    path: url.pathname,
    url,
    method,
    auth,
    json: (_res, status, payload) => {
      outStatus = status;
      outBody = payload;
      return true;
    },
    pass: Symbol("pass"),
  });
  return { handled, status: outStatus, body: outBody as Record<string, unknown> };
}

describe("Stage 2 control plane: bot overrides, clearOverride, local-usage & eval sanitization", () => {
  it("supports tri-state bot overrides, clearOverride, Mobile invariants on /toggle & SSE, and managedRouting views", async () => {
    const dir = makeTempDir();
    const store = new SessionLifecycleStore(dir);
    expect(store.getBotOverride("bot-1")).toBeUndefined();
    expect(store.isBotEnabled("bot-1")).toBe(true);
    expect(store.setBotEnabled("bot-1", true)).toBe(true);
    expect(store.getBotOverride("bot-1")).toBe(true);
    expect(store.getBotOverrides()).toEqual({ "bot-1": true });
    expect(store.clearBotOverride("bot-1")).toBe(true);
    expect(store.getBotOverride("bot-1")).toBeUndefined();
    expect(store.getBotOverrides()).toEqual({});

    let nextBody: unknown = null;
    let groupManaged = true;
    let groupStrategy: "balanced" | "quality" | "speed" = "quality";
    const events: Array<{
      type: string;
      threadId: string;
      botId?: string;
      botEnabled?: boolean;
      botOverride?: boolean | null;
      managedRouting?: ManagedRoutingStateView;
    }> = [];

    const resolveView = (_botId: string, override: boolean | undefined): ManagedRoutingStateView => {
      if (override === false) {
        return {
          managed: false,
          strategy: "balanced",
          source: "off",
          overridden: groupManaged,
          groupManaged,
          groupStrategy,
        };
      }
      if (override === true) {
        return {
          managed: true,
          strategy: groupStrategy,
          source: "bot",
          overridden: !groupManaged,
          groupManaged,
          groupStrategy,
        };
      }
      return {
        managed: groupManaged,
        strategy: groupManaged ? groupStrategy : "balanced",
        source: groupManaged ? "department" : "off",
        overridden: false,
        groupManaged,
        groupStrategy,
      };
    };

    let lcRef: ReturnType<typeof createSessionLifecycle>;
    lcRef = createSessionLifecycle({
      dataDir: makeTempDir(),
      appVersion: () => "0.4.0",
      controlPlaneUrl: () => null,
      gatewayBaseUrl: () => null,
      userToken: () => null,
      getRecentExchanges: () => [],
      getThreadMeta: () => ({ driverKind: "codex", model: "model-balanced", place: "cloud", contextPct: 10 }),
      getManagedRoutingConfig: (botId) => resolveView(botId, lcRef.store.getBotOverride(botId)),
      hasWorkspaceDiff: () => false,
      startFresh: () => null,
      spawnEphemeralWorker: async () => null,
      sendToWorker: async () => false,
      deleteWorkerTask: () => {},
      appendMainNotice: () => {},
      scheduleWarmCompact: () => {},
      interruptWorker: async () => {},
      replayWithPriorContext: async () => {},
      broadcastLifecycle: (ev) => {
        events.push(ev);
      },
      botIdForMainThread: () => "bot-dept",
      readBody: async () => nextBody,
      mayChat: () => true,
      isOwnerOrAdmin: () => true,
    });

    // 1. Inherited department ON state
    const initial = await invokeRoute(lcRef, "GET", "/api/ext/session-lifecycle/state?botId=bot-dept&threadId=t-1");
    expect(initial.status).toBe(200);
    expect(initial.body).toMatchObject({
      botId: "bot-dept",
      botEnabled: true,
      botOverride: null,
      managedRouting: {
        managed: true,
        strategy: "quality",
        source: "department",
        overridden: false,
        groupManaged: true,
        groupStrategy: "quality",
      },
    });

    // 2. Explicit bot opt-out overrides department ON and skips clarifying
    lcRef.store.setPhase("t-1", "clarifying");
    nextBody = { botId: "bot-dept", threadId: "t-1", enabled: false };
    const optOut = await invokeRoute(lcRef, "POST", "/api/ext/session-lifecycle/toggle?botId=bot-dept&threadId=t-1");
    expect(optOut.status).toBe(200);
    expect(optOut.body).toMatchObject({
      botId: "bot-dept",
      botEnabled: false,
      botOverride: false,
      managedRouting: { managed: false, source: "off", overridden: true },
    });
    expect(lcRef.store.getThread("t-1").phase).toBe("direct");
    expect(events.at(-1)).toMatchObject({
      type: "lifecycle.bot_toggle",
      botId: "bot-dept",
      botEnabled: false,
      botOverride: false,
    });

    // 3. clearOverride without enabled flag restores inheritance and ALWAYS returns non-empty botId + boolean botEnabled
    nextBody = { botId: "bot-dept", threadId: "t-1", clearOverride: true };
    const cleared = await invokeRoute(lcRef, "POST", "/api/ext/session-lifecycle/toggle?botId=bot-dept&threadId=t-1");
    expect(cleared.status).toBe(200);
    expect(cleared.body).toMatchObject({
      botId: "bot-dept",
      botEnabled: true,
      botOverride: null,
      managedRouting: { managed: true, strategy: "quality", source: "department", overridden: false },
    });
    expect(events.at(-1)).toMatchObject({
      type: "lifecycle.bot_toggle",
      botId: "bot-dept",
      botEnabled: true,
      botOverride: null,
    });

    // 4. Department OFF makes inherited botEnabled false while preserving non-null boolean invariant
    groupManaged = false;
    nextBody = { botId: "bot-dept", threadId: "t-1", clearOverride: true };
    const clearedWhenDeptOff = await invokeRoute(lcRef, "POST", "/api/ext/session-lifecycle/toggle?botId=bot-dept&threadId=t-1");
    expect(clearedWhenDeptOff.status).toBe(200);
    expect(clearedWhenDeptOff.body).toMatchObject({
      botId: "bot-dept",
      botEnabled: false,
      botOverride: null,
      managedRouting: { managed: false, source: "off", overridden: false },
    });

    // 5. clearOverride without botId/threadId is rejected with 400
    nextBody = { clearOverride: true };
    expect((await invokeRoute(lcRef, "POST", "/api/ext/session-lifecycle/toggle")).status).toBe(400);
  });

  it("exposes local-usage read route, validates auth & instanceId hygiene, and ignores extra query params", async () => {
    expect(PACEGATE_LIFECYCLE_READ_EXT_ROUTES).toContain("/api/ext/session-lifecycle/state");
    expect(PACEGATE_LIFECYCLE_READ_EXT_ROUTES).toContain(SESSION_LIFECYCLE_LOCAL_USAGE_PATH);
    expect(PACEGATE_LIFECYCLE_EXT_ROUTES).toContain(SESSION_LIFECYCLE_LOCAL_USAGE_PATH);

    const now = 1_800_000_000_000;
    const snapshots: InstanceLocalUsageSnapshot[] = [
      {
        instanceId: "inst-alpha",
        collectedAt: now,
        windows: {
          fiveHour: {
            turnCount: 4,
            inputTokens: 1_200,
            outputTokens: 300,
            cachedInputTokens: 100,
            rateLimitHits: 1,
            lastCallAt: now - 10_000,
          },
          twentyFourHour: {
            turnCount: 9,
            inputTokens: 4_000,
            outputTokens: 900,
            cachedInputTokens: 300,
            rateLimitHits: 1,
            lastCallAt: now - 10_000,
          },
        },
        cooldown: {
          active: true,
          status: "cooling_down",
          limitedAt: now - 10_000,
          retryAfterAt: now + 60_000,
          remainingMs: 60_000,
          confidence: "provider_header",
          consecutiveHits: 1,
        },
      },
      {
        instanceId: "user@example.com",
        collectedAt: now,
        windows: {
          fiveHour: {
            turnCount: 1,
            inputTokens: null,
            outputTokens: null,
            cachedInputTokens: null,
            rateLimitHits: 0,
            lastCallAt: now,
          },
          twentyFourHour: {
            turnCount: 1,
            inputTokens: null,
            outputTokens: null,
            cachedInputTokens: null,
            rateLimitHits: 0,
            lastCallAt: now,
          },
        },
        cooldown: {
          active: false,
          status: "ok",
          limitedAt: null,
          retryAfterAt: null,
          remainingMs: null,
          confidence: "unknown",
          consecutiveHits: 0,
        },
      },
      {
        instanceId: "prv_secret_inst",
        collectedAt: now,
        windows: {
          fiveHour: {
            turnCount: 1,
            inputTokens: null,
            outputTokens: null,
            cachedInputTokens: null,
            rateLimitHits: 0,
            lastCallAt: now,
          },
          twentyFourHour: {
            turnCount: 1,
            inputTokens: null,
            outputTokens: null,
            cachedInputTokens: null,
            rateLimitHits: 0,
            lastCallAt: now,
          },
        },
        cooldown: {
          active: false,
          status: "ok",
          limitedAt: null,
          retryAfterAt: null,
          remainingMs: null,
          confidence: "unknown",
          consecutiveHits: 0,
        },
      },
    ];

    const adapter: HarnessHostAdapter = {
      getAuthContext: () => ({
        gatewayBaseUrl: null,
        controlPlaneUrl: null,
        userToken: null,
        appVersion: "0.4.0",
      }),
      getThreadContext: () => ({ driverKind: "codex", model: "model-balanced", place: "local", contextPct: 10 }),
      getRecentExchanges: () => [],
      getManagedRoutingConfig: () => ({
        managed: true,
        strategy: "balanced",
        source: "department",
        overridden: false,
      }),
      getLocalUsageSnapshots: () => snapshots,
      forbiddenEvalIdPrefixes: ["prv_"],
      hasWorkspaceDiff: () => false,
      startFresh: () => null,
      spawnIsolatedWorker: async () => null,
      sendToWorker: async () => false,
      deleteWorkerTask: () => {},
      interruptWorker: async () => {},
      scheduleWarmCompact: () => {},
      appendMainNotice: () => {},
      broadcastLifecycle: () => {},
    };

    const host = createPaceGateHost({
      dataDir: makeTempDir(),
      adapter,
      botIdForMainThread: () => "bot-1",
      runTurn: async () => ({ id: "m1", at: 1, role: "bot", kind: "text", text: "ok" }),
      readBody: async () => ({}),
      json: (res, status, body) => {
        (res as unknown as { status: number; body: unknown }).status = status;
        (res as unknown as { status: number; body: unknown }).body = body;
      },
      pass: Symbol("pass"),
      mayChat: (auth, botId) => (auth as { deny?: string })?.deny !== botId,
      isOwnerOrAdmin: () => true,
    });

    // 1. Unauthenticated caller receives 403
    const unauthRes = {} as ServerResponse & { status?: number; body?: unknown };
    await host.routeHandler({
      req: {} as IncomingMessage,
      res: unauthRes,
      path: SESSION_LIFECYCLE_LOCAL_USAGE_PATH,
      url: new URL(`http://127.0.0.1${SESSION_LIFECYCLE_LOCAL_USAGE_PATH}`),
      method: "GET",
      auth: null,
    });
    expect(unauthRes.status).toBe(403);

    // 2. Ignores extra `place` query param, filters unsafe instanceIds, and supports optional `instanceId`
    const okRes = {} as ServerResponse & { status?: number; body?: { instances: InstanceLocalUsageSnapshot[] } };
    await host.routeHandler({
      req: {} as IncomingMessage,
      res: okRes,
      path: SESSION_LIFECYCLE_LOCAL_USAGE_PATH,
      url: new URL(`http://127.0.0.1${SESSION_LIFECYCLE_LOCAL_USAGE_PATH}?place=vps-1&instanceId=inst-alpha`),
      method: "GET",
      auth: { userId: "u1" },
    });
    expect(okRes.status).toBe(200);
    expect(okRes.body?.instances).toHaveLength(1);
    expect(okRes.body?.instances[0]?.instanceId).toBe("inst-alpha");

    // 3. Unfiltered response still strips email/forbidden instanceIds
    const allRes = {} as ServerResponse & { status?: number; body?: { instances: InstanceLocalUsageSnapshot[] } };
    await host.routeHandler({
      req: {} as IncomingMessage,
      res: allRes,
      path: SESSION_LIFECYCLE_LOCAL_USAGE_PATH,
      url: new URL(`http://127.0.0.1${SESSION_LIFECYCLE_LOCAL_USAGE_PATH}`),
      method: "GET",
      auth: { userId: "u1" },
    });
    expect(allRes.status).toBe(200);
    expect(allRes.body?.instances.map((i) => i.instanceId)).toEqual(["inst-alpha"]);

    // 4. Legacy host without getLocalUsageSnapshots returns empty list cleanly
    const legacy = createSessionLifecycle({
      dataDir: makeTempDir(),
      appVersion: () => "0.1.0",
      controlPlaneUrl: () => null,
      gatewayBaseUrl: () => null,
      userToken: () => null,
      getRecentExchanges: () => [],
      getThreadMeta: () => ({ driverKind: "codex", model: "model-balanced", place: "local", contextPct: 0 }),
      hasWorkspaceDiff: () => false,
      startFresh: () => null,
      spawnEphemeralWorker: async () => null,
      sendToWorker: async () => false,
      deleteWorkerTask: () => {},
      appendMainNotice: () => {},
      scheduleWarmCompact: () => {},
      interruptWorker: async () => {},
      replayWithPriorContext: async () => {},
      broadcastLifecycle: () => {},
      botIdForMainThread: () => "bot-1",
      readBody: async () => ({}),
      mayChat: () => true,
      isOwnerOrAdmin: () => true,
    });
    const legacyRes = await invokeRoute(legacy, "GET", SESSION_LIFECYCLE_LOCAL_USAGE_PATH);
    expect(legacyRes.status).toBe(200);
    expect(legacyRes.body.instances).toEqual([]);
  });

  it("sanitizes client-fallback feature-eval channelLabel, reason, and nested :: routeKey segments", async () => {
    let nextBody: unknown = null;
    const lc = createSessionLifecycle({
      dataDir: makeTempDir(),
      appVersion: () => "0.4.0",
      controlPlaneUrl: () => null,
      gatewayBaseUrl: () => null,
      userToken: () => null,
      getRecentExchanges: () => [],
      forbiddenEvalIdPrefixes: ["cust_"],
      getThreadMeta: () => ({ driverKind: "codex", model: "model-balanced", place: "local", contextPct: 12 }),
      hasWorkspaceDiff: () => false,
      startFresh: () => null,
      spawnEphemeralWorker: async () => null,
      sendToWorker: async () => false,
      deleteWorkerTask: () => {},
      appendMainNotice: () => {},
      scheduleWarmCompact: () => {},
      interruptWorker: async () => {},
      replayWithPriorContext: async () => {},
      broadcastLifecycle: () => {},
      botIdForMainThread: () => "bot-1",
      readBody: async () => nextBody,
      mayChat: () => true,
      isOwnerOrAdmin: () => true,
    });

    nextBody = {
      featureKey: "session-lifecycle",
      releaseVersion: "0.4.0",
      targetKind: "message",
      botId: "bot-1",
      threadId: "th-1",
      contextMode: "metadata_only",
      rating: "bad",
      quickTags: [],
      userComment: "",
      previewOnly: true,
      messageId: "msg-client-only",
      decisionId: "cust_top_secret",
      execution: {
        model: "model-balanced",
        channelLabel: "PoolA (cust_12345 · tok_short)",
        routeKey: "inst-a::cust_nested_secret",
        decisionId: "cust_exec_secret",
        reason: "routed via sk_short_leak and cust_reason_99",
      },
    };
    const res = await invokeRoute(lc, "POST", "/api/ext/feature-eval/feedback?threadId=th-1");
    expect(res.status).toBe(200);
    const preview = res.body.preview as {
      meta: {
        decisionId?: string;
        execution?: {
          channelLabel?: string;
          routeKey?: string;
          decisionId?: string;
          reason?: string;
        };
      };
    };
    expect(preview.meta.decisionId).toBeUndefined();
    expect(preview.meta.execution?.routeKey).toBeUndefined();
    expect(preview.meta.execution?.decisionId).toBeUndefined();
    expect(preview.meta.execution?.channelLabel).toBe("PoolA");
    expect(preview.meta.execution?.reason).not.toContain("sk_short_leak");
    expect(preview.meta.execution?.reason).not.toContain("cust_reason_99");
  });
});
