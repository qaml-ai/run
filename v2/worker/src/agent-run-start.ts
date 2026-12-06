import { getAgentStub } from "./agent/shared.ts";
import { randomId } from "./crypto.ts";
import { DEFAULT_MODEL_ID } from "./model-ids.ts";
import { getTenantStub } from "./tenant-rpc.ts";
import { ApiError, type Env, type RunRecord, type StartRunHints, type StartRunInput } from "./types.ts";

/** What `TenantDO.authorizeAndPrepareRun` (or OAuth slot prep) returns that a run start needs. */
export interface PreparedRun {
  agentId: string;
  balanceUsd?: number;
  billing?: StartRunHints["prefetchedBilling"];
  defaultModel?: string;
  slotAcquired?: boolean;
  prefetchedProvider?: StartRunHints["prefetchedProvider"];
  runAdmitted?: boolean;
}

export type RunCredentials =
  | { kind: "tenant" | "agent"; tenantId: string; tokenHash: string; agentId?: string }
  | { kind: "oauth"; tenantId: string; grantId: string };

type StartFn = (stub: ReturnType<typeof getAgentStub>, hints: StartRunHints) => Promise<RunRecord>;

async function prepareCredsRun(
  env: Env,
  creds: RunCredentials,
  idOrKey: string,
  body: StartRunInput,
  preacquireRunId?: string,
): Promise<PreparedRun> {
  const tenantStub = getTenantStub(env, creds.tenantId);
  if (creds.kind !== "oauth") {
    return tenantStub.authorizeAndPrepareRun({
      credKind: creds.kind,
      tokenHash: creds.tokenHash,
      agentIdFromToken: creds.kind === "agent" ? creds.agentId : undefined,
      idOrKey,
      defaultModel: env.DEFAULT_MODEL ?? DEFAULT_MODEL_ID,
      ...(body.keyScope !== undefined ? { keyScopeOverride: body.keyScope?.trim() || null } : {}),
      operation: "run",
      includeProviderCredentials: true,
      preacquireRunId,
    });
  }
  const entry = await tenantStub.resolveAgent(idOrKey);
  if (!entry) throw new ApiError(404, "agent_not_found", `Agent '${idOrKey}' not found`);
  if (!preacquireRunId) {
    const profile = await tenantStub.getProfile();
    return {
      agentId: entry.id,
      balanceUsd: profile?.balanceUsd,
      defaultModel: profile?.effectiveDefaultModel ?? profile?.defaultModel,
    };
  }
  const lease = await tenantStub.acquireSlot(preacquireRunId, entry.id);
  return {
    agentId: entry.id,
    slotAcquired: true,
    balanceUsd: lease.balanceUsd,
    defaultModel: lease.defaultModel,
  };
}

/**
 * Starts a run prepared by `authorizeAndPrepareRun` (`POST /v2/agents/:idOrKey/runs` and Managed Agents) or
 * prepares and starts one directly from `RunCredentials` (`tenant`, `agent`, or `oauth`), releasing any slot on error.
 */
export async function startPreparedRun(
  env: Env, ctx: Pick<ExecutionContext, "waitUntil">, tenantId: string,
  prep: PreparedRun, preacquireRunId: string | undefined, start: StartFn,
): Promise<RunRecord>;
export async function startPreparedRun(
  env: Env, ctx: Pick<ExecutionContext, "waitUntil">, creds: RunCredentials,
  idOrKey: string, body: StartRunInput,
): Promise<RunRecord>;
export async function startPreparedRun(
  env: Env,
  ctx: Pick<ExecutionContext, "waitUntil">,
  tenantOrCreds: string | RunCredentials,
  prepOrIdOrKey: PreparedRun | string,
  runIdOrBody: string | StartRunInput | undefined,
  start?: StartFn,
): Promise<RunRecord> {
  const fromCreds = typeof tenantOrCreds !== "string";
  const body = fromCreds ? (runIdOrBody as StartRunInput) : undefined;
  const tenantId = fromCreds ? tenantOrCreds.tenantId : tenantOrCreds;
  const preacquireRunId = fromCreds
    ? body!.whileRunning !== "steer" ? randomId("run", 8) : undefined
    : (runIdOrBody as string | undefined);
  const prep = fromCreds
    ? await prepareCredsRun(env, tenantOrCreds, prepOrIdOrKey as string, body!, preacquireRunId)
    : (prepOrIdOrKey as PreparedRun);
  const startFn: StartFn = fromCreds ? (stub, hints) => stub.startRun(body!, hints) : start!;

  try {
    return await startFn(getAgentStub(env, prep.agentId), {
      runId: preacquireRunId,
      preacquiredSlot: Boolean(prep.slotAcquired),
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
