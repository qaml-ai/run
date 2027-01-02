import { resolveRunLimits } from "../lib/run-limits.ts";
// PiAgentEngine active run trackers: rehydration, progress, the run watch, settlement tracking and run finish.
// Moved verbatim from the PiAgentEngine class: each function takes the instance as `t` (see ./engine-context.ts).
import type { Engine } from "./engine-context.ts";
import { requestsDefaultModel } from "../starter-credit.ts";
import type { AssistantMessage, ToolCall } from "@earendil-works/pi-ai";
import { AssistantEntry, CompactionEntry, LiveDoc, ROOT_CONVERSATION_ID, ToolResultEntry, ToolTask, type Harness, type EntryId, type EntryRecord, type LiveState } from "@earendil-works/pi-durable";
import { recordCamelRunAnalytics } from "../analytics.ts";
import { drainAgentObsRecords, finalizeRunObsRecords, OBS_FLUSH_FN, OBS_FLUSH_JOB } from "../observability/call-capture.ts";
import { logSettlementFailure } from "../settlement.ts";
import { getTenantStub } from "../tenant-rpc.ts";
import { extractApiError, type AgentConfig, type RunErrorShape, type RunUsage, type ToolCallSummary } from "../types.ts";
import {
  isSensitiveMcpTool,
  redactSecretPatterns,
  redactSensitiveToolArgs,
} from "../lib/sensitive-mcp.ts";
import { extractAssistantText, maxOutputTokensError } from "./length-guard.ts";
import { classifyStreamGuardError } from "./runaway-guard.ts";
import { buildOutputGrade, normalizeOutputSchemaRetries, countCorrections, parseStructuredAnswer, type OutputGrade } from "./output-grader.ts";
import { readRunOutcome } from "./run-outcome.ts";
import { ackRunReport, peekRunReport } from "./run-report-outbox.ts";
import { enqueueSettlement, reconcileUnsettledRuns, SETTLEMENT_CLAIM_MS } from "./settlement-outbox.ts";
import { PI_ACTIVE_JOB } from "./harness-host.ts";
import { CamelRunUserEntry } from "./migrate.ts";
import { accrueAgentTime, generationSpendUsd, refreshGenerationSpend } from "./models.ts";
import { concreteModelId } from "../model-ids.ts";
import { modelErrorFromProvider, scrubProviderError } from "./provider-errors.ts";
import { type ActiveRunRow, type ActiveRunTracker, BG, type RunProgressEvent } from "./engine-shared.ts";
import { markFirstOutput, readFirstToolMs } from "./run-speed.ts";
import { flushSettlement, renewConcurrencySlotIfDue } from "./engine-billing.ts";
import { recordEntryMeta } from "./engine-history.ts";
import { captureTool } from "../agent/otel-tools.ts";
import { progressNestedArgs } from "./codemode-replay-blobs.ts";
import { recoverPendingPrompt } from "./engine-runs.ts";
import { runVerification } from "./engine-verify.ts";

interface PiRunProgress {
  otel?: boolean;
  runLimits?: ActiveRunTracker["runLimits"];
  limitError?: ActiveRunTracker["limitError"];
  lastEntryId: number;
  lastMessageEntryId: number | null;
  generationTaskId: number | null;
  generationAttempt: number;
  discardedResponses?: number;
  blankRetryTask?: number;
  generationTextStart: number;
  attemptTextStart: number;
  partialTextLen: number;
  openToolCalls: string[];
  delegatedCostUsd?: number;
  generationSpend?: ActiveRunTracker["generationSpend"];
  delegatedRunCosts?: Record<string, number>;
  reservedDelegatedCosts?: Record<string, number>;
  /** Legacy pre-R7 field kept optional for backward-compatible parsing. */
  accountedChildRuns?: string[];
}

export function runSpendUsd(tracker: ActiveRunTracker): number {
  return Number((tracker.usage.costUsd + tracker.delegatedCostUsd + generationSpendUsd(tracker.generationSpend)).toFixed(8));
}

const RUN_ENTRY_PAGE_SIZE = 8;

function extractAssistantToolCalls(msg: AssistantMessage): ToolCall[] {
  return msg.content.filter((b): b is ToolCall => b.type === "toolCall");
}

function tryParseStructuredOutput(text: string): unknown {
  const parsed = parseStructuredAnswer(text);
  return parsed.ok ? parsed.value : null;
}

export function getActiveKeyScope(t: Engine): string | null {
  return getOrRehydrateActiveTracker(t)?.billingKeyScope ?? null;
}

export function getActiveActor(t: Engine): string | undefined {
  if (t.activeTracker && !t.activeTracker.settled && !t.activeTracker.pausedForInput) {
    return t.activeTracker.actor;
  }
  return undefined;
}

/** The run parked on a pending input (`input_required`), with its actor and key scope; null when there is none. */
export function pausedInputRun(t: Engine): { runId: string; actor: string | undefined; keyScope: string | null } | null {
  const tracker = getOrRehydrateActiveTracker(t);
  if (!tracker || tracker.settled || !tracker.pausedForInput) return null;
  return { runId: tracker.runId, actor: tracker.actor, keyScope: tracker.billingKeyScope ?? null };
}

export function hasActiveRunningTurn(t: Engine): boolean {
  return Boolean(
    t.activeTracker && !t.activeTracker.settled && !t.activeTracker.pausedForInput,
  );
}

export function getActiveRunOverlay(t: Engine, runId: string): {
    text: string;
    toolCalls: ToolCallSummary[];
    filesChanged: string[];
    usage: RunUsage;
  } | null {
  const tracker = t.activeTracker;
  if (!tracker || tracker.settled || tracker.runId !== runId) return null;
  return {
    text: tracker.accumulatedText,
    toolCalls: [...tracker.toolCalls],
    filesChanged: [...tracker.filesChanged],
    usage: { ...tracker.usage },
  };
}

export async function steerActiveRun(t: Engine, prompt: string, steerRunId: string, actor?: string): Promise<void> {
  await t.ensureStarted();
  await t.harness.steer(prompt, {
    operationId: steerRunId,
    entry: {
      kind: CamelRunUserEntry.kind,
      data: { runId: steerRunId, ...(actor ? { actor } : {}) },
    },
  });
}

function canAttachTracker(t: Engine, tracker: ActiveRunTracker | null | undefined): tracker is ActiveRunTracker {
  return Boolean(
    tracker &&
      !tracker.settled &&
      !tracker.pausedForInput &&
      !tracker.aborted &&
      !tracker.submitting &&
      !tracker.promptPending &&
      !tracker.watchPromise &&
      !t.host.isDestroying() &&
      t.harness.isOpen(),
  );
}

export function getOrRehydrateActiveTracker(t: Engine): ActiveRunTracker | null {
  if (t.activeTracker && !t.activeTracker.settled) {
    if (canAttachTracker(t, t.activeTracker) && t.harness.isActive()) {
      t.trackSubmissionSettlement(t.activeTracker, t.host.hasEventSubscribers());
    }
    return t.activeTracker;
  }
  if (!t.host.readConfigOrNull()) return null;

  const row = t.host.ctx.storage.sql.exec<ActiveRunRow>(
    `SELECT id, status, actor, output_schema_json, output_schema_retries, spend_limit_usd, baseline_entry_id, pi_progress_json, prompt_pending, agent_seg_started_at, billing_model, billing_key_scope, commit_meta_json
       FROM runs
       WHERE status IN ('running', 'input_required') AND batched_into IS NULL
       ORDER BY started_at DESC
       LIMIT 1`,
  ).toArray()[0];
  if (!row) return null;

  const isRunning = row.status === "running";
  const tracker = rehydrateTracker(t, row);
  t.activeTracker = tracker;
  if (isRunning) {
    t.host.setActiveRunId(row.id);
    // The previous isolate may have shown text beyond this checkpoint. Replace the
    // preview before Pi resumes. The new sequence is above its entire reserved range.
    if (tracker.generationTaskId !== null && tracker.partialTextLen > 0) {
      tracker.attemptTextStart = tracker.accumulatedText.length;
      broadcastRunProgress(t, tracker, [textReset(tracker)]);
    }
    if (canAttachTracker(t, tracker) && t.harness.isActive()) {
      t.trackSubmissionSettlement(tracker, t.host.hasEventSubscribers());
    }
  }
  return tracker;
}

