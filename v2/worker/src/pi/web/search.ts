/**
 * The `web_search` builtin: one query to one named search provider, answered with a few results (title, url, snippet
 * or highlight, published date) for the model to read further with `web_fetch`.
 *
 * Providers:
 * - `cloudflare-ceramic` (the platform default), `cloudflare-exa`, `cloudflare-linkup`: Cloudflare Web Search through
 *   the `AI` binding (`worker/src/bindings/ai-search.ts`), always with the provider named explicitly, on camelRun's
 *   AI Gateway credits (gateway `CF_AI_GATEWAY_ID`, else `default`). Billed to the platform for every agent, key-scoped
 *   ones included: there is no tenant key for them.
 * - `exa`, `brave`, `parallel`: the providers' own APIs, on the platform's key (`EXA_API_KEY`, `BRAVE_SEARCH_API_KEY`,
 *   `PARALLEL_API_KEY`) or on a tenant's own key (BYOK, see `SearchCredentialResolver`).
 *
 * Scoped web providers run before this legacy plan unless the agent pins search.provider.
 * Only definite rejections can advance a paid fallback.
 * Each answered search is billed at its provider's price (docs/pricing.md) unless it ran on the tenant's own key.
 *
 * The platform hosts are fixed. The `WEB_SEARCH_*_URL` overrides exist for tests: they are honoured only for
 * `http://127.0.0.1:<port>` outside production (neither `CAMELFS_BACKEND=cloudflare` nor `STRIPE_MODE=live`), as
 * `COMPAT_ANTHROPIC_API_ORIGIN` is. Redirects are refused, so a key never leaves for another host.
 */
import { cloudflareWebSearch, CLOUDFLARE_SEARCH_PROVIDER, type CloudflareSearchProviderId } from "../../bindings/ai-search.ts";
import { assertSafeBrowserUrl } from "../../browser.ts";
import { readResponseBytesBounded } from "../../lib/egress.ts";
import { FetchError, fetchChecked } from "../../lib/reliable.ts";
import { fetchWithoutRedirects, type Fetcher } from "../../lib/no-redirect.ts";
import { requestWeb, refusedBeforeSend, rejectedStatus, type WebOptions } from "./registry.ts";
import { ApiError, type WebProvider } from "../../types.ts";

export const DIRECT_SEARCH_PROVIDERS = ["exa", "brave", "parallel"] as const;
export type DirectSearchProviderId = (typeof DIRECT_SEARCH_PROVIDERS)[number];
export const SEARCH_PROVIDERS = ["cloudflare-ceramic", "cloudflare-exa", "cloudflare-linkup", ...DIRECT_SEARCH_PROVIDERS] as const;
export type SearchProviderId = (typeof SEARCH_PROVIDERS)[number];

export const DEFAULT_SEARCH_PROVIDER: SearchProviderId = "cloudflare-ceramic";

/** USD per search on the platform's account or key, by the provider that answered (docs/pricing.md). */
export const SEARCH_PRICE_USD: Record<SearchProviderId, number> = {
  "cloudflare-ceramic": 0.00025,
  "cloudflare-exa": 0.007,
  "cloudflare-linkup": 0.005,
  exa: 0.007,
  brave: 0.005,
  parallel: 0.001,
};

export const SEARCH_LIMITS = {
  defaultCount: 5,
  maxCount: 10,
  /** Each provider's deadline. */
  timeoutMs: 8_000,
  /** The most of one provider answer we read. */
  maxBytes: 2 * 1024 * 1024,
  query: 400,
  title: 300,
  snippet: 500,
  /** A highlight or excerpt per result, and all of them together in one search. */
  content: 1_000,
  contentTotal: 6_000,
  /** At most this many fallback providers. */
  maxFallback: 5,
};

