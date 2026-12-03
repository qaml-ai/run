/**
 * Self-host stand-ins for the two Cloudflare bindings camelRun uses, for a deployment on plain workerd (or a Cloudflare
 * account without Workers AI or Browser Run). Bind them as `AI` and `BROWSER` (see `self-host/wrangler.jsonc` and
 * `docs/operations/self-host.md`). Each implements only the subset the Worker uses (`worker/src/bindings/` and
 * `runWorkersAi` in `worker/src/decision-classifiers.ts`); a call outside it is a TypeError on the binding, never
 * something else answering.
 *
 * AiShim
 * - `websearch({ provider, query, limit })`: Cloudflare Web Search's provider name (`ceramic`, `exa`, `linkup`)
 *   goes to the direct provider the operator mapped it to in `SELF_HOST_SEARCH_PROVIDERS` (JSON, e.g.
 *   `{"ceramic":"brave"}`), on that provider's key (`EXA_API_KEY`, `BRAVE_SEARCH_API_KEY`, `PARALLEL_API_KEY`). The
 *   answer says what answered (`metadata.answeredBy`). An unmapped provider throws `search_provider_not_configured`;
 *   nothing is substituted.
 * - `run(model, input)`: the exact model id and input on the Workers AI REST API (`POST {base}/run` with
 *   `{model, input}`, the call pi-ai's `cloudflare-workers-ai-system-one` makes), where `base` is
 *   `SELF_HOST_WORKERS_AI_URL`, else `https://api.cloudflare.com/client/v4/accounts/{SELF_HOST_WORKERS_AI_ACCOUNT_ID}/ai`,
 *   with `SELF_HOST_WORKERS_AI_API_TOKEN` as the bearer token. It answers the envelope's `result`, as the binding
 *   does. Neither configured: `ai_run_not_configured`. The model id is never rewritten.
 *
 * BrowserShim
 * - `quickAction(action, payload)`: runs the Quick Action over CDP. `payload.browser: "kitesurf"` goes to
 *   `BROWSER_KITESURF_CDP_URL` (a Kitesurf container: `ghcr.io/cloudflare/kitesurf`, `ws://<host>:8787/devtools/browser`);
 *   otherwise (Chromium) to `BROWSER_CDP_URL` (a Chrome or Browserless container), in a fresh browser context that is
 *   disposed afterwards, so actions share no cookies. `*_CDP_HEADERS` (JSON) go on the WebSocket upgrade. An engine
 *   without an endpoint answers `browser_not_configured`; the other engine is never used in its place. Responses
 *   carry `x-camelrun-answered-by`.
 * - `acquire`, `connectSession`, `closeSession`, `getSession`: Browser Run's Chromium sessions, as browser contexts
 *   on `BROWSER_CDP_URL` held by `BrowserShimSessionDO` (`browser-sessions.ts`, bound as `BROWSER_SHIM_SESSIONS`).
 *
 * A CDP URL ending in `/json/version` (a plain Chrome's `--remote-debugging-port`) is resolved to the browser's
 * WebSocket URL on every connection, since Chrome changes it on each start.
 */
import { WorkerEntrypoint } from "cloudflare:workers";
import * as Config from "effect/Config";
import * as ConfigProvider from "effect/ConfigProvider";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Redacted from "effect/Redacted";
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";
import { FetchHttpClient, HttpClient, HttpClientRequest, HttpServerResponse } from "effect/http";
import { cdpQuickAction, type CdpEndpoint, type CdpQuickActionOptions, type QuickActionName } from "../worker/src/lib/cdp.ts";
import {
  DIRECT_SEARCH_PROVIDERS,
  platformSearchCredentials,
  webSearch,
  WebSearchError,
  type SearchEnv,
} from "../worker/src/pi/web-search.ts";
import type { BrowserShimSessionDO, ShimSessionInfo } from "./browser-sessions.ts";

