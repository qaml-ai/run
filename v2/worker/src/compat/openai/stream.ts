/**
 * The session event stream (`GET /agents/sessions/{id}/events`, and `POST /agents/sessions` with `stream: true`).
 *
 * OpenAI's stream has no replay: it starts with what happens after it opens. Here it listens to the camelRun agent's
 * live events over the AgentDO's event WebSocket (text deltas arrive there) and, on every lifecycle event and every
 * two seconds, re-reads runs, pending inputs and new history to emit what changed:
 *
 *   run seen              → agent.session.turn.created (+ turn.in_progress), agent.session.in_progress
 *   text_delta            → turn.item.added (message in progress), content_part.added, output_text.delta
 *   text_reset            → rewind the preview, resume at the first unseen character or replace at output_text.done
 *   history message       → turn.item.added / turn.item.done; an assistant message also streams the text its
 *                           deltas have not brought yet (all of it when none arrived) as one output_text.delta, then
 *                           output_text.done and content_part.done
 *   client tool parked    → turn.item.added (function_call) once its call can be answered, then
 *                           agent.session.requires_action
 *   run ended             → turn.completed | turn.failed | turn.cancelled, then agent.session.idle
 *                           (or agent.session.budget_reached)
 *   child delegated to    → agent.session.subagent.created, then the subagent's own turn, item, content part and
 *                           text events (turns with `subagent_id`), read from the child agent and its event
 *                           WebSocket the same way
 *
 * Within one re-read, the session agent's new history and its subagents' events go out in time order, so a
 * create_subagent_call comes before its subagent.created, and the subagent's turn ends before the agent_message that
 * carries its answer.
 *
 * A function_call item is only announced once its pending input exists, so a tool result posted the moment the SDK
 * sees the call is never "Unknown pending tool call".
 */
import { randomId } from "../../crypto.ts";
import type { RunRecord } from "../../types.ts";
import { openCodemodeSeq } from "../codemode-history.ts";
import { MessagePreview, textUpdate, type TextUpdate } from "../message-preview.ts";
import {
  isTerminalTurn,
  ItemBuilder,
  turnFromRun,
  type BuiltItem,
  type ChildAgentRow,
  type HistoryMessage,
  type Json,
  type PendingInput,
} from "./mapping.ts";

const encoder = new TextEncoder();

/**
 * Whether an item is an output item (`AgentOutputItem` in the SDK: the assistant's messages, reasoning and calls), the
 * only kind `agent.session.turn.item.done` carries. Input items (`AgentSessionItem` only) are the user's messages, tool
 * results (`function_call_output`), messages from another agent (`agent_message`) and approval results.
 */
export function isOutputItem(item: Json): boolean {
  if (item.type === "message") return item.role === "assistant";
  return item.type !== "function_call_output" && item.type !== "agent_message" && item.type !== "computer_use_approval_request_result";
}

export interface StreamState {
  runs: RunRecord[];
  pending: PendingInput[];
  activeRunId: string | null;
}

/** One child agent the session agent delegated to, as the stream reads it. */
export interface StreamChild {
  /** Opens the child agent's event WebSocket (null when it cannot). */
  connect(): Promise<WebSocket | null>;
  readRuns(): Promise<RunRecord[]>;
  readHistory(opts: { after?: number; before?: number; limit: number }): Promise<{ messages: HistoryMessage[] }>;
}

