// AgentDO schema (ensureSql), config, the pi engine and alarm-job failure reporting.
// Moved verbatim from the AgentDO class: each function takes the instance as `t` (see ./context.ts).
import type { Agent } from "./context.ts";
import { scheduleKeepResident } from "./maintenance.ts";
import { recordCamelRunAnalytics } from "../analytics.ts";
import type { AlarmJob } from "../lib/alarm-jobs.ts";
import { PARENT_NOTIFY_SCHEMA } from "../pi/parent-notify-outbox.ts";
import { PiAgentEngine } from "../pi/agent-engine.ts";
import { ensureRunSettlementColumn, SETTLEMENT_OUTBOX_SCHEMA } from "../pi/settlement-outbox.ts";
import { RUN_REPORT_SCHEMA } from "../pi/run-report-outbox.ts";
import { ApiError, type AgentConfig } from "../types.ts";
import { headerSealState, needsHeaderSealing, openConfigHeaders, sealConfigHeaders } from "../lib/tool-header-seal.ts";
import { MEMORY_SYNC_JOB } from "./shared.ts";

/**
 * A run whose tool call is parked on a signal (a child agent, a client's tool result, a webhook callback) holds no
 * invocation. It stays `running` while pi is idle, which the run watch would read as a stuck run and tick every
 * minute. Each park writes a row here (task id, run id, deadline) and removes it when the call wakes or is
 * cancelled; the watch leaves a run alone while it has a row, until the deadline plus PARK_WATCH_GRACE_MS, so a
 * wake that never comes is still reported.
 */
export const PARKED_WAITS_SCHEMA = `
  CREATE TABLE IF NOT EXISTS parked_waits (
    task_id INTEGER PRIMARY KEY,
    run_id TEXT NOT NULL,
    kind TEXT NOT NULL,
    until_at INTEGER NOT NULL,
    call_id TEXT,
    detail TEXT
  );
`;

/** An answered tool call's row stays this long (longer than a callback token lives), so a retried callback is a duplicate. */
export const PARKED_TOMBSTONE_MS = 25 * 3_600_000;

export function reportAlarmJobFailure(t: Agent, event: "alarm_job_dropped" | "alarm_job_failing", job: AlarmJob, failures: number, error: unknown): void {
  const message = error instanceof Error ? error.message : String(error);
  console.error({ message: event === "alarm_job_dropped" ? "Alarm job dropped" : "Alarm job failing", event, jobId: job.id, fn: job.fn, failures, error: message });
  const cfg = t.readConfigOrNull();
  recordCamelRunAnalytics(t.env, {
    event,
    tenantId: cfg?.tenantId ?? "",
    agentId: cfg?.id ?? "",
    errorCode: job.fn,
    errorSummary: `${job.id} failed ${failures} times in a row: ${message}`,
  });
}

