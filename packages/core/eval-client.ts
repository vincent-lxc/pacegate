import {
  FeatureEvalFeedbackInputSchema,
  redactSensitivePayload,
  redactSensitiveText,
  type FeatureEvalAssignment,
  type FeatureEvalContextMode,
  type FeatureEvalTargetKind,
  type ThreadLifecycleSnapshot,
} from "../shared/contracts.ts";
import {
  buildExecutionTraceSummary,
  sanitizeTraceId,
  type ExecutionTraceSummary,
} from "../shared/execution-trace.ts";
import { stripEmails } from "../shared/route-scoring.ts";
import type { BriefExchange } from "./readonly-policy.ts";

const ASSIGNMENTS_CACHE_TTL_MS = 5 * 60_000;
const MAX_CONTEXT_BYTES = 64 * 1024;

function stripTrailingSlashes(url: string): string {
  let end = url.length;
  while (end > 0 && url[end - 1] === "/") {
    end -= 1;
  }
  return url.slice(0, end);
}

function normalizeNullableTokenCount(value: number | null | undefined): number | null {
  if (typeof value !== "number" || !Number.isFinite(value) || value < 0) return null;
  return Math.round(value);
}

function sanitizeTextForEval(text: string): string {
  return redactSensitiveText(stripEmails(text));
}

function sanitizeExecutionSummaryForEval(
  raw: ExecutionTraceSummary | undefined,
  fallbackDecisionId: string | undefined,
  forbiddenIdPrefixes?: readonly string[],
): ExecutionTraceSummary | undefined {
  if (!raw) return undefined;
  return buildExecutionTraceSummary({
    ...raw,
    decisionId: raw.decisionId ?? fallbackDecisionId,
    forbiddenIdPrefixes,
  });
}

function sanitizeAutoRouteRecord(
  autoRoute: NonNullable<ThreadLifecycleSnapshot["lastDecision"]>["autoRoute"],
  forbiddenIdPrefixes?: readonly string[],
): Record<string, unknown> | undefined {
  if (!autoRoute) return undefined;
  const nextAutoRoute: Record<string, unknown> = { ...autoRoute };
  const autoDecisionId = sanitizeTraceId(autoRoute.decisionId, {
    maxLength: 128,
    forbiddenPrefixes: forbiddenIdPrefixes,
  });
  const autoRouteKey = sanitizeTraceId(autoRoute.routeKey, {
    maxLength: 256,
    forbiddenPrefixes: forbiddenIdPrefixes,
  });
  if (autoDecisionId) {
    nextAutoRoute.decisionId = autoDecisionId;
  } else {
    delete nextAutoRoute.decisionId;
  }
  if (autoRouteKey) {
    nextAutoRoute.routeKey = autoRouteKey;
  } else {
    delete nextAutoRoute.routeKey;
  }
  return nextAutoRoute;
}

function buildFallbackDecisionRecord(
  safeDecisionId: string | undefined,
  safeExecution: ExecutionTraceSummary | undefined,
): Record<string, unknown> | null {
  const record: Record<string, unknown> = {
    ...(safeDecisionId ? { decisionId: safeDecisionId } : {}),
    ...(safeExecution?.routeKey ? { routeKey: safeExecution.routeKey } : {}),
    ...(safeExecution?.selectionSource ? { selectionSource: safeExecution.selectionSource } : {}),
    ...(safeExecution?.strategy ? { strategy: safeExecution.strategy } : {}),
  };
  return Object.keys(record).length > 0 ? record : null;
}

function buildEvalDecisionRecord(
  lastDecision: ThreadLifecycleSnapshot["lastDecision"],
  safeDecisionId: string | undefined,
  safeExecution: ExecutionTraceSummary | undefined,
  forbiddenIdPrefixes?: readonly string[],
): Record<string, unknown> | null {
  if (!lastDecision) {
    return buildFallbackDecisionRecord(safeDecisionId, safeExecution);
  }
  const cloned: Record<string, unknown> = { ...lastDecision };
  const nextAutoRoute = sanitizeAutoRouteRecord(lastDecision.autoRoute, forbiddenIdPrefixes);
  if (nextAutoRoute) {
    cloned.autoRoute = nextAutoRoute;
  }
  if (safeDecisionId) {
    cloned.decisionId = safeDecisionId;
  }
  if (safeExecution?.routeKey && cloned.routeKey === undefined) {
    cloned.routeKey = safeExecution.routeKey;
  }
  return cloned;
}

