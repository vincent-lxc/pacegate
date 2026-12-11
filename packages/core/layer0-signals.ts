import type {
  ExecutionKind,
  IntentClarity,
  LifecyclePhase,
  TaskDifficulty,
  VerificationPolicy,
  VerificationTier,
} from "../shared/contracts.ts";

export interface Layer0PreTurnDecision {
  intentClarity: IntentClarity;
  clarityP: number;
  topicShiftP: number;
  planConfirmedP: number;
  needsIsolatedExecP: number;
  taskDifficulty: TaskDifficulty;
  taskDifficultyP: number;
  executionKind?: ExecutionKind;
  verificationTier?: VerificationTier;
  verificationTierP?: number;
  forceVerify?: boolean;
  clarifyAction?: "continue_clarifying" | "confirm_and_execute" | "exit_to_direct";
  clarifyContinueP?: number;
}

export interface DeterministicTextSignals {
  trimmed: string;
  charCount: number;
  lineCount: number;
  hasCode: boolean;
  questionCount: number;
  hasActionVerb: boolean;
}

const SLASH_PLAN_RE = /^\/(?:plan|grill-me)\b/i;
export const SLASH_VERIFY_RE = /^\/verify\b/i;
const SLASH_DIRECT_PASSTHROUGH_RE = /^\/(?:compact|btw|new|fresh|clear|learn|help)\b/i;
const SHORT_ACK_OR_CONTINUE_RE =
  /^(?:ok|okay|yes|yep|yeah|sure|go ahead|continue|proceed|thanks|thank you|thx|ty|cool|nice|great|got it|好|好的|可以|行|继续|没问题|谢谢|明白|知道了)[!！.。?？\s]*$/i;
const SHORT_GREETING_OR_INTRO_RE =
  /^(?:(?:hi|hello|hey|yo|good (?:morning|afternoon|evening)|你好|您好|哈喽|嗨|在吗|在不在)[,，!！.。?？\s]*)+(?:(?:who are you|what can you do|introduce yourself|tell me about yourself|你是谁|你叫什么(?:名字)?|你能做什么|你会做什么|(?:请|简单)?介绍一下你自己)[!！.。?？\s]*)?$|^(?:who are you|what can you do|introduce yourself|tell me about yourself|你是谁|你叫什么(?:名字)?|你能做什么|你会做什么|(?:请|简单)?介绍一下你自己)[!！.。?？\s]*$/i;

export const ACCEPT_SIGNOFF_RE =
  /^(?:确认验收|验收通过|确认收口|通过验收|满意(?:[，,\s]*(?:收口|结束|完成))?|可以了(?:[，,\s]*(?:验收|收口|结束))|lgtm|accept(?:ed)?(?:\s+and\s+close)?|sign\s*off|approve(?:d)?(?:\s+and\s+close)?)[!！.。?？\s]*$/i;

export const FULL_SIGNOFF_HINT_RE =
  /(?:多角色|角色权限|权限系统|管理员[^\n]{0,40}(?:用户|员工|成员)|(?:用户|员工)[^\n]{0,40}管理员|租户|多端|多终端|桌面[^\n]{0,40}(?:手机|移动)|(?:手机|移动)[^\n]{0,40}桌面|390px|完整方案|整套方案|准备上线|正式上线|上线版本|上线验收|正式发布|最终版|定稿|完整验收|(?:端到端|e2e|全链路)\s*(?:完整)?(?:验收|签收)|production[- ]?ready|multi-?role|multi-?terminal|desktop\s+and\s+mobile|mobile\s+and\s+desktop|sign[- ]?off|full\s+release|acceptance\s+audit)/i;

export const EXPLICIT_FULL_SCOPE_RE =
  /(?:多角色|多端|多终端|桌面[^\n]{0,40}(?:手机|移动)|(?:手机|移动)[^\n]{0,40}桌面|390px|完整方案|整套方案|准备上线|正式上线|上线版本|正式发布|最终版|定稿|完整验收|production[- ]?ready|multi-?role|multi-?terminal|full\s+release)/i;

const DEEP_REASONING_HINT_RE =
  /(?:root[- ]?cause|race\s+condition|concurrency|deadlock|security\s+audit|architecture|multi-?tenant|multi-?role|排查根因|并发|竞态|死锁|安全审计|架构设计|多租户|多角色)/i;

export const CHECKPOINT_HINT_RE = /(?:原型|先搭|先做个|初步|草稿|中间版|demo|prototype|mvp|draft)/i;

