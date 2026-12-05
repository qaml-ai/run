import type { AgentDO } from "../agent-do.ts";
import type { AlarmJobs } from "../lib/alarm-jobs.ts";
import type { SingleFlight } from "../lib/reliable.ts";
import type { PiAgentEngine } from "../pi/agent-engine.ts";
import type { AgentConfig, AgentEventRecord, Env, RunRecord, StartRunHints } from "../types.ts";
import type * as delegation from "./delegation.ts";
import type * as deletion from "./deletion.ts";
import type * as delivery from "./delivery.ts";
import type * as events from "./events.ts";
import type * as history from "./history.ts";
import type * as lifecycle from "./lifecycle.ts";
import type * as maintenance from "./maintenance.ts";
import type * as runs from "./runs.ts";
import type * as storage from "./storage.ts";
import type * as workflows from "./workflows.ts";
import type * as workspace from "./workspace.ts";

/**
 * The AgentDO instance as the functions in `agent/*` see it: its public methods, plus the protected and private
 * members the class keeps. Every function takes it as `t`; the class passes itself (`agent(this)` in
 * `agent-do.ts`). Every method, private ones included, stays on the class as a one-line delegator and is called
 * through `t`, so a subclass override or a test that replaces one on an instance still takes effect.
 */
export type Agent = Omit<AgentDO, never> & AgentInternals;

/** A module function `(t, ...args) => R` as the method `(...args) => R` the class delegates to it. */
type Method<F> = F extends (t: Agent, ...args: infer A) => infer R ? (...args: A) => R : never;