/** The platform key env var of each direct provider. */
export const SEARCH_KEY_ENV: Record<DirectSearchProviderId, "EXA_API_KEY" | "BRAVE_SEARCH_API_KEY" | "PARALLEL_API_KEY"> = {
  exa: "EXA_API_KEY",
  brave: "BRAVE_SEARCH_API_KEY",
  parallel: "PARALLEL_API_KEY",
};

export interface SearchEnv {
  AI?: unknown;
  CF_AI_GATEWAY_ID?: string;
  WEB_SEARCH_DEFAULT_PROVIDER?: string;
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

/** A provider that failed before the one that answered. */
export interface SearchFailure {
  provider: SearchProviderId;
  code: string;
  message: string;
}

export interface SearchOutcome {
  query: string;
  provider: SearchProviderId | WebProvider;
  usage?: { credits?: number };
  truncated?: boolean;
  /** `platform`: billed at `priceUsd`; `tenant`: the tenant's own key answered, `priceUsd` is 0. */
  billing: "platform" | "tenant";
  priceUsd: number;
  results: SearchHit[];
  /** Present when a fallback answered: the providers that failed first, in order. */
  fallbackFrom?: SearchFailure[];
  /** What a stand-in for Cloudflare Web Search (the self-host AiShim) says answered, when it says. */
  answeredBy?: string;
  /** With a `user_location`: the fields the provider used and the ones it did not. */
  userLocation?: { applied: string[]; notApplied: string[]; note?: string };
}

/** Which provider a search goes to, and which (if any) it may fall back to, in order. */
export interface SearchPlan {
  provider: SearchProviderId;
  fallback?: SearchProviderId[];
}

/** An agent's `search` setting. */
export interface SearchConfig {
  provider?: SearchProviderId;
  fallback?: SearchProviderId[];
}

/** The tool's error: the model sees `message` (it starts with `code`). */
export class WebSearchError extends Error {
  readonly code: string;
  readonly provider?: SearchProviderId;
  constructor(code: string, message: string, provider?: SearchProviderId) {
    super(message.startsWith(`${code}:`) ? message : `${code}: ${message}`);
    this.name = "WebSearchError";
    this.code = code;
    if (provider) this.provider = provider;
  }
}

/** A direct provider's credentials for one search. A tenant's own record never borrows a platform key. */
export interface SearchCredential {
  source: "platform" | "tenant";
  apiKey: string;
  headers?: Record<string, string>;
  /** A tenant's own endpoint for the provider (https, public host). */
  baseUrl?: string | null;
}

/** Resolves a direct provider's credentials, or throws a `WebSearchError` saying why there are none. */
export type SearchCredentialResolver = (id: DirectSearchProviderId) => Promise<SearchCredential>;

export function isSearchProviderId(v: unknown): v is SearchProviderId {
  return typeof v === "string" && (SEARCH_PROVIDERS as readonly string[]).includes(v);
}

export function isDirectSearchProvider(v: SearchProviderId): v is DirectSearchProviderId {
  return (DIRECT_SEARCH_PROVIDERS as readonly string[]).includes(v);
}

/** Validates an agent's or definition's `search` (400 `invalid_request`); `null` clears it. */
export function normalizeSearchConfig(raw: unknown): SearchConfig | null {
  if (raw === null) return null;
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    throw new ApiError(400, "invalid_request", '`search` must be an object like { provider: "cloudflare-ceramic", fallback: ["brave"] } or null');
  }
  const o = raw as Record<string, unknown>;
  for (const k of Object.keys(o)) {
    if (k !== "provider" && k !== "fallback") throw new ApiError(400, "invalid_request", `\`search.${k}\` is not a setting (provider, fallback)`);
  }
  const list = SEARCH_PROVIDERS.join(", ");
  if (o.provider !== undefined && !isSearchProviderId(o.provider)) {
    throw new ApiError(400, "invalid_request", `\`search.provider\` must be one of ${list}`);
  }
  let fallback: SearchProviderId[] | undefined;
  if (o.fallback !== undefined) {
    if (!Array.isArray(o.fallback) || o.fallback.length > SEARCH_LIMITS.maxFallback || !o.fallback.every(isSearchProviderId)) {
      throw new ApiError(400, "invalid_request", `\`search.fallback\` must be a list of at most ${SEARCH_LIMITS.maxFallback} of ${list}`);
    }
    if (new Set(o.fallback).size !== o.fallback.length || (o.provider !== undefined && o.fallback.includes(o.provider))) {
      throw new ApiError(400, "invalid_request", "`search.fallback` must not repeat a provider or name `search.provider`");
    }
    fallback = o.fallback as SearchProviderId[];
  }
  return { ...(o.provider !== undefined ? { provider: o.provider as SearchProviderId } : {}), ...(fallback?.length ? { fallback } : {}) };
}

