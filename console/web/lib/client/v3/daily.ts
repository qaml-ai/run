import { SQL_MAX_QUERY_CHARS } from "../sql-limits";
import { midnight, ymd } from "../../local-day";
import type { AdmissionCounts, Bounds, SummaryEntry } from "../types";
import type * as Wire from "./wire";

// The SQL guard accepts single-quoted strings with doubled quotes. Keep identifiers static.
export const literal = (value: string) => "'" + value.replaceAll("'", "''") + "'";
export const timeFilter = ({ since, until }: Bounds) =>
  `ts >= '${new Date(since).toISOString()}' AND ts < '${new Date(until).toISOString()}'`;

// The outer WHERE clips the ends. Each WHEN ends at the next local midnight, even across DST.
function dayCase({ since, until }: Bounds) {
  let expression = "CASE";
  while (since < until) {
    const date = new Date(since);
    since = Math.min(+midnight(date, 1), until);
    expression += ` WHEN ts < '${new Date(since).toISOString()}' THEN '${ymd(date)}'`;
    if (expression.length > SQL_MAX_QUERY_CHARS) return;
  }
  return expression + " END AS day";
}

function where(window: Bounds, fields: Record<string, string | undefined>, statuses?: string, status = "status") {
  const clauses = [timeFilter(window)];
  for (const [column, value] of Object.entries(fields)) {
    if (value !== undefined) clauses.push(column + " = " + literal(value));
  }
  if (statuses) clauses.push(status + " IN (" + statuses.split(",").map(literal).join(", ") + ")");
  return clauses.join(" AND ");
}

export type RunDay = {
  day: string; runs: number; completed: number; failed: number; cancelled: number;
  people: number; actors: number; goal_hits_count: number; tool_errors: number; tool_steps: number;
  cost_usd: number; input_tokens: number; output_tokens: number; cache_read_tokens: number; cache_write_tokens: number;
};

// The runs table has only terminal ts. Count runs ending in the window, independently
// of the start-time index, including their goals and failed tool calls.
export function runDays(q: Wire.RunQuery) {
  // The SQL catalog has no current aliases, first-seen dates or indexed failure classifications.
  // Don't silently widen a filtered series when the index is the only source for its predicate.
  if (q.personFirstSeenSince !== undefined || q.personFirstSeenUntil !== undefined || q.errorLayer || q.errorCategory) return;
  const window = { since: q.since, until: q.until + 1 };
  const day = dayCase(window);
  if (!day) return;
  // A confirmed handoff counts as completed even if the terminal event recorded a failure.
  const status = q.handedOff === undefined ? "CASE WHEN handoff = TRUE THEN 'completed' ELSE status END"
    : q.handedOff ? "'completed'" : "status";
  const filters = where(window, {
    session_id: q.session, agent: q.agent, user_id: q.personId, actor: q.actor,
    model: q.model, config_hash: q.configHash, error_code: q.errorCode,
  }, q.status, status);
  // Aggregate before joining so multiple calls or goals cannot multiply the run counts or spend.
  const toolMatch = q.tool ? `, COUNT(CASE WHEN tool_name = ${literal(q.tool)} THEN 1 END) AS matched` : "";
  return `SELECT ${day}, COUNT(*) AS runs,
    COUNT(CASE WHEN ${status} = 'completed' THEN 1 END) AS completed,
    COUNT(CASE WHEN ${status} = 'failed' THEN 1 END) AS failed,
    COUNT(CASE WHEN ${status} = 'cancelled' THEN 1 END) AS cancelled,
    COUNT(DISTINCT NULLIF(user_id, '')) AS people, COUNT(DISTINCT NULLIF(actor, '')) AS actors,
    COALESCE(SUM(hits), 0) AS goal_hits_count,
    COALESCE(SUM(failures), 0) AS tool_errors, SUM(tool_call_count) AS tool_steps,
    SUM(cost_usd) AS cost_usd, SUM(input_tokens) AS input_tokens, SUM(output_tokens) AS output_tokens,
    SUM(cache_read_tokens) AS cache_read_tokens, SUM(cache_write_tokens) AS cache_write_tokens
    FROM runs
    LEFT JOIN (SELECT session_id AS hit_session, run_id AS hit_run, COUNT(*) AS hits FROM outcomes
      ${q.goal ? "WHERE goal_slug = " + literal(q.goal) : ""} GROUP BY 1, 2) AS goals ON session_id = hit_session AND run_id = hit_run
    LEFT JOIN (SELECT session_id AS tool_session, run_id AS tool_run, COUNT(*) AS failures${toolMatch} FROM calls
      WHERE call_kind = 'tool' AND ok = FALSE GROUP BY 1, 2) AS tools ON session_id = tool_session AND run_id = tool_run
    WHERE ${filters}
    ${q.handedOff === undefined ? "" : q.handedOff ? "AND handoff = TRUE" : "AND handoff = FALSE"}
    ${q.handedOff && q.errorCode ? "AND 1 = 0" : ""}
    ${q.handedOff === undefined && q.errorCode ? "AND (handoff IS NULL OR handoff = FALSE)" : ""}
    ${q.goalHit === undefined ? "" : q.goalHit ? "AND hits IS NOT NULL" : "AND hits IS NULL"}
    ${q.tool ? "AND matched > 0" : ""}
    GROUP BY 1`;
}

