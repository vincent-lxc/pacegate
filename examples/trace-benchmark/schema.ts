import { z } from "zod";
import {
  benchmarkRouting,
  evaluateOptimalThinking,
  type RoutingTrial,
  type ThinkingEvalSample,
} from "../../packages/shared/index.ts";

const SECRET_LIKE_RE =
  /(?:\bsk-[a-zA-Z0-9_-]{16,}\b|\bghp_[a-zA-Z0-9]{20,}\b|\bnpm_[a-zA-Z0-9]{20,}\b|\bAKIA[0-9A-Z]{16}\b|-----BEGIN [A-Z ]*PRIVATE KEY-----|\bBearer\s+[A-Za-z0-9._-]{16,})/i;

export const TraceProvenanceSchema = z.enum(["synthetic", "real-trace"]);

export const TraceModelPricingSchema = z.object({
  id: z.string().min(1),
  provider: z.string().min(1),
  tier: z.enum(["fast", "balanced", "flagship"]),
  inputUsdPer1M: z.number().finite().nonnegative(),
  cachedInputUsdPer1M: z.number().finite().nonnegative(),
  outputUsdPer1M: z.number().finite().nonnegative(),
});

export const TraceTurnSchema = z.object({
  turnIndex: z.number().int().nonnegative(),
  boundary: z.enum(["main_thread", "isolated_worker", "cascade_worker"]),
  promptTokens: z.number().int().nonnegative(),
  stablePrefixTokens: z.number().int().nonnegative(),
  outputTokens: z.number().int().nonnegative(),
  thinkingTokens: z.number().int().nonnegative().optional(),
  hasWorkspaceSideEffect: z.boolean().default(false),
  statelessModelId: z.string().min(1),
  statelessBlindRetry: z.boolean().default(false),
  pacegateModelId: z.string().min(1),
});

export const TraceSessionSchema = z.object({
  id: z.string().min(1),
  dataset: z.string().min(1),
  difficulty: z.enum(["trivial", "standard", "complex", "deep_reasoning"]),
  bucket: z.enum(["overthinking_check", "underthinking_check"]),
  flagshipModelId: z.string().min(1),
  modelOutcomes: z.record(z.string().min(1), z.boolean()),
  statelessCompleted: z.boolean(),
  pacegateCompleted: z.boolean(),
  falseClarifyOrIsolate: z.boolean().default(false),
  reworkCount: z.number().int().nonnegative().default(0),
  turns: z.array(TraceTurnSchema).min(1),
});

export const TraceDatasetSchema = z
  .object({
    schemaVersion: z.literal(1),
    name: z.string().min(1),
    provenance: TraceProvenanceSchema,
    disclaimer: z.string().min(1).optional(),
    providers: z.array(z.string().min(1)).default([]),
    methodology: z.string().min(1).optional(),
    collectedAt: z.string().min(1).optional(),
    models: z.array(TraceModelPricingSchema).min(2),
    sessions: z.array(TraceSessionSchema).min(1),
  })
  .superRefine((data, ctx) => {
    const serialized = JSON.stringify({
      name: data.name,
      disclaimer: data.disclaimer,
      methodology: data.methodology,
      providers: data.providers,
    });
    if (SECRET_LIKE_RE.test(serialized)) {
      ctx.addIssue({
        code: "custom",
        path: ["methodology"],
        message: "Trace metadata appears to contain secret/credential-like strings.",
      });
    }
    if (data.provenance === "real-trace") {
      if (data.providers.length === 0) {
        ctx.addIssue({
          code: "custom",
          path: ["providers"],
          message: "real-trace datasets must specify at least one provider.",
        });
      }
      if (!data.methodology) {
        ctx.addIssue({
          code: "custom",
          path: ["methodology"],
          message: "real-trace datasets must document collection methodology.",
        });
      }
    }

    const modelIds = new Set(data.models.map((m) => m.id));
    if (modelIds.size !== data.models.length) {
      ctx.addIssue({ code: "custom", path: ["models"], message: "Duplicate model id found." });
    }

    for (const [sIdx, session] of data.sessions.entries()) {
      if (!modelIds.has(session.flagshipModelId)) {
        ctx.addIssue({
          code: "custom",
          path: ["sessions", sIdx, "flagshipModelId"],
          message: `Unknown flagshipModelId: ${session.flagshipModelId}`,
        });
      }
      for (const mId of modelIds) {
        if (typeof session.modelOutcomes[mId] !== "boolean") {
          ctx.addIssue({
            code: "custom",
            path: ["sessions", sIdx, "modelOutcomes", mId],
            message: `Missing boolean outcome for model ${mId}`,
          });
        }
      }
      for (const [tIdx, turn] of session.turns.entries()) {
        if (turn.stablePrefixTokens > turn.promptTokens) {
          ctx.addIssue({
            code: "custom",
            path: ["sessions", sIdx, "turns", tIdx, "stablePrefixTokens"],
            message: "stablePrefixTokens cannot exceed promptTokens.",
          });
        }
        for (const field of ["statelessModelId", "pacegateModelId"] as const) {
          const id = turn[field];
          if (!modelIds.has(id)) {
            ctx.addIssue({
              code: "custom",
              path: ["sessions", sIdx, "turns", tIdx, field],
              message: `Unknown model id: ${id}`,
            });
          }
        }
      }
    }
  });

