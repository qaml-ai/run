// HTTP client for camelRun's native /v2 API: JSON in and out, retries on 429, 5xx and network errors with
// exponential backoff and full jitter, honouring Retry-After. The API key lives only in this closure: it is never
// logged, never put in an error message and never written to the report.

export class HttpError extends Error {
  constructor(method, path, status, body, attempts) {
    const code = body && typeof body === "object" && body.error && typeof body.error === "object" ? body.error.code : undefined;
    const message = body && typeof body === "object" && body.error && typeof body.error === "object" ? body.error.message : undefined;
    super(`${method} ${path} -> ${status}${code ? ` ${code}` : ""}${message ? `: ${message}` : ""}`);
    this.name = "HttpError";
    this.status = status;
    this.code = code ?? null;
    this.attempts = attempts;
  }
}

/** Retry-After as milliseconds: delta-seconds or an HTTP date. Undefined when absent or unparseable. */
export function parseRetryAfterMs(value, now = Date.now()) {
  if (value === null || value === undefined || value === "") return undefined;
  const s = String(value).trim();
  if (/^\d+(\.\d+)?$/.test(s)) return Math.round(Number(s) * 1000);
  const at = Date.parse(s);
  return Number.isFinite(at) ? Math.max(0, at - now) : undefined;
}

/** Full-jitter exponential backoff: random in [0, min(cap, base * 2^attempt)]. */
export function backoffMs(attempt, { baseMs = 500, maxMs = 30_000, random = Math.random } = {}) {
  return Math.round(random() * Math.min(maxMs, baseMs * 2 ** attempt));
}

const sleepReal = (ms) => new Promise((r) => setTimeout(r, ms));

/**
 * createClient({ base, apiKey, retries, baseMs, maxMs, maxRetryAfterMs, onRetry, fetchImpl, sleep })
 * `onRetry({ method, path, status, attempt, waitMs })` is called before each retry (the safety monitor counts them).
 */
export function createClient({
  base,
  apiKey,
  retries = 6,
  baseMs = 500,
  maxMs = 30_000,
  maxRetryAfterMs = 60_000,
  timeoutMs = 30_000,
  onRetry = () => {},
  fetchImpl = globalThis.fetch,
  sleep = sleepReal,
  random = Math.random,
} = {}) {
  if (!base) throw new Error("createClient: base is required");
  const root = base.replace(/\/+$/, "");
  const headers = { "content-type": "application/json", accept: "application/json" };
  if (apiKey) headers.authorization = `Bearer ${apiKey}`;

  async function request(method, path, body, { retryOn = [429, 500, 502, 503, 504], extraHeaders } = {}) {
    let attempt = 0;
    for (;;) {
      let status = 0;
      let parsed = null;
      let retryAfter;
      try {
        const res = await fetchImpl(root + path, {
          method,
          headers: extraHeaders ? { ...headers, ...extraHeaders } : headers,
          body: body === undefined ? undefined : JSON.stringify(body),
          signal: AbortSignal.timeout(timeoutMs),
        });
        status = res.status;
        const text = await res.text();
        try {
          parsed = text ? JSON.parse(text) : null;
        } catch {
          parsed = { raw: text.slice(0, 500) };
        }
        if (res.ok) return { status, body: parsed, attempts: attempt + 1 };
        retryAfter = parseRetryAfterMs(res.headers.get("retry-after"));
        if (!retryOn.includes(status) || attempt >= retries) throw new HttpError(method, path, status, parsed, attempt + 1);
      } catch (err) {
        if (err instanceof HttpError) throw err;
        // Network error or timeout: status 0, retried like a 503.
        if (attempt >= retries) {
          const e = new HttpError(method, path, 0, { error: { code: "network_error", message: String(err?.message ?? err) } }, attempt + 1);
          throw e;
        }
      }
      const waitMs = retryAfter !== undefined ? Math.min(retryAfter, maxRetryAfterMs) : backoffMs(attempt, { baseMs, maxMs, random });
      onRetry({ method, path, status, attempt: attempt + 1, waitMs });
      await sleep(waitMs);
      attempt++;
    }
  }

  return {
    request,
    get: (path, opts) => request("GET", path, undefined, opts),
    put: (path, body, opts) => request("PUT", path, body, opts),
    post: (path, body, opts) => request("POST", path, body, opts),
    del: (path, opts) => request("DELETE", path, undefined, opts),
  };
}