export function ensurePiEngine(t: Agent): PiAgentEngine {
  if (!t.piEngine) {
    t.piEngine = new PiAgentEngine({
      alarmJobs: t.alarmJobs,
      env: t.env,
      ctx: t.ctx,
      getConfig: () => t.requireConfig(),
      readConfigOrNull: () => t.readConfigOrNull(),
      isDestroying: () => t.destroying,
      ensureAgentRepository: () => t.ensureAgentRepository(),
      ensureAgentLineage: () => t.ensureAgentLineage(),
      hasWebSocketTool: (name: string) => t.findSocketForTool(name) !== null,
      dispatchWebSocketTool: (name, args, callId, onSocket) =>
        t.dispatchWebSocketTool(name, args, callId, onSocket),
      recordAndBroadcastEvent: (runId, type, data) =>
        t.recordAndBroadcastEvent(runId, type, data),
      broadcastEphemeralEvent: (runId, type, data) =>
        t.broadcastEphemeralEvent(runId, type, data),
      hasEventSubscribers: () => t.ctx.getWebSockets().length > 0 || t.activeRunStreamsToChannel(),
      enqueueAppWebhook: (tenantId, eventType, payload, options) =>
        t.enqueueAppWebhook(tenantId, eventType, payload, options?.retry ?? true, false, options?.eventId, options?.outlivesAgent === true),
      scheduleNextAlarm: () => t.scheduleNextAlarm(),
      materializeRunRecord: (runId) => t.materializeRunRecord(runId),
      recordTerminalRunAnalytics: (runId) => t.recordTerminalRunAnalytics(runId),
      waitForRunSettlement: (runId) => t.waitForRunSettlement(runId),
      notifyRunWaiters: (runId) => t.notifyRunWaiters(runId),
      setActiveRunId: (runId) => {
        t.activeRunId = runId;
      },
      getActiveRunId: () => t.activeRunId,
      onRunTerminalInTx: (runId, replyText) => {
        t.flushPendingChannelReplyInTx(runId, replyText);
      },
      onRunSettled: (runId) => {
        if (t.destroying || !t.sqlReady) return;
        // The object stays resident while the agent's VM does (agent/maintenance.ts KEEP_RESIDENT_JOB).
        scheduleKeepResident(t);
        t.ensurePiEngine().harness.noteRunSettled();
        // Ephemeral browser sessions of the run close; its browser tokens leave every session.
        t.ctx.waitUntil(t.ensurePiEngine().browserSessions().onRunSettled(runId).catch(() => {}));
        const rec = t.materializeRunRecordOrNull(runId);
        if (rec) {
          t.flushPendingChannelReply(runId, rec.text);
          const followerIds = t.followerIdsFor(runId);
          if (followerIds.length > 0) {
            t.finalizeFollowers(rec, followerIds);
            for (const fid of followerIds) {
              t.flushPendingChannelReply(fid, rec.text);
              t.notifyRunWaiters(fid);
            }
          }
        }
        if (!t.destroying && t.sqlReady) {
          if (t.parkedWaitsExist()) {
            // Rows still parked go with the run; tombstones of answered calls stay as long as a callback's token can.
            t.ctx.storage.sql.exec(
              `DELETE FROM parked_waits WHERE (run_id = ?1 AND until_at >= 0) OR (until_at < 0 AND until_at > ?2)`,
              runId,
              -(Date.now() - PARKED_TOMBSTONE_MS),
            );
          }
          t.ctx.waitUntil(t.drainRunQueue());
          t.ctx.waitUntil(t.drainParentNotifications());
          // A Managed Agents session's memory stores: the turn's writes go to the stores (compat/anthropic/memory.ts).
          if (t.readMemoryMounts()) {
            t.ctx.waitUntil(t.alarmJobs.push({ id: MEMORY_SYNC_JOB, fn: MEMORY_SYNC_JOB, time: Date.now(), retry: "retry" }).catch(() => {}));
          }
        }
      },
      markParked: (taskId, runId, kind, untilAt, extra) => {
        t.mayHaveParkedWaits = true;
        t.ctx.storage.sql.exec(
          `INSERT OR REPLACE INTO parked_waits (task_id, run_id, kind, until_at, call_id, detail) VALUES (?1, ?2, ?3, ?4, ?5, ?6)`,
          taskId, runId, kind, untilAt, extra?.callId ?? null, extra?.detail ?? null,
        );
        // MONEY: a parked run is not metered as agent time.
        t.piEngine?.syncAgentTimeToParks(runId);
      },
      clearParked: (taskId, answered) => {
        if (!t.parkedWaitsExist()) return;
        const parkedRunId = t.ctx.storage.sql
          .exec<{ run_id: string }>(`SELECT run_id FROM parked_waits WHERE task_id = ?1`, taskId)
          .toArray()[0]?.run_id;
        // An answered tool call keeps a tombstone (`until_at` = minus the time it was answered), so a repeated callback
        // or client result is recognised as a duplicate.
        if (answered) {
          t.ctx.storage.sql.exec(
            `UPDATE parked_waits SET until_at = ?2 WHERE task_id = ?1 AND call_id IS NOT NULL`,
            taskId,
            -Date.now(),
          );
        } else {
          t.ctx.storage.sql.exec(`DELETE FROM parked_waits WHERE task_id = ?1`, taskId);
        }
        // MONEY: the last park of the run waking reopens its agent-time segment.
        if (parkedRunId) t.piEngine?.syncAgentTimeToParks(parkedRunId);
      },
      runWorkflow: (body) => t.executeWorkflowInternal(body, true),
      failRunsForCrashLoop: (strikes) => t.failRunsForCrashLoop(strikes),
    });
  }
  return t.piEngine;
}

/**
 * Run versions for `getRunState({ since })` (agent/runs.ts): one counter, and triggers that give a run the next value
 * whenever its row or one of its inputs is inserted, updated or deleted. Every writer is covered, whatever its SQL.
 * The update trigger skips its own write (recursive triggers are off; the WHEN also guards it).
 */