export interface EvalClientDeps {
  controlPlaneUrl: () => string | null;
  userToken: () => string | null;
  fetchImpl?: typeof fetch;
  now?: () => number;
}

export class FeatureEvalClient {
  private cache: { key: string; assignments: FeatureEvalAssignment[]; fetchedAt: number } | null = null;
  private readonly deps: EvalClientDeps;

  constructor(deps: EvalClientDeps) {
    this.deps = deps;
  }

  private now(): number {
    return this.deps.now ? this.deps.now() : Date.now();
  }

  private fetchFn(): typeof fetch {
    return this.deps.fetchImpl ?? globalThis.fetch;
  }

  clearCache(): void {
    this.cache = null;
  }

  async getAssignments(forceRefresh = false): Promise<FeatureEvalAssignment[]> {
    const rawBase = this.deps.controlPlaneUrl();
    const base = rawBase ? stripTrailingSlashes(rawBase) : "";
    const token = this.deps.userToken()?.trim();
    if (!base || !token) return [];
    const key = `${base}::${token.slice(-12)}`;
    const now = this.now();
    if (!forceRefresh && this.cache?.key === key && now - this.cache.fetchedAt < ASSIGNMENTS_CACHE_TTL_MS) {
      return this.cache.assignments;
    }
    try {
      const res = await this.fetchFn()(`${base}/v1/features/eval-assignments`, {
        headers: { authorization: `Bearer ${token}` },
        signal: AbortSignal.timeout(4_000),
      });
      if (!res.ok) {
        return this.cache?.key === key ? this.cache.assignments : [];
      }
      const data = (await res.json()) as { assignments?: unknown };
      const list = Array.isArray(data.assignments) ? (data.assignments as FeatureEvalAssignment[]) : [];
      this.cache = { key, assignments: list, fetchedAt: now };
      return list;
    } catch {
      return this.cache?.key === key ? this.cache.assignments : [];
    }
  }

  async submitFeedback(rawPayload: unknown): Promise<{ ok: true; id: string; createdAt: number } | { ok: false; status: number; error: string }> {
    const rawBase = this.deps.controlPlaneUrl();
    const base = rawBase ? stripTrailingSlashes(rawBase) : "";
    const token = this.deps.userToken()?.trim();
    if (!base || !token) {
      return { ok: false, status: 401, error: "Sign in to your feedback backend to submit feature evaluation feedback." };
    }
    const parsed = FeatureEvalFeedbackInputSchema.safeParse(rawPayload);
    if (!parsed.success) {
      return { ok: false, status: 400, error: "Invalid feedback payload." };
    }

    const { contextMode, capturedContext, ...rest } = parsed.data;
    const redactedContext = redactSensitivePayload(capturedContext) as Record<string, unknown>;
    if (contextMode === "metadata_only") {
      delete redactedContext.exchanges;
      delete redactedContext.recentExchanges;
      delete redactedContext.messages;
      delete redactedContext.currentMessage;
      delete redactedContext.executionBrief;
    }
    const body = {
      ...rest,
      userComment: sanitizeTextForEval(rest.userComment),
      quickTags: rest.quickTags.map((t) => sanitizeTextForEval(t)),
      contextMode,
      capturedContext: redactedContext,
    };
    const serialized = JSON.stringify(body);
    if (Buffer.byteLength(serialized, "utf8") > MAX_CONTEXT_BYTES) {
      body.capturedContext = {
        truncated: true,
        meta: redactedContext.meta ?? null,
        decision: redactedContext.decision ?? null,
      };
      if (Buffer.byteLength(JSON.stringify(body), "utf8") > MAX_CONTEXT_BYTES) {
        body.capturedContext = {
          truncated: true,
          meta: redactedContext.meta ?? null,
        };
      }
    }

    try {
      const res = await this.fetchFn()(`${base}/v1/features/eval-feedback`, {
        method: "POST",
        headers: {
          authorization: `Bearer ${token}`,
          "content-type": "application/json",
        },
        body: JSON.stringify(body),
        signal: AbortSignal.timeout(6_000),
      });
      const jsonBody = (await res.json().catch(() => null)) as { id?: string; createdAt?: number; error?: string } | null;
      if (!res.ok) {
        return { ok: false, status: res.status, error: jsonBody?.error ?? `HTTP ${res.status}` };
      }
      return { ok: true, id: jsonBody?.id ?? "saved", createdAt: jsonBody?.createdAt ?? this.now() };
    } catch {
      return { ok: false, status: 502, error: "Unable to reach the feature evaluation feedback API." };
    }
  }
}