/**
 * Attach settlement tracking when pi wakes or has already settled while the isolate was asleep or
 * evicted. Safe to call repeatedly.
 */
export async function reattachActiveTracker(t: Engine): Promise<void> {
  if (t.host.isDestroying() || !t.harness.isOpen()) return;
  const tracker = getOrRehydrateActiveTracker(t);
  // V2-L58. The 30s pi:active alarm comes through here even during a long gap between deltas.
  if (tracker?.slotAcquired && !tracker.aborted && t.harness.isActive()) renewConcurrencySlotIfDue(t, tracker);
  if (tracker?.promptPending && !tracker.submitting && !tracker.aborted && !tracker.pausedForInput && !tracker.settled) {
    // Claim before the first await. Opening the root can itself re-enter ensureStarted.
    tracker.submitting = true;
    try {
      await recoverPendingPrompt(t, tracker);
    } finally {
      tracker.submitting = false;
    }
  }
  if (!canAttachTracker(t, tracker)) return;

  const statusRow = t.host.ctx.storage.sql
    .exec<{ status: string }>(`SELECT status FROM runs WHERE id = ?1 LIMIT 1`, tracker.runId)
    .toArray()[0];
  if (!statusRow || statusRow.status !== "running") return;

  if (t.host.getActiveRunId() !== tracker.runId) {
    t.host.setActiveRunId(tracker.runId);
  }

  const shouldAttach =
    t.harness.isActive() || (await t.harness.isSubmissionSettledOrMissing(tracker.runId));
  if (!shouldAttach) {
    if (!tracker.settled && !tracker.pausedForInput) {
      await pauseTrackerForPendingInputIfParked(t, tracker);
    }
    return;
  }
  if (!canAttachTracker(t, tracker)) {
    return;
  }
  t.trackSubmissionSettlement(tracker, t.host.hasEventSubscribers());
}

/**
 * After `resumeRunAfterInput` resumes a multi-input run, if pi parks again while another `inputs` row is still
 * pending, flip the run back to `input_required` and release the re-acquired concurrency slot.
 */
async function pauseTrackerForPendingInputIfParked(
  t: Engine,
  tracker: ActiveRunTracker,
): Promise<boolean> {
  if (tracker.settled || tracker.pausedForInput || t.harness.isActive()) return false;
  const rows = t.host.ctx.storage.sql
    .exec<{ id: string }>(`SELECT id FROM inputs WHERE run_id = ?1 AND status = 'pending' AND pending_turn_json IS NOT NULL`, tracker.runId)
    .toArray();
  if (!rows.some((r) => !t.answeringInputs.has(r.id))) return false;

  accrueTrackerAgentTime(tracker);
  tracker.agentSegStartedAt = null;
  tracker.pausedForInput = true;
  persistTrackerProgress(t, tracker);
  t.host.ctx.storage.sql.exec(
    `UPDATE runs SET status = 'input_required' WHERE id = ?1 AND status = 'running'`,
    tracker.runId,
  );
  t.host.onRunInputRequired?.(tracker.runId, { repaused: true });
  if (t.host.getActiveRunId() === tracker.runId) {
    t.host.setActiveRunId(null);
  }
  await releaseTrackerSlot(t, tracker);
  t.host.notifyRunWaiters(tracker.runId);
  if (!t.host.isDestroying()) {
    await t.host.scheduleNextAlarm().catch(() => {});
  }
  return true;
}

async function releaseTrackerSlot(t: Engine, tracker: ActiveRunTracker): Promise<void> {
  if (!tracker.slotAcquired) return;
  tracker.slotAcquired = false;
  const cfg = t.host.readConfigOrNull();
  if (!cfg) return;
  const tenantStub = getTenantStub(t.host.env, cfg.tenantId);
  const pendingReport = peekRunReport(t.host.ctx.storage.sql, tracker.runId);
  const reportOpts = pendingReport ? { agentId: cfg.id, report: pendingReport } : undefined;
  let ackSeq: number | undefined;
  let releaseFailed = false;
  try {
    const res = await tenantStub.releaseSlot(tracker.runId, reportOpts);
    const rawAck = res && typeof res === "object" ? (res as { reportAckSeq?: unknown }).reportAckSeq : undefined;
    if (typeof rawAck === "number") ackSeq = rawAck;
  } catch (err: unknown) {
    releaseFailed = true;
    console.warn("concurrency slot release failed", tracker.runId, err instanceof Error ? err.message : String(err));
  }
  if (pendingReport) {
    if (!releaseFailed && reportOpts && ackSeq === pendingReport.seq) {
      ackRunReport(t.host.ctx.storage.sql, tracker.runId, pendingReport.seq);
    } else if (t.host.flushRunReports) {
      await t.host.flushRunReports().catch(() => {});
    }
  }
}

export function rehydrateTracker(t: Engine, row: ActiveRunRow): ActiveRunTracker {
  const existingRec = t.host.materializeRunRecord(row.id);
  // Rolls forward from a checkpoint written with the boundary-aware tracker. Older
  // runs may already have progress in their row that cannot be attributed safely.
  const progress = row.baseline_entry_id !== null && row.pi_progress_json !== null
    ? JSON.parse(row.pi_progress_json) as PiRunProgress
    : null;
  const isRunning = row.status === "running";
  const toolCalls = progress ? existingRec.toolCalls : [];
  const delegatedRunCosts: Record<string, number> = {};
  if (progress?.delegatedRunCosts) {
    for (const [childRunId, cost] of Object.entries(progress.delegatedRunCosts)) {
      if (typeof cost === "number" && Number.isFinite(cost) && cost >= 0) {
        delegatedRunCosts[childRunId] = cost;
      }
    }
  }
  const reservedDelegatedCosts: Record<string, number> = {};
  if (progress?.reservedDelegatedCosts) {
    for (const [resKey, amount] of Object.entries(progress.reservedDelegatedCosts)) {
      if (typeof amount === "number" && Number.isFinite(amount) && amount > 0) {
        reservedDelegatedCosts[resKey] = amount;
      }
    }
  }
  return {
    runId: row.id,
    promptPending: row.prompt_pending === 1,
    otel: progress?.otel,
    billingKeyScope: row.billing_key_scope,
    billingModel: concreteModelId(row.billing_model ?? t.host.getConfig().model, t.host.env),
    needsLegacyDefault: requestsDefaultModel(row.billing_model ?? t.host.getConfig().model),
    startedAt: existingRec.startedAt,
    agentSegStartedAt: isRunning ? row.agent_seg_started_at : null,
    actor: row.actor ?? undefined,
    outputSchema: row.output_schema_json ? JSON.parse(row.output_schema_json) : null,
    outputSchemaRetries: row.output_schema_retries ?? null,
    spendLimitUsd: row.spend_limit_usd ?? null,
    usage: { ...existingRec.usage },
    delegatedCostUsd: progress?.delegatedCostUsd ?? 0,
    generationSpend: progress?.generationSpend,
    delegatedRunCosts,
    reservedDelegatedCosts,
    filesChanged: new Set(existingRec.filesChanged),
    ...(existingRec.commitPending ? { commitPending: true } : {}),
    ...(existingRec.skippedFiles?.length ? { skippedFiles: [...existingRec.skippedFiles] } : {}),
    toolCalls,
    openToolCalls: new Set(progress?.openToolCalls),
    seenToolEnds: new Set(toolCalls.map((t) => t.id)),
    baselineEntryId: row.baseline_entry_id,
    submissionId: null,
    submissionFinished: false,
    answerEntryId: null,
    nextRunEntryId: null,
    lastEntryId: progress?.lastEntryId ?? row.baseline_entry_id,
    lastMessageEntryId: progress?.lastMessageEntryId ?? null,
    generationTaskId: progress?.generationTaskId ?? null,
    discardedResponses: progress?.discardedResponses,
    blankRetryTask: progress?.blankRetryTask,
    generationAttempt: progress?.generationAttempt ?? -1,
    generationTextStart: progress?.generationTextStart ?? 0,
    attemptTextStart: progress?.attemptTextStart ?? 0,
    partialTextLen: progress?.partialTextLen ?? 0,
    lastRepoCommit: null,
    accumulatedText: progress ? existingRec.text : "",
    slotAcquired: isRunning,
    slotExpiresAt: 0,
    settling: false,
    settled: false,
    pausedForInput: !isRunning,
    runLimits: progress?.runLimits ?? resolveRunLimits({ run: existingRec.runLimits ?? { maxCostUsd: row.spend_limit_usd } }),
    limitError: progress?.limitError ?? null,
    spendLimitError: null,
    aborted: false,
    recovered: true,
    watchStarting: false,
    watchHandle: null,
    watchProcessing: null,
    watchPromise: null,
  };
}