/** The session agent's subagents (its `children` table). Absent when the session does not delegate. */
export interface StreamSubagents {
  list(): Promise<ChildAgentRow[]>;
  open(row: ChildAgentRow): StreamChild;
  /** The `agent.session.subagent` of `row`, given its first task (`renderSubagent`). */
  render(row: ChildAgentRow, first: { text: string; at: number }): Json;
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
  /** Final snapshot if the idle session expired since the stream opened. */
  expiredSession?(state: StreamState): Promise<Json | null>;
  /** Bookkeeping for `state` (recording ended turns' costs), run after the events it concerns are written. */
  settle(state: StreamState): Promise<void>;
  /** The session agent's delegated children, streamed as subagents. */
  subagents?: StreamSubagents;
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

/** The assistant message a turn is streaming (its text deltas so far), per turn. */
type Live = Map<string, { id: string; index: number; preview: MessagePreview }>;

/** One write, placed at `at` (ms) among the others of the same re-read. */
interface Step {
  at: number;
  run: () => void;
}

/** Merges per-agent step lists by time; each list keeps its own order, and an earlier list wins a tie. */
function mergeSteps(lists: Step[][]): Step[] {
  const heads = lists.map(() => 0);
  const out: Step[] = [];
  for (;;) {
    let best = -1;
    for (let i = 0; i < lists.length; i++) {
      const step = lists[i]![heads[i]!];
      if (step && (best < 0 || step.at < lists[best]![heads[best]!]!.at)) best = i;
    }
    if (best < 0) return out;
    out.push(lists[best]![heads[best]!]!);
    heads[best]!++;
  }
}

type Frame = { type?: string; runId?: string | null; event?: { type?: string; data?: Json } };

/** An AgentDO event WebSocket frame carrying an agent event, or null. */
function parseFrame(data: unknown): Frame | null {
  let frame: Frame;
  try {
    frame = JSON.parse(String(data)) as Frame;
  } catch {
    return null;
  }
  return frame.type === "event" && frame.event?.type ? frame : null;
}

const TERMINAL_RUN = new Set(["completed", "failed", "cancelled"]);
/** Child sockets open at once; past this, a subagent is followed by polling alone (no text deltas). */
const MAX_CHILD_SOCKETS = 16;

/** A subagent the stream follows: its own builder, turns, history cursor and live message, like the session's. */
interface ChildTrack {
  row: ChildAgentRow;
  /** `row`'s status and result as last read: a change means the child did something. */
  rowKey: string;
  src: StreamChild;
  /** agent.session.subagent.created went out (or the child existed before the stream opened). */
  announced: boolean;
  aliases: Map<string, string>;
  builder: ItemBuilder;
  turnStatus: Map<string, string>;
  cursor: number;
  open: Live;
  socket: WebSocket | null;
  connecting: boolean;
  /** Its socket said something happened since the last read. */
  dirty: boolean;
}

const rowKeyOf = (row: ChildAgentRow) => `${row.status}\n${JSON.stringify(row.result ?? null)}`;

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
  const open: Live = new Map();
  const children = new Map<string, ChildTrack>();

  const newChild = (row: ChildAgentRow, announced: boolean): ChildTrack => {
    const aliases = new Map<string, string>();
    const t: ChildTrack = {
      row,
      rowKey: rowKeyOf(row),
      src: deps.subagents!.open(row),
      announced,
      aliases,
      // As the subagent items endpoint builds them: its tools are camelRun builtins, its steers fold into its turns.
      builder: new ItemBuilder(new Set(), new Set(), { rootAgentId: row.id, turnOf: (id) => aliases.get(id) ?? id }),
      turnStatus: new Map(),
      cursor: 0,
      open: new Map(),
      socket: null,
      connecting: false,
      dirty: false,
    };
    children.set(row.id, t);
    return t;
  };
  const learnChild = (t: ChildTrack, runs: RunRecord[]) => {
    for (const r of runs) if (r.batchedInto) t.aliases.set(r.id, r.batchedInto);
  };

