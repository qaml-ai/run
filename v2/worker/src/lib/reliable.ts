// Reliability helpers: deadlines, cleanup stacks, retries, checked outbound fetch, in-flight dedupe and structured
// logs. Plain TypeScript with no dependencies; it runs in workerd and in Node (the tests). AGENTS.md has one-line
// examples. Error codes live in `error-codes.ts`.

import { redactSecretObject, redactUrl } from "./redact.ts";
import { redactSecretPatterns } from "./secret-patterns.ts";

export { API_ERROR_CODES, apiError, isRetryableApiCode, type ApiErrorCode } from "./error-codes.ts";

// ---------------------------------------------------------------------------------------------------------------
// withTimeout

/** A deadline passed: `label` names the work and `ms` is the deadline it missed. */
export class DeadlineError extends Error {
  readonly label: string;
  readonly ms: number;
  constructor(label: string, ms: number) {
    super(`${label}: no result within ${ms} ms`);
    this.name = "DeadlineError";
    this.label = label;
    this.ms = ms;
  }
}

function checkMs(ms: number, what: string): void {
  if (!Number.isFinite(ms) || ms <= 0 || ms > 2_147_483_647) {
    throw new RangeError(`${what}: timeout must be a positive number of ms up to 2^31-1, got ${ms}`);
  }
}

/**
 * `work`'s result, or a `DeadlineError` once `ms` pass. A function gets an `AbortSignal` that aborts (with the
 * `DeadlineError` as its reason) when the deadline passes or `opts.signal` aborts, so it can stop its own I/O. The
 * timer is cleared as soon as the result settles; a late result or rejection after the deadline is dropped.
 */
export function withTimeout<T>(
  work: Promise<T> | ((signal: AbortSignal) => Promise<T> | T),
  ms: number,
  label: string,
  opts: { signal?: AbortSignal } = {},
): Promise<T> {
  checkMs(ms, label);
  const controller = new AbortController();
  const outer = opts.signal;
  if (outer?.aborted) return Promise.reject(outer.reason);
  return new Promise<T>((resolve, reject) => {
    let done = false;
    const finish = () => {
      done = true;
      clearTimeout(timer);
      outer?.removeEventListener("abort", onOuterAbort);
    };
    const timer = setTimeout(() => {
      if (done) return;
      finish();
      const err = new DeadlineError(label, ms);
      controller.abort(err);
      reject(err);
    }, ms);
    const onOuterAbort = () => {
      if (done) return;
      finish();
      controller.abort(outer!.reason);
      reject(outer!.reason);
    };
    outer?.addEventListener("abort", onOuterAbort, { once: true });
    let p: Promise<T>;
    try {
      p = Promise.resolve(typeof work === "function" ? work(controller.signal) : work);
    } catch (err) {
      p = Promise.reject(err);
    }
    p.then(
      (value) => {
        if (done) return;
        finish();
        resolve(value);
      },
      (err) => {
        if (done) return;
        finish();
        reject(err);
      },
    );
  });
}

/** Resolves after `ms`, or rejects with `signal.reason` as soon as `signal` aborts. Leaves no timer behind. */
export function sleep(ms: number, signal?: AbortSignal): Promise<void> {
  if (signal?.aborted) return Promise.reject(signal.reason);
  return new Promise<void>((resolve, reject) => {
    const onAbort = () => {
      clearTimeout(timer);
      reject(signal!.reason);
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort);
      resolve();
    }, Math.max(0, ms));
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}

// ---------------------------------------------------------------------------------------------------------------
// cleanup

/** Some cleanup steps failed. `failed` names them, newest first; `errors` holds their errors in the same order. */
export class CleanupError extends AggregateError {
  readonly failed: string[];
  constructor(errors: unknown[], failed: string[], label: string) {
    const detail = errors.map((e, i) => `${failed[i]}: ${e instanceof Error ? e.message : String(e)}`).join("; ");
    super(errors, `${label} failed: ${detail}`);
    this.name = "CleanupError";
    this.failed = failed;
  }
}

