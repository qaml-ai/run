/**
 * Capped long-poll waits and resumable event cursors for following a run from a client that cannot hold a call open
 * for long (a local coding agent talking to Hosted MCP). Core logic only: no MCP types, no Durable Object bindings.
 *
 * - A wait never blocks longer than {@link MAX_WAIT_SECONDS} server-side. Our reason: Codex's default MCP
 *   `tool_timeout_sec` is 60 s, so a 45 s cap answers before the client gives up, with headroom for the round trip.
 *   A run still going at the deadline is a normal result ({@link stillRunningFields}), never an error.
 * - The cursor is the agent's event `seq` (`AgentDO.getEvents({ after })`), so a poll resumes exactly where the last
 *   one stopped and costs one Durable Object read. {@link compactRunEvents} turns a page of raw events into a short,
 *   size-capped list a model can read.
 * - A task handle is a string naming what it points at: `run:<agentKey>:<runId>` or `swarm:<swarmId>` (hosted-mcp-swarm.ts
 *   serves swarm handles; their cursor is the swarm's completion sequence, not an event seq).
 */
import * as z from "zod";
import { ApiError, type AgentEventRecord, type RunRecord } from "./types.ts";

/** Hard server-side cap on one wait. Below Codex's 60 s default tool timeout (see the module comment). */
export const MAX_WAIT_SECONDS = 45;
/** `wait: true` (or a wait-by-default tool) with no `waitSeconds`. */
export const DEFAULT_WAIT_SECONDS = MAX_WAIT_SECONDS;
/** `task_status` with no `waitSeconds`: a shorter poll, so a status check answers quickly. */
export const TASK_STATUS_DEFAULT_WAIT_SECONDS = 20;
/** At most this many compact events per poll. */
export const MAX_POLL_EVENTS = 50;
/** At most this many UTF-8 bytes of compact events (JSON) per poll. */
export const MAX_POLL_EVENT_BYTES = 20_000;
/** Text carried by one compact event (the tail of a coalesced text stream, or an error/question). */
export const MAX_EVENT_TEXT = 300;
/** A tool name in a compact event is cut to this. */
export const MAX_TOOL_NAME = 100;
/** `AgentDO.getEvents` returns at most this many events per page; a full page means more may follow. */
export const EVENT_PAGE_SIZE = 500;

export const traceparentField = z.string().optional().describe("W3C v00 trace parent");

export const waitSecondsSchema = z.number().int().min(0).max(MAX_WAIT_SECONDS)
  .describe(`Seconds to wait for the run to finish (0-${MAX_WAIT_SECONDS}). A run still going at the deadline returns status running with a cursor; call again to keep waiting`);
export const eventCursorSchema = z.number().int().min(0)
  .describe("Event cursor from a previous result: returns only events newer than it (newEvents) and the next cursor");

/**
 * Milliseconds to wait. `wait: false` never waits; `waitSeconds` sets the wait (capped at {@link MAX_WAIT_SECONDS});
 * `wait: true` alone waits {@link DEFAULT_WAIT_SECONDS}; neither uses `defaultSeconds` (0 = do not wait).
 */
export function resolveWaitMs(input: { wait?: boolean; waitSeconds?: number }, defaultSeconds: number): number {
  if (input.wait === false) return 0;
  const seconds = input.waitSeconds ?? (input.wait === true ? DEFAULT_WAIT_SECONDS : defaultSeconds);
  if (!Number.isFinite(seconds) || seconds <= 0) return 0;
  return Math.min(seconds, MAX_WAIT_SECONDS) * 1000;
}

export type TaskHandle =
  | { kind: "run"; agentKey: string; runId: string }
  | { kind: "swarm"; swarmId: string }
  | { kind: "workflow"; agentKey: string; workflowId: string };

export const runTaskId = (agentKey: string, runId: string): string => `run:${agentKey}:${runId}`;

/**
 * Parses `run:<agentKey>:<runId>` (an agent key may itself contain `:`; run ids never do, so the run id is the part
 * after the last `:`), `workflow:<agentKey>:<workflowId>` (the same split) or `swarm:<swarmId>`. Throws a 400 `invalid_task_id` naming the expected format otherwise.
 */
