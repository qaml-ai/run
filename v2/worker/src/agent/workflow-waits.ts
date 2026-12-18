/**
 * Workflow wait persistence, park/resolve/expiry transactions, B-H2 epoch-fenced live delivery,
 * and bounded step-cache preload (`workflow_waits` + `step_cache`).
 */
import type { CodemodeOutcome } from "@earendil-works/pi-codemode/portable";
import type { Agent } from "./context.ts";
import { approvalPerson } from "../lib/approval.ts";
import { nextBoundary } from "../lib/alarm-jobs.ts";
import { ChildRunSettled, DelegateSlotAvailable } from "../pi/park-signals.ts";
import {
  buildToolTimeoutError,
  buildToolTimeoutProperties,
  isInteractiveWaitKind,
  WF_MAX_CONCURRENT_MCP_TASKS,
  WF_MAX_PARKS,
  WF_MAX_PARKED_PER_AGENT,
  WF_PRELOAD_INLINE_MAX_BYTES,
  WF_PRELOAD_TOTAL_MAX_BYTES,
  type WorkflowWaitKind,
} from "../lib/codemode-park-policy.ts";
import { apiError } from "../lib/error-codes.ts";
import { inTransaction, queueWorkflowInputRequiredOutbox } from "../lib/workflow-notify.ts";
import { MAX_PARKED_RESULT_BYTES } from "../pi/custom-tool-parks.ts";
import { ApiError } from "../types.ts";
import {
  answerMcpTaskInputWait,
  cancelMcpTasksBestEffort,
  extractMcpCancelTargetsFromRows,
  scheduleMcpTaskPollAlarmSync,
  toMcpTaskSummary,
  type McpTaskCancelTarget,
  type WorkflowMcpTaskMeta,
  type WorkflowMcpTaskSummary,
} from "./workflow-mcp-tasks.ts";
import {
  isWorkflowCtrlEnvelope,
  isWorkflowErrorEnvelope,
  isWorkflowInflightEnvelope,
  isWorkflowResumeToolEnvelope,
  isWorkflowStepEnvelope,
  WF_CTRL_KEY_PREFIX,
  WF_ERROR_ENVELOPE_KEY,
  WF_INFLIGHT_ENVELOPE_KEY,
  WF_RESUME_TOOL_ENVELOPE_KEY,
  wrapWorkflowStepValue,
  type WorkflowDeliveryHandle,
  type WorkflowErrorEnvelope,
  type WorkflowInflightEnvelope,
  type WorkflowJournalEntry,
  type WorkflowPhaseInfo,
  type WorkflowRecord,
  type WorkflowResumeToolEnvelope,
  type WorkflowSettledWaitStep,
  type WorkflowWaitSummary,
} from "../workflows.ts";

/**
 * Durable recovery alarm job for active workflows. Matches `PI_ACTIVE_INTERVAL_MS` (30 s) so one aligned
 * interval alarm covers both active runs and active workflows, writes its row once on start (zero writes per
 * tick while running), and wakes a fresh isolate automatically after a deploy, eviction, or crash.
 */
export const WORKFLOW_ACTIVE_JOB = "camelrun:workflow_active";
export const WORKFLOW_ACTIVE_FN = "camelrun_workflow_active";
export const WORKFLOW_ACTIVE_INTERVAL_MS = 30_000;

export const WORKFLOW_WAIT_EXPIRY_JOB = "camelrun:workflow_wait_expiry";
export const WORKFLOW_WAIT_EXPIRY_FN = "camelrun_workflow_wait_expiry";

export const WF_CALL_TIMER_JOB = "workflow:call_timer";
export const WF_CALL_TIMER_FN = "workflow_call_timer";

export interface HeldWorkflowCall {
  readonly waitId: string;
  readonly workflowId: string;
  readonly scope: string;
  readonly stepKey: string;
  readonly callId: number;
  readonly toolName: string;
  readonly startedAt: number;
  readonly ceilingMs: number;
  readonly idempotent: boolean;
  readonly abortController: AbortController;
  readonly onPromotedSlow?: () => void;
}

export interface LiveChildWaiter {
  readonly waitId: string;
  readonly workflowId: string;
  readonly scope: string;
  readonly stepKey: string;
  readonly callId: number | null;
  readonly startedAt: number;
  readonly signals: ReadonlyArray<{ signal: string; key: string }>;
  readonly resolve: (ev: {
    signalName: string;
    signalKey: string;
    state: { kind: "value"; value: unknown } | { kind: "expired" };
  }) => void;
  readonly park: (waitId: string) => void;
  readonly abort: (err: unknown) => void;
}

const utf8Encoder = new TextEncoder();

export {
  isWorkflowErrorEnvelope,
  isWorkflowInflightEnvelope,
  isWorkflowResumeToolEnvelope,
  WF_ERROR_ENVELOPE_KEY,
  WF_INFLIGHT_ENVELOPE_KEY,
  WF_RESUME_TOOL_ENVELOPE_KEY,
  type WorkflowErrorEnvelope,
  type WorkflowInflightEnvelope,
  type WorkflowResumeToolEnvelope,
};

export interface WorkflowWaitMeta {
  source:
    | "ask_human"
    | "approval"
    | "signed_mcp"
    | "client_tool"
    | "ws_tool"
    | "webhook_callback"
    | "timer"
    | "mcp_task"
    | "slow_call"
    | "child_signal"
    | "wf_run"
    | "wf_agent";
  mcpCheckpoint?: Record<string, unknown>;
  mcpInput?: Record<string, unknown>;
  mcpTask?: WorkflowMcpTaskMeta;
  socket?: string;
  tool?: string;
  startedAt?: number;
  durationMs?: number;
  requestedMs?: number;
  ceilingMs?: number;
  idempotent?: boolean;
  callKind?: "tool" | "bash" | "commit";
  stepKey?: string;
  callId?: number | null;
  slotId?: string;
  childAgentId?: string;
  childAgentKey?: string;
  runId?: string;
  ephemeral?: boolean;
  signals?: Array<{ signal: string; key: string }>;
  checkpoint?: unknown;
  memos?: Record<string, unknown>;
}

export type WorkflowWaitRow = {
  wait_id: string;
  workflow_id: string;
  scope: string;
  step_key: string;
  call_id: number | null;
  kind: WorkflowWaitKind;
  tool_name: string | null;
  status: "waiting" | "resolved" | "expired" | "cancelled";
  is_slow: number;
  actor: string | null;
  key_id: string | null;
  prompt_json: string | null;
  meta_json: string | null;
  answer_json: string | null;
  created_at: number;
  slow_at: number | null;
  next_poll_at: number | null;
  expires_at: number;
  resolved_at: number | null;
};

export interface WorkflowWaitRecord {
  waitId: string;
  workflowId: string;
  kind: WorkflowWaitKind;
  stepKey: string;
  toolName?: string;
  status: "waiting" | "resolved" | "expired" | "cancelled";
  actor?: string;
  prompt?: Record<string, unknown>;
  mcpTask?: WorkflowMcpTaskSummary;
  createdAt: number;
  expiresAt: number;
  resolvedAt?: number | null;
}

export interface WorkflowWaitAnswerBody {
  approved?: boolean;
  answer?: unknown;
  wait?: boolean;
  actor?: string;
  message?: string;
}

export interface WorkflowWaitResponse {
  ok: true;
  status: "delivered" | "duplicate";
  waitId: string;
  inputId: string;
  workflowId: string;
  workflow: WorkflowRecord;
}

export interface ParkedWaitSpec {
  waitId: string;
  stepKey: string;
  callId: number | null;
  kind: WorkflowWaitKind;
  toolName?: string;
  actor?: string | null;
  keyId?: string | null;
  prompt?: Record<string, unknown>;
  meta?: WorkflowWaitMeta;
  slowAt?: number | null;
  isSlow?: boolean;
  expiresAt: number;
  nextPollAt?: number | null;
  emitInputRequiredOutbox: boolean;
  priorWaitId?: string;
}

export type WaitOutcome =
  | { kind: "value"; value: unknown }
  | { kind: "error"; code: string; message: string; properties?: Record<string, unknown> }
  | {
      kind: "resume_tool";
      resume: Omit<WorkflowResumeToolEnvelope, typeof WF_RESUME_TOOL_ENVELOPE_KEY | "waitId">;
    }
  | { kind: "parked" }
  | { kind: "cancelled"; message: string };

export interface PutStepDeliveryParams {
  scope: string;
  stepKey: string;
  callId: number;
  value: unknown;
  isControl: boolean;
  preserveResultJson?: boolean;
  /**
   * Optional hook run inside the SAME SQLite transaction right before allocating `delivery_seq`
   * and writing `step_cache` (e.g. `assertCurrentEpochTx`, B-L4 staged writes, or CAS check).
   * Return `false` to skip allocating `delivery_seq` and writing `step_cache` cleanly.
   */
  beforeCommitTx?: (sql: SqlStorage, now: number) => boolean | void;
  /** Optional hook run inside the SAME SQLite transaction right after writing `step_cache`. */
  afterCommitTx?: (sql: SqlStorage, now: number) => void;
}

export interface BoundedStepCache {
  get(s: string, k: string): unknown | undefined;
  put(s: string, k: string, v: unknown): void;
  putWithDelivery(params: PutStepDeliveryParams): { deliverySeq: number; deliveredAt: number };
  loadJournal(): WorkflowJournalEntry[];
  readSettledWaitStep(stepKey: string): WorkflowSettledWaitStep | null;
  del(s: string, k: string): void;
  noteExternalWrite(k: string, rawJson: string): void;
  noteExternalDelete?(k: string): void;
  preloadedInlineCount(): number;
  knownKeyCount(): number;
}

export function allocateWorkflowDeliverySeqTx(t: Agent, scope: string): number {
  const row = t.ctx.storage.sql
    .exec<{ next_seq?: number | null }>(
      `SELECT COALESCE(MAX(delivery_seq), 0) + 1 AS next_seq FROM step_cache WHERE scope = ?1`,
      scope,
    )
    .one();
  return Number(row?.next_seq ?? 1);
}

/**
 * Reset a scope's per-run delivery journal before starting a fresh execution on an existing
 * `idempotencyKey` scope, preserving cached durable step values for cross-run reuse while
 * removing within-run `__ctrl:*` envelopes and clearing `call_id`/`delivery_seq`.
 */
export function resetScopeDeliveryJournal(t: Agent, scope: string): void {
  t.ctx.storage.sql.exec(
    `DELETE FROM step_cache WHERE scope = ?1 AND step_key LIKE '${WF_CTRL_KEY_PREFIX}%'`,
    scope,
  );
  t.ctx.storage.sql.exec(
    `UPDATE step_cache
        SET call_id = NULL,
            delivery_seq = NULL,
            delivered_at = NULL
      WHERE scope = ?1 AND (call_id IS NOT NULL OR delivery_seq IS NOT NULL OR delivered_at IS NOT NULL)`,
    scope,
  );
}

export function cleanupControlStepCache(t: Agent, scope: string): void {
  t.ctx.storage.sql.exec(
    `DELETE FROM step_cache WHERE scope = ?1 AND step_key LIKE '${WF_CTRL_KEY_PREFIX}%'`,
    scope,
  );
}

export function parseJournalOutcome(rawJson: string): { outcome: CodemodeOutcome; errorCode?: string } {
  const parsed = JSON.parse(rawJson) as unknown;
  // Check step wrapper first so user/tool answers holding reserved keys replay verbatim.
  if (isWorkflowStepEnvelope(parsed)) {
    return { outcome: { ok: true, value: parsed.stepSave === true ? { saved: true } : parsed.value } };
  }
  if (isWorkflowCtrlEnvelope(parsed)) {
    return { outcome: { ok: true, value: parsed.value } };
  }
  if (isWorkflowErrorEnvelope(parsed)) {
    return {
      outcome: {
        ok: false,
        message: parsed.message,
        properties: { ...(parsed.properties ?? {}), code: parsed.code },
      },
      errorCode: parsed.code,
    };
  }
  return { outcome: { ok: true, value: parsed } };
}

function waitOutcomeToCodemodeOutcome(
  outcome: WaitOutcome,
): { outcome: CodemodeOutcome; errorCode?: string } {
  if (outcome.kind === "error") {
    return {
      outcome: {
        ok: false,
        message: outcome.message,
        properties: { ...(outcome.properties ?? {}), code: outcome.code },
      },
      errorCode: outcome.code,
    };
  }
  return {
    outcome: { ok: true, value: outcome.kind === "value" ? outcome.value : null },
  };
}

/**
 * Preload keys and small (`<= 16 KiB`) JSON cells up to a `4 MiB` total budget so replays avoid
 * `N` SQLite reads on small steps while never OOMing the 128 MiB DO on 1 MB results (Finding 10).
 */
