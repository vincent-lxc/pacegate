import type { HarnessCatalogModel, LifecyclePhase } from "./contracts.ts";
import { DEFAULT_HARNESS_POLICY } from "./default-policy.ts";
import type {
  AutoRouteDecision,
  HarnessPolicyBundle,
  ModelTier,
  ModelTierProfile,
  TaskDifficulty,
  TurnExecutionPolicy,
} from "./policy-schema.ts";

export interface PolicyEvaluationInput {
  policy?: HarnessPolicyBundle;
  phase: LifecyclePhase;
  planReadOnly: boolean;
  volatileInstruction?: string;
  scope: "intra_thread" | "isolated_worker" | "fresh_turn";
  difficulty: TaskDifficulty;
  difficultyP: number;
  driverKind: string;
  instanceId?: string;
  currentModel: string;
  pinnedEffort?: boolean;
  pinnedModel?: boolean;
  autoRouteEnabled?: boolean;
  contextTokens?: number;
  offeredEffortLevels?: readonly string[];
  offeredVariants?: readonly string[];
  supportsModelVariants?: boolean;
  catalogModels?: readonly HarnessCatalogModel[];
  hasExistingProject?: boolean;
}

const STANDARD_EFFORTS = ["low", "medium", "high", "xhigh"] as const;
type StandardEffort = (typeof STANDARD_EFFORTS)[number];

function clampEffort(wanted: StandardEffort, available: readonly string[] | undefined): StandardEffort | undefined {
  if (!available || available.length === 0) return undefined;
  if (available.includes(wanted)) return wanted;
  const targetIdx = STANDARD_EFFORTS.indexOf(wanted);
  let best: StandardEffort | undefined;
  let bestDist = 99;
  for (const level of STANDARD_EFFORTS) {
    if (!available.includes(level)) continue;
    const dist = Math.abs(STANDARD_EFFORTS.indexOf(level) - targetIdx);
    if (dist < bestDist) {
      bestDist = dist;
      best = level;
    }
  }
  return best;
}

function normalizeModelId(id: string): string {
  return id.trim().replace(/\+priority$/i, "").toLowerCase();
}

function inferTierFromName(id: string): ModelTier {
  const n = normalizeModelId(id);
  if (/(?:astra|opus|pro-orchestrator-neon|ultra|max)\b/i.test(n)) return "flagship";
  if (/(?:hydrogen|luna|haiku|flash|mini|nano|lite|small|fast|4\.5)\b/i.test(n)) return "fast";
  return "balanced";
}

function modelVendor(id: string): string | null {
  const m = /^(gpt|claude|gemini|glm|deepseek|grok|qwen|mistral|llama|kimi)/i.exec(normalizeModelId(id));
  return m ? m[1]!.toLowerCase() : null;
}

function findPolicyProfile(policy: HarnessPolicyBundle, modelId: string): ModelTierProfile | undefined {
  const norm = normalizeModelId(modelId);
  return policy.models.find((m) => normalizeModelId(m.id) === norm);
}

