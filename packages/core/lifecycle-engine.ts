import {
  DEFAULT_LIFECYCLE_THRESHOLDS,
  type AutoFreshBannerMeta,
  type HarnessTelemetryEvent,
  type HarnessThreadRuntimeContext,
  type IsolatedTaskCardState,
  type IsolatedTaskStatus,
  type LifecyclePhase,
  type LifecycleThresholds,
  type SessionLifecycleDecision,
  type ThreadLifecycleSnapshot,
  type TurnExecutionPolicy,
  type VerificationTier,
} from "../shared/contracts.ts";
import { classifyThinkingBalance } from "../shared/thinking-eval.ts";
import { type PreTurnJudgeResult, SessionLifecycleJudgeClient } from "./judge-client.ts";
import { ACCEPT_SIGNOFF_RE, resolveVerificationTier, SLASH_VERIFY_RE } from "./layer0-signals.ts";
import {
  buildClarifyingProtocol,
  buildExecutionBrief,
  buildPriorContextSummary,
  buildVerificationReworkPrompt,
  cleanExchangeText,
  extractAcceptanceCriteria,
  stripAbandonedExchanges,
  type BriefExchange,
  type WorkspaceProjectState,
} from "./readonly-policy.ts";
import { selectTurnExecutionPolicy } from "./routing-selector.ts";
import { SessionLifecycleStore } from "./state-store.ts";
import {
  captureWorkspaceBaseline,
  detectWorkspaceProjectState,
  runL1DeterministicChecks,
  runVerificationPipeline,
  type WorkspaceBaseline,
} from "./verification-engine.ts";

export interface BeforeTurnOutcome {
  kind: "proceed" | "handled_by_worker";
  planReadOnly: boolean;
  volatileInstruction?: string;
  workerThreadId?: string;
  autoFreshDividerId?: string;
  decision?: SessionLifecycleDecision;
  policy?: TurnExecutionPolicy;
}

export type ActiveIsolatedTaskStatus = Exclude<IsolatedTaskStatus, "completed" | "abandoned">;

export interface ActiveIsolatedWorkerInfo {
  mainThreadId: string;
  workerThreadId: string;
  status: ActiveIsolatedTaskStatus;
  phase: LifecyclePhase;
  updatedAt: number;
}

export interface ParentInterruptResult {
  interrupted: boolean;
  workerThreadId: string | null;
  snapshot: ThreadLifecycleSnapshot | null;
}

/** Returns true while an isolated worker task has not reached a terminal status. */
export function isNonTerminalIsolatedStatus(
  status: IsolatedTaskStatus,
): status is ActiveIsolatedTaskStatus {
  return status !== "completed" && status !== "abandoned";
}

export interface LifecycleEngineDeps {
  store: SessionLifecycleStore;
  judge: SessionLifecycleJudgeClient;
  thresholds?: Partial<LifecycleThresholds>;
  getRecentExchanges: (threadId: string) => BriefExchange[];
  getContextUsagePct: (botId: string, threadId: string) => { pct: number | null; tokens?: number; instanceId?: string };
  getThreadRuntime?: (botId: string, threadId: string) => HarnessThreadRuntimeContext | undefined;
  hasWorkspaceDiff: (botId: string, threadId: string) => boolean;
  getWorkspaceDir?: (botId: string, threadId: string) => string | undefined;
  runIndependentAudit?: (input: {
    botId: string;
    threadId: string;
    prompt: string;
    timeoutMs: number;
  }) => Promise<{ text: string; provider: string; model?: string } | null>;
  startFresh: (botId: string, threadId: string) => { id: string } | null;
  spawnEphemeralWorker: (input: {
    botId: string;
    mainThreadId: string;
    brief: string;
    policy?: TurnExecutionPolicy;
    onWorkerCreated?: (workerThreadId: string) => void;
  }) => Promise<{ workerThreadId: string } | null>;
  sendToWorker: (input: {
    botId: string;
    workerThreadId: string;
    text: string;
    policy?: TurnExecutionPolicy;
  }) => Promise<boolean>;
  deleteWorkerTask: (botId: string, workerThreadId: string) => void;
  appendMainNotice: (
    botId: string,
    threadId: string,
    text: string,
    meta?: { kind?: "activity" | "text"; turnSucceeded?: boolean; workerThreadId?: string },
  ) => void;
  scheduleWarmCompact: (target: { botId: string; threadId: string; instanceId: string }, contextTokens?: number) => void;
  interruptWorker: (botId: string, workerThreadId: string) => Promise<void>;
  replayWithPriorContext: (input: { botId: string; threadId: string; text: string }) => Promise<void>;
  broadcastState: (threadId: string, snapshot: ThreadLifecycleSnapshot) => void;
  now?: () => number;
}

const SHORT_FOLLOWUP_RE =
  /^(?:那这个呢|再改一下|继续|不对|重新来|换个说法|行|好的|可以|yes|no|continue|fix it|retry|why|what about)\b/i;

const PLAN_REFERENCE_RE =
  /(?:确认方案|按上面|按刚才|按之前|按默认|按此方案|按这个方案|开始执行|继续执行|confirm(?:ed)?\s+(?:the\s+)?plan|as\s+planned|above\s+plan|go\s+ahead)/i;

