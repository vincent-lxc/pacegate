import { DEFAULT_HARNESS_POLICY } from "../../packages/shared/default-policy.ts";
import { HarnessPolicyBundleSchema, type HarnessPolicyBundle } from "../../packages/shared/policy-schema.ts";

export const POLICY_KV_KEY = "harness:policy:active:v1";

const POLICY_CACHE_TTL_MS = 60_000;
let cached: { kv: KVNamespace | undefined; bundle: HarnessPolicyBundle; fallback: HarnessPolicyBundle; fetchedAt: number } | null = null;

export function resetPolicyCacheForTests(): void {
  cached = null;
}

/** Loads active routing & verification policy bundle from KV with schema validation and 60s isolate cache. */
export async function loadActivePolicy(
  kv: KVNamespace | undefined,
  nowMs = Date.now(),
  defaultPolicy: HarnessPolicyBundle = DEFAULT_HARNESS_POLICY,
): Promise<HarnessPolicyBundle> {
  if (
    cached &&
    cached.kv === kv &&
    cached.fallback === defaultPolicy &&
    nowMs - cached.fetchedAt < POLICY_CACHE_TTL_MS
  ) {
    return cached.bundle;
  }
  if (kv && typeof kv.get === "function") {
    try {
      const raw = await kv.get(POLICY_KV_KEY, "json");
      if (raw) {
        const parsed = HarnessPolicyBundleSchema.safeParse(raw);
        if (parsed.success) {
          cached = { kv, bundle: parsed.data, fallback: defaultPolicy, fetchedAt: nowMs };
          return parsed.data;
        }
      }
    } catch {
      // KV outage must never block pre-turn decisions.
    }
  }
  cached = { kv, bundle: defaultPolicy, fallback: defaultPolicy, fetchedAt: nowMs };
  return defaultPolicy;
}
