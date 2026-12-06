import { getAgentStub } from "./agent/shared.ts";
import { getTenantStub } from "./tenant-rpc.ts";
import type { Env, RunRecord, StartRunHints } from "./types.ts";

/** What `TenantDO.authorizeAndPrepareRun` returns that a run start needs. */
export interface PreparedRun {
  agentId: string;
  balanceUsd: number;
  billing?: StartRunHints["prefetchedBilling"];
  defaultModel?: string;
  slotAcquired: boolean;
  prefetchedProvider: StartRunHints["prefetchedProvider"];
  runAdmitted?: boolean;
}

/**
 * Starts a run that `authorizeAndPrepareRun` prepared (`POST /v2/agents/:idOrKey/runs` and the Managed Agents facade):
 * passes the prefetched slot, provider and balance to the agent, and releases the slot if the agent refuses the run.
 */
export async function startPreparedRun(
  env: Env,
  ctx: Pick<ExecutionContext, "waitUntil">,
  tenantId: string,
  prep: PreparedRun,
  preacquireRunId: string | undefined,
  start: (stub: ReturnType<typeof getAgentStub>, hints: StartRunHints) => Promise<RunRecord>,
): Promise<RunRecord> {
  try {
    return await start(getAgentStub(env, prep.agentId), {
      runId: preacquireRunId,
      preacquiredSlot: prep.slotAcquired,
      defaultModel: prep.defaultModel,
      prefetchedProvider: prep.prefetchedProvider,
      prefetchedBilling: prep.billing,
      prefetchedBalanceUsd: prep.balanceUsd,
      ...(prep.runAdmitted && preacquireRunId ? { runAdmitted: true } : {}),
    });
  } catch (err) {
    if (prep.slotAcquired && preacquireRunId) {
      ctx.waitUntil(getTenantStub(env, tenantId).releaseSlot(preacquireRunId).catch(() => {}));
    }
    throw err;
  }
}
