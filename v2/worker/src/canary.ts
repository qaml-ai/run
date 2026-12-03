/**
 * The production Worker's scheduled monitoring (cron every 15 minutes, `wrangler.production.jsonc`):
 *
 * - The synthetic canary. As the canary tenant (`CANARY_TENANT_KEY`), through the same routes a customer calls:
 *   one tiny `/v2/runs` call per model in `CANARY_MODELS` and one `/v2/decisions` call every tick; once an hour
 *   (the tick in the first quarter of the hour) a `web_search` that must return a result, a `bash` tool call, and a
 *   Managed Agents session turn through `/anthropic/v1`. Each check is recorded to Analytics Engine
 *   (`canary_check`); a failing tick sends one `ops.canary_failed` alert.
 * - Analytics alerts. With `CF_ANALYTICS_API_TOKEN`, a query of the last 15 minutes of `camelrun_runs_prod` for
 *   platform-key failures: missing_provider_key, model_price_unknown, provider 401 and 402, Azure DeploymentNotFound.
 *   A class at or over its threshold sends one `ops.analytics_alert`.
 * - The funding monitor (`funding-guard.ts`): each operator tenant's cap and spend, `ops.funding_warning`.
 *
 * Alerts go where abuse alerts go: the webhooks of the `OPS_ABUSE_ALERT_TENANT_ID` tenant, through the events queue.
 * Every alert is also a structured `console.error` line (`event: "ops_alert"`), so a Workers Logs alert or a
 * Logpush filter can page without that tenant. Setup and cost: `v2/docs/MONITORING.md`.
 */
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as Redacted from "effect/Redacted";
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";
import { HttpBody, HttpClient, HttpClientRequest } from "effect/http";
import { recordCamelRunAnalyticsEffect } from "./analytics.ts";
import { randomId } from "./crypto.ts";
import { isCriticalSignal, recordCriticalSignal, type CriticalSignal } from "./critical-signal.ts";
import { EgressHttpClient } from "./effect/egress.ts";
import { ProviderError } from "./effect/errors.ts";
import { deliverWebhookMessageEffect } from "./webhooks.ts";
import { runFundingMonitor } from "./funding-guard.ts";
import type { Env, QueueMessagePayload } from "./types.ts";

/** One per alias and provider family: the default (Azure Sol), the OpenRouter aliases, Claude direct and via OpenRouter, Azure Luna. */
export const CANARY_MODELS = [
  "camelrun/default",
  "camelrun/fast",
  "camelrun/strong",
  "anthropic/claude-haiku-5-5",
  "openrouter/anthropic/claude-haiku-5.5",
  "azure/gpt-6-luna",
] as const;

/** The agent checks' model: the cheapest platform model with tool use. */
export const CANARY_AGENT_MODEL = "azure/gpt-6-luna";
export const CANARY_CLAUDE_MODEL = "claude-haiku-5-5";
const CHECK_TIMEOUT_MS = 120_000;
const ORIGIN = "https://run.camelai.com";

export interface CanaryResult {
  check: string;
  ok: boolean;
  durationMs: number;
  model?: string;
  httpStatus?: number;
  code?: string;
  detail?: string;
  costUsd?: number;
}

export type Call = (request: Request) => Promise<Response>;

interface Json {
  [key: string]: unknown;
}

class CheckFailure extends Error {
  readonly httpStatus?: number;
  readonly code?: string;
  constructor(message: string, httpStatus?: number, code?: string) {
    super(message);
    this.httpStatus = httpStatus;
    this.code = code;
  }
}

const errorMessage = (error: unknown) => error instanceof Error ? error.message : String(error);

/** `cr_live_<tenantId>.<…>` → tenantId. */
export function canaryTenantId(key: string | undefined): string | null {
  const match = /^cr_live_([A-Za-z0-9_-]+)\./.exec(key?.trim() ?? "");
  return match ? match[1]! : null;
}

