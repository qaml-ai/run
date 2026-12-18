import { getAgentStub } from "../agent/shared.ts";
import { apiError } from "../lib/error-codes.ts";
import { mapWithConcurrency } from "../lib/reliable.ts";
import { requestsDefaultModel } from "../starter-credit.ts";
import { callTenantRpcOrPending, type getTenantStub } from "../tenant-rpc.ts";
import { extractApiError, type Env } from "../types.ts";
import { V3_SEGMENT, v3ErrorCode } from "./model.ts";

function valid(value: unknown): value is string {
  return typeof value === "string" && !!value.trim() && V3_SEGMENT.test(value);
}

export async function resetSessionModels(env: Env, tenant: ReturnType<typeof getTenantStub>, input: Record<string, unknown>) {
  const { ids, modelDiffers, agent, cursor, dryRun = false } = input;
  if (Object.keys(input).some(k => !["ids", "modelDiffers", "agent", "cursor", "dryRun"].includes(k))
    || typeof dryRun !== "boolean" || (cursor !== undefined && !valid(cursor))
    || (agent !== undefined && !valid(agent))
    || (ids !== undefined && (!Array.isArray(ids) || !ids.length || !ids.every(valid)))
    || (ids === undefined ? modelDiffers !== true : modelDiffers !== undefined || agent !== undefined)) {
    throw apiError("invalid_request", "Use nonempty ids or modelDiffers=true with optional agent, plus optional dryRun and cursor");
  }
  const selection = { ids: ids === undefined ? undefined : [...new Set<string>(ids)], agent, cursor };
  const { rows, defaultModel, nextCursor } = await callTenantRpcOrPending("sessionModelTargets", () => tenant.sessionModelTargets(selection));
  const skips: { id: string; reason: string }[] = [];
  const failures: typeof skips = [];
  let switched = 0, wouldSwitch = 0;
  await mapWithConcurrency(rows, 6, async ({ id, model, target, parent, differs }) => {
    if (model === null || !parent || !differs) {
      skips.push({ id, reason: model === null ? "session_not_found" : !parent ? "agent_not_found" : "already_default" });
      return;
    }
    if (dryRun) { wouldSwitch++; return; }
    try {
      const follow = requestsDefaultModel(target);
      const result = await getAgentStub(env, id).updateModelIfIdle(follow ? defaultModel : target!.trim(), model, undefined, follow);
      if (result.changed) switched++;
      else skips.push({ id, reason: "already_default" });
    } catch (error) {
      const reason = v3ErrorCode(extractApiError(error)?.code ?? "internal_error");
      (reason === "session_busy" || reason === "model_changed" ? skips : failures).push({ id, reason });
    }
  });
  return { requested: rows.length, matched: rows.filter(r => r.parent && r.differs).length,
    switched, wouldSwitch, skipped: skips.length, failed: failures.length, skips, failures, nextCursor };
}
