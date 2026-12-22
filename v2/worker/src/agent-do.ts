import { apiError } from "./lib/error-codes.ts";
import { getTenantStub } from "./tenant-rpc.ts";
import { readSessionStatus } from "./v3/status.ts";
import { DurableObject } from "cloudflare:workers";
import { AlarmJobs } from "./lib/alarm-jobs.ts";
import { singleFlight } from "./lib/reliable.ts";
import { PiAgentEngine } from "./pi/agent-engine.ts";
import { replayPoints } from "./pi/replay-history.ts";
import { prepareRecordedCase } from "./evals/replay.ts";
import type { AgentConfig, AgentEventRecord, Env, QueueMessagePayload, RunRecord, ScheduleRecord, StartRunHints, StartRunInput } from "./types.ts";
import type { WorkflowRecord } from "./workflows.ts";
import type { AgentDeletionRecord } from "./agent-deletion-record.ts";
import type { MemoryMountsState } from "./memory-stores.ts";
import type { WorkspaceSetupResult, WorkspaceSetupStep } from "./agent/shared.ts";
import type { Agent } from "./agent/context.ts";
import * as delegation from "./agent/delegation.ts";
import * as deletion from "./agent/deletion.ts";
import * as delivery from "./agent/delivery.ts";
import * as dreams from "./agent/dreams.ts";
import * as events from "./agent/events.ts";
import * as followup from "./agent/followup.ts";
import * as goalEval from "./agent/goal-eval.ts";
import * as history from "./agent/history.ts";
import * as lifecycle from "./agent/lifecycle.ts";
import * as maintenance from "./agent/maintenance.ts";
import * as ops from "./agent/ops.ts";
import { readFailedCalls } from "./ops-transcripts.ts";
import * as runs from "./agent/runs.ts";
import * as schedules from "./agent/schedules.ts";
import * as storage from "./agent/storage.ts";
import * as workflows from "./agent/workflows.ts";
import * as workspace from "./agent/workspace.ts";
import type { HeldWorkflowCall, LiveChildWaiter } from "./agent/workflow-waits.ts";
import * as swarmBatch from "./swarm/batch-engine.ts";
import type { GitArtifactInput } from "./lib/run-artifacts.ts";
import { readSamples } from "./evals/mine.ts";
import * as improvements from "./evals/improvement-store.ts";
import * as suggestions from "./evals/suggestion-store.ts";
import * as evalStore from "./evals/store.ts";

export { getAgentStub } from "./agent/shared.ts";

function agent(self: AgentDO): Agent {
  return self as unknown as Agent;
}

export class AgentDO extends DurableObject<Env> {
  evaluateToolGoals(runId: string, specs: Parameters<typeof goalEval.evaluateToolGoals>[2]): ReturnType<typeof goalEval.evaluateToolGoals> {
    return goalEval.evaluateToolGoals(agent(this), runId, specs);
  }

  async vaultResealStep(input: import("./lib/vault-reseal.ts").ResealInput) {
    const { vaultResealStep } = await import("./lib/vault-reseal.ts");
    return vaultResealStep(this.ctx.storage, this.env, "AgentDO", input, table => { if (table === "config") this.cachedConfig = null; });
  }

