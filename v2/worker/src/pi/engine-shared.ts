import type { ResolvedRunLimits } from "../lib/run-limits.ts";
// Types and helpers the engine modules share (and agent-engine.ts re-exports).
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import type { ConversationWatch, EntryId, EntryRecord, SubmissionId } from "@earendil-works/pi-durable";
import type { MemoryMountMutation } from "../memory-stores.ts";
import type { AgentConfig, AgentEventRecord, Env, RunRecord, RunUsage, ToolCallSummary } from "../types.ts";
import type { AlarmJobs } from "../lib/alarm-jobs.ts";

// Concurrency lease: TenantDO.acquireSlot grants SLOT_LEASE_TTL_MS; the run renews it while active.
export const SLOT_LEASE_TTL_MS = 600_000;

export const BG = BACKGROUND_CONTEXT;

/** A fork copies at most this many entries, and this many serialized bytes, per RPC to the forked DO. */
export const FORK_PAGE_ENTRIES = 128;

export const FORK_PAGE_BYTES = 4 * 1024 * 1024;

export interface ForkEntryMeta {
  entryId: number;
  runId: string | null;
  meta?: Record<string, unknown>;
  repoCommit?: string | null;
}

export interface ForkPlan {
  /** The last entry id the fork includes (after tool-result extension); 0 for an empty history. */
  targetSeq: number;
  lastEntryId: number | null;
  /** Newest repo commit recorded on an included entry. */
  repoCommit: string | null;
}

export interface ForkPage {
  entries: EntryRecord[];
  entryMeta: ForkEntryMeta[];
}

export interface PiPendingInputMetadata {
  engine?: "pi";
  piTaskId: number;
  piConversationId: number;
  toolName: string;
  mcpInput?: Record<string, unknown>;
}

export interface PiAgentHost {
  /** The object's alarm jobs; pi's wake jobs live there beside camelRun's own. */
  readonly alarmJobs: AlarmJobs;
  readonly env: Env;
  readonly ctx: DurableObjectState;
  getConfig(): AgentConfig;
  readConfigOrNull(): AgentConfig | null;
  runConfig?(cfg: AgentConfig): AgentConfig;
  /** A channel turn's origin, stored with the run (absent for every other run). */
  runOrigin?(runId: string): Record<string, unknown> | undefined;
  isDestroying(): boolean;
  /** Native `githubRepos`: clones what is not cloned yet, after `run_started` (agent/workspace.ts). */
  /** True when the repo note changed (a clone was reused without its checkout): the conversation config is synced again. */
  prepareGitHubRepos?(runId: string): Promise<boolean | void>;
  ensureAgentRepository(): Promise<{ repoId: string; lineage: string; branch: string }>;
  /**
   * The lineage and branch the workspace VM boots on, without waiting for the repository record (a new agent's own
   * lineage; `AgentDO.ensureAgentLineage`). Absent: `ensureAgentRepository`.
   */
  ensureAgentLineage?(): Promise<{ lineage: string; branch: string }>;
  /** Keeps mounted workspace memory directories in sync with direct `memory_write`/`memory_delete` tool mutations. */
  onMemoryToolMutation?(mutation: MemoryMountMutation): Promise<void>;
  /** Unified checkpointed dream runner (`agent/dreams.ts`). */
  runAgentDreamNow?(): Promise<{
    ok: boolean;
    path: string;
    commit: string;
    summary: string;
    chunks: number;
    consolidatedThrough: number;
    remaining: boolean;
    unprocessedChunks: number;
    unreadSessions: number;
    unreadNotes: number;
    stopReason: "completed" | "budget" | "chunk_cap";
    dreamId: string;
    storeId: string;
  }>;
  hasWebSocketTool(name: string): boolean;
  /** Sends a tool call to the client socket that registered `name`; `onSocket` runs first with that socket's id. */
  dispatchWebSocketTool(
    name: string,
    args: Record<string, unknown>,
    callId: string,
    onSocket: (socketId: string) => void,
  ): void;
  recordAndBroadcastEvent(
    runId: string | null,
    type: string,
    data: Record<string, unknown>,
  ): AgentEventRecord;
  broadcastEphemeralEvent(
    runId: string | null,
    type: string,
    data: Record<string, unknown>,
  ): AgentEventRecord;
  hasEventSubscribers(): boolean;
  /**
   * `options.eventId`: a stable event id, so enqueueing the same event twice delivers it once. `options.retry`:
   * `"server_errors"` retries 5xx/429/transport failures only, a 4xx being final (default: any non-2xx).
   * `options.outlivesAgent`: an event raised while the agent is being deleted (its outbox is wiped with it) goes to the
   * events queue instead of being dropped. See AgentDO.
   */
  enqueueAppWebhook(
    tenantId: string,
    eventType: string,
    payload: Record<string, unknown>,
    options?: { eventId?: string; retry?: "server_errors"; outlivesAgent?: boolean },
  ): void;
  enqueueCmaWebhooks?(
    tenantId: string,
    events: import("../compat/anthropic/webhook-events.ts").CmaWebhookEvent[],
  ): void;
  scheduleNextAlarm(): Promise<void>;
  materializeRunRecord(runId: string): RunRecord;
  recordTerminalRunAnalytics(runId: string): void;
  waitForRunSettlement(runId: string): Promise<RunRecord>;
  notifyRunWaiters(runId: string): void;
  setActiveRunId(runId: string | null): void;
  getActiveRunId(): string | null;
  /** Marks activity on an active run without emitting a new event (e.g. verify recovery retry). */
  noteRunActivity?(runId: string): void;
  /** Runs synchronously inside the terminal run SQLite transaction when a run transitions to terminal. */
  onRunTerminalInTx?(runId: string, replyText: string): void;
  onRunInputRequired?(runId: string, opts?: { repaused?: boolean }): void;
  onRunSettled?(runId: string): void;
  /** pi's recovery crashed repeatedly and its wake was stopped: fail the runs it was working on. */
  failRunsForCrashLoop(strikes: number): void | Promise<void>;
  /** A tool call parked on a signal until `untilAt`: the run watch leaves the run alone meanwhile. */
  markParked?(
    taskId: number,
    runId: string,
    kind: string,
    untilAt: number,
    extra?: { callId?: string; detail?: string },
  ): void;
  clearParked?(taskId: number, answered?: boolean): void;
  /** Wake an in-workflow `taskId = 0` delegate slot wait through `workflow_waits` / live waiters. */
  deliverWorkflowDelegateSlot?(slotId: string): Promise<"delivered" | "closed" | "not_found">;
  flushRunReports?(): Promise<void>;
  runWorkflow?(body: {
    input?: unknown;
    code: string;
    idempotencyKey?: string;
    wait?: boolean;
    name?: string;
    description?: string | null;
    phases?: Array<{ id?: string; name: string; description?: string | null }>;
    budgetUsd?: number | null;
    timeoutSeconds?: number;
    maxChildren?: number;
  }): Promise<unknown>;
  getWorkflow?(workflowId: string): Promise<unknown>;
  cancelWorkflow?(workflowId: string): Promise<unknown>;
}

