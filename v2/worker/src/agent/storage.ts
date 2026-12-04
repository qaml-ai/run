import * as Effect from "effect/Effect";
import { SqlStorageError } from "../effect/do-sqlite.ts";
import { PARENT_NOTIFY_SCHEMA } from "../pi/parent-notify-outbox.ts";
import { RUN_REPORT_SCHEMA } from "../pi/run-report-outbox.ts";
import { ensureRunSettlementColumn, SETTLEMENT_OUTBOX_SCHEMA } from "../pi/settlement-outbox.ts";

/**
 * A run whose tool call is parked on a signal (a child agent, a client's tool result, a webhook callback) holds no
 * invocation. It stays `running` while pi is idle, which the run watch would read as a stuck run and tick every
 * minute. Each park writes a row here (task id, run id, deadline) and removes it when the call wakes or is
 * cancelled; the watch leaves a run alone while it has a row, until the deadline plus PARK_WATCH_GRACE_MS, so a
 * wake that never comes is still reported.
 */
const PARKED_WAITS_SCHEMA = `
  CREATE TABLE IF NOT EXISTS parked_waits (
    task_id INTEGER PRIMARY KEY,
    run_id TEXT NOT NULL,
    kind TEXT NOT NULL,
    until_at INTEGER NOT NULL,
    call_id TEXT,
    detail TEXT
  );
`;

export const initializeAgentSql = Effect.fn("AgentStorage.initialize")((sql: SqlStorage) =>
  Effect.try({
    try: () => initialize(sql),
    catch: (cause) => new SqlStorageError({ cause }),
  }),
);

