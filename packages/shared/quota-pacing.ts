import type { TaskDifficulty } from "./policy-schema.ts";
import type { RouteBillingKind, RouteQuotaWindow } from "./route-scoring.ts";

/** Lower bound on remaining time ratio to avoid dividing by near-zero right before reset. */
export const MIN_PACING_TIME_RATIO = 0.05;
/** Threshold below which a quota window is considered about to reset (unlocks reserve protection). */
export const IMMINENT_RESET_TIME_RATIO = 0.1;
/** Multiplicative fit penalty applied to non-critical requests when a window is inside its reserve buffer. */
export const RESERVE_PENALTY_FACTOR = 0.15;

const MAX_QUOTA_WINDOWS = 8;

/** Evaluation outcome for a single normalized quota window at a point in time. */
export interface QuotaWindowAssessment {
  poolId?: string;
  remainingFraction: number;
  timeRemainingRatio?: number;
  exhausted: boolean;
  reserved: boolean;
  imminentReset: boolean;
  /** Time-weighted quota pacing fit in `[0, 1]`. */
  fit: number;
}

/** Aggregated stateless pacing assessment across all quota windows (or headroom/billing fallbacks). */
export interface QuotaPacingAssessment {
  exhausted: boolean;
  reserved: boolean;
  /** Bottleneck pacing fit across valid windows (`0` when any window is exhausted). */
  fit: number;
  source: "windows" | "headroom" | "billing_fallback";
  windows: QuotaWindowAssessment[];
}

export interface EvaluateQuotaWindowOptions {
  /** Epoch milliseconds for time-weighted pacing; defaults to `Date.now()`. */
  nowMs?: number;
  /** Critical-task flag that unlocks `reserveFraction` buffers. */
  critical?: boolean;
}

export interface AssessQuotaPacingInput {
  quotaWindows?: readonly RouteQuotaWindow[];
  quotaHeadroom?: number;
  billingKind?: RouteBillingKind;
  /** Epoch milliseconds for time-weighted pacing; defaults to `Date.now()`. */
  nowMs?: number;
  /** Explicit critical-task flag that unlocks `reserveFraction` buffers. */
  critical?: boolean;
  /** Optional task difficulty; `"deep_reasoning"` automatically unlocks reserve buffers. */
  difficulty?: TaskDifficulty;
}

function clamp01(value: number): number {
  if (!Number.isFinite(value)) return 0;
  return Math.min(1, Math.max(0, value));
}

function resolveNowMs(raw: number | undefined): number {
  return typeof raw === "number" && Number.isFinite(raw) ? raw : Date.now();
}

function computeTimeRemainingRatio(window: RouteQuotaWindow, nowMs: number, hasReset: boolean): number | undefined {
  const hasPeriod = typeof window.periodMs === "number" && Number.isFinite(window.periodMs) && window.periodMs > 0;
  if (!hasReset || !hasPeriod) return undefined;
  const remainingMs = Math.min(window.periodMs!, Math.max(0, window.resetsAtMs! - nowMs));
  return clamp01(remainingMs / window.periodMs!);
}

/**
 * Evaluates a single provider-agnostic quota window using time-weighted online pacing
 * and optional critical-task reserve protection.
 */
