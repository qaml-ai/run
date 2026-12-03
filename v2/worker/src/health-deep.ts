/**
 * `GET /v2/health/deep` (X-Admin-Key): per provider family, whether the platform key is configured and whether a
 * cheap live call with it works (a models list, or a 16-token Azure response so a missing deployment shows), with
 * status and latency; the bindings present; the production Worker's missing config names
 * (`production`, in `config/settings.json`); each operator tenant's funding headroom (`funding-guard.ts`). Names and
 * statuses only: no key, no upstream body.
 *
 * The probes run at most once per 10 minutes per isolate (a forced refresh at most once a minute), concurrent callers
 * share one run, and nothing calls them on ordinary requests. The ops Health tab shows the same report as checks.
 */
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";
import { FetchHttpClient, HttpBody, HttpClientRequest } from "effect/http";
import { EgressHttpClient } from "./effect/egress.ts";
import { durableTaskEngines, type DurableTaskEngineReport, type DurableTaskName } from "./lib/durable-task.ts";
import { missingWorkerConfig } from "./production-config.ts";
import { operatorFundingHeadroom, type FundingHeadroom } from "./funding-guard.ts";
import { DIRECT_SEARCH_PROVIDERS, parseResults, SEARCH_KEY_ENV, searchRequest, type DirectSearchProviderId } from "./pi/web-search.ts";
import type { Env } from "./types.ts";

export type ProbeStatus = "ok" | "failed" | "not_configured";

export interface ProviderProbe {
  family: string;
  label: string;
  configured: boolean;
  status: ProbeStatus;
  httpStatus?: number;
  latencyMs?: number;
  detail?: string;
}

export interface DeepHealthReport {
  ok: boolean;
  checkedAt: string;
  ageMs: number;
  providers: ProviderProbe[];
  bindings: Record<string, boolean>;
  config: { missingRequired: string[]; missingPending: string[] };
  /**
   * Funding headroom of each operator tenant (configured first-party and registered kind operator): billing, balance
   * days (prepaid only), cap headroom and its days at the trailing 7-day rate. A `blocked` one makes `ok` false.
   */
  funding: FundingHeadroom[];
  /**
   * The engine that runs each durable task (`lib/durable-task.ts`, selected by `DURABLE_TASK_ENGINE`):
   * `cloudflare_workflows` or `durable_object`; otherwise why none does, and the task is refused with a named 503:
   * `engine_not_selected` (the var is unset), `engine_unknown`, `engine_mismatch` (durable_object, and a Workflow
   * binding too), `not_configured` (the selected engine's binding is missing) or `class_not_registered`.
   */
  durableTasks: Record<DurableTaskName, DurableTaskEngineReport>;
}

export const DEEP_HEALTH_TTL_MS = 10 * 60_000;
export const DEEP_HEALTH_MIN_REFRESH_MS = 60_000;
const PROBE_TIMEOUT_MS = 8_000;

const BINDINGS = [
  "TENANT_DO", "AGENT_DO", "VOICE_CALL_DO", "SIGNUP_GUARD_DO", "CAMELFS_LINEAGE_DO", "CAMELFS_CONTAINER_DO",
  "CODEMODE_SANDBOX", "EVENTS_QUEUE", "BROWSER", "IMAGES", "SVG_RENDERER", "MEDIA_BUCKET", "CAMELFS_BUCKET", "ANALYTICS",
  "AGENT_DELETION_WORKFLOW", "DURABLE_TASK_DO",
] as const;
/** Without these the Worker is broken; the rest disable one feature each. */
const REQUIRED_BINDINGS = new Set(["TENANT_DO", "AGENT_DO", "CAMELFS_LINEAGE_DO", "CAMELFS_CONTAINER_DO", "CAMELFS_BUCKET", "MEDIA_BUCKET"]);

interface ProbeSpec {
  family: string;
  label: string;
  /** null: not configured. */
  request: () => { url: string; init: RequestInit; okStatuses?: number[] } | null;
  /** A failure found in a 2xx body, or null. */
  checkBody?: (body: unknown) => string | null;
}