/** The provider a search uses: the agent's, else `WEB_SEARCH_DEFAULT_PROVIDER`, else `cloudflare-ceramic`. */
export function resolveSearchPlan(env: SearchEnv, config?: SearchConfig | null): SearchPlan {
  let provider = config?.provider;
  if (!provider) {
    const configured = env.WEB_SEARCH_DEFAULT_PROVIDER?.trim();
    if (configured && !isSearchProviderId(configured)) {
      throw new WebSearchError("search_not_configured", `WEB_SEARCH_DEFAULT_PROVIDER is '${configured}', which is not a search provider (${SEARCH_PROVIDERS.join(", ")})`);
    }
    provider = (configured as SearchProviderId | undefined) || DEFAULT_SEARCH_PROVIDER;
  }
  const fallback = (config?.fallback ?? []).filter((p) => p !== provider);
  return { provider, ...(fallback.length ? { fallback } : {}) };
}

/** Credentials from the platform's keys only. */
export function platformSearchCredentials(env: SearchEnv): SearchCredentialResolver {
  return async (id) => {
    const raw = env[SEARCH_KEY_ENV[id]];
    const apiKey = typeof raw === "string" ? raw.trim() : "";
    if (!apiKey) {
      throw new WebSearchError("search_provider_not_configured", `${id} has no key on this deployment (${SEARCH_KEY_ENV[id]} is not set)`, id);
    }
    return { source: "platform", apiKey };
  };
}

const DEFAULT_ENDPOINTS: Record<DirectSearchProviderId, string> = {
  exa: "https://api.exa.ai/search",
  brave: "https://api.search.brave.com/res/v1/web/search",
  parallel: "https://api.parallel.ai/v1/search",
};

const testOnly = (env: SearchEnv) => env.CAMELFS_BACKEND !== "cloudflare" && env.STRIPE_MODE !== "live";
const LOOPBACK = /^http:\/\/127\.0\.0\.1:\d{1,5}(\/[A-Za-z0-9/_-]*)?$/;

/** The platform endpoint for a direct provider: the fixed host, or a loopback test override outside production. */
export function searchEndpoint(env: SearchEnv, id: DirectSearchProviderId): string {
  const override = id === "exa" ? env.WEB_SEARCH_EXA_URL : id === "brave" ? env.WEB_SEARCH_BRAVE_URL : env.WEB_SEARCH_PARALLEL_URL;
  if (override && testOnly(env) && LOOPBACK.test(override.trim())) return override.trim();
  return DEFAULT_ENDPOINTS[id];
}

