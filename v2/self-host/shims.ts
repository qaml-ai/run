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
import { cdpQuickAction, type CdpEndpoint, type CdpQuickActionOptions, type QuickActionName } from "../worker/src/lib/cdp.ts";
import {
  DIRECT_SEARCH_PROVIDERS,
  platformSearchCredentials,
  webSearch,
  WebSearchError,
  type DirectSearchProviderId,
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

export function parseJsonObject(raw: string | undefined, name: string): Record<string, string> {
  if (!raw?.trim()) return {};
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    throw new Error(`${name} is not JSON`);
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed) || !Object.values(parsed).every((v) => typeof v === "string")) {
    throw new Error(`${name} must be a JSON object of strings`);
  }
  return parsed as Record<string, string>;
}

/** Cloudflare Web Search, answered by the direct provider the operator mapped `req.provider` to. */
export async function aiShimWebsearch(env: ShimEnv, req: { provider?: string; query?: string; limit?: number }): Promise<Response> {
  const name = req.provider ?? "";
  const map = parseJsonObject(env.SELF_HOST_SEARCH_PROVIDERS, "SELF_HOST_SEARCH_PROVIDERS");
  const target = map[name];
  if (!target || !(DIRECT_SEARCH_PROVIDERS as readonly string[]).includes(target)) {
    throw new Error(
      `search_provider_not_configured: Cloudflare Web Search provider '${name}' is not mapped on this self-hosted deployment ` +
        `(set SELF_HOST_SEARCH_PROVIDERS, e.g. {"${name || "ceramic"}":"exa"}, with that provider's key; or set WEB_SEARCH_DEFAULT_PROVIDER to exa, brave or parallel)`,
    );
  }
  const started = Date.now();
  try {
    const out = await webSearch(env, { query: req.query, limit: req.limit }, { provider: target as DirectSearchProviderId }, { credentials: platformSearchCredentials(env) });
    return Response.json({
      items: out.results.map((r) => ({
        title: r.title,
        url: r.url,
        ...(r.snippet || r.highlight ? { description: r.snippet ?? r.highlight } : {}),
        ...(r.published ? { lastModifiedDate: r.published } : {}),
      })),
      metadata: { query: out.query, requestId: `self-host-${started}`, latencyMs: Date.now() - started, answeredBy: target },
    });
  } catch (err) {
    if (err instanceof WebSearchError) throw new Error(err.message);
    throw err;
  }
}

/** The Workers AI REST base `run` posts to (`{base}/run`), or null when the operator configured none. */
export function workersAiBase(env: ShimEnv): string | null {
  const url = env.SELF_HOST_WORKERS_AI_URL?.trim();
  if (url) return url.replace(/\/+$/, "");
  const account = env.SELF_HOST_WORKERS_AI_ACCOUNT_ID?.trim();
  return account ? `https://api.cloudflare.com/client/v4/accounts/${encodeURIComponent(account)}/ai` : null;
}

/** Workers AI `run`, on the REST API with the exact model id. Answers what the binding answers: the envelope's `result`. */
export async function aiShimRun(env: ShimEnv, model: unknown, input: unknown, fetchImpl: typeof fetch = fetch): Promise<unknown> {
  if (typeof model !== "string" || !model) throw new Error("invalid_request: AI.run needs a model id");
  const base = workersAiBase(env);
  const token = env.SELF_HOST_WORKERS_AI_API_TOKEN?.trim();
  if (!base || (!env.SELF_HOST_WORKERS_AI_URL?.trim() && !token)) {
    throw new Error(
      `ai_run_not_configured: ${model} runs on Workers AI, which this self-hosted deployment does not reach ` +
        "(set SELF_HOST_WORKERS_AI_ACCOUNT_ID and the secret SELF_HOST_WORKERS_AI_API_TOKEN, or SELF_HOST_WORKERS_AI_URL to a server with the same API)",
    );
  }
  const res = await fetchImpl(`${base}/run`, {
    method: "POST",
    headers: { "content-type": "application/json", ...(token ? { authorization: `Bearer ${token}` } : {}) },
    body: JSON.stringify({ model, input }),
  });
  const text = await res.text();
  type Envelope = { success?: unknown; result?: unknown; errors?: Array<{ message?: unknown }> };
  const body = ((): Envelope | null => {
    try {
      const parsed = JSON.parse(text) as unknown;
      return parsed && typeof parsed === "object" ? (parsed as Envelope) : null;
    } catch {
      return null; // reported below with the status
    }
  })();
  if (!res.ok || !body || body.success === false || body.result === undefined) {
    const messages = (body?.errors ?? []).map((e) => (typeof e?.message === "string" ? e.message : "")).filter(Boolean);
    throw new Error(
      `ai_run_failed: Workers AI REST answered HTTP ${res.status} for ${model}${messages.length ? `: ${messages.join("; ")}` : body ? "" : ` (not JSON: ${text.slice(0, 200)})`}`,
    );
  }
  return body.result;
}

