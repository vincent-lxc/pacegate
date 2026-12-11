import { describe, expect, it } from "vitest";
import { redactSensitivePayload, redactSensitiveText, type HarnessPolicyBundle } from "../../packages/shared/contracts.ts";
import { DEFAULT_HARNESS_POLICY } from "../../packages/shared/default-policy.ts";
import { evaluateTurnExecutionPolicy } from "../../packages/shared/policy-eval.ts";

describe("shared contracts and dual-axis policy evaluation", () => {
  it("redacts tokens, secrets, and private keys while preserving numeric token stats", () => {
    expect(redactSensitiveText("Authorization: Bearer super_secret_token_123456")).toContain("Bearer [REDACTED]");
    expect(redactSensitiveText("STRIPE_KEY=sk_test_1234567890abcdef")).toContain("[REDACTED");
    const redacted = redactSensitivePayload({
      apiKey: "secret",
      authToken: "pg_live_secret_value",
      token: 12345,
      contextTokens: 42_000,
      windowTokens: 200_000,
      inputTokens: 12_000,
      outputTokens: 640,
      cacheReadInputTokens: 9_600,
      completionTokens: null,
      promptTokens: "sk-leaked-string-in-count-field",
      safe: "ok",
    });
    expect(redacted).toEqual({
      apiKey: "[REDACTED]",
      authToken: "[REDACTED]",
      token: "[REDACTED]",
      contextTokens: 42_000,
      windowTokens: 200_000,
      inputTokens: 12_000,
      outputTokens: 640,
      cacheReadInputTokens: 9_600,
      completionTokens: null,
      promptTokens: "[REDACTED]",
      safe: "ok",
    });
  });

  it("boosts effort and isolated tier for non-trivial research_or_audit turns", () => {
    const researchIntra = evaluateTurnExecutionPolicy({
      policy: DEFAULT_HARNESS_POLICY,
      phase: "direct",
      planReadOnly: false,
      scope: "intra_thread",
      difficulty: "standard",
      difficultyP: 0.85,
      driverKind: "codex",
      currentModel: "gpt-4.1",
      pinnedEffort: false,
      offeredEffortLevels: ["low", "medium", "high", "xhigh"],
      executionKind: "research_or_audit",
    });
    expect(researchIntra.effortOverride).toBe("medium");

    const researchIsolated = evaluateTurnExecutionPolicy({
      policy: DEFAULT_HARNESS_POLICY,
      phase: "executing_isolated",
      planReadOnly: false,
      scope: "isolated_worker",
      difficulty: "complex",
      difficultyP: 0.88,
      driverKind: "codex",
      currentModel: "gpt-4.1",
      offeredEffortLevels: ["low", "medium", "high", "xhigh"],
      catalogModels: [
        { id: "gpt-5", provider: "openai", effortLevels: ["low", "medium", "high", "xhigh"] },
        { id: "gpt-4.1", provider: "openai", effortLevels: ["low", "medium", "high"] },
        { id: "gpt-5-mini", provider: "openai", effortLevels: ["low", "medium", "high"] },
      ],
      executionKind: "research_or_audit",
    });
    expect(researchIsolated.modelOverride?.model).toBe("gpt-5");
    expect(researchIsolated.modelOverride?.tier).toBe("flagship");
    expect(researchIsolated.effortOverride).toBe("high");
  });

  it("keeps active thread model fixed to protect Prompt Cache while tuning intra-thread Codex effort", () => {
    const lowTurn = evaluateTurnExecutionPolicy({
      policy: DEFAULT_HARNESS_POLICY,
      phase: "clarifying",
      planReadOnly: true,
      scope: "intra_thread",
      difficulty: "standard",
      difficultyP: 0.85,
      driverKind: "codex",
      currentModel: "gpt-4.1",
      pinnedEffort: false,
      offeredEffortLevels: ["low", "medium", "high", "xhigh"],
    });
    expect(lowTurn.modelOverride).toBeUndefined();
    expect(lowTurn.effortOverride).toBe("low");
    expect(lowTurn.autoRoute?.scope).toBe("intra_thread_effort");

    const hardDirect = evaluateTurnExecutionPolicy({
      policy: DEFAULT_HARNESS_POLICY,
      phase: "direct",
      planReadOnly: false,
      scope: "intra_thread",
      difficulty: "deep_reasoning",
      difficultyP: 0.88,
      driverKind: "codex",
      currentModel: "gpt-4.1",
      pinnedEffort: false,
      offeredEffortLevels: ["low", "medium", "high", "xhigh"],
    });
    expect(hardDirect.modelOverride).toBeUndefined();
    expect(hardDirect.effortOverride).toBe("high");
  });

  it("allocates model variants via variantOverride when supportsModelVariants is enabled", () => {
    const res = evaluateTurnExecutionPolicy({
      policy: DEFAULT_HARNESS_POLICY,
      phase: "direct",
      planReadOnly: false,
      scope: "intra_thread",
      difficulty: "complex",
      difficultyP: 0.9,
      driverKind: "geminiAgent",
      currentModel: "gemini-2.5-pro",
      pinnedEffort: false,
      supportsModelVariants: true,
      offeredVariants: ["low", "medium", "high", "xhigh"],
    });
    expect(res.effortOverride).toBeUndefined();
    expect(res.variantOverride).toBe("medium");
    expect(res.autoRoute?.applied).toBe(true);
  });

  it("upgrades isolated worker to flagship tier on deep_reasoning while respecting excludeFromAutoDowngrade", () => {
    const codexIso = evaluateTurnExecutionPolicy({
      policy: DEFAULT_HARNESS_POLICY,
      phase: "executing_isolated",
      planReadOnly: false,
      scope: "isolated_worker",
      difficulty: "deep_reasoning",
      difficultyP: 0.9,
      driverKind: "codex",
      currentModel: "gpt-4.1",
      offeredEffortLevels: ["low", "medium", "high", "xhigh"],
      catalogModels: [
        { id: "gpt-5", provider: "openai", effortLevels: ["low", "medium", "high", "xhigh"] },
        { id: "gpt-4.1", provider: "openai", effortLevels: ["low", "medium", "high"] },
        { id: "gpt-5-mini", provider: "openai", effortLevels: ["low", "medium", "high"] },
      ],
    });
    expect(codexIso.modelOverride?.model).toBe("gpt-5");
    expect(codexIso.modelOverride?.tier).toBe("flagship");
    expect(codexIso.effortOverride).toBe("high");

    const customPolicy: HarnessPolicyBundle = {
      ...DEFAULT_HARNESS_POLICY,
      models: [
        ...DEFAULT_HARNESS_POLICY.models,
        {
          id: "grok-legacy",
          provider: "grok",
          tier: "fast",
          effortLevels: ["low", "medium", "high"],
          excludeFromAutoDowngrade: true,
        },
      ],
    };
    const grokFreshTrivial = evaluateTurnExecutionPolicy({
      policy: customPolicy,
      phase: "direct",
      planReadOnly: false,
      scope: "fresh_turn",
      difficulty: "trivial",
      difficultyP: 0.95,
      driverKind: "grokAgent",
      currentModel: "grok-4",
      offeredEffortLevels: ["low", "medium", "high"],
      catalogModels: [
        { id: "grok-4", provider: "grok", contextWindow: 256_000, effortLevels: ["low", "medium", "high"] },
        { id: "grok-legacy", provider: "grok", effortLevels: ["low", "medium", "high"] },
      ],
    });
    expect(grokFreshTrivial.modelOverride).toBeUndefined();
    expect(grokFreshTrivial.effortOverride).toBe("low");
  });

  it("disables native plan mode on grokAgent during planReadOnly while honoring user pins", () => {
    const grokClarify = evaluateTurnExecutionPolicy({
      policy: DEFAULT_HARNESS_POLICY,
      phase: "clarifying",
      planReadOnly: true,
      scope: "intra_thread",
      difficulty: "complex",
      difficultyP: 0.8,
      driverKind: "grokAgent",
      currentModel: "grok-4",
      pinnedEffort: true,
      pinnedModel: true,
      offeredEffortLevels: ["low", "medium", "high"],
    });
    expect(grokClarify.disableNativePlanMode).toBe(true);
    expect(grokClarify.effortOverride).toBeUndefined();
    expect(grokClarify.modelOverride).toBeUndefined();
    expect(grokClarify.autoRoute?.pinnedByUser).toBe(true);
  });

  it("scales planReadOnly effort higher when an existing project is present", () => {
    const existingComplex = evaluateTurnExecutionPolicy({
      policy: DEFAULT_HARNESS_POLICY,
      phase: "clarifying",
      planReadOnly: true,
      scope: "intra_thread",
      difficulty: "complex",
      difficultyP: 0.85,
      driverKind: "codex",
      currentModel: "gpt-4.1",
      offeredEffortLevels: ["low", "medium", "high", "xhigh"],
      hasExistingProject: true,
    });
    expect(existingComplex.effortOverride).toBe("medium");

    const existingDeep = evaluateTurnExecutionPolicy({
      policy: DEFAULT_HARNESS_POLICY,
      phase: "clarifying",
      planReadOnly: true,
      scope: "intra_thread",
      difficulty: "deep_reasoning",
      difficultyP: 0.9,
      driverKind: "codex",
      currentModel: "gpt-4.1",
      offeredEffortLevels: ["low", "medium", "high", "xhigh"],
      hasExistingProject: true,
    });
    expect(existingDeep.effortOverride).toBe("high");

    const existingStandard = evaluateTurnExecutionPolicy({
      policy: DEFAULT_HARNESS_POLICY,
      phase: "clarifying",
      planReadOnly: true,
      scope: "intra_thread",
      difficulty: "standard",
      difficultyP: 0.85,
      driverKind: "codex",
      currentModel: "gpt-4.1",
      offeredEffortLevels: ["low", "medium", "high", "xhigh"],
      hasExistingProject: true,
    });
    expect(existingStandard.effortOverride).toBe("low");

    const emptyComplex = evaluateTurnExecutionPolicy({
      policy: DEFAULT_HARNESS_POLICY,
      phase: "clarifying",
      planReadOnly: true,
      scope: "intra_thread",
      difficulty: "complex",
      difficultyP: 0.85,
      driverKind: "codex",
      currentModel: "gpt-4.1",
      offeredEffortLevels: ["low", "medium", "high", "xhigh"],
      hasExistingProject: false,
    });
    expect(emptyComplex.effortOverride).toBe("low");

    const unknownDeep = evaluateTurnExecutionPolicy({
      policy: DEFAULT_HARNESS_POLICY,
      phase: "clarifying",
      planReadOnly: true,
      scope: "intra_thread",
      difficulty: "deep_reasoning",
      difficultyP: 0.9,
      driverKind: "codex",
      currentModel: "gpt-4.1",
      offeredEffortLevels: ["low", "medium", "high", "xhigh"],
    });
    expect(unknownDeep.effortOverride).toBe("medium");
  });
});
