/**
 * Kill switch for a tenant's work (`POST /v2/cancel-all`, Hosted MCP `cancel_all`): every running swarm is cancelled
 * and every agent with a run holding a busy slot or waiting in the admission queue, or with a durable workflow
 * (TenantDO `workflow_agents`: a workflow waiting on a step or paused at its budget holds no busy slot), has its open
 * workflows stopped (each notified once) and its active and queued runs aborted. Only the calling tenant's TenantDO
 * is read, and only its swarms and agents are touched.
 *
 * Not stopped: runs paused on input_required (they spend nothing until answered; abort_agent or task_cancel stops
 * one), schedules (they start new runs later; delete_schedule), and voice calls. One call stops at most
 * `CANCEL_ALL_MAX_AGENTS` agents and `CANCEL_ALL_MAX_SWARMS` swarms; `more: true` says call again, with `cursor` (stateless
 * runs, `srun_*` leases, are not agents and end on their own).
 */
import { getAgentStub } from "./agent/shared.ts";
import { workflowTaskId } from "./lib/workflow-notify.ts";
import { swarmDoName } from "./swarm/types.ts";
import { getTenantStub, isMissingRpcMethod } from "./tenant-rpc.ts";
import { ApiError, extractApiError, type Env } from "./types.ts";

/** Parallel stops per call: keeps one invocation's open subrequests modest (Workers allow 6 open connections each). */
const CANCEL_ALL_PARALLEL = 16;

export interface CancelAllResult {
  swarmsCancelled: string[];
  agentsStopped: Array<{ id: string; key: string | null; cancelledRunIds: string[] }>;
  runsCancelled: number;
  /** Workflow handles (workflow:<agentKey>:<id>) stopped. */
  workflowsCancelled: string[];
  failures: Array<{ kind: "swarm" | "agent" | "workflow"; id: string; code: string }>;
  more: boolean;
  /** With `more`: pass back as `cursor` so the next call continues after the agents this one reached. */
  cursor: string | null;
}

async function inBatches<T>(items: readonly T[], fn: (item: T) => Promise<void>): Promise<void> {
  for (let i = 0; i < items.length; i += CANCEL_ALL_PARALLEL) {
    await Promise.all(items.slice(i, i + CANCEL_ALL_PARALLEL).map(fn));
  }
}

export async function cancelAllTasks(env: Env, tenantId: string, opts: { cursor?: string } = {}): Promise<CancelAllResult> {
  const tenant = getTenantStub(env, tenantId);
  const work = await tenant.listActiveWork(opts.cursor ? { afterAgentId: opts.cursor } : {}).catch((err: unknown) => {
    if (isMissingRpcMethod(err, "listActiveWork")) {
      throw new ApiError(503, "do_update_pending", "cancel_all is rolling out on this account; retry shortly", { retryAfterSeconds: 5 });
    }
    throw err;
  });
  const result: CancelAllResult = {
    swarmsCancelled: [], agentsStopped: [], runsCancelled: 0, workflowsCancelled: [], failures: [], more: work.more, cursor: work.agentCursor,
  };
  // Swarms first: a cancelled swarm launches no new children while its agents are stopped below.
  await inBatches(work.swarmIds, async (swarmId) => {
    try {
      await getAgentStub(env, swarmDoName(tenantId, swarmId)).cancelSwarm(tenantId);
      result.swarmsCancelled.push(swarmId);
    } catch (err) {
      const code = extractApiError(err)?.code ?? "error";
      if (code !== "swarm_not_found") result.failures.push({ kind: "swarm", id: swarmId, code });
    }
  });
  const ignorable = (code: string) => code === "agent_not_found" || code === "agent_not_initialized" || code === "agent_deleting";
  const workflowsChecked: string[] = [];
  await inBatches(work.agents, async (agent) => {
    const stub = getAgentStub(env, agent.id);
    // Workflows before runs: a stopped workflow starts no new child runs.
    try {
      const ids = await stub.cancelOpenWorkflows();
      result.workflowsCancelled.push(...ids.map((id) => workflowTaskId(agent.key ?? agent.id, id)));
      workflowsChecked.push(agent.id);
    } catch (err) {
      const code = isMissingRpcMethod(err, "cancelOpenWorkflows") ? "do_update_pending" : extractApiError(err)?.code ?? "error";
      if (ignorable(code)) workflowsChecked.push(agent.id);
      else result.failures.push({ kind: "workflow", id: agent.id, code });
    }
    try {
      const res = await stub.abortRuns({ keepQueued: false });
      if (res.cancelledRunIds.length > 0) {
        result.agentsStopped.push({ id: agent.id, key: agent.key, cancelledRunIds: res.cancelledRunIds });
        result.runsCancelled += res.cancelledRunIds.length;
      }
    } catch (err) {
      const code = extractApiError(err)?.code ?? "error";
      // Deleted (or being deleted, as a finished swarm's workers are) since it was listed: nothing to stop.
      if (!ignorable(code)) result.failures.push({ kind: "agent", id: agent.id, code });
    }
  });
  // These agents have no open workflow left (unless one started after the listing, whose mark is newer).
  if (workflowsChecked.length && typeof work.listedAt === "number") await tenant.clearWorkflowAgents(workflowsChecked, work.listedAt);
  return result;
}
