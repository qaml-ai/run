// AgentDO workflows.
// Moved verbatim from the AgentDO class: each function takes the instance as `t` (see ./context.ts).
import { builtinAllowed } from "../lib/agent-policy.ts";
import type { Agent } from "./context.ts";
import { randomId, sha256Hex } from "../crypto.ts";
import { recordCamelRunAnalytics } from "../analytics.ts";
import { logEvent } from "../lib/reliable.ts";
import { inspectOAuthGrant } from "../oauth.ts";
import { hasScope, intersectScopes } from "../lib/scopes.ts";
import { API_ERROR_CODES, apiError, type ApiErrorCode } from "../lib/error-codes.ts";
import {
  buildToolTimeoutError,
  buildToolTimeoutProperties,
  hasInteractiveWait,
  isOwnerIdempotentTool,
  isOwnerMutatingTool,
  isTransportTimeoutError,
  resolveWfAutoParkThresholdMs,
  resolveWfChildParkThresholdMs,
  slowCallCeilingMs,
  WF_COMMIT_CEILING_MS,
  WF_MAX_HELD_CALLS_PER_AGENT,
} from "../lib/codemode-park-policy.ts";
import { getTenantStub, isMissingRpcMethod } from "../tenant-rpc.ts";
import { getAgentStub, isParentWaitSettled } from "./shared.ts";
import { materializeRunRecord } from "./runs.ts";
import { ApiError, extractApiError } from "../types.ts";
import {
  errorToCodemodeOutcome,
  executeAgentWorkflow,
  getWorkflowPreludeHash,
  getPreDecisionPreludeHash,
  isCommittedStepResult,
  isWorkflowInflightEnvelope,
  isWorkflowResumeToolEnvelope,
  WF_ERROR_ENVELOPE_KEY,
  WF_INFLIGHT_ENVELOPE_KEY,
  WF_MAX_RESUME_ATTEMPTS,
  WF_MAX_WALL_MS,
  WorkflowCallParkedSignal,
  wrapCommittedStepResult,
  type WorkflowErrorEnvelope,
  type WorkflowExecutionSummary,
  type WorkflowInflightEnvelope,
  type WorkflowRecord,
  type WorkflowSettledWaitStep,
} from "../workflows.ts";
import {
  abortWorkflowController,
  createWorkflowExecutionController,
  listWorkflows as listWorkflowsCtrl,
  parseWorkflowPersistedState,
  resumeIdleWorkflows as resumeIdleWorkflowsCtrl,
  resumeWorkflow as resumeWorkflowCtrl,
  stopAllWorkflows as stopAllWorkflowsCtrl,
  WorkflowIdlePausedError,
  type WorkflowPersistedState,
  type WorkflowRunnerAuth,
  type WorkflowStartOptions,
} from "../swarm/workflow-step.ts";
import { normalizeOptionalSpendLimit } from "../swarm/types.ts";
import {
  abortHeldCallsForWorkflow,
  buildExpiredWaitOutcome,
  buildTimerResolvedOutcome,
  cancelOpenWorkflowWaitsTx,
  cancelProvisionalWaitTx,
  cancelWorkflowActiveJobIfIdle,
  cancelWorkflowWaitsByIdsTx,
  cleanupControlStepCache,
  consumeRecentChildSettlement,
  countPendingMcpTaskParks,
  createBoundedStepCache,
  deleteLiveAttemptIfMatch,
  deliverWorkflowChildSignal as deliverWorkflowChildSignalImpl,
  deliverWorkflowDelegateSlot as deliverWorkflowDelegateSlotImpl,
  deliverWorkflowHostRunSettled as deliverWorkflowHostRunSettledImpl,
  ensureWorkflowActiveJobSync,
  expireDueWorkflowWaits as expireDueWorkflowWaitsImpl,
  expireWorkflowWait,
  getLiveAttempt,
  getWorkflowWaits,
  hasDueWaitingRowTx,
  hasInteractiveWaitingRowTx,
  isAttemptEpochCurrent,
  listWaitingChildAgentsTx,
  listWaitingMcpTasksTx,
  parkWorkflowTx,
  parseWaitMeta,
  persistMcpTaskWaitTx,
  processDueWorkflowCallTimers as processDueWorkflowCallTimersImpl,
  readWaitingRowByStep,
  readWorkflowWait,
  reconcileEvictedSlowCallsTx,
  registerLiveAttempt,
  replaceSlowCallWithWaitTx,
  resetScopeDeliveryJournal,
  resolveWorkflowWait,
  respondToWorkflowWaitImpl,
  scheduleWorkflowWaitExpiryAlarmSync,
  shortenChildWaitSlowAtTx,
  startProvisionalWaitTx,
  listWaitingSummariesTx,
  WF_CALL_TIMER_FN,
  WF_RESUME_TOOL_ENVELOPE_KEY,
  WORKFLOW_ACTIVE_FN,
  WORKFLOW_ACTIVE_INTERVAL_MS,
  WORKFLOW_ACTIVE_JOB,
  WORKFLOW_WAIT_EXPIRY_FN,
  WORKFLOW_WAIT_EXPIRY_JOB,
  type LiveChildWaiter,
  type LiveWorkflowAttempt,
  type ParkedWaitSpec,
  type PutStepDeliveryParams,
  type WaitOutcome,
  type WorkflowResumeToolEnvelope,
  type WorkflowWaitAnswerBody,
  type WorkflowWaitMeta,
  type WorkflowWaitResponse,
} from "./workflow-waits.ts";
import {
  abortPreDispatchWsToolTx,
  abortPrePostAsyncWebhookTx,
  clearMutatingToolInflightTx,
  commitToolStepAtomicallyTx,
  markMutatingToolInflightTx,
  preDispatchWsToolTx,
  prePostAsyncWebhookTx,
  runWithWorkflowLocalSqlTx,
  settleAsyncWebhookInlineTx,
} from "./workflow-class-a.ts";
import { findSocketIdForTool } from "./events.ts";
import {
  cancelMcpTasksBestEffort,
  extractMcpCancelTargetsFromSpecs,
  pollDueMcpTasks as pollDueMcpTasksImpl,
  reserveMcpTaskSlot,
  WORKFLOW_MCP_TASK_POLL_FN,
  type McpTaskCancelTarget,
} from "./workflow-mcp-tasks.ts";
import { isWorkflowToolParkRequest, type WorkflowToolInteractiveOptions, type WorkflowToolParkPayload } from "../pi/engine-steps.ts";
import { ChildRunSettled, DelegateSlotAvailable } from "../pi/park-signals.ts";
import { trackAuxiliaryWork } from "./maintenance.ts";
import { inTransaction, queueWorkflowOutbox } from "../lib/workflow-notify.ts";
import { armDeliveryAlarmAndDrain, kickDeliveryAlarmAndDrain } from "./delivery.ts";

export {
  getWorkflowWaits,
  WORKFLOW_ACTIVE_FN,
  WORKFLOW_ACTIVE_INTERVAL_MS,
  WORKFLOW_ACTIVE_JOB,
  WORKFLOW_MCP_TASK_POLL_FN,
  WORKFLOW_WAIT_EXPIRY_FN,
  WORKFLOW_WAIT_EXPIRY_JOB,
};

function parseJsonRecordLocal(raw: string | null | undefined): Record<string, unknown> | undefined {
  if (typeof raw !== "string" || !raw) return undefined;
  try {
    const parsed = JSON.parse(raw) as unknown;
    return parsed && typeof parsed === "object" && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : undefined;
  } catch {
    return undefined;
  }
}

/** Require a numeric codemode `callId` before committing or failing a workflow wait step. */
export function requireNumericStepCallId(callId: number | undefined, caller: string): number {
  if (typeof callId !== "number" || !Number.isFinite(callId)) {
    throw new Error(`${caller} requires a numeric callId`);
  }
  return callId;
}

/** Fail closed if local SQLite writes were staged after a workflow step already delivered its result. */
export function assertNoPostDeliveryStagedWrites(
  stepKey: string,
  stagedWrites: readonly unknown[],
): void {
  if (stagedWrites.length > 0) {
    throw new Error(
      `Workflow step '${stepKey}' produced staged SQLite writes after result delivery`,
    );
  }
}

export type RunWorkflowBody = WorkflowStartOptions;

/** A stored workflow record (`workflow_runs.record_json`) stays well under the 2 MB DO SQLite row limit. */
export const WORKFLOW_RECORD_MAX_CHARS = 1_000_000;

/**
 * Maximum UTF-8 byte length of a workflow script (`workflow_runs.code`). Kept at 512 KiB so `code` plus
 * `record_json` (capped at `WORKFLOW_RECORD_MAX_CHARS` chars) stays well under the 2 MB DO SQLite row limit.
 */
export const WORKFLOW_CODE_MAX_BYTES = 512 * 1024;

export function checkWorkflowCode(code: unknown): asserts code is string {
  if (typeof code !== "string" || !code.trim()) {
    throw new ApiError(400, "invalid_request", "`code` is required");
  }
  const codeBytes = new TextEncoder().encode(code).byteLength;
  if (codeBytes > WORKFLOW_CODE_MAX_BYTES) {
    throw new ApiError(
      413,
      "payload_too_large",
      `Workflow script is ${codeBytes} bytes; the maximum is ${WORKFLOW_CODE_MAX_BYTES} bytes`,
    );
  }
}

// V2-L82. The input shares a 2 MB SQLite row with the 512 KiB script, record and replay
// state. Bound the UTF-8 JSON we persist and copy to the sandbox on each attempt.
export function checkWorkflowInput(input: unknown): void {
  if (input !== undefined && new TextEncoder().encode(JSON.stringify(input)).length > 64 * 1024) {
    throw new ApiError(413, "payload_too_large", "Workflow input exceeds 65536 bytes of UTF-8 JSON");
  }
}

// Keep old checksums for scripts without input. Distinguish the hash of a pair from that of
// a script whose source happens to be the same JSON.
async function workflowHash(code: string, input: unknown): Promise<string> {
  return input === undefined ? sha256Hex(code) : `input:${await sha256Hex(JSON.stringify([code, input]))}`;
}

type WorkflowRow = {
  id: string;
  scope: string;
  status: string;
  record_json: string;
  started_at: number;
  code: string | null;
  resume_count: number;
  resumed_at: number | null;
  state_json?: string | null;
  code_hash?: string | null;
  park_count?: number | null;
  attempt_epoch?: number | null;
  active_elapsed_ms?: number | null;
  prelude_hash?: string | null;
  started_at_virtual?: number | null;
  seed?: number | null;
  sandbox_fingerprint?: string | null;
};

const schemaCapsCache = new WeakMap<SqlStorage, { hasWaitsTable: boolean; hasParkCols: boolean }>();

// V2-L77. The first alarm can interrupt a run. Reuse what ensureSql just
// installed and keep the probes below for callers opening a partial schema.
export function markWorkflowSchemaReady(sql: SqlStorage): void {
  schemaCapsCache.set(sql, { hasWaitsTable: true, hasParkCols: true });
}

function getSchemaCaps(t: Agent): { hasWaitsTable: boolean; hasParkCols: boolean } {
  const sql = t.ctx.storage.sql;
  const cached = schemaCapsCache.get(sql);
  if (cached && cached.hasWaitsTable && cached.hasParkCols) return cached;
  const hasWaitsTable =
    cached?.hasWaitsTable ||
    sql
      .exec(`SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'workflow_waits' LIMIT 1`)
      .toArray().length > 0;
  const hasParkCols =
    cached?.hasParkCols ||
    sql
      .exec<{ name: string }>(`PRAGMA table_info(workflow_runs)`)
      .toArray()
      .some((c) => c.name === "attempt_epoch");
  const next = { hasWaitsTable, hasParkCols };
  if (hasWaitsTable || hasParkCols) schemaCapsCache.set(sql, next);
  return next;
}

function isLegacyExecuteRow(row: WorkflowRow): boolean {
  return (
    row.started_at_virtual == null &&
    row.seed == null &&
    row.sandbox_fingerprint == null
  );
}

function emitResumeIncompatible(t: Agent, workflowId: string, reason: string, details: string): void {
  const cfg = t.readConfigOrNull();
  const tenantId = cfg?.tenantId ?? "";
  const agentId = cfg?.id ?? "";
  recordCamelRunAnalytics(t.env, {
    event: "codemode_resume_incompatible_total",
    tenantId,
    agentId,
    runId: workflowId,
    errorCode: reason,
    errorSummary: details,
  });
  logEvent("codemode_resume_incompatible", {
    tenantId,
    agentId,
    workflowId,
    reason,
    details,
  });
}

function normalizeWorkflowRecord(
  t: Agent,
  raw: WorkflowRecord,
  row?: {
    resume_count?: number | null;
    resumed_at?: number | null;
    park_count?: number | null;
  },
): WorkflowRecord {
  const { waiting: _staleWaiting, ...rest } = raw;
  const waiting =
    raw.status === "parked" && getSchemaCaps(t).hasWaitsTable
      ? listWaitingSummariesTx(t, raw.workflowId)
      : undefined;
  return {
    ...rest,
    parkCount: typeof raw.parkCount === "number" ? raw.parkCount : Number(row?.park_count ?? 0),
    ...(waiting && waiting.length > 0 ? { waiting } : {}),
    resumeCount: typeof raw.resumeCount === "number" ? raw.resumeCount : Number(row?.resume_count ?? 0),
    resumedAt: raw.resumedAt !== undefined ? raw.resumedAt : (row?.resumed_at ?? null),
  };
}

function readWorkflowRecordRaw(t: Agent, workflowId: string): WorkflowRecord | null {
  const row = t.ctx.storage.sql
    .exec<WorkflowRow>(`SELECT * FROM workflow_runs WHERE id = ?1`, workflowId)
    .toArray()[0];
  if (!row) return null;
  return normalizeWorkflowRecord(t, JSON.parse(row.record_json) as WorkflowRecord, row);
}

function notifyWorkflowWaiters(t: Agent, workflowId: string, record: WorkflowRecord): void {
  const waiters = t.workflowWaiters?.get(workflowId);
  if (!waiters || waiters.length === 0) return;
  t.workflowWaiters.delete(workflowId);
  for (const w of waiters) w.resolve(record);
}

function rejectWorkflowWaiters(t: Agent, workflowId: string, err: unknown): void {
  const waiters = t.workflowWaiters?.get(workflowId);
  if (!waiters || waiters.length === 0) return;
  t.workflowWaiters.delete(workflowId);
  for (const w of waiters) w.reject(err);
}

/** Reject every `wait: true` caller attached to an active workflow (used when agent deletion starts). */
export function rejectAllWorkflowWaiters(t: Agent, err: unknown): void {
  if (!t.workflowWaiters || t.workflowWaiters.size === 0) return;
  const all = [...t.workflowWaiters.values()];
  t.workflowWaiters.clear();
  for (const list of all) {
    for (const w of list) w.reject(err);
  }
}

function waitForWorkflowSettlement(t: Agent, workflowId: string): Promise<WorkflowRecord> {
  if (t.destroying) {
    return Promise.reject(new ApiError(409, "agent_deleting", "Agent deletion is in progress"));
  }
  const current = readWorkflowRecord(t, workflowId);
  if (!current) {
    return Promise.reject(new ApiError(404, "workflow_not_found", "No workflow with that id on this agent"));
  }
  if (current.status !== "running" && current.status !== "idle" && current.status !== "parked") {
    return Promise.resolve(current);
  }
  return new Promise<WorkflowRecord>((resolve, reject) => {
    const list = t.workflowWaiters.get(workflowId) ?? [];
    list.push({ resolve, reject });
    t.workflowWaiters.set(workflowId, list);
  });
}

const workflowCancelEpoch = new WeakMap<Agent, number>();
const workflowMarks = new WeakMap<Agent, string>();

async function markAgentWorkflow(t: Agent): Promise<void> {
  const cfg = t.requireConfig();
  const mark = crypto.randomUUID();
  await getTenantStub(t.env, cfg.tenantId).markWorkflowAgent(cfg.id, mark).catch((err: unknown) => {
    if (!isMissingRpcMethod(err, "markWorkflowAgent")) throw err;
  });
  workflowMarks.set(t, mark);
}

// Best effort after commit. A lost notification or eviction leaves a conservative live check
// on the next list. The tenant ignores a notification for a superseded mark.
async function reportWorkflowIdle(t: Agent, mark: string): Promise<void> {
  await Promise.resolve();
  if (t.destroying || workflowMarks.get(t) !== mark || t.ctx.storage.sql.exec(
    "SELECT 1 FROM workflow_runs WHERE status IN ('running','parked','idle') LIMIT 1",
  ).toArray().length) return;
  const cfg = t.requireConfig();
  workflowMarks.delete(t);
  await getTenantStub(t.env, cfg.tenantId).workflowsIdle(cfg.id, mark);
}

/**
 * `POST /v2/agents/:id/workflows`. With `wait: false` the workflow starts in the background and the answer is its
 * `running` record, read later with `getWorkflow`; a `running` workflow under the same `idempotencyKey` is returned
 * (or awaited when `wait: true`) instead of starting a second one. Otherwise (the default) the call answers when the
 * script ends, and keeps running in the DO even if the caller's HTTP connection drops.
 */
