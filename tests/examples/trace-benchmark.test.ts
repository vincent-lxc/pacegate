import { execFileSync } from "node:child_process";
import path from "node:path";
import { describe, expect, it } from "vitest";
import {
  TraceDatasetSchema,
  evaluateTraceDataset,
  formatTraceReportMarkdown,
  type TraceDataset,
} from "../../examples/trace-benchmark/schema.ts";

function buildBaseDataset(overrides?: Partial<TraceDataset>): TraceDataset {
  return {
    schemaVersion: 1,
    name: "unit-trace-fixture",
    provenance: "synthetic",
    providers: [],
    models: [
      {
        id: "cheap",
        provider: "p1",
        tier: "fast",
        inputUsdPer1M: 1,
        cachedInputUsdPer1M: 0.1,
        outputUsdPer1M: 2,
      },
      {
        id: "strong",
        provider: "p1",
        tier: "flagship",
        inputUsdPer1M: 10,
        cachedInputUsdPer1M: 1,
        outputUsdPer1M: 20,
      },
    ],
    sessions: [
      {
        id: "s1",
        dataset: "d1",
        difficulty: "standard",
        bucket: "overthinking_check",
        flagshipModelId: "strong",
        modelOutcomes: { cheap: true, strong: true },
        statelessCompleted: true,
        pacegateCompleted: true,
        falseClarifyOrIsolate: false,
        reworkCount: 0,
        turns: [
          {
            turnIndex: 0,
            boundary: "main_thread",
            promptTokens: 1_000_000,
            stablePrefixTokens: 800_000,
            outputTokens: 100_000,
            hasWorkspaceSideEffect: true,
            statelessModelId: "cheap",
            statelessBlindRetry: false,
            pacegateModelId: "cheap",
          },
          {
            turnIndex: 1,
            boundary: "main_thread",
            promptTokens: 1_000_000,
            stablePrefixTokens: 800_000,
            outputTokens: 100_000,
            hasWorkspaceSideEffect: false,
            statelessModelId: "strong",
            statelessBlindRetry: true,
            pacegateModelId: "cheap",
          },
        ],
      },
    ],
    ...overrides,
  };
}

describe("trace-benchmark schema & evaluator", () => {
  it("enforces provenance requirements and rejects secret-like metadata", () => {
    const missingRealMeta = buildBaseDataset({ provenance: "real-trace", providers: [] });
    expect(TraceDatasetSchema.safeParse(missingRealMeta).success).toBe(false);

    const missingMethod = buildBaseDataset({ provenance: "real-trace", providers: ["openai"] });
    expect(TraceDatasetSchema.safeParse(missingMethod).success).toBe(false);

    const validReal = buildBaseDataset({
      provenance: "real-trace",
      providers: ["openai"],
      methodology: "Anonymized CI replay with snapshot pricing.",
    });
    expect(TraceDatasetSchema.safeParse(validReal).success).toBe(true);

    const leaked = buildBaseDataset({
      methodology: "collected with Bearer abcdefghijklmnopqrstuvwxyz1234",
    });
    expect(TraceDatasetSchema.safeParse(leaked).success).toBe(false);

    const unknownModel = buildBaseDataset();
    unknownModel.sessions[0]!.turns[0]!.pacegateModelId = "nonexistent";
    expect(TraceDatasetSchema.safeParse(unknownModel).success).toBe(false);
  });

  it("accounts KV-cache hits, mid-thread cache busts, and dirty retries exactly", () => {
    const report = evaluateTraceDataset(buildBaseDataset());
    expect(report.isEmpirical).toBe(false);
    expect(report.banner).toContain("SYNTHETIC");

    // Fixed flagship: T0 cold (10 + 2 = 12), T1 warm 800k cached (0.2*10 + 0.8*1 + 2 = 4.8) -> 16.8
    expect(report.fixedFlagship.totalCostUsd).toBe(16.8);
    expect(report.fixedFlagship.cachedHitTokens).toBe(800_000);
    expect(report.fixedFlagship.cacheBustEvents).toBe(0);

    // Stateless router: T0 cheap cold (1 + 0.2 = 1.2), T1 swap to strong busts cache (10 + 2 = 12) -> 13.2
    expect(report.statelessMidThreadRouter.totalCostUsd).toBe(13.2);
    expect(report.statelessMidThreadRouter.cachedHitTokens).toBe(0);
    expect(report.statelessMidThreadRouter.cacheBustEvents).toBe(1);
    expect(report.statelessMidThreadRouter.dirtyWorkspaceRetryEvents).toBe(1);

    // PaceGate cache-safe: T0 cheap cold (1.2), T1 cheap warm 800k cached (0.2*1 + 0.8*0.1 + 0.2 = 0.48) -> 1.68
    expect(report.pacegateCacheSafe.totalCostUsd).toBe(1.68);
    expect(report.pacegateCacheSafe.cachedHitTokens).toBe(800_000);
    expect(report.pacegateCacheSafe.cacheBustEvents).toBe(0);
    expect(report.pacegateCacheSafe.dirtyWorkspaceRetryEvents).toBe(0);

    expect(report.optimalThinking.sampleCount).toBe(1);
    expect(report.routingBenchmark.avgAcc).toBe(1);

    const md = formatTraceReportMarkdown(report);
    expect(md).toContain("SYNTHETIC FIXTURE");
  });

  it("prints explicit SYNTHETIC banner from CLI default sample fixture", () => {
    const cliPath = path.resolve("examples/trace-benchmark/run.ts");
    const stdout = execFileSync(process.execPath, [cliPath], { encoding: "utf8" });
    expect(stdout).toContain("SYNTHETIC FIXTURE — NOT EMPIRICAL BENCHMARK DATA");
    expect(stdout).toContain("PaceGate Cache-Safe");
    expect(stdout).toContain("OptimalThinkingBench");
  });
});