export function evaluateQuotaWindow(
  window: RouteQuotaWindow,
  options?: EvaluateQuotaWindowOptions,
): QuotaWindowAssessment {
  const nowMs = resolveNowMs(options?.nowMs);
  const isCritical = options?.critical === true;
  const poolId = window.poolId?.trim() || undefined;
  const hasReset = typeof window.resetsAtMs === "number" && Number.isFinite(window.resetsAtMs) && window.resetsAtMs > 0;
  const hasPeriod = typeof window.periodMs === "number" && Number.isFinite(window.periodMs) && window.periodMs > 0;

  if (hasReset && window.resetsAtMs! <= nowMs) {
    return {
      ...(poolId ? { poolId } : {}),
      remainingFraction: 1,
      ...(hasPeriod ? { timeRemainingRatio: 0 } : {}),
      exhausted: false,
      reserved: false,
      imminentReset: true,
      fit: 1,
    };
  }

  const remaining = clamp01(window.remainingFraction);
  const timeRemainingRatio = computeTimeRemainingRatio(window, nowMs, hasReset);
  const imminentReset = timeRemainingRatio !== undefined && timeRemainingRatio <= IMMINENT_RESET_TIME_RATIO;

  if (remaining <= 0) {
    return {
      ...(poolId ? { poolId } : {}),
      remainingFraction: 0,
      ...(timeRemainingRatio !== undefined ? { timeRemainingRatio } : {}),
      exhausted: true,
      reserved: false,
      imminentReset,
      fit: 0,
    };
  }

  let fit = remaining;
  if (timeRemainingRatio !== undefined) {
    const pacingHeadroom = Math.min(1, remaining / Math.max(timeRemainingRatio, MIN_PACING_TIME_RATIO));
    fit = clamp01(0.35 * remaining + 0.65 * pacingHeadroom);
  }

  const reserve =
    typeof window.reserveFraction === "number" && Number.isFinite(window.reserveFraction)
      ? clamp01(window.reserveFraction)
      : 0;
  const shouldProtectReserve = !isCritical && reserve > 0 && remaining <= reserve && !imminentReset;

  return {
    ...(poolId ? { poolId } : {}),
    remainingFraction: remaining,
    ...(timeRemainingRatio !== undefined ? { timeRemainingRatio } : {}),
    exhausted: false,
    reserved: shouldProtectReserve,
    imminentReset,
    fit: shouldProtectReserve ? clamp01(fit * RESERVE_PENALTY_FACTOR) : fit,
  };
}

function evaluateWindowList(
  windows: readonly RouteQuotaWindow[],
  nowMs: number,
  isCritical: boolean,
): QuotaPacingAssessment | null {
  const assessed: QuotaWindowAssessment[] = [];
  let minFit = 1;
  let anyExhausted = false;
  let anyReserved = false;

  for (const window of windows.slice(0, MAX_QUOTA_WINDOWS)) {
    if (typeof window.remainingFraction !== "number" || !Number.isFinite(window.remainingFraction)) continue;
    const result = evaluateQuotaWindow(window, { nowMs, critical: isCritical });
    assessed.push(result);
    if (result.exhausted) anyExhausted = true;
    if (result.reserved) anyReserved = true;
    if (result.fit < minFit) minFit = result.fit;
  }

  if (assessed.length === 0) return null;
  return {
    exhausted: anyExhausted,
    reserved: anyReserved,
    fit: anyExhausted ? 0 : minFit,
    source: "windows",
    windows: assessed,
  };
}

function resolveFallbackQuotaPacing(
  quotaHeadroom: number | undefined,
  billingKind: RouteBillingKind | undefined,
): QuotaPacingAssessment {
  if (typeof quotaHeadroom === "number" && Number.isFinite(quotaHeadroom)) {
    return {
      exhausted: quotaHeadroom <= 0,
      reserved: false,
      fit: clamp01(quotaHeadroom),
      source: "headroom",
      windows: [],
    };
  }
  let fallbackFit = 0.75;
  if (billingKind === "pay_per_use") fallbackFit = 0.85;
  else if (billingKind === "unknown") fallbackFit = 0.55;
  return {
    exhausted: false,
    reserved: false,
    fit: fallbackFit,
    source: "billing_fallback",
    windows: [],
  };
}

/**
 * Stateless multi-window quota pacing evaluator shared by one-stage and two-stage routers.
 * Evaluates all valid quota windows (bottleneck min-fit), falling back to `quotaHeadroom`
 * and then `billingKind` defaults when no valid windows are supplied.
 */
export function assessQuotaPacing(input: AssessQuotaPacingInput): QuotaPacingAssessment {
  const nowMs = resolveNowMs(input.nowMs);
  const isCritical = input.critical === true || input.difficulty === "deep_reasoning";

  if (input.quotaWindows && input.quotaWindows.length > 0) {
    const assessed = evaluateWindowList(input.quotaWindows, nowMs, isCritical);
    if (assessed) return assessed;
  }

  return resolveFallbackQuotaPacing(input.quotaHeadroom, input.billingKind);
}
