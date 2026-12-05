/**
 * Shared primitives for compatibility importers: secret scrubbing, bounded no-redirect HTTP requests via
 * `fetchChecked`, pagination, base64/id helpers, and `AgentServerClient`. No Cloudflare imports or TS parameter properties.
 */
import { DeadlineError, FetchError, fetchChecked, readBodyCapped, withTimeout } from "../lib/reliable.ts";
import { isProductionRuntime } from "../lib/runtime-env.ts";
import { assertSafeWebhookUrl, type WebhookUrlEnv } from "../lib/webhook-url.ts";
import { ApiError } from "../types.ts";

export const SAFE_ID = /^[A-Za-z0-9_-]{1,128}$/;
export const safeId = (v: unknown): string | null => (typeof v === "string" && SAFE_ID.test(v) ? v : null);
export const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);
export const toBase64 = (bytes: Uint8Array): string => {
  let bin = "";
  for (let i = 0; i < bytes.length; i += 0x8000) bin += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  return btoa(bin);
};
export const testOrigin = (env: { CAMELFS_BACKEND?: string; STRIPE_MODE?: string }, raw: unknown, pattern: RegExp, fallback: string): string =>
  typeof raw === "string" && !isProductionRuntime(env) && pattern.test(raw.trim()) ? raw.trim() : fallback;

export class Scrubber {
  private readonly secrets: string[] = [];
  private readonly rep: string;
  private readonly extra: readonly RegExp[];
  private readonly minLen: number;
  constructor(opts: { secrets?: Array<string | undefined>; replacement?: string; extra?: readonly RegExp[]; minLen?: number } = {}) {
    this.rep = opts.replacement ?? "[REDACTED]";
    this.extra = opts.extra ?? [];
    this.minLen = opts.minLen ?? 1;
    if (opts.secrets) this.add(...opts.secrets);
  }
  add(...values: Array<string | undefined>): void { for (const v of values) if (v && v.length >= this.minLen) this.secrets.push(v); }
  clean(text: string, maxLen?: number): string {
    let out = text;
    for (const s of this.secrets) out = out.split(s).join(this.rep);
    for (const re of this.extra) out = out.replace(re, this.rep);
    return maxLen !== undefined ? out.slice(0, maxLen) : out;
  }
}

export type RemoteHttpKind = "redirect" | "status" | "too_large" | "timeout" | "aborted" | "transport";
export class RemoteHttpError extends Error {
  readonly kind: RemoteHttpKind;
  readonly status?: number;
  readonly headers?: Headers;
  readonly body?: string;
  constructor(kind: RemoteHttpKind, message: string, opts: { status?: number; headers?: Headers; body?: string; cause?: unknown } = {}) {
    super(message, opts.cause === undefined ? undefined : { cause: opts.cause });
    this.name = "RemoteHttpError";
    this.kind = kind;
    this.status = opts.status;
    this.headers = opts.headers;
    this.body = opts.body;
  }
}

function mapErr(err: unknown): RemoteHttpError {
  if (err instanceof RemoteHttpError) return err;
  if (err instanceof DeadlineError) return new RemoteHttpError("timeout", err.message, { cause: err });
  if (err instanceof FetchError) {
    if (err.kind === "aborted" && err.cause instanceof DeadlineError) return new RemoteHttpError("timeout", err.cause.message, { cause: err.cause });
    if (err.kind === "status" && (err.status === 0 || (err.status !== undefined && err.status >= 300 && err.status < 400))) {
      return new RemoteHttpError("redirect", `unexpected redirect (HTTP ${err.status ?? 0})`, { status: err.status, cause: err });
    }
    return new RemoteHttpError(err.kind, err.message, { status: err.status, body: err.body, cause: err.cause ?? err });
  }
  return new RemoteHttpError("transport", err instanceof Error ? err.message : String(err), { cause: err });
}

export async function fetchBounded(url: string, opts: {
  label: string; timeoutMs: number; maxBytes: number; init?: RequestInit;
  fetch?: (input: RequestInfo | URL, init?: RequestInit) => Promise<Response>;
  errorBodyBytes?: number; errorBodyTimeoutMs?: number; readErrorHeaders?: boolean;
}): Promise<{ status: number; headers: Headers; bytes: Uint8Array }> {
  try {
    if (!opts.readErrorHeaders) {
      const r = await fetchChecked(url, {
        timeoutMs: opts.timeoutMs, maxBytes: opts.maxBytes, label: opts.label, fetch: opts.fetch,
        errorBodyBytes: opts.errorBodyBytes, errorBodyTimeoutMs: opts.errorBodyTimeoutMs,
        init: { ...opts.init, redirect: "manual" },
      });
      return { status: r.status, headers: r.headers, bytes: r.bytes };
    }
    return await withTimeout(async (signal) => {
      const res = await fetchChecked(url, {
        timeoutMs: opts.timeoutMs, label: opts.label, stream: true, fetch: opts.fetch,
        okStatuses: (s) => (s >= 200 && s < 300) || s >= 400,
        init: { ...opts.init, redirect: "manual", signal },
      });
      const bytes = await readBodyCapped(res, res.ok ? opts.maxBytes : (opts.errorBodyBytes ?? 64 * 1024), { label: opts.label, signal });
      if (!res.ok) throw new RemoteHttpError("status", `HTTP ${res.status}`, { status: res.status, headers: res.headers, body: new TextDecoder().decode(bytes) });
      return { status: res.status, headers: res.headers, bytes };
    }, opts.timeoutMs, opts.label);
  } catch (err) { throw mapErr(err); }
}