export interface AgentInternals {
  readonly ctx: DurableObjectState;
  readonly env: Env;
  sqlReady: boolean;
  cachedConfig: AgentConfig | null;
  preRunHints: Map<string, StartRunHints & { refreshSlot?: boolean }>;
  activeRunId: string | null;
  firstRunReportSeq: number | null;
  runReportDrain: Promise<void> | null;
  runReportAgain: boolean;
  queueDrain: Promise<void> | null;
  /** An `importHistory` call is between its first and last await (two at once could append a source twice). */
  importingHistory: boolean;
  inputResumeWork: Promise<RunRecord> | null;
  readonly auxiliaryWork: Set<Promise<unknown>>;
  /** Workflows executing in this isolate. A `running` row not in here was cut off by a restart. */
  readonly activeWorkflows: Set<string>;
  /** Set for good once a deletion begins: the marker is persisted (`agent_deletion`), so it survives eviction. */
  destroying: boolean;
  storageGeneration: number;
  runWaiters: Map<string, Array<(rec: RunRecord) => void>>;
  lastDreamedSeq: number;
  lastIdleCompactedSeq: number;
  dreamFailures: number;
  dreamFailedSeq: number;
  dreamRetryAfter: number;
  idleCompactionFailures: number;
  idleCompactionFailedSeq: number;
  idleCompactionRetryAfter: number;
  lastEventSeq: number;
  eventSeqReservedUntil: number;
  eventSeqLoaded: boolean;
  ephemeralEvents: AgentEventRecord[];
  /** Finished run records served to polling (agent/runs.ts getRun), most recently used last. */
  finishedRuns: Map<string, runs.CachedRunRecord>;
  readonly lastRunActivityAt: Map<string, number>;
  repoProvisioning?: Promise<{ repoId: string; lineage: string; branch: string }>;
  /** In-flight creations of the agent's own lineage (workspace.createReservedLineage), by lineage id. */
  readonly lineageCreation: SingleFlight<string, { lineage: string; defaultRef: string; commit: string }>;
  piEngine: PiAgentEngine | null;
  periodicRanInAlarm: boolean;
  /** The object's one alarm, shared by pi's wake and camelRun's periodic and maintenance jobs. */
  readonly alarmJobs: AlarmJobs;
  mayHaveChannelWatches: boolean;
  channelProgress: Map<string, { text: string; status?: string; lastPush: number; timer: boolean }>;
  memorySync: Promise<unknown>;
  setupChain: Promise<unknown>;
  parentNotifyDrain: Promise<void> | null;
  mayHaveParkedWaits: boolean;
  mayHaveParentNotifications: boolean;
  /** Kept in the class: it reads the class's private static backoff constants. */
  recordMaintenanceFailure(kind: "dream" | "idle_compact", agentId: string, seq: number | null, err: unknown): void;
  // Private and protected methods (agent-do.ts keeps a delegator for each):
  reportAlarmJobFailure: Method<typeof storage.reportAlarmJobFailure>;
  ensurePiEngine: Method<typeof storage.ensurePiEngine>;
  ensureSql: Method<typeof storage.ensureSql>;
  readConfigOrNull: Method<typeof storage.readConfigOrNull>;
  assertNotForkSeeding: Method<typeof storage.assertNotForkSeeding>;
  requireConfig: Method<typeof storage.requireConfig>;
  writeConfig: Method<typeof storage.writeConfig>;
  sealStoredHeaders: Method<typeof storage.sealStoredHeaders>;
  configForRpc<T extends AgentConfig>(cfg: T): Promise<T>;
  enqueueAppWebhook: Method<typeof delivery.enqueueAppWebhook>;
  flushPendingChannelReplyInTx: Method<typeof delivery.flushPendingChannelReplyInTx>;
  flushPendingChannelReply: Method<typeof delivery.flushPendingChannelReply>;
  hasReconcilablePendingChannelReplies: Method<typeof delivery.hasReconcilablePendingChannelReplies>;
  reconcilePendingChannelReplies: Method<typeof delivery.reconcilePendingChannelReplies>;
  activeRunStreamsToChannel: Method<typeof delivery.activeRunStreamsToChannel>;
  channelWatchesFor: Method<typeof delivery.channelWatchesFor>;
  queueChannelRunEvent: Method<typeof delivery.queueChannelRunEvent>;
  noteChannelProgress: Method<typeof delivery.noteChannelProgress>;
  readMemoryMounts: Method<typeof workspace.readMemoryMounts>;
  readSetupDone: Method<typeof workspace.readSetupDone>;
  syncWorkspaceAccess: Method<typeof workspace.syncWorkspaceAccess>;
  resolveAgentRepository: Method<typeof workspace.resolveAgentRepository>;
  createReservedLineage: Method<typeof workspace.createReservedLineage>;
  nextEventSeq: Method<typeof events.nextEventSeq>;
  dispatchLiveEvent: Method<typeof events.dispatchLiveEvent>;
  broadcastEphemeralEvent: Method<typeof events.broadcastEphemeralEvent>;
  recordAndBroadcastEvent: Method<typeof events.recordAndBroadcastEvent>;
  raiseCmaSessionWebhooks: Method<typeof events.raiseCmaSessionWebhooks>;
  findSocketForTool: Method<typeof events.findSocketForTool>;
  dispatchWebSocketTool: Method<typeof events.dispatchWebSocketTool>;
  deliverClientToolAnswers: Method<typeof events.deliverClientToolAnswers>;
  failParkedToolCallsOfSocket: Method<typeof events.failParkedToolCallsOfSocket>;
  readRunRowOrNull: Method<typeof runs.readRunRowOrNull>;
  readRunRowOrThrow: Method<typeof runs.readRunRowOrThrow>;
  materializeRunRecordOrNull: Method<typeof runs.materializeRunRecordOrNull>;
  materializeRunRecord: Method<typeof runs.materializeRunRecord>;
  recordTerminalRunAnalytics: Method<typeof runs.recordTerminalRunAnalytics>;
  emitTerminalRunAnalytics: Method<typeof runs.emitTerminalRunAnalytics>;
  materializeRunRecordFromRow: Method<typeof runs.materializeRunRecordFromRow>;
  waitForRunSettlement: Method<typeof runs.waitForRunSettlement>;
  notifyRunWaiters: Method<typeof runs.notifyRunWaiters>;
  releaseUnusedPreacquiredHint: Method<typeof runs.releaseUnusedPreacquiredHint>;
  runSpendLimit: Method<typeof runs.runSpendLimit>;
  lifetimeRunSpendUsd: Method<typeof runs.lifetimeRunSpendUsd>;
  runOutputSchemaRetries: Method<typeof runs.runOutputSchemaRetries>;
  runActor: Method<typeof runs.runActor>;
  followerIdsFor: Method<typeof runs.followerIdsFor>;
  finalizeFollowers: Method<typeof runs.finalizeFollowers>;
  expirePendingInputRow: Method<typeof runs.expirePendingInputRow>;
  enqueueOrRunPi: Method<typeof runs.enqueueOrRunPi>;
  drainRunQueue: Method<typeof runs.drainRunQueue>;
  executeSingleRunWithLease: Method<typeof runs.executeSingleRunWithLease>;
  logRunLifecycle: Method<typeof runs.logRunLifecycle>;
  watchableRuns: Method<typeof runs.watchableRuns>;
  reportStalledRuns: Method<typeof runs.reportStalledRuns>;
  queueRunReport: Method<typeof runs.queueRunReport>;
  flushRunReports: Method<typeof runs.flushRunReports>;
  scheduleNextAlarm: Method<typeof maintenance.scheduleNextAlarm>;
  hasDuePeriodicWork: Method<typeof maintenance.hasDuePeriodicWork>;
  startAlarmJobs: Method<typeof maintenance.startAlarmJobs>;
  migrateLegacyJobs: Method<typeof maintenance.migrateLegacyJobs>;
  failRunsForCrashLoop: Method<typeof maintenance.failRunsForCrashLoop>;
  runAlarmJob: Method<typeof maintenance.runAlarmJob>;
  pushMaintenanceJob: Method<typeof maintenance.pushMaintenanceJob>;
  setMaintenanceMarker: Method<typeof maintenance.setMaintenanceMarker>;
  hasQueuedRun: Method<typeof maintenance.hasQueuedRun>;
  trackAuxiliaryWork<T>(fn: () => Promise<T>): Promise<T>;
  persistMaintenanceFailure: Method<typeof maintenance.persistMaintenanceFailure>;
  clearMaintenanceFailure: Method<typeof maintenance.clearMaintenanceFailure>;
  runDreamJob: Method<typeof maintenance.runDreamJob>;
  runIdleCompactionJob: Method<typeof maintenance.runIdleCompactionJob>;
  runPeriodicTasks: Method<typeof maintenance.runPeriodicTasks>;
  deliverDueAppWebhooks: Method<typeof delivery.deliverDueAppWebhooks>;
  fetchStoredEvents: Method<typeof events.fetchStoredEvents>;
  syncIndexedModel: Method<typeof lifecycle.syncIndexedModel>;
  importHistoryLocked: Method<typeof history.importHistoryLocked>;
  readSourceImport: Method<typeof history.readSourceImport>;
  writeSourceImport: Method<typeof history.writeSourceImport>;
  appendSourceHistory: Method<typeof history.appendSourceHistory>;
  watchRunForParent: Method<typeof delegation.watchRunForParent>;
  parkedWaitsExist: Method<typeof delegation.parkedWaitsExist>;
  parentNotificationsExist: Method<typeof delegation.parentNotificationsExist>;
  drainParentNotifications: Method<typeof delegation.drainParentNotifications>;
  deliverParentNotification: Method<typeof delegation.deliverParentNotification>;
  ensureWatchingActiveRun: Method<typeof runs.ensureWatchingActiveRun>;
  readWorkflowRecord: Method<typeof workflows.readWorkflowRecord>;
  writeWorkflowRecord: Method<typeof workflows.writeWorkflowRecord>;
  executeWorkflowInternal: Method<typeof workflows.executeWorkflowInternal>;
  waitForAllBillableWork: Method<typeof maintenance.waitForAllBillableWork>;
  assertNotDeleting: Method<typeof deletion.assertNotDeleting>;
  readDeletion: Method<typeof deletion.readDeletion>;
  writeDeletion: Method<typeof deletion.writeDeletion>;
  requireDeletion: Method<typeof deletion.requireDeletion>;
  flushOwedSettlements: Method<typeof deletion.flushOwedSettlements>;
  resetAfterWipe: Method<typeof deletion.resetAfterWipe>;
}