export function trackBillingWork<T>(t: Engine, work: Promise<T>): Promise<T> {
  const settled = work.catch(() => {});
  t.activeBillingWork.add(settled);
  void settled.finally(() => {
    t.activeBillingWork.delete(settled);
  });
  return work;
}

export function hasActiveSettlementWork(t: Engine): boolean {
  return Boolean(t.activeTracker?.watchPromise) || t.activeBillingWork.size > 0;
}

export async function waitForActiveSettlement(t: Engine): Promise<void> {
  for (;;) {
    const pending: Array<Promise<unknown>> = [];
    if (t.activeTracker?.watchPromise) {
      pending.push(t.activeTracker.watchPromise.catch(() => {}));
    }
    for (const work of t.activeBillingWork) {
      pending.push(work);
    }
    if (pending.length === 0) break;
    await Promise.all(pending);
    if (!t.hasActiveSettlementWork()) break;
  }
}

// V2-L104. Claim before awaiting billing or sending another request. One per run,
// including after Pi resumes the same generation in a fresh Durable Object.
export function claimBlankRetry(t: Engine, taskId: number, denied?: (reason: import("./blank-stop-analytics.ts").ClaimDenial) => void): boolean {
  const tracker = getOrRehydrateActiveTracker(t);
  if (!tracker) {
    denied?.("no_tracker");
    return false;
  }
  const reason = tracker.aborted ? "tracker_aborted" : tracker.settled ? "tracker_settled"
    : tracker.lastEntryId === null ? "no_last_entry" : tracker.baselineEntryId === null ? "no_baseline"
    : tracker.blankRetryTask !== undefined ? "already_claimed" : undefined;
  if (reason) {
    denied?.(reason);
    return false;
  }
  tracker.blankRetryTask = taskId;
  persistTrackerProgress(t, tracker);
  return true;
}

export function serializeStreamProgress(tracker: ActiveRunTracker): string | null {
  if (tracker.lastEntryId === null) return null;
  const hasDelegatedRunCosts = Object.keys(tracker.delegatedRunCosts).length > 0;
  const hasReservedDelegatedCosts = Object.keys(tracker.reservedDelegatedCosts).length > 0;
  return JSON.stringify({
    otel: tracker.otel,
    runLimits: tracker.runLimits,
    limitError: tracker.limitError ?? tracker.spendLimitError,
    lastEntryId: tracker.lastEntryId,
    lastMessageEntryId: tracker.lastMessageEntryId,
    generationTaskId: tracker.generationTaskId,
    generationAttempt: tracker.generationAttempt,
    discardedResponses: tracker.discardedResponses,
    blankRetryTask: tracker.blankRetryTask,
    generationTextStart: tracker.generationTextStart,
    attemptTextStart: tracker.attemptTextStart,
    partialTextLen: tracker.partialTextLen,
    openToolCalls: [...tracker.openToolCalls],
    generationSpend: tracker.generationSpend,
    ...(tracker.delegatedCostUsd > 0 ? { delegatedCostUsd: tracker.delegatedCostUsd } : {}),
    ...(hasDelegatedRunCosts ? { delegatedRunCosts: { ...tracker.delegatedRunCosts } } : {}),
    ...(hasReservedDelegatedCosts
      ? { reservedDelegatedCosts: { ...tracker.reservedDelegatedCosts } }
      : {}),
  } satisfies PiRunProgress);
}

/** Live `parked_waits` rows for a run (tombstones of answered calls have until_at < 0 and do not count). */
export function runHasParkedWaits(t: Engine, runId: string): boolean {
  try {
    return (
      t.host.ctx.storage.sql
        .exec(`SELECT 1 FROM parked_waits WHERE run_id = ?1 AND until_at >= 0 LIMIT 1`, runId)
        .toArray().length > 0
    );
  } catch {
    return false; // table not created yet: nothing has ever parked
  }
}

export function accrueTrackerAgentTime(tracker: ActiveRunTracker, now = Date.now()): void {
  if (tracker.settled || tracker.pausedForInput) return;
  tracker.agentSegStartedAt = accrueAgentTime(tracker.usage, tracker.agentSegStartedAt, now);
}

/**
 * MONEY: a run parked on a signal stays `running` but holds no invocation (the DO can hibernate), so it costs us
 * nothing and is not billed. Called by the host after every `parked_waits` insert/delete/tombstone: the first live
 * park closes the open segment (accrue, clear the marker, persist), and the wake of the last one reopens it.
 * A run paused for human input is left alone (its segment reopens in resumeRunAfterInput, only if nothing is parked).
 */
export function syncAgentTimeToParks(t: Engine, runId: string): void {
  if (!runId) return;
  const tracker = getOrRehydrateActiveTracker(t);
  if (!tracker || tracker.runId !== runId || tracker.settled || tracker.pausedForInput) return;
  const parked = runHasParkedWaits(t, runId);
  if (parked && tracker.agentSegStartedAt !== null) {
    accrueTrackerAgentTime(tracker);
    tracker.agentSegStartedAt = null;
    persistTrackerProgress(t, tracker);
  } else if (!parked && tracker.agentSegStartedAt === null) {
    tracker.agentSegStartedAt = Date.now();
    persistTrackerProgress(t, tracker);
  }
}

function serializeCommitMeta(tracker: ActiveRunTracker): string | null {
  if (!tracker.commitPending && !tracker.skippedFiles?.length) return null;
  return JSON.stringify({
    ...(tracker.commitPending ? { pending: true } : {}),
    ...(tracker.skippedFiles?.length ? { skipped: tracker.skippedFiles } : {}),
  });
}

export function persistTrackerProgress(t: Engine, tracker: ActiveRunTracker): void {
  accrueTrackerAgentTime(tracker);
  t.host.ctx.storage.sql.exec(
    `UPDATE runs
       SET text = ?1, tool_calls_json = ?2, files_changed_json = ?3, usage_json = ?4,
           baseline_entry_id = ?5, pi_progress_json = ?6, agent_seg_started_at = ?8, commit_meta_json = ?9
       WHERE id = ?7 AND status IN ('running', 'input_required')`,
    tracker.accumulatedText,
    JSON.stringify(tracker.toolCalls),
    JSON.stringify([...tracker.filesChanged]),
    JSON.stringify(tracker.usage),
    tracker.baselineEntryId,
    serializeStreamProgress(tracker),
    tracker.runId,
    tracker.agentSegStartedAt,
    serializeCommitMeta(tracker),
  );
}

/** A placed root input belongs to the generation in progress. A late steer can start a different run
 * while the old tracker is still settling. */
export function firstOutputCallback(t: Engine): (() => void) | undefined {
  const tracker = t.activeTracker;
  if (!tracker || tracker.usage.firstTokenMs !== undefined) return;
  const sql = t.host.ctx.storage.sql;
  if (!sql.exec(`SELECT 1 FROM pi_submissions WHERE conversation_id = ? AND request_id = ? AND status = 'placed'`,
    ROOT_CONVERSATION_ID, tracker.runId).toArray().length) return;
  return () => {
    if (t.activeTracker === tracker && !tracker.settled) markFirstOutput(sql, tracker);
  };
}

export function observeToolStarts(t: Engine, pi: Harness): void {
  const sql = t.host.ctx.storage.sql;
  const recordStart = (tracker: ActiveRunTracker) => {
    // V2-L44. Pi already saved the clock. The next usage checkpoint (or settlement) saves
    // it on the run, and the same query restores it if the object reopens first.
    const ms = readFirstToolMs(sql, tracker.runId, tracker.startedAt);
    if (ms !== undefined) tracker.usage.firstToolMs = ms;
  };
  if (t.activeTracker && t.activeTracker.usage.firstToolMs === undefined) recordStart(t.activeTracker);
  pi.observeCommits({
    advance({ changes }) {
      const tracker = t.activeTracker;
      if (!tracker || tracker.settled || tracker.usage.firstToolMs !== undefined) return;
      if (changes.some(c => c.type === "task" && c.value.kind === ToolTask.definition.name &&
        c.value.state.status === "running" && !c.value.abortRequested)) recordStart(tracker);
    },
    end() {},
  });
}

