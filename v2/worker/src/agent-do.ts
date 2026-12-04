import { DurableObject } from "cloudflare:workers";
import type { JsonValue } from "@earendil-works/chord/json";
import type { EntryRecord } from "@earendil-works/pi-durable";
import { recordCamelRunAnalytics } from "./analytics.ts";
import { CamelFsClient } from "./camelfs.ts";
import { assertModelNotRetired } from "./model-availability.ts";
import { parseRunBrowserCredentials } from "./browser-session/origin-credentials.ts";
import { BROWSER_REAP_JOB, browserLoopbackAllowed } from "./browser-session/engine.ts";
import { mintAgentToken, randomId, sealSecret, vaultSecret } from "./crypto.ts";
import { resolveStoredLanguage } from "./lib/language.ts";
import { MAX_OUTPUT_SCHEMA_RETRIES, type OutputGrade } from "./pi/output-grader.ts";
import { normalizeRunOutcome, runOutcomeView } from "./pi/run-outcome.ts";
import { AlarmJobs, takeLegacyAgentsJobs, type AlarmJob, type AlarmJobOutcome } from "./lib/alarm-jobs.ts";
import { ChildRunSettled, ClientToolResult, WebhookToolCallback } from "./pi/park-signals.ts";
import { boundedToolAnswer } from "./pi/custom-tool-parks.ts";
import {
  deliverDueParentNotifications,
  enqueueParentNotification,
  hasDueParentNotification,
  hasParentNotifications,
  PARENT_NOTIFY_SCHEMA,
  parentNotificationDueAt,
  type ParentDeliveryOutcome,
  type ParentNotification,
} from "./pi/parent-notify-outbox.ts";
import { PiAgentEngine, SLOT_RELEASE_JOB_FN, type ForkEntryMeta, type ForkPage } from "./pi/agent-engine.ts";
import { PI_ACTIVE_INTERVAL_MS, PI_ACTIVE_JOB, PI_WAKE_FN, PiCrashLoopError, PiHarnessHost } from "./pi/harness-host.ts";
import { requestsDefaultModel } from "./starter-credit.ts";
import { concreteModelId, getProviderLookupCandidates } from "./pi/models.ts";
import {
  deliverDueSettlements,
  closeRunAgentSegmentSql,
  ensureRunSettlementColumn,
  flushAllSettlements,
  hasDueSettlement,
  hasUnreconciledRuns,
  reconcileUnsettledRuns,
  SETTLEMENT_OUTBOX_SCHEMA,
  settlementDueAt,
} from "./pi/settlement-outbox.ts";
import { deliverRunReports, enqueueRunReport, RUN_REPORT_SCHEMA, runReportDueAt } from "./pi/run-report-outbox.ts";
import { parseRunFiles } from "./run-files.ts";
import { computeNextScheduleDue, validateCronExpression, validateScheduleTimeZone } from "./schedules.ts";
import { getTenantStub } from "./tenant-do.ts";
import { correctDefaultModelSnapshot } from "./tenant-rpc.ts";
import { getChannelStub } from "./channels/stub.ts";
import type { ChannelRunEvent } from "./channels/types.ts";
import {
  ApiError,
  DEFAULT_COMPACT_ON_IDLE_MIN_TOKENS,
  emptyUsage,
  extractApiError,
  normalizeCompactOnIdleConfig,
  toApiErrorResponse,
  type AgentConfig,
  type AgentEventRecord,
  type CompactOnIdleConfig,
  type Env,
  type PendingInputView,
  type QueueMessagePayload,
  type RpcStub,
  type RunFile,
  type RunRecord,
  type RunStatus,
  type RunUsage,
  type ScheduleRecord,
  type StartRunHints,
  type StartRunInput,
  type StoredMessage,
  type ToolCallSummary,
} from "./types.ts";
import {
  deliverChannelReplyMessage,
  deliverCmaWebhookMessage,
  deliverWebhookMessage,
  OPT_IN_WEBHOOK_EVENTS,
  WebhookRetryableError,
  webhookSubscribes,
} from "./webhooks.ts";
import { executeAgentWorkflow, type WorkflowExecutionSummary, type WorkflowRecord } from "./workflows.ts";

/** A stored workflow record (`workflow_runs.record_json`) stays well under the 2 MB DO SQLite row limit. */
const WORKFLOW_RECORD_MAX_CHARS = 1_000_000;
import { AGENT_DELETION_VERSION, type AgentDeletionRecord } from "./agent-deletion-record.ts";
import { startAgentDeletion } from "./agent-deletion.ts";
import { hasWorkspacePolicy, isRestricted, normalizeWorkspaceAccess, workspaceAccessKey } from "./lib/workspace-access.ts";
import { assertEnvironmentNetwork } from "./lib/sandbox-env.ts";
import { SANDBOX_POLICY_VERSION } from "./lib/sandbox-policy.ts";
import { WEB_TOOLS_POLICY_VERSION } from "./lib/web-tool-policy.ts";
import { HISTORY_BUILTIN_VERSION, normalizeHistoryConfig } from "./lib/agent-policy.ts";
import { normalizeEgressSecrets } from "./lib/egress-secrets.ts";
import { reconcileMemoryMounts, type MemoryMountsState } from "./compat/anthropic/memory.ts";
import { recordCriticalSignal } from "./critical-signal.ts";
import { cmaSessionIdOfKey, cmaSessionRunEvents, cmaThreadIdOfHandle, emitCmaWebhooks } from "./compat/anthropic/webhook-events.ts";
import { headerSealState, needsHeaderSealing, openConfigHeaders, sealConfigHeaders } from "./lib/tool-header-seal.ts";

export { computeNextScheduleDue } from "./schedules.ts";

/** The hibernatable-socket tag of compatibility-API streams that take `notice` frames (`notifyCompatWatchers`). */
const COMPAT_WATCH_TAG = "compat-watch";

/** runtime_kv `import_source:<sourceAgentId>`: how far `importHistory` got appending that source agent's history. */
interface SourceImportProgress {
  state: "pending" | "done";
  /** The last source seq appended; null before the first chunk. */
  lastSeq: number | null;
  /** The source's compaction summary is in. */
  compacted: boolean;
  /** This agent's message count after the last recorded chunk; null before the append started. */
  count: number | null;
}

/**
 * Splits messages exactly as `PiAgentEngine.importV1Messages` batches them (100 rows or 2 MB, never before a tool
 * result), so each chunk passed to it commits in one transaction.
 */
function importChunks(messages: readonly StoredMessage[]): StoredMessage[][] {
  const chunks: StoredMessage[][] = [];
  let current: StoredMessage[] = [];
  let bytes = 0;
  for (const msg of messages) {
    const size = JSON.stringify(msg.content ?? {}).length;
    if (current.length > 0 && msg.role !== "tool" && (current.length >= 100 || bytes + size > 2 * 1024 * 1024)) {
      chunks.push(current);
      current = [];
      bytes = 0;
    }
    current.push(msg);
    bytes += size;
  }
  if (current.length > 0) chunks.push(current);
  return chunks;
}

interface WsAttachment {
  tools: string[];
  /** Stable for the life of the connection; a parked tool call remembers the socket it went to. */
  id?: string;
}

export function getAgentStub(env: Env, agentId: string): RpcStub<AgentDO> {
  if (!agentId) {
    throw new ApiError(400, "missing_agent", "Missing agent identifier");
  }
  return env.AGENT_DO.get(env.AGENT_DO.idFromName(agentId)) as unknown as RpcStub<AgentDO>;
}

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
const PARK_WATCH_GRACE_MS = 2 * 60_000;
/** An answered tool call's row stays this long (longer than a callback token lives), so a retried callback is a duplicate. */
const PARKED_TOMBSTONE_MS = 25 * 3_600_000;
const RUN_WATCH_INTERVAL_MS = 60_000;
const RUN_STALL_AFTER_MS = 5 * RUN_WATCH_INTERVAL_MS;
/**
 * A local tool over the hibernatable WebSocket may run as long as an MCP call. The pending call is
 * in-memory only: an eviction mid-call fails the tool call rather than losing the result silently.
 */
/** A periodic job already due within this of the wanted time is left alone instead of rewritten. */
const MAINTENANCE_BUSY_RETRY_MS = 60_000;
const PERIODIC_JOB_SLACK_MS = 1_000;
/** Durable events kept per agent (the SSE replay window), trimmed every EVENTS_TRIM_EVERY inserts. */
const EVENTS_RETAINED = 200;
const EVENTS_TRIM_EVERY = 32;
/** Non-required outbox deliveries (run-terminal webhooks, channel replies) are dropped after this many attempts (~25 min). */
const APP_WEBHOOK_MAX_ATTEMPTS = 12;
/** One workspace setup command (`AgentDO.runWorkspaceSetup`): a stable id, the shell command and its time limit. */
export interface WorkspaceSetupStep {
  id: string;
  command: string;
  timeoutS?: number;
}

/** A setup step's outcome: its exit (null when it never ran to one, with `error`), and its output's last 4000 characters. */
export interface WorkspaceSetupResult {
  id: string;
  ok: boolean;
  done: boolean;
  exitCode: number | null;
  stdout: string;
  stderr: string;
  error?: string;
}

/** The alarm job that writes a Managed Agents session's turn to its memory stores (`syncMemoryMounts`). */
const MEMORY_SYNC_JOB = "camelrun_memory_sync";
/** runtime_kv key set once the `agents` package's `cf_agents_jobs` rows were carried over. */
const LEGACY_JOBS_MIGRATED_KEY = "alarm_jobs_from_cf_agents";
const RUN_LIFECYCLE_EVENTS = new Set([
  "run_queued", "run_started", "run_resumed", "input_required",
  "run_completed", "run_failed", "run_cancelled",
]);
const isParentWaitSettled = (status: string): boolean =>
  status === "completed" || status === "failed" || status === "cancelled" || status === "input_required";
const PARENT_NOTIFY_EVENTS = new Set(["run_completed", "run_failed", "run_cancelled", "input_required"]);
const CHANNEL_NOTIFY_EVENTS = new Set(["run_completed", "run_failed", "run_cancelled", "input_required"]);
/** How often a channel turn's streaming text is pushed to its ChannelDO. */
const CHANNEL_PROGRESS_INTERVAL_MS = 900;
const EXPECTED_RUN_FAILURES = new Set([
  "insufficient_credits", "monthly_cap_exceeded", "run_spend_limit_exceeded", "spend_limit_exceeded", "input_expired",
  "attachment_invalid", "attachment_size", "model_price_unknown", "recovery_crash_loop", "model_retired",
]);

/** One run in `getOpsHealthStats`: when, how it ended and its error code. No content. */
export interface OpsHealthRun {
  id: string;
  startedAt: number;
  status: string;
  errorCode: string | null;
  /** The run's last tool call failed. */
  lastToolFailed: boolean;
}

export class AgentDO extends DurableObject<Env> {
  private static readonly MAINTENANCE_FAILURE_BACKOFF_MS = [60_000, 5 * 60_000, 15 * 60_000, 60 * 60_000] as const;
  private static readonly MAINTENANCE_MAX_FAILURES = 5;
  private sqlReady = false;
  private cachedConfig: AgentConfig | null = null;
  private preRunHints = new Map<string, StartRunHints & { refreshSlot?: boolean }>();
  private activeRunId: string | null = null;
  private firstRunReportSeq: number | null = null;
  private runReportDrain: Promise<void> | null = null;
  private runReportAgain = false;
  private queueDrain: Promise<void> | null = null;
  /** An `importHistory` call is between its first and last await (two at once could append a source twice). */
  private importingHistory = false;
  private inputResumeWork: Promise<RunRecord> | null = null;
  private readonly auxiliaryWork = new Set<Promise<unknown>>();
  /** Workflows executing in this isolate. A `running` row not in here was cut off by a restart. */
  private readonly activeWorkflows = new Set<string>();
  /** Set for good once a deletion begins: the marker is persisted (`agent_deletion`), so it survives eviction. */
  private destroying = AgentDO.deletionMarked(this.ctx.storage.sql);
  private storageGeneration = 0;
  private runWaiters = new Map<string, Array<(rec: RunRecord) => void>>();
  private lastDreamedSeq = 0;
  private lastIdleCompactedSeq = 0;
  private dreamFailures = 0;
  private dreamFailedSeq = 0;
  private dreamRetryAfter = 0;
  private idleCompactionFailures = 0;
  private idleCompactionFailedSeq = 0;
  private idleCompactionRetryAfter = 0;
  private lastEventSeq = 0;
  private eventSeqReservedUntil = 0;
  private eventSeqLoaded = false;
  private ephemeralEvents: AgentEventRecord[] = [];
  private readonly lastRunActivityAt = new Map<string, number>();
  private repoProvisioning?: Promise<{ repoId: string; lineage: string; branch: string }>;
  private piEngine: PiAgentEngine | null = null;
  private periodicRanInAlarm = false;
  /** The object's one alarm, shared by pi's wake and camelRun's periodic and maintenance jobs. */
  private readonly alarmJobs = new AlarmJobs(this.ctx.storage, {
    onDrop: (job, failures, error) => this.reportAlarmJobFailure("alarm_job_dropped", job, failures, error),
    onRepeatedFailure: (job, failures, error) => this.reportAlarmJobFailure("alarm_job_failing", job, failures, error),
  });

  private reportAlarmJobFailure(
    event: "alarm_job_dropped" | "alarm_job_failing",
    job: AlarmJob,
    failures: number,
    error: unknown,
  ): void {
    const message = error instanceof Error ? error.message : String(error);
    console.error({ message: event === "alarm_job_dropped" ? "Alarm job dropped" : "Alarm job failing", event, jobId: job.id, fn: job.fn, failures, error: message });
    const cfg = this.readConfigOrNull();
    recordCamelRunAnalytics(this.env, {
      event,
      tenantId: cfg?.tenantId ?? "",
      agentId: cfg?.id ?? "",
      errorCode: job.fn,
      errorSummary: `${job.id} failed ${failures} times in a row: ${message}`,
    });
  }

  private ensurePiEngine(): PiAgentEngine {
    if (!this.piEngine) {
      this.piEngine = new PiAgentEngine({
        alarmJobs: this.alarmJobs,
        env: this.env,
        ctx: this.ctx,
        getConfig: () => this.requireConfig(),
        readConfigOrNull: () => this.readConfigOrNull(),
        isDestroying: () => this.destroying,
        ensureAgentRepository: () => this.ensureAgentRepository(),
        hasWebSocketTool: (name: string) => this.findSocketForTool(name) !== null,
        dispatchWebSocketTool: (name, args, callId, onSocket) =>
          this.dispatchWebSocketTool(name, args, callId, onSocket),
        recordAndBroadcastEvent: (runId, type, data) =>
          this.recordAndBroadcastEvent(runId, type, data),
        broadcastEphemeralEvent: (runId, type, data) =>
          this.broadcastEphemeralEvent(runId, type, data),
        hasEventSubscribers: () => this.ctx.getWebSockets().length > 0 || this.activeRunStreamsToChannel(),
        enqueueAppWebhook: (tenantId, eventType, payload, options) =>
          this.enqueueAppWebhook(tenantId, eventType, payload, options?.retry ?? true, false, options?.eventId, options?.outlivesAgent === true),
        scheduleNextAlarm: () => this.scheduleNextAlarm(),
        materializeRunRecord: (runId) => this.materializeRunRecord(runId),
        recordTerminalRunAnalytics: (runId) => this.recordTerminalRunAnalytics(runId),
        waitForRunSettlement: (runId) => this.waitForRunSettlement(runId),
        notifyRunWaiters: (runId) => this.notifyRunWaiters(runId),
        setActiveRunId: (runId) => {
          this.activeRunId = runId;
        },
        getActiveRunId: () => this.activeRunId,
        onRunTerminalInTx: (runId, replyText) => {
          this.flushPendingChannelReplyInTx(runId, replyText);
        },
        onRunSettled: (runId) => {
          if (this.destroying || !this.sqlReady) return;
          this.ensurePiEngine().harness.noteRunSettled();
          // Ephemeral browser sessions of the run close; its browser tokens leave every session.
          this.ctx.waitUntil(this.ensurePiEngine().browserSessions().onRunSettled(runId).catch(() => {}));
          const rec = this.materializeRunRecordOrNull(runId);
          if (rec) {
            this.flushPendingChannelReply(runId, rec.text);
            const followerIds = this.followerIdsFor(runId);
            if (followerIds.length > 0) {
              this.finalizeFollowers(rec, followerIds);
              for (const fid of followerIds) {
                this.flushPendingChannelReply(fid, rec.text);
                this.notifyRunWaiters(fid);
              }
            }
          }
          if (!this.destroying && this.sqlReady) {
            if (this.parkedWaitsExist()) {
              // Rows still parked go with the run; tombstones of answered calls stay as long as a callback's token can.
              this.ctx.storage.sql.exec(
                `DELETE FROM parked_waits WHERE (run_id = ?1 AND until_at >= 0) OR (until_at < 0 AND until_at > ?2)`,
                runId,
                -(Date.now() - PARKED_TOMBSTONE_MS),
              );
            }
            this.ctx.waitUntil(this.drainRunQueue());
            this.ctx.waitUntil(this.drainParentNotifications());
            // A Managed Agents session's memory stores: the turn's writes go to the stores (compat/anthropic/memory.ts).
            if (this.readMemoryMounts()) {
              this.ctx.waitUntil(this.alarmJobs.push({ id: MEMORY_SYNC_JOB, fn: MEMORY_SYNC_JOB, time: Date.now(), retry: "retry" }).catch(() => {}));
            }
          }
        },
        markParked: (taskId, runId, kind, untilAt, extra) => {
          this.mayHaveParkedWaits = true;
          this.ctx.storage.sql.exec(
            `INSERT OR REPLACE INTO parked_waits (task_id, run_id, kind, until_at, call_id, detail) VALUES (?1, ?2, ?3, ?4, ?5, ?6)`,
            taskId, runId, kind, untilAt, extra?.callId ?? null, extra?.detail ?? null,
          );
          // MONEY: a parked run is not metered as agent time.
          this.piEngine?.syncAgentTimeToParks(runId);
        },
        clearParked: (taskId, answered) => {
          if (!this.parkedWaitsExist()) return;
          const parkedRunId = this.ctx.storage.sql
            .exec<{ run_id: string }>(`SELECT run_id FROM parked_waits WHERE task_id = ?1`, taskId)
            .toArray()[0]?.run_id;
          // An answered tool call keeps a tombstone (`until_at` = minus the time it was answered), so a repeated callback
          // or client result is recognised as a duplicate.
          if (answered) {
            this.ctx.storage.sql.exec(
              `UPDATE parked_waits SET until_at = ?2 WHERE task_id = ?1 AND call_id IS NOT NULL`,
              taskId,
              -Date.now(),
            );
          } else {
            this.ctx.storage.sql.exec(`DELETE FROM parked_waits WHERE task_id = ?1`, taskId);
          }
          // MONEY: the last park of the run waking reopens its agent-time segment.
          if (parkedRunId) this.piEngine?.syncAgentTimeToParks(parkedRunId);
        },
        runWorkflow: (body) => this.executeWorkflowInternal(body, true),
        failRunsForCrashLoop: (strikes) => this.failRunsForCrashLoop(strikes),
      });
    }
    return this.piEngine;
  }