function client(call: Call, key: string) {
  return async (method: string, path: string, body?: unknown, headers: Record<string, string> = {}): Promise<Json> => {
    const res = await call(new Request(`${ORIGIN}${path}`, {
      method,
      headers: { authorization: `Bearer ${key}`, ...(body === undefined ? {} : { "content-type": "application/json" }), ...headers },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    }));
    const json = (await res.json().catch(() => ({}))) as Json;
    if (!res.ok) {
      const error = (json.error ?? {}) as { code?: string; type?: string; message?: string };
      const code = error.code ?? error.type;
      throw new CheckFailure(error.message ?? `HTTP ${res.status}`, res.status, code);
    }
    return json;
  };
}

type Api = ReturnType<typeof client>;

/** A run record's failure, or null when it completed. */
function runFailure(run: Json): CheckFailure | null {
  if (run.status === "completed") return null;
  const error = (run.error ?? {}) as { code?: string; message?: string };
  return new CheckFailure(error.message ?? `run ${String(run.status)}`, undefined, error.code ?? String(run.status));
}

function costOf(run: Json): number | undefined {
  const cost = (run.usage as { costUsd?: unknown } | undefined)?.costUsd;
  return typeof cost === "number" ? cost : undefined;
}

const timed = Effect.fn("Canary.check")(function*(
  check: string, model: string | undefined, fn: () => Promise<{ costUsd?: number } | void>,
): Effect.fn.Return<CanaryResult> {
  const started = yield* Clock.currentTimeMillis;
  const result = yield* Effect.tryPromise({
    try: fn,
    catch: (error) => error instanceof CheckFailure ? error : new CheckFailure(errorMessage(error)),
  }).pipe(
    Effect.timeoutOrElse({ duration: CHECK_TIMEOUT_MS, orElse: () => Effect.fail(
      new CheckFailure(`timed out after ${CHECK_TIMEOUT_MS / 1000} s`, undefined, "timeout"),
    ) }),
    Effect.result,
  );
  const durationMs = (yield* Clock.currentTimeMillis) - started;
  if (Result.isFailure(result)) {
    const failure = result.failure;
    return {
      check,
      ok: false,
      durationMs,
      ...(model ? { model } : {}),
      ...(failure.httpStatus ? { httpStatus: failure.httpStatus } : {}),
      ...(failure.code ? { code: failure.code } : {}),
      detail: failure.message.slice(0, 240),
    };
  }
  const costUsd = result.success?.costUsd;
  return { check, ok: true, durationMs, ...(model ? { model } : {}), ...(costUsd !== undefined ? { costUsd } : {}) };
});

function modelCheck(api: Api, model: string) {
  return timed(`model:${model}`, model, async () => {
    const run = await api("POST", "/v2/runs", { model, input: "Reply with the single word OK.", maxSteps: 1, spendLimitUsd: 0.02 });
    const failure = runFailure(run);
    if (failure) throw failure;
    if (typeof run.text !== "string" || !run.text.trim()) throw new CheckFailure("empty reply", undefined, "empty_reply");
    return { costUsd: costOf(run) };
  });
}

function decisionsCheck(api: Api) {
  return timed("decisions", undefined, async () => {
    const out = await api("POST", "/v2/decisions", { input: "I was charged twice for my subscription.", choices: ["billing", "technical"] });
    if (out.choice !== "billing" && out.choice !== "technical") throw new CheckFailure("no choice in the answer", undefined, "bad_answer");
    return { costUsd: typeof out.costUsd === "number" ? out.costUsd : undefined };
  });
}

async function agentRun(api: Api, key: string, builtins: string[], prompt: string): Promise<Json> {
  await api("PUT", `/v2/agents/${key}`, {
    model: CANARY_AGENT_MODEL,
    instructions: "You are camelRun's production canary. Do exactly what is asked, then answer in one line.",
    builtins,
  });
  const run = await api("POST", `/v2/agents/${key}/runs`, { prompt, wait: true, maxSteps: 4, spendLimitUsd: 0.05, whileRunning: "queue" });
  const failure = runFailure(run);
  if (failure) throw failure;
  return run;
}

function toolCalled(run: Json, pattern: RegExp): boolean {
  const calls = Array.isArray(run.toolCalls) ? (run.toolCalls as Array<{ name?: string; ok?: boolean }>) : [];
  return calls.some((c) => pattern.test(c.name ?? "") && c.ok !== false);
}