export async function runWorkflow(t: Agent, body: RunWorkflowBody, insideActiveRun = false): Promise<WorkflowRecord> {
  if (body.wait !== undefined && typeof body.wait !== "boolean") {
    throw new ApiError(400, "invalid_request", "`wait` must be a boolean");
  }
  t.ensureSql();
  const key = typeof body.idempotencyKey === "string" ? body.idempotencyKey.trim() : "";
  checkWorkflowInput(body.input);
  checkWorkflowCode(body.code);
  const codeHash = await workflowHash(body.code, body.input);
  const preludeHash = builtinAllowed(t.requireConfig(), "camelrun.decide")
    ? await getWorkflowPreludeHash() : await getPreDecisionPreludeHash();
  body = { ...body, codeHash, preludeHash };
  const shouldMark = !insideActiveRun || body.wait === false;
  const cancelEpochBefore = workflowCancelEpoch.get(t) ?? 0;
  if (shouldMark) {
    // A durable workflow can outlive every run of this agent: the kill switch (task-control.ts) finds it by this mark,
    // written before it starts. An object still on the previous release has no such RPC: the workflow starts unmarked
    // during the rollout.
    await markAgentWorkflow(t);
  }
  // Check the key after the last await before the synchronous start. Two callers racing
  // to start with different input must never share the position-based step cache.
  if (key) {
    const previous = t.ctx.storage.sql
      .exec<{ id: string; code_hash: string | null; code: string | null }>(
        `SELECT id, code_hash, code FROM workflow_runs WHERE scope = ?1 ORDER BY started_at DESC LIMIT 1`,
        `wf:${key}`,
      )
      .toArray()[0];
    // A row from before code_hash (still running or idle across the deploy) has its code: compare that.
    const differs = previous?.code_hash
      ? previous.code_hash !== codeHash
      : typeof previous?.code === "string" && (previous.code !== body.code || body.input !== undefined);
    if (previous && differs) {
      throw new ApiError(
        409,
        "idempotency_conflict",
        `idempotencyKey '${key.slice(0, 120)}' was used by workflow ${previous.id} with different code or input; replaying it would mix up cached steps. Use a new idempotencyKey for changed code or input, or send the same pair to attach to that workflow.`,
      );
    }
    const running = t.ctx.storage.sql
      .exec<{ id: string }>(
        `SELECT id FROM workflow_runs WHERE scope = ?1 AND status IN ('running', 'idle', 'parked') ORDER BY started_at DESC LIMIT 1`,
        `wf:${key}`,
      )
      .toArray()[0];
    if (running) {
      const existing = readWorkflowRecord(t, running.id);
      if (existing?.status === "running" || existing?.status === "idle") {
        return body.wait === false ? existing : waitForWorkflowSettlement(t, existing.workflowId);
      }
      if (existing?.status === "parked") {
        return body.wait !== false && !hasInteractiveWait(existing.waiting)
          ? waitForWorkflowSettlement(t, existing.workflowId)
          : existing;
      }
    }
  }
  const remarkIfCancelled = () =>
    shouldMark && (workflowCancelEpoch.get(t) ?? 0) !== cancelEpochBefore
      // cancelOpenWorkflows ran while the initial mark was in flight (before this workflow's row existed):
      // re-mark now so clearWorkflowAgents cannot drop the agent while the new workflow stays open.
      ? markAgentWorkflow(t).catch(() => {})
      : undefined;
  if (body.wait !== false) {
    let started = false;
    const done = t.executeWorkflowInternal(body, insideActiveRun, () => {
      started = true;
    });
    const remark = started ? remarkIfCancelled() : undefined;
    if (remark) t.ctx.waitUntil(remark);
    // Detach execution from the inbound HTTP connection so a client disconnect does not abort the workflow.
    t.ctx.waitUntil(done.catch(() => {}));
    return done;
  }
  let started: WorkflowRecord | undefined;
  let alarmArmed: Promise<void> | undefined;
  const done = t.executeWorkflowInternal(body, insideActiveRun, (record, armed) => {
    started = record;
    alarmArmed = armed;
  });
  // Failures are recorded on the workflow's row; keep the DO alive for background work.
  t.ctx.waitUntil(done.catch(() => {}));
  if (!started) {
    // executeWorkflowInternal records the row synchronously before its first await, or throws before it.
    await done;
    throw new ApiError(500, "workflow_not_started", "The workflow did not record a start");
  }
  const remark = remarkIfCancelled();
  // Pre-arm the durable recovery alarm before answering 202 so an immediate eviction still wakes and resumes.
  if (alarmArmed) await alarmArmed;
  if (remark) await remark;
  return started;
}

export async function listWorkflows(t: Agent, opts?: Parameters<typeof listWorkflowsCtrl>[2]) {
  // Reading a snapshot for MCP must not resume interrupted workflows.
  return listWorkflowsCtrl(t, opts?.readOnly ? readWorkflowRecordRaw : readWorkflowRecord, opts);
}

export async function cancelWorkflow(t: Agent, workflowId: string): Promise<WorkflowRecord> {
  return (await stopWorkflows(t, [workflowId]))[0]!.record;
}

/**
 * `POST /v2/workflows/:handle/cancel` and Hosted MCP's task_cancel: the record, and whether this call stopped it.
 */
export async function stopWorkflow(t: Agent, workflowId: string): Promise<{ record: WorkflowRecord; cancelled: boolean }> {
  return (await stopWorkflows(t, [workflowId]))[0]!;
}

function abortLiveWorkflowAttempt(t: Agent, live: LiveWorkflowAttempt, message: string): McpTaskCancelTarget[] {
  live.finished = true;
  deleteLiveAttemptIfMatch(t, live);
  const mcpCancelTargets = extractMcpCancelTargetsFromSpecs(live.pendingParks.values());
  live.pendingParks.clear();
  live.parkAbortController.abort(new Error(message));
  abortWorkflowController(t, live.workflowId, message);
  live.releaseControllerIfCurrent?.();
  return mcpCancelTargets;
}

function failWorkflowTerminalSync(
  t: Agent,
  record: WorkflowRecord,
  code: string,
  message: string,
  overrides: Partial<WorkflowRecord> = {},
): WorkflowRecord {
  const { waiting: _w, ...rest } = record;
  const failed: WorkflowRecord = {
    ...rest,
    ...overrides,
    status: "failed",
    endedAt: overrides.endedAt ?? Date.now(),
    error: { code, message },
  };
  if (!t.destroying) {
    writeTerminalWorkflowRecordSync(t, failed);
    notifyWorkflowWaiters(t, record.workflowId, failed);
    cancelWorkflowActiveJobIfIdle(t);
  }
  return failed;
}

/**
 * Stops each workflow without resuming it first, all before the first await: on a fresh isolate `ensureSql` queues the
 * recovery of running workflows as a microtask, which then finds them stopped. Each is notified once (its outbox rows
 * are written with the status), and the delivery alarm is armed before this returns.
 */
async function stopWorkflows(t: Agent, ids: readonly string[]): Promise<Array<{ record: WorkflowRecord; cancelled: boolean }>> {
  t.ensureSql();
  const now = Date.now();
  let queued = false;
  let anyCancelled = false;
  const out: Array<{ record: WorkflowRecord; cancelled: boolean }> = [];

  const allMcpCancelTargets: McpTaskCancelTarget[] = [];
  const allChildAgentIds = new Set<string>();

  for (const workflowId of ids) {
    let alreadyTerminal: WorkflowRecord | null = null;
    let storedRecord: WorkflowRecord | null = null;
    let dbCancelTargets: McpTaskCancelTarget[] = [];
    let dbChildAgentIds: string[] = [];

    inTransaction(t, () => {
      const row = t.ctx.storage.sql
        .exec<WorkflowRow>(`SELECT * FROM workflow_runs WHERE id = ?1`, workflowId)
        .toArray()[0];
      if (!row) {
        throw new ApiError(404, "workflow_not_found", "No workflow with that id on this agent");
      }
      const current = normalizeWorkflowRecord(t, JSON.parse(row.record_json) as WorkflowRecord, row);
      if (current.status === "completed" || current.status === "stopped" || current.status === "failed") {
        alreadyTerminal = current;
        return;
      }
      const { waiting: _w, ...rest } = current;
      const stopped: WorkflowRecord = {
        ...rest,
        status: "stopped",
        endedAt: now,
        error: null,
      };
      storedRecord = writeWorkflowRecord(t, stopped, { code: null });
      if (getSchemaCaps(t).hasParkCols) {
        t.ctx.storage.sql.exec(
          `UPDATE workflow_runs SET attempt_epoch = COALESCE(attempt_epoch, 1) + 1 WHERE id = ?1`,
          workflowId,
        );
      }
      if (getSchemaCaps(t).hasWaitsTable) {
        dbCancelTargets = listWaitingMcpTasksTx(t, workflowId);
        dbChildAgentIds = listWaitingChildAgentsTx(t, workflowId);
        cancelOpenWorkflowWaitsTx(t, workflowId, now);
      }
      if (queueWorkflowOutbox(t, storedRecord, { notify: true, wake: true })) {
        queued = true;
      }
      anyCancelled = true;
    });

    if (alreadyTerminal) {
      out.push({ record: alreadyTerminal, cancelled: false });
      continue;
    }

    abortHeldCallsForWorkflow(t, workflowId, "Workflow stopped by caller");
    abortWorkflowController(t, workflowId, "Workflow stopped by caller");
    const live = getLiveAttempt(t, workflowId);
    const liveCancelTargets = live ? abortLiveWorkflowAttempt(t, live, "Workflow stopped by caller") : [];
    allMcpCancelTargets.push(...dbCancelTargets, ...liveCancelTargets);
    for (const cid of dbChildAgentIds) allChildAgentIds.add(cid);
    notifyWorkflowWaiters(t, workflowId, storedRecord!);
    out.push({ record: storedRecord!, cancelled: true });
  }

  if (allMcpCancelTargets.length > 0 && !t.destroying) {
    t.ctx.waitUntil(cancelMcpTasksBestEffort(t, allMcpCancelTargets).catch(() => {}));
  }
  if (!t.destroying) {
    for (const childAgentId of allChildAgentIds) {
      t.ctx.waitUntil(getAgentStub(t.env, childAgentId).abortRuns().catch(() => {}));
    }
  }

  cancelWorkflowActiveJobIfIdle(t);
  if (anyCancelled) {
    await t.alarmJobs.rearm().catch(() => {});
  }
  // The notification's delivery alarm is armed before the caller hears the workflow stopped.
  if (queued) await armDeliveryAlarmAndDrain(t);
  return out;
}

export function resumeWorkflow(t: Agent, workflowId: string, opts?: { budgetUsd?: number | null }): WorkflowRecord {
  t.ensureSql();
  const inMemory = t.activeWorkflows.has(workflowId);
  if (inMemory) {
    return resumeWorkflowCtrl(t, workflowId, readWorkflowRecord, opts);
  }
  const row = t.ctx.storage.sql
    .exec<WorkflowRow>(`SELECT * FROM workflow_runs WHERE id = ?1`, workflowId)
    .toArray()[0];
  if (!row) {
    throw new ApiError(404, "workflow_not_found", "No workflow with that id on this agent");
  }
  const rec = normalizeWorkflowRecord(t, JSON.parse(row.record_json) as WorkflowRecord, row);
  if (row.status === "idle" && row.code !== null) {
    const persisted = parseWorkflowPersistedState(row.state_json);
    const nextBudget =
      opts && opts.budgetUsd !== undefined
        ? opts.budgetUsd === null
          ? undefined
          : normalizeOptionalSpendLimit(opts.budgetUsd, "budgetUsd")
        : persisted?.budgetUsd ?? undefined;
    const spent = persisted?.totalCostUsd ?? rec.costUsd ?? 0;
    if (nextBudget === undefined || spent < nextBudget) {
      return resumeWorkflowRow(t, row, rec, { set: true, value: nextBudget }, "idle");
    }
  }
  return resumeWorkflowCtrl(t, workflowId, readWorkflowRecord, opts);
}

export function resumeIdleWorkflows(t: Agent, newBudgetUsd?: number | null): { resumed: number } {
  const { resumed: liveResumed } = resumeIdleWorkflowsCtrl(t, newBudgetUsd);
  let persistedResumed = 0;
  if (!t.destroying && t.sqlReady && t.readConfigOrNull()) {
    const idleRows = t.ctx.storage.sql
      .exec<WorkflowRow>(
        `SELECT * FROM workflow_runs WHERE status = 'idle' AND code IS NOT NULL ORDER BY started_at ASC`,
      )
      .toArray();
    for (const row of idleRows) {
      if (t.activeWorkflows.has(row.id)) continue;
      const rec = normalizeWorkflowRecord(t, JSON.parse(row.record_json) as WorkflowRecord, row);
      const persisted = parseWorkflowPersistedState(row.state_json);
      const spent = persisted?.totalCostUsd ?? rec.costUsd ?? 0;
      const currentBudget = persisted?.budgetUsd ?? undefined;
      let nextBudget = currentBudget;
      if (newBudgetUsd === null) {
        nextBudget = undefined;
      } else if (typeof newBudgetUsd === "number" && Number.isFinite(newBudgetUsd)) {
        if (currentBudget === undefined || newBudgetUsd > currentBudget) {
          nextBudget = newBudgetUsd;
        }
      }
      if (nextBudget === undefined || spent < nextBudget) {
        const next = resumeWorkflowRow(t, row, rec, { set: true, value: nextBudget }, "idle");
        if (next.status === "running") persistedResumed++;
      }
    }
  }
  return { resumed: liveResumed + persistedResumed };
}

/** cancel_all: stops this agent's running and idle workflows (each notified once, as a cancel); their ids. */
export async function cancelOpenWorkflows(t: Agent): Promise<string[]> {
  workflowCancelEpoch.set(t, (workflowCancelEpoch.get(t) ?? 0) + 1);
  if (t.destroying) return [];
  t.ensureSql();
  const ids = t.ctx.storage.sql
    .exec<{ id: string }>(`SELECT id FROM workflow_runs WHERE status IN ('running', 'idle', 'parked')`)
    .toArray().map((r) => r.id);
  return (await stopWorkflows(t, ids)).filter((r) => r.cancelled).map((r) => r.record.workflowId);
}

export function stopAllWorkflows(t: Agent): number {
  let count = stopAllWorkflowsCtrl(t);
  abortHeldCallsForWorkflow(t, "*", "Workflow stopped");
  if (t.sqlReady) {
    const now = Date.now();
    const cancelTargets: McpTaskCancelTarget[] = [];
    const childAgentIds = new Set<string>();
    const openRows = t.ctx.storage.sql
      .exec<WorkflowRow>(
        `SELECT * FROM workflow_runs WHERE status IN ('running', 'idle', 'parked')`,
      )
      .toArray();
    for (const row of openRows) {
      const live = getLiveAttempt(t, row.id);
      if (live) {
        cancelTargets.push(...abortLiveWorkflowAttempt(t, live, "Workflow stopped"));
        count = Math.max(count, 1);
      }
      const rec = normalizeWorkflowRecord(t, JSON.parse(row.record_json) as WorkflowRecord, row);
      const stopped: WorkflowRecord = {
        ...rec,
        status: "stopped",
        endedAt: now,
        error: null,
      };
      delete stopped.waiting;
      writeWorkflowRecord(t, stopped, { code: null });
      if (getSchemaCaps(t).hasParkCols) {
        t.ctx.storage.sql.exec(
          `UPDATE workflow_runs SET attempt_epoch = COALESCE(attempt_epoch, 1) + 1 WHERE id = ?1`,
          row.id,
        );
      }
      if (getSchemaCaps(t).hasWaitsTable) {
        cancelTargets.push(...listWaitingMcpTasksTx(t, row.id));
        for (const cid of listWaitingChildAgentsTx(t, row.id)) childAgentIds.add(cid);
        cancelOpenWorkflowWaitsTx(t, row.id, now);
      }
      if (!live) count++;
    }
    cancelWorkflowActiveJobIfIdle(t);
    if (cancelTargets.length > 0 && !t.destroying) {
      t.ctx.waitUntil(cancelMcpTasksBestEffort(t, cancelTargets).catch(() => {}));
    }
    if (!t.destroying) {
      for (const childAgentId of childAgentIds) {
        t.ctx.waitUntil(getAgentStub(t.env, childAgentId).abortRuns().catch(() => {}));
      }
    }
  }
  return count;
}

export function hasOpenWorkflows(t: Agent): boolean {
  if (t.activeWorkflows.size > 0) return true;
  t.ensureSql();
  const row = t.ctx.storage.sql
    .exec<{ id: string }>(`SELECT id FROM workflow_runs WHERE status IN ('running', 'idle', 'parked') LIMIT 1`)
    .toArray()[0];
  if (!row) return false;
  const rec = readWorkflowRecord(t, row.id);
  return rec?.status === "running" || rec?.status === "idle" || rec?.status === "parked";
}

export async function respondToWorkflowWait(
  t: Agent,
  waitId: string,
  body?: WorkflowWaitAnswerBody,
  trustedResponder = false,
  onBehalfOf?: string,
): Promise<WorkflowWaitResponse> {
  return respondToWorkflowWaitImpl(t, waitId, body, trustedResponder, onBehalfOf, {
    wakeWorkflow: launchWorkflowWakeFromWait,
    readWorkflow: readWorkflowRecord,
    waitForWorkflow: waitWorkflow,
  });
}

export async function expireDueWorkflowWaits(t: Agent): Promise<number> {
  return expireDueWorkflowWaitsImpl(t, launchWorkflowWakeFromWait);
}

