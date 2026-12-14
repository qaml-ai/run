import { assertMockModelAllowed, isMockModel } from "./lib/runtime-env.ts";
import { assertModelNotRetired, expandModelAlias } from "./model-ids.ts";
import { listV2Models } from "./models.ts";
import type { TenantDO } from "./tenant-do.ts";
import { callTenantRpcOrPending, getTenantStub } from "./tenant-rpc.ts";
import { parseAccountSettingsPatch } from "./lib/run-limits.ts";
import { ApiError, type Env } from "./types.ts";

async function unavailableReason(env: Env, tenantId: string, model: string) {
  if (isMockModel(model)) {
    try {
      await assertMockModelAllowed(env, model, () => getTenantStub(env, tenantId).mockModelsAllowed());
    } catch (error) {
      if (error instanceof ApiError && error.code === "mock_model_disabled") return error.code;
      throw error;
    }
    return undefined;
  }
  const id = model.startsWith("camelrun/") ? expandModelAlias(model, env) : model;
  const row = (await listV2Models(env, tenantId)).find(m => m.id === id);
  if (!row) return "model_not_found";
  return row.available ? undefined : row.unavailableReason ?? "model_unavailable";
}

type Settings = Awaited<ReturnType<TenantDO["getSettings"]>>;

async function withAvailability(env: Env, tenantId: string, { defaultModelBlockedByStarterCredit, ...settings }: Settings, catalogChecked = false) {
  if (defaultModelBlockedByStarterCredit) return { ...settings, defaultModelAvailable: false, defaultModelUnavailableReason: "starter_credit_only" };
  if (catalogChecked) return { ...settings, defaultModelAvailable: true };
  try {
    const reason = await unavailableReason(env, tenantId, settings.defaultModel ?? settings.effectiveDefaultModel);
    return { ...settings, defaultModelAvailable: !reason, ...(reason && { defaultModelUnavailableReason: reason }) };
  } catch {
    return settings;
  }
}

export async function getAccountSettings(env: Env, tenantId: string) {
  const settings = await getTenantStub(env, tenantId).getSettings();
  return withAvailability(env, tenantId, settings);
}

export async function updateAccountSettings(env: Env, tenantId: string, body: unknown) {
  const patch = parseAccountSettingsPatch(body);
  if (patch.defaultModel === "camelrun/default") {
    throw new ApiError(400, "invalid_request", "Use null to follow the platform default.");
  }
  if (patch.defaultModel) {
    // A retired default would fail every agent that follows it: refused with the replacement, never swapped for it.
    assertModelNotRetired(patch.defaultModel, env);
    const reason = await unavailableReason(env, tenantId, patch.defaultModel);
    if (reason === "model_not_found" || reason === "mock_model_disabled") {
      throw new ApiError(400, reason, `Model '${patch.defaultModel}' is not available to this account`);
    }
    if (reason) {
      throw new ApiError(400, "model_unavailable", `Model '${patch.defaultModel}' is unavailable`, { unavailableReason: reason });
    }
  }
  const tenant = getTenantStub(env, tenantId);
  // An older patchSettings would acknowledge the write and silently discard webProviders.
  const settings = patch.runLimits !== undefined
    ? await callTenantRpcOrPending("patchRunLimitsSettings", () => tenant.patchRunLimitsSettings(patch))
    : patch.webProviders === undefined ? await tenant.patchSettings(patch)
    : await callTenantRpcOrPending("patchWebSettings", () => tenant.patchWebSettings(patch));
  return withAvailability(env, tenantId, settings, Boolean(patch.defaultModel));
}