function webSearchCheck(api: Api) {
  return timed("web_search", CANARY_AGENT_MODEL, async () => {
    const run = await agentRun(api, "canary-web-search", ["web_search"],
      "Call web_search once with the query \"Cloudflare Workers documentation\". Reply with only the URL of the first result.");
    if (!toolCalled(run, /^web_search$/)) throw new CheckFailure("web_search was not called or failed", undefined, "tool_failed");
    if (!/https?:\/\/\S+/.test(String(run.text ?? ""))) throw new CheckFailure("no result URL in the answer", undefined, "no_results");
    return { costUsd: costOf(run) };
  });
}

function bashCheck(api: Api) {
  return timed("bash", CANARY_AGENT_MODEL, async () => {
    const nonce = randomId("ok", 6);
    const run = await agentRun(api, "canary-bash", ["bash"], `Run \`echo ${nonce}\` with the bash tool. Reply with only its output.`);
    if (!toolCalled(run, /bash/)) throw new CheckFailure("bash was not called or failed", undefined, "tool_failed");
    if (!String(run.text ?? "").includes(nonce)) throw new CheckFailure("the answer lacks the command output", undefined, "bad_answer");
    return { costUsd: costOf(run) };
  });
}

/** A Managed Agents turn: find or create the canary agent and environment, open a session, send one message. */
function managedAgentsCheck(api: Api) {
  return timed("managed_agents", CANARY_CLAUDE_MODEL, async () => {
    const h = { "anthropic-version": "2023-06-01", "anthropic-beta": "managed-agents-2026-04-01" };
    const cma = (method: string, path: string, body?: unknown) => api(method, `/anthropic/v1${path}`, body, h);
    const named = async (path: string, create: Json) => {
      const list = await cma("GET", `${path}?limit=100`);
      const found = (list.data as Json[] | undefined)?.find((d) => d.name === create.name);
      return String((found ?? await cma("POST", path, create)).id);
    };
    const environment = await named("/environments", { name: "camelrun-canary", config: { type: "cloud" } });
    const agent = await named("/agents", { name: "camelrun-canary", model: CANARY_CLAUDE_MODEL, system: "Answer in one word." });
    const session = String((await cma("POST", "/sessions", { agent, environment_id: environment })).id);
    try {
      await cma("POST", `/sessions/${session}/events`, { events: [{ type: "user.message", content: [{ type: "text", text: "Reply with OK." }] }] });
      for (let attempt = 0; attempt < 45; attempt++) {
        const events = ((await cma("GET", `/sessions/${session}/events?limit=1000`)).data as Json[] | undefined) ?? [];
        const error = events.find((e) => e.type === "session.error");
        if (error) {
          const detail = (error.error ?? {}) as { type?: string; message?: string };
          throw new CheckFailure(detail.message ?? "session.error", undefined, detail.type ?? "session_error");
        }
        const replied = events.some((e) => e.type === "agent.message");
        if (replied && events.at(-1)?.type === "session.status_idle") return;
        await Effect.runPromise(Effect.sleep(2_000));
      }
      throw new CheckFailure("no agent.message before the session went idle", undefined, "no_reply");
    } finally {
      await cma("DELETE", `/sessions/${session}`).catch(() => {});
    }
  });
}

export const OPS_ALERT_NOT_CONFIGURED = "OPS_ABUSE_ALERT_TENANT_ID is not set: ops alerts reach no receiver, only Workers Logs";

/** The tenant whose webhooks receive ops alerts, or null when none is configured. */
export function opsAlertDestination(env: Pick<Env, "OPS_ABUSE_ALERT_TENANT_ID">): string | null {
  return env.OPS_ABUSE_ALERT_TENANT_ID?.trim() || null;
}

/**
 * Sends one ops alert: a structured error line always, and the ops alert tenant's webhooks when it is configured.
 * `inline` delivers to those webhooks now instead of through the events queue, and throws when that fails: the
 * dead-letter consumer uses it so an alert about a lost message can never be lost into the same queue.
 */
