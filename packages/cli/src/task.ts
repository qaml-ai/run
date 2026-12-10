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

const TERMINAL_EVENTS = new Set(["run_completed", "run_failed", "run_cancelled", "run_input_required", "run.completed", "run.failed", "run.cancelled", "run.input_required"]);

export function isTerminalEvent(event: AgentEvent) {
  return TERMINAL_EVENTS.has(event.type);
}

function isAbort(error: unknown) {
  const name = (error as { name?: string } | undefined)?.name;
  return name === "AbortError" || name === "TimeoutError";
}

export interface FollowResult { run: RunRecord; cursor: number; timedOut: boolean }

/**
 * Follow a run's events from `after` until it settles (or `deadline`, epoch ms), in chunks of at most 45 s: each
 * chunk reads the events SSE (`GET /events?after=<seq>&runId=`) and then the run itself. A stream that closes early
 * (a deploy, an evicted object) resumes from the last seq, so no event is printed twice.
 */
export async function followRun(handle: AgentHandle, runId: string, options: {
  after?: number; deadline?: number; onEvent?: (event: AgentEvent) => void; onChunk?: (run: RunRecord) => void;
  sleep?: (ms: number) => Promise<void>; now?: () => number;
}): Promise<FollowResult> {
  const now = options.now ?? Date.now;
  const sleep = options.sleep ?? (ms => new Promise<void>(r => setTimeout(r, ms)));
  let cursor = options.after ?? 0;
  for (;;) {
    const left = options.deadline === undefined ? WAIT_CHUNK_MS : Math.min(WAIT_CHUNK_MS, options.deadline - now());
    if (left <= 0) return { run: await handle.getRun(runId), cursor, timedOut: true };
    const started = now();
    const signal = AbortSignal.timeout(left);
    let sawEnd = false;
    try {
      for await (const event of handle.eventStream({ after: cursor, runId, signal })) {
        if (typeof event.seq === "number" && event.seq > cursor) cursor = event.seq;
        options.onEvent?.(event);
        if (isTerminalEvent(event)) { sawEnd = true; break; }
      }
    } catch (error) {
      if (!isAbort(error)) throw error;
    }
    const run = await handle.getRun(runId);
    if (TERMINAL.has(run.status)) {
      // The run settled after the stream closed: read the events it wrote meanwhile, so logs end complete.
      if (!sawEnd && options.onEvent) {
        for (const event of await handle.events({ after: cursor, runId })) {
          if (typeof event.seq === "number" && event.seq > cursor) cursor = event.seq;
          options.onEvent(event);
        }
      }
      return { run, cursor, timedOut: false };
    }
    options.onChunk?.(run);
    // A stream that ended at once (not at the chunk's end) must not spin: wait a little before the next one.
    if (now() - started < 1_000) await sleep(1_000);
  }
}
