/**
 * The session event stream (`GET /agents/sessions/{id}/events`, and `POST /agents/sessions` with `stream: true`).
 *
 * OpenAI's stream has no replay: it starts with what happens after it opens. Here it listens to the camelRun agent's
 * live events over the AgentDO's event WebSocket (text deltas arrive there) and, on every lifecycle event and every
 * two seconds, re-reads runs, pending inputs and new history to emit what changed:
 *
 *   run seen              → agent.session.turn.created (+ turn.in_progress), agent.session.in_progress
 *   text_delta            → turn.item.added (message in progress), content_part.added, output_text.delta
 *   history message       → turn.item.added / turn.item.done (output_text.done and content_part.done first)
 *   client tool parked    → turn.item.added (function_call) once its call can be answered, then
 *                           agent.session.requires_action
 *   run ended             → turn.completed | turn.failed | turn.cancelled, then agent.session.idle
 *                           (or agent.session.budget_reached)
 *
 * A function_call item is only announced once its pending input exists, so a tool result posted the moment the SDK
 * sees the call is never "Unknown pending tool call".
 */
import { randomId } from "../../crypto.ts";
import type { RunRecord } from "../../types.ts";
import { isTerminalTurn, ItemBuilder, turnFromRun, type BuiltItem, type HistoryMessage, type Json, type PendingInput } from "./mapping.ts";

const encoder = new TextEncoder();

export interface StreamState {
  runs: RunRecord[];
  pending: PendingInput[];
  activeRunId: string | null;
}

export interface StreamDeps {
  sessionId: string;
  facadeAgentId: string;
  /** The session's item builder (`ItemBuilder` with its tool names and delegation), folding runs with `turnOf`. */
  newBuilder(turnOf: (runId: string) => string): ItemBuilder;
  /** Opens the AgentDO event WebSocket (null when it cannot). */
  connect(): Promise<WebSocket | null>;
  readState(): Promise<StreamState>;
  /** Steering runs folded into a turn, older than the recent-run window (`SessionDoc.steered`). */
  steered?: Record<string, string>;
  readHistory(opts: { after?: number; before?: number; limit: number }): Promise<{ messages: HistoryMessage[] }>;
  /** The session as of `state`. Pure: no reads or writes, so a status event never waits on bookkeeping. */
  renderSession(state: StreamState): Json;
  /** Bookkeeping for `state` (recording ended turns' costs), run after the events it concerns are written. */
  settle(state: StreamState): Promise<void>;
}

export interface StreamOptions {
  signal: AbortSignal;
  /** Events written before anything else (e.g. `agent.session.created`). */
  prelude?: (state: StreamState) => Promise<Json[]>;
  /** Runs after the baseline is taken (e.g. starts the first turn), so the stream sees all of it. */
  start?: () => Promise<void>;
  /** End the stream (with `data: [DONE]`) once the session is idle again after a turn. */
  endWhenIdle: boolean;
  maxMs: number;
  /**
   * The state the stream starts from, when the caller knows it without reading (a session created by this request:
   * no runs, no history). Everything after it is new, so nothing is read before the response goes out.
   */
  baseline?: StreamState;
  /** Extra response headers (`Server-Timing`). */
  headers?: Record<string, string>;
}

function sessionStatusOf(session: Json): string {
  return String(session.status ?? "idle");
}

