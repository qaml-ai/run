import * as Effect from "effect/Effect";
import { PayloadTooLargeError, ProviderError } from "../effect/errors.ts";

/**
 * Deadlines for the Worker's outbound calls. Every provider, media, MCP and webhook fetch carries
 * one: without it a hung peer holds the caller to the Worker wall limit (a run, a queue batch with
 * other tenants' messages in it, a request). The caller's own abort signal still wins when it
 * fires first.
 */
export const EGRESS_DEADLINES = Object.freeze({
  /** One OpenAI-compatible media call (transcription, speech, image generation, moderation, voice search). */
  mediaMs: 60_000,
  /** Downloading a provider-supplied image URL. */
  imageDownloadMs: 60_000,
  /** The most of a provider-supplied image we download. */
  imageDownloadBytes: 32 * 1024 * 1024,
  /** MCP server discovery (initialize + tools/list). */
  mcpDiscoveryMs: 15_000,
  /** One MCP tools/call; long enough for a slow remote tool, short of a run's tool hard timeout. */
  mcpCallMs: 5 * 60_000,
  /** One webhook or channel-reply delivery, on every path (AgentDO outbox, queue consumer, inline). */
  webhookMs: 10_000,
  /** Maximum response body size read from a custom tool webhook. */
  toolWebhookBytes: 1024 * 1024,
  /** One web_fetch tool call (across its redirect chain and body read). */
  webFetchMs: 30_000,
  /** Hard cap on bytes read by web_fetch regardless of maxChars. */
  webFetchMaxBytes: 2 * 1024 * 1024,
  /** Maximum response body size read from an external MCP server. */
  mcpResponseBytes: 4 * 1024 * 1024,
  /** One /v2/decisions request's model work. */
  decisionsMs: 2 * 60_000,
});

/** A signal that aborts after `ms`, or when `signal` aborts, whichever is first. */
export function withDeadline(ms: number, signal?: AbortSignal | null): AbortSignal {
  const timeout = AbortSignal.timeout(ms);
  return signal ? AbortSignal.any([signal, timeout]) : timeout;
}

/** A fetch that applies `withDeadline(ms, init.signal)` to every request, for clients that take a fetch. */
export function fetchWithDeadline(
  ms: number,
  base: typeof globalThis.fetch = globalThis.fetch,
  signal?: AbortSignal | null,
): typeof globalThis.fetch {
  return (input, init) =>
    base(input, { ...init, signal: withDeadline(ms, init?.signal ?? signal) });
}

export class ResponseTooLargeError extends Error {
  readonly maxBytes: number;
  constructor(maxBytes: number) {
    super(`response body exceeds ${maxBytes} bytes`);
    this.name = "ResponseTooLargeError";
    this.maxBytes = maxBytes;
  }
}

// Cancellation is best effort. Its rejection must not replace the size error.
function cancelOverflow(body: { cancel(): Promise<void> }): Promise<void> {
  return body.cancel().catch(() => undefined);
}

function declaredOverflow(response: Response, maxBytes: number): boolean {
  const length = Number(response.headers.get("content-length"));
  return Number.isFinite(length) && length > maxBytes;
}

function boundedReader(
  body: ReadableStream<Uint8Array>,
  maxBytes: number,
  overflow: () => Error = () => new ResponseTooLargeError(maxBytes),
  strict = false,
) {
  const reader = body.getReader();
  let total = 0;
  return {
    get total() { return total; },
    async read() {
      const chunk = await reader.read();
      if (chunk.done) return chunk;
      total += chunk.value.byteLength;
      if (total > maxBytes) {
        await (strict ? reader.cancel() : cancelOverflow(reader));
        throw overflow();
      }
      return chunk;
    },
    cancel: (reason?: unknown) => reader.cancel(reason),
    releaseLock: () => reader.releaseLock(),
  };
}

/** Buffers at most `maxBytes` and cancels the reader on overflow. */
export async function readBoundedBytes(
  body: ReadableStream<Uint8Array>,
  maxBytes: number,
  overflow?: () => Error,
  strict?: boolean,
): Promise<Uint8Array> {
  const reader = boundedReader(body, maxBytes, overflow, strict);
  const chunks: Uint8Array[] = [];
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      chunks.push(value);
    }
  } finally {
    reader.releaseLock();
  }
  const joined = new Uint8Array(reader.total);
  let offset = 0;
  for (const chunk of chunks) {
    joined.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return joined;
}

/** Reads a response body with an early Content-Length check. */
export async function readResponseBytesBounded(res: Response, maxBytes: number): Promise<Uint8Array> {
  if (!res.body) return new Uint8Array(0);
  if (declaredOverflow(res, maxBytes)) {
    await cancelOverflow(res.body);
    throw new ResponseTooLargeError(maxBytes);
  }
  return readBoundedBytes(res.body, maxBytes);
}

export const readResponseBytesBoundedEffect = Effect.fn("Egress.readResponseBytesBounded")(
  (response: Response, maxBytes: number) => Effect.tryPromise({
    try: (signal) => {
      if (!response.body || declaredOverflow(response, maxBytes)) return readResponseBytesBounded(response, maxBytes);
      const body = response.body.pipeThrough(new TransformStream<Uint8Array, Uint8Array>(), { signal });
      return readBoundedBytes(body, maxBytes);
    },
    catch: (error) => error instanceof ResponseTooLargeError
      ? new PayloadTooLargeError({ code: "payload_too_large", message: error.message })
      : new ProviderError({ code: "upstream_error", message: "Upstream request failed" }),
  }),
);

const NULL_BODY_STATUSES = new Set([101, 204, 205, 304]);

/**
 * Wraps a Response so reading its body (via `.text()`, `.json()`, `.arrayBuffer()`, or streaming)
 * fails with `ResponseTooLargeError` once it exceeds `maxBytes`, cancelling the upstream stream.
 * Rejects declared `Content-Length > maxBytes` immediately before returning.
 */
export function boundResponseBody(res: Response, maxBytes: number): Response {
  if (declaredOverflow(res, maxBytes)) {
    if (res.body) void cancelOverflow(res.body);
    throw new ResponseTooLargeError(maxBytes);
  }
  if (!res.body || NULL_BODY_STATUSES.has(res.status) || res.status < 200 || res.status > 599) {
    return res;
  }
  const reader = boundedReader(res.body, maxBytes);
  const stream = new ReadableStream<Uint8Array>({
    async pull(controller) {
      try {
        const { done, value } = await reader.read();
        if (done) controller.close();
        else controller.enqueue(value);
      } catch (err) {
        controller.error(err);
      }
    },
    cancel: reader.cancel,
  });
  return new Response(stream, {
    status: res.status,
    statusText: res.statusText,
    headers: res.headers,
  });
}