export interface CleanupStack {
  /**
   * Adds a step. Steps run newest first. `timeoutMs` (or the stack's default) bounds this step; its signal aborts
   * when that passes.
   */
  defer(fn: (signal: AbortSignal) => unknown, label: string, opts?: { timeoutMs?: number }): void;
  /**
   * Runs every step, newest first, each once, even when earlier ones fail or hang past their timeout, then throws a
   * `CleanupError` naming every failed step. A second call while one runs returns the same promise. Steps deferred
   * while it runs also run.
   */
  run(): Promise<void>;
  /** Steps not yet run. */
  readonly size: number;
  /** The same as `run()`, so `await using stack = cleanup()` works where the runtime has explicit resource management. */
  [Symbol.asyncDispose](): Promise<void>;
}

/**
 * A cleanup stack (the teardown in `tests/self-host-chrome.test.ts` is the model). `timeoutMs` is the default bound
 * for each step; without one, a step may take as long as it takes.
 */
export function cleanup(opts: { timeoutMs?: number; label?: string } = {}): CleanupStack {
  const label = opts.label ?? "cleanup";
  if (opts.timeoutMs !== undefined) checkMs(opts.timeoutMs, label);
  const steps: Array<{ fn: (signal: AbortSignal) => unknown; label: string; timeoutMs?: number }> = [];
  let running: Promise<void> | undefined;

  async function drain(): Promise<void> {
    const errors: unknown[] = [];
    const failed: string[] = [];
    for (let step = steps.pop(); step; step = steps.pop()) {
      const ms = step.timeoutMs ?? opts.timeoutMs;
      const fn = step.fn;
      try {
        if (ms === undefined) await fn(new AbortController().signal);
        else await withTimeout((signal) => fn(signal), ms, `${label}: ${step.label}`);
      } catch (err) {
        errors.push(err);
        failed.push(step.label);
      }
    }
    if (errors.length) throw new CleanupError(errors, failed, label);
  }

  const stack = {
    defer(fn: (signal: AbortSignal) => unknown, stepLabel: string, stepOpts: { timeoutMs?: number } = {}) {
      if (typeof fn !== "function") throw new TypeError(`${label}: defer("${stepLabel}") needs a function`);
      if (stepOpts.timeoutMs !== undefined) checkMs(stepOpts.timeoutMs, `${label}: ${stepLabel}`);
      steps.push({ fn, label: stepLabel, timeoutMs: stepOpts.timeoutMs });
    },
    run() {
      running ??= drain().finally(() => {
        running = undefined;
      });
      return running;
    },
    get size() {
      return steps.length;
    },
  } as CleanupStack;
  // Symbol.asyncDispose exists in workerd and Node 20+; guarded so an older runtime gets no "undefined" key.
  const asyncDispose = (Symbol as { asyncDispose?: symbol }).asyncDispose;
  if (typeof asyncDispose === "symbol") {
    Object.defineProperty(stack, asyncDispose, { value: () => stack.run(), enumerable: false });
  }
  return stack;
}

// ---------------------------------------------------------------------------------------------------------------
// retry

export interface RetryOptions {
  /** Total tries, including the first (>= 1). */
  attempts: number;
  /** The backoff cap before the first retry, multiplied by factor per retry. Default 100. */
  baseMs?: number;
  /** Multiplier between backoff waits. Default 2. */
  factor?: number;
  /** The largest backoff cap. Default 10_000. */
  maxMs?: number;
  /** Full jitter (a uniform wait in [0, cap)), the default. `false` waits exactly the cap. */
  jitter?: boolean;
  /** Whether this error is worth another try. Required: nothing is retried by default. */
  retryOn: (err: unknown, attempt: number) => boolean;
  /** Stops the retries: no new attempt starts and a backoff wait ends at once. */
  signal?: AbortSignal;
  /** Names the work in the final error. */
  label: string;
  /** Called before each backoff wait. */
  onRetry?: (info: { attempt: number; delayMs: number; error: unknown }) => void;
  /** For tests: the random source for jitter. */
  random?: () => number;
}