function persistStreamProgress(t: Engine, tracker: ActiveRunTracker, events: RunProgressEvent[]): boolean {
  const toolsChanged = events.some((event) => event.type === "tool_call_end");
  const updated = t.host.ctx.storage.sql.exec(
    `UPDATE runs
       SET pi_progress_json = ?1,
           text = ?2,
           tool_calls_json = COALESCE(?3, tool_calls_json)
       WHERE id = ?4 AND status IN ('running', 'input_required')`,
    serializeStreamProgress(tracker),
    tracker.accumulatedText,
    toolsChanged ? JSON.stringify(tracker.toolCalls) : null,
    tracker.runId,
  );
  return updated.rowsWritten > 0;
}

export function ensureWatchingActiveRun(t: Engine): void {
  const tracker = t.activeTracker;
  if (
    !tracker ||
    tracker.settling ||
    tracker.settled ||
    tracker.pausedForInput ||
    tracker.aborted ||
    tracker.watchHandle ||
    tracker.watchStarting ||
    !t.harness.isOpen()
  ) {
    return;
  }
  void startWatchForTracker(t, tracker).catch(() => {});
}

export function latestRootEntryId(t: Engine): number {
  const latest = t.host.ctx.storage.sql.exec<{ id: number }>(
    `SELECT id FROM pi_entries WHERE conversation_id = ?1 ORDER BY id DESC LIMIT 1`,
    ROOT_CONVERSATION_ID,
  ).toArray()[0];
  return latest?.id ?? 0;
}

async function refreshRunSubmission(t: Engine, tracker: ActiveRunTracker): Promise<void> {
  if (tracker.submissionFinished || tracker.settled) return;
  // Pi indexes the original operation ID and stores the entry where it placed the prompt.
  // An unplaced or absent submission proves nothing about ownership of the transcript.
  const storage = await t.harness.storage();
  const submission = await storage.submissionByRequest(ROOT_CONVERSATION_ID, tracker.runId, BG);
  if (submission?.type !== "input" || tracker.submissionFinished || tracker.settled) return;
  tracker.submissionId = submission.id;
  tracker.submissionFinished = submission.status === "done" || submission.status === "unanswered";
  tracker.answerEntryId = submission.answer ?? null;
  if (tracker.baselineEntryId === null && submission.entry !== undefined) {
    tracker.baselineEntryId = Number(submission.entry) - 1;
    tracker.lastEntryId = tracker.baselineEntryId;
    persistTrackerProgress(t, tracker);
  }
}

function observeFollowingRun(tracker: ActiveRunTracker, live: LiveState | undefined): void {
  const run = live?.run;
  if (tracker.submissionFinished && tracker.submissionId !== null && tracker.baselineEntryId !== null &&
      tracker.nextRunEntryId === null && run?.first && run.first > tracker.baselineEntryId &&
      run.inputs.length > 0 && !run.inputs.includes(tracker.submissionId)) {
    tracker.nextRunEntryId = run.first;
  }
}

function isBeforeFollowingRun(tracker: ActiveRunTracker, entry: EntryRecord): boolean {
  if (tracker.nextRunEntryId !== null) return entry.id < tracker.nextRunEntryId;
  // A late steer can start and finish in Pi before we observe its live run. The next
  // prompt belongs to that run. Results of a tool-terminating answer can precede it.
  if (tracker.answerEntryId !== null && entry.id > tracker.answerEntryId &&
      CamelRunUserEntry.is(entry) && typeof entry.data.runId === "string" && entry.data.runId !== tracker.runId) {
    tracker.nextRunEntryId = entry.id;
    return false;
  }
  return true;
}

export function addToolStart(t: Engine, tracker: ActiveRunTracker, events: RunProgressEvent[], data: { callId: string; name: string; parentCallId?: string; args?: unknown }): void {
  if (tracker.openToolCalls.has(data.callId) || tracker.seenToolEnds.has(data.callId)) return;
  tracker.openToolCalls.add(data.callId);
  if (tracker.otel) captureTool(t.host.ctx.storage.sql, tracker.runId, data);
  const sensitive = isSensitiveMcpTool(data.name);
  const safeData = sensitive && data.args !== undefined
    ? { ...data, args: redactSensitiveToolArgs(data.args) }
    : data;
  events.push({ type: "tool_call_start", data: safeData });
}

export function addToolEnd(t: Engine, tracker: ActiveRunTracker, events: RunProgressEvent[], data: {
      callId: string;
      name: string;
      ok: boolean;
      parentCallId?: string;
      isError?: boolean;
      error?: unknown;
    }): void {
  if (tracker.seenToolEnds.has(data.callId)) return;
  tracker.seenToolEnds.add(data.callId);
  tracker.openToolCalls.delete(data.callId);
  if (tracker.otel) captureTool(t.host.ctx.storage.sql, tracker.runId, data);
  tracker.toolCalls.push({ id: data.callId, name: data.name, ok: data.ok });
  const sensitive = isSensitiveMcpTool(data.name);
  const safeData = sensitive && data.error !== undefined
    ? {
        ...data,
        error: typeof data.error === "string" ? redactSecretPatterns(data.error) : redactSensitiveToolArgs(data.error),
      }
    : data;
  events.push({ type: "tool_call_end", data: safeData });
}

/**
 * `thinking_start` (ephemeral, `{ contentIndex }`): the first time a thinking block shows in a generation attempt's
 * live partial (pi's normalized `thinking_start`/`thinking_delta` stream, committed every `partialIntervalMs`). It
 * carries no thinking text. The Managed Agents facade turns it into `event_start` for `agent.thinking`. Sent before
 * the partial's text deltas, so it never follows the answer it precedes; nothing is stored.
 */
function signalThinking(t: Engine, tracker: ActiveRunTracker, taskId: number, attempt: number, message: AssistantMessage): void {
  const content = message?.content;
  if (!Array.isArray(content)) return;
  for (let contentIndex = 0; contentIndex < content.length; contentIndex += 1) {
    if (content[contentIndex]?.type !== "thinking") continue;
    const key = `${taskId}:${attempt}:${contentIndex}`;
    const seen = (tracker.thinkingSignaled ??= new Set<string>());
    if (seen.has(key)) continue;
    seen.add(key);
    if (seen.size > 256) seen.delete(seen.values().next().value as string);
    t.host.broadcastEphemeralEvent(tracker.runId, "thinking_start", { contentIndex });
  }
}

function broadcastRunProgress(t: Engine, tracker: ActiveRunTracker, events: RunProgressEvent[]): void {
  for (const { type, data } of events) {
    t.host.broadcastEphemeralEvent(tracker.runId, type, data);
  }
}

function startGenerationAttempt(tracker: ActiveRunTracker, taskId: number, attempt: number): void {
  if (taskId === tracker.generationTaskId && attempt === tracker.generationAttempt) return;
  if (taskId !== tracker.generationTaskId) tracker.generationTextStart = tracker.accumulatedText.length;
  tracker.generationTaskId = taskId;
  tracker.generationAttempt = attempt;
  tracker.attemptTextStart = tracker.accumulatedText.length;
  tracker.partialTextLen = 0;
  tracker.nextTextCheckpointAt = undefined;
}

function textReset(tracker: ActiveRunTracker): RunProgressEvent {
  return { type: "text_reset", data: { text: tracker.accumulatedText, generationTextStart: tracker.generationTextStart } };
}

function appendGenerationText(tracker: ActiveRunTracker, text: string, events: RunProgressEvent[], committed: boolean): void {
  // A retry can commit without a live frame. Compare its full answer with
  // everything shown for this generation, even the last attempt's live suffix.
  const earlier = tracker.accumulatedText.slice(tracker.generationTextStart, committed ? undefined : tracker.attemptTextStart);
  let published = Math.max(tracker.partialTextLen, earlier.length);
  if (earlier && !text.startsWith(earlier) && (committed || !earlier.startsWith(text))) {
    tracker.accumulatedText = tracker.accumulatedText.slice(0, tracker.generationTextStart);
    tracker.attemptTextStart = tracker.generationTextStart;
    tracker.partialTextLen = published = 0;
    events.push(textReset(tracker));
  }
  const delta = text.slice(published);
  tracker.partialTextLen = Math.max(tracker.partialTextLen, text.length);
  if (delta) {
    tracker.accumulatedText += delta;
    events.push({ type: "text_delta", data: { delta } });
  }
}

