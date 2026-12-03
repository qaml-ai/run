import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import { DurableObject } from "cloudflare:workers";
import type { JsonValue } from "@earendil-works/chord/json";
import type { EntryRecord } from "@earendil-works/pi-durable";
import { makeAgentPeriodicAlarm } from "./agent/periodic-alarm.ts";
import { AgentRunRecords } from "./agent/run-records.ts";
import { AgentRunQueue } from "./agent/run-queue.ts";
import {
  getOpsHealthStats, getOpsRunStats, getOpsRunsOverview, getOpsTranscriptPage,
  type OpsHealthOptions, type OpsHealthStats, type OpsRunStats, type OpsRunsOverview,
  type OpsTranscriptOptions, type OpsTranscriptPage,
} from "./agent/ops.ts";
import { AgentChannelRuns, type ChannelReplyTemplate } from "./agent/channel-runs.ts";
import { AgentHistoryImport, type ImportHistoryInput, type ImportHistoryResult } from "./agent/history-import.ts";
import { AgentEvents, type EventPageOptions } from "./agent/events.ts";
import { AgentWorkflows, type WorkflowInput } from "./agent/workflows.ts";
import { AgentOutbox } from "./agent/outbox.ts";
import { makeAgentMaintenance } from "./agent/maintenance.ts";
import { makeAgentSchedules, type CreateScheduleInput } from "./agent/schedules.ts";
import { runApiEffect } from "./effect/errors.ts";
import { AgentSockets } from "./agent/sockets.ts";
import { DoSqlite, type SqlStorageError } from "./effect/do-sqlite.ts";
import { runTaskWithTelemetry } from "./effect/telemetry.ts";
import { initializeAgentSql } from "./agent/storage.ts";
import { recordCamelRunAnalytics } from "./analytics.ts";
import { CamelFsClient } from "./camelfs.ts";
import { assertModelNotRetired } from "./model-availability.ts";
import { parseRunBrowserCredentials } from "./browser-session/origin-credentials.ts";
import { BROWSER_REAP_JOB, browserLoopbackAllowed } from "./browser-session/engine.ts";
import { mintAgentToken, randomId, sealSecret, vaultSecret } from "./crypto.ts";
import { resolveStoredLanguage } from "./lib/language.ts";
import { AlarmJobs, takeLegacyAgentsJobs, type AlarmJob, type AlarmJobOutcome } from "./lib/alarm-jobs.ts";
import { ChildRunSettled, ClientToolResult, WebhookToolCallback } from "./pi/park-signals.ts";
import { boundedToolAnswer } from "./pi/custom-tool-parks.ts";
import {
  enqueueParentNotification,
  hasParentNotifications,
  type ParentDeliveryOutcome,
  type ParentNotification,
} from "./pi/parent-notify-outbox.ts";
import { PiAgentEngine, SLOT_RELEASE_JOB_FN, type ForkEntryMeta, type ForkPage } from "./pi/agent-engine.ts";
import { PI_ACTIVE_INTERVAL_MS, PI_ACTIVE_JOB, PI_WAKE_FN, PiCrashLoopError, PiHarnessHost } from "./pi/harness-host.ts";
import { requestsDefaultModel } from "./starter-credit.ts";
import { concreteModelId, getProviderLookupCandidates } from "./pi/models.ts";
import {
  closeRunAgentSegmentSql,
} from "./pi/settlement-outbox.ts";
import { enqueueRunReport } from "./pi/run-report-outbox.ts";
import { computeNextScheduleDue } from "./schedules.ts";
import { getTenantStub } from "./tenant-do.ts";
import { correctDefaultModelSnapshot } from "./tenant-rpc.ts";
import {
  ApiError,
  DEFAULT_COMPACT_ON_IDLE_MIN_TOKENS,
  extractApiError,
  normalizeCompactOnIdleConfig,
  toApiErrorResponse,
  type AgentConfig,
  type AgentEventRecord,
  type CompactOnIdleConfig,
  type Env,
  type QueueMessagePayload,
  type RpcStub,
  type RunRecord,
  type RunStatus,
  type RunUsage,
  type ScheduleRecord,
  type StartRunHints,
  type StartRunInput,
  type StoredMessage,
} from "./types.ts";
import {
  deliverWebhookMessage,
  OPT_IN_WEBHOOK_EVENTS,
  webhookSubscribes,
} from "./webhooks.ts";
import type { WorkflowRecord } from "./workflows.ts";

