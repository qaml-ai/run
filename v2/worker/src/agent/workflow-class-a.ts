/**
 * PR 1d Class A workflow parking and durability helpers:
 * - Atomic local SQLite builtin transaction (`B-L4`) staging AgentDO SQL writes with `step_cache`
 * - Owner-declared mutating `wf.tool` crash guard (Decision 8)
 * - Pre-POST `202` async webhook wait persistence, reattachment, and `/v2/tool-callbacks/:callId` delivery
 * - Connected WebSocket `client_tool` pre-dispatch, `tool_result` delivery, and socket-close failure
 */
import { AsyncLocalStorage } from "node:async_hooks";
import type { JsonValue } from "@earendil-works/chord/json";
import type { Agent } from "./context.ts";
import { apiError } from "../lib/error-codes.ts";
import { inTransaction } from "../lib/workflow-notify.ts";
import { boundedToolAnswer } from "../pi/custom-tool-parks.ts";
import {
  isCommittedStepResult,
  isWorkflowInflightEnvelope,
  isWorkflowResumeToolEnvelope,
  WF_COMMITTED_STEP_KEY,
  WF_INFLIGHT_ENVELOPE_KEY,
  wrapCommittedStepResult,
  wrapWorkflowStepValue,
  type WorkflowCommittedStepResult,
  type WorkflowInflightEnvelope,
} from "../workflows.ts";
import {
  buildExpiredWaitOutcome,
  expireWorkflowWait,
  isAttemptEpochCurrent,
  parseWaitMeta,
  readWaitingRowByStep,
  readWorkflowWait,
  resolveWorkflowWait,
  scheduleWorkflowWaitExpiryAlarmSync,
  stepCacheRawToOutcome,
  type LiveWorkflowAttempt,
  type PutStepDeliveryParams,
  type WaitOutcome,
  type WorkflowWaitMeta,
  type WorkflowWaitRow,
  type WorkflowWakeLauncher,
} from "./workflow-waits.ts";

export type StagedLocalSqlWrite = (sql: SqlStorage) => void;
export type RecordStepDeliveryFn = (params: PutStepDeliveryParams) => {
  deliverySeq: number;
  deliveredAt: number;
};

const workflowLocalTxWrites = new AsyncLocalStorage<StagedLocalSqlWrite[]>();
const epochColumnCache = new WeakMap<SqlStorage, boolean>();

function hasAttemptEpochColumn(sql: SqlStorage): boolean {
  const cached = epochColumnCache.get(sql);
  if (cached !== undefined) return cached;
  const has = sql
    .exec<{ name: string }>(`PRAGMA table_info(workflow_runs)`)
    .toArray()
    .some((c) => c.name === "attempt_epoch");
  if (has) epochColumnCache.set(sql, true);
  return has;
}

function assertCurrentEpochTx(t: Agent, attempt: LiveWorkflowAttempt): void {
  if (!isAttemptEpochCurrent(t, attempt)) {
    throw new Error("workflow_stale_epoch");
  }
  if (!hasAttemptEpochColumn(t.ctx.storage.sql)) return;
  const wfRow = t.ctx.storage.sql
    .exec<{ status: string; attempt_epoch: number | null }>(
      `SELECT status, attempt_epoch FROM workflow_runs WHERE id = ?1 LIMIT 1`,
      attempt.workflowId,
    )
    .toArray()[0];
  if (wfRow && (wfRow.status !== "running" || Number(wfRow.attempt_epoch ?? 1) !== attempt.epoch)) {
    throw new Error("workflow_stale_epoch");
  }
}

/** Stage a local AgentDO SQLite write to commit atomically with the current workflow step (`B-L4`). */
export function stageWorkflowLocalSqlWrite(fn: StagedLocalSqlWrite): boolean {
  const store = workflowLocalTxWrites.getStore();
  if (!store) return false;
  store.push(fn);
  return true;
}

