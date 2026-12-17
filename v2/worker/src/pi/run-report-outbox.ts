import { finalTool } from "../v3/handoff.ts";
import { recordCamelRunAnalytics } from "../analytics.ts";
import { DEFAULT_OUTBOX_CLAIM_MS, outboxBackoffMs } from "../lib/sql-outbox.ts";
import { getTenantStub } from "../tenant-rpc.ts";
import type { Env, RunStatus } from "../types.ts";

// V2-L14. The primary key is the table's storage key, so an insert or delete writes one row.
export const RUN_REPORT_SCHEMA = `
  CREATE TABLE IF NOT EXISTS run_reports (
    run_id TEXT PRIMARY KEY,
    seq INTEGER NOT NULL,
    status TEXT NOT NULL,
    at INTEGER NOT NULL,
    error_code TEXT,
    provider_error TEXT,
    meta_json TEXT,
    created_at INTEGER NOT NULL,
    next_attempt_at INTEGER NOT NULL,
    attempts INTEGER NOT NULL DEFAULT 0
  ) WITHOUT ROWID
`;

export interface RunReport {
  runId: string;
  seq: number;
  status: Exclude<RunStatus, "queued">;
  at: number;
  errorCode?: string;
  providerError?: string;
  startedAt?: number;
  endedAt?: number;
  durationMs?: number;
  costUsd?: number;
  inputTokens?: number;
  outputTokens?: number;
  cacheReadTokens?: number;
  cacheWriteTokens?: number;
  vmMs?: number;
  agentMs?: number;
  firstTokenMs?: number;
  firstToolMs?: number;
  toolCallCount?: number;
  toolErrorCount?: number;
  filesChangedCount?: number;
  model?: string;
  definitionSlug?: string;
  configHash?: string;
  billingMode?: string;
  failedTools?: string[];
  title?: string;
  actor?: string;
  experimentId?: string;
  experimentArm?: "control" | "candidate";
  outcomeId?: string;
  outcomeResult?: string;
  finalTool?: { tool: string; callId: string; at: number };
  succeededTools?: string[];
}

const numericFields = ["startedAt", "endedAt", "durationMs", "costUsd", "inputTokens", "outputTokens", "cacheReadTokens", "cacheWriteTokens", "vmMs", "agentMs", "firstTokenMs", "firstToolMs", "toolCallCount", "toolErrorCount", "filesChangedCount"] as const;
const textFields = ["model", "definitionSlug", "configHash", "billingMode"] as const;

const lifecycle = new Map<string, RunReport["status"]>([
  ["run_started", "running"], ["run_resumed", "running"], ["input_required", "input_required"],
  ["run_completed", "completed"], ["run_failed", "failed"], ["run_cancelled", "cancelled"],
]);
const statuses = new Set(lifecycle.values());
const MAX_AGE_MS = 7 * 24 * 3_600_000;
const BATCH = 20;

function bounded(value: unknown, max: number) {
  return typeof value === "string" && value.length <= max;
}

export function isRunReport(value: unknown): value is RunReport {
  if (!value || typeof value !== "object") return false;
  const r = value as Partial<RunReport>;
  return typeof r.runId === "string" && typeof r.seq === "number" && Number.isSafeInteger(r.seq) && r.seq >= 1 &&
    !!r.status && statuses.has(r.status) && Number.isSafeInteger(r.at) &&
    numericFields.every(k => r[k] === undefined || Number.isFinite(r[k])) &&
    textFields.every(k => r[k] === undefined || typeof r[k] === "string") &&
    (r.failedTools === undefined || (Array.isArray(r.failedTools) && r.failedTools.length <= 64 &&
      r.failedTools.every(name => bounded(name, 128)))) &&
    (r.actor === undefined || bounded(r.actor, 200)) &&
    ((r.experimentId === undefined && r.experimentArm === undefined) ||
      (typeof r.experimentId === "string" && (r.experimentArm === "control" || r.experimentArm === "candidate"))) &&
    (r.outcomeId === undefined || bounded(r.outcomeId, 128)) &&
    (r.outcomeResult === undefined || bounded(r.outcomeResult, 32)) &&
    (r.finalTool === undefined || (!!r.finalTool && (r.status === "completed" || r.status === "failed") &&
      typeof r.finalTool.tool === "string" && r.finalTool.at === r.endedAt &&
      typeof r.finalTool.callId === "string" && !!r.finalTool.callId && Number.isSafeInteger(r.finalTool.at))) &&
    (r.succeededTools === undefined || (Array.isArray(r.succeededTools) && r.succeededTools.length <= 64 &&
      r.succeededTools.every(name => bounded(name, 128)))) &&
    (r.errorCode === undefined || typeof r.errorCode === "string") &&
    (r.providerError === undefined || typeof r.providerError === "string");
}

