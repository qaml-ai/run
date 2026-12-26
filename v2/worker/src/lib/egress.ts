import { readStreamBounded, StreamTooLargeError } from "./reliable.ts";
import { MAX_SLOT_RENEW_TTL_MS, SLOT_RENEW_INTERVAL_MS } from "./limits.ts";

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
  /** Default for one MCP tools/call without a longer command or tool deadline. */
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

// V2-L103. The argument times the command alone. Allow 10 min for project I/O, 1 min
// for validation, 15 s for server grace and 45 s for setup and delivery.
const MCP_CALL_OVERHEAD_MS = 12 * 60_000;
const MCP_MAX_CALL_MS = MAX_SLOT_RENEW_TTL_MS - SLOT_RENEW_INTERVAL_MS;
const MCP_MAX_COMMAND_MS = MCP_MAX_CALL_MS - MCP_CALL_OVERHEAD_MS;

/** A signed tool's declaration covers the whole call. Neither opt-in shortens the default. */
export function mcpCallTimeoutMs(args: unknown, declaredMs?: number): number {
  const requested = args && typeof args === "object" && "timeoutMs" in args ? args.timeoutMs : undefined;
  const commandMs = typeof requested === "number" && Number.isFinite(requested) ? Math.ceil(requested) : 0;
  const toolMs = declaredMs !== undefined && Number.isFinite(declaredMs) ? Math.ceil(declaredMs) : 0;
  if (commandMs > MCP_MAX_COMMAND_MS) {
    throw new RangeError(`MCP timeoutMs exceeds ${MCP_MAX_COMMAND_MS} ms. The command and I/O must fit in one concurrency lease.`);
  }
  if (toolMs > MCP_MAX_CALL_MS) {
    throw new RangeError(`MCP agent-runtime/timeoutMs exceeds the ${MCP_MAX_CALL_MS} ms call budget for one concurrency lease.`);
  }
  const baseMs = EGRESS_DEADLINES.mcpCallMs;
  return Math.max(toolMs, commandMs > baseMs ? commandMs + MCP_CALL_OVERHEAD_MS : baseMs);
}

/** A signal that aborts after `ms`, or when `signal` aborts, whichever is first. */
export function withDeadline(ms: number, signal?: AbortSignal | null): AbortSignal {
  const timeout = AbortSignal.timeout(ms);
  return signal ? AbortSignal.any([signal, timeout]) : timeout;
}

export class ResponseTooLargeError extends Error {
  readonly maxBytes: number;
  constructor(maxBytes: number, message = `response body exceeds ${maxBytes} bytes`) {
    super(message);
    this.name = "ResponseTooLargeError";
    this.maxBytes = maxBytes;
  }
}

/**
 * Reads a response body, failing once it passes `maxBytes` instead of buffering it whole. The body
 * is cancelled on overflow so the connection is released. With a sink the returned array is empty.
 */
export async function readResponseBytesBounded(
  res: Response, maxBytes: number, signal?: AbortSignal, sink?: (chunk: Uint8Array) => void,
): Promise<Uint8Array> {
  try {
    return await readStreamBounded(res.body, res.headers.get("content-length"), maxBytes, signal, sink);
  } catch (err) {
    if (err instanceof StreamTooLargeError) throw new ResponseTooLargeError(maxBytes);
    throw err;
  }
}

const NULL_BODY_STATUSES = new Set([101, 204, 205, 304]);

/**
 * Wraps a Response so reading its body (via `.text()`, `.json()`, `.arrayBuffer()`, or streaming)
 * fails with `ResponseTooLargeError` once it exceeds `maxBytes`, cancelling the upstream stream.
 * Rejects declared `Content-Length > maxBytes` immediately before returning.
 */
export function boundResponseBody(res: Response, maxBytes: number, token?: string, overflowMessage?: (limit: number) => string): Response {
  const declared = Number(res.headers.get("content-length"));
  if (Number.isFinite(declared) && declared > maxBytes) {
    void res.body?.cancel().catch(() => {});
    throw new ResponseTooLargeError(maxBytes, overflowMessage?.(maxBytes));
  }
  if (!res.body || NULL_BODY_STATUSES.has(res.status) || res.status < 200 || res.status > 599) {
    return res;
  }
  const reader = res.body.getReader();
  const decoder = token ? new TextDecoder() : undefined;
  let tail = "";
  let total = 0;
  const stream = new ReadableStream<Uint8Array>({
    async pull(controller) {
      try {
        const { done, value } = await reader.read();
        if (done) {
          controller.close();
          return;
        }
        total += value.byteLength;
        if (total > maxBytes) {
          await reader.cancel().catch(() => {});
          controller.error(new ResponseTooLargeError(maxBytes, overflowMessage?.(maxBytes)));
          return;
        }
        // Reject a reflected bearer before an MCP client parses tool schemas, results or error text.
        // Keep enough overlap to detect an echo split across stream chunks, including SSE.
        if (token && decoder) {
          const text = tail + decoder.decode(value, { stream: true });
          if (text.includes(token)) {
            await reader.cancel().catch(() => {});
            throw new Error("MCP server reflected a credential");
          }
          tail = text.slice(1 - token.length);
        }
        controller.enqueue(value);
      } catch (err) {
        controller.error(err);
      }
    },
    cancel(reason?: unknown) {
      return reader.cancel(reason);
    },
  });
  return new Response(stream, {
    status: res.status,
    statusText: res.statusText,
    headers: res.headers,
  });
}
