import type { IncomingMessage, ServerResponse } from "node:http";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { SessionLifecycleJudgeClient } from "../../packages/core/judge-client.ts";
import {
  DEFAULT_LAYER0_RULES,
  evaluateLayer0PreTurn,
  evaluateStructuredLayer0,
  resolveVerificationTier,
} from "../../packages/core/layer0-signals.ts";
import { SessionLifecycleEngine } from "../../packages/core/lifecycle-engine.ts";
import type { BriefExchange } from "../../packages/core/readonly-policy.ts";
import { createSessionLifecycle } from "../../packages/core/session-lifecycle.ts";
import { SessionLifecycleStore } from "../../packages/core/state-store.ts";
import {
  StructuredLayer0RuleSetSchema,
  type HarnessPolicyBundle,
  type SignalProvider,
  type StructuredLayer0RuleSet,
  type TaskSignals,
} from "../../packages/shared/contracts.ts";
import { DEFAULT_HARNESS_POLICY } from "../../packages/shared/default-policy.ts";

const tempDirs: string[] = [];

function makeTempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "pacehelm-wave-a-"));
  tempDirs.push(dir);
  return dir;
}

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });
}

afterEach(() => {
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

describe("Wave A: SignalProvider & StructuredLayer0RuleSet decoupling", () => {
  it("keeps open-source default Layer 0 domain-agnostic and supports host-injected structured rules without regex", () => {
    expect(evaluateLayer0PreTurn("/plan design API", "direct")?.intentClarity).toBe("ambiguous_needs_plan");
    expect(evaluateLayer0PreTurn("/grill-me design API", "direct")).toBeNull();
    expect(evaluateLayer0PreTurn("/btw quick check", "direct")).toBeNull();
    expect(evaluateLayer0PreTurn("/learn summary", "direct")).toBeNull();
    expect(DEFAULT_LAYER0_RULES.planPrefixes).toEqual(["/plan"]);
    expect(DEFAULT_LAYER0_RULES.fullSignoffKeywords).not.toContain("390px");

    const customRules: StructuredLayer0RuleSet = {
      version: "host-l0-v1",
      planPrefixes: ["/plan", "/grill-me"],
      directPassthroughPrefixes: ["/compact", "/btw"],
      fullSignoffKeywords: ["390px", "release-signoff"],
      customRules: [
        {
          id: "status-ping",
          phases: ["direct"],
          match: { exactPhrases: ["status ping"], keywords: ["daily standup note"] },
          decision: {
            intentClarity: "clear_small",
            clarityP: 0.99,
            topicShiftP: 0,
            planConfirmedP: 0,
            needsIsolatedExecP: 0,
            taskDifficulty: "trivial",
            taskDifficultyP: 0.99,
            executionKind: "interactive_or_coordination",
            verificationTier: "none",
          },
        },
      ],
    };

    expect(StructuredLayer0RuleSetSchema.safeParse(customRules).success).toBe(true);
    expect(evaluateLayer0PreTurn("/grill-me design API", "direct", customRules)?.intentClarity).toBe(
      "ambiguous_needs_plan",
    );
    expect(evaluateLayer0PreTurn("/btw quick check", "clarifying", customRules)?.clarifyAction).toBe("exit_to_direct");
    expect(evaluateStructuredLayer0("status ping!", "direct", customRules)?.executionKind).toBe(
      "interactive_or_coordination",
    );
    expect(evaluateStructuredLayer0("status ping!", "clarifying", customRules)).toBeNull();
    expect(evaluateStructuredLayer0("Share daily standup note", "direct", customRules)?.taskDifficulty).toBe("trivial");

    expect(
      resolveVerificationTier({
        verifyEnabled: true,
        message: "Audit mobile 390px layout",
        taskDifficulty: "complex",
      }),
    ).toBe("checkpoint");

    expect(
      resolveVerificationTier({
        verifyEnabled: true,
        message: "Audit mobile 390px layout",
        taskDifficulty: "complex",
        layer0Rules: customRules,
      }),
    ).toBe("full_signoff");
  });

  it("enforces Zod bounds on StructuredLayer0RuleSetSchema while remaining forward-compatible", () => {
    const validWithExtra = StructuredLayer0RuleSetSchema.safeParse({
      version: "v2",
      planPrefixes: ["/plan"],
      futureHostField: true,
    });
    expect(validWithExtra.success).toBe(true);

    const tooLongTerm = StructuredLayer0RuleSetSchema.safeParse({
      keywords: [],
      fullSignoffKeywords: ["x".repeat(65)],
    });
    expect(tooLongTerm.success).toBe(false);

    const tooManyTerms = StructuredLayer0RuleSetSchema.safeParse({
      shortAckExactPhrases: Array.from({ length: 65 }, (_, i) => `ack-${i}`),
    });
    expect(tooManyTerms.success).toBe(false);
  });

  it("supports SignalProvider pre-turn resolution, custom Edge questions, post-turn override, and policy update callback", async () => {
    const customSignals: TaskSignals = {
      layer: "layer1a_edge",
      provider: "custom-host",
      model: "fast-classifier-v1",
      latencyMs: 12,
      intentClarity: "clear_actionable",
      clarityP: 0.94,
      topicShiftP: 0.05,
      planConfirmedP: 0,
      needsIsolatedExecP: 0.1,
      taskDifficulty: "standard",
      taskDifficultyP: 0.9,
      executionKind: "interactive_or_coordination",
      verificationTier: "none",
      circuitBroken: false,
    };
    const seenBodies: Array<Record<string, unknown>> = [];
    const updatedPolicies: HarnessPolicyBundle[] = [];

    const fetchSpy = vi.fn<typeof fetch>(async (url, init) => {
      const u = String(url);
      if (u.endsWith("/harness/capabilities")) {
        return jsonResponse({ available: true, provider: "edge", model: "edge-decider" });
      }
      if (u.endsWith("/harness/policy")) {
        return jsonResponse({
          ok: true,
          policy: {
            ...DEFAULT_HARNESS_POLICY,
            version: "remote-v2",
            layer0Rules: {
              version: "remote-l0-v2",
              planPrefixes: ["/plan", "/architect"],
            },
          },
        });
      }
      seenBodies.push(JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>);
      return jsonResponse({
        provider: "edge",
        model: "edge-decider",
        answers: {
          intentClarity: { choice: "clear_actionable", probabilities: { clear_actionable: 0.91 } },
          topicShift: { noul: 0.02 },
          needsIsolatedExec: { noul: 0.1 },
          executionKind: { choice: "research_or_audit", probabilities: { research_or_audit: 0.88 } },
        },
      });
    });

    let useCustomResolver = true;
    const provider: SignalProvider = {
      resolvePreTurnSignals: async () => (useCustomResolver ? customSignals : null),
      buildPreTurnQuestions: (phase) => ({
        intentClarity: {
          type: "choice",
          instructions: `HOST_CUSTOM_PROMPT_${phase}`,
          criteria: { clear_small: "s", clear_actionable: "a", ambiguous_needs_plan: "p" },
        },
      }),
      resolvePostTurnPhaseCompleted: async () => ({ phaseCompletedP: 0.93, layer: "layer1a_edge" }),
    };

    const judge = new SessionLifecycleJudgeClient({
      gatewayBaseUrl: () => "https://edge.example.com/v1",
      gatewayToken: () => "tok-abc",
      signalProvider: provider,
      onPolicyUpdated: (bundle) => updatedPolicies.push(bundle),
      fetchImpl: fetchSpy,
    });

    await judge.refreshCapabilities(true);
    await new Promise((r) => setTimeout(r, 10));
    expect(updatedPolicies.length).toBe(1);
    expect(updatedPolicies[0]?.layer0Rules?.planPrefixes).toContain("/architect");

    // Layer 0 from fetched remote policy intercepts /architect in 0ms.
    const l0Hit = await judge.decidePreTurn({
      botId: "b1",
      threadId: "t1",
      message: "/architect new module",
      phase: "direct",
      clarifyingRounds: 0,
      turnsSinceFreshOrCompact: 0,
      contextUsagePct: 5,
      hasWorkspaceDiff: false,
      hasIsolatedExecutionActive: false,
      recentExchanges: [],
    });
    expect(l0Hit.layer).toBe("layer0");
    expect(l0Hit.intentClarity).toBe("ambiguous_needs_plan");

    // SignalProvider.resolvePreTurnSignals short-circuits Edge.
    const provided = await judge.decidePreTurn({
      botId: "b1",
      threadId: "t1",
      message: "Discuss Q3 launch channels",
      phase: "direct",
      clarifyingRounds: 0,
      turnsSinceFreshOrCompact: 0,
      contextUsagePct: 5,
      hasWorkspaceDiff: false,
      hasIsolatedExecutionActive: false,
      recentExchanges: [],
    });
    expect(provided.provider).toBe("custom-host");
    expect(seenBodies).toHaveLength(0);

    // Returning null falls back to Edge using SignalProvider.buildPreTurnQuestions.
    useCustomResolver = false;
    const edgeRes = await judge.decidePreTurn({
      botId: "b1",
      threadId: "t1",
      message: "Compare database options",
      phase: "direct",
      clarifyingRounds: 0,
      turnsSinceFreshOrCompact: 0,
      contextUsagePct: 5,
      hasWorkspaceDiff: false,
      hasIsolatedExecutionActive: false,
      recentExchanges: [],
    });
    expect(edgeRes.layer).toBe("layer1a_edge");
    expect(seenBodies).toHaveLength(1);
    expect((seenBodies[0]?.questions as { intentClarity?: { instructions?: string } })?.intentClarity?.instructions).toBe(
      "HOST_CUSTOM_PROMPT_direct",
    );

    const post = await judge.decidePostTurnPhaseCompleted({
      botId: "b1",
      threadId: "t1",
      turnsSinceFreshOrCompact: 6,
      contextUsagePct: 40,
      recentExchanges: [],
    });
    expect(post).toEqual({ phaseCompletedP: 0.93, layer: "layer1a_edge" });
  });
});

describe("Wave A: Read-only clarifying Bug 1, Bug 2 & Bug 3 fixes", () => {
  function makeEngineHarness(options?: {
    signalResolver?: (input: { message: string; phase: string }) => TaskSignals;
    exchanges?: () => BriefExchange[];
    isThreadBusy?: (botId: string, threadId: string) => boolean;
    replayWithPriorContext?: (input: { botId: string; threadId: string; text: string }) => Promise<void>;
  }) {
    const dir = makeTempDir();
    const store = new SessionLifecycleStore(dir);
    const broadcasts: Array<{ threadId: string; phase: string; clarifyingRounds: number; planAnchor: unknown }> = [];
    const replays: Array<{ botId: string; threadId: string; text: string }> = [];

    const judge = new SessionLifecycleJudgeClient({
      gatewayBaseUrl: () => null,
      gatewayToken: () => null,
      signalProvider: {
        resolvePreTurnSignals: (input) =>
          options?.signalResolver
            ? options.signalResolver({ message: input.message, phase: input.phase })
            : {
                layer: "layer1a_edge",
                provider: "mock",
                latencyMs: 5,
                intentClarity: "ambiguous_needs_plan",
                clarityP: 0.92,
                topicShiftP: 0.05,
                planConfirmedP: 0,
                needsIsolatedExecP: 0.1,
                taskDifficulty: "complex",
                taskDifficultyP: 0.85,
                executionKind: "workspace_build",
                circuitBroken: false,
              },
      },
    });

    const engine = new SessionLifecycleEngine({
      store,
      judge,
      getRecentExchanges: () => options?.exchanges?.() ?? [],
      getContextUsagePct: () => ({ pct: 10, tokens: 8_000, instanceId: "inst-1" }),
      hasWorkspaceDiff: () => false,
      isThreadBusy: options?.isThreadBusy,
      startFresh: () => ({ id: "fresh-divider-1" }),
      spawnEphemeralWorker: async () => ({ workerThreadId: "w-1" }),
      sendToWorker: async () => true,
      deleteWorkerTask: () => {},
      appendMainNotice: () => {},
      scheduleWarmCompact: () => {},
      interruptWorker: async () => {},
      replayWithPriorContext: async (payload) => {
        replays.push(payload);
        if (options?.replayWithPriorContext) {
          await options.replayWithPriorContext(payload);
        }
      },
      broadcastState: (threadId, snap) => {
        broadcasts.push({
          threadId,
          phase: snap.phase,
          clarifyingRounds: snap.clarifyingRounds,
          planAnchor: snap.planAnchor,
        });
      },
    });

    return { dir, store, judge, engine, broadcasts, replays };
  }

  it("Bug 1: gates all 3 auto enter_clarifying entry points on workspace_build only (preserving default fallback)", async () => {
    let nextKind: TaskSignals["executionKind"] = "research_or_audit";
    let nextTopicShift = 0.05;
    const h = makeEngineHarness({
      exchanges: () => [
        { role: "user", text: "Earlier coding topic" },
        { role: "assistant", text: "Completed earlier task" },
      ],
      signalResolver: () => ({
        layer: "layer1a_edge",
        provider: "mock",
        latencyMs: 5,
        intentClarity: "ambiguous_needs_plan",
        clarityP: 0.92,
        topicShiftP: nextTopicShift,
        planConfirmedP: 0,
        needsIsolatedExecP: 0.1,
        taskDifficulty: "complex",
        taskDifficultyP: 0.85,
        ...(nextKind !== undefined ? { executionKind: nextKind } : {}),
        circuitBroken: false,
      }),
    });

    // 1. handleDirectOrFallbackTurn: research_or_audit & interactive_or_coordination do NOT enter clarifying
    const directResearch = await h.engine.beforeUserTurn({
      botId: "b1",
      threadId: "t-direct-1",
      text: "Analyze Reddit launch channels and messaging options",
    });
    expect(directResearch.planReadOnly).toBe(false);
    expect(h.store.getThread("t-direct-1").phase).toBe("direct");

    nextKind = "interactive_or_coordination";
    const directCoord = await h.engine.beforeUserTurn({
      botId: "b1",
      threadId: "t-direct-2",
      text: "1. Option A  2. Option B",
    });
    expect(directCoord.planReadOnly).toBe(false);
    expect(h.store.getThread("t-direct-2").phase).toBe("direct");

    // Default omitted executionKind still falls back to workspace_build -> enters clarifying (backward compat)
    nextKind = undefined;
    const directDefault = await h.engine.beforeUserTurn({
      botId: "b1",
      threadId: "t-direct-3",
      text: "Build a multi-tenant auth service",
    });
    expect(directDefault.planReadOnly).toBe(true);
    expect(h.store.getThread("t-direct-3").phase).toBe("clarifying");

    // 2. maybeHandleAutoFresh: non-workspace_build stays direct after auto_fresh
    nextTopicShift = 0.95;
    nextKind = "interactive_or_coordination";
    h.store.patchThread("t-af-1", { phase: "direct", turnsSinceFreshOrCompact: 3 });
    const afCoord = await h.engine.beforeUserTurn({
      botId: "b1",
      threadId: "t-af-1",
      text: "Let's discuss community promotion timeline",
    });
    expect(afCoord.planReadOnly).toBe(false);
    expect(afCoord.decision?.action).toBe("auto_fresh");
    expect(h.store.getThread("t-af-1").phase).toBe("direct");

    nextKind = "workspace_build";
    h.store.patchThread("t-af-2", { phase: "direct", turnsSinceFreshOrCompact: 3 });
    const afBuild = await h.engine.beforeUserTurn({
      botId: "b1",
      threadId: "t-af-2",
      text: "Build a brand new billing microservice",
    });
    expect(afBuild.planReadOnly).toBe(true);
    expect(h.store.getThread("t-af-2").phase).toBe("clarifying");

    // 3. handleAwaitingAcceptanceReadOnly: non-workspace_build does NOT enter clarifying
    nextTopicShift = 0.1;
    nextKind = "research_or_audit";
    h.store.patchThread("t-acc-1", {
      phase: "awaiting_acceptance",
      isolatedTask: {
        mainThreadId: "t-acc-1",
        workerThreadId: "w-acc-1",
        brief: "Task",
        status: "awaiting_acceptance",
        recentSteps: [],
        updatedAt: Date.now(),
      },
    });
    const accResearch = await h.engine.beforeUserTurn({
      botId: "b1",
      threadId: "t-acc-1",
      text: "不要修改代码，先帮我规划调研下推广方向",
    });
    expect(accResearch.planReadOnly).toBe(true);
    expect(h.store.getThread("t-acc-1").phase).toBe("awaiting_acceptance");
  });

  it("Bug 2: rolls back zombie empty-plan clarifying state on failure/stop/empty reply while preserving internal turns and non-empty plans", async () => {
    const h = makeEngineHarness();

    // Case A: internal turn in clarifying must NOT roll back
    h.store.patchThread("t-int", {
      phase: "clarifying",
      clarifyingRounds: 1,
      planAnchor: { userRequirements: ["Build X"], planText: "", savedAtTurn: 0, updatedAt: 1 },
    });
    await h.engine.afterTurn({
      botId: "b1",
      threadId: "t-int",
      ok: false,
      stopped: false,
      replyText: "",
      isAutomatedOrInternal: true,
    });
    expect(h.store.getThread("t-int").phase).toBe("clarifying");

    // Case B: failed turn on empty plan (including multi-round historical stuck thread) rolls back & broadcasts
    h.store.patchThread("t-fail", {
      phase: "clarifying",
      clarifyingRounds: 3,
      planAnchor: { userRequirements: ["Build X"], planText: "", savedAtTurn: 2, updatedAt: 1 },
    });
    const bcBefore = h.broadcasts.length;
    await h.engine.afterTurn({
      botId: "b1",
      threadId: "t-fail",
      ok: false,
      stopped: false,
      replyText: "",
    });
    expect(h.store.getThread("t-fail").phase).toBe("direct");
    expect(h.store.getThread("t-fail").clarifyingRounds).toBe(0);
    expect(h.store.getThread("t-fail").planAnchor).toBeNull();
    expect(h.broadcasts.length).toBeGreaterThan(bcBefore);

    // Case C: stopped turn or empty replyText on empty plan also rolls back
    h.store.patchThread("t-stop", {
      phase: "clarifying",
      clarifyingRounds: 1,
      planAnchor: { userRequirements: ["Build Y"], planText: "   ", savedAtTurn: 0, updatedAt: 1 },
    });
    await h.engine.afterTurn({
      botId: "b1",
      threadId: "t-stop",
      ok: true,
      stopped: true,
      replyText: "partial",
    });
    expect(h.store.getThread("t-stop").phase).toBe("direct");

    h.store.patchThread("t-empty", {
      phase: "clarifying",
      clarifyingRounds: 1,
      planAnchor: { userRequirements: ["Build Z"], planText: "", savedAtTurn: 0, updatedAt: 1 },
    });
    await h.engine.afterTurn({
      botId: "b1",
      threadId: "t-empty",
      ok: true,
      stopped: false,
      replyText: "   ",
    });
    expect(h.store.getThread("t-empty").phase).toBe("direct");

    // Case D: existing non-empty planText is NOT wiped on a subsequent failed/stopped turn
    h.store.patchThread("t-valid-plan", {
      phase: "clarifying",
      clarifyingRounds: 2,
      planAnchor: { userRequirements: ["Build A"], planText: "### Plan\n1. Step one", savedAtTurn: 1, updatedAt: 1 },
    });
    await h.engine.afterTurn({
      botId: "b1",
      threadId: "t-valid-plan",
      ok: false,
      stopped: false,
      replyText: "",
    });
    expect(h.store.getThread("t-valid-plan").phase).toBe("clarifying");
    expect(h.store.getThread("t-valid-plan").planAnchor?.planText).toContain("Step one");
  });

  it("Bug 3: separates skipClarify (pure clear) from skipClarifyAndExecute with busy check, idempotency, anti-re-entry & untruncated prompt recovery", async () => {
    const longOriginalPrompt = `${"Build a comprehensive task scheduler with strict retry policy and audit log. ".repeat(8)}END_MARKER_FULL_TEXT`;
    let busy = false;
    let exchanges: BriefExchange[] = [{ role: "user", text: longOriginalPrompt }];
    let replayBehavior: "ok" | "throw" | "reenter_before_turn" | "reenter_autofresh" = "ok";
    const replayedBeforeOutcomes: Array<{ planReadOnly: boolean }> = [];
    let nextTopicShift = 0.05;

    const h = makeEngineHarness({
      exchanges: () => exchanges,
      isThreadBusy: () => busy,
      signalResolver: () => ({
        layer: "layer1a_edge",
        provider: "mock",
        latencyMs: 5,
        intentClarity: "ambiguous_needs_plan",
        clarityP: 0.95,
        topicShiftP: nextTopicShift,
        planConfirmedP: 0,
        needsIsolatedExecP: 0.1,
        taskDifficulty: "complex",
        taskDifficultyP: 0.9,
        executionKind: "workspace_build",
        circuitBroken: false,
      }),
      replayWithPriorContext: async ({ botId, threadId, text }) => {
        if (replayBehavior === "throw") {
          throw new Error("replay failed");
        }
        if (replayBehavior === "reenter_before_turn" || replayBehavior === "reenter_autofresh") {
          replayedBeforeOutcomes.push(await h.engine.beforeUserTurn({ botId, threadId, text }));
        }
      },
    });

    // 1. Recover full untruncated original prompt from getRecentExchanges + concurrent double-click idempotency
    await h.engine.beforeUserTurn({ botId: "b1", threadId: "t-full", text: longOriginalPrompt });
    expect(h.store.getThread("t-full").phase).toBe("clarifying");
    expect(h.store.getThread("t-full").planAnchor?.userRequirements[0]?.length).toBeLessThan(300);

    replayBehavior = "reenter_before_turn";
    const [s1, s2] = await Promise.all([
      h.engine.skipClarifyAndExecute("b1", "t-full"),
      h.engine.skipClarifyAndExecute("b1", "t-full"),
    ]);
    expect(s1.phase).toBe("direct");
    expect(s2.phase).toBe("direct");
    expect(h.replays).toHaveLength(1);
    expect(h.replays[0]?.text).toContain("END_MARKER_FULL_TEXT");
    expect(replayedBeforeOutcomes.at(-1)?.planReadOnly).toBe(false);
    expect(h.store.getThread("t-full").phase).toBe("direct");

    // Next turn after one-shot consumed can enter clarifying again
    const subsequentTurn = await h.engine.beforeUserTurn({
      botId: "b1",
      threadId: "t-full",
      text: "Design a brand new plugin architecture",
    });
    expect(subsequentTurn.planReadOnly).toBe(true);
    expect(h.store.getThread("t-full").phase).toBe("clarifying");

    // 2. Non-clarifying call does not trigger replay
    const replaysBeforeNonClarify = h.replays.length;
    await h.engine.skipClarifyAndExecute("b1", "t-direct-never");
    expect(h.replays.length).toBe(replaysBeforeNonClarify);

    // 3. Busy thread only clears state without dispatching replay
    h.store.patchThread("t-busy", {
      phase: "clarifying",
      clarifyingRounds: 1,
      planAnchor: { userRequirements: ["Build dashboard"], planText: "", savedAtTurn: 0, updatedAt: 1 },
    });
    busy = true;
    const replaysBeforeBusy = h.replays.length;
    const busySnap = await h.engine.skipClarifyAndExecute("b1", "t-busy");
    expect(busySnap.phase).toBe("direct");
    expect(h.replays.length).toBe(replaysBeforeBusy);
    busy = false;

    // 4. Non-empty planText includes condensed plan confirmation
    h.store.patchThread("t-with-plan", {
      phase: "clarifying",
      clarifyingRounds: 1,
      planAnchor: {
        userRequirements: ["Build dashboard"],
        planText: "### Plan\n1. Create widgets\n2. Add tests",
        savedAtTurn: 0,
        updatedAt: 1,
      },
    });
    replayBehavior = "ok";
    await h.engine.skipClarifyAndExecute("b1", "t-with-plan");
    expect(h.replays.at(-1)?.text).toContain("Current Plan:");
    expect(h.replays.at(-1)?.text).toContain("Create widgets");

    // 5. Empty planText + no executable requirement clears state ONLY
    exchanges = [];
    h.store.patchThread("t-empty-req", {
      phase: "clarifying",
      clarifyingRounds: 1,
      planAnchor: { userRequirements: [], planText: "", savedAtTurn: 0, updatedAt: 1 },
    });
    const replaysBeforeEmptyReq = h.replays.length;
    const emptyReqSnap = await h.engine.skipClarifyAndExecute("b1", "t-empty-req");
    expect(emptyReqSnap.phase).toBe("direct");
    expect(h.replays.length).toBe(replaysBeforeEmptyReq);

    // 6. One-shot skip covers maybeHandleAutoFresh too
    exchanges = [
      { role: "user", text: "Old topic" },
      { role: "assistant", text: "Old reply" },
      { role: "user", text: "Build analytics pipeline" },
    ];
    h.store.patchThread("t-af-skip", {
      phase: "clarifying",
      clarifyingRounds: 1,
      turnsSinceFreshOrCompact: 3,
      planAnchor: { userRequirements: ["Build analytics pipeline"], planText: "", savedAtTurn: 2, updatedAt: 1 },
    });
    nextTopicShift = 0.95;
    replayBehavior = "reenter_autofresh";
    replayedBeforeOutcomes.length = 0;
    await h.engine.skipClarifyAndExecute("b1", "t-af-skip");
    expect(replayedBeforeOutcomes.at(-1)?.planReadOnly).toBe(false);
    expect(h.store.getThread("t-af-skip").phase).toBe("direct");

    // 7. Replay throw cleans up one-shot flag so next turn can still enter clarifying
    nextTopicShift = 0.05;
    h.store.patchThread("t-err", {
      phase: "clarifying",
      clarifyingRounds: 1,
      planAnchor: { userRequirements: ["Build CLI"], planText: "", savedAtTurn: 0, updatedAt: 1 },
    });
    replayBehavior = "throw";
    await expect(h.engine.skipClarifyAndExecute("b1", "t-err")).rejects.toThrow("replay failed");
    expect(h.store.getThread("t-err").phase).toBe("direct");
    const afterErrTurn = await h.engine.beforeUserTurn({ botId: "b1", threadId: "t-err", text: "Build CLI" });
    expect(afterErrTurn.planReadOnly).toBe(true);
    expect(h.store.getThread("t-err").phase).toBe("clarifying");

    // 8. P1-1: Non-reentrant real host (replayWithPriorContext returns without calling beforeUserTurn)
    // MUST reclaim skipClarifyOnceTokens in finally so the user's next explicit /plan still enters clarifying.
    h.store.patchThread("t-non-reentrant", {
      phase: "clarifying",
      clarifyingRounds: 1,
      planAnchor: { userRequirements: ["Build notification service"], planText: "", savedAtTurn: 0, updatedAt: 1 },
    });
    replayBehavior = "ok";
    await h.engine.skipClarifyAndExecute("b1", "t-non-reentrant");
    expect(h.store.getThread("t-non-reentrant").phase).toBe("direct");
    const nextExplicitPlan = await h.engine.beforeUserTurn({
      botId: "b1",
      threadId: "t-non-reentrant",
      text: "/plan Design a new billing ledger",
    });
    expect(nextExplicitPlan.planReadOnly).toBe(true);
    expect(h.store.getThread("t-non-reentrant").phase).toBe("clarifying");

    // 9. P3-3: Multi-round empty-plan clarifying merges chronological untruncated requirements & all attachments
    const longFirstRound = `${"Build a multi-module payment gateway with idempotency keys and webhook signing. ".repeat(6)}FIRST_ROUND_TAIL <attached-file path="/tmp/spec-v1.md" />`;
    const secondRoundConstraint = 'Use PostgreSQL and strict rate limiting <attached-file path="/tmp/schema.sql" />';
    exchanges = [
      { role: "user", text: longFirstRound },
      { role: "assistant", text: "" },
      { role: "user", text: secondRoundConstraint },
    ];
    h.store.patchThread("t-multi-round", {
      phase: "clarifying",
      clarifyingRounds: 2,
      planAnchor: {
        userRequirements: [
          `${longFirstRound.slice(0, 120)}…`,
          "Use PostgreSQL and strict rate limiting [attachment]",
        ],
        planText: "",
        savedAtTurn: 1,
        updatedAt: 2,
      },
    });
    replayBehavior = "ok";
    await h.engine.skipClarifyAndExecute("b1", "t-multi-round");
    const multiPrompt = h.replays.at(-1)?.text ?? "";
    expect(multiPrompt).toContain("FIRST_ROUND_TAIL");
    expect(multiPrompt).toContain("Use PostgreSQL and strict rate limiting");
    expect(multiPrompt.indexOf("FIRST_ROUND_TAIL")).toBeLessThan(multiPrompt.indexOf("Use PostgreSQL"));
    expect(multiPrompt).toContain('<attached-file path="/tmp/spec-v1.md" />');
    expect(multiPrompt).toContain('<attached-file path="/tmp/schema.sql" />');
  });

  it("Bug 3 route separation: handleBotToggle disabling bot uses pure skipClarify (no replay), while POST /skip-clarify executes", async () => {
    const dir = makeTempDir();
    const replays: Array<{ botId: string; threadId: string; text: string }> = [];
    const lifecycle = createSessionLifecycle({
      dataDir: dir,
      appVersion: () => "0.3.0",
      controlPlaneUrl: () => null,
      gatewayBaseUrl: () => null,
      userToken: () => null,
      getRecentExchanges: () => [{ role: "user", text: "Build a search service" }],
      getThreadMeta: () => ({ driverKind: "codex", model: "gpt-4.1", place: "local", contextPct: 5 }),
      hasWorkspaceDiff: () => false,
      startFresh: () => ({ id: "f1" }),
      spawnEphemeralWorker: async () => null,
      sendToWorker: async () => false,
      deleteWorkerTask: () => {},
      appendMainNotice: () => {},
      scheduleWarmCompact: () => {},
      interruptWorker: async () => {},
      replayWithPriorContext: async (payload) => {
        replays.push(payload);
      },
      broadcastLifecycle: () => {},
      botIdForMainThread: () => "bot-1",
      readBody: async (req) => (req as unknown as { __body?: unknown }).__body,
      mayChat: () => true,
      isOwnerOrAdmin: () => true,
    });

    lifecycle.store.patchThread("th-toggle", {
      phase: "clarifying",
      clarifyingRounds: 1,
      planAnchor: { userRequirements: ["Build a search service"], planText: "", savedAtTurn: 0, updatedAt: 1 },
    });

    const responses: Array<{ status: number; body: unknown }> = [];
    const callRoute = async (path: string, body: unknown) => {
      await lifecycle.handleRoute({
        req: { __body: body } as unknown as IncomingMessage,
        res: {} as ServerResponse,
        path,
        url: new URL(`http://localhost${path}`),
        method: "POST",
        auth: { admin: true },
        json: (_res, status, payload) => {
          responses.push({ status, body: payload });
          return true;
        },
        pass: Symbol("pass"),
      });
    };

    // Disabling bot toggle clears clarifying state WITHOUT replaying
    await callRoute("/api/ext/session-lifecycle/toggle", {
      botId: "bot-1",
      threadId: "th-toggle",
      enabled: false,
    });
    expect(lifecycle.store.getThread("th-toggle").phase).toBe("direct");
    expect(replays).toHaveLength(0);

    // Explicit POST /api/ext/session-lifecycle/skip-clarify clears AND dispatches execution
    lifecycle.store.patchThread("th-skip", {
      phase: "clarifying",
      clarifyingRounds: 1,
      planAnchor: { userRequirements: ["Build a search service"], planText: "", savedAtTurn: 0, updatedAt: 1 },
    });
    await callRoute("/api/ext/session-lifecycle/skip-clarify", {
      botId: "bot-1",
      threadId: "th-skip",
    });
    expect(lifecycle.store.getThread("th-skip").phase).toBe("direct");
    expect(replays).toHaveLength(1);
    expect(replays[0]?.text).toContain("Build a search service");
  });
});