export function enqueueRunReport(
  sql: SqlStorage, runId: string, seq: number, event: string, at: number, error: unknown,
): boolean {
  const status = lifecycle.get(event);
  if (!status) return false;
  const detail = error as { code?: unknown; providerError?: unknown } | null;
  const code = (status === "failed" || status === "cancelled") && typeof detail?.code === "string"
    ? detail.code.slice(0, 64) : null;
  const provider = status === "failed" && code === "model_error" && typeof detail?.providerError === "string"
    ? detail.providerError.slice(0, 64) : null;
  let receipt: RunReport["finalTool"];
  let failedToolsJson: string | null = null;
  if (status === "completed" || status === "failed" || status === "cancelled") {
    const failed = new Set<string>();
    const runRow = sql.exec<{ tool_calls_json: string; ended_at: number | null }>(
      "SELECT tool_calls_json, ended_at FROM runs WHERE id = ? AND batched_into IS NULL",
      runId,
    ).toArray()[0];
    if (runRow?.tool_calls_json) {
      try {
        const calls = JSON.parse(runRow.tool_calls_json) as Array<{ name?: unknown; ok?: unknown }>;
        if (Array.isArray(calls)) {
          receipt = finalTool(status, runRow.ended_at, calls);
          for (const call of calls) {
            if (call && (call.ok === false || call.ok === 0) && typeof call.name === "string" && call.name) {
              failed.add(call.name.slice(0, 128));
            }
          }
        }
      } catch { /* Ignore malformed tool_calls_json. */ }
    }
    try {
      for (const row of sql.exec<{ payload_json: string }>(
        "SELECT payload_json FROM obs_pending_records WHERE run_id = ? AND stream = 'errors'",
        runId,
      ).toArray()) {
        try {
          const toolName = (JSON.parse(row.payload_json) as { tool_name?: unknown }).tool_name;
          if (typeof toolName === "string" && toolName) failed.add(toolName.slice(0, 128));
        } catch { /* Ignore malformed pending error payload. */ }
      }
    } catch (err) {
      // Older agents may not have the optional capture table.
      if (!/no such table: obs_pending_records\b/i.test(String(err))) throw err;
    }
    if (failed.size > 0) failedToolsJson = JSON.stringify([...failed].slice(0, 64));
  }
  // Claim the first attempt in the event's own write. Only this isolate can send it immediately.
  // A cancel event carries no error; its code ("cancelled", "superseded") is on the run row, written first.
  // Project bounded dimensions and measurements. Never copy raw event, error or usage JSON.
  return sql.exec(
    `INSERT INTO run_reports (run_id, seq, status, at, error_code, provider_error, created_at, next_attempt_at, meta_json)
     SELECT ?1, ?2, ?3, ?4,
       CASE WHEN ?3 IN ('failed', 'cancelled') THEN COALESCE(?5,
         CASE WHEN json_valid(error_json) AND json_type(error_json, '$.code') = 'text'
           THEN substr(json_extract(error_json, '$.code'), 1, 64) END) END,
       ?6, ?4, ?7,
       json_patch('{}', json_object(
         'title', runs.title,
         'finalTool', json(?9),
         'actor', CASE WHEN actor IS NOT NULL AND trim(actor) != '' THEN substr(trim(actor), 1, 200) END,
         'experimentId', experiment_id, 'experimentArm', experiment_arm,
         'outcomeId', CASE WHEN outcome_json IS NOT NULL AND json_valid(outcome_json) AND json_type(outcome_json, '$.id') = 'text'
           THEN substr(json_extract(outcome_json, '$.id'), 1, 128) END,
         'outcomeResult', CASE WHEN outcome_json IS NOT NULL AND json_valid(outcome_json)
           AND json_type(outcome_json, '$.evaluations[#-1].result') = 'text'
           THEN substr(json_extract(outcome_json, '$.evaluations[#-1].result'), 1, 32) END,
         -- V2-L43: restore the JSON subtype after the scalar subquery so json_object embeds an array.
         'succeededTools', json(CASE WHEN ?3 IN ('completed', 'failed', 'cancelled') THEN
           (SELECT CASE WHEN count(*) > 0 THEN json_group_array(name) END FROM (
             SELECT DISTINCT substr(json_extract(value, '$.name'), 1, 128) AS name FROM json_each(tool_calls_json)
             WHERE json_extract(value, '$.ok') = 1 AND json_type(value, '$.name') = 'text' LIMIT 64)) END),
         'startedAt', started_at, 'endedAt', ended_at, 'durationMs', max(0, ended_at - started_at),
         'model', coalesce(billing_model, json_extract(config_json, '$.model')),
         'definitionSlug', json_extract(config_json, '$.definition'), 'configHash', config_hash,
         'billingMode', CASE WHEN json_extract(usage_json, '$.byok') THEN 'byok' ELSE 'platform' END,
         'costUsd', json_extract(usage_json, '$.costUsd'),
         'inputTokens', json_extract(usage_json, '$.inputTokens'),
         'outputTokens', json_extract(usage_json, '$.outputTokens'),
         'cacheReadTokens', json_extract(usage_json, '$.cacheReadTokens'),
         'cacheWriteTokens', json_extract(usage_json, '$.cacheWriteTokens'),
         'vmMs', json_extract(usage_json, '$.vmMs'), 'agentMs', json_extract(usage_json, '$.agentMs'),
         'firstTokenMs', json_extract(usage_json, '$.firstTokenMs'),
         'firstToolMs', json_extract(usage_json, '$.firstToolMs'),
         'toolCallCount', json_array_length(tool_calls_json),
         'toolErrorCount', (SELECT count(*) FROM json_each(tool_calls_json) WHERE json_extract(value, '$.ok') = 0),
         'failedTools', CASE WHEN ?8 IS NOT NULL THEN json(?8) END,
         'filesChangedCount', json_array_length(files_changed_json)
       ))
     -- SQLite keeps the first column of each name. Older runs schemas get NULL defaults.
     FROM (SELECT *, NULL AS title, NULL AS actor, NULL AS outcome_json, NULL AS experiment_id, NULL AS experiment_arm FROM runs) runs
     LEFT JOIN config ON config.id = 1 WHERE runs.id = ?1 AND batched_into IS NULL
     ON CONFLICT(run_id) DO UPDATE SET seq = excluded.seq, status = excluded.status, at = excluded.at,
       error_code = excluded.error_code, provider_error = excluded.provider_error, created_at = excluded.created_at,
       meta_json = excluded.meta_json, next_attempt_at = excluded.next_attempt_at, attempts = 0 WHERE excluded.seq > run_reports.seq`,
    runId, seq, status, at, code, provider, at + DEFAULT_OUTBOX_CLAIM_MS, failedToolsJson, receipt ? JSON.stringify(receipt) : null,
  ).rowsWritten > 0;
}

