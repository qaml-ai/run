/**
 * The event cursor behind the live session stream (`GET /v1/sessions/:id/events/stream`): which events a rebuild
 * sends, and in what order. `routes.ts` owns the socket, the timers and the previews; this module owns the reads.
 *
 * The stream must send every history event before the status that depends on it, as the event list orders them:
 * `agent.custom_tool_use` (or `agent.tool_use`) before the `session.status_idle` whose `requires_action` names it, and
 * `agent.message` before the `end_turn` idle. Two rules keep it so:
 *
 * 1. Runs first, then history (as the event list reads them). The agent commits a tool-calling answer before it
 *    records the pending input and flips the run to `input_required`, and commits a final answer before the run reads
 *    `completed`; so a history read that starts after the state read holds every message the state depends on.
 *    Reading them in parallel let the history read land before the tool call's commit and the state read after the
 *    pending input: the stream sent `requires_action` for a tool use it had not sent, and the tool use only in a later
 *    rebuild, after the client had stopped reading.
 * 2. A stop whose `stop_reason.event_ids` names an event this connection has not sent (and that was not already in
 *    history when it opened) is held: nothing after it in the rebuild is sent and the history cursor stays put, so
 *    the next rebuild (which the caller runs at once) reads the same history again. It is released on that next read
 *    whatever it finds: that history read started after a state read that already showed the stop, so by rule 1
 *    nothing more is coming.
 * 3. A tool result for a tool that asks for confirmation is held, the same way, while the session document has no
 *    `user.tool_confirmation` for it: the event list puts the confirmation (and the running pair after it) before
 *    the result, and the confirmation lives in TenantDO's document, not in the agent's history. The facade writes the
 *    confirmation to the document before it answers the tool call (`routes.ts`), so the document read of the next
 *    rebuild, which starts after the history read that showed the result, holds it; that read releases the result
 *    whatever it finds (a confirmation answered through `/v2`, not the facade, is never logged). Without this the
 *    stream sent `agent.tool_result` and the next model request before the confirmation it followed.
 */
import type { RunRecord } from "../../types.ts";
import type { ChildRow, SessionRosterEntry } from "./multiagent.ts";
import { expandCodemodeMessages, openCodemodeSeq } from "../codemode-history.ts";
import { MessagePreview, type TextUpdate } from "../message-preview.ts";
import {
  advanceTail,
  buildSessionEvents,
  encodeCallId,
  type HistoryMessage,
  type HistoryTail,
  type Json,
  type LoggedEvent,
  type MessageIdScheme,
  type PendingInput,
  revisionClassifier,
  type ToolRevision,
} from "./mapping.ts";
import { attributeOutcomeRun } from "./outcomes.ts";

/** Before event_start we can discard a whole attempt. Afterwards only the buffered agent.message can replace it. */
export class MessageDeltas {
  private buffer: string[] | null = [];
  private preview = new MessagePreview();

  get started(): boolean {
    return this.buffer === null;
  }

  push(update: TextUpdate, emit: (text: string) => void): void {
    if (this.buffer) {
      if (update.reset) this.buffer.length = 0;
      if (update.text) this.buffer.push(update.text);
      return;
    }
    const delta = this.preview.update(update);
    if (delta) emit(delta);
  }

  start(emit: (text: string) => void): void {
    if (!this.buffer) return;
    const buffered = this.buffer;
    this.buffer = null;
    for (const text of buffered) this.push({ text, reset: false }, emit);
  }
}

export interface StreamSessionState {
  runs: RunRecord[];
  pending: PendingInput[];
  activeRunId: string | null;
}

/** The session document fields a rebuild needs (null: the session was deleted). */
export interface StreamSessionDoc {
  asyncTools?: boolean;
  logged: LoggedEvent[];
  agent: Json;
  /** The tools earlier messages ran under (`ToolRevision`). */
  toolRevisions?: ToolRevision[];
  /** A multiagent session's roster and its agent's `children` rows (`buildSessionEvents`). */
  roster?: SessionRosterEntry[];
  children?: ChildRow[];
  /** Set when the stream is a child thread's. */
  childView?: { threadId: string; parentThreadId: string; parentAgentName: string };
}

