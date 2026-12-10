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
import { z } from "zod";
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

/**
 * Hosted MCP's task tools do not serve `workflow:` handles yet (that is the Hosted MCP workflows change); until then
 * they answer where to read one instead of misreading it as a run or a swarm.
 */
export function refuseWorkflowHandle<H extends TaskHandle>(handle: H): Exclude<H, { kind: "workflow" }> {
  if (handle.kind === "workflow") {
    throw new ApiError(400, "invalid_task_id",
      `workflow:<agentKey>:<workflowId> handles are not served by this tool yet; read the workflow with GET /v2/workflows/workflow:${handle.agentKey}:${handle.workflowId} (cancel: POST .../cancel)`);
  }
  return handle as Exclude<H, { kind: "workflow" }>;
}

export interface CompactEvent {
  seq: number;
  type: string;
  /** Tool name for tool_call_start/tool_call_end. */
  tool?: string;
  ok?: boolean;
  /** Short text: the tail of streamed reply text (type "text"), an error message, or a question. */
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
  // Pending coalesced text_delta run: last seq covered (-1 = none) and a bounded tail buffer.
  let textSeq = -1;
  let textBuf = "";
  const flushText = () => {
    if (textSeq < 0) return;
    const tail = textBuf.length > MAX_EVENT_TEXT ? `…${tailOf(textBuf, MAX_EVENT_TEXT - 1)}` : textBuf;
    items.push({ ev: tail ? { seq: textSeq, type: "text", text: tail } : null, upTo: textSeq });
    textSeq = -1;
    textBuf = "";
  };
  for (const ev of events) {
    if (ev.seq <= cursor) continue;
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
export function stillRunningFields(agentKey: string, runId: string, waitedMs: number): {
  taskId: string; nextPollSeconds: number; hint: string;
} {
  return {
    taskId: runTaskId(agentKey, runId),
    nextPollSeconds: waitedMs > 0 ? 0 : 5,
    hint: `Still running. Call get_run (agent, runId, cursor, waitSeconds up to ${MAX_WAIT_SECONDS}) or task_status (taskId, cursor) to keep waiting; each call returns within ${MAX_WAIT_SECONDS} s.`,
  };
}