export type PageStop = "done" | "max_pages" | "max_items" | "repeated_cursor" | "budget";
export async function paginate<T, R = unknown>(
  maxPages: number,
  fetchPage: (cursor: string | undefined, page: number) => Promise<R>,
  extract: (res: R) => T[],
  nextCursor: (res: R, rows: T[], page: number) => string | null | undefined,
  opts?: { maxItems?: number; onPage?: (rows: T[], res: R) => boolean | void; isBudget?: (err: unknown) => boolean },
): Promise<{ items: T[]; stopped: PageStop; pages: number }> {
  const items: T[] = [], seen = new Set<string>();
  let cursor: string | undefined;
  for (let page = 0; page < maxPages; page++) {
    if (opts?.maxItems !== undefined && items.length >= opts.maxItems) return { items, stopped: "max_items", pages: page };
    let res: R;
    try { res = await fetchPage(cursor, page); } catch (err) {
      if (opts?.isBudget?.(err)) return { items, stopped: "budget", pages: page };
      throw err;
    }
    const rows = extract(res);
    if (opts?.onPage ? opts.onPage(rows, res) === false : false) return { items, stopped: "max_items", pages: page + 1 };
    if (!opts?.onPage) items.push(...rows);
    const next = nextCursor(res, rows, page) || undefined;
    if (!next) return { items, stopped: "done", pages: page + 1 };
    if (opts?.maxItems !== undefined && items.length >= opts.maxItems) return { items, stopped: "max_items", pages: page + 1 };
    if (seen.has(next)) return { items, stopped: "repeated_cursor", pages: page + 1 };
    seen.add(next);
    cursor = next;
  }
  return { items, stopped: "max_pages", pages: maxPages };
}

const LG_TIMEOUT_MS = 20_000, LG_MAX_BYTES = 8 * 1024 * 1024;
/** Read-only client for a customer's LangGraph Agent Server / LangSmith Deployment. */
export class AgentServerClient {
  readonly origin: string;
  private readonly basePath: string;
  private requests = 0;
  private readonly apiKey: string;
  private readonly scrubber: Scrubber;
  private readonly env: WebhookUrlEnv;
  private readonly maxRequests: number;
  constructor(rawUrl: unknown, apiKey: string, env: WebhookUrlEnv, maxRequests: number) {
    this.apiKey = apiKey;
    this.scrubber = new Scrubber({ secrets: [apiKey], replacement: "[redacted]" });
    this.env = env;
    this.maxRequests = maxRequests;
    let base: URL;
    try { base = assertSafeWebhookUrl(rawUrl, env); } catch (err) {
      throw new ApiError(400, "invalid_source_url", err instanceof Error ? err.message.replace(/^Webhook URL/, "The Agent Server URL") : "invalid URL");
    }
    if (base.search || base.hash) throw new ApiError(400, "invalid_source_url", "The Agent Server URL must not have a query string or fragment");
    this.origin = base.origin;
    this.basePath = base.pathname.replace(/\/+$/, "");
  }
  get requestCount(): number { return this.requests; }
  scrub(text: string): string { return this.scrubber.clean(text); }
  async request<T>(method: "GET" | "POST", path: string, body?: unknown): Promise<T> {
    if (this.requests >= this.maxRequests) throw new ApiError(429, "import_budget_exhausted", `This import call reached its budget of ${this.maxRequests} source requests`);
    this.requests++;
    const url = assertSafeWebhookUrl(`${this.origin}${this.basePath}${path}`, this.env).toString();
    let text: string;
    try {
      const res = await fetchBounded(url, {
        timeoutMs: LG_TIMEOUT_MS, maxBytes: LG_MAX_BYTES, label: `${method} ${path}`,
        init: { method, headers: { "x-api-key": this.apiKey, accept: "application/json", ...(body !== undefined ? { "content-type": "application/json" } : {}) }, ...(body !== undefined ? { body: JSON.stringify(body) } : {}) },
      });
      text = new TextDecoder().decode(res.bytes);
    } catch (error) {
      if (!(error instanceof RemoteHttpError)) throw error;
      if (error.kind === "redirect") throw new ApiError(502, "source_redirect_refused", `${method} ${path} answered with a redirect (${error.status ?? 0}); redirects are not followed`);
      if (error.kind === "status") {
        const s = error.status!;
        if (s === 401 || s === 403) throw new ApiError(400, "source_unauthorized", `The Agent Server refused the API key (${s})`);
        throw new ApiError(502, "source_error", this.scrub(`${method} ${path} returned ${s}: ${error.body ?? ""}`).slice(0, 300));
      }
      if (error.kind === "too_large") throw new ApiError(502, "source_response_too_large", `A source response exceeded ${LG_MAX_BYTES} bytes`);
      const cause = error.cause ?? error;
      const err = new ApiError(502, "source_unreachable", this.scrub(`${method} ${path} failed: ${error.kind === "timeout" ? `no response within ${LG_TIMEOUT_MS} ms` : cause instanceof Error ? cause.message : String(cause)}`).slice(0, 300));
      err.cause = cause;
      throw err;
    }
    try { return JSON.parse(text) as T; } catch { throw new ApiError(502, "source_error", `${method} ${path} did not return JSON`); }
  }
}