/**
 * Why `retry` gave up: `exhausted` (every attempt failed with a retryable error), `not_retryable` (`retryOn` said
 * no) or `aborted` (the signal). `cause` is the last attempt's error (the abort reason when no attempt ran), and
 * `attempts` is how many attempts ran.
 */
export class RetryError extends Error {
  readonly label: string;
  readonly attempts: number;
  readonly reason: "exhausted" | "not_retryable" | "aborted";
  constructor(label: string, attempts: number, reason: RetryError["reason"], cause: unknown) {
    const why = reason === "exhausted" ? `failed after ${attempts} attempts` : reason === "aborted" ? `aborted after ${attempts} attempts` : `failed (not retryable) on attempt ${attempts}`;
    super(`${label}: ${why}: ${cause instanceof Error ? cause.message : String(cause)}`, { cause });
    this.name = "RetryError";
    this.label = label;
    this.attempts = attempts;
    this.reason = reason;
  }
}

/** The wait before retry number `retry` (1-based): full jitter over min(maxMs, baseMs * factor^(retry-1)). */
export function backoffMs(retry: number, opts: Pick<RetryOptions, "baseMs" | "maxMs" | "jitter" | "random" | "factor"> = {}): number {
  const base = opts.baseMs ?? 100;
  const max = opts.maxMs ?? 10_000;
  const cap = Math.min(max, base * (opts.factor ?? 2) ** Math.max(0, retry - 1));
  if (opts.jitter === false) return cap;
  return Math.floor((opts.random ?? Math.random)() * cap);
}

/** Runs `fn` up to `attempts` times with exponential backoff and full jitter, retrying only when `retryOn` says so. */
export async function retry<T>(fn: (ctx: { attempt: number; signal?: AbortSignal }) => Promise<T>, opts: RetryOptions): Promise<T> {
  if (!Number.isInteger(opts.attempts) || opts.attempts < 1) throw new RangeError(`${opts.label}: attempts must be an integer >= 1`);
  const { signal } = opts;
  let lastError: unknown;
  let attempt = 0;
  while (attempt < opts.attempts) {
    if (signal?.aborted) throw new RetryError(opts.label, attempt, "aborted", attempt ? lastError : signal.reason);
    attempt++;
    try {
      return await fn({ attempt, signal });
    } catch (err) {
      lastError = err;
      if (signal?.aborted) throw new RetryError(opts.label, attempt, "aborted", err);
      if (!opts.retryOn(err, attempt)) throw new RetryError(opts.label, attempt, "not_retryable", err);
      if (attempt >= opts.attempts) break;
      const delayMs = backoffMs(attempt, opts);
      opts.onRetry?.({ attempt, delayMs, error: err });
      try {
        await sleep(delayMs, signal);
      } catch {
        throw new RetryError(opts.label, attempt, "aborted", lastError);
      }
    }
  }
  throw new RetryError(opts.label, attempt, "exhausted", lastError);
}

// ---------------------------------------------------------------------------------------------------------------
// fetchChecked

export type FetchFailure = "timeout" | "aborted" | "transport" | "status" | "too_large";

/**
 * An outbound fetch failed. `kind` says how; `status`, `diagnostic` (a short reason pulled from the error body) and
 * `body` (the first bytes of it) are set for `status`. `cause` is the original error for `transport`, `timeout`
 * and `aborted`. `url` has credentials masked. `retryable` is true for timeouts, transport errors, 408, 429 and 5xx.
 */
