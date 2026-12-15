import type { RunReport } from "../pi/run-report-outbox.ts";
import type { Tenant } from "./context.ts";
import { TENANT_OTEL_JOB } from "./shared.ts";
import { FetchError, retry } from "../lib/reliable.ts";
import { drainSqlOutbox, outboxBackoffMs } from "../lib/sql-outbox.ts";

export const OTEL_QUEUE_SIZE = 1024;
export const OTEL_ATTEMPTS = 8;

export function ensureOtelSchema(sql: SqlStorage) {
  sql.exec(`
    CREATE TABLE IF NOT EXISTS otel_config (
      scope TEXT PRIMARY KEY, revision TEXT NOT NULL, configured_at INTEGER NOT NULL, endpoint TEXT NOT NULL, names TEXT NOT NULL,
      sealed_headers TEXT NOT NULL, failed INTEGER DEFAULT 0, dropped INTEGER DEFAULT 0,
      last_error TEXT, last_success INTEGER
    );
    CREATE TABLE IF NOT EXISTS otel_outbox (
      run_id TEXT PRIMARY KEY, agent_id TEXT NOT NULL, scope TEXT NOT NULL, revision TEXT NOT NULL,
      attempts INTEGER NOT NULL DEFAULT 0, next_attempt_at INTEGER NOT NULL
    ) WITHOUT ROWID;
    CREATE INDEX IF NOT EXISTS otel_due ON otel_outbox(next_attempt_at);
  `);
}

type Delivery = { run_id: string; agent_id: string; scope: string; revision: string; attempts: number };

// Called *before* the runs_index upsert, in its transaction. Both the slot release and report replay
// deliver terminal reports. Only the first terminal transition schedules a trace.
export function queueTrace(sql: SqlStorage, agent: string, report: RunReport, now: number): boolean {
  if (!["completed", "cancelled", "failed"].includes(report.status)) return false;
  const config = sql.exec<{ scope: string; revision: string; configured_at: number }>(
    `SELECT scope, revision, configured_at FROM otel_config WHERE scope IN ('', ?1)
      AND NOT EXISTS (SELECT 1 FROM runs_index WHERE run_id = ?2
        AND (last_seq >= ?3 OR status IN ('completed','cancelled','failed')))
      ORDER BY scope DESC LIMIT 1`, agent, report.runId, report.seq,
  ).toArray()[0];
  // Resolve the override first. A new collector must never receive old reports, even on delayed replay.
  if (!config || config.configured_at > (report.startedAt ?? report.at)) return false;
  if (sql.exec<{ n: number }>("SELECT count(*) n FROM otel_outbox").one().n >= OTEL_QUEUE_SIZE) {
    sql.exec("UPDATE otel_config SET dropped=dropped+1, last_error='queue full' WHERE scope=?", config.scope);
    return false;
  }
  return sql.exec(`INSERT OR IGNORE INTO otel_outbox(run_id, agent_id, scope, revision, next_attempt_at)
    VALUES (?, ?, ?, ?, ?)`, report.runId, agent, config.scope, config.revision, now).rowsWritten > 0;
}

export class PartialRejection extends Error {}

// Neither a transport exception nor an arbitrary response body is safe for a status read.
export function deliveryError(error: unknown) {
  if (error instanceof PartialRejection) return "collector rejected spans";
  return error instanceof FetchError ? error.status ? `HTTP ${error.status}` : error.kind : "export failed";
}

export async function drainTraces(sql: SqlStorage, send: (row: Delivery) => Promise<void>, now = Date.now()) {
  const rows = sql.exec<Delivery>("SELECT * FROM otel_outbox WHERE next_attempt_at <= ? ORDER BY next_attempt_at LIMIT 4", now).toArray();
  await drainSqlOutbox({
    sql, rows, table: "otel_outbox", keyWhere: "run_id = ? AND revision = ?", keyParams: r => [r.run_id, r.revision],
    now, stopping: () => false,
    async deliver(row, attempt) {
      // Crashing after claim also spends an attempt.
      if (attempt > OTEL_ATTEMPTS) throw new Error("attempt limit");
      await send(row);
      sql.exec("UPDATE otel_config SET last_success=? WHERE scope=? AND revision=?", Date.now(), row.scope, row.revision);
    },
    onFailure(row, attempt, error) {
      const drop = attempt >= OTEL_ATTEMPTS || error instanceof PartialRejection || (error instanceof FetchError && !error.retryable);
      sql.exec(`UPDATE otel_config SET failed=failed+1, dropped=dropped+?, last_error=? WHERE scope=? AND revision=?`,
        Number(drop), deliveryError(error), row.scope, row.revision);
      return drop ? "drop" : Date.now() + outboxBackoffMs(attempt - 1);
    },
  });
  return sql.exec<{ due: number | null }>("SELECT min(next_attempt_at) due FROM otel_outbox").one().due;
}

export function isOtelEnabled(sql: SqlStorage, agentId: string): boolean {
  try {
    return sql.exec("SELECT 1 FROM otel_config WHERE scope IN ('', ?) LIMIT 1", agentId).toArray().length > 0;
  } catch {
    return false;
  }
}

export function deleteDestination(sql: SqlStorage, scope: string) {
  sql.exec("DELETE FROM otel_outbox WHERE scope=?", scope);
  sql.exec("DELETE FROM otel_config WHERE scope=?", scope);
}

export function enqueueTrace(t: Tenant, agentId: string, report: RunReport, now: number) {
  try {
    if (!queueTrace(t.ctx.storage.sql, agentId, report, now)) return;
    // Persist the wake with the report. Re-arm after the enclosing transaction, outside the run's RPC.
    if ((t.alarmJobs.dueAt(TENANT_OTEL_JOB) ?? Infinity) > now) {
      t.alarmJobs.pushSync({ id: TENANT_OTEL_JOB, fn: TENANT_OTEL_JOB, time: now, retry: "retry" });
    }
    t.ctx.waitUntil(retry(() => t.alarmJobs.rearm(), {
      attempts: 3, baseMs: 25, retryOn: () => true, label: "OTLP alarm rearm",
    }).catch(() => console.warn("OTLP rearm failed")));
  } catch {
    console.warn("OTLP enqueue failed");
  }
}