const key = (value: string | undefined) => value?.trim() || "";

/** The v1 API root of an Azure OpenAI endpoint, as `normalizeAzureOpenAIBaseUrl` in pi/models.ts makes it. */
function azureBaseUrl(endpoint: string): string {
  const url = new URL(endpoint.trim());
  const path = url.pathname.replace(/\/+$/, "");
  return path === "" || path === "/openai" ? `${url.origin}/openai/v1` : endpoint.trim().replace(/\/+$/, "");
}

/** A 16-token response from the deployment the platform routes to, so DeploymentNotFound shows. */
function azureProbe(family: string, label: string, endpoint: string | undefined, apiKey: string | undefined, deployment: string): ProbeSpec {
  return {
    family,
    label,
    request: () => key(endpoint) && key(apiKey) ? {
      url: `${azureBaseUrl(key(endpoint))}/responses`,
      init: {
        method: "POST",
        headers: { "api-key": key(apiKey), "content-type": "application/json" },
        body: JSON.stringify({ model: deployment, input: "ping", max_output_tokens: 16, store: false }),
      },
    } : null,
  };
}

function bearerGet(url: string, token: string): { url: string; init: RequestInit } {
  return { url, init: { headers: { authorization: `Bearer ${token}` } } };
}

const SEARCH_LABELS: Record<DirectSearchProviderId, string> = { exa: "Exa search", brave: "Brave search", parallel: "Parallel search" };

/** One real one-result search per provider (about $0.001–0.007 each): no provider has a free key check. */
function searchProbe(env: Env, id: DirectSearchProviderId): ProbeSpec {
  return {
    family: `search_${id}`,
    label: SEARCH_LABELS[id],
    request: () => {
      const apiKey = key(env[SEARCH_KEY_ENV[id]] as string | undefined);
      return apiKey ? searchRequest(env, id, "Cloudflare Workers", 1, apiKey) : null;
    },
    checkBody: (body) => (parseResults(id, body).length ? null : "no results"),
  };
}

export function providerProbes(env: Env): ProbeSpec[] {
  return [
    ...DIRECT_SEARCH_PROVIDERS.map((id) => searchProbe(env, id)),
    azureProbe("azure_sol", "Azure Sol (gpt-6.1-terra)", env.AZURE_OPENAI_SOL_ENDPOINT, env.AZURE_OPENAI_SOL_API_KEY, "gpt-6.1-terra"),
    azureProbe("azure_luna", "Azure Luna (default model)", env.AZURE_OPENAI_LUNA_ENDPOINT, env.AZURE_OPENAI_LUNA_API_KEY, "gpt-6-luna"),
    {
      family: "openai",
      label: "OpenAI",
      request: () => key(env.OPENAI_API_KEY) ? bearerGet("https://api.openai.com/v1/models", key(env.OPENAI_API_KEY)) : null,
    },
    {
      family: "anthropic",
      label: "Anthropic",
      request: () => key(env.ANTHROPIC_API_KEY) ? {
        url: "https://api.anthropic.com/v1/models?limit=1",
        init: { headers: { "x-api-key": key(env.ANTHROPIC_API_KEY), "anthropic-version": "2023-06-01" } },
      } : null,
    },
    {
      family: "openrouter",
      label: "OpenRouter",
      request: () => key(env.OPENROUTER_API_KEY) ? bearerGet("https://openrouter.ai/api/v1/key", key(env.OPENROUTER_API_KEY)) : null,
    },
    {
      family: "gemini",
      label: "Gemini",
      request: () => key(env.GEMINI_API_KEY) ? {
        url: "https://generativelanguage.googleapis.com/v1beta/models?pageSize=1",
        init: { headers: { "x-goog-api-key": key(env.GEMINI_API_KEY) } },
      } : null,
    },
    {
      family: "elevenlabs",
      label: "ElevenLabs",
      request: () => key(env.ELEVENLABS_API_KEY) ? {
        url: "https://api.elevenlabs.io/v1/user/subscription",
        init: { headers: { "xi-api-key": key(env.ELEVENLABS_API_KEY) } },
      } : null,
    },
    {
      family: "stripe",
      label: "Stripe",
      // A restricted key without balance read answers 403: the key itself is valid.
      request: () => key(env.STRIPE_SECRET_KEY)
        ? { ...bearerGet("https://api.stripe.com/v1/balance", key(env.STRIPE_SECRET_KEY)), okStatuses: [403] }
        : null,
    },
  ];
}