/** A tenant's own endpoint for a provider: https on a public host (loopback only outside production, for tests). */
function tenantEndpoint(env: SearchEnv, id: DirectSearchProviderId, baseUrl: string): string {
  const url = baseUrl.trim();
  if (testOnly(env) && LOOPBACK.test(url)) return url;
  let ok = false;
  try {
    ok = new URL(url).protocol === "https:";
    if (ok) assertSafeBrowserUrl(url);
  } catch {
    ok = false;
  }
  if (!ok) throw new WebSearchError("search_provider_not_configured", `the account's ${id} baseUrl must be a public https URL`, id);
  return url;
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

/**
 * Per-search options a provider may take natively: domains to include or exclude (`host` or `host/path` entries, a
 * host covering its subdomains) and a country (two-letter ISO code). Results are still checked against the lists after
 * every provider (`SearchRestrict.keep`), so a provider that reads an entry more loosely never widens what is returned.
 */
export interface SearchRestrict {
  include?: string[];
  exclude?: string[];
  /** The result filter the lists define; a result it refuses is left out. */
  keep?: (url: string) => boolean;
  /** The caller's approximate location (`user_location`). Only `country` is sent: see LOCATION_FIELDS. */
  location?: { city?: string; region?: string; country?: string; timezone?: string };
}

/** Which providers take domain lists natively (the others are asked for SEARCH_LIMITS.maxCount and filtered). */
const NATIVE_DOMAINS: ReadonlySet<SearchProviderId> = new Set(["exa", "parallel"]);
/** The `user_location` fields each provider takes. City, region and time zone: none of them. */
export const LOCATION_FIELDS: Record<SearchProviderId, readonly string[]> = {
  "cloudflare-ceramic": [],
  "cloudflare-exa": [],
  "cloudflare-linkup": [],
  exa: ["country"],
  brave: ["country"],
  parallel: ["country"],
};

function request(endpoint: string, id: DirectSearchProviderId, query: string, count: number, cred: SearchCredential, restrict?: SearchRestrict): ProviderRequest {
  const country = restrict?.location?.country;
  // A record that authenticates with its own headers sends no key header at all.
  const keyHeader = (name: string): Record<string, string> => (cred.apiKey ? { [name]: cred.apiKey } : {});
  const extra = cred.headers ?? {};
  const json = (body: unknown, auth: Record<string, string>): RequestInit => ({
    method: "POST",
    headers: { accept: "application/json", "content-type": "application/json", ...auth, ...extra },
    body: JSON.stringify(body),
  });
  if (id === "brave") {
    const url = new URL(endpoint);
    url.searchParams.set("q", query);
    url.searchParams.set("count", String(count));
    url.searchParams.set("text_decorations", "false");
    if (country) url.searchParams.set("country", country);
    return { url: url.toString(), init: { method: "GET", headers: { accept: "application/json", ...keyHeader("x-subscription-token"), ...extra } } };
  }
  if (id === "exa") {
    return {
      url: endpoint,
      init: json(
        {
          query,
          type: "auto",
          numResults: count,
          contents: { highlights: { maxCharacters: SEARCH_LIMITS.content } },
          ...(restrict?.include?.length ? { includeDomains: restrict.include } : {}),
          ...(restrict?.exclude?.length ? { excludeDomains: restrict.exclude } : {}),
          ...(country ? { userLocation: country } : {}),
        },
        keyHeader("x-api-key"),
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
        advanced_settings: {
          max_results: count,
          excerpt_settings: { max_chars_per_result: SEARCH_LIMITS.content },
          // Parallel caps include and exclude together at 200 entries; past that the results are only filtered here.
          ...((restrict?.include?.length || restrict?.exclude?.length) && (restrict.include?.length ?? 0) + (restrict.exclude?.length ?? 0) <= 200
            ? { source_policy: { ...(restrict.include?.length ? { include_domains: restrict.include } : {}), ...(restrict.exclude?.length ? { exclude_domains: restrict.exclude } : {}) } }
            : {}),
          ...(country ? { location: country.toLowerCase() } : {}),
        },
      },
      keyHeader("x-api-key"),
    ),
  };
}

function strings(v: unknown): string[] {
  return Array.isArray(v) ? v.filter((x): x is string => typeof x === "string") : [];
}

/** A provider's answer as hits, best first. Only http(s) links are kept. Cloudflare's `description` is the snippet. */
export function parseResults(id: SearchProviderId, body: unknown): SearchHit[] {
  const b = (body ?? {}) as Record<string, unknown>;
  const cloudflare = id in CLOUDFLARE_SEARCH_PROVIDER;
  const rows = (cloudflare ? b.items : id === "brave" ? (b.web as Record<string, unknown> | undefined)?.results : b.results) as unknown;
  if (!Array.isArray(rows)) return [];
  const out: SearchHit[] = [];
  for (const raw of rows) {
    if (!raw || typeof raw !== "object") continue;
    const r = raw as Record<string, unknown>;
    const url = typeof r.url === "string" ? r.url : "";
    if (!/^https?:\/\//i.test(url)) continue;
    const hit: SearchHit = { title: plain(r.title, SEARCH_LIMITS.title), url };
    if (cloudflare || id === "brave") {
      const snippet = plain(r.description, SEARCH_LIMITS.snippet);
      if (snippet) hit.snippet = snippet;
      const published = cloudflare ? day(r.lastModifiedDate) : (day(r.page_age) ?? (typeof r.age === "string" ? r.age.slice(0, 40) : undefined));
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

/** A provider's error text, safe for the model: no query echo, no secrets, no long tokens, at most 200 characters. */
export function scrubProviderMessage(text: string, query: string, secrets: string[] = []): string {
  let out = text;
  for (const s of [query, ...secrets]) if (s && s.length >= 4) out = out.split(s).join("<redacted>");
  return out
    .replace(/[A-Za-z0-9_\-.]{32,}/g, "<redacted>")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, 200);
}

/** What a failed provider said: a Cloudflare-style `errors[].message`, an `error`/`message` field, or nothing. */
function errorText(body: string): string {
  try {
    const parsed = JSON.parse(body) as { errors?: Array<{ message?: unknown }>; error?: unknown; message?: unknown };
    const first = Array.isArray(parsed.errors) ? parsed.errors.find((e) => typeof e?.message === "string")?.message : undefined;
    const err = parsed.error;
    const text =
      first ??
      (typeof err === "string" ? err : typeof (err as { message?: unknown } | undefined)?.message === "string" ? (err as { message: string }).message : undefined) ??
      parsed.message;
    return typeof text === "string" ? text : "";
  } catch {
    return "";
  }
}

class Attempt extends Error {
  readonly code: string;
  readonly ambiguous: boolean;
  constructor(code: string, message: string, ambiguous = false) {
    super(message);
    this.ambiguous = ambiguous;
    this.code = code;
  }
}

const utf8Decoder = new TextDecoder();

function nonJsonAttempt(id: SearchProviderId): Attempt {
  return new Attempt("search_provider_failed", `${id} answered with something other than JSON (or more than ${SEARCH_LIMITS.maxBytes} bytes)`, true);
}

async function readJson(res: Response, id: SearchProviderId, signal: AbortSignal | undefined): Promise<unknown> {
  try {
    return JSON.parse(utf8Decoder.decode(await readResponseBytesBounded(res, SEARCH_LIMITS.maxBytes)));
  } catch (err) {
    if (signal?.aborted) throw err;
    throw nonJsonAttempt(id);
  }
}

/** The most of an error body read for the provider's reason, and for how long. */
const ERROR_BODY_BYTES = 8 * 1024;
const ERROR_BODY_MS = 2_000;

function statusAttempt(status: number, body: string, id: SearchProviderId, query: string, secrets: string[], incomplete = false): Attempt {
  const detail = scrubProviderMessage(errorText(body), query, secrets);
  return new Attempt("search_provider_failed", `${id} answered HTTP ${status}${detail ? ` (${detail})` : ""}`, !rejectedStatus(status, body, incomplete));
}

/** A failed binding answer: its reason from at most ERROR_BODY_BYTES, read for at most ERROR_BODY_MS. */
async function failedStatus(res: Response, id: SearchProviderId, query: string, secrets: string[]): Promise<Attempt> {
  const bytes = await bounded(readResponseBytesBounded(res, ERROR_BODY_BYTES), id, ERROR_BODY_MS, undefined)
    .catch(() => {
      res.body?.cancel().catch(() => {});
      return null;
    });
  return statusAttempt(res.status, bytes ? utf8Decoder.decode(bytes) : "", id, query, secrets,
    !bytes || Number(res.headers.get("content-length")) > bytes.length);
}

/** Resolves with `p`, or fails at `timeoutMs` or on the caller's abort (for the binding, which takes no signal). */
function bounded<T>(p: Promise<T>, id: SearchProviderId, timeoutMs: number, signal: AbortSignal | undefined): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Attempt("search_provider_failed", `${id} did not answer within ${timeoutMs} ms`, true)), timeoutMs);
    const onAbort = () => reject(signal?.reason ?? new Error("aborted"));
    signal?.addEventListener("abort", onAbort, { once: true });
    p.then(resolve, reject).finally(() => {
      clearTimeout(timer);
      signal?.removeEventListener("abort", onAbort);
    });
  });
}

