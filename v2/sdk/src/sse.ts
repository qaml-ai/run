import { Cause, Deferred, Effect, Result, Schema, Stream } from "effect";
import { Sse } from "effect/encoding";
import type { AgentEvent, ByteStreamLike } from "./types.ts";

export interface SSEMessage { id?: string; event: string; data: string; }

const TERMINAL_TYPES = new Set([
  "run.completed", "run_completed", "completed",
  "run.failed", "run_failed", "failed",
  "run.cancelled", "run_cancelled", "cancelled", "run.aborted", "run_aborted", "aborted",
  "run.input_required", "run_input_required", "input_required", "done",
]);
const TERMINAL_STATUSES = new Set(["completed", "failed", "cancelled", "input_required"]);

export function normalizeAgentEvent(raw: unknown, sseId?: string, sseEvent?: string): AgentEvent {
  const numId = sseId ? Number(sseId) : 0;
  const fallbackSeq = Number.isFinite(numId) ? numId : 0;
  if (!raw || typeof raw !== "object") {
    return { seq: fallbackSeq, type: sseEvent && sseEvent !== "message" ? sseEvent : "message", data: raw };
  }
  const obj = raw as Record<string, unknown>;
  const inner = obj.type === "event" && obj.event && typeof obj.event === "object"
    ? (obj.event as Record<string, unknown>) : null;
  const rawData = inner?.data ?? obj.data;
  const dataFields = rawData && typeof rawData === "object" && !Array.isArray(rawData)
    ? (rawData as Record<string, unknown>) : null;
  const seq = typeof obj.seq === "number" ? obj.seq : typeof inner?.seq === "number" ? inner.seq : fallbackSeq;
  const runId = (obj.runId ?? inner?.runId ?? null) as string | null;
  const resolvedType = typeof inner?.type === "string"
    ? inner.type
    : typeof obj.event === "string" && (!obj.type || obj.type === "event")
      ? obj.event
      : typeof obj.type === "string" && obj.type !== "event"
        ? obj.type
        : sseEvent && sseEvent !== "message" ? sseEvent : typeof obj.type === "string" ? obj.type : "event";
  return { ...(dataFields ?? {}), ...(inner ?? {}), ...obj, seq, runId, type: resolvedType };
}

export function isTerminalAgentEvent(ev: AgentEvent): boolean {
  if (TERMINAL_TYPES.has(ev.type)) return true;
  const dataStatus = ev.data && typeof ev.data === "object" ? (ev.data as Record<string, unknown>).status : undefined;
  const st = typeof ev.status === "string" ? ev.status : typeof dataStatus === "string" ? dataStatus : undefined;
  return st !== undefined && TERMINAL_STATUSES.has(st);
}

function readBytes(stream: ByteStreamLike, signal?: AbortSignal): Stream.Stream<Uint8Array, unknown> {
  return Stream.unwrap(Effect.gen(function* () {
    const aborted = signal ? yield* Deferred.make<void>() : undefined;
    const { reader } = yield* Effect.acquireRelease(
      Effect.try({
        try: () => {
          const reader = stream.getReader();
          const cancel = async () => { try { await reader.cancel?.(); } catch {} };
          const onAbort = () => {
            if (aborted) Deferred.doneUnsafe(aborted, Effect.void);
            void cancel();
          };
          signal?.addEventListener("abort", onAbort, { once: true });
          return { reader, cancel, onAbort };
        },
        catch: (cause) => cause,
      }),
      ({ reader, cancel, onAbort }) => Effect.promise(async () => {
        signal?.removeEventListener("abort", onAbort);
        await cancel();
        try { reader.releaseLock(); } catch {}
      }),
    );
    const read = Effect.tryPromise({ try: () => reader.read(), catch: (cause) => cause }).pipe(
      Effect.flatMap(({ done, value }) => done ? Cause.done() : Effect.succeed(value ?? new Uint8Array())),
    );
    const next = aborted ? Effect.raceFirst(read, Effect.andThen(Deferred.await(aborted), Cause.done())) : read;
    return Stream.fromEffectRepeat(Effect.suspend(() => signal?.aborted ? Cause.done() : next));
  }));
}

const restoreCR = (text: string) => text.replace(/\u0001[rs]/g, (escape) => escape[1] === "r" ? "\r" : "\u0001");

export function parseSSEStream(stream: ByteStreamLike, signal?: AbortSignal): Stream.Stream<SSEMessage, unknown> {
  return Stream.suspend(() => {
    let buffer = "";
    let messages: SSEMessage[] = [];
    const parser = Sse.makeParser((message) => {
      if (message._tag === "Event") messages.push({
        id: message.id === undefined ? undefined : restoreCR(message.id),
        event: restoreCR(message.event),
        data: restoreCR(message.data),
      });
    }, { maxEventSize: Infinity });
    // TextDecoder handles the BOM. Seed the parser before forwarding the decoded text.
    parser.feed(":\n");
    // Preserve literal CR inside a line when handing off to the WHATWG parser.
    const feed = (text: string) => parser.feed(text.replace(/\r\n|[\r\u0001]/g, (char) =>
      char === "\r\n" ? "\n" : char === "\r" ? "\u0001r" : "\u0001s"));
    return Stream.decodeText(readBytes(stream, signal)).pipe(
      Stream.concat(Stream.make(null)),
      Stream.map((chunk) => {
        // Preserve LF/CRLF framing and flush an unterminated data line at EOF.
        if (chunk === null) {
          feed(buffer.startsWith("data:") ? buffer + "\n\n" : "\n");
        } else {
          buffer += chunk;
          const end = buffer.lastIndexOf("\n") + 1;
          feed(buffer.slice(0, end));
          buffer = buffer.slice(end);
        }
        const batch = messages;
        messages = [];
        return batch;
      }),
      Stream.flattenIterable,
    );
  });
}

const decodeJson = Schema.decodeResult(Schema.fromJsonString(Schema.Unknown));

export function normalizeSSEMessage({ data, id, event }: SSEMessage): AgentEvent {
  return normalizeAgentEvent(Result.getOrElse(decodeJson(data), () => data), id, event);
}

export function streamAgentEventsEffect(stream: ByteStreamLike, signal?: AbortSignal): Stream.Stream<AgentEvent, unknown> {
  return parseSSEStream(stream, signal).pipe(
    Stream.filter((msg) => msg.data !== "" && msg.data !== "[DONE]"),
    Stream.map(normalizeSSEMessage),
  );
}

export async function* parseSSE(stream: ByteStreamLike, signal?: AbortSignal): AsyncGenerator<SSEMessage, void, void> {
  yield* Stream.toAsyncIterable(parseSSEStream(stream, signal));
}

export async function* streamAgentEvents(stream: ByteStreamLike, signal?: AbortSignal): AsyncGenerator<AgentEvent, void, void> {
  yield* Stream.toAsyncIterable(streamAgentEventsEffect(stream, signal));
}
