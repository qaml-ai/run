// AgentDO schema (ensureSql), config, the pi engine and alarm-job failure reporting.
// Moved verbatim from the AgentDO class: each function takes the instance as `t` (see ./context.ts).
import { runConfigReader } from "./experiments.ts";
import type { Agent } from "./context.ts";
import { drainParentNotifications, parkedWaitsExist } from "./delegation.ts";
import { activeRunStreamsToChannel, enqueueAppWebhook, enqueueCmaWebhooks, flushPendingChannelReply, flushPendingChannelReplyInTx } from "./delivery.ts";
import { broadcastEphemeralEvent, dispatchWebSocketTool, findSocketForTool, nextEventSeq } from "./events.ts";
import { runAgentDreamNow } from "./dreams.ts";
import { failRunsForCrashLoop, scheduleKeepResident, startAlarmJobs } from "./maintenance.ts";
import { finalizeFollowers, followerIdsFor, materializeRunRecord, materializeRunRecordOrNull, notifyRunWaiters, waitForRunSettlement } from "./runs.ts";
import { applyMemoryMountMutation, prepareGitHubRepos, readMemoryMounts } from "./workspace.ts";
import { deliverWorkflowDelegateSlot, markWorkflowSchemaReady, resumeInterruptedWorkflows } from "./workflows.ts";
import { recordCamelRunAnalytics } from "../analytics.ts";
import { BROWSER_REAP_JOB } from "../browser-session/engine.ts";
import { normalizeStoredToolLists } from "../lib/agent-tool-lists.ts";
import type { AlarmJob } from "../lib/alarm-jobs.ts";
import { ensureObsPendingSchema } from "../observability/call-capture.ts";
import { PARENT_NOTIFY_SCHEMA } from "../pi/parent-notify-outbox.ts";
import { PiAgentEngine } from "../pi/agent-engine.ts";
import { hasRunningVerification } from "../pi/engine-verify.ts";
import { ensureRunSettlementColumn, SETTLEMENT_OUTBOX_SCHEMA } from "../pi/settlement-outbox.ts";
import { OTEL_TOOLS_SCHEMA } from "./otel-tools.ts";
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
    const runConfig = runConfigReader(t);
    t.piEngine = new PiAgentEngine({
      runConfig,
      alarmJobs: t.alarmJobs,
      env: t.env,
      ctx: t.ctx,
      getConfig: () => t.requireConfig(),
      readConfigOrNull: () => t.readConfigOrNull(),
      isDestroying: () => t.destroying,
      ensureAgentRepository: () => t.ensureAgentRepository(),
      prepareGitHubRepos: (runId) => prepareGitHubRepos(t, runId),
      ensureAgentLineage: () => t.ensureAgentLineage(),
      onMemoryToolMutation: (mutation) => applyMemoryMountMutation(t, mutation),
      runAgentDreamNow: () => runAgentDreamNow(t),
      hasWebSocketTool: (name: string) => findSocketForTool(t, name) !== null,
      dispatchWebSocketTool: (name, args, callId, onSocket) =>
        dispatchWebSocketTool(t, name, args, callId, onSocket),
      recordAndBroadcastEvent: (runId, type, data) =>
        t.recordAndBroadcastEvent(runId, type, data),
      broadcastEphemeralEvent: (runId, type, data) =>
        broadcastEphemeralEvent(t, runId, type, data),
      flushRunReports: () => t.flushRunReports(),
      hasEventSubscribers: () => t.ctx.getWebSockets().length > 0 || activeRunStreamsToChannel(t),
      enqueueAppWebhook: (tenantId, eventType, payload, options) =>
        enqueueAppWebhook(t, tenantId, eventType, payload, options?.retry ?? true, false, options?.eventId, options?.outlivesAgent === true),
      enqueueCmaWebhooks: (tenantId, events) => enqueueCmaWebhooks(t, tenantId, events),
      scheduleNextAlarm: () => t.scheduleNextAlarm(),
      materializeRunRecord: (runId) => materializeRunRecord(t, runId),
      recordTerminalRunAnalytics: (runId) => t.recordTerminalRunAnalytics(runId),
      waitForRunSettlement: (runId) => waitForRunSettlement(t, runId),
      notifyRunWaiters: (runId) => notifyRunWaiters(t, runId),
      setActiveRunId: (runId) => {
        t.activeRunId = runId;
      },
      getActiveRunId: () => t.activeRunId,
      noteRunActivity: (runId) => {
        t.lastRunActivityAt.set(runId, Date.now());
      },
      onRunTerminalInTx: (runId, replyText) => {
        flushPendingChannelReplyInTx(t, runId, replyText);
      },
      onRunInputRequired: (runId, opts) => {
        if (t.destroying || !t.sqlReady) return;
        const rec = materializeRunRecordOrNull(t, runId);
        if (!rec || rec.status !== "input_required") return;
        if (opts?.repaused) {
          t.queueRunReport(runId, nextEventSeq(t), "input_required", Date.now(), undefined);
        }
        const followerIds = followerIdsFor(t, runId);
        if (followerIds.length > 0) {
          finalizeFollowers(t, rec, followerIds);
          for (const fid of followerIds) {
            flushPendingChannelReply(t, fid, rec.text);
            notifyRunWaiters(t, fid);
          }
        }
      },
      onRunSettled: (runId) => {
        if (t.destroying || !t.sqlReady) return;
        // The object stays resident while the agent's VM does (agent/maintenance.ts KEEP_RESIDENT_JOB).
        scheduleKeepResident(t);
        t.ensurePiEngine().harness.noteRunSettled();
        // Ephemeral browser sessions of the run close; its browser tokens leave every session.
        // Mark ephemeral sessions and drop run credentials synchronously in SQLite, arm the durable
        // reap alarm before returning, and run onRunSettled in waitUntil only as an eager fast path.
        let browserSessions: ReturnType<PiAgentEngine["browserSessions"]> | null = null;
        let armBrowserReap: Promise<void> | null = null;
        try {
          browserSessions = t.ensurePiEngine().browserSessions();
          if (browserSessions.markRunSettled(runId)) {
            t.alarmJobs.pushSync({ id: BROWSER_REAP_JOB, fn: BROWSER_REAP_JOB, time: Date.now(), retry: "retry" });
            armBrowserReap = t.alarmJobs.rearm();
          }
        } catch (err) {
          console.warn(JSON.stringify({ event: "browser_run_settled_failed", runId, error: err instanceof Error ? err.message : String(err) }));
        }
        if (browserSessions) {
          const sessions = browserSessions;
          t.ctx.waitUntil(
            (async () => {
              if (armBrowserReap) {
                await armBrowserReap.catch((err) => {
                  console.warn(JSON.stringify({ event: "browser_reap_schedule_failed", runId, error: err instanceof Error ? err.message : String(err) }));
                });
              }
              if (t.destroying || !t.sqlReady) return;
              await sessions.onRunSettled(runId);
            })().catch((err) => {
              console.warn(JSON.stringify({ event: "browser_run_settled_failed", runId, error: err instanceof Error ? err.message : String(err) }));
            }),
          );
        }
        const rec = materializeRunRecordOrNull(t, runId);
        if (rec) {
          flushPendingChannelReply(t, runId, rec.text);
          const followerIds = followerIdsFor(t, runId);
          if (followerIds.length > 0) {
            finalizeFollowers(t, rec, followerIds);
            for (const fid of followerIds) {
              flushPendingChannelReply(t, fid, rec.text);
              notifyRunWaiters(t, fid);
            }
          }
        }
        if (!t.destroying && t.sqlReady) {
          if (parkedWaitsExist(t)) {
            // Rows still parked go with the run; tombstones of answered calls stay as long as a callback's token can.
            t.ctx.storage.sql.exec(
              `DELETE FROM parked_waits WHERE (run_id = ?1 AND until_at >= 0) OR (until_at < 0 AND until_at > ?2)`,
              runId,
              -(Date.now() - PARKED_TOMBSTONE_MS),
            );
          }
          t.ctx.waitUntil(t.drainRunQueue());
          t.ctx.waitUntil(drainParentNotifications(t));
          // A Managed Agents session's memory stores: the turn's writes go to the stores (compat/anthropic/memory.ts).
          if (readMemoryMounts(t)) {
            t.alarmJobs.pushSync({ id: MEMORY_SYNC_JOB, fn: MEMORY_SYNC_JOB, time: Date.now(), retry: "retry" });
            t.ctx.waitUntil(
              t.alarmJobs.rearm().catch((error: unknown) => {
                console.error("memory sync alarm rearm failed", error instanceof Error ? error.message : String(error));
              }),
            );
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
        if (!parkedWaitsExist(t)) return;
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
      deliverWorkflowDelegateSlot: (slotId) => deliverWorkflowDelegateSlot(t, slotId),
      runWorkflow: (body) => t.runWorkflow(body, true),
      getWorkflow: (workflowId) => t.getWorkflow(workflowId),
      cancelWorkflow: (workflowId) => t.stopWorkflow(workflowId).then((r) => r.record),
      failRunsForCrashLoop: (strikes) => failRunsForCrashLoop(t, strikes),
    });
  }
  return t.piEngine;
}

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
        idempotency_key TEXT,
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
        prompt_pending INTEGER NOT NULL DEFAULT 0,
        agent_seg_started_at INTEGER,
        billing_model TEXT,
        billing_key_scope TEXT
      );
      CREATE INDEX IF NOT EXISTS idx_runs_status ON runs(status, started_at ASC);
      CREATE TABLE IF NOT EXISTS run_responses (
        run_id TEXT NOT NULL REFERENCES runs(id) ON DELETE CASCADE,
        usage_json TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_run_responses ON run_responses(run_id);
      CREATE TABLE IF NOT EXISTS run_files (
        run_id TEXT PRIMARY KEY REFERENCES runs(id) ON DELETE CASCADE,
        files_json TEXT NOT NULL
      );
      -- nextEventSeq reserves and supplies every ID, including across eviction.
      CREATE TABLE IF NOT EXISTS events (
        seq INTEGER PRIMARY KEY,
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
      CREATE TABLE IF NOT EXISTS run_task_notifies (
        run_id TEXT PRIMARY KEY,
        url TEXT NOT NULL,
        created_at INTEGER NOT NULL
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
        workflow_code TEXT,
        workflow_json TEXT,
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
      CREATE INDEX IF NOT EXISTS children_parent ON children(parent_run_id);
      CREATE TABLE IF NOT EXISTS child_runs (
        run_id TEXT PRIMARY KEY,
        parent_run_id TEXT NOT NULL,
        handle_id TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS child_runs_handle ON child_runs(handle_id);
      CREATE INDEX IF NOT EXISTS child_runs_parent ON child_runs(parent_run_id);
      CREATE TABLE IF NOT EXISTS delegate_slots (
        slot_id TEXT PRIMARY KEY,
        task_id INTEGER NOT NULL,
        state TEXT NOT NULL,
        created_at INTEGER NOT NULL,
        expires_at INTEGER NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_delegate_slots_state ON delegate_slots(state, created_at ASC);
      CREATE TABLE IF NOT EXISTS workflow_runs (
        id TEXT PRIMARY KEY,
        scope TEXT NOT NULL,
        status TEXT NOT NULL,
        record_json TEXT NOT NULL,
        started_at INTEGER NOT NULL,
        ended_at INTEGER
      );
      CREATE INDEX IF NOT EXISTS idx_workflow_runs_scope ON workflow_runs(scope, status);
      CREATE TABLE IF NOT EXISTS workflow_events (
        seq INTEGER PRIMARY KEY AUTOINCREMENT,
        workflow_id TEXT,
        type TEXT NOT NULL,
        data_json TEXT NOT NULL,
        created_at INTEGER NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_workflow_events_wf ON workflow_events(workflow_id, seq);
      CREATE TABLE IF NOT EXISTS step_cache (
        scope TEXT NOT NULL,
        step_key TEXT NOT NULL,
        result_json TEXT NOT NULL,
        created_at INTEGER NOT NULL,
        PRIMARY KEY (scope, step_key)
      );
      CREATE TABLE IF NOT EXISTS workflow_waits (
        wait_id TEXT PRIMARY KEY,
        workflow_id TEXT NOT NULL,
        scope TEXT NOT NULL,
        step_key TEXT NOT NULL,
        call_id INTEGER,
        kind TEXT NOT NULL,
        tool_name TEXT,
        status TEXT NOT NULL DEFAULT 'waiting',
        is_slow INTEGER NOT NULL DEFAULT 0,
        actor TEXT,
        key_id TEXT,
        prompt_json TEXT,
        meta_json TEXT,
        answer_json TEXT,
        created_at INTEGER NOT NULL,
        slow_at INTEGER,
        next_poll_at INTEGER,
        expires_at INTEGER NOT NULL,
        resolved_at INTEGER
      );
      CREATE INDEX IF NOT EXISTS idx_wf_waits_wf ON workflow_waits(workflow_id, status);
      CREATE UNIQUE INDEX IF NOT EXISTS idx_wf_waits_step ON workflow_waits(scope, step_key) WHERE status = 'waiting';
      CREATE INDEX IF NOT EXISTS idx_wf_waits_due ON workflow_waits(status, expires_at);
      CREATE INDEX IF NOT EXISTS idx_wf_waits_poll ON workflow_waits(status, kind, next_poll_at) WHERE kind = 'mcp_task';
      CREATE INDEX IF NOT EXISTS idx_wf_waits_slow ON workflow_waits(status, is_slow, slow_at) WHERE slow_at IS NOT NULL;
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
  t.ctx.storage.sql.exec(OTEL_TOOLS_SCHEMA);
  t.ctx.storage.sql.exec(PARENT_NOTIFY_SCHEMA);
  t.ctx.storage.sql.exec(PARKED_WAITS_SCHEMA);
  // Close any orphaned open rows from the retired #1820 async_tool_calls path on pre-existing DOs.
  if (
    t.ctx.storage.sql
      .exec(`SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'async_tool_calls' LIMIT 1`)
      .toArray().length > 0
  ) {
    t.ctx.storage.sql.exec(
      `UPDATE async_tool_calls
          SET status = 'delivered',
              closed_by = 'interrupt',
              result_json = '{"answer":{"is_error":true,"error":"This tool call was stopped before it finished. Its outcome is unknown."}}',
              updated_at = ?1
        WHERE status = 'open'`,
      Date.now(),
    );
  }
  // Standalone workflow tool calls (`task_id = 0`) live in isolate memory unless parked via `child_run`:
  // clear orphan un-parked rows left by a prior isolate and revert any slot promotions interrupted mid-delivery.
  t.ctx.storage.sql.exec(
    `DELETE FROM delegate_slots
      WHERE task_id = 0
        AND slot_id NOT IN (
          SELECT json_extract(meta_json, '$.slotId')
            FROM workflow_waits
           WHERE status = 'waiting'
             AND kind = 'child_run'
             AND is_slow = 1
             AND json_extract(meta_json, '$.slotId') IS NOT NULL
        )`,
  );
  t.ctx.storage.sql.exec(`UPDATE delegate_slots SET state = 'waiting' WHERE state = 'promoting'`);
function ensureColumns(sql: SqlStorage, table: string, specs: ReadonlyArray<readonly [name: string, definition: string]>): Set<string> {
  const existing = new Set(sql.exec<{ name: string }>(`PRAGMA table_info(${table})`).toArray().map((c) => c.name));
  const added = new Set<string>();
  for (const [name, def] of specs) {
    if (!existing.has(name)) {
      sql.exec(`ALTER TABLE ${table} ADD COLUMN ${name} ${def}`);
      added.add(name);
    }
  }
  return added;
}

  ensureColumns(t.ctx.storage.sql, "config", [["headers_sealed_by", "TEXT"]]);
  ensureColumns(t.ctx.storage.sql, "children", [["workflow_run_id", "TEXT"], ["branch", "TEXT"]]);
  ensureColumns(t.ctx.storage.sql, "workflow_runs", [["state_json", "TEXT"]]);
  ensureColumns(t.ctx.storage.sql, "vm_session", [
    ["policy_key", "TEXT NOT NULL DEFAULT ''"],
    ["lineage", "TEXT NOT NULL DEFAULT ''"],
  ]);
  ensureColumns(t.ctx.storage.sql, "schedules", [["time_zone", "TEXT"], ["workflow_code", "TEXT"], ["workflow_json", "TEXT"]]);
  ensureColumns(t.ctx.storage.sql, "app_webhook_deliveries", [["required", "INTEGER NOT NULL DEFAULT 1"]]);
  ensureColumns(t.ctx.storage.sql, "run_responses", [["trace_json", "TEXT"]]);
  ensureColumns(t.ctx.storage.sql, "run_reports", [["meta_json", "TEXT"]]);
  const addedRunsCols = ensureColumns(t.ctx.storage.sql, "runs", [
    ["config_hash", "TEXT"],
    ["experiment_id", "TEXT"], ["experiment_arm", "TEXT"], ["experiment_patch", "TEXT"],
    ["spend_limit_usd", "REAL"],
    ["actor", "TEXT"],
    ["session_budget_usd", "REAL"],
    ["origin_json", "TEXT"],
    ["baseline_entry_id", "INTEGER"],
    ["run_limits_json", "TEXT"],
    ["pi_progress_json", "TEXT"],
    // V2-L96. Older running rows must never replay their prompts.
    ["prompt_pending", "INTEGER NOT NULL DEFAULT 0"],
    // V2-L87: independent of Pi checkpoints. NULL for runs created before trace propagation.
    ["trace_context_json", "TEXT"],
    ["output_schema_retries", "INTEGER"],
    // A run's verify step and its result (lib/run-verify.ts).
    ["verify_json", "TEXT"],
    ["verification_json", "TEXT"],
    ["output_grade_json", "TEXT"],
    ["outcome_json", "TEXT"],
    // NULL on runs created before per-response metering.
    ["title", "TEXT"],
    ["records_responses", "INTEGER"],
    ["billing_model", "TEXT"],
    ["billing_key_scope", "TEXT"],
    ["agent_seg_started_at", "INTEGER"],
    // 1: the submit supersedes open questions (`supersedeInputs` not false). NULL on rows from before the column.
    ["supersedes_inputs", "INTEGER"],
    // Per-tenant admission queue state: 'enqueuing' | 'waiting_slot' | 'admitted' | NULL.
    ["admission_state", "TEXT"],
    ["admission_origin", "TEXT NOT NULL DEFAULT 'api'"],
    // Epoch ms when the run entered the per-tenant admission queue.
    ["queued_at", "INTEGER"],
    // Workspace checkpoint state (`{ pending?: boolean; skipped?: Array<{ path, size, limit? }> }`) for swarm settle.
    ["commit_meta_json", "TEXT"], ["handoff_json", "TEXT"],
  ]);
  if (addedRunsCols.has("billing_key_scope")) {
    t.ctx.storage.sql.exec(`UPDATE runs SET billing_key_scope = (SELECT json_extract(config_json, '$.keyScope') FROM config WHERE id = 1)
        WHERE status IN ('queued', 'running', 'input_required')`);
  }
  ensureRunSettlementColumn(t.ctx.storage.sql);
  // V2-L73. Keep the legacy UNIQUE constraint where present. On new agents
  // requests without an idempotency key need no index entry.
  if (!t.ctx.storage.sql.exec(`SELECT 1 FROM pragma_index_list('runs') i JOIN pragma_index_info(i.name) c
      WHERE i.origin = 'u' AND c.name = 'idempotency_key'`).toArray().length) {
    t.ctx.storage.sql.exec(`CREATE UNIQUE INDEX IF NOT EXISTS idx_runs_idempotency ON runs(idempotency_key)
      WHERE idempotency_key IS NOT NULL`);
  }
  // V2-L71. The alarm probes for missing settlements several times per turn. A normal
  // completion stamps the run in the terminal UPDATE, so never enters this index.
  t.ctx.storage.sql.exec(`CREATE INDEX IF NOT EXISTS idx_runs_unsettled ON runs(settlement_enqueued_at, status)
    WHERE status IN ('completed', 'failed', 'cancelled') AND settlement_enqueued_at IS NULL`);
  ensureColumns(t.ctx.storage.sql, "pi_entry_meta", [["repo_commit", "TEXT"]]);
  ensureColumns(t.ctx.storage.sql, "workflow_runs", [
    ["code", "TEXT"],
    ["resume_count", "INTEGER NOT NULL DEFAULT 0"],
    ["resumed_at", "INTEGER"],
    // SHA-256 of the script; a reused idempotencyKey with other code is `409 idempotency_conflict` (agent/workflows.ts).
    ["code_hash", "TEXT"],
    ["park_count", "INTEGER NOT NULL DEFAULT 0"],
    ["attempt_epoch", "INTEGER NOT NULL DEFAULT 1"],
    ["active_elapsed_ms", "INTEGER NOT NULL DEFAULT 0"],
    ["prelude_hash", "TEXT"],
    ["started_at_virtual", "INTEGER"],
    ["seed", "INTEGER"],
    ["sandbox_fingerprint", "TEXT"],
  ]);
  ensureColumns(t.ctx.storage.sql, "step_cache", [
    ["call_id", "INTEGER"],
    ["delivery_seq", "INTEGER"],
    ["delivered_at", "INTEGER"],
  ]);
  t.ctx.storage.sql.exec(
    `CREATE INDEX IF NOT EXISTS idx_step_cache_delivery ON step_cache(scope, delivery_seq) WHERE delivery_seq IS NOT NULL`,
  );
  ensureObsPendingSchema(t.ctx.storage.sql);
  t.hasExperiments = t.ctx.storage.sql.exec("SELECT 1 FROM runtime_kv WHERE k = 'experiments'").toArray().length > 0;
  markWorkflowSchemaReady(t.ctx.storage.sql);
  t.sqlReady = true;
  startAlarmJobs(t);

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

  // Recover queued runs and any pending channel replies for already-terminal runs persisted before an isolate restart.
  if (t.readConfigOrNull()) {
    t.reconcilePendingChannelReplies();
    if (!t.activeRunId) {
      const hasQueued = t.ctx.storage.sql
        .exec<{ id: string }>(
          `SELECT id FROM runs WHERE status = 'queued' AND (admission_state IS NULL OR admission_state = 'admitted') LIMIT 1`,
        )
        .toArray();
      if (hasQueued.length > 0) {
        t.ctx.waitUntil(t.drainRunQueue());
      }
    }
    if (t.ctx.storage.sql.exec(`SELECT 1 FROM delegate_slots WHERE state = 'waiting' LIMIT 1`).toArray().length > 0) {
      t.ctx.waitUntil(t.ensurePiEngine().promoteWaitingDelegateSlots().catch(() => {}));
    }
    const hasRunningWorkflow = t.ctx.storage.sql
      .exec<{ hit: number }>(
        `SELECT 1 AS hit FROM workflow_runs WHERE status = 'running' AND code IS NOT NULL
         UNION ALL
         SELECT 1 AS hit FROM workflow_waits WHERE status = 'waiting' AND (kind = 'slow_call' OR (kind = 'child_run' AND is_slow = 0))
         LIMIT 1`,
      )
      .toArray();
    if (hasRunningWorkflow.length > 0) {
      // Defer to a microtask so callers like beginDeletion that set `destroying = true` right after ensureSql win.
      t.ctx.waitUntil(Promise.resolve().then(() => {
        resumeInterruptedWorkflows(t);
      }));
    }
    if (hasRunningVerification(t.ctx.storage.sql)) {
      // A deploy/eviction interrupted an in-flight verify step: reattach the settlement tracker promptly on the
      // first request/poll to this fresh isolate instead of waiting for the next recovery alarm tick.
      t.ctx.waitUntil(Promise.resolve().then(() => {
        if (!t.destroying) return t.ensurePiEngine().ensureStarted().catch(() => {});
      }));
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
  normalizeStoredToolLists(parsed);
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