function processCommittedEntry(t: Engine, tracker: ActiveRunTracker, entry: EntryRecord): void {
  const entryNum = Number(entry.id);
  if (tracker.lastEntryId === null || entryNum <= tracker.lastEntryId || tracker.settled) return;
  tracker.lastEntryId = entryNum;
  const events: RunProgressEvent[] = [];

  if (AssistantEntry.is(entry)) {
    tracker.lastMessageEntryId = entryNum;
    const msg = entry.model?.[0];
    if (msg?.role === "assistant") {
      const taskId = Number(entry.byTaskId ?? entry.id);
      if (taskId !== tracker.generationTaskId) startGenerationAttempt(tracker, taskId, -1);
      appendGenerationText(tracker, extractAssistantText(msg), events, true);
      // Pi can persist the interrupted attempt as an aborted assistant entry and then
      // retry in the same task. Its streamed prefix still belongs to this generation.
      if (msg.stopReason !== "aborted" && msg.stopReason !== "error") {
        tracker.generationTaskId = null;
      }
      for (const tc of extractAssistantToolCalls(msg)) {
        addToolStart(t, tracker, events, { callId: tc.id, name: tc.name, args: tc.arguments ?? {} });
      }
    }
  } else if (ToolResultEntry.is(entry)) {
    tracker.lastMessageEntryId = entryNum;
    const msg = entry.model?.[0];
    if (msg?.role === "toolResult") {
      addToolEnd(t, tracker, events, {
        callId: msg.toolCallId,
        name: msg.toolName,
        ok: !msg.isError,
        ...(msg.isError ? { isError: true } : {}),
      });
    }
  } else if (CamelRunUserEntry.is(entry) && entry.data.runId === tracker.runId) {
    tracker.lastMessageEntryId = entryNum;
    // V2-L44. Use the prompt's write for first output instead. Pi already persisted the
    // prompt and it emits no progress, so its cursor can ride the next checkpoint.
    if (tracker.lastRepoCommit) recordEntryMeta(t, entryNum, tracker.runId, undefined, tracker.lastRepoCommit);
    return;
  }

  // Pi persists transcript entries before publishing them. Save our delivery cursor
  // and the progress it represents before exposing any events.
  const persisted = t.host.ctx.storage.transactionSync(() => {
    if (!persistStreamProgress(t, tracker, events)) return false;
    if (CompactionEntry.is(entry)) {
      t.host.recordAndBroadcastEvent(null, "context_compacted", {
        upToSeq: entry.head !== undefined ? Number(entry.head) : entryNum,
        reason: (entry.data as { reason?: string } | undefined)?.reason ?? "auto",
      });
    }
    if (tracker.lastMessageEntryId === entryNum && tracker.lastRepoCommit) {
      recordEntryMeta(t, entryNum, tracker.runId, undefined, tracker.lastRepoCommit);
    }
    return true;
  });
  if (persisted && !tracker.aborted) broadcastRunProgress(t, tracker, events);
}

export async function syncRunEntriesFromPi(t: Engine, tracker: ActiveRunTracker, through?: EntryId): Promise<void> {
  if (tracker.nextRunEntryId !== null) {
    through = Math.min(through ?? Number.MAX_SAFE_INTEGER, tracker.nextRunEntryId - 1) as EntryId;
  }
  if (tracker.lastEntryId === null || (through !== undefined && through <= tracker.lastEntryId)) return;
  const minEntryId = (tracker.lastEntryId + 1) as EntryId;
  const conv = await t.getRootConversation();
  if (!conv) return;
  let cursor: import("@earendil-works/pi-durable").Cursor | undefined;
  do {
    const page = await conv.entries(
      { order: "ascending", minEntryId, maxEntryId: through },
      RUN_ENTRY_PAGE_SIZE,
      cursor,
      BG,
    );
    for (const entry of page.items) {
      if (!isBeforeFollowingRun(tracker, entry)) return;
      processCommittedEntry(t, tracker, entry);
    }
    cursor = page.next;
  } while (cursor && !tracker.settled);
}

// A looping attempt can be replaced even after clients saw its prefix. Keep the same
// cursor as the Pi watch for reconnects, but never make this partial a transcript entry.
export function streamPartial(t: Engine, taskId: number, message: AssistantMessage | null): void {
  const tracker = t.activeTracker;
  if (!tracker || tracker.settled) return;
  if (!message) {
    if (tracker.generationTaskId === taskId) {
      const changed = tracker.accumulatedText.length > tracker.attemptTextStart;
      tracker.accumulatedText = tracker.accumulatedText.slice(0, tracker.attemptTextStart);
      tracker.partialTextLen = 0;
      tracker.nextTextCheckpointAt = undefined;
      if (changed) publishLiveProgress(t, tracker, [textReset(tracker)]);
    }
    return;
  }
  if (tracker.aborted || tracker.settling) return;
  // Thinking and tool arguments can progress without a text event or a live subscriber.
  t.host.noteRunActivity?.(tracker.runId);
  if (!tracker.watchHandle) return;
  const events: RunProgressEvent[] = [];
  appendPartial(t, tracker, taskId, message.timestamp, message, events);
  publishLiveProgress(t, tracker, events);
}

// V2-L73. Fan out every live frame through the resident replay buffer. Save the
// first prefix of each attempt, then checkpoint at most every five seconds.
// Tools, resets, committed entries and billing still have their own barriers.
function publishLiveProgress(t: Engine, tracker: ActiveRunTracker, events: RunProgressEvent[]): void {
  if (!events.length || tracker.aborted || tracker.settled) return;
  const now = Date.now();
  if (events.length !== 1 || events[0]!.type !== "text_delta" || now >= (tracker.nextTextCheckpointAt ?? 0)) {
    if (!persistStreamProgress(t, tracker, events)) return;
    if (events.some(event => event.type === "text_delta")) tracker.nextTextCheckpointAt = now + 5_000;
  } else {
    // V2-L75. Even a frame between checkpoints must pass the same status
    // check as the guarded UPDATE. No await between this read and fanout.
    if (!t.host.ctx.storage.sql.exec(
      "SELECT 1 FROM runs WHERE id = ? AND status IN ('running', 'input_required')", tracker.runId,
    ).toArray().length) return;
  }
  broadcastRunProgress(t, tracker, events);
}

function appendPartial(t: Engine, tracker: ActiveRunTracker, taskId: number, attempt: number, message: AssistantMessage, events: RunProgressEvent[]) {
  startGenerationAttempt(tracker, taskId, attempt);
  signalThinking(t, tracker, taskId, tracker.generationAttempt, message);
  // A whitespace-only preview can still become a discarded blank attempt.
  const text = extractAssistantText(message);
  if (text.trim()) appendGenerationText(tracker, text, events, false);
}

function processLiveProgress(t: Engine, tracker: ActiveRunTracker, live: LiveState | undefined): void {
  if (tracker.submissionId === null || !live?.run?.inputs.includes(tracker.submissionId)) return;
  const events: RunProgressEvent[] = [];

  if (live.generation?.message) {
    const taskId = Number(live.run.taskId);
    const { attempt, message } = live.generation;
    appendPartial(t, tracker, taskId, attempt, message as unknown as AssistantMessage, events);
  }

  for (const slot of live.tools ?? []) {
    addToolStart(t, tracker, events, { callId: slot.callId, name: slot.name });
    if (slot.status === "done") {
      const ok = !slot.diagnostics?.some((d) => d.severity === "error");
      addToolEnd(t, tracker, events, { callId: slot.callId, name: slot.name, ok });
    }
  }
  for (const nested of live.nestedTools ?? []) {
    const call = { callId: nested.callId, name: nested.name, parentCallId: nested.parentCallId };
    addToolStart(t, tracker, events, { ...call, args: progressNestedArgs(nested.arguments) });
    if (nested.status === "done") {
      addToolEnd(t, tracker, events, {
        ...call,
        ok: !nested.summary?.isError,
        ...(nested.summary?.error ? { error: nested.summary.error } : {}),
      });
    }
  }

  publishLiveProgress(t, tracker, events);
}