/** Run `fn` capturing any local AgentDO SQLite writes staged by builtins for atomic `step_cache` commit. */
export async function runWithWorkflowLocalSqlTx<T>(
  fn: () => Promise<T>,
): Promise<{ value: T; stagedWrites: StagedLocalSqlWrite[] }> {
  const stagedWrites: StagedLocalSqlWrite[] = [];
  const value = await workflowLocalTxWrites.run(stagedWrites, fn);
  return { value, stagedWrites };
}

export {
  isCommittedStepResult,
  WF_COMMITTED_STEP_KEY,
  wrapCommittedStepResult,
  type WorkflowCommittedStepResult,
};

/**
 * Commit staged local builtin SQLite mutations and the `step_cache` result inside ONE SQLite
 * transaction (`B-L4`) via `recordStepDelivery` (`putWithDelivery`), updating `BoundedStepCache`
 * only after the transaction commits.
 */
export function commitToolStepAtomicallyTx(
  t: Agent,
  attempt: LiveWorkflowAttempt,
  scope: string,
  stepKey: string,
  callId: number,
  value: unknown,
  stagedWrites: readonly StagedLocalSqlWrite[],
  recordStepDelivery?: RecordStepDeliveryFn,
): { deliverySeq: number; deliveredAt: number } {
  const record =
    recordStepDelivery ??
    ((params: PutStepDeliveryParams) => {
      if (!attempt.stepCache) {
        throw new Error("commitToolStepAtomicallyTx requires stepCache or recordStepDelivery");
      }
      return attempt.stepCache.putWithDelivery(params);
    });
  return record({
    scope,
    stepKey,
    callId,
    value: wrapWorkflowStepValue(value),
    isControl: false,
    beforeCommitTx: (sql) => {
      assertCurrentEpochTx(t, attempt);
      for (const write of stagedWrites) {
        write(sql);
      }
    },
  });
}

/**
 * Mark a mutating `wf.tool` call in flight in `step_cache` before dispatching it, failing closed
 * with `workflow_step_interrupted` if an earlier crash left an un-waited in-flight sentinel (Decision 8).
 */
export function markMutatingToolInflightTx(
  t: Agent,
  attempt: LiveWorkflowAttempt,
  scope: string,
  stepKey: string,
  priorWaitId?: string,
  callId?: number,
): void {
  const now = Date.now();
  const inflightJson = JSON.stringify({
    [WF_INFLIGHT_ENVELOPE_KEY]: true,
    kind: "tool",
    workflowId: attempt.workflowId,
    startedAt: now,
  } satisfies WorkflowInflightEnvelope);

  inTransaction(t, () => {
    assertCurrentEpochTx(t, attempt);
    const existingRaw = t.ctx.storage.sql
      .exec<{ result_json: string }>(
        `SELECT result_json FROM step_cache WHERE scope = ?1 AND step_key = ?2 LIMIT 1`,
        scope,
        stepKey,
      )
      .toArray()[0]?.result_json;
    if (existingRaw !== undefined) {
      const parsed = JSON.parse(existingRaw) as unknown;
      if (isWorkflowInflightEnvelope(parsed) && !parsed.waitId) {
        throw Object.assign(
          apiError(
            "workflow_step_interrupted",
            `wf.tool step '${stepKey}' was in flight when the agent restarted and may have mutated external state`,
          ),
          { outcomeKnown: false, stepKey },
        );
      }
      if (priorWaitId && !(isWorkflowResumeToolEnvelope(parsed) && parsed.waitId === priorWaitId)) {
        throw Object.assign(
          apiError(
            "workflow_step_interrupted",
            `wf.tool step '${stepKey}' cannot re-mark in-flight over settled state`,
          ),
          { outcomeKnown: false, stepKey },
        );
      }
    }
    if (priorWaitId) {
      t.ctx.storage.sql.exec(
        `INSERT INTO step_cache (scope, step_key, result_json, created_at, call_id, delivery_seq, delivered_at)
           VALUES (?1, ?2, ?3, ?4, ?5, NULL, NULL)
           ON CONFLICT(scope, step_key) DO UPDATE SET
             result_json = excluded.result_json,
             created_at = excluded.created_at,
             call_id = excluded.call_id,
             delivery_seq = NULL,
             delivered_at = NULL
           WHERE json_extract(step_cache.result_json, '$.__camelrun_wf_resume_tool_v1__') = 1
             AND json_extract(step_cache.result_json, '$.waitId') = ?6`,
        scope,
        stepKey,
        inflightJson,
        now,
        callId ?? null,
        priorWaitId,
      );
    } else {
      t.ctx.storage.sql.exec(
        `INSERT INTO step_cache (scope, step_key, result_json, created_at, call_id, delivery_seq, delivered_at)
           VALUES (?1, ?2, ?3, ?4, ?5, NULL, NULL)
           ON CONFLICT(scope, step_key) DO NOTHING`,
        scope,
        stepKey,
        inflightJson,
        now,
        callId ?? null,
      );
    }
  });
  attempt.stepCache?.noteExternalWrite(stepKey, inflightJson);
}

