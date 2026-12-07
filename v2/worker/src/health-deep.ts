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
import { durableTaskEngines, type DurableTaskEngineReport, type DurableTaskName } from "./lib/durable-task.ts";
import { operatorFundingHeadroom, type FundingHeadroom } from "./funding-guard.ts";
import { DIRECT_SEARCH_PROVIDERS, parseResults, SEARCH_KEY_ENV, searchRequest, type DirectSearchProviderId } from "./pi/web-search.ts";
import type { PendingConfigItem } from "./production-config.ts";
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
  /**
   * `missingRequired` and `missingPending`: this Worker's names `production.api` marks required or pending that its env
   * lacks. `pending`: every production Worker's pending names with owner, since and age (`overdue` after
   * `PENDING_OVERDUE_DAYS`); `set` on this Worker's means production has it, so promote it to required.
   */
  config: { missingRequired: string[]; missingPending: string[]; pending: PendingConfigItem[]; pendingOverdueDays: number };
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

async function runProbe(spec: ProbeSpec, fetchImpl: typeof fetch): Promise<ProviderProbe> {
  const base = { family: spec.family, label: spec.label };
  let request;
  try {
    request = spec.request();
  } catch {
    return { ...base, configured: true, status: "failed", detail: "invalid endpoint" };
  }
  if (!request) return { ...base, configured: false, status: "not_configured" };
  const started = Date.now();
  try {
    const res = await fetchImpl(request.url, { ...request.init, redirect: "manual", signal: AbortSignal.timeout(PROBE_TIMEOUT_MS) });
    const latencyMs = Date.now() - started;
    let ok = res.ok || Boolean(request.okStatuses?.includes(res.status));
    let detail: string | undefined;
    if (ok && res.ok && spec.checkBody) {
      detail = spec.checkBody(await res.json().catch(() => null)) ?? undefined;
      ok = !detail;
    } else if (ok) {
      await res.body?.cancel().catch(() => {});
    } else {
      detail = failureDetail(res.status, (await res.text().catch(() => "")).slice(0, 4096));
    }
    return { ...base, configured: true, status: ok ? "ok" : "failed", httpStatus: res.status, latencyMs, ...(detail ? { detail } : {}) };
  } catch (error) {
    const timedOut = error instanceof Error && (error.name === "TimeoutError" || error.name === "AbortError");
    return { ...base, configured: true, status: "failed", latencyMs: Date.now() - started, detail: timedOut ? "timed out" : "unreachable" };
  }
}

export async function buildDeepHealth(env: Env, fetchImpl: typeof fetch = fetch, now = Date.now()): Promise<DeepHealthReport> {
  const [providers, funding] = await Promise.all([
    Promise.all(providerProbes(env).map((spec) => runProbe(spec, fetchImpl))),
    env.TENANT_DO ? operatorFundingHeadroom(env, now).catch(() => [] as FundingHeadroom[]) : Promise.resolve([] as FundingHeadroom[]),
  ]);
  const bindings = Object.fromEntries(BINDINGS.map((name) => [name, Boolean((env as unknown as Record<string, unknown>)[name])]));
  // settings.json (~47 KiB) loads with the first deep health check, not when an isolate starts.
  const { missingWorkerConfig, pendingWorkerConfig, PENDING_OVERDUE_DAYS } = await import("./production-config.ts");
  const missing = missingWorkerConfig(env);
  const pending = pendingWorkerConfig(env, now);
  const ok = providers.every((p) => p.status !== "failed") &&
    missing.required.length === 0 &&
    [...REQUIRED_BINDINGS].every((name) => bindings[name]) &&
    funding.every((f) => f.status !== "blocked");
  return {
    ok,
    checkedAt: new Date(now).toISOString(),
    ageMs: 0,
    providers,
    bindings,
    config: { missingRequired: missing.required, missingPending: missing.optional, pending, pendingOverdueDays: PENDING_OVERDUE_DAYS },
    funding,
    durableTasks: durableTaskEngines(env),
  };
}

let cached: { at: number; report: DeepHealthReport } | null = null;
let inflight: Promise<DeepHealthReport> | null = null;

/** The cached report, probing again when it is older than 10 minutes (or 1 minute with `refresh`). */
export async function deepHealth(env: Env, options: { refresh?: boolean; fetchImpl?: typeof fetch } = {}): Promise<DeepHealthReport> {
  const now = Date.now();
  const maxAge = options.refresh ? DEEP_HEALTH_MIN_REFRESH_MS : DEEP_HEALTH_TTL_MS;
  if (cached && now - cached.at < maxAge) return { ...cached.report, ageMs: now - cached.at };
  inflight ??= buildDeepHealth(env, options.fetchImpl)
    .then((report) => {
      cached = { at: Date.now(), report };
      return report;
    })
    .finally(() => {
      inflight = null;
    });
  const report = await inflight;
  return { ...report, ageMs: Math.max(0, Date.now() - Date.parse(report.checkedAt)) };
}

/** Tests only. */
export function resetDeepHealthCache(): void {
  cached = null;
  inflight = null;
}
