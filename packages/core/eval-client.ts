import {
  FeatureEvalFeedbackInputSchema,
  redactSensitivePayload,
  type FeatureEvalAssignment,
  type FeatureEvalContextMode,
  type FeatureEvalTargetKind,
  type ThreadLifecycleSnapshot,
} from "../shared/contracts.ts";
import type { BriefExchange } from "./readonly-policy.ts";

const ASSIGNMENTS_CACHE_TTL_MS = 5 * 60_000;
const MAX_CONTEXT_BYTES = 64 * 1024;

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
    const base = this.deps.controlPlaneUrl()?.replace(/\/+$/, "");
    const token = this.deps.userToken()?.trim();
    if (!base || !token) return [];
    const key = `${base}::${token.slice(-12)}`;
    const now = this.now();
    if (!forceRefresh && this.cache && this.cache.key === key && now - this.cache.fetchedAt < ASSIGNMENTS_CACHE_TTL_MS) {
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
    const base = this.deps.controlPlaneUrl()?.replace(/\/+$/, "");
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
      userComment: redactSensitivePayload(rest.userComment),
      quickTags: rest.quickTags.map((t) => redactSensitivePayload(t)),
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
}): Record<string, unknown> {
  const base: Record<string, unknown> = {
    meta: {
      appVersion: input.appVersion ?? "unknown",
      releaseVersion: input.releaseVersion,
      driverKind: input.driverKind,
      model: input.model,
      place: input.place,
      targetKind: input.targetKind,
    },
    lifecycle: {
      phase: input.snapshot.phase,
      clarifyingRounds: input.snapshot.clarifyingRounds,
      turnsSinceFreshOrCompact: input.snapshot.turnsSinceFreshOrCompact,
      isolatedStatus: input.snapshot.isolatedTask?.status ?? null,
      autoFreshUndone: input.snapshot.autoFresh?.undone ?? null,
    },
    decision: input.snapshot.lastDecision ?? null,
    contextStats: {
      contextTokens: input.contextTokens ?? null,
      windowTokens: input.windowTokens ?? null,
      cacheReadInputTokens: input.cacheStats?.cachedInput ?? null,
      inputTokens: input.cacheStats?.input ?? null,
      outputTokens: input.cacheStats?.output ?? null,
    },
  };

  if (input.contextMode === "full_redacted") {
    base.exchanges = input.recentExchanges.slice(-6).map((ex) => ({
      role: ex.role,
      text: ex.text.slice(0, 600),
    }));
    if (input.snapshot.isolatedTask) {
      base.executionBrief = input.snapshot.isolatedTask.brief.slice(0, 1_500);
      base.isolatedBlocker = input.snapshot.isolatedTask.blockerSummary ?? null;
      base.isolatedSummary = input.snapshot.isolatedTask.summary ?? null;
    }
  }

  return redactSensitivePayload(base);
}