export const sendOpsAlertEffect = Effect.fn("Canary.sendOpsAlert")(function*(
  env: Env,
  eventType: string,
  eventId: string,
  payload: Record<string, unknown>,
  options: { inline?: boolean } = {},
) {
  console.error(JSON.stringify({ event: "ops_alert", eventType, eventId, ...payload }));
  const tenantId = opsAlertDestination(env);
  if (!tenantId) {
    // Not a silent drop: the line above is all there is, so say so at error level. The ops `health` report flags it too.
    console.error(JSON.stringify({ event: "ops_alert_undelivered", eventType, eventId, reason: OPS_ALERT_NOT_CONFIGURED }));
    return;
  }
  const message: Extract<QueueMessagePayload, { kind: "webhook" }> = {
    kind: "webhook", tenantId, eventType, eventId, createdAt: yield* Clock.currentTimeMillis, payload,
  };
  if (options.inline) {
    yield* deliverWebhookMessageEffect(env, message, true);
    return;
  }
  const send = Effect.gen(function*() {
    const queue = env.EVENTS_QUEUE;
    if (queue) yield* Effect.tryPromise(() => queue.send(message));
    else yield* deliverWebhookMessageEffect(env, message, true);
  });
  yield* send.pipe(Effect.catchCause(() => Effect.sync(() => {
    console.error(JSON.stringify({ event: "ops_alert_delivery_failed", eventType, eventId }));
    recordCriticalSignal(env.ANALYTICS, "ops_alert_delivery_failed", { detail: `${eventType} ${eventId}` });
  })));
});

export async function sendOpsAlert(
  env: Env,
  eventType: string,
  eventId: string,
  payload: Record<string, unknown>,
  options: { inline?: boolean } = {},
): Promise<void> {
  return Effect.runPromise(sendOpsAlertEffect(env, eventType, eventId, payload, options).pipe(
    Effect.mapError((error) => error.cause),
  ));
}

export const runCanaryEffect = Effect.fn("Canary.run")(function*(env: Env, call: Call, scheduledTime: number) {
  const key = env.CANARY_TENANT_KEY?.trim();
  const tenantId = canaryTenantId(key);
  if (!key || !tenantId) return [];
  const api = client(call, key);
  const hourly = new Date(scheduledTime).getUTCMinutes() < 15;
  const results = yield* Effect.all([
    ...CANARY_MODELS.map((model) => modelCheck(api, model)),
    decisionsCheck(api),
    ...(hourly ? [webSearchCheck(api), bashCheck(api), managedAgentsCheck(api)] : []),
  ], { concurrency: "unbounded" });
  for (const r of results) {
    yield* recordCamelRunAnalyticsEffect(env, {
      event: "canary_check",
      tenantId,
      agentId: `canary:${r.check}`,
      status: r.ok ? "completed" : "failed",
      model: r.model,
      errorCode: r.code ?? (r.ok ? "" : r.httpStatus ? `http_${r.httpStatus}` : "failed"),
      errorSummary: r.detail,
      durationMs: r.durationMs,
      costUsd: r.costUsd,
    });
  }
  const failed = results.filter((r) => !r.ok);
  if (failed.length) {
    const tick = new Date(scheduledTime).toISOString().slice(0, 16);
    yield* sendOpsAlertEffect(env, "ops.canary_failed", `canary:${tick}`, {
      tick,
      failed: failed.map(({ check, model, httpStatus, code, detail }) => ({ check, model, httpStatus, code, detail })),
      passed: results.length - failed.length,
    });
  }
  return results;
});

export async function runCanary(env: Env, call: Call, scheduledTime: number): Promise<CanaryResult[]> {
  return Effect.runPromise(runCanaryEffect(env, call, scheduledTime).pipe(Effect.mapError((error) => error.cause)));
}

// ---- Analytics alerts ----

export const ANALYTICS_DATASET = "camelrun_runs_prod";
export const DEFAULT_ACCOUNT_ID = "85bbd288051330fb51ee1c86031a299b";

/**
 * Failure classes and how many in 15 minutes page. One missing key or deployment is already a gap. The critical
 * signals (`critical-signal.ts`) and an unresolved model cost page on the first one: they are money, abuse or
 * delivery losses that Workers Logs, sampled in production, may not have kept.
 */