const RUN_VERSION_SCHEMA = `
  CREATE TABLE IF NOT EXISTS run_version (id INTEGER PRIMARY KEY CHECK (id = 1), v INTEGER NOT NULL);
  INSERT OR IGNORE INTO run_version (id, v) VALUES (1, 0);
  CREATE TRIGGER IF NOT EXISTS runs_version_insert AFTER INSERT ON runs BEGIN
    UPDATE run_version SET v = v + 1 WHERE id = 1;
    UPDATE runs SET row_version = (SELECT v FROM run_version WHERE id = 1) WHERE rowid = NEW.rowid;
  END;
  CREATE TRIGGER IF NOT EXISTS runs_version_update AFTER UPDATE ON runs WHEN NEW.row_version IS OLD.row_version BEGIN
    UPDATE run_version SET v = v + 1 WHERE id = 1;
    UPDATE runs SET row_version = (SELECT v FROM run_version WHERE id = 1) WHERE rowid = NEW.rowid;
  END;
  CREATE TRIGGER IF NOT EXISTS inputs_version_insert AFTER INSERT ON inputs BEGIN
    UPDATE run_version SET v = v + 1 WHERE id = 1;
    UPDATE runs SET row_version = (SELECT v FROM run_version WHERE id = 1) WHERE id = NEW.run_id;
  END;
  CREATE TRIGGER IF NOT EXISTS inputs_version_update AFTER UPDATE ON inputs BEGIN
    UPDATE run_version SET v = v + 1 WHERE id = 1;
    UPDATE runs SET row_version = (SELECT v FROM run_version WHERE id = 1) WHERE id IN (NEW.run_id, OLD.run_id);
  END;
  CREATE TRIGGER IF NOT EXISTS inputs_version_delete AFTER DELETE ON inputs BEGIN
    UPDATE run_version SET v = v + 1 WHERE id = 1;
    UPDATE runs SET row_version = (SELECT v FROM run_version WHERE id = 1) WHERE id = OLD.run_id;
  END;
`;

