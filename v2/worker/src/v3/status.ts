import type { Agent } from "../agent/context.ts";
import { queuedRunSupersedingInput } from "../agent/runs.ts";
import { getWorkflowWaits } from "../agent/workflow-waits.ts";
import { isInteractiveWorkflowWait } from "../lib/codemode-park-policy.ts";
import { sessionStatus, STATUS, type SessionStatus } from "./model.ts";

// Read the authoritative open rows, including parked runs and work not yet reported to TenantDO.
// Background client tools have no pending turn and do not keep a settled session waiting.
export function readSessionStatus(t: Agent): SessionStatus {
  if (t.destroying) return STATUS.deleting;
  t.ensureSql();
  const sql = t.ctx.storage.sql;
  // A batched steer can still say "running" while its primary is blocked.
  const work = sql.exec<{ running: number; queued: number; waiting: number }>(`
    SELECT EXISTS (SELECT 1 FROM runs WHERE status = 'running' AND batched_into IS NULL) AS running,
           EXISTS (SELECT 1 FROM runs WHERE status = 'queued') AS queued,
           EXISTS (SELECT 1 FROM runs WHERE status = 'input_required' AND batched_into IS NULL) AS waiting
  `).one();
  let waiting = !!work.waiting;
  let running = !!work.running || (waiting && !!work.queued && !!queuedRunSupersedingInput(t));
  const open = sql.exec<{ id: string; status: string }>(
    "SELECT id, status FROM workflow_runs WHERE status IN ('running', 'parked', 'idle')",
  ).toArray();
  if (open.length) {
    const blocked = new Set(getWorkflowWaits(t, { interactiveOnly: true })
      .filter(isInteractiveWorkflowWait).map(wait => wait.workflowId));
    for (const workflow of open) {
      if (blocked.has(workflow.id) || workflow.status === "idle") waiting = true;
      else running = true;
    }
  }
  return sessionStatus({ waiting, running, queued: !!work.queued });
}