export interface ShimEnv extends SearchEnv {
  SELF_HOST_SEARCH_PROVIDERS?: string;
  SELF_HOST_WORKERS_AI_URL?: string;
  SELF_HOST_WORKERS_AI_ACCOUNT_ID?: string;
  SELF_HOST_WORKERS_AI_API_TOKEN?: string;
  BROWSER_CDP_URL?: string;
  BROWSER_CDP_HEADERS?: string;
  BROWSER_KITESURF_CDP_URL?: string;
  BROWSER_KITESURF_CDP_HEADERS?: string;
  BROWSER_SHIM_SESSIONS?: DurableObjectNamespace<BrowserShimSessionDO>;
}

const decodeStringRecord = Schema.decodeUnknownOption(Schema.Record(Schema.String, Schema.String));
const isDirectProvider = Schema.is(Schema.Literals(DIRECT_SEARCH_PROVIDERS));
const searchProviders = Config.String("SELF_HOST_SEARCH_PROVIDERS").pipe(Config.withDefault(""));
const aiConfig = Config.all({
  SELF_HOST_WORKERS_AI_URL: Config.String("SELF_HOST_WORKERS_AI_URL").pipe(Config.withDefault("")),
  SELF_HOST_WORKERS_AI_ACCOUNT_ID: Config.String("SELF_HOST_WORKERS_AI_ACCOUNT_ID").pipe(Config.withDefault("")),
  token: Config.Redacted("SELF_HOST_WORKERS_AI_API_TOKEN").pipe(Config.option),
});
const isModel = Schema.is(Schema.NonEmptyString);
const decodeAiEnvelope = Schema.decodeUnknownOption(Schema.fromJsonString(Schema.Struct({
  success: Schema.optionalKey(Schema.Unknown),
  result: Schema.optionalKey(Schema.Unknown),
  errors: Schema.optionalKey(Schema.Unknown),
})));
const decodeCdpVersion = Schema.decodeUnknownOption(Schema.Struct({ webSocketDebuggerUrl: Schema.String }));

const asError = (err: unknown) => err instanceof Error ? err : new Error(String(err));

function runShimHttp<A, E>(effect: Effect.Effect<A, E, HttpClient.HttpClient>, fetchImpl: typeof fetch = fetch): Promise<A> {
  return Effect.runPromise(effect.pipe(
    Effect.provide(FetchHttpClient.layer),
    Effect.provideService(FetchHttpClient.Fetch, (url, init) => fetchImpl(url instanceof URL ? url.toString() : url, init)),
    Effect.provideService(HttpClient.TracerPropagationEnabled, false),
  ));
}

export function parseJsonObject(raw: string | undefined, name: string): Record<string, string> {
  if (!raw?.trim()) return {};
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    throw new Error(`${name} is not JSON`);
  }
  const decoded = decodeStringRecord(parsed);
  if (Option.isNone(decoded)) {
    throw new Error(`${name} must be a JSON object of strings`);
  }
  return decoded.value;
}

const websearch = Effect.fn("AiShim.websearch")(function* (env: ShimEnv, req: { provider?: string; query?: string; limit?: number }) {
  const name = req.provider ?? "";
  const raw = yield* searchProviders.parse(ConfigProvider.fromUnknown({ SELF_HOST_SEARCH_PROVIDERS: env.SELF_HOST_SEARCH_PROVIDERS }));
  const map = parseJsonObject(raw, "SELF_HOST_SEARCH_PROVIDERS");
  const target = map[name];
  if (!isDirectProvider(target)) {
    throw new Error(
      `search_provider_not_configured: Cloudflare Web Search provider '${name}' is not mapped on this self-hosted deployment ` +
        `(set SELF_HOST_SEARCH_PROVIDERS, e.g. {"${name || "ceramic"}":"exa"}, with that provider's key; or set WEB_SEARCH_DEFAULT_PROVIDER to exa, brave or parallel)`,
    );
  }
  const started = Date.now();
  const out = yield* Effect.tryPromise({
    try: (signal) => webSearch(env, { query: req.query, limit: req.limit }, { provider: target }, { credentials: platformSearchCredentials(env), signal }),
    catch: (err) => err instanceof WebSearchError ? new Error(err.message) : err,
  });
  return HttpServerResponse.toWeb(HttpServerResponse.jsonUnsafe({
    items: out.results.map((r) => ({
      title: r.title,
      url: r.url,
      ...(r.snippet || r.highlight ? { description: r.snippet ?? r.highlight } : {}),
      ...(r.published ? { lastModifiedDate: r.published } : {}),
    })),
    metadata: { query: out.query, requestId: `self-host-${started}`, latencyMs: Date.now() - started, answeredBy: target },
  }));
});