  private sqlReady = false;
  private cachedConfig: AgentConfig | null = null;
  private preRunHints = new Map<string, StartRunHints & { refreshSlot?: boolean }>();
  private readonly enqueuingRuns = new Set<string>();
  private readonly enqueuingRetryState = new Map<string, { attempts: number; nextRetryAt: number }>();
  private activeRunId: string | null = null;
  private firstRunReportSeq: number | null = null;
  private runReportDrain: Promise<void> | null = null;
  private runReportAgain = false;
  private queueDrain: Promise<void> | null = null;
  /** An `importHistory` call is between its first and last await (two at once could append a source twice). */
  private importingHistory = false;
  private inputResumeWork: Promise<RunRecord> | null = null;
  private readonly auxiliaryWork = new Set<Promise<unknown>>();
  private readonly outlivingWebhookWork = new Set<Promise<void>>();
  /** Workflows executing in this isolate. A `running` row not in here was cut off by a restart. */
  private readonly activeWorkflows = new Set<string>();
  /** Host-held external workflow calls (HTTP/MCP/bash/commit) that may outlive sandbox teardown (`slow_call`). */
  private readonly heldCalls = new Map<string, HeldWorkflowCall>();
  /** In-memory `child_run` inline waiters awaiting signal delivery before child threshold expiry. */
  private readonly liveChildWaiters = new Map<string, LiveChildWaiter>();
  /** Bounded buffer of early ChildRunSettled payloads for races where child settles before parent awaits. */
  private readonly recentChildSettlements = new Map<string, { payload: Record<string, unknown>; at: number }>();
  /** Callers awaiting settlement of an active workflow. */
  private readonly workflowWaiters = new Map<
    string,
    Array<{ resolve: (rec: WorkflowRecord) => void; reject: (err: unknown) => void }>
  >();
  /** Set for good once a deletion begins: the marker is persisted (`agent_deletion`), so it survives eviction. */
  private destroying = AgentDO.deletionMarked(this.ctx.storage.sql);
  private storageGeneration = 0;
  private runWaiters = new Map<string, Array<{ resolve: (rec: RunRecord) => void; reject: (err: unknown) => void }>>();
  private lastDreamedSeq = 0;
  private lastIdleCompactedSeq = 0;
  private lastEventSeq = 0;
  private eventSeqReservedUntil = 0;
  private eventSeqLoaded = false;
  private ephemeralEvents: AgentEventRecord[] = [];
  private runChanges = runs.newRunChangeTracker();
  private readonly lastRunActivityAt = new Map<string, number>();
  private repoProvisioning?: Promise<{ repoId: string; lineage: string; branch: string }>;
  private readonly lineageCreation = singleFlight<string, { lineage: string; defaultRef: string; commit: string }>();
  private piEngine: PiAgentEngine | null = null;
  private periodicRanInAlarm = false;
  /** The object's one alarm, shared by pi's wake and camelRun's periodic and maintenance jobs. */
  private readonly alarmJobs = new AlarmJobs(this.ctx.storage, {
    onDrop: (job, failures, error) => maintenance.onAlarmJobDropped(agent(this), job, failures, error),
    onRepeatedFailure: (job, failures, error) => storage.reportAlarmJobFailure(agent(this), "alarm_job_failing", job, failures, error),
    // Dream and idle compaction wait on a model call; one that never returns still counts toward the drop.
    countAttemptsBeforeRun: (job) => maintenance.COUNTED_ATTEMPT_FNS.has(job.fn),
  });
  private ensurePiEngine(): PiAgentEngine { return storage.ensurePiEngine(agent(this)); }
  private ensureSql(): void { return storage.ensureSql(agent(this)); }
  private readConfigOrNull(): AgentConfig | null { return storage.readConfigOrNull(agent(this)); }
  isForkSeeding(): boolean { return storage.isForkSeeding(agent(this)); }
  private requireConfig(): AgentConfig { return storage.requireConfig(agent(this)); }
  private writeConfig(cfg: AgentConfig): void { return storage.writeConfig(agent(this), cfg); }
  enqueueOutboundDelivery(message: QueueMessagePayload): Promise<{ id: string }> { return delivery.enqueueOutboundDelivery(agent(this), message); }
  registerChannelReplyOnRunComplete(runId: string, template: Omit<Extract<QueueMessagePayload, { kind: "channel_reply" }>, "replyText">): Promise<{ queued: boolean }> { return delivery.registerChannelReplyOnRunComplete(agent(this), runId, template); }
  private hasReconcilablePendingChannelReplies(): boolean { return delivery.hasReconcilablePendingChannelReplies(agent(this)); }
  private reconcilePendingChannelReplies(scheduleAlarm = true, now = Date.now()): number { return delivery.reconcilePendingChannelReplies(agent(this), scheduleAlarm, now); }

  // ---- Channel turns: the ChannelDO watches its runs ----

  private mayHaveChannelWatches = true;
  private channelProgress = new Map<string, { text: string; status?: string; lastPush: number; timer: boolean }>();
  bindChannel(input: Parameters<typeof delivery.bindChannel>[1]): Promise<{ channel: { id: string; kind: string } | null }> { return delivery.bindChannel(agent(this), input); }
  watchRunForChannel(runId: string, watcher: { channelId: string; tenantId: string }): Promise<{ status: string }> { return delivery.watchRunForChannel(agent(this), runId, watcher); }
  setMemoryMounts(state: MemoryMountsState): Promise<void> { return workspace.setMemoryMounts(agent(this), state); }
  syncMemoryMounts(reason: "turn_start" | "turn_end"): Promise<{ synced: boolean; saved: number; skipped: number }> { return workspace.syncMemoryMounts(agent(this), reason); }
  ensureDefaultMemoryStore(opts?: { mountWorkspace?: boolean }): ReturnType<typeof workspace.ensureDefaultMemoryStore> { return workspace.ensureDefaultMemoryStore(agent(this), opts); }

  private memorySync: Promise<unknown> = Promise.resolve();
  /** 1: this code takes `githubRepos` in `initAgent` (the Worker checks before sending it). */
  githubReposVersion(): 1 { return 1; }
  /** 1: this code takes `githubRepos[].credential` references (older code would store such a repo without a token). */
  githubRepoCredentialsVersion(): 1 { return 1; }
  /** 1: this code isolates `githubRepos[].readOnly` tokens and omits `GH_TOKEN`. */
  githubRepoReadOnlyVersion(): 1 { return 1; }
  runWorkspaceSetup(steps: WorkspaceSetupStep[]): Promise<{ version: 1; results: WorkspaceSetupResult[] }> { return workspace.runWorkspaceSetup(agent(this), steps); }
  workspaceGitArtifact(input: GitArtifactInput): Promise<{ version: 1; exitCode: number | null; stdout: string; stderr: string }> { return workspace.workspaceGitArtifact(agent(this), input); }