function notConfigured(engine: string, variable: string): Response {
  return new Response(
    JSON.stringify({
      success: false,
      errors: [{ code: "browser_not_configured", message: `the ${engine} engine has no CDP endpoint on this self-hosted deployment (set ${variable})` }],
    }),
    { status: 503, headers: { "content-type": "application/json" } },
  );
}

/** The operator's CDP endpoint for an engine, or null when its URL is unset. */
export function shimCdpEndpoint(env: ShimEnv, engine: "kitesurf" | "chromium"): CdpEndpoint | null {
  const kitesurf = engine === "kitesurf";
  const url = (kitesurf ? env.BROWSER_KITESURF_CDP_URL : env.BROWSER_CDP_URL)?.trim();
  if (!url) return null;
  const headers = parseJsonObject(kitesurf ? env.BROWSER_KITESURF_CDP_HEADERS : env.BROWSER_CDP_HEADERS, kitesurf ? "BROWSER_KITESURF_CDP_HEADERS" : "BROWSER_CDP_HEADERS");
  return { url, ...(Object.keys(headers).length ? { headers } : {}) };
}

/**
 * A `/json/version` URL (plain Chrome) resolved to the browser's current WebSocket URL, on the configured host and
 * port (Chrome reports the address it bound, which may not be the one this Worker reaches it at). Others unchanged.
 */
export async function resolveCdpEndpoint(endpoint: CdpEndpoint, fetchImpl: typeof fetch = fetch): Promise<CdpEndpoint> {
  const configured = new URL(endpoint.url.replace(/^ws(s?):\/\//i, "http$1://"));
  if (!configured.pathname.endsWith("/json/version")) return endpoint;
  let res: Response;
  try {
    res = await fetchImpl(configured.toString(), { headers: endpoint.headers ?? {} });
  } catch (err) {
    throw new Error(`browser_cdp_connect_failed: could not reach ${configured.origin}/json/version (${err instanceof Error ? err.message : String(err)})`);
  }
  const body = (await res.json().catch(() => null)) as { webSocketDebuggerUrl?: unknown } | null;
  if (!res.ok || typeof body?.webSocketDebuggerUrl !== "string") {
    throw new Error(`browser_cdp_connect_failed: ${configured.origin}/json/version answered HTTP ${res.status} without a webSocketDebuggerUrl`);
  }
  const ws = new URL(body.webSocketDebuggerUrl);
  ws.host = configured.host;
  ws.protocol = configured.protocol === "https:" ? "wss:" : "ws:";
  return { ...endpoint, url: ws.toString() };
}

function cdpFailure(code: string, message: string, status: number): Response {
  return new Response(JSON.stringify({ success: false, errors: [{ code, message }] }), { status, headers: { "content-type": "application/json" } });
}

/** A Browser Run Quick Action over the operator's CDP endpoint for the requested engine. */
export async function browserShimQuickAction(
  env: ShimEnv,
  action: QuickActionName,
  payload: Record<string, unknown>,
  opts: CdpQuickActionOptions = {},
): Promise<Response> {
  const kitesurf = payload.browser === "kitesurf";
  const engine = kitesurf ? "kitesurf" : "chromium";
  const configured = shimCdpEndpoint(env, engine);
  if (!configured) return notConfigured(engine, kitesurf ? "BROWSER_KITESURF_CDP_URL" : "BROWSER_CDP_URL");
  let endpoint: CdpEndpoint;
  try {
    endpoint = await resolveCdpEndpoint(configured);
  } catch (err) {
    return cdpFailure("browser_cdp_connect_failed", err instanceof Error ? err.message : String(err), 502);
  }
  const { browser: _engine, ...rest } = payload;
  // Chromium is one shared browser: each action gets its own context. Kitesurf starts a fresh browser per connection.
  const res = await cdpQuickAction(endpoint, action, rest, { ...opts, ...(kitesurf ? {} : { isolatedContext: true }) });
  const out = new Response(res.body, res);
  out.headers.set("x-camelrun-answered-by", `self-host-cdp:${engine}`);
  return out;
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