export async function startWatchForTracker(t: Engine, tracker: ActiveRunTracker): Promise<void> {
  if (tracker.watchHandle || tracker.watchStarting || tracker.settling || tracker.settled || tracker.aborted) return;
  tracker.watchStarting = true;
  try {
    await tracker.watchProcessing?.catch(() => {});
    await refreshRunSubmission(t, tracker);
    if (tracker.lastEntryId === null || tracker.settling || tracker.settled || tracker.aborted) return;
    const watch = await t.harness.watch({
      from: (tracker.lastEntryId + 1) as EntryId,
      min: 1,
      max: RUN_ENTRY_PAGE_SIZE,
    });
    if (tracker.settling || tracker.settled || tracker.aborted) {
      await watch.stop();
      return;
    }
    tracker.watchHandle = watch;
    void watch.closed.then(() => {
      if (tracker.watchHandle === watch) tracker.watchHandle = null;
    });
    const processView = async (view: typeof watch.value) => {
      const canProcess = () => tracker.watchHandle === watch &&
        !tracker.settled && !tracker.pausedForInput && !tracker.aborted;
      if (!canProcess()) return;
      const live = view.docs["pi.live"] as LiveState | undefined;
      if (tracker.submissionId === null || !live?.run?.inputs.includes(tracker.submissionId)) {
        await refreshRunSubmission(t, tracker);
        if (!canProcess()) return;
        observeFollowingRun(tracker, live);
      }
      // A slow subscriber can fall behind the watch's bounded window.
      if (view.before !== undefined) await t.syncRunEntriesFromPi(tracker, view.before);
      if (!canProcess()) return;
      for (const entry of view.entries) {
        if (!isBeforeFollowingRun(tracker, entry)) break;
        processCommittedEntry(t, tracker, entry);
      }
      processLiveProgress(t, tracker, live);
    };

    const consume = async (view: typeof watch.value) => {
      const processing = processView(view);
      tracker.watchProcessing = processing;
      try {
        await processing;
      } finally {
        if (tracker.watchProcessing === processing) tracker.watchProcessing = null;
      }
    };
    try {
      await consume(watch.value);
    } catch (error) {
      await watch.stop();
      throw error;
    }
    if (tracker.watchHandle === watch) {
      watch.start(async (call) => {
        if (call.kind === "value") await consume(call.value);
      });
    }
  } finally {
    tracker.watchStarting = false;
  }
}

function countRunModelResponses(t: Engine, tracker: ActiveRunTracker): number | undefined {
  // V2-OPS-3: settlement is once per run; the chart counts each provider response.
  // The committed transcript survives retries and isolate restarts. A missing legacy
  // boundary cannot safely be replaced by the whole conversation's response count.
  if (tracker.baselineEntryId === null || tracker.lastEntryId === null) return undefined;
  const until = Math.min(tracker.lastEntryId, (tracker.nextRunEntryId ?? Number.MAX_SAFE_INTEGER) - 1);
  const row = t.host.ctx.storage.sql.exec<{ responses: number }>(
    `SELECT COUNT(*) AS responses FROM pi_entries
       WHERE conversation_id = ?1 AND id > ?2 AND id <= ?3
         AND json_extract(record, '$.kind') = 'pi.assistant'
         AND (
           COALESCE(json_extract(record, '$.model[0].stopReason'), 'stop') NOT IN ('aborted', 'error')
           OR COALESCE(json_extract(record, '$.model[0].usage.totalTokens'), 0) > 0
         )`,
    ROOT_CONVERSATION_ID, tracker.baselineEntryId, until,
  ).one();
  return Number(row.responses) + (tracker.discardedResponses ?? 0);
}