/** Cloudflare Web Search, answered by the direct provider the operator mapped `req.provider` to. */
export function aiShimWebsearch(env: ShimEnv, req: { provider?: string; query?: string; limit?: number }): Promise<Response> {
  return Effect.runPromise(websearch(env, req));
}

/** The Workers AI REST base `run` posts to (`{base}/run`), or null when the operator configured none. */
export function workersAiBase(env: ShimEnv): string | null {
  const url = env.SELF_HOST_WORKERS_AI_URL?.trim();
  if (url) return url.replace(/\/+$/, "");
  const account = env.SELF_HOST_WORKERS_AI_ACCOUNT_ID?.trim();
  return account ? `https://api.cloudflare.com/client/v4/accounts/${encodeURIComponent(account)}/ai` : null;
}

const runWorkersAi = Effect.fn("AiShim.run")(function* (env: ShimEnv, model: unknown, input: unknown) {
  if (!isModel(model)) throw new Error("invalid_request: AI.run needs a model id");
  const config = yield* aiConfig.parse(ConfigProvider.fromUnknown({
    SELF_HOST_WORKERS_AI_URL: env.SELF_HOST_WORKERS_AI_URL,
    SELF_HOST_WORKERS_AI_ACCOUNT_ID: env.SELF_HOST_WORKERS_AI_ACCOUNT_ID,
    SELF_HOST_WORKERS_AI_API_TOKEN: env.SELF_HOST_WORKERS_AI_API_TOKEN,
  }));
  const base = workersAiBase(config);
  const token = Option.isSome(config.token) ? Redacted.value(config.token.value).trim() : "";
  if (!base || (!config.SELF_HOST_WORKERS_AI_URL.trim() && !token)) {
    throw new Error(
      `ai_run_not_configured: ${model} runs on Workers AI, which this self-hosted deployment does not reach ` +
        "(set SELF_HOST_WORKERS_AI_ACCOUNT_ID and the secret SELF_HOST_WORKERS_AI_API_TOKEN, or SELF_HOST_WORKERS_AI_URL to a server with the same API)",
    );
  }
  const req = HttpClientRequest.post(`${base}/run`, {
    headers: token ? { authorization: `Bearer ${token}` } : {},
  }).pipe(HttpClientRequest.bodyJsonUnsafe({ model, input }));
  const res = yield* HttpClient.execute(req).pipe(Effect.mapError((err) => err.cause ?? err));
  const text = yield* res.text.pipe(Effect.mapError((err) => err.cause ?? err));
  const body = Option.getOrNull(decodeAiEnvelope(text)); // reported below with the status
  if (res.status < 200 || res.status >= 300 || !body || body.success === false || body.result === undefined) {
    const errors = Array.isArray(body?.errors) ? body.errors : [];
    const messages = errors.map((e) => (typeof e?.message === "string" ? e.message : "")).filter(Boolean);
    throw new Error(
      `ai_run_failed: Workers AI REST answered HTTP ${res.status} for ${model}${messages.length ? `: ${messages.join("; ")}` : body ? "" : ` (not JSON: ${text.slice(0, 200)})`}`,
    );
  }
  return body.result;
});

