import { DEFAULT_HARNESS_POLICY } from "../../packages/shared/default-policy.ts";
import { HarnessTelemetryEventSchema, type HarnessPolicyBundle } from "../../packages/shared/policy-schema.ts";
import {
  handleCapabilities,
  handleHarnessDecide,
  handleLegacySystemOne,
  jsonResponse,
  MAX_DECIDER_BODY_BYTES,
  readBoundedText,
  resolveDeciderBackends,
  type DeciderBackend,
  type DeciderCallerContext,
  type DeciderResolutionOptions,
  type PlanTier,
} from "./decider.ts";
import { loadActivePolicy } from "./policy.ts";
import { recordHarnessTelemetry } from "./telemetry.ts";

export interface PaceGateCloudWorkerOptions {
  upstreamFetch?: typeof fetch;
  serviceName?: string;
  defaultPolicy?: HarnessPolicyBundle;
  defaultWorkersAiModel?: string;
  enableLegacySystemOne?: boolean;
  legacySeamHeader?: string;
  fallbackProvider?: string;
  fallbackModel?: string;
  extraBackends?: (env: Env) => DeciderBackend[];
}

function parseCaller(request: Request): DeciderCallerContext | null {
  const userId = request.headers.get("x-harness-user-id")?.trim();
  if (!userId) return null;
  const rawPlan = request.headers.get("x-harness-plan")?.trim();
  const plan: PlanTier = rawPlan === "pro" || rawPlan === "pro_plus" ? rawPlan : "free";
  return { userId, plan };
}

/** Creates the configurable PaceGate edge Worker router for decisions, hot policies, and telemetry. */
export function createPaceGateCloudWorker(options?: PaceGateCloudWorkerOptions) {
  const upstreamFetch = options?.upstreamFetch ?? fetch;
  const serviceName = options?.serviceName ?? "pacegate-cloud";
  const defaultPolicy = options?.defaultPolicy ?? DEFAULT_HARNESS_POLICY;
  const resolution: DeciderResolutionOptions = {
    defaultPolicy,
    defaultWorkersAiModel: options?.defaultWorkersAiModel,
    extraBackends: options?.extraBackends,
    fallbackProvider: options?.fallbackProvider,
    fallbackModel: options?.fallbackModel,
    legacySeamHeader: options?.legacySeamHeader,
  };

  return {
    async fetch(request: Request, env: Env): Promise<Response> {
      const url = new URL(request.url);
      const kv = (env as unknown as { HARNESS_POLICY_KV?: KVNamespace }).HARNESS_POLICY_KV;

      if (request.method === "GET" && url.pathname === "/healthz") {
        const policy = await loadActivePolicy(kv, Date.now(), defaultPolicy);
        const primary = resolveDeciderBackends(env, resolution)[0];
        return jsonResponse({
          ok: true,
          service: serviceName,
          policyVersion: policy.version,
          provider: primary?.provider ?? null,
          model: primary?.model ?? null,
        });
      }

      const caller = parseCaller(request);
      if (!caller) {
        return jsonResponse({ error: "unauthorized_service_caller" }, 401);
      }

      if (request.method === "GET" && url.pathname === "/v1/decider/capabilities") {
        if (!options?.enableLegacySystemOne) {
          return jsonResponse({ error: "not_found" }, 404);
        }
        return handleCapabilities(env, false, resolution);
      }

      if (request.method === "GET" && url.pathname === "/v1/harness/capabilities") {
        return handleCapabilities(env, true, resolution);
      }

      if (request.method === "GET" && url.pathname === "/v1/harness/policy") {
        const policy = await loadActivePolicy(kv, Date.now(), defaultPolicy);
        return jsonResponse({ ok: true, policy }, 200);
      }

      if (request.method === "POST" && url.pathname === "/v1/systemone") {
        if (!options?.enableLegacySystemOne) {
          return jsonResponse({ error: "not_found" }, 404);
        }
        return handleLegacySystemOne(request, env, caller, upstreamFetch, Date.now(), resolution);
      }

      if (request.method === "POST" && url.pathname === "/v1/harness/decide") {
        return handleHarnessDecide(request, env, caller, upstreamFetch, Date.now(), resolution);
      }

      if (request.method === "POST" && url.pathname === "/v1/harness/telemetry") {
        const bodyText = await readBoundedText(request, MAX_DECIDER_BODY_BYTES).catch(() => null);
        if (bodyText === null) return jsonResponse({ error: "request_too_large" }, 413);
        let parsedJson: unknown;
        try {
          parsedJson = JSON.parse(bodyText);
        } catch {
          return jsonResponse({ error: "invalid_json" }, 400);
        }
        const parsed = HarnessTelemetryEventSchema.safeParse(parsedJson);
        if (!parsed.success) return jsonResponse({ error: "invalid_telemetry" }, 400);
        await recordHarnessTelemetry(kv, parsed.data);
        return jsonResponse({ ok: true }, 202);
      }

      return jsonResponse({ error: "not_found" }, 404);
    },
  };
}
