/**
 * The `web_search` builtin: a query to a web search API on the platform's keys, answered with a few results (title,
 * url, snippet or highlight, published date) for the model to read further with `web_fetch`.
 *
 * Providers are tried in order, Exa, then Brave, then Parallel (the order v1 settled on after its benchmark). A
 * provider without a key is skipped. Any failure (a timeout, a network error, an HTTP error, an answer that is not
 * JSON or is too large) moves on to the next one. With no key at all the tool fails with a message that
 * says search is not configured, never with empty results.
 *
 * Each answered search is billed at its provider's price (docs/pricing.md): the caller gets `priceUsd` and charges
 * it. Keys are the platform's only (`EXA_API_KEY`, `BRAVE_SEARCH_API_KEY`, `PARALLEL_API_KEY`); there is no BYOK.
 *
 * The hosts are fixed. The `WEB_SEARCH_*_URL` overrides exist for tests: they are honoured only for
 * `http://127.0.0.1:<port>` outside production (neither `CAMELFS_BACKEND=cloudflare` nor `STRIPE_MODE=live`), as
 * `COMPAT_ANTHROPIC_API_ORIGIN` is. Redirects are refused, so a key never leaves for another host.
 */
import { readResponseBytesBounded, withDeadline } from "../lib/egress.ts";
import { fetchWithoutRedirects, type Fetcher } from "../lib/no-redirect.ts";

export const SEARCH_PROVIDERS = ["exa", "brave", "parallel"] as const;
export type SearchProviderId = (typeof SEARCH_PROVIDERS)[number];

/** USD per search on the platform's key, by the provider that answered (docs/pricing.md). */
export const SEARCH_PRICE_USD: Record<SearchProviderId, number> = { exa: 0.007, brave: 0.005, parallel: 0.001 };

export const SEARCH_LIMITS = {
  defaultCount: 5,
  maxCount: 10,
  /** Each provider's deadline: a slower one is given up on for the next. */
  timeoutMs: 8_000,
  /** The most of one provider answer we read. */
  maxBytes: 2 * 1024 * 1024,
  query: 400,
  title: 300,
  snippet: 500,
  /** A highlight or excerpt per result, and all of them together in one search. */
  content: 1_000,
  contentTotal: 6_000,
};

export interface SearchEnv {
  EXA_API_KEY?: string;
  BRAVE_SEARCH_API_KEY?: string;
  PARALLEL_API_KEY?: string;
  WEB_SEARCH_EXA_URL?: string;
  WEB_SEARCH_BRAVE_URL?: string;
  WEB_SEARCH_PARALLEL_URL?: string;
  CAMELFS_BACKEND?: string;
  STRIPE_MODE?: string;
}

export interface SearchHit {
  title: string;
  url: string;
  snippet?: string;
  highlight?: string;
  published?: string;
}

export interface SearchOutcome {
  query: string;
  provider: SearchProviderId;
  priceUsd: number;
  results: SearchHit[];
}

/** The tool's error: the model sees `message`. `configured: false` means no provider has a key. */
export class WebSearchError extends Error {
  readonly configured: boolean;
  constructor(message: string, configured = true) {
    super(message);
    this.name = "WebSearchError";
    this.configured = configured;
  }
}

export const WEB_SEARCH_NOT_CONFIGURED =
  "web_search is not configured on this camelRun deployment (no Exa, Brave or Parallel key), so it cannot search. Answer from what you know or use web_fetch on a URL.";

const DEFAULT_ENDPOINTS: Record<SearchProviderId, string> = {
  exa: "https://api.exa.ai/search",
  brave: "https://api.search.brave.com/res/v1/web/search",
  parallel: "https://api.parallel.ai/v1/search",
};

function keyFor(env: SearchEnv, id: SearchProviderId): string {
  const raw = id === "exa" ? env.EXA_API_KEY : id === "brave" ? env.BRAVE_SEARCH_API_KEY : env.PARALLEL_API_KEY;
  return typeof raw === "string" ? raw.trim() : "";
}