export class FetchError extends Error {
  readonly label: string;
  readonly kind: FetchFailure;
  readonly url: string;
  readonly status?: number;
  readonly diagnostic?: string;
  readonly body?: string;
  readonly incomplete?: boolean;
  readonly retryable: boolean;
  constructor(
    label: string,
    kind: FetchFailure,
    url: string,
    detail: string,
    extra: { status?: number; diagnostic?: string; body?: string; incomplete?: boolean; cause?: unknown } = {},
  ) {
    super(`${label}: ${detail} (${url})`, extra.cause === undefined ? undefined : { cause: extra.cause });
    this.name = "FetchError";
    this.label = label;
    this.kind = kind;
    this.url = url;
    if (extra.status !== undefined) this.status = extra.status;
    if (extra.diagnostic !== undefined) this.diagnostic = extra.diagnostic;
    if (extra.incomplete) this.incomplete = true;
    if (extra.body !== undefined) this.body = extra.body;
    this.retryable =
      kind === "timeout" || kind === "transport" || (kind === "status" && (extra.status === 408 || extra.status === 429 || (extra.status ?? 0) >= 500));
  }
}

/** For `retry({ retryOn })`: a `FetchError` that is worth another try. */
export function isRetryableFetchError(err: unknown): boolean {
  return err instanceof FetchError && err.retryable;
}

interface FetchCheckedBase {
  /** One deadline for connecting, the status and (unless `stream`) the whole body. */
  timeoutMs: number;
  label: string;
  /** Statuses that count as success. Default: 200-299. */
  okStatuses?: readonly number[] | ((status: number) => boolean);
  /** How much of an error body to read for the diagnostic. Default 4096. */
  errorBodyBytes?: number;
  /** How long to wait for that error body before reporting the status without it. Default 2000 (capped by the deadline). */
  errorBodyTimeoutMs?: number;
  init?: RequestInit;
  /** The fetch to call (a service binding's, or a test's). Default: the global fetch. */
  fetch?: (input: RequestInfo | URL, init?: RequestInit) => Promise<Response>;
}

export interface FetchCheckedRead extends FetchCheckedBase {
  /** The largest body to read. Larger bodies fail with kind `too_large` without being read past the cap. */
  maxBytes: number;
  stream?: false;
}

export interface FetchCheckedStream extends FetchCheckedBase {
  /** Return the response with its body unread once the status is checked; the deadline then stops applying. */
  stream: true;
  maxBytes?: undefined;
}

/** A successful response whose body was read in full (within `maxBytes`). */
export interface CheckedResponse {
  status: number;
  headers: Headers;
  url: string;
  bytes: Uint8Array;
  text(): string;
  json<T = unknown>(): T;
}

function safeUrl(input: RequestInfo | URL): string {
  const raw = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
  return String(redactUrl(raw));
}

function isOk(status: number, ok: FetchCheckedBase["okStatuses"]): boolean {
  if (!ok) return status >= 200 && status < 300;
  return typeof ok === "function" ? ok(status) : ok.includes(status);
}

/** A short reason from an error body: the usual JSON error fields, or the start of the text. */
export function errorDiagnostic(body: string): string | undefined {
  const text = body.trim();
  if (!text) return undefined;
  try {
    const parsed = JSON.parse(text) as unknown;
    const pick = (v: unknown): string | undefined => {
      if (typeof v === "string" && v.trim()) return v.trim();
      if (v && typeof v === "object" && !Array.isArray(v)) {
        const o = v as Record<string, unknown>;
        for (const k of ["message", "error_description", "detail", "title", "error", "code"]) {
          const found = pick(o[k]);
          if (found) return found;
        }
      }
      return undefined;
    };
    const found = pick(parsed);
    if (found) return found.slice(0, 300);
  } catch {
    // not JSON
  }
  return text.replace(/\s+/g, " ").slice(0, 300);
}

export class StreamTooLargeError extends Error {
  readonly maxBytes: number;
  readonly declaredBytes?: number;
  constructor(maxBytes: number, declaredBytes?: number) {
    super(declaredBytes !== undefined ? `body is ${declaredBytes} bytes, more than ${maxBytes}` : `body is larger than ${maxBytes} bytes`);
    this.name = "StreamTooLargeError";
    this.maxBytes = maxBytes;
    if (declaredBytes !== undefined) this.declaredBytes = declaredBytes;
  }
}