/** Workers AI `run`, on the REST API with the exact model id. Answers what the binding answers: the envelope's `result`. */
export function aiShimRun(env: ShimEnv, model: unknown, input: unknown, fetchImpl: typeof fetch = fetch): Promise<unknown> {
  return runShimHttp(runWorkersAi(env, model, input), fetchImpl);
}

function notConfigured(engine: string, variable: string): Response {
  return cdpFailure("browser_not_configured", `the ${engine} engine has no CDP endpoint on this self-hosted deployment (set ${variable})`, 503);
}

/** The operator's CDP endpoint for an engine, or null when its URL is unset. */
export function shimCdpEndpoint(env: ShimEnv, engine: "kitesurf" | "chromium"): CdpEndpoint | null {
  const kitesurf = engine === "kitesurf";
  const url = (kitesurf ? env.BROWSER_KITESURF_CDP_URL : env.BROWSER_CDP_URL)?.trim();
  if (!url) return null;
  const headers = parseJsonObject(kitesurf ? env.BROWSER_KITESURF_CDP_HEADERS : env.BROWSER_CDP_HEADERS, kitesurf ? "BROWSER_KITESURF_CDP_HEADERS" : "BROWSER_CDP_HEADERS");
  return { url, ...(Object.keys(headers).length ? { headers } : {}) };
}