export function runDay(r: RunDay): SummaryEntry {
  return {
    key: r.day, runs: Number(r.runs), completed: Number(r.completed), failed: Number(r.failed), cancelled: Number(r.cancelled),
    active: 0, failureRate: r.failed / r.runs, distinctPeople: Number(r.people), distinctActors: Number(r.actors),
    goalHits: Number(r.goal_hits_count), toolErrors: Number(r.tool_errors), toolSteps: Number(r.tool_steps),
    costUsd: Number(r.cost_usd), inputTokens: Number(r.input_tokens), outputTokens: Number(r.output_tokens),
    cacheReadTokens: Number(r.cache_read_tokens), cacheWriteTokens: Number(r.cache_write_tokens),
    durationMs: { p50: null, p90: null }, firstTokenMs: { p50: null, p90: null },
  };
}

export type AdmissionDay = {
  day: string; events: number; refused: number; queued: number; expired: number;
  avg_wait_ms: number | null; max_wait_ms: number | null;
};

export function admissionDays(q: Wire.AdmissionQuery) {
  const window = { since: q.since, until: q.until + 1 };
  const day = dayCase(window);
  if (!day) return;
  // The admission stream puts kind in status, origin in model and the queue wait in duration_ms.
  // v3 SQL renames columns but the stream still stores the original origin and kind values.
  const model = q.origin === "session" ? "agent" : q.origin;
  const kinds = q.kind?.split(",").map(k => k === "session_busy" ? "agent_busy" : k).join(",");
  const filters = where(window, { session_id: q.session, actor: q.actor?.trim(), model }, kinds);
  const wait = "CASE WHEN status IN ('dequeued', 'queue_expired') THEN duration_ms END";
  return `SELECT ${day}, COUNT(*) AS events,
    COUNT(CASE WHEN status NOT IN ('queued', 'dequeued', 'queue_expired') THEN 1 END) AS refused,
    COUNT(CASE WHEN status = 'queued' THEN 1 END) AS queued,
    COUNT(CASE WHEN status = 'queue_expired' THEN 1 END) AS expired,
    AVG(${wait}) AS avg_wait_ms, MAX(${wait}) AS max_wait_ms
    FROM admission_events WHERE ${filters} GROUP BY 1`;
}

export function admissionDay(r: AdmissionDay): AdmissionCounts & { key: string } {
  return {
    key: r.day, events: Number(r.events), refused: Number(r.refused), queued: Number(r.queued), expired: Number(r.expired),
    avgWaitMs: r.avg_wait_ms == null ? null : Math.round(r.avg_wait_ms),
    maxWaitMs: r.max_wait_ms == null ? null : Number(r.max_wait_ms), p90WaitMs: null,
  };
}