export function untilAborted<T>(p: Promise<T>, signal: AbortSignal): Promise<T> {
  if (signal.aborted) return Promise.reject(signal.reason);
  return new Promise<T>((resolve, reject) => {
    const onAbort = () => reject(signal.reason);
    signal.addEventListener("abort", onAbort, { once: true });
    p.then(resolve, reject).finally(() => signal.removeEventListener("abort", onAbort));
  });
}

/**
 * Reads at most `max` bytes. When `signal` aborts, the read is cancelled (so a stalled body can't outlive the deadline,
 * even where the runtime doesn't error the stream on abort). Strict mode (a body the caller wants) throws
 * `StreamTooLargeError` past `max` and `signal.reason` on abort; `partial` mode (an error body) returns what it has,
 * flagging an abort. "prefix" stops as soon as max bytes arrive, without waiting for EOF.
 * With a sink, deliver each bounded chunk immediately and return no buffered bytes.
 */
export async function readCapped(
  body: ReadableStream<Uint8Array> | null,
  max: number,
  signal: AbortSignal | undefined,
  mode: "strict" | "partial" | "prefix",
  sink?: (chunk: Uint8Array) => void,
): Promise<{ bytes: Uint8Array; aborted: boolean; truncated?: boolean }> {
  let aborted = false;
  if (!body) return { bytes: new Uint8Array(), aborted };
  if (signal?.aborted) {
    body.cancel().catch(() => {});
    if (mode === "strict") throw signal.reason;
    return { bytes: new Uint8Array(), aborted: true };
  }
  const reader = body.getReader();
  const onAbort = () => void reader.cancel(signal!.reason).catch(() => {});
  signal?.addEventListener("abort", onAbort, { once: true });
  const chunks: Uint8Array[] = [];
  const accept = sink ?? ((chunk: Uint8Array) => chunks.push(chunk));
  let size = 0;
  let completed = false;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (signal?.aborted) {
        if (mode === "strict") throw signal.reason;
        aborted = true;
        break;
      }
      if (done) {
        completed = true;
        break;
      }
      if (!value || value.byteLength === 0) continue;
      if (size + value.byteLength > max || (mode === "prefix" && size + value.byteLength === max)) {
        if (mode === "strict") {
          await reader.cancel().catch(() => {});
          throw new StreamTooLargeError(max);
        }
        accept(value.subarray(0, max - size));
        size = max;
        break;
      }
      accept(value);
      size += value.byteLength;
    }
  } finally {
    signal?.removeEventListener("abort", onAbort);
    if (completed) reader.releaseLock();
    else reader.cancel().catch(() => {});
  }
  const out = new Uint8Array(sink ? 0 : size);
  let at = 0;
  for (const c of chunks) {
    out.set(c, at);
    at += c.byteLength;
  }
  return { bytes: out, aborted, truncated: !completed };
}

/**
 * Reads a `ReadableStream` up to `maxBytes`, rejecting declared `Content-Length` values over the cap before reading
 * and cancelling the stream immediately on overflow. Throws `StreamTooLargeError` when the cap is exceeded.
 */
export async function readStreamBounded(
  body: ReadableStream<Uint8Array> | null,
  contentLength: string | number | null | undefined,
  maxBytes: number,
  signal?: AbortSignal,
  sink?: (chunk: Uint8Array) => void,
): Promise<Uint8Array> {
  const declared =
    typeof contentLength === "number"
      ? contentLength
      : typeof contentLength === "string" && contentLength.trim() !== ""
        ? Number(contentLength)
        : NaN;
  if (Number.isFinite(declared) && declared > maxBytes) {
    await body?.cancel().catch(() => {});
    throw new StreamTooLargeError(maxBytes, declared);
  }
  return (await readCapped(body, maxBytes, signal, "strict", sink)).bytes;
}