/**
 * Clear an un-waited mutating `wf.tool` in-flight sentinel after an in-process error so caught errors
 * remain catchable and retryable, leaving crashes/aborts failed closed.
 */
export function clearMutatingToolInflightTx(
  t: Agent,
  attempt: LiveWorkflowAttempt,
  scope: string,
  stepKey: string,
): void {
  if (!isAttemptEpochCurrent(t, attempt)) return;
  let cleared = false;
  inTransaction(t, () => {
    if (!isAttemptEpochCurrent(t, attempt)) return;
    const res = t.ctx.storage.sql.exec(
      `DELETE FROM step_cache
        WHERE scope = ?1
          AND step_key = ?2
          AND json_extract(result_json, '$.__camelrun_wf_inflight_v1__') = 1
          AND json_extract(result_json, '$.kind') = 'tool'
          AND json_extract(result_json, '$.waitId') IS NULL`,
      scope,
      stepKey,
    );
    cleared = res.rowsWritten > 0;
  });
  if (cleared) {
    attempt.stepCache?.noteExternalDelete?.(stepKey);
  }
}

export type PrePersistWaitResult =
  | { action: "settled"; outcome: WaitOutcome; deliverySeq: number | null; deliveredAt: number | null }
  | { action: "reattach"; row: WorkflowWaitRow }
  | { action: "proceed" };