const resolveEndpoint = Effect.fn("BrowserShim.resolveCdpEndpoint")(function* (endpoint: CdpEndpoint) {
  const configured = yield* Effect.try({ try: () => new URL(endpoint.url.replace(/^ws(s?):\/\//i, "http$1://")), catch: asError });
  if (!configured.pathname.endsWith("/json/version")) return endpoint;
  const res = yield* HttpClient.get(configured, { headers: endpoint.headers ?? {} }).pipe(Effect.mapError((err) =>
    new Error(`browser_cdp_connect_failed: could not reach ${configured.origin}/json/version (${asError(err.cause ?? err).message})`),
  ));
  const json = yield* res.json.pipe(Effect.orElseSucceed(() => null));
  const body = Option.getOrNull(decodeCdpVersion(json));
  if (res.status < 200 || res.status >= 300 || !body) {
    return yield* Effect.fail(new Error(`browser_cdp_connect_failed: ${configured.origin}/json/version answered HTTP ${res.status} without a webSocketDebuggerUrl`));
  }
  const ws = yield* Effect.try({ try: () => new URL(body.webSocketDebuggerUrl), catch: asError });
  ws.host = configured.host;
  ws.protocol = configured.protocol === "https:" ? "wss:" : "ws:";
  return { ...endpoint, url: ws.toString() };
});

/**
 * A `/json/version` URL (plain Chrome) resolved to the browser's current WebSocket URL, on the configured host and
 * port (Chrome reports the address it bound, which may not be the one this Worker reaches it at). Others unchanged.
 */
export function resolveCdpEndpoint(endpoint: CdpEndpoint, fetchImpl: typeof fetch = fetch): Promise<CdpEndpoint> {
  return runShimHttp(resolveEndpoint(endpoint), fetchImpl);
}

function cdpFailure(code: string, message: string, status: number): Response {
  return HttpServerResponse.toWeb(HttpServerResponse.jsonUnsafe({ success: false, errors: [{ code, message }] }, { status }));
}

const quickAction = Effect.fn("BrowserShim.quickAction")(function* (
  env: ShimEnv, action: QuickActionName, payload: Record<string, unknown>, opts: CdpQuickActionOptions,
) {
  const kitesurf = payload.browser === "kitesurf";
  const engine = kitesurf ? "kitesurf" : "chromium";
  const configured = shimCdpEndpoint(env, engine);
  if (!configured) return notConfigured(engine, kitesurf ? "BROWSER_KITESURF_CDP_URL" : "BROWSER_CDP_URL");
  const endpoint = yield* Effect.result(resolveEndpoint(configured));
  if (Result.isFailure(endpoint)) return cdpFailure("browser_cdp_connect_failed", endpoint.failure.message, 502);
  const { browser: _engine, ...rest } = payload;
  // Chromium is one shared browser: each action gets its own context. Kitesurf starts a fresh browser per connection.
  const res = yield* Effect.promise(() => cdpQuickAction(endpoint.success, action, rest, { ...opts, ...(kitesurf ? {} : { isolatedContext: true }) }));
  return HttpServerResponse.toWeb(HttpServerResponse.fromWeb(res).pipe(
    HttpServerResponse.setHeader("x-camelrun-answered-by", `self-host-cdp:${engine}`),
  ));
});

/** A Browser Run Quick Action over the operator's CDP endpoint for the requested engine. */
export function browserShimQuickAction(
  env: ShimEnv,
  action: QuickActionName,
  payload: Record<string, unknown>,
  opts: CdpQuickActionOptions = {},
): Promise<Response> {
  return runShimHttp(quickAction(env, action, payload, opts));
}

export class AiShim extends WorkerEntrypoint<ShimEnv> {
  websearch(req: { provider?: string; query?: string; limit?: number }): Promise<Response> {
    return aiShimWebsearch(this.env, req);
  }

  run(model: string, input: unknown): Promise<unknown> {
    return aiShimRun(this.env, model, input);
  }
}

function sessionNamespace(env: ShimEnv): DurableObjectNamespace<BrowserShimSessionDO> {
  if (!env.BROWSER_SHIM_SESSIONS) {
    throw new Error(
      "browser_sessions_not_configured: the self-host BrowserShim keeps sessions in the BrowserShimSessionDO Durable Object; bind it as BROWSER_SHIM_SESSIONS (see self-host/wrangler.jsonc)",
    );
  }
  return env.BROWSER_SHIM_SESSIONS;
}

const sessionStub = (env: ShimEnv, sessionId: string) => {
  const ns = sessionNamespace(env);
  return ns.get(ns.idFromName(sessionId));
};

export class BrowserShim extends WorkerEntrypoint<ShimEnv> {
  quickAction(action: QuickActionName, payload: Record<string, unknown>): Promise<Response> {
    return browserShimQuickAction(this.env, action, payload);
  }

  /** A Chromium session (a browser context on BROWSER_CDP_URL), closed after `keepAlive` ms with no connection. */
  async acquire(options?: { keepAlive?: number }): Promise<{ sessionId: string }> {
    const sessionId = crypto.randomUUID();
    await sessionStub(this.env, sessionId).start(sessionId, options?.keepAlive ?? 60_000);
    return { sessionId };
  }

  /**
   * `webSocket` is the session's Durable Object stub itself: its `fetch` with `Upgrade: websocket` opens the
   * connection (a WebSocket cannot be returned through an RPC method, but a stub can be, and its fetch upgrades).
   */
  async connectSession(sessionId: string, options?: { targetId?: string }): Promise<{ sessionId: string; webSocket: DurableObjectStub<BrowserShimSessionDO> }> {
    if (options?.targetId) throw new Error("browser_cdp_unsupported: connectSession with a targetId is not supported by the self-host BrowserShim");
    const stub = sessionStub(this.env, sessionId);
    const info = await stub.info();
    if (!info) throw new Error(`browser_session_not_found: no self-hosted browser session ${sessionId}`);
    if (info.endTime) throw new Error(`browser_session_closed: self-hosted browser session ${sessionId} closed (${info.closeReasonText ?? "closed"})`);
    return { sessionId, webSocket: stub };
  }

  async closeSession(sessionId: string): Promise<{ sessionId: string; closed: boolean }> {
    return { sessionId, closed: await sessionStub(this.env, sessionId).close("closed by client") };
  }

  getSession(sessionId: string): Promise<ShimSessionInfo | null> {
    return sessionStub(this.env, sessionId).info();
  }
}
