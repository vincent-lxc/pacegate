import { describe, expect, it } from "vitest";
import {
  IMMINENT_RESET_TIME_RATIO,
  MIN_PACING_TIME_RATIO,
  RESERVE_PENALTY_FACTOR,
  assessQuotaPacing,
  evaluateQuotaWindow,
  rankLogicalModels,
  scoreRouteCandidates,
  type LogicalModelRankingCandidateInput,
} from "../../packages/shared/index.ts";
import {
  assessQuotaPacing as assessFromQuotaModule,
  evaluateQuotaWindow as evaluateFromQuotaModule,
} from "../../packages/shared/quota-pacing.ts";
import {
  assessQuotaPacing as assessFromRouteModule,
  evaluateQuotaWindow as evaluateFromRouteModule,
} from "../../packages/shared/route-scoring.ts";

describe("Standalone stateless Quota Pacing module (quota-pacing.ts)", () => {
  const nowMs = 1_800_000_000_000;
  const FIVE_HOURS_MS = 5 * 60 * 60 * 1_000;
  const SEVEN_DAYS_MS = 7 * 24 * 60 * 60 * 1_000;

  it("re-exports identical functions from quota-pacing, route-scoring, and shared index", () => {
    expect(evaluateQuotaWindow).toBe(evaluateFromQuotaModule);
    expect(evaluateQuotaWindow).toBe(evaluateFromRouteModule);
    expect(assessQuotaPacing).toBe(assessFromQuotaModule);
    expect(assessQuotaPacing).toBe(assessFromRouteModule);
    expect(MIN_PACING_TIME_RATIO).toBe(0.05);
    expect(IMMINENT_RESET_TIME_RATIO).toBe(0.1);
    expect(RESERVE_PENALTY_FACTOR).toBe(0.15);
  });

  it("evaluates single windows for refreshed, exhausted, paced, imminent-reset, and reserve-protected states", () => {
    const refreshed = evaluateQuotaWindow(
      { poolId: "pool-a", remainingFraction: 0, periodMs: FIVE_HOURS_MS, resetsAtMs: nowMs - 1_000 },
      { nowMs },
    );
    expect(refreshed).toEqual({
      poolId: "pool-a",
      remainingFraction: 1,
      timeRemainingRatio: 0,
      exhausted: false,
      reserved: false,
      imminentReset: true,
      fit: 1,
    });

    const exhausted = evaluateQuotaWindow(
      { poolId: "pool-b", remainingFraction: 0, periodMs: FIVE_HOURS_MS, resetsAtMs: nowMs + 60_000 },
      { nowMs },
    );
    expect(exhausted.exhausted).toBe(true);
    expect(exhausted.reserved).toBe(false);
    expect(exhausted.fit).toBe(0);

    const reservedStandard = evaluateQuotaWindow(
      {
        poolId: "pool-c",
        remainingFraction: 0.15,
        periodMs: SEVEN_DAYS_MS,
        resetsAtMs: nowMs + 4 * 24 * 60 * 60_000,
        reserveFraction: 0.2,
      },
      { nowMs, critical: false },
    );
    expect(reservedStandard.reserved).toBe(true);
    expect(reservedStandard.imminentReset).toBe(false);
    expect(reservedStandard.fit).toBeLessThan(0.1);

    const unlockedCritical = evaluateQuotaWindow(
      {
        poolId: "pool-c",
        remainingFraction: 0.15,
        periodMs: SEVEN_DAYS_MS,
        resetsAtMs: nowMs + 4 * 24 * 60 * 60_000,
        reserveFraction: 0.2,
      },
      { nowMs, critical: true },
    );
    expect(unlockedCritical.reserved).toBe(false);
    expect(unlockedCritical.fit).toBeGreaterThan(reservedStandard.fit * 4);

    // Reserve unlocks automatically when reset is imminent (timeRemainingRatio <= 0.10)
    const unlockedImminent = evaluateQuotaWindow(
      {
        poolId: "pool-d",
        remainingFraction: 0.15,
        periodMs: FIVE_HOURS_MS,
        resetsAtMs: nowMs + 20 * 60_000,
        reserveFraction: 0.2,
      },
      { nowMs, critical: false },
    );
    expect(unlockedImminent.imminentReset).toBe(true);
    expect(unlockedImminent.reserved).toBe(false);
    expect(unlockedImminent.fit).toBeGreaterThan(0.6);
  });

  it("aggregates multi-window bottleneck pacing, unlocks on deep_reasoning, and handles headroom/billing fallbacks", () => {
    const fastReset = assessQuotaPacing({
      quotaWindows: [
        { poolId: "fast", remainingFraction: 0.15, periodMs: FIVE_HOURS_MS, resetsAtMs: nowMs + 12 * 60_000 },
        { poolId: "fast", remainingFraction: 0.8, periodMs: SEVEN_DAYS_MS, resetsAtMs: nowMs + 5 * 24 * 60 * 60_000 },
      ],
      nowMs,
    });
    const weeklyDeficit = assessQuotaPacing({
      quotaWindows: [
        { poolId: "def", remainingFraction: 0.9, periodMs: FIVE_HOURS_MS, resetsAtMs: nowMs + 4 * 60 * 60_000 },
        { poolId: "def", remainingFraction: 0.2, periodMs: SEVEN_DAYS_MS, resetsAtMs: nowMs + 5 * 24 * 60 * 60_000 },
      ],
      nowMs,
    });
    expect(fastReset.source).toBe("windows");
    expect(fastReset.windows).toHaveLength(2);
    expect(fastReset.fit).toBeGreaterThan(weeklyDeficit.fit);

    const deepReasoningUnlock = assessQuotaPacing({
      quotaWindows: [
        {
          remainingFraction: 0.12,
          periodMs: SEVEN_DAYS_MS,
          resetsAtMs: nowMs + 5 * 24 * 60 * 60_000,
          reserveFraction: 0.2,
        },
      ],
      difficulty: "deep_reasoning",
      nowMs,
    });
    expect(deepReasoningUnlock.reserved).toBe(false);

    const headroomFallback = assessQuotaPacing({
      quotaWindows: [{ remainingFraction: Number.NaN, periodMs: FIVE_HOURS_MS }],
      quotaHeadroom: 0.42,
      nowMs,
    });
    expect(headroomFallback).toEqual({
      exhausted: false,
      reserved: false,
      fit: 0.42,
      source: "headroom",
      windows: [],
    });

    expect(assessQuotaPacing({ billingKind: "pay_per_use" })).toEqual({
      exhausted: false,
      reserved: false,
      fit: 0.85,
      source: "billing_fallback",
      windows: [],
    });
    expect(assessQuotaPacing({ billingKind: "unknown" }).fit).toBe(0.55);
    expect(assessQuotaPacing({ billingKind: "subscription" }).fit).toBe(0.75);

    // Zero drift vs legacy one-stage scoreRouteCandidates
    const oneStage = scoreRouteCandidates({
      candidates: [
        {
          candidate: {
            routeKey: "inst-1::model-a",
            instanceId: "inst-1",
            canonicalModelId: "model-a",
            driverKind: "driver-a",
            billingKind: "subscription",
            quotaWindows: [
              { remainingFraction: 0.15, periodMs: FIVE_HOURS_MS, resetsAtMs: nowMs + 12 * 60_000 },
              { remainingFraction: 0.8, periodMs: SEVEN_DAYS_MS, resetsAtMs: nowMs + 5 * 24 * 60 * 60_000 },
            ],
          },
        },
      ],
      nowMs,
    });
    expect(oneStage.selected?.score.components.quotaFit).toBeCloseTo(fastReset.fit, 4);
  });
});

