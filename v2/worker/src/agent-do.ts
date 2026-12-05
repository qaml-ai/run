import { DurableObject } from "cloudflare:workers";
import type { JsonValue } from "@earendil-works/chord/json";
import type { EntryRecord } from "@earendil-works/pi-durable";
import { AlarmJobs, type AlarmJob, type AlarmJobOutcome } from "./lib/alarm-jobs.ts";
import { singleFlight } from "./lib/reliable.ts";
import type { ParentDeliveryOutcome, ParentNotification } from "./pi/parent-notify-outbox.ts";
import { PiAgentEngine, type ForkEntryMeta } from "./pi/agent-engine.ts";
import type { AgentConfig, AgentEventRecord, CompactOnIdleConfig, Env, QueueMessagePayload, RunRecord, ScheduleRecord, StartRunHints, StartRunInput, StoredMessage } from "./types.ts";
import type { WorkflowRecord } from "./workflows.ts";
import type { AgentDeletionRecord } from "./agent-deletion-record.ts";
import type { MemoryMountsState } from "./compat/anthropic/memory.ts";
import type { OpsHealthRun, SourceImportProgress, WorkspaceSetupResult, WorkspaceSetupStep } from "./agent/shared.ts";
import type { Agent } from "./agent/context.ts";
import * as delegation from "./agent/delegation.ts";
import * as deletion from "./agent/deletion.ts";
import * as delivery from "./agent/delivery.ts";
import * as events from "./agent/events.ts";
import * as followup from "./agent/followup.ts";
import * as history from "./agent/history.ts";
import * as lifecycle from "./agent/lifecycle.ts";
import * as maintenance from "./agent/maintenance.ts";
import * as ops from "./agent/ops.ts";
import * as runs from "./agent/runs.ts";
import * as schedules from "./agent/schedules.ts";
import * as storage from "./agent/storage.ts";
import * as workflows from "./agent/workflows.ts";
import * as workspace from "./agent/workspace.ts";

export { computeNextScheduleDue } from "./schedules.ts";
export { getAgentStub, type WorkspaceSetupStep, type WorkspaceSetupResult, type OpsHealthRun } from "./agent/shared.ts";

