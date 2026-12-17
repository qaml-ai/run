import type { getAgentStub } from "../agent/shared.ts";
import { isInteractiveWorkflowWait } from "../lib/codemode-park-policy.ts";
import { isMissingRpcMethod } from "../tenant-rpc.ts";
import { sessionStatus, STATUS, type SessionStatus } from "./model.ts";

type StatusReader = Pick<ReturnType<typeof getAgentStub>,
  "getSessionStatus" | "getDeletion" | "getRunState" | "listWorkflows" | "getWorkflowWaits">;

// A live object may stay on pre-v3 code for a day during a deferred rollout. Its run window
// contains every open run. Read-only workflow snapshots never resume interrupted work.
export async function liveSessionStatus(stub: StatusReader): Promise<SessionStatus> {
  try {
    return await stub.getSessionStatus();
  } catch (err) {
    if (!isMissingRpcMethod(err, "getSessionStatus")) throw err;
  }
  if (await stub.getDeletion()) return STATUS.deleting;
  const { runs } = await stub.getRunState();
  if (runs.some(r => !r.batchedInto && r.status === "running")) return STATUS.active;
  let waiting = runs.some(r => !r.batchedInto && r.status === "input_required");
  const blocked = new Set((await stub.getWorkflowWaits({ interactiveOnly: true }))
    .filter(isInteractiveWorkflowWait).map(w => w.workflowId));
  for (const status of ["running", "parked", "idle"] as const) {
    let cursor: string | undefined;
    do {
      const page = await stub.listWorkflows({ status, cursor, readOnly: true });
      for (const workflow of page.workflows) {
        if (status !== "idle" && !blocked.has(workflow.workflowId)) return STATUS.active;
        waiting = true;
      }
      cursor = page.nextCursor;
    } while (cursor);
  }
  return sessionStatus({ running: false, waiting, queued: runs.some(r => r.status === "queued") });
}
