import type { RunReport } from "../pi/run-report-outbox.ts";

// V2-L44. Schema setup, destination checks and deletion run without loading the exporter.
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

export function isTerminalReport(report: RunReport): boolean {
  return ["completed", "cancelled", "failed"].includes(report.status);
}