  private ensureSql(): void {
    if (this.sqlReady) return;
    this.ctx.storage.sql.exec(`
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
    this.ctx.storage.sql.exec(SETTLEMENT_OUTBOX_SCHEMA);
    this.ctx.storage.sql.exec(RUN_REPORT_SCHEMA);
    this.ctx.storage.sql.exec(PARENT_NOTIFY_SCHEMA);
    this.ctx.storage.sql.exec(PARKED_WAITS_SCHEMA);
    const configColumns = this.ctx.storage.sql.exec<{ name: string }>("PRAGMA table_info(config)").toArray();
    if (!configColumns.some((column) => column.name === "headers_sealed_by")) {
      // `headerSealState` of config_json: the key ids that sealed its header values, "plain" while any is plain,
      // "" none. NULL: written by code from before sealing (V2-L16), not yet checked.
      this.ctx.storage.sql.exec("ALTER TABLE config ADD COLUMN headers_sealed_by TEXT");
    }
    const vmSessionColumns = this.ctx.storage.sql.exec<{ name: string }>("PRAGMA table_info(vm_session)").toArray();
    if (!vmSessionColumns.some((column) => column.name === "policy_key")) {
      // `sandboxPolicyKey` of the policy the cached VM was booted under ("": unrestricted and writable).
      this.ctx.storage.sql.exec("ALTER TABLE vm_session ADD COLUMN policy_key TEXT NOT NULL DEFAULT ''");
    }
    const scheduleColumns = this.ctx.storage.sql.exec<{ name: string }>("PRAGMA table_info(schedules)").toArray();
    if (!scheduleColumns.some((column) => column.name === "time_zone")) {
      this.ctx.storage.sql.exec("ALTER TABLE schedules ADD COLUMN time_zone TEXT");
    }
    const deliveryColumns = this.ctx.storage.sql.exec<{ name: string }>("PRAGMA table_info(app_webhook_deliveries)").toArray();
    if (!deliveryColumns.some((column) => column.name === "required")) {
      this.ctx.storage.sql.exec("ALTER TABLE app_webhook_deliveries ADD COLUMN required INTEGER NOT NULL DEFAULT 1");
    }
    const runColumns = this.ctx.storage.sql.exec<{ name: string }>("PRAGMA table_info(runs)").toArray();
    if (!runColumns.some((column) => column.name === "spend_limit_usd")) {
      this.ctx.storage.sql.exec("ALTER TABLE runs ADD COLUMN spend_limit_usd REAL");
    }
    if (!runColumns.some((column) => column.name === "actor")) {
      this.ctx.storage.sql.exec("ALTER TABLE runs ADD COLUMN actor TEXT");
    }
    if (!runColumns.some((column) => column.name === "session_budget_usd")) {
      // A Managed Agents session's cumulative budget (startSessionRun): the run's limit is recomputed from it when the
      // run starts (runSpendLimit), so a turn queued behind another one sees what that one spent (#1439).
      this.ctx.storage.sql.exec("ALTER TABLE runs ADD COLUMN session_budget_usd REAL");
    }
    if (!runColumns.some((column) => column.name === "origin_json")) {
      this.ctx.storage.sql.exec("ALTER TABLE runs ADD COLUMN origin_json TEXT");
    }
    if (!runColumns.some((column) => column.name === "baseline_entry_id")) {
      this.ctx.storage.sql.exec("ALTER TABLE runs ADD COLUMN baseline_entry_id INTEGER");
    }
    if (!runColumns.some((column) => column.name === "pi_progress_json")) {
      this.ctx.storage.sql.exec("ALTER TABLE runs ADD COLUMN pi_progress_json TEXT");
    }
    if (!runColumns.some((column) => column.name === "output_schema_retries")) {
      this.ctx.storage.sql.exec("ALTER TABLE runs ADD COLUMN output_schema_retries INTEGER");
    }
    if (!runColumns.some((column) => column.name === "output_grade_json")) {
      this.ctx.storage.sql.exec("ALTER TABLE runs ADD COLUMN output_grade_json TEXT");
    }
    if (!runColumns.some((column) => column.name === "outcome_json")) {
      this.ctx.storage.sql.exec("ALTER TABLE runs ADD COLUMN outcome_json TEXT");
    }
    if (!runColumns.some((column) => column.name === "billing_model")) {
      this.ctx.storage.sql.exec("ALTER TABLE runs ADD COLUMN billing_model TEXT");
    }
    if (!runColumns.some((column) => column.name === "billing_key_scope")) {
      this.ctx.storage.sql.exec("ALTER TABLE runs ADD COLUMN billing_key_scope TEXT");
      this.ctx.storage.sql.exec(`UPDATE runs SET billing_key_scope = (SELECT json_extract(config_json, '$.keyScope') FROM config WHERE id = 1)
        WHERE status IN ('queued', 'running', 'input_required')`);
    }
    if (!runColumns.some((column) => column.name === "agent_seg_started_at")) {
      this.ctx.storage.sql.exec("ALTER TABLE runs ADD COLUMN agent_seg_started_at INTEGER");
    }
    ensureRunSettlementColumn(this.ctx.storage.sql);
    const metaColumns = this.ctx.storage.sql
      .exec<{ name: string }>("PRAGMA table_info(pi_entry_meta)")
      .toArray();
    if (!metaColumns.some((column) => column.name === "repo_commit")) {
      this.ctx.storage.sql.exec("ALTER TABLE pi_entry_meta ADD COLUMN repo_commit TEXT");
    }
    this.sqlReady = true;
    this.startAlarmJobs();

    const dreamRow = this.ctx.storage.sql
      .exec<{ v: string }>(`SELECT v FROM runtime_kv WHERE k = 'last_dreamed_seq' LIMIT 1`)
      .toArray()[0];
    if (dreamRow?.v) {
      this.lastDreamedSeq = Number(dreamRow.v) || 0;
    }

    const idleCompactRow = this.ctx.storage.sql
      .exec<{ v: string }>(`SELECT v FROM runtime_kv WHERE k = 'last_idle_compacted_seq' LIMIT 1`)
      .toArray()[0];
    if (idleCompactRow?.v) {
      this.lastIdleCompactedSeq = Number(idleCompactRow.v) || 0;
    }

    const failureRows = this.ctx.storage.sql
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
          this.dreamFailedSeq = seq;
          this.dreamFailures = failures;
          this.dreamRetryAfter = retryAfter;
        } else if (row.k === "maintenance_failure:idle_compact") {
          this.idleCompactionFailedSeq = seq;
          this.idleCompactionFailures = failures;
          this.idleCompactionRetryAfter = retryAfter;
        }
      } catch {}
    }

    // Recover queued runs and any pending channel replies for already-terminal runs persisted before an isolate restart.
    if (this.readConfigOrNull()) {
      this.reconcilePendingChannelReplies();
      if (!this.activeRunId) {
        const hasQueued = this.ctx.storage.sql
          .exec<{ id: string }>(`SELECT id FROM runs WHERE status = 'queued' LIMIT 1`)
          .toArray();
        if (hasQueued.length > 0) {
          this.ctx.waitUntil(this.drainRunQueue());
        }
      }
    }
  }

  private readConfigOrNull(): AgentConfig | null {
    if (this.cachedConfig) return this.cachedConfig;
    if (!this.sqlReady) {
      const hasConfig = this.ctx.storage.sql
        .exec<{ name: string }>("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'config' LIMIT 1")
        .toArray();
      if (hasConfig.length === 0) return null;
    }
    const rows = this.ctx.storage.sql
      .exec<{ config_json: string }>(`SELECT config_json FROM config WHERE id = 1`)
      .toArray();
    if (!rows[0]) return null;
    const parsed = JSON.parse(rows[0].config_json) as AgentConfig;
    // Normalize legacy config rows transparently onto Pi without rejecting existing prod agents
    this.cachedConfig = { ...parsed, engine: "pi" };
    return this.cachedConfig;
  }

  /** True while a paged fork is still copying history into this agent: it must not serve runs half-built. */
  isForkSeeding(): boolean {
    this.ensureSql();
    return (
      this.ctx.storage.sql.exec(`SELECT 1 FROM runtime_kv WHERE k = 'fork_seeding' LIMIT 1`).toArray().length > 0
    );
  }

  private assertNotForkSeeding(): void {
    if (this.isForkSeeding()) {
      throw new ApiError(409, "agent_seeding", "This forked agent has not finished copying its history");
    }
  }

  private requireConfig(): AgentConfig {
    const cfg = this.readConfigOrNull();
    if (!cfg) {
      throw new ApiError(404, "agent_not_initialized", "Agent is not initialized");
    }
    return cfg;
  }

  private writeConfig(cfg: AgentConfig): void {
    const now = Math.max(Date.now(), (this.cachedConfig?.updatedAt ?? 0) + 1);
    const normalized: AgentConfig = { ...cfg, engine: "pi", updatedAt: now };
    this.ctx.storage.sql.exec(
      `INSERT INTO config (id, config_json, updated_at, headers_sealed_by)
       VALUES (1, ?1, ?2, ?3)
       ON CONFLICT(id) DO UPDATE SET config_json = excluded.config_json, updated_at = excluded.updated_at,
         headers_sealed_by = excluded.headers_sealed_by`,
      JSON.stringify(normalized),
      now,
      headerSealState(normalized),
    );
    this.cachedConfig = normalized;
  }

  /**
   * Lazy migration of a config stored before header sealing (V2-L16): its plain MCP and webhook header values are
   * sealed in place, keeping updatedAt. Runs on a write, a state read and a run's start, so an idle agent is sealed
   * the next time it is used. A write that lands during the sealing wins and is sealed on its own path.
   */
  private async sealStoredHeaders(): Promise<void> {
    this.ensureSql();
    const cfg = this.readConfigOrNull();
    if (!cfg || !needsHeaderSealing(this.env, cfg)) return;
    const sealed = await sealConfigHeaders(this.env, cfg.tenantId, cfg);
    if (this.readConfigOrNull() !== cfg) return;
    const normalized: AgentConfig = { ...sealed, engine: "pi" };
    this.ctx.storage.sql.exec(
      `UPDATE config SET config_json = ?1, headers_sealed_by = ?2 WHERE id = 1`,
      JSON.stringify(normalized),
      headerSealState(normalized),
    );
    this.cachedConfig = normalized;
  }

  /** A config as an RPC result carries it: header values opened, so no sealed value leaves this object. */
  private async configForRpc<T extends AgentConfig>(cfg: T): Promise<T> {
    return openConfigHeaders(this.env, cfg.tenantId, cfg);
  }

  /**
   * Queues a webhook event on this agent's durable outbox. `required` deliveries (app turn
   * webhooks) retry on any non-2xx without a cap; others retry on 5xx/transport failures up to
   * APP_WEBHOOK_MAX_ATTEMPTS and are then dropped with an error log. `"server_errors"` deliveries retry 5xx, 429 and
   * transport failures without a cap but take any other 4xx as final (logged, not retried), so a receiver that refuses
   * an event cannot pile up its deliveries.
   *
   * `eventId`, when given, is the event's stable id (the envelope's `id` and `X-CamelRun-Delivery`): enqueueing the
   * same id again while it is still in the outbox adds nothing, and a receiver deduplicates a redelivery by it.
   */
  private enqueueAppWebhook(
    tenantId: string,
    eventType: string,
    payload: Record<string, unknown>,
    required: boolean | "server_errors" = true,
    hasAppSubscription = false,
    eventId?: string,
    outlivesAgent = false,
  ): void {
    const event: Extract<QueueMessagePayload, { kind: "webhook" }> = {
      kind: "webhook", tenantId, eventType, eventId: eventId ?? randomId("evt", 16), createdAt: Date.now(), payload,
    };
    if (outlivesAgent && this.destroying) {
      // Raised by the agent's deletion (a browser session's time billed as it closes): the outbox is wiped with the
      // agent, so the event goes to the events queue (retried there; a 4xx is final), or is delivered now without one.
      this.ctx.waitUntil(
        (this.env.EVENTS_QUEUE ? this.env.EVENTS_QUEUE.send(event) : deliverWebhookMessage(this.env, event, required === true)).catch((error) => {
          console.error({ message: "Webhook event dropped", tenantId, eventType, eventId: event.eventId, error: error instanceof Error ? error.message : String(error) });
          recordCriticalSignal(this.env.ANALYTICS, "outbound_delivery_dropped", { tenantId, agentId: this.readConfigOrNull()?.id ?? "", detail: `webhook ${eventType} ${event.eventId}: enqueue failed at agent deletion` });
        }),
      );
      return;
    }
    const insert = () => {
      this.ctx.storage.sql.exec(
        "INSERT OR IGNORE INTO app_webhook_deliveries (id, message_json, next_attempt_at, required) VALUES (?, ?, ?, ?)",
        event.eventId, JSON.stringify(event), event.createdAt, required === "server_errors" ? 2 : required ? 1 : 0,
      );
    };
    if (hasAppSubscription) {
      // An app turn webhook has a destination by construction: committed synchronously, at least once.
      insert();
      return;
    }
    // Tenant-webhook events: with no enabled webhook there is nothing to deliver, so skip the outbox
    // rows and alarm pushes entirely. With one, the row is committed (and the alarm armed) at least once.
    this.ctx.waitUntil(
      // The stub lookup runs inside the chain so a synchronous throw (missing binding) takes the
      // fail-open path below instead of escaping the event recorder.
      Promise.resolve()
        .then(() => getTenantStub(this.env, tenantId).listEnabledWebhookTargets())
        .then(async (hooks) => {
          if (hooks.length === 0 || this.destroying || !this.sqlReady) return;
          // An opt-in event type has no row unless an endpoint names it.
          if (OPT_IN_WEBHOOK_EVENTS.has(eventType) && !hooks.some((hook) => webhookSubscribes(hook.events, eventType))) return;
          insert();
          await this.scheduleNextAlarm();
        })
        .catch((error) => {
          // The destination lookup failed: fail open and enqueue, so delivery is never silently lost.
          console.warn("Webhook destination lookup failed; enqueueing", {
            tenantId,
            error: error instanceof Error ? error.message : String(error),
          });
          if (this.destroying || !this.sqlReady) return;
          insert();
          return this.scheduleNextAlarm();
        }),
    );
  }

  /**
   * Durable hand-off for an outbound message produced on another path (a channel reply): the row
   * is committed before the caller returns, and the outbox delivers it with retries. Replaces a
   * `EVENTS_QUEUE.send(...).catch(() => {})` whose failure dropped the reply silently.
   */
  async enqueueOutboundDelivery(message: QueueMessagePayload): Promise<{ id: string }> {
    this.ensureSql();
    const id = message.kind === "webhook" ? message.eventId : randomId("out", 16);
    this.ctx.storage.sql.exec(
      "INSERT INTO app_webhook_deliveries (id, message_json, next_attempt_at, required) VALUES (?, ?, ?, 0)",
      id, JSON.stringify(message), Date.now(),
    );
    this.ctx.waitUntil(this.scheduleNextAlarm());
    return { id };
  }

  /**
   * Durably registers an outbound channel reply for an async (`wait: false`) run so that
   * when the run settles, the reply text is placed on `app_webhook_deliveries` and delivered
   * with retries. If the run already settled before this RPC arrived, enqueues immediately.
   */
  async registerChannelReplyOnRunComplete(
    runId: string,
    template: Omit<Extract<QueueMessagePayload, { kind: "channel_reply" }>, "replyText">,
  ): Promise<{ queued: boolean }> {
    this.ensureSql();
    const existing = this.materializeRunRecordOrNull(runId);
    if (
      existing &&
      (existing.status === "completed" || existing.status === "failed" || existing.status === "cancelled")
    ) {
      if (!existing.text) return { queued: false };
      await this.enqueueOutboundDelivery({ ...template, replyText: existing.text });
      return { queued: true };
    }
    this.ctx.storage.sql.exec(
      `INSERT OR REPLACE INTO pending_channel_replies (run_id, message_json, created_at)
       VALUES (?1, ?2, ?3)`,
      runId,
      JSON.stringify(template),
      Date.now(),
    );
    return { queued: false };
  }

  private flushPendingChannelReplyInTx(runId: string, replyText: string): number {
    if (this.destroying || !this.sqlReady) return 0;
    const sql = this.ctx.storage.sql;
    const rows = sql
      .exec<{ run_id: string; message_json: string }>(
        `SELECT p.run_id, p.message_json
         FROM pending_channel_replies p
         LEFT JOIN runs r ON r.id = p.run_id
         WHERE p.run_id = ?1 OR r.batched_into = ?1`,
        runId,
      )
      .toArray();
    if (rows.length === 0) return 0;
    let enqueued = 0;
    const now = Date.now();
    for (const row of rows) {
      const deleted = sql.exec(`DELETE FROM pending_channel_replies WHERE run_id = ?1`, row.run_id);
      if (deleted.rowsWritten === 0) continue;
      if (!replyText) continue;
      const template = JSON.parse(row.message_json) as Omit<
        Extract<QueueMessagePayload, { kind: "channel_reply" }>,
        "replyText"
      >;
      const msg: Extract<QueueMessagePayload, { kind: "channel_reply" }> = {
        ...template,
        replyText,
      };
      sql.exec(
        "INSERT INTO app_webhook_deliveries (id, message_json, next_attempt_at, required) VALUES (?, ?, ?, 0)",
        randomId("out", 16),
        JSON.stringify(msg),
        now,
      );
      enqueued++;
    }
    return enqueued;
  }

  private flushPendingChannelReply(runId: string, replyText: string): void {
    const enqueued = this.flushPendingChannelReplyInTx(runId, replyText);
    if (enqueued > 0) {
      this.ctx.waitUntil(this.scheduleNextAlarm());
    }
  }

  private hasReconcilablePendingChannelReplies(): boolean {
    if (this.destroying || !this.sqlReady) return false;
    return (
      this.ctx.storage.sql
        .exec(
          `SELECT 1
           FROM pending_channel_replies p
           LEFT JOIN runs r ON r.id = p.run_id
           LEFT JOIN runs pr ON pr.id = r.batched_into
           WHERE r.id IS NULL
              OR r.status IN ('completed', 'failed', 'cancelled')
              OR pr.status IN ('completed', 'failed', 'cancelled')
           LIMIT 1`,
        )
        .toArray().length > 0
    );
  }

  /**
   * Moves any `pending_channel_replies` whose run (or `batched_into` primary run) is already
   * terminal into `app_webhook_deliveries`, so a DO crash between terminal run commit and
   * `onRunSettled` can never strand a completed channel reply.
   */
  private reconcilePendingChannelReplies(scheduleAlarm = true, now = Date.now()): number {
    if (this.destroying || !this.sqlReady) return 0;
    const sql = this.ctx.storage.sql;
    const rows = sql
      .exec<{
        run_id: string;
        message_json: string;
        status: string | null;
        text: string | null;
        primary_status: string | null;
        primary_text: string | null;
      }>(
        `SELECT p.run_id, p.message_json, r.status, r.text,
                pr.status AS primary_status, pr.text AS primary_text
         FROM pending_channel_replies p
         LEFT JOIN runs r ON r.id = p.run_id
         LEFT JOIN runs pr ON pr.id = r.batched_into
         WHERE r.id IS NULL
            OR r.status IN ('completed', 'failed', 'cancelled')
            OR pr.status IN ('completed', 'failed', 'cancelled')`,
      )
      .toArray();
    if (rows.length === 0) return 0;

    let enqueued = 0;
    const moveRows = (): void => {
      for (const row of rows) {
        const deleted = sql.exec(`DELETE FROM pending_channel_replies WHERE run_id = ?1`, row.run_id);
        if (deleted.rowsWritten === 0) continue;
        const runIsTerminal =
          row.status === "completed" || row.status === "failed" || row.status === "cancelled";
        const replyText = runIsTerminal ? (row.text ?? "") : (row.primary_text ?? "");
        if (!replyText) continue;
        const template = JSON.parse(row.message_json) as Omit<
          Extract<QueueMessagePayload, { kind: "channel_reply" }>,
          "replyText"
        >;
        const msg: Extract<QueueMessagePayload, { kind: "channel_reply" }> = {
          ...template,
          replyText,
        };
        sql.exec(
          "INSERT INTO app_webhook_deliveries (id, message_json, next_attempt_at, required) VALUES (?, ?, ?, 0)",
          randomId("out", 16),
          JSON.stringify(msg),
          now,
        );
        enqueued++;
      }
    };
    if (typeof this.ctx.storage.transactionSync === "function") {
      this.ctx.storage.transactionSync(moveRows);
    } else {
      moveRows();
    }
    if (enqueued > 0 && scheduleAlarm) {
      this.ctx.waitUntil(this.scheduleNextAlarm());
    }
    return enqueued;
  }

  // ---- Channel turns: the ChannelDO watches its runs ----

  private mayHaveChannelWatches = true;
  private channelProgress = new Map<string, { text: string; status?: string; lastPush: number; timer: boolean }>();

  /**
   * #1388: a channel answers as this existing agent. Only the agent's `channel` binding changes (it gives the agent
   * `send_channel_message`); its instructions, tools, model, memory and files stay as they are. An agent answers on
   * one channel at most: one already bound to another channel is refused. `channel: null` removes the binding, only
   * while it still names `expectChannelId`, so a channel let go never unbinds the agent from the one that took it.
   */
  async bindChannel(input: {
    tenantId: string;
    channel: { id: string; kind: string } | null;
    expectChannelId?: string;
  }): Promise<{ channel: { id: string; kind: string } | null }> {
    this.ensureSql();
    const cfg = this.requireConfig();
    if (input.tenantId !== cfg.tenantId) throw new ApiError(403, "forbidden", "A channel may only use its own tenant's agents");
    if (input.channel) {
      if (cfg.channel && cfg.channel.id !== input.channel.id) {
        throw new ApiError(409, "agent_on_another_channel", `This agent already answers on channel ${cfg.channel.id}`);
      }
      if (cfg.channel?.id === input.channel.id && cfg.channel.kind === input.channel.kind) return { channel: cfg.channel };
      this.writeConfig({ ...cfg, channel: { id: input.channel.id, kind: input.channel.kind } });
      return { channel: input.channel };
    }
    if (!cfg.channel || cfg.channel.id !== input.expectChannelId) return { channel: cfg.channel ?? null };
    const { channel: _dropped, ...rest } = cfg;
    this.writeConfig(rest as AgentConfig);
    return { channel: null };
  }

  /**
   * A ChannelDO watches a run it started: input_required and the run's end reach it through the durable outbox
   * (`channel_event`), and its streaming text at most about once a second (best effort). A run that already
   * settled or paused is delivered at once.
   */
  async watchRunForChannel(runId: string, watcher: { channelId: string; tenantId: string }): Promise<{ status: string }> {
    this.ensureSql();
    const cfg = this.requireConfig();
    if (watcher.tenantId !== cfg.tenantId) throw new ApiError(403, "forbidden", "A channel may only watch its own tenant's runs");
    this.mayHaveChannelWatches = true;
    this.ctx.storage.sql.exec(
      `INSERT INTO channel_run_watches (run_id, channel_id, tenant_id, created_at) VALUES (?1, ?2, ?3, ?4)
       ON CONFLICT(run_id) DO NOTHING`,
      runId, watcher.channelId, watcher.tenantId, Date.now(),
    );
    const record = this.materializeRunRecordOrNull(runId);
    if (!record) return { status: "unknown" };
    if (record.status === "completed" || record.status === "failed" || record.status === "cancelled") {
      this.queueChannelRunEvent(runId, `run_${record.status}`, { text: record.text, error: record.error });
    } else if (record.status === "input_required") {
      const input = record.inputs.find(entry => entry.status === "pending");
      if (input) {
        this.queueChannelRunEvent(runId, "input_required", { inputId: input.id, kind: input.kind, prompt: input.prompt as Record<string, unknown> });
      }
    }
    return { status: record.status };
  }

  /** A run a streaming channel watches needs its text as it is written, like a connected event subscriber. */
  private activeRunStreamsToChannel(): boolean {
    if (!this.mayHaveChannelWatches || !this.activeRunId || !this.sqlReady) return false;
    return this.ctx.storage.sql
      .exec("SELECT 1 FROM channel_run_watches WHERE run_id = ?1 AND stream = 1 LIMIT 1", this.activeRunId)
      .toArray().length > 0;
  }

  private channelWatchesFor(runId: string): Array<{ run_id: string; channel_id: string; tenant_id: string }> {
    if (!this.mayHaveChannelWatches || !this.sqlReady) return [];
    const rows = this.ctx.storage.sql
      .exec<{ run_id: string; channel_id: string; tenant_id: string }>(
        `SELECT w.run_id, w.channel_id, w.tenant_id FROM channel_run_watches w
         LEFT JOIN runs r ON r.id = w.run_id
         WHERE w.run_id = ?1 OR r.batched_into = ?1`,
        runId,
      ).toArray();
    if (rows.length === 0) {
      this.mayHaveChannelWatches = this.ctx.storage.sql.exec("SELECT 1 FROM channel_run_watches LIMIT 1").toArray().length > 0;
    }
    return rows;
  }

  /** A watched run paused or ended: one durable `channel_event` per watcher. */
  private queueChannelRunEvent(runId: string, type: string, data: Record<string, unknown>): void {
    if (this.destroying) return;
    const watches = this.channelWatchesFor(runId);
    if (watches.length === 0) return;
    const cfg = this.readConfigOrNull();
    if (!cfg) return;
    const terminal = type !== "input_required";
    const now = Date.now();
    for (const watch of watches) {
      const event: ChannelRunEvent = {
        channelId: watch.channel_id,
        tenantId: watch.tenant_id,
        agentId: cfg.id,
        runId: watch.run_id,
        type: type === "input_required" ? "input_required" : (type.slice(4) as "completed" | "failed" | "cancelled"),
        ...(typeof data.text === "string" ? { text: data.text } : {}),
        ...(data.error ? { error: data.error as { code?: string; message?: string } } : {}),
        ...(type === "input_required" ? {
          input: {
            id: String(data.inputId ?? (data.input as { id?: string } | undefined)?.id ?? ""),
            kind: (data.kind === "approval" ? "approval" : "question") as "approval" | "question",
            prompt: (data.prompt ?? {}) as Record<string, unknown>,
          },
        } : {}),
      };
      this.ctx.storage.sql.exec(
        "INSERT INTO app_webhook_deliveries (id, message_json, next_attempt_at, required) VALUES (?, ?, ?, 0)",
        randomId("out", 16), JSON.stringify({ kind: "channel_event", tenantId: watch.tenant_id, event } satisfies QueueMessagePayload), now,
      );
      if (terminal) this.ctx.storage.sql.exec("DELETE FROM channel_run_watches WHERE run_id = ?1", watch.run_id);
    }
    if (terminal) this.channelProgress.delete(runId);
    this.ctx.waitUntil(this.scheduleNextAlarm());
  }

  /** Streaming text and tool status for watched runs: coalesced in memory, pushed at most about once a second. */
  private noteChannelProgress(runId: string, type: string, data: Record<string, unknown>): void {
    if (type !== "text_delta" && type !== "tool_call_start") return;
    if (!this.mayHaveChannelWatches) return;
    let state = this.channelProgress.get(runId);
    if (!state) {
      if (this.channelWatchesFor(runId).length === 0) return;
      state = { text: "", lastPush: 0, timer: false };
      this.channelProgress.set(runId, state);
    }
    if (type === "text_delta" && typeof data.delta === "string") state.text += data.delta;
    if (type === "tool_call_start" && typeof data.name === "string") state.status = `is using ${data.name}…`;
    if (state.timer) return;
    const wait = Math.max(0, state.lastPush + CHANNEL_PROGRESS_INTERVAL_MS - Date.now());
    state.timer = true;
    const push = async () => {
      const current = this.channelProgress.get(runId);
      if (!current) return;
      current.timer = false;
      current.lastPush = Date.now();
      const status = current.status;
      current.status = undefined;
      for (const watch of this.channelWatchesFor(runId)) {
        await getChannelStub(this.env, watch.channel_id)
          .onRunProgress({ runId: watch.run_id, text: current.text, ...(status && !current.text ? { status } : {}) })
          .catch(() => {});
      }
    };
    this.ctx.waitUntil(new Promise<void>(resolve => setTimeout(() => { void push().finally(resolve); }, wait)));
  }

  /**
   * Memory stores mounted into this agent's workspace (a Managed Agents session's `memory_store` resources): set once
   * when the session is created, then kept by `syncMemoryMounts`.
   */
  async setMemoryMounts(state: MemoryMountsState): Promise<void> {
    this.ensureSql();
    this.ctx.storage.sql.exec(
      `INSERT INTO runtime_kv (k, v) VALUES ('memory_mounts', ?1) ON CONFLICT(k) DO UPDATE SET v = excluded.v`,
      JSON.stringify(state),
    );
  }

  private readMemoryMounts(): MemoryMountsState | null {
    const row = this.ctx.storage.sql.exec<{ v: string }>(`SELECT v FROM runtime_kv WHERE k = 'memory_mounts' LIMIT 1`).toArray()[0];
    return row ? (JSON.parse(row.v) as MemoryMountsState) : null;
  }

  /**
   * Syncs the mounted memory stores with the workspace (`reconcileMemoryMounts`): at a turn's end (the alarm job after
   * a run settles) and before a turn starts (the facade, when the store moved). Before a turn it does nothing while a
   * run is active: that run's end syncs. One sync at a time.
   */
  async syncMemoryMounts(reason: "turn_start" | "turn_end"): Promise<{ synced: boolean; saved: number; skipped: number }> {
    this.ensureSql();
    const run = async () => {
      const state = this.readMemoryMounts();
      if (!state) return { synced: false, saved: 0, skipped: 0 };
      if (reason === "turn_start" && this.activeRunId) return { synced: false, saved: 0, skipped: 0 };
      const cfg = this.requireConfig();
      const repo = await this.ensureAgentRepository();
      const out = await reconcileMemoryMounts(
        { env: this.env, tenantId: cfg.tenantId, tenant: getTenantStub(this.env, cfg.tenantId) },
        { ...repo, holder: cfg.id },
        state,
        { onlyIfStale: reason === "turn_start" },
      );
      if (!this.destroying) await this.setMemoryMounts(out.state);
      return { synced: true, saved: out.saved, skipped: out.skipped.length };
    };
    const next = this.memorySync.then(run, run);
    this.memorySync = next.catch(() => undefined);
    return next;
  }

  private memorySync: Promise<unknown> = Promise.resolve();

  /**
   * Runs the workspace setup commands not done yet (a Managed Agents session's `github_repository` clones,
   * compat/anthropic/github.ts) in this agent's sandbox, in order, one call at a time: the same VM, policy, billing and
   * workspace commit as a bash call, whatever tools the agent has. A step that exits 0 is recorded as done (by its id)
   * and never runs again; a failed one runs again on the next call. Answers each step's outcome (`done`: it had already
   * succeeded). `version` 1 is this contract: callers check it, code from before it has no such method.
   */
  async runWorkspaceSetup(steps: WorkspaceSetupStep[]): Promise<{ version: 1; results: WorkspaceSetupResult[] }> {
    this.ensureSql();
    if (this.destroying) throw new ApiError(409, "agent_deleting", "Agent deletion is in progress");
    if (!Array.isArray(steps) || steps.length > 64) throw new ApiError(400, "invalid_request", "steps must be an array of at most 64 steps");
    for (const st of steps) {
      if (!st || typeof st.id !== "string" || !/^[A-Za-z0-9_:-]{1,128}$/.test(st.id) || typeof st.command !== "string" || st.command.length > 16_384) {
        throw new ApiError(400, "invalid_request", "each step needs an id and a command");
      }
    }
    const run = async (): Promise<{ version: 1; results: WorkspaceSetupResult[] }> => {
      const results: WorkspaceSetupResult[] = [];
      for (const st of steps) {
        if (this.readSetupDone().has(st.id)) {
          results.push({ id: st.id, ok: true, done: true, exitCode: 0, stdout: "", stderr: "" });
          continue;
        }
        const timeoutS = Math.max(1, Math.min(Number(st.timeoutS) || 600, 1170));
        try {
          const out = await this.trackAuxiliaryWork(() => this.ensurePiEngine().executeSetupCommand(st.command, timeoutS));
          const ok = out.exitCode === 0;
          if (ok && !this.destroying) {
            const done = this.readSetupDone();
            done.add(st.id);
            this.ctx.storage.sql.exec(
              `INSERT INTO runtime_kv (k, v) VALUES ('workspace_setup_done', ?1) ON CONFLICT(k) DO UPDATE SET v = excluded.v`,
              JSON.stringify([...done]),
            );
          }
          results.push({ id: st.id, ok, done: false, exitCode: out.exitCode, stdout: out.stdout.slice(-4000), stderr: out.stderr.slice(-4000) });
        } catch (err) {
          // The command did not run to an exit (no VM, no credits, a policy refusal): reported, never treated as done.
          results.push({ id: st.id, ok: false, done: false, exitCode: null, stdout: "", stderr: "", error: err instanceof Error ? err.message.slice(0, 1000) : String(err).slice(0, 1000) });
        }
      }
      return { version: 1, results };
    };
    const next = this.setupChain.then(run, run);
    this.setupChain = next.catch(() => undefined);
    return next;
  }

  private setupChain: Promise<unknown> = Promise.resolve();

  private readSetupDone(): Set<string> {
    const row = this.ctx.storage.sql.exec<{ v: string }>(`SELECT v FROM runtime_kv WHERE k = 'workspace_setup_done' LIMIT 1`).toArray()[0];
    return new Set(row ? (JSON.parse(row.v) as string[]) : []);
  }

  /**
   * The agent's repository, after recording its read-only workspace policy in that lineage (syncWorkspaceAccess):
   * every write path an agent has goes through here first, so the lineage refuses read-only content VM or no VM.
   */
  async ensureAgentRepository(): Promise<{
    repoId: string;
    lineage: string;
    branch: string;
  }> {
    const repo = await this.resolveAgentRepository();
    await this.syncWorkspaceAccess(repo.lineage);
    return repo;
  }

  /**
   * Records `workspace` (agent config) as this agent's holder policy in `lineage`, once per change of either. A
   * failure throws: a write must not proceed when the lineage may not know the agent is read-only.
   */
  private async syncWorkspaceAccess(lineage: string): Promise<void> {
    const cfg = this.requireConfig();
    const sql = this.ctx.storage.sql;
    const want = `${lineage}\n${workspaceAccessKey(cfg.workspace)}`;
    const have = sql
      .exec<{ v: string }>("SELECT v FROM runtime_kv WHERE k = 'workspace_access_synced'")
      .toArray()[0]?.v;
    if (have === want) return;
    // A writable agent that never recorded a policy has nothing to clear.
    if (have === undefined && !isRestricted(cfg.workspace)) return;
    await new CamelFsClient(this.env, cfg.tenantId).setHolderAccess(lineage, cfg.id, cfg.workspace);
    sql.exec("INSERT OR REPLACE INTO runtime_kv (k, v) VALUES ('workspace_access_synced', ?1)", want);
  }

  private async resolveAgentRepository(): Promise<{
    repoId: string;
    lineage: string;
    branch: string;
  }> {
    this.ensureSql();
    const cfg = this.requireConfig();
    const tenantStub = getTenantStub(this.env, cfg.tenantId);

    if (cfg.repoId && cfg.lineage) {
      return { repoId: cfg.repoId, lineage: cfg.lineage, branch: cfg.branch };
    }

    if (cfg.repoId && !cfg.lineage) {
      const repo = await tenantStub.getRepo(cfg.repoId);
      cfg.lineage = repo.lineage;
      if (!cfg.branch) cfg.branch = repo.defaultRef;
      this.writeConfig({ ...this.requireConfig(), lineage: cfg.lineage, branch: cfg.branch });
      return { repoId: cfg.repoId, lineage: repo.lineage, branch: cfg.branch };
    }

    async function provision(stub: typeof tenantStub) {
      const startedAt = Date.now();
      // One call creates the repo and points the agent's index row at it.
      const created: { repoId: string; lineage: string; defaultRef: string; agentIndexed?: boolean } =
        await stub.createRepo({ name: `${cfg.key}-repo`, forAgent: { agentId: cfg.id, ...(cfg.branch ? { branch: cfg.branch } : {}) } });
      const branch = cfg.branch || created.defaultRef;
      // A TenantDO from before forAgent (Durable Object updates are deferred up to a day) creates the repo but leaves
      // the agent's index row without it; a later keyed upsert would then detach the workspace (#1444). Without the
      // acknowledgement, point the row at the repo before the repo counts as provisioned. updateAgentRepo is idempotent.
      if (created.agentIndexed !== true) await stub.updateAgentRepo(cfg.id, created.repoId, branch);
      console.log(JSON.stringify({ event: "agent_repo_provisioned", agentId: cfg.id, createRepoMs: Date.now() - startedAt }));
      return { repoId: created.repoId, lineage: created.lineage, branch };
    }
    this.repoProvisioning ??= provision(tenantStub);
    try {
      const repo = await this.repoProvisioning;
      this.writeConfig({ ...this.requireConfig(), ...repo });
      return repo;
    } finally {
      this.repoProvisioning = undefined;
    }
  }

  private nextEventSeq(): number {
    const sql = this.ctx.storage.sql;
    if (!this.eventSeqLoaded) {
      this.ensureSql();
      const row = sql
        .exec<{ seq: number }>("SELECT coalesce(max(seq), 0) AS seq FROM events")
        .one();
      const reserved = sql.exec<{ v: string }>(
        "SELECT v FROM runtime_kv WHERE k = 'event_seq_reserved_until'",
      ).toArray()[0];
      this.lastEventSeq = Math.max(row.seq, Number(reserved?.v ?? 0));
      this.eventSeqLoaded = true;
    }
    if (this.lastEventSeq >= this.eventSeqReservedUntil) {
      // A recycled isolate must advance past even the ephemeral events sent before the reset.
      this.eventSeqReservedUntil = this.lastEventSeq + 128;
      sql.exec(
        "INSERT OR REPLACE INTO runtime_kv (k, v) VALUES ('event_seq_reserved_until', ?1)",
        String(this.eventSeqReservedUntil),
      );
    }
    this.lastEventSeq += 1;
    return this.lastEventSeq;
  }

  private dispatchLiveEvent(record: AgentEventRecord): void {
    const wsPayload = JSON.stringify({
      type: "event",
      seq: record.seq,
      runId: record.runId,
      event: {
        type: record.type,
        data: record.data,
        createdAt: record.createdAt,
      },
    });

    for (const ws of this.ctx.getWebSockets()) {
      try {
        ws.send(wsPayload);
      } catch {
        // Closed socket
      }
    }
  }

  private broadcastEphemeralEvent(
    runId: string | null,
    type: string,
    data: Record<string, unknown>,
  ): AgentEventRecord {
    const now = Date.now();
    const seq = this.nextEventSeq();
    const record: AgentEventRecord = {
      seq,
      runId,
      type,
      data,
      createdAt: now,
    };
    this.ephemeralEvents.push(record);
    if (this.ephemeralEvents.length > 512) {
      this.ephemeralEvents.splice(0, this.ephemeralEvents.length - 512);
    }
    if (runId) {
      this.lastRunActivityAt.set(runId, now);
      if (this.lastRunActivityAt.size > 64) {
        const oldest = this.lastRunActivityAt.keys().next().value;
        if (oldest !== undefined) this.lastRunActivityAt.delete(oldest);
      }
      if (RUN_LIFECYCLE_EVENTS.has(type)) {
        const code = (data.error as { code?: unknown } | undefined)?.code ?? data.code;
        this.logRunLifecycle(runId, type, typeof code === "string" ? code : undefined);
      }
    }
    this.dispatchLiveEvent(record);
    if (runId) this.noteChannelProgress(runId, type, data);
    return record;
  }

  private recordAndBroadcastEvent(
    runId: string | null,
    type: string,
    data: Record<string, unknown>,
  ): AgentEventRecord {
    const now = Date.now();
    const seq = this.nextEventSeq();
    const dataJson = JSON.stringify(data);
    this.ctx.storage.sql.exec(
      `INSERT INTO events (seq, run_id, type, data_json, created_at) VALUES (?1, ?2, ?3, ?4, ?5)`,
      seq,
      runId,
      type,
      dataJson,
      now,
    );
    if (runId) this.queueRunReport(runId, seq, type, now, data.error);
    // Trim the ring every EVENTS_TRIM_EVERY inserts, not on each: the subquery reads the newest
    // 200 rows, and the retention window only has to hold within a few dozen rows of 200.
    if (seq % EVENTS_TRIM_EVERY === 0) {
      this.ctx.storage.sql.exec(
        `DELETE FROM events WHERE seq <= (SELECT seq FROM events ORDER BY seq DESC LIMIT 1 OFFSET ${EVENTS_RETAINED})`,
      );
    }
    const record: AgentEventRecord = {
      seq,
      runId,
      type,
      data,
      createdAt: now,
    };
    if (runId) {
      this.lastRunActivityAt.set(runId, now);
    }
    if (runId && RUN_LIFECYCLE_EVENTS.has(type)) {
      const code = (data.error as { code?: unknown } | undefined)?.code ?? data.code;
      this.logRunLifecycle(runId, type, typeof code === "string" ? code : undefined);
    }

    this.dispatchLiveEvent(record);
    if (runId && CHANNEL_NOTIFY_EVENTS.has(type)) this.queueChannelRunEvent(runId, type, data);

    if (runId && PARENT_NOTIFY_EVENTS.has(type) && this.parentNotificationsExist()) {
      // A parent may be parked on this run. The status row is written around this event, so look a tick later.
      this.ctx.waitUntil(Promise.resolve().then(() => this.drainParentNotifications()));
    }

    const actor = runId && ["run_started", "run_resumed", "run_completed", "run_failed", "run_cancelled", "input_required"].includes(type)
      ? this.runActor(runId)
      : undefined;
    if (actor) {
      const cfg = this.requireConfig();
      this.enqueueAppWebhook(cfg.tenantId, type === "input_required" ? "run.input_required" : `run.${type.slice(4)}`, {
        agentId: cfg.id,
        agentKey: cfg.key,
        runId,
        actor,
        context: cfg.toolIdentity?.context,
        ...(type === "run_completed" ? { text: data.text } : {}),
        ...(type === "run_failed" ? { error: data.error ?? { code: data.code, message: data.message } } : {}),
      }, true, true);
      this.ctx.waitUntil(this.scheduleNextAlarm());
    } else if (
      type === "run_completed" ||
      type === "run_failed" ||
      type === "run_cancelled" ||
      type === "input_required" ||
      type === "dream_completed"
    ) {
      const cfg = this.readConfigOrNull();
      if (cfg) {
        const webhookType =
          type === "input_required"
            ? "run.input_required"
            : type.startsWith("run_")
              ? `run.${type.slice(4)}`
              : `agent.${type}`;
        // Durable outbox, not a swallowed Queue send: the run already ran and was billed.
        this.enqueueAppWebhook(cfg.tenantId, webhookType, { agentId: cfg.id, agentKey: cfg.key, runId, ...data }, false);
      }
    }
    if (runId) this.raiseCmaSessionWebhooks(runId, type, data);

    return record;
  }

  /**
   * A Managed Agents session's webhooks for one run event (`compat/anthropic/webhook-events.ts`): only for a facade
   * session's agent (`cma_sesn_…`), raised after this returns. `session.budget_reached` is raised once per budget value
   * (a later run refused at the same budget raises none; a changed budget arms it again), as at Anthropic.
   */
  private raiseCmaSessionWebhooks(runId: string, type: string, data: Record<string, unknown>): void {
    const cfg = this.readConfigOrNull();
    const sessionId = cmaSessionIdOfKey(cfg?.key);
    if (!cfg || !sessionId) return;
    let { events, budgetReached } = cmaSessionRunEvents(sessionId, type, data);
    if (!events.length) return;
    if (budgetReached) {
      const sql = this.ctx.storage.sql;
      const budget = sql.exec<{ b: number | null }>("SELECT session_budget_usd AS b FROM runs WHERE id = ?1", runId).toArray()[0]?.b;
      const mark = budget == null ? "run" : String(budget);
      const prev = sql.exec<{ v: string }>("SELECT v FROM runtime_kv WHERE k = 'cma_webhook_budget_reached'").toArray()[0]?.v;
      if (prev === mark) events = events.filter((e) => e.type !== "session.budget_reached");
      else sql.exec("INSERT INTO runtime_kv (k, v) VALUES ('cma_webhook_budget_reached', ?1) ON CONFLICT(k) DO UPDATE SET v = excluded.v", mark);
    }
    this.ctx.waitUntil(emitCmaWebhooks(this.env, cfg.tenantId, events));
  }

  private findSocketForTool(toolName: string): WebSocket | null {
    for (const ws of this.ctx.getWebSockets()) {
      try {
        const attachment = ws.deserializeAttachment() as WsAttachment | null;
        if (attachment?.tools?.includes(toolName)) {
          return ws;
        }
      } catch {
        // ignore
      }
    }
    return null;
  }

  /**
   * Sends a tool call to the client socket that registered the tool. `onSocket` runs before the frame goes out, so
   * the park that waits for the answer is already on record when a fast client replies. Nothing waits in memory:
   * the answer arrives in `webSocketMessage` and is delivered to the parked tool call as a signal.
   */
  private dispatchWebSocketTool(
    name: string,
    args: Record<string, unknown>,
    callId: string,
    onSocket: (socketId: string) => void,
  ): void {
    const ws = this.findSocketForTool(name);
    if (!ws) {
      throw new Error(`No connected WebSocket registered tool '${name}'`);
    }
    const attachment = ws.deserializeAttachment() as WsAttachment | null;
    onSocket(attachment?.id ?? "");
    ws.send(JSON.stringify({ type: "tool_call", callId, name, args }));
  }

  /**
   * The callback door of an async webhook tool (`POST /v2/tool-callbacks/:callId`, authenticated by the call's bearer
   * token in the Worker). Delivers the posted result to the parked call as `WebhookToolCallback`. Accepts only a
   * callback for this agent's tenant and run that matches a call parked in `parked_waits`; pi answers `duplicate` to
   * a repeated callback, which makes retries idempotent.
   */
  async deliverToolCallback(msg: {
    tenantId: string;
    runId: string;
    callId: string;
    ok: boolean;
    result?: JsonValue;
    error?: string;
  }): Promise<"delivered" | "duplicate" | "closed" | "not_found" | "rejected"> {
    this.ensureSql();
    const cfg = this.readConfigOrNull();
    if (!cfg || this.destroying) return "not_found";
    if (msg.tenantId !== cfg.tenantId) return "rejected";
    const row = this.parkedWaitsExist()
      ? this.ctx.storage.sql
          .exec<{ task_id: number; run_id: string; until_at: number }>(
            `SELECT task_id, run_id, until_at FROM parked_waits WHERE kind = 'webhook_tool' AND call_id = ?1`,
            msg.callId,
          )
          .toArray()[0]
      : undefined;
    if (!row) return "closed";
    if (row.until_at < 0) return "duplicate"; // the call already took its result
    if (row.run_id !== msg.runId) return "rejected";
    const answer = boundedToolAnswer(msg.ok ? { result: msg.result } : { error: msg.error ?? "The tool reported a failure" }, Date.now());
    const result = await this.ensurePiEngine().deliverSignal(row.task_id, WebhookToolCallback, msg.callId, answer);
    return result === "invalid" ? "rejected" : result;
  }

  /** Fails (or answers) the parked tool calls that went to one socket or are named by `callId`. */
  private async deliverClientToolAnswers(
    rows: Array<{ task_id: number; call_id: string }>,
    answer: (callId: string) => { ok: boolean; result?: JsonValue; error?: string; at: number },
  ): Promise<void> {
    for (const row of rows) {
      try {
        const result = await this.ensurePiEngine().deliverSignal(row.task_id, ClientToolResult, row.call_id, answer(row.call_id));
        if (result === "invalid") console.warn({ message: "Client tool result was invalid", callId: row.call_id });
      } catch (error) {
        console.warn({
          message: "Client tool result delivery failed",
          callId: row.call_id,
          error: error instanceof Error ? error.message : String(error),
        });
      }
    }
  }

  private failParkedToolCallsOfSocket(ws: WebSocket, reason: string): Promise<void> {
    if (!this.parkedWaitsExist()) return Promise.resolve();
    let id: string | undefined;
    try {
      id = (ws.deserializeAttachment() as WsAttachment | null)?.id;
    } catch {
      // the attachment of a closed socket is not always readable
    }
    if (!id) return Promise.resolve();
    const rows = this.ctx.storage.sql
      .exec<{ task_id: number; call_id: string; detail: string | null }>(
        `SELECT task_id, call_id, detail FROM parked_waits WHERE kind = 'ws_tool' AND call_id IS NOT NULL AND until_at > 0`,
      )
      .toArray()
      .filter((row) => {
        try {
          return (JSON.parse(row.detail ?? "{}") as { socket?: string }).socket === id;
        } catch {
          return false;
        }
      });
    return this.deliverClientToolAnswers(rows, () => ({ ok: false, error: reason, at: Date.now() }));
  }

  override async webSocketMessage(ws: WebSocket, message: string | ArrayBuffer): Promise<void> {
    this.ensureSql();
    const raw =
      typeof message === "string" ? message : new TextDecoder().decode(new Uint8Array(message));
    let parsed: Record<string, unknown>;
    try {
      parsed = JSON.parse(raw) as Record<string, unknown>;
    } catch {
      ws.send(JSON.stringify({ type: "error", message: "Invalid JSON WebSocket frame" }));
      return;
    }

    const msgType = parsed.type;
    if (msgType === "ping") {
      ws.send(JSON.stringify({ type: "pong", ts: Date.now() }));
      return;
    }

    if (msgType === "register_tools") {
      const tools = Array.isArray(parsed.tools)
        ? parsed.tools.filter((t): t is string => typeof t === "string")
        : [];
      let id: string | undefined;
      try {
        id = (ws.deserializeAttachment() as WsAttachment | null)?.id;
      } catch {
        // a new socket has no attachment yet
      }
      ws.serializeAttachment({ tools, id: id ?? randomId("ws", 6) } satisfies WsAttachment);
      ws.send(JSON.stringify({ type: "tools_registered", tools }));
      return;
    }

    if (msgType === "tool_result") {
      const callId = typeof parsed.callId === "string" ? parsed.callId : "";
      const row = this.parkedWaitsExist()
        ? this.ctx.storage.sql
            .exec<{ task_id: number; call_id: string; detail: string | null }>(
              `SELECT task_id, call_id, detail FROM parked_waits WHERE kind = 'ws_tool' AND call_id = ?1 AND until_at > 0`,
              callId,
            )
            .toArray()[0]
        : undefined;
      if (!row) {
        // The call timed out or was cancelled (or never existed): there is nothing parked to answer.
        console.warn({ message: "WebSocket tool result without a parked call", callId });
        return;
      }
      // Only a socket that registered the tool (or the one the call went to) may answer it.
      let sender: WsAttachment | null = null;
      try {
        sender = ws.deserializeAttachment() as WsAttachment | null;
      } catch {
        sender = null;
      }
      const target = (() => {
        try {
          return JSON.parse(row.detail ?? "{}") as { socket?: string; tool?: string };
        } catch {
          return {};
        }
      })();
      const allowed =
        (target.socket && sender?.id === target.socket) || (target.tool && sender?.tools?.includes(target.tool));
      if (!allowed) {
        console.warn({ message: "WebSocket tool result from a socket that did not register the tool", callId });
        return;
      }
      const answer = boundedToolAnswer(
        { result: parsed.result, error: parsed.error },
        Date.now(),
      );
      await this.deliverClientToolAnswers([row], () => answer);
      return;
    }
  }

  override async webSocketClose(
    ws: WebSocket,
    code: number,
    reason: string,
    _wasClean: boolean,
  ): Promise<void> {
    await this.failParkedToolCallsOfSocket(ws, `Tool WebSocket closed (${code}): ${reason || "disconnected"}`);
    try {
      ws.close(code, reason);
    } catch {
      // already closed
    }
  }

  override async webSocketError(ws: WebSocket, error: unknown): Promise<void> {
    await this.failParkedToolCallsOfSocket(
      ws,
      error instanceof Error ? error.message : "WebSocket error during tool call",
    );
  }

  private readRunRowOrNull(runId: string) {
    const rows = this.ctx.storage.sql
      .exec<{
        id: string;
        actor: string | null;
        idempotency_key: string | null;
        status: string;
        while_running: string;
        prompt: string;
        output_schema_json: string | null;
        batched_into: string | null;
        text: string;
        output_json: string | null;
        output_grade_json: string | null;
        outcome_json: string | null;
        tool_calls_json: string;
        files_changed_json: string;
        usage_json: string;
        error_json: string | null;
        max_steps: number;
        started_at: number;
        ended_at: number | null;
      }>(`SELECT * FROM runs WHERE id = ?1 LIMIT 1`, runId)
      .toArray();
    return rows[0] ?? null;
  }

  private readRunRowOrThrow(runId: string) {
    const row = this.readRunRowOrNull(runId);
    if (!row) {
      throw new ApiError(404, "run_not_found", `Run '${runId}' not found`);
    }
    return row;
  }

  private materializeRunRecordOrNull(runId: string): RunRecord | null {
    const row = this.readRunRowOrNull(runId);
    if (!row) return null;
    const cfg = this.readConfigOrNull();
    if (!cfg) return null;
    return this.materializeRunRecordFromRow(row, cfg);
  }

  private materializeRunRecord(runId: string): RunRecord {
    const row = this.readRunRowOrThrow(runId);
    const cfg = this.requireConfig();
    return this.materializeRunRecordFromRow(row, cfg);
  }

  /** Admission failures and explicit cancellations can finish without a live Pi tracker. */
  private recordTerminalRunAnalytics(runId: string, defaultModel?: string): void {
    if (!this.env.ANALYTICS) return;
    const pending = this.emitTerminalRunAnalytics(runId, defaultModel);
    if (pending) this.ctx.waitUntil(pending);
  }

  /** Records at once when the run's concrete model is known; returns a promise only when it must be resolved. */
  private emitTerminalRunAnalytics(runId: string, defaultModel?: string): Promise<void> | void {
    try {
      const cfg = this.readConfigOrNull();
      if (!cfg) return;
      // Followers mirror another run's usage. Count only the run that executed it.
      const row = this.ctx.storage.sql.exec<{
        status: string;
        started_at: number;
        ended_at: number | null;
        usage_json: string;
        error_json: string | null;
        tool_call_count: number;
        files_changed_count: number;
        billing_model: string | null;
      }>(
        `SELECT status, billing_model, started_at, ended_at, usage_json, error_json,
                json_array_length(tool_calls_json) AS tool_call_count,
                json_array_length(files_changed_json) AS files_changed_count
         FROM runs WHERE id = ?1 AND batched_into IS NULL LIMIT 1`,
        runId,
      ).toArray()[0];
      if (!row || (row.status !== "completed" && row.status !== "failed" && row.status !== "cancelled")) return;
      const usage = JSON.parse(row.usage_json) as RunUsage;
      const error = row.error_json ? JSON.parse(row.error_json) as { code?: string; message?: string } : null;
      const status = row.status;
      const record = (model: string) => recordCamelRunAnalytics(this.env, {
        event: status === "completed" ? "run_completed" : status === "failed" ? "run_failed" : "run_cancelled",
        tenantId: cfg.tenantId,
        agentId: cfg.id,
        runId,
        status,
        model,
        definitionSlug: cfg.definition ?? "",
        billingMode: usage.byok ? "byok" : "platform",
        errorCode: error?.code,
        errorSummary: error?.message,
        durationMs: Math.max(0, (row.ended_at ?? row.started_at) - row.started_at),
        ...usage,
        toolCallCount: row.tool_call_count,
        filesChangedCount: row.files_changed_count,
      });
      const known = !requestsDefaultModel(row.billing_model) ? row.billing_model!
        : !requestsDefaultModel(cfg.model) ? cfg.model
          : defaultModel?.trim() || null;
      if (known) return void record(concreteModelId(known, this.env));
      return this.ensurePiEngine().resolveDefaultConfig(cfg).then(({ model }) => record(model)).catch(() => {});
    } catch {
      // Optional analytics must never affect run state or delivery.
    }
  }

  private materializeRunRecordFromRow(
    row: NonNullable<ReturnType<AgentDO["readRunRowOrNull"]>>,
    cfg: AgentConfig,
  ): RunRecord {
    const runId = row.id;

    const inputRows = this.ctx.storage.sql
      .exec<{
        id: string;
        run_id: string;
        tool_call_id: string;
        kind: "approval" | "question";
        prompt_json: string;
        status: PendingInputView["status"];
        expires_at: number;
      }>(`SELECT id, run_id, tool_call_id, kind, prompt_json, status, expires_at FROM inputs WHERE run_id = ?1 ORDER BY rowid ASC`, runId)
      .toArray();

    const inputs: PendingInputView[] = inputRows.map((ir) => ({
      id: ir.id,
      runId: ir.run_id,
      toolCallId: ir.tool_call_id,
      kind: ir.kind,
      prompt: JSON.parse(ir.prompt_json) as Record<string, unknown>,
      status: ir.status,
      expiresAt: ir.expires_at,
    }));

    const liveOverlay =
      row.status === "running" || row.status === "input_required"
        ? this.piEngine?.getActiveRunOverlay(runId) ?? null
        : null;

    return {
      id: row.id,
      agentId: cfg.id,
      ...(row.actor ? { actor: row.actor } : {}),
      idempotencyKey: row.idempotency_key,
      startedAt: row.started_at,
      ...(row.ended_at === null ? {} : { endedAt: row.ended_at }),
      status: row.status as RunStatus,
      text: liveOverlay ? liveOverlay.text : row.text,
      output: row.output_json ? JSON.parse(row.output_json) : null,
      ...(row.output_grade_json ? { outputGrade: JSON.parse(row.output_grade_json) as OutputGrade } : {}),
      ...(row.outcome_json ? { outcome: runOutcomeView(row.outcome_json) } : {}),
      batchedInto: row.batched_into,
      inputs,
      toolCalls: liveOverlay ? liveOverlay.toolCalls : (JSON.parse(row.tool_calls_json) as ToolCallSummary[]),
      filesChanged: liveOverlay ? liveOverlay.filesChanged : (JSON.parse(row.files_changed_json) as string[]),
      usage: liveOverlay ? liveOverlay.usage : (JSON.parse(row.usage_json) as RunUsage),
      error: row.error_json ? JSON.parse(row.error_json) : null,
    };
  }

  private waitForRunSettlement(runId: string): Promise<RunRecord> {
    const current = this.materializeRunRecord(runId);
    if (
      current.status === "completed" ||
      current.status === "failed" ||
      current.status === "cancelled" ||
      current.status === "input_required"
    ) {
      return Promise.resolve(current);
    }
    return new Promise<RunRecord>((resolve) => {
      const list = this.runWaiters.get(runId) ?? [];
      list.push(resolve);
      this.runWaiters.set(runId, list);
    });
  }

  private notifyRunWaiters(runId: string): void {
    const waiters = this.runWaiters.get(runId);
    if (!waiters || waiters.length === 0) return;
    this.runWaiters.delete(runId);
    const rec = this.materializeRunRecord(runId);
    for (const w of waiters) {
      w(rec);
    }
  }

  private releaseUnusedPreacquiredHint(
    tenantId: string,
    hints?: StartRunHints,
  ): void {
    if (hints?.preacquiredSlot && hints.runId) {
      this.ctx.waitUntil(
        getTenantStub(this.env, tenantId)
          .releaseSlot(hints.runId)
          .catch((err: unknown) => {
            console.warn("concurrency slot release failed", hints.runId, err instanceof Error ? err.message : String(err));
          }),
      );
    }
  }

  /**
   * The spend limit a run starts with. A run of a session with a cumulative budget (`session_budget_usd`) gets what the
   * budget leaves after every earlier run of this agent, read when the run starts rather than when it was queued, and
   * never more than it was queued with. The limit is written back so a run recovered after a restart keeps it.
   */
  private runSpendLimit(runId: string): number | null {
    const sql = this.ctx.storage.sql;
    const row = sql
      .exec<{ spend_limit_usd: number | null; session_budget_usd: number | null }>(
        "SELECT spend_limit_usd, session_budget_usd FROM runs WHERE id = ?1",
        runId,
      )
      .one();
    if (row.session_budget_usd === null) return row.spend_limit_usd;
    const left = Math.max(0, row.session_budget_usd - this.lifetimeRunSpendUsd(runId));
    const limit = row.spend_limit_usd === null ? left : Math.min(row.spend_limit_usd, left);
    if (limit !== row.spend_limit_usd) sql.exec("UPDATE runs SET spend_limit_usd = ?1 WHERE id = ?2", limit, runId);
    return limit;
  }

  /**
   * What every run of this agent has cost so far (`usage_json.costUsd`), apart from `exceptRunId`. All runs, not the
   * 64 `getRunState` lists; followers (`batched_into`) mirror their primary's usage and are not counted twice.
   */
  private lifetimeRunSpendUsd(exceptRunId?: string): number {
    return Number(
      this.ctx.storage.sql
        .exec<{ cost: number | null }>(
          `SELECT SUM(COALESCE(json_extract(usage_json, '$.costUsd'), 0)) AS cost FROM runs
           WHERE batched_into IS NULL AND id IS NOT ?1`,
          exceptRunId ?? null,
        )
        .one().cost ?? 0,
    );
  }

  private runOutputSchemaRetries(runId: string): number | null {
    return this.ctx.storage.sql
      .exec<{ output_schema_retries: number | null }>("SELECT output_schema_retries FROM runs WHERE id = ?1", runId)
      .toArray()[0]?.output_schema_retries ?? null;
  }

  /** A channel turn's origin (who wrote, from which channel, verified or not), for the run's tool calls. */
  runOrigin(runId: string): Record<string, unknown> | undefined {
    if (!runId) return undefined;
    const raw = this.ctx.storage.sql
      .exec<{ origin_json: string | null }>("SELECT origin_json FROM runs WHERE id = ?1", runId)
      .toArray()[0]?.origin_json;
    return raw ? (JSON.parse(raw) as Record<string, unknown>) : undefined;
  }

  private runActor(runId: string): string | undefined {
    return this.ctx.storage.sql
      .exec<{ actor: string | null }>("SELECT actor FROM runs WHERE id = ?1", runId)
      .toArray()[0]?.actor ?? undefined;
  }

  private followerIdsFor(runId: string): string[] {
    return this.ctx.storage.sql
      .exec<{ id: string }>(
        "SELECT id FROM runs WHERE batched_into = ?1 AND status IN ('running', 'input_required')",
        runId,
      )
      .toArray()
      .map(({ id }) => id);
  }

  private finalizeFollowers(primaryRecord: RunRecord, followerIds: string[]): void {
    for (const fid of followerIds) {
      this.ctx.storage.sql.exec(
        `UPDATE runs
         SET status = ?1, batched_into = ?2, text = ?3, output_json = ?4, error_json = ?5, ended_at = ?6
         WHERE id = ?7`,
        primaryRecord.status,
        primaryRecord.id,
        primaryRecord.text,
        JSON.stringify(primaryRecord.output),
        primaryRecord.error ? JSON.stringify(primaryRecord.error) : null,
        primaryRecord.status === "input_required" ? null : Date.now(),
        fid,
      );
      if (primaryRecord.status !== "input_required") {
        this.logRunLifecycle(fid, `run_${primaryRecord.status}`, primaryRecord.error?.code);
      }
    }
  }

  /**
   * Safety net for an input row that is past its deadline while pi has not woken its parked call yet (a late
   * alarm, or an answer that arrived after the deadline). pi owns expiry: the call wakes at its `until`,
   * returns the expired result and the run continues (see `PiAgentEngine.handleInputExpired`). This only
   * marks the row expired and says so, once; it never fails or aborts the run.
   */
  private expirePendingInputRow(
    inp: { id: string; run_id: string },
  ): boolean {
    const updatedInput = this.ctx.storage.sql.exec(
      `UPDATE inputs SET status = 'expired', pending_turn_json = NULL WHERE id = ?1 AND status = 'pending'`,
      inp.id,
    );
    if (!updatedInput.rowsWritten) return false;
    this.recordAndBroadcastEvent(inp.run_id, "input_resolved", {
      id: inp.id,
      status: "expired",
    });
    return true;
  }

  // ---- Serialized Queue, Batching & Steering over PiAgentEngine ----

  private async enqueueOrRunPi(
    body: StartRunInput,
    hints?: StartRunHints,
    sessionBudgetUsd?: number,
  ): Promise<RunRecord> {
    this.assertNotForkSeeding();
    if (this.destroying) {
      throw new ApiError(409, "agent_deleting", "Agent deletion is in progress");
    }
    // A run is the read that seals a config from before header sealing (awaited only when there is something to seal).
    const unsealed = this.readConfigOrNull();
    if (unsealed && needsHeaderSealing(this.env, unsealed)) await this.sealStoredHeaders();
    const cfg = this.requireConfig();
    const prompt = String(body.prompt ?? "");
    const whileRunning = body.whileRunning === "steer" ? "steer" : "queue";
    const wait = body.wait !== undefined ? Boolean(body.wait) : true;
    // 0 = unlimited turns (stored in NOT NULL max_steps column for backwards-compatible DO SQLite schema);
    // explicit positive maxSteps still enforces a per-run turn cap (any positive integer).
    const parsedMaxSteps =
      body.maxSteps !== undefined && body.maxSteps !== null ? Number(body.maxSteps) : Number.NaN;
    const maxSteps = Number.isFinite(parsedMaxSteps)
      ? Math.max(1, Math.trunc(parsedMaxSteps))
      : 0;
    const spendLimitUsd = body.spendLimitUsd;
    if (spendLimitUsd !== undefined && (!Number.isFinite(spendLimitUsd) || spendLimitUsd < 0)) {
      throw new ApiError(400, "invalid_spend_limit", "spendLimitUsd must be a finite non-negative number");
    }
    if (spendLimitUsd !== undefined && whileRunning === "steer") {
      throw new ApiError(400, "invalid_spend_limit", "A run with a spend limit must use whileRunning: queue");
    }
    const actor = body.actor;
    if (actor !== undefined && (typeof actor !== "string" || !actor.trim() || actor.length > 200)) {
      throw new ApiError(400, "invalid_actor", "actor must be a non-empty string of at most 200 characters");
    }
    const rawRetries = body.outputSchemaRetries;
    if (
      rawRetries !== undefined &&
      rawRetries !== null &&
      (typeof rawRetries !== "number" || !Number.isInteger(rawRetries) || rawRetries < 0 || rawRetries > MAX_OUTPUT_SCHEMA_RETRIES)
    ) {
      throw new ApiError(
        400,
        "invalid_output_schema_retries",
        `outputSchemaRetries must be an integer from 0 to ${MAX_OUTPUT_SCHEMA_RETRIES}`,
      );
    }
    const outputSchemaRetries = rawRetries ?? null;
    const outcome = normalizeRunOutcome(body.outcome);
    if (outcome && whileRunning === "steer") {
      throw new ApiError(400, "invalid_outcome", "A run with an outcome must use whileRunning: queue");
    }
    const idempotencyKey = body.idempotencyKey?.trim() || null;

    if (idempotencyKey) {
      const existing = this.ctx.storage.sql
        .exec<{ id: string }>(
          `SELECT id FROM runs WHERE idempotency_key = ?1 LIMIT 1`,
          idempotencyKey,
        )
        .toArray();
      if (existing[0]) {
        this.releaseUnusedPreacquiredHint(cfg.tenantId, hints);
        if (wait) {
          return this.waitForRunSettlement(existing[0].id);
        }
        return this.materializeRunRecord(existing[0].id);
      }
    }

    const files = parseRunFiles(body.files);
    if (files.length > 0 && (whileRunning === "steer" || !cfg.lineage)) {
      throw new ApiError(400, "invalid_attachments", "Attachments require a queued turn and a configured repository");
    }

    const engine = this.ensurePiEngine();
    const keyScope = (body.keyScope !== undefined ? body.keyScope : cfg.keyScope)?.trim() || null;
    try {
      await engine.assertRunAdmission(cfg, keyScope, hints);
    } catch (error) {
      this.releaseUnusedPreacquiredHint(cfg.tenantId, hints);
      throw error;
    }

    // A steer with `supersedeInputs: false` while the turn is parked on a pending input (a client tool call or an
    // approval) joins that turn instead of superseding it: pi places it after the current tool round, so the model
    // reads it after the tool result, in the same run.
    const parked =
      whileRunning === "steer" && body.supersedeInputs === false && !engine.hasActiveRunningTurn() ? engine.pausedInputRun() : null;
    const steerTarget =
      whileRunning === "steer" &&
      this.activeRunId &&
      engine.hasActiveRunningTurn() &&
      keyScope === engine.getActiveKeyScope() &&
      actor === engine.getActiveActor()
        ? this.activeRunId
        : parked && keyScope === parked.keyScope && actor === parked.actor
          ? parked.runId
          : null;
    // Mid-turn steer into an active (or parked) Pi turn
    if (steerTarget) {
      this.releaseUnusedPreacquiredHint(cfg.tenantId, hints);
      const targetRunId = steerTarget;
      const steerRunId = randomId("run", 8);
      await getTenantStub(this.env, cfg.tenantId).admitAbuseRun(steerRunId);
      const now = Date.now();

      this.ctx.storage.sql.exec(
        `INSERT INTO runs (id, idempotency_key, status, while_running, prompt, batched_into, text, usage_json, max_steps, started_at, ended_at, spend_limit_usd, actor)
         VALUES (?1, ?2, ?3, 'steer', ?4, ?5, '', ?6, ?7, ?8, ?9, ?10, ?11)`,
        steerRunId,
        idempotencyKey,
        wait ? "running" : "completed",
        prompt,
        targetRunId,
        JSON.stringify(emptyUsage()),
        maxSteps,
        now,
        wait ? null : now,
        null,
        actor ?? null,
      );
      this.logRunLifecycle(steerRunId, "run_queued");

      await engine.steerActiveRun(prompt, steerRunId, actor);

      if (!wait) {
        this.logRunLifecycle(steerRunId, "run_completed");
        return this.materializeRunRecord(steerRunId);
      }

      const settledTarget = await this.waitForRunSettlement(targetRunId);
      this.ctx.storage.sql.exec(
        `UPDATE runs SET status = ?1, text = ?2, output_json = ?3, ended_at = ?4 WHERE id = ?5`,
        settledTarget.status,
        settledTarget.text,
        JSON.stringify(settledTarget.output),
        Date.now(),
        steerRunId,
      );
      this.logRunLifecycle(steerRunId, `run_${settledTarget.status}`, settledTarget.error?.code);
      return this.materializeRunRecord(steerRunId);
    }

    const runId = hints?.runId ?? randomId("run", 8);
    // The Worker's authorizeAndPrepareRun admits a run it prepared; anything else is admitted here.
    if (!(hints?.runAdmitted && hints.runId === runId)) await getTenantStub(this.env, cfg.tenantId).admitAbuseRun(runId);

    // Supersede parked input_required runs unless explicitly suppressed
    if (body.supersedeInputs !== false) {
      const closedIds = await engine.supersedePendingInputRuns(actor);
      for (const closedId of closedIds) {
        const followers = this.followerIdsFor(closedId);
        if (followers.length > 0) {
          this.finalizeFollowers(this.materializeRunRecord(closedId), followers);
          for (const fid of followers) this.notifyRunWaiters(fid);
        }
      }
    }

    if (hints) {
      // A turn waiting behind another one takes its default and credentials when it can actually start.
      const batchWindow = cfg.queue.mode === "batch" && cfg.queue.windowMs > 0 && spendLimitUsd == null && actor == null && !outcome;
      const waiting = requestsDefaultModel(cfg.model) && (batchWindow || this.ctx.storage.sql.exec(
        "SELECT 1 FROM runs WHERE status IN ('queued', 'running', 'input_required') AND batched_into IS NULL LIMIT 1",
      ).toArray().length > 0);
      this.preRunHints.set(runId, waiting
        ? { runId, preacquiredSlot: hints.preacquiredSlot, refreshSlot: true }
        : hints);
    }

    const now = Date.now();
    this.ctx.storage.transactionSync(() => {
      this.ctx.storage.sql.exec(
        `INSERT INTO runs (id, idempotency_key, status, while_running, prompt, output_schema_json, text, usage_json, max_steps, started_at, spend_limit_usd, actor, output_schema_retries, billing_key_scope, origin_json, outcome_json, session_budget_usd)
         VALUES (?1, ?2, 'queued', ?3, ?4, ?5, '', ?6, ?7, ?8, ?9, ?10, ?11, ?12, ?13, ?14, ?15)`,
        runId,
        idempotencyKey,
        whileRunning,
        prompt,
        body.outputSchema ? JSON.stringify(body.outputSchema) : null,
        JSON.stringify(emptyUsage()),
        maxSteps,
        now,
        spendLimitUsd ?? null,
        actor ?? null,
        outputSchemaRetries,
        keyScope,
        body.origin ? JSON.stringify(body.origin) : null,
        outcome ? JSON.stringify({ ...outcome, evaluations: [] }) : null,
        sessionBudgetUsd ?? null,
      );
      if (body.channelWatch) {
        if (body.channelWatch.tenantId !== cfg.tenantId) throw new ApiError(403, "forbidden", "A channel may only watch its own tenant's runs");
        this.mayHaveChannelWatches = true;
        this.ctx.storage.sql.exec(
          `INSERT INTO channel_run_watches (run_id, channel_id, tenant_id, created_at, stream) VALUES (?1, ?2, ?3, ?4, ?5)
           ON CONFLICT(run_id) DO NOTHING`,
          runId, body.channelWatch.channelId, body.channelWatch.tenantId, now, body.channelWatch.stream ? 1 : 0,
        );
      }
      if (files.length > 0) {
        this.ctx.storage.sql.exec(
          `INSERT INTO run_files (run_id, files_json) VALUES (?1, ?2)`,
          runId,
          JSON.stringify({ lineage: cfg.lineage, files }),
        );
      }
    });

    this.broadcastEphemeralEvent(runId, "run_queued", {
      runId,
      queueMode: cfg.queue.mode,
    });

    const generation = this.storageGeneration;
    const settlement = wait ? this.waitForRunSettlement(runId) : undefined;
    await this.scheduleNextAlarm();
    if (this.storageGeneration !== generation) {
      if (settlement) return settlement;
      throw new ApiError(409, "agent_deleting", "The agent was deleted while queuing the run");
    }
    this.ctx.waitUntil(this.drainRunQueue());
    return settlement ?? this.materializeRunRecord(runId);
  }

  private async drainRunQueue(): Promise<void> {
    if (this.destroying || !this.sqlReady || this.queueDrain || this.activeRunId) return;
    const drain = (async () => {
      while (!this.destroying && this.sqlReady) {
        const openRun = this.ctx.storage.sql
          .exec<{ status: string }>(
            `SELECT status FROM runs WHERE status IN ('running', 'input_required') AND batched_into IS NULL LIMIT 1`,
          )
          .toArray()[0];
        if (openRun) {
          if (openRun.status === "running") await this.ensurePiEngine().ensureStarted();
          break;
        }

        const cfg = this.readConfigOrNull();
        if (!cfg) break;

        const readQueued = () =>
          this.ctx.storage.sql
            .exec<{
              id: string;
              prompt: string;
              output_schema_json: string | null;
              max_steps: number;
              billing_key_scope: string | null;
              spend_limit_usd: number | null;
              actor: string | null;
              has_outcome: number;
            }>(
              `SELECT id, prompt, output_schema_json, max_steps, spend_limit_usd, actor, billing_key_scope, outcome_json IS NOT NULL AS has_outcome FROM runs WHERE status = 'queued' ORDER BY started_at ASC`,
            )
            .toArray();
        let queued = readQueued();
        if (queued.length === 0) break;

        const canBatch = (run: (typeof queued)[number]) =>
          run.spend_limit_usd === null && run.actor === null && !run.has_outcome;
        if (canBatch(queued[0]!) && cfg.queue.mode === "batch" && cfg.queue.windowMs > 0) {
          await new Promise((r) => setTimeout(r, Math.min(cfg.queue.windowMs, 5_000)));
          if (this.destroying || !this.sqlReady) break;
          queued = readQueued();
          if (queued.length === 0) break;
        }

        const primary = queued[0]!;
        const firstIndividual = queued.findIndex((run) => !canBatch(run) || run.billing_key_scope !== primary.billing_key_scope);
        const joining =
          cfg.queue.mode === "batch" && firstIndividual !== 0
            ? queued.slice(1, firstIndividual === -1 ? undefined : firstIndividual)
            : [];

        if (joining.length > 0) {
          for (const f of joining) {
            const followerHints = this.preRunHints.get(f.id);
            if (followerHints) {
              this.preRunHints.delete(f.id);
              this.releaseUnusedPreacquiredHint(cfg.tenantId, followerHints);
            }
          }
          this.ctx.storage.transactionSync(() => {
            for (const f of joining) {
              this.ctx.storage.sql.exec(
                `UPDATE runs SET status = 'running', batched_into = ?1 WHERE id = ?2`,
                primary.id,
                f.id,
              );
            }
          });
        }
        // The batch is what is stored, not what this isolate gathered (#1444): a leader still queued after a restart
        // (one during its slot acquisition) keeps the followers assigned to it then, with their prompts and files.
        const followers = this.ctx.storage.sql
          .exec<{ id: string; prompt: string }>(
            `SELECT id, prompt FROM runs WHERE batched_into = ?1 AND status = 'running' AND coalesce(while_running, '') <> 'steer' ORDER BY started_at ASC, rowid ASC`,
            primary.id,
          )
          .toArray();

        const combinedPrompt =
          followers.length > 0
            ? [primary.prompt, ...followers.map((f) => f.prompt)].join("\n\n")
            : primary.prompt;

        await this.executeSingleRunWithLease(
          primary.id,
          combinedPrompt,
          primary.output_schema_json
            ? (JSON.parse(primary.output_schema_json) as Record<string, unknown>)
            : null,
          primary.max_steps,
          primary.billing_key_scope,
          followers.map((f) => f.id),
        );
      }
    })();
    this.queueDrain = drain;
    try {
      await drain;
    } finally {
      this.queueDrain = null;
      if (!this.destroying && this.sqlReady) {
        await this.scheduleNextAlarm().catch(() => {});
      }
    }
  }

  private async executeSingleRunWithLease(
    runId: string,
    prompt: string,
    outputSchema: Record<string, unknown> | null,
    maxSteps: number,
    keyScope: string | null,
    batchedFollowerIds: string[],
  ): Promise<void> {
    const cfg = this.requireConfig();
    const tenantStub = getTenantStub(this.env, cfg.tenantId);

    let slotAcquired = false;
    this.activeRunId = runId;
    let hints = this.preRunHints.get(runId);
    this.preRunHints.delete(runId);

    try {
      slotAcquired = hints?.preacquiredSlot ?? false;
      if (!slotAcquired || hints?.refreshSlot) {
        try {
          const slot = hints?.refreshSlot
            ? await tenantStub.acquireSlot(runId, cfg.id, undefined, { keyScope })
            : await tenantStub.acquireSlot(runId, cfg.id);
          hints = {
            ...hints,
            defaultModel: slot.defaultModel,
            prefetchedBalanceUsd: slot.balanceUsd,
            prefetchedProvider: slot.prefetchedProvider ?? hints?.prefetchedProvider,
          };
          slotAcquired = true;
        } catch (error) {
          if (!slotAcquired || extractApiError(error)?.status !== 429) throw error;
          // This turn was admitted before it queued. Its lease can expire while waiting.
          hints = undefined;
        }
      }

      const files: Array<{ lineage: string; file: RunFile }> = [];
      for (const id of [runId, ...batchedFollowerIds]) {
        const row = this.ctx.storage.sql
          .exec<{ files_json: string }>(`SELECT files_json FROM run_files WHERE run_id = ?1`, id)
          .toArray()[0];
        if (!row) continue;
        const queued = JSON.parse(row.files_json) as { lineage: string; files: RunFile[] };
        for (const file of queued.files) files.push({ lineage: queued.lineage, file });
      }

      const handedOffSlot = slotAcquired;
      slotAcquired = false; // Ownership transferred to PiAgentEngine.executeRun
      const finalRecord = await this.ensurePiEngine().executeRun({
        runId,
        prompt,
        actor: this.runActor(runId),
        files,
        outputSchema,
        maxSteps: maxSteps > 0 ? maxSteps : undefined,
        spendLimitUsd: this.runSpendLimit(runId),
        outputSchemaRetries: this.runOutputSchemaRetries(runId),
        keyScope,
        hints,
        slotAcquired: handedOffSlot,
      });

      this.finalizeFollowers(finalRecord, batchedFollowerIds);
    } catch (err) {
      if (slotAcquired) {
        await tenantStub.releaseSlot(runId).catch((releaseErr: unknown) => {
          console.warn("concurrency slot release failed", runId, releaseErr instanceof Error ? releaseErr.message : String(releaseErr));
        });
      }
      const apiErr = extractApiError(err);
      const code = apiErr ? apiErr.code : "run_failed";
      const message = apiErr ? apiErr.message : err instanceof Error ? err.message : String(err);
      let didFinish = false;
      this.ctx.storage.transactionSync(() => {
        closeRunAgentSegmentSql(this.ctx.storage.sql, runId);
        const updated = this.ctx.storage.sql.exec(
          `UPDATE runs SET status = 'failed', error_json = ?1, ended_at = ?2
           WHERE id = ?3 AND status IN ('queued', 'running')`,
          JSON.stringify({ code, message }),
          Date.now(),
          runId,
        );
        if (updated.rowsWritten > 0) {
          didFinish = true;
          this.recordAndBroadcastEvent(runId, "run_failed", { runId, error: { code, message } });
        }
      });
      if (didFinish) this.recordTerminalRunAnalytics(runId, hints?.defaultModel);
      const failedRecord = this.materializeRunRecord(runId);
      this.finalizeFollowers(failedRecord, batchedFollowerIds);
    } finally {
      if (this.activeRunId === runId) {
        this.activeRunId = null;
      }
      this.notifyRunWaiters(runId);
      for (const fid of batchedFollowerIds) {
        this.notifyRunWaiters(fid);
      }
    }
  }

  private logRunLifecycle(runId: string, event: string, code?: string): void {
    const fields = { event, runId, agentId: this.readConfigOrNull()?.id, code };
    if (event === "run_failed" && !EXPECTED_RUN_FAILURES.has(code ?? "")) {
      console.error({ message: "Agent turn failed", ...fields });
    } else {
      console.info({ message: "Agent turn lifecycle", ...fields });
    }
  }

  private watchableRuns(): Array<{ id: string; status: string; started_at: number }> {
    const sql = this.ctx.storage.sql;
    const parkedUntil = Date.now() - PARK_WATCH_GRACE_MS;
    const parked = this.parkedWaitsExist();
    const oldest = (status: string) =>
      parked
        ? sql
            .exec<{ id: string; status: string; started_at: number }>(
              `SELECT id, status, started_at FROM runs
               WHERE status = ? AND batched_into IS NULL
                 AND NOT EXISTS (SELECT 1 FROM parked_waits p WHERE p.run_id = runs.id AND p.until_at > ?)
               ORDER BY started_at LIMIT 1`,
              status,
              parkedUntil,
            )
            .toArray()
        : sql
            .exec<{ id: string; status: string; started_at: number }>(
              "SELECT id, status, started_at FROM runs WHERE status = ? AND batched_into IS NULL ORDER BY started_at LIMIT 1",
              status,
            )
            .toArray();
    const running = oldest("running");
    return oldest("input_required").length > 0 ? running : [...running, ...oldest("queued")];
  }

  private reportStalledRuns(now: number): void {
    const sql = this.ctx.storage.sql;
    for (const run of this.watchableRuns()) {
      if (now - run.started_at < RUN_STALL_AFTER_MS) continue;
      const lastEvent = sql
        .exec<{ created_at: number }>(
          "SELECT created_at FROM events WHERE run_id = ? ORDER BY seq DESC LIMIT 1",
          run.id,
        )
        .toArray()[0];
      const lastProgressAt = Math.max(
        lastEvent?.created_at ?? run.started_at,
        this.lastRunActivityAt.get(run.id) ?? 0,
      );
      if (now - lastProgressAt < RUN_STALL_AFTER_MS) continue;
      const key = `last_stall_${run.status}`;
      const marker = `${run.id}:${lastProgressAt}`;
      const previous = sql.exec<{ v: string }>("SELECT v FROM runtime_kv WHERE k = ?", key).toArray()[0];
      if (previous?.v === marker) continue;
      console.error({
        message: "Agent turn stalled",
        event: "run_stalled",
        agentId: this.requireConfig().id,
        runId: run.id,
        status: run.status,
        ageMs: now - run.started_at,
        noProgressMs: now - lastProgressAt,
      });
      sql.exec("INSERT OR REPLACE INTO runtime_kv (k, v) VALUES (?, ?)", key, marker);
    }
  }

  protected queueRunReport(runId: string, seq: number, event: string, at: number, error: unknown): void {
    if (!enqueueRunReport(this.ctx.storage.sql, runId, seq, event, at, error)) return;
    this.firstRunReportSeq ??= seq;
    // The event can be inside transactionSync. Read the committed outbox on the next tick.
    this.ctx.waitUntil(Promise.resolve().then(() => this.flushRunReports()));
  }

  protected flushRunReports(): Promise<void> {
    if (this.destroying || !this.sqlReady) return Promise.resolve();
    if (this.runReportDrain) {
      this.runReportAgain = true;
      return this.runReportDrain;
    }
    const cfg = this.readConfigOrNull();
    if (!cfg) return Promise.resolve();
    const generation = this.storageGeneration;
    const stopping = () => this.destroying || this.storageGeneration !== generation;
    this.runReportDrain = (async () => {
      try {
        do {
          this.runReportAgain = false;
          const { full, retry } = await deliverRunReports(this.env, this.ctx.storage.sql, cfg, this.firstRunReportSeq, stopping);
          if (stopping()) return;
          // Leave a backlog to the alarm so one batch cannot hold up other periodic jobs. (After a healthy send the
          // alarm may still wake once for the claim it no longer needs: cheaper than re-arming on every send.)
          if (full || retry) await this.scheduleNextAlarm();
        } while (this.runReportAgain && !stopping());
      } finally {
        this.runReportDrain = null;
      }
    })();
    return this.runReportDrain;
  }

  private async scheduleNextAlarm(): Promise<void> {
    if (this.destroying || !this.sqlReady) return;
    const cfg = this.readConfigOrNull();
    if (!cfg) return;

    const now = Date.now();
    const candidates: number[] = [];
    // While pi has work, its recovery alarm ticks on boundaries that divide the run watch's minute, so it checks at least as often, and the alarm handler checks
    // for due periodic work on each tick, so the run watch needs no job of its own. When pi goes idle it
    // calls back here, and the watch takes over for a run still open.
    if (this.watchableRuns().length > 0 && !this.alarmJobs.get(PI_ACTIVE_JOB)) {
      candidates.push((Math.floor(now / RUN_WATCH_INTERVAL_MS) + 1) * RUN_WATCH_INTERVAL_MS);
    }

    const delivery = this.ctx.storage.sql
      .exec<{ due: number | null }>("SELECT MIN(next_attempt_at) AS due FROM app_webhook_deliveries")
      .one();
    if (delivery.due !== null) candidates.push(delivery.due);
    if (this.hasReconcilablePendingChannelReplies()) candidates.push(now);

    const reportDue = runReportDueAt(this.ctx.storage.sql);
    if (reportDue !== null) candidates.push(reportDue);
    const settlementDue = settlementDueAt(this.ctx.storage.sql);
    if (settlementDue !== null) candidates.push(settlementDue);
    // A terminal run with no charge-owed row yet is reconciled by the next tick (each tick stamps a batch).
    if (hasUnreconciledRuns(this.ctx.storage.sql)) candidates.push(now + 1_000);
    const parentNotifyDue = this.parentNotificationsExist() ? parentNotificationDueAt(this.ctx.storage.sql) : null;
    if (parentNotifyDue !== null) candidates.push(parentNotifyDue);
    // A parked run's watch resumes after its deadline, so a wake that never comes is still reported.
    const parkedDue = this.parkedWaitsExist()
      ? this.ctx.storage.sql
          .exec<{ until_at: number }>(`SELECT until_at FROM parked_waits WHERE until_at > 0 ORDER BY until_at LIMIT 1`)
          .toArray()[0]?.until_at
      : undefined;
    if (parkedDue !== undefined) candidates.push(parkedDue + PARK_WATCH_GRACE_MS);

    const schedRows = this.ctx.storage.sql
      .exec<{ next_due_at: number }>(
        `SELECT MIN(next_due_at) AS next_due_at FROM schedules WHERE enabled = 1`,
      )
      .toArray();
    if (schedRows[0]?.next_due_at) {
      candidates.push(Number(schedRows[0].next_due_at));
    }

    // Input expiry is pi's: its parked call's `until` is the pi:sleep job, so no inputs term here.

    const vmRows = this.ctx.storage.sql
      .exec<{ lease_expires_at: number }>(
        `SELECT MIN(lease_expires_at) AS lease_expires_at FROM vm_session`,
      )
      .toArray();
    if (vmRows[0]?.lease_expires_at) {
      candidates.push(Number(vmRows[0].lease_expires_at));
    }

    if (cfg.dreaming?.enabled && cfg.dreaming.idleSeconds > 0) {
      const latest = await this.ensurePiEngine().getLatestMessageMeta();
      if (latest && latest.seq > this.lastDreamedSeq) {
        const backoff = latest.seq === this.dreamFailedSeq || this.dreamFailedSeq === 0 ? this.dreamRetryAfter : 0;
        candidates.push(Math.max(latest.createdAt + cfg.dreaming.idleSeconds * 1000, backoff));
      }
    }

    if (
      cfg.compactOnIdle?.enabled &&
      cfg.compactOnIdle.idleSeconds > 0 &&
      !this.activeRunId &&
      this.ctx.storage.sql
        .exec(`SELECT 1 FROM runs WHERE status = 'queued' LIMIT 1`)
        .toArray().length === 0
    ) {
      const state = await this.ensurePiEngine().getIdleCompactionState(cfg);
      const minTokens = cfg.compactOnIdle.minTokens ?? DEFAULT_COMPACT_ON_IDLE_MIN_TOKENS;
      if (
        state &&
        state.latestSeq > this.lastIdleCompactedSeq &&
        state.activeTokens >= minTokens
      ) {
        const backoff =
          state.latestSeq === this.idleCompactionFailedSeq || this.idleCompactionFailedSeq === 0
            ? this.idleCompactionRetryAfter
            : 0;
        candidates.push(Math.max(state.latestAt + cfg.compactOnIdle.idleSeconds * 1000, backoff));
      }
    }

    if (this.destroying || !this.sqlReady) return;

    // scheduleNextAlarm runs many times per turn (run start, VM lease save, progress, outbox,
    // run end). Only write when the due time actually moves: a job already due no later than what
    // we need (within a second) fires in time and re-arms itself.
    const existing = this.alarmJobs.get("camelrun:periodic");
    if (candidates.length > 0) {
      const earliest = Math.max(now + 250, Math.min(...candidates));
      // Only a FUTURE row is a valid de-dup target. A row with a past time is the job that is running
      // right now (or about to be deleted on completion), so skipping the push would leave nothing armed.
      // It must also not be EARLIER than needed: a stale early row (its candidate gone) would wake
      // the agent for nothing and break "never earlier than the owed row", so only a row within the
      // slack on either side is left alone.
      if (existing && existing.time > now && Math.abs(existing.time - earliest) <= PERIODIC_JOB_SLACK_MS) return;
      await this.alarmJobs.push({
        id: "camelrun:periodic",
        fn: "camelrun_periodic",
        time: earliest,
        retry: "retry", // settlement delivery, input and run watch: never given up on
      });
    } else if (existing) {
      await this.alarmJobs.cancel("camelrun:periodic");
    }
  }

  private async hasDuePeriodicWork(now: number, cfg: AgentConfig): Promise<boolean> {
    const sql = this.ctx.storage.sql;
    if (
      sql.exec(`SELECT 1 FROM vm_session WHERE lease_expires_at <= ?1 LIMIT 1`, now).toArray()
        .length > 0
    ) {
      return true;
    }
    if (
      sql
        .exec(`SELECT 1 FROM schedules WHERE enabled = 1 AND next_due_at <= ?1 LIMIT 1`, now)
        .toArray().length > 0
    ) {
      return true;
    }
    if (
      sql
        .exec(`SELECT 1 FROM app_webhook_deliveries WHERE next_attempt_at <= ?1 LIMIT 1`, now)
        .toArray().length > 0
    ) {
      return true;
    }
    if (this.hasReconcilablePendingChannelReplies()) return true;
    if (sql.exec("SELECT 1 FROM run_reports WHERE next_attempt_at <= ? LIMIT 1", now).toArray().length) return true;
    if (hasDueSettlement(sql, now)) return true;
    if (this.parentNotificationsExist() && hasDueParentNotification(sql, now)) return true;
    if (this.watchableRuns().some((run) => now - run.started_at >= RUN_STALL_AFTER_MS)) {
      return true;
    }
    if (
      !this.activeRunId &&
      sql.exec(`SELECT 1 FROM runs WHERE status = 'queued' LIMIT 1`).toArray().length > 0 &&
      sql
        .exec(`SELECT 1 FROM runs WHERE status = 'input_required' AND batched_into IS NULL LIMIT 1`)
        .toArray().length === 0
    ) {
      return true;
    }
    if (cfg.dreaming?.enabled && cfg.dreaming.idleSeconds > 0 && !this.activeRunId) {
      const latest = await this.ensurePiEngine().getLatestMessageMeta();
      const backoff = latest && (latest.seq === this.dreamFailedSeq || this.dreamFailedSeq === 0) ? this.dreamRetryAfter : 0;
      if (
        latest &&
        latest.seq > this.lastDreamedSeq &&
        now - latest.createdAt >= cfg.dreaming.idleSeconds * 1000 &&
        now >= backoff
      ) {
        return true;
      }
    }
    if (
      cfg.compactOnIdle?.enabled &&
      cfg.compactOnIdle.idleSeconds > 0 &&
      !this.activeRunId &&
      sql.exec(`SELECT 1 FROM runs WHERE status = 'queued' LIMIT 1`).toArray().length === 0
    ) {
      const state = await this.ensurePiEngine().getIdleCompactionState(cfg);
      const minTokens = cfg.compactOnIdle.minTokens ?? DEFAULT_COMPACT_ON_IDLE_MIN_TOKENS;
      const backoff =
        state && (state.latestSeq === this.idleCompactionFailedSeq || this.idleCompactionFailedSeq === 0)
          ? this.idleCompactionRetryAfter
          : 0;
      if (
        state &&
        state.latestSeq > this.lastIdleCompactedSeq &&
        state.activeTokens >= minTokens &&
        now - state.latestAt >= cfg.compactOnIdle.idleSeconds * 1000 &&
        now >= backoff
      ) {
        return true;
      }
    }
    return false;
  }

  /**
   * Carry over the `agents` package's pending jobs once, then re-arm from camelRun's own table, so a
   * job left by an isolate that died (or by the previous release) fires. Runs on the first SQL use of
   * each isolate.
   */
  private startAlarmJobs(): void {
    const sql = this.ctx.storage.sql;
    const migrated = sql
      .exec(`SELECT 1 FROM runtime_kv WHERE k = ?1 LIMIT 1`, LEGACY_JOBS_MIGRATED_KEY)
      .toArray().length > 0;
    if (!migrated) {
      try {
        this.migrateLegacyJobs();
      } catch (error) {
        // Not marked: the next isolate tries again. A stray legacy alarm still runs periodic work.
        console.error("alarm jobs: carrying over cf_agents_jobs failed", error);
      }
    }
    this.ctx.waitUntil(this.alarmJobs.start().catch((error: unknown) => {
      console.error("alarm jobs: re-arm on start failed", error);
    }));
  }

  /**
   * The previous release scheduled through the `agents` package's `cf_agents_jobs`. Carry its pending
   * rows over once, in one transaction with the marker. The table itself is left in place; see
   * `takeLegacyAgentsJobs`.
   */
  private migrateLegacyJobs(): void {
    const sql = this.ctx.storage.sql;
    try {
      this.ctx.storage.transactionSync(() => {
        const legacy = takeLegacyAgentsJobs(sql);
        for (const job of legacy?.host ?? []) {
          const existing = this.alarmJobs.get(job.id);
          // The old rows carry no policy: state it by function here, where the jobs are known.
          const retry = job.fn === "camelrun_dream" || job.fn === "camelrun_idle_compact" ? "best-effort" : "retry";
          if (!existing || existing.time > job.time) this.alarmJobs.pushSync({ ...job, retry });
        }
        // A pending pi wake means pi may have work, perhaps a run cut off by the deploy. Wake it now:
        // the job reopens pi, which recovers and resumes, and then follows pi's own wake.
        if (legacy?.piWakeAt !== undefined && !this.alarmJobs.get(PI_ACTIVE_JOB)) {
          this.alarmJobs.pushSync({
            id: PI_ACTIVE_JOB,
            fn: PI_WAKE_FN,
            time: Math.min(legacy.piWakeAt, Date.now()),
            intervalMs: PI_ACTIVE_INTERVAL_MS,
            retry: "retry",
          });
        }
        sql.exec(`INSERT OR REPLACE INTO runtime_kv (k, v) VALUES (?1, ?2)`, LEGACY_JOBS_MIGRATED_KEY, String(Date.now()));
      });
    } catch (error) {
      this.alarmJobs.forget(); // the rows it cached were rolled back
      throw error;
    }
  }

  override async alarm(): Promise<void> {
    this.alarmJobs.noteAlarmFired();
    if (this.destroying) return;
    this.ensureSql();
    const cfg = this.readConfigOrNull();
    if (!cfg) return;

    const generation = this.storageGeneration;
    this.periodicRanInAlarm = false;

    // A run still open in camelRun's tables needs its settlement watcher, which opening the engine
    // re-attaches after an eviction (pi may have finished while no isolate watched it).
    if (
      this.ctx.storage.sql
        .exec(`SELECT 1 FROM runs WHERE status = 'running' AND batched_into IS NULL LIMIT 1`)
        .toArray().length > 0
    ) {
      try {
        await this.ensurePiEngine().ensureStarted();
      } catch (error) {
        if (!(error instanceof PiCrashLoopError)) throw error;
      }
      if (this.destroying || this.storageGeneration !== generation) return;
    }

    const ran = await this.alarmJobs.runDue((job) => this.runAlarmJob(job, generation));
    if (this.destroying || this.storageGeneration !== generation) return;

    // On an alarm for other jobs (such as pi's recovery tick), only run periodic maintenance if
    // periodic work is actually due. On an alarm with no due job (a legacy or stray alarm), run it
    // as before: it re-arms whatever is owed.
    if (
      !this.periodicRanInAlarm &&
      (ran.length === 0 || (await this.hasDuePeriodicWork(Date.now(), cfg)))
    ) {
      await this.runPeriodicTasks();
    }
  }

  /**
   * The crash-loop breaker stopped pi's wake: its recovery died `strikes` times in a row (typically out of
   * memory). Fail the runs pi was working on, and say why.
   */
  private async failRunsForCrashLoop(strikes: number): Promise<void> {
    if (this.destroying) return;
    this.ensureSql();
    const sql = this.ctx.storage.sql;
    const error = {
      code: "recovery_crash_loop",
      message: "The run was stopped: recovering it crashed the agent repeatedly (likely out of memory).",
    };
    const runs = sql
      .exec<{ id: string }>(`SELECT id FROM runs WHERE status IN ('running', 'input_required') AND batched_into IS NULL`)
      .toArray();
    const cfg = this.readConfigOrNull();
    recordCamelRunAnalytics(this.env, {
      event: "pi_recovery_crash_loop",
      tenantId: cfg?.tenantId ?? "",
      agentId: cfg?.id ?? "",
      runId: runs[0]?.id,
      errorCode: error.code,
      errorSummary: `${strikes} consecutive recoveries ended with the isolate dying`,
    });
    for (const { id } of runs) {
      // MONEY: crash-loop failure is a terminal path written as raw SQL: close the open agent-time segment first.
      closeRunAgentSegmentSql(sql, id);
      const failed = sql.exec(
        `UPDATE runs SET status = 'failed', error_json = ?1, ended_at = ?2 WHERE id = ?3 AND status IN ('running', 'input_required')`,
        JSON.stringify(error),
        Date.now(),
        id,
      );
      if (!failed.rowsWritten) continue;
      sql.exec(`UPDATE inputs SET status = 'cancelled', pending_turn_json = NULL WHERE run_id = ?1 AND status = 'pending'`, id);
      this.recordAndBroadcastEvent(id, "run_failed", { runId: id, error });
      this.recordTerminalRunAnalytics(id);
      if (cfg) {
        void getTenantStub(this.env, cfg.tenantId).releaseSlot(id).catch(() => {});
      }
      const rec = this.materializeRunRecord(id);
      const followerIds = this.followerIdsFor(id);
      this.finalizeFollowers(rec, followerIds);
      this.notifyRunWaiters(id);
      for (const fid of followerIds) this.notifyRunWaiters(fid);
    }
    this.activeRunId = null;
  }

  private async runAlarmJob(job: AlarmJob, generation: number): Promise<AlarmJobOutcome> {
    if (this.destroying || this.storageGeneration !== generation) return "keep";
    this.ensureSql();
    if (PiHarnessHost.owns(job.fn)) {
      const engine = this.ensurePiEngine();
      try {
        await engine.ensureStarted();
        return await engine.harness.dispatch();
      } catch (error) {
        if (error instanceof PiCrashLoopError) return "keep"; // the breaker already stopped the wake
        throw error;
      }
    }
    switch (job.fn) {
      case "camelrun_periodic":
        this.periodicRanInAlarm = true;
        await this.runPeriodicTasks();
        return;
      case "camelrun_dream":
        await this.runDreamJob();
        return;
      case "camelrun_idle_compact":
        await this.runIdleCompactionJob(job.payload);
        return;
      case MEMORY_SYNC_JOB:
        // Retried until it lands: a failed sync keeps the turn's writes on the session's branch, and the next try
        // diffs from the same base.
        await this.syncMemoryMounts("turn_end");
        return;
      case SLOT_RELEASE_JOB_FN: {
        const runId = (job.payload as { runId?: unknown } | undefined)?.runId;
        const cfg = this.readConfigOrNull();
        if (typeof runId !== "string" || !cfg) {
          console.error({ message: "Slot release job without a run or config", jobId: job.id });
          return;
        }
        // Idempotent; a failure throws and the job retries.
        await getTenantStub(this.env, cfg.tenantId).releaseSlot(runId);
        return;
      }
      case BROWSER_REAP_JOB: {
        // Idle browser sessions close, pending session bills retry (browser-session/manager.ts).
        const next = await this.ensurePiEngine().browserSessions().reap();
        return next !== null ? { rescheduleAt: Math.max(next, Date.now() + 1_000) } : undefined;
      }
    }
    console.warn(`alarm job ${job.id}: unknown fn ${job.fn}; dropping it`);
  }

  /**
   * Dream consolidation and idle compaction each make a model call, so they run as their own
   * alarm jobs: the periodic job only decides they are due and pushes them, and returns in
   * milliseconds instead of holding the job slot (and delaying input expiry, VM lease reaping and
   * schedules) for the length of a model call.
   */
  private async pushMaintenanceJob(
    id: string,
    fn: string,
    payload?: unknown,
    time: number = Date.now(),
  ): Promise<void> {
    // A job already deferred into the future (busy retry) must not be pulled back to "now" by the
    // next periodic tick, or a long run would turn the retry into a busy loop.
    const existing = this.alarmJobs.get(id);
    if (existing && existing.time > Date.now() && existing.time >= time) return;
    await this.alarmJobs.push({
      id,
      fn,
      time,
      ...(payload !== undefined ? { payload } : {}),
      retry: "best-effort", // dream and idle compaction: a model call that can wait for the next tick
    });
  }

  private setMaintenanceMarker(key: "last_dreamed_seq" | "last_idle_compacted_seq", seq: number): void {
    if (key === "last_dreamed_seq") this.lastDreamedSeq = Math.max(this.lastDreamedSeq, seq);
    else this.lastIdleCompactedSeq = Math.max(this.lastIdleCompactedSeq, seq);
    this.ctx.storage.sql.exec(
      `INSERT INTO runtime_kv (k, v) VALUES (?1, ?2)
       ON CONFLICT(k) DO UPDATE SET v = excluded.v`,
      key,
      String(key === "last_dreamed_seq" ? this.lastDreamedSeq : this.lastIdleCompactedSeq),
    );
  }

  private hasQueuedRun(): boolean {
    return this.ctx.storage.sql.exec(`SELECT 1 FROM runs WHERE status = 'queued' LIMIT 1`).toArray().length > 0;
  }

  private trackAuxiliaryWork<T>(fn: () => Promise<T>): Promise<T> {
    const work = fn();
    const settled = work.catch(() => {});
    this.auxiliaryWork.add(settled);
    void settled.finally(() => {
      this.auxiliaryWork.delete(settled);
    });
    return work;
  }

  private persistMaintenanceFailure(kind: "dream" | "idle_compact"): void {
    const state =
      kind === "dream"
        ? { seq: this.dreamFailedSeq, failures: this.dreamFailures, retryAfter: this.dreamRetryAfter }
        : {
            seq: this.idleCompactionFailedSeq,
            failures: this.idleCompactionFailures,
            retryAfter: this.idleCompactionRetryAfter,
          };
    this.ctx.storage.sql.exec(
      `INSERT OR REPLACE INTO runtime_kv (k, v) VALUES (?1, ?2)`,
      `maintenance_failure:${kind}`,
      JSON.stringify(state),
    );
  }

  private clearMaintenanceFailure(kind: "dream" | "idle_compact"): void {
    if (kind === "dream") {
      const wasDirty = this.dreamFailures !== 0 || this.dreamFailedSeq !== 0 || this.dreamRetryAfter !== 0;
      this.dreamFailures = 0;
      this.dreamFailedSeq = 0;
      this.dreamRetryAfter = 0;
      if (wasDirty && this.sqlReady) {
        this.ctx.storage.sql.exec(`DELETE FROM runtime_kv WHERE k = ?1`, `maintenance_failure:${kind}`);
      }
      return;
    }
    const wasDirty =
      this.idleCompactionFailures !== 0 ||
      this.idleCompactionFailedSeq !== 0 ||
      this.idleCompactionRetryAfter !== 0;
    this.idleCompactionFailures = 0;
    this.idleCompactionFailedSeq = 0;
    this.idleCompactionRetryAfter = 0;
    if (wasDirty && this.sqlReady) {
      this.ctx.storage.sql.exec(`DELETE FROM runtime_kv WHERE k = ?1`, `maintenance_failure:${kind}`);
    }
  }

  private recordMaintenanceFailure(
    kind: "dream" | "idle_compact",
    agentId: string,
    seq: number | null,
    err: unknown,
  ): void {
    const error = err instanceof Error ? err.message : String(err);
    const label = kind === "dream" ? "Dream consolidation" : "Idle alarm compaction";
    if (seq === null) {
      if (kind === "dream") this.dreamRetryAfter = Date.now() + 15 * 60_000;
      else this.idleCompactionRetryAfter = Date.now() + 15 * 60_000;
      this.persistMaintenanceFailure(kind);
      console.warn(`${label} job errored`, { agentId, retryInMs: 15 * 60_000, error });
      return;
    }
    if (kind === "dream") {
      if (this.dreamFailedSeq !== seq) {
        this.dreamFailures = 0;
        this.dreamFailedSeq = seq;
      }
      this.dreamFailures += 1;
      if (this.dreamFailures >= AgentDO.MAINTENANCE_MAX_FAILURES) {
        this.setMaintenanceMarker("last_dreamed_seq", seq);
        this.clearMaintenanceFailure("dream");
        console.warn(`${label} skipped for seq after repeated failures`, {
          agentId,
          seq,
          failures: AgentDO.MAINTENANCE_MAX_FAILURES,
          error,
        });
        return;
      }
      const delay = AgentDO.MAINTENANCE_FAILURE_BACKOFF_MS[
        Math.min(this.dreamFailures - 1, AgentDO.MAINTENANCE_FAILURE_BACKOFF_MS.length - 1)
      ]!;
      this.dreamRetryAfter = Date.now() + delay;
      this.persistMaintenanceFailure("dream");
      console.warn(`${label} job errored`, { agentId, failures: this.dreamFailures, retryInMs: delay, error });
      return;
    }
    if (this.idleCompactionFailedSeq !== seq) {
      this.idleCompactionFailures = 0;
      this.idleCompactionFailedSeq = seq;
    }
    this.idleCompactionFailures += 1;
    if (this.idleCompactionFailures >= AgentDO.MAINTENANCE_MAX_FAILURES) {
      this.setMaintenanceMarker("last_idle_compacted_seq", seq);
      this.clearMaintenanceFailure("idle_compact");
      console.warn(`${label} skipped for seq after repeated failures`, {
        agentId,
        seq,
        failures: AgentDO.MAINTENANCE_MAX_FAILURES,
        error,
      });
      return;
    }
    const delay = AgentDO.MAINTENANCE_FAILURE_BACKOFF_MS[
      Math.min(this.idleCompactionFailures - 1, AgentDO.MAINTENANCE_FAILURE_BACKOFF_MS.length - 1)
    ]!;
    this.idleCompactionRetryAfter = Date.now() + delay;
    this.persistMaintenanceFailure("idle_compact");
    console.warn("Idle alarm compaction errored", {
      agentId,
      failures: this.idleCompactionFailures,
      retryInMs: delay,
      error,
    });
  }

  private async runDreamJob(): Promise<void> {
    if (this.destroying) return;
    const cfg = this.readConfigOrNull();
    if (!cfg || !cfg.dreaming?.enabled) return;
    if (this.activeRunId || this.hasQueuedRun()) {
      await this.pushMaintenanceJob("camelrun:dream", "camelrun_dream", undefined, Date.now() + MAINTENANCE_BUSY_RETRY_MS);
      return;
    }
    const latest = await this.ensurePiEngine().getLatestMessageMeta();
    if (this.destroying) return;
    try {
      await this.trackAuxiliaryWork(() => this.ensurePiEngine().consolidateDream());
      this.clearMaintenanceFailure("dream");
      if (latest && !this.destroying) this.setMaintenanceMarker("last_dreamed_seq", latest.seq);
    } catch (err) {
      if (!this.destroying) {
        this.recordMaintenanceFailure("dream", cfg.id, latest ? latest.seq : null, err);
      }
    } finally {
      if (!this.destroying) await this.scheduleNextAlarm().catch(() => {});
    }
  }

  private async runIdleCompactionJob(payload: unknown): Promise<void> {
    if (this.destroying) return;
    const cfg = this.readConfigOrNull();
    if (!cfg || !cfg.compactOnIdle?.enabled) return;
    const p = payload as { latestAt?: unknown; latestSeq?: unknown } | undefined;
    const latestAt = Number(p?.latestAt);
    const latestSeq = Number(p?.latestSeq);
    if (!Number.isFinite(latestAt)) return;
    if (this.activeRunId || this.hasQueuedRun()) {
      await this.pushMaintenanceJob("camelrun:idle-compact", "camelrun_idle_compact", payload, Date.now() + MAINTENANCE_BUSY_RETRY_MS);
      return;
    }
    try {
      await this.trackAuxiliaryWork(() => this.ensurePiEngine().runIdleCompaction(cfg, latestAt));
      this.clearMaintenanceFailure("idle_compact");
      if (Number.isFinite(latestSeq) && !this.destroying) this.setMaintenanceMarker("last_idle_compacted_seq", latestSeq);
    } catch (err) {
      if (!this.destroying) {
        this.recordMaintenanceFailure("idle_compact", cfg.id, Number.isFinite(latestSeq) ? latestSeq : null, err);
      }
    } finally {
      if (!this.destroying) await this.scheduleNextAlarm().catch(() => {});
    }
  }

  private async runPeriodicTasks(): Promise<void> {
    if (this.destroying || !this.sqlReady) return;
    const cfg = this.readConfigOrNull();
    if (!cfg) return;

    const generation = this.storageGeneration;
    const stopping = () => this.destroying || this.storageGeneration !== generation;
    const now = Date.now();

    try {
      // 1. Safety net: mark overdue pending inputs expired. pi expires them (its parked call wakes at its
      // deadline and the run continues); this never fails or aborts a run.
      const expiredInputs = this.ctx.storage.sql
        .exec<{ id: string; run_id: string }>(
          `SELECT id, run_id FROM inputs WHERE status = 'pending' AND expires_at <= ?1 ORDER BY rowid ASC`,
          now,
        )
        .toArray();
      for (const inp of expiredInputs) this.expirePendingInputRow(inp);

      this.reportStalledRuns(now);
      this.ctx.waitUntil(this.drainRunQueue());

      // 2. Clean up expired VM session leases
      const expiredVms = this.ctx.storage.sql
        .exec<{ branch: string; vm_id: string }>(
          `SELECT branch, vm_id FROM vm_session WHERE lease_expires_at <= ?1`,
          now,
        )
        .toArray();
      for (const vm of expiredVms) {
        this.ctx.storage.sql.exec(`DELETE FROM vm_session WHERE branch = ?1`, vm.branch);
        if (cfg.lineage) {
          const cfs = new CamelFsClient(this.env, cfg.tenantId);
          await cfs.stopVm(vm.vm_id, cfg.lineage).catch(() => {});
          if (stopping()) return;
        }
      }

      // 3. Fire due schedules
      const dueSchedules = this.ctx.storage.sql
        .exec<{
          id: string;
          interval_seconds: number | null;
          cron_expr: string | null;
          time_zone: string | null;
          prompt: string;
        }>(`SELECT id, interval_seconds, cron_expr, time_zone, prompt FROM schedules WHERE enabled = 1 AND next_due_at <= ?1`, now)
        .toArray();

      for (const sch of dueSchedules) {
        if (!sch.interval_seconds && !sch.cron_expr) {
          this.ctx.storage.sql.exec(`UPDATE schedules SET enabled = 0 WHERE id = ?1`, sch.id);
        } else {
          let nextDue: number;
          try {
            nextDue = computeNextScheduleDue(sch.interval_seconds, sch.cron_expr, now, sch.time_zone ?? undefined);
          } catch (error) {
            this.ctx.storage.sql.exec(`UPDATE schedules SET enabled = 0 WHERE id = ?1`, sch.id);
            console.warn(
              JSON.stringify({
                event: "schedule_disabled_invalid",
                scheduleId: sch.id,
                cronExpr: sch.cron_expr,
                error: error instanceof Error ? error.message : String(error),
              }),
            );
            continue;
          }
          this.ctx.storage.sql.exec(
            `UPDATE schedules SET next_due_at = ?1 WHERE id = ?2`,
            nextDue,
            sch.id,
          );
        }
        try {
          await this.startRun({ prompt: sch.prompt, wait: false, supersedeInputs: false });
        } catch (error) {
          if (stopping()) return;
          console.error({
            message: "Scheduled run failed to start",
            agentId: cfg.id,
            scheduleId: sch.id,
            code: extractApiError(error)?.code,
            error: error instanceof Error ? error.message : String(error),
          });
        }
        if (stopping()) return;
      }

      // 4. Idle dreaming consolidation
      if (cfg.dreaming?.enabled && !this.activeRunId) {
        const latestMsg = await this.ensurePiEngine().getLatestMessageMeta();
        if (
          latestMsg &&
          latestMsg.seq > this.lastDreamedSeq &&
          now - latestMsg.createdAt >= cfg.dreaming.idleSeconds * 1000 &&
          !((latestMsg.seq === this.dreamFailedSeq || this.dreamFailedSeq === 0) && now < this.dreamRetryAfter)
        ) {
          // The marker advances inside the job, only on success.
          await this.pushMaintenanceJob("camelrun:dream", "camelrun_dream");
          if (stopping()) return;
        }
      }

      // 5. Warm-cache idle compaction (threshold-gated)
      if (
        cfg.compactOnIdle?.enabled &&
        cfg.compactOnIdle.idleSeconds > 0 &&
        !this.activeRunId &&
        this.ctx.storage.sql
          .exec(`SELECT 1 FROM runs WHERE status = 'queued' LIMIT 1`)
          .toArray().length === 0
      ) {
        const state = await this.ensurePiEngine().getIdleCompactionState(cfg);
        if (
          state &&
          state.latestSeq > this.lastIdleCompactedSeq &&
          now - state.latestAt >= cfg.compactOnIdle.idleSeconds * 1000 &&
          !((state.latestSeq === this.idleCompactionFailedSeq || this.idleCompactionFailedSeq === 0) && now < this.idleCompactionRetryAfter)
        ) {
          const minTokens = cfg.compactOnIdle.minTokens ?? DEFAULT_COMPACT_ON_IDLE_MIN_TOKENS;
          if (state.activeTokens >= minTokens) {
            await this.pushMaintenanceJob("camelrun:idle-compact", "camelrun_idle_compact", {
              latestAt: state.latestAt,
              latestSeq: state.latestSeq,
            });
            if (stopping()) return;
          } else {
            // Below the threshold there is nothing to run; remember we looked at this seq.
            this.setMaintenanceMarker("last_idle_compacted_seq", state.latestSeq);
          }
        }
      }

      // MONEY: give every terminal run that still has no charge-owed row one (see pi/settlement-outbox.ts), then
      // retry charge-owed rows whose delivery to TenantDO failed.
      await reconcileUnsettledRuns(this.ctx.storage.sql, {
        tenantId: cfg.tenantId, agentId: cfg.id, agentKey: cfg.key,
        fallbackModel: async () => (await this.ensurePiEngine().resolveDefaultConfig(cfg)).model,
      }, now);
      await deliverDueSettlements(this.env, this.ctx.storage.sql, now, stopping);
      if (stopping()) return;
      await this.flushRunReports();
      if (stopping()) return;
      await this.drainParentNotifications(now);
      if (stopping()) return;
      this.reconcilePendingChannelReplies(false, now);
      await this.deliverDueAppWebhooks(now, stopping);
    } finally {
      if (!stopping()) await this.scheduleNextAlarm();
    }
  }

  private async deliverDueAppWebhooks(now: number, stopping: () => boolean): Promise<void> {
    const deliveries = this.ctx.storage.sql
      .exec<{ id: string; message_json: string; attempts: number; required: number }>(
        "SELECT id, message_json, attempts, required FROM app_webhook_deliveries WHERE next_attempt_at <= ? ORDER BY next_attempt_at LIMIT 10",
        now,
      )
      .toArray();
    await Promise.all(
      deliveries.map(async ({ id, message_json, attempts, required }) => {
        try {
          const message = JSON.parse(message_json) as QueueMessagePayload;
          if (message.kind === "channel_reply") {
            await deliverChannelReplyMessage(this.env, message);
          } else if (message.kind === "channel_event") {
            await getChannelStub(this.env, message.event.channelId).onRunEvent(message.event);
          } else if (message.kind === "cma_webhook") {
            await deliverCmaWebhookMessage(this.env, message, attempts + 1);
          } else {
            await deliverWebhookMessage(this.env, message, required === 1, attempts + 1);
          }
          if (!stopping()) {
            this.ctx.storage.sql.exec("DELETE FROM app_webhook_deliveries WHERE id = ?", id);
          }
        } catch (error) {
          if (stopping()) return;
          const delivery = { id, attempt: attempts + 1, code: extractApiError(error)?.code };
          // required: 1 retries any non-2xx without a cap; 2 (server_errors) retries 5xx/429/transport without a cap
          // (its other 4xx were final in deliverWebhookMessage); 0 retries 5xx/429/transport up to the cap.
          if (required === 0 && attempts + 1 >= APP_WEBHOOK_MAX_ATTEMPTS) {
            console.error({ message: "Outbound delivery dropped after retries", ...delivery });
            const cfg = this.readConfigOrNull();
            recordCriticalSignal(this.env.ANALYTICS, "outbound_delivery_dropped", { tenantId: cfg?.tenantId ?? "", agentId: cfg?.id ?? "", detail: `app delivery ${id} after ${delivery.attempt} attempts${delivery.code ? `: ${delivery.code}` : ""}` });
            this.ctx.storage.sql.exec("DELETE FROM app_webhook_deliveries WHERE id = ?", id);
            return;
          }
          if (attempts === 2) {
            console.error({ message: "App turn webhook delivery delayed", ...delivery });
          } else {
            console.warn({ message: "App turn webhook delivery retry", ...delivery });
          }
          const backoffDelay = 1_000 * 2 ** Math.min(attempts, 8);
          const retryAfterMs =
            error instanceof WebhookRetryableError && error.retryAfterMs !== undefined
              ? error.retryAfterMs
              : undefined;
          const delay = retryAfterMs !== undefined ? Math.max(backoffDelay, retryAfterMs) : backoffDelay;
          this.ctx.storage.sql.exec(
            "UPDATE app_webhook_deliveries SET attempts = attempts + 1, next_attempt_at = ? WHERE id = ?",
            Date.now() + delay,
            id,
          );
        }
      }),
    );
  }

  private fetchStoredEvents(afterSeq: number, runIdFilter: string | null): AgentEventRecord[] {
    this.ensureSql();
    const rows = runIdFilter
      ? this.ctx.storage.sql
          .exec<{
            seq: number;
            run_id: string | null;
            type: string;
            data_json: string;
            created_at: number;
          }>(
            `SELECT * FROM events WHERE seq > ?1 AND run_id = ?2 ORDER BY seq ASC LIMIT 500`,
            afterSeq,
            runIdFilter,
          )
          .toArray()
      : this.ctx.storage.sql
          .exec<{
            seq: number;
            run_id: string | null;
            type: string;
            data_json: string;
            created_at: number;
          }>(`SELECT * FROM events WHERE seq > ?1 ORDER BY seq ASC LIMIT 500`, afterSeq)
          .toArray();

    const durable: AgentEventRecord[] = rows.map((r) => ({
      seq: r.seq,
      runId: r.run_id,
      type: r.type,
      data: JSON.parse(r.data_json) as Record<string, unknown>,
      createdAt: r.created_at,
    }));

    const ephemeral = this.ephemeralEvents.filter(
      (ev) => ev.seq > afterSeq && (!runIdFilter || ev.runId === runIdFilter),
    );
    if (ephemeral.length === 0) return durable;
    const merged = [...durable, ...ephemeral].sort((a, b) => a.seq - b.seq);
    return merged.slice(0, 500);
  }

  // ---- Native Durable Object RPC Methods ----

  async initAgent(
    incoming: Partial<Omit<AgentConfig, "compactOnIdle" | "toolIdentity" | "browser" | "search" | "builtinTools" | "network" | "webTools" | "workspace" | "sandbox" | "delegateRoster" | "instanceType" | "egressSecrets" | "history">> & {
      /** `{ enabled: false }` opts out of the history tools; `{ enabled: true }` or `null` is the default (on). */
      history?: { enabled?: boolean } | null;
      /** The facades' vault environment variables (`lib/egress-secrets.ts`); `null` removes them. */
      egressSecrets?: AgentConfig["egressSecrets"] | null;
      /** `null` returns to the bare image. */
      sandbox?: AgentConfig["sandbox"] | null;
      /** `null` returns to the deployment's default instance type. */
      instanceType?: AgentConfig["instanceType"] | null;
      /** `null` clears the roster. */
      delegateRoster?: AgentConfig["delegateRoster"] | null;
      builtinTools?: string[] | null;
      network?: AgentConfig["network"] | null;
      /** `null` clears the per-tool web options. */
      webTools?: AgentConfig["webTools"] | null;
      browser?: AgentConfig["browser"] | null;
      search?: AgentConfig["search"] | null;
      /** `null` makes the workspace writable again. */
      workspace?: AgentConfig["workspace"] | null;
      id: string;
      tenantId: string;
      key: string;
      initialModel?: string;
      /** Older objects store the concrete model supplied alongside this flag. */
      followsDefault?: boolean;
      defaultModel?: string;
      compactOnIdle?: Partial<CompactOnIdleConfig> | null;
      toolIdentity?: AgentConfig["toolIdentity"] | null;
    },
    initialRun?: { input: StartRunInput; hints?: StartRunHints },
  ): Promise<{ config: AgentConfig; created: boolean; run?: RunRecord }> {
    this.assertNotDeleting();
    this.ensureSql();
    // Headers are sealed before the config is read, so nothing awaits between the read and the write below.
    await this.sealStoredHeaders();
    incoming = await sealConfigHeaders(this.env, incoming.tenantId, incoming);
    const existing = this.readConfigOrNull();
    const requestedModel = incoming.model ?? (existing ? undefined : incoming.initialModel);
    // Every create and model change lands here (the API, Hosted MCP, channels, delegated children, the facades): a
    // model its provider retired is refused before anything is written, never replaced.
    assertModelNotRetired(requestedModel, this.env);
    const now = Date.now();
    const resolvedCompactOnIdle =
      incoming.compactOnIdle !== undefined
        ? normalizeCompactOnIdleConfig(incoming.compactOnIdle)
        : existing?.compactOnIdle;
    const merged: AgentConfig = {
      id: incoming.id,
      tenantId: incoming.tenantId,
      key: incoming.key,
      engine: "pi",
      model: incoming.followsDefault && requestedModel !== undefined
        ? "camelrun/default"
        : requestedModel ?? existing?.model ?? "camelrun/default",
      ...(incoming.thinkingLevel !== undefined
        ? { thinkingLevel: incoming.thinkingLevel }
        : existing?.thinkingLevel !== undefined
          ? { thinkingLevel: existing.thinkingLevel }
          : {}),
      keyScope:
        incoming.keyScope !== undefined
          ? (incoming.keyScope?.trim() || null)
          : (existing?.keyScope ?? null),
      instructions: incoming.instructions ?? existing?.instructions ?? "",
      language: resolveStoredLanguage(incoming.language, existing?.language),
      definition:
        incoming.definition !== undefined
          ? incoming.definition
          : (existing?.definition ?? null),
      tools: incoming.tools ?? existing?.tools ?? [],
      mcpServers: incoming.mcpServers ?? existing?.mcpServers ?? [],
      toolIdentity: incoming.toolIdentity !== undefined
        ? incoming.toolIdentity ?? undefined
        : existing?.toolIdentity,
      builtins: incoming.builtins ?? existing?.builtins ?? [],
      ...((incoming.approvalRequired ?? existing?.approvalRequired)?.length
        ? { approvalRequired: [...(incoming.approvalRequired ?? existing?.approvalRequired ?? [])] }
        : {}),
      ...((incoming.builtinTools !== undefined ? incoming.builtinTools : existing?.builtinTools)
        ? { builtinTools: [...(incoming.builtinTools !== undefined ? incoming.builtinTools : existing?.builtinTools)!] }
        : {}),
      ...((incoming.network !== undefined ? incoming.network : existing?.network)
        ? { network: (incoming.network !== undefined ? incoming.network : existing?.network)! }
        : {}),
      ...((incoming.webTools !== undefined ? incoming.webTools : existing?.webTools)
        ? { webTools: (incoming.webTools !== undefined ? incoming.webTools : existing?.webTools)! }
        : {}),
      skills: incoming.skills !== undefined ? incoming.skills : (existing?.skills ?? []),
      queue: {
        mode: incoming.queue?.mode ?? existing?.queue.mode ?? "each",
        windowMs: incoming.queue?.windowMs ?? existing?.queue.windowMs ?? 0,
      },
      repoId:
        incoming.repoId !== undefined ? incoming.repoId : (existing?.repoId ?? null),
      lineage:
        incoming.lineage !== undefined ? incoming.lineage : (existing?.lineage ?? null),
      branch: incoming.branch ?? existing?.branch ?? "refs/heads/main",
      ...((incoming.channel !== undefined ? incoming.channel : existing?.channel) ? { channel: (incoming.channel ?? existing?.channel)! } : {}),
      spendLimitUsd: incoming.spendLimitUsd ?? existing?.spendLimitUsd ?? 10,
      idleTtlSeconds: incoming.idleTtlSeconds ?? existing?.idleTtlSeconds ?? 86400,
      ...(incoming.compactThresholdTokens !== undefined
        ? typeof incoming.compactThresholdTokens === "number" &&
          Number.isFinite(incoming.compactThresholdTokens) &&
          incoming.compactThresholdTokens > 0
          ? { compactThresholdTokens: Math.floor(incoming.compactThresholdTokens) }
          : {}
        : existing?.compactThresholdTokens !== undefined
          ? { compactThresholdTokens: existing.compactThresholdTokens }
          : {}),
      ...(resolvedCompactOnIdle ? { compactOnIdle: resolvedCompactOnIdle } : {}),
      dreaming: {
        enabled: incoming.dreaming?.enabled ?? existing?.dreaming.enabled ?? false,
        idleSeconds: incoming.dreaming?.idleSeconds ?? existing?.dreaming.idleSeconds ?? 3600,
      },
      // The history tools are on unless opted out: only `{ enabled: false }` is stored.
      ...((() => {
        const h = incoming.history !== undefined ? normalizeHistoryConfig(incoming.history) : existing?.history;
        return h && h.enabled === false ? { history: { enabled: false } } : {};
      })()),
      ...((incoming.browser !== undefined ? incoming.browser : existing?.browser)
        ? { browser: (incoming.browser !== undefined ? incoming.browser : existing?.browser)! }
        : {}),
      ...((incoming.search !== undefined ? incoming.search : existing?.search)
        ? { search: (incoming.search !== undefined ? incoming.search : existing?.search)! }
        : {}),
      ...(() => {
        const workspace = incoming.workspace !== undefined
          ? normalizeWorkspaceAccess(incoming.workspace)
          : existing?.workspace;
        return hasWorkspacePolicy(workspace) ? { workspace } : {};
      })(),
      ...(() => {
        // Normalized by the Worker (normalizeSandboxEnvironment); stored as given.
        const sandbox = incoming.sandbox !== undefined ? incoming.sandbox : existing?.sandbox;
        return sandbox ? { sandbox } : {};
      })(),
      ...(() => {
        const roster = incoming.delegateRoster !== undefined ? incoming.delegateRoster : existing?.delegateRoster;
        return roster ? { delegateRoster: roster } : {};
      })(),
      ...(() => {
        // Normalized by the Worker (lib/vm-size.ts normalizeInstanceType: the default is null); stored as given. A
        // change applies at the agent's next command: a VM at the old size is synced and replaced, not resized.
        const instanceType = incoming.instanceType !== undefined ? incoming.instanceType : existing?.instanceType;
        return instanceType ? { instanceType } : {};
      })(),
      ...(() => {
        const secrets = incoming.egressSecrets !== undefined ? normalizeEgressSecrets(incoming.egressSecrets) : existing?.egressSecrets;
        return secrets?.length ? { egressSecrets: secrets } : {};
      })(),
      createdAt: existing?.createdAt ?? now,
      updatedAt: now,
    };
    // An environment that installs packages under a limited network needs the package-manager hosts (as Claude
    // Managed Agents requires allow_package_managers): the build runs under the agent's network policy.
    assertEnvironmentNetwork(merged.sandbox, merged.network);
    if (merged.network && merged.builtins.includes("browser") && (!merged.builtinTools || merged.builtinTools.some((t) => t.startsWith("browser")))) {
      // A browser loads pages, scripts and subresources from any host and can be the account's own (cdp); checking
      // the navigation URL would not keep it to the allowed hosts. Refused rather than enforced in part.
      throw new ApiError(
        400,
        "invalid_request",
        "`network` cannot limit the `browser` builtin yet; remove `browser` from `builtins` or clear `network`",
      );
    }
    this.writeConfig(merged);
    // A changed read-only policy is recorded in the agent's lineage now, not only before its next write.
    if (incoming.workspace !== undefined && merged.repoId) await this.ensureAgentRepository();
    if (!existing && this.env.ANALYTICS) {
      const resolved = this.ensurePiEngine().resolveDefaultConfig(merged, initialRun?.hints?.defaultModel ?? incoming.defaultModel);
      this.ctx.waitUntil(resolved.then(({ model }) => recordCamelRunAnalytics(this.env, {
        event: "agent_created",
        tenantId: merged.tenantId,
        agentId: merged.id,
        model,
        definitionSlug: merged.definition ?? "",
      })).catch(() => {}));
    }
    const indexSync =
      existing && (incoming.model !== undefined || incoming.keyScope !== undefined)
        ? this.syncIndexedModel(merged)
        : undefined;

    if (initialRun) {
      if (indexSync) {
        this.ctx.waitUntil(
          indexSync.catch((error) => {
            console.error("Agent model index update failed", { agentId: merged.id, error });
          }),
        );
      }
      const run = await this.enqueueOrRunPi(initialRun.input, initialRun.hints);
      return { config: await this.configForRpc(merged), created: !existing, run };
    }

    await indexSync;
    if (existing) {
      await this.scheduleNextAlarm();
    }
    return { config: await this.configForRpc(merged), created: !existing };
  }

  private async syncIndexedModel(config: AgentConfig): Promise<void> {
    await getTenantStub(this.env, config.tenantId).updateAgentModel(
      config.id,
      config.model,
      config.updatedAt,
      config.keyScope ?? null,
    );
  }

  async updateModelIfIdle(
    concreteModel: string,
    expectedModel: string,
    keyScope?: string | null,
    followsDefault?: boolean,
  ): Promise<{ model: string; keyScope?: string | null; changed: boolean }> {
    this.assertNotDeleting();
    this.ensureSql();
    assertModelNotRetired(concreteModel, this.env);
    let cfg = this.requireConfig();
    const model = followsDefault ? "camelrun/default" : concreteModel;
    const nextScope = keyScope !== undefined ? (keyScope?.trim() || null) : (cfg.keyScope ?? null);
    if (followsDefault && nextScope) {
      const lookup = getProviderLookupCandidates(this.env, concreteModel, nextScope);
      if (!lookup.isMock) {
        const providers = await getTenantStub(this.env, cfg.tenantId).listProviders(nextScope);
        // Another update or run may have arrived during the lookup. Check against the live config below.
        cfg = this.requireConfig();
        if (keyScope === undefined && cfg.keyScope !== nextScope) {
          throw new ApiError(409, "model_changed", "The agent model key set changed");
        }
        if (!providers.some(({ provider }) => lookup.candidates.includes(provider))) {
          // An older index row can miss this agent's key scope. Heal it from the live config before refusing, so the
          // list and the account's counts stop offering a switch that this check refuses.
          await this.syncIndexedModel(cfg).catch(() => {});
          throw new ApiError(409, "model_unavailable",
            `Model key set '${nextScope}' has no ${lookup.explicitProvider ?? lookup.candidates[0]} key, so this agent can't follow the account default (${concreteModel}).`,
            { unavailableReason: "no_tenant_key" });
        }
      }
    }
    if (cfg.model === model && (cfg.keyScope ?? null) === nextScope) {
      await this.syncIndexedModel(cfg);
      return { model, ...(nextScope ? { keyScope: nextScope } : {}), changed: false };
    }
    if (cfg.model !== expectedModel) {
      throw new ApiError(409, "model_changed", "The agent model changed");
    }
    const pending =
      this.ctx.storage.sql
        .exec("SELECT 1 FROM runs WHERE status IN ('queued', 'running', 'input_required') LIMIT 1")
        .toArray().length > 0;
    if (this.activeRunId || pending) {
      throw new ApiError(409, "agent_busy", "The agent has work in progress");
    }
    const updated: AgentConfig = { ...cfg, model, keyScope: nextScope, updatedAt: Date.now() };
    this.writeConfig(updated);
    this.piEngine?.invalidateModel();
    await this.syncIndexedModel(updated);
    return { model, ...(nextScope ? { keyScope: nextScope } : {}), changed: true };
  }

  updateSpendLimitIfIdle(
    scope: { tenantId: string; agentId: string },
    spendLimitUsd: number,
    expectedSpendLimitUsd: number,
  ) {
    if (
      ![spendLimitUsd, expectedSpendLimitUsd].every(
        (value) => typeof value === "number" && Number.isFinite(value) && value >= 0,
      )
    ) {
      throw new ApiError(
        400,
        "invalid_spend_limit",
        "Spend limits must be finite non-negative numbers",
      );
    }
    const tables = this.ctx.storage.sql
      .exec<{ name: string }>(
        "SELECT name FROM sqlite_master WHERE type = 'table' AND name IN ('config', 'runs')",
      )
      .toArray();
    if (tables.length !== 2) {
      throw new ApiError(404, "agent_not_initialized", "Agent is not initialized");
    }
    const cfg = this.requireConfig();
    if (!scope?.tenantId || !scope.agentId || cfg.tenantId !== scope.tenantId || cfg.id !== scope.agentId) {
      throw new ApiError(404, "agent_not_found", "Agent not found");
    }
    if (!Number.isFinite(cfg.spendLimitUsd) || cfg.spendLimitUsd < 0) {
      throw new ApiError(503, "agent_config_invalid", "Agent spend limit is unavailable");
    }
    if (cfg.spendLimitUsd === spendLimitUsd) return { spendLimitUsd, changed: false };
    if (cfg.spendLimitUsd !== expectedSpendLimitUsd) {
      throw new ApiError(409, "spend_limit_changed", "The agent spend limit changed");
    }
    const pending =
      this.ctx.storage.sql
        .exec("SELECT 1 FROM runs WHERE status IN ('queued', 'running', 'input_required') LIMIT 1")
        .toArray().length > 0;
    if (this.destroying || this.activeRunId || this.queueDrain || this.inputResumeWork || pending) {
      throw new ApiError(409, "agent_busy", "The agent has work in progress");
    }
    this.writeConfig({ ...cfg, spendLimitUsd });
    return { spendLimitUsd, changed: true };
  }

  /**
   * One page of a fork's history. The source AgentDO streams its entries here oldest first
   * (`first` creates the conversation, `last` finishes the seed); a one-page fork is both.
   */
  async seedFork(payload: {
    config: AgentConfig;
    followsDefault?: boolean;
    piEntries: EntryRecord[];
    entryMeta?: ForkEntryMeta[];
    page?: { first: boolean; last: boolean };
  }): Promise<{ seeded: true; followsDefault?: boolean }> {
    this.assertNotDeleting();
    this.ensureSql();
    const cfg: AgentConfig = { ...(await sealConfigHeaders(this.env, payload.config.tenantId, payload.config)), engine: "pi" };
    const page = payload.page ?? { first: true, last: true };
    if (page.first) {
      // Marked before anything is copied; cleared only once the last page and the id map committed.
      this.ctx.storage.sql.exec(
        `INSERT INTO runtime_kv (k, v) VALUES ('fork_seeding', '1') ON CONFLICT(k) DO UPDATE SET v = excluded.v`,
      );
      this.writeConfig(payload.followsDefault ? { ...cfg, model: "camelrun/default" } : cfg);
    }
    await this.ensurePiEngine().seedForkEntries(cfg, payload.piEntries, payload.entryMeta, page);
    if (page.last) this.ctx.storage.sql.exec(`DELETE FROM runtime_kv WHERE k = 'fork_seeding'`);
    return { seeded: true, ...(payload.followsDefault && { followsDefault: this.requireConfig().model === "camelrun/default" }) };
  }

  async importHistory(body: {
    messages?: StoredMessage[];
    append?: boolean;
    compaction?: { id: string; upToSeq: number; summary: string; createdAt: number } | null;
    appendFromAgentId?: string | null;
  }): Promise<{
    imported: number;
    appendedFromSource: number;
    alreadyImported: boolean;
    messageCount: number;
    sourceAppend: "appended" | "already_appended" | "skipped_existing_history" | null;
  }> {
    this.assertNotDeleting();
    this.ensureSql();
    const cfg = this.requireConfig();
    const pending =
      this.ctx.storage.sql
        .exec("SELECT 1 FROM runs WHERE status IN ('queued', 'running', 'input_required') LIMIT 1")
        .toArray().length > 0;
    if (this.destroying || this.activeRunId || this.queueDrain || this.inputResumeWork || pending) {
      throw new ApiError(409, "agent_busy", "The agent has work in progress");
    }

    if (this.importingHistory) {
      throw new ApiError(409, "agent_busy", "Another history import is in progress on this agent");
    }
    this.importingHistory = true;
    try {
      return await this.importHistoryLocked(cfg, body);
    } finally {
      this.importingHistory = false;
    }
  }

  /**
   * The source half of `importHistory` is tracked in runtime_kv under `import_source:<sourceAgentId>`, apart from the
   * supplied messages: `pending` once this agent has committed to appending that source, with the last source seq
   * appended and the destination message count after it; `done` when the whole source is in. A retry finishes a
   * pending append from where it stopped and never appends a done one again.
   */
  private async importHistoryLocked(
    cfg: AgentConfig,
    body: {
      messages?: StoredMessage[];
      append?: boolean;
      compaction?: { id: string; upToSeq: number; summary: string; createdAt: number } | null;
      appendFromAgentId?: string | null;
    },
  ): Promise<{
    imported: number;
    appendedFromSource: number;
    alreadyImported: boolean;
    messageCount: number;
    sourceAppend: "appended" | "already_appended" | "skipped_existing_history" | null;
  }> {
    const messages = Array.isArray(body.messages) ? body.messages : [];
    const engine = this.ensurePiEngine();

    // Resolve the source before anything is written: an unknown source is a 404 with this agent unchanged.
    const sourceRef = body.appendFromAgentId?.trim();
    let sourceId: string | null = null;
    if (sourceRef && sourceRef !== cfg.id && sourceRef !== cfg.key) {
      const sourceEntry = await getTenantStub(this.env, cfg.tenantId).resolveAgent(sourceRef);
      if (!sourceEntry) {
        throw new ApiError(404, "not_found", `Source agent '${sourceRef}' not found`);
      }
      if (sourceEntry.id !== cfg.id) sourceId = sourceEntry.id;
    }

    const sourceKey = sourceId ? `import_source:${sourceId}` : null;
    let progress = sourceKey ? this.readSourceImport(sourceKey) : null;
    const sourceOnly = messages.length === 0 && !body.compaction;
    if (sourceKey && !progress) {
      // This call writes fresh history (an empty agent, append: true or a source-only call), so it owns the source
      // append from here on. A non-append import onto existing history leaves it untracked (see below).
      const existing = (await engine.getMessageCount()) ?? 0;
      if (sourceOnly || body.append || existing === 0) {
        progress = { state: "pending", lastSeq: null, compacted: false, count: null };
        this.writeSourceImport(sourceKey, progress);
      }
    }

    const first = !sourceOnly || !body.appendFromAgentId
      ? await engine.importV1Messages(cfg, messages, {
          append: Boolean(body.append),
          compaction: body.compaction ?? null,
        })
      : {
          imported: 0,
          alreadyImported: false,
          messageCount: (await engine.getMessageCount()) ?? 0,
        };

    let appendedFromSource = 0;
    let messageCount = first.messageCount;
    let sourceAppend: "appended" | "already_appended" | "skipped_existing_history" | null = null;
    if (sourceId && sourceKey) {
      if (!progress) {
        // History was here before this call and nothing records an append from this source: appending now could
        // duplicate one an earlier import made, so it is reported, not done. `append: true` appends it explicitly.
        sourceAppend = "skipped_existing_history";
      } else if (progress.state === "done") {
        sourceAppend = "already_appended";
      } else {
        const out = await this.appendSourceHistory(cfg, sourceId, sourceKey, progress, messageCount);
        appendedFromSource = out.imported;
        messageCount = out.messageCount;
        sourceAppend = "appended";
      }
    }

    return {
      imported: first.imported,
      appendedFromSource,
      alreadyImported: first.alreadyImported,
      messageCount,
      sourceAppend,
    };
  }

  /** The run count and up to two distinct run actors (null for a run with none): who has talked to this agent. */
  async getRunActors(): Promise<{ runs: number; actors: Array<string | null> }> {
    this.ensureSql();
    const runs = Number(this.ctx.storage.sql.exec<{ n: number }>("SELECT COUNT(*) AS n FROM runs").one().n);
    const actors = this.ctx.storage.sql
      .exec<{ actor: string | null }>("SELECT DISTINCT actor FROM runs LIMIT 2")
      .toArray()
      .map(row => row.actor);
    return { runs, actors };
  }

  private readSourceImport(key: string): SourceImportProgress | null {
    const row = this.ctx.storage.sql.exec<{ v: string }>(`SELECT v FROM runtime_kv WHERE k = ?1 LIMIT 1`, key).toArray()[0];
    return row ? (JSON.parse(row.v) as SourceImportProgress) : null;
  }

  private writeSourceImport(key: string, progress: SourceImportProgress): void {
    this.ctx.storage.sql.exec(
      `INSERT INTO runtime_kv (k, v) VALUES (?1, ?2) ON CONFLICT(k) DO UPDATE SET v = excluded.v`,
      key,
      JSON.stringify(progress),
    );
  }

  /**
   * Appends the source agent's history after `progress.lastSeq`, one single-commit chunk at a time, recording the
   * progress after each. A retry resumes after the last recorded chunk; if this agent's message count no longer
   * matches the recorded one (a chunk committed but its progress was not recorded, or a run added turns), it stops
   * with 409 rather than risk appending a message twice.
   */
  private async appendSourceHistory(
    cfg: AgentConfig,
    sourceId: string,
    key: string,
    progress: SourceImportProgress,
    currentCount: number,
  ): Promise<{ imported: number; messageCount: number }> {
    if (progress.count !== null && progress.count !== currentCount) {
      throw new ApiError(
        409,
        "import_source_conflict",
        `This agent has ${currentCount} messages but the interrupted append from source agent '${sourceId}' recorded ${progress.count}; it cannot be resumed without duplicating messages`,
      );
    }
    const engine = this.ensurePiEngine();
    const sourceStub = getAgentStub(this.env, sourceId);
    const collected: StoredMessage[] = [];
    let sourceCompaction: { id: string; upToSeq: number; summary: string } | null = null;
    let after = 0;
    for (let pageIdx = 0; pageIdx < 200; pageIdx++) {
      const page = await sourceStub.getHistory({ after, limit: 500 });
      if (page.compaction) sourceCompaction = page.compaction;
      if (!page.messages.length) break;
      for (const m of page.messages) {
        collected.push({
          seq: m.seq,
          // Source run rows live in the source AgentDO's `runs` table; clear runId so readers never 404 looking up source runs on this DO.
          runId: null,
          role: m.role,
          content: m.content as StoredMessage["content"],
          tokensEst: m.tokensEst,
          createdAt: m.createdAt,
        });
      }
      if (page.nextAfter <= after || page.messages.length < 500) break;
      after = page.nextAfter;
    }

    let imported = 0;
    let messageCount = currentCount;
    const state: SourceImportProgress = { ...progress, count: currentCount };
    this.writeSourceImport(key, state);
    const remaining = state.lastSeq === null ? collected : collected.filter((m) => m.seq > state.lastSeq!);
    const commit = async (chunk: StoredMessage[], compaction: { id: string; upToSeq: number; summary: string; createdAt: number } | null) => {
      const res = await engine.importV1Messages(cfg, chunk, { append: true, compaction });
      imported += res.imported;
      messageCount = res.messageCount;
      if (chunk.length) state.lastSeq = chunk[chunk.length - 1]!.seq;
      if (compaction) state.compacted = true;
      state.count = res.messageCount;
      this.writeSourceImport(key, state);
    };
    if (collected.length > 0) {
      const upTo = sourceCompaction?.upToSeq;
      const before = upTo === undefined ? remaining : remaining.filter((m) => m.seq <= upTo);
      for (const chunk of importChunks(before)) await commit(chunk, null);
      if (sourceCompaction && !state.compacted) {
        const afterCompaction = remaining.filter((m) => m.seq > sourceCompaction!.upToSeq);
        const lastBefore = collected.filter((m) => m.seq <= sourceCompaction!.upToSeq).at(-1);
        const chunks = importChunks(afterCompaction);
        await commit(chunks[0] ?? [], {
          id: sourceCompaction.id,
          upToSeq: sourceCompaction.upToSeq,
          summary: sourceCompaction.summary,
          createdAt: lastBefore?.createdAt ?? afterCompaction[0]?.createdAt ?? Date.now(),
        });
        for (const chunk of chunks.slice(1)) await commit(chunk, null);
      } else if (sourceCompaction) {
        for (const chunk of importChunks(remaining.filter((m) => m.seq > sourceCompaction!.upToSeq))) await commit(chunk, null);
      }
    }
    this.writeSourceImport(key, { ...state, state: "done" });
    return { imported, messageCount };
  }

  async getOpsRunStats(fromMs: number, untilMs: number): Promise<{
    responses: number;
    endUsers: number;
    lastAt: number | null;
  }> {
    this.ensureSql();
    const row = this.ctx.storage.sql
      .exec<{ responses: number; end_users: number; last_at: number | null }>(
        `SELECT COUNT(*) AS responses,
                COUNT(DISTINCT CASE WHEN actor IS NOT NULL AND actor != '' THEN actor END) AS end_users,
                MAX(started_at) AS last_at
         FROM runs
         WHERE started_at >= ?1
           AND started_at < ?2
           AND (
             status IN ('completed', 'input_required')
             OR (
               status != 'cancelled'
               AND (
                 COALESCE(CAST(json_extract(usage_json, '$.inputTokens') AS INTEGER), 0) > 0
                 OR COALESCE(CAST(json_extract(usage_json, '$.outputTokens') AS INTEGER), 0) > 0
               )
             )
           )`,
        fromMs,
        untilMs,
      )
      .one();
    return {
      responses: Number(row.responses ?? 0),
      endUsers: Number(row.end_users ?? 0),
      lastAt: row.last_at !== null ? Number(row.last_at) : null,
    };
  }

  async getState(defaultModel?: string): Promise<
    AgentConfig & {
      followsDefault?: true;
      status: "running" | "idle";
      activeRunId: string | null;
      messageCount: number;
      lastRun: RunRecord | null;
      /** With the `history` builtin: what its index holds, and the SQLite rows written to build it. */
      historyIndex?: { messages: number; scannedThrough: number; rowsWritten: number };
    }
  > {
    this.ensureSql();
    this.requireConfig();
    await this.sealStoredHeaders();
    const stored = this.requireConfig();
    // Header values opened for the caller (it redacts them for API responses, or writes them back).
    const opened = await this.configForRpc(stored);
    const cfg = { ...stored, tools: opened.tools, mcpServers: opened.mcpServers };
    const latestRunRow = this.ctx.storage.sql
      .exec<{ id: string }>(`SELECT id FROM runs ORDER BY started_at DESC LIMIT 1`)
      .toArray()[0];
    const messageCount = (await this.ensurePiEngine().getMessageCount()) ?? 0;
    const historyIndex = cfg.history?.enabled !== false ? this.ensurePiEngine().historyIndexStats() : undefined;
    return {
      ...(historyIndex ? { historyIndex } : {}),
      id: cfg.id,
      key: cfg.key,
      tenantId: cfg.tenantId,
      engine: "pi",
      // Older Workers use model for image capability checks. New configuration views use the follow flag.
      model: cfg.model === "camelrun/default" ? (await this.ensurePiEngine().resolveDefaultConfig(cfg, defaultModel)).model : cfg.model,
      ...(cfg.model === "camelrun/default" && { followsDefault: true }),
      ...(cfg.thinkingLevel !== undefined ? { thinkingLevel: cfg.thinkingLevel } : {}),
      keyScope: cfg.keyScope ?? null,
      instructions: cfg.instructions,
      language: cfg.language ?? null,
      definition: cfg.definition,
      tools: cfg.tools,
      mcpServers: cfg.mcpServers,
      toolIdentity: cfg.toolIdentity,
      builtins: cfg.builtins,
      approvalRequired: cfg.approvalRequired ?? [],
      ...(cfg.builtinTools ? { builtinTools: cfg.builtinTools } : {}),
      ...(cfg.network ? { network: cfg.network } : {}),
      ...(cfg.webTools ? { webTools: cfg.webTools } : {}),
      // Vault environment variables: names, placeholders and credential ids only (never a secret).
      ...(cfg.egressSecrets?.length ? { egressSecrets: cfg.egressSecrets } : {}),
      skills: cfg.skills ?? [],
      queue: cfg.queue,
      repoId: cfg.repoId,
      lineage: cfg.lineage,
      branch: cfg.branch,
      spendLimitUsd: cfg.spendLimitUsd,
      idleTtlSeconds: cfg.idleTtlSeconds,
      ...(cfg.compactThresholdTokens !== undefined
        ? { compactThresholdTokens: cfg.compactThresholdTokens }
        : {}),
      ...(cfg.compactOnIdle !== undefined ? { compactOnIdle: cfg.compactOnIdle } : {}),
      dreaming: cfg.dreaming,
      history: { enabled: cfg.history?.enabled !== false },
      ...(cfg.browser ? { browser: cfg.browser } : {}),
      ...(cfg.search ? { search: cfg.search } : {}),
      ...(hasWorkspacePolicy(cfg.workspace) ? { workspace: cfg.workspace } : {}),
      ...(cfg.sandbox ? { sandbox: cfg.sandbox } : {}),
      // Absent: the deployment's default (the Worker reports the effective one as `sandbox.instanceType`).
      ...(cfg.instanceType ? { instanceType: cfg.instanceType } : {}),
      ...(cfg.delegateRoster ? { delegateRoster: cfg.delegateRoster } : {}),
      // The channel it answers on (a channel's own agent, or an existing agent a channel answers as, #1388).
      ...(cfg.channel ? { channel: cfg.channel } : {}),
      status: this.activeRunId ? "running" : "idle",
      activeRunId: this.activeRunId,
      messageCount,
      lastRun: latestRunRow ? this.materializeRunRecord(latestRunRow.id) : null,
      createdAt: cfg.createdAt,
      updatedAt: cfg.updatedAt,
    };
  }

  /**
   * Tells the compatibility-API streams on this agent (sockets opened with `?notices=compat`) that the facade changed
   * something only it records (a Managed Agents `session.updated`), so they read the session again now. Sends
   * `{ "type": "notice", "notice": "compat_changed" }`; returns how many sockets got it.
   */
  async notifyCompatWatchers(): Promise<number> {
    let sent = 0;
    for (const ws of this.ctx.getWebSockets(COMPAT_WATCH_TAG)) {
      try {
        ws.send(JSON.stringify({ type: "notice", notice: "compat_changed" }));
        sent++;
      } catch {
        // Closed socket
      }
    }
    return sent;
  }

  /**
   * Makes this object exist before it is configured: the first request to a new name pays for creating the object
   * (about 0.5 s in production), so a Managed Agents session creates its agent's object ahead of time (a spare id) or
   * in parallel with its TenantDO reads. `persist` writes the empty schema, so the object exists for later (a spare,
   * made only after an authenticated session creation); without it nothing is written. A spare holds no config and
   * no alarm.
   */
  async warm(persist = false): Promise<{ configured: boolean }> {
    if (!persist) return { configured: this.sqlReady && this.readConfigOrNull() !== null };
    this.ensureSql();
    return { configured: this.readConfigOrNull() !== null };
  }

  /**
   * `startRun` for a Managed Agents session with a cumulative budget. The run is queued with what the budget leaves
   * after every run of this agent so far, and keeps the budget: when it starts, `runSpendLimit` takes off what the
   * turns ahead of it spent while it waited (#1439).
   */
  async startSessionRun(body: StartRunInput, hints: StartRunHints | undefined, sessionBudgetUsd: number): Promise<RunRecord> {
    this.ensureSql();
    if (!Number.isFinite(sessionBudgetUsd) || sessionBudgetUsd < 0) {
      throw new ApiError(400, "invalid_spend_limit", "The session budget must be a finite non-negative amount");
    }
    const spendLimitUsd = Math.max(0, sessionBudgetUsd - this.lifetimeRunSpendUsd());
    return this.startRun({ ...body, spendLimitUsd }, hints, sessionBudgetUsd);
  }

  /**
   * Answers the pending input of tool call `toolCallId` in one call (the Managed Agents facade's custom tool results and
   * tool confirmations). `expect` says which kind the caller has; a mismatch answers nothing and says why. `refused`
   * is the caller's own validation failure (an oversized result, a bad confirmation), reported in the order the facade
   * checked it when these were separate calls: after "not waiting", and for a result after "not a custom tool".
   */
  async respondToToolCall(
    toolCallId: string,
    expect: "client_result" | "approval",
    body: { approved?: boolean; answer?: unknown; wait?: boolean; message?: string } | null,
  ): Promise<{ ok: true; run: RunRecord } | { ok: false; reason: "not_waiting" | "not_client" | "no_confirmation" | "refused" }> {
    this.ensureSql();
    const pending = (await this.getRunsWithPendingInputs()).flatMap((r) => r.inputs ?? []);
    const input = pending.find((i) => i.toolCallId === toolCallId && i.status === "pending");
    if (!input) return { ok: false, reason: "not_waiting" };
    const isClient = (input.prompt as { clientTool?: unknown } | undefined)?.clientTool === true;
    if (expect === "client_result" && !isClient) return { ok: false, reason: "not_client" };
    if (!body) return { ok: false, reason: "refused" };
    if (expect === "approval" && (isClient || input.kind !== "approval")) return { ok: false, reason: "no_confirmation" };
    return { ok: true, run: await this.respondToInput(input.id, body, true) };
  }

  async startRun(body: StartRunInput, hints?: StartRunHints, sessionBudgetUsd?: number): Promise<RunRecord> {
    this.ensureSql();
    if (typeof body.prompt !== "string") {
      throw new ApiError(400, "invalid_request", "`prompt` must be a string");
    }
    // A new request lifts the crash-loop seal (queue drains do not): it is the caller's retry.
    this.ensurePiEngine().harness.clearCrashLoop();
    if (body.browserCredentials !== undefined && body.browserCredentials !== null) {
      // Per-run browser tokens: validated, sealed in this object for the run, removed when it ends (browser-session/).
      if (body.whileRunning === "steer") {
        throw new ApiError(400, "invalid_request", "`browserCredentials` belong to a run of their own; they cannot be passed with whileRunning: \"steer\"");
      }
      const creds = parseRunBrowserCredentials(body.browserCredentials, browserLoopbackAllowed(this.env as Env & { BROWSER_ALLOW_LOOPBACK?: string }));
      const runId = hints?.runId ?? randomId("run", 8);
      hints = { ...(hints ?? {}), runId };
      await this.ensurePiEngine().browserSessions().putRunCredentials(runId, creds);
      body = { ...body, browserCredentials: undefined };
    }
    return this.enqueueOrRunPi(body, hints, sessionBudgetUsd);
  }

  // ---- Delegation: a child run tells the parked parent task when it settles ----

  /**
   * `startRun` for a parent agent that parks its tool call on the run. The run always starts without waiting; when it
   * settles (or needs input) this object delivers `ChildRunSettled` to the parent task through the durable outbox in
   * `pi/parent-notify-outbox.ts`. Only callable by a Worker holding the object's stub, never from the HTTP API.
   */
  async startDelegatedRun(
    body: StartRunInput,
    parent: { agentId: string; taskId: number; tenantId: string },
  ): Promise<RunRecord> {
    this.ensureSql();
    const cfg = this.requireConfig();
    if (parent.tenantId !== cfg.tenantId) {
      throw new ApiError(403, "cross_tenant_delegation", "A parent agent may only delegate within its own tenant");
    }
    const rec = await this.startRun({ ...body, wait: false });
    if (!isParentWaitSettled(rec.status)) this.watchRunForParent(rec.id, parent, cfg.tenantId);
    return rec;
  }

  /** Register `parent` for a run this agent already has (`wait_agent`): returns the run's current record. */
  async watchChildRun(
    runId: string,
    parent: { agentId: string; taskId: number; tenantId: string },
  ): Promise<RunRecord> {
    this.ensureSql();
    const cfg = this.requireConfig();
    if (parent.tenantId !== cfg.tenantId) {
      throw new ApiError(403, "cross_tenant_delegation", "A parent agent may only watch runs within its own tenant");
    }
    const rec = this.materializeRunRecord(runId);
    // A run that already settled is answered by this return value; nothing will signal the parent.
    if (!isParentWaitSettled(rec.status)) this.watchRunForParent(rec.id, parent, cfg.tenantId);
    return rec;
  }

  private watchRunForParent(
    runId: string,
    parent: { agentId: string; taskId: number },
    tenantId: string,
  ): void {
    this.mayHaveParentNotifications = true;
    enqueueParentNotification(this.ctx.storage.sql, {
      runId,
      parentTaskId: parent.taskId,
      parentAgentId: parent.agentId,
      tenantId,
    });
    // The run may already be settled: deliver now, and keep an alarm for the retry.
    this.ctx.waitUntil(this.drainParentNotifications());
    this.ctx.waitUntil(this.scheduleNextAlarm());
  }

  private parentNotifyDrain: Promise<void> | null = null;
  /**
   * Whether `parked_waits` / `parent_notifications` may hold a row. False once a probe found them empty and set
   * true by every write, so an agent that never delegated costs no SQL read per alarm decision (an empty-table
   * probe still counts as a row read on Cloudflare's meter).
   */
  private mayHaveParkedWaits = true;
  private mayHaveParentNotifications = true;

  private parkedWaitsExist(): boolean {
    if (!this.mayHaveParkedWaits) return false;
    const found = this.ctx.storage.sql.exec(`SELECT 1 FROM parked_waits LIMIT 1`).toArray().length > 0;
    this.mayHaveParkedWaits = found;
    return found;
  }

  private parentNotificationsExist(): boolean {
    if (!this.mayHaveParentNotifications) return false;
    const found = hasParentNotifications(this.ctx.storage.sql);
    this.mayHaveParentNotifications = found;
    return found;
  }

  private drainParentNotifications(now = Date.now()): Promise<void> {
    if (this.destroying || !this.sqlReady) return Promise.resolve();
    if (this.parentNotifyDrain) return this.parentNotifyDrain;
    if (!this.parentNotificationsExist()) return Promise.resolve();
    const generation = this.storageGeneration;
    const stopping = () => this.destroying || this.storageGeneration !== generation;
    const work = deliverDueParentNotifications(
      this.ctx.storage.sql,
      now,
      (row) => this.deliverParentNotification(row),
      stopping,
    )
      .catch((error) => {
        console.warn("Parent notification drain failed", error instanceof Error ? error.message : String(error));
      })
      .finally(() => {
        this.parentNotifyDrain = null;
        if (!stopping()) void this.scheduleNextAlarm();
      });
    this.parentNotifyDrain = work;
    return work;
  }

  private async deliverParentNotification(row: ParentNotification): Promise<ParentDeliveryOutcome> {
    const cfg = this.requireConfig();
    return getAgentStub(this.env, row.parentAgentId).deliverChildRunSettled({
      tenantId: row.tenantId,
      parentTaskId: row.parentTaskId,
      runId: row.runId,
      childAgentId: cfg.id,
      status: row.status,
    });
  }

  /**
   * The child agents this agent delegated to (its `children` table), oldest first: what the OpenAI facade shows as a
   * session's subagents. `result` is the last run record (or handle) the delegate tools recorded for the child.
   */
  async listChildAgents(limit = 1000): Promise<Array<{
    id: string;
    childAgentId: string;
    childAgentKey: string;
    parentRunId: string | null;
    status: string;
    result: unknown;
  }>> {
    this.ensureSql();
    return this.ctx.storage.sql
      .exec<{ id: string; child_agent_id: string; child_agent_key: string; parent_run_id: string | null; status: string; result_json: string | null }>(
        "SELECT id, child_agent_id, child_agent_key, parent_run_id, status, result_json FROM children ORDER BY rowid LIMIT ?1",
        Math.max(1, Math.min(1000, Math.floor(limit))),
      )
      .toArray()
      .map((r) => ({
        id: r.id,
        childAgentId: r.child_agent_id,
        childAgentKey: r.child_agent_key,
        parentRunId: r.parent_run_id,
        status: r.status,
        result: r.result_json ? (JSON.parse(r.result_json) as unknown) : null,
      }));
  }

  /**
   * Parent side of the outbox: a child run settled, so signal the parked tool call that waits for it.
   *
   * Nothing in pi authenticates a signal, so this does: the message must name this agent's own tenant and a child this
   * agent created (its `children` table, written before the child run starts). A child of another tenant, or an
   * agent that was never delegated to, is `rejected`. Idempotent: pi answers `duplicate` to a second delivery.
   */
  async deliverChildRunSettled(msg: {
    tenantId: string;
    parentTaskId: number;
    runId: string;
    childAgentId: string;
    status: string;
  }): Promise<ParentDeliveryOutcome> {
    this.ensureSql();
    const cfg = this.readConfigOrNull();
    if (!cfg || this.destroying) return "not_found";
    if (msg.tenantId !== cfg.tenantId) return "rejected";
    const owned = this.ctx.storage.sql
      .exec(`SELECT 1 FROM children WHERE child_agent_id = ?1 LIMIT 1`, msg.childAgentId)
      .toArray();
    if (owned.length === 0) return "rejected";
    if (!Number.isInteger(msg.parentTaskId) || msg.parentTaskId < 0) return "rejected";
    const result = await this.ensurePiEngine().deliverSignal(msg.parentTaskId, ChildRunSettled, msg.runId, {
      runId: msg.runId,
      childAgentId: msg.childAgentId,
      status: msg.status,
      at: Date.now(),
    });
    const sessionId = cmaSessionIdOfKey(cfg.key);
    if (sessionId && result === "delivered" && isParentWaitSettled(msg.status)) {
      // A coordinator told its child's run settled: the child thread is idle (Managed Agents `session.thread_idled`).
      const handle = this.ctx.storage.sql
        .exec<{ id: string }>(`SELECT id FROM children WHERE child_agent_id = ?1 ORDER BY rowid DESC LIMIT 1`, msg.childAgentId)
        .toArray()[0]?.id;
      if (handle) {
        this.ctx.waitUntil(emitCmaWebhooks(this.env, cfg.tenantId, [
          { type: "session.thread_idled", id: sessionId, extra: { session_thread_id: cmaThreadIdOfHandle(handle) } },
        ]));
      }
    }
    return result === "invalid" ? "rejected" : result;
  }

  async appendPassiveNote(text: string, meta?: Record<string, unknown>): Promise<{ ok: true }> {
    this.ensureSql();
    this.requireConfig();
    await this.ensurePiEngine().appendPassiveNote(text, meta);
    return { ok: true };
  }

  async getRun(runId: string, byIdempotencyKey = false): Promise<RunRecord> {
    this.ensureSql();
    if (byIdempotencyKey) {
      const row = this.ctx.storage.sql
        .exec<{ id: string }>("SELECT id FROM runs WHERE idempotency_key = ?1", runId)
        .toArray()[0];
      if (!row) throw new ApiError(404, "run_not_found", "No run for that idempotency key");
      return this.materializeRunRecord(row.id);
    }
    return this.materializeRunRecord(runId);
  }

  async getRunState(): Promise<{ cursor: number; activeRunId: string | null; runs: RunRecord[] }> {
    this.ensureSql();
    const sql = this.ctx.storage.sql;
    const open = sql
      .exec<{ id: string }>(
        "SELECT id FROM runs WHERE status IN ('queued', 'running', 'input_required') ORDER BY started_at, rowid",
      )
      .toArray();
    const recent = sql
      .exec<{ id: string }>(
        `SELECT id FROM runs WHERE status IN ('completed', 'failed', 'cancelled')
         ORDER BY started_at DESC, rowid DESC LIMIT 64`,
      )
      .toArray();
    const sqlCursor = sql.exec<{ seq: number }>("SELECT coalesce(max(seq), 0) AS seq FROM events").one().seq;
    const ephemeralCursor = this.ephemeralEvents.length > 0 ? this.ephemeralEvents[this.ephemeralEvents.length - 1]!.seq : 0;
    const cursor = Math.max(sqlCursor, ephemeralCursor);
    return {
      cursor,
      activeRunId: this.activeRunId,
      runs: [...recent.reverse(), ...open].map(({ id }) => this.materializeRunRecord(id)),
    };
  }

  /**
   * The workspace commit each run ended at (`recordRunRepoCommit`, written before the run's terminal status), for the
   * runs that have one. Compatibility layers snapshot a turn's files at it (OpenAI artifacts).
   */
  async getRunRepoCommits(runIds: string[]): Promise<Record<string, string>> {
    this.ensureSql();
    if (runIds.length === 0) return {};
    const out: Record<string, string> = {};
    const rows = this.ctx.storage.sql
      .exec<{ run_id: string; repo_commit: string }>(
        `SELECT run_id, repo_commit FROM pi_entry_meta
         WHERE run_id IN (SELECT value FROM json_each(?1)) AND repo_commit IS NOT NULL
         ORDER BY entry_id DESC`,
        JSON.stringify(runIds.slice(0, 500)),
      )
      .toArray();
    for (const r of rows) if (!(r.run_id in out)) out[r.run_id] = r.repo_commit;
    return out;
  }

  async getRunsWithPendingInputs(): Promise<RunRecord[]> {
    this.ensureSql();
    const rows = this.ctx.storage.sql
      .exec<{ run_id: string }>(
        "SELECT DISTINCT run_id FROM inputs WHERE status = 'pending' AND expires_at > ?1",
        Date.now(),
      )
      .toArray();
    return rows.map((row) => this.materializeRunRecord(row.run_id));
  }

  async abortRuns(body?: { keepQueued?: boolean; supersedeInputs?: boolean }): Promise<{
    aborted: true;
    cancelledRunIds: string[];
  }> {
    this.ensureSql();
    const res = await this.ensurePiEngine().abortRuns(body);
    // A cancelled turn's admission hint goes too; its lease release is an alarm job (SLOT_RELEASE_JOB_FN).
    for (const runId of res.cancelledRunIds) this.preRunHints.delete(runId);
    this.ctx.waitUntil(this.drainParentNotifications());
    for (const runId of res.cancelledRunIds) {
      const followers = this.followerIdsFor(runId);
      if (followers.length > 0) {
        this.finalizeFollowers(this.materializeRunRecord(runId), followers);
        for (const fid of followers) this.notifyRunWaiters(fid);
      }
    }
    if (body?.keepQueued && !this.destroying) {
      this.ctx.waitUntil(this.drainRunQueue());
      void this.scheduleNextAlarm();
    }
    return res;
  }

  async getEvents(opts?: {
    after?: number | "latest";
    runId?: string | null;
  }): Promise<{ events: AgentEventRecord[]; nextAfter: number }> {
    this.ensureSql();
    this.ensureWatchingActiveRun();
    if (opts?.after === "latest") {
      const row = opts.runId
        ? this.ctx.storage.sql
            .exec<{ seq: number | null }>("SELECT MAX(seq) AS seq FROM events WHERE run_id = ?1", opts.runId)
            .one()
        : this.ctx.storage.sql.exec<{ seq: number | null }>("SELECT MAX(seq) AS seq FROM events").one();
      let ephemeralMax = 0;
      for (let i = this.ephemeralEvents.length - 1; i >= 0; i--) {
        const ev = this.ephemeralEvents[i]!;
        if (!opts.runId || ev.runId === opts.runId) {
          ephemeralMax = ev.seq;
          break;
        }
      }
      return { events: [], nextAfter: Math.max(row.seq ?? 0, ephemeralMax) };
    }
    const after = Math.max(0, Number(opts?.after ?? 0));
    const events = this.fetchStoredEvents(after, opts?.runId ?? null);
    const nextAfter = events.length > 0 ? events[events.length - 1]!.seq : after;
    return { events, nextAfter };
  }

  private ensureWatchingActiveRun(): void {
    if (this.piEngine?.harness.isOpen()) {
      this.piEngine.ensureWatchingActiveRun();
      return;
    }
    const running = this.ctx.storage.sql.exec(
      `SELECT 1 FROM runs WHERE status = 'running' AND batched_into IS NULL LIMIT 1`,
    ).toArray();
    if (running.length > 0) {
      const engine = this.ensurePiEngine();
      this.ctx.waitUntil(engine.ensureStarted().then(() => engine.ensureWatchingActiveRun()));
    }
  }

  async getHistory(opts?: { after?: number; before?: number; limit?: number; usage?: boolean }): Promise<{
    messages: Array<{
      seq: number;
      runId: string | null;
      role: StoredMessage["role"];
      content: Record<string, unknown>;
      tokensEst: number;
      createdAt: number;
    }>;
    compaction: { id: string; upToSeq: number; summary: string } | null;
    nextAfter: number;
    nextBefore?: number | null;
  }> {
    this.ensureSql();
    const piHistory = await this.ensurePiEngine().getHistory(opts);
    if (piHistory !== null) return piHistory;
    const after = Math.max(0, Number(opts?.after ?? 0));
    return {
      messages: [],
      compaction: null,
      nextAfter: after,
      ...(opts?.before !== undefined ? { nextBefore: null } : {}),
    };
  }

  /**
   * Operator triage (`ops-transcripts.ts`): run counts by status and the newest runs' outcomes, without prompts,
   * answers or tool output. Read-only; the caller has already scoped the agent to its tenant.
   */
  async getOpsRunsOverview(limit = 20): Promise<{
    tenantId: string;
    counts: Record<string, number>;
    recent: Array<{
      id: string;
      status: string;
      startedAt: number;
      endedAt: number | null;
      batchedInto: string | null;
      error: { code: string; providerError?: string } | null;
      toolCalls: number;
      toolErrors: number;
      filesChanged: number;
      costUsd: number;
    }>;
  }> {
    this.ensureSql();
    const cfg = this.requireConfig();
    const sql = this.ctx.storage.sql;
    const counts: Record<string, number> = {};
    for (const row of sql.exec<{ status: string; n: number }>("SELECT status, COUNT(*) AS n FROM runs GROUP BY status")) {
      counts[row.status] = Number(row.n);
    }
    const ids = sql
      .exec<{ id: string }>("SELECT id FROM runs ORDER BY started_at DESC, rowid DESC LIMIT ?1", Math.max(1, Math.min(100, Math.floor(limit))))
      .toArray();
    const recent = ids.map(({ id }) => {
      const run = this.materializeRunRecord(id);
      return {
        id: run.id,
        status: run.status,
        startedAt: run.startedAt,
        endedAt: run.endedAt ?? null,
        batchedInto: run.batchedInto,
        error: run.error ? { code: run.error.code, ...(run.error.providerError ? { providerError: run.error.providerError } : {}) } : null,
        toolCalls: run.toolCalls.length,
        toolErrors: run.toolCalls.filter((call) => !call.ok).length,
        filesChanged: run.filesChanged.length,
        costUsd: run.usage.costUsd,
      };
    });
    return { tenantId: cfg.tenantId, counts, recent };
  }

  /**
   * Customer health (`customer-health.ts`): this agent's runs since `since` as counts only, from the stored run rows.
   * Status counts, failed runs by error code, tool calls and failed tool calls per tool name (a shell command's
   * nonzero exit is a failed call), runs whose last tool call failed, cost, active UTC days, and the agent's first and
   * newest runs as status and error code. No prompts, answers, arguments or tool output. Followers (`batched_into`)
   * mirror another run and are not counted.
   */
  async getOpsHealthStats(opts: { since: number; sequence?: number }): Promise<{
    tenantId: string;
    byStatus: Record<string, number>;
    failedByCode: Record<string, number>;
    tools: Record<string, { calls: number; failed: number }>;
    endedAfterToolFailure: { runs: number; failed: number };
    costUsd: number;
    activeDays: string[];
    /** Runs started per UTC day in the window. */
    runsByDay: Record<string, number>;
    /** Runs, failed runs and cost per model in the window (the model billed, else the agent's, default resolved). */
    models: Record<string, { runs: number; failed: number; costUsd: number }>;
    /** Any run of this agent ever completed. */
    everCompleted: boolean;
    firstRunAt: number | null;
    lastRunAt: number | null;
    first: OpsHealthRun[];
    recent: OpsHealthRun[];
  }> {
    this.ensureSql();
    const cfg = this.requireConfig();
    const sql = this.ctx.storage.sql;
    const since = Math.max(0, Math.floor(opts.since));
    const take = Math.max(1, Math.min(50, Math.floor(opts.sequence ?? 10)));
    const byStatus: Record<string, number> = {};
    for (const row of sql.exec<{ status: string; n: number }>(
      "SELECT status, COUNT(*) AS n FROM runs WHERE batched_into IS NULL AND started_at >= ?1 GROUP BY status", since,
    )) byStatus[row.status] = Number(row.n);
    const failedByCode: Record<string, number> = {};
    for (const row of sql.exec<{ code: string | null; n: number }>(
      `SELECT json_extract(error_json, '$.code') AS code, COUNT(*) AS n FROM runs
       WHERE batched_into IS NULL AND started_at >= ?1 AND status = 'failed' GROUP BY code`, since,
    )) failedByCode[row.code || "unknown"] = (failedByCode[row.code || "unknown"] ?? 0) + Number(row.n);
    const tools: Record<string, { calls: number; failed: number }> = {};
    for (const row of sql.exec<{ name: string | null; calls: number; failed: number }>(
      `SELECT json_extract(tc.value, '$.name') AS name, COUNT(*) AS calls,
              SUM(CASE WHEN json_extract(tc.value, '$.ok') THEN 0 ELSE 1 END) AS failed
       FROM runs, json_each(runs.tool_calls_json) AS tc
       WHERE runs.batched_into IS NULL AND runs.started_at >= ?1 GROUP BY name`, since,
    )) {
      const name = row.name || "unknown";
      const entry = tools[name] ?? { calls: 0, failed: 0 };
      entry.calls += Number(row.calls);
      entry.failed += Number(row.failed);
      tools[name] = entry;
    }
    const after = sql.exec<{ runs: number; failed: number }>(
      `SELECT COUNT(*) AS runs, COALESCE(SUM(CASE WHEN status = 'failed' THEN 1 ELSE 0 END), 0) AS failed FROM runs
       WHERE batched_into IS NULL AND started_at >= ?1 AND status IN ('completed', 'failed', 'cancelled')
         AND json_array_length(tool_calls_json) > 0 AND NOT json_extract(tool_calls_json, '$[#-1].ok')`, since,
    ).one();
    const totals = sql.exec<{ cost: number | null; first_at: number | null; last_at: number | null }>(
      `SELECT SUM(COALESCE(json_extract(usage_json, '$.costUsd'), 0)) AS cost, MIN(started_at) AS first_at,
              MAX(COALESCE(ended_at, started_at)) AS last_at
       FROM runs WHERE batched_into IS NULL AND started_at >= ?1`, since,
    ).one();
    const firstEver = sql.exec<{ first_at: number | null }>("SELECT MIN(started_at) AS first_at FROM runs WHERE batched_into IS NULL").one();
    const activeDays = sql.exec<{ day: string }>(
      `SELECT DISTINCT strftime('%Y-%m-%d', started_at / 1000, 'unixepoch') AS day FROM runs
       WHERE batched_into IS NULL AND started_at >= ?1 ORDER BY day LIMIT 400`, since,
    ).toArray().map((row) => row.day);
    const runsByDay: Record<string, number> = {};
    for (const row of sql.exec<{ day: string; n: number }>(
      `SELECT strftime('%Y-%m-%d', started_at / 1000, 'unixepoch') AS day, COUNT(*) AS n FROM runs
       WHERE batched_into IS NULL AND started_at >= ?1 GROUP BY day ORDER BY day LIMIT 400`, since,
    )) runsByDay[row.day] = Number(row.n);
    const models: Record<string, { runs: number; failed: number; costUsd: number }> = {};
    const agentModel = !requestsDefaultModel(cfg.model) ? cfg.model : null;
    for (const row of sql.exec<{ model: string | null; runs: number; failed: number; cost: number | null }>(
      `SELECT billing_model AS model, COUNT(*) AS runs, SUM(CASE WHEN status = 'failed' THEN 1 ELSE 0 END) AS failed,
              SUM(COALESCE(json_extract(usage_json, '$.costUsd'), 0)) AS cost
       FROM runs WHERE batched_into IS NULL AND started_at >= ?1 GROUP BY billing_model`, since,
    )) {
      const known = !requestsDefaultModel(row.model) ? row.model! : agentModel;
      const name = known ? concreteModelId(known, this.env) : "camelrun/default";
      const entry = models[name] ?? { runs: 0, failed: 0, costUsd: 0 };
      entry.runs += Number(row.runs);
      entry.failed += Number(row.failed ?? 0);
      entry.costUsd += Number(row.cost ?? 0);
      models[name] = entry;
    }
    const everCompleted = sql.exec<{ n: number }>(
      "SELECT COUNT(*) AS n FROM (SELECT 1 FROM runs WHERE batched_into IS NULL AND status = 'completed' LIMIT 1)",
    ).one().n > 0;
    const sequence = (order: "ASC" | "DESC", from: number) => sql.exec<{ id: string; started_at: number; status: string; code: string | null; last_tool_failed: number }>(
      `SELECT id, started_at, status, json_extract(error_json, '$.code') AS code,
              CASE WHEN json_array_length(tool_calls_json) > 0 AND NOT json_extract(tool_calls_json, '$[#-1].ok') THEN 1 ELSE 0 END AS last_tool_failed
       FROM runs WHERE batched_into IS NULL AND started_at >= ?1 ORDER BY started_at ${order}, rowid ${order} LIMIT ?2`, from, take,
    ).toArray().map((row) => ({
      id: row.id, startedAt: Number(row.started_at), status: row.status, errorCode: row.code ?? null, lastToolFailed: Number(row.last_tool_failed) === 1,
    }));
    return {
      tenantId: cfg.tenantId,
      byStatus,
      failedByCode,
      tools,
      endedAfterToolFailure: { runs: Number(after.runs), failed: Number(after.failed) },
      costUsd: Number(totals.cost ?? 0),
      activeDays,
      runsByDay,
      models,
      everCompleted,
      firstRunAt: firstEver.first_at === null ? null : Number(firstEver.first_at),
      lastRunAt: totals.last_at === null ? null : Number(totals.last_at),
      first: sequence("ASC", 0),
      recent: sequence("DESC", since).reverse(),
    };
  }

  /**
   * Operator transcript read (`ops-transcripts.ts`, which redacts and audits): one page of history, or of one run's
   * messages. A run's page scans forward from the run's first entry (or `after`) and stops at `limit` messages, at
   * the next run's first message, at the end of history or after scanning a bounded number of entries; `nextAfter`
   * continues it and `done` says nothing of the run is left.
   */
  async getOpsTranscriptPage(opts: { runId?: string | null; after?: number; limit?: number }): Promise<{
    tenantId: string;
    run: RunRecord | null;
    messages: Awaited<ReturnType<AgentDO["getHistory"]>>["messages"];
    nextAfter: number;
    done: boolean;
  }> {
    this.ensureSql();
    const cfg = this.requireConfig();
    const limit = Math.max(1, Math.min(200, Math.floor(opts.limit ?? 50)));
    const after = Math.max(0, Math.floor(opts.after ?? 0));
    if (!opts.runId) {
      const page = await this.getHistory({ after, limit });
      return { tenantId: cfg.tenantId, run: null, messages: page.messages, nextAfter: page.nextAfter, done: page.messages.length < limit };
    }
    const run = this.materializeRunRecord(opts.runId);
    const baseline = this.ctx.storage.sql
      .exec<{ baseline_entry_id: number | null }>("SELECT baseline_entry_id FROM runs WHERE id = ?1", run.id)
      .toArray()[0]?.baseline_entry_id;
    let cursor = Math.max(after, baseline ?? 0);
    const terminal = run.status === "completed" || run.status === "failed" || run.status === "cancelled";
    const messages: Awaited<ReturnType<AgentDO["getHistory"]>>["messages"] = [];
    const chunk = 200;
    for (let scanned = 0; scanned < 2000; scanned += chunk) {
      const page = await this.getHistory({ after: cursor, limit: chunk });
      for (const message of page.messages) {
        if (message.runId === run.id) {
          messages.push(message);
          cursor = message.seq;
          if (messages.length >= limit) return { tenantId: cfg.tenantId, run, messages, nextAfter: cursor, done: false };
          continue;
        }
        // A finished run's messages are contiguous: the next run's prompt ends it.
        if (terminal && messages.length > 0 && message.role === "user" && message.runId) {
          return { tenantId: cfg.tenantId, run, messages, nextAfter: cursor, done: true };
        }
        cursor = message.seq;
      }
      if (page.messages.length < chunk) return { tenantId: cfg.tenantId, run, messages, nextAfter: cursor, done: terminal };
    }
    return { tenantId: cfg.tenantId, run, messages, nextAfter: cursor, done: false };
  }

  async compactHistory(body?: {
    summary?: string;
    keepLast?: number;
  }): Promise<{ summary: string; upToSeq: number; compactedCount: number }> {
    if (this.destroying) {
      throw new ApiError(409, "agent_deleting", "Agent deletion is in progress");
    }
    this.ensureSql();
    return this.trackAuxiliaryWork(() => this.ensurePiEngine().compactHistory(body));
  }

  async resetContext(body?: {
    summary?: string;
    keepLast?: number;
  }): Promise<{ ok: true; upToSeq: number; summary: string }> {
    this.ensureSql();
    return this.ensurePiEngine().resetContext(body);
  }

  async forkAgent(body?: {
    key?: string;
    atSeq?: number;
    atCommit?: string;
    forkRepo?: boolean;
    instructions?: string;
    toolIdentity?: AgentConfig["toolIdentity"];
  }): Promise<{
    id: string;
    key: string;
    agentToken: string;
    repoId: string | null;
    lineage: string | null;
    branch: string;
    commit: string;
    forkedFrom: { agentId: string; atSeq: number; atCommit?: string };
  }> {
    this.assertNotDeleting();
    this.ensureSql();
    const sourceCfg = this.requireConfig();
    const tenantStub = getTenantStub(this.env, sourceCfg.tenantId);

    const activeRow = this.ctx.storage.sql
      .exec<{ id: string }>(
        "SELECT id FROM runs WHERE status IN ('running', 'input_required') ORDER BY started_at DESC LIMIT 1",
      )
      .toArray()[0];
    const activeRunId = this.activeRunId ?? activeRow?.id ?? null;

    const forkPlan = await this.ensurePiEngine().planFork(body?.atSeq, activeRunId);
    const { targetSeq, repoCommit } = forkPlan;

    const explicitAtCommit = body?.atCommit?.trim() || undefined;
    const resolvedAtCommit =
      explicitAtCommit ?? (body?.atSeq !== undefined ? (repoCommit ?? undefined) : undefined);

    const newKey =
      body?.key?.trim() || `${sourceCfg.key}-fork-${randomId("f", 3).slice(2)}`;
    const existingWithKey = await tenantStub.resolveAgent(newKey);
    if (existingWithKey) {
      throw new ApiError(409, "conflict", `Agent with key '${newKey}' already exists`);
    }

    const followsDefault = requestsDefaultModel(sourceCfg.model);
    const model = followsDefault ? (await this.ensurePiEngine().resolveDefaultConfig(sourceCfg)).model : sourceCfg.model;
    let forkedRepoId: string | null = null;
    let forkedLineage: string | null = null;
    let forkedBranch = sourceCfg.branch || "refs/heads/main";
    let forkedCommit = "";

    const shouldForkRepo = body?.forkRepo !== false;
    const sourceLineage = shouldForkRepo
      ? (sourceCfg.lineage ??
        (sourceCfg.repoId ? (await tenantStub.getRepo(sourceCfg.repoId)).lineage : null))
      : null;

    if (sourceLineage) {
      const cfs = new CamelFsClient(this.env, sourceCfg.tenantId);
      const forkedLin = await cfs.forkLineage(sourceLineage, {
        sourceRef: sourceCfg.branch,
        ...(resolvedAtCommit ? { atCommit: resolvedAtCommit } : {}),
      });
      const repoRec = await tenantStub.createRepo({
        name: `${newKey}-repo`,
        existingLineage: forkedLin.lineage,
        defaultRef: forkedLin.ref,
        commit: forkedLin.commit,
      });
      forkedRepoId = repoRec.repoId;
      forkedLineage = repoRec.lineage;
      forkedBranch = repoRec.defaultRef;
      forkedCommit = repoRec.commit;
    }

    const newAgentId = randomId("agt", 8);
    const { token: agentToken, tokenHash } = await mintAgentToken(
      sourceCfg.tenantId,
      newAgentId,
    );
    const sealedToken = await sealSecret(agentToken, vaultSecret(this.env));
    const now = Date.now();

    await tenantStub.upsertAgentIndex({
      id: newAgentId,
      key: newKey,
      tokenHash,
      sealedToken,
      model: sourceCfg.model,
      keyScope: sourceCfg.keyScope,
      repoId: forkedRepoId,
      branch: forkedBranch,
      definitionSlug: sourceCfg.definition ?? null,
    });

    // Header values travel opened (the child may still run code from before sealing) and the child seals its own.
    const forkedConfig: AgentConfig = {
      ...(await this.configForRpc(sourceCfg)),
      model,
      id: newAgentId,
      key: newKey,
      engine: "pi",
      language: sourceCfg.language ?? null,
      ...(body?.instructions !== undefined ? { instructions: body.instructions } : {}),
      ...(body?.toolIdentity !== undefined ? { toolIdentity: body.toolIdentity } : {}),
      repoId: forkedRepoId,
      lineage: forkedLineage,
      branch: forkedBranch,
      createdAt: now,
      updatedAt: now,
    };

    // The history streams into the forked DO one bounded page per RPC; the whole conversation is
    // never in this DO's memory or in one RPC payload.
    const forkedStub = getAgentStub(this.env, newAgentId);
    try {
      let pending: ForkPage | null = null;
      let first = true;
      for await (const page of this.ensurePiEngine().exportForkPages(forkPlan)) {
        if (pending) {
          await forkedStub.seedFork({ config: forkedConfig, followsDefault, piEntries: pending.entries, entryMeta: pending.entryMeta, page: { first, last: false } });
          first = false;
        }
        pending = page;
      }
      const seeded = await forkedStub.seedFork({
        config: forkedConfig,
        followsDefault,
        piEntries: pending?.entries ?? [],
        entryMeta: pending?.entryMeta ?? [],
        page: { first, last: true },
      });
      if (followsDefault && !seeded.followsDefault) {
        await correctDefaultModelSnapshot(tenantStub, forkedConfig);
      }
    } catch (error) {
      // A half-seeded child must not be served: it carries `fork_seeding` until its last page
      // commits, and is removed here (best effort, each step independent).
      await startAgentDeletion(this.env, { tenantId: sourceCfg.tenantId, agentId: newAgentId }).catch(() => {});
      await tenantStub.deleteAgentIndex(newAgentId).catch(() => {});
      if (forkedRepoId) await tenantStub.deleteRepo(forkedRepoId).catch(() => {});
      throw error;
    }

    return {
      id: newAgentId,
      key: newKey,
      agentToken,
      repoId: forkedRepoId,
      lineage: forkedLineage,
      branch: forkedBranch,
      commit: forkedCommit,
      forkedFrom: {
        agentId: sourceCfg.id,
        atSeq: targetSeq,
        ...(resolvedAtCommit ? { atCommit: resolvedAtCommit } : {}),
      },
    };
  }

  async respondToInput(
    inputId: string,
    body?: { approved?: boolean; answer?: unknown; wait?: boolean; actor?: string; message?: string },
    trustedResponder = false,
  ): Promise<RunRecord> {
    if (this.destroying) {
      throw new ApiError(409, "agent_deleting", "Agent deletion is in progress");
    }
    this.ensureSql();
    const rows = this.ctx.storage.sql
      .exec<{
        id: string;
        run_id: string;
        tool_call_id: string;
        kind: "approval" | "question";
        status: string;
        prompt_json: string | null;
        pending_turn_json: string | null;
        expires_at: number;
      }>(
        `SELECT id, run_id, tool_call_id, kind, status, prompt_json, pending_turn_json, expires_at FROM inputs WHERE id = ?1 LIMIT 1`,
        inputId,
      )
      .toArray();

    const inp = rows[0];
    if (!inp) {
      throw new ApiError(404, "input_not_found", `Input '${inputId}' not found`);
    }
    const actor = this.runActor(inp.run_id);
    if (actor && (!trustedResponder || body?.actor !== actor)) {
      throw new ApiError(403, "input_actor_mismatch", "Only the run's actor can respond to its inputs");
    }
    if (inp.status !== "pending") {
      throw new ApiError(
        409,
        "input_already_resolved",
        `Input '${inputId}' is already ${inp.status}`,
      );
    }
    if (inp.expires_at <= Date.now()) {
      this.expirePendingInputRow(inp);
      throw new ApiError(410, "input_expired", `Input '${inputId}' has expired`);
    }

    const work = this.ensurePiEngine().respondToInput(inp, body, trustedResponder);
    this.inputResumeWork = work;
    try {
      return await work;
    } finally {
      if (this.inputResumeWork === work) {
        this.inputResumeWork = null;
      }
    }
  }

  async listSchedules(): Promise<{ schedules: ScheduleRecord[] }> {
    this.ensureSql();
    const rows = this.ctx.storage.sql
      .exec<{
        id: string;
        interval_seconds: number | null;
        cron_expr: string | null;
        time_zone: string | null;
        prompt: string;
        next_due_at: number;
        enabled: number;
      }>(`SELECT * FROM schedules ORDER BY next_due_at ASC`)
      .toArray();
    const schedules: ScheduleRecord[] = rows.map((r) => ({
      id: r.id,
      intervalSeconds: r.interval_seconds,
      cronExpr: r.cron_expr,
      ...(r.time_zone ? { timeZone: r.time_zone } : {}),
      prompt: r.prompt,
      nextDueAt: r.next_due_at,
      enabled: Boolean(r.enabled),
    }));
    return { schedules };
  }

  async createSchedule(body: {
    id?: string;
    intervalSeconds?: number;
    cron?: string;
    cronExpr?: string;
    timeZone?: string;
    runAt?: string | number;
    enabled?: boolean;
    prompt: string;
  }): Promise<ScheduleRecord> {
    this.assertNotDeleting();
    this.ensureSql();
    if (!body.prompt?.trim()) {
      throw new ApiError(400, "invalid_request", "`prompt` is required for schedule");
    }
    const intervalSeconds =
      typeof body.intervalSeconds === "number" && body.intervalSeconds > 0
        ? Math.floor(body.intervalSeconds)
        : null;
    if (
      (body.cron !== undefined && typeof body.cron !== "string") ||
      (body.cronExpr !== undefined && typeof body.cronExpr !== "string")
    ) {
      throw new ApiError(400, "invalid_request", "`cron`/`cronExpr` must be a string");
    }
    const rawCron = (body.cronExpr ?? body.cron)?.trim() || null;
    const cronExpr = rawCron ? validateCronExpression(rawCron) : null;
    const timeZone = validateScheduleTimeZone(body.timeZone);
    let parsedRunAt: number | null = null;
    if (body.runAt !== undefined && body.runAt !== null && body.runAt !== "") {
      const ms = typeof body.runAt === "number" ? body.runAt : Date.parse(body.runAt);
      if (!Number.isFinite(ms) || ms <= 0) {
        throw new ApiError(400, "invalid_request", "`runAt` must be a valid ISO timestamp or Unix ms");
      }
      parsedRunAt = Math.floor(ms);
    }
    if (!intervalSeconds && !cronExpr && parsedRunAt === null) {
      throw new ApiError(
        400,
        "invalid_request",
        "Provide `intervalSeconds`, `cron`/`cronExpr`, or `runAt`",
      );
    }

    const id = body.id?.trim() || randomId("sch", 6);
    const enabled = body.enabled !== false;
    const nextDueAt =
      parsedRunAt !== null && !intervalSeconds && !cronExpr
        ? parsedRunAt
        : computeNextScheduleDue(intervalSeconds, cronExpr, Date.now(), timeZone);
    this.ctx.storage.sql.exec(
      `INSERT INTO schedules (id, interval_seconds, cron_expr, time_zone, prompt, next_due_at, enabled)
       VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7)
       ON CONFLICT(id) DO UPDATE SET
         interval_seconds = excluded.interval_seconds,
         cron_expr = excluded.cron_expr,
         time_zone = excluded.time_zone,
         prompt = excluded.prompt,
         next_due_at = excluded.next_due_at,
         enabled = excluded.enabled`,
      id,
      intervalSeconds,
      cronExpr,
      timeZone ?? null,
      body.prompt.trim(),
      nextDueAt,
      enabled ? 1 : 0,
    );
    await this.scheduleNextAlarm();
    return {
      id,
      intervalSeconds,
      cronExpr,
      ...(timeZone ? { timeZone } : {}),
      prompt: body.prompt.trim(),
      nextDueAt,
      enabled,
    };
  }

  async deleteSchedule(scheduleId: string): Promise<{ deleted: true }> {
    this.ensureSql();
    this.ctx.storage.sql.exec(`DELETE FROM schedules WHERE id = ?1`, scheduleId);
    await this.scheduleNextAlarm();
    return { deleted: true };
  }

  /**
   * `POST /v2/agents/:id/workflows`. With `wait: false` the workflow starts in the background and the answer is its
   * `running` record, read later with `getWorkflow`; a `running` workflow under the same `idempotencyKey` is returned
   * instead of starting a second one. Otherwise (the default) the call answers when the script ends.
   */
  async runWorkflow(body: {
    code: string;
    idempotencyKey?: string;
    wait?: boolean;
  }): Promise<WorkflowRecord> {
    if (body.wait !== undefined && typeof body.wait !== "boolean") {
      throw new ApiError(400, "invalid_request", "`wait` must be a boolean");
    }
    if (body.wait !== false) {
      return this.executeWorkflowInternal(body, false);
    }
    this.ensureSql();
    const key = typeof body.idempotencyKey === "string" ? body.idempotencyKey.trim() : "";
    if (key) {
      const running = this.ctx.storage.sql
        .exec<{ id: string }>(
          `SELECT id FROM workflow_runs WHERE scope = ?1 AND status = 'running' ORDER BY started_at DESC LIMIT 1`,
          `wf:${key}`,
        )
        .toArray()[0];
      if (running) {
        const existing = this.readWorkflowRecord(running.id);
        if (existing?.status === "running") return existing;
      }
    }
    let started: WorkflowRecord | undefined;
    const done = this.executeWorkflowInternal(body, false, (record) => {
      started = record;
    });
    // Failures are recorded on the workflow's row; nothing waits on this promise.
    done.catch(() => {});
    if (!started) {
      // executeWorkflowInternal records the row synchronously before its first await, or throws before it.
      await done;
      throw new ApiError(500, "workflow_not_started", "The workflow did not record a start");
    }
    return started;
  }

  /** `GET /v2/agents/:id/workflows/:workflowId`: a workflow's record, `running` until its script ends. */
  async getWorkflow(workflowId: string): Promise<WorkflowRecord> {
    this.ensureSql();
    const record = this.readWorkflowRecord(workflowId);
    if (!record) throw new ApiError(404, "workflow_not_found", "No workflow with that id on this agent");
    return record;
  }

  private readWorkflowRecord(workflowId: string): WorkflowRecord | null {
    const row = this.ctx.storage.sql
      .exec<{ status: string; record_json: string }>(
        `SELECT status, record_json FROM workflow_runs WHERE id = ?1`,
        workflowId,
      )
      .toArray()[0];
    if (!row) return null;
    const record = JSON.parse(row.record_json) as WorkflowRecord;
    if (row.status === "running" && !this.activeWorkflows.has(workflowId)) {
      // The object restarted while the script ran (a deploy or an eviction): the script is gone. Say so.
      const interrupted: WorkflowRecord = {
        ...record,
        status: "failed",
        endedAt: Date.now(),
        error: {
          code: "workflow_interrupted",
          message: "The agent restarted while this workflow ran; run it again (with the same idempotencyKey, finished steps replay from the cache)",
        },
      };
      this.writeWorkflowRecord(interrupted);
      return interrupted;
    }
    return record;
  }

  private writeWorkflowRecord(record: WorkflowRecord): void {
    let json = JSON.stringify(record);
    if (json.length > WORKFLOW_RECORD_MAX_CHARS) {
      // A DO SQLite row holds at most 2 MB. Keep the record and say what was left out.
      json = JSON.stringify({
        ...record,
        result: null,
        output: null,
        logs: [],
        status: "failed",
        error: {
          code: "workflow_result_too_large",
          message: `The workflow's result and logs are ${json.length} characters as JSON; a stored workflow record holds at most ${WORKFLOW_RECORD_MAX_CHARS}. Run it with wait: true to receive the result in the response.`,
        },
      } satisfies WorkflowRecord);
    }
    this.ctx.storage.sql.exec(
      `INSERT INTO workflow_runs (id, scope, status, record_json, started_at, ended_at)
       VALUES (?1, ?2, ?3, ?4, ?5, ?6)
       ON CONFLICT(id) DO UPDATE SET status = excluded.status, record_json = excluded.record_json, ended_at = excluded.ended_at`,
      record.workflowId,
      record.scope,
      record.status,
      json,
      record.startedAt,
      record.endedAt,
    );
  }

  private async executeWorkflowInternal(
    body: {
      code: string;
      idempotencyKey?: string;
      wait?: boolean;
    },
    insideActiveRun: boolean,
    onStarted?: (record: WorkflowRecord) => void,
  ): Promise<WorkflowRecord> {
    if (this.destroying) {
      throw new ApiError(409, "agent_deleting", "Agent deletion is in progress");
    }
    this.ensureSql();
    if (typeof body.code !== "string" || !body.code.trim()) {
      throw new ApiError(400, "invalid_request", "`code` is required");
    }
    const cfg = this.requireConfig();
    const workflowId = randomId("wf", 8);
    const scope = body.idempotencyKey?.trim()
      ? `wf:${body.idempotencyKey.trim()}`
      : `wf:${workflowId}`;
    const engine = this.ensurePiEngine();
    const startedAt = Date.now();
    const runningRecord: WorkflowRecord = {
      workflowId,
      scope,
      status: "running",
      result: null,
      output: null,
      logs: [],
      stepsExecuted: 0,
      cachedSteps: 0,
      error: null,
      startedAt,
      endedAt: null,
    };
    this.activeWorkflows.add(workflowId);
    this.writeWorkflowRecord(runningRecord);
    onStarted?.(runningRecord);

    const settle = (summary: WorkflowExecutionSummary): WorkflowRecord => {
      const record: WorkflowRecord = { ...summary, startedAt, endedAt: Date.now() };
      this.activeWorkflows.delete(workflowId);
      if (!this.destroying) this.writeWorkflowRecord(record);
      return record;
    };
    const fail = (err: unknown): never => {
      this.activeWorkflows.delete(workflowId);
      if (!this.destroying) {
        this.writeWorkflowRecord({
          ...runningRecord,
          status: "failed",
          endedAt: Date.now(),
          error: {
            code: err instanceof ApiError ? err.code : "workflow_failed",
            message: err instanceof Error ? err.message : String(err),
          },
        });
      }
      throw err;
    };

    return this.trackAuxiliaryWork(() => executeAgentWorkflow(
      workflowId,
      scope,
      body.code,
      {
        getCachedStep: (s, k) => {
          const rows = this.ctx.storage.sql
            .exec<{ result_json: string }>(
              `SELECT result_json FROM step_cache WHERE scope = ?1 AND step_key = ?2 LIMIT 1`,
              s,
              k,
            )
            .toArray();
          if (!rows[0]) return undefined;
          return JSON.parse(rows[0].result_json) as unknown;
        },
        putCachedStep: (s, k, v) => {
          this.ctx.storage.sql.exec(
            `INSERT INTO step_cache (scope, step_key, result_json, created_at)
             VALUES (?1, ?2, ?3, ?4)
             ON CONFLICT(scope, step_key) DO UPDATE SET result_json = excluded.result_json`,
            s,
            k,
            JSON.stringify(v ?? null),
            Date.now(),
          );
        },
        runAgentStep: async (prompt, opts) => {
          if (insideActiveRun) {
            throw new ApiError(
              409,
              "workflow_reentrant_agent",
              "wf.agent() cannot be called from inside an active run on the same agent (would deadlock waiting for the current run). Run the workflow via POST /v2/agents/:id/workflows or delegate to a child agent instead.",
            );
          }
          const run = await this.enqueueOrRunPi({
            prompt,
            wait: true,
            outputSchema:
              opts?.outputSchema && typeof opts.outputSchema === "object"
                ? (opts.outputSchema as Record<string, unknown>)
                : null,
          });
          return {
            id: run.id,
            status: run.status,
            text: run.text,
            output: run.output,
          };
        },
        runBashStep: (cmd, opts) => engine.executeBashStep(cmd, opts),
        runCommitStep: (msg) => engine.executeCommitStep(msg),
        runToolStep: (name, args) => engine.executeRegisteredTool(name, args, randomId("wftool", 6), insideActiveRun),
      },
      {
        env: this.env,
        instanceName: `${cfg.id}:wf:${workflowId}`,
      },
    ).then(settle, fail));
  }

  async triggerDream(): Promise<{
    ok: boolean;
    path: string;
    commit: string;
    summary: string;
  }> {
    if (this.destroying) {
      throw new ApiError(409, "agent_deleting", "Agent deletion is in progress");
    }
    this.ensureSql();
    return this.trackAuxiliaryWork(() => this.ensurePiEngine().consolidateDream());
  }

  private async waitForAllBillableWork(): Promise<void> {
    for (;;) {
      const pending: Array<Promise<unknown>> = [];
      if (this.queueDrain) pending.push(this.queueDrain.catch(() => {}));
      if (this.inputResumeWork) pending.push(this.inputResumeWork.catch(() => {}));
      for (const work of this.auxiliaryWork) pending.push(work);
      if (this.piEngine) pending.push(this.piEngine.waitForActiveSettlement().catch(() => {}));
      if (pending.length === 0) break;
      await Promise.all(pending);
      if (
        !this.queueDrain &&
        !this.inputResumeWork &&
        this.auxiliaryWork.size === 0 &&
        !(this.piEngine?.hasActiveSettlementWork())
      ) {
        break;
      }
    }
  }

  /** The sandbox policies this code applies (`lib/sandbox-policy.ts`); code from before them has no such method. */
  async sandboxPolicySupport(): Promise<{ version: number }> {
    return { version: SANDBOX_POLICY_VERSION };
  }

  /**
   * 1: the history tools, on for every agent unless `history: { enabled: false }` (`lib/agent-policy.ts` asks before
   * sending an explicit `history`); code from before has no such method and would drop the field.
   */
  async historySupport(): Promise<{ version: number }> {
    return { version: HISTORY_BUILTIN_VERSION };
  }

  /** The per-tool web options this code applies (`lib/web-tool-policy.ts`); code from before them has no such method. */
  async webToolsSupport(): Promise<{ version: number }> {
    return { version: WEB_TOOLS_POLICY_VERSION };
  }

  /**
   * 1: `whileRunning: "steer"` with `supersedeInputs: false` joins a turn parked on a pending input. Code from before
   * has no such method, and would queue the message as a turn of its own: callers ask first.
   */
  async parkedSteerSupport(): Promise<{ version: number }> {
    return { version: 1 };
  }

  /**
   * The agent-deletion steps this code runs (`agent-deletion.ts`). The Worker and the deletion Workflow ask first: an
   * object still on code from before them (deferred updates, up to a day) has no such method and is refused, retryably.
   */
  private assertNotDeleting(): void {
    if (this.destroying) throw new ApiError(409, "agent_deleting", "Agent deletion is in progress");
  }

  private static deletionMarked(sql: SqlStorage): boolean {
    return sql.exec("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'agent_deletion'").toArray().length > 0;
  }

  async agentDeletionSupport(): Promise<{ version: number }> {
    return { version: AGENT_DELETION_VERSION };
  }

  /** The persisted deletion marker (null when the agent is not being deleted). Reads nothing else, creates nothing. */
  private readDeletion(): AgentDeletionRecord | null {
    const sql = this.ctx.storage.sql;
    if (sql.exec("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'agent_deletion'").toArray().length === 0) return null;
    // keep_repo came later: a marker written by older code has no such column (its keepRepo is unknown).
    const hasKeepRepo = sql.exec<{ name: string }>("PRAGMA table_info(agent_deletion)").toArray().some((c) => c.name === "keep_repo");
    const row = sql.exec<{
      tenant_id: string; agent_id: string; agent_key: string | null; instance_id: string; state: string;
      requested_at: number; wiped_at: number | null; completed_at: number | null; keep_repo?: number | null;
    }>(`SELECT tenant_id, agent_id, agent_key, instance_id, state, requested_at, wiped_at, completed_at${hasKeepRepo ? ", keep_repo" : ""}
        FROM agent_deletion WHERE id = 1`).toArray()[0];
    if (!row) return null;
    return {
      v: 1,
      tenantId: row.tenant_id,
      agentId: row.agent_id,
      agentKey: row.agent_key,
      instanceId: row.instance_id,
      state: row.state === "deleted" ? "deleted" : row.state === "wiped" ? "wiped" : "deleting",
      requestedAt: row.requested_at,
      wipedAt: row.wiped_at,
      completedAt: row.completed_at,
      ...(row.keep_repo !== undefined && row.keep_repo !== null ? { keepRepo: row.keep_repo === 1 } : {}),
    };
  }

  private writeDeletion(record: AgentDeletionRecord): void {
    this.ctx.storage.sql.exec(`CREATE TABLE IF NOT EXISTS agent_deletion (
      id INTEGER PRIMARY KEY CHECK (id = 1),
      tenant_id TEXT NOT NULL,
      agent_id TEXT NOT NULL,
      agent_key TEXT,
      instance_id TEXT NOT NULL,
      state TEXT NOT NULL,
      requested_at INTEGER NOT NULL,
      wiped_at INTEGER,
      completed_at INTEGER,
      keep_repo INTEGER
    )`);
    const columns = this.ctx.storage.sql.exec<{ name: string }>("PRAGMA table_info(agent_deletion)").toArray();
    if (!columns.some((c) => c.name === "keep_repo")) this.ctx.storage.sql.exec("ALTER TABLE agent_deletion ADD COLUMN keep_repo INTEGER");
    this.ctx.storage.sql.exec(
      `INSERT OR REPLACE INTO agent_deletion (id, tenant_id, agent_id, agent_key, instance_id, state, requested_at, wiped_at, completed_at, keep_repo)
       VALUES (1, ?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9)`,
      record.tenantId, record.agentId, record.agentKey, record.instanceId, record.state, record.requestedAt,
      record.wipedAt, record.completedAt, record.keepRepo === undefined ? null : record.keepRepo ? 1 : 0,
    );
  }

  private requireDeletion(): AgentDeletionRecord {
    const record = this.readDeletion();
    if (!record) throw new ApiError(409, "agent_not_deleting", "This agent has no deletion in progress");
    return record;
  }

  /**
   * Marks the agent deleting (persisted, so it survives eviction): from here every new run, input, upsert, fork and
   * schedule is refused with `409 agent_deleting`, and active runs are cancelled. Idempotent: a second call returns
   * the first marker. The deletion Workflow does the rest.
   */
  async beginDeletion(input: { v: 1; tenantId: string; agentId: string; instanceId: string; requestedAt: number; keepRepo?: boolean }): Promise<AgentDeletionRecord> {
    const existing = this.readDeletion();
    if (existing) {
      if (existing.tenantId !== input.tenantId) throw new ApiError(404, "not_found", "Agent not found");
      return existing;
    }
    this.ensureSql();
    const cfg = this.readConfigOrNull();
    if (!cfg || cfg.id !== input.agentId) throw new ApiError(404, "not_found", "Agent not found");
    if (cfg.tenantId !== input.tenantId) throw new ApiError(404, "not_found", "Agent not found");
    const record: AgentDeletionRecord = {
      v: 1, tenantId: cfg.tenantId, agentId: cfg.id, agentKey: cfg.key ?? null, instanceId: input.instanceId,
      state: "deleting", requestedAt: input.requestedAt, wipedAt: null, completedAt: null,
      keepRepo: input.keepRepo === true,
    };
    this.writeDeletion(record);
    this.destroying = true;
    // Active runs stop now; the first step cancels again and waits for them.
    this.ctx.waitUntil(this.abortRuns().catch((error) => {
      console.error({ message: "cancelling runs at deletion start failed", agentId: cfg.id, error: error instanceof Error ? error.message : String(error) });
    }));
    return record;
  }

  /** What a status read needs: the marker, without creating any table on an object that never existed. */
  async getDeletion(): Promise<AgentDeletionRecord | null> {
    return this.readDeletion();
  }

  /** Step 1: runs cancelled, browser sessions closed (their browser time is owed before the flush). Errors propagate. */
  async deletionCloseSessions(): Promise<{ v: 1; cancelledRunIds: string[] }> {
    const record = this.requireDeletion();
    if (record.state !== "deleting") return { v: 1, cancelledRunIds: [] };
    this.destroying = true;
    this.ensureSql();
    const { cancelledRunIds } = await this.abortRuns();
    await this.ensurePiEngine().browserSessions().closeAll("agent_deleted");
    return { v: 1, cancelledRunIds };
  }

  /**
   * MONEY: reconciles every terminal run and delivers every owed settlement to TenantDO. Throws
   * `503 settlement_pending` while any cannot be delivered; the Workflow retries it until it can. Nothing is dropped.
   */
  private async flushOwedSettlements(): Promise<void> {
    await this.waitForAllBillableWork();
    const cfg = this.readConfigOrNull();
    if (cfg) {
      for (const hint of this.preRunHints.values()) this.releaseUnusedPreacquiredHint(cfg.tenantId, hint);
      const billing = {
        tenantId: cfg.tenantId,
        agentId: cfg.id,
        agentKey: cfg.key,
        fallbackModel: async () => (await this.ensurePiEngine().resolveDefaultConfig(cfg)).model,
      };
      while (hasUnreconciledRuns(this.ctx.storage.sql)) {
        await reconcileUnsettledRuns(this.ctx.storage.sql, billing, Date.now());
      }
    }
    const { remaining } = await flushAllSettlements(this.env, this.ctx.storage.sql, Date.now());
    if (remaining > 0) {
      throw new ApiError(
        503,
        "settlement_pending",
        `${remaining} usage charge(s) of this agent could not be delivered yet; the deletion retries until they are`,
      );
    }
  }

  /** Step 2. */
  async deletionFlushSettlements(): Promise<{ v: 1; flushed: true }> {
    const record = this.requireDeletion();
    if (record.state === "deleting") {
      this.destroying = true;
      this.ensureSql();
      await this.flushOwedSettlements();
    }
    return { v: 1, flushed: true };
  }

  /** Step 3a: the VMs to stop, as concrete ids. */
  async deletionListVms(): Promise<{ v: 1; vmIds: string[] }> {
    const record = this.requireDeletion();
    if (record.state !== "deleting") return { v: 1, vmIds: [] };
    this.ensureSql();
    const vmIds = this.ctx.storage.sql.exec<{ vm_id: string }>("SELECT DISTINCT vm_id FROM vm_session ORDER BY vm_id").toArray().map((r) => r.vm_id);
    return { v: 1, vmIds };
  }

  /**
   * Step 3b, one per VM: stopped with its final checkpoint. A VM the lineage no longer has is already gone; any other
   * failure, or a VM still running a command, throws so the Workflow retries it and reports the error.
   */
  async deletionStopVm(vmId: string): Promise<{ v: 1; vmId: string; state: string }> {
    const record = this.requireDeletion();
    if (record.state !== "deleting") return { v: 1, vmId, state: "gone" };
    this.ensureSql();
    const cfg = this.readConfigOrNull();
    let state = "gone";
    if (cfg?.lineage) {
      try {
        state = (await new CamelFsClient(this.env, cfg.tenantId).stopVm(vmId, cfg.lineage)).state;
      } catch (error) {
        const api = extractApiError(error);
        if (!(api?.status === 404 || api?.code === "not_found")) throw error;
      }
      if (state === "running") {
        throw new ApiError(409, "vm_busy", `VM ${vmId} is still running a command; its stop is retried`);
      }
    }
    this.ctx.storage.sql.exec("DELETE FROM vm_session WHERE vm_id = ?1", vmId);
    return { v: 1, vmId, state };
  }

  /**
   * Step 4: a last flush (anything settled during teardown), then storage is wiped. Only the deletion marker is kept,
   * as a tombstone: it answers status reads and keeps this id refused forever. Idempotent.
   */
  async deletionWipe(): Promise<{ v: 1; wipedAt: number }> {
    const record = this.requireDeletion();
    if (record.wipedAt !== null) return { v: 1, wipedAt: record.wipedAt };
    this.destroying = true;
    this.ensureSql();
    if (this.piEngine) {
      await this.piEngine.dispose().catch((error) => {
        console.error({ message: "disposing the pi engine on delete failed", agentId: record.agentId, error: error instanceof Error ? error.message : String(error) });
      });
      this.piEngine = null;
    }
    await this.flushOwedSettlements();
    await this.alarmJobs.clearAlarm();
    await this.ctx.storage.deleteAll();
    this.alarmJobs.forget();
    this.resetAfterWipe();
    const wipedAt = Date.now();
    this.writeDeletion({ ...record, state: "wiped", wipedAt });
    return { v: 1, wipedAt };
  }

  /** Step 6 (after the tenant index entry is gone): the tombstone says the deletion finished. */
  async deletionFinish(): Promise<{ v: 1; completedAt: number }> {
    const record = this.requireDeletion();
    if (record.completedAt !== null) return { v: 1, completedAt: record.completedAt };
    if (record.wipedAt === null) throw new ApiError(409, "agent_not_wiped", "The agent's storage has not been wiped yet");
    const completedAt = Date.now();
    this.writeDeletion({ ...record, state: "deleted", completedAt });
    return { v: 1, completedAt };
  }

  private resetAfterWipe(): void {
    this.storageGeneration++;
    this.firstRunReportSeq = null;
    this.cachedConfig = null;
    this.preRunHints.clear();
    this.lastDreamedSeq = 0;
    this.lastIdleCompactedSeq = 0;
    this.dreamFailures = 0;
    this.dreamFailedSeq = 0;
    this.dreamRetryAfter = 0;
    this.idleCompactionFailures = 0;
    this.idleCompactionFailedSeq = 0;
    this.idleCompactionRetryAfter = 0;
    this.lastEventSeq = 0;
    this.eventSeqReservedUntil = 0;
    this.eventSeqLoaded = false;
    this.ephemeralEvents = [];
    this.lastRunActivityAt.clear();
    this.sqlReady = false;
  }

  // ---- Streaming & WebSocket Upgrade Endpoints ONLY ----

  override async fetch(request: Request): Promise<Response> {
    try {
      this.ensureSql();
      const url = new URL(request.url);
      const path = url.pathname;
      const method = request.method;

      if (method === "GET" && path === "/ws") {
        const upgrade = request.headers.get("upgrade") ?? request.headers.get("Upgrade") ?? "";
        if (upgrade.toLowerCase() !== "websocket") {
          throw new ApiError(426, "upgrade_required", "Expected WebSocket Upgrade header");
        }
        const pair = new WebSocketPair();
        const client = pair[0];
        const server = pair[1];
        // `?notices=compat`: a compatibility-API stream (Claude Managed Agents) that also wants `notice` frames when
        // the facade changes its session document (`notifyCompatWatchers`). Other sockets never get them.
        this.ctx.acceptWebSocket(server, url.searchParams.get("notices") === "compat" ? [COMPAT_WATCH_TAG] : []);
        server.serializeAttachment({
          tools: [],
        } satisfies WsAttachment);
        this.ensureWatchingActiveRun();
        return new Response(null, { status: 101, webSocket: client });
      }

      throw new ApiError(404, "not_found", `Unknown AgentDO stream route: ${method} ${path}`);
    } catch (err) {
      return toApiErrorResponse(err);
    }
  }
}