const ISOLATED_EXEC_MIN_CONFIDENCE = 0.65;
const NO_EDIT_OR_EXPLAIN_RE =
  /(?:(?:不要|先不要|不用)(?:修改|编辑|改|创建|新建|写入|写|执行|跑|动|改代码|写代码)|(?:先)?别(?:修改|编辑|改|创建|写入|写|动|开始(?:写|改|编码))|只(?:回答|解释|说明)|仅(?:回答|解释|说明)|用一(?:两)?句话(?:说明|回答|解释)|(?:在哪里|在哪儿|在哪个文件)|(?:do\s+not|don't|never)\s+(?:modify|edit|create|write|run|change|code|implement)|without\s+(?:modifying|editing|creating|changing)|explain\s+in\s+(?:one|a\s+few)\s+sentence)/i;

const EXPLICIT_EXECUTE_COMMAND_RE =
  /(?:(?:开始|直接|现在|立即|马上)(?:做|干|开发|实现|编码|写代码|执行|构建|动手)|开工(?:吧|了)?|动手(?:做|写|开发|实现)|按(?:上面|刚才|之前|此|这个|下面|默认)(?:方案|清单|要求)?(?:开始|直接)?(?:做|开发|实现|执行|开工)|(?:start|begin)\s+(?:building|implementing|coding|executing|working\s+on)|go\s+ahead\s+(?:and\s+)?(?:build|implement|code|execute|start))/i;

const PLAN_INTENT_RE =
  /(?:帮我规划|规划(?:一下|下)?|先列方案|设计方案|方案和(?:关键)?取舍|技术方案|怎么设计|plan\s+(?:out|the|v\d)|design\s+plan|architecture\s+plan|trade-?offs)/i;

const VOLATILE_READONLY_GUARD =
  "Read-only mode is active for this turn because the user explicitly asked not to modify files. Do NOT edit, create, or delete workspace files, and do NOT run mutating shell commands. Answer or plan concisely in text only.";

const VOLATILE_EXECUTING_ISOLATED_READONLY_GUARD =
  "Read-only mode is active for this turn because an isolated background task is currently executing in this workspace. Do NOT edit, create, or delete workspace files, and do NOT run mutating shell commands. Answer concisely in text only, or let the user know they can stop the running isolated task before starting new changes.";

function workspaceStateToHasExistingProject(state: WorkspaceProjectState): boolean | undefined {
  if (state === "existing") return true;
  if (state === "empty") return false;
  return undefined;
}

function matchesAnchoredPlan(
  text: string,
  anchor: { userRequirements: readonly string[]; planText: string },
  topicShiftP: number,
): boolean {
  if (topicShiftP < 0.65 || PLAN_REFERENCE_RE.test(text)) return true;
  const tokens = text.toLowerCase().match(/[a-z0-9][a-z0-9._-]{3,}/gi) ?? [];
  if (tokens.length === 0) return false;
  const hay = `${anchor.userRequirements.join(" ")} ${anchor.planText}`.toLowerCase();
  return tokens.some((tok) => hay.includes(tok));
}

export class SessionLifecycleEngine {
  private readonly baseThresholds: LifecycleThresholds;
  private readonly hasExplicitThresholdOverride: boolean;
  private readonly deps: LifecycleEngineDeps;
  private readonly preRunBaselines = new Map<string, WorkspaceBaseline>();
  private readonly verifyGen = new Map<string, number>();
  private readonly beforeTurnLocks = new Map<string, Promise<void>>();

  constructor(deps: LifecycleEngineDeps) {
    this.deps = deps;
    this.hasExplicitThresholdOverride = Boolean(deps.thresholds && Object.keys(deps.thresholds).length > 0);
    this.baseThresholds = { ...DEFAULT_LIFECYCLE_THRESHOLDS, ...deps.thresholds };
  }

  private bumpVerifyGen(threadId: string): number {
    const next = (this.verifyGen.get(threadId) ?? 0) + 1;
    this.verifyGen.set(threadId, next);
    return next;
  }

  private getVerifyGen(threadId: string): number {
    return this.verifyGen.get(threadId) ?? 0;
  }

  private async withThreadLock<T>(threadId: string, fn: () => Promise<T>): Promise<T> {
    const prev = this.beforeTurnLocks.get(threadId) ?? Promise.resolve();
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const tail = prev.then(() => gate);
    this.beforeTurnLocks.set(threadId, tail);
    await prev;
    try {
      return await fn();
    } finally {
      release();
      if (this.beforeTurnLocks.get(threadId) === tail) {
        this.beforeTurnLocks.delete(threadId);
      }
    }
  }

  private reconcileBeforeTurnSnapshot(threadId: string): {
    snap: ThreadLifecycleSnapshot;
    justAbandoned: boolean;
  } {
    let snap = this.deps.store.getThread(threadId);
    const justAbandoned = snap.isolatedTask?.status === "abandoned";
    if (snap.isolatedTask && !isNonTerminalIsolatedStatus(snap.isolatedTask.status)) {
      snap = this.deps.store.patchThread(threadId, {
        isolatedTask: null,
        ...(snap.phase === "executing_isolated" ? { phase: "direct" as const } : {}),
      });
      this.emitState(threadId);
    } else if (snap.phase === "executing_isolated" && !snap.isolatedTask?.workerThreadId) {
      snap = this.deps.store.patchThread(threadId, { phase: "direct", isolatedTask: null });
      this.emitState(threadId);
    }
    return { snap, justAbandoned };
  }

  private proceedExecutingIsolatedReadOnly(params: {
    threadId: string;
    runtime?: HarnessThreadRuntimeContext;
    autoRouteEnabled: boolean;
    now: number;
  }): BeforeTurnOutcome {
    const policy = selectTurnExecutionPolicy({
      policy: this.deps.judge.getActivePolicy(),
      phase: "executing_isolated",
      planReadOnly: true,
      volatileInstruction: VOLATILE_EXECUTING_ISOLATED_READONLY_GUARD,
      scope: "intra_thread",
      difficulty: "trivial",
      difficultyP: 1,
      runtime: params.runtime,
      autoRouteEnabled: params.autoRouteEnabled,
    });
    const decision: SessionLifecycleDecision = {
      at: params.now,
      layer: "layer0",
      provider: "state_machine",
      latencyMs: 0,
      intentClarity: "clear_small",
      clarityP: 1,
      topicShiftP: 0,
      taskDifficulty: "trivial",
      taskDifficultyP: 1,
      ...(policy.autoRoute ? { autoRoute: policy.autoRoute } : {}),
      action: "passthrough",
    };
    // Preserve lastTurnPolicy for the running isolated worker (rework/resume reads it).
    this.deps.store.patchThread(params.threadId, { lastDecision: decision });
    this.deps.judge.emitDecisionInspector(params.threadId, decision);
    return {
      kind: "proceed",
      planReadOnly: true,
      volatileInstruction: VOLATILE_EXECUTING_ISOLATED_READONLY_GUARD,
      decision,
      policy,
    };
  }

  private guardActiveExecutingIsolated(
    threadId: string,
    runtime?: HarnessThreadRuntimeContext,
  ): BeforeTurnOutcome | null {
    const snap = this.deps.store.getThread(threadId);
    if (
      snap.phase === "executing_isolated" &&
      snap.isolatedTask?.workerThreadId &&
      isNonTerminalIsolatedStatus(snap.isolatedTask.status)
    ) {
      return this.proceedExecutingIsolatedReadOnly({
        threadId,
        runtime,
        autoRouteEnabled: this.deps.store.getToggles().autoRoute,
        now: this.now(),
      });
    }
    return null;
  }

  private activeThresholds(): LifecycleThresholds {
    if (this.hasExplicitThresholdOverride) return this.baseThresholds;
    const remote = this.deps.judge.getActivePolicy().thresholds;
    return remote ? { ...this.baseThresholds, ...remote } : this.baseThresholds;
  }

  private now(): number {
    return this.deps.now ? this.deps.now() : Date.now();
  }

  private emitState(threadId: string): ThreadLifecycleSnapshot {
    const snap = this.deps.store.getThread(threadId);
    this.deps.broadcastState(threadId, snap);
    return snap;
  }

  private resolveWorkspaceState(
    botId: string,
    threadId: string,
    precomputedHasDiff?: boolean,
  ): {
    cwd?: string;
    hasWorkspaceDiff: boolean;
    workspaceState: WorkspaceProjectState;
    hasExistingProject?: boolean;
  } {
    const cwd = this.deps.getWorkspaceDir?.(botId, threadId);
    const hasWorkspaceDiff = precomputedHasDiff ?? this.deps.hasWorkspaceDiff(botId, threadId);
    const detected = detectWorkspaceProjectState(cwd);
    const workspaceState: WorkspaceProjectState = detected === "existing" || hasWorkspaceDiff ? "existing" : detected;
    const hasExistingProject = workspaceStateToHasExistingProject(workspaceState);
    return { cwd, hasWorkspaceDiff, workspaceState, hasExistingProject };
  }

  private buildPolicy(params: {
    phase: LifecyclePhase;
    planReadOnly: boolean;
    volatileInstruction?: string;
    scope: "intra_thread" | "isolated_worker" | "fresh_turn";
    judged: PreTurnJudgeResult;
    runtime?: HarnessThreadRuntimeContext;
    autoRouteEnabled: boolean;
    hasExistingProject?: boolean;
  }): TurnExecutionPolicy {
    return selectTurnExecutionPolicy({
      policy: this.deps.judge.getActivePolicy(),
      phase: params.phase,
      planReadOnly: params.planReadOnly,
      volatileInstruction: params.volatileInstruction,
      scope: params.scope,
      difficulty: params.judged.taskDifficulty,
      difficultyP: params.judged.taskDifficultyP,
      runtime: params.runtime,
      autoRouteEnabled: params.autoRouteEnabled,
      ...(params.hasExistingProject !== undefined ? { hasExistingProject: params.hasExistingProject } : {}),
    });
  }

  private makeDecision(params: {
    now: number;
    judged: PreTurnJudgeResult;
    action: SessionLifecycleDecision["action"];
    policy?: TurnExecutionPolicy;
    verificationTier?: VerificationTier;
  }): SessionLifecycleDecision {
    const { now, judged, action, policy, verificationTier } = params;
    const resolvedTier = verificationTier ?? judged.verificationTier;
    return {
      at: now,
      layer: judged.layer,
      provider: judged.provider,
      model: judged.model,
      latencyMs: judged.latencyMs,
      intentClarity: judged.intentClarity,
      clarityP: judged.clarityP,
      topicShiftP: judged.topicShiftP,
      planConfirmedP: judged.planConfirmedP,
      needsIsolatedExecP: judged.needsIsolatedExecP,
      taskDifficulty: judged.taskDifficulty,
      taskDifficultyP: judged.taskDifficultyP,
      ...(resolvedTier !== undefined ? { verificationTier: resolvedTier } : {}),
      ...(judged.verificationTierP !== undefined ? { verificationTierP: judged.verificationTierP } : {}),
      ...(judged.policyVersion ? { policyVersion: judged.policyVersion } : {}),
      ...(policy?.autoRoute ? { autoRoute: policy.autoRoute } : {}),
      ...(judged.clarifyAction !== undefined ? { clarifyAction: judged.clarifyAction } : {}),
      ...(judged.clarifyContinueP !== undefined ? { clarifyContinueP: judged.clarifyContinueP } : {}),
      ...(judged.clarifyExitP !== undefined ? { clarifyExitP: judged.clarifyExitP } : {}),
      action,
      circuitBroken: judged.circuitBroken,
    };
  }

  private resolveTierContext(params: {
    verifyEnabled: boolean;
    text: string;
    recentExchanges: readonly BriefExchange[];
    planAnchor?: {
      userRequirements: readonly string[];
      planText: string;
      acceptanceCriteria?: readonly string[];
    } | null;
    judged: PreTurnJudgeResult;
  }) {
    const activePolicy = this.deps.judge.getActivePolicy();
    const userReqs = params.planAnchor?.userRequirements?.length
      ? params.planAnchor.userRequirements
      : params.recentExchanges
          .filter((e) => e.role === "user")
          .slice(-4)
          .map((e) => e.text);
    const acceptanceCriteria = params.planAnchor?.acceptanceCriteria?.length
      ? params.planAnchor.acceptanceCriteria
      : extractAcceptanceCriteria(params.planAnchor?.planText ?? "", [...userReqs, params.text]);
    const verificationTier = resolveVerificationTier({
      verifyEnabled: params.verifyEnabled,
      verificationPolicy: activePolicy.verification,
      forceVerify: params.judged.forceVerify,
      message: params.text,
      planAnchorText: params.planAnchor?.planText,
      planRequirements: userReqs,
      acceptanceCriteria,
      cloudTier: params.judged.verificationTier,
      cloudTierP: params.judged.verificationTierP,
      taskDifficulty: params.judged.taskDifficulty,
    });
    return { activePolicy, acceptanceCriteria, verificationTier };
  }

  private enterClarifyingPhase(params: {
    threadId: string;
    text: string;
    savedAtTurn: number;
    volatileInstruction: string;
    judged: PreTurnJudgeResult;
    runtime?: HarnessThreadRuntimeContext;
    autoRouteEnabled: boolean;
    hasExistingProject?: boolean;
    now: number;
  }): BeforeTurnOutcome {
    const policy = this.buildPolicy({
      phase: "clarifying",
      planReadOnly: true,
      volatileInstruction: params.volatileInstruction,
      scope: "intra_thread",
      judged: params.judged,
      runtime: params.runtime,
      autoRouteEnabled: params.autoRouteEnabled,
      ...(params.hasExistingProject !== undefined ? { hasExistingProject: params.hasExistingProject } : {}),
    });
    const decision = this.makeDecision({ now: params.now, judged: params.judged, action: "enter_clarifying", policy });
    this.deps.store.patchThread(params.threadId, {
      phase: "clarifying",
      clarifyingRounds: 1,
      planAnchor: {
        userRequirements: [cleanExchangeText(params.text, 280)],
        planText: "",
        savedAtTurn: params.savedAtTurn,
        updatedAt: params.now,
      },
      lastDecision: decision,
      lastTurnPolicy: policy,
    });
    this.deps.store.recordMetric("clarifyTotalCount", 1);
    this.deps.judge.emitDecisionInspector(params.threadId, decision);
    this.emitState(params.threadId);
    return {
      kind: "proceed",
      planReadOnly: true,
      volatileInstruction: params.volatileInstruction,
      decision,
      policy,
    };
  }

  private proceedReadOnlyGuard(params: {
    threadId: string;
    phase: LifecyclePhase;
    judged: PreTurnJudgeResult;
    runtime?: HarnessThreadRuntimeContext;
    autoRouteEnabled: boolean;
    hasExistingProject?: boolean;
    now: number;
  }): BeforeTurnOutcome {
    const policy = this.buildPolicy({
      phase: params.phase,
      planReadOnly: true,
      volatileInstruction: VOLATILE_READONLY_GUARD,
      scope: "intra_thread",
      judged: params.judged,
      runtime: params.runtime,
      autoRouteEnabled: params.autoRouteEnabled,
      ...(params.hasExistingProject !== undefined ? { hasExistingProject: params.hasExistingProject } : {}),
    });
    const decision = this.makeDecision({ now: params.now, judged: params.judged, action: "passthrough", policy });
    this.deps.store.patchThread(params.threadId, { lastDecision: decision, lastTurnPolicy: policy });
    this.deps.judge.emitDecisionInspector(params.threadId, decision);
    return {
      kind: "proceed",
      planReadOnly: true,
      volatileInstruction: VOLATILE_READONLY_GUARD,
      decision,
      policy,
    };
  }

  private resolvePlanAnchorForSpawn(
    snap: ThreadLifecycleSnapshot,
    prevPhase: LifecyclePhase,
    topicShiftP: number,
    currentText: string,
  ) {
    if (!snap.planAnchor?.planText.trim()) return null;
    if (prevPhase === "clarifying") return snap.planAnchor;
    if (
      snap.turnsSinceFreshOrCompact - snap.planAnchor.savedAtTurn <= 3 &&
      matchesAnchoredPlan(currentText, snap.planAnchor, topicShiftP)
    ) {
      return snap.planAnchor;
    }
    return null;
  }

  private async trySpawnIsolated(params: {
    botId: string;
    threadId: string;
    text: string;
    recentExchanges: readonly BriefExchange[];
    planAnchor?: {
      userRequirements: readonly string[];
      planText: string;
      acceptanceCriteria?: readonly string[];
    } | null;
    judged: PreTurnJudgeResult;
    runtime?: HarnessThreadRuntimeContext;
    autoRouteEnabled: boolean;
    now: number;
    prevPhase: LifecyclePhase;
    prevClarifyingRounds: number;
    autoFreshDividerId?: string;
    hasExistingProject?: boolean;
  }): Promise<BeforeTurnOutcome | null> {
    const {
      botId,
      threadId,
      text,
      recentExchanges,
      planAnchor,
      judged,
      runtime,
      autoRouteEnabled,
      now,
      prevPhase,
      prevClarifyingRounds,
      autoFreshDividerId,
    } = params;
    const preSpawnGuard = this.guardActiveExecutingIsolated(threadId, runtime);
    if (preSpawnGuard) return preSpawnGuard;
    const preSpawnCard = this.deps.store.getThread(threadId).isolatedTask;
    if (preSpawnCard?.workerThreadId && isNonTerminalIsolatedStatus(preSpawnCard.status)) {
      return this.proceedExecutingIsolatedReadOnly({
        threadId,
        runtime,
        autoRouteEnabled,
        now: this.now(),
      });
    }
    const spawnStartGen = this.getVerifyGen(threadId);
    const toggles = this.deps.store.getToggles();
    const resolvedWs =
      params.hasExistingProject !== undefined
        ? { cwd: this.deps.getWorkspaceDir?.(botId, threadId), hasExistingProject: params.hasExistingProject }
        : this.resolveWorkspaceState(botId, threadId);
    const hasExistingProject = resolvedWs.hasExistingProject;
    const { acceptanceCriteria, verificationTier } = this.resolveTierContext({
      verifyEnabled: toggles.verify,
      text,
      recentExchanges,
      planAnchor,
      judged,
    });

    const brief = buildExecutionBrief({
      exchanges: recentExchanges,
      latestUserText: text,
      planAnchor,
      acceptanceCriteria,
      verificationTier,
      ...(hasExistingProject !== undefined ? { hasExistingProject } : {}),
    });
    const policy = this.buildPolicy({
      phase: "executing_isolated",
      planReadOnly: false,
      scope: "isolated_worker",
      judged,
      runtime,
      autoRouteEnabled,
      hasExistingProject,
    });
    const decision = this.makeDecision({ now, judged, action: "spawn_isolated", policy, verificationTier });
    const initialCwd = resolvedWs.cwd;
    const initialBaseline = initialCwd ? captureWorkspaceBaseline(initialCwd) : undefined;
    let registeredWorkerId: string | null = null;
    const registerCard = (workerThreadId: string): void => {
      const resolvedCwd = this.deps.getWorkspaceDir?.(botId, workerThreadId) ?? initialCwd ?? this.deps.getWorkspaceDir?.(botId, threadId);
      let snapBaseline: WorkspaceBaseline | undefined;
      if (resolvedCwd === initialCwd && initialBaseline) {
        snapBaseline = initialBaseline;
      } else if (resolvedCwd) {
        snapBaseline = captureWorkspaceBaseline(resolvedCwd);
      }
      if (snapBaseline) {
        this.preRunBaselines.set(workerThreadId, snapBaseline);
      }
      this.bumpVerifyGen(threadId);
      const card: IsolatedTaskCardState = {
        mainThreadId: threadId,
        workerThreadId,
        brief,
        triggerText: text,
        status: "running",
        recentSteps: [],
        verificationTier,
        verificationRound: 0,
        ...(acceptanceCriteria.length > 0 ? { acceptanceCriteria: [...acceptanceCriteria] } : {}),
        ...(policy.modelOverride?.model ?? runtime?.model
          ? { routeModel: policy.modelOverride?.model ?? runtime?.model }
          : {}),
        ...(policy.effortOverride ?? policy.variantOverride
          ? { routeEffort: policy.effortOverride ?? policy.variantOverride }
          : {}),
        ...(policy.modelOverride?.tier ?? policy.autoRoute?.targetTier
          ? { routeTier: policy.modelOverride?.tier ?? policy.autoRoute?.targetTier }
          : {}),
        updatedAt: now,
      };
      this.deps.store.patchThread(threadId, {
        phase: "executing_isolated",
        clarifyingRounds: 0,
        isolatedTask: card,
        lastDecision: decision,
        lastTurnPolicy: policy,
      });
      this.deps.judge.emitDecisionInspector(threadId, decision);
      this.emitState(threadId);
      registeredWorkerId = workerThreadId;
    };
    const spawned = await this.deps.spawnEphemeralWorker({
      botId,
      mainThreadId: threadId,
      brief,
      policy,
      onWorkerCreated: (workerThreadId) => {
        registerCard(workerThreadId);
      },
    });
    if (spawned) {
      if (registeredWorkerId === null && this.getVerifyGen(threadId) !== spawnStartGen) {
        void this.deps.interruptWorker(botId, spawned.workerThreadId).catch(() => {});
        this.deps.deleteWorkerTask(botId, spawned.workerThreadId);
        return null;
      }
      if (registeredWorkerId !== spawned.workerThreadId) registerCard(spawned.workerThreadId);
      this.deps.store.recordMetric("isolatedTotalCount", 1);
      return {
        kind: "handled_by_worker",
        planReadOnly: false,
        workerThreadId: spawned.workerThreadId,
        ...(autoFreshDividerId ? { autoFreshDividerId } : {}),
        decision,
        policy,
      };
    }
    if (registeredWorkerId) {
      this.preRunBaselines.delete(registeredWorkerId);
      const cur = this.deps.store.getThread(threadId);
      if (cur.isolatedTask?.workerThreadId === registeredWorkerId && cur.phase === "executing_isolated") {
        this.deps.store.patchThread(threadId, {
          phase: prevPhase,
          clarifyingRounds: prevClarifyingRounds,
          isolatedTask: null,
        });
        this.emitState(threadId);
      }
    }
    return null;
  }

  private emitIsolatedTelemetry(params: {
    botId: string;
    mainThreadId: string;
    snap: ThreadLifecycleSnapshot;
    outcome: HarnessTelemetryEvent["outcome"];
    phase?: LifecyclePhase;
    action?: SessionLifecycleDecision["action"];
    now: number;
  }): void {
    const card = params.snap.isolatedTask;
    if (!card) return;
    const runtime = this.deps.getThreadRuntime?.(params.botId, params.mainThreadId);
    const cacheRead = runtime?.cacheStats?.cachedInput;
    const totalIn = runtime?.cacheStats?.input;
    const totalOut = runtime?.cacheStats?.output;
    const cacheHitRatio =
      typeof cacheRead === "number" && typeof totalIn === "number" && totalIn > 0
        ? Math.min(1, Math.max(0, cacheRead / totalIn))
        : undefined;
    const startAt = params.snap.lastDecision?.at;
    const durationMs = typeof startAt === "number" && params.now >= startAt ? params.now - startAt : undefined;
    const reworkCount =
      params.outcome === "verified_rework" || params.outcome === "rejected_rework"
        ? Math.max(1, card.verificationRound ?? 1)
        : card.verificationRound && card.verificationRound > 1
          ? card.verificationRound - 1
          : 0;
    const workerCwd = card.workerThreadId ? this.deps.getWorkspaceDir?.(params.botId, card.workerThreadId) : undefined;
    const mainCwd = this.deps.getWorkspaceDir?.(params.botId, params.mainThreadId);
    const detected = detectWorkspaceProjectState(workerCwd ?? mainCwd);
    let hasExistingProject = workspaceStateToHasExistingProject(detected);
    if (card.brief.startsWith("[Isolated Execution Brief — Existing Project Workspace]")) {
      hasExistingProject = true;
    }
    const thinkingBalance = classifyThinkingBalance({
      difficulty: params.snap.lastDecision?.taskDifficulty,
      phase: params.phase ?? "executing_isolated",
      outcome: params.outcome,
      outputTokens: totalOut,
      durationMs,
      reworkCount,
      ...(hasExistingProject !== undefined ? { hasExistingProject } : {}),
    });
    void this.deps.judge.sendTelemetry({
      schemaVersion: 1,
      at: params.now,
      policyVersion: params.snap.lastDecision?.policyVersion ?? this.deps.judge.getActivePolicy().version,
      driverKind: runtime?.driverKind ?? "unknown",
      model: card.routeModel ?? runtime?.model ?? "unknown",
      ...(card.routeEffort ? { effort: card.routeEffort } : {}),
      phase: params.phase ?? "executing_isolated",
      action: params.action ?? params.snap.lastDecision?.action ?? "spawn_isolated",
      ...(params.snap.lastDecision?.taskDifficulty ? { difficulty: params.snap.lastDecision.taskDifficulty } : {}),
      outcome: params.outcome,
      ...(durationMs !== undefined ? { durationMs } : {}),
      ...(cacheHitRatio !== undefined ? { cacheHitRatio } : {}),
      ...(typeof totalIn === "number" && Number.isFinite(totalIn)
        ? { inputTokens: Math.max(0, Math.round(totalIn)) }
        : {}),
      ...(typeof cacheRead === "number" && Number.isFinite(cacheRead)
        ? { cachedInputTokens: Math.max(0, Math.round(cacheRead)) }
        : {}),
      ...(typeof totalOut === "number" && Number.isFinite(totalOut)
        ? { outputTokens: Math.max(0, Math.round(totalOut)) }
        : {}),
      ...(reworkCount > 0 ? { reworkCount } : {}),
      thinkingBalance,
    });
  }

  private closeCompletedWorker(params: {
    botId: string;
    mainThreadId: string;
    card: IsolatedTaskCardState;
    summary: string;
    workerThreadId: string;
    report: IsolatedTaskCardState["verificationReport"];
    now: number;
    baseTurns: number;
    postNotice: boolean;
  }): ThreadLifecycleSnapshot {
    const { botId, mainThreadId, card, summary, workerThreadId, report, now, baseTurns, postNotice } = params;
    if (postNotice) {
      this.deps.appendMainNotice(botId, mainThreadId, summary, {
        kind: "text",
        turnSucceeded: true,
        workerThreadId,
      });
    }
    const completedCard: IsolatedTaskCardState = {
      ...card,
      status: "completed",
      ...(report ? { verificationReport: report } : {}),
      summary: summary.slice(0, 400),
      updatedAt: now,
    };
    this.deps.store.patchThread(mainThreadId, {
      phase: "direct",
      clarifyingRounds: 0,
      isolatedTask: completedCard,
      turnsSinceFreshOrCompact: baseTurns + (postNotice ? 1 : 0),
      planAnchor: null,
      abandonedTriggerTexts: [],
    });
    this.deps.store.recordMetric("isolatedSuccessCount", 1);
    if (report?.verdict === "pass" && report.tier === "checkpoint") {
      this.deps.store.recordMetric("verifyCheckpointPassCount", 1);
    }
    const nextSnap = this.emitState(mainThreadId);
    this.emitIsolatedTelemetry({
      botId,
      mainThreadId,
      snap: nextSnap,
      outcome: report?.verdict === "pass" ? "verified_pass" : "completed",
      phase: report ? "verifying" : "executing_isolated",
      now,
    });
    this.preRunBaselines.delete(workerThreadId);
    this.deps.deleteWorkerTask(botId, workerThreadId);
    return nextSnap;
  }

  private async runVerificationCycle(params: {
    botId: string;
    mainThreadId: string;
    workerThreadId: string;
    card: IsolatedTaskCardState;
    summaryText: string;
    requireDiff: boolean;
    postNoticeOnPass: boolean;
  }): Promise<ThreadLifecycleSnapshot> {
    const { botId, mainThreadId, workerThreadId, card, summaryText, requireDiff, postNoticeOnPass } = params;
    const tier: VerificationTier = card.verificationTier ?? "checkpoint";
    const vPolicy = this.deps.judge.getActivePolicy().verification;
    const maxAutoFixRounds =
      tier === "full_signoff" ? (vPolicy?.fullSignoffMaxAutoFixRounds ?? 2) : (vPolicy?.checkpointMaxAutoFixRounds ?? 1);
    const nextRound = (card.verificationRound ?? 0) + 1;
    const startNow = this.now();
    const gen = this.bumpVerifyGen(mainThreadId);

    const verifyingCard: IsolatedTaskCardState = {
      ...card,
      status: "verifying",
      verificationTier: tier,
      verificationRound: nextRound,
      blockerSummary: undefined,
      updatedAt: startNow,
    };
    const verifyingDecision: SessionLifecycleDecision = {
      at: startNow,
      layer: "layer0",
      provider: "state_machine",
      latencyMs: 0,
      intentClarity: "clear_actionable",
      clarityP: 1,
      topicShiftP: 0,
      verificationTier: tier,
      action: "enter_verifying",
    };
    this.deps.store.patchThread(mainThreadId, {
      phase: "verifying",
      isolatedTask: verifyingCard,
      lastDecision: verifyingDecision,
    });
    this.deps.judge.emitDecisionInspector(mainThreadId, verifyingDecision);
    this.emitState(mainThreadId);

    const beforeSnap = this.deps.store.getThread(mainThreadId);
    const userRequirements = beforeSnap.planAnchor?.userRequirements?.length
      ? beforeSnap.planAnchor.userRequirements
      : card.acceptanceCriteria ?? (card.triggerText ? [card.triggerText] : []);
    const acceptanceCriteria =
      card.acceptanceCriteria ?? beforeSnap.planAnchor?.acceptanceCriteria ?? extractAcceptanceCriteria(card.brief, userRequirements);
    const cwd = this.deps.getWorkspaceDir?.(botId, workerThreadId) ?? this.deps.getWorkspaceDir?.(botId, mainThreadId);

    const report = await runVerificationPipeline({
      botId,
      mainThreadId,
      tier,
      round: nextRound,
      maxAutoFixRounds,
      cwd,
      beforeBaseline: this.preRunBaselines.get(workerThreadId),
      replyText: summaryText,
      userRequirements,
      acceptanceCriteria,
      requireDiff,
      verifierTimeoutMs: vPolicy?.verifierTimeoutMs ?? 45_000,
      runIndependentAudit: this.deps.runIndependentAudit,
      now: this.now(),
    });

    if (this.getVerifyGen(mainThreadId) !== gen) {
      return this.deps.store.getThread(mainThreadId);
    }

    const doneNow = this.now();
    const currentSnap = this.deps.store.getThread(mainThreadId);
    const currentCard = currentSnap.isolatedTask;
    if (!currentCard || currentCard.workerThreadId !== workerThreadId || currentCard.status !== "verifying") {
      return currentSnap;
    }

    if (report.verdict === "fail") {
      if (nextRound <= maxAutoFixRounds && requireDiff) {
        const reworkPrompt = buildVerificationReworkPrompt(report, acceptanceCriteria);
        const reworkCard: IsolatedTaskCardState = {
          ...currentCard,
          status: "running",
          verificationReport: report,
          blockerSummary: undefined,
          updatedAt: doneNow,
        };
        const reworkDecision: SessionLifecycleDecision = {
          at: doneNow,
          layer: "layer0",
          provider: "verifier",
          latencyMs: 0,
          intentClarity: "clear_actionable",
          clarityP: 1,
          topicShiftP: 0,
          verificationTier: tier,
          action: "verify_rework",
        };
        this.deps.store.patchThread(mainThreadId, {
          phase: "executing_isolated",
          isolatedTask: reworkCard,
          lastDecision: reworkDecision,
        });
        this.deps.store.recordMetric("verifyAutoReworkCount", 1);
        this.deps.judge.emitDecisionInspector(mainThreadId, reworkDecision);
        this.emitState(mainThreadId);
        this.emitIsolatedTelemetry({
          botId,
          mainThreadId,
          snap: currentSnap,
          outcome: "verified_rework",
          phase: "verifying",
          action: "verify_rework",
          now: doneNow,
        });

        const sent = await this.deps.sendToWorker({
          botId,
          workerThreadId,
          text: reworkPrompt,
          policy: currentSnap.lastTurnPolicy,
        });
        if (sent) return this.deps.store.getThread(mainThreadId);
      }

      const failedCard: IsolatedTaskCardState = {
        ...currentCard,
        status: "awaiting_fix",
        verificationReport: report,
        blockerSummary: report.summary,
        updatedAt: doneNow,
      };
      this.deps.store.patchThread(mainThreadId, {
        phase: "awaiting_fix",
        isolatedTask: failedCard,
      });
      const failedSnap = this.emitState(mainThreadId);
      this.emitIsolatedTelemetry({
        botId,
        mainThreadId,
        snap: failedSnap,
        outcome: "failed",
        phase: "verifying",
        action: "verify_rework",
        now: doneNow,
      });
      return failedSnap;
    }

    // Verification PASSED
    const summary = (summaryText.trim() || currentCard.summary || "Isolated execution completed.").slice(0, 3_500);
    if (tier === "checkpoint") {
      this.closeCompletedWorker({
        botId,
        mainThreadId,
        card: currentCard,
        summary,
        workerThreadId,
        report,
        now: doneNow,
        baseTurns: currentSnap.turnsSinceFreshOrCompact,
        postNotice: postNoticeOnPass,
      });
      await this.maybeScheduleWarmCompact(botId, mainThreadId, true);
      return this.deps.store.getThread(mainThreadId);
    }

    // Full Sign-Off: retain worker & planAnchor cleanly until user accepts or shifts topic.
    if (postNoticeOnPass) {
      this.deps.appendMainNotice(botId, mainThreadId, summary, {
        kind: "text",
        turnSucceeded: true,
        workerThreadId,
      });
    }
    const awaitingCard: IsolatedTaskCardState = {
      ...currentCard,
      status: "awaiting_acceptance",
      verificationTier: "full_signoff",
      verificationReport: report,
      summary: summary.slice(0, 400),
      updatedAt: doneNow,
    };
    const awaitDecision: SessionLifecycleDecision = {
      at: doneNow,
      layer: "layer0",
      provider: report.auditorProvider,
      ...(report.auditorModel ? { model: report.auditorModel } : {}),
      latencyMs: 0,
      intentClarity: "clear_actionable",
      clarityP: 1,
      topicShiftP: 0,
      verificationTier: "full_signoff",
      action: "await_acceptance",
    };
    this.deps.store.patchThread(mainThreadId, {
      phase: "awaiting_acceptance",
      clarifyingRounds: 0,
      isolatedTask: awaitingCard,
      turnsSinceFreshOrCompact: currentSnap.turnsSinceFreshOrCompact + (postNoticeOnPass ? 1 : 0),
      lastDecision: awaitDecision,
    });
    this.deps.store.recordMetric("verifyFullSignoffPassCount", 1);
    this.deps.judge.emitDecisionInspector(mainThreadId, awaitDecision);
    const awaitingSnap = this.emitState(mainThreadId);
    this.emitIsolatedTelemetry({
      botId,
      mainThreadId,
      snap: awaitingSnap,
      outcome: "verified_pass",
      phase: "verifying",
      action: "await_acceptance",
      now: doneNow,
    });
    return awaitingSnap;
  }

  async beforeUserTurn(input: {
    botId: string;
    threadId: string;
    text: string;
    isAutomatedOrInternal?: boolean;
  }): Promise<BeforeTurnOutcome> {
    if (!this.deps.store.isBotEnabled(input.botId) || input.isAutomatedOrInternal) {
      return { kind: "proceed", planReadOnly: false };
    }
    return this.withThreadLock(input.threadId, () => this.runBeforeUserTurnUnlocked(input));
  }

  private async runBeforeUserTurnUnlocked(input: {
    botId: string;
    threadId: string;
    text: string;
    isAutomatedOrInternal?: boolean;
  }): Promise<BeforeTurnOutcome> {
    let toggles = this.deps.store.getToggles();
    if (!this.deps.store.isBotEnabled(input.botId) || input.isAutomatedOrInternal) {
      return { kind: "proceed", planReadOnly: false };
    }

    const thresholds = this.activeThresholds();
    let { snap, justAbandoned } = this.reconcileBeforeTurnSnapshot(input.threadId);
    const now = this.now();
    const trimmed = input.text.trim();
    const runtime = this.deps.getThreadRuntime?.(input.botId, input.threadId);

    const executingGuard = this.guardActiveExecutingIsolated(input.threadId, runtime);
    if (executingGuard) return executingGuard;

    // Handle awaiting_acceptance first (sign-off, /verify re-audit, or 0ms rework).
    if (snap.phase === "awaiting_acceptance" && snap.isolatedTask?.workerThreadId) {
      const card = snap.isolatedTask;
      const workerId = card.workerThreadId;

      if (ACCEPT_SIGNOFF_RE.test(trimmed)) {
        const closed = this.acceptIsolated(input.botId, input.threadId);
        const policy = selectTurnExecutionPolicy({
          policy: this.deps.judge.getActivePolicy(),
          phase: "direct",
          planReadOnly: false,
          scope: "intra_thread",
          difficulty: "trivial",
          difficultyP: 1,
          runtime,
          autoRouteEnabled: toggles.autoRoute,
        });
        return { kind: "proceed", planReadOnly: false, decision: closed.lastDecision, policy };
      }

      if (SLASH_VERIFY_RE.test(trimmed)) {
        const updated = await this.reverifyIsolated(input.botId, input.threadId);
        return {
          kind: "handled_by_worker",
          planReadOnly: false,
          workerThreadId: workerId,
          decision: updated.lastDecision,
          policy: snap.lastTurnPolicy,
        };
      }
    }

    // 1A: If an ephemeral worker is retained in awaiting_fix (or stuck verifying), route reply cleanly.
    if (
      (snap.phase === "awaiting_fix" || snap.phase === "verifying") &&
      snap.isolatedTask?.workerThreadId &&
      (SLASH_VERIFY_RE.test(trimmed) || !NO_EDIT_OR_EXPLAIN_RE.test(trimmed))
    ) {
      const prevCard = snap.isolatedTask;
      const workerId = prevCard.workerThreadId;

      if (SLASH_VERIFY_RE.test(trimmed)) {
        const updated = await this.reverifyIsolated(input.botId, input.threadId);
        return {
          kind: "handled_by_worker",
          planReadOnly: false,
          workerThreadId: workerId,
          decision: updated.lastDecision,
          policy: snap.lastTurnPolicy,
        };
      }

      this.bumpVerifyGen(input.threadId);
      const decision: SessionLifecycleDecision = {
        at: now,
        layer: "layer0",
        provider: "state_machine",
        latencyMs: 0,
        intentClarity: "clear_actionable",
        clarityP: 1,
        topicShiftP: 0,
        action: "resume_isolated",
      };
      const updatedCard: IsolatedTaskCardState = {
        ...prevCard,
        status: "running",
        blockerSummary: undefined,
        verificationRound: 0,
        updatedAt: now,
      };
      this.deps.store.patchThread(input.threadId, {
        phase: "executing_isolated",
        isolatedTask: updatedCard,
        lastDecision: decision,
      });
      this.deps.judge.emitDecisionInspector(input.threadId, decision);
      this.emitState(input.threadId);
      const resumed = await this.deps.sendToWorker({
        botId: input.botId,
        workerThreadId: workerId,
        text: input.text,
        policy: snap.lastTurnPolicy,
      });
      if (resumed) {
        this.deps.store.recordMetric("isolatedResumedCount", 1);
        return {
          kind: "handled_by_worker",
          planReadOnly: false,
          workerThreadId: workerId,
          decision,
          policy: snap.lastTurnPolicy,
        };
      }
      // Worker vanished externally; recover cleanly back to direct mode before judging the turn.
      snap = this.deps.store.patchThread(input.threadId, { phase: "direct", isolatedTask: null });
      this.emitState(input.threadId);
    }

    const rawExchanges = this.deps.getRecentExchanges(input.threadId);
    const recentExchanges = stripAbandonedExchanges(rawExchanges, snap.abandonedTriggerTexts, justAbandoned);
    const usage = this.deps.getContextUsagePct(input.botId, input.threadId);
    const { hasWorkspaceDiff, workspaceState, hasExistingProject } = this.resolveWorkspaceState(input.botId, input.threadId);
    const clarifyingProtocol = buildClarifyingProtocol(workspaceState);
    const judged = await this.deps.judge.decidePreTurn({
      botId: input.botId,
      threadId: input.threadId,
      message: input.text,
      phase: snap.phase,
      clarifyingRounds: snap.clarifyingRounds,
      turnsSinceFreshOrCompact: snap.turnsSinceFreshOrCompact,
      contextUsagePct: usage.pct,
      hasWorkspaceDiff,
      ...(hasExistingProject !== undefined ? { hasExistingProject } : {}),
      hasIsolatedExecutionActive: snap.phase === "executing_isolated",
      recentExchanges: justAbandoned ? [] : recentExchanges,
      ...(runtime
        ? {
            runtime: {
              driverKind: runtime.driverKind,
              model: runtime.model,
              ...(runtime.effort ? { effort: runtime.effort } : {}),
              ...(runtime.variant ? { variant: runtime.variant } : {}),
              pinnedEffort: runtime.pinnedEffort ?? Boolean(runtime.effort || runtime.variant),
              pinnedModel: runtime.pinnedModel ?? runtime.threadPinnedModel ?? false,
              ...(runtime.contextTokens !== undefined ? { contextTokens: runtime.contextTokens } : {}),
              ...(runtime.windowTokens !== undefined ? { windowTokens: runtime.windowTokens } : {}),
              autoRoute: toggles.autoRoute,
            },
          }
        : {}),
    });

    if (!this.deps.store.isBotEnabled(input.botId)) {
      return { kind: "proceed", planReadOnly: false };
    }
    toggles = this.deps.store.getToggles();
    const postJudgeGuard = this.guardActiveExecutingIsolated(input.threadId, runtime);
    if (postJudgeGuard) return postJudgeGuard;
    snap = this.deps.store.getThread(input.threadId);

    const isShortAnaphora = trimmed.length < 18 && SHORT_FOLLOWUP_RE.test(trimmed);

    if ((snap.phase === "awaiting_fix" || snap.phase === "verifying") && NO_EDIT_OR_EXPLAIN_RE.test(trimmed)) {
      return this.proceedReadOnlyGuard({
        threadId: input.threadId,
        phase: snap.phase,
        judged,
        runtime,
        autoRouteEnabled: toggles.autoRoute,
        hasExistingProject,
        now,
      });
    }

    // If awaiting_acceptance receives read-only/no-edit planning, rework feedback, or an unrelated topic shift:
    if (snap.phase === "awaiting_acceptance" && snap.isolatedTask?.workerThreadId) {
      const card = snap.isolatedTask;
      const workerId = card.workerThreadId;
      if (NO_EDIT_OR_EXPLAIN_RE.test(trimmed)) {
        if (toggles.clarify && (judged.intentClarity === "ambiguous_needs_plan" || PLAN_INTENT_RE.test(trimmed))) {
          snap = this.acceptIsolated(input.botId, input.threadId);
          return this.enterClarifyingPhase({
            threadId: input.threadId,
            text: input.text,
            savedAtTurn: snap.turnsSinceFreshOrCompact,
            volatileInstruction: clarifyingProtocol,
            judged,
            runtime,
            autoRouteEnabled: toggles.autoRoute,
            hasExistingProject,
            now,
          });
        }
        return this.proceedReadOnlyGuard({
          threadId: input.threadId,
          phase: snap.phase,
          judged,
          runtime,
          autoRouteEnabled: toggles.autoRoute,
          hasExistingProject,
          now,
        });
      }
      if (!isShortAnaphora && judged.topicShiftP >= thresholds.topicShiftMinConfidence) {
        // User clearly moved on to another task -> accept & close out the awaiting session quietly, then continue to auto_fresh.
        snap = this.acceptIsolated(input.botId, input.threadId);
      } else {
        // User supplied acceptance revision feedback -> 0ms rework on the retained worker.
        this.bumpVerifyGen(input.threadId);
        const reworkDecision = this.makeDecision({
          now,
          judged,
          action: "verify_rework",
          policy: snap.lastTurnPolicy,
          verificationTier: card.verificationTier ?? "full_signoff",
        });
        const runningCard: IsolatedTaskCardState = {
          ...card,
          status: "running",
          blockerSummary: undefined,
          verificationRound: 0,
          updatedAt: now,
        };
        this.deps.store.patchThread(input.threadId, {
          phase: "executing_isolated",
          isolatedTask: runningCard,
          lastDecision: reworkDecision,
        });
        this.deps.store.recordMetric("isolatedResumedCount", 1);
        this.deps.store.recordMetric("verifyUserReworkCount", 1);
        this.deps.judge.emitDecisionInspector(input.threadId, reworkDecision);
        this.emitState(input.threadId);
        this.emitIsolatedTelemetry({
          botId: input.botId,
          mainThreadId: input.threadId,
          snap,
          outcome: "rejected_rework",
          phase: "awaiting_acceptance",
          action: "verify_rework",
          now,
        });

        const reworkText = [
          "[User Acceptance Feedback — Revise Deliverable]",
          "Address the user's feedback directly in the existing workspace files, verify syntax and behavior, and return an updated summary.",
          "",
          input.text,
        ].join("\n");
        const resumed = await this.deps.sendToWorker({
          botId: input.botId,
          workerThreadId: workerId,
          text: reworkText,
          policy: snap.lastTurnPolicy,
        });
        if (resumed) {
          return {
            kind: "handled_by_worker",
            planReadOnly: false,
            workerThreadId: workerId,
            decision: reworkDecision,
            policy: snap.lastTurnPolicy,
          };
        }
        snap = this.deps.store.patchThread(input.threadId, { phase: "direct", isolatedTask: null });
        this.emitState(input.threadId);
      }
    }

    // Explicit `/verify` in direct mode: run L1 deterministic checks on cwd & perform read-only audit in main thread.
    if (snap.phase === "direct" && SLASH_VERIFY_RE.test(trimmed)) {
      const cwd = this.deps.getWorkspaceDir?.(input.botId, input.threadId);
      const userReqs = snap.planAnchor?.userRequirements?.length
        ? snap.planAnchor.userRequirements
        : recentExchanges
            .filter((e) => e.role === "user")
            .slice(-4)
            .map((e) => e.text);
      const criteria = snap.planAnchor?.acceptanceCriteria ?? extractAcceptanceCriteria(snap.planAnchor?.planText ?? "", userReqs);
      const l1 = await runL1DeterministicChecks({
        cwd,
        replyText: `${input.text}\n${recentExchanges
          .slice(-2)
          .map((e) => e.text)
          .join("\n")}`,
        tier: "full_signoff",
        acceptanceCriteria: criteria,
        userRequirements: userReqs,
        requireDiff: false,
      });
      const verifyInstruction = [
        "Read-only verification mode (/verify) is active for this turn. Do NOT modify workspace files.",
        "Review the workspace deliverables against recent requirements and report a concise verification verdict, checks passed, and any concrete gaps.",
        `L1 deterministic check snapshot: ${JSON.stringify(l1.checks)}`,
      ].join(" ");
      const policy = this.buildPolicy({
        phase: "direct",
        planReadOnly: true,
        volatileInstruction: verifyInstruction,
        scope: "intra_thread",
        judged,
        runtime,
        autoRouteEnabled: toggles.autoRoute,
        hasExistingProject,
      });
      const decision = this.makeDecision({
        now,
        judged,
        action: "manual_verify",
        policy,
        verificationTier: "full_signoff",
      });
      this.deps.store.patchThread(input.threadId, { lastDecision: decision, lastTurnPolicy: policy });
      this.deps.judge.emitDecisionInspector(input.threadId, decision);
      return {
        kind: "proceed",
        planReadOnly: true,
        volatileInstruction: verifyInstruction,
        decision,
        policy,
      };
    }

    const hasExplicitExecuteCommand =
      snap.phase === "clarifying" &&
      !NO_EDIT_OR_EXPLAIN_RE.test(input.text) &&
      judged.clarifyAction !== "exit_to_direct" &&
      judged.topicShiftP < thresholds.topicShiftMinConfidence &&
      EXPLICIT_EXECUTE_COMMAND_RE.test(input.text);

    const isPlanConfirmed =
      hasExplicitExecuteCommand ||
      (snap.phase === "clarifying" && snap.clarifyingRounds <= 1
        ? judged.planConfirmedP >= 0.8 ||
          (judged.clarifyAction === "confirm_and_execute" &&
            judged.planConfirmedP >= 0.65 &&
            judged.needsIsolatedExecP >= ISOLATED_EXEC_MIN_CONFIDENCE)
        : judged.planConfirmedP >= thresholds.planConfirmMinConfidence ||
          (judged.clarifyAction === "confirm_and_execute" && judged.planConfirmedP >= 0.55));

    // Stage 4 (2A): High-confidence topic shift triggers in-window Start fresh when idle or when abandoning an unconfirmed clarifying session.
    const inAbandonableClarify = snap.phase === "clarifying" && !isPlanConfirmed;
    const isConfirmingAnchoredPlan =
      snap.phase === "direct" &&
      Boolean(snap.planAnchor?.planText.trim()) &&
      snap.turnsSinceFreshOrCompact - (snap.planAnchor?.savedAtTurn ?? 0) <= 3 &&
      PLAN_REFERENCE_RE.test(input.text);
    if (
      toggles.autoFresh &&
      (snap.phase === "direct" || inAbandonableClarify) &&
      snap.turnsSinceFreshOrCompact >= 1 &&
      recentExchanges.length >= 2 &&
      !isShortAnaphora &&
      !isConfirmingAnchoredPlan &&
      judged.topicShiftP >= thresholds.topicShiftMinConfidence
    ) {
      const priorSummary = buildPriorContextSummary(recentExchanges);
      const divider = this.deps.startFresh(input.botId, input.threadId);
      if (divider) {
        const banner: AutoFreshBannerMeta = {
          threadId: input.threadId,
          dividerMessageId: divider.id,
          originalUserText: input.text,
          priorSummary,
          createdAt: now,
        };
        const preservedAnchor = snap.planAnchor?.planText.trim() ? { ...snap.planAnchor, savedAtTurn: 0 } : null;
        const freshJudge =
          snap.phase === "clarifying" &&
          judged.intentClarity === "ambiguous_needs_plan" &&
          judged.clarityP >= thresholds.clarifyMinConfidence
            ? await this.deps.judge.decidePreTurn({
                botId: input.botId,
                threadId: input.threadId,
                message: input.text,
                phase: "direct",
                clarifyingRounds: 0,
                turnsSinceFreshOrCompact: 0,
                contextUsagePct: 0,
                hasWorkspaceDiff,
                ...(hasExistingProject !== undefined ? { hasExistingProject } : {}),
                hasIsolatedExecutionActive: false,
                recentExchanges: [],
              })
            : judged;

        const postFreshGuard = this.guardActiveExecutingIsolated(input.threadId, runtime);
        if (postFreshGuard) return postFreshGuard;

        const willEnterClarifying =
          toggles.clarify &&
          freshJudge.intentClarity === "ambiguous_needs_plan" &&
          freshJudge.clarityP >= thresholds.clarifyMinConfidence;

        const freshPolicy = this.buildPolicy({
          phase: willEnterClarifying ? "clarifying" : "direct",
          planReadOnly: willEnterClarifying,
          ...(willEnterClarifying ? { volatileInstruction: clarifyingProtocol } : {}),
          scope: "fresh_turn",
          judged: freshJudge,
          runtime,
          autoRouteEnabled: toggles.autoRoute,
          hasExistingProject,
        });
        const decision = this.makeDecision({ now, judged, action: "auto_fresh", policy: freshPolicy });

        this.deps.store.patchThread(input.threadId, {
          phase: "direct",
          clarifyingRounds: 0,
          turnsSinceFreshOrCompact: 0,
          autoFresh: banner,
          lastDecision: decision,
          lastTurnPolicy: freshPolicy,
          planAnchor: preservedAnchor,
          abandonedTriggerTexts: [],
        });
        this.deps.store.recordMetric("autoFreshTotalCount", 1);
        this.deps.judge.emitDecisionInspector(input.threadId, decision);
        this.emitState(input.threadId);

        if (willEnterClarifying) {
          this.deps.store.patchThread(input.threadId, {
            phase: "clarifying",
            clarifyingRounds: 1,
            planAnchor: {
              userRequirements: [cleanExchangeText(input.text, 280)],
              planText: "",
              savedAtTurn: 0,
              updatedAt: now,
            },
          });
          this.deps.store.recordMetric("clarifyTotalCount", 1);
          this.emitState(input.threadId);
          return {
            kind: "proceed",
            planReadOnly: true,
            volatileInstruction: clarifyingProtocol,
            autoFreshDividerId: divider.id,
            decision,
            policy: freshPolicy,
          };
        }
        const { verificationTier: freshTier } = this.resolveTierContext({
          verifyEnabled: toggles.verify,
          text: input.text,
          recentExchanges: [],
          planAnchor: null,
          judged: freshJudge,
        });
        const allowFreshIsolated =
          freshTier === "full_signoff" ||
          freshJudge.forceVerify === true ||
          freshJudge.taskDifficulty === "deep_reasoning";
        if (
          toggles.isolatedExec &&
          freshJudge.intentClarity === "clear_actionable" &&
          freshJudge.needsIsolatedExecP >= ISOLATED_EXEC_MIN_CONFIDENCE &&
          allowFreshIsolated &&
          !NO_EDIT_OR_EXPLAIN_RE.test(input.text)
        ) {
          const spawnedOutcome = await this.trySpawnIsolated({
            botId: input.botId,
            threadId: input.threadId,
            text: input.text,
            recentExchanges: [],
            planAnchor: null,
            judged: freshJudge,
            runtime,
            autoRouteEnabled: toggles.autoRoute,
            now,
            prevPhase: "direct",
            prevClarifyingRounds: 0,
            autoFreshDividerId: divider.id,
            hasExistingProject,
          });
          if (spawnedOutcome) {
            this.deps.store.patchThread(input.threadId, { planAnchor: null });
            this.emitState(input.threadId);
            return spawnedOutcome;
          }
        }
        return {
          kind: "proceed",
          planReadOnly: false,
          autoFreshDividerId: divider.id,
          decision,
          policy: freshPolicy,
        };
      }
    }

    // Stage 2 (1B + 2 + 1A): In clarifying phase, check if user confirmed the plan.
    if (snap.phase === "clarifying") {
      if (isPlanConfirmed) {
        const meets1BGate =
          snap.clarifyingRounds >= thresholds.isolatedMinClarifyingRounds ||
          snap.turnsSinceFreshOrCompact >= thresholds.isolatedMinTurns ||
          (usage.pct !== null && usage.pct >= thresholds.isolatedMinContextPct);

        if (toggles.isolatedExec && (judged.needsIsolatedExecP >= ISOLATED_EXEC_MIN_CONFIDENCE || meets1BGate)) {
          const spawnedOutcome = await this.trySpawnIsolated({
            botId: input.botId,
            threadId: input.threadId,
            text: input.text,
            recentExchanges,
            planAnchor: this.resolvePlanAnchorForSpawn(snap, "clarifying", judged.topicShiftP, input.text),
            judged,
            runtime,
            autoRouteEnabled: toggles.autoRoute,
            now,
            prevPhase: "clarifying",
            prevClarifyingRounds: snap.clarifyingRounds,
            hasExistingProject,
          });
          if (spawnedOutcome) return spawnedOutcome;
        }

        const policy = this.buildPolicy({
          phase: "direct",
          planReadOnly: false,
          scope: "intra_thread",
          judged,
          runtime,
          autoRouteEnabled: toggles.autoRoute,
          hasExistingProject,
        });
        const decision = this.makeDecision({ now, judged, action: "exit_clarifying_direct", policy });
        this.deps.store.patchThread(input.threadId, {
          phase: "direct",
          clarifyingRounds: 0,
          lastDecision: decision,
          lastTurnPolicy: policy,
        });
        this.deps.judge.emitDecisionInspector(input.threadId, decision);
        this.emitState(input.threadId);
        return { kind: "proceed", planReadOnly: false, decision, policy };
      }

      const shouldExitClarifying =
        judged.clarifyAction === "exit_to_direct" ||
        (judged.clarifyAction !== undefined &&
          typeof judged.clarifyExitP === "number" &&
          judged.clarifyExitP >= 0.25 &&
          (judged.clarifyContinueP ?? 0) < 0.5) ||
        (judged.clarifyAction === undefined &&
          (judged.topicShiftP >= 0.65 ||
            (judged.intentClarity !== "ambiguous_needs_plan" && judged.clarityP >= 0.75 && judged.topicShiftP >= 0.4)));
      if (shouldExitClarifying) {
        const policy = this.buildPolicy({
          phase: "direct",
          planReadOnly: false,
          scope: "intra_thread",
          judged,
          runtime,
          autoRouteEnabled: toggles.autoRoute,
          hasExistingProject,
        });
        const decision = this.makeDecision({ now, judged, action: "exit_clarifying_direct", policy });
        this.deps.store.patchThread(input.threadId, {
          phase: "direct",
          clarifyingRounds: 0,
          lastDecision: decision,
          lastTurnPolicy: policy,
        });
        this.deps.judge.emitDecisionInspector(input.threadId, decision);
        this.emitState(input.threadId);
        return { kind: "proceed", planReadOnly: false, decision, policy };
      }

      // Continue clarifying in read-only plan mode.
      const policy = this.buildPolicy({
        phase: "clarifying",
        planReadOnly: true,
        volatileInstruction: clarifyingProtocol,
        scope: "intra_thread",
        judged,
        runtime,
        autoRouteEnabled: toggles.autoRoute,
        hasExistingProject,
      });
      const decision = this.makeDecision({ now, judged, action: "stay_clarifying", policy });
      const cleanedReq = cleanExchangeText(input.text, 280);
      const prevReqs = snap.planAnchor?.userRequirements ?? [];
      const nextReqs =
        cleanedReq && prevReqs[prevReqs.length - 1] !== cleanedReq ? [...prevReqs, cleanedReq].slice(-6) : prevReqs;
      this.deps.store.patchThread(input.threadId, {
        phase: "clarifying",
        clarifyingRounds: snap.clarifyingRounds + 1,
        planAnchor: {
          userRequirements: nextReqs,
          planText: snap.planAnchor?.planText ?? "",
          ...(snap.planAnchor?.acceptanceCriteria ? { acceptanceCriteria: snap.planAnchor.acceptanceCriteria } : {}),
          savedAtTurn: snap.turnsSinceFreshOrCompact,
          updatedAt: now,
        },
        lastDecision: decision,
        lastTurnPolicy: policy,
      });
      this.deps.judge.emitDecisionInspector(input.threadId, decision);
      this.emitState(input.threadId);
      return {
        kind: "proceed",
        planReadOnly: true,
        volatileInstruction: clarifyingProtocol,
        decision,
        policy,
      };
    }

    // Stage 1: Enter read-only clarifying mode only on broad/underspecified goals from direct mode.
    if (
      snap.phase === "direct" &&
      toggles.clarify &&
      judged.intentClarity === "ambiguous_needs_plan" &&
      judged.clarityP >= thresholds.clarifyMinConfidence
    ) {
      return this.enterClarifyingPhase({
        threadId: input.threadId,
        text: input.text,
        savedAtTurn: snap.turnsSinceFreshOrCompact,
        volatileInstruction: clarifyingProtocol,
        judged,
        runtime,
        autoRouteEnabled: toggles.autoRoute,
        hasExistingProject,
        now,
      });
    }

    const planAnchor = this.resolvePlanAnchorForSpawn(snap, "direct", judged.topicShiftP, input.text);
    const { activePolicy, verificationTier: directVerificationTier } = this.resolveTierContext({
      verifyEnabled: toggles.verify,
      text: input.text,
      recentExchanges,
      planAnchor,
      judged,
    });
    const guardrail = runtime?.driverKind
      ? activePolicy.engineGuardrails.find((g) => g.driverKind === runtime.driverKind)
      : undefined;
    const isFreshEmptyDirectTurn =
      snap.turnsSinceFreshOrCompact === 0 &&
      recentExchanges.length === 0 &&
      !planAnchor &&
      (usage.pct ?? 0) < thresholds.isolatedMinContextPct;
    const isHighSignalIsolatedTurn =
      directVerificationTier === "full_signoff" ||
      judged.forceVerify === true ||
      judged.taskDifficulty === "deep_reasoning";
    const preferInlineForCache =
      guardrail?.preferInlineCheckpointBelowPct !== undefined &&
      !planAnchor &&
      !isHighSignalIsolatedTurn &&
      (usage.pct ?? 0) < guardrail.preferInlineCheckpointBelowPct;
    const allowDirectIsolated =
      isHighSignalIsolatedTurn || (!isFreshEmptyDirectTurn && !preferInlineForCache);

    // Current-turn isolated execution from direct mode (after abandon/stop, after side-topic, or direct multi-step task).
    if (
      snap.phase === "direct" &&
      toggles.isolatedExec &&
      judged.intentClarity === "clear_actionable" &&
      judged.needsIsolatedExecP >= ISOLATED_EXEC_MIN_CONFIDENCE &&
      allowDirectIsolated &&
      !NO_EDIT_OR_EXPLAIN_RE.test(input.text)
    ) {
      const spawnedOutcome = await this.trySpawnIsolated({
        botId: input.botId,
        threadId: input.threadId,
        text: input.text,
        recentExchanges,
        planAnchor,
        judged,
        runtime,
        autoRouteEnabled: toggles.autoRoute,
        now,
        prevPhase: "direct",
        prevClarifyingRounds: 0,
        hasExistingProject,
      });
      if (spawnedOutcome) return spawnedOutcome;
    }

    // Standard direct turn: preserve prompt cache by only tuning effort/variant intra-thread (or tier if turn 0).
    const directScope = snap.turnsSinceFreshOrCompact === 0 && recentExchanges.length === 0 ? "fresh_turn" : "intra_thread";
    const policy = this.buildPolicy({
      phase: "direct",
      planReadOnly: false,
      scope: directScope,
      judged,
      runtime,
      autoRouteEnabled: toggles.autoRoute,
      hasExistingProject,
    });
    const decision = this.makeDecision({ now, judged, action: "passthrough", policy });
    this.deps.store.patchThread(input.threadId, { lastDecision: decision, lastTurnPolicy: policy });
    this.deps.judge.emitDecisionInspector(input.threadId, decision);
    return { kind: "proceed", planReadOnly: false, decision, policy };
  }

  onChildProgress(input: { workerThreadId: string; checklist?: string | null; stepLine?: string }): void {
    const snap = this.deps.store.findMainByWorker(input.workerThreadId);
    if (!snap?.isolatedTask) return;
    const prevSteps = snap.isolatedTask.recentSteps;
    const steps =
      input.stepLine && prevSteps[prevSteps.length - 1] !== input.stepLine
        ? [...prevSteps.slice(-7), input.stepLine]
        : prevSteps;
    const nextCard: IsolatedTaskCardState = {
      ...snap.isolatedTask,
      ...(input.checklist !== undefined ? { checklist: input.checklist } : {}),
      recentSteps: steps,
      updatedAt: this.now(),
    };
    this.deps.store.setIsolatedTask(snap.threadId, nextCard);
    this.emitState(snap.threadId);
  }

  async afterTurn(input: {
    botId: string;
    threadId: string;
    ok: boolean;
    stopped: boolean;
    replyText: string;
    errorText?: string;
    isAutomatedOrInternal?: boolean;
  }): Promise<void> {
    const toggles = this.deps.store.getToggles();
    const parentSnap = this.deps.store.findMainByWorker(input.threadId);
    if (!parentSnap?.isolatedTask && !this.deps.store.isBotEnabled(input.botId)) return;

    if (parentSnap?.isolatedTask) {
      const mainThreadId = parentSnap.threadId;
      const workerThreadId = input.threadId;
      const now = this.now();
      const wasStoppedByUser = input.stopped || parentSnap.isolatedTask.status === "stopped";

      if (input.ok && !wasStoppedByUser) {
        const tier: VerificationTier = toggles.verify ? (parentSnap.isolatedTask.verificationTier ?? "checkpoint") : "none";
        if (tier === "none") {
          const summary = (input.replyText.trim() || "Isolated execution completed.").slice(0, 3_500);
          this.closeCompletedWorker({
            botId: input.botId,
            mainThreadId,
            card: parentSnap.isolatedTask,
            summary,
            workerThreadId,
            report: null,
            now,
            baseTurns: parentSnap.turnsSinceFreshOrCompact,
            postNotice: true,
          });
          await this.maybeScheduleWarmCompact(input.botId, mainThreadId, true);
          return;
        }

        await this.runVerificationCycle({
          botId: input.botId,
          mainThreadId,
          workerThreadId,
          card: parentSnap.isolatedTask,
          summaryText: input.replyText,
          requireDiff: true,
          postNoticeOnPass: true,
        });
        return;
      }

      const blocker = wasStoppedByUser ? undefined : (input.errorText || input.replyText || "Execution failed.").slice(0, 600);
      const retainedCard: IsolatedTaskCardState = {
        ...parentSnap.isolatedTask,
        status: wasStoppedByUser ? "stopped" : "awaiting_fix",
        blockerSummary: blocker,
        updatedAt: now,
      };
      this.deps.store.patchThread(mainThreadId, {
        phase: "awaiting_fix",
        isolatedTask: retainedCard,
      });
      this.emitState(mainThreadId);
      this.emitIsolatedTelemetry({
        botId: input.botId,
        mainThreadId,
        snap: parentSnap,
        outcome: wasStoppedByUser ? "stopped" : "failed",
        now,
      });
      return;
    }

    if (input.isAutomatedOrInternal || !input.ok || input.stopped) return;

    const snap = this.deps.store.getThread(input.threadId);
    const nextTurns = snap.turnsSinceFreshOrCompact + 1;
    const trimmedReply = input.replyText.trim();
    if (snap.phase === "clarifying" && trimmedReply) {
      const userRequirements = snap.planAnchor?.userRequirements ?? [];
      const acceptanceCriteria = extractAcceptanceCriteria(trimmedReply, userRequirements);
      this.deps.store.patchThread(input.threadId, {
        turnsSinceFreshOrCompact: nextTurns,
        planAnchor: {
          userRequirements,
          planText: trimmedReply,
          ...(acceptanceCriteria.length > 0 ? { acceptanceCriteria } : {}),
          savedAtTurn: nextTurns,
          updatedAt: this.now(),
        },
      });
    } else if (snap.planAnchor && nextTurns - snap.planAnchor.savedAtTurn > 3 && snap.phase !== "awaiting_acceptance" && snap.phase !== "executing_isolated") {
      this.deps.store.patchThread(input.threadId, {
        turnsSinceFreshOrCompact: nextTurns,
        planAnchor: null,
      });
    } else {
      this.deps.store.patchThread(input.threadId, { turnsSinceFreshOrCompact: nextTurns });
    }
    if (snap.phase !== "clarifying" && snap.phase !== "awaiting_acceptance" && snap.phase !== "verifying" && snap.phase !== "executing_isolated") {
      await this.maybeScheduleWarmCompact(input.botId, input.threadId, false);
    }
  }

  private async maybeScheduleWarmCompact(botId: string, threadId: string, afterIsolatedClosure: boolean): Promise<void> {
    const toggles = this.deps.store.getToggles();
    if (!toggles.warmCompact) return;
    const thresholds = this.activeThresholds();
    const snap = this.deps.store.getThread(threadId);
    const usage = this.deps.getContextUsagePct(botId, threadId);
    if (!usage.instanceId) return;

    const meetsThreshold =
      (usage.pct !== null && usage.pct >= thresholds.warmCompactMinPct) ||
      snap.turnsSinceFreshOrCompact >= thresholds.warmCompactMinTurns;
    if (!meetsThreshold) return;

    let phaseCompletedP = afterIsolatedClosure ? 1 : 0;
    if (!afterIsolatedClosure) {
      const res = await this.deps.judge.decidePostTurnPhaseCompleted({
        botId,
        threadId,
        turnsSinceFreshOrCompact: snap.turnsSinceFreshOrCompact,
        contextUsagePct: usage.pct,
        recentExchanges: this.deps.getRecentExchanges(threadId),
      });
      phaseCompletedP = res.phaseCompletedP;
    }

    if (phaseCompletedP < thresholds.phaseCompleteMinConfidence) return;
    this.deps.scheduleWarmCompact({ botId, threadId, instanceId: usage.instanceId }, usage.tokens);
    this.deps.store.patchThread(threadId, { turnsSinceFreshOrCompact: 0 });
  }

  acceptIsolated(botId: string, mainThreadId: string): ThreadLifecycleSnapshot {
    const snap = this.deps.store.getThread(mainThreadId);
    const card = snap.isolatedTask;
    this.bumpVerifyGen(mainThreadId);
    if (!card) return snap;

    const now = this.now();
    this.preRunBaselines.delete(card.workerThreadId);
    this.deps.deleteWorkerTask(botId, card.workerThreadId);

    const acceptedCard: IsolatedTaskCardState = {
      ...card,
      status: "completed",
      updatedAt: now,
    };
    const decision: SessionLifecycleDecision = {
      at: now,
      layer: "layer0",
      provider: "state_machine",
      latencyMs: 0,
      intentClarity: "clear_small",
      clarityP: 1,
      topicShiftP: 0,
      ...(card.verificationTier ? { verificationTier: card.verificationTier } : {}),
      action: "accept_and_close",
    };
    this.deps.store.patchThread(mainThreadId, {
      phase: "direct",
      clarifyingRounds: 0,
      isolatedTask: acceptedCard,
      planAnchor: null,
      abandonedTriggerTexts: [],
      lastDecision: decision,
    });
    this.deps.store.recordMetric("isolatedSuccessCount", 1);
    this.deps.store.recordMetric("verifyUserAcceptedCount", 1);
    this.deps.judge.emitDecisionInspector(mainThreadId, decision);
    const nextSnap = this.emitState(mainThreadId);
    this.emitIsolatedTelemetry({
      botId,
      mainThreadId,
      snap: nextSnap,
      outcome: "accepted",
      phase: "awaiting_acceptance",
      action: "accept_and_close",
      now,
    });
    void this.maybeScheduleWarmCompact(botId, mainThreadId, true).catch(() => {});
    return nextSnap;
  }

  async reverifyIsolated(botId: string, mainThreadId: string): Promise<ThreadLifecycleSnapshot> {
    const snap = this.deps.store.getThread(mainThreadId);
    const card = snap.isolatedTask;
    if (!card?.workerThreadId || (card.status !== "awaiting_acceptance" && card.status !== "awaiting_fix")) {
      return snap;
    }
    const postNoticeOnPass = !card.summary;
    return this.runVerificationCycle({
      botId,
      mainThreadId,
      workerThreadId: card.workerThreadId,
      card: {
        ...card,
        verificationTier: card.verificationTier && card.verificationTier !== "none" ? card.verificationTier : "full_signoff",
      },
      summaryText: card.summary ?? "",
      requireDiff: false,
      postNoticeOnPass,
    });
  }

  skipClarify(threadId: string): ThreadLifecycleSnapshot {
    const snap = this.deps.store.getThread(threadId);
    if (snap.phase === "clarifying") {
      this.deps.store.recordMetric("clarifySkippedCount", 1);
    }
    this.deps.store.patchThread(threadId, { phase: "direct", clarifyingRounds: 0 });
    return this.emitState(threadId);
  }

  /** Returns the active non-terminal isolated worker for `mainThreadId`, or `null`. */
  getActiveWorker(mainThreadId: string): ActiveIsolatedWorkerInfo | null {
    if (!mainThreadId) return null;
    const snap = this.deps.store.getThread(mainThreadId);
    const card = snap.isolatedTask;
    if (!card?.workerThreadId || !isNonTerminalIsolatedStatus(card.status)) {
      return null;
    }
    return {
      mainThreadId: card.mainThreadId || mainThreadId,
      workerThreadId: card.workerThreadId,
      status: card.status,
      phase: snap.phase,
      updatedAt: card.updatedAt,
    };
  }

  /** Propagates parent-thread interruption to any active non-terminal isolated worker via `stopIsolated`. */
  async onParentInterrupted(botId: string, mainThreadId: string): Promise<ParentInterruptResult> {
    if (!botId || !mainThreadId) {
      return { interrupted: false, workerThreadId: null, snapshot: null };
    }
    const active = this.getActiveWorker(mainThreadId);
    if (!active) {
      return { interrupted: false, workerThreadId: null, snapshot: null };
    }
    const snapshot = await this.stopIsolated(botId, mainThreadId);
    return {
      interrupted: true,
      workerThreadId: active.workerThreadId,
      snapshot,
    };
  }

  onManualFreshStart(threadId: string, botId?: string): ThreadLifecycleSnapshot {
    const snap = this.deps.store.getThread(threadId);
    const card = snap.isolatedTask;
    this.bumpVerifyGen(threadId);
    if (card?.workerThreadId) {
      this.preRunBaselines.delete(card.workerThreadId);
    }
    if (card?.workerThreadId && botId && isNonTerminalIsolatedStatus(card.status)) {
      void this.deps.interruptWorker(botId, card.workerThreadId).catch(() => {});
      this.deps.deleteWorkerTask(botId, card.workerThreadId);
    }
    this.deps.store.patchThread(threadId, {
      phase: "direct",
      clarifyingRounds: 0,
      turnsSinceFreshOrCompact: 0,
      isolatedTask: null,
      autoFresh: null,
      planAnchor: null,
      abandonedTriggerTexts: [],
    });
    return this.emitState(threadId);
  }

  async stopIsolated(botId: string, mainThreadId: string): Promise<ThreadLifecycleSnapshot> {
    const snap = this.deps.store.getThread(mainThreadId);
    const card = snap.isolatedTask;
    if (card?.workerThreadId && isNonTerminalIsolatedStatus(card.status)) {
      const now = this.now();
      this.bumpVerifyGen(mainThreadId);
      this.deps.store.patchThread(mainThreadId, {
        phase: "awaiting_fix",
        isolatedTask: { ...card, status: "stopped", blockerSummary: undefined, updatedAt: now },
      });
      this.emitState(mainThreadId);
      this.emitIsolatedTelemetry({ botId, mainThreadId, snap, outcome: "stopped", now });
      await this.deps.interruptWorker(botId, card.workerThreadId);
    }
    return this.deps.store.getThread(mainThreadId);
  }

  abandonIsolated(botId: string, mainThreadId: string): ThreadLifecycleSnapshot {
    const snap = this.deps.store.getThread(mainThreadId);
    const card = snap.isolatedTask;
    if (card?.workerThreadId && isNonTerminalIsolatedStatus(card.status)) {
      const now = this.now();
      this.bumpVerifyGen(mainThreadId);
      this.preRunBaselines.delete(card.workerThreadId);
      void this.deps.interruptWorker(botId, card.workerThreadId).catch(() => {});
      this.deps.deleteWorkerTask(botId, card.workerThreadId);
      const trigger = card.triggerText?.trim();
      const prevAbandoned = snap.abandonedTriggerTexts ?? [];
      const nextAbandoned =
        trigger && !prevAbandoned.includes(trigger) ? [...prevAbandoned, trigger].slice(-4) : prevAbandoned;
      this.deps.store.patchThread(mainThreadId, {
        phase: "direct",
        clarifyingRounds: 0,
        isolatedTask: { ...card, status: "abandoned", updatedAt: now },
        ...(snap.phase === "awaiting_acceptance" ? { planAnchor: null } : {}),
        abandonedTriggerTexts: nextAbandoned,
      });
      this.emitIsolatedTelemetry({ botId, mainThreadId, snap, outcome: "abandoned", now });
    }
    return this.emitState(mainThreadId);
  }

  async undoAutoFresh(botId: string, threadId: string): Promise<{ ok: boolean; snapshot: ThreadLifecycleSnapshot }> {
    const snap = this.deps.store.getThread(threadId);
    const banner = snap.autoFresh;
    if (!banner || banner.undone) {
      return { ok: false, snapshot: snap };
    }
    this.deps.store.recordMetric("autoFreshUndoneCount", 1);
    this.deps.store.setAutoFresh(threadId, { ...banner, undone: true });
    this.emitState(threadId);
    const combinedPrompt = banner.priorSummary
      ? `[Prior context restored by user]\n${banner.priorSummary}\n\n[Request]\n${banner.originalUserText}`
      : banner.originalUserText;
    await this.deps.replayWithPriorContext({ botId, threadId, text: combinedPrompt });
    return { ok: true, snapshot: this.deps.store.getThread(threadId) };
  }

  sweepStaleWorkers(botResolver: (mainThreadId: string) => string | undefined): void {
    for (const { mainThreadId, workerThreadId } of this.deps.store.listStaleWorkers(this.now())) {
      this.bumpVerifyGen(mainThreadId);
      this.preRunBaselines.delete(workerThreadId);
      const botId = botResolver(mainThreadId);
      if (botId) {
        void this.deps.interruptWorker(botId, workerThreadId).catch(() => {});
        this.deps.deleteWorkerTask(botId, workerThreadId);
      }
      const snap = this.deps.store.getThread(mainThreadId);
      if (snap.isolatedTask) {
        this.deps.store.patchThread(mainThreadId, {
          phase: "direct",
          isolatedTask: { ...snap.isolatedTask, status: "abandoned", updatedAt: this.now() },
        });
      }
    }
  }
}