function selectCrossBoundaryModel(input: {
  policy: HarnessPolicyBundle;
  wantedTier: ModelTier;
  currentModel: string;
  catalogModels?: readonly HarnessCatalogModel[];
  contextTokens?: number;
  scope: "isolated_worker" | "fresh_turn";
}): { model: string; tier: ModelTier; effortLevels?: readonly string[]; variants?: ReadonlyArray<{ id: string }>; reason: string } | null {
  const { policy, wantedTier, currentModel, catalogModels, contextTokens, scope } = input;
  if (!catalogModels || catalogModels.length <= 1) return null;

  const currentOpt = catalogModels.find((c) => c.id === currentModel);
  if (currentOpt?.custom) return null;

  const hasPriority = /\+priority$/i.test(currentModel);
  const currentVendor = modelVendor(currentModel);
  const tierRank: Record<ModelTier, number> = { fast: 0, balanced: 1, flagship: 2 };

  const candidates = catalogModels
    .filter((opt) => !opt.custom)
    .filter((opt) => {
      if (currentOpt?.provider || opt.provider) {
        return opt.provider === currentOpt?.provider;
      }
      const optVendor = modelVendor(opt.id);
      if (currentVendor && optVendor) return optVendor === currentVendor;
      return true;
    })
    .filter((opt) => {
      // Preserve +priority suffix preference only if user was already using priority
      const optPriority = /\+priority$/i.test(opt.id);
      return hasPriority ? optPriority || !catalogModels.some((c) => c.id === `${opt.id}+priority`) : !optPriority;
    })
    .filter((opt) => {
      if (!opt.contextWindow || !contextTokens) return true;
      return contextTokens <= opt.contextWindow * 0.6;
    });

  if (candidates.length === 0) return null;

  const scored = candidates.map((opt) => {
    const profile = findPolicyProfile(policy, opt.id);
    const tier = profile?.tier ?? inferTierFromName(opt.id);
    const excludedDowngrade = profile?.excludeFromAutoDowngrade === true && opt.id !== currentModel;
    const preferredIso = scope === "isolated_worker" && profile?.preferredForIsolated === true ? 1 : 0;
    return { opt, tier, profile, excludedDowngrade, preferredIso };
  });

  // Never downgrade into models explicitly marked excludeFromAutoDowngrade.
  const eligible = scored.filter((item) => {
    if (item.excludedDowngrade && tierRank[item.tier] <= tierRank[wantedTier]) return false;
    return true;
  });
  const pool = eligible.length > 0 ? eligible : scored;

  const exactTier = pool.filter((p) => p.tier === wantedTier);
  const picked =
    (scope === "isolated_worker"
      ? exactTier.sort((a, b) => b.preferredIso - a.preferredIso)[0]
      : exactTier[0]) ??
    pool.sort((a, b) => {
      const da = Math.abs(tierRank[a.tier] - tierRank[wantedTier]);
      const db = Math.abs(tierRank[b.tier] - tierRank[wantedTier]);
      if (da !== db) return da - db;
      return tierRank[b.tier] - tierRank[a.tier];
    })[0];

  if (!picked || picked.opt.id === currentModel) return null;
  return {
    model: picked.opt.id,
    tier: picked.tier,
    effortLevels: picked.opt.effortLevels,
    variants: picked.opt.variants,
    reason: `${scope}:${wantedTier}`,
  };
}

function resolvePlanReadOnlyEffort(difficulty: TaskDifficulty, hasExistingProject?: boolean): StandardEffort {
  if (hasExistingProject === true) {
    if (difficulty === "deep_reasoning") return "high";
    if (difficulty === "complex") return "medium";
    return "low";
  }
  return difficulty === "deep_reasoning" ? "medium" : "low";
}

/**
 * Pure policy evaluator shared by edge Cloud Worker and local host runtime.
 * Enforces KV-cache preservation inside existing threads while permitting cross-tier
 * model selection at clean session boundaries.
 */