const CODE_HINT_RE =
  /```|`[^`\n]+`|\b(?:function|const|let|class|import|def|SELECT|FROM|interface|async)\b|\w+\.(?:ts|tsx|js|jsx|py|go|rs|json|md|sh|yml|yaml|sql|css|html)\b|https?:\/\/|(^|\s)[~.]?\/[\w.-]+\//m;
const ACTION_VERB_RE =
  /(?:\b(?:build|fix|debug|implement|refactor|write|create|generate|deploy|install|run|test|analy[sz]e|review|compare|architect|migrate|optimize)\b|实现|重构|排查|调试|编写|创建|搭建|部署|优化|分析|对比|设计架构)/i;

export function extractTextSignals(message: string): DeterministicTextSignals {
  const trimmed = message.trim();
  const qMatches = trimmed.match(/[?？]/g);
  return {
    trimmed,
    charCount: trimmed.length,
    lineCount: trimmed ? trimmed.split("\n").length : 0,
    hasCode: CODE_HINT_RE.test(trimmed),
    questionCount: qMatches ? qMatches.length : 0,
    hasActionVerb: ACTION_VERB_RE.test(trimmed),
  };
}

/**
 * Evaluates 0ms Layer 0 rules before invoking remote or auxiliary deciders:
 * slash commands, unambiguous short greetings, and non-clarifying short acknowledgements.
 */
export function evaluateLayer0PreTurn(message: string, phase: LifecyclePhase): Layer0PreTurnDecision | null {
  const trimmed = message.trim();

  if (SLASH_VERIFY_RE.test(trimmed)) {
    return {
      intentClarity: "clear_actionable",
      clarityP: 1,
      topicShiftP: 0,
      planConfirmedP: 0,
      needsIsolatedExecP: 0,
      taskDifficulty: "complex",
      taskDifficultyP: 0.9,
      executionKind: "research_or_audit",
      verificationTier: "full_signoff",
      verificationTierP: 1,
      forceVerify: true,
    };
  }

  if (SLASH_PLAN_RE.test(trimmed)) {
    return {
      intentClarity: "ambiguous_needs_plan",
      clarityP: 1,
      topicShiftP: 0,
      planConfirmedP: 0,
      needsIsolatedExecP: 0,
      taskDifficulty: "complex",
      taskDifficultyP: 0.9,
      verificationTier: "none",
      verificationTierP: 1,
    };
  }

  if (SLASH_DIRECT_PASSTHROUGH_RE.test(trimmed)) {
    return {
      intentClarity: "clear_small",
      clarityP: 1,
      topicShiftP: 0,
      planConfirmedP: 0,
      needsIsolatedExecP: 0,
      taskDifficulty: "trivial",
      taskDifficultyP: 1,
      verificationTier: "none",
      verificationTierP: 1,
      clarifyAction: "exit_to_direct",
      clarifyContinueP: 0,
    };
  }

  if (phase !== "clarifying" && SHORT_ACK_OR_CONTINUE_RE.test(trimmed)) {
    return {
      intentClarity: "clear_small",
      clarityP: 0.95,
      topicShiftP: 0,
      planConfirmedP: 0,
      needsIsolatedExecP: 0,
      taskDifficulty: "trivial",
      taskDifficultyP: 0.98,
      executionKind: "interactive_or_coordination",
      verificationTier: "none",
      verificationTierP: 1,
    };
  }

  if (phase !== "clarifying" && SHORT_GREETING_OR_INTRO_RE.test(trimmed)) {
    return {
      intentClarity: "clear_small",
      clarityP: 0.96,
      topicShiftP: 0,
      planConfirmedP: 0,
      needsIsolatedExecP: 0,
      taskDifficulty: "trivial",
      taskDifficultyP: 0.98,
      executionKind: "interactive_or_coordination",
      verificationTier: "none",
      verificationTierP: 1,
    };
  }

  return null;
}

/**
 * Fallback task-difficulty heuristic when the edge/local decider is unavailable or skipped.
 */
export function fallbackDifficultyFromSignals(input: {
  message: string;
  intentClarity: IntentClarity;
  needsIsolatedExecP: number;
  hasWorkspaceDiff: boolean;
}): { difficulty: TaskDifficulty; confidence: number } {
  const s = extractTextSignals(input.message);
  if (input.intentClarity === "clear_small" && !s.hasCode && !s.hasActionVerb && s.charCount <= 120) {
    return { difficulty: "trivial", confidence: 0.85 };
  }
  if (
    input.needsIsolatedExecP >= 0.8 &&
    (DEEP_REASONING_HINT_RE.test(input.message) || s.charCount >= 350 || (input.hasWorkspaceDiff && s.charCount >= 180))
  ) {
    return { difficulty: "deep_reasoning", confidence: 0.72 };
  }
  if (s.hasCode || s.hasActionVerb || input.intentClarity === "ambiguous_needs_plan" || s.lineCount >= 5) {
    return { difficulty: "complex", confidence: 0.7 };
  }
  return { difficulty: "standard", confidence: 0.65 };
}

/** Fuses cloud verificationTier signal with deterministic maturity/complexity cues from user intent. */
export function resolveVerificationTier(input: {
  verifyEnabled: boolean;
  verificationPolicy?: VerificationPolicy;
  forceVerify?: boolean;
  message: string;
  planAnchorText?: string;
  planRequirements?: readonly string[];
  acceptanceCriteria?: readonly string[];
  cloudTier?: VerificationTier;
  cloudTierP?: number;
  taskDifficulty: TaskDifficulty;
  executionKind?: ExecutionKind;
}): VerificationTier {
  if (!input.verifyEnabled || input.verificationPolicy?.enabled === false) {
    return "none";
  }
  if (input.forceVerify) return "full_signoff";
  if (input.executionKind === "interactive_or_coordination") {
    return "none";
  }

  const minConf = input.verificationPolicy?.fullSignoffMinConfidence ?? 0.55;
  const userCorpus = [input.message, ...(input.planRequirements ?? [])].join("\n");
  const hasFullHint = FULL_SIGNOFF_HINT_RE.test(userCorpus);
  const hasExplicitFull = EXPLICIT_FULL_SCOPE_RE.test(userCorpus);
  const hasCheckpointHint = CHECKPOINT_HINT_RE.test(userCorpus);
  const criteriaGate =
    (!hasCheckpointHint || hasExplicitFull) &&
    (input.acceptanceCriteria?.length ?? 0) >= 6 &&
    input.taskDifficulty === "complex";

  if (
    (input.cloudTier === "full_signoff" && (input.cloudTierP ?? 0) >= minConf) ||
    input.taskDifficulty === "deep_reasoning" ||
    (hasFullHint && (!hasCheckpointHint || hasExplicitFull)) ||
    criteriaGate
  ) {
    return "full_signoff";
  }

  return "checkpoint";
}
