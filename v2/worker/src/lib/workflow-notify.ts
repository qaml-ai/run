/**
 * What a workflow puts on its agent's outbox (`app_webhook_deliveries`) when its status changes, written in the same
 * SQLite transaction as the status:
 *
 * - **`notify.webhook`** (lib/task-notify.ts): one signed `task.completed`, `task.failed` or `task.cancelled` when the
 *   workflow ends, and `task.idle` each time it pauses at its budget (`budgetUsd` reached; raise it with
 *   `POST .../resume`). `data.taskId` is the workflow's handle, `workflow:<agentKey>:<workflowId>`.
 * - **The wake turn** of a background workflow started from inside a run (`run_workflow` with `wait: false`): a
 *   follow-up turn on the agent with the outcome, and one per budget pause (since 2026-12-11). Until 2026-12-10 it was started with `ctx.waitUntil(...).catch()`
 *   after the status was written, so an eviction in between (or a busy tenant answering 429) lost it without a trace.
 *   Now it is an outbox row delivered with retries; the turn's idempotency key (`wfwake:<workflowId>`) makes a
 *   redelivery start nothing new.
 */
import type { Agent } from "../agent/context.ts";
import type { WorkflowRecord } from "../workflows.ts";
import { boundedJson, taskNotifyMessage, TASK_NOTIFY_TEXT_MAX } from "./task-notify.ts";

export const workflowTaskId = (agentKey: string, workflowId: string): string => `workflow:${agentKey}:${workflowId}`;

/** The outbox message of a wake turn (agent/delivery.ts delivers it on the agent itself). */
export interface WorkflowWakeTurnMessage {
  kind: "workflow_wake_turn";
  tenantId: string;
  workflowId: string;
  prompt: string;
  /** The turn's idempotency key (absent on rows from before 2026-12-11: the terminal key). */
  idempotencyKey?: string;
}

/** The idempotency key of a workflow's wake turn: a redelivered message finds the run it already started. */
export const workflowWakeIdempotencyKey = (workflowId: string): string => `wfwake:${workflowId}`;

/** A budget pause's wake key: the spend at the pause tells pauses apart (as the idle notification's event id does). */
const idleWakeSuffix = (record: WorkflowRecord): string => `idle_${Math.round((record.costUsd ?? 0) * 1e6)}`;

/** What `task.*` event a workflow status is, or null (running). */
export function workflowNotifyStatus(status: WorkflowRecord["status"]): "completed" | "failed" | "cancelled" | "idle" | null {
  switch (status) {
    case "completed": return "completed";
    case "failed": return "failed";
    case "stopped": return "cancelled";
    case "idle": return "idle";
    default: return null;
  }
}

/** `data` of a workflow notification: the handle, status, cost and a bounded result or error (GET has the rest). */
export function workflowNotifyPayload(input: {
  agentId: string; agentKey: string; record: WorkflowRecord; budgetUsd?: number | null;
}): Record<string, unknown> {
  const { record } = input;
  const status = workflowNotifyStatus(record.status) ?? record.status;
  const result = boundedJson(record.result);
  const err = record.error;
  return {
    taskId: workflowTaskId(input.agentKey, record.workflowId),
    kind: "workflow",
    status,
    agentId: input.agentId,
    agentKey: input.agentKey,
    workflowId: record.workflowId,
    ...(record.name ? { name: record.name } : {}),
    costUsd: record.costUsd ?? 0,
    ...(status === "idle" && typeof input.budgetUsd === "number" ? { budgetUsd: input.budgetUsd } : {}),
    ...(status === "completed"
      ? result !== undefined ? { result } : record.result !== undefined && record.result !== null ? { resultTruncated: true } : {}
      : {}),
    ...(err ? { error: { code: err.code, message: err.message.length > 500 ? `${err.message.slice(0, 499)}…` : err.message } } : {}),
  };
}

/** The wake turn's prompt: what the agent learns about its background workflow. */
export function workflowWakePrompt(record: WorkflowRecord): string {
  const label = `Workflow ${record.workflowId}${record.name ? ` (${record.name})` : ""}`;
  if (record.status === "completed") {
    return `${label} completed (cost: $${(record.costUsd ?? 0).toFixed(4)}). Result: ${JSON.stringify(record.result ?? null).slice(0, 4000)}`;
  }
  if (record.status === "stopped") return `${label} was stopped.`;
  if (record.status === "idle") {
    return `${label} paused at its budget ($${(record.costUsd ?? 0).toFixed(4)} spent) until resumed with a higher budgetUsd or stopped.`;
  }
  return `${label} failed (${record.error?.code ?? "workflow_failed"}): ${record.error?.message ?? "unknown error"}`;
}

interface WorkflowNotifyState {
  notifyWebhook?: string | null;
  notifyOnComplete?: boolean;
  budgetUsd?: number | null;
}

function readNotifyState(t: Agent, workflowId: string): WorkflowNotifyState | null {
  const row = t.ctx.storage.sql
    .exec<{ state_json: string | null }>(`SELECT state_json FROM workflow_runs WHERE id = ?1`, workflowId)
    .toArray()[0];
  if (!row?.state_json) return null;
  try {
    const parsed = JSON.parse(row.state_json) as unknown;
    return parsed && typeof parsed === "object" ? (parsed as WorkflowNotifyState) : null;
  } catch {
    return null;
  }
}