export { WF_CALL_TIMER_FN };

export async function processDueWorkflowCallTimers(t: Agent): Promise<number> {
  return processDueWorkflowCallTimersImpl(t, launchWorkflowWakeFromWait);
}

export async function deliverWorkflowChildSignal(
  t: Agent,
  signalName: string,
  signalKey: string,
  payload: Record<string, unknown>,
): Promise<"delivered" | "duplicate" | "not_found"> {
  return deliverWorkflowChildSignalImpl(t, signalName, signalKey, payload, launchWorkflowWakeFromWait);
}

export async function deliverWorkflowDelegateSlot(
  t: Agent,
  slotId: string,
): Promise<"delivered" | "closed" | "not_found"> {
  return deliverWorkflowDelegateSlotImpl(t, slotId, launchWorkflowWakeFromWait);
}

export async function deliverWorkflowHostRunSettled(
  t: Agent,
  runId: string,
  status: string,
): Promise<"delivered" | "not_found"> {
  return deliverWorkflowHostRunSettledImpl(t, runId, status, launchWorkflowWakeFromWait);
}

export async function pollDueMcpTasks(t: Agent): Promise<number> {
  return pollDueMcpTasksImpl(t, {
    wakeWorkflow: launchWorkflowWakeFromWait,
    readWorkflowWait,
    resolveWorkflowWait,
    scheduleExpiryAlarmSync: scheduleWorkflowWaitExpiryAlarmSync,
    expireDueWaits: expireDueWorkflowWaits,
    armDeliveryAlarmAndDrain,
  });
}

/** `GET /v2/agents/:id/workflows/:workflowId`: a workflow's record, `running` until its script ends. */
export async function getWorkflow(t: Agent, workflowId: string): Promise<WorkflowRecord> {
  t.ensureSql();
  const record = readWorkflowRecord(t, workflowId);
  if (!record) throw new ApiError(404, "workflow_not_found", "No workflow with that id on this agent");
  return record;
}

/** A page of a workflow's durable events (`workflow_events`, kept per agent up to WF_MAX_EVENTS_RETAINED rows). */
export interface WorkflowEventsPage {
  events: Array<{ seq: number; type: string; data: Record<string, unknown>; createdAt: number }>;
  /** The newest event seq of this workflow (0 when it has none): a cursor that skips everything so far. */
  latestSeq: number;
}

/** At most this many events per page (the same page size as the agent's own events, run-poll.ts EVENT_PAGE_SIZE). */
export const WORKFLOW_EVENTS_PAGE = 500;

/**
 * `GET /v2/workflows/:handle?cursor=`: the workflow's events after `after` (seq), oldest first. Without `after`, no
 * events, just `latestSeq`. Reads the indexed `(workflow_id, seq)` rows; the cursor is the table's global seq.
 */
export function getWorkflowEventPage(t: Agent, workflowId: string, after?: number): WorkflowEventsPage {
  t.ensureSql();
  if (!readWorkflowRecord(t, workflowId)) {
    throw new ApiError(404, "workflow_not_found", "No workflow with that id on this agent");
  }
  const latestSeq = Number(
    t.ctx.storage.sql
      .exec<{ s: number | null }>(`SELECT MAX(seq) AS s FROM workflow_events WHERE workflow_id = ?1`, workflowId)
      .one().s ?? 0,
  );
  if (after === undefined) return { events: [], latestSeq };
  const rows = t.ctx.storage.sql
    .exec<{ seq: number; type: string; data_json: string; created_at: number }>(
      `SELECT seq, type, data_json, created_at FROM workflow_events WHERE workflow_id = ?1 AND seq > ?2 ORDER BY seq ASC LIMIT ?3`,
      workflowId,
      after,
      WORKFLOW_EVENTS_PAGE,
    )
    .toArray();
  return {
    events: rows.map((r) => {
      let data: Record<string, unknown> = {};
      try {
        data = JSON.parse(r.data_json) as Record<string, unknown>;
      } catch {
        // A row that does not parse still moves the cursor.
      }
      return { seq: r.seq, type: r.type, data, createdAt: r.created_at };
    }),
    latestSeq,
  };
}

/** How often `waitWorkflow` reads the workflow's status. */
const WAIT_TICK_MS = 250;

/**
 * Waits up to `timeoutMs` (the route caps it at run-poll.ts MAX_WAIT_SECONDS) for a workflow to leave `running`: it
 * ends, or pauses `idle` at its budget. Answers the record either way; a workflow still running is not an error.
 */
export async function waitWorkflow(t: Agent, workflowId: string, timeoutMs: number): Promise<WorkflowRecord> {
  t.ensureSql();
  const first = readWorkflowRecord(t, workflowId);
  if (!first) throw new ApiError(404, "workflow_not_found", "No workflow with that id on this agent");
  const shouldWaitOnStatus = (status: string) =>
    status === "running" ||
    (status === "parked" && (!getSchemaCaps(t).hasWaitsTable || !hasInteractiveWaitingRowTx(t, workflowId)));
  if (!shouldWaitOnStatus(first.status) || !(timeoutMs > 0)) return first;
  const deadline = Date.now() + timeoutMs;
  // Each tick reads the status column only (the record, up to 1 MB of JSON, is parsed once at the end), and no waiter
  // is left behind on the object when the caller gives up.
  while (Date.now() < deadline) {
    await new Promise((resolve) => setTimeout(resolve, Math.min(WAIT_TICK_MS, Math.max(0, deadline - Date.now()))));
    const row = t.ctx.storage.sql
      .exec<{ status: string }>(`SELECT status FROM workflow_runs WHERE id = ?1`, workflowId)
      .toArray()[0];
    if (!row || !shouldWaitOnStatus(row.status)) break;
    if (row.status === "parked" && getSchemaCaps(t).hasWaitsTable && hasDueWaitingRowTx(t, workflowId, Date.now())) {
      await expireDueWorkflowWaits(t);
    }
    // A running row no attempt in this isolate owns (an eviction): the full read resumes it, as GET does.
    if (row.status === "running" && !t.activeWorkflows.has(workflowId)) readWorkflowRecord(t, workflowId);
  }
  return readWorkflowRecord(t, workflowId) ?? first;
}

type WakePreflightResult =
  | { ok: true; runnerAuth: WorkflowRunnerAuth | null }
  | { ok: false; retryable: boolean; error: ApiError };

async function runWakePreflight(
  t: Agent,
  params: {
    workflowId: string;
    code: string | null;
    codeHash?: string | null;
    preludeHash?: string | null;
    isLegacyExecuteRun?: boolean;
    persisted: WorkflowPersistedState | null;
  },
): Promise<WakePreflightResult> {
  if (params.codeHash && params.code !== null) {
    const actualCodeHash = await workflowHash(params.code, params.persisted?.input);
    if (actualCodeHash !== params.codeHash) {
      return {
        ok: false,
        retryable: false,
        error: apiError("workflow_code_mismatch", "Persisted workflow code checksum did not match"),
      };
    }
  }
  if (getSchemaCaps(t).hasParkCols && params.preludeHash && !params.isLegacyExecuteRun) {
    const currentPreludeHash = await getWorkflowPreludeHash();
    if (currentPreludeHash !== params.preludeHash && params.preludeHash !== await getPreDecisionPreludeHash()) {
      emitResumeIncompatible(
        t,
        params.workflowId,
        "prelude_mismatch",
        `${params.preludeHash} -> ${currentPreludeHash}`,
      );
      return {
        ok: false,
        retryable: false,
        error: apiError(
          "workflow_runtime_incompatible",
          "Workflow runtime prelude changed while parked; start a new workflow",
        ),
      };
    }
  }

  return checkWorkflowRunner(t, params.persisted?.runnerAuth ?? null);
}

// The same revocation and scope checks apply when a schedule starts a fresh workflow.
export async function checkWorkflowRunner(t: Agent, startAuth: WorkflowRunnerAuth | null): Promise<WakePreflightResult> {
  if (!startAuth) {
    return { ok: true, runnerAuth: null };
  }

  let currentScopes = startAuth.scopes;
  let currentMemberGrant = startAuth.memberGrant;
  if (startAuth.kind === "tenant" && startAuth.keyId) {
    try {
      const info = await getTenantStub(t.env, startAuth.tenantId).inspectApiKeyById(startAuth.keyId);
      if (!info.active) {
        return {
          ok: false,
          retryable: false,
          error: apiError("workflow_auth_revoked", "API key that started this workflow was revoked or suspended"),
        };
      }
      currentScopes = info.scopes ?? [];
      currentMemberGrant = info.memberGrant;
    } catch (err) {
      if (isMissingRpcMethod(err, "inspectApiKeyById")) {
        return {
          ok: false,
          retryable: true,
          error: new ApiError(503, "do_update_pending", "Tenant DO update pending; retrying wake"),
        };
      }
      const apiErr = extractApiError(err);
      if (apiErr?.code === "account_suspended" || apiErr?.code === "tenant_suspended") {
        return {
          ok: false,
          retryable: false,
          error: apiError("workflow_auth_revoked", apiErr.message),
        };
      }
      throw err;
    }
  } else if (startAuth.kind === "oauth" && startAuth.oauthGrantId) {
    const info = await inspectOAuthGrant(t.env, startAuth.tenantId, startAuth.oauthGrantId);
    if (!info.active) {
      return {
        ok: false,
        retryable: false,
        error: apiError("workflow_auth_revoked", "OAuth grant that started this workflow is no longer active"),
      };
    }
    currentScopes = info.scopes ?? [];
    currentMemberGrant = undefined;
  } else if (startAuth.kind === "agent") {
    if (startAuth.agentTokenHash) {
      if (!startAuth.agentId) {
        return {
          ok: false,
          retryable: false,
          error: apiError("workflow_auth_revoked", "Agent token that started this workflow cannot be verified"),
        };
      }
      try {
        const verified = await getTenantStub(t.env, startAuth.tenantId).verifyAgentToken(
          startAuth.agentId,
          startAuth.agentTokenHash,
        );
        if (!verified) {
          return {
            ok: false,
            retryable: false,
            error: apiError("workflow_auth_revoked", "Agent token that started this workflow was rotated or revoked"),
          };
        }
      } catch (err) {
        const apiErr = extractApiError(err);
        if (apiErr?.code === "account_suspended" || apiErr?.code === "tenant_suspended") {
          return {
            ok: false,
            retryable: false,
            error: apiError("workflow_auth_revoked", apiErr.message),
          };
        }
        throw err;
      }
    }
    // Legacy pre-PR-1b rows persisted runnerAuth { kind: "agent", agentId } without agentTokenHash:
    // skip token-hash verification so deploy restarts do not kill in-flight agent-token workflows.
  }

  const intersected = intersectScopes(
    startAuth.scopes,
    Boolean(startAuth.memberGrant),
    currentScopes,
    Boolean(currentMemberGrant),
  );
  const narrowedAuth: WorkflowRunnerAuth = {
    ...startAuth,
    scopes: intersected.scopes,
  };
  if (intersected.memberGrant) {
    narrowedAuth.memberGrant = true;
  } else {
    delete narrowedAuth.memberGrant;
  }
  if (!hasScope(narrowedAuth, narrowedAuth.kind === "oauth" ? ["agent:run", "mcp"] : "agent:run")) {
    return {
      ok: false,
      retryable: false,
      error: apiError(
        "workflow_auth_revoked",
        "Caller credentials no longer grant 'agent:run' required to resume this workflow",
      ),
    };
  }
  return { ok: true, runnerAuth: narrowedAuth };
}

function makePreWakeAttempt(workflowId: string, scope: string, epoch: number, priorActiveElapsedMs: number): LiveWorkflowAttempt {
  return {
    workflowId,
    scope,
    epoch,
    attemptStartedAt: Date.now(),
    priorActiveElapsedMs,
    parkAbortController: new AbortController(),
    stepCache: null,
    pendingParks: new Map(),
    parked: false,
    idled: false,
    finished: false,
  };
}

/**
 * Wake a workflow claimed from `parked -> running` by `resolveWorkflowWait` or `expireDueWorkflowWaits`.
 * Registers `activeWorkflows` and a pre-wake `LiveWorkflowAttempt` synchronously BEFORE awaiting preflight
 * so reads and cancellations see a single active owner with no race window.
 */
export async function launchWorkflowWakeFromWait(t: Agent, workflowId: string): Promise<void> {
  if (t.destroying || !t.sqlReady || t.activeWorkflows.has(workflowId)) return;
  const row = t.ctx.storage.sql
    .exec<WorkflowRow>(`SELECT * FROM workflow_runs WHERE id = ?1 LIMIT 1`, workflowId)
    .toArray()[0];
  if (!row || row.status !== "running" || row.code === null) return;

  const now = Date.now();
  const record = normalizeWorkflowRecord(t, JSON.parse(row.record_json) as WorkflowRecord, row);
  const persisted = parseWorkflowPersistedState(row.state_json);
  const totalWallMs =
    typeof persisted?.maxWallMs === "number" && Number.isFinite(persisted.maxWallMs) && persisted.maxWallMs > 0
      ? persisted.maxWallMs
      : WF_MAX_WALL_MS;
  const priorActiveElapsedMs = Number(row.active_elapsed_ms ?? 0);
  if (totalWallMs - priorActiveElapsedMs <= 0) {
    failWorkflowTerminalSync(
      t,
      record,
      "workflow_failed",
      `Workflow time limit: the workflow ran ${totalWallMs / 1000} s, steps included`,
      { endedAt: now },
    );
    return;
  }

  const expectedEpoch = Number(row.attempt_epoch ?? 1);
  const { waiting: _w, ...restRec } = record;
  const runningPreview: WorkflowRecord = {
    ...restRec,
    status: "running",
    endedAt: null,
    error: null,
    resumedAt: now,
  };
  writeWorkflowRecord(t, runningPreview, { code: row.code });

  const preAttempt = makePreWakeAttempt(workflowId, row.scope, expectedEpoch, priorActiveElapsedMs);
  t.activeWorkflows.add(workflowId);
  registerLiveAttempt(t, preAttempt);

  const isLegacyExecuteRun = isLegacyExecuteRow(row);
  let preflight: WakePreflightResult;
  try {
    preflight = await runWakePreflight(t, {
      workflowId,
      code: row.code,
      codeHash: row.code_hash,
      preludeHash: row.prelude_hash,
      isLegacyExecuteRun,
      persisted,
    });
  } catch (err) {
    deleteLiveAttemptIfMatch(t, preAttempt);
    throw err;
  }

  if (
    t.destroying ||
    preAttempt.finished ||
    preAttempt.parkAbortController.signal.aborted ||
    !isAttemptEpochCurrent(t, preAttempt)
  ) {
    deleteLiveAttemptIfMatch(t, preAttempt);
    return;
  }

  const freshRow = t.ctx.storage.sql
    .exec<WorkflowRow>(`SELECT * FROM workflow_runs WHERE id = ?1 LIMIT 1`, workflowId)
    .toArray()[0];
  if (
    !freshRow ||
    freshRow.code === null ||
    freshRow.status !== "running" ||
    Number(freshRow.attempt_epoch ?? 1) !== expectedEpoch
  ) {
    deleteLiveAttemptIfMatch(t, preAttempt);
    return;
  }

  if (!preflight.ok) {
    if (preflight.retryable) {
      deleteLiveAttemptIfMatch(t, preAttempt);
      return;
    }
    preAttempt.finished = true;
    deleteLiveAttemptIfMatch(t, preAttempt);
    const freshRec = normalizeWorkflowRecord(t, JSON.parse(freshRow.record_json) as WorkflowRecord, freshRow);
    failWorkflowTerminalSync(t, freshRec, preflight.error.code, preflight.error.message);
    return;
  }

  const freshRec = normalizeWorkflowRecord(t, JSON.parse(freshRow.record_json) as WorkflowRecord, freshRow);
  resumeWorkflowRow(t, freshRow, freshRec, undefined, "park", {
    skipEpochBump: true,
    preflightDone: true,
    runnerAuthOverride: preflight.runnerAuth,
    replacingPreAttempt: preAttempt,
  });
}

/** With `resume` false, the stored record as is (a cancel must not resume an evicted running workflow first). */
export function readWorkflowRecord(t: Agent, workflowId: string, resume = true): WorkflowRecord | null {
  const row = t.ctx.storage.sql
    .exec<WorkflowRow>(`SELECT * FROM workflow_runs WHERE id = ?1`, workflowId)
    .toArray()[0];
  if (!row) return null;
  const record = normalizeWorkflowRecord(t, JSON.parse(row.record_json) as WorkflowRecord, row);
  if (!resume) return record;
  if (row.status === "running" && !t.activeWorkflows.has(workflowId)) {
    return resumeWorkflowRow(t, row, record, undefined, "crash");
  }
  if (row.status === "idle" && !t.activeWorkflows.has(workflowId) && row.code === null) {
    return resumeWorkflowRow(t, row, record, undefined, "crash");
  }
  return record;
}

/**
 * Resumes every `running` resumable workflow that is not executing in this isolate (e.g. after a DO restart).
 * Safe to call repeatedly from `alarm()`, `WORKFLOW_ACTIVE_FN`, and cold-start `ensureSql()`.
 */
