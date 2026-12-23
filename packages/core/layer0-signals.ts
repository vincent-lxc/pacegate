import type {
  ExecutionKind,
  IntentClarity,
  LifecyclePhase,
  StructuredLayer0Match,
  StructuredLayer0RuleSet,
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

/**
 * Minimal, domain-agnostic open-source reference Layer 0 rule set.
 * Host adapters may override or extend this via `SignalProvider.getLayer0Rules()`
 * or `HarnessPolicyBundle.layer0Rules` using structured string lists only (no regex).
 */
export const DEFAULT_LAYER0_RULES: StructuredLayer0RuleSet = {
  version: "pacehelm-l0-default-v1",
  verifyPrefixes: ["/verify"],
  planPrefixes: ["/plan"],
  directPassthroughPrefixes: ["/compact", "/new", "/fresh", "/clear", "/help"],
  shortAckExactPhrases: [
    "ok",
    "okay",
    "yes",
    "yep",
    "yeah",
    "sure",
    "go ahead",
    "continue",
    "proceed",
    "thanks",
    "thank you",
    "thx",
    "ty",
    "cool",
    "nice",
    "great",
    "got it",
    "好",
    "好的",
    "可以",
    "行",
    "继续",
    "没问题",
    "谢谢",
    "明白",
    "知道了",
  ],
  shortGreetingExactPhrases: [
    "hi",
    "hello",
    "hey",
    "yo",
    "good morning",
    "good afternoon",
    "good evening",
    "who are you",
    "what can you do",
    "introduce yourself",
    "tell me about yourself",
    "你好",
    "您好",
    "哈喽",
    "嗨",
    "在吗",
    "在不在",
    "你是谁",
    "你叫什么",
    "你叫什么名字",
    "你能做什么",
    "你会做什么",
    "介绍一下你自己",
    "请介绍一下你自己",
    "简单介绍一下你自己",
  ],
  fullSignoffKeywords: [
    "production-ready",
    "production ready",
    "multi-role",
    "multi-tenant",
    "sign-off",
    "sign off",
    "full release",
    "acceptance audit",
    "多角色",
    "角色权限",
    "权限系统",
    "多租户",
    "完整方案",
    "准备上线",
    "正式发布",
    "最终版",
    "定稿",
    "完整验收",
    "端到端完整验收",
  ],
  explicitFullScopeKeywords: [
    "production-ready",
    "production ready",
    "multi-role",
    "multi-tenant",
    "full release",
    "多角色",
    "完整方案",
    "准备上线",
    "正式发布",
    "最终版",
    "定稿",
    "完整验收",
  ],
  checkpointKeywords: ["demo", "prototype", "mvp", "draft", "原型", "先搭", "先做个", "初步", "草稿", "中间版"],
  deepReasoningKeywords: [
    "root-cause",
    "root cause",
    "race condition",
    "concurrency",
    "deadlock",
    "security audit",
    "architecture",
    "multi-tenant",
    "multi-role",
    "排查根因",
    "并发",
    "竞态",
    "死锁",
    "安全审计",
    "架构设计",
    "多租户",
    "多角色",
  ],
};

export const SLASH_VERIFY_RE = /^\/verify\b/i;

export const ACCEPT_SIGNOFF_RE =
  /^(?:确认验收|验收通过|确认收口|通过验收|满意(?:[，,\s]*(?:收口|结束|完成))?|可以了(?:[，,\s]*(?:验收|收口|结束))|lgtm|accept(?:ed)?(?:\s+and\s+close)?|sign\s*off|approve(?:d)?(?:\s+and\s+close)?)[!！.。?？\s]*$/i;

export const FULL_SIGNOFF_HINT_RE =
  /(?:多角色|角色权限|权限系统|租户|完整方案|准备上线|正式发布|最终版|定稿|完整验收|(?:端到端|e2e)\s*(?:完整)?(?:验收|签收)|production[- ]?ready|multi-?role|multi-?tenant|sign[- ]?off|full\s+release|acceptance\s+audit)/i;

export const EXPLICIT_FULL_SCOPE_RE =
  /(?:多角色|完整方案|准备上线|正式发布|最终版|定稿|完整验收|production[- ]?ready|multi-?role|multi-?tenant|full\s+release)/i;

export const CHECKPOINT_HINT_RE = /(?:原型|先搭|先做个|初步|草稿|中间版|demo|prototype|mvp|draft)/i;

const CODE_HINT_RE =
  /```|`[^`\n]+`|\b(?:function|const|let|class|import|def|SELECT|FROM|interface|async)\b|\w+\.(?:ts|tsx|js|jsx|py|go|rs|json|md|sh|yml|yaml|sql|css|html)\b|https?:\/\/|(^|\s)[~.]?\/[\w.-]+\//m;
const ACTION_VERB_RE =
  /(?:\b(?:build|fix|debug|implement|refactor|write|create|generate|deploy|install|run|test|analy[sz]e|review|compare|architect|migrate|optimize)\b|实现|重构|排查|调试|编写|创建|搭建|部署|优化|分析|对比|设计架构)/i;

const TRAILING_PUNCT_RE = /[,，!！.。?？\s]+$/g;
const LEADING_PUNCT_RE = /^[,，!！.。?？\s]+/g;

function normalizeExactPhrase(raw: string): string {
  return raw
    .trim()
    .toLowerCase()
    .replace(LEADING_PUNCT_RE, "")
    .replace(TRAILING_PUNCT_RE, "")
    .replace(/\s+/g, " ");
}

function isTokenBoundaryChar(ch: string | undefined): boolean {
  if (!ch) return true;
  return ch === " " || ch === "\t" || ch === "\n" || ch === "\r" || ch === ":" || ch === "：" || ch === "," || ch === "，";
}

function matchesStructuredPrefix(trimmedLower: string, prefixes: readonly string[] | undefined): boolean {
  if (!prefixes || prefixes.length === 0 || !trimmedLower) return false;
  for (const raw of prefixes) {
    const prefix = raw.trim().toLowerCase();
    if (!prefix) continue;
    if (trimmedLower === prefix) return true;
    if (trimmedLower.startsWith(prefix) && isTokenBoundaryChar(trimmedLower[prefix.length])) {
      return true;
    }
  }
  return false;
}

function matchesStructuredExactPhrase(normalizedLower: string, phrases: readonly string[] | undefined): boolean {
  if (!phrases || phrases.length === 0 || !normalizedLower) return false;
  for (const raw of phrases) {
    const target = normalizeExactPhrase(raw);
    if (target && normalizedLower === target) return true;
  }
  return false;
}

function matchesStructuredKeyword(lowerText: string, keywords: readonly string[] | undefined): boolean {
  if (!keywords || keywords.length === 0 || !lowerText) return false;
  for (const raw of keywords) {
    const keyword = raw.trim().toLowerCase();
    if (keyword && lowerText.includes(keyword)) return true;
  }
  return false;
}

function matchesStructuredRuleMatch(
  trimmedLower: string,
  normalizedLower: string,
  match: StructuredLayer0Match,
): boolean {
  return (
    matchesStructuredPrefix(trimmedLower, match.prefixes) ||
    matchesStructuredExactPhrase(normalizedLower, match.exactPhrases) ||
    matchesStructuredKeyword(trimmedLower, match.keywords)
  );
}

/** Matches compound short greeting + self-intro messages using structured phrase lists only (zero regex). */
function matchesGreetingPhrase(normalizedLower: string, phrases: readonly string[] | undefined): boolean {
  if (!phrases || phrases.length === 0 || !normalizedLower) return false;
  if (matchesStructuredExactPhrase(normalizedLower, phrases)) return true;
  // Handle simple two-part greeting+intro like "你好，你是谁" or "hi, who are you" using literal delimiter split.
  const parts = normalizedLower
    .split(/[,，!！.。?？]+/)
    .map((p) => p.trim())
    .filter(Boolean);
  if (parts.length >= 2 && parts.length <= 3) {
    return parts.every((part) => matchesStructuredExactPhrase(part, phrases));
  }
  return false;
}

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
 * Evaluates a host-supplied or default `StructuredLayer0RuleSet` deterministically in 0ms
 * using bounded literal prefixes, exact phrases, and keywords (never arbitrary regexes).
 */
export function evaluateStructuredLayer0(
  message: string,
  phase: LifecyclePhase,
  rules: StructuredLayer0RuleSet,
): Layer0PreTurnDecision | null {
  const trimmed = message.trim();
  if (!trimmed) return null;
  const trimmedLower = trimmed.toLowerCase();
  const normalizedLower = normalizeExactPhrase(trimmed);

  if (rules.customRules?.length) {
    for (const rule of rules.customRules) {
      if (rule.phases?.length && !rule.phases.includes(phase)) continue;
      if (matchesStructuredRuleMatch(trimmedLower, normalizedLower, rule.match)) {
        const d = rule.decision;
        return {
          intentClarity: d.intentClarity,
          clarityP: d.clarityP ?? 0.95,
          topicShiftP: d.topicShiftP ?? 0,
          planConfirmedP: d.planConfirmedP ?? 0,
          needsIsolatedExecP: d.needsIsolatedExecP ?? 0,
          taskDifficulty: d.taskDifficulty,
          taskDifficultyP: d.taskDifficultyP ?? 0.95,
          ...(d.executionKind !== undefined ? { executionKind: d.executionKind } : {}),
          ...(d.verificationTier !== undefined ? { verificationTier: d.verificationTier } : {}),
          ...(d.verificationTierP !== undefined ? { verificationTierP: d.verificationTierP } : {}),
          ...(d.forceVerify !== undefined ? { forceVerify: d.forceVerify } : {}),
          ...(d.clarifyAction !== undefined ? { clarifyAction: d.clarifyAction } : {}),
          ...(d.clarifyContinueP !== undefined ? { clarifyContinueP: d.clarifyContinueP } : {}),
        };
      }
    }
  }

  if (matchesStructuredPrefix(trimmedLower, rules.verifyPrefixes)) {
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

  if (matchesStructuredPrefix(trimmedLower, rules.planPrefixes)) {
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

  if (matchesStructuredPrefix(trimmedLower, rules.directPassthroughPrefixes)) {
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

  if (phase !== "clarifying" && matchesStructuredExactPhrase(normalizedLower, rules.shortAckExactPhrases)) {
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

  if (phase !== "clarifying" && matchesGreetingPhrase(normalizedLower, rules.shortGreetingExactPhrases)) {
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

function mergeLayer0RuleSet(override?: StructuredLayer0RuleSet | null): StructuredLayer0RuleSet {
  if (!override) return DEFAULT_LAYER0_RULES;
  return {
    version: override.version ?? DEFAULT_LAYER0_RULES.version,
    verifyPrefixes: override.verifyPrefixes ?? DEFAULT_LAYER0_RULES.verifyPrefixes,
    planPrefixes: override.planPrefixes ?? DEFAULT_LAYER0_RULES.planPrefixes,
    directPassthroughPrefixes: override.directPassthroughPrefixes ?? DEFAULT_LAYER0_RULES.directPassthroughPrefixes,
    shortAckExactPhrases: override.shortAckExactPhrases ?? DEFAULT_LAYER0_RULES.shortAckExactPhrases,
    shortGreetingExactPhrases: override.shortGreetingExactPhrases ?? DEFAULT_LAYER0_RULES.shortGreetingExactPhrases,
    fullSignoffKeywords: override.fullSignoffKeywords ?? DEFAULT_LAYER0_RULES.fullSignoffKeywords,
    explicitFullScopeKeywords: override.explicitFullScopeKeywords ?? DEFAULT_LAYER0_RULES.explicitFullScopeKeywords,
    checkpointKeywords: override.checkpointKeywords ?? DEFAULT_LAYER0_RULES.checkpointKeywords,
    deepReasoningKeywords: override.deepReasoningKeywords ?? DEFAULT_LAYER0_RULES.deepReasoningKeywords,
    ...(override.customRules ? { customRules: override.customRules } : {}),
  };
}

/**
 * Evaluates 0ms Layer 0 rules before invoking remote or auxiliary deciders:
 * slash commands, unambiguous short greetings, and non-clarifying short acknowledgements.
 */
export function evaluateLayer0PreTurn(
  message: string,
  phase: LifecyclePhase,
  rules?: StructuredLayer0RuleSet | null,
): Layer0PreTurnDecision | null {
  return evaluateStructuredLayer0(message, phase, mergeLayer0RuleSet(rules));
}

/**
 * Fallback task-difficulty heuristic when the edge/local decider is unavailable or skipped.
 */
export function fallbackDifficultyFromSignals(input: {
  message: string;
  intentClarity: IntentClarity;
  needsIsolatedExecP: number;
  hasWorkspaceDiff: boolean;
  layer0Rules?: StructuredLayer0RuleSet | null;
}): { difficulty: TaskDifficulty; confidence: number } {
  const s = extractTextSignals(input.message);
  if (input.intentClarity === "clear_small" && !s.hasCode && !s.hasActionVerb && s.charCount <= 120) {
    return { difficulty: "trivial", confidence: 0.85 };
  }
  const effectiveRules = mergeLayer0RuleSet(input.layer0Rules);
  const hasDeepHint = matchesStructuredKeyword(input.message.toLowerCase(), effectiveRules.deepReasoningKeywords);
  if (
    input.needsIsolatedExecP >= 0.8 &&
    (hasDeepHint || s.charCount >= 350 || (input.hasWorkspaceDiff && s.charCount >= 180))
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
  layer0Rules?: StructuredLayer0RuleSet | null;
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
  const lowerCorpus = userCorpus.toLowerCase();
  const effectiveRules = mergeLayer0RuleSet(input.layer0Rules);
  const hasFullHint =
    matchesStructuredKeyword(lowerCorpus, effectiveRules.fullSignoffKeywords) ||
    (!input.layer0Rules?.fullSignoffKeywords && FULL_SIGNOFF_HINT_RE.test(userCorpus));
  const hasExplicitFull =
    matchesStructuredKeyword(lowerCorpus, effectiveRules.explicitFullScopeKeywords) ||
    (!input.layer0Rules?.explicitFullScopeKeywords && EXPLICIT_FULL_SCOPE_RE.test(userCorpus));
  const hasCheckpointHint =
    matchesStructuredKeyword(lowerCorpus, effectiveRules.checkpointKeywords) ||
    (!input.layer0Rules?.checkpointKeywords && CHECKPOINT_HINT_RE.test(userCorpus));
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
