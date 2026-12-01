/**
 * Self-host stand-ins for the two Cloudflare bindings camelRun uses, for a deployment on plain workerd (or a Cloudflare
 * account without Workers AI or Browser Run). Bind them as `AI` and `BROWSER` (see `self-host/wrangler.jsonc` and
 * `docs/operations/self-host.md`). Each implements only the subset the Worker uses (`worker/src/bindings/`).
 *
 * AiShim.websearch({ provider, query, limit }): Cloudflare Web Search's provider name (`ceramic`, `exa`, `linkup`)
 * goes to the direct provider the operator mapped it to in `SELF_HOST_SEARCH_PROVIDERS` (JSON, e.g.
 * `{"ceramic":"brave"}`), on that provider's key (`EXA_API_KEY`, `BRAVE_SEARCH_API_KEY`, `PARALLEL_API_KEY`). The answer
 * says what answered (`metadata.answeredBy`). An unmapped provider throws `search_provider_not_configured`; nothing
 * is substituted.
 *
 * BrowserShim.quickAction(action, payload): runs the Quick Action over CDP. `payload.browser: "kitesurf"` goes to
 * `BROWSER_KITESURF_CDP_URL` (a Kitesurf container: `ghcr.io/cloudflare/kitesurf`, `ws://<host>:8787/devtools/browser`);
 * otherwise (Chromium) to `BROWSER_CDP_URL` (Browserless, a Chrome container). `*_CDP_HEADERS` (JSON) go on the
 * WebSocket upgrade. An engine without an endpoint answers `browser_not_configured`; the other engine is never used
 * in its place. Responses carry `x-camelrun-answered-by`.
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

export interface ShimEnv extends SearchEnv {
  SELF_HOST_SEARCH_PROVIDERS?: string;
  BROWSER_CDP_URL?: string;
  BROWSER_CDP_HEADERS?: string;
  BROWSER_KITESURF_CDP_URL?: string;
  BROWSER_KITESURF_CDP_HEADERS?: string;
}

function parseJsonObject(raw: string | undefined, name: string): Record<string, string> {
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

function notConfigured(engine: string, variable: string): Response {
  return new Response(
    JSON.stringify({
      success: false,
      errors: [{ code: "browser_not_configured", message: `the ${engine} engine has no CDP endpoint on this self-hosted deployment (set ${variable})` }],
    }),
    { status: 503, headers: { "content-type": "application/json" } },
  );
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
  const urlVar = kitesurf ? "BROWSER_KITESURF_CDP_URL" : "BROWSER_CDP_URL";
  const url = env[urlVar]?.trim();
  if (!url) return notConfigured(engine, urlVar);
  const headers = parseJsonObject(kitesurf ? env.BROWSER_KITESURF_CDP_HEADERS : env.BROWSER_CDP_HEADERS, kitesurf ? "BROWSER_KITESURF_CDP_HEADERS" : "BROWSER_CDP_HEADERS");
  const endpoint: CdpEndpoint = { url, ...(Object.keys(headers).length ? { headers } : {}) };
  const { browser: _engine, ...rest } = payload;
  const res = await cdpQuickAction(endpoint, action, rest, opts);
  const out = new Response(res.body, res);
  out.headers.set("x-camelrun-answered-by", `self-host-cdp:${engine}`);
  return out;
}

export class AiShim extends WorkerEntrypoint<ShimEnv> {
  websearch(req: { provider?: string; query?: string; limit?: number }): Promise<Response> {
    return aiShimWebsearch(this.env, req);
  }
}

export class BrowserShim extends WorkerEntrypoint<ShimEnv> {
  quickAction(action: QuickActionName, payload: Record<string, unknown>): Promise<Response> {
    return browserShimQuickAction(this.env, action, payload);
  }
}