export function ensureSql(t: Agent): void {
  if (t.sqlReady) return;
  t.ctx.storage.sql.exec(`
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
  t.ctx.storage.sql.exec(SETTLEMENT_OUTBOX_SCHEMA);
  t.ctx.storage.sql.exec(RUN_REPORT_SCHEMA);
  t.ctx.storage.sql.exec(PARENT_NOTIFY_SCHEMA);
  t.ctx.storage.sql.exec(PARKED_WAITS_SCHEMA);
  const configColumns = t.ctx.storage.sql.exec<{ name: string }>("PRAGMA table_info(config)").toArray();
  if (!configColumns.some((column) => column.name === "headers_sealed_by")) {
    // `headerSealState` of config_json: the key ids that sealed its header values, "plain" while any is plain,
    // "" none. NULL: written by code from before sealing (V2-L16), not yet checked.
    t.ctx.storage.sql.exec("ALTER TABLE config ADD COLUMN headers_sealed_by TEXT");
  }
  const vmSessionColumns = t.ctx.storage.sql.exec<{ name: string }>("PRAGMA table_info(vm_session)").toArray();
  if (!vmSessionColumns.some((column) => column.name === "policy_key")) {
    // `sandboxPolicyKey` of the policy the cached VM was booted under ("": unrestricted and writable).
    t.ctx.storage.sql.exec("ALTER TABLE vm_session ADD COLUMN policy_key TEXT NOT NULL DEFAULT ''");
  }
  const scheduleColumns = t.ctx.storage.sql.exec<{ name: string }>("PRAGMA table_info(schedules)").toArray();
  if (!scheduleColumns.some((column) => column.name === "time_zone")) {
    t.ctx.storage.sql.exec("ALTER TABLE schedules ADD COLUMN time_zone TEXT");
  }
  const deliveryColumns = t.ctx.storage.sql.exec<{ name: string }>("PRAGMA table_info(app_webhook_deliveries)").toArray();
  if (!deliveryColumns.some((column) => column.name === "required")) {
    t.ctx.storage.sql.exec("ALTER TABLE app_webhook_deliveries ADD COLUMN required INTEGER NOT NULL DEFAULT 1");
  }
  const runColumns = t.ctx.storage.sql.exec<{ name: string }>("PRAGMA table_info(runs)").toArray();
  if (!runColumns.some((column) => column.name === "spend_limit_usd")) {
    t.ctx.storage.sql.exec("ALTER TABLE runs ADD COLUMN spend_limit_usd REAL");
  }
  if (!runColumns.some((column) => column.name === "actor")) {
    t.ctx.storage.sql.exec("ALTER TABLE runs ADD COLUMN actor TEXT");
  }
  if (!runColumns.some((column) => column.name === "session_budget_usd")) {
    // A Managed Agents session's cumulative budget (startSessionRun): the run's limit is recomputed from it when the
    // run starts (runSpendLimit), so a turn queued behind another one sees what that one spent (#1439).
    t.ctx.storage.sql.exec("ALTER TABLE runs ADD COLUMN session_budget_usd REAL");
  }
  if (!runColumns.some((column) => column.name === "origin_json")) {
    t.ctx.storage.sql.exec("ALTER TABLE runs ADD COLUMN origin_json TEXT");
  }
  if (!runColumns.some((column) => column.name === "baseline_entry_id")) {
    t.ctx.storage.sql.exec("ALTER TABLE runs ADD COLUMN baseline_entry_id INTEGER");
  }
  if (!runColumns.some((column) => column.name === "pi_progress_json")) {
    t.ctx.storage.sql.exec("ALTER TABLE runs ADD COLUMN pi_progress_json TEXT");
  }
  if (!runColumns.some((column) => column.name === "output_schema_retries")) {
    t.ctx.storage.sql.exec("ALTER TABLE runs ADD COLUMN output_schema_retries INTEGER");
  }
  if (!runColumns.some((column) => column.name === "output_grade_json")) {
    t.ctx.storage.sql.exec("ALTER TABLE runs ADD COLUMN output_grade_json TEXT");
  }
  if (!runColumns.some((column) => column.name === "outcome_json")) {
    t.ctx.storage.sql.exec("ALTER TABLE runs ADD COLUMN outcome_json TEXT");
  }
  if (!runColumns.some((column) => column.name === "billing_model")) {
    t.ctx.storage.sql.exec("ALTER TABLE runs ADD COLUMN billing_model TEXT");
  }
  if (!runColumns.some((column) => column.name === "billing_key_scope")) {
    t.ctx.storage.sql.exec("ALTER TABLE runs ADD COLUMN billing_key_scope TEXT");
    t.ctx.storage.sql.exec(`UPDATE runs SET billing_key_scope = (SELECT json_extract(config_json, '$.keyScope') FROM config WHERE id = 1)
        WHERE status IN ('queued', 'running', 'input_required')`);
  }
  if (!runColumns.some((column) => column.name === "agent_seg_started_at")) {
    t.ctx.storage.sql.exec("ALTER TABLE runs ADD COLUMN agent_seg_started_at INTEGER");
  }
  if (!runColumns.some((column) => column.name === "row_version")) {
    // A run's version (getRunState's `since`): bumped by the triggers below whenever its row or one of its inputs
    // changes. NULL on rows untouched since the column was added; a delta read only follows a full one.
    t.ctx.storage.sql.exec("ALTER TABLE runs ADD COLUMN row_version INTEGER");
  }
  t.ctx.storage.sql.exec(RUN_VERSION_SCHEMA);
  ensureRunSettlementColumn(t.ctx.storage.sql);
  const metaColumns = t.ctx.storage.sql
    .exec<{ name: string }>("PRAGMA table_info(pi_entry_meta)")
    .toArray();
  if (!metaColumns.some((column) => column.name === "repo_commit")) {
    t.ctx.storage.sql.exec("ALTER TABLE pi_entry_meta ADD COLUMN repo_commit TEXT");
  }
  t.sqlReady = true;
  t.startAlarmJobs();

  const dreamRow = t.ctx.storage.sql
    .exec<{ v: string }>(`SELECT v FROM runtime_kv WHERE k = 'last_dreamed_seq' LIMIT 1`)
    .toArray()[0];
  if (dreamRow?.v) {
    t.lastDreamedSeq = Number(dreamRow.v) || 0;
  }

  const idleCompactRow = t.ctx.storage.sql
    .exec<{ v: string }>(`SELECT v FROM runtime_kv WHERE k = 'last_idle_compacted_seq' LIMIT 1`)
    .toArray()[0];
  if (idleCompactRow?.v) {
    t.lastIdleCompactedSeq = Number(idleCompactRow.v) || 0;
  }

  const failureRows = t.ctx.storage.sql
    .exec<{ k: string; v: string }>(
      `SELECT k, v FROM runtime_kv WHERE k IN ('maintenance_failure:dream', 'maintenance_failure:idle_compact')`,
    )
    .toArray();
  for (const row of failureRows) {
    try {
      const parsed = JSON.parse(row.v) as { seq?: unknown; failures?: unknown; retryAfter?: unknown };
      const seq = typeof parsed.seq === "number" && Number.isFinite(parsed.seq) && parsed.seq >= 0 ? parsed.seq : null;
      const failures =
        typeof parsed.failures === "number" && Number.isFinite(parsed.failures) && parsed.failures >= 0
          ? parsed.failures
          : null;
      const retryAfter =
        typeof parsed.retryAfter === "number" && Number.isFinite(parsed.retryAfter) && parsed.retryAfter >= 0
          ? parsed.retryAfter
          : null;
      if (seq === null || failures === null || retryAfter === null) continue;
      if (row.k === "maintenance_failure:dream") {
        t.dreamFailedSeq = seq;
        t.dreamFailures = failures;
        t.dreamRetryAfter = retryAfter;
      } else if (row.k === "maintenance_failure:idle_compact") {
        t.idleCompactionFailedSeq = seq;
        t.idleCompactionFailures = failures;
        t.idleCompactionRetryAfter = retryAfter;
      }
    } catch {}
  }

  // Recover queued runs and any pending channel replies for already-terminal runs persisted before an isolate restart.
  if (t.readConfigOrNull()) {
    t.reconcilePendingChannelReplies();
    if (!t.activeRunId) {
      const hasQueued = t.ctx.storage.sql
        .exec<{ id: string }>(`SELECT id FROM runs WHERE status = 'queued' LIMIT 1`)
        .toArray();
      if (hasQueued.length > 0) {
        t.ctx.waitUntil(t.drainRunQueue());
      }
    }
  }
}

export function readConfigOrNull(t: Agent): AgentConfig | null {
  if (t.cachedConfig) return t.cachedConfig;
  if (!t.sqlReady) {
    const hasConfig = t.ctx.storage.sql
      .exec<{ name: string }>("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'config' LIMIT 1")
      .toArray();
    if (hasConfig.length === 0) return null;
  }
  const rows = t.ctx.storage.sql
    .exec<{ config_json: string }>(`SELECT config_json FROM config WHERE id = 1`)
    .toArray();
  if (!rows[0]) return null;
  const parsed = JSON.parse(rows[0].config_json) as AgentConfig;
  // Normalize legacy config rows transparently onto Pi without rejecting existing prod agents
  t.cachedConfig = { ...parsed, engine: "pi" };
  return t.cachedConfig;
}

/** True while a paged fork is still copying history into this agent: it must not serve runs half-built. */
export function isForkSeeding(t: Agent): boolean {
  t.ensureSql();
  return (
    t.ctx.storage.sql.exec(`SELECT 1 FROM runtime_kv WHERE k = 'fork_seeding' LIMIT 1`).toArray().length > 0
  );
}

export function assertNotForkSeeding(t: Agent): void {
  if (t.isForkSeeding()) {
    throw new ApiError(409, "agent_seeding", "This forked agent has not finished copying its history");
  }
}

export function requireConfig(t: Agent): AgentConfig {
  const cfg = t.readConfigOrNull();
  if (!cfg) {
    throw new ApiError(404, "agent_not_initialized", "Agent is not initialized");
  }
  return cfg;
}

export function writeConfig(t: Agent, cfg: AgentConfig): void {
  const now = Math.max(Date.now(), (t.cachedConfig?.updatedAt ?? 0) + 1);
  const normalized: AgentConfig = { ...cfg, engine: "pi", updatedAt: now };
  t.ctx.storage.sql.exec(
    `INSERT INTO config (id, config_json, updated_at, headers_sealed_by)
       VALUES (1, ?1, ?2, ?3)
       ON CONFLICT(id) DO UPDATE SET config_json = excluded.config_json, updated_at = excluded.updated_at,
         headers_sealed_by = excluded.headers_sealed_by`,
    JSON.stringify(normalized),
    now,
    headerSealState(normalized),
  );
  t.cachedConfig = normalized;
}

/**
 * Lazy migration of a config stored before header sealing (V2-L16): its plain MCP and webhook header values are
 * sealed in place, keeping updatedAt. Runs on a write, a state read and a run's start, so an idle agent is sealed
 * the next time it is used. A write that lands during the sealing wins and is sealed on its own path.
 */
export async function sealStoredHeaders(t: Agent): Promise<void> {
  t.ensureSql();
  const cfg = t.readConfigOrNull();
  if (!cfg || !needsHeaderSealing(t.env, cfg)) return;
  const sealed = await sealConfigHeaders(t.env, cfg.tenantId, cfg);
  if (t.readConfigOrNull() !== cfg) return;
  const normalized: AgentConfig = { ...sealed, engine: "pi" };
  t.ctx.storage.sql.exec(
    `UPDATE config SET config_json = ?1, headers_sealed_by = ?2 WHERE id = 1`,
    JSON.stringify(normalized),
    headerSealState(normalized),
  );
  t.cachedConfig = normalized;
}

/** A config as an RPC result carries it: header values opened, so no sealed value leaves this object. */
export async function configForRpc<T extends AgentConfig>(t: Agent, cfg: T): Promise<T> {
  return openConfigHeaders(t.env, cfg.tenantId, cfg);
}
