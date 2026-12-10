/**
 * Kill switch for a tenant's work (`POST /v2/cancel-all`, Hosted MCP `cancel_all`): every running swarm is cancelled
 * and every agent with a run holding a busy slot or waiting in the admission queue has its active and queued runs
 * aborted. Only the calling tenant's TenantDO is read, and only its swarms and agents are touched.
 *
 * Not stopped: runs paused on input_required (they spend nothing until answered; abort_agent or task_cancel stops
 * one), schedules (they start new runs later; delete_schedule), and voice calls. One call stops at most
 * `CANCEL_ALL_MAX_AGENTS` agents and `CANCEL_ALL_MAX_SWARMS` swarms; `more: true` says call again, with `cursor` (stateless
 * runs, `srun_*` leases, are not agents and end on their own).
 */
import { getAgentStub } from "./agent/shared.ts";
import { swarmDoName } from "./swarm/types.ts";
import { getTenantStub, isMissingRpcMethod } from "./tenant-rpc.ts";
import { ApiError, extractApiError, type Env } from "./types.ts";

/** Parallel stops per call: keeps one invocation's open subrequests modest (Workers allow 6 open connections each). */
const CANCEL_ALL_PARALLEL = 16;

export interface CancelAllResult {
  swarmsCancelled: string[];
  agentsStopped: Array<{ id: string; key: string | null; cancelledRunIds: string[] }>;
  runsCancelled: number;
  failures: Array<{ kind: "swarm" | "agent"; id: string; code: string }>;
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
    swarmsCancelled: [], agentsStopped: [], runsCancelled: 0, failures: [], more: work.more, cursor: work.agentCursor,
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
  await inBatches(work.agents, async (agent) => {
    try {
      const res = await getAgentStub(env, agent.id).abortRuns({ keepQueued: false });
      result.agentsStopped.push({ id: agent.id, key: agent.key, cancelledRunIds: res.cancelledRunIds });
      result.runsCancelled += res.cancelledRunIds.length;
    } catch (err) {
      const code = extractApiError(err)?.code ?? "error";
      // Deleted (or being deleted, as a finished swarm's workers are) since it was listed: nothing to stop.
      if (code !== "agent_not_found" && code !== "agent_not_initialized" && code !== "agent_deleting") result.failures.push({ kind: "agent", id: agent.id, code });
    }
  });
  return result;
}