export function parseTaskId(raw: string): TaskHandle {
  const taskId = raw.trim();
  const bad = (why: string) =>
    new ApiError(400, "invalid_task_id", `Invalid taskId '${taskId.slice(0, 200)}': ${why}. Expected run:<agentKey>:<runId>, workflow:<agentKey>:<workflowId> or swarm:<swarmId>`);
  const sep = taskId.indexOf(":");
  if (sep < 0) throw bad("missing the kind prefix");
  const kind = taskId.slice(0, sep);
  const rest = taskId.slice(sep + 1);
  if (kind === "run" || kind === "workflow") {
    const what = kind === "run" ? "run id" : "workflow id";
    const last = rest.lastIndexOf(":");
    if (last < 0) throw bad(`missing the ${what}`);
    const agentKey = rest.slice(0, last);
    const id = rest.slice(last + 1);
    if (!agentKey.trim()) throw bad("empty agent key");
    if (agentKey !== agentKey.trim()) throw bad("whitespace around the agent key");
    if (!id) throw bad(`empty ${what}`);
    if (/\s/.test(id)) throw bad(`whitespace in the ${what}`);
    return kind === "run" ? { kind: "run", agentKey, runId: id } : { kind: "workflow", agentKey, workflowId: id };
  }
  if (kind === "swarm") {
    if (!rest || rest.includes(":") || /\s/.test(rest)) throw bad("bad swarm id");
    return { kind: "swarm", swarmId: rest };
  }
  throw bad(`unknown kind '${kind.slice(0, 40)}'`);
}

export interface CompactEvent {
  seq: number;
  type: string;
  /** Tool name for tool_call_start/tool_call_end. */
  tool?: string;
  ok?: boolean;
  /** Short text: a reply tail ("text" appends, "text_reset" replaces), an error message, or a question. */
  text?: string;
}

export interface CompactEventsPage {
  newEvents: CompactEvent[];
  /** Pass back as `cursor` to get only later events. */
  cursor: number;
  /** True when more events exist after `cursor` than this page carried. */
  moreEvents: boolean;
}

/** Event types with no value to a polling client (the cursor still moves past them). */
const SKIPPED_EVENT_TYPES = new Set(["thinking_start", "message_start", "message_end", "text_end"]);

const isHighSurrogate = (code: number) => code >= 0xd800 && code <= 0xdbff;
const isLowSurrogate = (code: number) => code >= 0xdc00 && code <= 0xdfff;
/** The first `n` UTF-16 units of `s`, never ending on half a surrogate pair. */
const headOf = (s: string, n: number) => (isHighSurrogate(s.charCodeAt(n - 1)) ? s.slice(0, n - 1) : s.slice(0, n));
/** The last `n` UTF-16 units of `s`, never starting on half a surrogate pair. */
const tailOf = (s: string, n: number) => {
  const t = s.slice(-n);
  return t.length > 0 && isLowSurrogate(t.charCodeAt(0)) ? t.slice(1) : t;
};

const shortText = (value: unknown, max = MAX_EVENT_TEXT): string | undefined => {
  if (typeof value !== "string" || value.length === 0) return undefined;
  return value.length > max ? `${headOf(value, max - 1)}…` : value;
};

const utf8 = new TextEncoder();
const jsonBytes = (value: unknown) => utf8.encode(JSON.stringify(value)).byteLength;

function compactOne(ev: AgentEventRecord): CompactEvent | null {
  if (SKIPPED_EVENT_TYPES.has(ev.type)) return null;
  const data = ev.data ?? {};
  const out: CompactEvent = { seq: ev.seq, type: ev.type };
  if (ev.type === "tool_call_start" || ev.type === "tool_call_end") {
    const tool = shortText(data.name, MAX_TOOL_NAME);
    if (tool !== undefined) out.tool = tool;
    if (typeof data.ok === "boolean") out.ok = data.ok;
    return out;
  }
  const err = data.error as { message?: unknown } | undefined;
  const prompt = data.prompt as { question?: unknown; message?: unknown } | undefined;
  const text = shortText(err?.message) ?? shortText(data.message) ?? shortText(prompt?.question) ?? shortText(prompt?.message)
    ?? shortText(data.text);
  if (text !== undefined) out.text = text;
  return out;
}

/**
 * Compacts raw events (seq-ascending, all newer than `cursor`) into at most `maxEvents` items and `maxBytes` UTF-8
 * bytes of JSON. Consecutive `text_delta`s become one `{ type: "text", text: <tail> }` (events with nothing to show,
 * such as `thinking_start`, do not split it). The returned cursor is the last raw seq the page covers, so the next poll
 * neither repeats nor skips an event, and it always moves past at least one event when there are any.
 */