export type TraceDataset = z.infer<typeof TraceDatasetSchema>;
export type TraceModelPricing = z.infer<typeof TraceModelPricingSchema>;

export interface PolicyEvaluationSummary {
  totalCostUsd: number;
  completionRate: number;
  totalPromptTokens: number;
  cachedHitTokens: number;
  cacheHitRatePct: number;
  cacheBustEvents: number;
  dirtyWorkspaceRetryEvents: number;
  totalOutputTokens: number;
}

export interface TraceBenchmarkReport {
  name: string;
  provenance: "synthetic" | "real-trace";
  isEmpirical: boolean;
  banner: string;
  disclaimer: string;
  sessionCount: number;
  turnCount: number;
  providers: string[];
  fixedFlagship: PolicyEvaluationSummary;
  statelessMidThreadRouter: PolicyEvaluationSummary;
  pacegateCacheSafe: PolicyEvaluationSummary;
  costDeltaVsFlagshipPct: number | null;
  costDeltaVsStatelessPct: number | null;
  optimalThinking: ReturnType<typeof evaluateOptimalThinking>;
  routingBenchmark: ReturnType<typeof benchmarkRouting>;
}

const round4 = (v: number): number => Math.round(v * 10_000) / 10_000;
const round2 = (v: number): number => Math.round(v * 100) / 100;

function computeTurnCost(
  model: TraceModelPricing,
  promptTokens: number,
  cachedTokens: number,
  outputTokens: number,
): number {
  const uncached = Math.max(0, promptTokens - cachedTokens);
  return (
    (uncached * model.inputUsdPer1M +
      cachedTokens * model.cachedInputUsdPer1M +
      outputTokens * model.outputUsdPer1M) /
    1_000_000
  );
}

function finalizeSummary(
  cost: number,
  completed: number,
  sessionCount: number,
  totalPrompt: number,
  cachedHit: number,
  cacheBustEvents: number,
  dirtyWorkspaceRetryEvents: number,
  totalOutput: number,
): PolicyEvaluationSummary {
  return {
    totalCostUsd: round4(cost),
    completionRate: round4(completed / sessionCount),
    totalPromptTokens: totalPrompt,
    cachedHitTokens: cachedHit,
    cacheHitRatePct: totalPrompt > 0 ? round2((cachedHit / totalPrompt) * 100) : 0,
    cacheBustEvents,
    dirtyWorkspaceRetryEvents,
    totalOutputTokens: totalOutput,
  };
}