interface AttemptResult {
  hits: SearchHit[];
  billing: "platform" | "tenant";
  answeredBy?: string;
}

async function attemptCloudflare(
  env: SearchEnv,
  id: CloudflareSearchProviderId,
  query: string,
  count: number,
  signal: AbortSignal | undefined,
  timeoutMs: number,
): Promise<AttemptResult> {
  let res: Response;
  try {
    res = await bounded(Promise.resolve().then(() => cloudflareWebSearch(env, id, query, count)), id, timeoutMs, signal);
  } catch (err) {
    if (signal?.aborted) throw err;
    if (err instanceof Attempt) throw err;
    const message = err instanceof Error ? err.message : String(err);
    // A stand-in (the self-host AiShim) or the guard names its error code first: keep it.
    const coded = /^(search_[a-z_]{1,60}): ([\s\S]*)$/.exec(message);
    if (coded) throw new Attempt(coded[1]!, scrubProviderMessage(coded[2]!, query), coded[1] !== "search_not_configured");
    throw new Attempt("search_provider_failed", `${id} failed (${scrubProviderMessage(message, query)})`, !refusedBeforeSend(err));
  }
  if (!res.ok) throw await failedStatus(res, id, query, []);
  const body = (await readJson(res, id, signal)) as { metadata?: { answeredBy?: unknown } } | null;
  if (!body || typeof body !== "object" || !("items" in body) || !Array.isArray(body.items)) throw nonJsonAttempt(id);
  const answeredBy = typeof body?.metadata?.answeredBy === "string" ? body.metadata.answeredBy.slice(0, 80) : undefined;
  return { hits: parseResults(id, body), billing: "platform", ...(answeredBy ? { answeredBy } : {}) };
}