export function trackSubmissionSettlement(t: Engine, tracker: ActiveRunTracker, attachWatch = false): Promise<void> {
  if (tracker.promptPending || tracker.submitting) return Promise.resolve();
  if (tracker.watchPromise) return tracker.watchPromise;
  let work!: Promise<void>;
  work = (async () => {
    const cfg = t.host.getConfig();
    let warnedAboutBoundary = false;
    const warnIfBoundaryMissing = () => {
      if (tracker.baselineEntryId !== null || warnedAboutBoundary) return;
      warnedAboutBoundary = true;
      console.warn(JSON.stringify({
        event: "run_recovery_boundary_missing",
        agentId: cfg.id,
        runId: tracker.runId,
      }));
    };

    const flushWatch = async (ignoreErrors: boolean) => {
      if (tracker.watchHandle) {
        await new Promise((r) => setTimeout(r, 0));
        const watch = tracker.watchHandle;
        tracker.watchHandle = null;
        await (ignoreErrors ? watch?.stop().catch(() => {}) : watch?.stop());
      }
      await (ignoreErrors ? tracker.watchProcessing?.catch(() => {}) : tracker.watchProcessing);
    };

    let detachedForPark = false;
    try {
      if (
        tracker.agentSegStartedAt === null &&
        !tracker.settled &&
        !tracker.pausedForInput &&
        t.harness.isActive() &&
        !runHasParkedWaits(t, tracker.runId)
      ) {
        tracker.agentSegStartedAt = Date.now();
        persistTrackerProgress(t, tracker);
      }
      if (attachWatch && !tracker.watchHandle) {
        await startWatchForTracker(t, tracker).catch(() => {});
      }
      const outcome = await t.harness.waitWhileActive(tracker.runId);
      if (outcome.parked) {
        await flushWatch(true);
        if (tracker.baselineEntryId !== null && t.harness.isOpen()) {
          const pi = await t.harness.pi();
          observeFollowingRun(tracker, await pi.snapshot(LiveDoc, ROOT_CONVERSATION_ID, BG));
          await t.syncRunEntriesFromPi(tracker);
        }
        if (await pauseTrackerForPendingInputIfParked(t, tracker)) {
          detachedForPark = true;
          return;
        }
        if (!tracker.settled && !tracker.pausedForInput) {
          // MONEY: while pi is parked/sleeping and holding no isolate invocation, stop metering agent time.
          if (tracker.agentSegStartedAt !== null) {
            accrueTrackerAgentTime(tracker);
            tracker.agentSegStartedAt = null;
          }
          persistTrackerProgress(t, tracker);
        }
        detachedForPark = true;
        return;
      }
      const result = outcome.result;

      // Give the last watch publication a chance to flush, then finish from Pi's committed transcript.
      tracker.settling = true;
      await flushWatch(false);
      await refreshRunSubmission(t, tracker);
      warnIfBoundaryMissing();
      if (tracker.baselineEntryId !== null && (result.status === "done" || result.reason !== "not_found")) {
        // A persisted baseline can exist even if the isolate stopped before Pi accepted the prompt.
        const pi = await t.harness.pi();
        observeFollowingRun(tracker, await pi.snapshot(LiveDoc, ROOT_CONVERSATION_ID, BG));
        await t.syncRunEntriesFromPi(tracker);
      }

      if (tracker.settled) return;

      await t.recordRunRepoCommit(tracker, t.host.readConfigOrNull() ?? cfg);

      if (tracker.generationSpend) await refreshGenerationSpend(t.host.env, cfg.tenantId, tracker.generationSpend);
      const effectiveSpentUsd = runSpendUsd(tracker);
      const maxOutput = tracker.runLimits.maxOutputTokens;
      const limitError =
        tracker.limitError ?? tracker.spendLimitError ??
        (result.status !== "done" && result.reason === "model_error" ? classifyStreamGuardError(result.detail) : null) ??
        (tracker.spendLimitUsd !== null &&
        tracker.spendLimitUsd >= 0 &&
        effectiveSpentUsd > tracker.spendLimitUsd
          ? {
              code: "spend_limit_exceeded",
              message: `Run spend limit exceeded ($${effectiveSpentUsd.toFixed(6)} > $${tracker.spendLimitUsd.toFixed(6)})`,
            }
          : null) ??
        (maxOutput !== null && tracker.usage.outputTokens > maxOutput
          ? { code: "output_limit_exceeded", message: `Run output limit exceeded (${tracker.usage.outputTokens} > ${maxOutput} tokens)` }
          : null);

      // The model kept stopping at its output limit with nothing to show, after the length guard's continuations:
      // a failure, never an empty `completed` (length-guard.ts).
      const outputLimitError = result.status === "done" && !limitError && result.emptyAtOutputLimit
        ? maxOutputTokensError()
        : null;

      // The run's verify step, after the agent's turns and before the run is terminal: in the same sandbox, with its
      // own timeout. Not for a cancelled run or one over its spend limit; its result never changes the run's status.
      const cancelledByCaller = tracker.aborted || (result.status !== "done" && result.reason === "aborted");
      if (!limitError && !cancelledByCaller) {
        // TODO(bash-cap workstream): a verifier longer than the concurrency slot's lease (600 s) is not renewed while
        // the run settles (engine-billing.ts renewConcurrencySlotIfDue skips a settling tracker).
        await runVerification(t, tracker).catch((err: unknown) => {
          console.error(JSON.stringify({ event: "run_verification_failed", runId: tracker.runId, error: err instanceof Error ? err.message : String(err) }));
        });
      }

      // An outcome the grader could not evaluate fails the run: the answer stood, but no verdict was made.
      const graderError = result.status === "done" && !limitError && !outputLimitError
        ? readRunOutcome(t.host.ctx.storage.sql, tracker.runId)?.evaluations.at(-1)?.error
        : undefined;
      if (outputLimitError) {
        t.finishTrackedRun(tracker, { status: "failed", error: outputLimitError });
      } else if (graderError) {
        t.finishTrackedRun(tracker, { status: "failed", error: { code: "outcome_grader_failed", message: graderError } });
      } else if (result.status === "done" && !limitError) {
        const text = result.text ?? tracker.accumulatedText;
        const output = tracker.outputSchema ? tryParseStructuredOutput(text) : null;
        const outputGrade = tracker.outputSchema ? await gradeFinalAnswer(t, tracker, tracker.outputSchema, text) : undefined;
        tracker.terminalCalls = result.terminalCalls;
        t.finishTrackedRun(tracker, { status: "completed", text, output, outputGrade });
      } else {
        const isCancelled =
          !limitError &&
          (tracker.aborted || (result.status !== "done" && result.reason === "aborted"));
        const error = limitError ?? (isCancelled
            ? { code: "cancelled", message: "Cancelled via abort" }
            : (() => {
                const code = (result.status !== "done" ? result.reason : null) || "run_failed";
                const detail = result.status !== "done" ? result.detail : undefined;
                // The provider's own message (scrubbed, truncated), not just the reason.
                if (code === "model_error") {
                  const modelError = modelErrorFromProvider(detail);
                  // An explicit "off" the provider refuses is the caller's setting, not retried at another level.
                  if (modelError.providerError === "reasoning_required" && cfg.thinkingLevel === "off") {
                    return { ...modelError, code: "reasoning_required" };
                  }
                  return modelError;
                }
                return {
                  code,
                  message: detail
                    ? `Run ended unanswered (${code}): ${scrubProviderError(detail)}`
                    : `Run ended unanswered (${code})`,
                };
              })());
        t.finishTrackedRun(tracker, { status: isCancelled ? "cancelled" : "failed", error });
      }
      tracker.settled = true;
    } catch (err) {
      warnIfBoundaryMissing();
      tracker.settling = true;
      const apiErr = extractApiError(err);
      const code = apiErr?.code ?? "run_failed";
      const message = apiErr?.message ?? (err instanceof Error ? err.message : String(err));
      t.finishTrackedRun(tracker, {
        status: "failed",
        error: { code, message, ...(apiErr?.providerError ? { providerError: apiErr.providerError } : {}) },
      });
      tracker.settled = true;
    } finally {
      if (tracker.watchPromise === work) {
        tracker.watchPromise = null;
      }
      if (tracker.watchHandle) {
        await tracker.watchHandle.stop().catch(() => {});
        tracker.watchHandle = null;
      }
      if (detachedForPark && !tracker.settled) {
        if (
          canAttachTracker(t, tracker) &&
          (t.harness.isActive() || await t.harness.isSubmissionSettledOrMissing(tracker.runId).catch(() => false))
        ) {
          void reattachActiveTracker(t).catch(() => {});
        }
        return;
      }
      // MONEY: finishTrackedRun wrote the charge-owed row with the terminal state (on every branch above).
      // Ensure a durable alarm is armed before attempting the fast-path flush so eviction mid-flush
      // cannot strand the settlement row unarmed (pi may have already cancelled PI_ACTIVE_JOB via onIdle).
      if (!t.host.isDestroying()) {
        const now = Date.now();
        const activeWake = t.host.alarmJobs.get(PI_ACTIVE_JOB);
        const periodic = t.host.alarmJobs.get("camelrun:periodic");
        const hasNearAlarm =
          Boolean(activeWake) ||
          (periodic !== undefined && periodic.time > now && periodic.time <= now + SETTLEMENT_CLAIM_MS);
        if (!hasNearAlarm) {
          // Arm camelrun:periodic directly via AlarmJobs (0 SQL reads vs full scheduleNextAlarm scan;
          // final scheduleNextAlarm() after onRunSettled reconciles or cancels it cleanly).
          await t.host.alarmJobs
            .push({
              id: "camelrun:periodic",
              fn: "camelrun_periodic",
              time: now + 250,
              retry: "retry",
            })
            .catch((error: unknown) => {
              console.error("alarmJobs.push failed before settlement flush", tracker.runId, error instanceof Error ? error.message : String(error));
            });
        } else {
          await t.host.alarmJobs.rearm().catch((error: unknown) => {
            console.error("alarmJobs.rearm failed before settlement flush", tracker.runId, error instanceof Error ? error.message : String(error));
          });
        }
      }
      await flushSettlement(t, `run:${tracker.runId}`);
      await releaseTrackerSlot(t, tracker);
      if (t.activeTracker === tracker) {
        t.activeTracker = null;
      }
      if (t.host.getActiveRunId() === tracker.runId) {
        t.host.setActiveRunId(null);
      }
      t.host.onRunSettled?.(tracker.runId);
      if (!t.host.isDestroying()) {
        await t.host.scheduleNextAlarm().catch((error: unknown) => {
          console.error("scheduleNextAlarm failed after run settled", tracker.runId, error instanceof Error ? error.message : String(error));
        });
        await t.host.alarmJobs.rearm().catch((error: unknown) => {
          console.error("alarmJobs.rearm failed after run settled", tracker.runId, error instanceof Error ? error.message : String(error));
        });
      }
      t.host.notifyRunWaiters(tracker.runId);
      // The history builtin's index follows each run (a tool call catches up whatever this misses).
      if (!t.host.isDestroying() && t.historyEnabled()) {
        t.host.ctx.waitUntil(t.indexHistory(10_000).catch((err: unknown) => {
          console.warn("history index catch-up failed", err instanceof Error ? err.message : String(err));
        }));
      }
    }
  })();

  tracker.watchPromise = work;
  t.host.ctx.waitUntil(work);
  return work;
}

/**
 * MONEY: settle runs made terminal outside `finishTrackedRun` (abort/supersede of a paused run). Stamps every
 * such run, writes a charge-owed row for the billable ones and delivers them now; the periodic job is the net
 * for whatever this misses. Never throws.
 */
export async function reconcileTerminalRuns(t: Engine): Promise<void> {
  if (t.host.isDestroying()) return;
  const cfg = t.host.readConfigOrNull();
  if (!cfg) return;
  let enqueued: string[] = [];
  try {
    enqueued = await reconcileUnsettledRuns(t.host.ctx.storage.sql, {
      tenantId: cfg.tenantId,
      agentId: cfg.id,
      agentKey: cfg.key,
      fallbackModel: async () => (await t.resolveDefaultConfig(cfg)).model,
    });
  } catch (error) {
    logSettlementFailure({
      event: "settlement_retry_scheduled",
      source: "agent:reconcile",
      tenantId: cfg.tenantId,
      refId: "",
      costUsd: 0,
      error,
    });
    return;
  }
  if (enqueued.length > 0 && !t.host.isDestroying()) {
    await t.host.scheduleNextAlarm().catch((error: unknown) => {
      console.error("scheduleNextAlarm failed before reconciled settlement flush", error instanceof Error ? error.message : String(error));
    });
  }
  for (const refId of enqueued) await flushSettlement(t, refId);
  if (enqueued.length > 0 && !t.host.isDestroying()) {
    await t.host.scheduleNextAlarm().catch((error: unknown) => {
      console.error("scheduleNextAlarm failed after reconciled settlement flush", error instanceof Error ? error.message : String(error));
    });
  }
}

