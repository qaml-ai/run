import type { AgentDO } from "../agent-do.ts";
import type { AlarmJobs } from "../lib/alarm-jobs.ts";
import type { SingleFlight } from "../lib/reliable.ts";
import type { PiAgentEngine } from "../pi/agent-engine.ts";
import type { AgentConfig, AgentEventRecord, Env, RunRecord, StartRunHints } from "../types.ts";
import type { WorkflowRecord } from "../workflows.ts";
import type * as delivery from "./delivery.ts";
import type * as events from "./events.ts";
import type * as maintenance from "./maintenance.ts";
import type * as runs from "./runs.ts";
import type * as storage from "./storage.ts";
import type * as workflows from "./workflows.ts";
import type * as workspace from "./workspace.ts";
import type { HeldWorkflowCall, LiveChildWaiter } from "./workflow-waits.ts";

/**
 * The AgentDO instance as the functions in `agent/*` see it: its public methods, plus the protected and private
 * members kept on the class for tests and fixtures. Every function takes it as `t` (`agent(this)` in `agent-do.ts`).
 */
export type Agent = Omit<AgentDO, never> & AgentInternals;

/** A module function `(t, ...args) => R` as the method `(...args) => R` the class delegates to it. */
type Method<F> = F extends (t: Agent, ...args: infer A) => infer R ? (...args: A) => R : never;

export interface AgentInternals {
  readonly ctx: DurableObjectState;
  readonly env: Env;
  sqlReady: boolean;
  hasExperiments: boolean;
  cachedConfig: AgentConfig | null;
  preRunHints: Map<string, StartRunHints & { refreshSlot?: boolean }>;
  /** Runs currently awaiting `TenantDO.acquireOrEnqueueRun` in this isolate (skip in `recoverEnqueuingRuns`). */
  readonly enqueuingRuns: Set<string>;
  /** Exponential backoff state for `recoverEnqueuingRuns` on transient TenantDO errors (by runId). */
  readonly enqueuingRetryState: Map<string, { attempts: number; nextRetryAt: number }>;
  activeRunId: string | null;
  firstRunReportSeq: number | null;
  runReportDrain: Promise<void> | null;
  runReportAgain: boolean;
  queueDrain: Promise<void> | null;
  /** An `importHistory` call is between its first and last await (two at once could append a source twice). */
  importingHistory: boolean;
  inputResumeWork: Promise<RunRecord> | null;
  readonly auxiliaryWork: Set<Promise<unknown>>;
  /** Outliving webhook handoffs raised while destroying; awaited before deletionWipe. */
  readonly outlivingWebhookWork: Set<Promise<void>>;
  /** Workflows executing in this isolate. A `running` row not in here was cut off by a restart. */
  readonly activeWorkflows: Set<string>;
  /** Host-held external workflow calls (HTTP/MCP/bash/commit) that may outlive sandbox teardown (`slow_call`). */
  readonly heldCalls: Map<string, HeldWorkflowCall>;
  /** In-memory `child_run` inline waiters awaiting signal delivery before child threshold expiry. */
  readonly liveChildWaiters: Map<string, LiveChildWaiter>;
  /** Bounded buffer of early ChildRunSettled payloads for races where child settles before parent awaits. */
  readonly recentChildSettlements: Map<string, { payload: Record<string, unknown>; at: number }>;
  /** Callers awaiting settlement of an active workflow (e.g. `wait: true` attaching to an idempotent run). */
  readonly workflowWaiters: Map<
    string,
    Array<{ resolve: (rec: WorkflowRecord) => void; reject: (err: unknown) => void }>
  >;
  /** Set for good once a deletion begins: the marker is persisted (`agent_deletion`), so it survives eviction. */
  destroying: boolean;
  storageGeneration: number;
  runWaiters: Map<string, Array<{ resolve: (rec: RunRecord) => void; reject: (err: unknown) => void }>>;
  lastDreamedSeq: number;
  lastIdleCompactedSeq: number;
  lastEventSeq: number;
  eventSeqReservedUntil: number;
  eventSeqLoaded: boolean;
  ephemeralEvents: AgentEventRecord[];
  /** getRunState's change detection (agent/runs.ts). */
  runChanges: runs.RunChangeTracker;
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
  // Protected and private test-hook delegators kept on AgentDO:
  ensurePiEngine: Method<typeof storage.ensurePiEngine>;
  ensureSql: Method<typeof storage.ensureSql>;
  readConfigOrNull: Method<typeof storage.readConfigOrNull>;
  requireConfig: Method<typeof storage.requireConfig>;
  writeConfig: Method<typeof storage.writeConfig>;
  hasReconcilablePendingChannelReplies: Method<typeof delivery.hasReconcilablePendingChannelReplies>;
  reconcilePendingChannelReplies: Method<typeof delivery.reconcilePendingChannelReplies>;
  syncWorkspaceAccess: Method<typeof workspace.syncWorkspaceAccess>;
  resolveAgentRepository: Method<typeof workspace.resolveAgentRepository>;
  createReservedLineage: Method<typeof workspace.createReservedLineage>;
  recordAndBroadcastEvent: Method<typeof events.recordAndBroadcastEvent>;
  recordTerminalRunAnalytics: Method<typeof runs.recordTerminalRunAnalytics>;
  expirePendingInputRow: Method<typeof runs.expirePendingInputRow>;
  enqueueOrRunPi: Method<typeof runs.enqueueOrRunPi>;
  drainRunQueue: Method<typeof runs.drainRunQueue>;
  executeSingleRunWithLease: Method<typeof runs.executeSingleRunWithLease>;
  queueRunReport: Method<typeof runs.queueRunReport>;
  flushRunReports: Method<typeof runs.flushRunReports>;
  scheduleNextAlarm: Method<typeof maintenance.scheduleNextAlarm>;
  runDreamJob: Method<typeof maintenance.runDreamJob>;
  runIdleCompactionJob: Method<typeof maintenance.runIdleCompactionJob>;
  runPeriodicTasks: Method<typeof maintenance.runPeriodicTasks>;
  executeWorkflowInternal: Method<typeof workflows.executeWorkflowInternal>;
}