  // ---- Baseline: nothing that already happened is replayed. ----
  const known = opts.baseline;
  const baseline = known ?? await deps.readState();
  learn(baseline);
  if (!known) {
    for (const r of baseline.runs) if (!aliases.has(r.id)) turnStatus.set(r.id, r.status);
    for (const p of baseline.pending) announcedCalls.add(p.toolCallId);
    const tail = await deps.readHistory({ before: Number.MAX_SAFE_INTEGER, limit: 200 });
    const rootOpen = openCodemodeSeq(tail.messages);
    for (const m of tail.messages) {
      builder.add(m);
      if (rootOpen === null || m.seq < rootOpen) cursor = Math.max(cursor, m.seq);
    }
    for (const b of builder.items) if (b.item.type === "function_call") announcedCalls.add(String(b.item.call_id));
    // Subagents that already exist: their past is not replayed either.
    const rows = deps.subagents ? await deps.subagents.list() : [];
    await Promise.all(
      rows.map(async (row) => {
        const t = newChild(row, true);
        const [runs, tail] = await Promise.all([t.src.readRuns(), t.src.readHistory({ before: Number.MAX_SAFE_INTEGER, limit: 200 })]);
        learnChild(t, runs);
        for (const r of runs) if (!t.aliases.has(r.id)) t.turnStatus.set(r.id, r.status);
        const childOpen = openCodemodeSeq(tail.messages);
        for (const m of tail.messages) {
          t.builder.add(m);
          if (childOpen === null || m.seq < childOpen) t.cursor = Math.max(t.cursor, m.seq);
        }
      }),
    );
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
    for (const ws of [socket, ...[...children.values()].map((t) => t.socket)]) {
      try {
        ws?.close(1000, "stream closed");
      } catch {
        // already closed
      }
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

  // Text a turn committed that its deltas may still bring: the history (read over RPC) can be ahead of the event
  // WebSocket, and a committed message's unstreamed tail goes out as a delta when it commits. Such a delta belongs to
  // a message already done; it does not open another.
  // null means a reset arrived after commit. Ignore the retry's frames until the next generation.
  const committed = new WeakMap<Live, Map<string, string | null>>();
  const committedOf = (lives: Live) => {
    let m = committed.get(lives);
    if (!m) committed.set(lives, (m = new Map()));
    return m;
  };

  const itemDone = (b: BuiltItem, lives: Live = open) => {
    const item = b.item;
    // `turn.item.done` carries output items only (the SDK types it `AgentOutputItem`): an input item (the user's
    // message, a tool result, another agent's message) is announced once, with `turn.item.added`.
    if (!isOutputItem(item)) return;
    if (item.type === "message" && item.role === "assistant") {
      const live = lives.get(b.turnId);
      const text = String(((item.content as Json[])[0] ?? {}).text ?? "");
      const sent = live?.preview.sent ?? "";
      const ahead = text.startsWith(sent) ? text.slice(sent.length) : "";
      // The deltas still to come for this text (the history read can be ahead of the event WebSocket) are dropped.
      const received = live?.preview.text ?? "";
      committedOf(lives).set(b.turnId, sent === received ? ahead : text.startsWith(received) ? text.slice(received.length) : null);
      const common = { session_id: deps.sessionId, turn_id: b.turnId, item_id: item.id, output_index: b.outputIndex, content_index: 0 };
      if (live) {
        lives.delete(b.turnId);
      } else {
        // No delta of it arrived yet: the history and the event WebSocket are separate channels, and a short answer's
        // only delta goes out when it commits, as the history can already show it. Every OpenAI message streams its
        // text, so this one opens and streams too.
        write({ type: "agent.session.turn.item.added", session_id: deps.sessionId, turn_id: b.turnId, output_index: b.outputIndex, item: { ...item, content: [], status: "in_progress" } });
        write({ type: "agent.session.turn.content_part.added", ...common, part: { type: "output_text", text: "" } });
      }
      // Only append to a matching preview. A divergent retry replaces it below in the same item's done events.
      if (ahead) write({ type: "agent.session.turn.output_text.delta", ...common, delta: ahead });
      write({ type: "agent.session.turn.output_text.done", ...common, text });
      write({ type: "agent.session.turn.content_part.done", ...common, part: { type: "output_text", text } });
      write({ type: "agent.session.turn.item.done", session_id: deps.sessionId, turn_id: b.turnId, output_index: b.outputIndex, item });
      return;
    }
    write({ type: "agent.session.turn.item.done", session_id: deps.sessionId, turn_id: b.turnId, output_index: b.outputIndex, item });
  };

  const itemAdded = (b: BuiltItem) => {
    write({ type: "agent.session.turn.item.added", session_id: deps.sessionId, turn_id: b.turnId, output_index: b.outputIndex, item: b.item });
  };

  const updatePreview = (runId: string, update: TextUpdate, lives: Live = open, b: ItemBuilder = builder) => {
    let { text } = update;
    let live = lives.get(runId);
    if (!live) {
      const ahead = committedOf(lives).get(runId);
      if (ahead === null || (update.reset && ahead !== undefined)) {
        committedOf(lives).set(runId, null);
        return;
      }
      if (ahead && ahead.startsWith(text)) {
        committedOf(lives).set(runId, ahead.slice(text.length));
        return;
      }
      if (ahead && text.startsWith(ahead)) text = text.slice(ahead.length);
      committedOf(lives).delete(runId);
    }
    if (!text && !live) return;
    const common = (l: { id: string; index: number }) => ({ session_id: deps.sessionId, turn_id: runId, item_id: l.id, output_index: l.index, content_index: 0 });
    if (!live) {
      const at = b.nextId(runId);
      live = { ...at, preview: new MessagePreview() };
      lives.set(runId, live);
      write({
        type: "agent.session.turn.item.added",
        session_id: deps.sessionId,
        turn_id: runId,
        output_index: at.index,
        item: { id: at.id, type: "message", role: "assistant", content: [], phase: null, status: "in_progress", turn_id: runId },
      });
      write({ type: "agent.session.turn.content_part.added", ...common(live), part: { type: "output_text", text: "" } });
    }
    const delta = live.preview.update({ text, reset: update.reset });
    if (delta) write({ type: "agent.session.turn.output_text.delta", ...common(live), delta });
  };

  /** A turn that ended with a message still streaming: that message ends with what it streamed. */
  const closeLive = (runId: string, status: string, lives: Live) => {
    const live = lives.get(runId);
    if (!live) return;
    lives.delete(runId);
    const common = { session_id: deps.sessionId, turn_id: runId, item_id: live.id, output_index: live.index, content_index: 0 };
    const { text } = live.preview;
    write({ type: "agent.session.turn.output_text.done", ...common, text });
    write({ type: "agent.session.turn.content_part.done", ...common, part: { type: "output_text", text } });
    write({
      type: "agent.session.turn.item.done",
      session_id: deps.sessionId,
      turn_id: runId,
      output_index: live.index,
      item: { id: live.id, type: "message", role: "assistant", content: [{ type: "output_text", text }], phase: "final_answer", status: status === "completed" ? "completed" : "incomplete", turn_id: runId },
    });
  };

  /** A history message's items, as they are written: an answer added and done at once, an input item added. */
  const emitItems = (added: BuiltItem[], updated: BuiltItem[], lives: Live) => {
    for (const b of added) {
      // A tool result or another agent's message: the next text is a new generation, not a committed one's tail.
      if (b.item.role !== "assistant") committedOf(lives).delete(b.turnId);
      if (b.item.role === "assistant") itemDone(b, lives);
      else itemAdded(b);
    }
    for (const b of updated) itemDone(b, lives);
  };

  // ---- Subagents ----

  /** Opens a child's event WebSocket while it works: its text deltas, and a re-read on each of its lifecycle events. */
  const attachChild = (t: ChildTrack) => {
    if (t.socket || t.connecting || ended) return;
    if ([...children.values()].filter((c) => c.socket || c.connecting).length >= MAX_CHILD_SOCKETS) return;
    t.connecting = true;
    void t.src
      .connect()
      .catch(() => null)
      .then((ws) => {
        t.connecting = false;
        if (!ws) return;
        if (ended) {
          try {
            ws.close(1000, "stream closed");
          } catch {
            // already closed
          }
          return;
        }
        t.socket = ws;
        ws.addEventListener("message", ({ data }) => {
          const frame = parseFrame(data);
          if (!frame) return;
          const update = textUpdate(frame.event);
          if (update) {
            const runId = frame.runId;
            if (runId) enqueue(async () => childPreview(t, runId, update));
            return;
          }
          t.dirty = true;
          enqueue(resync);
          if (/^(run_|input_)/.test(frame.event!.type!)) {
            for (const ms of [50, 250]) setTimeout(() => enqueue(resync), ms);
          }
        });
        ws.addEventListener("close", () => {
          if (t.socket === ws) t.socket = null;
        });
        ws.accept();
      });
  };

  const detachChild = (t: ChildTrack) => {
    const ws = t.socket;
    t.socket = null;
    try {
      ws?.close(1000, "subagent idle");
    } catch {
      // already closed
    }
  };

  /** A subagent's text delta, once its turn has been announced (until then its message goes out whole, when done). */
  const childPreview = (t: ChildTrack, runId: string, update: TextUpdate) => {
    const turnId = t.aliases.get(runId) ?? runId;
    if (!t.announced || !t.turnStatus.has(turnId) || TERMINAL_RUN.has(t.turnStatus.get(turnId)!)) return;
    updatePreview(turnId, update, t.open, t.builder);
  };

  // Working: a turn not ended yet, or recorded as running with no turn seen. (A spawned child's row stays `running`
  // until the session agent waits on it, after its run ended: that alone is not work.)
  const childActive = (t: ChildTrack) =>
    [...t.turnStatus.values()].some((s) => !TERMINAL_RUN.has(s)) || (t.row.status === "running" && t.turnStatus.size === 0);

  /**
   * A subagent's new events since the last read, as steps placed in time: subagent.created (once it has its first
   * task), its new turns, its new history, and its turns' status changes. Its steering runs fold into their turns.
   */
  const childSteps = async (t: ChildTrack): Promise<{ steps: Step[]; commit: () => void }> => {
    const runs = await t.src.readRuns();
    learnChild(t, runs);
    const messages: HistoryMessage[] = [];
    let pageAfter = t.cursor;
    for (let page = 0; page < 20; page++) {
      const h = await t.src.readHistory({ after: pageAfter, limit: 200 });
      for (const m of h.messages) {
        messages.push(m);
        pageAfter = Math.max(pageAfter, m.seq);
      }
      if (h.messages.length < 200) break;
    }
    const childOpen = openCodemodeSeq(messages);
    let cursor = t.cursor;
    for (const m of messages) {
      if (childOpen === null || m.seq < childOpen) cursor = Math.max(cursor, m.seq);
    }
    const steps: Step[] = [];
    // Nothing of the track changes until `commit`: a read that fails later in the same re-read (another child's, the
    // child list) leaves this batch to be read again, not skipped.
    const status = new Map(t.turnStatus);
    let announced = t.announced;
    const commit = () => {
      t.announced = announced;
      t.cursor = cursor;
      t.turnStatus = status;
    };
    let announce: Step | null = null;
    if (!announced) {
      // Recorded before its run starts: announced once its task is written (or its run ended without one).
      if (messages.length === 0 && !runs.some((r) => TERMINAL_RUN.has(r.status))) return { steps, commit: () => {} };
      const firstMsg = messages[0];
      const first =
        firstMsg && firstMsg.role === "user"
          ? { text: typeof firstMsg.content.text === "string" ? firstMsg.content.text : "", at: firstMsg.createdAt }
          : { text: "", at: Math.min(...runs.map((r) => r.startedAt), Date.now()) };
      announced = true;
      const subagent = deps.subagents!.render(t.row, first);
      announce = { at: first.at, run: () => write({ type: "agent.session.subagent.created", subagent }) };
      steps.push(announce);
    }
    const sorted = [...runs].sort((a, b) => a.startedAt - b.startedAt);
    for (const r of sorted) {
      if (status.has(r.id) || t.aliases.has(r.id)) continue;
      const turn = turnFromRun(r, deps.sessionId, t.row.id, t.row.id);
      const started = r.status !== "queued";
      status.set(r.id, started ? "running" : "queued");
      steps.push({
        at: r.startedAt,
        run: () => {
          write({ type: "agent.session.turn.created", session_id: deps.sessionId, turn_id: r.id, turn: { ...turn, status: "queued" } });
          if (started) write({ type: "agent.session.turn.in_progress", session_id: deps.sessionId, turn_id: r.id, turn: { ...turn, status: "in_progress" } });
        },
      });
    }
    for (const m of messages) {
      steps.push({
        at: m.createdAt,
        run: () => {
          const { added, updated } = t.builder.add(m);
          emitItems(added, updated, t.open);
        },
      });
    }
    for (const r of sorted) {
      const prev = status.get(r.id);
      if (prev === undefined || prev === r.status || t.aliases.has(r.id)) continue;
      status.set(r.id, r.status);
      const turn = turnFromRun(r, deps.sessionId, t.row.id, t.row.id);
      if (r.status === "running" && prev === "queued") {
        steps.push({ at: r.startedAt, run: () => write({ type: "agent.session.turn.in_progress", session_id: deps.sessionId, turn_id: r.id, turn }) });
      } else if (isTerminalTurn(String(turn.status))) {
        steps.push({
          at: r.endedAt ?? Date.now(),
          run: () => {
            closeLive(r.id, r.status, t.open);
            write({ type: `agent.session.turn.${String(turn.status)}`, session_id: deps.sessionId, turn_id: r.id, turn, usage: turn.usage });
          },
        });
      }
    }
    // The subagent exists before anything it does.
    if (announce) announce.at = Math.min(...steps.map((x) => x.at));
    return { steps, commit };
  };

  /** The subagents' steps since the last read; children that are idle and unchanged are not read. */
  const subagentSteps = async (): Promise<{ steps: Step[]; commit: () => void }[]> => {
    if (!deps.subagents) return [];
    const rows = await deps.subagents.list();
    const out: { steps: Step[]; commit: () => void }[] = [];
    for (const row of rows) {
      let t = children.get(row.id);
      if (!t) t = newChild(row, false);
      else {
        const key = rowKeyOf(row);
        if (key !== t.rowKey) t.dirty = true;
        t.row = row;
        t.rowKey = key;
      }
      if (t.announced && !t.dirty && !childActive(t)) {
        detachChild(t);
        continue;
      }
      if (childActive(t) || !t.announced) attachChild(t);
      const read = await childSteps(t);
      out.push({ steps: read.steps, commit: () => { t.dirty = false; read.commit(); } });
    }
    return out;
  };

  const rootMessage = (m: HistoryMessage) => {
    const { added, updated } = builder.add(m);
    const updatedIds = new Set(updated.map((u) => u.item.id));
    for (const b of added) {
      // A function call is announced once the client can answer it (its pending input exists), unless it completed in the same step.
      if (b.item.type === "function_call") {
        const callId = String(b.item.call_id);
        if (updatedIds.has(b.item.id)) {
          announcedCalls.add(callId);
          itemAdded({ ...b, item: { ...b.item, status: "in_progress" } });
        } else {
          heldCalls.set(callId, b);
        }
      } else {
        emitItems([b], [], open);
      }
    }
    for (const b of updated) {
      if (b.item.type === "function_call") {
        const callId = String(b.item.call_id);
        heldCalls.delete(callId);
        if (!announcedCalls.has(callId)) {
          announcedCalls.add(callId);
          itemAdded({ ...b, item: { ...b.item, status: "in_progress" } });
        }
      }
      itemDone(b);
    }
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
    // New history, the session agent's and its subagents', in time order.
    // The cursors move only once every read of this batch succeeded, just before its events go out: a read that
    // throws (the child list, a child's history) leaves the whole batch, the session agent's answer included, for the
    // next re-read.
    const rootSteps: Step[] = [];
    const rootMessages: HistoryMessage[] = [];
    let pageAfter = cursor;
    for (let page = 0; page < 20; page++) {
      const h = await deps.readHistory({ after: pageAfter, limit: 200 });
      for (const m of h.messages) {
        pageAfter = Math.max(pageAfter, m.seq);
        rootMessages.push(m);
        rootSteps.push({ at: m.createdAt, run: () => rootMessage(m) });
      }
      if (h.messages.length < 200) break;
    }
    const childReads = await subagentSteps();
    const rootOpen = openCodemodeSeq(rootMessages);
    for (const m of rootMessages) {
      if (rootOpen === null || m.seq < rootOpen) cursor = Math.max(cursor, m.seq);
    }
    for (const read of childReads) read.commit();
    for (const step of mergeSteps([rootSteps, ...childReads.map((r) => r.steps)])) step.run();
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
        closeLive(runId, r.status, open);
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
    if (done) return finish(true);
    const expired = await deps.expiredSession?.(state);
    if (expired) {
      write({ type: "agent.session.expired", session: expired });
      finish(true);
    }
  };

  // ---- Live events ----
  const attach = async () => {
    const ws = await deps.connect().catch(() => null);
    if (!ws || ended) return;
    socket = ws;
    ws.addEventListener("message", ({ data }) => {
      const frame = parseFrame(data);
      if (!frame?.event?.type) return;
      const update = textUpdate(frame.event);
      if (update) {
        const runId = frame.runId;
        if (runId) {
          enqueue(async () => {
            // A steering run's text is its turn's; a turn that ended has said everything.
            const turnId = aliases.get(runId) ?? runId;
            if (isTerminalTurn(String(turnStatus.get(turnId) ?? ""))) return;
            updatePreview(turnId, update);
          });
        }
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