export function createBoundedStepCache(t: Agent, scope: string): BoundedStepCache {
  const knownKeys = new Set<string>();
  const inlineValues = new Map<string, string>();
  let preloadedBytes = 0;

  const rows = t.ctx.storage.sql
    .exec<{ step_key: string; len: number; inline_json: string | null }>(
      `SELECT step_key,
              LENGTH(CAST(result_json AS BLOB)) AS len,
              CASE WHEN LENGTH(CAST(result_json AS BLOB)) <= ?2 THEN result_json ELSE NULL END AS inline_json
         FROM step_cache
        WHERE scope = ?1 AND step_key NOT LIKE '${WF_CTRL_KEY_PREFIX}%'
        ORDER BY rowid ASC`,
      scope,
      WF_PRELOAD_INLINE_MAX_BYTES,
    )
    .toArray();

  for (const row of rows) {
    knownKeys.add(row.step_key);
    if (
      row.inline_json !== null &&
      row.len <= WF_PRELOAD_INLINE_MAX_BYTES &&
      preloadedBytes + row.len <= WF_PRELOAD_TOTAL_MAX_BYTES
    ) {
      inlineValues.set(row.step_key, row.inline_json);
      preloadedBytes += row.len;
    }
  }

  const updateMemory = (k: string, raw: string) => {
    knownKeys.add(k);
    const old = inlineValues.get(k);
    if (old !== undefined) {
      preloadedBytes -= utf8Encoder.encode(old).byteLength;
      inlineValues.delete(k);
    }
    const bytes = utf8Encoder.encode(raw).byteLength;
    if (bytes <= WF_PRELOAD_INLINE_MAX_BYTES && preloadedBytes + bytes <= WF_PRELOAD_TOTAL_MAX_BYTES) {
      inlineValues.set(k, raw);
      preloadedBytes += bytes;
    }
  };

  const deleteMemory = (k: string) => {
    knownKeys.delete(k);
    const old = inlineValues.get(k);
    if (old !== undefined) {
      preloadedBytes -= utf8Encoder.encode(old).byteLength;
      inlineValues.delete(k);
    }
  };

  return {
    get(s, k) {
      if (s === scope) {
        if (!knownKeys.has(k)) return undefined;
        const inline = inlineValues.get(k);
        if (inline !== undefined) return JSON.parse(inline) as unknown;
      }
      const found = t.ctx.storage.sql
        .exec<{ result_json: string }>(
          `SELECT result_json FROM step_cache WHERE scope = ?1 AND step_key = ?2 LIMIT 1`,
          s,
          k,
        )
        .toArray()[0];
      if (!found) return undefined;
      return JSON.parse(found.result_json) as unknown;
    },
    put(s, k, v) {
      const raw = JSON.stringify(v ?? null);
      t.ctx.storage.sql.exec(
        `INSERT INTO step_cache (scope, step_key, result_json, created_at)
           VALUES (?1, ?2, ?3, ?4)
           ON CONFLICT(scope, step_key) DO UPDATE SET
             result_json = excluded.result_json,
             created_at = excluded.created_at`,
        s,
        k,
        raw,
        Date.now(),
      );
      if (s === scope) updateMemory(k, raw);
    },
    putWithDelivery(params) {
      const raw = params.preserveResultJson ? null : JSON.stringify(params.value ?? null);
      const deliveredAt = Date.now();
      let deliverySeq = 0;
      let skipped = false;
      inTransaction(t, () => {
        if (params.beforeCommitTx?.(t.ctx.storage.sql, deliveredAt) === false) {
          skipped = true;
          return;
        }
        deliverySeq = allocateWorkflowDeliverySeqTx(t, params.scope);
        if (params.preserveResultJson) {
          const upd = t.ctx.storage.sql.exec(
            `UPDATE step_cache
                SET call_id = ?3,
                    delivery_seq = ?4,
                    delivered_at = ?5
              WHERE scope = ?1 AND step_key = ?2`,
            params.scope,
            params.stepKey,
            params.callId,
            deliverySeq,
            deliveredAt,
          );
          if (upd.rowsWritten > 0) {
            params.afterCommitTx?.(t.ctx.storage.sql, deliveredAt);
            return;
          }
        }
        const insertRaw = raw ?? JSON.stringify(params.value ?? null);
        t.ctx.storage.sql.exec(
          `INSERT INTO step_cache (scope, step_key, result_json, created_at, call_id, delivery_seq, delivered_at)
             VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7)
             ON CONFLICT(scope, step_key) DO UPDATE SET
               result_json = excluded.result_json,
               created_at = excluded.created_at,
               call_id = excluded.call_id,
               delivery_seq = excluded.delivery_seq,
               delivered_at = excluded.delivered_at`,
          params.scope,
          params.stepKey,
          insertRaw,
          deliveredAt,
          params.callId,
          deliverySeq,
          deliveredAt,
        );
        params.afterCommitTx?.(t.ctx.storage.sql, deliveredAt);
      });
      if (!skipped && params.scope === scope && !params.isControl && raw !== null) {
        updateMemory(params.stepKey, raw);
      }
      return { deliverySeq, deliveredAt };
    },
    loadJournal() {
      type JournalRow = {
        step_key: string;
        call_id: number;
        delivery_seq: number;
        delivered_at: number | null;
        len: number;
        inline_json: string | null;
        is_ctrl: number | null;
        is_step_env: number | null;
        is_step_save: number | null;
        is_err_env: number | null;
        ctrl_op: string | null;
        env_step_key: string | null;
        env_is_ctrl: number | null;
        ctrl_found: number | null;
        err_code: string | null;
      };
      const jRows = t.ctx.storage.sql
        .exec<JournalRow>(
          `SELECT step_key,
                  call_id,
                  delivery_seq,
                  delivered_at,
                  LENGTH(CAST(result_json AS BLOB)) AS len,
                  CASE WHEN LENGTH(CAST(result_json AS BLOB)) <= ?2 THEN result_json ELSE NULL END AS inline_json,
                  json_extract(result_json, '$.__camelrun_wf_ctrl_v1__') AS is_ctrl,
                  json_extract(result_json, '$.__camelrun_wf_step_v1__') AS is_step_env,
                  json_extract(result_json, '$.stepSave') AS is_step_save,
                  json_extract(result_json, '$.__camelrun_wf_error_v1__') AS is_err_env,
                  json_extract(result_json, '$.op') AS ctrl_op,
                  json_extract(result_json, '$.stepKey') AS env_step_key,
                  json_extract(result_json, '$.isControl') AS env_is_ctrl,
                  json_extract(result_json, '$.found') AS ctrl_found,
                  json_extract(result_json, '$.code') AS err_code
             FROM step_cache
            WHERE scope = ?1 AND delivery_seq IS NOT NULL AND call_id IS NOT NULL
            ORDER BY delivery_seq ASC`,
          scope,
          WF_PRELOAD_INLINE_MAX_BYTES,
        )
        .toArray();
      let journalBytes = 0;
      const out: WorkflowJournalEntry[] = [];
      for (const r of jRows) {
        const deliveredAt = typeof r.delivered_at === "number" ? r.delivered_at : Date.now();
        let inlineRaw: string | null = null;
        if (
          r.inline_json !== null &&
          r.len <= WF_PRELOAD_INLINE_MAX_BYTES &&
          journalBytes + r.len <= WF_PRELOAD_TOTAL_MAX_BYTES
        ) {
          inlineRaw = r.inline_json;
          journalBytes += r.len;
        } else if (r.is_ctrl === 1 && r.ctrl_op === "wf:phase_begin") {
          inlineRaw = readStepCacheRaw(t, scope, r.step_key) ?? null;
        }
        if (inlineRaw !== null) {
          const parsed = JSON.parse(inlineRaw) as unknown;
          if (isWorkflowStepEnvelope(parsed)) {
            out.push({
              deliverySeq: r.delivery_seq,
              callId: r.call_id,
              deliveredAt,
              stepKey: r.step_key,
              isControl: false,
              outcome: { ok: true, value: parsed.stepSave === true ? { saved: true } : parsed.value },
            });
            continue;
          }
          if (isWorkflowCtrlEnvelope(parsed)) {
            let ctrlPhase: WorkflowPhaseInfo | undefined;
            if (parsed.op === "wf:phase_begin" && parsed.value && typeof parsed.value === "object") {
              const pv = parsed.value as Record<string, unknown>;
              if (
                typeof pv.phaseId === "string" &&
                typeof pv.startedEventId === "string" &&
                typeof pv.name === "string"
              ) {
                ctrlPhase = {
                  phaseId: pv.phaseId,
                  startedEventId: pv.startedEventId,
                  name: pv.name,
                  ...(typeof pv.phaseScope === "string" ? { phaseScope: pv.phaseScope } : {}),
                };
              }
            }
            out.push({
              deliverySeq: r.delivery_seq,
              callId: r.call_id,
              deliveredAt,
              stepKey: r.step_key,
              isControl: true,
              ctrlOp: parsed.op,
              ...(parsed.stepKey !== undefined ? { ctrlStepKey: parsed.stepKey } : {}),
              ...(parsed.found !== undefined ? { ctrlFound: parsed.found } : {}),
              ...(ctrlPhase ? { ctrlPhase } : {}),
              outcome: { ok: true, value: parsed.value },
            });
            continue;
          }
          if (isWorkflowErrorEnvelope(parsed)) {
            out.push({
              deliverySeq: r.delivery_seq,
              callId: r.call_id,
              deliveredAt,
              stepKey: typeof parsed.stepKey === "string" ? parsed.stepKey : r.step_key,
              isControl:
                typeof parsed.isControl === "boolean"
                  ? parsed.isControl
                  : r.step_key.startsWith(WF_CTRL_KEY_PREFIX),
              errorCode: parsed.code,
              outcome: {
                ok: false,
                message: parsed.message,
                properties: { ...(parsed.properties ?? {}), code: parsed.code },
              },
            });
            continue;
          }
          out.push({
            deliverySeq: r.delivery_seq,
            callId: r.call_id,
            deliveredAt,
            stepKey: r.step_key,
            isControl: false,
            outcome: { ok: true, value: parsed },
          });
          continue;
        }
        const isStepEnv = r.is_step_env === 1;
        const isStepSave = isStepEnv && r.is_step_save === 1;
        const isCtrlEnv = !isStepEnv && r.is_ctrl === 1;
        const isErrEnv = !isStepEnv && !isCtrlEnv && r.is_err_env === 1;
        const entryIsControl = isStepEnv
          ? false
          : isCtrlEnv
            ? true
            : isErrEnv && (r.env_is_ctrl === 1 || r.env_is_ctrl === 0)
              ? r.env_is_ctrl === 1
              : r.step_key.startsWith(WF_CTRL_KEY_PREFIX);
        const entryStepKey = isErrEnv && typeof r.env_step_key === "string" ? r.env_step_key : r.step_key;
        out.push({
          deliverySeq: r.delivery_seq,
          callId: r.call_id,
          deliveredAt,
          stepKey: entryStepKey,
          isControl: entryIsControl,
          ...(isCtrlEnv && typeof r.ctrl_op === "string" ? { ctrlOp: r.ctrl_op } : {}),
          ...(isCtrlEnv && typeof r.env_step_key === "string" ? { ctrlStepKey: r.env_step_key } : {}),
          ...(isCtrlEnv && (r.ctrl_found === 0 || r.ctrl_found === 1) ? { ctrlFound: r.ctrl_found === 1 } : {}),
          ...(isErrEnv && typeof r.err_code === "string" ? { errorCode: r.err_code } : {}),
          ...(isStepSave
            ? { outcome: { ok: true, value: { saved: true } } }
            : {
                loadOutcome: () => {
                  const raw = readStepCacheRaw(t, scope, r.step_key);
                  if (raw === undefined) {
                    throw new Error(`Missing step_cache row for journal entry ${r.step_key}`);
                  }
                  return parseJournalOutcome(raw).outcome;
                },
              }),
        });
      }
      return out;
    },
    readSettledWaitStep(stepKey) {
      const found = t.ctx.storage.sql
        .exec<{ result_json: string; delivery_seq: number | null; delivered_at: number | null }>(
          `SELECT result_json, delivery_seq, delivered_at FROM step_cache WHERE scope = ?1 AND step_key = ?2 LIMIT 1`,
          scope,
          stepKey,
        )
        .toArray()[0];
      if (!found) return null;
      const parsed = JSON.parse(found.result_json) as unknown;
      const seq = typeof found.delivery_seq === "number" ? found.delivery_seq : null;
      const at = typeof found.delivered_at === "number" ? found.delivered_at : null;
      if (isWorkflowStepEnvelope(parsed)) {
        return {
          kind: "outcome",
          outcome: { ok: true, value: parsed.stepSave === true ? { saved: true } : parsed.value },
          deliverySeq: seq,
          deliveredAt: at,
        };
      }
      if (isWorkflowInflightEnvelope(parsed)) return null;
      if (isWorkflowResumeToolEnvelope(parsed)) {
        return { kind: "resume_tool", envelope: parsed };
      }
      const conv = parseJournalOutcome(found.result_json);
      return {
        kind: "outcome",
        outcome: conv.outcome,
        deliverySeq: seq,
        deliveredAt: at,
        ...(conv.errorCode ? { errorCode: conv.errorCode } : {}),
      };
    },
    del(s, k) {
      t.ctx.storage.sql.exec(`DELETE FROM step_cache WHERE scope = ?1 AND step_key = ?2`, s, k);
      if (s === scope) deleteMemory(k);
    },
    noteExternalWrite(k, rawJson) {
      updateMemory(k, rawJson);
    },
    noteExternalDelete(k) {
      deleteMemory(k);
    },
    preloadedInlineCount() {
      return inlineValues.size;
    },
    knownKeyCount() {
      return knownKeys.size;
    },
  };
}

export interface LiveWorkflowAttempt {
  readonly workflowId: string;
  readonly scope: string;
  readonly epoch: number;
  readonly attemptStartedAt: number;
  readonly priorActiveElapsedMs: number;
  readonly parkAbortController: AbortController;
  stepCache: BoundedStepCache | null;
  deliveryHandle?: WorkflowDeliveryHandle;
  readonly pendingParks: Map<string, ParkedWaitSpec>;
  parked: boolean;
  idled: boolean;
  finished: boolean;
  persistCtrlStateTx?: () => void;
  writeParkedRecordTx?: (params: {
    activeElapsedMs: number;
    parkCount: number;
    waiting: WorkflowWaitSummary[];
  }) => void;
  emitParkedEvent?: (waiting: WorkflowWaitSummary[]) => void;
  releaseControllerIfCurrent?: () => void;
}

const liveAttempts = new WeakMap<Agent, Map<string, LiveWorkflowAttempt>>();

function getLiveAttemptMap(t: Agent): Map<string, LiveWorkflowAttempt> {
  let map = liveAttempts.get(t);
  if (!map) {
    map = new Map();
    liveAttempts.set(t, map);
  }
  return map;
}

export function registerLiveAttempt(t: Agent, attempt: LiveWorkflowAttempt): void {
  getLiveAttemptMap(t).set(attempt.workflowId, attempt);
}

export function getLiveAttempt(t: Agent, workflowId: string): LiveWorkflowAttempt | undefined {
  return liveAttempts.get(t)?.get(workflowId);
}

export function countPendingMcpTaskParks(t: Agent): number {
  let count = 0;
  for (const wfId of t.activeWorkflows) {
    const attempt = getLiveAttempt(t, wfId);
    if (!attempt || attempt.parked || attempt.finished) continue;
    for (const spec of attempt.pendingParks.values()) {
      if (spec.kind === "mcp_task" && !readWorkflowWait(t, spec.waitId)) count++;
    }
  }
  return count;
}

export function deleteLiveAttemptIfMatch(t: Agent, attempt: LiveWorkflowAttempt): void {
  const map = liveAttempts.get(t);
  if (map?.get(attempt.workflowId) === attempt) {
    map.delete(attempt.workflowId);
    t.activeWorkflows.delete(attempt.workflowId);
  }
}

export function isAttemptEpochCurrent(t: Agent, attempt: LiveWorkflowAttempt): boolean {
  return (
    getLiveAttempt(t, attempt.workflowId) === attempt &&
    !attempt.parked &&
    !attempt.idled &&
    !attempt.finished
  );
}

export function hasResumableRunningWorkflows(t: Agent): boolean {
  return (
    t.ctx.storage.sql
      .exec(`SELECT 1 FROM workflow_runs WHERE status = 'running' AND code IS NOT NULL LIMIT 1`)
      .toArray().length > 0
  );
}

export function ensureWorkflowActiveJobSync(t: Agent, now: number): void {
  if (t.destroying || !t.sqlReady || t.alarmJobs.get(WORKFLOW_ACTIVE_JOB)) return;
  t.alarmJobs.pushSync({
    id: WORKFLOW_ACTIVE_JOB,
    fn: WORKFLOW_ACTIVE_FN,
    time: nextBoundary(now, WORKFLOW_ACTIVE_INTERVAL_MS),
    intervalMs: WORKFLOW_ACTIVE_INTERVAL_MS,
    retry: "retry",
  });
}

export function hasWaitingSlowCallsTx(t: Agent): boolean {
  if ((t.heldCalls?.size ?? 0) > 0) return true;
  return (
    t.ctx.storage.sql
      .exec(`SELECT 1 FROM workflow_waits WHERE status = 'waiting' AND kind = 'slow_call' LIMIT 1`)
      .toArray().length > 0
  );
}

export function cancelWorkflowActiveJobIfIdle(t: Agent): void {
  if (t.destroying || !t.sqlReady || hasResumableRunningWorkflows(t) || hasWaitingSlowCallsTx(t)) return;
  if (t.alarmJobs.cancelSync(WORKFLOW_ACTIVE_JOB)) {
    t.ctx.waitUntil(
      t.alarmJobs.rearm().catch((err: unknown) => {
        console.error(
          "workflow recovery alarm cancel rearm failed",
          err instanceof Error ? err.message : String(err),
        );
      }),
    );
  }
}