import { AGENT_DELETION_VERSION, type AgentDeletionRecord } from "./agent-deletion-record.ts";
import { startAgentDeletion } from "./agent-deletion.ts";
import { hasWorkspacePolicy, isRestricted, normalizeWorkspaceAccess, workspaceAccessKey } from "./lib/workspace-access.ts";
import { assertEnvironmentNetwork } from "./lib/sandbox-env.ts";
import { SANDBOX_POLICY_VERSION } from "./lib/sandbox-policy.ts";
import { WEB_TOOLS_POLICY_VERSION } from "./lib/web-tool-policy.ts";
import { normalizeEgressSecrets } from "./lib/egress-secrets.ts";
import { reconcileMemoryMounts, type MemoryMountsState } from "./compat/anthropic/memory.ts";
import { recordCriticalSignal } from "./critical-signal.ts";
import { headerSealState, needsHeaderSealing, openConfigHeaders, sealConfigHeaders } from "./lib/tool-header-seal.ts";

export { computeNextScheduleDue } from "./schedules.ts";

export function getAgentStub(env: Env, agentId: string): RpcStub<AgentDO> {
  if (!agentId) {
    throw new ApiError(400, "missing_agent", "Missing agent identifier");
  }
  return env.AGENT_DO.get(env.AGENT_DO.idFromName(agentId)) as unknown as RpcStub<AgentDO>;
}

/** An answered tool call's row stays this long (longer than a callback token lives), so a retried callback is a duplicate. */
const PARKED_TOMBSTONE_MS = 25 * 3_600_000;
/**
 * A local tool over the hibernatable WebSocket may run as long as an MCP call. The pending call is
 * in-memory only: an eviction mid-call fails the tool call rather than losing the result silently.
 */
/** A periodic job already due within this of the wanted time is left alone instead of rewritten. */
/** The alarm job that writes a Managed Agents session's turn to its memory stores (`syncMemoryMounts`). */
const MEMORY_SYNC_JOB = "camelrun_memory_sync";
/** runtime_kv key set once the `agents` package's `cf_agents_jobs` rows were carried over. */
const LEGACY_JOBS_MIGRATED_KEY = "alarm_jobs_from_cf_agents";
const isParentWaitSettled = (status: string): boolean =>
  status === "completed" || status === "failed" || status === "cancelled" || status === "input_required";
const PARENT_NOTIFY_EVENTS = new Set(["run_completed", "run_failed", "run_cancelled", "input_required"]);
const CHANNEL_NOTIFY_EVENTS = new Set(["run_completed", "run_failed", "run_cancelled", "input_required"]);
const EXPECTED_RUN_FAILURES = new Set([
  "insufficient_credits", "monthly_cap_exceeded", "run_spend_limit_exceeded", "spend_limit_exceeded", "input_expired",
  "attachment_invalid", "attachment_size", "model_price_unknown", "recovery_crash_loop", "model_retired",
]);

export type { OpsHealthRun } from "./agent/ops.ts";

export class AgentDO extends DurableObject<Env> {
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
  /** Set for good once a deletion begins: the marker is persisted (`agent_deletion`), so it survives eviction. */
  private destroying = AgentDO.deletionMarked(this.ctx.storage.sql);
  private storageGeneration = 0;
  private repoProvisioning?: Promise<{ repoId: string; lineage: string; branch: string }>;
  private piEngine: PiAgentEngine | null = null;
  private periodicRanInAlarm = false;
  /** The object's one alarm, shared by pi's wake and camelRun's periodic and maintenance jobs. */
  private readonly alarmJobs = new AlarmJobs(this.ctx.storage, {
    onDrop: (job, failures, error) => this.reportAlarmJobFailure("alarm_job_dropped", job, failures, error),
    onRepeatedFailure: (job, failures, error) => this.reportAlarmJobFailure("alarm_job_failing", job, failures, error),
  });

  private readonly runRecords = new AgentRunRecords({
    sql: () => this.ctx.storage.sql,
    readConfigOrNull: () => this.readConfigOrNull(),
    requireConfig: () => this.requireConfig(),
    getActiveOverlay: (runId) => this.piEngine?.getActiveRunOverlay(runId) ?? null,
  });