  private setupChain: Promise<unknown> = Promise.resolve();
  ensureAgentRepository(): ReturnType<typeof workspace.ensureAgentRepository> { return workspace.ensureAgentRepository(agent(this)); }
  commitSessionUpload(puts: Parameters<typeof workspace.commitSessionUpload>[1]): Promise<string> {
    return workspace.commitSessionUpload(agent(this), puts);
  }
  protected createReservedLineage(): Promise<{ lineage: string; defaultRef: string; commit: string }> { return workspace.createReservedLineage(agent(this)); }
  ensureAgentLineage(): Promise<{ lineage: string; branch: string }> { return workspace.ensureAgentLineage(agent(this)); }
  private syncWorkspaceAccess(lineage: string): Promise<void> { return workspace.syncWorkspaceAccess(agent(this), lineage); }
  private resolveAgentRepository(): ReturnType<typeof workspace.resolveAgentRepository> { return workspace.resolveAgentRepository(agent(this)); }
  private recordAndBroadcastEvent(runId: string | null, type: string, data: Record<string, unknown>): AgentEventRecord { return events.recordAndBroadcastEvent(agent(this), runId, type, data); }
  deliverToolCallback(msg: Parameters<typeof events.deliverToolCallback>[1]): ReturnType<typeof events.deliverToolCallback> { return events.deliverToolCallback(agent(this), msg); }
  override webSocketMessage(ws: WebSocket, message: string | ArrayBuffer): Promise<void> { return events.webSocketMessage(agent(this), ws, message); }
  override webSocketClose(ws: WebSocket, code: number, reason: string, _wasClean: boolean): Promise<void> { return events.webSocketClose(agent(this), ws, code, reason, _wasClean); }
  override webSocketError(ws: WebSocket, error: unknown): Promise<void> { return events.webSocketError(agent(this), ws, error); }
  private recordTerminalRunAnalytics(runId: string, defaultModel?: string): void { return runs.recordTerminalRunAnalytics(agent(this), runId, defaultModel); }
  runOrigin(runId: string): Record<string, unknown> | undefined { return runs.runOrigin(agent(this), runId); }
  private expirePendingInputRow(inp: { id: string; run_id: string }): boolean { return runs.expirePendingInputRow(agent(this), inp); }
  private enqueueOrRunPi(body: StartRunInput, hints?: StartRunHints, sessionBudgetUsd?: number): Promise<RunRecord> { return runs.enqueueOrRunPi(agent(this), body, hints, sessionBudgetUsd); }
  private drainRunQueue(): Promise<void> { return runs.drainRunQueue(agent(this)); }
  private executeSingleRunWithLease(runId: string, prompt: string, outputSchema: Record<string, unknown> | null, maxSteps: number, keyScope: string | null, batchedFollowerIds: string[]): Promise<void> { return runs.executeSingleRunWithLease(agent(this), runId, prompt, outputSchema, maxSteps, keyScope, batchedFollowerIds); }
  protected queueRunReport(runId: string, seq: number, event: string, at: number, error: unknown): void { return runs.queueRunReport(agent(this), runId, seq, event, at, error); }
  protected flushRunReports(): Promise<void> { return runs.flushRunReports(agent(this)); }
  private scheduleNextAlarm(): Promise<void> { return maintenance.scheduleNextAlarm(agent(this)); }
  override alarm(): Promise<void> { return maintenance.alarm(agent(this)); }
  private runDreamJob(payload?: unknown): Promise<void> { return maintenance.runDreamJob(agent(this), payload); }
  private runIdleCompactionJob(payload: unknown): Promise<void> { return maintenance.runIdleCompactionJob(agent(this), payload); }
  private runPeriodicTasks(): Promise<void> { return maintenance.runPeriodicTasks(agent(this)); }
  private hasExperiments = false;
  async canUndoApply(id: string) {
    const { hasUndo } = await import("./agent/config-undo.ts");
    return hasUndo(this.ctx.storage.sql, id);
  }
  async reviewExperiment(tenantId: string, key: string, id?: string) {
    return lifecycle.reviewExperiment(agent(this), tenantId, key, id);
  }
  confirmExperiment(tenantId: string, key: string, patch: import("./lib/config-overrides.ts").ConfigOverrides, promote: boolean, id: string, base: lifecycle.Revision) {
    return lifecycle.confirmExperiment(agent(this), tenantId, key, patch, promote, id, base);
  }
  undoApply(tenantId: string, id: string) { return lifecycle.undoApply(agent(this), tenantId, id); }

  // A pre-upgrade tenant can still dispatch v2 writes to a pending session.
  private initializing = 0;
  private beginInit() {
    if (this.ctx.storage.kv.get("v3:abandoned")) {
      throw apiError("session_creation_pending", "Session preparation expired");
    }
    this.initializing++;
  }

  async initAgent(incoming: lifecycle.InitAgentIncoming, initialRun?: { input: StartRunInput; hints?: StartRunHints }): ReturnType<typeof lifecycle.initAgent> {
    this.beginInit();
    try {
      return await lifecycle.initAgent(agent(this), incoming, initialRun);
    } finally {
      this.initializing--;
    }
  }