/** A short cause from the status and the upstream error code; the body itself is never returned. */
function failureDetail(status: number, body: string): string {
  if (/DeploymentNotFound/i.test(body)) return `HTTP ${status}: deployment not found`;
  if (status === 401) return "HTTP 401: key rejected";
  if (status === 402 || /insufficient[_ ](credit|quota|balance)/i.test(body)) return `HTTP ${status}: out of credit`;
  if (status === 403) return "HTTP 403: key not allowed";
  if (status === 429) return "HTTP 429: rate limited";
  return `HTTP ${status}`;
}

const decodeProbeBody = Schema.decodeUnknownOption(Schema.fromJsonString(Schema.Unknown));

const runProbe = Effect.fn("DeepHealth.probe")(function*(
  spec: ProbeSpec, egress: EgressHttpClient["Service"], fetchImpl: typeof fetch,
): Effect.fn.Return<ProviderProbe> {
  const base = { family: spec.family, label: spec.label };
  let request;
  try {
    request = spec.request();
  } catch {
    return { ...base, configured: true, status: "failed", detail: "invalid endpoint" };
  }
  if (!request) return { ...base, configured: false, status: "not_configured" };

  const { url, init, okStatuses } = request;
  const started = Date.now();
  let outgoing;
  try {
    const headers: Record<string, string> = {};
    new Headers(init.headers).forEach((value, name) => { headers[name] = value; });
    outgoing = HttpClientRequest.make(init.method === "POST" ? "POST" : "GET")(url, {
      headers, body: init.body ? HttpBody.raw(init.body) : undefined,
    });
  } catch {
    return { ...base, configured: true, status: "failed", latencyMs: Date.now() - started, detail: "unreachable" };
  }
  const observed: { headers?: { status: number; latencyMs: number; accepted: boolean; checkBody: boolean }; timedOut?: boolean } = {};
  const fetchProbe: typeof fetch = async (input, options) => {
    const response = await fetchImpl(input, { ...options, redirect: "manual" }).catch((error: unknown) => {
      observed.timedOut = error instanceof Error && (error.name === "TimeoutError" || error.name === "AbortError");
      throw error;
    });
    const accepted = response.ok || Boolean(okStatuses?.includes(response.status));
    const checkBody = response.ok && Boolean(spec.checkBody);
    observed.headers = { status: response.status, latencyMs: Date.now() - started, accepted, checkBody };
    if (accepted && !checkBody && response.body) {
      await response.body.cancel();
      return new Response(null, { status: response.status, headers: response.headers });
    }
    return response;
  };
  const result = yield* egress.fetchWithPolicy(outgoing, {
    attemptTimeoutMs: PROBE_TIMEOUT_MS,
    totalTimeoutMs: PROBE_TIMEOUT_MS,
    // Keep the diagnostic response behavior of existing probes, including full JSON for searches.
    maxResponseBytes: Infinity,
  }).pipe(Effect.provideService(FetchHttpClient.Fetch, fetchProbe), Effect.withTracerEnabled(false), Effect.result);

  if (!observed.headers) {
    const timedOut = observed.timedOut || (Result.isFailure(result) && result.failure._tag === "UpstreamTimeoutError");
    return { ...base, configured: true, status: "failed", latencyMs: Date.now() - started, detail: timedOut ? "timed out" : "unreachable" };
  }
  const { status: httpStatus, latencyMs, accepted, checkBody } = observed.headers;
  const body = Result.isSuccess(result) ? new TextDecoder().decode(result.success.bytes) : "";
  const detail = !accepted ? failureDetail(httpStatus, body.slice(0, 4096))
    : checkBody ? spec.checkBody?.(Option.getOrNull(decodeProbeBody(body))) ?? undefined : undefined;
  return { ...base, configured: true, status: accepted && !detail ? "ok" : "failed", httpStatus, latencyMs, ...(detail ? { detail } : {}) };
});

