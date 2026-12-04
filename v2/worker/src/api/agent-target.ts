import { getAgentStub } from "../agent-do.ts";
import { parseRequestCredentials, type ParsedRequestCredentials } from "../auth.ts";
import { DEFAULT_MODEL_ID } from "../pi/models.ts";
import { getTenantStub } from "../tenant-do.ts";
import { ApiError, type Env } from "../types.ts";

type PrepareRunParams = Parameters<ReturnType<typeof getTenantStub>["authorizeAndPrepareRun"]>[0];

export function prepareAgentRun(
  env: Env,
  creds: ParsedRequestCredentials,
  idOrKey: string,
  operation: NonNullable<PrepareRunParams["operation"]>,
  options: Pick<PrepareRunParams, "includeProviderCredentials" | "keyScopeOverride" | "preacquireRunId"> = {
    includeProviderCredentials: false,
  },
) {
  return getTenantStub(env, creds.tenantId).authorizeAndPrepareRun({
    credKind: creds.kind,
    tokenHash: creds.kind === "admin" ? undefined : creds.tokenHash,
    agentIdFromToken: creds.kind === "agent" ? creds.agentId : undefined,
    idOrKey,
    defaultModel: env.DEFAULT_MODEL ?? DEFAULT_MODEL_ID,
    operation,
    ...options,
  });
}

export async function getAgentTarget(
  env: Env,
  req: Request,
  idOrKey: string,
  operation: "read" | "run" | "input" | "admin",
  allowQueryToken = false,
  allowAdmin = false,
) {
  const creds = await parseRequestCredentials(env, req, { allowQueryToken, allowAdmin });
  if (!creds.tenantId.trim()) throw new ApiError(400, "invalid_request", "X-Tenant-Id is required");
  const prep = await prepareAgentRun(env, creds, idOrKey, operation);
  return {
    auth: prep.auth,
    agentId: prep.agentId,
    balanceUsd: prep.balanceUsd,
    modelIndexUpdates: prep.modelIndexUpdates,
    defaultModel: prep.defaultModel,
    stub: getAgentStub(env, prep.agentId),
  };
}