/**
 * Writes the outbox rows for `record`'s new status: the `notify.webhook` event (terminal and idle statuses), and with
 * `wake` the wake turn (when the workflow asked for one). Synchronous, for the caller's transaction with the status
 * write. Returns whether it wrote a row: the caller then arms the delivery alarm (agent/delivery.ts
 * `armDeliveryAlarmAndDrain`, awaited before an async caller returns). An idle event's id carries the spend, so each
 * pause is its own event and a repeated write of the same pause adds nothing.
 */
export function queueWorkflowOutbox(t: Agent, record: WorkflowRecord, opts: { notify: boolean; wake: boolean }): boolean {
  if (t.destroying || !t.sqlReady) return false;
  const cfg = t.readConfigOrNull();
  if (!cfg) return false;
  const state = readNotifyState(t, record.workflowId);
  if (!state) return false;
  const sql = t.ctx.storage.sql;
  let queued = false;
  const status = workflowNotifyStatus(record.status);
  if (opts.notify && status && typeof state.notifyWebhook === "string" && state.notifyWebhook) {
    const payload = workflowNotifyPayload({ agentId: cfg.id, agentKey: cfg.key, record, budgetUsd: state.budgetUsd ?? null });
    const suffix = status === "idle" ? `_${Math.round((record.costUsd ?? 0) * 1e6)}` : "";
    const message = taskNotifyMessage(cfg.tenantId, state.notifyWebhook, `task.${status}`, `evt_task_${record.workflowId}_${status}${suffix}`, payload);
    sql.exec(
      "INSERT OR IGNORE INTO app_webhook_deliveries (id, message_json, next_attempt_at, required) VALUES (?, ?, ?, 0)",
      message.eventId, JSON.stringify(message), message.createdAt,
    );
    queued = true;
  }
  if (opts.wake && state.notifyOnComplete === true && status !== null) {
    // Each budget pause wakes the agent once too (its own row and turn key); the terminal outcome once.
    const suffix = status === "idle" ? `_${idleWakeSuffix(record)}` : "";
    const message: WorkflowWakeTurnMessage = {
      kind: "workflow_wake_turn",
      tenantId: cfg.tenantId,
      workflowId: record.workflowId,
      prompt: workflowWakePrompt(record).slice(0, TASK_NOTIFY_TEXT_MAX * 4),
      idempotencyKey: `${workflowWakeIdempotencyKey(record.workflowId)}${suffix ? `:${suffix.slice(1)}` : ""}`,
    };
    sql.exec(
      "INSERT OR IGNORE INTO app_webhook_deliveries (id, message_json, next_attempt_at, required) VALUES (?, ?, ?, 0)",
      `wfwake_${record.workflowId}${suffix}`, JSON.stringify(message), Date.now(),
    );
    queued = true;
  }
  return queued;
}

/** The outbox and envelope id of a workflow `task.input_required` notification. */
export const workflowInputRequiredEventId = (workflowId: string, waitId: string): string =>
  `evt_task_${workflowId}_input_required_${waitId}`;

/**
 * Enqueues a `task.input_required` webhook onto the agent's outbox when a background workflow
 * parks on an interactive wait (`ask_human`, approval, signed-MCP elicitation).
 * Must be called inside the caller's SQLite transaction with the wait/park commit.
 */
export function queueWorkflowInputRequiredOutbox(
  t: Agent,
  workflowId: string,
  wait: {
    waitId: string;
    kind: string;
    toolName?: string | null;
    prompt?: Record<string, unknown> | null;
    expiresAt: number;
  },
  opts?: { eventSuffix?: string },
): boolean {
  if (t.destroying || !t.sqlReady) return false;
  const cfg = t.readConfigOrNull();
  if (!cfg) return false;
  const state = readNotifyState(t, workflowId);
  if (!state || typeof state.notifyWebhook !== "string" || !state.notifyWebhook) return false;
  const prompt = wait.prompt ? boundedJson(wait.prompt, 4_000) : undefined;
  const payload: Record<string, unknown> = {
    taskId: workflowTaskId(cfg.key, workflowId),
    kind: "workflow",
    status: "input_required",
    agentId: cfg.id,
    agentKey: cfg.key,
    workflowId,
    input: {
      inputId: wait.waitId,
      waitId: wait.waitId,
      kind: wait.kind,
      ...(wait.toolName ? { tool: wait.toolName } : {}),
      ...(prompt !== undefined
        ? { prompt }
        : wait.prompt !== undefined && wait.prompt !== null
          ? { promptTruncated: true }
          : {}),
      expiresAt: wait.expiresAt,
    },
  };
  const suffix = opts?.eventSuffix ? `${wait.waitId}_${opts.eventSuffix}` : wait.waitId;
  const message = taskNotifyMessage(
    cfg.tenantId,
    state.notifyWebhook,
    "task.input_required",
    workflowInputRequiredEventId(workflowId, suffix),
    payload,
  );
  const res = t.ctx.storage.sql.exec(
    "INSERT OR IGNORE INTO app_webhook_deliveries (id, message_json, next_attempt_at, required) VALUES (?, ?, ?, 0)",
    message.eventId,
    JSON.stringify(message),
    message.createdAt,
  );
  return res.rowsWritten > 0;
}

/** `transactionSync` when the storage has it (unit tests stub storage with `sql` only). */
export function inTransaction<T>(t: Agent, fn: () => T): T {
  return typeof t.ctx.storage.transactionSync === "function" ? t.ctx.storage.transactionSync(fn) : fn();
}