export function scheduleWorkflowCallTimerAlarmSync(t: Agent): void {
  if (t.destroying || !t.sqlReady) return;
  const nextRow = t.ctx.storage.sql
    .exec<{ next_at: number | null }>(
      `SELECT MIN(slow_at) AS next_at
         FROM workflow_waits
        WHERE status = 'waiting' AND is_slow = 0 AND slow_at IS NOT NULL`,
    )
    .toArray()[0];
  const nextAt = nextRow?.next_at;
  if (typeof nextAt !== "number" || !Number.isFinite(nextAt)) {
    t.alarmJobs.cancelSync(WF_CALL_TIMER_JOB);
    return;
  }
  const dueAt = Math.max(Date.now(), nextAt);
  const existing = t.alarmJobs.get(WF_CALL_TIMER_JOB);
  if (existing && existing.time === dueAt) return;
  t.alarmJobs.pushSync({
    id: WF_CALL_TIMER_JOB,
    fn: WF_CALL_TIMER_FN,
    time: dueAt,
    retry: "retry",
  });
}

export function scheduleWorkflowWaitExpiryAlarmSync(t: Agent): void {
  if (t.destroying) return;
  const nextRow = t.ctx.storage.sql
    .exec<{ next_at: number | null }>(
      `SELECT MIN(expires_at) AS next_at FROM workflow_waits WHERE status = 'waiting'`,
    )
    .toArray()[0];
  const nextAt = nextRow?.next_at;
  if (typeof nextAt !== "number" || !Number.isFinite(nextAt)) {
    t.alarmJobs.cancelSync(WORKFLOW_WAIT_EXPIRY_JOB);
    return;
  }
  const dueAt = Math.max(Date.now(), nextAt);
  const existing = t.alarmJobs.get(WORKFLOW_WAIT_EXPIRY_JOB);
  if (existing && existing.time === dueAt) return;
  t.alarmJobs.pushSync({
    id: WORKFLOW_WAIT_EXPIRY_JOB,
    fn: WORKFLOW_WAIT_EXPIRY_FN,
    time: dueAt,
    retry: "retry",
  });
}