export function runReportDueAt(sql: SqlStorage): number | null {
  return sql.exec<{ due: number | null }>("SELECT MIN(next_attempt_at) AS due FROM run_reports").one().due;
}

type Row = {
  run_id: string; seq: number; status: RunReport["status"]; at: number;
  meta_json: string | null;
  error_code: string | null; provider_error: string | null; next_attempt_at: number; attempts: number;
};

function rowToRunReport(row: Row): RunReport {
  return {
    ...(row.meta_json ? JSON.parse(row.meta_json) : {}),
    runId: row.run_id, seq: row.seq, status: row.status, at: row.at,
    ...(row.error_code ? { errorCode: row.error_code } : {}),
    ...(row.provider_error ? { providerError: row.provider_error } : {}),
  };
}

export function peekRunReport(sql: SqlStorage, runId: string): RunReport | null {
  const row = sql.exec<Row>(
    "SELECT * FROM run_reports WHERE run_id = ?1 LIMIT 1",
    runId,
  ).toArray()[0];
  return row ? rowToRunReport(row) : null;
}

export function ackRunReport(sql: SqlStorage, runId: string, seq: number): boolean {
  return sql.exec("DELETE FROM run_reports WHERE run_id = ?1 AND seq = ?2", runId, seq).rowsWritten > 0;
}