export function evaluateTraceDataset(input: unknown): TraceBenchmarkReport {
  const dataset = TraceDatasetSchema.parse(input);
  const modelMap = new Map(dataset.models.map((m) => [m.id, m]));
  const modelOrder = dataset.models.map((m) => m.id);

  let flagshipCost = 0;
  let flagshipDone = 0;
  let flagshipPrompt = 0;
  let flagshipCached = 0;
  let flagshipOut = 0;

  let statelessCost = 0;
  let statelessDone = 0;
  let statelessPrompt = 0;
  let statelessCached = 0;
  let statelessBusts = 0;
  let statelessDirtyRetries = 0;
  let statelessOut = 0;

  let pgCost = 0;
  let pgDone = 0;
  let pgPrompt = 0;
  let pgCached = 0;
  let pgBusts = 0;
  let pgOut = 0;

  let turnCount = 0;
  const thinkingSamples: ThinkingEvalSample[] = [];
  const routingTrials: RoutingTrial[] = [];

  for (const session of dataset.sessions) {
    const flagshipModel = modelMap.get(session.flagshipModelId)!;
    const sortedTurns = [...session.turns].sort((a, b) => a.turnIndex - b.turnIndex);
    turnCount += sortedTurns.length;

    let sessionFlagshipCost = 0;
    let sessionPgCost = 0;
    let sessionPgOutput = 0;
    let sessionPgThinking = 0;
    let hasExplicitThinking = false;
    let sessionPgPrompt = 0;
    let sessionCascadeHops = 0;
    let sawWorkspaceWrite = false;

    let prevStatelessModel: string | null = null;
    let prevPgMainModel: string | null = null;

    const perModelCosts = dataset.models.map(() => 0);

    for (const [idx, turn] of sortedTurns.entries()) {
      const isWarmPrefix = idx > 0;
      const fCached = isWarmPrefix ? turn.stablePrefixTokens : 0;
      const fTurnCost = computeTurnCost(flagshipModel, turn.promptTokens, fCached, turn.outputTokens);
      sessionFlagshipCost += fTurnCost;
      flagshipCost += fTurnCost;
      flagshipPrompt += turn.promptTokens;
      flagshipCached += fCached;
      flagshipOut += turn.outputTokens;

      for (const [mIdx, m] of dataset.models.entries()) {
        perModelCosts[mIdx] = perModelCosts[mIdx]! + computeTurnCost(m, turn.promptTokens, fCached, turn.outputTokens);
      }

      // Stateless mid-thread router: swapping models on warm thread busts KV-cache prefix.
      const sModel = modelMap.get(turn.statelessModelId)!;
      const sSwapped = prevStatelessModel !== null && prevStatelessModel !== turn.statelessModelId;
      const sCached = isWarmPrefix && !sSwapped ? turn.stablePrefixTokens : 0;
      if (sSwapped) statelessBusts += 1;
      if (turn.statelessBlindRetry && sawWorkspaceWrite) {
        statelessDirtyRetries += 1;
      }
      statelessCost += computeTurnCost(sModel, turn.promptTokens, sCached, turn.outputTokens);
      statelessPrompt += turn.promptTokens;
      statelessCached += sCached;
      statelessOut += turn.outputTokens;
      prevStatelessModel = turn.statelessModelId;

      // PaceGate cache-safe routing: main thread keeps model fixed; model tier switches occur
      // only in ephemeral isolated/cascade workers (clean boundary).
      const pModel = modelMap.get(turn.pacegateModelId)!;
      let pCached = 0;
      if (turn.boundary === "main_thread") {
        const swappedMain = prevPgMainModel !== null && prevPgMainModel !== turn.pacegateModelId;
        if (swappedMain) {
          pgBusts += 1;
        } else if (prevPgMainModel !== null) {
          pCached = turn.stablePrefixTokens;
        }
        prevPgMainModel = turn.pacegateModelId;
      } else {
        if (turn.boundary === "cascade_worker") {
          sessionCascadeHops += 1;
        }
        pCached = 0;
      }
      const pTurnCost = computeTurnCost(pModel, turn.promptTokens, pCached, turn.outputTokens);
      sessionPgCost += pTurnCost;
      pgCost += pTurnCost;
      pgPrompt += turn.promptTokens;
      pgCached += pCached;
      pgOut += turn.outputTokens;

      sessionPgPrompt += turn.promptTokens;
      sessionPgOutput += turn.outputTokens;
      if (turn.thinkingTokens !== undefined) {
        hasExplicitThinking = true;
        sessionPgThinking += turn.thinkingTokens;
      }
      if (turn.hasWorkspaceSideEffect) sawWorkspaceWrite = true;
    }

    if (session.modelOutcomes[session.flagshipModelId]) flagshipDone += 1;
    if (session.statelessCompleted) statelessDone += 1;
    if (session.pacegateCompleted) pgDone += 1;

    const finalTurnModel = sortedTurns[sortedTurns.length - 1]!.pacegateModelId;
    const selectedIdx = modelOrder.indexOf(finalTurnModel);

    thinkingSamples.push({
      id: session.id,
      bucket: session.bucket,
      completion: session.pacegateCompleted ? 1 : 0,
      outputTokens: sessionPgOutput,
      ...(hasExplicitThinking ? { thinkingTokens: sessionPgThinking } : {}),
      totalTokens: sessionPgPrompt + sessionPgOutput,
      costUsd: round4(sessionPgCost),
      baselineCompletion: session.modelOutcomes[session.flagshipModelId] ? 1 : 0,
      baselineCostUsd: round4(sessionFlagshipCost),
      falseClarifyOrIsolate: session.falseClarifyOrIsolate,
      reworkCount: session.reworkCount,
      cascadeHops: sessionCascadeHops,
      ...(sessionCascadeHops > 0 ? { cascadeSucceeded: session.pacegateCompleted } : {}),
    });

    routingTrials.push({
      dataset: session.dataset,
      difficulty: session.difficulty,
      correct: modelOrder.map((mId) => Boolean(session.modelOutcomes[mId])),
      costs: perModelCosts.map((c) => round4(c)),
      selected: selectedIdx >= 0 ? selectedIdx : 0,
    });
  }

  const sessionCount = dataset.sessions.length;
  const fixedFlagship = finalizeSummary(
    flagshipCost,
    flagshipDone,
    sessionCount,
    flagshipPrompt,
    flagshipCached,
    0,
    0,
    flagshipOut,
  );
  const statelessMidThreadRouter = finalizeSummary(
    statelessCost,
    statelessDone,
    sessionCount,
    statelessPrompt,
    statelessCached,
    statelessBusts,
    statelessDirtyRetries,
    statelessOut,
  );
  const pacegateCacheSafe = finalizeSummary(
    pgCost,
    pgDone,
    sessionCount,
    pgPrompt,
    pgCached,
    pgBusts,
    0,
    pgOut,
  );

  const isEmpirical = dataset.provenance === "real-trace";
  const banner = isEmpirical
    ? "[REAL-TRACE EMPIRICAL REPORT]"
    : "[SYNTHETIC FIXTURE — NOT EMPIRICAL BENCHMARK DATA]";
  const disclaimer =
    dataset.disclaimer ??
    (isEmpirical
      ? "Derived from anonymized real-trace records; verify methodology and pricing snapshot before citing."
      : "Synthetic pipeline verification fixture only. Do NOT cite these numbers as empirical savings or production benchmarks.");

  const pctDelta = (value: number, baseline: number): number | null =>
    baseline > 0 ? round2(((value - baseline) / baseline) * 100) : null;

  return {
    name: dataset.name,
    provenance: dataset.provenance,
    isEmpirical,
    banner,
    disclaimer,
    sessionCount,
    turnCount,
    providers: dataset.providers,
    fixedFlagship,
    statelessMidThreadRouter,
    pacegateCacheSafe,
    costDeltaVsFlagshipPct: pctDelta(pacegateCacheSafe.totalCostUsd, fixedFlagship.totalCostUsd),
    costDeltaVsStatelessPct: pctDelta(pacegateCacheSafe.totalCostUsd, statelessMidThreadRouter.totalCostUsd),
    optimalThinking: evaluateOptimalThinking(thinkingSamples),
    routingBenchmark: benchmarkRouting(routingTrials),
  };
}