  // Serialize takeover with init, including a delayed dispatch after this object is evicted.
  async abandonV3Preparation(): Promise<boolean> {
    if (this.initializing || this.destroying || this.ctx.storage.kv.get("v3:created")) return false;
    this.ensureSql();
    if (this.readConfigOrNull() || this.ctx.storage.sql.exec("SELECT 1 FROM runs LIMIT 1").toArray().length) return false;
    this.ctx.storage.kv.put("v3:abandoned", true);
    return true;
  }

  // Persist proof only after initialization and the same credential checks as the Worker.
  async initV3Session(requestHash: string, ...args: Parameters<AgentDO["initAgent"]>) {
    this.beginInit();
    try {
      const [incoming, initialRun] = args;
      const result = await lifecycle.initAgent(agent(this), incoming, initialRun, undefined, async config => {
        // Finish required attachments before executing a prompt. If the reply is
        // lost, recovery must not need to replay either the prompt or attachment.
        if (incoming.egressSecrets !== undefined || incoming.credentials !== undefined) {
          const { assertCredentialsConfirmed } = await import("./credentials/native.ts");
          assertCredentialsConfirmed(config, incoming.egressSecrets ?? [], incoming.credentials);
        }
        if (config.historyStores?.length) {
          const { syncAgentHistoryStores } = await import("./agent/config-upsert.ts");
          await syncAgentHistoryStores(this.env, config.tenantId, getTenantStub(this.env, config.tenantId),
            config.id, config.key, undefined, config.historyStores);
        }
      });
      this.ctx.storage.kv.put("v3:created", requestHash);
      return result;
    } finally {
      this.initializing--;
    }
  }

  // A lost RPC reply can arrive while init is still running. Neither publish nor roll back then.
  async hasV3SessionReceipt(requestHash: string): Promise<boolean | null> {
    if (this.initializing) return null;
    return !this.destroying && this.ctx.storage.kv.get("v3:created") === requestHash;
  }

  updateModelIfIdle(concreteModel: string, expectedModel: string, keyScope?: string | null, followsDefault?: boolean): Promise<{ model: string; keyScope?: string | null; changed: boolean }> { return lifecycle.updateModelIfIdle(agent(this), concreteModel, expectedModel, keyScope, followsDefault); }
  updateSpendLimitIfIdle(scope: { tenantId: string; agentId: string }, spendLimitUsd: number, expectedSpendLimitUsd: number) { return lifecycle.updateSpendLimitIfIdle(agent(this), scope, spendLimitUsd, expectedSpendLimitUsd); }
  seedFork(payload: Parameters<typeof lifecycle.seedFork>[1]): Promise<{ seeded: true }> { return lifecycle.seedFork(agent(this), payload); }
  importHistory(body: history.ImportHistoryBody): Promise<history.ImportHistoryResult> { return history.importHistory(agent(this), body); }
  searchTranscript(args: Parameters<typeof history.searchTranscript>[1]): ReturnType<typeof history.searchTranscript> { return history.searchTranscript(agent(this), args); }
  readTranscript(args: Parameters<typeof history.readTranscript>[1]): ReturnType<typeof history.readTranscript> { return history.readTranscript(agent(this), args); }
  getRunActors(): Promise<{ runs: number; actors: Array<string | null> }> { return history.getRunActors(agent(this)); }
  getOpsRunStats(fromMs: number, untilMs: number): ReturnType<typeof ops.getOpsRunStats> { return ops.getOpsRunStats(agent(this), fromMs, untilMs); }
  getState(defaultModel?: string): ReturnType<typeof lifecycle.getState> { return lifecycle.getState(agent(this), defaultModel); }
  notifyCompatWatchers(): Promise<number> { return events.notifyCompatWatchers(agent(this)); }
  warm(persist = false): Promise<{ configured: boolean }> { return lifecycle.warm(agent(this), persist); }
  startSessionRun(body: StartRunInput, hints: StartRunHints | undefined, sessionBudgetUsd: number): Promise<RunRecord> { return runs.startSessionRun(agent(this), body, hints, sessionBudgetUsd); }
  respondToToolCall(toolCallId: string, expect: "client_result" | "approval", body: { approved?: boolean; answer?: unknown; wait?: boolean; message?: string } | null, budgetUsd?: number | null, traceParent?: StartRunHints["traceParent"]): Promise<{ ok: true; run: RunRecord } | { ok: false; reason: "not_waiting" | "not_client" | "no_confirmation" | "refused" }> { return runs.respondToToolCall(agent(this), toolCallId, expect, body, budgetUsd, traceParent); }
  startRun(body: StartRunInput, hints?: StartRunHints, sessionBudgetUsd?: number): Promise<RunRecord> { return runs.startRun(agent(this), body, hints, sessionBudgetUsd); }
  startDelegatedRun(body: StartRunInput, parent: { agentId: string; taskId: number; tenantId: string }): Promise<RunRecord> { return runs.startDelegatedRun(agent(this), body, parent); }
  waitForChildRun(runId: string) { this.ensureSql(); return runs.waitForRunSettlement(agent(this), runId); }
  watchChildRun(runId: string, parent: { agentId: string; taskId: number; tenantId: string }): Promise<RunRecord> { return delegation.watchChildRun(agent(this), runId, parent); }