function prePersistClassAWaitTx(
  t: Agent,
  attempt: LiveWorkflowAttempt,
  params: {
    waitId: string;
    stepKey: string;
    callId?: number | null;
    kind: "webhook_callback" | "client_tool";
    inflightKind: "webhook_callback" | "ws_tool";
    toolName: string;
    expiresAt: number;
    prompt: Record<string, unknown>;
    meta: WorkflowWaitMeta;
    priorWaitId?: string;
  },
): PrePersistWaitResult {
  const now = Date.now();
  let inflightToCache: string | null = null;
  const effectiveCallId = typeof params.callId === "number" ? params.callId : null;

  const outcome = inTransaction(t, (): PrePersistWaitResult => {
    assertCurrentEpochTx(t, attempt);

    const backfillCallId = (row: WorkflowWaitRow): WorkflowWaitRow => {
      if (row.call_id === null && effectiveCallId !== null) {
        t.ctx.storage.sql.exec(
          `UPDATE workflow_waits SET call_id = ?2 WHERE wait_id = ?1 AND call_id IS NULL`,
          row.wait_id,
          effectiveCallId,
        );
        return { ...row, call_id: effectiveCallId };
      }
      return row;
    };

    const cachedRow = t.ctx.storage.sql
      .exec<{ result_json: string; delivery_seq: number | null; delivered_at: number | null }>(
        `SELECT result_json, delivery_seq, delivered_at FROM step_cache WHERE scope = ?1 AND step_key = ?2 LIMIT 1`,
        attempt.scope,
        params.stepKey,
      )
      .toArray()[0];
    if (cachedRow !== undefined) {
      const parsed = JSON.parse(cachedRow.result_json) as unknown;
      const isExpectedResume =
        Boolean(params.priorWaitId) &&
        isWorkflowResumeToolEnvelope(parsed) &&
        parsed.waitId === params.priorWaitId;
      if (!isExpectedResume) {
        const settled = stepCacheRawToOutcome(cachedRow.result_json);
        if (settled) {
          return {
            action: "settled",
            outcome: settled,
            deliverySeq: typeof cachedRow.delivery_seq === "number" ? cachedRow.delivery_seq : null,
            deliveredAt: typeof cachedRow.delivered_at === "number" ? cachedRow.delivered_at : null,
          };
        }
        if (isWorkflowInflightEnvelope(parsed) && typeof parsed.waitId === "string" && parsed.waitId) {
          const existing = readWorkflowWait(t, parsed.waitId);
          if (existing) {
            if (existing.status === "waiting") {
              return { action: "reattach", row: backfillCallId(existing) };
            }
            if (existing.status === "cancelled") {
              return {
                action: "settled",
                outcome: { kind: "cancelled", message: "Workflow wait was cancelled" },
                deliverySeq: null,
                deliveredAt: null,
              };
            }
            if (existing.status === "expired") {
              return {
                action: "settled",
                outcome: buildExpiredWaitOutcome(existing),
                deliverySeq: null,
                deliveredAt: null,
              };
            }
          }
        }
      }
    }

    const existingWaiting = readWaitingRowByStep(t, attempt.scope, params.stepKey);
    if (existingWaiting) {
      return { action: "reattach", row: backfillCallId(existingWaiting) };
    }

    t.ctx.storage.sql.exec(
      `INSERT INTO workflow_waits (
         wait_id, workflow_id, scope, step_key, call_id, kind, tool_name, status, is_slow,
         prompt_json, meta_json, created_at, expires_at
       ) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, 'waiting', 0, ?8, ?9, ?10, ?11)`,
      params.waitId,
      attempt.workflowId,
      attempt.scope,
      params.stepKey,
      effectiveCallId,
      params.kind,
      params.toolName,
      JSON.stringify(params.prompt),
      JSON.stringify(params.meta),
      now,
      params.expiresAt,
    );

    const inflightJson = JSON.stringify({
      [WF_INFLIGHT_ENVELOPE_KEY]: true,
      kind: params.inflightKind,
      waitId: params.waitId,
      workflowId: attempt.workflowId,
      startedAt: now,
    } satisfies WorkflowInflightEnvelope);
    inflightToCache = inflightJson;

    if (params.priorWaitId) {
      t.ctx.storage.sql.exec(
        `INSERT INTO step_cache (scope, step_key, result_json, created_at, call_id, delivery_seq, delivered_at)
           VALUES (?1, ?2, ?3, ?4, ?5, NULL, NULL)
           ON CONFLICT(scope, step_key) DO UPDATE SET
             result_json = excluded.result_json,
             created_at = excluded.created_at,
             call_id = excluded.call_id,
             delivery_seq = NULL,
             delivered_at = NULL
           WHERE (json_extract(step_cache.result_json, '$.__camelrun_wf_resume_tool_v1__') = 1
                  AND json_extract(step_cache.result_json, '$.waitId') = ?6)
              OR (json_extract(step_cache.result_json, '$.__camelrun_wf_inflight_v1__') = 1
                  AND json_extract(step_cache.result_json, '$.waitId') IS NULL)`,
        attempt.scope,
        params.stepKey,
        inflightJson,
        now,
        effectiveCallId,
        params.priorWaitId,
      );
    } else {
      t.ctx.storage.sql.exec(
        `INSERT INTO step_cache (scope, step_key, result_json, created_at, call_id, delivery_seq, delivered_at)
           VALUES (?1, ?2, ?3, ?4, ?5, NULL, NULL)
           ON CONFLICT(scope, step_key) DO UPDATE SET
             result_json = excluded.result_json,
             created_at = excluded.created_at,
             call_id = excluded.call_id,
             delivery_seq = NULL,
             delivered_at = NULL
           WHERE json_extract(step_cache.result_json, '$.__camelrun_wf_inflight_v1__') = 1
             AND json_extract(step_cache.result_json, '$.waitId') IS NULL`,
        attempt.scope,
        params.stepKey,
        inflightJson,
        now,
        effectiveCallId,
      );
    }

    scheduleWorkflowWaitExpiryAlarmSync(t);
    return { action: "proceed" };
  });

  if (outcome.action === "proceed" && inflightToCache !== null) {
    attempt.stepCache?.noteExternalWrite(params.stepKey, inflightToCache);
  }
  return outcome;
}

