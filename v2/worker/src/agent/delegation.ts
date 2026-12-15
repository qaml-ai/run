// AgentDO child runs and parent notifications.
// Moved verbatim from the AgentDO class: each function takes the instance as `t` (see ./context.ts).
import type { Agent } from "./context.ts";
import { ChildRunSettled } from "../pi/park-signals.ts";
import { deliverDueParentNotifications, enqueueParentNotification, hasParentNotifications, type ParentDeliveryOutcome, type ParentNotification } from "../pi/parent-notify-outbox.ts";
import { mapWithConcurrency } from "../lib/reliable.ts";
import { ApiError, type RunRecord } from "../types.ts";
import { cmaSessionIdOfKey, cmaThreadIdOfHandle } from "../compat/anthropic/webhook-events.ts";
import { armDeliveryAlarmAndDrain, enqueueCmaWebhooksInTx } from "./delivery.ts";
import { getAgentStub, isParentWaitSettled } from "./shared.ts";
import { materializeRunRecord, materializeRunRecordOrNull } from "./runs.ts";
import { deliverWorkflowChildSignal } from "./workflows.ts";

/** Register `parent` for a run this agent already has (`wait_agent`): returns the run's current record. */
export async function watchChildRun(t: Agent, runId: string, parent: { agentId: string; taskId: number; tenantId: string }): Promise<RunRecord> {
  t.ensureSql();
  const cfg = t.requireConfig();
  if (parent.tenantId !== cfg.tenantId) {
    throw new ApiError(403, "cross_tenant_delegation", "A parent agent may only watch runs within its own tenant");
  }
  const rec = materializeRunRecord(t, runId);
  // A run that already settled is answered by this return value; nothing will signal the parent.
  if (!isParentWaitSettled(rec.status)) watchRunForParent(t, rec.id, parent, cfg.tenantId);
  return rec;
}

export function watchRunForParent(t: Agent, runId: string, parent: { agentId: string; taskId: number }, tenantId: string): void {
  t.mayHaveParentNotifications = true;
  enqueueParentNotification(t.ctx.storage.sql, {
    runId,
    parentTaskId: parent.taskId,
    parentAgentId: parent.agentId,
    tenantId,
  });
  // The run may already be settled: deliver now, and keep an alarm for the retry.
  t.ctx.waitUntil(drainParentNotifications(t));
  t.ctx.waitUntil(t.scheduleNextAlarm());
}

export function parkedWaitsExist(t: Agent): boolean {
  if (!t.mayHaveParkedWaits) return false;
  const found = t.ctx.storage.sql.exec(`SELECT 1 FROM parked_waits LIMIT 1`).toArray().length > 0;
  t.mayHaveParkedWaits = found;
  return found;
}

export function parentNotificationsExist(t: Agent): boolean {
  if (!t.mayHaveParentNotifications) return false;
  const found = hasParentNotifications(t.ctx.storage.sql);
  t.mayHaveParentNotifications = found;
  return found;
}

export function drainParentNotifications(t: Agent, now = Date.now()): Promise<void> {
  if (t.destroying || !t.sqlReady) return Promise.resolve();
  if (t.parentNotifyDrain) return t.parentNotifyDrain;
  if (!parentNotificationsExist(t)) return Promise.resolve();
  const generation = t.storageGeneration;
  const stopping = () => t.destroying || t.storageGeneration !== generation;
  const work = deliverDueParentNotifications(
    t.ctx.storage.sql,
    now,
    (row) => deliverParentNotification(t, row),
    stopping,
  )
    .catch((error) => {
      console.warn("Parent notification drain failed", error instanceof Error ? error.message : String(error));
    })
    .finally(() => {
      t.parentNotifyDrain = null;
      if (!stopping()) void t.scheduleNextAlarm();
    });
  t.parentNotifyDrain = work;
  return work;
}

async function deliverParentNotification(t: Agent, row: ParentNotification): Promise<ParentDeliveryOutcome> {
  const cfg = t.requireConfig();
  return getAgentStub(t.env, row.parentAgentId).deliverChildRunSettled({
    tenantId: row.tenantId,
    parentTaskId: row.parentTaskId,
    runId: row.runId,
    childAgentId: cfg.id,
    status: row.status,
  });
}

/** Read current usage even for spawn_agent without wait_agent. Keep prompts and outputs inside the child. */
export async function childRunUsage(t: Agent, runId: string) {
  t.ensureSql();
  const run = materializeRunRecordOrNull(t, runId);
  if (!run) return { status: "unavailable" as const, costUsd: null };
  // A batched follower mirrors the executing run's usage.
  return { status: run.status, costUsd: run.batchedInto ? 0 : run.usage.costUsd };
}