export const ANALYTICS_ALERT_THRESHOLDS = {
  missing_provider_key: 3,
  model_price_unknown: 5,
  provider_auth: 3,
  provider_credit: 1,
  deployment_not_found: 1,
  model_cost_unresolved: 1,
  settlement_stuck: 1,
  settlement_dropped: 1,
  auto_top_up_unconfirmed: 1,
  auto_top_up_disputed: 1,
  stripe_credit_conflict: 1,
  abuse_alert_delivery_failed: 1,
  outbound_delivery_dropped: 1,
  auth_limiter_fail_open: 1,
  ops_alert_delivery_failed: 1,
} as const satisfies Record<string, number> & Record<CriticalSignal, number>;
export type AlertClass = keyof typeof ANALYTICS_ALERT_THRESHOLDS;

/** `event` is the row's blob1: a critical signal or unresolved cost is classed by its event, a run failure by code and summary. */
export function classifyFailure(code: string, summary: string, event = "run_failed"): AlertClass | null {
  if (event === "critical_signal") return isCriticalSignal(code) ? code : null;
  if (event === "model_cost_unresolved") return "model_cost_unresolved";
  if (code === "missing_provider_key") return "missing_provider_key";
  if (code === "model_price_unknown") return "model_price_unknown";
  if (/DeploymentNotFound/i.test(summary)) return "deployment_not_found";
  // The tenant's own balance and spend limit are not provider problems.
  if (code === "insufficient_credits" || code === "spend_limit_exceeded") return null;
  if (/\b402\b|payment required|insufficient[_ ](credits|quota|balance)|credit balance is too low/i.test(summary)) return "provider_credit";
  if (/\b401\b|unauthori[sz]ed|invalid[_ ]?(x-)?api[_ ]?key|incorrect api key|authentication[_ ]error/i.test(summary)) return "provider_auth";
  return null;
}

/** The SQL the alert runs (also in MONITORING.md for by-hand use). Tenant ids are `[A-Za-z0-9_-]`. */
export function analyticsAlertSql(excludeTenantId: string | null): string {
  const exclude = excludeTenantId && /^[A-Za-z0-9_-]+$/.test(excludeTenantId) ? `\n  AND index1 != '${excludeTenantId}'` : "";
  return `SELECT blob1 AS event, blob7 AS code, blob8 AS summary, blob6 AS model, SUM(_sample_interval) AS n
FROM ${ANALYTICS_DATASET}
WHERE timestamp >= NOW() - INTERVAL '15' MINUTE
  AND ((blob1 IN ('run_failed', 'model_stream_error')
    AND blob10 != 'byok'${exclude.replace("\n  ", "\n    ")})
    OR blob1 IN ('critical_signal', 'model_cost_unresolved'))
GROUP BY event, code, summary, model
ORDER BY n DESC
LIMIT 500`;
}

export interface AlertSpike {
  class: AlertClass;
  count: number;
  threshold: number;
  models: string[];
  /** Critical signals and unresolved costs: up to 5 of their (sanitized) summaries, which name the refs. */
  examples?: string[];
}

export function analyticsSpikes(rows: Array<{ event?: unknown; code?: unknown; summary?: unknown; model?: unknown; n?: unknown }>): AlertSpike[] {
  const byClass = new Map<AlertClass, { count: number; models: Map<string, number>; examples: string[] }>();
  for (const row of rows) {
    const cls = classifyFailure(String(row.code ?? ""), String(row.summary ?? ""), row.event === undefined ? undefined : String(row.event));
    if (!cls) continue;
    const n = Number(row.n) || 0;
    const entry = byClass.get(cls) ?? { count: 0, models: new Map(), examples: [] as string[] };
    entry.count += n;
    const summary = String(row.summary ?? "");
    if ((row.event === "critical_signal" || row.event === "model_cost_unresolved") && summary && entry.examples.length < 5) entry.examples.push(summary);
    const model = String(row.model ?? "");
    if (model) entry.models.set(model, (entry.models.get(model) ?? 0) + n);
    byClass.set(cls, entry);
  }
  return [...byClass]
    .filter(([cls, e]) => e.count >= ANALYTICS_ALERT_THRESHOLDS[cls])
    .map(([cls, e]) => ({
      class: cls,
      count: e.count,
      threshold: ANALYTICS_ALERT_THRESHOLDS[cls],
      models: [...e.models].sort((a, b) => b[1] - a[1]).slice(0, 5).map(([m]) => m),
      ...(e.examples.length ? { examples: e.examples } : {}),
    }));
}