function abortPrePersistClassAWaitTx(
  t: Agent,
  attempt: LiveWorkflowAttempt,
  waitId: string,
  stepKey: string,
): void {
  if (!isAttemptEpochCurrent(t, attempt)) return;
  let cleared = false;
  inTransaction(t, () => {
    if (!isAttemptEpochCurrent(t, attempt)) return;
    const upd = t.ctx.storage.sql.exec(
      `UPDATE workflow_waits
          SET status = 'cancelled', resolved_at = ?2
        WHERE wait_id = ?1 AND status = 'waiting'`,
      waitId,
      Date.now(),
    );
    if (upd.rowsWritten > 0) {
      const del = t.ctx.storage.sql.exec(
        `DELETE FROM step_cache
          WHERE scope = ?1
            AND step_key = ?2
            AND json_extract(result_json, '$.__camelrun_wf_inflight_v1__') = 1
            AND json_extract(result_json, '$.waitId') = ?3`,
        attempt.scope,
        stepKey,
        waitId,
      );
      cleared = del.rowsWritten > 0;
      scheduleWorkflowWaitExpiryAlarmSync(t);
    }
  });
  if (cleared) {
    attempt.stepCache?.noteExternalDelete?.(stepKey);
  }
}

/**
 * Persist a `webhook_callback` wait + inflight `step_cache` sentinel BEFORE sending an async webhook POST
 * so a DO restart or fast callback reattaches cleanly without a duplicate POST.
 */
export function prePostAsyncWebhookTx(
  t: Agent,
  attempt: LiveWorkflowAttempt,
  params: {
    waitId: string;
    stepKey: string;
    callId?: number | null;
    toolName: string;
    expiresAt: number;
    priorWaitId?: string;
  },
): PrePersistWaitResult {
  return prePersistClassAWaitTx(t, attempt, {
    ...params,
    kind: "webhook_callback",
    inflightKind: "webhook_callback",
    prompt: { webhook: true, tool: params.toolName },
    meta: { source: "webhook_callback" },
  });
}

/**
 * Settle an async webhook tool that replied synchronously with `2xx` instead of `202 Accepted`
 * via `recordStepDelivery` (`putWithDelivery`). Checks inside the transaction whether a callback
 * raced and settled first; if so, skips allocating a sequence and returns the raced outcome.
 */
export function settleAsyncWebhookInlineTx(
  t: Agent,
  attempt: LiveWorkflowAttempt,
  waitId: string,
  stepKey: string,
  callId: number,
  value: unknown,
  recordStepDelivery?: RecordStepDeliveryFn,
):
  | { raced: true; outcome: WaitOutcome; deliverySeq: number | null; deliveredAt: number | null }
  | { raced: false; value: unknown; deliverySeq: number; deliveredAt: number } {
  const record =
    recordStepDelivery ??
    ((params: PutStepDeliveryParams) => {
      if (!attempt.stepCache) {
        throw new Error("settleAsyncWebhookInlineTx requires stepCache or recordStepDelivery");
      }
      return attempt.stepCache.putWithDelivery(params);
    });

  let raced = false;
  let racedOutcome: WaitOutcome | null = null;
  let racedSeq: number | null = null;
  let racedAt: number | null = null;

  const rec = record({
    scope: attempt.scope,
    stepKey,
    callId,
    value: wrapWorkflowStepValue(value),
    isControl: false,
    beforeCommitTx: (sql, now) => {
      assertCurrentEpochTx(t, attempt);
      const upd = sql.exec(
        `UPDATE workflow_waits
            SET status = 'resolved', resolved_at = ?2
          WHERE wait_id = ?1 AND status = 'waiting'`,
        waitId,
        now,
      );
      if (upd.rowsWritten === 0) {
        raced = true;
        const row = sql
          .exec<{ result_json: string; delivery_seq: number | null; delivered_at: number | null }>(
            `SELECT result_json, delivery_seq, delivered_at
               FROM step_cache
              WHERE scope = ?1 AND step_key = ?2
              LIMIT 1`,
            attempt.scope,
            stepKey,
          )
          .toArray()[0];
        if (row) {
          racedOutcome = stepCacheRawToOutcome(row.result_json);
          racedSeq = typeof row.delivery_seq === "number" ? row.delivery_seq : null;
          racedAt = typeof row.delivered_at === "number" ? row.delivered_at : null;
        }
        return false;
      }
    },
    afterCommitTx: () => {
      scheduleWorkflowWaitExpiryAlarmSync(t);
    },
  });

  if (raced) {
    return {
      raced: true,
      outcome: racedOutcome ?? { kind: "value", value },
      deliverySeq: racedSeq,
      deliveredAt: racedAt,
    };
  }
  return {
    raced: false,
    value,
    deliverySeq: rec.deliverySeq,
    deliveredAt: rec.deliveredAt,
  };
}

