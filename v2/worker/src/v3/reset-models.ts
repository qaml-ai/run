import { getAgentStub } from "../agent/shared.ts";
import { apiError } from "../lib/error-codes.ts";
import { mapWithConcurrency } from "../lib/reliable.ts";
import { retirementOf } from "../model-ids.ts";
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
  await mapWithConcurrency(rows, 6, async ({ id, model, target, parent, differs, needsChoice }) => {
    if (model === null) return skips.push({ id, reason: "session_not_found" });
    if (!parent) return skips.push({ id, reason: "agent_not_found" });
    // Match session creation even when PATCH retained the marker alongside a model.
    if (needsChoice) return skips.push({ id, reason: "model_required" });
    if (!differs) return skips.push({ id, reason: "already_default" });
    if (dryRun) { wouldSwitch++; return; }
    try {
      const selected = typeof target === "string" ? target.trim() : "";
      const follow = requestsDefaultModel(selected);
      const result = await getAgentStub(env, id).updateModelIfIdle(follow ? defaultModel : retirementOf(selected)?.replacement ?? selected, model, undefined, follow);
      if (result.changed) switched++;
      else skips.push({ id, reason: "already_default" });
    } catch (error) {
      const reason = v3ErrorCode(extractApiError(error)?.code ?? "internal_error");
      (["session_busy", "session_deleting", "model_changed"].includes(reason) ? skips : failures).push({ id, reason });
    }
  });
  return { requested: rows.length, matched: rows.filter(r => r.parent && r.differs).length,
    switched, wouldSwitch, skipped: skips.length, failed: failures.length, skips, failures, nextCursor };
}