const decodeAnalyticsRows = Schema.decodeUnknownEffect(Schema.fromJsonString(Schema.Struct({
  data: Schema.optionalKey(Schema.NullOr(Schema.Array(Schema.Unknown))),
})));

const queryAnalyticsRows = Effect.fn("Canary.queryAnalyticsRows")(function*(
  account: string, token: Redacted.Redacted<string>, sql: string,
) {
  const client = yield* EgressHttpClient;
  const request = HttpClientRequest.post(`https://api.cloudflare.com/client/v4/accounts/${account}/analytics_engine/sql`).pipe(
    HttpClientRequest.setHeader("authorization", `Bearer ${Redacted.value(token)}`),
    HttpClientRequest.setBody(HttpBody.raw(sql)),
  );
  const { response, bytes } = yield* client.fetchWithPolicy(request, {
    attemptTimeoutMs: 20_000, totalTimeoutMs: 20_000, maxResponseBytes: Infinity,
  }).pipe(Effect.provideService(HttpClient.TracerPropagationEnabled, false));
  if (response.status < 200 || response.status >= 300) {
    return yield* Effect.fail(new ProviderError({ code: "analytics_query_failed", message: `HTTP ${response.status}` }));
  }
  return yield* decodeAnalyticsRows(new TextDecoder().decode(bytes)).pipe(
    Effect.mapError(() => new ProviderError({ code: "analytics_query_failed", message: "Invalid Analytics Engine response" })),
  );
});

export const checkAnalyticsAlertsEffect = Effect.fn("Canary.checkAnalyticsAlerts")(function*(env: Env, scheduledTime: number) {
  const token = env.CF_ANALYTICS_API_TOKEN?.trim();
  if (!token) return [];
  const account = env.CF_ANALYTICS_ACCOUNT_ID?.trim() || DEFAULT_ACCOUNT_ID;
  const result = yield* queryAnalyticsRows(account, Redacted.make(token), analyticsAlertSql(canaryTenantId(env.CANARY_TENANT_KEY)))
    .pipe(Effect.result);
  if (Result.isFailure(result)) {
    console.error(JSON.stringify({ event: "analytics_alert_query_failed", error: result.failure.message }));
    return [];
  }
  const rows = (result.success.data ?? []).filter((row): row is Record<string, unknown> =>
    typeof row === "object" && row !== null);
  const spikes = analyticsSpikes(rows);
  if (spikes.length) {
    const tick = new Date(scheduledTime).toISOString().slice(0, 16);
    yield* sendOpsAlertEffect(env, "ops.analytics_alert", `analytics:${tick}`, { tick, window: "15m", dataset: ANALYTICS_DATASET, spikes });
  }
  return spikes;
});

export async function checkAnalyticsAlerts(env: Env, scheduledTime: number, fetchImpl: typeof fetch = fetch): Promise<AlertSpike[]> {
  const fetchAnalytics: typeof fetch = async (input, init) => {
    const response = await fetchImpl(input instanceof URL ? input.href : input, init);
    if (response.ok || !response.body) return response;
    // Report the HTTP status even when an error body hangs or fails to decode.
    void response.body.cancel().catch(() => undefined);
    return new Response(null, { status: response.status, statusText: response.statusText, headers: response.headers });
  };
  return Effect.runPromise(checkAnalyticsAlertsEffect(env, scheduledTime).pipe(
    Effect.provide(EgressHttpClient.testLayer(fetchAnalytics)),
    Effect.mapError((error) => error.cause),
  ));
}

export async function runScheduledMonitoring(env: Env, call: Call, scheduledTime: number): Promise<void> {
  await Promise.all([
    runCanary(env, call, scheduledTime).catch((error: unknown) => {
      console.error(JSON.stringify({ event: "canary_crashed", error: error instanceof Error ? error.message : String(error) }));
    }),
    checkAnalyticsAlerts(env, scheduledTime),
    runFundingMonitor(env, scheduledTime).catch((error: unknown) => {
      console.error(JSON.stringify({ event: "funding_monitor_crashed", error: error instanceof Error ? error.message : String(error) }));
    }),
  ]);
}