/** One direct provider's HTTP request for a search on the platform key (the deep health probe, `health-deep.ts`). */
export function searchRequest(env: SearchEnv, id: DirectSearchProviderId, query: string, count: number, apiKey: string): ProviderRequest {
  return request(searchEndpoint(env, id), id, query, count, { source: "platform", apiKey });
}

async function attemptDirect(
  env: SearchEnv,
  id: DirectSearchProviderId,
  query: string,
  count: number,
  credentials: SearchCredentialResolver,
  fetcher: Fetcher,
  signal: AbortSignal | undefined,
  timeoutMs: number,
  restrict?: SearchRestrict,
): Promise<AttemptResult> {
  let cred: SearchCredential;
  try {
    cred = await credentials(id);
  } catch (err) {
    if (err instanceof WebSearchError) throw new Attempt(err.code, err.message.replace(/^[a-z_]+: /, ""), err.code === "search_provider_lookup_failed");
    throw err;
  }
  const endpoint = cred.source === "tenant" && cred.baseUrl ? tenantEndpoint(env, id, cred.baseUrl) : searchEndpoint(env, id);
  const req = request(endpoint, id, query, count, cred, restrict);
  const secrets = [cred.apiKey, ...Object.values(cred.headers ?? {})];
  // One deadline for the answer and its body, the status before the body, the body capped, and an error body read
  // small and briefly so the provider's reason survives without a stalled body holding the search.
  let bytes: Uint8Array;
  try {
    const res = await fetchChecked(req.url, {
      timeoutMs,
      maxBytes: SEARCH_LIMITS.maxBytes,
      errorBodyBytes: ERROR_BODY_BYTES,
      errorBodyTimeoutMs: ERROR_BODY_MS,
      label: id,
      init: { ...req.init, ...(signal ? { signal } : {}) },
      fetch: (input, init) => fetchWithoutRedirects(fetcher, input, init),
    });
    bytes = res.bytes;
  } catch (err) {
    if (!(err instanceof FetchError)) throw err;
    if (err.kind === "aborted") throw err.cause ?? err;
    if (err.kind === "status") throw statusAttempt(err.status!, err.body ?? "", id, query, secrets, err.incomplete);
    if (err.kind === "too_large") {
      throw nonJsonAttempt(id);
    }
    throw new Attempt("search_provider_failed", err.kind === "timeout" ? `${id} did not answer within ${timeoutMs} ms` : `${id} could not be reached`, !refusedBeforeSend(err));
  }
  let body: unknown;
  try {
    body = JSON.parse(utf8Decoder.decode(bytes));
  } catch {
    throw nonJsonAttempt(id);
  }
  const hits = parseResults(id, body);
  if (!hits.length && !(body && typeof body === "object" && (id === "brave" ? "web" in body : "results" in body))) throw nonJsonAttempt(id);
  return { hits, billing: cred.source };
}