export async function sessionEventStream(deps: StreamDeps, opts: StreamOptions): Promise<Response> {
  const { readable, writable } = new TransformStream<Uint8Array, Uint8Array>();
  const writer = writable.getWriter();
  let ended = false;

  // A steer (or batched message) is a run that joined another run's turn: its items belong to that turn, and it
  // never gets turn events of its own.
  const aliases = new Map(Object.entries(deps.steered ?? {}));
  const learn = (state: StreamState) => {
    for (const r of state.runs) if (r.batchedInto) aliases.set(r.id, r.batchedInto);
  };
  const builder = deps.newBuilder((id) => aliases.get(id) ?? id);
  const turnStatus = new Map<string, string>();
  const announcedCalls = new Set<string>();
  const heldCalls = new Map<string, BuiltItem>();
  let cursor = 0;
  let lastSessionStatus = "idle";
  let sawTurn = false;
  const open = new Map<string, { id: string; index: number; text: string }>();

  // ---- Baseline: nothing that already happened is replayed. ----
  const known = opts.baseline;
  const baseline = known ?? await deps.readState();
  learn(baseline);
  if (!known) {
    for (const r of baseline.runs) if (!aliases.has(r.id)) turnStatus.set(r.id, r.status);
    for (const p of baseline.pending) announcedCalls.add(p.toolCallId);
    const tail = await deps.readHistory({ before: Number.MAX_SAFE_INTEGER, limit: 200 });
    for (const m of tail.messages) {
      builder.add(m);
      cursor = Math.max(cursor, m.seq);
    }
    for (const b of builder.items) if (b.item.type === "function_call") announcedCalls.add(String(b.item.call_id));
  }
  lastSessionStatus = sessionStatusOf(deps.renderSession(baseline));
  if (!known) await deps.settle(baseline);

  const write = (ev: Json) => {
    if (ended) return;
    const body = { event_id: randomId("event", 10), ...ev };
    void writer.write(encoder.encode(`event: ${String(ev.type)}\ndata: ${JSON.stringify(body)}\n\n`)).catch(() => finish());
  };

  let socket: WebSocket | null = null;
  let poll: ReturnType<typeof setInterval> | undefined;
  let heartbeat: ReturnType<typeof setInterval> | undefined;
  let deadline: ReturnType<typeof setTimeout> | undefined;
  const finish = (done = false) => {
    if (ended) return;
    if (done) void writer.write(encoder.encode("data: [DONE]\n\n")).catch(() => {});
    ended = true;
    clearInterval(poll);
    clearInterval(heartbeat);
    clearTimeout(deadline);
    opts.signal.removeEventListener("abort", onAbort);
    try {
      socket?.close(1000, "stream closed");
    } catch {
      // already closed
    }
    void writer.close().catch(() => {});
  };
  const onAbort = () => finish();
  opts.signal.addEventListener("abort", onAbort);

  // Every read and write goes through one queue, so events keep their order.
  let queue: Promise<void> = Promise.resolve();
  const enqueue = (work: () => Promise<void>) => {
    queue = queue.then(() => (ended ? undefined : work())).catch((err) => {
      console.warn({ message: "openai compat stream step failed", error: err instanceof Error ? err.message : String(err) });
    });
  };

  const itemDone = (b: BuiltItem) => {
    const item = b.item;
    if (item.type === "message" && item.role === "assistant") {
      const live = open.get(b.turnId);
      const text = String(((item.content as Json[])[0] ?? {}).text ?? "");
      if (live) {
        open.delete(b.turnId);
        const common = { session_id: deps.sessionId, turn_id: b.turnId, item_id: item.id, output_index: b.outputIndex, content_index: 0 };
        write({ type: "agent.session.turn.output_text.done", ...common, text });
        write({ type: "agent.session.turn.content_part.done", ...common, part: { type: "output_text", text } });
      } else {
        write({ type: "agent.session.turn.item.added", session_id: deps.sessionId, turn_id: b.turnId, output_index: b.outputIndex, item: { ...item, status: "in_progress" } });
      }
      write({ type: "agent.session.turn.item.done", session_id: deps.sessionId, turn_id: b.turnId, output_index: b.outputIndex, item });
      return;
    }
    write({ type: "agent.session.turn.item.done", session_id: deps.sessionId, turn_id: b.turnId, output_index: b.outputIndex, item });
  };

  const itemAdded = (b: BuiltItem) => {
    write({ type: "agent.session.turn.item.added", session_id: deps.sessionId, turn_id: b.turnId, output_index: b.outputIndex, item: b.item });
  };

  const delta = (runId: string, text: string) => {
    if (!text) return;
    let live = open.get(runId);
    const common = (l: { id: string; index: number }) => ({ session_id: deps.sessionId, turn_id: runId, item_id: l.id, output_index: l.index, content_index: 0 });
    if (!live) {
      const at = builder.nextId(runId);
      live = { ...at, text: "" };
      open.set(runId, live);
      write({
        type: "agent.session.turn.item.added",
        session_id: deps.sessionId,
        turn_id: runId,
        output_index: at.index,
        item: { id: at.id, type: "message", role: "assistant", content: [], phase: null, status: "in_progress", turn_id: runId },
      });
      write({ type: "agent.session.turn.content_part.added", ...common(live), part: { type: "output_text", text: "" } });
    }
    live.text += text;
    write({ type: "agent.session.turn.output_text.delta", ...common(live), delta: text });
  };

  const resync = async () => {
    const state = await deps.readState();
    learn(state);
    const runsById = new Map(state.runs.map((r) => [r.id, r]));
    // New turns first.
    for (const r of state.runs) {
      if (!turnStatus.has(r.id) && !aliases.has(r.id)) {
        turnStatus.set(r.id, "new");
        sawTurn = true;
        const turn = turnFromRun(r, deps.sessionId, deps.facadeAgentId);
        write({ type: "agent.session.turn.created", session_id: deps.sessionId, turn_id: r.id, turn: { ...turn, status: "queued" } });
        // A turn first seen past `queued` (it started, or even ended, before this read) went through in_progress, as
        // every OpenAI turn does: say so now, before its items.
        if (r.status !== "queued") {
          turnStatus.set(r.id, "running");
          write({ type: "agent.session.turn.in_progress", session_id: deps.sessionId, turn_id: r.id, turn: { ...turn, status: "in_progress" } });
        }
      }
    }
    // New history.
    for (let page = 0; page < 20; page++) {
      const h = await deps.readHistory({ after: cursor, limit: 200 });
      for (const m of h.messages) {
        cursor = Math.max(cursor, m.seq);
        const { added, updated } = builder.add(m);
        for (const b of added) {
          if (b.item.type === "function_call") {
            heldCalls.set(String(b.item.call_id), b);
          } else if (b.item.role === "assistant" || b.item.role === "user" || b.item.type === "function_call_output" || b.item.type === "agent_message") {
            if (b.item.role !== "assistant") itemAdded(b);
            itemDone(b);
          } else {
            itemAdded(b);
          }
        }
        for (const b of updated) {
          if (b.item.type === "function_call") {
            heldCalls.delete(String(b.item.call_id));
            if (!announcedCalls.has(String(b.item.call_id))) {
              announcedCalls.add(String(b.item.call_id));
              itemAdded({ ...b, item: { ...b.item, status: "in_progress" } });
            }
          }
          itemDone(b);
        }
      }
      if (h.messages.length < 200) break;
    }
    // Function calls the client can answer now.
    let newActions = false;
    for (const p of state.pending) {
      if (announcedCalls.has(p.toolCallId) || p.prompt.clientTool !== true) continue;
      announcedCalls.add(p.toolCallId);
      newActions = true;
      const held = heldCalls.get(p.toolCallId);
      heldCalls.delete(p.toolCallId);
      const at = held ?? null;
      write({
        type: "agent.session.turn.item.added",
        session_id: deps.sessionId,
        turn_id: p.runId,
        output_index: at?.outputIndex ?? null,
        item: at?.item ?? { id: `item_call_${p.toolCallId}`, type: "function_call", call_id: p.toolCallId, name: p.prompt.tool, arguments: p.prompt.args ?? {}, status: "in_progress", turn_id: p.runId },
      });
    }
    // Turn status changes.
    let endedTurn = false;
    for (const [runId, prev] of turnStatus) {
      const r = runsById.get(runId);
      if (!r || r.status === prev) continue;
      turnStatus.set(runId, r.status);
      const turn = turnFromRun(r, deps.sessionId, deps.facadeAgentId);
      if (r.status === "running" && prev !== "input_required") {
        write({ type: "agent.session.turn.in_progress", session_id: deps.sessionId, turn_id: runId, turn });
      } else if (isTerminalTurn(String(turn.status))) {
        const live = open.get(runId);
        if (live) {
          open.delete(runId);
          const common = { session_id: deps.sessionId, turn_id: runId, item_id: live.id, output_index: live.index, content_index: 0 };
          write({ type: "agent.session.turn.output_text.done", ...common, text: live.text });
          write({ type: "agent.session.turn.content_part.done", ...common, part: { type: "output_text", text: live.text } });
          write({
            type: "agent.session.turn.item.done",
            session_id: deps.sessionId,
            turn_id: runId,
            output_index: live.index,
            item: { id: live.id, type: "message", role: "assistant", content: [{ type: "output_text", text: live.text }], phase: "final_answer", status: r.status === "completed" ? "completed" : "incomplete", turn_id: runId },
          });
        }
        write({ type: `agent.session.turn.${String(turn.status)}`, session_id: deps.sessionId, turn_id: runId, turn, usage: turn.usage });
        endedTurn = true;
      }
    }
    // Session status changes. The status goes out as soon as it is known; bookkeeping follows it.
    const session = deps.renderSession(state);
    const status = sessionStatusOf(session);
    let done = false;
    if (status !== lastSessionStatus || (status === "requires_action" && newActions) || (endedTurn && status !== "in_progress")) {
      lastSessionStatus = status;
      const type =
        status === "idle"
          ? "agent.session.idle"
          : status === "in_progress"
            ? "agent.session.in_progress"
            : status === "requires_action"
              ? "agent.session.requires_action"
              : status === "budget_reached"
                ? "agent.session.budget_reached"
                : "agent.session.failed";
      write({ type, session });
      done = opts.endWhenIdle && sawTurn && (status === "idle" || status === "budget_reached" || status === "failed");
    }
    await deps.settle(state);
    if (done) finish(true);
  };

  // ---- Live events ----
  const attach = async () => {
    const ws = await deps.connect().catch(() => null);
    if (!ws || ended) return;
    socket = ws;
    ws.addEventListener("message", ({ data }) => {
      let frame: { type?: string; runId?: string | null; event?: { type?: string; data?: Json } };
      try {
        frame = JSON.parse(String(data));
      } catch {
        return;
      }
      if (frame.type !== "event" || !frame.event?.type) return;
      if (frame.event.type === "text_delta") {
        const runId = frame.runId;
        const text = String(frame.event.data?.delta ?? "");
        if (runId) enqueue(async () => delta(runId, text));
        return;
      }
      enqueue(resync);
      // A run's row can settle just after its lifecycle event goes out: look again shortly after.
      if (/^(run_|input_)/.test(frame.event.type)) {
        for (const ms of [50, 250]) setTimeout(() => enqueue(resync), ms);
      }
    });
    ws.addEventListener("close", () => {
      if (socket === ws) socket = null;
    });
    ws.accept();
  };

  // The baseline is in place: write the prelude, then (after the response is out) start the work and follow. The
  // socket opens before `start`, so the stream sees all of the turn it starts.
  const prelude = opts.prelude ? await opts.prelude(baseline) : [];
  for (const ev of prelude) write(ev);
  // A client that opens `GET …/events` and then posts its input (the SDK's `sessions.stream`) needs the socket open
  // when the response arrives. A known baseline (a session this request created, its turn already started) does not
  // wait for it.
  if (!known) await attach();
  const follow = async () => {
    if (known) {
      // The turn may already run: read it at once, alongside the socket.
      enqueue(resync);
      await attach();
    }
    if (opts.start) {
      try {
        await opts.start();
      } catch (err) {
        const e = err as { message?: string; code?: string | null; type?: string; param?: string | null };
        write({
          type: "error",
          session_id: deps.sessionId,
          error: { code: e.code ?? null, message: e.message ?? "The turn could not start.", param: e.param ?? null, type: e.type ?? "invalid_request_error" },
        });
        finish(true);
      }
    }
    enqueue(resync);
    if (ended) return;
    poll = setInterval(() => enqueue(resync), 2_000);
    heartbeat = setInterval(() => {
      if (!ended) void writer.write(encoder.encode(": keep-alive\n\n")).catch(() => finish());
    }, 15_000);
    deadline = setTimeout(() => finish(), opts.maxMs);
  };
  void follow().catch((err) => {
    console.warn({ message: "openai compat stream start failed", error: err instanceof Error ? err.message : String(err) });
    finish(true);
  });

  return new Response(readable, {
    status: 200,
    headers: {
      "Content-Type": "text/event-stream; charset=utf-8",
      "Cache-Control": "no-cache, no-transform",
      "X-Accel-Buffering": "no",
      ...(opts.headers ?? {}),
    },
  });
}