type DeepHealthOptions = { refresh?: boolean; fetchImpl?: typeof fetch };

let cached: { at: number; report: DeepHealthReport } | null = null;
let inflight: Promise<DeepHealthReport> | null = null;

function deepHealthService(egress: EgressHttpClient["Service"]) {
  const build = Effect.fn("DeepHealth.build")(function*(
    env: Env, fetchImpl: typeof fetch = fetch, now = Date.now(),
  ): Effect.fn.Return<DeepHealthReport> {
    const [providers, funding] = yield* Effect.all([
      Effect.forEach(providerProbes(env), (spec) => runProbe(spec, egress, fetchImpl), { concurrency: "unbounded" }),
      env.TENANT_DO ? Effect.tryPromise(() => operatorFundingHeadroom(env, now)).pipe(
        Effect.catch(() => Effect.as(Effect.logWarning("Deep health could not read operator funding"), [])),
      ) : Effect.succeed([]),
    ], { concurrency: "unbounded" });
    const bindings = Object.fromEntries(BINDINGS.map((name) => [name, Boolean(env[name])]));
    const missing = missingWorkerConfig(env);
    return {
      ok: providers.every((p) => p.status !== "failed") && missing.required.length === 0 &&
        [...REQUIRED_BINDINGS].every((name) => bindings[name]) && funding.every((f) => f.status !== "blocked"),
      checkedAt: new Date(now).toISOString(),
      ageMs: 0,
      providers,
      bindings,
      config: { missingRequired: missing.required, missingPending: missing.optional },
      funding,
      durableTasks: durableTaskEngines(env),
    };
  });
  const get = Effect.fn("DeepHealth.get")((env: Env, options: DeepHealthOptions = {}) => Effect.promise(async () => {
    const now = Date.now();
    const maxAge = options.refresh ? DEEP_HEALTH_MIN_REFRESH_MS : DEEP_HEALTH_TTL_MS;
    if (cached && now - cached.at < maxAge) return { ...cached.report, ageMs: now - cached.at };
    // The shared probe run can outlive a caller that stops waiting for it.
    inflight ??= Effect.runPromise(build(env, options.fetchImpl))
      .then((report) => {
        cached = { at: Date.now(), report };
        return report;
      })
      .finally(() => {
        inflight = null;
      });
    const report = await inflight;
    return { ...report, ageMs: Math.max(0, Date.now() - Date.parse(report.checkedAt)) };
  }));
  return { build, get };
}

export class DeepHealth extends Context.Service<DeepHealth, ReturnType<typeof deepHealthService>>()("camelrun/DeepHealth") {
  static readonly layer = Layer.effect(DeepHealth)(Effect.map(EgressHttpClient, deepHealthService)).pipe(
    Layer.provide(EgressHttpClient.layer),
  );
}

export async function buildDeepHealth(env: Env, fetchImpl: typeof fetch = fetch, now = Date.now()): Promise<DeepHealthReport> {
  return Effect.runPromise(DeepHealth.use((service) => service.build(env, fetchImpl, now)).pipe(Effect.provide(DeepHealth.layer)));
}

/** The cached report, probing again when it is older than 10 minutes (or 1 minute with `refresh`). */
export async function deepHealth(env: Env, options: DeepHealthOptions = {}): Promise<DeepHealthReport> {
  return Effect.runPromise(DeepHealth.use((service) => service.get(env, options)).pipe(Effect.provide(DeepHealth.layer)));
}

/** Tests only. */
export function resetDeepHealthCache(): void {
  cached = null;
  inflight = null;
}