function agent(self: AgentDO): Agent {
  return self as unknown as Agent;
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
  private finishedRuns = new Map<string, runs.CachedRunRecord>();
  private readonly lastRunActivityAt = new Map<string, number>();
  private repoProvisioning?: Promise<{ repoId: string; lineage: string; branch: string }>;
  private readonly lineageCreation = singleFlight<string, { lineage: string; defaultRef: string; commit: string }>();
  private piEngine: PiAgentEngine | null = null;
  private periodicRanInAlarm = false;
  /** The object's one alarm, shared by pi's wake and camelRun's periodic and maintenance jobs. */
  private readonly alarmJobs = new AlarmJobs(this.ctx.storage, {
    onDrop: (job, failures, error) => this.reportAlarmJobFailure("alarm_job_dropped", job, failures, error),
    onRepeatedFailure: (job, failures, error) => this.reportAlarmJobFailure("alarm_job_failing", job, failures, error),
  });
  private reportAlarmJobFailure(event: "alarm_job_dropped" | "alarm_job_failing", job: AlarmJob, failures: number, error: unknown): void { return storage.reportAlarmJobFailure(agent(this), event, job, failures, error); }
  private ensurePiEngine(): PiAgentEngine { return storage.ensurePiEngine(agent(this)); }
  private ensureSql(): void { return storage.ensureSql(agent(this)); }
  private readConfigOrNull(): AgentConfig | null { return storage.readConfigOrNull(agent(this)); }
  isForkSeeding(): boolean { return storage.isForkSeeding(agent(this)); }
  private assertNotForkSeeding(): void { return storage.assertNotForkSeeding(agent(this)); }
  private requireConfig(): AgentConfig { return storage.requireConfig(agent(this)); }
  private writeConfig(cfg: AgentConfig): void { return storage.writeConfig(agent(this), cfg); }
  private sealStoredHeaders(): Promise<void> { return storage.sealStoredHeaders(agent(this)); }
  private configForRpc<T extends AgentConfig>(cfg: T): Promise<T> { return storage.configForRpc<T>(agent(this), cfg); }
  private enqueueAppWebhook(tenantId: string, eventType: string, payload: Record<string, unknown>, required: boolean | "server_errors" = true, hasAppSubscription = false, eventId?: string, outlivesAgent = false): void { return delivery.enqueueAppWebhook(agent(this), tenantId, eventType, payload, required, hasAppSubscription, eventId, outlivesAgent); }
  enqueueOutboundDelivery(message: QueueMessagePayload): Promise<{ id: string }> { return delivery.enqueueOutboundDelivery(agent(this), message); }
  registerChannelReplyOnRunComplete(runId: string, template: Omit<Extract<QueueMessagePayload, { kind: "channel_reply" }>, "replyText">): Promise<{ queued: boolean }> { return delivery.registerChannelReplyOnRunComplete(agent(this), runId, template); }
  private flushPendingChannelReplyInTx(runId: string, replyText: string): number { return delivery.flushPendingChannelReplyInTx(agent(this), runId, replyText); }
  private flushPendingChannelReply(runId: string, replyText: string): void { return delivery.flushPendingChannelReply(agent(this), runId, replyText); }
  private hasReconcilablePendingChannelReplies(): boolean { return delivery.hasReconcilablePendingChannelReplies(agent(this)); }
  private reconcilePendingChannelReplies(scheduleAlarm = true, now = Date.now()): number { return delivery.reconcilePendingChannelReplies(agent(this), scheduleAlarm, now); }

  // ---- Channel turns: the ChannelDO watches its runs ----

  private mayHaveChannelWatches = true;
  private channelProgress = new Map<string, { text: string; status?: string; lastPush: number; timer: boolean }>();
  bindChannel(input: {
    tenantId: string;
    channel: { id: string; kind: string } | null;
    expectChannelId?: string;
  }): Promise<{ channel: { id: string; kind: string } | null }> { return delivery.bindChannel(agent(this), input); }
  watchRunForChannel(runId: string, watcher: { channelId: string; tenantId: string }): Promise<{ status: string }> { return delivery.watchRunForChannel(agent(this), runId, watcher); }
  private activeRunStreamsToChannel(): boolean { return delivery.activeRunStreamsToChannel(agent(this)); }
  private channelWatchesFor(runId: string): Array<{ run_id: string; channel_id: string; tenant_id: string }> { return delivery.channelWatchesFor(agent(this), runId); }
  private queueChannelRunEvent(runId: string, type: string, data: Record<string, unknown>): void { return delivery.queueChannelRunEvent(agent(this), runId, type, data); }
  private noteChannelProgress(runId: string, type: string, data: Record<string, unknown>): void { return delivery.noteChannelProgress(agent(this), runId, type, data); }
  setMemoryMounts(state: MemoryMountsState): Promise<void> { return workspace.setMemoryMounts(agent(this), state); }
  private readMemoryMounts(): MemoryMountsState | null { return workspace.readMemoryMounts(agent(this)); }
  syncMemoryMounts(reason: "turn_start" | "turn_end"): Promise<{ synced: boolean; saved: number; skipped: number }> { return workspace.syncMemoryMounts(agent(this), reason); }

  private memorySync: Promise<unknown> = Promise.resolve();
  runWorkspaceSetup(steps: WorkspaceSetupStep[]): Promise<{ version: 1; results: WorkspaceSetupResult[] }> { return workspace.runWorkspaceSetup(agent(this), steps); }

  private setupChain: Promise<unknown> = Promise.resolve();
  private readSetupDone(): Set<string> { return workspace.readSetupDone(agent(this)); }
  ensureAgentRepository(): Promise<{
    repoId: string;
    lineage: string;
    branch: string;
  }> { return workspace.ensureAgentRepository(agent(this)); }
  protected createReservedLineage(): Promise<{ lineage: string; defaultRef: string; commit: string }> { return workspace.createReservedLineage(agent(this)); }
  ensureAgentLineage(): Promise<{ lineage: string; branch: string }> { return workspace.ensureAgentLineage(agent(this)); }
  private syncWorkspaceAccess(lineage: string): Promise<void> { return workspace.syncWorkspaceAccess(agent(this), lineage); }
  private resolveAgentRepository(): Promise<{
    repoId: string;
    lineage: string;
    branch: string;
  }> { return workspace.resolveAgentRepository(agent(this)); }
  private nextEventSeq(): number { return events.nextEventSeq(agent(this)); }
  private dispatchLiveEvent(record: AgentEventRecord): void { return events.dispatchLiveEvent(agent(this), record); }
  private broadcastEphemeralEvent(runId: string | null, type: string, data: Record<string, unknown>): AgentEventRecord { return events.broadcastEphemeralEvent(agent(this), runId, type, data); }
  private recordAndBroadcastEvent(runId: string | null, type: string, data: Record<string, unknown>): AgentEventRecord { return events.recordAndBroadcastEvent(agent(this), runId, type, data); }
  private raiseCmaSessionWebhooks(runId: string, type: string, data: Record<string, unknown>): void { return events.raiseCmaSessionWebhooks(agent(this), runId, type, data); }
  private findSocketForTool(toolName: string): WebSocket | null { return events.findSocketForTool(agent(this), toolName); }
  private dispatchWebSocketTool(name: string, args: Record<string, unknown>, callId: string, onSocket: (socketId: string) => void): void { return events.dispatchWebSocketTool(agent(this), name, args, callId, onSocket); }
  deliverToolCallback(msg: {
    tenantId: string;
    runId: string;
    callId: string;
    ok: boolean;
    result?: JsonValue;
    error?: string;
  }): Promise<"delivered" | "duplicate" | "closed" | "not_found" | "rejected"> { return events.deliverToolCallback(agent(this), msg); }
  private deliverClientToolAnswers(rows: Array<{ task_id: number; call_id: string }>, answer: (callId: string) => { ok: boolean; result?: JsonValue; error?: string; at: number }): Promise<void> { return events.deliverClientToolAnswers(agent(this), rows, answer); }
  private failParkedToolCallsOfSocket(ws: WebSocket, reason: string): Promise<void> { return events.failParkedToolCallsOfSocket(agent(this), ws, reason); }
  override webSocketMessage(ws: WebSocket, message: string | ArrayBuffer): Promise<void> { return events.webSocketMessage(agent(this), ws, message); }
  override webSocketClose(ws: WebSocket, code: number, reason: string, _wasClean: boolean): Promise<void> { return events.webSocketClose(agent(this), ws, code, reason, _wasClean); }
  override webSocketError(ws: WebSocket, error: unknown): Promise<void> { return events.webSocketError(agent(this), ws, error); }
  private readRunRowOrNull(runId: string) { return runs.readRunRowOrNull(agent(this), runId); }
  private readRunRowOrThrow(runId: string) { return runs.readRunRowOrThrow(agent(this), runId); }
  private materializeRunRecordOrNull(runId: string): RunRecord | null { return runs.materializeRunRecordOrNull(agent(this), runId); }
  private materializeRunRecord(runId: string): RunRecord { return runs.materializeRunRecord(agent(this), runId); }
  private recordTerminalRunAnalytics(runId: string, defaultModel?: string): void { return runs.recordTerminalRunAnalytics(agent(this), runId, defaultModel); }
  private emitTerminalRunAnalytics(runId: string, defaultModel?: string): Promise<void> | void { return runs.emitTerminalRunAnalytics(agent(this), runId, defaultModel); }
  private materializeRunRecordFromRow(row: NonNullable<ReturnType<AgentDO["readRunRowOrNull"]>>, cfg: AgentConfig, inputRows?: Parameters<typeof runs.materializeRunRecordFromRow>[3]): RunRecord { return runs.materializeRunRecordFromRow(agent(this), row, cfg, inputRows); }
  private waitForRunSettlement(runId: string): Promise<RunRecord> { return runs.waitForRunSettlement(agent(this), runId); }
  private notifyRunWaiters(runId: string): void { return runs.notifyRunWaiters(agent(this), runId); }
  private releaseUnusedPreacquiredHint(tenantId: string, hints?: StartRunHints): void { return runs.releaseUnusedPreacquiredHint(agent(this), tenantId, hints); }
  private runSpendLimit(runId: string): number | null { return runs.runSpendLimit(agent(this), runId); }
  private lifetimeRunSpendUsd(exceptRunId?: string): number { return runs.lifetimeRunSpendUsd(agent(this), exceptRunId); }
  private runOutputSchemaRetries(runId: string): number | null { return runs.runOutputSchemaRetries(agent(this), runId); }
  runOrigin(runId: string): Record<string, unknown> | undefined { return runs.runOrigin(agent(this), runId); }
  private runActor(runId: string): string | undefined { return runs.runActor(agent(this), runId); }
  private followerIdsFor(runId: string): string[] { return runs.followerIdsFor(agent(this), runId); }
  private finalizeFollowers(primaryRecord: RunRecord, followerIds: string[]): void { return runs.finalizeFollowers(agent(this), primaryRecord, followerIds); }
  private expirePendingInputRow(inp: { id: string; run_id: string }): boolean { return runs.expirePendingInputRow(agent(this), inp); }
  private enqueueOrRunPi(body: StartRunInput, hints?: StartRunHints, sessionBudgetUsd?: number): Promise<RunRecord> { return runs.enqueueOrRunPi(agent(this), body, hints, sessionBudgetUsd); }
  private drainRunQueue(): Promise<void> { return runs.drainRunQueue(agent(this)); }
  private executeSingleRunWithLease(runId: string, prompt: string, outputSchema: Record<string, unknown> | null, maxSteps: number, keyScope: string | null, batchedFollowerIds: string[]): Promise<void> { return runs.executeSingleRunWithLease(agent(this), runId, prompt, outputSchema, maxSteps, keyScope, batchedFollowerIds); }
  private logRunLifecycle(runId: string, event: string, code?: string): void { return runs.logRunLifecycle(agent(this), runId, event, code); }
  private watchableRuns(): Array<{ id: string; status: string; started_at: number }> { return runs.watchableRuns(agent(this)); }
  private reportStalledRuns(now: number): void { return runs.reportStalledRuns(agent(this), now); }
  protected queueRunReport(runId: string, seq: number, event: string, at: number, error: unknown): void { return runs.queueRunReport(agent(this), runId, seq, event, at, error); }
  protected flushRunReports(): Promise<void> { return runs.flushRunReports(agent(this)); }
  private scheduleNextAlarm(): Promise<void> { return maintenance.scheduleNextAlarm(agent(this)); }
  private hasDuePeriodicWork(now: number, cfg: AgentConfig): Promise<boolean> { return maintenance.hasDuePeriodicWork(agent(this), now, cfg); }
  private startAlarmJobs(): void { return maintenance.startAlarmJobs(agent(this)); }
  private migrateLegacyJobs(): void { return maintenance.migrateLegacyJobs(agent(this)); }
  override alarm(): Promise<void> { return maintenance.alarm(agent(this)); }
  private failRunsForCrashLoop(strikes: number): Promise<void> { return maintenance.failRunsForCrashLoop(agent(this), strikes); }
  private runAlarmJob(job: AlarmJob, generation: number): Promise<AlarmJobOutcome> { return maintenance.runAlarmJob(agent(this), job, generation); }
  private pushMaintenanceJob(id: string, fn: string, payload?: unknown, time: number = Date.now()): Promise<void> { return maintenance.pushMaintenanceJob(agent(this), id, fn, payload, time); }
  private setMaintenanceMarker(key: "last_dreamed_seq" | "last_idle_compacted_seq", seq: number): void { return maintenance.setMaintenanceMarker(agent(this), key, seq); }
  private hasQueuedRun(): boolean { return maintenance.hasQueuedRun(agent(this)); }
  private trackAuxiliaryWork<T>(fn: () => Promise<T>): Promise<T> { return maintenance.trackAuxiliaryWork<T>(agent(this), fn); }
  private persistMaintenanceFailure(kind: "dream" | "idle_compact"): void { return maintenance.persistMaintenanceFailure(agent(this), kind); }
  private clearMaintenanceFailure(kind: "dream" | "idle_compact"): void { return maintenance.clearMaintenanceFailure(agent(this), kind); }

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
  private runDreamJob(): Promise<void> { return maintenance.runDreamJob(agent(this)); }
  private runIdleCompactionJob(payload: unknown): Promise<void> { return maintenance.runIdleCompactionJob(agent(this), payload); }
  private runPeriodicTasks(): Promise<void> { return maintenance.runPeriodicTasks(agent(this)); }
  private deliverDueAppWebhooks(now: number, stopping: () => boolean): Promise<void> { return delivery.deliverDueAppWebhooks(agent(this), now, stopping); }
  private fetchStoredEvents(afterSeq: number, runIdFilter: string | null): AgentEventRecord[] { return events.fetchStoredEvents(agent(this), afterSeq, runIdFilter); }
  initAgent(incoming: Partial<Omit<AgentConfig, "compactOnIdle" | "toolIdentity" | "browser" | "search" | "builtinTools" | "network" | "webTools" | "workspace" | "sandbox" | "delegateRoster" | "instanceType" | "egressSecrets" | "history">> & {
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
    }, initialRun?: { input: StartRunInput; hints?: StartRunHints }): Promise<{ config: AgentConfig; created: boolean; run?: RunRecord }> { return lifecycle.initAgent(agent(this), incoming, initialRun); }
  private syncIndexedModel(config: AgentConfig): Promise<void> { return lifecycle.syncIndexedModel(agent(this), config); }
  updateModelIfIdle(concreteModel: string, expectedModel: string, keyScope?: string | null, followsDefault?: boolean): Promise<{ model: string; keyScope?: string | null; changed: boolean }> { return lifecycle.updateModelIfIdle(agent(this), concreteModel, expectedModel, keyScope, followsDefault); }
  updateSpendLimitIfIdle(scope: { tenantId: string; agentId: string }, spendLimitUsd: number, expectedSpendLimitUsd: number) { return lifecycle.updateSpendLimitIfIdle(agent(this), scope, spendLimitUsd, expectedSpendLimitUsd); }
  seedFork(payload: {
    config: AgentConfig;
    followsDefault?: boolean;
    piEntries: EntryRecord[];
    entryMeta?: ForkEntryMeta[];
    page?: { first: boolean; last: boolean };
  }): Promise<{ seeded: true; followsDefault?: boolean }> { return lifecycle.seedFork(agent(this), payload); }
  importHistory(body: {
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
  }> { return history.importHistory(agent(this), body); }
  private importHistoryLocked(cfg: AgentConfig, body: {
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
  }> { return history.importHistoryLocked(agent(this), cfg, body); }
  getRunActors(): Promise<{ runs: number; actors: Array<string | null> }> { return history.getRunActors(agent(this)); }
  private readSourceImport(key: string): SourceImportProgress | null { return history.readSourceImport(agent(this), key); }
  private writeSourceImport(key: string, progress: SourceImportProgress): void { return history.writeSourceImport(agent(this), key, progress); }
  private appendSourceHistory(cfg: AgentConfig, sourceId: string, key: string, progress: SourceImportProgress, currentCount: number): Promise<{ imported: number; messageCount: number }> { return history.appendSourceHistory(agent(this), cfg, sourceId, key, progress, currentCount); }
  getOpsRunStats(fromMs: number, untilMs: number): Promise<{
    responses: number;
    endUsers: number;
    lastAt: number | null;
  }> { return ops.getOpsRunStats(agent(this), fromMs, untilMs); }
  getState(defaultModel?: string): Promise<
    AgentConfig & {
      followsDefault?: true;
      status: "running" | "idle";
      activeRunId: string | null;
      messageCount: number;
      lastRun: RunRecord | null;
      /** With the `history` builtin: what its index holds, and the SQLite rows written to build it. */
      historyIndex?: { messages: number; scannedThrough: number; rowsWritten: number };
    }
  > { return lifecycle.getState(agent(this), defaultModel); }
  notifyCompatWatchers(): Promise<number> { return events.notifyCompatWatchers(agent(this)); }
  warm(persist = false): Promise<{ configured: boolean }> { return lifecycle.warm(agent(this), persist); }
  startSessionRun(body: StartRunInput, hints: StartRunHints | undefined, sessionBudgetUsd: number): Promise<RunRecord> { return runs.startSessionRun(agent(this), body, hints, sessionBudgetUsd); }
  respondToToolCall(toolCallId: string, expect: "client_result" | "approval", body: { approved?: boolean; answer?: unknown; wait?: boolean; message?: string } | null): Promise<{ ok: true; run: RunRecord } | { ok: false; reason: "not_waiting" | "not_client" | "no_confirmation" | "refused" }> { return runs.respondToToolCall(agent(this), toolCallId, expect, body); }
  startRun(body: StartRunInput, hints?: StartRunHints, sessionBudgetUsd?: number): Promise<RunRecord> { return runs.startRun(agent(this), body, hints, sessionBudgetUsd); }
  startDelegatedRun(body: StartRunInput, parent: { agentId: string; taskId: number; tenantId: string }): Promise<RunRecord> { return runs.startDelegatedRun(agent(this), body, parent); }
  watchChildRun(runId: string, parent: { agentId: string; taskId: number; tenantId: string }): Promise<RunRecord> { return delegation.watchChildRun(agent(this), runId, parent); }
  private watchRunForParent(runId: string, parent: { agentId: string; taskId: number }, tenantId: string): void { return delegation.watchRunForParent(agent(this), runId, parent, tenantId); }

  private parentNotifyDrain: Promise<void> | null = null;
  /**
   * Whether `parked_waits` / `parent_notifications` may hold a row. False once a probe found them empty and set
   * true by every write, so an agent that never delegated costs no SQL read per alarm decision (an empty-table
   * probe still counts as a row read on Cloudflare's meter).
   */
  private mayHaveParkedWaits = true;
  private mayHaveParentNotifications = true;
  private parkedWaitsExist(): boolean { return delegation.parkedWaitsExist(agent(this)); }
  private parentNotificationsExist(): boolean { return delegation.parentNotificationsExist(agent(this)); }
  private drainParentNotifications(now = Date.now()): Promise<void> { return delegation.drainParentNotifications(agent(this), now); }
  private deliverParentNotification(row: ParentNotification): Promise<ParentDeliveryOutcome> { return delegation.deliverParentNotification(agent(this), row); }
  listChildAgents(limit = 1000): Promise<Array<{
    id: string;
    childAgentId: string;
    childAgentKey: string;
    parentRunId: string | null;
    status: string;
    result: unknown;
  }>> { return delegation.listChildAgents(agent(this), limit); }
  deliverChildRunSettled(msg: {
    tenantId: string;
    parentTaskId: number;
    runId: string;
    childAgentId: string;
    status: string;
  }): Promise<ParentDeliveryOutcome> { return delegation.deliverChildRunSettled(agent(this), msg); }
  appendPassiveNote(text: string, meta?: Record<string, unknown>): Promise<{ ok: true }> { return runs.appendPassiveNote(agent(this), text, meta); }
  getRun(runId: string, byIdempotencyKey = false): Promise<RunRecord> { return runs.getRun(agent(this), runId, byIdempotencyKey); }
  getRunState(opts?: { since?: number }): Promise<runs.RunStateRead> { return runs.getRunState(agent(this), opts); }
  getRunRepoCommits(runIds: string[]): Promise<Record<string, string>> { return runs.getRunRepoCommits(agent(this), runIds); }
  getRunsWithPendingInputs(): Promise<RunRecord[]> { return runs.getRunsWithPendingInputs(agent(this)); }
  abortRuns(body?: { keepQueued?: boolean; supersedeInputs?: boolean }): Promise<{
    aborted: true;
    cancelledRunIds: string[];
  }> { return runs.abortRuns(agent(this), body); }
  getEvents(opts?: {
    after?: number | "latest";
    runId?: string | null;
  }): Promise<{ events: AgentEventRecord[]; nextAfter: number }> { return events.getEvents(agent(this), opts); }
  private ensureWatchingActiveRun(): void { return runs.ensureWatchingActiveRun(agent(this)); }
  getHistory(opts?: { after?: number; before?: number; limit?: number; usage?: boolean }): Promise<{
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
  }> { return history.getHistory(agent(this), opts); }
  getOpsRunsOverview(limit = 20): Promise<{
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
  }> { return ops.getOpsRunsOverview(agent(this), limit); }
  getOpsHealthStats(opts: { since: number; sequence?: number }): Promise<{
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
  }> { return ops.getOpsHealthStats(agent(this), opts); }
  /**
   * Admin backfill of run follow-up signals over this agent's history (`agent/followup.ts`): counts and run ids only.
   * Null when the agent's tenant is not in RUN_FOLLOWUP_TENANT_IDS. Repeatable: a run is recorded once.
   */
  async runFollowupBackfill(opts: { sample?: number } = {}): Promise<followup.FollowupPass | null> {
    return followup.emitRunFollowups(agent(this), { source: "backfill", sample: opts.sample });
  }
  getOpsTranscriptPage(opts: { runId?: string | null; after?: number; limit?: number }): Promise<{
    tenantId: string;
    run: RunRecord | null;
    messages: Awaited<ReturnType<AgentDO["getHistory"]>>["messages"];
    nextAfter: number;
    done: boolean;
  }> { return ops.getOpsTranscriptPage(agent(this), opts); }
  compactHistory(body?: {
    summary?: string;
    keepLast?: number;
  }): Promise<{ summary: string; upToSeq: number; compactedCount: number }> { return history.compactHistory(agent(this), body); }
  resetContext(body?: {
    summary?: string;
    keepLast?: number;
  }): Promise<{ ok: true; upToSeq: number; summary: string }> { return history.resetContext(agent(this), body); }
  forkAgent(body?: {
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
  }> { return history.forkAgent(agent(this), body); }
  respondToInput(inputId: string, body?: { approved?: boolean; answer?: unknown; wait?: boolean; actor?: string; message?: string }, trustedResponder = false): Promise<RunRecord> { return runs.respondToInput(agent(this), inputId, body, trustedResponder); }
  listSchedules(): Promise<{ schedules: ScheduleRecord[] }> { return schedules.listSchedules(agent(this)); }
  createSchedule(body: {
    id?: string;
    intervalSeconds?: number;
    cron?: string;
    cronExpr?: string;
    timeZone?: string;
    runAt?: string | number;
    enabled?: boolean;
    prompt: string;
  }): Promise<ScheduleRecord> { return schedules.createSchedule(agent(this), body); }
  deleteSchedule(scheduleId: string): Promise<{ deleted: true }> { return schedules.deleteSchedule(agent(this), scheduleId); }
  runWorkflow(body: {
    code: string;
    idempotencyKey?: string;
    wait?: boolean;
  }): Promise<WorkflowRecord> { return workflows.runWorkflow(agent(this), body); }
  getWorkflow(workflowId: string): Promise<WorkflowRecord> { return workflows.getWorkflow(agent(this), workflowId); }
  private readWorkflowRecord(workflowId: string): WorkflowRecord | null { return workflows.readWorkflowRecord(agent(this), workflowId); }
  private writeWorkflowRecord(record: WorkflowRecord): void { return workflows.writeWorkflowRecord(agent(this), record); }
  private executeWorkflowInternal(body: {
      code: string;
      idempotencyKey?: string;
      wait?: boolean;
    }, insideActiveRun: boolean, onStarted?: (record: WorkflowRecord) => void): Promise<WorkflowRecord> { return workflows.executeWorkflowInternal(agent(this), body, insideActiveRun, onStarted); }
  triggerDream(): Promise<{
    ok: boolean;
    path: string;
    commit: string;
    summary: string;
  }> { return maintenance.triggerDream(agent(this)); }
  private waitForAllBillableWork(): Promise<void> { return maintenance.waitForAllBillableWork(agent(this)); }
  sandboxPolicySupport(): Promise<{ version: number }> { return lifecycle.sandboxPolicySupport(agent(this)); }
  historySupport(): Promise<{ version: number }> { return lifecycle.historySupport(agent(this)); }
  webToolsSupport(): Promise<{ version: number }> { return lifecycle.webToolsSupport(agent(this)); }
  parkedSteerSupport(): Promise<{ version: number }> { return lifecycle.parkedSteerSupport(agent(this)); }
  private assertNotDeleting(): void { return deletion.assertNotDeleting(agent(this)); }

  private static deletionMarked(sql: SqlStorage): boolean {
    return sql.exec("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'agent_deletion'").toArray().length > 0;
  }
  agentDeletionSupport(): Promise<{ version: number }> { return deletion.agentDeletionSupport(agent(this)); }
  private readDeletion(): AgentDeletionRecord | null { return deletion.readDeletion(agent(this)); }
  private writeDeletion(record: AgentDeletionRecord): void { return deletion.writeDeletion(agent(this), record); }
  private requireDeletion(): AgentDeletionRecord { return deletion.requireDeletion(agent(this)); }
  beginDeletion(input: { v: 1; tenantId: string; agentId: string; instanceId: string; requestedAt: number; keepRepo?: boolean }): Promise<AgentDeletionRecord> { return deletion.beginDeletion(agent(this), input); }
  getDeletion(): Promise<AgentDeletionRecord | null> { return deletion.getDeletion(agent(this)); }
  deletionCloseSessions(): Promise<{ v: 1; cancelledRunIds: string[] }> { return deletion.deletionCloseSessions(agent(this)); }
  private flushOwedSettlements(): Promise<void> { return deletion.flushOwedSettlements(agent(this)); }
  deletionFlushSettlements(): Promise<{ v: 1; flushed: true }> { return deletion.deletionFlushSettlements(agent(this)); }
  deletionListVms(): Promise<{ v: 1; vmIds: string[] }> { return deletion.deletionListVms(agent(this)); }
  deletionStopVm(vmId: string): Promise<{ v: 1; vmId: string; state: string }> { return deletion.deletionStopVm(agent(this), vmId); }
  deletionWipe(): Promise<{ v: 1; wipedAt: number }> { return deletion.deletionWipe(agent(this)); }
  deletionFinish(): Promise<{ v: 1; completedAt: number }> { return deletion.deletionFinish(agent(this)); }
  private resetAfterWipe(): void { return deletion.resetAfterWipe(agent(this)); }
  override fetch(request: Request): Promise<Response> { return events.fetch(agent(this), request); }
}
