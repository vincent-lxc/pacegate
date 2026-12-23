import { z } from "zod";

export const MAX_LAYER0_LIST_ITEMS = 64;
export const MAX_LAYER0_TERM_LEN = 64;
export const MAX_LAYER0_CUSTOM_RULES = 32;
export const MAX_LAYER0_CUSTOM_PREFIXES = 16;
export const MAX_LAYER0_CUSTOM_TERMS = 32;

const BoundedTermSchema = z.string().trim().min(1).max(MAX_LAYER0_TERM_LEN);
const BoundedTermListSchema = z.array(BoundedTermSchema).max(MAX_LAYER0_LIST_ITEMS);

const SignalPhaseEnum = z.enum([
  "direct",
  "clarifying",
  "executing_isolated",
  "verifying",
  "awaiting_fix",
  "awaiting_acceptance",
]);

const SignalIntentClarityEnum = z.enum(["clear_small", "clear_actionable", "ambiguous_needs_plan"]);
const SignalDifficultyEnum = z.enum(["trivial", "standard", "complex", "deep_reasoning"]);
const SignalExecutionKindEnum = z.enum(["workspace_build", "research_or_audit", "interactive_or_coordination"]);
const SignalVerificationTierEnum = z.enum(["none", "checkpoint", "full_signoff"]);
const SignalClarifyActionEnum = z.enum(["continue_clarifying", "confirm_and_execute", "exit_to_direct"]);

/**
 * Strictly structured string-matching predicate for 0ms Layer 0 rules.
 * Supports only bounded literal prefixes, exact phrases, and case-insensitive substring keywords
 * (never arbitrary user-supplied regular expressions) to guarantee ReDoS safety.
 */
export const StructuredLayer0MatchSchema = z.object({
  prefixes: z.array(BoundedTermSchema).max(MAX_LAYER0_CUSTOM_PREFIXES).optional(),
  exactPhrases: z.array(BoundedTermSchema).max(MAX_LAYER0_CUSTOM_TERMS).optional(),
  keywords: z.array(BoundedTermSchema).max(MAX_LAYER0_CUSTOM_TERMS).optional(),
});
export type StructuredLayer0Match = z.infer<typeof StructuredLayer0MatchSchema>;

export const StructuredLayer0DecisionSchema = z.object({
  intentClarity: SignalIntentClarityEnum,
  clarityP: z.number().min(0).max(1).default(0.95),
  topicShiftP: z.number().min(0).max(1).default(0),
  planConfirmedP: z.number().min(0).max(1).default(0),
  needsIsolatedExecP: z.number().min(0).max(1).default(0),
  taskDifficulty: SignalDifficultyEnum,
  taskDifficultyP: z.number().min(0).max(1).default(0.95),
  executionKind: SignalExecutionKindEnum.optional(),
  verificationTier: SignalVerificationTierEnum.optional(),
  verificationTierP: z.number().min(0).max(1).optional(),
  forceVerify: z.boolean().optional(),
  clarifyAction: SignalClarifyActionEnum.optional(),
  clarifyContinueP: z.number().min(0).max(1).optional(),
});
export type StructuredLayer0Decision = z.infer<typeof StructuredLayer0DecisionSchema>;

export const StructuredLayer0CustomRuleSchema = z.object({
  id: z.string().trim().min(1).max(64),
  phases: z.array(SignalPhaseEnum).min(1).max(6).optional(),
  match: StructuredLayer0MatchSchema,
  decision: StructuredLayer0DecisionSchema,
});
export type StructuredLayer0CustomRule = z.infer<typeof StructuredLayer0CustomRuleSchema>;

/**
 * Host-injectable, hot-updatable Layer 0 deterministic vocabulary & rule set.
 * Intentionally non-strict for forward compatibility with older clients and legacy KV bundles.
 */
export const StructuredLayer0RuleSetSchema = z.object({
  version: z.string().trim().min(1).max(64).optional(),
  verifyPrefixes: BoundedTermListSchema.optional(),
  planPrefixes: BoundedTermListSchema.optional(),
  directPassthroughPrefixes: BoundedTermListSchema.optional(),
  shortAckExactPhrases: BoundedTermListSchema.optional(),
  shortGreetingExactPhrases: BoundedTermListSchema.optional(),
  fullSignoffKeywords: BoundedTermListSchema.optional(),
  explicitFullScopeKeywords: BoundedTermListSchema.optional(),
  checkpointKeywords: BoundedTermListSchema.optional(),
  deepReasoningKeywords: BoundedTermListSchema.optional(),
  customRules: z.array(StructuredLayer0CustomRuleSchema).max(MAX_LAYER0_CUSTOM_RULES).optional(),
});
export type StructuredLayer0RuleSet = z.infer<typeof StructuredLayer0RuleSetSchema>;