function initialize(sql: SqlStorage): void {
  sql.exec(`
    CREATE TABLE IF NOT EXISTS config (
      id INTEGER PRIMARY KEY CHECK (id = 1),
      config_json TEXT NOT NULL,
      updated_at INTEGER NOT NULL
    );
    CREATE TABLE IF NOT EXISTS pi_entry_meta (
      entry_id INTEGER PRIMARY KEY,
      run_id TEXT,
      meta_json TEXT,
      repo_commit TEXT
    );
    CREATE TABLE IF NOT EXISTS runs (
      id TEXT PRIMARY KEY,
      idempotency_key TEXT UNIQUE,
      status TEXT NOT NULL,
      while_running TEXT NOT NULL DEFAULT 'queue',
      prompt TEXT NOT NULL,
      output_schema_json TEXT,
      batched_into TEXT,
      text TEXT NOT NULL DEFAULT '',
      output_json TEXT,
      tool_calls_json TEXT NOT NULL DEFAULT '[]',
      files_changed_json TEXT NOT NULL DEFAULT '[]',
      usage_json TEXT NOT NULL DEFAULT '{"inputTokens":0,"outputTokens":0,"costUsd":0,"vmMs":0,"agentMs":0}',
      error_json TEXT,
      max_steps INTEGER NOT NULL DEFAULT 0,
      started_at INTEGER NOT NULL,
      ended_at INTEGER,
      baseline_entry_id INTEGER,
      pi_progress_json TEXT,
      agent_seg_started_at INTEGER,
      billing_model TEXT,
      billing_key_scope TEXT
    );
    CREATE INDEX IF NOT EXISTS idx_runs_status ON runs(status, started_at ASC);
    CREATE TABLE IF NOT EXISTS run_files (
      run_id TEXT PRIMARY KEY REFERENCES runs(id) ON DELETE CASCADE,
      files_json TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS events (
      seq INTEGER PRIMARY KEY AUTOINCREMENT,
      run_id TEXT,
      type TEXT NOT NULL,
      data_json TEXT NOT NULL,
      created_at INTEGER NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_events_run ON events(run_id, seq ASC);
    CREATE TABLE IF NOT EXISTS app_webhook_deliveries (
      id TEXT PRIMARY KEY,
      message_json TEXT NOT NULL,
      next_attempt_at INTEGER NOT NULL,
      attempts INTEGER NOT NULL DEFAULT 0,
      required INTEGER NOT NULL DEFAULT 1
    );
    CREATE INDEX IF NOT EXISTS idx_app_webhook_deliveries_due ON app_webhook_deliveries(next_attempt_at);
    CREATE TABLE IF NOT EXISTS pending_channel_replies (
      run_id TEXT PRIMARY KEY,
      message_json TEXT NOT NULL,
      created_at INTEGER NOT NULL
    );
    CREATE TABLE IF NOT EXISTS channel_run_watches (
      run_id TEXT PRIMARY KEY,
      channel_id TEXT NOT NULL,
      tenant_id TEXT NOT NULL,
      created_at INTEGER NOT NULL,
      stream INTEGER NOT NULL DEFAULT 0
    );
    CREATE TABLE IF NOT EXISTS inputs (
      id TEXT PRIMARY KEY,
      run_id TEXT NOT NULL,
      tool_call_id TEXT NOT NULL,
      kind TEXT NOT NULL,
      prompt_json TEXT NOT NULL,
      status TEXT NOT NULL,
      answer_json TEXT,
      pending_turn_json TEXT,
      expires_at INTEGER NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_inputs_run ON inputs(run_id, status);
    CREATE TABLE IF NOT EXISTS schedules (
      id TEXT PRIMARY KEY,
      interval_seconds INTEGER,
      cron_expr TEXT,
      time_zone TEXT,
      prompt TEXT NOT NULL,
      next_due_at INTEGER NOT NULL,
      enabled INTEGER NOT NULL DEFAULT 1
    );
    CREATE TABLE IF NOT EXISTS children (
      id TEXT PRIMARY KEY,
      child_agent_id TEXT NOT NULL,
      child_agent_key TEXT NOT NULL DEFAULT '',
      parent_run_id TEXT,
      status TEXT NOT NULL,
      result_json TEXT
    );
    CREATE TABLE IF NOT EXISTS workflow_runs (
      id TEXT PRIMARY KEY,
      scope TEXT NOT NULL,
      status TEXT NOT NULL,
      record_json TEXT NOT NULL,
      started_at INTEGER NOT NULL,
      ended_at INTEGER
    );
    CREATE INDEX IF NOT EXISTS idx_workflow_runs_scope ON workflow_runs(scope, status);
    CREATE TABLE IF NOT EXISTS step_cache (
      scope TEXT NOT NULL,
      step_key TEXT NOT NULL,
      result_json TEXT NOT NULL,
      created_at INTEGER NOT NULL,
      PRIMARY KEY (scope, step_key)
    );
    CREATE TABLE IF NOT EXISTS vm_session (
      branch TEXT PRIMARY KEY,
      vm_id TEXT NOT NULL,
      lease_expires_at INTEGER NOT NULL
    );
    CREATE TABLE IF NOT EXISTS runtime_kv (
      k TEXT PRIMARY KEY,
      v TEXT NOT NULL
    );
  `);
  sql.exec(SETTLEMENT_OUTBOX_SCHEMA);
  sql.exec(RUN_REPORT_SCHEMA);
  sql.exec(PARENT_NOTIFY_SCHEMA);
  sql.exec(PARKED_WAITS_SCHEMA);
  // NULL means a version from before header sealing wrote this configuration (V2-L16).
  addMissingColumns(sql, "config")("headers_sealed_by", "TEXT");
  // The sandbox policy the VM was booted under. An empty key means unrestricted and writable.
  addMissingColumns(sql, "vm_session")("policy_key", "TEXT NOT NULL DEFAULT ''");
  addMissingColumns(sql, "schedules")("time_zone", "TEXT");
  addMissingColumns(sql, "app_webhook_deliveries")("required", "INTEGER NOT NULL DEFAULT 1");

  const addRunColumn = addMissingColumns(sql, "runs");
  addRunColumn("spend_limit_usd", "REAL");
  addRunColumn("actor", "TEXT");
  // A queued turn recomputes the remaining session budget when it starts (#1439).
  addRunColumn("session_budget_usd", "REAL");
  addRunColumn("origin_json", "TEXT");
  addRunColumn("baseline_entry_id", "INTEGER");
  addRunColumn("pi_progress_json", "TEXT");
  addRunColumn("output_schema_retries", "INTEGER");
  addRunColumn("output_grade_json", "TEXT");
  addRunColumn("outcome_json", "TEXT");
  addRunColumn("billing_model", "TEXT");
  if (addRunColumn("billing_key_scope", "TEXT")) {
    sql.exec(`UPDATE runs SET billing_key_scope = (SELECT json_extract(config_json, '$.keyScope') FROM config WHERE id = 1)
      WHERE status IN ('queued', 'running', 'input_required')`);
  }
  addRunColumn("agent_seg_started_at", "INTEGER");
  ensureRunSettlementColumn(sql);
  addMissingColumns(sql, "pi_entry_meta")("repo_commit", "TEXT");
}

// The table, columns and declarations are migration literals above. Inspect each table once.
function addMissingColumns(sql: SqlStorage, table: string) {
  const existing = new Set(sql.exec<{ name: string }>(`PRAGMA table_info(${table})`).toArray().map(({ name }) => name));
  return (column: string, declaration: string): boolean => {
    if (existing.has(column)) return false;
    sql.exec(`ALTER TABLE ${table} ADD COLUMN ${column} ${declaration}`);
    existing.add(column);
    return true;
  };
}

export function readRuntimeValue(sql: SqlStorage, key: string): string | undefined {
  return sql.exec<{ v: string }>("SELECT v FROM runtime_kv WHERE k = ?1", key).toArray()[0]?.v;
}

export function writeRuntimeValue(sql: SqlStorage, key: string, value: string): void {
  sql.exec(
    "INSERT INTO runtime_kv (k, v) VALUES (?1, ?2) ON CONFLICT(k) DO UPDATE SET v = excluded.v",
    key, value,
  );
}