export interface SessionEventSource {
  readDoc(): Promise<StreamSessionDoc | null>;
  readState(): Promise<StreamSessionState>;
  /** History after `after` (ascending), and the seq it ends at (`after` when there is none). */
  readHistory(after: number): Promise<{ messages: HistoryMessage[]; maxSeq: number }>;
  /** Where the history ends now (`historyTail`). */
  readTail(): Promise<HistoryTail | null>;
}

export type StreamRead =
  | { deleted: true }
  | {
      deleted: false;
      state: StreamSessionState;
      /** Events not sent yet, in order. The caller sends them and adds each id to `seen`. */
      events: Json[];
      /** A stop was held back: read again now. */
      held: boolean;
    };

export class SessionEventCursor {
  /** Event ids this connection sent (or that already existed when it opened). The caller adds what it sends. */
  readonly seen: Set<string>;
  private cursor: number;
  private tail: HistoryTail | null;
  /** Tool uses already in history when the stream opened: a stop that names them is not held. */
  private readonly preexisting: Set<string>;
  /** Events a held stop named: waited for once, so the next read sends the stop whatever it finds. */
  private readonly waited = new Set<string>();

  private readonly src: SessionEventSource;
  private readonly opts: { sessionId: string; messageIds: MessageIdScheme; sinceMs: number };

  private constructor(
    src: SessionEventSource,
    opts: { sessionId: string; messageIds: MessageIdScheme; sinceMs: number },
    tail: HistoryTail | null,
    seen: Set<string>,
  ) {
    this.src = src;
    this.opts = opts;
    this.seen = seen;
    if (tail?.hasOpenCodemode) {
      this.tail = tail.openCodemodePreTail ? { ...tail.openCodemodePreTail } : null;
      this.cursor = tail.openCodemodePreTail
        ? tail.openCodemodePreTail.seq
        : Math.max(0, (tail.openCodemodeSeq ?? tail.seq) - 1);
    } else {
      this.tail = tail;
      this.cursor = tail?.seq ?? 0;
    }
    this.preexisting = new Set((tail?.openCalls ?? []).map((id) => `sevt_t${encodeCallId(id)}`));
  }

  /**
   * The baseline: what already happened is not replayed. The state is read before the tail (rule 1), so a stop the
   * baseline seeds as seen has its tool use at or before the tail, and a tool use after the tail is sent with its stop.
   */
  static async open(
    src: SessionEventSource,
    opts: { sessionId: string; messageIds: MessageIdScheme; sinceMs: number; doc: StreamSessionDoc; seen?: Set<string> },
  ): Promise<{ cursor: SessionEventCursor; state: StreamSessionState }> {
    const state = await src.readState();
    const tail = await src.readTail();
    const cursor = new SessionEventCursor(src, opts, tail, opts.seen ?? new Set());
    for (const ev of buildSessionEvents({
      history: [],
      runs: state.runs,
      pending: state.pending,
      logged: opts.doc.logged,
      agent: opts.doc.agent,
      toolRevisions: opts.doc.toolRevisions,
      sessionId: opts.sessionId,
      sinceMs: 0,
      tail,
      messageIds: opts.messageIds,
      roster: opts.doc.roster,
      children: opts.doc.children,
      childView: opts.doc.childView,
    })) cursor.seen.add(ev.id as string);
    if (tail?.hasOpenCodemode) {
      const openHistory = await src.readHistory(cursor.cursor);
      for (const ev of buildSessionEvents({
        history: openHistory.messages,
        runs: state.runs,
        pending: state.pending,
        logged: opts.doc.logged,
        agent: opts.doc.agent,
        toolRevisions: opts.doc.toolRevisions,
        sessionId: opts.sessionId,
        sinceMs: 0,
        tail: cursor.tail,
        messageIds: opts.messageIds,
        roster: opts.doc.roster,
        children: opts.doc.children,
        childView: opts.doc.childView,
      })) cursor.seen.add(ev.id as string);
    }
    // A run with history at or before the tail (it owns the tail, or it had stopped or ended when the stream opened)
    // was announced before the stream opened: a later rebuild without its messages (a run resumed by a tool result,
    // then ending) must not send its running pair after its idle. A run still waiting for its prompt to be written is
    // announced by the rebuild that reads it.
    for (const run of state.runs) {
      if (run.id !== tail?.runId && (run.status === "queued" || run.status === "running")) continue;
      cursor.seen.add(`sevt_sr_${run.id}`);
      cursor.seen.add(`sevt_hr_${run.id}`);
    }
    return { cursor, state };
  }