export function collectSessionLifecycleContext(input: {
  appVersion: string | undefined;
  releaseVersion: string;
  driverKind: string;
  model: string;
  place: string;
  targetKind: FeatureEvalTargetKind;
  contextMode: FeatureEvalContextMode;
  snapshot: ThreadLifecycleSnapshot;
  contextTokens?: number;
  windowTokens?: number;
  cacheStats?: { input?: number; cachedInput?: number; output?: number };
  recentExchanges: readonly BriefExchange[];
  messageId?: string;
  decisionId?: string;
  execution?: ExecutionTraceSummary;
  forbiddenIdPrefixes?: readonly string[];
}): Record<string, unknown> {
  const safeMessageId = sanitizeTraceId(input.messageId, {
    maxLength: 128,
    forbiddenPrefixes: input.forbiddenIdPrefixes,
  });
  const safeExecution = sanitizeExecutionSummaryForEval(
    input.execution,
    input.decisionId,
    input.forbiddenIdPrefixes,
  );
  const safeDecisionId = sanitizeTraceId(input.decisionId ?? safeExecution?.decisionId, {
    maxLength: 128,
    forbiddenPrefixes: input.forbiddenIdPrefixes,
  });
  const decisionRecord = buildEvalDecisionRecord(
    input.snapshot.lastDecision,
    safeDecisionId,
    safeExecution,
    input.forbiddenIdPrefixes,
  );

  const base: Record<string, unknown> = {
    meta: {
      appVersion: sanitizeTextForEval(input.appVersion ?? "").trim() || "unknown",
      releaseVersion: sanitizeTextForEval(input.releaseVersion).trim() || "unknown",
      driverKind: sanitizeTextForEval(input.driverKind).trim() || "unknown",
      model: sanitizeTextForEval(input.model).trim() || "unknown",
      place: sanitizeTextForEval(input.place).trim() || "unknown",
      targetKind: input.targetKind,
      ...(safeMessageId ? { messageId: safeMessageId } : {}),
      ...(safeDecisionId ? { decisionId: safeDecisionId } : {}),
      ...(safeExecution ? { execution: safeExecution } : {}),
    },
    lifecycle: {
      phase: input.snapshot.phase,
      clarifyingRounds: input.snapshot.clarifyingRounds,
      turnsSinceFreshOrCompact: input.snapshot.turnsSinceFreshOrCompact,
      isolatedStatus: input.snapshot.isolatedTask?.status ?? null,
      autoFreshUndone: input.snapshot.autoFresh?.undone ?? null,
    },
    decision: decisionRecord,
    contextStats: {
      contextTokens: normalizeNullableTokenCount(input.contextTokens),
      windowTokens: normalizeNullableTokenCount(input.windowTokens),
      cacheReadInputTokens: normalizeNullableTokenCount(input.cacheStats?.cachedInput),
      inputTokens: normalizeNullableTokenCount(input.cacheStats?.input),
      outputTokens: normalizeNullableTokenCount(input.cacheStats?.output),
    },
  };

  if (input.contextMode === "full_redacted") {
    base.exchanges = input.recentExchanges.slice(-6).map((ex) => ({
      role: ex.role,
      text: sanitizeTextForEval(ex.text.slice(0, 600)),
    }));
    if (input.snapshot.isolatedTask) {
      base.executionBrief = sanitizeTextForEval(input.snapshot.isolatedTask.brief.slice(0, 1_500));
      base.isolatedBlocker = input.snapshot.isolatedTask.blockerSummary
        ? sanitizeTextForEval(input.snapshot.isolatedTask.blockerSummary)
        : null;
      base.isolatedSummary = input.snapshot.isolatedTask.summary
        ? sanitizeTextForEval(input.snapshot.isolatedTask.summary)
        : null;
    }
  }

  return redactSensitivePayload(base);
}