/** Single-flight caller. firstNewSeq identifies the first claim made by this isolate (seq survives resets). */
export async function deliverRunReports(
  env: Env, sql: SqlStorage, cfg: { id: string; tenantId: string }, firstNewSeq: number | null,
  stopping: () => boolean, now = Date.now(),
): Promise<{ full: boolean; retry: boolean }> {
  const cutoff = now - MAX_AGE_MS;
  const dropped = sql.exec<{ run_id: string; status: string }>(
    `DELETE FROM run_reports WHERE run_id IN (SELECT run_id FROM run_reports WHERE created_at < ? LIMIT ${BATCH})
     RETURNING run_id, status`, cutoff,
  ).toArray();
  for (const row of dropped) {
    console.warn({ event: "run_report_dropped", agentId: cfg.id, runId: row.run_id, status: row.status });
  }
  const rows = sql.exec<Row>(
    `SELECT * FROM run_reports WHERE created_at >= ?1
       AND (next_attempt_at <= ?2 OR (attempts = 0 AND seq >= ?3)) ORDER BY seq LIMIT ${BATCH}`,
    cutoff, now, firstNewSeq,
  ).toArray();
  let full = rows.length === BATCH || dropped.length === BATCH;
  if (!rows.length) return { full, retry: false };
  for (const row of rows) {
    if (row.next_attempt_at <= now) {
      sql.exec("UPDATE run_reports SET next_attempt_at = ? WHERE run_id = ?", now + DEFAULT_OUTBOX_CLAIM_MS, row.run_id);
    }
  }
  const reports = rows.map(rowToRunReport);

  const start = Date.now();
  let failed = false;
  let errorCode: string | undefined;
  try {
    await getTenantStub(env, cfg.tenantId).reportRunStates(cfg.id, reports);
  } catch (error) {
    failed = true;
    const code = (error as { code?: unknown } | null)?.code;
    errorCode = typeof code === "string" ? code : undefined;
  }
  recordCamelRunAnalytics(env, {
    event: "run_report_flush", tenantId: cfg.tenantId, agentId: cfg.id,
    status: failed ? "error" : "completed", errorCode, durationMs: Date.now() - start, itemCount: rows.length,
  });
  if (!stopping()) {
    const finished = Date.now();
    if (failed) {
      // One retry time for everything waiting, so a long outage (an old TenantDO) is one wake per retry, not one
      // per run: a failure joins the latest retry already waiting among the rows not sent now.
      const waiting = sql.exec<{ next: number | null }>(
        `SELECT MAX(next_attempt_at) AS next FROM run_reports
         WHERE attempts > 0 AND run_id NOT IN (SELECT value FROM json_each(?))`,
        JSON.stringify(rows.map(row => row.run_id)),
      ).one().next ?? 0;
      const next = Math.max(waiting, finished + outboxBackoffMs(Math.max(...rows.map(row => row.attempts))));
      for (const row of rows) {
        sql.exec("UPDATE run_reports SET attempts = attempts + 1, next_attempt_at = ? WHERE run_id = ? AND seq = ?",
          next, row.run_id, row.seq);
      }
      sql.exec("UPDATE run_reports SET next_attempt_at = ?1 WHERE attempts > 0 AND next_attempt_at < ?1", next);
    } else {
      for (const row of rows) sql.exec("DELETE FROM run_reports WHERE run_id = ? AND seq = ?", row.run_id, row.seq);
      // The TenantDO answers again: whatever waits on a backoff goes now, so the caller re-arms the alarm.
      const backlog = sql.exec("UPDATE run_reports SET next_attempt_at = ?1 WHERE attempts > 0 AND next_attempt_at > ?1", finished);
      if (backlog.rowsWritten > 0) full = true;
    }
  }
  return { full, retry: failed };
}