async function statusError(
  res: Response,
  opts: { label: string; url: string; signal?: AbortSignal; errorBodyBytes?: number; errorBodyTimeoutMs?: number },
): Promise<FetchError> {
  const errorBodyMs = opts.errorBodyTimeoutMs ?? 2000;
  const bodyDeadline = new AbortController();
  const bodyTimer = setTimeout(() => bodyDeadline.abort(new DeadlineError(`${opts.label}: error body`, errorBodyMs)), errorBodyMs);
  let body = "";
  let note = "";
  try {
    const signal = opts.signal ? AbortSignal.any([opts.signal, bodyDeadline.signal]) : bodyDeadline.signal;
    const read = await readCapped(res.body, opts.errorBodyBytes ?? 4096, signal, "partial");
    body = new TextDecoder().decode(read.bytes);
    if (read.aborted) note = ` (error body incomplete after ${errorBodyMs} ms)`;
    else if (read.truncated || Number(res.headers.get("content-length")) > read.bytes.length) note = " (error body incomplete)";
  } catch (err) {
    note = ` (error body unreadable: ${err instanceof Error ? err.message : String(err)})`;
  } finally {
    clearTimeout(bodyTimer);
  }
  const diagnostic = errorDiagnostic(body);
  return new FetchError(opts.label, "status", opts.url, `HTTP ${res.status}${diagnostic ? `: ${diagnostic}` : ""}${note}`, {
    status: res.status,
    diagnostic,
    body: body || undefined,
    incomplete: !!note,
  });
}

/**
 * For a `Response` you already hold (one from a binding or a gateway such as the channel egress fetch): nothing when
 * its status is ok, else a `FetchError` of kind `status` with a diagnostic from at most `errorBodyBytes` (4096) of the
 * body, read for at most `errorBodyTimeoutMs` (2000). The error body is released either way.
 */
export async function throwIfNotOk(
  res: Response,
  opts: { label: string; okStatuses?: FetchCheckedBase["okStatuses"]; errorBodyBytes?: number; errorBodyTimeoutMs?: number; signal?: AbortSignal },
): Promise<void> {
  if (isOk(res.status, opts.okStatuses)) return;
  throw await statusError(res, { ...opts, url: String(redactUrl(res.url || "(unknown url)")) });
}

/**
 * Reads a `Response` body you already hold, at most `maxBytes`: a declared Content-Length over the cap fails before
 * reading, and a body that runs past it is cancelled there. Throws `FetchError` (`too_large`, or `timeout`/`aborted`
 * when `signal` aborts) rather than buffering without bound.
 */
export async function readBodyCapped(res: Response, maxBytes: number, opts: { label: string; signal?: AbortSignal }): Promise<Uint8Array> {
  const url = String(redactUrl(res.url || "(unknown url)"));
  try {
    return await readStreamBounded(res.body, res.headers.get("content-length"), maxBytes, opts.signal);
  } catch (err) {
    if (err instanceof StreamTooLargeError) throw new FetchError(opts.label, "too_large", url, err.message);
    if (err instanceof DeadlineError) throw new FetchError(opts.label, "timeout", url, err.message, { cause: err });
    if (opts.signal?.aborted) throw new FetchError(opts.label, "aborted", url, "aborted by the caller", { cause: err });
    throw new FetchError(opts.label, "transport", url, `body read failed: ${err instanceof Error ? err.message : String(err)}`, { cause: err });
  }
}

/**
 * fetch with a deadline, a status check before the body is read, a byte cap on the body and named errors
 * (`FetchError`). Error bodies are read only up to `errorBodyBytes` and briefly, for a diagnostic. With
 * `stream: true` a good response comes back with its body unread.
 */
