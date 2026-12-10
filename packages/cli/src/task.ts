// `camelrun task …`: one handle for work handed to the cloud, over the existing REST API. A task id is
// `run:<agentKey>:<runId>` (the form Hosted MCP's delegate_task returns), so status, wait, logs, result and cancel
// map onto GET/POST /v2/agents/:key/runs/:runId[/cancel] and GET /v2/agents/:key/events. No new server state.
//
// TODO(#1802): when task_status's waitSeconds + event cursor reach REST, `wait` can long-poll it instead of the
// events stream. TODO(#1805): `task start --repo owner/repo` (delegate_task parity: the camelrun/coder preset and a
// `githubRepos[].credential` reference) and `task diff` (task_artifacts) once those are on next.
// TODO: `swarm:<id>` handles (fan_out) map onto /v2/swarms.
import type { AgentEvent, AgentHandle, RunRecord } from "@camelai/run";

export interface TaskRef { kind: "run"; agentKey: string; runId: string }

/** Each wait is at most this long, so no request is held longer than a client or proxy would tolerate. */
export const WAIT_CHUNK_MS = 45_000;
export const TERMINAL: ReadonlySet<string> = new Set(["completed", "failed", "cancelled", "input_required"]);

export function formatTaskId(agentKey: string, runId: string) {
  return `run:${agentKey}:${runId}`;
}

/** `run:<agentKey>:<runId>`; the agent key may hold `:`, the run id never does. */
export function parseTaskId(raw: string | undefined): TaskRef {
  const text = (raw ?? "").trim();
  if (text.startsWith("swarm:")) throw new Error("Swarm tasks (swarm:<id>) are not supported by this CLI yet; use the API (GET /v2/swarms/:id).");
  const m = /^run:(.+):(run_[A-Za-z0-9_-]+)$/.exec(text);
  if (!m) throw new Error(`Expected a task id run:<agentKey>:<runId>, as task start and delegate_task print (got '${text.slice(0, 120)}')`);
  return { kind: "run", agentKey: m[1]!, runId: m[2]! };
}

// The agent event names that end a run's turn (v2/worker/src/agent/events.ts: `input_required` has no `run_` prefix;
// the dotted forms are the webhook names, accepted in case a proxy rewrites them).
const TERMINAL_EVENTS = new Set([
  "run_completed", "run_failed", "run_cancelled", "run_aborted", "input_required",
  "run.completed", "run.failed", "run.cancelled", "run.aborted", "run.input_required", "run_input_required",
]);

export function isTerminalEvent(event: AgentEvent) {
  return TERMINAL_EVENTS.has(event.type);
}

/** Lifecycle events worth a line in human output (`[run_started]`, `[input_required]`, …). */
export function isLifecycleEvent(event: AgentEvent) {
  return event.type !== "run_queued" && (/^run[_.]/.test(event.type) || TERMINAL_EVENTS.has(event.type));
}

function isAbort(error: unknown) {
  const name = (error as { name?: string } | undefined)?.name;
  return name === "AbortError" || name === "TimeoutError";
}

/** An API answer (it has an HTTP status) is final; a dropped socket (`TypeError: terminated`, a reset) is not. */
function isApiError(error: unknown) {
  return typeof (error as { status?: unknown } | undefined)?.status === "number";
}

export interface FollowResult { run: RunRecord; cursor: number; timedOut: boolean }

export interface FollowHandle {
  eventStream: AgentHandle["eventStream"];
  events: AgentHandle["events"];
  getRun: AgentHandle["getRun"];
}

/** Consecutive transport failures (no event in between) before `followRun` gives up. */
export const MAX_STREAM_FAILURES = 5;
/** After a terminal event, how long to re-read the run (it can lag its last event) before streaming again. */
export const SETTLE_POLL_MS = 10_000;

/**
 * Follow a run's events from `after` until it settles (or `deadline`, epoch ms), in chunks of at most 45 s: each
 * chunk reads the events SSE (`GET /events?after=<seq>&runId=`) and then the run itself. A stream that closes or
 * drops early (a deploy, an evicted object, a reset socket) resumes from the last seq; events at or before the
 * cursor, or of another run, are skipped, so none is shown twice.
 */
export async function followRun(handle: FollowHandle, runId: string, options: {
  after?: number; deadline?: number; onEvent?: (event: AgentEvent) => void; onChunk?: (run: RunRecord) => void;
  sleep?: (ms: number) => Promise<void>; now?: () => number; chunkMs?: number;
}): Promise<FollowResult> {
  const now = options.now ?? Date.now;
  const sleep = options.sleep ?? (ms => new Promise<void>(r => setTimeout(r, ms)));
  const chunkMs = Math.min(options.chunkMs ?? WAIT_CHUNK_MS, WAIT_CHUNK_MS);
  const remaining = () => options.deadline === undefined ? Infinity : options.deadline - now();
  const pause = async (ms: number) => { const left = Math.min(ms, remaining()); if (left > 0) await sleep(left); };
  let cursor = options.after ?? 0;
  let failures = 0;
  const deliver = (event: AgentEvent) => {
    if (event.runId && event.runId !== runId) return false;
    if (typeof event.seq === "number" && event.seq > 0) {
      if (event.seq <= cursor) return false;
      cursor = event.seq;
    }
    options.onEvent?.(event);
    return true;
  };
  for (;;) {
    const left = Math.min(chunkMs, remaining());
    if (left <= 0) return { run: await handle.getRun(runId), cursor, timedOut: true };
    const started = now();
    let sawEnd = false;
    let dropped = false;
    try {
      for await (const event of handle.eventStream({ after: cursor, runId, signal: AbortSignal.timeout(left) })) {
        if (!deliver(event)) continue;
        failures = 0;
        if (isTerminalEvent(event)) { sawEnd = true; break; }
      }
    } catch (error) {
      if (isApiError(error)) throw error;
      if (!isAbort(error)) {
        // The socket dropped mid-stream: reconnect from the cursor, a bounded number of times in a row.
        if (++failures >= MAX_STREAM_FAILURES) throw error;
        dropped = true;
      }
    }
    let run = await handle.getRun(runId);
    // The terminal event can land before the run record flips: re-read it briefly instead of a new 45 s stream.
    if (sawEnd) {
      const until = now() + Math.min(SETTLE_POLL_MS, remaining());
      while (!TERMINAL.has(run.status) && now() < until) {
        await pause(500);
        run = await handle.getRun(runId);
      }
    }
    if (TERMINAL.has(run.status)) {
      // The run settled after the stream closed: read the events it wrote meanwhile (every page), so logs end complete.
      if (!sawEnd && options.onEvent) {
        for (let page = 0; page < 100; page++) {
          const events = await handle.events({ after: cursor, runId });
          const before = cursor;
          for (const event of events) deliver(event);
          if (!events.length || cursor === before) break;
        }
      }
      return { run, cursor, timedOut: false };
    }
    options.onChunk?.(run);
    // A stream that ended at once (not at the chunk's end) must not spin: back off, never past the deadline.
    if (dropped) await pause(Math.min(1_000 * 2 ** (failures - 1), 8_000));
    else if (now() - started < 1_000) await pause(1_000);
  }
}