/**
 * What of `user_location` the answering provider used. Never left out silently: the outcome lists the fields it did
 * not use (docs/compat: only `country` is sent, and only to exa, brave and parallel).
 */
function locationApplied(id: SearchProviderId, loc: SearchRestrict["location"]): SearchOutcome["userLocation"] | undefined {
  if (!loc) return undefined;
  const given = (["city", "region", "country", "timezone"] as const).filter((k) => loc[k] !== undefined);
  if (given.length === 0) return undefined;
  const applied = given.filter((k) => LOCATION_FIELDS[id].includes(k));
  const notApplied = given.filter((k) => !applied.includes(k));
  return { applied, notApplied, ...(notApplied.length ? { note: `${id} does not localize by ${notApplied.join(", ")}; those fields were not used` } : {}) };
}

/**
 * Tries scoped web providers, then the legacy search plan after definite refusals. Throws `WebSearchError`
 * when the query is empty or no listed provider answered; rethrows an abort.
 */
export async function webSearch(
  env: SearchEnv,
  args: { query?: unknown; limit?: unknown },
  plan: SearchPlan,
  opts: {
    credentials?: SearchCredentialResolver;
    admitPlatform?: (priceUsd: number) => Promise<void>;
    fetcher?: Fetcher;
    signal?: AbortSignal;
    timeoutMs?: number;
    web?: WebOptions;
    /** Domain lists and location (`AgentConfig.webTools.search`). */
    restrict?: SearchRestrict;
  } = {},
): Promise<SearchOutcome> {
  const query = typeof args.query === "string" ? args.query.trim().slice(0, SEARCH_LIMITS.query) : "";
  if (!query) throw new WebSearchError("invalid_request", "web_search needs a non-empty query");
  const n = Math.trunc(Number(args.limit ?? SEARCH_LIMITS.defaultCount));
  const count = Math.min(SEARCH_LIMITS.maxCount, Math.max(1, Number.isFinite(n) && n > 0 ? n : SEARCH_LIMITS.defaultCount));
  const keep = (hit: SearchHit) => {
    try {
      assertSafeBrowserUrl(hit.url);
      return opts.restrict?.keep?.(hit.url) ?? true;
    } catch { return false; }
  };
  if (opts.web) {
    const answer = await requestWeb({ kind: "search", query, count, include: opts.restrict?.include, exclude: opts.restrict?.exclude },
      { ...opts.web, fetcher: opts.fetcher ?? opts.web.fetcher, signal: opts.signal ?? opts.web.signal, timeoutMs: opts.timeoutMs ?? opts.web.timeoutMs });
    if (answer) {
      const { provider, result, usage } = answer;
      const rows = provider === "context" ? result.results : result.data?.web;
      // Both return title, url and description, like Cloudflare.
      const hits = parseResults("cloudflare-ceramic", { items: rows });
      if (!hits.length) throw new WebSearchError("search_provider_failed", provider + " returned no usable results. Paid fallback stopped.");
      const filtered = hits.filter(keep);
      const location = opts.restrict?.location;
      return { query, provider, billing: "tenant", priceUsd: 0, usage, truncated: filtered.length > count,
        results: filtered.slice(0, count),
        ...(location ? { userLocation: { applied: [], notApplied: Object.keys(location) } } : {}) };
    }
  }
  // Every direct call goes through fetchChecked (attemptDirect); this is only its transport.
  const fetcher: Fetcher = opts.fetcher ?? globalThis.fetch.bind(globalThis);
  const resolveCredential = opts.credentials ?? platformSearchCredentials(env);
  const credentials: SearchCredentialResolver = async id => {
    const credential = await resolveCredential(id);
    if (credential.source === "platform" && SEARCH_PRICE_USD[id] > 0) await opts.admitPlatform?.(SEARCH_PRICE_USD[id]);
    return credential;
  };
  const timeoutMs = opts.timeoutMs ?? SEARCH_LIMITS.timeoutMs;
  const order = [plan.provider, ...(plan.fallback ?? []).filter((p) => p !== plan.provider)];
  const failures: SearchFailure[] = [];
  let fundingError: ApiError | undefined;
  for (const id of order) {
    if (opts.signal?.aborted) throw opts.signal.reason ?? new Error("aborted");
    try {
      if (!isDirectSearchProvider(id) && SEARCH_PRICE_USD[id] > 0) await opts.admitPlatform?.(SEARCH_PRICE_USD[id]);
      const restrict = opts.restrict;
      // A provider that cannot take the domain lists is asked for the most results, so filtering still leaves some.
      const ask = restrict?.keep && !NATIVE_DOMAINS.has(id) ? SEARCH_LIMITS.maxCount : count;
      const got = isDirectSearchProvider(id)
        ? await attemptDirect(env, id, query, ask, credentials, fetcher, opts.signal, timeoutMs, restrict)
        : await attemptCloudflare(env, id, query, ask, opts.signal, timeoutMs);
      const kept = got.hits.filter(keep);
      const location = locationApplied(id, restrict?.location);
      return {
        query,
        provider: id,
        billing: got.billing,
        priceUsd: got.billing === "tenant" ? 0 : SEARCH_PRICE_USD[id],
        truncated: kept.length > count,
        results: withinBudget(kept.slice(0, count)),
        ...(location ? { userLocation: location } : {}),
        ...(failures.length ? { fallbackFrom: failures } : {}),
        ...(got.answeredBy ? { answeredBy: got.answeredBy } : {}),
      };
    } catch (err) {
      // A listed fallback may use a tenant key even when the platform provider cannot be funded.
      if (err instanceof ApiError && err.status === 402) {
        fundingError = err;
        failures.push({ provider: id, code: err.code, message: err.message });
        continue;
      }
      if (!(err instanceof Attempt)) throw err;
      failures.push({ provider: id, code: err.code, message: err.message });
      if (err.ambiguous) break;
    }
  }
  if (fundingError) throw fundingError;
  if (failures.length === 1) throw new WebSearchError(failures[0]!.code, failures[0]!.message, failures[0]!.provider);
  throw new WebSearchError(
    "search_provider_failed",
    `every listed provider failed: ${failures.map((f) => `${f.provider} (${f.code}): ${f.message}`).join("; ")}`,
    plan.provider,
  );
}