export type ClarifyAction = z.infer<typeof SignalClarifyActionEnum>;

export interface SignalExchange {
  role: "user" | "assistant";
  text: string;
}

export interface TaskSignals {
  layer: "layer0" | "layer1a_edge" | "layer1b_local" | "layer2_harness";
  provider: string;
  model?: string;
  latencyMs: number;
  intentClarity: "clear_small" | "clear_actionable" | "ambiguous_needs_plan";
  clarityP: number;
  topicShiftP: number;
  planConfirmedP: number;
  needsIsolatedExecP: number;
  taskDifficulty: "trivial" | "standard" | "complex" | "deep_reasoning";
  taskDifficultyP: number;
  taskDifficultyProbs?: Partial<Record<"trivial" | "standard" | "complex" | "deep_reasoning", number>>;
  executionKind?: "workspace_build" | "research_or_audit" | "interactive_or_coordination";
  executionKindP?: number;
  verificationTier?: "none" | "checkpoint" | "full_signoff";
  verificationTierP?: number;
  forceVerify?: boolean;
  policyVersion?: string;
  clarifyAction?: ClarifyAction;
  clarifyContinueP?: number;
  clarifyExitP?: number;
  circuitBroken: boolean;
}

export interface PreTurnSignalRuntimeContext {
  driverKind: string;
  model: string;
  effort?: string;
  variant?: string;
  pinnedEffort?: boolean;
  pinnedModel?: boolean;
  contextTokens?: number;
  windowTokens?: number;
  priorTurnUsedTools?: boolean;
  autoRoute?: boolean;
  offeredEffortLevels?: readonly string[];
  offeredVariants?: readonly string[];
  supportsModelVariants?: boolean;
  tierHint?: "fast" | "balanced" | "flagship";
}

export interface PreTurnSignalRequest {
  botId: string;
  threadId: string;
  message: string;
  phase: z.infer<typeof SignalPhaseEnum>;
  clarifyingRounds: number;
  turnsSinceFreshOrCompact: number;
  contextUsagePct: number | null;
  hasWorkspaceDiff: boolean;
  hasExistingProject?: boolean;
  hasIsolatedExecutionActive: boolean;
  recentExchanges: readonly SignalExchange[];
  runtime?: PreTurnSignalRuntimeContext;
}

export interface PostTurnSignalRequest {
  botId: string;
  threadId: string;
  turnsSinceFreshOrCompact: number;
  contextUsagePct: number | null;
  recentExchanges: readonly SignalExchange[];
}

export interface PostTurnPhaseSignal {
  phaseCompletedP: number;
  layer: "layer0" | "layer1a_edge" | "layer1b_local" | "layer2_harness";
}

/**
 * Host-pluggable signal provider interface decoupling product-specific Layer 0 vocabularies
 * and Layer 1a classifiers/prompts from PaceHelm's pure routing & lifecycle state machine.
 */
export interface SignalProvider {
  /** Optional dynamic or cached structured Layer 0 rule set (prefixes/exactPhrases/keywords only). */
  getLayer0Rules?: () => StructuredLayer0RuleSet | null | undefined;
  /** Optional pre-turn signal resolver; returning null falls back to PaceHelm's reference classifier pipeline. */
  resolvePreTurnSignals?: (input: PreTurnSignalRequest) => Promise<TaskSignals | null> | TaskSignals | null;
  /** Optional custom question-schema builder for Layer 1a Edge classification requests. */
  buildPreTurnQuestions?: (phase: z.infer<typeof SignalPhaseEnum>) => Record<string, unknown>;
  /** Optional post-turn phase completion resolver; returning null falls back to PaceHelm's reference pipeline. */
  resolvePostTurnPhaseCompleted?: (
    input: PostTurnSignalRequest,
  ) => Promise<PostTurnPhaseSignal | null> | PostTurnPhaseSignal | null;
}