function parseJsonObject(raw: string | null | undefined): Record<string, unknown> | undefined {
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

const WAIT_META_SOURCES = new Set<string>([
  "ask_human",
  "approval",
  "signed_mcp",
  "client_tool",
  "ws_tool",
  "webhook_callback",
  "timer",
  "mcp_task",
  "slow_call",
  "child_signal",
  "wf_run",
  "wf_agent",
]);

export function parseWaitMeta(raw: string | null | undefined): WorkflowWaitMeta | undefined {
  const obj = parseJsonObject(raw);
  if (!obj || typeof obj.source !== "string" || !WAIT_META_SOURCES.has(obj.source)) return undefined;
  return obj as unknown as WorkflowWaitMeta;
}

export function readWorkflowWait(t: Agent, waitId: string): WorkflowWaitRow | null {
  return (
    t.ctx.storage.sql
      .exec<WorkflowWaitRow>(`SELECT * FROM workflow_waits WHERE wait_id = ?1 LIMIT 1`, waitId)
      .toArray()[0] ?? null
  );
}

export function readWaitingRowByStep(t: Agent, scope: string, stepKey: string): WorkflowWaitRow | null {
  return (
    t.ctx.storage.sql
      .exec<WorkflowWaitRow>(
        `SELECT * FROM workflow_waits WHERE scope = ?1 AND step_key = ?2 AND status = 'waiting' LIMIT 1`,
        scope,
        stepKey,
      )
      .toArray()[0] ?? null
  );
}

export function readStepCacheRaw(t: Agent, scope: string, stepKey: string): string | undefined {
  return t.ctx.storage.sql
    .exec<{ result_json: string }>(
      `SELECT result_json FROM step_cache WHERE scope = ?1 AND step_key = ?2 LIMIT 1`,
      scope,
      stepKey,
    )
    .toArray()[0]?.result_json;
}

function toWaitSummary(row: WorkflowWaitRow): WorkflowWaitSummary {
  const prompt = parseJsonObject(row.prompt_json);
  const mcpTask = row.kind === "mcp_task" ? toMcpTaskSummary(row) : undefined;
  return {
    waitId: row.wait_id,
    kind: row.kind,
    stepKey: row.step_key,
    ...(row.tool_name ? { toolName: row.tool_name } : {}),
    ...(prompt ? { prompt } : {}),
    ...(mcpTask ? { mcpTask } : {}),
    expiresAt: row.expires_at,
  };
}

function toWaitRecord(row: WorkflowWaitRow): WorkflowWaitRecord {
  const prompt = parseJsonObject(row.prompt_json);
  const mcpTask = row.kind === "mcp_task" ? toMcpTaskSummary(row) : undefined;
  return {
    waitId: row.wait_id,
    workflowId: row.workflow_id,
    kind: row.kind,
    stepKey: row.step_key,
    ...(row.tool_name ? { toolName: row.tool_name } : {}),
    status: row.status,
    ...(row.actor ? { actor: row.actor } : {}),
    ...(prompt ? { prompt } : {}),
    ...(mcpTask ? { mcpTask } : {}),
    createdAt: row.created_at,
    expiresAt: row.expires_at,
    resolvedAt: row.resolved_at,
  };
}

export function listWaitingSummariesTx(t: Agent, workflowId: string): WorkflowWaitSummary[] {
  const rows = t.ctx.storage.sql
    .exec<WorkflowWaitRow>(
      `SELECT * FROM workflow_waits WHERE workflow_id = ?1 AND status = 'waiting' ORDER BY created_at ASC, rowid ASC`,
      workflowId,
    )
    .toArray();
  return rows.map(toWaitSummary);
}

export function hasInteractiveWaitingRowTx(t: Agent, workflowId: string): boolean {
  return (
    t.ctx.storage.sql
      .exec(
        `SELECT 1 FROM workflow_waits
          WHERE workflow_id = ?1
            AND status = 'waiting'
            AND (
              (kind IN ('human', 'approval', 'client_tool')
                AND COALESCE(json_extract(meta_json, '$.source'), '') != 'ws_tool')
              OR (kind = 'mcp_task' AND prompt_json IS NOT NULL)
            )
          LIMIT 1`,
        workflowId,
      )
      .toArray().length > 0
  );
}

export function hasDueWaitingRowTx(t: Agent, workflowId: string, now = Date.now()): boolean {
  return (
    t.ctx.storage.sql
      .exec(
        `SELECT 1 FROM workflow_waits
          WHERE workflow_id = ?1
            AND status = 'waiting'
            AND expires_at <= ?2
          LIMIT 1`,
        workflowId,
        now,
      )
      .toArray().length > 0
  );
}

export function getWorkflowWaits(
  t: Agent,
  opts?: {
    workflowId?: string;
    status?: "waiting" | "resolved" | "expired" | "cancelled";
    kind?: WorkflowWaitKind;
    interactiveOnly?: boolean;
    inputOnly?: boolean;
  },
): WorkflowWaitRecord[] {
  t.ensureSql();
  const status = opts?.status ?? "waiting";
  const clauses: string[] = ["status = ?"];
  const params: SqlStorageValue[] = [status];
  if (opts?.workflowId) {
    clauses.push("workflow_id = ?");
    params.push(opts.workflowId);
  }
  if (opts?.kind) {
    clauses.push("kind = ?");
    params.push(opts.kind);
  }
  const rows = t.ctx.storage.sql
    .exec<WorkflowWaitRow>(
      `SELECT * FROM workflow_waits WHERE ${clauses.join(" AND ")} ORDER BY created_at ASC, rowid ASC`,
      ...params,
    )
    .toArray();
  const filtered =
    opts?.interactiveOnly || opts?.inputOnly
      ? rows.filter(
          (row) =>
            (isInteractiveWaitKind(row.kind) && parseWaitMeta(row.meta_json)?.source !== "ws_tool") ||
            (row.kind === "mcp_task" && row.prompt_json !== null),
        )
      : rows;
  return filtered.map(toWaitRecord);
}

export function listWaitingMcpTasksTx(t: Agent, workflowId?: string): McpTaskCancelTarget[] {
  const rows = workflowId
    ? t.ctx.storage.sql
        .exec<Pick<WorkflowWaitRow, "kind" | "meta_json">>(
          `SELECT kind, meta_json FROM workflow_waits WHERE workflow_id = ?1 AND status = 'waiting' AND kind = 'mcp_task'`,
          workflowId,
        )
        .toArray()
    : t.ctx.storage.sql
        .exec<Pick<WorkflowWaitRow, "kind" | "meta_json">>(
          `SELECT kind, meta_json FROM workflow_waits WHERE status = 'waiting' AND kind = 'mcp_task'`,
        )
        .toArray();
  return extractMcpCancelTargetsFromRows(rows);
}

export function cancelOpenWorkflowWaitsTx(t: Agent, workflowId: string, now = Date.now()): number {
  const res = t.ctx.storage.sql.exec(
    `UPDATE workflow_waits
        SET status = 'cancelled', resolved_at = ?2, next_poll_at = NULL
      WHERE workflow_id = ?1 AND status = 'waiting'`,
    workflowId,
    now,
  );
  if (res.rowsWritten > 0) {
    scheduleWorkflowWaitExpiryAlarmSync(t);
    scheduleMcpTaskPollAlarmSync(t);
    scheduleWorkflowCallTimerAlarmSync(t);
  }
  return res.rowsWritten;
}

export function cancelWorkflowWaitsByIdsTx(
  t: Agent,
  waitIds: readonly string[],
  scope: string,
  stepKeys: readonly string[],
  now = Date.now(),
): void {
  let changed = false;
  inTransaction(t, () => {
    for (let i = 0; i < waitIds.length; i++) {
      const waitId = waitIds[i]!;
      const upd = t.ctx.storage.sql.exec(
        `UPDATE workflow_waits
            SET status = 'cancelled', resolved_at = ?2, next_poll_at = NULL
          WHERE wait_id = ?1 AND status = 'waiting'`,
        waitId,
        now,
      );
      if (upd.rowsWritten > 0) changed = true;
      const stepKey = stepKeys[i];
      if (stepKey) {
        t.ctx.storage.sql.exec(
          `DELETE FROM step_cache
            WHERE scope = ?1 AND step_key = ?2
              AND json_extract(result_json, '$.__camelrun_wf_inflight_v1__') = 1
              AND json_extract(result_json, '$.waitId') = ?3`,
          scope,
          stepKey,
          waitId,
        );
      }
    }
    if (changed) {
      scheduleWorkflowWaitExpiryAlarmSync(t);
      scheduleMcpTaskPollAlarmSync(t);
      scheduleWorkflowCallTimerAlarmSync(t);
    }
  });
}

function waitPrompt(wait: ParkedWaitSpec) {
  const approval = wait.kind === "approval" || wait.meta?.mcpTask?.pendingInputMode === "approval";
  const person = approval && wait.actor && approvalPerson(wait.actor);
  return person && wait.prompt ? { ...wait.prompt, person } : wait.prompt;
}

function writeWaitAndInflightTx(
  t: Agent,
  attempt: LiveWorkflowAttempt,
  w: ParkedWaitSpec,
  now: number,
  allowResumeOrInflightOverwrite = false,
): boolean {
  const prompt = waitPrompt(w);
  const existing = readWorkflowWait(t, w.waitId);
  let insertedWait = false;
  const isSlowFlag = w.isSlow ? 1 : 0;
  if (!existing) {
    const ins = t.ctx.storage.sql.exec(
      `INSERT OR IGNORE INTO workflow_waits (
         wait_id, workflow_id, scope, step_key, call_id, kind, tool_name, status, is_slow,
         actor, key_id, prompt_json, meta_json, created_at, slow_at, next_poll_at, expires_at
       ) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, 'waiting', ?8, ?9, ?10, ?11, ?12, ?13, ?14, ?15, ?16)`,
      w.waitId,
      attempt.workflowId,
      attempt.scope,
      w.stepKey,
      w.callId,
      w.kind,
      w.toolName ?? null,
      isSlowFlag,
      w.actor ?? null,
      w.keyId ?? null,
      prompt ? JSON.stringify(prompt) : null,
      w.meta ? JSON.stringify(w.meta) : null,
      now,
      w.slowAt ?? null,
      w.nextPollAt ?? null,
      w.expiresAt,
    );
    insertedWait = ins.rowsWritten > 0;
  } else {
    t.ctx.storage.sql.exec(
      `UPDATE workflow_waits
          SET call_id = COALESCE(call_id, ?2),
              is_slow = CASE WHEN ?3 = 1 THEN 1 ELSE is_slow END,
              slow_at = COALESCE(?4, slow_at)
        WHERE wait_id = ?1`,
      w.waitId,
      w.callId,
      isSlowFlag,
      w.slowAt ?? null,
    );
  }

  const inflightJson = JSON.stringify({
    [WF_INFLIGHT_ENVELOPE_KEY]: true,
    kind: w.kind,
    waitId: w.waitId,
    workflowId: attempt.workflowId,
    startedAt: now,
  } satisfies WorkflowInflightEnvelope);

  if (w.priorWaitId) {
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
      w.stepKey,
      inflightJson,
      now,
      w.callId,
      w.priorWaitId,
    );
  } else {
    t.ctx.storage.sql.exec(
      allowResumeOrInflightOverwrite
        ? `INSERT INTO step_cache (scope, step_key, result_json, created_at, call_id, delivery_seq, delivered_at)
             VALUES (?1, ?2, ?3, ?4, ?5, NULL, NULL)
             ON CONFLICT(scope, step_key) DO UPDATE SET
               result_json = excluded.result_json,
               created_at = excluded.created_at,
               call_id = excluded.call_id,
               delivery_seq = NULL,
               delivered_at = NULL
             WHERE json_extract(step_cache.result_json, '$.__camelrun_wf_inflight_v1__') = 1
                OR json_extract(step_cache.result_json, '$.__camelrun_wf_resume_tool_v1__') = 1`
        : `INSERT INTO step_cache (scope, step_key, result_json, created_at, call_id, delivery_seq, delivered_at)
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
      w.stepKey,
      inflightJson,
      now,
      w.callId,
    );
  }
  attempt.stepCache?.noteExternalWrite(w.stepKey, inflightJson);

  if (w.emitInputRequiredOutbox && insertedWait) {
    const eventSuffix = w.meta?.source === "mcp_task" ? w.meta.mcpTask?.pendingInputKey : undefined;
    if (
      queueWorkflowInputRequiredOutbox(
        t,
        attempt.workflowId,
        {
          waitId: w.waitId,
          kind: w.kind,
          toolName: w.toolName ?? null,
          prompt: prompt ?? null,
          expiresAt: w.expiresAt,
        },
        eventSuffix ? { eventSuffix } : undefined,
      )
    ) {
      return true;
    }
  }
  return false;
}

function refreshParkedRecordWaitingTx(t: Agent, workflowId: string, recordJsonRaw: string): void {
  const waiting = listWaitingSummariesTx(t, workflowId);
  try {
    const parsedRec = JSON.parse(recordJsonRaw) as Record<string, unknown>;
    parsedRec.waiting = waiting;
    t.ctx.storage.sql.exec(
      `UPDATE workflow_runs SET record_json = ?2 WHERE id = ?1`,
      workflowId,
      JSON.stringify(parsedRec),
    );
  } catch {
    // Non-fatal: `normalizeWorkflowRecord` always recomputes `waiting` live from `workflow_waits`.
  }
}

/**
 * Eagerly persist an MCP Task wait row + `step_cache` inflight envelope (`waitId`) and arm polling
 * alarms immediately upon `CreateTaskResult` (Blocker 1 & PR 2 #1: prevents duplicate create or
 * orphaned remote tasks even when the barrier already parked or eviction happens mid-flight).
 */
export function persistMcpTaskWaitTx(
  t: Agent,
  attempt: LiveWorkflowAttempt,
  spec: ParkedWaitSpec,
): { persisted: boolean; queuedOutbox: boolean } {
  const preBarrierCurrent = isAttemptEpochCurrent(t, attempt);
  const postBarrierParked = attempt.parked && !attempt.idled && !attempt.finished;
  if (!preBarrierCurrent && !postBarrierParked) {
    return { persisted: false, queuedOutbox: false };
  }
  let persisted = false;
  let queuedOutbox = false;
  const now = Date.now();
  inTransaction(t, () => {
    const wfRow = t.ctx.storage.sql
      .exec<{ status: string; attempt_epoch: number | null; record_json: string }>(
        `SELECT status, attempt_epoch, record_json FROM workflow_runs WHERE id = ?1 LIMIT 1`,
        attempt.workflowId,
      )
      .toArray()[0];
    if (!wfRow) return;
    const epoch = Number(wfRow.attempt_epoch ?? 1);
    const validPreBarrier = preBarrierCurrent && wfRow.status === "running" && epoch === attempt.epoch;
    const validPostBarrier = postBarrierParked && wfRow.status === "parked" && epoch === attempt.epoch + 1;
    if (!validPreBarrier && !validPostBarrier) {
      return;
    }
    const mcpWaitingRow = t.ctx.storage.sql
      .exec<{ cnt: number }>(
        `SELECT COUNT(*) AS cnt FROM workflow_waits WHERE status = 'waiting' AND kind = 'mcp_task'`,
      )
      .one();
    if (Number(mcpWaitingRow?.cnt ?? 0) >= WF_MAX_CONCURRENT_MCP_TASKS) {
      throw apiError(
        "mcp_task_limit_exceeded",
        `Agent has reached the limit of ${WF_MAX_CONCURRENT_MCP_TASKS} concurrent polled MCP tasks`,
      );
    }
    const slowRow = readWaitingRowByStep(t, attempt.scope, spec.stepKey);
    if (slowRow && slowRow.kind === "slow_call" && slowRow.workflow_id === attempt.workflowId) {
      t.ctx.storage.sql.exec(
        `UPDATE workflow_waits SET status = 'cancelled', resolved_at = ?2, next_poll_at = NULL WHERE wait_id = ?1 AND status = 'waiting'`,
        slowRow.wait_id,
        now,
      );
      t.heldCalls?.delete(slowRow.wait_id);
      attempt.pendingParks.delete(slowRow.wait_id);
    }
    if (writeWaitAndInflightTx(t, attempt, spec, now, true)) {
      queuedOutbox = true;
    }
    if (validPostBarrier) {
      refreshParkedRecordWaitingTx(t, attempt.workflowId, wfRow.record_json);
    }
    scheduleWorkflowWaitExpiryAlarmSync(t);
    scheduleMcpTaskPollAlarmSync(t);
    scheduleWorkflowCallTimerAlarmSync(t);
    cancelWorkflowActiveJobIfIdle(t);
    persisted = true;
  });
  return { persisted, queuedOutbox };
}

/**
 * Upgrade a promoted `slow_call` wait row into a durable Class A / interactive or `mcp_task` wait
 * when the held call throws `WorkflowToolParkRequest` after the workflow already parked.
 */
export function replaceSlowCallWithWaitTx(
  t: Agent,
  slowWaitId: string,
  spec: ParkedWaitSpec,
  now = Date.now(),
): { replaced: boolean; queuedOutbox: boolean; limitError?: ApiError } {
  const prompt = waitPrompt(spec);
  let replaced = false;
  let queuedOutbox = false;
  let limitError: ApiError | undefined;
  inTransaction(t, () => {
    const slowRow = readWorkflowWait(t, slowWaitId);
    if (!slowRow || slowRow.status !== "waiting") return;
    const wfRow = t.ctx.storage.sql
      .exec<{ status: string; attempt_epoch: number | null; record_json: string }>(
        `SELECT status, attempt_epoch, record_json FROM workflow_runs WHERE id = ?1 LIMIT 1`,
        slowRow.workflow_id,
      )
      .toArray()[0];
    if (!wfRow || wfRow.status === "stopped" || wfRow.status === "completed" || wfRow.status === "failed") {
      t.ctx.storage.sql.exec(
        `UPDATE workflow_waits SET status = 'cancelled', resolved_at = ?2, next_poll_at = NULL WHERE wait_id = ?1 AND status = 'waiting'`,
        slowWaitId,
        now,
      );
      return;
    }
    if (spec.kind === "mcp_task") {
      const mcpWaitingRow = t.ctx.storage.sql
        .exec<{ cnt: number }>(
          `SELECT COUNT(*) AS cnt FROM workflow_waits WHERE status = 'waiting' AND kind = 'mcp_task'`,
        )
        .one();
      if (Number(mcpWaitingRow?.cnt ?? 0) >= WF_MAX_CONCURRENT_MCP_TASKS) {
        limitError = apiError(
          "mcp_task_limit_exceeded",
          `Agent has reached the limit of ${WF_MAX_CONCURRENT_MCP_TASKS} concurrent polled MCP tasks`,
        );
        return;
      }
    }
    t.ctx.storage.sql.exec(
      `UPDATE workflow_waits SET status = 'cancelled', resolved_at = ?2, next_poll_at = NULL WHERE wait_id = ?1 AND status = 'waiting'`,
      slowWaitId,
      now,
    );
    const ins = t.ctx.storage.sql.exec(
      `INSERT OR IGNORE INTO workflow_waits (
         wait_id, workflow_id, scope, step_key, call_id, kind, tool_name, status, is_slow,
         actor, key_id, prompt_json, meta_json, created_at, slow_at, next_poll_at, expires_at
       ) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, 'waiting', 0, ?8, ?9, ?10, ?11, ?12, NULL, ?13, ?14)`,
      spec.waitId,
      slowRow.workflow_id,
      slowRow.scope,
      spec.stepKey,
      spec.callId ?? slowRow.call_id,
      spec.kind,
      spec.toolName ?? null,
      spec.actor ?? null,
      spec.keyId ?? null,
      prompt ? JSON.stringify(prompt) : null,
      spec.meta ? JSON.stringify(spec.meta) : null,
      now,
      spec.nextPollAt ?? null,
      spec.expiresAt,
    );
    const inflightJson = buildWaitInflightEnvelopeJson(spec.kind, spec.waitId, slowRow.workflow_id, now);
    t.ctx.storage.sql.exec(
      `INSERT INTO step_cache (scope, step_key, result_json, created_at, call_id, delivery_seq, delivered_at)
         VALUES (?1, ?2, ?3, ?4, ?5, NULL, NULL)
         ON CONFLICT(scope, step_key) DO UPDATE SET
           result_json = excluded.result_json,
           created_at = excluded.created_at,
           call_id = COALESCE(excluded.call_id, step_cache.call_id),
           delivery_seq = NULL,
           delivered_at = NULL
         WHERE json_extract(step_cache.result_json, '$.__camelrun_wf_inflight_v1__') = 1`,
      slowRow.scope,
      spec.stepKey,
      inflightJson,
      now,
      spec.callId ?? slowRow.call_id,
    );
    if (spec.emitInputRequiredOutbox && ins.rowsWritten > 0) {
      const eventSuffix = spec.meta?.source === "mcp_task" ? spec.meta.mcpTask?.pendingInputKey : undefined;
      if (
        queueWorkflowInputRequiredOutbox(
          t,
          slowRow.workflow_id,
          {
            waitId: spec.waitId,
            kind: spec.kind,
            toolName: spec.toolName ?? null,
            prompt: prompt ?? null,
            expiresAt: spec.expiresAt,
          },
          eventSuffix ? { eventSuffix } : undefined,
        )
      ) {
        queuedOutbox = true;
      }
    }
    if (wfRow.status === "parked") {
      refreshParkedRecordWaitingTx(t, slowRow.workflow_id, wfRow.record_json);
    }
    scheduleWorkflowWaitExpiryAlarmSync(t);
    scheduleMcpTaskPollAlarmSync(t);
    scheduleWorkflowCallTimerAlarmSync(t);
    cancelWorkflowActiveJobIfIdle(t);
    replaced = true;
  });
  return { replaced, queuedOutbox, ...(limitError ? { limitError } : {}) };
}

export function outcomeToStepCacheJson(waitId: string, outcome: WaitOutcome): string {
  if (outcome.kind === "value") {
    return JSON.stringify(wrapWorkflowStepValue(outcome.value));
  }
  if (outcome.kind === "error") {
    return JSON.stringify({
      [WF_ERROR_ENVELOPE_KEY]: true,
      code: outcome.code,
      message: outcome.message,
      ...(outcome.properties ? { properties: outcome.properties } : {}),
    } satisfies WorkflowErrorEnvelope);
  }
  if (outcome.kind === "resume_tool") {
    return JSON.stringify({
      [WF_RESUME_TOOL_ENVELOPE_KEY]: true,
      waitId,
      ...outcome.resume,
    } satisfies WorkflowResumeToolEnvelope);
  }
  return JSON.stringify(wrapWorkflowStepValue(null));
}

export function stepCacheRawToOutcome(rawJson: string): WaitOutcome | null {
  const parsed = JSON.parse(rawJson) as unknown;
  // Check step wrapper first so user/tool answers holding reserved keys are returned verbatim.
  if (isWorkflowStepEnvelope(parsed)) {
    return { kind: "value", value: parsed.value };
  }
  if (isWorkflowInflightEnvelope(parsed)) {
    return null;
  }
  if (isWorkflowErrorEnvelope(parsed)) {
    return {
      kind: "error",
      code: parsed.code,
      message: parsed.message,
      ...(parsed.properties ? { properties: parsed.properties } : {}),
    };
  }
  if (isWorkflowResumeToolEnvelope(parsed)) {
    const { [WF_RESUME_TOOL_ENVELOPE_KEY]: _, waitId: _w, ...resume } = parsed;
    return { kind: "resume_tool", resume };
  }
  return { kind: "value", value: parsed };
}

/**
 * Wake a parked workflow only when the last open `workflow_waits` row in its wave has settled,
 * avoiding `N` wake replays when `N` concurrent waits settle one by one.
 */
export function shouldWakeWorkflowWaveTx(t: Agent, workflowId: string): boolean {
  const row = t.ctx.storage.sql
    .exec<{ cnt: number }>(
      `SELECT COUNT(*) AS cnt FROM workflow_waits WHERE workflow_id = ?1 AND status = 'waiting'`,
      workflowId,
    )
    .one();
  return Number(row?.cnt ?? 0) === 0;
}

/**
 * Commit a `running -> parked` transition atomically (`B-H2` & Finding 2 safe).
 * Re-reads every wait and `step_cache` inside the transaction before writing, aborts cleanly if any
 * wait settled during the barrier, folds `active_elapsed_ms`, bumps `attempt_epoch` & `park_count`,
 * schedules `WORKFLOW_WAIT_EXPIRY_JOB`, and deletes the attempt from `activeWorkflows` synchronously
 * in the same JS turn.
 */
export function parkWorkflowTx(
  t: Agent,
  attempt: LiveWorkflowAttempt,
  waits: readonly ParkedWaitSpec[],
): {
  parked: boolean;
  queuedOutbox: boolean;
  alreadyResolvedWaitIds: string[];
  waiting: WorkflowWaitSummary[];
} {
  if (waits.length === 0 || !isAttemptEpochCurrent(t, attempt)) {
    return { parked: false, queuedOutbox: false, alreadyResolvedWaitIds: [], waiting: [] };
  }

  let committed = false;
  let queuedOutbox = false;
  let waitingSummaries: WorkflowWaitSummary[] = [];
  const alreadyResolvedWaitIds: string[] = [];
  const now = Date.now();

  inTransaction(t, () => {
    const wfRow = t.ctx.storage.sql
      .exec<{ status: string; attempt_epoch: number | null; park_count: number | null }>(
        `SELECT status, attempt_epoch, park_count FROM workflow_runs WHERE id = ?1 LIMIT 1`,
        attempt.workflowId,
      )
      .toArray()[0];
    if (!wfRow || wfRow.status !== "running" || Number(wfRow.attempt_epoch ?? 1) !== attempt.epoch) {
      return;
    }

    // Re-read waits & step_cache inside tx so a racing resolution during the barrier is never clobbered.
    const resolvedWaits: ParkedWaitSpec[] = [];
    for (const w of waits) {
      const byId = readWorkflowWait(t, w.waitId);
      const byStep = byId ?? readWaitingRowByStep(t, attempt.scope, w.stepKey);
      const cachedRaw = readStepCacheRaw(t, attempt.scope, w.stepKey);
      let cachedParsed: unknown;
      if (cachedRaw !== undefined) {
        try {
          cachedParsed = JSON.parse(cachedRaw) as unknown;
        } catch {
          cachedParsed = null;
        }
      }
      const isExpectedResume =
        Boolean(w.priorWaitId) &&
        isWorkflowResumeToolEnvelope(cachedParsed) &&
        cachedParsed.waitId === w.priorWaitId;
      const cacheAlreadySettled =
        cachedRaw !== undefined && !isWorkflowInflightEnvelope(cachedParsed) && !isExpectedResume;

      if ((byId && byId.status !== "waiting") || cacheAlreadySettled) {
        alreadyResolvedWaitIds.push(w.waitId);
        continue;
      }

      if (byStep && byStep.wait_id !== w.waitId) {
        resolvedWaits.push({ ...w, waitId: byStep.wait_id, emitInputRequiredOutbox: false });
      } else {
        resolvedWaits.push(w);
      }
    }

    if (alreadyResolvedWaitIds.length > 0) {
      return;
    }

    const nextParkCount = Number(wfRow.park_count ?? 0) + 1;
    if (nextParkCount > WF_MAX_PARKS) {
      throw apiError(
        "workflow_park_limit_exceeded",
        `Workflow exceeded maximum park count (${WF_MAX_PARKS})`,
      );
    }

    const parkedCountRow = t.ctx.storage.sql
      .exec<{ cnt: number }>(
        `SELECT COUNT(*) AS cnt FROM workflow_runs WHERE status = 'parked' AND id != ?1`,
        attempt.workflowId,
      )
      .one();
    if (Number(parkedCountRow?.cnt ?? 0) >= WF_MAX_PARKED_PER_AGENT) {
      throw apiError(
        "workflow_park_limit_exceeded",
        `Agent already has ${WF_MAX_PARKED_PER_AGENT} parked workflows`,
      );
    }

    const newMcpCount = resolvedWaits.filter((w) => w.kind === "mcp_task" && !readWorkflowWait(t, w.waitId)).length;
    if (newMcpCount > 0) {
      const mcpWaitingRow = t.ctx.storage.sql
        .exec<{ cnt: number }>(
          `SELECT COUNT(*) AS cnt FROM workflow_waits WHERE status = 'waiting' AND kind = 'mcp_task'`,
        )
        .one();
      if (Number(mcpWaitingRow?.cnt ?? 0) + newMcpCount > WF_MAX_CONCURRENT_MCP_TASKS) {
        throw apiError(
          "mcp_task_limit_exceeded",
          `Agent has reached the limit of ${WF_MAX_CONCURRENT_MCP_TASKS} concurrent polled MCP tasks`,
        );
      }
    }

    for (const w of resolvedWaits) {
      if (writeWaitAndInflightTx(t, attempt, w, now)) {
        queuedOutbox = true;
      }
    }

    const activeElapsedMs =
      attempt.priorActiveElapsedMs + Math.max(0, now - attempt.attemptStartedAt);
    waitingSummaries = listWaitingSummariesTx(t, attempt.workflowId);
    attempt.writeParkedRecordTx?.({
      activeElapsedMs,
      parkCount: nextParkCount,
      waiting: waitingSummaries,
    });
    t.ctx.storage.sql.exec(
      `UPDATE workflow_runs
          SET status = 'parked',
              active_elapsed_ms = ?2,
              park_count = ?3,
              attempt_epoch = ?4
        WHERE id = ?1`,
      attempt.workflowId,
      activeElapsedMs,
      nextParkCount,
      attempt.epoch + 1,
    );
    attempt.persistCtrlStateTx?.();
    cancelWorkflowActiveJobIfIdle(t);
    scheduleWorkflowWaitExpiryAlarmSync(t);
    scheduleMcpTaskPollAlarmSync(t);
    scheduleWorkflowCallTimerAlarmSync(t);
    committed = true;
  });

  if (committed) {
    // B-H2: delete live attempt synchronously in the exact same turn as park commit!
    attempt.parked = true;
    deleteLiveAttemptIfMatch(t, attempt);
    attempt.releaseControllerIfCurrent?.();
    attempt.emitParkedEvent?.(waitingSummaries);
  }

  return {
    parked: committed,
    queuedOutbox,
    alreadyResolvedWaitIds,
    waiting: waitingSummaries,
  };
}

export type WorkflowWakeLauncher = (t: Agent, workflowId: string) => Promise<void>;

interface LiveDeliveryTarget {
  attempt: LiveWorkflowAttempt;
  stepKey: string;
  rawJson: string;
  outcome: WaitOutcome;
  callId: number | null;
  deliverySeq: number | null;
  deliveredAt: number | null;
}

function deliverLiveWaitTarget(waitId: string, target: LiveDeliveryTarget): void {
  target.attempt.stepCache?.noteExternalWrite(target.stepKey, target.rawJson);
  target.attempt.pendingParks.delete(waitId);
  const handle = target.attempt.deliveryHandle;
  if (!handle) return;
  if (target.outcome.kind === "resume_tool") {
    const envelope: WorkflowResumeToolEnvelope = {
      [WF_RESUME_TOOL_ENVELOPE_KEY]: true,
      waitId,
      ...target.outcome.resume,
    };
    handle.resumeParkedTool(waitId, envelope);
    return;
  }
  if (target.callId !== null && target.deliverySeq !== null && target.deliveredAt !== null) {
    const converted = waitOutcomeToCodemodeOutcome(target.outcome);
    handle.bufferResult(
      target.deliverySeq,
      target.callId,
      target.deliveredAt,
      converted.outcome,
      converted.errorCode,
    );
  }
}

/**
 * Shared SQLite CAS transition for `workflow_waits` -> `'resolved' | 'expired'`, commits the
 * outcome to `step_cache`, updates `WORKFLOW_WAIT_EXPIRY_JOB`, and classifies live delivery (`B-H2`)
 * vs parked workflow wake (`parked -> running`).
 */
function settleWorkflowWaitTx(
  t: Agent,
  waitId: string,
  nextStatus: "resolved" | "expired",
  getOutcome: (row: WorkflowWaitRow) => WaitOutcome,
  now: number,
  options: {
    answerJson?: string | null;
    deferExpiryAlarm?: boolean;
    onBeforeCommitTx?: (sql: SqlStorage) => void;
    suppressWake?: boolean;
  } = {},
): {
  status: "delivered" | "duplicate" | "closed";
  transitioned: boolean;
  workflowId?: string;
  wakeWorkflowId?: string;
  stillParked?: boolean;
  liveTarget?: LiveDeliveryTarget;
} {
  const row = readWorkflowWait(t, waitId);
  if (!row) return { status: "closed", transitioned: false };
  if (row.status !== "waiting") {
    return {
      status: row.status === "resolved" ? "duplicate" : "closed",
      transitioned: false,
      workflowId: row.workflow_id,
    };
  }

  const upd = t.ctx.storage.sql.exec(
    nextStatus === "resolved"
      ? `UPDATE workflow_waits SET status = 'resolved', resolved_at = ?2, next_poll_at = NULL, answer_json = ?3 WHERE wait_id = ?1 AND status = 'waiting'`
      : `UPDATE workflow_waits SET status = 'expired', resolved_at = ?2, next_poll_at = NULL WHERE wait_id = ?1 AND status = 'waiting'`,
    ...(nextStatus === "resolved" ? [waitId, now, options.answerJson ?? null] : [waitId, now]),
  );
  if (upd.rowsWritten === 0) {
    return { status: "duplicate", transitioned: false, workflowId: row.workflow_id };
  }

  const outcome = getOutcome(row);
  if (nextStatus === "resolved") {
    options.onBeforeCommitTx?.(t.ctx.storage.sql);
  }
  const rawJson = outcomeToStepCacheJson(waitId, outcome);
  const assignSeq = outcome.kind !== "resume_tool" && row.call_id !== null;
  const deliverySeq = assignSeq ? allocateWorkflowDeliverySeqTx(t, row.scope) : null;
  const deliveredAt = assignSeq ? now : null;
  t.ctx.storage.sql.exec(
    `INSERT INTO step_cache (scope, step_key, result_json, created_at, call_id, delivery_seq, delivered_at)
       VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7)
       ON CONFLICT(scope, step_key) DO UPDATE SET
         result_json = excluded.result_json,
         created_at = excluded.created_at,
         call_id = COALESCE(excluded.call_id, step_cache.call_id),
         delivery_seq = excluded.delivery_seq,
         delivered_at = excluded.delivered_at
       WHERE json_extract(step_cache.result_json, '$.__camelrun_wf_inflight_v1__') = 1`,
    row.scope,
    row.step_key,
    rawJson,
    now,
    row.call_id,
    deliverySeq,
    deliveredAt,
  );

  if (!options.deferExpiryAlarm) {
    scheduleWorkflowWaitExpiryAlarmSync(t);
    scheduleMcpTaskPollAlarmSync(t);
    scheduleWorkflowCallTimerAlarmSync(t);
  }

  const wf = t.ctx.storage.sql
    .exec<{
      id: string;
      status: string;
      attempt_epoch: number | null;
      code: string | null;
    }>(`SELECT id, status, attempt_epoch, code FROM workflow_runs WHERE id = ?1 LIMIT 1`, row.workflow_id)
    .toArray()[0];
  if (!wf || wf.status === "stopped" || wf.status === "completed" || wf.status === "failed") {
    return { status: "closed", transitioned: true, workflowId: row.workflow_id };
  }

  const liveAttempt = getLiveAttempt(t, wf.id);
  // B-H2: deliver live ONLY if wf is actually running AND liveAttempt matches attempt_epoch!
  if (
    wf.status === "running" &&
    liveAttempt &&
    !liveAttempt.parked &&
    !liveAttempt.idled &&
    !liveAttempt.finished &&
    liveAttempt.epoch === Number(wf.attempt_epoch ?? 1)
  ) {
    return {
      status: "delivered",
      transitioned: true,
      workflowId: row.workflow_id,
      liveTarget: {
        attempt: liveAttempt,
        stepKey: row.step_key,
        rawJson,
        outcome,
        callId: row.call_id,
        deliverySeq,
        deliveredAt,
      },
    };
  }

  if (
    wf.status === "running" &&
    !liveAttempt &&
    !t.activeWorkflows.has(wf.id) &&
    wf.code !== null &&
    shouldWakeWorkflowWaveTx(t, wf.id)
  ) {
    const claimed = t.ctx.storage.sql.exec(
      `UPDATE workflow_runs
          SET attempt_epoch = COALESCE(attempt_epoch, 1) + 1
        WHERE id = ?1 AND status = 'running'`,
      wf.id,
    );
    if (claimed.rowsWritten > 0) {
      ensureWorkflowActiveJobSync(t, now);
      return {
        status: "delivered",
        transitioned: true,
        workflowId: row.workflow_id,
        wakeWorkflowId: wf.id,
      };
    }
  }

  if (wf.status === "parked" && wf.code !== null) {
    if (!shouldWakeWorkflowWaveTx(t, wf.id)) {
      return {
        status: "delivered",
        transitioned: true,
        workflowId: row.workflow_id,
        stillParked: true,
      };
    }
    if (options.suppressWake) {
      t.ctx.storage.sql.exec(
        `UPDATE workflow_runs
            SET status = 'running'
          WHERE id = ?1 AND status = 'parked'`,
        wf.id,
      );
      ensureWorkflowActiveJobSync(t, now);
      return {
        status: "delivered",
        transitioned: true,
        workflowId: row.workflow_id,
        wakeWorkflowId: wf.id,
      };
    }
    const claimed = t.ctx.storage.sql.exec(
      `UPDATE workflow_runs
          SET status = 'running',
              attempt_epoch = COALESCE(attempt_epoch, 1) + 1
        WHERE id = ?1 AND status = 'parked'`,
      wf.id,
    );
    if (claimed.rowsWritten > 0) {
      ensureWorkflowActiveJobSync(t, now);
      return {
        status: "delivered",
        transitioned: true,
        workflowId: row.workflow_id,
        wakeWorkflowId: wf.id,
      };
    }
  }

  return { status: "delivered", transitioned: true, workflowId: row.workflow_id };
}

/**
 * Resolve a waiting `workflow_waits` row, commit the outcome to `step_cache`, and either
 * deliver into the matching live epoch attempt (`B-H2`) or wake a `parked` workflow.
 */
export async function resolveWorkflowWait(
  t: Agent,
  waitId: string,
  outcome: WaitOutcome,
  options: {
    answerJson?: string | null;
    wakeWorkflow?: WorkflowWakeLauncher;
    onBeforeCommitTx?: (sql: SqlStorage) => void;
  } = {},
): Promise<{ status: "delivered" | "duplicate" | "closed"; workflowId?: string; stillParked?: boolean }> {
  const res = inTransaction(t, () =>
    settleWorkflowWaitTx(t, waitId, "resolved", () => outcome, Date.now(), {
      answerJson: options.answerJson,
      onBeforeCommitTx: options.onBeforeCommitTx,
    }),
  );

  // Start wake synchronously before awaiting alarmJobs.rearm so t.activeWorkflows / liveAttempt
  // is registered in the same JS turn without an eviction/race window.
  const wakePromise =
    res.wakeWorkflowId && options.wakeWorkflow
      ? options.wakeWorkflow(t, res.wakeWorkflowId)
      : undefined;

  if (res.liveTarget) {
    deliverLiveWaitTarget(waitId, res.liveTarget);
  }

  await t.alarmJobs.rearm().catch(() => {});
  if (wakePromise) await wakePromise;

  return {
    status: res.status,
    workflowId: res.workflowId,
    ...(res.stillParked ? { stillParked: true } : {}),
  };
}

export function buildTimerResolvedOutcome(row: WorkflowWaitRow, now = Date.now()): WaitOutcome {
  const meta = parseWaitMeta(row.meta_json);
  const startedAt = typeof meta?.startedAt === "number" ? meta.startedAt : row.created_at;
  const durationMs =
    typeof meta?.durationMs === "number" ? meta.durationMs : Math.max(0, row.expires_at - startedAt);
  const sleptMs = Math.max(durationMs, Math.max(0, now - startedAt));
  return {
    kind: "value",
    value:
      typeof meta?.requestedMs === "number" && meta.requestedMs > durationMs
        ? { sleptMs, requestedMs: meta.requestedMs }
        : { sleptMs },
  };
}

export function buildExpiredWaitOutcome(row: WorkflowWaitRow): WaitOutcome {
  const meta = parseWaitMeta(row.meta_json);
  if (row.kind === "mcp_task") {
    const mt = meta?.mcpTask;
    const taskId = mt?.taskId;
    const toolName = row.tool_name ?? mt?.remoteName ?? "mcp_tool";
    if (mt && mt.consecutivePollErrors > 0) {
      return {
        kind: "error",
        code: "mcp_task_poll_failed",
        message: `Polling MCP task '${taskId ?? row.wait_id}' for tool '${toolName}' failed after ${mt.consecutivePollErrors} consecutive attempt(s)${mt.lastPollError ? `: ${mt.lastPollError}` : ""}`,
        properties: {
          error: "mcp_task_poll_failed",
          code: "mcp_task_poll_failed",
          tool: toolName,
          ...(taskId ? { taskId } : {}),
          attempts: mt.consecutivePollErrors,
          ...(mt.lastPollError ? { lastPollError: mt.lastPollError } : {}),
        },
      };
    }
    return {
      kind: "error",
      code: "mcp_task_expired",
      message: `MCP task '${taskId ?? row.wait_id}' for tool '${toolName}' expired before completion`,
      properties: {
        error: "mcp_task_expired",
        code: "mcp_task_expired",
        tool: toolName,
        ...(taskId ? { taskId } : {}),
      },
    };
  }
  if (meta?.source === "ask_human" || (!meta && row.kind === "human")) {
    return {
      kind: "value",
      value: {
        inputId: row.wait_id,
        answered: false,
        expired: true,
      },
    };
  }
  if (row.kind === "webhook_callback") {
    return {
      kind: "error",
      code: "tool_timeout",
      message: `Timed out waiting for the callback of webhook tool '${row.tool_name ?? "tool"}' (${row.wait_id})`,
      properties: { code: "tool_timeout", status: 504 },
    };
  }
  if (row.kind === "slow_call") {
    const startedAt = typeof meta?.startedAt === "number" ? meta.startedAt : row.created_at;
    const elapsedMs = Math.max(0, Date.now() - startedAt);
    const tool = row.tool_name ?? "tool";
    return {
      kind: "error",
      code: "tool_timeout",
      message: `Tool '${tool}' timed out after ${elapsedMs} ms (hard ceiling exceeded, outcomeKnown: false)`,
      properties: {
        ...buildToolTimeoutProperties({
          tool,
          callId: row.call_id ?? 0,
          stepKey: row.step_key,
          elapsedMs,
        }),
        status: 504,
      },
    };
  }
  if (row.kind === "child_run") {
    if (meta?.source === "child_signal") {
      const firstSig = meta.signals?.[0];
      return {
        kind: "resume_tool",
        resume: {
          source: "child_signal",
          childSignal: {
            signalName: firstSig?.signal ?? ChildRunSettled.name,
            signalKey: firstSig?.key ?? "",
            state: { kind: "expired" },
            ...(meta.checkpoint !== undefined ? { checkpoint: meta.checkpoint } : {}),
            ...(meta.memos !== undefined ? { memos: meta.memos } : {}),
          },
        },
      };
    }
    return {
      kind: "error",
      code: "swarm_timeout",
      message: "Child agent run exceeded timeoutSeconds",
      properties: { code: "swarm_timeout" },
    };
  }
  if (row.kind === "client_tool") {
    if (meta?.source === "ws_tool") {
      return {
        kind: "error",
        code: "tool_timeout",
        message: `WebSocket client tool '${row.tool_name ?? "tool"}' (${row.wait_id}) timed out before returning a result`,
        properties: { code: "tool_timeout", status: 504, outcomeKnown: false },
      };
    }
    return {
      kind: "error",
      code: "input_expired",
      message: `Client tool '${row.tool_name ?? "tool"}' (${row.wait_id}) expired before the client returned a result`,
      properties: { code: "input_expired", status: 410 },
    };
  }
  return {
    kind: "error",
    code: "input_expired",
    message:
      row.kind === "approval"
        ? `Approval request '${row.wait_id}' for tool '${row.tool_name ?? "tool"}' expired before a response arrived`
        : `Interactive wait '${row.wait_id}' expired before a response arrived`,
    properties: { code: "input_expired", status: 410 },
  };
}

/**
 * Shared single-path wait expiry used by BOTH `WORKFLOW_WAIT_EXPIRY_FN` alarm, `runPeriodicTasks`,
 * and `respondToWorkflowWait` 410 path.
 */
export function expireWorkflowWaitTx(
  t: Agent,
  waitId: string,
  now = Date.now(),
  deferExpiryAlarm = false,
): {
  expired: boolean;
  workflowId?: string;
  liveTarget?: LiveDeliveryTarget;
  abortedHeldCall?: HeldWorkflowCall;
  expiredChildWaiter?: { waiter: LiveChildWaiter; waitRow: WorkflowWaitRow };
} {
  const existing = readWorkflowWait(t, waitId);
  if (existing?.status === "waiting" && existing.kind === "child_run" && existing.is_slow === 0) {
    const waiter = t.liveChildWaiters?.get(waitId);
    if (waiter) {
      const upd = t.ctx.storage.sql.exec(
        `UPDATE workflow_waits SET status = 'expired', resolved_at = ?2, next_poll_at = NULL WHERE wait_id = ?1 AND status = 'waiting'`,
        waitId,
        now,
      );
      if (upd.rowsWritten > 0) {
        t.liveChildWaiters?.delete(waitId);
        if (!deferExpiryAlarm) {
          scheduleWorkflowWaitExpiryAlarmSync(t);
          scheduleWorkflowCallTimerAlarmSync(t);
        }
        return {
          expired: true,
          workflowId: existing.workflow_id,
          expiredChildWaiter: { waiter, waitRow: existing },
        };
      }
      return { expired: false };
    }
  }
  const held = existing?.kind === "slow_call" ? t.heldCalls?.get(waitId) : undefined;
  const res = settleWorkflowWaitTx(t, waitId, "expired", buildExpiredWaitOutcome, now, {
    deferExpiryAlarm,
  });
  if (res.transitioned && held) {
    t.heldCalls?.delete(waitId);
    cancelWorkflowActiveJobIfIdle(t);
  }
  return {
    expired: res.transitioned,
    ...(res.wakeWorkflowId ? { workflowId: res.wakeWorkflowId } : {}),
    ...(res.liveTarget ? { liveTarget: res.liveTarget } : {}),
    ...(res.transitioned && held ? { abortedHeldCall: held } : {}),
  };
}

export async function expireWorkflowWait(
  t: Agent,
  waitId: string,
  wakeWorkflow?: WorkflowWakeLauncher,
): Promise<boolean> {
  let cancelTargets: McpTaskCancelTarget[] = [];
  const res = inTransaction(t, () => {
    const existing = readWorkflowWait(t, waitId);
    if (existing && existing.status === "waiting") {
      cancelTargets = extractMcpCancelTargetsFromRows([existing]);
    }
    return expireWorkflowWaitTx(t, waitId, Date.now());
  });
  if (!res.expired) return false;
  if (res.abortedHeldCall) {
    const held = res.abortedHeldCall;
    held.abortController.abort(
      buildToolTimeoutError({
        tool: held.toolName,
        callId: held.callId,
        stepKey: held.stepKey,
        elapsedMs: Date.now() - held.startedAt,
      }),
    );
  }
  if (res.expiredChildWaiter) {
    const firstSig = parseWaitMeta(res.expiredChildWaiter.waitRow.meta_json)?.signals?.[0];
    res.expiredChildWaiter.waiter.resolve({
      signalName: firstSig?.signal ?? ChildRunSettled.name,
      signalKey: firstSig?.key ?? "",
      state: { kind: "expired" },
    });
  }
  if (cancelTargets.length > 0) {
    t.ctx.waitUntil(cancelMcpTasksBestEffort(t, cancelTargets).catch(() => {}));
  }
  const wakePromise = res.workflowId && wakeWorkflow ? wakeWorkflow(t, res.workflowId) : undefined;
  if (res.liveTarget) {
    deliverLiveWaitTarget(waitId, res.liveTarget);
  }
  await t.alarmJobs.rearm().catch(() => {});
  if (wakePromise) await wakePromise;
  return true;
}

export async function expireDueWorkflowWaits(
  t: Agent,
  wakeWorkflow?: WorkflowWakeLauncher,
): Promise<number> {
  if (t.destroying || !t.sqlReady) return 0;
  const now = Date.now();
  const due = t.ctx.storage.sql
    .exec<WorkflowWaitRow>(
      `SELECT * FROM workflow_waits WHERE status = 'waiting' AND expires_at <= ?1 ORDER BY expires_at ASC, rowid ASC`,
      now,
    )
    .toArray();
  if (due.length === 0) {
    inTransaction(t, () => {
      scheduleWorkflowWaitExpiryAlarmSync(t);
      scheduleMcpTaskPollAlarmSync(t);
      scheduleWorkflowCallTimerAlarmSync(t);
    });
    await t.alarmJobs.rearm().catch(() => {});
    return 0;
  }

  const wakeIds = new Set<string>();
  const liveTargets: Array<{ waitId: string; target: LiveDeliveryTarget }> = [];
  const cancelTargets: McpTaskCancelTarget[] = [];
  const abortedHeldCalls: HeldWorkflowCall[] = [];
  const expiredChildWaiters: Array<{ waiter: LiveChildWaiter; waitRow: WorkflowWaitRow }> = [];
  let expiredCount = 0;

  inTransaction(t, () => {
    for (const row of due) {
      if (row.kind === "timer") {
        const res = settleWorkflowWaitTx(
          t,
          row.wait_id,
          "resolved",
          (waitRow) => buildTimerResolvedOutcome(waitRow, now),
          now,
          { deferExpiryAlarm: true },
        );
        if (!res.transitioned) continue;
        expiredCount++;
        if (res.wakeWorkflowId) wakeIds.add(res.wakeWorkflowId);
        if (res.liveTarget) liveTargets.push({ waitId: row.wait_id, target: res.liveTarget });
        continue;
      }
      const res = expireWorkflowWaitTx(t, row.wait_id, now, true);
      if (!res.expired) continue;
      expiredCount++;
      cancelTargets.push(...extractMcpCancelTargetsFromRows([row]));
      if (res.workflowId) wakeIds.add(res.workflowId);
      if (res.liveTarget) liveTargets.push({ waitId: row.wait_id, target: res.liveTarget });
      if (res.abortedHeldCall) abortedHeldCalls.push(res.abortedHeldCall);
      if (res.expiredChildWaiter) expiredChildWaiters.push(res.expiredChildWaiter);
    }
    scheduleWorkflowWaitExpiryAlarmSync(t);
    scheduleMcpTaskPollAlarmSync(t);
    scheduleWorkflowCallTimerAlarmSync(t);
  });

  for (const held of abortedHeldCalls) {
    held.abortController.abort(
      buildToolTimeoutError({
        tool: held.toolName,
        callId: held.callId,
        stepKey: held.stepKey,
        elapsedMs: now - held.startedAt,
      }),
    );
  }
  for (const cw of expiredChildWaiters) {
    const firstSig = parseWaitMeta(cw.waitRow.meta_json)?.signals?.[0];
    cw.waiter.resolve({
      signalName: firstSig?.signal ?? ChildRunSettled.name,
      signalKey: firstSig?.key ?? "",
      state: { kind: "expired" },
    });
  }

  if (cancelTargets.length > 0) {
    t.ctx.waitUntil(cancelMcpTasksBestEffort(t, cancelTargets).catch(() => {}));
  }

  const wakePromises: Promise<void>[] = [];
  if (wakeWorkflow) {
    for (const wfId of wakeIds) {
      if (t.destroying) break;
      wakePromises.push(
        wakeWorkflow(t, wfId).catch((err) => {
          console.error(
            "workflow wake after wait expiry failed",
            wfId,
            err instanceof Error ? err.message : String(err),
          );
        }),
      );
    }
  }

  for (const { waitId, target } of liveTargets) {
    deliverLiveWaitTarget(waitId, target);
  }

  await t.alarmJobs.rearm().catch(() => {});
  if (wakePromises.length > 0) await Promise.all(wakePromises);
  return expiredCount;
}

function checkWaitActor(
  row: WorkflowWaitRow,
  body: WorkflowWaitAnswerBody | undefined,
  trustedResponder: boolean,
  onBehalfOf?: string,
): void {
  if (!row.actor) return;
  const allowed =
    trustedResponder &&
    (body?.actor === row.actor ||
      (onBehalfOf === row.actor && typeof body?.actor === "string"));
  if (!allowed) {
    throw new ApiError(403, "input_actor_mismatch", "Only the workflow's actor can respond to its waits");
  }
}

export async function respondToWorkflowWaitImpl(
  t: Agent,
  waitId: string,
  body: WorkflowWaitAnswerBody | undefined,
  trustedResponder: boolean,
  onBehalfOf: string | undefined,
  deps: {
    wakeWorkflow: WorkflowWakeLauncher;
    readWorkflow: (t: Agent, workflowId: string) => WorkflowRecord | null;
    waitForWorkflow: (t: Agent, workflowId: string, timeoutMs: number) => Promise<WorkflowRecord>;
  },
): Promise<WorkflowWaitResponse> {
  if (t.destroying) {
    throw new ApiError(409, "agent_deleting", "Agent deletion is in progress");
  }
  t.ensureSql();
  const row = readWorkflowWait(t, waitId);
  if (!row) {
    throw apiError("workflow_wait_not_found", `Workflow wait '${waitId}' not found`);
  }

  checkWaitActor(row, body, trustedResponder, onBehalfOf);

  const meta = parseWaitMeta(row.meta_json);
  if (
    row.kind === "timer" ||
    row.kind === "webhook_callback" ||
    row.kind === "slow_call" ||
    row.kind === "child_run" ||
    meta?.source === "ws_tool"
  ) {
    throw apiError(
      "workflow_wait_not_interactive",
      `Workflow wait '${waitId}' (${row.kind}) cannot be answered manually`,
    );
  }

  if (body?.approved !== undefined && typeof body.approved !== "boolean") {
    throw new ApiError(400, "invalid_approval", "The approval decision must be a boolean");
  }
  if (body?.message !== undefined && (typeof body.message !== "string" || body.message.length > 4_000)) {
    throw new ApiError(400, "invalid_request", "`message` must be a string of at most 4000 characters");
  }
  const answerBytes = body?.answer === undefined ? 0 : utf8Encoder.encode(JSON.stringify(body.answer) ?? "").byteLength;
  if (answerBytes > MAX_PARKED_RESULT_BYTES) {
    throw new ApiError(
      413,
      "input_answer_too_large",
      `The answer is too large (${answerBytes} bytes; the limit is ${MAX_PARKED_RESULT_BYTES})`,
    );
  }

  if (row.status === "resolved") {
    const workflow = deps.readWorkflow(t, row.workflow_id);
    if (!workflow) throw apiError("workflow_not_found", "No workflow with that id on this agent");
    return {
      ok: true,
      status: "duplicate",
      waitId,
      inputId: waitId,
      workflowId: row.workflow_id,
      workflow,
    };
  }
  if (row.status === "expired") {
    throw new ApiError(410, "input_expired", `Workflow wait '${waitId}' has expired`);
  }
  if (row.status === "cancelled") {
    throw apiError("workflow_wait_closed", `Workflow wait '${waitId}' is already closed (${row.status})`);
  }

  const now = Date.now();
  if (row.expires_at <= now) {
    await expireWorkflowWait(t, waitId, deps.wakeWorkflow);
    throw new ApiError(410, "input_expired", `Workflow wait '${waitId}' has expired`);
  }

  if (row.kind === "mcp_task") {
    const res = await answerMcpTaskInputWait(t, row, body, trustedResponder, {
      wakeWorkflow: deps.wakeWorkflow,
      readWorkflow: deps.readWorkflow,
      readWorkflowWait,
      resolveWorkflowWait,
      scheduleExpiryAlarmSync: scheduleWorkflowWaitExpiryAlarmSync,
    });
    if (body?.wait === true && res.workflow.status === "running") {
      res.workflow = await deps.waitForWorkflow(t, row.workflow_id, 30_000);
    }
    return res;
  }

  const source =
    meta?.source ??
    (row.kind === "approval" ? "approval" : row.kind === "client_tool" ? "client_tool" : "ask_human");

  if (row.kind === "approval" && body?.approved === undefined) {
    throw new ApiError(400, "invalid_approval", "Approve or decline the tool explicitly");
  }
  const approved = body?.approved ?? true;
  if (body?.message !== undefined && approved) {
    throw new ApiError(400, "invalid_request", "`message` is a reason for a decline: send it with `approved: false`");
  }

  if (source === "signed_mcp") {
    if (!trustedResponder) {
      throw new ApiError(403, "forbidden", "A tenant credential must respond to signed tool inputs");
    }
    if (
      approved &&
      meta?.mcpInput?.mode === "form" &&
      (!body?.answer || typeof body.answer !== "object" || Array.isArray(body.answer))
    ) {
      throw new ApiError(400, "invalid_approval", "Answer the tool form with an object");
    }
  }

  const reason = !approved && typeof body?.message === "string" && body.message.trim() ? body.message.trim() : "";

  let outcome: WaitOutcome;
  if (source === "ask_human") {
    if (approved) {
      outcome = {
        kind: "value",
        value: {
          inputId: waitId,
          answered: true,
          ...(body?.answer !== undefined ? { answer: body.answer } : {}),
          approved: true,
        },
      };
    } else {
      outcome = {
        kind: "value",
        value: {
          inputId: waitId,
          answered: true,
          approved: false,
          declined: true,
          ...(body?.answer !== undefined ? { answer: body.answer } : {}),
          ...(reason ? { message: reason } : {}),
        },
      };
    }
  } else if (source === "approval") {
    if (approved) {
      outcome = {
        kind: "resume_tool",
        resume: {
          source: "approval",
          approved: true,
          ...(body?.actor ? { actor: body.actor } : {}),
          at: now,
        },
      };
    } else {
      const toolLabel = row.tool_name ?? "tool";
      outcome = {
        kind: "error",
        code: "tool_denied",
        message: reason ? `Tool '${toolLabel}' was denied by human: ${reason}` : `Tool '${toolLabel}' was denied by human`,
        properties: { code: "tool_denied", status: 403 },
      };
    }
  } else if (source === "client_tool") {
    const toolLabel = row.tool_name ?? "tool";
    if (!approved) {
      outcome = {
        kind: "error",
        code: "client_tool_declined",
        message: reason
          ? `Client tool '${toolLabel}' was declined by the client: ${reason}`
          : `Client tool '${toolLabel}' was declined by the client`,
      };
    } else {
      const answer = body?.answer;
      const isError = Boolean(
        answer && typeof answer === "object" && (answer as { is_error?: unknown }).is_error === true,
      );
      if (isError) {
        const errObj = answer as { error?: unknown; content?: unknown };
        const errText =
          errObj.content === undefined && typeof errObj.error === "string"
            ? errObj.error || `Client tool '${toolLabel}' failed.`
            : typeof errObj.error === "string"
              ? errObj.error
              : typeof errObj.content === "string"
                ? errObj.content
                : JSON.stringify(answer);
        outcome = {
          kind: "error",
          code: "workflow_failed",
          message: errText,
        };
      } else {
        outcome = {
          kind: "value",
          value: answer ?? null,
        };
      }
    }
  } else {
    // signed_mcp elicitation or approval
    if (approved) {
      outcome = {
        kind: "resume_tool",
        resume: {
          source: "signed_mcp",
          approved: true,
          ...(meta?.mcpCheckpoint ? { mcpCheckpoint: meta.mcpCheckpoint } : {}),
          signal: {
            approved: true,
            action: "accept",
            ...(body?.answer !== undefined ? { answer: body.answer, content: body.answer } : {}),
            ...(body?.actor ? { actor: body.actor } : {}),
            at: now,
          },
        },
      };
    } else {
      const toolLabel = row.tool_name ?? "tool";
      outcome = {
        kind: "error",
        code: "tool_denied",
        message: reason ? `MCP tool '${toolLabel}' was denied by human: ${reason}` : `MCP tool '${toolLabel}' was denied by human`,
        properties: { code: "tool_denied", status: 403 },
      };
    }
  }

  const answerJson = JSON.stringify({
    ...(body?.approved !== undefined ? { approved: body.approved } : {}),
    ...(body?.answer !== undefined ? { answer: body.answer } : {}),
    ...(reason ? { message: reason } : {}),
    ...(body?.actor ? { actor: body.actor } : {}),
  });

  const resolved = await resolveWorkflowWait(t, waitId, outcome, {
    answerJson,
    wakeWorkflow: deps.wakeWorkflow,
  });

  if (resolved.status === "closed") {
    throw apiError("workflow_wait_closed", `Workflow wait '${waitId}' is closed`);
  }

  const shouldWait = body?.wait === true && resolved.status === "delivered" && !resolved.stillParked;
  const workflow = shouldWait
    ? await deps.waitForWorkflow(t, row.workflow_id, 30_000)
    : deps.readWorkflow(t, row.workflow_id);
  if (!workflow) {
    throw apiError("workflow_not_found", "No workflow with that id on this agent");
  }

  return {
    ok: true,
    status: resolved.status,
    waitId,
    inputId: waitId,
    workflowId: row.workflow_id,
    workflow,
  };
}

const RECENT_CHILD_SETTLEMENT_TTL_MS = 10 * 60_000;
const RECENT_CHILD_SETTLEMENT_MAX = 64;

function buildWaitInflightEnvelopeJson(kind: WorkflowWaitKind, waitId: string, workflowId: string, startedAt: number): string {
  return JSON.stringify({
    [WF_INFLIGHT_ENVELOPE_KEY]: true,
    kind,
    waitId,
    workflowId,
    startedAt,
  } satisfies WorkflowInflightEnvelope);
}

/**
 * Insert a provisional `is_slow = 0` wait (`slow_call` or `child_run`) before its threshold passes,
 * cancelling any un-held orphan waiting row on the same `(scope, stepKey)` so retries never collide.
 */
export function startProvisionalWaitTx(
  t: Agent,
  attempt: LiveWorkflowAttempt,
  spec: ParkedWaitSpec,
  now = Date.now(),
  options: { writeInflight?: boolean } = {},
): void {
  inTransaction(t, () => {
    const orphan = readWaitingRowByStep(t, attempt.scope, spec.stepKey);
    if (orphan && !t.heldCalls?.has(orphan.wait_id) && !t.liveChildWaiters?.has(orphan.wait_id)) {
      t.ctx.storage.sql.exec(
        `UPDATE workflow_waits SET status = 'cancelled', resolved_at = ?2, next_poll_at = NULL WHERE wait_id = ?1 AND status = 'waiting'`,
        orphan.wait_id,
        now,
      );
    }
    t.ctx.storage.sql.exec(
      `INSERT INTO workflow_waits (
         wait_id, workflow_id, scope, step_key, call_id, kind, tool_name, status, is_slow,
         actor, key_id, prompt_json, meta_json, created_at, slow_at, next_poll_at, expires_at
       ) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, 'waiting', 0, ?8, ?9, ?10, ?11, ?12, ?13, ?14, ?15)`,
      spec.waitId,
      attempt.workflowId,
      attempt.scope,
      spec.stepKey,
      spec.callId,
      spec.kind,
      spec.toolName ?? null,
      spec.actor ?? null,
      spec.keyId ?? null,
      spec.prompt ? JSON.stringify(spec.prompt) : null,
      spec.meta ? JSON.stringify(spec.meta) : null,
      now,
      spec.slowAt ?? null,
      spec.nextPollAt ?? null,
      spec.expiresAt,
    );
    if (options.writeInflight) {
      const inflightJson = buildWaitInflightEnvelopeJson(spec.kind, spec.waitId, attempt.workflowId, now);
      t.ctx.storage.sql.exec(
        `INSERT INTO step_cache (scope, step_key, result_json, created_at, call_id, delivery_seq, delivered_at)
           VALUES (?1, ?2, ?3, ?4, ?5, NULL, NULL)
           ON CONFLICT(scope, step_key) DO UPDATE SET
             result_json = excluded.result_json,
             created_at = excluded.created_at,
             call_id = COALESCE(excluded.call_id, step_cache.call_id),
             delivery_seq = NULL,
             delivered_at = NULL
           WHERE json_extract(step_cache.result_json, '$.__camelrun_wf_inflight_v1__') = 1`,
        attempt.scope,
        spec.stepKey,
        inflightJson,
        now,
        spec.callId,
      );
      attempt.stepCache?.noteExternalWrite(spec.stepKey, inflightJson);
    }
    scheduleWorkflowWaitExpiryAlarmSync(t);
    scheduleWorkflowCallTimerAlarmSync(t);
    if (spec.kind === "slow_call") {
      ensureWorkflowActiveJobSync(t, now);
    }
  });
}

/**
 * Cancel an inline/provisional wait row when a call finishes before its threshold or upgrades to Class A.
 */
export function cancelProvisionalWaitTx(
  t: Agent,
  waitId: string,
  scope: string,
  stepKey: string,
  now = Date.now(),
  opts: { deleteWaitInflight?: boolean } = {},
): boolean {
  let cancelled = false;
  inTransaction(t, () => {
    const upd = t.ctx.storage.sql.exec(
      `UPDATE workflow_waits
          SET status = 'cancelled', resolved_at = ?2, next_poll_at = NULL
        WHERE wait_id = ?1 AND status = 'waiting'`,
      waitId,
      now,
    );
    cancelled = upd.rowsWritten > 0;
    if (opts.deleteWaitInflight) {
      t.ctx.storage.sql.exec(
        `DELETE FROM step_cache
          WHERE scope = ?1 AND step_key = ?2
            AND json_extract(result_json, '$.__camelrun_wf_inflight_v1__') = 1
            AND (json_extract(result_json, '$.waitId') = ?3 OR json_extract(result_json, '$.kind') = 'slow_call')`,
        scope,
        stepKey,
        waitId,
      );
    }
    if (cancelled) {
      scheduleWorkflowWaitExpiryAlarmSync(t);
      scheduleWorkflowCallTimerAlarmSync(t);
      cancelWorkflowActiveJobIfIdle(t);
    }
  });
  return cancelled;
}

/**
 * Shorten `slow_at` on waiting inline `child_run` waits when a `wf.map` pool finishes launching all
 * items (`tail park`, B-H4), and return wait IDs whose `slow_at` is already due.
 */
export function shortenChildWaitSlowAtTx(
  t: Agent,
  workflowId: string,
  callIds: readonly number[],
  thresholdMs: number,
  now = Date.now(),
): { dueWaitIds: string[] } {
  if (callIds.length === 0 || !Number.isFinite(thresholdMs) || thresholdMs <= 0) return { dueWaitIds: [] };
  const callSet = new Set(callIds);
  const dueWaitIds: string[] = [];
  inTransaction(t, () => {
    const rows = t.ctx.storage.sql
      .exec<WorkflowWaitRow>(
        `SELECT * FROM workflow_waits
          WHERE workflow_id = ?1 AND status = 'waiting' AND kind = 'child_run' AND is_slow = 0 AND slow_at IS NOT NULL`,
        workflowId,
      )
      .toArray();
    let changed = false;
    for (const row of rows) {
      if (row.call_id === null || !callSet.has(row.call_id) || row.slow_at === null) continue;
      if (!t.liveChildWaiters?.has(row.wait_id)) continue;
      const meta = parseWaitMeta(row.meta_json);
      const startedAt = typeof meta?.startedAt === "number" ? meta.startedAt : row.created_at;
      const candidateSlowAt = startedAt + thresholdMs;
      const nextSlowAt = Math.min(row.slow_at, candidateSlowAt);
      if (row.slow_at !== nextSlowAt) {
        t.ctx.storage.sql.exec(
          `UPDATE workflow_waits SET slow_at = ?2 WHERE wait_id = ?1 AND status = 'waiting' AND is_slow = 0`,
          row.wait_id,
          nextSlowAt,
        );
        changed = true;
      }
      if (nextSlowAt <= now) {
        dueWaitIds.push(row.wait_id);
      }
    }
    if (changed) {
      scheduleWorkflowCallTimerAlarmSync(t);
    }
  });
  return { dueWaitIds };
}

function buildPendingSpecFromRow(row: WorkflowWaitRow, meta: WorkflowWaitMeta | undefined): ParkedWaitSpec {
  return {
    waitId: row.wait_id,
    stepKey: row.step_key,
    callId: row.call_id,
    kind: row.kind,
    ...(row.tool_name ? { toolName: row.tool_name } : {}),
    actor: row.actor,
    keyId: row.key_id,
    ...(parseJsonObject(row.prompt_json) ? { prompt: parseJsonObject(row.prompt_json) } : {}),
    ...(meta ? { meta } : {}),
    isSlow: true,
    slowAt: row.slow_at,
    nextPollAt: row.next_poll_at,
    expiresAt: row.expires_at,
    emitInputRequiredOutbox: false,
  };
}

function promoteWaitRowToSlowTx(
  t: Agent,
  row: WorkflowWaitRow,
  startedAt: number,
  now: number,
): boolean {
  const upd = t.ctx.storage.sql.exec(
    `UPDATE workflow_waits SET is_slow = 1 WHERE wait_id = ?1 AND status = 'waiting' AND is_slow = 0`,
    row.wait_id,
  );
  if (upd.rowsWritten === 0) return false;
  const inflightJson = buildWaitInflightEnvelopeJson(row.kind, row.wait_id, row.workflow_id, startedAt);
  t.ctx.storage.sql.exec(
    `INSERT INTO step_cache (scope, step_key, result_json, created_at, call_id, delivery_seq, delivered_at)
       VALUES (?1, ?2, ?3, ?4, ?5, NULL, NULL)
       ON CONFLICT(scope, step_key) DO UPDATE SET
         result_json = excluded.result_json,
         created_at = excluded.created_at,
         call_id = COALESCE(excluded.call_id, step_cache.call_id),
         delivery_seq = NULL,
         delivered_at = NULL
       WHERE json_extract(step_cache.result_json, '$.__camelrun_wf_inflight_v1__') = 1
          OR json_extract(step_cache.result_json, '$.__camelrun_wf_resume_tool_v1__') = 1`,
    row.scope,
    row.step_key,
    inflightJson,
    now,
    row.call_id,
  );
  const wf = t.ctx.storage.sql
    .exec<{ attempt_epoch: number | null; status: string }>(
      `SELECT attempt_epoch, status FROM workflow_runs WHERE id = ?1 LIMIT 1`,
      row.workflow_id,
    )
    .toArray()[0];
  const liveAttempt = getLiveAttempt(t, row.workflow_id);
  const meta = parseWaitMeta(row.meta_json);
  if (
    wf &&
    wf.status === "running" &&
    liveAttempt &&
    !liveAttempt.parked &&
    !liveAttempt.idled &&
    !liveAttempt.finished &&
    liveAttempt.epoch === Number(wf.attempt_epoch ?? 1)
  ) {
    liveAttempt.stepCache?.noteExternalWrite(row.step_key, inflightJson);
    liveAttempt.pendingParks.set(row.wait_id, buildPendingSpecFromRow(row, meta));
  }
  return true;
}

function reconcileOneEvictedWaitTx(
  t: Agent,
  row: WorkflowWaitRow,
  now: number,
  wakeIds: Set<string>,
  suppressRunningWake: boolean,
): void {
  const wf = t.ctx.storage.sql
    .exec<{ status: string; code: string | null }>(
      `SELECT status, code FROM workflow_runs WHERE id = ?1 LIMIT 1`,
      row.workflow_id,
    )
    .toArray()[0];
  if (!wf || wf.status === "stopped" || wf.status === "completed" || wf.status === "failed") {
    t.ctx.storage.sql.exec(
      `UPDATE workflow_waits SET status = 'cancelled', resolved_at = ?2, next_poll_at = NULL WHERE wait_id = ?1 AND status = 'waiting'`,
      row.wait_id,
      now,
    );
    return;
  }

  if (row.kind === "child_run") {
    // Un-parked (`is_slow = 0`) child_run wait lost its in-memory waiter on DO restart: cancel the stale row
    // so replay re-enters `delegate`/`wf.run`/`wf.agent` and reattaches via deterministic idempotencyKey.
    if (row.is_slow === 0 && !t.liveChildWaiters?.has(row.wait_id)) {
      t.ctx.storage.sql.exec(
        `UPDATE workflow_waits SET status = 'cancelled', resolved_at = ?2, next_poll_at = NULL WHERE wait_id = ?1 AND status = 'waiting'`,
        row.wait_id,
        now,
      );
      t.ctx.storage.sql.exec(
        `DELETE FROM step_cache
          WHERE scope = ?1 AND step_key = ?2
            AND json_extract(result_json, '$.__camelrun_wf_inflight_v1__') = 1
            AND json_extract(result_json, '$.waitId') = ?3`,
        row.scope,
        row.step_key,
        row.wait_id,
      );
      if (wf.status === "parked" && wf.code !== null && shouldWakeWorkflowWaveTx(t, row.workflow_id)) {
        t.ctx.storage.sql.exec(
          `UPDATE workflow_runs SET status = 'running' WHERE id = ?1 AND status = 'parked'`,
          row.workflow_id,
        );
        ensureWorkflowActiveJobSync(t, now);
        wakeIds.add(row.workflow_id);
      }
    }
    return;
  }

  if (row.kind !== "slow_call" || t.heldCalls?.has(row.wait_id)) {
    return;
  }

  const meta = parseWaitMeta(row.meta_json);
  const promotedOrParked =
    row.is_slow === 1 || wf.status === "parked" || (row.slow_at !== null && row.slow_at <= now);
  if (!promotedOrParked) {
    // Evicted BEFORE `slow_at` (`is_slow = 0` while `running`): cancel provisional wait row; mutating `wf.tool`
    // and `wf.bash` without `retryOnResume` still fail closed via their `step_cache` inflight markers.
    t.ctx.storage.sql.exec(
      `UPDATE workflow_waits SET status = 'cancelled', resolved_at = ?2, next_poll_at = NULL WHERE wait_id = ?1 AND status = 'waiting'`,
      row.wait_id,
      now,
    );
    return;
  }

  if (meta?.idempotent === true) {
    t.ctx.storage.sql.exec(
      `UPDATE workflow_waits SET status = 'cancelled', resolved_at = ?2, next_poll_at = NULL WHERE wait_id = ?1 AND status = 'waiting'`,
      row.wait_id,
      now,
    );
    t.ctx.storage.sql.exec(
      `DELETE FROM step_cache
        WHERE scope = ?1 AND step_key = ?2
          AND json_extract(result_json, '$.__camelrun_wf_inflight_v1__') = 1`,
      row.scope,
      row.step_key,
    );
    if (wf.status === "parked" && wf.code !== null && shouldWakeWorkflowWaveTx(t, row.workflow_id)) {
      const updated = suppressRunningWake
        ? t.ctx.storage.sql.exec(
            `UPDATE workflow_runs SET status = 'running' WHERE id = ?1 AND status = 'parked'`,
            row.workflow_id,
          )
        : t.ctx.storage.sql.exec(
            `UPDATE workflow_runs SET status = 'running', attempt_epoch = COALESCE(attempt_epoch, 1) + 1 WHERE id = ?1 AND status = 'parked'`,
            row.workflow_id,
          );
      if (updated.rowsWritten > 0) {
        ensureWorkflowActiveJobSync(t, now);
        wakeIds.add(row.workflow_id);
      }
    }
    return;
  }

  const tool = row.tool_name ?? "tool";
  const settled = settleWorkflowWaitTx(
    t,
    row.wait_id,
    "resolved",
    () => ({
      kind: "error",
      code: "workflow_step_interrupted",
      message: `Workflow step '${tool}' (${row.wait_id}) was interrupted by a Durable Object restart while in flight (outcomeKnown: false)`,
      properties: {
        error: "workflow_step_interrupted",
        code: "workflow_step_interrupted",
        tool,
        ...(row.call_id !== null ? { callId: row.call_id } : {}),
        stepKey: row.step_key,
        outcomeKnown: false,
      },
    }),
    now,
    { deferExpiryAlarm: true, suppressWake: suppressRunningWake },
  );
  if (settled.wakeWorkflowId) {
    wakeIds.add(settled.wakeWorkflowId);
  }
}

/**
 * Resolve every waiting `slow_call` row whose in-memory `t.heldCalls` handle is missing on cold start (`B-M1`),
 * failing closed with `workflow_step_interrupted` unless owner config declared it idempotent (`tools[].idempotent`
 * or `mcpServers[].idempotentTools` / `readOnlyTools`).
 */
export function reconcileEvictedSlowCallsTx(
  t: Agent,
  now = Date.now(),
  opts: { suppressRunningWake?: boolean } = {},
): Set<string> {
  const wakeIds = new Set<string>();
  const rows = t.ctx.storage.sql
    .exec<WorkflowWaitRow>(
      `SELECT * FROM workflow_waits
        WHERE status = 'waiting' AND (kind = 'slow_call' OR (kind = 'child_run' AND is_slow = 0))
        ORDER BY created_at ASC, rowid ASC`,
    )
    .toArray();
  if (rows.length === 0) return wakeIds;

  inTransaction(t, () => {
    for (const row of rows) {
      reconcileOneEvictedWaitTx(t, row, now, wakeIds, Boolean(opts.suppressRunningWake));
    }
    scheduleWorkflowWaitExpiryAlarmSync(t);
    scheduleWorkflowCallTimerAlarmSync(t);
    scheduleMcpTaskPollAlarmSync(t);
    cancelWorkflowActiveJobIfIdle(t);
  });
  return wakeIds;
}

/**
 * Promote overdue inline `slow_call` and `child_run` waits when `WF_CALL_TIMER_JOB` fires, or immediately
 * reconcile if the held handle is gone due to DO eviction (`B-M1`).
 */
export async function processDueWorkflowCallTimers(
  t: Agent,
  wakeWorkflow?: WorkflowWakeLauncher,
): Promise<number> {
  if (t.destroying || !t.sqlReady) return 0;
  const now = Date.now();
  const due = t.ctx.storage.sql
    .exec<WorkflowWaitRow>(
      `SELECT * FROM workflow_waits
        WHERE status = 'waiting' AND is_slow = 0 AND slow_at IS NOT NULL AND slow_at <= ?1
        ORDER BY slow_at ASC, rowid ASC`,
      now,
    )
    .toArray();
  if (due.length === 0) {
    inTransaction(t, () => {
      scheduleWorkflowCallTimerAlarmSync(t);
    });
    await t.alarmJobs.rearm().catch(() => {});
    return 0;
  }

  const promotedSlowCallbacks: Array<() => void> = [];
  const childWaitersToPark: Array<{ waitId: string; park: (waitId: string) => void }> = [];
  const wakeIds = new Set<string>();
  let processed = 0;

  inTransaction(t, () => {
    for (const row of due) {
      if (row.kind === "slow_call") {
        const held = t.heldCalls?.get(row.wait_id);
        if (held) {
          if (promoteWaitRowToSlowTx(t, row, held.startedAt, now)) {
            processed++;
            ensureWorkflowActiveJobSync(t, now);
            if (held.onPromotedSlow) promotedSlowCallbacks.push(held.onPromotedSlow);
          }
        } else {
          reconcileOneEvictedWaitTx(t, row, now, wakeIds, false);
          processed++;
        }
        continue;
      }
      if (row.kind === "child_run") {
        const waiter = t.liveChildWaiters?.get(row.wait_id);
        if (waiter) {
          if (promoteWaitRowToSlowTx(t, row, waiter.startedAt, now)) {
            t.liveChildWaiters?.delete(row.wait_id);
            processed++;
            childWaitersToPark.push({ waitId: row.wait_id, park: waiter.park });
          }
        } else {
          reconcileOneEvictedWaitTx(t, row, now, wakeIds, false);
          processed++;
        }
      }
    }
    scheduleWorkflowCallTimerAlarmSync(t);
    scheduleWorkflowWaitExpiryAlarmSync(t);
    scheduleMcpTaskPollAlarmSync(t);
  });

  // Trigger parked transitions synchronously so `onIdle` runs in this turn and tears down the VM cleanly.
  for (const cb of promotedSlowCallbacks) cb();
  for (const cw of childWaitersToPark) cw.park(cw.waitId);

  await t.alarmJobs.rearm().catch(() => {});
  if (wakeWorkflow && wakeIds.size > 0) {
    await Promise.all(
      [...wakeIds].map((wfId) =>
        wakeWorkflow(t, wfId).catch((err) => {
          console.error(
            "workflow wake after call timer reconcile failed",
            wfId,
            err instanceof Error ? err.message : String(err),
          );
        }),
      ),
    );
  }
  return processed;
}

/** Collect waiting `child_run` child agent IDs so explicit workflow cancel can abort them cleanly. */
export function listWaitingChildAgentsTx(t: Agent, workflowId: string): string[] {
  const rows = t.ctx.storage.sql
    .exec<{ meta_json: string | null }>(
      `SELECT meta_json FROM workflow_waits WHERE workflow_id = ?1 AND status = 'waiting' AND kind = 'child_run'`,
      workflowId,
    )
    .toArray();
  const ids = new Set<string>();
  for (const r of rows) {
    const meta = parseWaitMeta(r.meta_json);
    if (typeof meta?.childAgentId === "string" && meta.childAgentId) {
      ids.add(meta.childAgentId);
    }
  }
  return [...ids];
}

/** Abort every host-held external call and in-memory child waiter belonging to `workflowId` (or `"*"` for all). */
export function abortHeldCallsForWorkflow(t: Agent, workflowId: string | "*", reason = "Workflow stopped"): number {
  let aborted = 0;
  for (const [waitId, held] of [...(t.heldCalls?.entries() ?? [])]) {
    if (workflowId !== "*" && held.workflowId !== workflowId) continue;
    t.heldCalls?.delete(waitId);
    held.abortController.abort(apiError("workflow_stopped", reason));
    aborted++;
  }
  for (const [waitId, waiter] of [...(t.liveChildWaiters?.entries() ?? [])]) {
    if (workflowId !== "*" && waiter.workflowId !== workflowId) continue;
    t.liveChildWaiters?.delete(waitId);
    waiter.abort(apiError("workflow_stopped", reason));
    aborted++;
  }
  cancelWorkflowActiveJobIfIdle(t);
  return aborted;
}

/** Record an early ChildRunSettled payload when a child finishes before the parent registers its wait row. */
function bufferRecentChildSettlement(
  t: Agent,
  signalName: string,
  signalKey: string,
  payload: Record<string, unknown>,
): void {
  if (!t.recentChildSettlements) return;
  const mapKey = `${signalName}\0${signalKey}`;
  const now = Date.now();
  t.recentChildSettlements.delete(mapKey);
  t.recentChildSettlements.set(mapKey, { payload, at: now });
  if (t.recentChildSettlements.size > RECENT_CHILD_SETTLEMENT_MAX) {
    for (const [k, entry] of t.recentChildSettlements) {
      if (now - entry.at > RECENT_CHILD_SETTLEMENT_TTL_MS || t.recentChildSettlements.size > RECENT_CHILD_SETTLEMENT_MAX) {
        t.recentChildSettlements.delete(k);
        if (t.recentChildSettlements.size <= RECENT_CHILD_SETTLEMENT_MAX) break;
      }
    }
  }
}

/** Consume any already-arrived ChildRunSettled payload matching `signals`. */
export function consumeRecentChildSettlement(
  t: Agent,
  signals: ReadonlyArray<{ signal: string; key: string }>,
): { signalName: string; signalKey: string; payload: Record<string, unknown> } | null {
  if (!t.recentChildSettlements) return null;
  const now = Date.now();
  for (const sig of signals) {
    const mapKey = `${sig.signal}\0${sig.key}`;
    const cached = t.recentChildSettlements.get(mapKey);
    if (!cached) continue;
    t.recentChildSettlements.delete(mapKey);
    if (now - cached.at <= RECENT_CHILD_SETTLEMENT_TTL_MS) {
      return { signalName: sig.signal, signalKey: sig.key, payload: cached.payload };
    }
  }
  return null;
}

function findWaitingChildSignalRows(t: Agent, signalName: string, signalKey: string): WorkflowWaitRow[] {
  const rows = t.ctx.storage.sql
    .exec<WorkflowWaitRow>(
      `SELECT * FROM workflow_waits WHERE status = 'waiting' AND kind = 'child_run' ORDER BY created_at ASC, rowid ASC`,
    )
    .toArray();
  const matched: WorkflowWaitRow[] = [];
  for (const row of rows) {
    const meta = parseWaitMeta(row.meta_json);
    if (meta?.signals?.some((s) => s.signal === signalName && s.key === signalKey)) {
      matched.push(row);
    }
  }
  return matched;
}

async function resolveMatchedChildWaitRow(
  t: Agent,
  row: WorkflowWaitRow,
  signalName: string,
  signalKey: string,
  payload: Record<string, unknown>,
  wakeWorkflow?: WorkflowWakeLauncher,
  onBeforeResolveTx?: (sql: SqlStorage) => void,
): Promise<"delivered" | "duplicate" | "closed"> {
  const waiter = row.is_slow === 0 ? t.liveChildWaiters?.get(row.wait_id) : undefined;
  if (waiter) {
    let settledLive = false;
    const now = Date.now();
    inTransaction(t, () => {
      onBeforeResolveTx?.(t.ctx.storage.sql);
      const upd = t.ctx.storage.sql.exec(
        `UPDATE workflow_waits
            SET status = 'resolved', resolved_at = ?2, next_poll_at = NULL, answer_json = ?3
          WHERE wait_id = ?1 AND status = 'waiting' AND is_slow = 0`,
        row.wait_id,
        now,
        JSON.stringify(payload),
      );
      if (upd.rowsWritten > 0) {
        settledLive = true;
        t.liveChildWaiters?.delete(row.wait_id);
        scheduleWorkflowWaitExpiryAlarmSync(t);
        scheduleWorkflowCallTimerAlarmSync(t);
      }
    });
    if (settledLive) {
      waiter.resolve({
        signalName,
        signalKey,
        state: { kind: "value", value: payload },
      });
      await t.alarmJobs.rearm().catch(() => {});
      return "delivered";
    }
  }

  const meta = parseWaitMeta(row.meta_json);
  const outcome: WaitOutcome = {
    kind: "resume_tool",
    resume: {
      source: "child_signal",
      at: Date.now(),
      childSignal: {
        signalName,
        signalKey,
        state: { kind: "value", value: payload },
        ...(meta?.checkpoint !== undefined ? { checkpoint: meta.checkpoint } : {}),
        ...(meta?.memos !== undefined ? { memos: meta.memos } : {}),
      },
    },
  };
  const resolved = await resolveWorkflowWait(t, row.wait_id, outcome, {
    answerJson: JSON.stringify(payload),
    wakeWorkflow,
    onBeforeCommitTx: onBeforeResolveTx,
  });
  return resolved.status;
}

/**
 * Deliver a child-run or delegate-slot signal (`ChildRunSettled` / `DelegateSlotAvailable`) to
 * either a live inline workflow waiter (`is_slow = 0`) or a parked `child_run` wait (`is_slow = 1`).
 */
export async function deliverWorkflowChildSignal(
  t: Agent,
  signalName: string,
  signalKey: string,
  payload: Record<string, unknown>,
  wakeWorkflow?: WorkflowWakeLauncher,
): Promise<"delivered" | "duplicate" | "not_found"> {
  const matched = findWaitingChildSignalRows(t, signalName, signalKey);
  if (matched.length === 0) {
    if (signalName === ChildRunSettled.name && t.activeWorkflows.size > 0) {
      bufferRecentChildSettlement(t, signalName, signalKey, payload);
      return "delivered";
    }
    return "not_found";
  }

  let anyDelivered = false;
  let anyDuplicate = false;
  for (const row of matched) {
    const status = await resolveMatchedChildWaitRow(t, row, signalName, signalKey, payload, wakeWorkflow);
    if (status === "delivered") anyDelivered = true;
    else if (status === "duplicate") anyDuplicate = true;
  }
  return anyDelivered ? "delivered" : anyDuplicate ? "duplicate" : "not_found";
}

/** Promote a `task_id = 0` workflow `delegate_slots` wait through `workflow_waits`. */
export async function deliverWorkflowDelegateSlot(
  t: Agent,
  slotId: string,
  wakeWorkflow?: WorkflowWakeLauncher,
): Promise<"delivered" | "closed" | "not_found"> {
  const matched = findWaitingChildSignalRows(t, DelegateSlotAvailable.name, slotId);
  if (matched.length === 0) {
    const slotRow = t.ctx.storage.sql
      .exec<{ state: string }>(`SELECT state FROM delegate_slots WHERE slot_id = ?1 LIMIT 1`, slotId)
      .toArray()[0];
    return slotRow ? "closed" : "not_found";
  }
  const payload = { slotId, at: Date.now() };
  let anyDelivered = false;
  for (const row of matched) {
    const status = await resolveMatchedChildWaitRow(
      t,
      row,
      DelegateSlotAvailable.name,
      slotId,
      payload,
      wakeWorkflow,
      (sql) => {
        sql.exec(`UPDATE delegate_slots SET state = 'running' WHERE slot_id = ?1 AND state = 'promoting'`, slotId);
      },
    );
    if (status === "delivered") anyDelivered = true;
  }
  return anyDelivered ? "delivered" : "closed";
}

/** Wake a live or parked `wf.agent` (`child_run`) wait when a host-local run settles. */
export async function deliverWorkflowHostRunSettled(
  t: Agent,
  runId: string,
  status: string,
  wakeWorkflow?: WorkflowWakeLauncher,
): Promise<"delivered" | "not_found"> {
  return (await deliverWorkflowChildSignal(t, ChildRunSettled.name, runId, { runId, status, at: Date.now() }, wakeWorkflow)) === "delivered"
    ? "delivered"
    : "not_found";
}
