import * as z from "zod";
import { configOverrides } from "./lib/config-overrides.ts";
import { apiError } from "./lib/error-codes.ts";
import { assertModelNotRetired, parsePiModelRef } from "./model-ids.ts";
import { callTenantRpcOrPending, getTenantStub } from "./tenant-rpc.ts";
import type { Env } from "./types.ts";

export async function experiment(env: Env, tenantId: string, action: string, id?: string, input?: unknown) {
  const tenant = getTenantStub(env, tenantId);
  if (action === "create") {
    const parsed = z.strictObject({
      agentKey: z.string().trim().min(1),
      candidatePercent: z.number().min(0).max(100),
      candidate: z.unknown(),
    }).safeParse(input);
    if (!parsed.success) throw apiError("invalid_request", "Supply agentKey, candidate and candidatePercent (0–100)");
    const candidate = configOverrides(parsed.data.candidate, "experiment");
    if (!Object.keys(candidate).length) throw apiError("invalid_request", "Supply a non-empty candidate patch");
    if (candidate.model) {
      assertModelNotRetired(candidate.model, env);
      parsePiModelRef(candidate.model, env);
    }
    return callTenantRpcOrPending("experiment", () => tenant.experiment(action, undefined, { ...parsed.data, candidate }));
  }
  if (!id && action !== "list") throw apiError("invalid_request", "Supply an experiment id");
  return callTenantRpcOrPending("experiment", () => tenant.experiment(action, id));
}