export function compactRunEvents(
  events: readonly AgentEventRecord[],
  cursor: number,
  opts: { maxEvents?: number; maxBytes?: number; pageFull?: boolean } = {},
): CompactEventsPage {
  const maxEvents = opts.maxEvents ?? MAX_POLL_EVENTS;
  const maxBytes = opts.maxBytes ?? MAX_POLL_EVENT_BYTES;
  // Each item remembers the last raw seq it covers.
  const items: Array<{ ev: CompactEvent | null; upTo: number }> = [];
  // A reset supersedes all earlier preview text in this page, even across tools. Keep the reset
  // marker (including an empty replacement) for callers with text from a previous poll.
  const reset = events.findLast(ev => ev.type === "text_reset" && typeof ev.data?.text === "string");
  // Pending coalesced text_delta run: last seq covered (-1 = none) and a bounded tail buffer.
  let textSeq = -1;
  let textBuf = "";
  let textType = "text";
  const flushText = () => {
    if (textSeq < 0) return;
    const tail = textBuf.length > MAX_EVENT_TEXT ? `…${tailOf(textBuf, MAX_EVENT_TEXT - 1)}` : textBuf;
    items.push({ ev: tail || textType === "text_reset" ? { seq: textSeq, type: textType, text: tail } : null, upTo: textSeq });
    textSeq = -1;
    textBuf = "";
    textType = "text";
  };
  for (const ev of events) {
    if (ev.seq <= cursor) continue;
    if (reset && ev.seq < reset.seq && (ev.type === "text_delta" || ev.type === "text_reset")) continue;
    if (ev === reset && typeof ev.data.text === "string") {
      textSeq = ev.seq;
      textType = "text_reset";
      textBuf = ev.data.text.slice(-MAX_EVENT_TEXT * 2);
      continue;
    }
    if (ev.type === "text_delta") {
      const delta = typeof ev.data?.delta === "string" ? ev.data.delta : "";
      // Keep a bounded buffer: only the tail is ever shown.
      textSeq = ev.seq;
      textBuf = (textBuf + delta).slice(-MAX_EVENT_TEXT * 2);
      continue;
    }
    const compact = compactOne(ev);
    if (compact === null && textSeq >= 0) {
      // Nothing to show: the open text item covers it, so the text is not split.
      textSeq = ev.seq;
      continue;
    }
    flushText();
    items.push({ ev: compact, upTo: ev.seq });
  }
  flushText();

  const newEvents: CompactEvent[] = [];
  let bytes = 2;
  let next = cursor;
  let cut = false;
  for (const item of items) {
    if (item.ev) {
      let ev = item.ev;
      let size = jsonBytes(ev) + 1;
      if (newEvents.length >= maxEvents || bytes + size > maxBytes) {
        if (newEvents.length > 0) {
          cut = true;
          break;
        }
        // The first event alone is over the byte cap: send its bare type so the cursor still moves on.
        ev = { seq: ev.seq, type: ev.type };
        size = jsonBytes(ev) + 1;
      }
      newEvents.push(ev);
      bytes += size;
    }
    next = item.upTo;
  }
  return { newEvents, cursor: next, moreEvents: cut || Boolean(opts.pageFull) };
}

/** Minimal slice of `AgentDO` this module reads (an RPC stub satisfies it). */
export interface RunEventSource {
  getEvents(opts?: { after?: number | "latest"; runId?: string | null }): Promise<{ events: AgentEventRecord[]; nextAfter: number }>;
}

/** One poll: compact events of `runId` after `cursor`, or (no cursor) just the run's current cursor. */
export async function readRunEvents(
  source: RunEventSource, runId: string, cursor: number | undefined,
): Promise<{ cursor?: number; newEvents?: CompactEvent[]; moreEvents?: boolean }> {
  if (cursor === undefined) {
    const { nextAfter } = await source.getEvents({ after: "latest", runId });
    return { cursor: nextAfter };
  }
  const { events } = await source.getEvents({ after: cursor, runId });
  const page = compactRunEvents(events, cursor, { pageFull: events.length >= EVENT_PAGE_SIZE });
  return { cursor: page.cursor, newEvents: page.newEvents, moreEvents: page.moreEvents || undefined };
}

export const isRunInFlight = (status: RunRecord["status"]): boolean => status === "queued" || status === "running";