export function formatTraceReportMarkdown(report: TraceBenchmarkReport): string {
  const fmtPct = (v: number | null) => (v === null ? "n/a" : `${v > 0 ? "+" : ""}${v.toFixed(2)}%`);
  return [
    `# ${report.banner}`,
    "",
    `> **Dataset**: ${report.name} (\`${report.provenance}\`, ${report.sessionCount} sessions / ${report.turnCount} turns)`,
    `> **Notice**: ${report.disclaimer}`,
    "",
    "| Policy | Cost (USD) | Completion | KV-Cache Hit | Cache Busts | Dirty Retries |",
    "| --- | ---: | ---: | ---: | ---: | ---: |",
    `| Fixed Flagship | $${report.fixedFlagship.totalCostUsd.toFixed(4)} | ${(report.fixedFlagship.completionRate * 100).toFixed(1)}% | ${report.fixedFlagship.cacheHitRatePct.toFixed(2)}% | ${report.fixedFlagship.cacheBustEvents} | ${report.fixedFlagship.dirtyWorkspaceRetryEvents} |`,
    `| Stateless Mid-Thread Router | $${report.statelessMidThreadRouter.totalCostUsd.toFixed(4)} | ${(report.statelessMidThreadRouter.completionRate * 100).toFixed(1)}% | ${report.statelessMidThreadRouter.cacheHitRatePct.toFixed(2)}% | ${report.statelessMidThreadRouter.cacheBustEvents} | ${report.statelessMidThreadRouter.dirtyWorkspaceRetryEvents} |`,
    `| PaceGate Cache-Safe | $${report.pacegateCacheSafe.totalCostUsd.toFixed(4)} | ${(report.pacegateCacheSafe.completionRate * 100).toFixed(1)}% | ${report.pacegateCacheSafe.cacheHitRatePct.toFixed(2)}% | ${report.pacegateCacheSafe.cacheBustEvents} | ${report.pacegateCacheSafe.dirtyWorkspaceRetryEvents} |`,
    "",
    `- **PaceGate cost delta vs Fixed Flagship**: ${fmtPct(report.costDeltaVsFlagshipPct)}`,
    `- **PaceGate cost delta vs Stateless Router**: ${fmtPct(report.costDeltaVsStatelessPct)}`,
    `- **OptimalThinkingBench**: \`AUC_OAC=${report.optimalThinking.aucOac}\`, \`Score_ut=${report.optimalThinking.scoreUt}\`, \`F1_otb=${report.optimalThinking.f1Otb}\`, \`gainOverBaseline=${report.optimalThinking.gainOverBaseline}\``,
    `- **LLMRouterBench ratios**: \`Gain@R=${report.routingBenchmark.gainAtR === null ? "n/a" : report.routingBenchmark.gainAtR.toFixed(4)}\`, \`Gain@B=${report.routingBenchmark.gainAtB === null ? "n/a" : report.routingBenchmark.gainAtB.toFixed(4)}\`, \`Gap@O=${report.routingBenchmark.gapAtO === null ? "n/a" : report.routingBenchmark.gapAtO.toFixed(4)}\``,
  ].join("\n");
}