export function fetchChecked(input: RequestInfo | URL, opts: FetchCheckedStream): Promise<Response>;
export function fetchChecked(input: RequestInfo | URL, opts: FetchCheckedRead): Promise<CheckedResponse>;
export async function fetchChecked(input: RequestInfo | URL, opts: FetchCheckedRead | FetchCheckedStream): Promise<CheckedResponse | Response> {
  const { label } = opts;
  checkMs(opts.timeoutMs, label);
  if (!opts.stream && !(Number.isInteger(opts.maxBytes) && opts.maxBytes >= 0)) {
    throw new RangeError(`${label}: maxBytes must be a non-negative integer`);
  }
  const url = safeUrl(input);
  const deadline = new AbortController();
  const callerSignal = opts.init?.signal ?? undefined;
  const signal = callerSignal ? AbortSignal.any([callerSignal, deadline.signal]) : deadline.signal;
  const timer = setTimeout(() => deadline.abort(new DeadlineError(label, opts.timeoutMs)), opts.timeoutMs);
  const fail = (err: unknown, incomplete = false): FetchError => {
    if (err instanceof FetchError) return err;
    if (deadline.signal.aborted) return new FetchError(label, "timeout", url, `no response within ${opts.timeoutMs} ms`, { cause: err });
    if (callerSignal?.aborted) return new FetchError(label, "aborted", url, "aborted by the caller", { cause: callerSignal.reason ?? err });
    if (err instanceof StreamTooLargeError) return new FetchError(label, "too_large", url, err.message);
    return new FetchError(label, "transport", url, `request failed: ${err instanceof Error ? err.message : String(err)}`, { cause: err, incomplete });
  };
  try {
    const doFetch = opts.fetch ?? ((i: RequestInfo | URL, init?: RequestInit) => fetch(i, init));
    let res: Response;
    try {
      // Raced with the signal too, so a fetch that ignores its signal (a stub, a binding) can't outlive the deadline.
      res = await untilAborted(doFetch(input, { ...opts.init, signal }), signal);
    } catch (err) {
      throw fail(err);
    }
    if (!isOk(res.status, opts.okStatuses)) {
      throw await statusError(res, { label, url, signal, errorBodyBytes: opts.errorBodyBytes, errorBodyTimeoutMs: Math.min(opts.errorBodyTimeoutMs ?? 2000, opts.timeoutMs) });
    }
    if (opts.stream) return res;
    let bytes: Uint8Array;
    try {
      bytes = await readStreamBounded(res.body, res.headers.get("content-length"), opts.maxBytes, signal);
    } catch (err) {
      throw fail(err, true);
    }
    return {
      status: res.status,
      headers: res.headers,
      url: res.url,
      bytes,
      text: () => new TextDecoder().decode(bytes),
      json: <T>() => JSON.parse(new TextDecoder().decode(bytes)) as T,
    };
  } finally {
    // A streamed body belongs to the caller from here; the caller's own signal still governs it.
    clearTimeout(timer);
  }
}

// ---------------------------------------------------------------------------------------------------------------
// singleFlight

export interface SingleFlight<K, V> {
  /** `fn()`'s promise, shared with every caller that asks for `key` while it runs. Cleared when it settles. */
  run(key: K, fn: () => Promise<V>): Promise<V>;
  has(key: K): boolean;
  readonly size: number;
}

/** Concurrent callers with the same key share one in-flight promise; a failure is shared too, then forgotten. */
export function singleFlight<K, V>(): SingleFlight<K, V> {
  const inflight = new Map<K, Promise<V>>();
  return {
    run(key, fn) {
      const existing = inflight.get(key);
      if (existing) return existing;
      let p: Promise<V>;
      try {
        p = Promise.resolve(fn());
      } catch (err) {
        return Promise.reject(err);
      }
      const entry: Promise<V> = p.finally(() => {
        if (inflight.get(key) === entry) inflight.delete(key);
      });
      inflight.set(key, entry);
      return entry;
    },
    has: (key) => inflight.has(key),
    get size() {
      return inflight.size;
    },
  };
}

// ---------------------------------------------------------------------------------------------------------------
// mapWithConcurrency & serializers

/**
 * Maps `items` through `fn` with at most `limit` concurrent invocations, preserving input order in the returned array.
 */