/**
 * Fields added to a result whose run is still going (at the wait deadline, or when the caller did not wait): where to
 * poll next. `nextPollSeconds` is 0 when the caller can long-poll again right away, else a modest interval.
 */
export function stillRunningFields(agentKey: string, runId: string, waitedMs: number, status?: RunRecord["status"]): {
  taskId: string; nextPollSeconds: number; hint: string;
} {
  return {
    taskId: runTaskId(agentKey, runId),
    nextPollSeconds: waitedMs > 0 ? 0 : 5,
    hint: `${status === "queued" ? "Queued." : "Still running."} Call get_run (agent, runId, cursor, waitSeconds up to ${MAX_WAIT_SECONDS}) or task_status (taskId, cursor) to keep waiting; each call returns within ${MAX_WAIT_SECONDS} s.`,
  };
}

/**
 * Hard cap on one run reply (get_run, task_status, send_message, start_agent, answer_input, delegate_task), measured
 * as pretty-printed JSON, the form Hosted MCP sends (compact JSON is smaller). Our reason: in our dogfood trial a
 * task_status reply reached 100 KB (Claude Code) and 381 KB (Gemini), and Claude Code cut it at about 88-100 KB (its
 * MCP output limit, about 25k tokens), losing the cursor. 40 KB is under half of that, so a client with a smaller
 * limit still gets the whole reply, and it still carries a full page of events (MAX_POLL_EVENT_BYTES, 20 KB).
 */
export const MAX_RUN_REPLY_BYTES = 40_000;
/** A run error's message is cut to this many characters (an error is kept, never dropped, so it must stay small). */
const MAX_REPLY_ERROR_TEXT = 2_000;
/** A string trimmed below this many characters is dropped instead: a stub of it says nothing. */
const MIN_KEPT_TEXT = 200;

/**
 * Small, fixed-size fields, serialized first and never trimmed: what a client needs to keep polling, even if it
 * truncates the reply itself.
 */
const RUN_REPLY_HEAD = [
  "taskId", "index", "status", "queuedAt", "queuePosition", "cursor", "moreEvents", "nextPollSeconds", "agentId", "agentKey", "runId", "historyAfter",
  "repoId", "branch", "forkCommit", "headCommit", "diffStat", "skipped", "costUsd", "usage", "totals", "nextResponseOffset",
  "filesChangedCount", "filesChangedSource", "filesChangedHidden", "filesChangedTruncated", "truncated", "hint", "note", "error",
];
/** Where a trimmed field can be read in full. */
export const RUN_REPLY_REST: Record<string, string> = {
  filesChanged: "every change is in the agent's workspace (list_files, or git status in its repository)",
  toolCalls: "get_history lists every tool call",
  output: "get_history, or GET /v2/agents/<agent>/runs/<runId>, returns the full output",
  text: "get_history, or GET /v2/agents/<agent>/runs/<runId>, returns the full reply",
  inputs: "list_inputs lists every pending input",
  newEvents: "poll again with the returned cursor for the rest",
  responses: "pass nextResponseOffset as responseOffset for the rest",
};

const prettyBytes = (value: unknown) => utf8.encode(JSON.stringify(value, null, 2)).byteLength;

/**
 * A run error small enough to keep whole: a string, or `code`, `message` and `providerError`, each clipped (any other
 * property of a stored error is left out).
 */
function boundedError(err: unknown): unknown {
  const clipText = (v: unknown, max: number) =>
    typeof v === "string" && v.length > max ? `${headOf(v, max - 1)}…` : v;
  if (typeof err === "string") return clipText(err, MAX_REPLY_ERROR_TEXT);
  if (!err || typeof err !== "object") return err;
  const e = err as Record<string, unknown>;
  if (prettyBytes(e) <= MAX_REPLY_ERROR_TEXT) return err;
  const out: Record<string, unknown> = {};
  for (const [key, max] of [["code", 100], ["message", MAX_REPLY_ERROR_TEXT], ["providerError", 100]] as const) {
    if (e[key] !== undefined) out[key] = typeof e[key] === "string" ? clipText(e[key], max) : String(e[key]).slice(0, max);
  }
  return out;
}

