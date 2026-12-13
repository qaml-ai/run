import { errors, type Bundle, type HttpRequestOptions, type HttpResponse, type ZObject } from 'zapier-platform-core';

/** Production API. `CAMELRUN_BASE_URL` overrides it for tests and local runs only; never set it on the live app. */
export const DEFAULT_BASE_URL = 'https://run.camelai.com';

export function baseUrl(): string {
  return (process.env.CAMELRUN_BASE_URL || DEFAULT_BASE_URL).replace(/\/+$/, '');
}

export function apiUrl(path: string): string {
  return `${baseUrl()}${path.startsWith('/') ? path : `/${path}`}`;
}

/**
 * Path segment for an agent id or key, a run id or a webhook id. Empty, `.` and `..` are refused: URL normalization
 * would resolve them and send the request (with the key) to another `/v2` route.
 */
export function seg(value: unknown, label = 'ID'): string {
  const text = String(value ?? '').trim();
  if (!text || text === '.' || text === '..') {
    throw new errors.Error(`${label} must not be empty, "." or "..".`, 'invalid_request', 400);
  }
  return encodeURIComponent(text);
}

/**
 * camelRun credentials: tenant keys `cr_live_<tenant>.<id>_<secret>`, agent tokens `agt_tok_<tenant>.<agent>.<secret>`
 * (v2/worker/src/crypto.ts), OAuth tokens (`aro_`, `arr_`, `arc_`) and webhook secrets (`whsec_`). Dotted segments are
 * part of the match; a trailing dot (end of a sentence) is not.
 */
const KEY_PATTERN = /\b(?:cr_live|cr_test|agt_tok|aro|arr|arc|whsec)_[A-Za-z0-9_-]+(?:\.[A-Za-z0-9_-]+)*/g;

/**
 * Removes the connection's own key (exact match, first, so a pattern match cannot cut it into pieces) and then anything
 * else that looks like a camelRun credential from a message.
 */
export function redact(text: string, apiKey?: string): string {
  const key = apiKey?.trim();
  const withoutKey = key && key.length >= 8 ? text.split(key).join('[redacted]') : text;
  return withoutKey.replace(KEY_PATTERN, '[redacted]');
}

/**
 * A number from an optional mapped field: `undefined` when the field is missing, null or only whitespace (never 0,
 * which as a spend limit would stop the run before the model is called).
 */
export function optionalNumber(value: unknown): number | undefined {
  if (value === undefined || value === null) return undefined;
  if (typeof value === 'number') return value;
  const text = String(value).trim();
  return text === '' ? undefined : Number(text);
}

/** A spend limit from an optional field, refused unless it is a finite number of 0 or more. */
export function optionalSpendLimit(value: unknown): number | undefined {
  const limit = optionalNumber(value);
  if (limit === undefined) return undefined;
  if (!Number.isFinite(limit) || limit < 0) {
    throw new errors.Error('Spend Limit (USD) must be a number of 0 or more.', 'invalid_request', 400);
  }
  return limit;
}

/** Request timeout unless a call sets its own (Zapier stops a step at 30 s). */
export const DEFAULT_TIMEOUT_MS = 25_000;

/** Adds `Authorization: Bearer <key>` to every request. */
export function includeApiKey<T extends HttpRequestOptions>(request: T, z: ZObject, bundle: Bundle): T {
  const key = String(bundle.authData?.apiKey ?? '').trim();
  if (key) {
    request.headers = { ...(request.headers ?? {}), Authorization: `Bearer ${key}` };
  }
  request.headers = { Accept: 'application/json', ...(request.headers ?? {}) };
  // Under Zapier's 30 s limit for a step, so a slow answer is an error we can name.
  if (request.timeout === undefined) request.timeout = DEFAULT_TIMEOUT_MS;
  // Our afterResponse maps 429 itself, keeping the API's error code and message (core's early handler drops them).
  (request as { throwForThrottlingEarly?: boolean }).throwForThrottlingEarly = false;
  return request;
}

type ApiErrorBody = {
  error?: { code?: string; message?: string; retryAfterSeconds?: number } | string;
  message?: string;
};

function readError(response: HttpResponse): { code: string; message: string; retryAfterSeconds?: number } {
  let body: ApiErrorBody | undefined;
  try {
    body = (response.data ?? JSON.parse(response.content)) as ApiErrorBody;
  } catch {
    body = undefined;
  }
  const err = body?.error;
  if (err && typeof err === 'object') {
    return {
      code: err.code ?? `http_${response.status}`,
      message: err.message ?? response.content,
      retryAfterSeconds: typeof err.retryAfterSeconds === 'number' ? err.retryAfterSeconds : undefined,
    };
  }
  if (typeof err === 'string') return { code: err, message: body?.message ?? err };
  const text = (response.content ?? '').trim().slice(0, 500);
  return { code: `http_${response.status}`, message: text || `HTTP ${response.status}` };
}

const DEFAULT_RETRY_SECONDS = 60;

/**
 * Seconds to wait after a 429: the `Retry-After` header (seconds, or an HTTP date), else the body's
 * `error.retryAfterSeconds`, else 60; at least 1.
 */
export function retryAfter(response: Pick<HttpResponse, 'getHeader'>, bodySeconds?: number, now = Date.now()): number {
  const header = response.getHeader('retry-after')?.trim();
  let seconds: number | undefined;
  if (header && /^\d+$/.test(header)) {
    seconds = Number(header);
  } else if (header) {
    const at = Date.parse(header);
    if (Number.isFinite(at)) seconds = Math.ceil((at - now) / 1000);
  }
  if (seconds === undefined && bodySeconds !== undefined && Number.isFinite(bodySeconds)) seconds = Math.ceil(bodySeconds);
  return Math.max(1, seconds ?? DEFAULT_RETRY_SECONDS);
}

/**
 * Maps camelRun API errors to Zapier errors: 401 is an expired connection, 429 a throttle with the server's
 * Retry-After, anything else >= 400 an error carrying the API's own message and code. A request made with
 * `skipThrowForStatus: true` gets its 404 back untouched (searches turn it into "nothing found").
 */
export function handleErrors(response: HttpResponse, z: ZObject, bundle: Bundle): HttpResponse {
  if (response.status < 400) return response;
  if (response.status === 404 && response.request?.skipThrowForStatus) return response;
  const apiKey = String(bundle.authData?.apiKey ?? '').trim();
  const { code, message, retryAfterSeconds } = readError(response);
  const safe = redact(message, apiKey);
  if (response.status === 401) {
    throw new z.errors.ExpiredAuthError(
      `camelRun rejected the API key (${safe}). Create a new key in the camelRun console (https://run.camelai.com/console/api-keys) and reconnect.`,
    );
  }
  if (response.status === 429) {
    throw new z.errors.ThrottledError(`camelRun rate limit (${code}): ${safe}`, retryAfter(response, retryAfterSeconds));
  }
  throw new z.errors.Error(`camelRun API error ${response.status} (${code}): ${safe}`, code, response.status);
}
