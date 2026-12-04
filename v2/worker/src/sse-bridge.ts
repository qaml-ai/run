import * as Schema from "effect/Schema";
import type { AgentDO } from "./agent-do.ts";
import { ApiError, extractApiError, type AgentEventRecord, type RpcStub } from "./types.ts";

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

/** Keep the SSE response and heartbeat in the front Worker. Use RPC and a hibernatable socket to read the agent. */
export async function bridgeEvents(
  stub: RpcStub<AgentDO>, { after, runId, follow }: EventStreamOptions, signal: AbortSignal,
): Promise<Response> {
  const upstream = await stub.fetch("https://agent.internal/ws", { headers: { Upgrade: "websocket" } });
  if (!upstream.ok && upstream.status !== 101) return upstream;
  const socket = upstream.webSocket;
  if (upstream.status !== 101 || !socket) {
    throw new ApiError(502, "events_upgrade_failed", "Agent did not open an event WebSocket");
  }

  const { readable, writable } = new TransformStream<Uint8Array, Uint8Array>();
  const writer = writable.getWriter();
  const duringReplay = new Map<number, BufferedFrame>();
  let readIndex = 0;
  let writeIndex = 0;
  let replaying = true;
  let ended = false;
  let cursor = after;
  let queuedBytes = 0;
  let heartbeat: ReturnType<typeof setInterval> | undefined;
  const takeBuffered = () => {
    const frame = duringReplay.get(readIndex);
    if (frame) duringReplay.delete(readIndex++);
    return frame;
  };
  const finish = (error?: unknown) => {
    if (ended) return;
    ended = true;
    duringReplay.clear();
    if (heartbeat !== undefined) clearInterval(heartbeat);
    signal.removeEventListener("abort", abort);
    void (error ? writer.abort(error) : writer.close()).catch(() => {});
    try { socket.close(1000, "Stream closed"); } catch {}
  };
  const abort = () => finish();
  const encode = (event: AgentEventRecord) => encoder.encode(`id: ${event.seq}\nevent: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`);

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
        duringReplay.set(writeIndex++, { event, bytes });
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
  socket.addEventListener("close", abort);
  socket.addEventListener("error", abort);
  void writer.closed.catch(finish);
  socket.accept();

  async function drainBufferedBefore(limitSeq: number) {
    while (!ended) {
      const frame = duringReplay.get(readIndex);
      if (!frame || frame.event.seq >= limitSeq) return;
      duringReplay.delete(readIndex++);
      const { event: bufferedEvent, bytes } = frame;
      const emit = bufferedEvent.seq > cursor;
      if (emit) {
        cursor = bufferedEvent.seq;
        await writer.write(bytes);
      }
      queuedBytes -= bytes.byteLength;
      if (emit && runId && terminalEvents.has(bufferedEvent.type)) {
        finish();
        return;
      }
    }
  }

  async function replay() {
    await writer.write(encoder.encode(": connected\n\n"));
    const run = runId ? await stub.getRun(runId).catch((error: unknown) => {
      if (extractApiError(error)?.status === 404) return null;
      throw error;
    }) : null;
    const replayOnly = runId
      ? run !== null && run.status !== "running" && run.status !== "queued"
      : !follow && (await stub.getState()).activeRunId === null;
    // Subscribe first, then read through a stable high-water mark. The socket may also
    // have sent some of these records, so discard those copies when draining its buffer.
    const { nextAfter: head } = await stub.getEvents({ after: "latest", runId });
    replayPages: while (!ended && cursor < head) {
      const { events } = await stub.getEvents({ after: cursor, runId });
      // Keep the cursor at the last emitted event so buffered live events below the head can still be sent.
      if (events.length === 0) break;
      const previous = cursor;
      for (const event of events) {
        if (event.seq > head) break replayPages;
        // Drain any buffered live events that fill an interior replay gap before advancing cursor.
        await drainBufferedBefore(event.seq);
        if (ended) break replayPages;
        if (event.seq > cursor) {
          await writer.write(encode(event));
          cursor = event.seq;
        }
      }
      if (cursor === previous) throw new Error("Agent event replay did not advance");
    }
    if (ended) return;
    if (replayOnly) return finish();
    replaying = false;
    for (let frame = takeBuffered(); frame; frame = takeBuffered()) {
      const { event, bytes } = frame;
      queuedBytes -= bytes.byteLength;
      writeLive(event, bytes);
    }
  }

  if (!ended) {
    heartbeat = setInterval(() => {
      if (queuedBytes === 0 && writer.desiredSize !== null && writer.desiredSize >= 0) {
        void writer.write(encoder.encode(": heartbeat\n\n")).catch(finish);
      }
    }, 10_000);
    signal.addEventListener("abort", abort, { once: true });
    if (signal.aborted) abort();
    else void replay().catch(finish);
  }
  return new Response(readable, {
    headers: {
      "Content-Type": "text/event-stream; charset=utf-8",
      "Cache-Control": "no-cache, no-transform",
      "X-Accel-Buffering": "no",
    },
  });
}