/**
 * Bounds a run reply to `maxBytes` of pretty-printed JSON. The fixed fields (RUN_REPLY_HEAD: task id, status, cursor,
 * usage, counts) come first in key order, so a client that cuts a reply still has them; the variable fields (reply
 * text, structured output, tool calls, file list, pending inputs, anything else) follow, and while the reply is too
 * large the largest of them is halved (strings, lists) or dropped (anything else). Each shortened field gets a line in
 * `truncated` saying what was kept and where to read the rest. newEvents is shortened only after every other variable
 * field is gone, keeps at least one event, and moves the cursor back to the last event kept, so the next poll repeats
 * nothing and skips nothing. A reply that already fits keeps every value as it was (only the key order changes).
 * `error` is the last fixed field and is cut to a string or `code`, `message` (2,000 characters) and `providerError`.
 * `wrap` is what is actually sent when the reply is nested in a larger result (start_agent's `{ agent, run }`): the cap
 * is measured on it, nesting indentation included.
 */
export function boundRunReply(
  reply: Record<string, unknown>, maxBytes = MAX_RUN_REPLY_BYTES, wrap: (reply: Record<string, unknown>) => unknown = (r) => r,
  restHints: Record<string, string> = RUN_REPLY_REST,
): Record<string, unknown> {
  const head: Record<string, unknown> = {};
  const body: Record<string, unknown> = {};
  for (const key of RUN_REPLY_HEAD) if (reply[key] !== undefined) head[key] = reply[key];
  for (const [key, value] of Object.entries(reply)) if (!(key in head) && value !== undefined) body[key] = value;
  if (head.error !== undefined) head.error = boundedError(head.error);
  const notes: Record<string, string> = { ...(head.truncated as Record<string, string> | undefined) };
  const assemble = () => {
    const out: Record<string, unknown> = {};
    for (const key of RUN_REPLY_HEAD) {
      if (key === "truncated") {
        if (Object.keys(notes).length) out.truncated = notes;
      } else if (head[key] !== undefined) {
        out[key] = head[key];
      }
    }
    return Object.assign(out, body);
  };
  const original: Record<string, number> = {};
  while (prettyBytes(wrap(assemble())) > maxBytes) {
    const others = Object.keys(body).filter((k) => k !== "newEvents" &&
      (k !== "responses" || (Array.isArray(body.responses) && body.responses.length > 1)));
    const key = others.length
      ? others.reduce((a, b) => (prettyBytes(body[b]) > prettyBytes(body[a]) ? b : a))
      : "newEvents";
    const value = body[key];
    const rest = restHints[key] ?? "not shown here";
    if (key === "newEvents") {
      if (!Array.isArray(value)) break; // Nothing left to trim: only the fixed fields (each bounded) remain.
      if (value.length <= 1) {
        // One event left and still too large (a caller's own events or cap): keep its seq and type, as
        // compactRunEvents does, so the cursor still points just past it.
        const only = value[0] as CompactEvent | undefined;
        if (only && Object.keys(only).some((k) => k !== "seq" && k !== "type")) {
          body[key] = [{ seq: only.seq, type: only.type }];
          notes[key] = `kept the type of 1 event; ${rest}`;
          continue;
        }
        break;
      }
      original[key] ??= value.length;
      const kept = value.slice(0, Math.ceil(value.length / 2)) as CompactEvent[];
      body[key] = kept;
      head.cursor = kept[kept.length - 1].seq;
      head.moreEvents = true;
      notes[key] = `kept ${kept.length} of ${original[key]} events; ${rest}`;
    } else if (typeof value === "string" && value.length >= MIN_KEPT_TEXT * 2) {
      original[key] ??= value.length;
      body[key] = `${headOf(value, Math.floor(value.length / 2))}…`;
      notes[key] = `kept the first ${(body[key] as string).length - 1} of ${original[key]} characters; ${rest}`;
    } else if (Array.isArray(value) && value.length > 1) {
      original[key] ??= value.length;
      body[key] = value.slice(0, Math.floor(value.length / 2));
      // Resume at the first omitted response, even when the original page had no successor.
      if (key === "responses") head.nextResponseOffset = value[Math.floor(value.length / 2)].index;
      // The file list is already the first 50 of a longer list: name the total outside caches, not 50.
      const of = key === "filesChanged" && typeof head.filesChangedCount === "number"
        ? `${head.filesChangedCount - Number(head.filesChangedHidden ?? 0)} paths outside caches`
        : `${original[key]}`;
      notes[key] = `kept the first ${(body[key] as unknown[]).length} of ${of}; ${rest}`;
    } else {
      delete body[key];
      notes[key] = `left out (too large for one reply); ${rest}`;
    }
    if (key === "filesChanged") head.filesChangedTruncated = true;
  }
  return assemble();
}