describe("Stage 1 pure logical-model ranking (rankLogicalModels)", () => {
  it("ranks logical models purely on model attributes across strategies without channel/quota fields", () => {
    const models: LogicalModelRankingCandidateInput[] = [
      {
        model: {
          canonicalModelId: "model-fast",
          tier: "fast",
          contextWindow: 128_000,
          baselineRelativeCost: 0.1,
        },
        prior: { qualityScore: 0.65, ttftMs: 400, durationMs: 3_000, costScore: 0.92 },
      },
      {
        model: {
          canonicalModelId: "model-balanced",
          tier: "balanced",
          contextWindow: 400_000,
          baselineRelativeCost: 0.5,
        },
        prior: { qualityScore: 0.84, ttftMs: 1_100, durationMs: 9_000, costScore: 0.7 },
      },
      {
        model: {
          canonicalModelId: "model-flagship",
          tier: "flagship",
          contextWindow: 1_000_000,
          baselineRelativeCost: 2.5,
        },
        prior: { qualityScore: 0.96, ttftMs: 2_600, durationMs: 24_000, costScore: 0.25 },
      },
    ];

    expect(
      rankLogicalModels({ models, strategy: "balanced", difficulty: "trivial" }).selected?.model.canonicalModelId,
    ).toBe("model-fast");
    expect(
      rankLogicalModels({ models, strategy: "balanced", difficulty: "standard" }).selected?.model.canonicalModelId,
    ).toBe("model-balanced");
    expect(
      rankLogicalModels({ models, strategy: "quality", difficulty: "standard" }).selected?.model.canonicalModelId,
    ).toBe("model-flagship");
    expect(
      rankLogicalModels({ models, strategy: "speed", difficulty: "complex" }).selected?.model.canonicalModelId,
    ).toBe("model-fast");

    const top2 = rankLogicalModels({ models, strategy: "balanced", difficulty: "standard", topN: 2 });
    expect(top2.ranked).toHaveLength(2);
    expect(top2.ranked.map((r) => r.rank)).toEqual([1, 2]);
  });

  it("deterministically deduplicates duplicate canonicalModelId inputs and isolates channel infra/cache telemetry", () => {
    const cleanOnly = rankLogicalModels({
      strategy: "quality",
      difficulty: "complex",
      models: [
        {
          model: {
            canonicalModelId: "model-alpha",
            tier: "balanced",
            contextWindow: 200_000,
            supportsVision: true,
            baselineRelativeCost: 0.4,
          },
          prior: { qualityScore: 0.85, ttftMs: 1_200, durationMs: 10_000, cacheHitRatio: 0.95 },
          observed: {
            sampleCount: 10,
            successRate: 0.95,
            avgQualityScore: 0.9,
            avgTtftMs: 900,
            avgDurationMs: 8_000,
            avgCacheHitRatio: 0.95,
          },
        },
      ],
    });

    const duplicatedWithInfraNoise = rankLogicalModels({
      strategy: "quality",
      difficulty: "complex",
      models: [
        {
          model: {
            canonicalModelId: "model-alpha",
            tier: "balanced",
            contextWindow: 128_000,
            supportsVision: false,
            effortLevels: ["low", "medium"],
            baselineRelativeCost: 1.2,
          },
          prior: { qualityScore: 0.85, ttftMs: 1_200, durationMs: 10_000, cacheHitRatio: 0.05 },
          // 100% infra failures on one channel must NOT pollute logical model quality or score
          observed: {
            sampleCount: 25,
            infraFailureCount: 25,
            infraFailureRate: 1,
            avgCacheHitRatio: 0.05,
          },
        },
        {
          model: {
            canonicalModelId: "model-alpha",
            tier: "balanced",
            contextWindow: 200_000,
            supportsVision: true,
            effortLevels: ["medium", "high"],
            baselineRelativeCost: 0.4,
          },
          prior: { qualityScore: 0.85, ttftMs: 1_200, durationMs: 10_000, cacheHitRatio: 0.05 },
          observed: {
            sampleCount: 10,
            successRate: 0.95,
            avgQualityScore: 0.9,
            avgTtftMs: 900,
            avgDurationMs: 8_000,
            avgCacheHitRatio: 0.05,
          },
        },
        {
          // Unavailable duplicate with huge context window must NOT inflate available context window
          model: {
            canonicalModelId: "model-alpha",
            contextWindow: 2_000_000,
            baselineRelativeCost: 0.01,
            available: false,
          },
        },
      ],
    });

    expect(duplicatedWithInfraNoise.ranked).toHaveLength(1);
    const merged = duplicatedWithInfraNoise.selected!;
    expect(merged.model.contextWindow).toBe(200_000);
    expect(merged.model.supportsVision).toBe(true);
    expect(merged.model.effortLevels).toEqual(["low", "medium", "high"]);
    expect(merged.model.baselineRelativeCost).toBe(0.4);
    expect(merged.stats.infraFailureRate).toBe(0);
    expect(merged.stats.cacheHitRatio).toBe(0);
    expect(merged.score.modelLayerScore).toBe(cleanOnly.selected?.score.modelLayerScore);
  });

  it("enforces unavailable/context_window_exceeded exclusions and deterministic alphabetical tie-breaking", () => {
    const res = rankLogicalModels({
      strategy: "balanced",
      difficulty: "standard",
      contextTokens: 150_000,
      maxContextUtilization: 0.85,
      models: [
        { model: { canonicalModelId: "model-off", available: false, contextWindow: 1_000_000 } },
        { model: { canonicalModelId: "model-small", contextWindow: 128_000 } },
        { model: { canonicalModelId: "model-zeta", tier: "balanced", contextWindow: 400_000 } },
        { model: { canonicalModelId: "model-alpha", tier: "balanced", contextWindow: 400_000 } },
      ],
    });

    expect(res.excluded).toEqual([
      { canonicalModelId: "model-off", reason: "unavailable" },
      { canonicalModelId: "model-small", reason: "context_window_exceeded" },
    ]);
    expect(res.ranked.map((r) => r.model.canonicalModelId)).toEqual(["model-alpha", "model-zeta"]);
    expect(res.selected?.model.canonicalModelId).toBe("model-alpha");
  });
});