  private readonly runQueue = new AgentRunQueue({
    env: this.env,
    sql: () => this.ctx.storage.sql,
    isDeleting: () => this.destroying,
    sqlReady: () => this.sqlReady,
    storageGeneration: () => this.storageGeneration,
    preRunHints: this.preRunHints,
    activeRunId: () => this.activeRunId,
    setActiveRunId: (id) => { this.activeRunId = id; },
    drain: () => this.queueDrain,
    setDrain: (pending) => { this.queueDrain = pending; },
    startDrain: () => this.drainRunQueue(),
    executeSingleRunWithLease: (...args) => this.executeSingleRunWithLease(...args),
    assertNotForkSeeding: () => this.assertNotForkSeeding(),
    readConfigOrNull: () => this.readConfigOrNull(),
    requireConfig: () => this.requireConfig(),
    sealStoredHeaders: () => this.sealStoredHeaders(),
    ensurePiEngine: () => this.ensurePiEngine(),
    waitForRunSettlement: (id) => this.runRecords.waitForRunSettlement(id),
    notifyRunWaiters: (id) => this.runRecords.notifyRunWaiters(id),
    releaseUnusedPreacquiredHint: (tenantId, hints) => this.releaseUnusedPreacquiredHint(tenantId, hints),
    materializeRunRecord: (id) => this.runRecords.materializeRunRecord(id),
    followerIdsFor: (id) => this.followerIdsFor(id),
    finalizeFollowers: (run, ids) => this.finalizeFollowers(run, ids),
    logRunLifecycle: (id, event, code) => this.logRunLifecycle(id, event, code),
    runActor: (id) => this.runActor(id),
    runSpendLimit: (id) => this.runSpendLimit(id),
    runOutputSchemaRetries: (id) => this.runOutputSchemaRetries(id),
    noteNewWatch: () => this.channelRuns.noteNewWatch(),
    broadcastEphemeralEvent: (id, type, data) => this.broadcastEphemeralEvent(id, type, data),
    recordAndBroadcastEvent: (id, type, data) => this.recordAndBroadcastEvent(id, type, data),
    recordTerminalRunAnalytics: (id, model) => this.recordTerminalRunAnalytics(id, model),
    transactionSync: (work) => this.transactionSync(work),
    scheduleNextAlarm: () => this.scheduleNextAlarm(),
    waitUntil: (work) => this.ctx.waitUntil(work),
  });

  private readonly schedules = makeAgentSchedules({
    sql: () => this.ctx.storage.sql,
    ensureSql: () => this.ensureSql(),
    assertNotDeleting: () => this.assertNotDeleting(),
    scheduleNextAlarm: () => this.scheduleNextAlarm(),
  });

  private readonly maintenance = makeAgentMaintenance({
    sql: () => this.ctx.storage.sql,
    sqlReady: () => this.sqlReady,
    isDeleting: () => this.destroying,
    activeRunId: () => this.activeRunId,
    readConfigOrNull: () => this.readConfigOrNull(),
    jobs: this.alarmJobs,
    trackAuxiliaryWork: (work) => this.trackAuxiliaryWork(work),
    getLatestMessageMeta: () => this.ensurePiEngine().getLatestMessageMeta(),
    consolidateDream: () => this.ensurePiEngine().consolidateDream(),
    runIdleCompaction: (cfg, latestAt) => this.ensurePiEngine().runIdleCompaction(cfg, latestAt),
    scheduleNextAlarm: () => this.scheduleNextAlarm(),
  });

  private readonly periodicAlarm = makeAgentPeriodicAlarm({
    sql: () => this.ctx.storage.sql,
    isDeleting: () => this.destroying,
    sqlReady: () => this.sqlReady,
    readConfigOrNull: () => this.readConfigOrNull(),
    requireConfig: () => this.requireConfig(),
    alarmJobs: () => this.alarmJobs,
    activeRunId: () => this.activeRunId,
    ensurePiEngine: () => this.ensurePiEngine(),
    parkedWaitsExist: () => this.parkedWaitsExist(),
    parentNotificationsExist: () => this.parentNotificationsExist(),
    hasReconcilablePendingChannelReplies: () => this.hasReconcilablePendingChannelReplies(),
    lastActivityAt: (runId) => this.events.lastActivityAt(runId),
    maintenance: this.maintenance,
  });