/** Cancel a pre-POST `webhook_callback` wait after an immediate network error or non-2xx HTTP status. */
export function abortPrePostAsyncWebhookTx(
  t: Agent,
  attempt: LiveWorkflowAttempt,
  waitId: string,
  stepKey: string,
): void {
  abortPrePersistClassAWaitTx(t, attempt, waitId, stepKey);
}

/** Persist a `client_tool` (WebSocket) wait + inflight sentinel BEFORE dispatching over WebSocket. */
export function preDispatchWsToolTx(
  t: Agent,
  attempt: LiveWorkflowAttempt,
  params: {
    waitId: string;
    stepKey: string;
    callId?: number | null;
    toolName: string;
    socketId?: string | null;
    expiresAt: number;
    args: Record<string, unknown>;
    priorWaitId?: string;
  },
): PrePersistWaitResult {
  return prePersistClassAWaitTx(t, attempt, {
    waitId: params.waitId,
    stepKey: params.stepKey,
    callId: params.callId,
    kind: "client_tool",
    inflightKind: "ws_tool",
    toolName: params.toolName,
    expiresAt: params.expiresAt,
    prompt: { clientTool: true, wsTool: true, tool: params.toolName, args: params.args },
    meta: {
      source: "ws_tool",
      tool: params.toolName,
      ...(params.socketId ? { socket: params.socketId } : {}),
    },
    ...(params.priorWaitId ? { priorWaitId: params.priorWaitId } : {}),
  });
}

/** Cancel a pre-dispatch WebSocket wait if sending the WebSocket frame threw immediately. */
export function abortPreDispatchWsToolTx(
  t: Agent,
  attempt: LiveWorkflowAttempt,
  waitId: string,
  stepKey: string,
): void {
  abortPrePersistClassAWaitTx(t, attempt, waitId, stepKey);
}

function hasWorkflowWaitsTable(t: Agent): boolean {
  return (
    t.ctx.storage.sql
      .exec(`SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'workflow_waits' LIMIT 1`)
      .toArray().length > 0
  );
}

async function resolveExternalWaitAnswer(
  t: Agent,
  row: WorkflowWaitRow,
  answer: { ok: boolean; result?: JsonValue; error?: string; at: number },
  wakeWorkflow: WorkflowWakeLauncher,
  errorCode = "workflow_failed",
  errorProperties?: Record<string, unknown>,
): Promise<"delivered" | "duplicate" | "closed"> {
  if (row.status === "resolved") return "duplicate";
  if (row.status !== "waiting") return "closed";
  const now = Date.now();
  if (row.expires_at <= now) {
    await expireWorkflowWait(t, row.wait_id, wakeWorkflow);
    return "closed";
  }
  const outcome: WaitOutcome = answer.ok
    ? { kind: "value", value: answer.result ?? null }
    : {
        kind: "error",
        code: errorCode,
        message: answer.error ?? "The tool reported a failure",
        ...(errorProperties ? { properties: errorProperties } : {}),
      };
  const res = await resolveWorkflowWait(t, row.wait_id, outcome, {
    answerJson: JSON.stringify(answer),
    wakeWorkflow,
  });
  return res.status;
}

