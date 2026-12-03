import { assertMockModelAllowed, isMockModel } from "./lib/runtime-env.ts";
import { assertModelNotRetired } from "./model-availability.ts";
import { listV2Models } from "./models.ts";
import { expandModelAlias } from "./pi/models.ts";
import type { TenantDO } from "./tenant-do.ts";
import { getTenantStub, isMissingRpcMethod } from "./tenant-rpc.ts";
import { accountSettingsPatch, ApiError, type Env } from "./types.ts";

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
  const id = model === "camelrun/fast" || model === "camelrun/strong" ? expandModelAlias(model, env) : model;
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

function settingsRpcError(
  error: unknown,
  method: string,
  message = "Account settings aren't available on this account yet. Try again later today.",
): never {
  if (isMissingRpcMethod(error, method)) {
    throw new ApiError(503, "settings_unavailable", message);
  }
  throw error;
}

export async function getAccountSettings(env: Env, tenantId: string) {
  const settings = await getTenantStub(env, tenantId).getSettings().catch(error => settingsRpcError(error, "getSettings"));
  return withAvailability(env, tenantId, settings);
}

export async function updateAccountSettings(env: Env, tenantId: string, body: unknown) {
  const patch = accountSettingsPatch(body);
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
  const settings = patch.setup !== undefined
    ? await tenant.patchSettings(patch).catch(error =>
      settingsRpcError(error, "patchSettings", "Saving setup isn't available on this account yet. Try again later today."))
    : await tenant.updateSettings(patch).catch(error => settingsRpcError(error, "updateSettings"));
  return withAvailability(env, tenantId, settings, Boolean(patch.defaultModel));
}