  private parentNotifyDrain: Promise<void> | null = null;
  /**
   * Whether `parked_waits` / `parent_notifications` may hold a row. False once a probe found them empty and set
   * true by every write, so an agent that never delegated costs no SQL read per alarm decision (an empty-table
   * probe still counts as a row read on Cloudflare's meter).
   */
  private mayHaveParkedWaits = true;
  private mayHaveParentNotifications = true;
  getRunChildren(runId: string, costUsd: number) { return delegation.getRunChildren(agent(this), runId, costUsd); }
  // V2-L74: check the child itself. A spawn handle can still say running long after the child settled.
  async childWorkspace() {
    this.ensureSql();
    const { branch, repoId, lineage } = this.requireConfig();
    const sql = this.ctx.storage.sql;
    const activeRunId = sql.exec<{ id: string }>(
      "SELECT id FROM runs WHERE status = 'running' AND batched_into IS NULL LIMIT 1",
    ).toArray()[0]?.id;
    const lastRunId = sql.exec<{ id: string }>("SELECT id FROM runs ORDER BY rowid DESC LIMIT 1").toArray()[0]?.id;
    return { branch, repoId, lineage, activeRunId, lastRunId };
  }
  childRunUsage(runId: string) { return delegation.childRunUsage(agent(this), runId); }
  listChildAgents(limit = 1000): ReturnType<typeof delegation.listChildAgents> { return delegation.listChildAgents(agent(this), limit); }
  archiveChildAgent(handleId: string): ReturnType<typeof delegation.archiveChildAgent> { return delegation.archiveChildAgent(agent(this), handleId); }
  deliverChildRunSettled(msg: Parameters<typeof delegation.deliverChildRunSettled>[1]): ReturnType<typeof delegation.deliverChildRunSettled> { return delegation.deliverChildRunSettled(agent(this), msg); }
  appendPassiveNote(text: string, meta?: Record<string, unknown>): Promise<{ ok: true }> { return runs.appendPassiveNote(agent(this), text, meta); }
  async otelTrace(tenantId: string, runId: string): Promise<string> {
    const cfg = this.requireConfig();
    if (cfg.tenantId !== tenantId) throw new Error("Invalid trace scope");
    const { encodeRunTrace } = await import("./otel-encoder.ts");
    return encodeRunTrace(this.ctx.storage.sql, tenantId, cfg.id, runId);
  }
  replayPoints(runId: string) {
    this.ensureSql();
    return replayPoints(this.ctx.storage.sql, runId);
  }
  recordedCase(tenantId: string, runId: string, cut: { turn?: number; atSeq?: number }, overrides: Parameters<typeof prepareRecordedCase>[4]) {
    return prepareRecordedCase(agent(this), tenantId, runId, cut, overrides);
  }
  async v3RunTitles(ids: string[]) {
    this.ensureSql();
    return this.ctx.storage.sql.exec<{ id: string; title: string | null }>(
      "SELECT id, title FROM runs WHERE id IN (SELECT value FROM json_each(?))", JSON.stringify(ids),
    ).toArray();
  }
  async getV3Handoffs(ids: string[]) {
    this.ensureSql();
    return this.ctx.storage.sql.exec<{ id: string; handoff_json: string }>(
      "SELECT id, handoff_json FROM runs WHERE id IN (SELECT value FROM json_each(?)) AND handoff_json IS NOT NULL",
      JSON.stringify(ids),
    ).toArray();
  }
  getRun(runId: string, byIdempotencyKey = false, responseOffset?: number): Promise<RunRecord> { return runs.getRun(agent(this), runId, byIdempotencyKey, responseOffset); }
  async getSessionStatus() { return readSessionStatus(agent(this)); }
  getRunState(opts?: { since?: string }): Promise<runs.RunStateRead> { return runs.getRunState(agent(this), opts); }
  getRunRepoCommits(runIds: string[]): Promise<Record<string, string>> { return runs.getRunRepoCommits(agent(this), runIds); }
  getRunsWithPendingInputs(): Promise<RunRecord[]> { return runs.getRunsWithPendingInputs(agent(this)); }
  abortRuns(body?: { keepQueued?: boolean; supersedeInputs?: boolean }): ReturnType<typeof runs.abortRuns> { return runs.abortRuns(agent(this), body ? { keepQueued: body.keepQueued, supersedeInputs: body.supersedeInputs } : undefined); }
  admitQueuedRun(runId: string, hints?: Parameters<typeof runs.admitQueuedRun>[2]): ReturnType<typeof runs.admitQueuedRun> { return runs.admitQueuedRun(agent(this), runId, hints); }
  failQueuedRun(runId: string, code: string, message: string): ReturnType<typeof runs.failQueuedRun> { return runs.failQueuedRun(agent(this), runId, code, message); }
  cancelRun(runId: string): Promise<RunRecord> { return runs.cancelRun(agent(this), runId); }
  getEvents(opts?: Parameters<typeof events.getEvents>[1]): ReturnType<typeof events.getEvents> { return events.getEvents(agent(this), opts); }
  getWorkflowEvents(opts?: Parameters<typeof events.getWorkflowEvents>[1]): ReturnType<typeof events.getWorkflowEvents> { return events.getWorkflowEvents(agent(this), opts); }
  getHistory(opts?: { after?: number; before?: number; limit?: number; usage?: boolean }): ReturnType<typeof history.getHistory> { return history.getHistory(agent(this), opts); }
  getOpsRunsOverview(limit = 20): ReturnType<typeof ops.getOpsRunsOverview> { return ops.getOpsRunsOverview(agent(this), limit); }
  getOpsHealthStats(opts: { since: number; sequence?: number }): ReturnType<typeof ops.getOpsHealthStats> { return ops.getOpsHealthStats(agent(this), opts); }
  /**
   * Admin backfill of run follow-up signals over this agent's history (`agent/followup.ts`): counts and run ids only.
   * Null when the agent's tenant is not in RUN_FOLLOWUP_TENANT_IDS. Repeatable: a run is recorded once.
   */
  async runFollowupBackfill(opts: { sample?: number } = {}): Promise<followup.FollowupPass | null> {
    return followup.emitRunFollowups(agent(this), { source: "backfill", sample: opts.sample });
  }
  getOpsFailedCalls(tenantId: string, runId: string) { return readFailedCalls(this, tenantId, runId); }
  getOpsTranscriptPage(opts: Parameters<typeof ops.getOpsTranscriptPage>[1]): ReturnType<typeof ops.getOpsTranscriptPage> { return ops.getOpsTranscriptPage(agent(this), opts); }
  compactHistory(body?: Parameters<typeof history.compactHistory>[1]): ReturnType<typeof history.compactHistory> { return history.compactHistory(agent(this), body); }
  resetContext(body?: Parameters<typeof history.resetContext>[1]): ReturnType<typeof history.resetContext> { return history.resetContext(agent(this), body); }
  forkAgent(body?: Parameters<typeof history.forkAgent>[1]): ReturnType<typeof history.forkAgent> { return history.forkAgent(agent(this), body); }
  // A separate RPC makes an older, deferred AgentDO fail closed instead of ignoring an extra argument.
  forkSessionWithoutCredentials(body?: Parameters<typeof history.forkAgent>[1]) { return history.forkAgent(agent(this), body, true); }
  respondToInput(inputId: string, body?: { approved?: boolean; answer?: unknown; wait?: boolean; actor?: string; message?: string }, trustedResponder = false, onBehalfOf?: string, traceParent?: StartRunHints["traceParent"]): Promise<RunRecord> { return runs.respondToInput(agent(this), inputId, body, trustedResponder, onBehalfOf, undefined, traceParent); }
  listSchedules(): Promise<{ schedules: ScheduleRecord[] }> { return schedules.listSchedules(agent(this)); }
  createSchedule(body: Parameters<typeof schedules.createSchedule>[1]): Promise<ScheduleRecord> { return schedules.createSchedule(agent(this), body); }
  createWorkflowSchedule(body: schedules.ScheduleBody, runner: NonNullable<workflows.RunWorkflowBody["runnerAuth"]>): Promise<ScheduleRecord> {
    return schedules.createSchedule(agent(this), body, runner);
  }
  deleteSchedule(scheduleId: string): Promise<{ deleted: true }> { return schedules.deleteSchedule(agent(this), scheduleId); }
  runWorkflow(body: workflows.RunWorkflowBody, insideActiveRun = false): Promise<WorkflowRecord> { return workflows.runWorkflow(agent(this), body, insideActiveRun); }
  // A separate RPC prevents an older object silently dropping input during a deferred rollout.
  runWorkflowWithInput(body: workflows.RunWorkflowBody): Promise<WorkflowRecord> { return this.runWorkflow(body); }
  getWorkflow(workflowId: string): Promise<WorkflowRecord> { return workflows.getWorkflow(agent(this), workflowId); }
  listWorkflows(opts?: Parameters<typeof workflows.listWorkflows>[1]) { return workflows.listWorkflows(agent(this), opts); }
  cancelWorkflow(workflowId: string): Promise<WorkflowRecord> { return workflows.cancelWorkflow(agent(this), workflowId); }
  getWorkflowEventPage(workflowId: string, after?: number): workflows.WorkflowEventsPage { return workflows.getWorkflowEventPage(agent(this), workflowId, after); }
  waitWorkflow(workflowId: string, timeoutMs: number): Promise<WorkflowRecord> { return workflows.waitWorkflow(agent(this), workflowId, timeoutMs); }
  resumeWorkflow(workflowId: string, opts?: { budgetUsd?: number | null }): Promise<WorkflowRecord> { return Promise.resolve(workflows.resumeWorkflow(agent(this), workflowId, opts)); }
  resumeIdleWorkflows(newBudgetUsd?: number | null): Promise<{ resumed: number }> { return Promise.resolve(workflows.resumeIdleWorkflows(agent(this), newBudgetUsd)); }
  stopWorkflow(workflowId: string): Promise<{ record: WorkflowRecord; cancelled: boolean }> { return workflows.stopWorkflow(agent(this), workflowId); }
  cancelOpenWorkflows(): Promise<string[]> { return workflows.cancelOpenWorkflows(agent(this)); }
  stopAllWorkflows(): Promise<number> { return Promise.resolve(workflows.stopAllWorkflows(agent(this))); }
  hasOpenWorkflows(): Promise<boolean> { return Promise.resolve(workflows.hasOpenWorkflows(agent(this))); }
  getWorkflowWaits(opts?: Parameters<typeof workflows.getWorkflowWaits>[1]): Promise<ReturnType<typeof workflows.getWorkflowWaits>> { return Promise.resolve(workflows.getWorkflowWaits(agent(this), opts)); }
  respondToWorkflowWait(waitId: string, body?: Parameters<typeof workflows.respondToWorkflowWait>[2], trustedResponder = false, onBehalfOf?: string): ReturnType<typeof workflows.respondToWorkflowWait> { return workflows.respondToWorkflowWait(agent(this), waitId, body, trustedResponder, onBehalfOf); }
  private executeWorkflowInternal(body: workflows.RunWorkflowBody, insideActiveRun: boolean, onStarted?: (record: WorkflowRecord, alarmArmed?: Promise<void>) => void): Promise<WorkflowRecord> { return workflows.executeWorkflowInternal(agent(this), body, insideActiveRun, onStarted); }
  startSwarm(params: Parameters<typeof swarmBatch.startSwarm>[1]): ReturnType<typeof swarmBatch.startSwarm> { return swarmBatch.startSwarm(agent(this), params); }
  getSwarm(opts: Parameters<typeof swarmBatch.getSwarm>[1]): ReturnType<typeof swarmBatch.getSwarm> { return swarmBatch.getSwarm(agent(this), opts); }
  /** Waits on an existing swarm and returns it; never creates one (an idempotent retry with wait: true). */
  waitSwarm(tenantId: string): ReturnType<typeof swarmBatch.waitSwarm> { return swarmBatch.waitSwarm(agent(this), tenantId); }
  getSwarmItem(tenantId: string, index: number): ReturnType<typeof swarmBatch.getSwarmItem> { return swarmBatch.getSwarmItem(agent(this), tenantId, index); }
  cancelSwarm(tenantId: string): ReturnType<typeof swarmBatch.cancelSwarm> { return swarmBatch.cancelSwarm(agent(this), tenantId); }
  /** Compact items settled after a completion cursor (Hosted MCP task_status on swarm: handles). */
  getSwarmCompletions(opts: Parameters<typeof swarmBatch.getSwarmCompletions>[1]): ReturnType<typeof swarmBatch.getSwarmCompletions> { return swarmBatch.getSwarmCompletions(agent(this), opts); }
  /** A page of the swarm's compact item table (Hosted MCP task_result). */
  getSwarmTable(opts: Parameters<typeof swarmBatch.getSwarmTable>[1]): ReturnType<typeof swarmBatch.getSwarmTable> { return swarmBatch.getSwarmTable(agent(this), opts); }
  deleteSwarm(tenantId: string): ReturnType<typeof swarmBatch.deleteSwarm> { return swarmBatch.deleteSwarm(agent(this), tenantId); }
  // Evals (evals/store.ts), on the tenant's `evals:<tenantId>` instance.
  async evalSamples(tenantId: string, ids: string[]) { return readSamples(agent(this), tenantId, ids); }
  async confirmImprovement(tenantId: string, base: improvements.Base, patch: improvements.Patch, id: string) {
    const t = agent(this);
    t.ensureSql();
    const cfg = t.requireConfig();
    await lifecycle.initAgent(t, { id: cfg.id, tenantId, key: cfg.key, ...patch }, undefined, { id, base, patch });
  }
  async evalObservations(target: improvements.Improvement["target"], goal?: string) { return suggestions.observations(agent(this), target, goal); }
  async saveImprovements(items: improvements.Improvement[]) { return improvements.saveImprovements(agent(this), items); }
  async listImprovements(target?: improvements.Improvement["target"], cursor?: string) { return improvements.listImprovements(agent(this), target, cursor); }
  async getImprovement(id: string, revision?: number) { return improvements.readImprovement(agent(this), id, revision); }
  async improvementResult(id: string, runId: string) { return improvements.improvementResult(agent(this), id, runId); }
  confirmReview(review: improvements.Review) { return improvements.reviewImprovement(agent(this), review); }
  async evalSaveDrafts(drafts: Parameters<typeof suggestions.saveDrafts>[1]) { return suggestions.saveDrafts(agent(this), drafts); }
  async evalListDrafts(...args: [target?: Parameters<typeof suggestions.listDrafts>[1], cursor?: string]) { return suggestions.listDrafts(agent(this), ...args); }
  async evalGetDraft(id: string, writing: boolean) { return suggestions.getDraft(agent(this), id, writing); }
  async evalReviewDraft(id: string, decision: suggestions.Decision) { return suggestions.reviewDraft(agent(this), id, decision); }
  async evalCompleted(ids: string[]) { return evalStore.completedRuns(agent(this), ids); }
  async evalSaveSet(slug: string, input: Parameters<typeof evalStore.putEvalSet>[2], expectedVersion: number) {
    return evalStore.putEvalSet(agent(this), slug, input, undefined, expectedVersion);
  }
  async evalPutSet(slug: string, input: Parameters<typeof evalStore.putEvalSet>[2]) { return evalStore.putEvalSet(agent(this), slug, input); }
  evalGetSet(slug: string, version?: number): ReturnType<typeof evalStore.getEvalSet> { return evalStore.getEvalSet(agent(this), slug, version); }
  evalListSets(): ReturnType<typeof evalStore.listEvalSets> { return evalStore.listEvalSets(agent(this)); }
  evalDeleteSet(slug: string): ReturnType<typeof evalStore.deleteEvalSet> { return evalStore.deleteEvalSet(agent(this), slug); }
  evalRegisterRun(input: Parameters<typeof evalStore.registerEvalRun>[1]): ReturnType<typeof evalStore.registerEvalRun> { return evalStore.registerEvalRun(agent(this), input); }
  evalRegisterReplayRun(input: Parameters<typeof evalStore.registerEvalRun>[1]): ReturnType<typeof evalStore.registerEvalRun> { return evalStore.registerEvalRun(agent(this), input); }
  evalStartRun(runId: string, swarmIds: Record<string, string>): ReturnType<typeof evalStore.startEvalRun> { return evalStore.startEvalRun(agent(this), runId, swarmIds); }
  evalFailRun(runId: string, error: { code: string; message: string }, swarmIds: string[]): ReturnType<typeof evalStore.failEvalRun> { return evalStore.failEvalRun(agent(this), runId, error, swarmIds); }
  evalCancelRun(runId: string): ReturnType<typeof evalStore.cancelEvalRun> { return evalStore.cancelEvalRun(agent(this), runId); }
  evalGetRun(runId: string, opts: Parameters<typeof evalStore.readEvalRun>[2]) { return evalStore.readEvalRun(agent(this), runId, opts); }
  evalListRuns(opts: Parameters<typeof evalStore.listEvalRuns>[1]): ReturnType<typeof evalStore.listEvalRuns> { return evalStore.listEvalRuns(agent(this), opts); }
  evalRunVariantResults(runId: string, variant: string): ReturnType<typeof evalStore.getEvalRunVariantResults> { return evalStore.getEvalRunVariantResults(agent(this), runId, variant); }
  triggerDream(): ReturnType<typeof maintenance.triggerDream> { return maintenance.triggerDream(agent(this)); }
  enqueueDreamJob(spec: Parameters<typeof dreams.enqueueDreamJob>[1]): ReturnType<typeof dreams.enqueueDreamJob> { return dreams.enqueueDreamJob(agent(this), spec); }
  cancelLocalDreamJob(jobId: string): ReturnType<typeof dreams.cancelLocalDreamJob> { return dreams.cancelLocalDreamJob(agent(this), jobId); }
  inspectLocalDreamJob(jobId: string): ReturnType<typeof dreams.inspectLocalDreamJob> { return dreams.inspectLocalDreamJob(agent(this), jobId); }