  private readonly channelRuns = new AgentChannelRuns({
    env: this.env,
    sql: () => this.ctx.storage.sql,
    isDeleting: () => this.destroying,
    sqlReady: () => this.sqlReady,
    ensureSql: () => this.ensureSql(),
    readConfigOrNull: () => this.readConfigOrNull(),
    requireConfig: () => this.requireConfig(),
    materializeRunRecordOrNull: (runId) => this.runRecords.materializeRunRecordOrNull(runId),
    enqueueOutboundDelivery: (message) => this.enqueueOutboundDelivery(message),
    waitUntil: (work) => this.ctx.waitUntil(work),
    scheduleNextAlarm: () => this.scheduleNextAlarm(),
    reconcileTransaction: (work) => {
      if (typeof this.ctx.storage.transactionSync === "function") this.transactionSync(work);
      else work();
    },
  });

  private readonly historyImport = new AgentHistoryImport({
    env: this.env,
    sql: () => this.ctx.storage.sql,
    engine: () => this.ensurePiEngine(),
    source: (sourceId) => getAgentStub(this.env, sourceId),
  });

  private readonly workflows = new AgentWorkflows({
    env: () => this.env,
    sql: () => this.ctx.storage.sql,
    isDeleting: () => this.destroying,
    ensureSql: () => this.ensureSql(),
    requireConfig: () => this.requireConfig(),
    engine: () => this.ensurePiEngine(),
    trackAuxiliaryWork: (work) => this.trackAuxiliaryWork(work),
    startRun: (body) => this.enqueueOrRunPi(body),
  });

  private readonly sockets = new AgentSockets({
    getContext: () => this.ctx,
    ensureSql: () => this.ensureSql(),
    ensureWatchingActiveRun: () => this.ensureWatchingActiveRun(),
    parkedWaitsExist: () => this.parkedWaitsExist(),
    deliverToolAnswer: (taskId, callId, answer) => this.ensurePiEngine().deliverSignal(taskId, ClientToolResult, callId, answer),
  });