export type RunProgressEvent =
  | { type: "text_delta"; data: { delta: string } }
  | { type: "text_reset"; data: { text: string; generationTextStart: number } }
  | { type: "tool_call_start" | "tool_call_end"; data: Record<string, unknown> };

export interface ActiveRunTracker {
  otel?: boolean;
  runId: string;
  billingModel: string;
  needsLegacyDefault?: boolean;
  billingKeyScope: string | null;
  startedAt: number;
  /** Start of the open `running` segment billed as agent time (null while paused for input / not running). Mirrors runs.agent_seg_started_at. */
  agentSegStartedAt: number | null;
  actor?: string;
  outputSchema: Record<string, unknown> | null;
  /** Corrective retries for an invalid answer (null: default). See `output-grader.ts`. */
  outputSchemaRetries: number | null;
  spendLimitUsd: number | null;
  usage: RunUsage;
  /** Settled/reported USD spend from delegated child runs; counted against spendLimitUsd without double-billing TenantDO. */
  delegatedCostUsd: number;
  generationSpend?: import("./models.ts").GenerationSpend;
  /** Per-child-run USD spend already accounted into delegatedCostUsd (tracks deltas across resumed child runs). */
  delegatedRunCosts: Record<string, number>;
  /**
   * Legacy (#1511): USD an older version reserved for in-flight child runs. Still loaded and persisted, so progress
   * from either version reads back, but it no longer counts against any budget; settled child runs drop their entry.
   */
  reservedDelegatedCosts: Record<string, number>;
  filesChanged: Set<string>;
  commitPending?: boolean;
  skippedFiles?: Array<{ path: string; size: number; limit?: number }>;
  terminalCalls?: string[];
  toolCalls: ToolCallSummary[];
  openToolCalls: Set<string>;
  seenToolEnds: Set<string>;
  baselineEntryId: number | null;
  submissionId: SubmissionId | null;
  submissionFinished: boolean;
  answerEntryId: EntryId | null;
  nextRunEntryId: EntryId | null;
  lastEntryId: number | null;
  lastMessageEntryId: number | null;
  generationTaskId: number | null;
  generationAttempt: number;
  discardedResponses?: number;
  blankRetryTask?: number;
  generationTextStart: number;
  attemptTextStart: number;
  partialTextLen: number;
  nextTextCheckpointAt?: number;
  /** Thinking blocks already announced with `thinking_start` (`<task>:<attempt>:<index>`); in memory only. */
  thinkingSignaled?: Set<string>;
  lastRepoCommit: string | null;
  accumulatedText: string;
  slotAcquired: boolean;
  /** When the TenantDO concurrency lease lapses unless renewed (0 = unknown, renew at the next chance). */
  slotExpiresAt: number;
  settling: boolean;
  settled: boolean;
  promptPending?: boolean; // Durable until Pi accepts the request.
  submitting?: boolean; // This isolate owns preparation and submit.
  pausedForInput: boolean;
  runLimits: ResolvedRunLimits;
  limitError: { code: string; message: string } | null;
  spendLimitError: { code: "spend_limit_exceeded"; message: string } | null;
  aborted: boolean;
  recovered: boolean;
  watchStarting: boolean;
  watchHandle: ConversationWatch | null;
  watchProcessing: Promise<void> | null;
  watchPromise: Promise<void> | null;
}

export type ActiveRunRow = {
  id: string;
  status: string;
  actor: string | null;
  output_schema_json: string | null;
  output_schema_retries: number | null;
  spend_limit_usd: number | null;
  baseline_entry_id: number | null;
  pi_progress_json: string | null;
  prompt_pending?: number;
  agent_seg_started_at: number | null;
  billing_model: string | null;
  billing_key_scope: string | null;
  commit_meta_json?: string | null;
};