/** The endpoint for a provider: the fixed host, or a loopback test override outside production. */
export function searchEndpoint(env: SearchEnv, id: SearchProviderId): string {
  const override = id === "exa" ? env.WEB_SEARCH_EXA_URL : id === "brave" ? env.WEB_SEARCH_BRAVE_URL : env.WEB_SEARCH_PARALLEL_URL;
  const testOnly = env.CAMELFS_BACKEND !== "cloudflare" && env.STRIPE_MODE !== "live";
  if (override && testOnly && /^http:\/\/127\.0\.0\.1:\d{1,5}(\/[A-Za-z0-9/_-]*)?$/.test(override.trim())) return override.trim();
  return DEFAULT_ENDPOINTS[id];
}

/** Which providers have a key, in the order a search tries them. */
export function configuredSearchProviders(env: SearchEnv): SearchProviderId[] {
  return SEARCH_PROVIDERS.filter((id) => keyFor(env, id).length > 0);
}

const ENTITIES: Record<string, string> = { amp: "&", lt: "<", gt: ">", quot: '"', "#39": "'", apos: "'", nbsp: " " };

/** Plain text: tags and markdown links dropped, entities decoded, whitespace collapsed, cut to `max`. */
function plain(value: unknown, max: number): string {
  if (typeof value !== "string") return "";
  return value
    .replace(/!?\[([^\]]*)\]\([^)\s]*(?:\s+"[^"]*")?\)/g, "$1")
    .replace(/<[^>]*>/g, "")
    .replace(/&(amp|lt|gt|quot|#39|apos|nbsp);/g, (_, e: string) => ENTITIES[e] ?? "")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, max);
}

/** A date as YYYY-MM-DD, if it parses. */
function day(value: unknown): string | undefined {
  if (typeof value !== "string" || !value) return undefined;
  const t = Date.parse(value);
  return Number.isNaN(t) ? undefined : new Date(t).toISOString().slice(0, 10);
}

interface ProviderRequest {
  url: string;
  init: RequestInit;
}

function request(env: SearchEnv, id: SearchProviderId, query: string, count: number, key: string): ProviderRequest {
  const endpoint = searchEndpoint(env, id);
  const json = (body: unknown, auth: Record<string, string>): RequestInit => ({
    method: "POST",
    headers: { accept: "application/json", "content-type": "application/json", ...auth },
    body: JSON.stringify(body),
  });
  if (id === "brave") {
    const url = new URL(endpoint);
    url.searchParams.set("q", query);
    url.searchParams.set("count", String(count));
    url.searchParams.set("text_decorations", "false");
    return { url: url.toString(), init: { method: "GET", headers: { accept: "application/json", "x-subscription-token": key } } };
  }
  if (id === "exa") {
    return {
      url: endpoint,
      init: json(
        { query, type: "auto", numResults: count, contents: { highlights: { maxCharacters: SEARCH_LIMITS.content } } },
        { "x-api-key": key },
      ),
    };
  }
  return {
    url: endpoint,
    init: json(
      {
        objective: query,
        search_queries: [query],
        mode: "fast",
        max_chars_total: count * SEARCH_LIMITS.content,
        advanced_settings: { max_results: count, excerpt_settings: { max_chars_per_result: SEARCH_LIMITS.content } },
      },
      { "x-api-key": key },
    ),
  };
}

function strings(v: unknown): string[] {
  return Array.isArray(v) ? v.filter((x): x is string => typeof x === "string") : [];
}

/** A provider's answer as hits, best first. Only http(s) links are kept. */
export function parseResults(id: SearchProviderId, body: unknown): SearchHit[] {
  const b = (body ?? {}) as Record<string, unknown>;
  const rows = (id === "brave" ? (b.web as Record<string, unknown> | undefined)?.results : b.results) as unknown;
  if (!Array.isArray(rows)) return [];
  const out: SearchHit[] = [];
  for (const raw of rows) {
    if (!raw || typeof raw !== "object") continue;
    const r = raw as Record<string, unknown>;
    const url = typeof r.url === "string" ? r.url : "";
    if (!/^https?:\/\//i.test(url)) continue;
    const hit: SearchHit = { title: plain(r.title, SEARCH_LIMITS.title), url };
    if (id === "brave") {
      const snippet = plain(r.description, SEARCH_LIMITS.snippet);
      if (snippet) hit.snippet = snippet;
      const published = day(r.page_age) ?? (typeof r.age === "string" ? r.age.slice(0, 40) : undefined);
      if (published) hit.published = published;
    } else {
      const parts = id === "exa" ? strings(r.highlights) : strings(r.excerpts);
      const text = parts.length > 0 ? parts.join(" … ") : typeof r.text === "string" ? r.text : "";
      const highlight = plain(text, SEARCH_LIMITS.content);
      if (highlight) hit.highlight = highlight;
      const published = day(id === "exa" ? r.publishedDate : r.publish_date);
      if (published) hit.published = published;
    }
    out.push(hit);
  }
  return out;
}

/** Keeps all highlights within SEARCH_LIMITS.contentTotal; a result past the budget gets a short snippet instead. */
function withinBudget(hits: SearchHit[]): SearchHit[] {
  let left = SEARCH_LIMITS.contentTotal;
  return hits.map((h) => {
    if (!h.highlight) return h;
    if (left >= 200) {
      const highlight = h.highlight.slice(0, Math.min(h.highlight.length, left));
      left -= highlight.length;
      return { ...h, highlight };
    }
    const { highlight, ...rest } = h;
    return { ...rest, snippet: highlight.slice(0, 200) };
  });
}

class Attempt extends Error {}

async function attempt(
  env: SearchEnv,
  id: SearchProviderId,
  query: string,
  count: number,
  key: string,
  fetcher: Fetcher,
  signal: AbortSignal | undefined,
  timeoutMs: number,
): Promise<SearchHit[]> {
  const req = request(env, id, query, count, key);
  let res: Response;
  try {
    res = await fetchWithoutRedirects(fetcher, req.url, { ...req.init, signal: withDeadline(timeoutMs, signal) });
  } catch (err) {
    if (signal?.aborted) throw err;
    const timedOut = err instanceof Error && (err.name === "TimeoutError" || err.name === "AbortError");
    throw new Attempt(timedOut ? `${id} did not answer within ${timeoutMs} ms` : `${id} could not be reached`);
  }
  if (!res.ok) {
    await res.body?.cancel().catch(() => {});
    throw new Attempt(`${id} answered HTTP ${res.status}`);
  }
  let body: unknown;
  try {
    body = JSON.parse(new TextDecoder().decode(await readResponseBytesBounded(res, SEARCH_LIMITS.maxBytes)));
  } catch (err) {
    if (signal?.aborted) throw err;
    throw new Attempt(`${id} answered with something other than JSON (or more than ${SEARCH_LIMITS.maxBytes} bytes)`);
  }
  return parseResults(id, body);
}

/**
 * Runs one search: the first configured provider that answers. Throws `WebSearchError` when none is configured, when
 * all configured ones fail, or when the query is empty; rethrows an abort.
 */
export async function webSearch(
  env: SearchEnv,
  args: { query?: unknown; limit?: unknown },
  opts: { fetcher?: Fetcher; signal?: AbortSignal; timeoutMs?: number } = {},
): Promise<SearchOutcome> {
  const query = typeof args.query === "string" ? args.query.trim().slice(0, SEARCH_LIMITS.query) : "";
  if (!query) throw new WebSearchError("web_search needs a non-empty query");
  const n = Math.trunc(Number(args.limit ?? SEARCH_LIMITS.defaultCount));
  const count = Math.min(SEARCH_LIMITS.maxCount, Math.max(1, Number.isFinite(n) && n > 0 ? n : SEARCH_LIMITS.defaultCount));
  const providers = configuredSearchProviders(env);
  if (providers.length === 0) throw new WebSearchError(WEB_SEARCH_NOT_CONFIGURED, false);
  const fetcher: Fetcher = opts.fetcher ?? ((input, init) => fetch(input, init));
  const failures: string[] = [];
  for (const id of providers) {
    if (opts.signal?.aborted) throw opts.signal.reason ?? new Error("aborted");
    try {
      const hits = await attempt(env, id, query, count, keyFor(env, id), fetcher, opts.signal, opts.timeoutMs ?? SEARCH_LIMITS.timeoutMs);
      return { query, provider: id, priceUsd: SEARCH_PRICE_USD[id], results: withinBudget(hits.slice(0, count)) };
    } catch (err) {
      if (!(err instanceof Attempt)) throw err;
      failures.push(err.message);
    }
  }
  throw new WebSearchError(`Web search failed: ${failures.join("; ")}`);
}
