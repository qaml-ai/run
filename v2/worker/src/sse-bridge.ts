import * as Cause from "effect/Cause";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Option from "effect/Option";
import * as Queue from "effect/Queue";
import * as Schedule from "effect/Schedule";
import * as Schema from "effect/Schema";
import * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";
import type { AgentDO } from "./agent-do.ts";
import { ProviderError, toApiError } from "./effect/errors.ts";
import { extractApiError, type AgentEventRecord, type RpcStub } from "./types.ts";

/** One event frame's byte budget (the size the v1 client protocol allowed); a subscriber may lag by two. */
const FRAME_BYTES = 1_100_000;

const encoder = new TextEncoder();
const terminalEvents = new Set(["run_completed", "run_failed", "run_cancelled", "input_required"]);
const decodeFrame = Schema.decodeUnknownSync(Schema.fromJsonString(Schema.Unknown));

interface EventStreamOptions {
  after: number;
  runId: string | null;
  follow: boolean;
}

interface BufferedFrame {
  event: AgentEventRecord;
  bytes: Uint8Array;
}

const bridgeEventsEffect = Effect.fn("AgentEvents.bridge")(function*(
  stub: RpcStub<AgentDO>, { after, runId, follow }: EventStreamOptions, signal: AbortSignal,
): Effect.fn.Return<Response, ProviderError> {
  const upstream = yield* Effect.promise(() => stub.fetch("https://agent.internal/ws", { headers: { Upgrade: "websocket" } }));
  if (!upstream.ok && upstream.status !== 101) return upstream;
  const socket = upstream.webSocket;
  if (upstream.status !== 101 || !socket) {
    return yield* new ProviderError({ code: "events_upgrade_failed", message: "Agent did not open an event WebSocket" });
  }

  const { readable, writable } = new TransformStream<Uint8Array, Uint8Array>();
  const writer = writable.getWriter();
  const scope = yield* Scope.make();
  const duringReplay = yield* Queue.unbounded<BufferedFrame>();
  let bufferHead: BufferedFrame | undefined;
  let replaying = true;
  let ended = false;
  let cursor = after;
  let queuedBytes = 0;
  const takeBuffered = () => {
    if (bufferHead) {
      const frame = bufferHead;
      bufferHead = undefined;
      return frame;
    }
    const frame = Queue.takeUnsafe(duringReplay);
    return frame && Exit.isSuccess(frame) ? frame.value : undefined;
  };
  const finish = (error?: unknown) => {
    if (ended) return;
    ended = true;
    bufferHead = undefined;
    Queue.shutdownUnsafe(duringReplay);
    void Effect.runPromise(Scope.close(scope, error ? Exit.fail(error) : Exit.succeed(undefined)));
  };
  const abort = () => finish();
  const encode = (event: AgentEventRecord) => encoder.encode(`id: ${event.seq}\nevent: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`);
  yield* Scope.addFinalizerExit(scope, (exit) => Effect.sync(() => {
    signal.removeEventListener("abort", abort);
    void (Exit.isFailure(exit) ? writer.abort(Cause.squash(exit.cause)) : writer.close()).catch(() => {});
    try { socket.close(1000, "Stream closed"); } catch {}
  }));

  function writeLive(event: AgentEventRecord, bytes: Uint8Array) {
    if (ended) return;
    if (event.seq > cursor) {
      cursor = event.seq;
      queuedBytes += bytes.byteLength;
      void writer.write(bytes).then(() => { queuedBytes -= bytes.byteLength; }, finish);
    }
    if (runId && terminalEvents.has(event.type)) finish();
  }

  socket.addEventListener("message", ({ data }) => {
    if (ended) return;
    try {
      const frame = decodeFrame(String(data)) as {
        type: string; runId: string | null; seq: number; event: Omit<AgentEventRecord, "runId" | "seq">;
      };
      if (frame.type !== "event" || (runId && frame.runId !== runId)) return;
      const event = { seq: frame.seq, runId: frame.runId, ...frame.event };
      const bytes = encode(event);
      // Match the pilot bridge's backlog budget and allow a single larger event while the writer is ready.
      if (queuedBytes && queuedBytes + bytes.byteLength > 2 * FRAME_BYTES) {
        finish(new Error("Event subscriber is too slow"));
        return;
      }
      if (replaying) {
        Queue.offerUnsafe(duringReplay, { event, bytes });
        queuedBytes += bytes.byteLength;
      } else {
        writeLive(event, bytes);
      }
    } catch (error) {
      finish(error);
    }
  });
  // Close the SSE stream cleanly when the DO WebSocket disconnects (hibernation, deploy, eviction, or idle close)
  // so SSE clients reconnect from Last-Event-ID without recording an unhandled Worker exception.
  socket.addEventListener("close", () => finish());
  socket.addEventListener("error", () => finish());
  void writer.closed.catch(finish);
  socket.accept();

  async function drainBufferedBefore(limitSeq: number) {
    while (!ended) {
      const frame = takeBuffered();
      if (!frame) return;
      if (frame.event.seq >= limitSeq) {
        bufferHead = frame;
        return;
      }
      const { event: bufferedEvent, bytes } = frame;
      if (bufferedEvent.seq > cursor) {
        cursor = bufferedEvent.seq;
        await writer.write(bytes);
        queuedBytes -= bytes.byteLength;
        if (runId && terminalEvents.has(bufferedEvent.type)) {
          finish();
          return;
        }
      } else {
        queuedBytes -= bytes.byteLength;
      }
    }
  }

  const replay = Effect.fn("AgentEvents.replay")(function*() {
    yield* Effect.promise(() => writer.write(encoder.encode(": connected\n\n")));
    const run = runId ? yield* Effect.promise(() => stub.getRun(runId).catch((error: unknown) => {
      if (extractApiError(error)?.status === 404) return null;
      throw error;
    })) : null;
    const replayOnly = runId
      ? run !== null && run.status !== "running" && run.status !== "queued"
      : !follow && (yield* Effect.promise(() => stub.getState())).activeRunId === null;
    // Subscribe first, then read through a stable high-water mark. The socket may also
    // have sent some of these records, so discard those copies when draining its buffer.
    const { nextAfter: head } = yield* Effect.promise(() => stub.getEvents({ after: "latest", runId }));
    const pages = Stream.paginate(undefined, () => Effect.gen(function*() {
      if (ended || cursor >= head) return [[], Option.none()] as const;
      const { events } = yield* Effect.promise(() => stub.getEvents({ after: cursor, runId }));
      return [[events], Option.some(undefined)] as const;
    }));
    yield* Stream.runForEachWhile(pages, (events) => Effect.promise(async () => {
      if (events.length === 0 || events[0]!.seq > head) {
        // Keep cursor at the last actually emitted seq (do not jump to `head`) so any
        // events with seq <= head already buffered in `duringReplay` are still emitted.
        return false;
      }
      const previous = cursor;
      let passedHead = false;
      for (const event of events) {
        if (event.seq > head) {
          passedHead = true;
          break;
        }
        // Drain any buffered live events that fill an interior replay gap before advancing cursor.
        await drainBufferedBefore(event.seq);
        if (ended) break;
        if (event.seq > cursor) {
          await writer.write(encode(event));
          cursor = event.seq;
        }
      }
      if (passedHead || ended) {
        return false;
      }
      if (cursor === previous) throw new Error("Agent event replay did not advance");
      return true;
    }));
    if (ended) return;
    if (replayOnly) return finish();
    replaying = false;
    for (let frame = takeBuffered(); frame; frame = takeBuffered()) {
      const { event, bytes } = frame;
      queuedBytes -= bytes.byteLength;
      writeLive(event, bytes);
    }
    Queue.shutdownUnsafe(duringReplay);
  });

  const heartbeat = Effect.sync(() => {
    if (queuedBytes === 0 && writer.desiredSize !== null && writer.desiredSize >= 0) {
      void writer.write(encoder.encode(": heartbeat\n\n")).catch(finish);
    }
  });
  yield* Effect.sleep(10_000).pipe(
    Effect.andThen(Effect.repeat(heartbeat, Schedule.spaced(10_000))),
    Effect.forkIn(scope, { startImmediately: true }),
  );
  signal.addEventListener("abort", abort, { once: true });
  if (signal.aborted) abort();
  else void Effect.runPromise(replay()).catch(finish);
  return new Response(readable, {
    headers: {
      "Content-Type": "text/event-stream; charset=utf-8",
      "Cache-Control": "no-cache, no-transform",
      "X-Accel-Buffering": "no",
    },
  });
});

/** Keep the SSE response and heartbeat in the front Worker. Use RPC and a hibernatable socket to read the agent. */
export function bridgeEvents(...args: Parameters<typeof bridgeEventsEffect>): Promise<Response> {
  return Effect.runPromise(bridgeEventsEffect(...args).pipe(Effect.mapError(toApiError)));
}