export async function mapWithConcurrency<T, R>(
  items: readonly T[],
  limit: number,
  fn: (item: T, index: number) => Promise<R>,
): Promise<R[]> {
  if (items.length === 0) return [];
  const workerCount = Math.min(Math.max(1, Math.floor(Number.isFinite(limit) ? limit : 1)), items.length);
  const results = new Array<R>(items.length);
  let cursor = 0;
  await Promise.all(
    Array.from({ length: workerCount }, async () => {
      while (cursor < items.length) {
        const index = cursor++;
        results[index] = await fn(items[index]!, index);
      }
    }),
  );
  return results;
}

export interface Serializer {
  /** Queues `fn` after every previously queued task settles; resolves or rejects with `fn`'s own outcome. */
  run<T>(fn: () => Promise<T>): Promise<T>;
}

/** Single-lane async mutex: queued tasks run one at a time in FIFO order; a failure never stalls later callers. */
export function createSerializer(): Serializer {
  let tail: Promise<unknown> = Promise.resolve();
  return {
    run: <T>(fn: () => Promise<T>): Promise<T> => {
      const next = tail.then(fn);
      tail = next.catch(() => {});
      return next;
    },
  };
}

export interface KeyedSerializer<K = string> {
  /** Queues `fn` behind any active or queued task for `key`; removes `key` once its chain drains. */
  run<T>(key: K, fn: () => Promise<T>): Promise<T>;
  has(key: K): boolean;
  readonly size: number;
}

/** Per-key async mutex: tasks for the same key run sequentially; distinct keys run concurrently. */
export function createKeyedSerializer<K = string>(): KeyedSerializer<K> {
  const chains = new Map<K, Promise<unknown>>();
  return {
    run: async <T>(key: K, fn: () => Promise<T>): Promise<T> => {
      const prev = chains.get(key) ?? Promise.resolve();
      const next = prev.then(fn);
      const settled = next.catch(() => {});
      chains.set(key, settled);
      try {
        return await next;
      } finally {
        if (chains.get(key) === settled) chains.delete(key);
      }
    },
    has: (key) => chains.has(key),
    get size() {
      return chains.size;
    },
  };
}

// ---------------------------------------------------------------------------------------------------------------
// logEvent

function plainError(err: Error, depth = 0): Record<string, unknown> {
  const out: Record<string, unknown> = { name: err.name, message: err.message };
  for (const k of ["code", "status", "kind", "label", "attempts", "reason"] as const) {
    const v = (err as unknown as Record<string, unknown>)[k];
    if (v !== undefined && (typeof v !== "object" || v === null)) out[k] = v;
  }
  if (err.cause !== undefined && depth < 3) out.cause = err.cause instanceof Error ? plainError(err.cause, depth + 1) : String(err.cause);
  return out;
}

function toLoggable(value: unknown, depth = 0): unknown {
  if (value instanceof Error) return plainError(value);
  if (typeof value === "bigint") return value.toString();
  if (!value || typeof value !== "object") return value;
  if (depth > 8) return "[too deep]";
  if (Array.isArray(value)) return value.map((v) => toLoggable(v, depth + 1));
  return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, toLoggable(v, depth + 1)]));
}

/**
 * One JSON log line `{"event": name, ...fields}` with secrets redacted (`redactSecretObject`: secret-named fields,
 * header values and URL credentials). Errors become `{ name, message, code, status, cause }`. Never throws.
 */
export function logEvent(name: string, fields: Record<string, unknown> = {}, opts: { level?: "log" | "warn" | "error" } = {}): void {
  let line: string;
  try {
    const { event: _ignored, ...rest } = redactSecretObject(toLoggable(fields)) as Record<string, unknown>;
    line = redactSecretPatterns(JSON.stringify({ event: name, ...rest }));
  } catch (err) {
    line = redactSecretPatterns(
      JSON.stringify({ event: name, logError: `fields not serializable: ${err instanceof Error ? err.message : String(err)}` }),
    );
  }
  console[opts.level ?? "log"](line);
}
