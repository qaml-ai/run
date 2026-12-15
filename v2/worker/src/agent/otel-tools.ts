// The analytics pipeline is optional and removes acknowledged records. Retain tool timing
// beside opted-in runs so a later OTLP retry can reproduce the same spans.
export const OTEL_TOOLS_SCHEMA = `
  CREATE TABLE IF NOT EXISTS otel_tools (
    run_id TEXT NOT NULL REFERENCES runs(id) ON DELETE CASCADE,
    tool_id TEXT NOT NULL, name TEXT NOT NULL, started INTEGER NOT NULL, ended INTEGER, ok INTEGER,
    PRIMARY KEY (run_id, tool_id)
  ) WITHOUT ROWID`;

type Tool = { callId: string; name: string; ok?: boolean };

export function captureTool(sql: SqlStorage, runId: string, call: Tool) {
  try {
    const now = Date.now();
    // Progress replay fills gaps for blocked tools but cannot overwrite an observed completion.
    sql.exec(`INSERT INTO otel_tools(run_id, tool_id, name, started, ended, ok)
      VALUES (?, ?, ?, ?, ?, ?) ON CONFLICT(run_id, tool_id) DO UPDATE SET
        ended=excluded.ended, ok=excluded.ok
        WHERE otel_tools.ended IS NULL AND excluded.ended IS NOT NULL`,
      runId, call.callId, call.name, now, call.ok === undefined ? null : now,
      call.ok === undefined ? null : Number(call.ok));
  } catch {
    console.warn({ event: "otel_tool_capture_failed", runId });
  }
}