export function resumeInterruptedWorkflows(t: Agent): number {
  if (t.destroying || !t.sqlReady || !t.readConfigOrNull()) return 0;
  const reconciledWakeIds = getSchemaCaps(t).hasWaitsTable ? reconcileEvictedSlowCallsTx(t) : new Set<string>();
  for (const wfId of reconciledWakeIds) {
    t.ctx.waitUntil(
      launchWorkflowWakeFromWait(t, wfId).catch((err) => {
        console.error(
          "workflow wake after slow_call reconcile failed",
          wfId,
          err instanceof Error ? err.message : String(err),
        );
      }),
    );
  }
  const rows = t.ctx.storage.sql
    .exec<WorkflowRow>(
      `SELECT * FROM workflow_runs WHERE status = 'running' AND code IS NOT NULL ORDER BY started_at ASC`,
    )
    .toArray();
  let resumed = 0;
  for (const row of rows) {
    if (t.activeWorkflows.has(row.id) || reconciledWakeIds.has(row.id)) continue;
    const record = normalizeWorkflowRecord(t, JSON.parse(row.record_json) as WorkflowRecord, row);
    const next = resumeWorkflowRow(t, row, record, undefined, "crash");
    if (next.status === "running") resumed++;
  }
  cancelWorkflowActiveJobIfIdle(t);
  if (reconciledWakeIds.size > 0) {
    t.ctx.waitUntil(t.alarmJobs.rearm().catch(() => {}));
  }
  return resumed + reconciledWakeIds.size;
}

function resumeWorkflowRow(
  t: Agent,
  row: WorkflowRow,
  record: WorkflowRecord,
  budgetOverride?: { set: true; value: number | undefined },
  reason: "crash" | "idle" | "park" = "crash",
  options?: {
    skipEpochBump?: boolean;
    preflightDone?: boolean;
    runnerAuthOverride?: WorkflowRunnerAuth | null;
    replacingPreAttempt?: LiveWorkflowAttempt;
  },
): WorkflowRecord {
  const cleanupPreAttempt = () => {
    if (options?.replacingPreAttempt) {
      options.replacingPreAttempt.finished = true;
      deleteLiveAttemptIfMatch(t, options.replacingPreAttempt);
    }
  };

  if (t.activeWorkflows.has(row.id) && !options?.replacingPreAttempt) return record;

  // Legacy pre-deploy rows and synchronous in-run `run_workflow` tool calls have no persisted script to resume independently.
  if (row.code === null || t.destroying) {
    cleanupPreAttempt();
    return failWorkflowTerminalSync(
      t,
      record,
      "workflow_interrupted",
      "The agent restarted while this workflow ran; run it again (with the same idempotencyKey, finished steps replay from the cache)",
    );
  }

  const persisted = parseWorkflowPersistedState(row.state_json);
  let restoredState: WorkflowPersistedState | null = persisted;
  if (budgetOverride !== undefined) {
    restoredState = { ...(restoredState ?? {}), budgetUsd: budgetOverride.value ?? null };
  }
  if (options?.runnerAuthOverride !== undefined) {
    restoredState = { ...(restoredState ?? {}), runnerAuth: options.runnerAuthOverride };
  }

  const totalWallMs =
    typeof restoredState?.maxWallMs === "number" && Number.isFinite(restoredState.maxWallMs) && restoredState.maxWallMs > 0
      ? restoredState.maxWallMs
      : WF_MAX_WALL_MS;
  const now = Date.now();
  const baseElapsedMs = Number(row.active_elapsed_ms ?? 0);
  const priorActiveElapsedMs =
    reason === "crash"
      ? baseElapsedMs + Math.max(0, now - (row.resumed_at ?? row.started_at))
      : baseElapsedMs;
  const remainingWallMs = totalWallMs - priorActiveElapsedMs;
  if (remainingWallMs <= 0) {
    cleanupPreAttempt();
    return failWorkflowTerminalSync(
      t,
      record,
      "workflow_failed",
      `Workflow time limit: the workflow ran ${totalWallMs / 1000} s, steps included`,
      { endedAt: now },
    );
  }

  const prevResumes = Math.max(record.resumeCount, Number(row.resume_count ?? 0));
  if (reason === "crash" && prevResumes >= WF_MAX_RESUME_ATTEMPTS) {
    cleanupPreAttempt();
    return failWorkflowTerminalSync(
      t,
      record,
      "workflow_resume_limit",
      `Workflow stopped after ${WF_MAX_RESUME_ATTEMPTS} automatic resumes: the agent kept restarting while it ran`,
      { endedAt: now, resumeCount: prevResumes },
    );
  }

  const nextResumeCount = reason === "crash" ? prevResumes + 1 : prevResumes;
  const nextEpoch = options?.skipEpochBump ? Number(row.attempt_epoch ?? 1) : Number(row.attempt_epoch ?? 1) + 1;
  const { waiting: _w, ...rest } = record;
  const resumedRecord: WorkflowRecord = {
    ...rest,
    status: "running",
    endedAt: null,
    error: null,
    resumeCount: nextResumeCount,
    resumedAt: now,
  };

  // Validate config and engine before persisting/adding to activeWorkflows so a synchronous throw cannot wedge activeWorkflows.
  let cfg: ReturnType<Agent["requireConfig"]>;
  let engine: ReturnType<Agent["ensurePiEngine"]>;
  try {
    cfg = t.requireConfig();
    engine = t.ensurePiEngine();
  } catch (err) {
    cleanupPreAttempt();
    throw err;
  }

  const caps = getSchemaCaps(t);
  const isLegacyExecuteRun = isLegacyExecuteRow(row);
  const startedAtVirtual =
    typeof row.started_at_virtual === "number" ? row.started_at_virtual : row.started_at;
  const seed =
    typeof row.seed === "number" ? row.seed : crypto.getRandomValues(new Uint32Array(1))[0]!;
  const sandboxFingerprint = row.sandbox_fingerprint ?? null;

  const stateJsonUpdated = restoredState && (budgetOverride !== undefined || options?.runnerAuthOverride !== undefined);
  try {
    t.ctx.storage.transactionSync(() => {
      writeWorkflowRecord(t, resumedRecord, { code: row.code });
      if (stateJsonUpdated) {
        t.ctx.storage.sql.exec(
          `UPDATE workflow_runs SET state_json = ?1 WHERE id = ?2`,
          JSON.stringify(restoredState),
          row.id,
        );
      }
      if (caps.hasParkCols) {
        t.ctx.storage.sql.exec(
          `UPDATE workflow_runs SET attempt_epoch = ?2, active_elapsed_ms = ?3 WHERE id = ?1`,
          row.id,
          nextEpoch,
          priorActiveElapsedMs,
        );
      }
      if (isLegacyExecuteRun) {
        t.ctx.storage.sql.exec(
          `UPDATE workflow_runs
              SET started_at_virtual = COALESCE(started_at_virtual, ?2),
                  seed = COALESCE(seed, ?3)
            WHERE id = ?1`,
          row.id,
          startedAtVirtual,
          seed,
        );
      }
      ensureWorkflowActiveJobSync(t, now);
    });
  } catch (err) {
    t.alarmJobs.forget();
    cleanupPreAttempt();
    throw err;
  }

  const alarmArmed = t.alarmJobs.rearm().catch((err: unknown) => {
    console.error("workflow recovery alarm rearm failed", row.id, err instanceof Error ? err.message : String(err));
  });
  let done: Promise<WorkflowRecord>;
  t.activeWorkflows.add(row.id);
  try {
    done = launchWorkflowAttempt(t, {
      workflowId: row.id,
      scope: row.scope,
      code: row.code,
      codeHash: row.code_hash ?? null,
      preludeHash: row.prelude_hash ?? null,
      startedAtVirtual,
      seed,
      sandboxFingerprint,
      isLegacyExecuteRun,
      insideActiveRun: restoredState?.insideActiveRun === true,
      persistResumable: true,
      startedAt: row.started_at,
      resumeCount: nextResumeCount,
      resumedAt: now,
      epoch: nextEpoch,
      priorActiveElapsedMs,
      preflightDone: options?.preflightDone === true,
      emitResumedReason: reason === "idle" ? "idle" : reason === "park" ? "park" : undefined,
      runningRecord: resumedRecord,
      maxWallMs: remainingWallMs,
      reportedMaxWallMs: totalWallMs,
      restoredState,
      alarmArmed,
      cfg,
      engine,
    });
  } catch (err) {
    cleanupPreAttempt();
    t.activeWorkflows.delete(row.id);
    throw err;
  }
  t.ctx.waitUntil(done.catch(() => {}));
  return resumedRecord;
}

export function writeWorkflowRecord(
  t: Agent,
  record: WorkflowRecord,
  options?: { code?: string | null },
): WorkflowRecord {
  let json = JSON.stringify(record);
  let status = record.status;
  let stored = record;
  if (json.length > WORKFLOW_RECORD_MAX_CHARS) {
    // A DO SQLite row holds at most 2 MB. Keep the record and say what was left out.
    status = "failed";
    stored = {
      ...record,
      result: null,
      output: null,
      logs: [],
      status: "failed",
      error: {
        code: "workflow_result_too_large",
        message: `The workflow's result and logs are ${json.length} characters as JSON; a stored workflow record holds at most ${WORKFLOW_RECORD_MAX_CHARS}. Run it with wait: true to receive the result in the response.`,
      },
    } satisfies WorkflowRecord;
    json = JSON.stringify(stored);
  }
  const keepCode = status === "running" || status === "idle" || status === "parked";
  const hasExplicitCode = options !== undefined && "code" in options;
  const code = keepCode ? (options?.code ?? null) : null;
  if (keepCode && !hasExplicitCode) {
    t.ctx.storage.sql.exec(
      `INSERT INTO workflow_runs (id, scope, status, record_json, started_at, ended_at, code, resume_count, resumed_at)
         VALUES (?1, ?2, ?3, ?4, ?5, ?6, NULL, ?7, ?8)
         ON CONFLICT(id) DO UPDATE SET
           status = excluded.status,
           record_json = excluded.record_json,
           ended_at = excluded.ended_at,
           resume_count = excluded.resume_count,
           resumed_at = excluded.resumed_at`,
      record.workflowId,
      record.scope,
      status,
      json,
      record.startedAt,
      record.endedAt,
      record.resumeCount,
      record.resumedAt,
    );
    return stored;
  }
  t.ctx.storage.sql.exec(
    `INSERT INTO workflow_runs (id, scope, status, record_json, started_at, ended_at, code, resume_count, resumed_at)
       VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9)
       ON CONFLICT(id) DO UPDATE SET
         status = excluded.status,
         record_json = excluded.record_json,
         ended_at = excluded.ended_at,
         code = excluded.code,
         resume_count = excluded.resume_count,
         resumed_at = excluded.resumed_at`,
    record.workflowId,
    record.scope,
    status,
    json,
    record.startedAt,
    record.endedAt,
    code,
    record.resumeCount,
    record.resumedAt,
  );
  const mark = !keepCode && workflowMarks.get(t);
  if (mark) t.ctx.waitUntil(reportWorkflowIdle(t, mark).catch(() => {}));
  return stored;
}

/**
 * Writes a workflow's terminal record and, in the same transaction, its outbox rows (lib/workflow-notify.ts): the
 * `notify.webhook` event unless `notify: false` (the status was already terminal, so it was sent then) and the wake
 * turn when the workflow asked for one.
 */
export function writeTerminalWorkflowRecord(
  t: Agent,
  record: WorkflowRecord,
  opts: { notify?: boolean; wake?: boolean } = {},
): { record: WorkflowRecord; queued: boolean } {
  let cancelTargets: McpTaskCancelTarget[] = [];
  const res = inTransaction(t, () => {
    if (getSchemaCaps(t).hasWaitsTable) {
      cancelTargets = listWaitingMcpTasksTx(t, record.workflowId);
      cancelOpenWorkflowWaitsTx(t, record.workflowId, record.endedAt ?? Date.now());
    }
    cleanupControlStepCache(t, record.scope);
    const clean =
      record.waiting !== undefined
        ? (() => {
            const { waiting: _w, ...rest } = record;
            return rest;
          })()
        : record;
    // What was stored (a result too large to keep is stored as failed): the notification says the same.
    const stored = writeWorkflowRecord(t, clean, { code: null });
    const queued = queueWorkflowOutbox(t, stored, { notify: opts.notify ?? true, wake: opts.wake ?? true });
    return { record: stored, queued };
  });
  if (cancelTargets.length > 0 && !t.destroying) {
    t.ctx.waitUntil(cancelMcpTasksBestEffort(t, cancelTargets).catch(() => {}));
  }
  return res;
}

/** The sync callers' version: a terminal write whose outbox rows are armed after the transaction commits. */
function writeTerminalWorkflowRecordSync(t: Agent, record: WorkflowRecord): WorkflowRecord {
  const written = writeTerminalWorkflowRecord(t, record);
  if (written.queued) kickDeliveryAlarmAndDrain(t);
  return written.record;
}

type IdleTeardownCallback = NonNullable<
  NonNullable<Parameters<typeof createWorkflowExecutionController>[8]>["onIdleTeardown"]
>;

export async function executeWorkflowInternal(
  t: Agent,
  body: RunWorkflowBody,
  insideActiveRun: boolean,
  onStarted?: (record: WorkflowRecord, alarmArmed?: Promise<void>) => void,
): Promise<WorkflowRecord> {
  if (t.destroying) {
    throw new ApiError(409, "agent_deleting", "Agent deletion is in progress");
  }
  t.ensureSql();
  const cfg = t.requireConfig();
  const engine = t.ensurePiEngine();
  const workflowId = randomId("wf", 8);
  const scope = body.idempotencyKey?.trim()
    ? `wf:${body.idempotencyKey.trim()}`
    : `wf:${workflowId}`;
  const startedAt = Date.now();
  const startedAtVirtual = startedAt;
  const seed = crypto.getRandomValues(new Uint32Array(1))[0]!;
  let runningRecord: WorkflowRecord = {
    workflowId,
    scope,
    status: "running",
    result: null,
    output: null,
    logs: [],
    stepsExecuted: 0,
    cachedSteps: 0,
    costUsd: 0,
    perModel: {},
    error: null,
    startedAt,
    endedAt: null,
    parkCount: 0,
    resumeCount: 0,
    resumedAt: null,
  };
  const persistResumable = !insideActiveRun || body.wait === false;
  const idleTeardownRef: { fn?: IdleTeardownCallback } = {};
  type WaitForChildCallback = NonNullable<Parameters<typeof createWorkflowExecutionController>[8]>["waitForChild"];
  const waitForChildRef: { fn?: WaitForChildCallback } = {};
  const ctrl = createWorkflowExecutionController(
    t,
    cfg,
    workflowId,
    scope,
    body,
    insideActiveRun,
    (rec) => writeWorkflowRecord(t, rec),
    () => runningRecord,
    {
      waitForChild: (child, meta) =>
        waitForChildRef.fn ? waitForChildRef.fn(child, meta) : Promise.reject(new Error("waitForChild not initialized")),
      ...(persistResumable
        ? {
            onIdleTeardown: (commitIdleTx, emitIdleEvent) =>
              idleTeardownRef.fn
                ? idleTeardownRef.fn(commitIdleTx, emitIdleEvent)
                : Promise.resolve(),
          }
        : {}),
    },
  );
  runningRecord = {
    ...runningRecord,
    ...(ctrl.name !== undefined ? { name: ctrl.name } : {}),
    ...(ctrl.description !== undefined ? { description: ctrl.description } : {}),
    ...(ctrl.phases.length > 0 ? { phases: [...ctrl.phases] } : {}),
  };

  let alarmArmed: Promise<void> | undefined;
  const caps = getSchemaCaps(t);
  if (!persistResumable) {
    // Synchronous in-run `run_workflow` tool call: Pi owns turn recovery, so leave `code` null.
    inTransaction(t, () => {
      writeWorkflowRecord(t, runningRecord, { code: null });
      if (body.codeHash) {
        t.ctx.storage.sql.exec(`UPDATE workflow_runs SET code_hash = ?1 WHERE id = ?2`, body.codeHash, workflowId);
      }
      resetScopeDeliveryJournal(t, scope);
      try {
        ctrl.persistStateJsonTx();
      } catch {
        // Best-effort state_json update on stripped test tables.
      }
    });
  } else {
    try {
      t.ctx.storage.transactionSync(() => {
        writeWorkflowRecord(t, runningRecord, { code: body.code });
        if (body.codeHash) {
          t.ctx.storage.sql.exec(`UPDATE workflow_runs SET code_hash = ?1 WHERE id = ?2`, body.codeHash, workflowId);
        }
        if (caps.hasParkCols) {
          t.ctx.storage.sql.exec(
            `UPDATE workflow_runs
                SET prelude_hash = ?1,
                    park_count = 0,
                    attempt_epoch = 1,
                    active_elapsed_ms = 0
              WHERE id = ?2`,
            body.preludeHash ?? null,
            workflowId,
          );
        }
        t.ctx.storage.sql.exec(
          `UPDATE workflow_runs
              SET started_at_virtual = ?1,
                  seed = ?2,
                  sandbox_fingerprint = NULL
            WHERE id = ?3`,
          startedAtVirtual,
          seed,
          workflowId,
        );
        resetScopeDeliveryJournal(t, scope);
        try {
          ctrl.persistStateJsonTx();
        } catch {
          // Best-effort state_json update on stripped test tables.
        }
        ensureWorkflowActiveJobSync(t, startedAt);
      });
    } catch (err) {
      t.alarmJobs.forget();
      throw err;
    }
    alarmArmed = t.alarmJobs.rearm();
  }
  t.activeWorkflows.add(workflowId);
  ctrl.emitStarted();
  try {
    onStarted?.(runningRecord, alarmArmed);
    return launchWorkflowAttempt(t, {
      workflowId,
      scope,
      code: body.code,
      codeHash: body.codeHash ?? null,
      preludeHash: body.preludeHash ?? null,
      startedAtVirtual,
      seed,
      sandboxFingerprint: null,
      isLegacyExecuteRun: false,
      insideActiveRun,
      persistResumable,
      startedAt,
      resumeCount: 0,
      resumedAt: null,
      epoch: 1,
      priorActiveElapsedMs: 0,
      preflightDone: true,
      runningRecord,
      maxWallMs: ctrl.maxWallMs,
      alarmArmed,
      cfg,
      engine,
      ctrl,
      idleTeardownRef,
      waitForChildRef,
    });
  } catch (err) {
    t.activeWorkflows.delete(workflowId);
    throw err;
  }
}