  /** One rebuild: the events written since the last one that can go out now. */
  async read(): Promise<StreamRead> {
    // The document is TenantDO's, independent of the agent's order: it is read alongside the state.
    const [doc, state] = await Promise.all([this.src.readDoc(), this.src.readState()]);
    if (!doc) return { deleted: true };
    // Rule 1: history after the state.
    const history = await this.src.readHistory(this.cursor);
    const all = buildSessionEvents({
      history: history.messages,
      runs: state.runs,
      pending: state.pending,
      logged: doc.logged,
      agent: doc.agent,
      toolRevisions: doc.toolRevisions,
      sessionId: this.opts.sessionId,
      sinceMs: this.opts.sinceMs,
      tail: this.tail,
      messageIds: this.opts.messageIds,
      roster: doc.roster,
      children: doc.children,
      childView: doc.childView,
    });
    // Rule 3: results of confirmation tools whose confirmation the document does not have yet.
    const unconfirmed = new Set<string>();
    const tools = expandCodemodeMessages(history.messages).filter((m) => m.role === "tool");
    if (tools.length > 0) {
      const clsAt = revisionClassifier(doc.agent, doc.toolRevisions);
      const confirmed = new Set(doc.logged.filter((e) => e.type === "user.tool_confirmation").map((e) => e.tool_use_id));
      for (const m of tools) {
        const cls = clsAt(m.seq);
        const name = String(m.content.toolName ?? "");
        const call = encodeCallId(String(m.content.toolCallId ?? ""));
        if (cls.customTools.has(name) || !cls.askTools(name) || confirmed.has(`sevt_t${call}`)) continue;
        unconfirmed.add(`sevt_r${call}`);
      }
    }
    const events: Json[] = [];
    const batch = new Set<string>();
    const sent = (id: string) => this.seen.has(id) || batch.has(id) || this.preexisting.has(id);
    let held = false;
    for (const ev of all) {
      const id = ev.id as string;
      if (this.seen.has(id) || batch.has(id)) continue;
      // Async clients answer on the use event itself. The assistant entry can land just before
      // the input row. Keep the cursor here until the client can answer or a result already exists.
      if (doc.asyncTools && ev.type === "agent.custom_tool_use" && state.activeRunId &&
          !state.pending.some((p) => id === `sevt_t${encodeCallId(p.toolCallId)}`) &&
          !tools.some((m) => id === `sevt_t${encodeCallId(String(m.content.toolCallId))}`)) {
        return { deleted: false, state, events, held: false };
      }
      const needs = (ev.stop_reason as { event_ids?: unknown } | null | undefined)?.event_ids;
      const missing = Array.isArray(needs) ? needs.filter((n): n is string => typeof n === "string" && !sent(n) && !this.waited.has(n)) : [];
      if (missing.length > 0) {
        // Rule 2.
        for (const n of missing) this.waited.add(n);
        held = true;
        break;
      }
      if (unconfirmed.has(id) && !this.waited.has(id)) {
        // Rule 3.
        this.waited.add(id);
        held = true;
        break;
      }
      batch.add(id);
      events.push(ev);
    }
    if (!held) {
      const rawAttributed = history.messages.map((m) => attributeOutcomeRun(m, state.runs));
      const openSeq = openCodemodeSeq(rawAttributed);
      if (openSeq === null) {
        this.cursor = history.maxSeq;
        this.tail = advanceTail(this.tail, rawAttributed);
      } else {
        const settled = rawAttributed.filter((m) => m.seq < openSeq);
        if (settled.length > 0) {
          this.cursor = settled[settled.length - 1]!.seq;
          this.tail = advanceTail(this.tail, settled);
        }
      }
    }
    return { deleted: false, state, events, held };
  }
}