  private readonly events = new AgentEvents({
    sql: () => this.ctx.storage.sql,
    dispatch: (record) => this.sockets.dispatchLiveEvent(record),
    queueRunReport: (runId, seq, type, now, error) => this.queueRunReport(runId, seq, type, now, error),
    onDurableEvent: (record) => this.onDurableEvent(record),
    noteChannelProgress: (runId, type, data) => this.channelRuns.noteChannelProgress(runId, type, data),
    logRunLifecycle: (runId, type, code) => this.logRunLifecycle(runId, type, code),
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
        hasWebSocketTool: (name: string) => this.sockets.findSocketForTool(name) !== null,
        dispatchWebSocketTool: (name, args, callId, onSocket) =>
          this.sockets.dispatchWebSocketTool(name, args, callId, onSocket),
        recordAndBroadcastEvent: (runId, type, data) =>
          this.recordAndBroadcastEvent(runId, type, data),
        broadcastEphemeralEvent: (runId, type, data) =>
          this.broadcastEphemeralEvent(runId, type, data),
        hasEventSubscribers: () => this.ctx.getWebSockets().length > 0 || this.channelRuns.activeRunStreamsToChannel(this.activeRunId),
        enqueueAppWebhook: (tenantId, eventType, payload, options) =>
          this.enqueueAppWebhook(tenantId, eventType, payload, options?.retry ?? true, false, options?.eventId, options?.outlivesAgent === true),
        scheduleNextAlarm: () => this.scheduleNextAlarm(),
        materializeRunRecord: (runId) => this.runRecords.materializeRunRecord(runId),
        recordTerminalRunAnalytics: (runId) => this.recordTerminalRunAnalytics(runId),
        waitForRunSettlement: (runId) => this.runRecords.waitForRunSettlement(runId),
        notifyRunWaiters: (runId) => this.runRecords.notifyRunWaiters(runId),
        setActiveRunId: (runId) => {
          this.activeRunId = runId;
        },
        getActiveRunId: () => this.activeRunId,
        onRunTerminalInTx: (runId, replyText) => {
          this.channelRuns.flushPendingChannelReplyInTx(runId, replyText);
        },
        onRunSettled: (runId) => {
          if (this.destroying || !this.sqlReady) return;
          this.ensurePiEngine().harness.noteRunSettled();
          // Ephemeral browser sessions of the run close; its browser tokens leave every session.
          this.ctx.waitUntil(this.ensurePiEngine().browserSessions().onRunSettled(runId).catch(() => {}));
          const rec = this.runRecords.materializeRunRecordOrNull(runId);
          if (rec) {
            this.channelRuns.flushPendingChannelReply(runId, rec.text);
            const followerIds = this.followerIdsFor(runId);
            if (followerIds.length > 0) {
              this.finalizeFollowers(rec, followerIds);
              for (const fid of followerIds) {
                this.channelRuns.flushPendingChannelReply(fid, rec.text);
                this.runRecords.notifyRunWaiters(fid);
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

  private serviceContext?: Context.Context<DoSqlite | AgentOutbox>;

  private services(): Context.Context<DoSqlite | AgentOutbox> {
    if (this.serviceContext) return this.serviceContext;
    const storage = DoSqlite.fromStorage(this.ctx.storage);
    const outbox = AgentOutbox.layer(this.env, () => this.ctx.storage.sql, () => this.readConfigOrNull());
    return this.serviceContext = Effect.runSync(
      Effect.scoped(Effect.gen(function*() {
        return Context.merge(yield* Layer.build(storage), yield* Layer.build(outbox));
      })),
    );
  }

  private get outboxStore(): typeof AgentOutbox.Service {
    return Context.get(this.services(), AgentOutbox);
  }

  private runAgentStorage<A>(operation: Effect.Effect<A, SqlStorageError, DoSqlite>): A {
    return Effect.runSyncWith(this.services())(operation.pipe(Effect.mapError((error) => error.cause)));
  }

  private transactionSync(operation: () => void): void {
    this.runAgentStorage(Effect.flatMap(DoSqlite, (db) => db.transactionSync(operation)));
  }

  private ensureSql(): void {
    if (this.sqlReady) return;
    this.runAgentStorage(initializeAgentSql(this.ctx.storage.sql));
    this.sqlReady = true;
    this.startAlarmJobs();

    this.maintenance.load();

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
  async registerChannelReplyOnRunComplete(runId: string, template: ChannelReplyTemplate): Promise<{ queued: boolean }> {
    return this.channelRuns.registerChannelReplyOnRunComplete(runId, template);
  }

  private hasReconcilablePendingChannelReplies(): boolean {
    return this.channelRuns.hasReconcilablePendingChannelReplies();
  }

  private reconcilePendingChannelReplies(scheduleAlarm = true, now = Date.now()): number {
    return this.channelRuns.reconcilePendingChannelReplies(scheduleAlarm, now);
  }

  // ---- Channel turns: the ChannelDO watches its runs ----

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
    return this.channelRuns.watchRunForChannel(runId, watcher);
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

  private broadcastEphemeralEvent(runId: string | null, type: string, data: Record<string, unknown>): AgentEventRecord {
    return this.events.broadcastEphemeralEvent(runId, type, data);
  }

  private recordAndBroadcastEvent(runId: string | null, type: string, data: Record<string, unknown>): AgentEventRecord {
    return this.events.recordAndBroadcastEvent(runId, type, data);
  }

  private onDurableEvent({ runId, type, data }: AgentEventRecord): void {
    if (runId && CHANNEL_NOTIFY_EVENTS.has(type)) this.channelRuns.queueChannelRunEvent(runId, type, data);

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

  override webSocketMessage(ws: WebSocket, message: string | ArrayBuffer): Promise<void> {
    return this.sockets.webSocketMessage(ws, message);
  }

  override webSocketClose(ws: WebSocket, code: number, reason: string, wasClean: boolean): Promise<void> {
    return this.sockets.webSocketClose(ws, code, reason, wasClean);
  }

  override webSocketError(ws: WebSocket, error: unknown): Promise<void> {
    return this.sockets.webSocketError(ws, error);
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

  private enqueueOrRunPi(body: StartRunInput, hints?: StartRunHints, sessionBudgetUsd?: number): Promise<RunRecord> {
    return this.runQueue.enqueueOrRunPi(body, hints, sessionBudgetUsd);
  }

  private drainRunQueue(): Promise<void> {
    return this.runQueue.drainRunQueue();
  }

  private executeSingleRunWithLease(
    runId: string,
    prompt: string,
    outputSchema: Record<string, unknown> | null,
    maxSteps: number,
    keyScope: string | null,
    batchedFollowerIds: string[],
  ): Promise<void> {
    return this.runQueue.executeSingleRunWithLease(runId, prompt, outputSchema, maxSteps, keyScope, batchedFollowerIds);
  }

  private logRunLifecycle(runId: string, event: string, code?: string): void {
    const fields = { event, runId, agentId: this.readConfigOrNull()?.id, code };
    if (event === "run_failed" && !EXPECTED_RUN_FAILURES.has(code ?? "")) {
      console.error({ message: "Agent turn failed", ...fields });
    } else {
      console.info({ message: "Agent turn lifecycle", ...fields });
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
          const { full, retry } = await Effect.runPromise(this.outboxStore.deliverRunReports(cfg, this.firstRunReportSeq, stopping));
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

  private scheduleNextAlarm(): Promise<void> {
    return Effect.runPromise(this.periodicAlarm.scheduleNextAlarm());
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
      this.transactionSync(() => {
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
      (ran.length === 0 || (await Effect.runPromise(this.periodicAlarm.hasDuePeriodicWork(Date.now(), cfg))))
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
      const rec = this.runRecords.materializeRunRecord(id);
      const followerIds = this.followerIdsFor(id);
      this.finalizeFollowers(rec, followerIds);
      this.runRecords.notifyRunWaiters(id);
      for (const fid of followerIds) this.runRecords.notifyRunWaiters(fid);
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

  private trackAuxiliaryWork<T>(fn: () => Promise<T>): Promise<T> {
    const work = fn();
    const settled = work.catch(() => {});
    this.auxiliaryWork.add(settled);
    void settled.finally(() => {
      this.auxiliaryWork.delete(settled);
    });
    return work;
  }

  // The idle-compaction fixture simulates losing the in-memory state before reloading SQLite.
  private get idleCompactionFailures(): number { return this.maintenance.idleFailure.failures; }
  private set idleCompactionFailures(value: number) { this.maintenance.idleFailure.failures = value; }
  private get idleCompactionFailedSeq(): number { return this.maintenance.idleFailure.seq; }
  private set idleCompactionFailedSeq(value: number) { this.maintenance.idleFailure.seq = value; }
  private get idleCompactionRetryAfter(): number { return this.maintenance.idleFailure.retryAfter; }
  private set idleCompactionRetryAfter(value: number) { this.maintenance.idleFailure.retryAfter = value; }

  private runDreamJob(): Promise<void> {
    return Effect.runPromise(this.maintenance.runDream());
  }

  private runIdleCompactionJob(payload: unknown): Promise<void> {
    return Effect.runPromise(this.maintenance.runIdleCompaction(payload));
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

      this.periodicAlarm.reportStalledRuns(now);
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
          latestMsg.seq > this.maintenance.lastCompleted("dream") &&
          now - latestMsg.createdAt >= cfg.dreaming.idleSeconds * 1000 &&
          !this.maintenance.isInBackoff("dream", latestMsg.seq, now)
        ) {
          // The marker advances inside the job, only on success.
          await this.maintenance.pushJob("camelrun:dream", "camelrun_dream");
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
          state.latestSeq > this.maintenance.lastCompleted("idle_compact") &&
          now - state.latestAt >= cfg.compactOnIdle.idleSeconds * 1000 &&
          !this.maintenance.isInBackoff("idle_compact", state.latestSeq, now)
        ) {
          const minTokens = cfg.compactOnIdle.minTokens ?? DEFAULT_COMPACT_ON_IDLE_MIN_TOKENS;
          if (state.activeTokens >= minTokens) {
            await this.maintenance.pushJob("camelrun:idle-compact", "camelrun_idle_compact", {
              latestAt: state.latestAt,
              latestSeq: state.latestSeq,
            });
            if (stopping()) return;
          } else {
            // Below the threshold there is nothing to run; remember we looked at this seq.
            this.maintenance.markCompleted("idle_compact", state.latestSeq);
          }
        }
      }

      // MONEY: give every terminal run that still has no charge-owed row one (see pi/settlement-outbox.ts), then
      // retry charge-owed rows whose delivery to TenantDO failed.
      await Effect.runPromise(this.outboxStore.reconcileAndDeliver({
        tenantId: cfg.tenantId, agentId: cfg.id, agentKey: cfg.key,
        fallbackModel: async () => (await this.ensurePiEngine().resolveDefaultConfig(cfg)).model,
      }, now, stopping));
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

  private deliverDueAppWebhooks(now: number, stopping: () => boolean): Promise<void> {
    return Effect.runPromise(this.outboxStore.deliverAppWebhooks(now, stopping));
  }

  // ---- Native Durable Object RPC Methods ----

  async initAgent(
    incoming: Partial<Omit<AgentConfig, "compactOnIdle" | "toolIdentity" | "browser" | "search" | "builtinTools" | "network" | "webTools" | "workspace" | "sandbox" | "delegateRoster" | "instanceType" | "egressSecrets">> & {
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

  async importHistory(body: ImportHistoryInput): Promise<ImportHistoryResult> {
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
      return await this.historyImport.run(cfg, body);
    } finally {
      this.importingHistory = false;
    }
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

  async getOpsRunStats(fromMs: number, untilMs: number): Promise<OpsRunStats> {
    this.ensureSql();
    return Effect.runPromise(getOpsRunStats(this.ctx.storage.sql, fromMs, untilMs));
  }

  async getState(defaultModel?: string): Promise<
    AgentConfig & {
      followsDefault?: true;
      status: "running" | "idle";
      activeRunId: string | null;
      messageCount: number;
      lastRun: RunRecord | null;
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
    return {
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
      lastRun: latestRunRow ? this.runRecords.materializeRunRecord(latestRunRow.id) : null,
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
    return this.sockets.notifyCompatWatchers();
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
    const rec = this.runRecords.materializeRunRecord(runId);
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
    const work = Effect.runPromise(this.outboxStore.deliverParentNotifications(
      now,
      (row) => this.deliverParentNotification(row),
      stopping,
    ))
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
      return this.runRecords.materializeRunRecord(row.id);
    }
    return this.runRecords.materializeRunRecord(runId);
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
    const cursor = this.events.cursor();
    return {
      cursor,
      activeRunId: this.activeRunId,
      runs: [...recent.reverse(), ...open].map(({ id }) => this.runRecords.materializeRunRecord(id)),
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
    return rows.map((row) => this.runRecords.materializeRunRecord(row.run_id));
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
        this.finalizeFollowers(this.runRecords.materializeRunRecord(runId), followers);
        for (const fid of followers) this.runRecords.notifyRunWaiters(fid);
      }
    }
    if (body?.keepQueued && !this.destroying) {
      this.ctx.waitUntil(this.drainRunQueue());
      void this.scheduleNextAlarm();
    }
    return res;
  }

  async getEvents(opts?: EventPageOptions): Promise<{ events: AgentEventRecord[]; nextAfter: number }> {
    this.ensureSql();
    this.ensureWatchingActiveRun();
    return this.events.getEvents(opts);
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
  async getOpsRunsOverview(limit = 20): Promise<OpsRunsOverview> {
    this.ensureSql();
    const { tenantId } = this.requireConfig();
    return Effect.runPromise(getOpsRunsOverview(this.ctx.storage.sql, tenantId, id => this.runRecords.materializeRunRecord(id), limit));
  }

  /**
   * Customer health (`customer-health.ts`): this agent's runs since `since` as counts only, from the stored run rows.
   * Status counts, failed runs by error code, tool calls and failed tool calls per tool name (a shell command's
   * nonzero exit is a failed call), runs whose last tool call failed, cost, active UTC days, and the agent's first and
   * newest runs as status and error code. No prompts, answers, arguments or tool output. Followers (`batched_into`)
   * mirror another run and are not counted.
   */
  async getOpsHealthStats(opts: OpsHealthOptions): Promise<OpsHealthStats> {
    this.ensureSql();
    return Effect.runPromise(getOpsHealthStats(this.ctx.storage.sql, this.requireConfig(), this.env, opts));
  }

  /**
   * Operator transcript read (`ops-transcripts.ts`, which redacts and audits): one page of history, or of one run's
   * messages. A run's page scans forward from the run's first entry (or `after`) and stops at `limit` messages, at
   * the next run's first message, at the end of history or after scanning a bounded number of entries; `nextAfter`
   * continues it and `done` says nothing of the run is left.
   */
  async getOpsTranscriptPage(opts: OpsTranscriptOptions): Promise<OpsTranscriptPage> {
    this.ensureSql();
    const { tenantId } = this.requireConfig();
    return Effect.runPromise(getOpsTranscriptPage(this.ctx.storage.sql, tenantId, {
      materializeRunRecord: runId => this.runRecords.materializeRunRecord(runId),
      getHistory: options => this.getHistory(options),
    }, opts));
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
    return this.schedules.list();
  }

  async createSchedule(body: CreateScheduleInput): Promise<ScheduleRecord> {
    return this.schedules.create(body);
  }

  async deleteSchedule(scheduleId: string): Promise<{ deleted: true }> {
    return this.schedules.delete(scheduleId);
  }

  /**
   * `POST /v2/agents/:id/workflows`. With `wait: false` the workflow starts in the background and the answer is its
   * `running` record, read later with `getWorkflow`; a `running` workflow under the same `idempotencyKey` is returned
   * instead of starting a second one. Otherwise (the default) the call answers when the script ends.
   */
  async runWorkflow(body: WorkflowInput): Promise<WorkflowRecord> {
    return this.workflows.runWorkflow(body);
  }

  /** `GET /v2/agents/:id/workflows/:workflowId`: a workflow's record, `running` until its script ends. */
  async getWorkflow(workflowId: string): Promise<WorkflowRecord> {
    return this.workflows.getWorkflow(workflowId);
  }

  private executeWorkflowInternal(body: WorkflowInput, insideActiveRun: boolean): Promise<WorkflowRecord> {
    return this.workflows.executeWorkflowInternal(body, insideActiveRun);
  }

  async triggerDream(): Promise<{
    ok: boolean;
    path: string;
    commit: string;
    summary: string;
    chunks: number;
    consolidatedThrough: number;
    remaining: boolean;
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
    const row = sql.exec<{
      tenant_id: string; agent_id: string; agent_key: string | null; instance_id: string; state: string;
      requested_at: number; wiped_at: number | null; completed_at: number | null;
    }>("SELECT tenant_id, agent_id, agent_key, instance_id, state, requested_at, wiped_at, completed_at FROM agent_deletion WHERE id = 1").toArray()[0];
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
      completed_at INTEGER
    )`);
    this.ctx.storage.sql.exec(
      `INSERT OR REPLACE INTO agent_deletion (id, tenant_id, agent_id, agent_key, instance_id, state, requested_at, wiped_at, completed_at)
       VALUES (1, ?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8)`,
      record.tenantId, record.agentId, record.agentKey, record.instanceId, record.state, record.requestedAt,
      record.wipedAt, record.completedAt,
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
  async beginDeletion(input: { v: 1; tenantId: string; agentId: string; instanceId: string; requestedAt: number }): Promise<AgentDeletionRecord> {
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
    }
    await runApiEffect(this.outboxStore.flushSettlements(cfg ? {
      tenantId: cfg.tenantId,
      agentId: cfg.id,
      agentKey: cfg.key,
      fallbackModel: async () => (await this.ensurePiEngine().resolveDefaultConfig(cfg)).model,
    } : null));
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
    this.maintenance.reset();
    this.events.reset();
    this.sqlReady = false;
  }

  // ---- Streaming & WebSocket Upgrade Endpoints ONLY ----

  override fetch(request: Request): Promise<Response> {
    return runTaskWithTelemetry(this.env, "AgentDO.fetch", async () => {
      try {
        this.ensureSql();
        const url = new URL(request.url);
        const path = url.pathname;
        const method = request.method;

        if (method === "GET" && path === "/ws") return this.sockets.upgrade(request, url);

        throw new ApiError(404, "not_found", `Unknown AgentDO stream route: ${method} ${path}`);
      } catch (err) {
        return toApiErrorResponse(err);
      }
    });
  }
}