export function evaluateTurnExecutionPolicy(input: PolicyEvaluationInput): TurnExecutionPolicy {
  const policy = input.policy ?? DEFAULT_HARNESS_POLICY;
  const guardrail = policy.engineGuardrails.find((g) => g.driverKind === input.driverKind);
  const disableNativePlanMode = input.planReadOnly ? guardrail?.disableNativePlanMode === true : undefined;

  const rule =
    policy.difficultyRules.find((r) => r.difficulty === input.difficulty) ??
    policy.difficultyRules.find((r) => r.difficulty === "standard") ??
    DEFAULT_HARNESS_POLICY.difficultyRules[1]!;

  const confidenceOk = input.difficultyP >= Math.max(rule.minConfidence, policy.thresholds.difficultyMinConfidence);
  const effectiveDifficulty: TaskDifficulty =
    input.difficulty === "trivial"
      ? "trivial"
      : confidenceOk
        ? input.difficulty
        : "standard";

  const activeRule =
    policy.difficultyRules.find((r) => r.difficulty === effectiveDifficulty) ?? rule;

  if (input.autoRouteEnabled === false) {
    const decision: AutoRouteDecision = {
      applied: false,
      scope: "none",
      difficulty: effectiveDifficulty,
      difficultyP: input.difficultyP,
      reason: "auto_route_disabled",
    };
    return {
      planReadOnly: input.planReadOnly,
      ...(input.volatileInstruction ? { volatileInstruction: input.volatileInstruction } : {}),
      ...(disableNativePlanMode ? { disableNativePlanMode } : {}),
      autoRoute: decision,
    };
  }

  let targetModel = input.currentModel;
  let targetTier: ModelTier | undefined =
    findPolicyProfile(policy, input.currentModel)?.tier ?? inferTierFromName(input.currentModel);
  let modelOverride: TurnExecutionPolicy["modelOverride"];
  let availableEfforts = input.offeredEffortLevels;
  let availableVariants = input.offeredVariants;

  // Axis B: Cross-boundary strong/weak model allocation ONLY on clean worker/fresh sessions.
  if (!input.pinnedModel && (input.scope === "isolated_worker" || input.scope === "fresh_turn")) {
    const wantedTier = input.scope === "isolated_worker" ? activeRule.isolatedTier : activeRule.freshStartTier;
    const selected = selectCrossBoundaryModel({
      policy,
      wantedTier,
      currentModel: input.currentModel,
      catalogModels: input.catalogModels,
      contextTokens: input.contextTokens,
      scope: input.scope,
    });
    if (selected) {
      targetModel = selected.model;
      targetTier = selected.tier;
      modelOverride = {
        model: selected.model,
        tier: selected.tier,
        reason: `${selected.reason}(${effectiveDifficulty})`,
      };
      if (selected.effortLevels?.length) availableEfforts = selected.effortLevels;
      if (selected.variants?.length) availableVariants = selected.variants.map((v) => v.id);
    }
  }

  // Axis A: Reasoning effort / variant allocation.
  let wantedEffort: StandardEffort;
  if (input.scope === "isolated_worker") {
    wantedEffort = activeRule.isolatedEffort;
  } else if (input.planReadOnly) {
    wantedEffort = resolvePlanReadOnlyEffort(effectiveDifficulty, input.hasExistingProject);
  } else {
    wantedEffort = activeRule.intraThreadEffort;
  }

  let effortOverride: TurnExecutionPolicy["effortOverride"];
  let variantOverride: TurnExecutionPolicy["variantOverride"];

  if (!input.pinnedEffort) {
    if (input.supportsModelVariants && availableVariants && availableVariants.length > 0) {
      variantOverride = clampEffort(wantedEffort, availableVariants);
    } else if (availableEfforts && availableEfforts.length > 0) {
      effortOverride = clampEffort(wantedEffort, availableEfforts);
    }
  }

  const routeScope: AutoRouteDecision["scope"] =
    input.scope === "isolated_worker"
      ? "isolated_worker"
      : input.scope === "fresh_turn"
        ? "fresh_turn"
        : effortOverride || variantOverride
          ? "intra_thread_effort"
          : "none";

  const applied = Boolean(modelOverride || effortOverride || variantOverride);
  const autoRoute: AutoRouteDecision = {
    applied,
    scope: routeScope,
    difficulty: effectiveDifficulty,
    difficultyP: input.difficultyP,
    ...(targetModel ? { targetModel } : {}),
    ...(targetTier ? { targetTier } : {}),
    ...(effortOverride ? { targetEffort: effortOverride } : {}),
    ...(variantOverride ? { targetVariant: variantOverride } : {}),
    ...(input.pinnedEffort || input.pinnedModel ? { pinnedByUser: true } : {}),
    reason: modelOverride
      ? modelOverride.reason
      : effortOverride || variantOverride
        ? `${routeScope}:${effectiveDifficulty}->${effortOverride ?? variantOverride}`
        : input.pinnedEffort
          ? "pinned_by_user"
          : "keep_default",
  };

  return {
    planReadOnly: input.planReadOnly,
    ...(input.volatileInstruction ? { volatileInstruction: input.volatileInstruction } : {}),
    ...(disableNativePlanMode ? { disableNativePlanMode } : {}),
    ...(modelOverride ? { modelOverride } : {}),
    ...(effortOverride ? { effortOverride } : {}),
    ...(variantOverride ? { variantOverride } : {}),
    autoRoute,
  };
}