/** Final grade of a run's answer: a pure re-check of the answer that stood, plus the durable retry count. */
async function gradeFinalAnswer(t: Engine, tracker: ActiveRunTracker, schema: Record<string, unknown>, text: string): Promise<OutputGrade> {
  const maxRetries = normalizeOutputSchemaRetries(tracker.outputSchemaRetries);
  let retries = 0;
  try {
    const conv = await t.getRootConversation();
    if (conv) {
      retries = await countCorrections(
        (query, limit, cursor) => conv.entries(query, limit, cursor, BG),
        tracker.answerEntryId ?? undefined,
      );
    }
  } catch {
    // A failed scan only understates `retries`; the verdict comes from the answer itself.
  }
  return buildOutputGrade(text, schema, retries, maxRetries);
}

// V2-L80. The winner of the terminal UPDATE owns capture cleanup, including when
// abort or supersede closes a parked run with no tracker watching it.
export function finishRunObservations(t: Engine,
  input: Omit<Parameters<typeof finalizeRunObsRecords>[2], "tenantId" | "agentId" | "definitionSlug">,
  cfg?: AgentConfig,
): void {
  if (!t.obsCapture) return;
  t.obsCapture.clearRun(input.runId);
  const agent = cfg ?? t.host.readConfigOrNull();
  if (!agent) return;
  const { ctx, env } = t.host;
  const { tenantId } = agent;
  finalizeRunObsRecords(ctx.storage.sql, env, {
    ...input, tenantId, agentId: agent.id, definitionSlug: agent.definition ?? "",
  });
  if (!env.TENANT_DO) return;
  ctx.waitUntil((async () => {
    const next = await drainAgentObsRecords({ sql: ctx.storage.sql, env, tenantId });
    if (next != null) {
      await t.host.alarmJobs.push({ id: OBS_FLUSH_JOB, fn: OBS_FLUSH_FN, time: Math.max(next, Date.now() + 1_000) });
    }
  })().catch(() => {}));
}

export function finishTrackedRun(t: Engine, tracker: ActiveRunTracker, terminal: { status: "completed"; text: string; output: unknown; outputGrade?: OutputGrade } |
      { status: "failed" | "cancelled"; error: RunErrorShape }): void {
  const completed = terminal.status === "completed";
  const endedAt = Date.now();
  let didFinish = false;
  const billingCfg = t.host.readConfigOrNull();
  const handoff = completed && tracker.terminalCalls && tracker.toolCalls.find(call =>
    call.ok && tracker.terminalCalls!.includes(call.id) && billingCfg?.handoffTools?.includes(call.name));
  // MONEY: bill the final running segment (a run that ends while paused has no open segment).
  accrueTrackerAgentTime(tracker, endedAt);
  tracker.agentSegStartedAt = null;
  t.host.ctx.storage.transactionSync(() => {
    const updated = t.host.ctx.storage.sql.exec(
      `UPDATE runs
         SET status = ?1, text = ?2, output_json = ?3, tool_calls_json = ?4,
             files_changed_json = ?5, usage_json = ?6, error_json = ?7, ended_at = ?8,
             pi_progress_json = NULL, settlement_enqueued_at = ?8, output_grade_json = ?10, agent_seg_started_at = NULL,
             commit_meta_json = ?11${handoff ? ", handoff_json = ?12" : ""}
         WHERE id = ?9 AND status IN ('running', 'input_required')`,
      terminal.status,
      completed ? terminal.text : tracker.accumulatedText,
      completed && terminal.output !== null ? JSON.stringify(terminal.output) : null,
      JSON.stringify(tracker.toolCalls),
      JSON.stringify([...tracker.filesChanged]),
      JSON.stringify(tracker.usage),
      completed ? null : JSON.stringify(terminal.error),
      endedAt,
      tracker.runId,
      completed && terminal.outputGrade ? JSON.stringify(terminal.outputGrade) : null,
      serializeCommitMeta(tracker),
      ...(handoff ? [JSON.stringify({ tool: handoff.name, callId: handoff.id, at: endedAt })] : []),
    );
    if (updated.rowsWritten === 0) return;
    didFinish = true;
    t.host.onRunTerminalInTx?.(
      tracker.runId,
      completed ? terminal.text : tracker.accumulatedText,
    );
    // MONEY: the charge owed for this run is committed with its terminal state, on every terminal branch
    // (completed, failed, cancelled). Delivery to TenantDO happens after the transaction and is retried.
    const usage = tracker.usage;
    const responseCount = countRunModelResponses(t, tracker);
    if (
      (responseCount ?? 0) > 0 ||
      usage.inputTokens > 0 ||
      usage.outputTokens > 0 ||
      usage.vmMs > 0 ||
      (usage.agentMs ?? 0) > 0 ||
      usage.costUsd > 0
    ) {
      if (billingCfg) {
        enqueueSettlement(t.host.ctx.storage.sql, {
          refId: `run:${tracker.runId}`,
          tenantId: billingCfg.tenantId,
          kind: "run",
          input: {
            responseCount,
            model: tracker.billingModel,
            inputTokens: usage.inputTokens,
            outputTokens: usage.outputTokens,
            cacheReadTokens: usage.cacheReadTokens ?? 0,
            vmMs: usage.vmMs,
            ...(usage.vmUsd !== undefined ? { vmUsd: usage.vmUsd } : {}),
            agentMs: usage.agentMs ?? 0,
            costUsd: usage.costUsd,
            ...(usage.costSource ? { costSource: usage.costSource } : {}),
            note: `Agent ${billingCfg.key} (${billingCfg.id})`,
            agentId: billingCfg.id,
            actor: tracker.actor,
            ...(usage.byok === true ? { byok: true } : {}),
          },
        }, endedAt);
      } else {
        logSettlementFailure({
          event: "settlement_dropped",
          source: "agent:run",
          tenantId: "",
          refId: `run:${tracker.runId}`,
          costUsd: usage.costUsd,
          error: new Error("agent config missing at run end"),
          analytics: t.host.env.ANALYTICS,
        });
      }
    }
    if (completed) {
      const delta = terminal.text.slice(tracker.accumulatedText.length);
      if (delta && tracker.baselineEntryId !== null) {
        t.host.broadcastEphemeralEvent(tracker.runId, "text_delta", { delta });
      }
      t.host.recordAndBroadcastEvent(tracker.runId, "run_completed", {
        runId: tracker.runId,
        text: terminal.text,
        output: terminal.output,
        ...(terminal.outputGrade ? { outputGrade: terminal.outputGrade } : {}),
        usage: tracker.usage,
      });
    } else {
      t.host.recordAndBroadcastEvent(
        tracker.runId,
        terminal.status === "cancelled" ? "run_cancelled" : "run_failed",
        terminal.status === "cancelled" ? { runId: tracker.runId } : {
          runId: tracker.runId,
          error: terminal.error,
        },
      );
    }
  });
  if (!didFinish || !billingCfg) return;
  const { env } = t.host;
  const capture = t.obsCapture;
  if (!capture && !env.ANALYTICS && !env.ANALYTICS_PIPELINE) return;
  let runConfigHash = "";
  try {
    runConfigHash = t.host.ctx.storage.sql.exec<{ config_hash: string | null }>(
      "SELECT config_hash FROM runs WHERE id = ?", tracker.runId,
    ).one().config_hash ?? "";
  } catch {}
  if (capture) {
    const obsErr = completed ? null : terminal.error;
    finishRunObservations(t, {
      runId: tracker.runId,
      status: terminal.status,
      errorCode: obsErr?.code ?? null,
      errorMessage: obsErr?.message ?? null,
      providerError: obsErr?.providerError,
      model: tracker.billingModel,
      actor: tracker.actor,
      configHash: runConfigHash,
    }, billingCfg);
  }
  if (env.ANALYTICS || env.ANALYTICS_PIPELINE) {
    try {
      recordCamelRunAnalytics(t.host.env, {
        event: completed ? "run_completed" : terminal.status === "cancelled" ? "run_cancelled" : "run_failed",
        tenantId: billingCfg.tenantId,
        agentId: billingCfg.id,
        runId: tracker.runId,
        actor: tracker.actor,
        configHash: runConfigHash || undefined,
        status: terminal.status,
        model: tracker.billingModel,
        errorCode: completed ? "" : terminal.error.code,
        errorSummary: completed ? "" : terminal.error.message,
        definitionSlug: billingCfg.definition ?? "",
        billingMode: tracker.usage.byok ? "byok" : "platform",
        durationMs: Math.max(0, endedAt - tracker.startedAt),
        ...tracker.usage,
        toolCallCount: tracker.toolCalls.length,
        filesChangedCount: tracker.filesChanged.size,
      });
    } catch {
      // Optional analytics must never affect settlement.
    }
  }
}