type WaitForChildCallback = NonNullable<Parameters<typeof createWorkflowExecutionController>[8]>["waitForChild"];

function launchWorkflowAttempt(
  t: Agent,
  params: {
    workflowId: string;
    scope: string;
    code: string;
    codeHash?: string | null;
    preludeHash?: string | null;
    startedAtVirtual?: number;
    seed?: number;
    sandboxFingerprint?: string | null;
    isLegacyExecuteRun?: boolean;
    insideActiveRun: boolean;
    persistResumable?: boolean;
    startedAt: number;
    resumeCount: number;
    resumedAt: number | null;
    epoch: number;
    priorActiveElapsedMs: number;
    preflightDone?: boolean;
    emitResumedReason?: "idle" | "park";
    runningRecord: WorkflowRecord;
    maxWallMs: number;
    reportedMaxWallMs?: number;
    restoredState?: WorkflowPersistedState | null;
    alarmArmed?: Promise<void>;
    cfg: ReturnType<Agent["requireConfig"]>;
    engine: ReturnType<Agent["ensurePiEngine"]>;
    ctrl?: ReturnType<typeof createWorkflowExecutionController>;
    idleTeardownRef?: { fn?: IdleTeardownCallback };
    waitForChildRef?: { fn?: WaitForChildCallback };
  },
): Promise<WorkflowRecord> {
  const {
    workflowId,
    scope,
    code,
    codeHash,
    preludeHash,
    insideActiveRun,
    startedAt,
    resumeCount,
    resumedAt,
    epoch,
    priorActiveElapsedMs,
    maxWallMs,
    reportedMaxWallMs,
    restoredState,
    alarmArmed,
    cfg,
    engine,
  } = params;
  const persistResumable = params.persistResumable ?? !insideActiveRun;
  let runningRecord = params.runningRecord;

  const attempt: LiveWorkflowAttempt = {
    workflowId,
    scope,
    epoch,
    attemptStartedAt: Date.now(),
    priorActiveElapsedMs,
    parkAbortController: new AbortController(),
    stepCache: null,
    pendingParks: new Map(),
    parked: false,
    idled: false,
    finished: false,
  };
  registerLiveAttempt(t, attempt);

  let activeCtrl = params.ctrl;

  const cleanupStaleOrSuperseded = () => {
    deleteLiveAttemptIfMatch(t, attempt);
    activeCtrl?.detachController();
  };

  const onIdleTeardown: IdleTeardownCallback = async (commitIdleTx, emitIdleEvent) => {
    let queued = false;
    let committed = false;
    inTransaction(t, () => {
      if (t.destroying || !isAttemptEpochCurrent(t, attempt)) return;
      const wfRow = t.ctx.storage.sql
        .exec<{ status: string; attempt_epoch?: number | null }>(
          `SELECT status${getSchemaCaps(t).hasParkCols ? ", attempt_epoch" : ""} FROM workflow_runs WHERE id = ?1 LIMIT 1`,
          workflowId,
        )
        .toArray()[0];
      if (!wfRow || wfRow.status !== "running") return;
      if (getSchemaCaps(t).hasParkCols && Number(wfRow.attempt_epoch ?? 1) !== attempt.epoch) return;
      queued = commitIdleTx();
      const now = Date.now();
      const activeElapsedMs =
        attempt.priorActiveElapsedMs + Math.max(0, now - attempt.attemptStartedAt);
      if (getSchemaCaps(t).hasParkCols) {
        t.ctx.storage.sql.exec(
          `UPDATE workflow_runs
              SET active_elapsed_ms = ?2,
                  attempt_epoch = ?3
            WHERE id = ?1`,
          workflowId,
          activeElapsedMs,
          attempt.epoch + 1,
        );
      }
      cancelWorkflowActiveJobIfIdle(t);
      committed = true;
    });
    if (!committed) return;
    attempt.idled = true;
    deleteLiveAttemptIfMatch(t, attempt);
    attempt.releaseControllerIfCurrent?.();
    emitIdleEvent();
    attempt.parkAbortController.abort(new WorkflowIdlePausedError());
    await t.alarmJobs.rearm().catch(() => {});
    if (queued) await armDeliveryAlarmAndDrain(t);
  };

  if (params.idleTeardownRef) {
    params.idleTeardownRef.fn = onIdleTeardown;
  }

  const wireController = (ctrl: ReturnType<typeof createWorkflowExecutionController>) => {
    activeCtrl = ctrl;
    attempt.persistCtrlStateTx = () => ctrl.persistStateJsonTx();
    attempt.writeParkedRecordTx = ({ activeElapsedMs: _ae, parkCount, waiting }) => {
      const base = runningRecord;
      const parkedRec: WorkflowRecord = {
        ...base,
        ...(ctrl.phases.length > 0 ? { phases: [...ctrl.phases] } : {}),
        costUsd: ctrl.getTotalCostUsd(),
        perModel: ctrl.getPerModel(),
        status: "parked",
        endedAt: null,
        error: null,
        parkCount,
        waiting,
      };
      runningRecord = parkedRec;
      writeWorkflowRecord(t, parkedRec, { code });
    };
    attempt.emitParkedEvent = (waiting) => {
      ctrl.emitDurableEvent("workflow_status_parked", {
        costUsd: ctrl.getTotalCostUsd(),
        waits: waiting.map((w) => ({ waitId: w.waitId, kind: w.kind, ...(w.toolName ? { toolName: w.toolName } : {}) })),
      });
    };
    attempt.releaseControllerIfCurrent = () => ctrl.detachController();
  };

  if (activeCtrl) {
    wireController(activeCtrl);
  }

  return trackAuxiliaryWork(t, async () => {
    if (alarmArmed) await alarmArmed;

    const failAttemptBeforeRun = async (code: string, message: string): Promise<WorkflowRecord> => {
      attempt.finished = true;
      cleanupStaleOrSuperseded();
      const { waiting: _w, ...rest } = runningRecord;
      const failedRec: WorkflowRecord = {
        ...rest,
        perModel: runningRecord.perModel ?? {},
        status: "failed",
        endedAt: Date.now(),
        resumeCount,
        resumedAt,
        error: { code, message },
      };
      if (!t.destroying) {
        const written = writeTerminalWorkflowRecord(t, failedRec);
        notifyWorkflowWaiters(t, workflowId, written.record);
        if (persistResumable) cancelWorkflowActiveJobIfIdle(t);
        if (written.queued) await armDeliveryAlarmAndDrain(t);
        return written.record;
      }
      rejectWorkflowWaiters(t, workflowId, new ApiError(409, "agent_deleting", "Agent deletion is in progress"));
      return failedRec;
    };

    let effectiveRestoredState: WorkflowPersistedState | null | undefined = restoredState;
    if (persistResumable && !params.preflightDone) {
      const pre = await runWakePreflight(t, {
        workflowId,
        code,
        codeHash: codeHash ?? null,
        preludeHash: preludeHash ?? null,
        isLegacyExecuteRun: params.isLegacyExecuteRun === true,
        persisted: restoredState ?? null,
      });

      if (t.destroying || !isAttemptEpochCurrent(t, attempt)) {
        cleanupStaleOrSuperseded();
        return readWorkflowRecordRaw(t, workflowId) ?? runningRecord;
      }
      const curRow = t.ctx.storage.sql
        .exec<{ status: string; attempt_epoch?: number | null }>(
          `SELECT status${getSchemaCaps(t).hasParkCols ? ", attempt_epoch" : ""} FROM workflow_runs WHERE id = ?1 LIMIT 1`,
          workflowId,
        )
        .toArray()[0];
      if (!curRow || curRow.status !== "running" || (getSchemaCaps(t).hasParkCols && Number(curRow.attempt_epoch ?? 1) !== attempt.epoch)) {
        cleanupStaleOrSuperseded();
        return readWorkflowRecordRaw(t, workflowId) ?? runningRecord;
      }

      if (!pre.ok) {
        if (pre.retryable) {
          cleanupStaleOrSuperseded();
          return runningRecord;
        }
        await failAttemptBeforeRun(pre.error.code, pre.error.message);
        throw pre.error;
      }

      if (pre.runnerAuth) {
        effectiveRestoredState = { ...(restoredState ?? {}), runnerAuth: pre.runnerAuth };
        try {
          t.ctx.storage.sql.exec(
            `UPDATE workflow_runs SET state_json = ?1 WHERE id = ?2`,
            JSON.stringify(effectiveRestoredState),
            workflowId,
          );
        } catch {
          // Best-effort on stripped test tables.
        }
      }
    }

    if (params.isLegacyExecuteRun && persistResumable && getSchemaCaps(t).hasParkCols) {
      const curPreludeHash = await getWorkflowPreludeHash();
      if (!t.destroying && isAttemptEpochCurrent(t, attempt)) {
        t.ctx.storage.sql.exec(
          `UPDATE workflow_runs SET prelude_hash = ?2 WHERE id = ?1`,
          workflowId,
          curPreludeHash,
        );
      }
    }

    const waitForChildRef: { fn?: WaitForChildCallback } = {};
    const effectiveWaitForChildRef = params.waitForChildRef ?? waitForChildRef;
    let ctrl: ReturnType<typeof createWorkflowExecutionController>;
    let stepCache: ReturnType<typeof createBoundedStepCache>;
    let parsedAutoParkThresholdMs: number | null;
    let parsedChildParkThresholdMs: number | null;
    try {
      parsedAutoParkThresholdMs = resolveWfAutoParkThresholdMs(t.env);
      parsedChildParkThresholdMs = resolveWfChildParkThresholdMs(t.env);
      ctrl =
        activeCtrl ??
        createWorkflowExecutionController(
          t,
          cfg,
          workflowId,
          scope,
          {
            code,
            ...(runningRecord.name !== undefined ? { name: runningRecord.name } : {}),
            ...(runningRecord.description !== undefined ? { description: runningRecord.description } : {}),
            ...(runningRecord.phases && runningRecord.phases.length > 0 ? { phases: runningRecord.phases } : {}),
          },
          insideActiveRun,
          (rec) => writeWorkflowRecord(t, rec),
          () => runningRecord,
          {
            isResume: true,
            restoredState: effectiveRestoredState,
            resumeCount,
            waitForChild: (child, meta) =>
              effectiveWaitForChildRef.fn
                ? effectiveWaitForChildRef.fn(child, meta)
                : Promise.reject(new Error("waitForChild not initialized")),
            ...(persistResumable ? { onIdleTeardown } : {}),
          },
        );
      if (!activeCtrl) {
        wireController(ctrl);
      }
      if (params.emitResumedReason === "idle") {
        ctrl.emitDurableEvent("workflow_status_running", { costUsd: ctrl.getTotalCostUsd() });
      } else if (params.emitResumedReason === "park") {
        ctrl.emitDurableEvent("workflow_status_running", { reason: "wait_resolved" });
      }
      stepCache = createBoundedStepCache(t, scope);
      attempt.stepCache = stepCache;
    } catch (err) {
      const apiErr = extractApiError(err);
      await failAttemptBeforeRun(
        apiErr?.code ?? "workflow_failed",
        err instanceof Error ? err.message : String(err),
      );
      throw err;
    }

    const autoParkThresholdMs = parsedAutoParkThresholdMs;
    const childParkThresholdMs = parsedChildParkThresholdMs;
    const allowInteractivePark = ctrl.allowInteractivePark;

    const isEpochCurrent = () => isAttemptEpochCurrent(t, attempt);

    const settle = async (summary: WorkflowExecutionSummary): Promise<WorkflowRecord> => {
      if (attempt.parked || attempt.idled || !isAttemptEpochCurrent(t, attempt)) {
        cleanupStaleOrSuperseded();
        return readWorkflowRecordRaw(t, workflowId) ?? runningRecord;
      }
      // Ephemeral children are deleted first, while the workflow is still active in this isolate: a read during this
      // await must not see `running` with no live attempt (it would resume a second copy), and the status is read
      // after it, so a cancel that lands meanwhile is kept (and notified once, by the cancel).
      await ctrl.flushPendingCleanups();
      if (attempt.parked || attempt.idled || !isAttemptEpochCurrent(t, attempt)) {
        cleanupStaleOrSuperseded();
        return readWorkflowRecordRaw(t, workflowId) ?? runningRecord;
      }
      const prevRow = !t.destroying
        ? t.ctx.storage.sql
            .exec<{ status: string; ended_at: number | null }>(`SELECT status, ended_at FROM workflow_runs WHERE id = ?1`, workflowId)
            .toArray()[0]
        : undefined;
      if (prevRow && (prevRow.status === "parked" || prevRow.status === "idle")) {
        cleanupStaleOrSuperseded();
        return readWorkflowRecordRaw(t, workflowId) ?? runningRecord;
      }
      attempt.finished = true;
      abortHeldCallsForWorkflow(t, workflowId, "Workflow completed");
      const danglingMcpTargets = extractMcpCancelTargetsFromSpecs(attempt.pendingParks.values());
      attempt.pendingParks.clear();
      if (danglingMcpTargets.length > 0 && !t.destroying) {
        t.ctx.waitUntil(cancelMcpTasksBestEffort(t, danglingMcpTargets).catch(() => {}));
      }
      const record: WorkflowRecord =
        prevRow?.status === "stopped"
          ? {
              ...ctrl.enrichSummary(summary),
              status: "stopped",
              error: null,
              startedAt,
              endedAt: prevRow.ended_at ?? Date.now(),
              resumeCount,
              resumedAt,
            }
          : {
              ...ctrl.enrichSummary(summary),
              startedAt,
              endedAt: Date.now(),
              resumeCount,
              resumedAt,
            };
      if (!t.destroying) {
        // A stopped workflow sent its notification and wake turn when it was cancelled.
        const wasStopped = prevRow?.status === "stopped";
        const written = writeTerminalWorkflowRecord(t, record, { notify: !wasStopped, wake: !wasStopped });
        deleteLiveAttemptIfMatch(t, attempt);
        if (persistResumable) cancelWorkflowActiveJobIfIdle(t);
        ctrl.onSettled(written.record);
        notifyWorkflowWaiters(t, workflowId, written.record);
        if (written.queued) await armDeliveryAlarmAndDrain(t);
        return written.record;
      } else {
        deleteLiveAttemptIfMatch(t, attempt);
        ctrl.onSettled(record);
        rejectWorkflowWaiters(t, workflowId, new ApiError(409, "agent_deleting", "Agent deletion is in progress"));
      }
      return record;
    };

    const fail = async (err: unknown): Promise<WorkflowRecord> => {
      if (err instanceof WorkflowIdlePausedError || attempt.parked || attempt.idled || !isAttemptEpochCurrent(t, attempt)) {
        cleanupStaleOrSuperseded();
        return readWorkflowRecordRaw(t, workflowId) ?? runningRecord;
      }
      // As in settle: children first, then the status read and write with no await between them.
      await ctrl.flushPendingCleanups();
      if (err instanceof WorkflowIdlePausedError || attempt.parked || attempt.idled || !isAttemptEpochCurrent(t, attempt)) {
        cleanupStaleOrSuperseded();
        return readWorkflowRecordRaw(t, workflowId) ?? runningRecord;
      }
      const prevRow = !t.destroying
        ? t.ctx.storage.sql
            .exec<{ status: string; record_json: string }>(`SELECT status, record_json FROM workflow_runs WHERE id = ?1`, workflowId)
            .toArray()[0]
        : undefined;
      if (prevRow && (prevRow.status === "parked" || prevRow.status === "idle")) {
        cleanupStaleOrSuperseded();
        return readWorkflowRecordRaw(t, workflowId) ?? runningRecord;
      }
      attempt.finished = true;
      abortHeldCallsForWorkflow(t, workflowId, "Workflow completed");
      const danglingMcpTargets = extractMcpCancelTargetsFromSpecs(attempt.pendingParks.values());
      attempt.pendingParks.clear();
      if (danglingMcpTargets.length > 0 && !t.destroying) {
        t.ctx.waitUntil(cancelMcpTasksBestEffort(t, danglingMcpTargets).catch(() => {}));
      }
      const prevRecord = prevRow?.status === "stopped" ? (JSON.parse(prevRow.record_json) as WorkflowRecord) : null;
      const record: WorkflowRecord = prevRecord
        ? {
            ...prevRecord,
            ...(ctrl.phases.length > 0 ? { phases: [...ctrl.phases] } : {}),
            costUsd: ctrl.getTotalCostUsd(),
            perModel: ctrl.getPerModel(),
            status: "stopped",
            error: null,
            endedAt: prevRecord.endedAt ?? Date.now(),
            resumeCount,
            resumedAt,
          }
        : {
            ...runningRecord,
            ...(ctrl.phases.length > 0 ? { phases: [...ctrl.phases] } : {}),
            costUsd: ctrl.getTotalCostUsd(),
            perModel: ctrl.getPerModel(),
            status: "failed",
            endedAt: Date.now(),
            resumeCount,
            resumedAt,
            error: {
              code: err instanceof ApiError ? err.code : "workflow_failed",
              message: err instanceof Error ? err.message : String(err),
            },
          };
      if (!t.destroying) {
        const written = writeTerminalWorkflowRecord(t, record, { notify: prevRecord === null, wake: prevRecord === null });
        deleteLiveAttemptIfMatch(t, attempt);
        if (persistResumable) cancelWorkflowActiveJobIfIdle(t);
        ctrl.onFailed(err, written.record);
        notifyWorkflowWaiters(t, workflowId, written.record);
        if (written.queued) await armDeliveryAlarmAndDrain(t);
      } else {
        deleteLiveAttemptIfMatch(t, attempt);
        ctrl.onFailed(err, record);
        rejectWorkflowWaiters(t, workflowId, new ApiError(409, "agent_deleting", "Agent deletion is in progress"));
      }
      throw err;
    };

    const recordStepDelivery = (p: PutStepDeliveryParams) => {
      if (!isEpochCurrent()) {
        throw new Error("workflow_stale_epoch");
      }
      return stepCache.putWithDelivery(p);
    };

    type ResolvedWaitResult =
      | { kind: "committed"; result: unknown }
      | { kind: "resume"; envelope: WorkflowResumeToolEnvelope };

    const unwrapSettledOutcome = (
      outcome: WaitOutcome,
      waitId: string,
      delivery?: { deliverySeq?: number | null; deliveredAt?: number | null },
    ): ResolvedWaitResult => {
      const hasDelivery =
        typeof delivery?.deliverySeq === "number" && typeof delivery?.deliveredAt === "number";
      if (outcome.kind === "value") {
        return {
          kind: "committed",
          result: wrapCommittedStepResult(
            outcome.value,
            hasDelivery
              ? { deliverySeq: delivery!.deliverySeq!, deliveredAt: delivery!.deliveredAt! }
              : undefined,
          ),
        };
      }
      if (outcome.kind === "error") {
        if (hasDelivery) {
          return {
            kind: "committed",
            result: wrapCommittedStepResult(null, {
              deliverySeq: delivery!.deliverySeq!,
              deliveredAt: delivery!.deliveredAt!,
              outcome: {
                ok: false,
                message: outcome.message,
                properties: { ...(outcome.properties ?? {}), code: outcome.code },
              },
              errorCode: outcome.code,
            }),
          };
        }
        const info = (API_ERROR_CODES as Record<string, { status: number }>)[outcome.code as ApiErrorCode];
        throw Object.assign(
          new ApiError(info?.status ?? 409, outcome.code, outcome.message),
          outcome.properties ?? {},
        );
      }
      if (outcome.kind === "cancelled") {
        throw apiError("workflow_stopped", outcome.message);
      }
      if (outcome.kind === "resume_tool") {
        return {
          kind: "resume",
          envelope: {
            [WF_RESUME_TOOL_ENVELOPE_KEY]: true,
            waitId,
            ...outcome.resume,
          },
        };
      }
      throw new Error("Workflow parked while awaiting interactive input");
    };

    const settledWaitStepToResult = (settled: WorkflowSettledWaitStep): ResolvedWaitResult => {
      if (settled.kind === "resume_tool") {
        return { kind: "resume", envelope: settled.envelope };
      }
      const hasDelivery = settled.deliverySeq !== null && settled.deliveredAt !== null;
      if (settled.outcome.ok) {
        return {
          kind: "committed",
          result: wrapCommittedStepResult(
            settled.outcome.value,
            hasDelivery
              ? { deliverySeq: settled.deliverySeq!, deliveredAt: settled.deliveredAt! }
              : undefined,
          ),
        };
      }
      if (hasDelivery) {
        return {
          kind: "committed",
          result: wrapCommittedStepResult(null, {
            deliverySeq: settled.deliverySeq!,
            deliveredAt: settled.deliveredAt!,
            outcome: settled.outcome,
            errorCode: settled.errorCode,
          }),
        };
      }
      return {
        kind: "committed",
        result: wrapCommittedStepResult(null, {
          outcome: settled.outcome,
          errorCode: settled.errorCode,
        }),
      };
    };

    const hasWaitsTable = getSchemaCaps(t).hasWaitsTable;

    const awaitWorkflowChildWait = async (childWaitParams: {
      source: "child_signal" | "wf_run" | "wf_agent";
      stepKey: string;
      callId: number | null;
      toolName: string;
      signals: Array<{ signal: string; key: string }>;
      expiresAt: number;
      thresholdMs: number | null;
      checkpoint?: unknown;
      memos?: Record<string, unknown>;
      childAgentId?: string;
      childAgentKey?: string;
      runId?: string;
      ephemeral?: boolean;
      onRegistered?: () => Promise<Record<string, unknown> | null>;
      onCancel?: () => Promise<unknown> | void;
    }): Promise<{
      signalName: string;
      signalKey: string;
      state: { kind: "value"; value: unknown } | { kind: "expired" };
    }> => {
      const early = consumeRecentChildSettlement(t, childWaitParams.signals);
      if (early) {
        return {
          signalName: early.signalName,
          signalKey: early.signalKey,
          state: { kind: "value", value: early.payload },
        };
      }
      if (ctrl.signal.aborted) {
        const r = ctrl.signal.reason;
        throw r instanceof Error ? r : apiError("workflow_stopped", String(r ?? "Workflow stopped"));
      }
      if (!hasWaitsTable) {
        throw apiError("tool_requires_input", `Tool '${childWaitParams.toolName}' requires workflow_waits table`);
      }

      const startedAt = Date.now();
      const waitId = `chld_${randomId("ch", 8)}`;
      const slotSig = childWaitParams.signals.find((s) => s.signal === DelegateSlotAvailable.name);
      const slowAt =
        allowInteractivePark && childWaitParams.thresholdMs !== null
          ? startedAt + childWaitParams.thresholdMs
          : null;

      let settled = false;
      let finishResolve!: (ev: {
        signalName: string;
        signalKey: string;
        state: { kind: "value"; value: unknown } | { kind: "expired" };
      }) => void;
      let finishReject!: (err: unknown) => void;
      const waitPromise = new Promise<{
        signalName: string;
        signalKey: string;
        state: { kind: "value"; value: unknown } | { kind: "expired" };
      }>((resolve, reject) => {
        finishResolve = resolve;
        finishReject = reject;
      });

      const expiryMs = childWaitParams.expiresAt - startedAt;
      let expiryTimer: ReturnType<typeof setTimeout> | undefined;
      const cleanup = () => {
        if (expiryTimer !== undefined) {
          clearTimeout(expiryTimer);
          expiryTimer = undefined;
        }
        ctrl.signal.removeEventListener("abort", onCtrlAbort);
        t.liveChildWaiters.delete(waitId);
      };
      const onCtrlAbort = () => {
        if (settled) return;
        settled = true;
        cleanup();
        cancelProvisionalWaitTx(t, waitId, scope, childWaitParams.stepKey, Date.now(), {
          deleteWaitInflight: true,
        });
        void t.alarmJobs.rearm().catch(() => {});
        if (childWaitParams.onCancel) {
          t.ctx.waitUntil(Promise.resolve(childWaitParams.onCancel()).catch(() => {}));
        }
        const reason = ctrl.signal.reason;
        finishReject(reason instanceof Error ? reason : apiError("workflow_stopped", String(reason ?? "Workflow stopped")));
      };

      const waiter: LiveChildWaiter = {
        waitId,
        workflowId,
        scope,
        stepKey: childWaitParams.stepKey,
        callId: childWaitParams.callId,
        startedAt,
        signals: childWaitParams.signals,
        resolve: (ev) => {
          if (settled) return;
          settled = true;
          cleanup();
          finishResolve(ev);
        },
        park: (parkWaitId) => {
          if (settled) return;
          settled = true;
          cleanup();
          finishReject(new WorkflowCallParkedSignal(parkWaitId));
        },
        abort: (err) => {
          if (settled) return;
          settled = true;
          cleanup();
          finishReject(err);
        },
      };

      t.liveChildWaiters.set(waitId, waiter);
      ctrl.signal.addEventListener("abort", onCtrlAbort, { once: true });

      try {
        startProvisionalWaitTx(
          t,
          attempt,
          {
            waitId,
            stepKey: childWaitParams.stepKey,
            callId: childWaitParams.callId,
            kind: "child_run",
            toolName: childWaitParams.toolName,
            actor: ctrl.actor,
            keyId: ctrl.runnerAuth?.keyId ?? ctrl.runnerAuth?.oauthGrantId ?? null,
            meta: {
              source: childWaitParams.source,
              startedAt,
              signals: childWaitParams.signals,
              ...(slotSig ? { slotId: slotSig.key } : {}),
              ...(childWaitParams.checkpoint !== undefined ? { checkpoint: childWaitParams.checkpoint } : {}),
              ...(childWaitParams.memos !== undefined ? { memos: childWaitParams.memos } : {}),
              ...(childWaitParams.childAgentId ? { childAgentId: childWaitParams.childAgentId } : {}),
              ...(childWaitParams.childAgentKey ? { childAgentKey: childWaitParams.childAgentKey } : {}),
              ...(childWaitParams.runId ? { runId: childWaitParams.runId } : {}),
              ...(childWaitParams.ephemeral !== undefined ? { ephemeral: childWaitParams.ephemeral } : {}),
              stepKey: childWaitParams.stepKey,
              callId: childWaitParams.callId,
            },
            slowAt,
            expiresAt: childWaitParams.expiresAt,
            emitInputRequiredOutbox: false,
          },
          startedAt,
          { writeInflight: false },
        );
      } catch (err) {
        settled = true;
        cleanup();
        throw err;
      }

      if (slowAt !== null || expiryMs <= 60_000) {
        void t.alarmJobs.rearm().catch(() => {});
      }

      if (expiryMs <= 0) {
        const expiredEarly = await expireWorkflowWait(t, waitId, launchWorkflowWakeFromWait);
        if (!settled && !expiredEarly) {
          settled = true;
          cleanup();
          finishResolve({
            signalName: childWaitParams.signals[0]!.signal,
            signalKey: childWaitParams.signals[0]!.key,
            state: { kind: "expired" },
          });
        }
        return waitPromise;
      }

      if (expiryMs <= 2_147_483_647) {
        expiryTimer = setTimeout(() => {
          if (settled) return;
          void expireWorkflowWait(t, waitId, launchWorkflowWakeFromWait).catch(() => {});
        }, expiryMs);
      }

      if (childWaitParams.onRegistered) {
        const immediate = await childWaitParams.onRegistered();
        if (immediate && !settled) {
          settled = true;
          cleanup();
          cancelProvisionalWaitTx(t, waitId, scope, childWaitParams.stepKey, Date.now(), {
            deleteWaitInflight: true,
          });
          void t.alarmJobs.rearm().catch(() => {});
          return {
            signalName: childWaitParams.signals[0]!.signal,
            signalKey: childWaitParams.signals[0]!.key,
            state: { kind: "value", value: immediate },
          };
        }
      }

      return waitPromise;
    };

    effectiveWaitForChildRef.fn = async (child, meta) => {
      const childStub = getAgentStub(t.env, child.agentId);
      if (meta?.resumeTool?.source === "child_signal") {
        if (meta.resumeTool.childSignal?.state.kind === "expired") {
          await childStub.abortRuns().catch(() => {});
          throw apiError("swarm_timeout", "Child agent run exceeded timeoutSeconds");
        }
        const cur = await childStub.getRun(child.runId);
        if (isParentWaitSettled(cur.status)) return cur;
      }
      const stepKey = meta?.stepKey ?? `run:${child.runId}`;
      const waited = await awaitWorkflowChildWait({
        source: "wf_run",
        stepKey,
        callId: meta?.callId ?? null,
        toolName: "wf.run",
        signals: [{ signal: ChildRunSettled.name, key: child.runId }],
        expiresAt: child.deadlineMs,
        thresholdMs: allowInteractivePark ? childParkThresholdMs : null,
        childAgentId: child.agentId,
        childAgentKey: child.agentKey,
        runId: child.runId,
        ephemeral: child.ephemeral,
        onRegistered: async () => {
          const watched = await childStub.watchChildRun(child.runId, {
            agentId: cfg.id,
            taskId: 0,
            tenantId: cfg.tenantId,
          });
          return isParentWaitSettled(watched.status) ? (watched as unknown as Record<string, unknown>) : null;
        },
        onCancel: () => childStub.abortRuns().catch(() => {}),
      });
      if (waited.state.kind === "expired") {
        await childStub.abortRuns().catch(() => {});
        throw apiError("swarm_timeout", "Child agent run exceeded timeoutSeconds");
      }
      return childStub.getRun(child.runId);
    };

    const runClassBSlowCall = async <T>(slowParams: {
      toolName: string;
      callKind: "tool" | "bash" | "commit";
      stepKey: string;
      effectiveCallId: number | undefined;
      ceilingMs: number;
      ownerIdempotent: boolean;
      existingWaitId?: string;
      deleteInflightOnCancel?: boolean;
      runner: (callSignal: AbortSignal | undefined) => Promise<{
        value: T;
        stagedWrites: ReadonlyArray<(sql: SqlStorage) => void>;
      }>;
    }): Promise<unknown> => {
      if (slowParams.existingWaitId) {
        const reattached = reattachExistingWait(slowParams.stepKey, slowParams.existingWaitId, slowParams.effectiveCallId);
        if (reattached?.kind === "committed") return reattached.result;
      }

      const callId = slowParams.effectiveCallId;
      const normalizeTimeoutOrThrow = (err: unknown, startedAtMs: number): never => {
        if (!isWorkflowToolParkRequest(err) && isTransportTimeoutError(err)) {
          throw buildToolTimeoutError({
            tool: slowParams.toolName,
            callId: callId ?? 0,
            stepKey: slowParams.stepKey,
            elapsedMs: Date.now() - startedAtMs,
          });
        }
        throw err;
      };

      const canSlowPark =
        allowInteractivePark &&
        autoParkThresholdMs !== null &&
        typeof callId === "number" &&
        hasWaitsTable &&
        t.heldCalls.size < WF_MAX_HELD_CALLS_PER_AGENT;

      if (!canSlowPark) {
        const startedAt = Date.now();
        const ac = new AbortController();
        const onCtrlAbort = () => ac.abort(ctrl.signal.reason);
        ctrl.signal.addEventListener("abort", onCtrlAbort, { once: true });
        const timer = setTimeout(() => {
          ac.abort(
            buildToolTimeoutError({
              tool: slowParams.toolName,
              callId: callId ?? 0,
              stepKey: slowParams.stepKey,
              elapsedMs: Date.now() - startedAt,
            }),
          );
        }, Math.min(slowParams.ceilingMs, 2_147_483_647));
        try {
          const { value, stagedWrites } = await slowParams.runner(ac.signal);
          if (stagedWrites.length > 0 && !isCommittedStepResult(value) && typeof callId === "number") {
            const rec = commitToolStepAtomicallyTx(
              t,
              attempt,
              scope,
              slowParams.stepKey,
              callId,
              value,
              stagedWrites,
              recordStepDelivery,
            );
            return wrapCommittedStepResult(value, rec);
          }
          return value;
        } catch (err) {
          return normalizeTimeoutOrThrow(err, startedAt);
        } finally {
          clearTimeout(timer);
          ctrl.signal.removeEventListener("abort", onCtrlAbort);
        }
      }

      if (!isEpochCurrent()) {
        throw new Error("workflow_stale_epoch");
      }

      const startedAt = Date.now();
      const waitId = `slow_${randomId("sc", 8)}`;
      const slowAt = startedAt + autoParkThresholdMs;
      const expiresAt = startedAt + slowParams.ceilingMs;
      const heldAbort = new AbortController();

      let foregroundSettled = false;
      let promoted = false;
      let resolveFg!: (val: unknown) => void;
      let rejectFg!: (err: unknown) => void;
      const fgPromise = new Promise<unknown>((resolve, reject) => {
        resolveFg = resolve;
        rejectFg = reject;
      });

      const onCtrlAbort = () => {
        const reason = ctrl.signal.reason;
        heldAbort.abort(reason instanceof Error ? reason : apiError("workflow_stopped", String(reason ?? "Workflow stopped")));
      };
      ctrl.signal.addEventListener("abort", onCtrlAbort, { once: true });

      const ceilingTimer = setTimeout(() => {
        heldAbort.abort(
          buildToolTimeoutError({
            tool: slowParams.toolName,
            callId,
            stepKey: slowParams.stepKey,
            elapsedMs: Date.now() - startedAt,
          }),
        );
      }, Math.min(slowParams.ceilingMs, 2_147_483_647));

      t.heldCalls.set(waitId, {
        waitId,
        workflowId,
        scope,
        stepKey: slowParams.stepKey,
        callId,
        toolName: slowParams.toolName,
        startedAt,
        ceilingMs: slowParams.ceilingMs,
        idempotent: slowParams.ownerIdempotent,
        abortController: heldAbort,
        onPromotedSlow: () => {
          promoted = true;
          if (!foregroundSettled) {
            foregroundSettled = true;
            rejectFg(new WorkflowCallParkedSignal(waitId));
          }
        },
      });

      try {
        startProvisionalWaitTx(
          t,
          attempt,
          {
            waitId,
            stepKey: slowParams.stepKey,
            callId,
            kind: "slow_call",
            toolName: slowParams.toolName,
            actor: ctrl.actor,
            keyId: ctrl.runnerAuth?.keyId ?? ctrl.runnerAuth?.oauthGrantId ?? null,
            meta: {
              source: "slow_call",
              tool: slowParams.toolName,
              stepKey: slowParams.stepKey,
              callId,
              startedAt,
              ceilingMs: slowParams.ceilingMs,
              idempotent: slowParams.ownerIdempotent,
              callKind: slowParams.callKind,
            },
            slowAt,
            expiresAt,
            emitInputRequiredOutbox: false,
          },
          startedAt,
          { writeInflight: false },
        );
      } catch (err) {
        t.heldCalls.delete(waitId);
        clearTimeout(ceilingTimer);
        ctrl.signal.removeEventListener("abort", onCtrlAbort);
        throw err;
      }
      void t.alarmJobs.rearm().catch(() => {});

      const heldWork = (async () => {
        try {
          const { value, stagedWrites } = await slowParams.runner(heldAbort.signal);
          clearTimeout(ceilingTimer);
          ctrl.signal.removeEventListener("abort", onCtrlAbort);
          t.heldCalls.delete(waitId);

          if (!promoted && !foregroundSettled) {
            foregroundSettled = true;
            cancelProvisionalWaitTx(t, waitId, scope, slowParams.stepKey, Date.now(), {
              deleteWaitInflight: slowParams.deleteInflightOnCancel,
            });
            void t.alarmJobs.rearm().catch(() => {});
            if (stagedWrites.length > 0 && !isCommittedStepResult(value)) {
              const rec = commitToolStepAtomicallyTx(
                t,
                attempt,
                scope,
                slowParams.stepKey,
                callId,
                value,
                stagedWrites,
                recordStepDelivery,
              );
              resolveFg(wrapCommittedStepResult(value, rec));
            } else {
              resolveFg(value);
            }
            return;
          }

          if (isCommittedStepResult(value) && value.deliverySeq !== undefined) {
            assertNoPostDeliveryStagedWrites(slowParams.stepKey, stagedWrites);
          }
          const resolvedVal = isCommittedStepResult(value) ? value.value : value;
          await resolveWorkflowWait(
            t,
            waitId,
            { kind: "value", value: resolvedVal },
            {
              wakeWorkflow: launchWorkflowWakeFromWait,
              ...(stagedWrites.length > 0
                ? {
                    onBeforeCommitTx: (sql) => {
                      for (const w of stagedWrites) w(sql);
                    },
                  }
                : {}),
            },
          );
          cancelWorkflowActiveJobIfIdle(t);
        } catch (err) {
          clearTimeout(ceilingTimer);
          ctrl.signal.removeEventListener("abort", onCtrlAbort);
          t.heldCalls.delete(waitId);

          if (!promoted && !foregroundSettled) {
            foregroundSettled = true;
            cancelProvisionalWaitTx(t, waitId, scope, slowParams.stepKey, Date.now(), {
              deleteWaitInflight:
                !isWorkflowToolParkRequest(err) ||
                (slowParams.deleteInflightOnCancel && err.request.kind !== "mcp_task"),
            });
            void t.alarmJobs.rearm().catch(() => {});
            if (!isWorkflowToolParkRequest(err) && isTransportTimeoutError(err)) {
              rejectFg(
                buildToolTimeoutError({
                  tool: slowParams.toolName,
                  callId,
                  stepKey: slowParams.stepKey,
                  elapsedMs: Date.now() - startedAt,
                }),
              );
            } else {
              rejectFg(err);
            }
            return;
          }

          if (isWorkflowToolParkRequest(err)) {
            const req = err.request;
            req.releaseSlot?.();
            if (readWorkflowWait(t, req.waitId)?.status === "waiting") {
              void t.alarmJobs.rearm().catch(() => {});
              return;
            }
            const parkSpec: ParkedWaitSpec = {
              waitId: req.waitId,
              stepKey: slowParams.stepKey,
              callId,
              kind: req.kind,
              toolName: req.toolName,
              actor: ctrl.actor,
              keyId: ctrl.runnerAuth?.keyId ?? ctrl.runnerAuth?.oauthGrantId ?? null,
              prompt: req.prompt,
              meta: req.meta,
              nextPollAt: req.nextPollAt ?? null,
              expiresAt: req.expiresAt,
              emitInputRequiredOutbox: req.emitInputRequiredOutbox ?? true,
            };
            const rep = replaceSlowCallWithWaitTx(t, waitId, parkSpec);
            if (rep.replaced) {
              void t.alarmJobs.rearm().catch(() => {});
              if (rep.queuedOutbox) {
                t.ctx.waitUntil(armDeliveryAlarmAndDrain(t).catch(() => {}));
              }
              return;
            }
            if (parkSpec.kind === "mcp_task" && !t.destroying) {
              const targets = extractMcpCancelTargetsFromSpecs([parkSpec]);
              if (targets.length > 0) {
                t.ctx.waitUntil(cancelMcpTasksBestEffort(t, targets).catch(() => {}));
              }
            }
            if (rep.limitError) {
              await resolveWorkflowWait(
                t,
                waitId,
                {
                  kind: "error",
                  code: rep.limitError.code,
                  message: rep.limitError.message,
                  properties: { code: rep.limitError.code },
                },
                { wakeWorkflow: launchWorkflowWakeFromWait },
              );
            } else {
              cancelProvisionalWaitTx(t, waitId, scope, slowParams.stepKey, Date.now(), {
                deleteWaitInflight: slowParams.deleteInflightOnCancel,
              });
            }
            cancelWorkflowActiveJobIfIdle(t);
            void t.alarmJobs.rearm().catch(() => {});
            return;
          }

          const elapsedMs = Date.now() - startedAt;
          let outcome: WaitOutcome;
          if (isTransportTimeoutError(err)) {
            const timeoutErr = buildToolTimeoutError({
              tool: slowParams.toolName,
              callId,
              stepKey: slowParams.stepKey,
              elapsedMs,
            });
            outcome = {
              kind: "error",
              code: "tool_timeout",
              message: timeoutErr.message,
              properties: buildToolTimeoutProperties({
                tool: slowParams.toolName,
                callId,
                stepKey: slowParams.stepKey,
                elapsedMs,
              }),
            };
          } else {
            const mapped = errorToCodemodeOutcome(err);
            outcome = {
              kind: "error",
              code: mapped.code,
              message: mapped.message,
              properties: mapped.properties,
            };
          }
          await resolveWorkflowWait(t, waitId, outcome, { wakeWorkflow: launchWorkflowWakeFromWait });
          cancelWorkflowActiveJobIfIdle(t);
        }
      })();

      t.ctx.waitUntil(heldWork);
      return fgPromise;
    };

    const reattachExistingWait = (
      stepKey: string,
      waitId: string,
      callId?: number,
    ): ResolvedWaitResult | null => {
      const settled = stepCache.readSettledWaitStep(stepKey);
      if (settled !== null) {
        return settledWaitStepToResult(settled);
      }

      const existingRow = getSchemaCaps(t).hasWaitsTable ? readWorkflowWait(t, waitId) : null;
      if (existingRow && existingRow.workflow_id === workflowId && existingRow.step_key === stepKey) {
        if (existingRow.status === "waiting") {
          const effectiveCallId = callId ?? existingRow.call_id ?? null;
          if (existingRow.call_id === null && callId !== undefined) {
            t.ctx.storage.sql.exec(
              `UPDATE workflow_waits SET call_id = ?2 WHERE wait_id = ?1 AND call_id IS NULL`,
              existingRow.wait_id,
              callId,
            );
          }
          const prompt = parseJsonRecordLocal(existingRow.prompt_json);
          const waitMeta = parseJsonRecordLocal(existingRow.meta_json) as WorkflowWaitMeta | undefined;
          const reattachSpec: ParkedWaitSpec = {
            waitId: existingRow.wait_id,
            stepKey,
            callId: effectiveCallId,
            kind: existingRow.kind,
            ...(existingRow.tool_name ? { toolName: existingRow.tool_name } : {}),
            actor: existingRow.actor,
            keyId: existingRow.key_id,
            ...(prompt ? { prompt } : {}),
            ...(waitMeta ? { meta: waitMeta } : {}),
            nextPollAt: existingRow.next_poll_at,
            expiresAt: existingRow.expires_at,
            emitInputRequiredOutbox: false,
          };
          attempt.pendingParks.set(reattachSpec.waitId, reattachSpec);
          throw new WorkflowCallParkedSignal(reattachSpec.waitId);
        }
        if (existingRow.status === "cancelled") {
          throw apiError("workflow_stopped", "Workflow wait was cancelled");
        }
        if (existingRow.status === "expired") {
          const expiredOutcome =
            existingRow.kind === "timer"
              ? buildTimerResolvedOutcome(existingRow)
              : buildExpiredWaitOutcome(existingRow);
          if (expiredOutcome.kind === "value") {
            return { kind: "committed", result: expiredOutcome.value };
          }
          return unwrapSettledOutcome(expiredOutcome, existingRow.wait_id);
        }
      }
      return null;
    };

    return executeAgentWorkflow(
      workflowId,
      scope,
      code,
      {
        getCachedStep: (s, k) => stepCache.get(s, k),
        putCachedStep: (s, k, v) => {
          if (!isEpochCurrent()) {
            throw new Error("workflow_stale_epoch");
          }
          stepCache.put(s, k, v);
        },
        deleteCachedStep: (s, k) => {
          if (!isEpochCurrent()) return;
          stepCache.del(s, k);
        },
        isEpochCurrent,
        recordStepDelivery,
        readSettledWaitStep: (stepKey) => stepCache.readSettledWaitStep(stepKey),
        onParkBarrierReady: (waitIds) => {
          const waits = waitIds
            .map((id) => attempt.pendingParks.get(id))
            .filter((w): w is ParkedWaitSpec => w !== undefined);
          if (waits.length === 0) {
            return { parked: false, alreadyResolvedWaitIds: [] };
          }
          let res: ReturnType<typeof parkWorkflowTx>;
          try {
            res = parkWorkflowTx(t, attempt, waits);
          } catch (err) {
            const cancelTargets = extractMcpCancelTargetsFromSpecs(waits);
            cancelWorkflowWaitsByIdsTx(
              t,
              waits.map((w) => w.waitId),
              scope,
              waits.map((w) => w.stepKey),
            );
            if (cancelTargets.length > 0 && !t.destroying) {
              t.ctx.waitUntil(cancelMcpTasksBestEffort(t, cancelTargets).catch(() => {}));
            }
            for (const w of waits) {
              attempt.pendingParks.delete(w.waitId);
            }
            throw err;
          }
          if (res.parked) {
            attempt.parkAbortController.abort(new Error("Workflow parked"));
            void t.alarmJobs.rearm().catch(() => {});
            if (res.queuedOutbox) {
              t.ctx.waitUntil(armDeliveryAlarmAndDrain(t).catch(() => {}));
            }
          } else if (res.alreadyResolvedWaitIds.length > 0) {
            for (const id of res.alreadyResolvedWaitIds) {
              attempt.pendingParks.delete(id);
            }
          }
          return {
            parked: res.parked,
            alreadyResolvedWaitIds: res.alreadyResolvedWaitIds,
          };
        },
        onMapPoolDrained: (callIds) => {
          if (!allowInteractivePark || autoParkThresholdMs === null || childParkThresholdMs === null || !hasWaitsTable) {
            return;
          }
          const { dueWaitIds } = shortenChildWaitSlowAtTx(t, workflowId, callIds, autoParkThresholdMs);
          void t.alarmJobs.rearm().catch(() => {});
          if (dueWaitIds.length > 0) {
            void processDueWorkflowCallTimers(t).catch(() => {});
          }
        },
        runAgentStep: async (prompt, opts, meta) => {
          if (insideActiveRun) {
            throw new ApiError(
              409,
              "workflow_reentrant_agent",
              "wf.agent() cannot be called from inside an active run on the same agent (would deadlock waiting for the current run). Run the workflow via POST /v2/agents/:id/workflows or delegate to a child agent instead.",
            );
          }
          const outputSchema =
            opts?.outputSchema && typeof opts.outputSchema === "object" && !Array.isArray(opts.outputSchema)
              ? (opts.outputSchema as Record<string, unknown>)
              : null;
          if (meta?.existingWaitId) {
            const reattached = reattachExistingWait(meta.stepKey, meta.existingWaitId, meta.callId);
            if (reattached?.kind === "committed") {
              return reattached.result;
            }
          }
          return ctrl.runAgentStep(prompt, opts, meta, async ({ spendLimitUsd }) => {
            const idempotencyKey = meta ? `wfstep:${meta.idempotencyKey.slice(0, 32)}` : undefined;
            if (meta?.resumeTool?.source === "child_signal" && meta.resumeTool.childSignal?.state.kind === "expired") {
              const runId = meta.resumeTool.childSignal.signalKey;
              if (runId) await t.cancelRun(runId).catch(() => {});
              throw apiError("swarm_timeout", "Agent step exceeded maximum wait duration");
            }
            if (allowInteractivePark && childParkThresholdMs !== null && meta && hasWaitsTable) {
              const startedRec = await t.enqueueOrRunPi(
                {
                  prompt,
                  wait: false,
                  ...(spendLimitUsd !== undefined ? { spendLimitUsd } : {}),
                  ...(idempotencyKey ? { idempotencyKey } : {}),
                  outputSchema,
                },
                { origin: "workflow" },
              );
              if (isParentWaitSettled(startedRec.status)) {
                return startedRec;
              }
              const waited = await awaitWorkflowChildWait({
                source: "wf_agent",
                stepKey: meta.stepKey,
                callId: meta.callId ?? null,
                toolName: "wf.agent",
                signals: [{ signal: ChildRunSettled.name, key: startedRec.id }],
                runId: startedRec.id,
                expiresAt: Date.now() + 6 * 3_600_000,
                thresholdMs: childParkThresholdMs,
                onRegistered: async () => {
                  const cur = materializeRunRecord(t, startedRec.id);
                  return isParentWaitSettled(cur.status) ? (cur as unknown as Record<string, unknown>) : null;
                },
                onCancel: () => t.cancelRun(startedRec.id).catch(() => {}),
              });
              if (waited.state.kind === "expired") {
                await t.cancelRun(startedRec.id).catch(() => {});
                throw apiError("swarm_timeout", "Agent step exceeded maximum wait duration");
              }
              return materializeRunRecord(t, startedRec.id);
            }
            return t.enqueueOrRunPi(
              {
                prompt,
                wait: true,
                ...(spendLimitUsd !== undefined ? { spendLimitUsd } : {}),
                ...(idempotencyKey ? { idempotencyKey } : {}),
                outputSchema,
              },
              { origin: "workflow" },
            );
          });
        },
        runBashStep: (cmd, opts, meta) => {
          const retryOnResume = opts?.retryOnResume === true;
          return runClassBSlowCall({
            toolName: "bash",
            callKind: "bash",
            stepKey: meta?.stepKey ?? `bash:${meta?.idempotencyKey ?? ""}`,
            effectiveCallId: meta?.callId,
            ceilingMs: slowCallCeilingMs({ toolName: "bash", args: opts }) ?? 70_000,
            ownerIdempotent: retryOnResume,
            existingWaitId: meta?.existingWaitId,
            deleteInflightOnCancel: retryOnResume,
            runner: async (callSignal) => ({
              value: await engine.executeBashStep(cmd, opts, callSignal),
              stagedWrites: [],
            }),
          });
        },
        runCommitStep: (msg, meta) =>
          runClassBSlowCall({
            toolName: "commit",
            callKind: "commit",
            stepKey: meta?.stepKey ?? `commit:${meta?.idempotencyKey ?? ""}`,
            effectiveCallId: meta?.callId,
            ceilingMs: WF_COMMIT_CEILING_MS,
            ownerIdempotent: true,
            existingWaitId: meta?.existingWaitId,
            deleteInflightOnCancel: true,
            runner: async () => ({
              value: await engine.executeCommitStep(msg),
              stagedWrites: [],
            }),
          }),
        ...(allowInteractivePark
          ? {
              runSleepStep: async (requestedMs, maxMs, _signal, meta) => {
                const stepKey = meta.stepKey;
                if (meta.existingWaitId) {
                  const reattached = reattachExistingWait(stepKey, meta.existingWaitId, meta.callId);
                  if (reattached?.kind === "committed") {
                    return reattached.result;
                  }
                }
                const ms = Math.min(maxMs, Math.max(0, requestedMs));
                const startedAt = Date.now();
                const expiresAt = startedAt + ms;
                const waitId = `tmr_${randomId("t", 8)}`;
                const spec: ParkedWaitSpec = {
                  waitId,
                  stepKey,
                  callId: meta.callId ?? null,
                  kind: "timer",
                  actor: ctrl.actor,
                  keyId: ctrl.runnerAuth?.keyId ?? ctrl.runnerAuth?.oauthGrantId ?? null,
                  prompt: {
                    durationMs: ms,
                    ...(requestedMs > ms ? { requestedMs } : {}),
                  },
                  meta: {
                    source: "timer",
                    startedAt,
                    durationMs: ms,
                    ...(requestedMs > ms ? { requestedMs } : {}),
                  },
                  expiresAt,
                  emitInputRequiredOutbox: false,
                };
                attempt.pendingParks.set(spec.waitId, spec);
                throw new WorkflowCallParkedSignal(spec.waitId);
              },
            }
          : {}),
        runToolStep: async (name, args, signal, meta, resumeTool, opts) => {
          const stepKey = meta?.stepKey ?? `tool:${name}:${meta?.idempotencyKey ?? ""}`;
          let currentResume = resumeTool;
          let currentExistingWaitId = meta?.existingWaitId;
          const effectiveCallId = meta?.callId;
          let currentAmbiguousMcpCreate = Boolean(
            meta?.ambiguousMcpCreate || (!currentExistingWaitId && meta?.inflightKind === "mcp_task_create"),
          );

          if (meta?.inflightKind === "tool" && !currentExistingWaitId && !currentResume) {
            throw Object.assign(
              apiError(
                "workflow_step_interrupted",
                `wf.tool step '${name}' was in flight when the agent restarted and may have mutated external state`,
              ),
              { outcomeKnown: false, stepKey, tool: name },
            );
          }

          if (currentAmbiguousMcpCreate && !currentExistingWaitId && !currentResume && getSchemaCaps(t).hasWaitsTable) {
            const orphanRow = readWaitingRowByStep(t, scope, stepKey);
            if (orphanRow && orphanRow.workflow_id === workflowId) {
              currentExistingWaitId = orphanRow.wait_id;
              currentAmbiguousMcpCreate = false;
            }
          }

          if (currentExistingWaitId && !currentResume) {
            const reattached = reattachExistingWait(stepKey, currentExistingWaitId, effectiveCallId);
            if (reattached) {
              if (reattached.kind === "committed") return reattached.result;
              currentResume = reattached.envelope;
              currentExistingWaitId = undefined;
            }
          }

          const liveCfg = t.readConfigOrNull() ?? cfg;
          const effectiveMutating = isOwnerMutatingTool(name, liveCfg) || opts?.mutating === true;
          let mutatingInflightWritten = false;

          const interactiveOpts: WorkflowToolInteractiveOptions = {
            workflowId,
            allowInteractivePark,
            effectiveMutating,
            reserveMcpTaskSlot: () => reserveMcpTaskSlot(t, countPendingMcpTaskParks),
            ambiguousMcpCreate: currentAmbiguousMcpCreate,
            beginMcpTaskCreate: () => {
              if (!isEpochCurrent()) return;
              stepCache.put(scope, stepKey, {
                [WF_INFLIGHT_ENVELOPE_KEY]: true,
                kind: "mcp_task_create",
                startedAt: Date.now(),
                workflowId,
              } satisfies WorkflowInflightEnvelope);
            },
            clearMcpTaskCreate: () => {
              if (!isEpochCurrent()) return;
              const cur = stepCache.get(scope, stepKey);
              if (isWorkflowInflightEnvelope(cur) && cur.kind === "mcp_task_create" && !cur.waitId) {
                stepCache.del(scope, stepKey);
              }
            },
            failMcpTaskCreate: (err) => {
              if (!isEpochCurrent()) return undefined;
              const cur = stepCache.get(scope, stepKey);
              if (!isWorkflowInflightEnvelope(cur) || cur.kind !== "mcp_task_create" || cur.waitId) {
                return undefined;
              }
              const callId = requireNumericStepCallId(effectiveCallId, "failMcpTaskCreate");
              const mapped = errorToCodemodeOutcome(err);
              const errEnvelope: WorkflowErrorEnvelope = {
                [WF_ERROR_ENVELOPE_KEY]: true,
                code: mapped.code,
                message: mapped.message,
                properties: mapped.properties,
              };
              const rec = recordStepDelivery({
                scope,
                stepKey,
                callId,
                value: errEnvelope,
                isControl: false,
              });
              return wrapCommittedStepResult(null, {
                deliverySeq: rec.deliverySeq,
                deliveredAt: rec.deliveredAt,
                outcome: mapped.outcome,
                errorCode: mapped.code,
              });
            },
            persistMcpTaskWait: (req) => {
              if (signal?.aborted || ctrl.signal.aborted) {
                return { persisted: false, queuedOutbox: false };
              }
              const spec: ParkedWaitSpec = {
                waitId: req.waitId,
                stepKey,
                callId: effectiveCallId ?? null,
                kind: req.kind,
                toolName: req.toolName,
                actor: ctrl.actor,
                keyId: ctrl.runnerAuth?.keyId ?? ctrl.runnerAuth?.oauthGrantId ?? null,
                prompt: req.prompt,
                meta: req.meta,
                nextPollAt: req.nextPollAt ?? null,
                expiresAt: req.expiresAt,
                emitInputRequiredOutbox: req.emitInputRequiredOutbox ?? true,
                ...(currentResume ? { priorWaitId: currentResume.waitId } : {}),
              };
              const persistedRes = persistMcpTaskWaitTx(t, attempt, spec);
              if (persistedRes.persisted) void t.alarmJobs.rearm().catch(() => {});
              if (persistedRes.queuedOutbox) {
                t.ctx.waitUntil(armDeliveryAlarmAndDrain(t).catch(() => {}));
              }
              return persistedRes;
            },
            ...(currentResume?.source === "approval" ? { approvedBypass: true } : {}),
            ...(currentResume?.source === "signed_mcp" && currentResume.mcpCheckpoint && currentResume.signal
              ? {
                  mcpResume: {
                    checkpoint: currentResume.mcpCheckpoint,
                    signal: currentResume.signal,
                  },
                }
              : {}),
            ...(effectiveMutating
              ? {
                  beforeMutatingToolExec: () => {
                    markMutatingToolInflightTx(
                      t,
                      attempt,
                      scope,
                      stepKey,
                      currentResume?.waitId,
                      effectiveCallId,
                    );
                    mutatingInflightWritten = true;
                  },
                }
              : {}),
            ...(allowInteractivePark
              ? {
                  asyncWebhook: {
                    prePost: async ({ waitId, toolName, expiresAt }) => {
                      const pre = prePostAsyncWebhookTx(t, attempt, {
                        waitId,
                        stepKey,
                        callId: effectiveCallId ?? null,
                        toolName,
                        expiresAt,
                        ...(currentResume ? { priorWaitId: currentResume.waitId } : {}),
                      });
                      if (pre.action === "proceed") {
                        await t.alarmJobs.rearm().catch(() => {});
                        return { action: "proceed" };
                      }
                      if (pre.action === "settled") return pre;
                      return {
                        action: "reattach",
                        waitId: pre.row.wait_id,
                        expiresAt: pre.row.expires_at,
                        meta: { source: "webhook_callback" },
                      };
                    },
                    settleInline: ({ waitId, value }) => {
                      const callId = requireNumericStepCallId(effectiveCallId, "asyncWebhook.settleInline");
                      const settled = settleAsyncWebhookInlineTx(
                        t,
                        attempt,
                        waitId,
                        stepKey,
                        callId,
                        value,
                        recordStepDelivery,
                      );
                      if (!settled.raced) {
                        void t.alarmJobs.rearm().catch(() => {});
                      }
                      return settled;
                    },
                    abortPrePost: (waitId) => {
                      abortPrePostAsyncWebhookTx(t, attempt, waitId, stepKey);
                    },
                  },
                  wsTool: {
                    preDispatch: ({ waitId, toolName, args: toolArgs, expiresAt }) => {
                      const socketId = findSocketIdForTool(t, toolName);
                      const pre = preDispatchWsToolTx(t, attempt, {
                        waitId,
                        stepKey,
                        callId: effectiveCallId ?? null,
                        toolName,
                        socketId,
                        expiresAt,
                        args: toolArgs,
                        ...(currentResume ? { priorWaitId: currentResume.waitId } : {}),
                      });
                      if (pre.action === "proceed") return { action: "proceed", socketId };
                      if (pre.action === "settled") return pre;
                      return {
                        action: "reattach",
                        waitId: pre.row.wait_id,
                        expiresAt: pre.row.expires_at,
                        meta: parseWaitMeta(pre.row.meta_json) as WorkflowToolParkPayload["meta"] | undefined,
                      };
                    },
                    abortPreDispatch: (waitId) => {
                      abortPreDispatchWsToolTx(t, attempt, waitId, stepKey);
                    },
                  },
                }
              : {}),
            childSignal: {
              awaitSignal: (req) => {
                const remainingMs = req.until - Date.now();
                const useChildThreshold =
                  allowInteractivePark &&
                  childParkThresholdMs !== null &&
                  remainingMs > childParkThresholdMs
                    ? childParkThresholdMs
                    : null;
                return awaitWorkflowChildWait({
                  source: "child_signal",
                  stepKey,
                  callId: effectiveCallId ?? null,
                  toolName: req.toolName,
                  signals: req.signals,
                  expiresAt: req.until,
                  thresholdMs: useChildThreshold,
                  checkpoint: req.checkpoint,
                  memos: req.memos,
                });
              },
              ...(currentResume?.source === "child_signal" && currentResume.childSignal
                ? { resume: currentResume.childSignal }
                : {}),
            },
          };

          let toolReturned = false;
          try {
            const policy = await engine.workflowToolPolicy(name, insideActiveRun, ctrl.signal);
            // A stop during cold MCP discovery predates the slow call's abort listener.
            ctrl.signal.throwIfAborted();
            signal?.throwIfAborted();
            const ceilingMs = slowCallCeilingMs({
              toolName: name,
              extensionName: policy.extensionName ??
                (liveCfg.mcpServers?.some(s => name.startsWith(`${s.name}__`)) ? "camelrun-mcp" : undefined),
              mcpTimeoutMs: policy.mcpTimeoutMs,
              customTool: liveCfg.tools?.find(ct => ct.name === name),
              args,
            });
            const ownerIdempotent = !effectiveMutating && isOwnerIdempotentTool(name, liveCfg);
            if (ceilingMs !== null && (!currentResume || currentResume.source === "approval")) {
              const slowRes = await runClassBSlowCall({
                toolName: name,
                callKind: "tool",
                stepKey,
                effectiveCallId,
                ceilingMs,
                ownerIdempotent,
                deleteInflightOnCancel: !effectiveMutating,
                runner: (callSignal) =>
                  runWithWorkflowLocalSqlTx(() =>
                    engine.executeRegisteredTool(
                      name,
                      args,
                      meta ? `wftool_${meta.idempotencyKey.slice(0, 24)}` : randomId("wftool", 6),
                      insideActiveRun,
                      callSignal,
                      interactiveOpts,
                    ),
                  ),
              });
              toolReturned = true;
              return slowRes;
            }
            const { value: res, stagedWrites } = await runWithWorkflowLocalSqlTx(() =>
              engine.executeRegisteredTool(
                name,
                args,
                meta ? `wftool_${meta.idempotencyKey.slice(0, 24)}` : randomId("wftool", 6),
                insideActiveRun,
                signal,
                interactiveOpts,
              ),
            );
            toolReturned = true;
            if (isCommittedStepResult(res)) {
              if (stagedWrites.length > 0) {
                if (res.deliverySeq === undefined && typeof effectiveCallId === "number") {
                  const rec = commitToolStepAtomicallyTx(
                    t,
                    attempt,
                    scope,
                    stepKey,
                    effectiveCallId,
                    res.value,
                    stagedWrites,
                    recordStepDelivery,
                  );
                  return wrapCommittedStepResult(res.value, rec);
                }
                assertNoPostDeliveryStagedWrites(stepKey, stagedWrites);
              }
              return res;
            }
            if (typeof effectiveCallId === "number") {
              const rec = commitToolStepAtomicallyTx(
                t,
                attempt,
                scope,
                stepKey,
                effectiveCallId,
                res,
                stagedWrites,
                recordStepDelivery,
              );
              return wrapCommittedStepResult(res, rec);
            }
            return res;
          } catch (err) {
            if (!toolReturned && !isWorkflowToolParkRequest(err)) {
              if (mutatingInflightWritten && isEpochCurrent() && !signal?.aborted) {
                clearMutatingToolInflightTx(t, attempt, scope, stepKey);
              } else if (currentResume && meta && isEpochCurrent() && !(err instanceof WorkflowCallParkedSignal)) {
                if (isWorkflowResumeToolEnvelope(stepCache.get(scope, meta.stepKey))) {
                  stepCache.del(scope, meta.stepKey);
                }
              }
            }
            if (!isWorkflowToolParkRequest(err)) {
              throw err;
            }
            const req = err.request;
            if (!allowInteractivePark) {
              req.releaseSlot?.();
              const cancelTargets = req.kind === "mcp_task" && req.meta.mcpTask
                ? extractMcpCancelTargetsFromSpecs([{
                    waitId: req.waitId,
                    stepKey,
                    callId: null,
                    kind: req.kind,
                    meta: req.meta,
                    expiresAt: req.expiresAt,
                    emitInputRequiredOutbox: false,
                  }])
                : [];
              if (cancelTargets.length > 0 && !t.destroying) {
                t.ctx.waitUntil(cancelMcpTasksBestEffort(t, cancelTargets).catch(() => {}));
              }
              throw new ApiError(409, "tool_requires_input", err.message);
            }
            if (req.source === "webhook_callback" || req.source === "ws_tool" || req.source === "mcp_task") {
              // Fast-callback race guard: if an external answer settled `step_cache` before we register
              // `pendingParks`, return it immediately without parking.
              const settled = stepCache.readSettledWaitStep(stepKey);
              if (settled && !(currentResume && settled.kind === "resume_tool")) {
                req.releaseSlot?.();
                const resolved = settledWaitStepToResult(settled);
                if (resolved.kind === "committed") return resolved.result;
              }
            }
            const spec: ParkedWaitSpec = {
              waitId: req.waitId,
              stepKey,
              callId: effectiveCallId ?? null,
              kind: req.kind,
              toolName: req.toolName,
              actor: ctrl.actor,
              keyId: ctrl.runnerAuth?.keyId ?? ctrl.runnerAuth?.oauthGrantId ?? null,
              prompt: req.prompt,
              meta: req.meta,
              nextPollAt: req.nextPollAt ?? null,
              expiresAt: req.expiresAt,
              emitInputRequiredOutbox: req.emitInputRequiredOutbox ?? true,
              ...(currentResume ? { priorWaitId: currentResume.waitId } : {}),
            };
            if (
              signal?.aborted ||
              attempt.parkAbortController.signal.aborted ||
              !isEpochCurrent()
            ) {
              req.releaseSlot?.();
              const terminalRow =
                !signal?.aborted && !t.destroying && spec.kind === "mcp_task"
                  ? t.ctx.storage.sql
                      .exec<{ status: string }>(`SELECT status FROM workflow_runs WHERE id = ?1 LIMIT 1`, workflowId)
                      .toArray()[0]
                  : undefined;
              const shouldCancelMcpTask =
                spec.kind === "mcp_task" &&
                !t.destroying &&
                (Boolean(signal?.aborted) ||
                  terminalRow?.status === "stopped" ||
                  terminalRow?.status === "completed" ||
                  terminalRow?.status === "failed");
              if (shouldCancelMcpTask) {
                cancelWorkflowWaitsByIdsTx(t, [spec.waitId], scope, [stepKey]);
                const cancelTargets = extractMcpCancelTargetsFromSpecs([spec]);
                if (cancelTargets.length > 0) {
                  t.ctx.waitUntil(cancelMcpTasksBestEffort(t, cancelTargets).catch(() => {}));
                }
              }
              throw new WorkflowCallParkedSignal(spec.waitId);
            }
            attempt.pendingParks.set(spec.waitId, spec);
            req.releaseSlot?.();
            throw new WorkflowCallParkedSignal(spec.waitId);
          }
        },
        ...ctrl.callbacks,
      },
      {
        env: t.env,
        input: ctrl.input,
        preludeHash,
        instanceName: resumeCount > 0 ? `${cfg.id}:wf:${workflowId}:r${resumeCount}` : `${cfg.id}:wf:${workflowId}`,
        maxWallMs,
        reportedMaxWallMs: reportedMaxWallMs ?? ctrl.maxWallMs,
        signal: ctrl.signal,
        parkSignal: attempt.parkAbortController.signal,
        startedAt: params.startedAtVirtual ?? startedAt,
        seed: params.seed,
        expectedFingerprint: params.sandboxFingerprint ?? null,
        onFingerprint: (fingerprint) => {
          if (!t.destroying) {
            t.ctx.storage.sql.exec(
              `UPDATE workflow_runs SET sandbox_fingerprint = ?2 WHERE id = ?1 AND sandbox_fingerprint IS NULL`,
              workflowId,
              fingerprint,
            );
          }
        },
        onFingerprintMismatch: (expected, actual) => {
          emitResumeIncompatible(t, workflowId, "fingerprint_mismatch", `${expected} -> ${actual}`);
        },
        journal: stepCache.loadJournal(),
        onDeliveryHandle: (handle) => {
          attempt.deliveryHandle = handle;
        },
      },
    ).then(settle, fail);
  });
}