  private static deletionMarked(sql: SqlStorage): boolean {
    return sql.exec("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'agent_deletion'").toArray().length > 0;
  }
  beginDeletion(input: Parameters<typeof deletion.beginDeletion>[1]): Promise<AgentDeletionRecord> { return deletion.beginDeletion(agent(this), input); }
  getDeletion(): Promise<AgentDeletionRecord | null> { return deletion.getDeletion(agent(this)); }
  deletionCloseSessions(): Promise<{ v: 1; cancelledRunIds: string[] }> { return deletion.deletionCloseSessions(agent(this)); }
  deletionFlushSettlements(): Promise<{ v: 1; flushed: true }> { return deletion.deletionFlushSettlements(agent(this)); }
  deletionListVms(): Promise<{ v: 1; vmIds: string[] }> { return deletion.deletionListVms(agent(this)); }
  deletionStopVm(vmId: string): Promise<{ v: 1; vmId: string; state: string }> { return deletion.deletionStopVm(agent(this), vmId); }
  deletionWipe(): Promise<{ v: 1; wipedAt: number }> { return deletion.deletionWipe(agent(this)); }
  deletionFinish(): Promise<{ v: 1; completedAt: number }> { return deletion.deletionFinish(agent(this)); }
  deleteEphemeralNow(input: Parameters<typeof deletion.deleteEphemeralNow>[1]): Promise<{ handedOff: boolean }> { return deletion.deleteEphemeralNow(agent(this), input); }
  override fetch(request: Request): Promise<Response> { return events.fetch(agent(this), request); }
}