/**
 * Deliver `/v2/tool-callbacks/:callId` to a workflow `webhook_callback` wait when no `parked_waits`
 * row exists. Returns `null` when `callId` does not belong to a workflow webhook wait.
 */
export async function deliverWorkflowWebhookCallback(
  t: Agent,
  msg: {
    tenantId: string;
    runId: string;
    callId: string;
    ok: boolean;
    result?: JsonValue;
    error?: string;
  },
  wakeWorkflow: WorkflowWakeLauncher,
): Promise<"delivered" | "duplicate" | "closed" | "not_found" | "rejected" | null> {
  const cfg = t.readConfigOrNull();
  if (!cfg || t.destroying) return "not_found";
  if (!hasWorkflowWaitsTable(t)) return null;

  const row = readWorkflowWait(t, msg.callId);
  if (!row || row.kind !== "webhook_callback") return null;
  if (msg.tenantId !== cfg.tenantId || row.workflow_id !== msg.runId) return "rejected";

  const answer = boundedToolAnswer(
    msg.ok ? { result: msg.result } : { error: msg.error ?? "The tool reported a failure" },
    Date.now(),
  );
  return resolveExternalWaitAnswer(t, row, answer, wakeWorkflow);
}

/**
 * Deliver a WebSocket `tool_result` frame to a parked workflow `ws_tool` wait when no `parked_waits`
 * row matched `callId`. Returns `true` if a workflow wait handled the callId.
 */
export async function deliverWorkflowWsToolResult(
  t: Agent,
  ws: WebSocket,
  callId: string,
  answer: { ok: boolean; result?: JsonValue; error?: string; at: number },
  wakeWorkflow: WorkflowWakeLauncher,
): Promise<boolean> {
  if (!hasWorkflowWaitsTable(t)) return false;

  const row = readWorkflowWait(t, callId);
  if (!row || row.kind !== "client_tool" || row.status !== "waiting") return false;
  const meta = parseWaitMeta(row.meta_json);
  if (meta?.source !== "ws_tool") return false;

  let sender: { tools?: string[]; id?: string } | null = null;
  try {
    sender = ws.deserializeAttachment() as { tools?: string[]; id?: string } | null;
  } catch {
    sender = null;
  }
  const targetTool = meta.tool ?? row.tool_name ?? undefined;
  const allowed =
    (meta.socket && sender?.id === meta.socket) || (targetTool && sender?.tools?.includes(targetTool));
  if (!allowed) {
    console.warn({ message: "WebSocket workflow tool result from unauthorized socket", callId });
    return true;
  }
  await resolveExternalWaitAnswer(t, row, answer, wakeWorkflow);
  return true;
}

/** Fail any open workflow `ws_tool` waits sent to `socketId` when that WebSocket closes or errors. */
export async function failWorkflowWsToolsOfSocket(
  t: Agent,
  socketId: string,
  reason: string,
  wakeWorkflow: WorkflowWakeLauncher,
): Promise<void> {
  if (!t.sqlReady || t.destroying) return;
  if (!hasWorkflowWaitsTable(t)) return;
  const rows = t.ctx.storage.sql
    .exec<WorkflowWaitRow>(
      `SELECT * FROM workflow_waits WHERE kind = 'client_tool' AND status = 'waiting'`,
    )
    .toArray();
  const matching = rows.filter((row) => {
    const meta = parseWaitMeta(row.meta_json);
    return meta?.source === "ws_tool" && meta.socket === socketId;
  });
  for (const row of matching) {
    const answer = boundedToolAnswer({ error: reason }, Date.now());
    await resolveExternalWaitAnswer(t, row, answer, wakeWorkflow, "tool_timeout", {
      outcomeKnown: false,
    }).catch((err) => {
      console.warn({
        message: "Workflow WebSocket tool failure delivery failed",
        waitId: row.wait_id,
        error: err instanceof Error ? err.message : String(err),
      });
    });
  }
}