/** V2-L55. Delegates have no delegation tools, so this one level is the whole delegate tree. */
export async function getRunChildren(t: Agent, runId: string, costUsd: number) {
  t.ensureSql();
  // Before child_runs, only the last result on a handle survives. Never reattribute a linked follow-up.
  const links = t.ctx.storage.sql.exec<{ agentId: string; agentKey: string; runId: string }>(
    `SELECT agentId, agentKey, runId FROM (
       SELECT c.child_agent_id AS agentId, c.child_agent_key AS agentKey, r.run_id AS runId, r.rowid AS seq
         FROM child_runs r JOIN children c ON c.id = r.handle_id WHERE r.parent_run_id = ?1
       UNION ALL
       SELECT child_agent_id, child_agent_key, json_extract(result_json, '$.id'), -rowid
         FROM children WHERE parent_run_id = ?1 AND workflow_run_id IS NULL
           AND NOT EXISTS (SELECT 1 FROM child_runs WHERE handle_id = children.id)
     ) WHERE runId IS NOT NULL ORDER BY seq`, runId,
  ).toArray();
  const children = await mapWithConcurrency(links, 6, async link => ({
    ...link, ...await getAgentStub(t.env, link.agentId).childRunUsage(link.runId),
  }));
  const treeCostUsd = children.some(c => c.costUsd === null) ? null
    : Number(children.reduce((sum, c) => sum + c.costUsd!, costUsd).toFixed(8));
  return { children, treeCostUsd };
}

/**
 * The child agents this agent delegated to (its `children` table), oldest first: what the OpenAI facade shows as a
 * session's subagents. `result` is the last run record (or handle) the delegate tools recorded for the child.
 */
export async function listChildAgents(t: Agent, limit = 1000): Promise<Array<{
    id: string;
    childAgentId: string;
    childAgentKey: string;
    parentRunId: string | null;
    status: string;
    result: unknown;
    workflowRunId: string | null;
  }>> {
  t.ensureSql();
  return t.ctx.storage.sql
    .exec<{ id: string; child_agent_id: string; child_agent_key: string; parent_run_id: string | null; status: string; result_json: string | null; workflow_run_id: string | null }>(
      "SELECT id, child_agent_id, child_agent_key, parent_run_id, status, result_json, workflow_run_id FROM children ORDER BY rowid LIMIT ?1",
      Math.max(1, Math.min(1000, Math.floor(limit))),
    )
    .toArray()
    .map((r) => ({
      id: r.id,
      childAgentId: r.child_agent_id,
      childAgentKey: r.child_agent_key,
      parentRunId: r.parent_run_id,
      status: r.status,
      result: r.result_json ? (JSON.parse(r.result_json) as unknown) : null,
      workflowRunId: r.workflow_run_id ?? null,
    }));
}

/**
 * Marks a delegated child handle as `archived` in the parent's `children` table so follow-up `send_message` calls
 * refuse to wake it. Returns whether a row matched.
 */
export async function archiveChildAgent(t: Agent, handleId: string): Promise<boolean> {
  t.ensureSql();
  return t.ctx.storage.sql.exec("UPDATE children SET status = 'archived' WHERE id = ?1", handleId).rowsWritten > 0;
}

/**
 * Parent side of the outbox: a child run settled, so signal the parked tool call that waits for it.
 *
 * Nothing in pi authenticates a signal, so this does: the message must name this agent's own tenant and a child this
 * agent created (its `children` table, written before the child run starts). A child of another tenant, or an
 * agent that was never delegated to, is `rejected`. Idempotent: pi answers `duplicate` to a second delivery.
 */
export async function deliverChildRunSettled(t: Agent, msg: {
    tenantId: string;
    parentTaskId: number;
    runId: string;
    childAgentId: string;
    status: string;
  }): Promise<ParentDeliveryOutcome> {
  t.ensureSql();
  const cfg = t.readConfigOrNull();
  if (!cfg || t.destroying) return "not_found";
  if (msg.tenantId !== cfg.tenantId) return "rejected";
  if (!Number.isInteger(msg.parentTaskId) || msg.parentTaskId < 0) return "rejected";
  const handle = t.ctx.storage.sql
    .exec<{ id: string }>(`SELECT id FROM children WHERE child_agent_id = ?1 ORDER BY rowid DESC LIMIT 1`, msg.childAgentId)
    .toArray()[0]?.id;
  const wfWaitAuth =
    !handle && msg.parentTaskId === 0
      ? t.ctx.storage.sql
          .exec<{ wait_id: string }>(
            `SELECT wait_id FROM workflow_waits
              WHERE status = 'waiting'
                AND kind = 'child_run'
                AND json_extract(meta_json, '$.childAgentId') = ?1
              LIMIT 1`,
            msg.childAgentId,
          )
          .toArray()[0]?.wait_id
      : undefined;
  if (!handle && !wfWaitAuth) return "rejected";
  const payload = {
    runId: msg.runId,
    childAgentId: msg.childAgentId,
    status: msg.status,
    at: Date.now(),
  };
  const result =
    msg.parentTaskId === 0
      ? await deliverWorkflowChildSignal(t, ChildRunSettled.name, msg.runId, payload)
      : await t.ensurePiEngine().deliverSignal(msg.parentTaskId, ChildRunSettled, msg.runId, payload);
  const sessionId = cmaSessionIdOfKey(cfg.key);
  if (sessionId && handle && result === "delivered" && isParentWaitSettled(msg.status)) {
    // A coordinator told its child's run settled: the child thread is idle (Managed Agents `session.thread_idled`).
    if (enqueueCmaWebhooksInTx(t, cfg.tenantId, [
      { type: "session.thread_idled", id: sessionId, extra: { session_thread_id: cmaThreadIdOfHandle(handle) } },
    ])) {
      await armDeliveryAlarmAndDrain(t);
    }
  }
  return result === "invalid" ? "rejected" : result;
}
