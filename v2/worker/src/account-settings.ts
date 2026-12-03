import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import { legacy, runLegacy } from "./api/support.ts";
import { BadRequestError } from "./effect/errors.ts";
import { assertMockModelAllowed, isMockModel } from "./lib/runtime-env.ts";
import { assertModelNotRetired } from "./model-availability.ts";
import { Models } from "./models.ts";
import { expandModelAlias } from "./pi/models.ts";
import type { TenantDO } from "./tenant-do.ts";
import { getTenantStub, isMissingRpcMethod } from "./tenant-rpc.ts";
import { accountSettingsPatch, ApiError, type Env } from "./types.ts";

const SetupState = Schema.NullOr(Schema.Literals(["skipped", "done"]));

export const SettingsPatch = Schema.Struct({
  defaultModel: Schema.optionalKey(Schema.NullOr(Schema.String)),
  setup: Schema.optionalKey(SetupState),
});
export const SettingsView = Schema.Struct({
  agents: Schema.Struct({ followDefault: Schema.Number, ownModel: Schema.Number, ownModelInKeySet: Schema.Number }),
  defaultModel: Schema.NullOr(Schema.String),
  platformDefaultModel: Schema.String,
  effectiveDefaultModel: Schema.String,
  starterCreditModel: Schema.optionalKey(Schema.String),
  defaultModelAvailable: Schema.optionalKey(Schema.Boolean),
  defaultModelUnavailableReason: Schema.optionalKey(Schema.String),
  // Older TenantDOs omit these fields during a rollout.
  setup: Schema.optionalKey(SetupState),
  firstApiKeyRunAt: Schema.optionalKey(Schema.NullOr(Schema.Number)),
});

type Settings = Awaited<ReturnType<TenantDO["getSettings"]>>;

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

function settingsService(models: Models["Service"]) {
  const unavailableReason = Effect.fn("AccountSettings.unavailableReason")(function*(env: Env, tenantId: string, model: string) {
    if (isMockModel(model)) {
      return yield* legacy(() => assertMockModelAllowed(env, model, () => getTenantStub(env, tenantId).mockModelsAllowed())).pipe(
        Effect.as(undefined),
        Effect.catchTag("BadRequestError", (error) =>
          error.code === "mock_model_disabled" ? Effect.succeed(error.code) : Effect.fail(error)),
      );
    }
    const id = model === "camelrun/fast" || model === "camelrun/strong" ? expandModelAlias(model, env) : model;
    const row = (yield* models.list(env, tenantId)).find(m => m.id === id);
    if (!row) return "model_not_found";
    return row.available ? undefined : row.unavailableReason ?? "model_unavailable";
  });

  const withAvailability = Effect.fn("AccountSettings.withAvailability")(function*(
    env: Env, tenantId: string, { defaultModelBlockedByStarterCredit, ...settings }: Settings, catalogChecked = false,
  ) {
    if (defaultModelBlockedByStarterCredit) return { ...settings, defaultModelAvailable: false, defaultModelUnavailableReason: "starter_credit_only" };
    if (catalogChecked) return { ...settings, defaultModelAvailable: true };
    return yield* unavailableReason(env, tenantId, settings.defaultModel ?? settings.effectiveDefaultModel).pipe(
      Effect.map(reason => ({ ...settings, defaultModelAvailable: !reason, ...(reason && { defaultModelUnavailableReason: reason }) })),
      Effect.catchCause(() => Effect.as(Effect.logWarning("Account settings model availability check failed"), settings)),
    );
  });

  return {
    get: Effect.fn("AccountSettings.get")(function*(env: Env, tenantId: string) {
      const settings = yield* legacy(() =>
        getTenantStub(env, tenantId).getSettings().catch(error => settingsRpcError(error, "getSettings")));
      return yield* withAvailability(env, tenantId, settings);
    }),
    update: Effect.fn("AccountSettings.update")(function*(env: Env, tenantId: string, body: unknown) {
      const patch = yield* legacy(() => accountSettingsPatch(body));
      if (patch.defaultModel === "camelrun/default") {
        return yield* new BadRequestError({ code: "invalid_request", message: "Use null to follow the platform default." });
      }
      if (patch.defaultModel) {
        // A retired default would fail every agent that follows it: refused with the replacement, never swapped for it.
        yield* legacy(() => assertModelNotRetired(patch.defaultModel, env));
        const reason = yield* unavailableReason(env, tenantId, patch.defaultModel);
        if (reason === "model_not_found" || reason === "mock_model_disabled") {
          return yield* new BadRequestError({ code: reason, message: `Model '${patch.defaultModel}' is not available to this account` });
        }
        if (reason) {
          return yield* new BadRequestError({
            code: "model_unavailable", message: `Model '${patch.defaultModel}' is unavailable`, unavailableReason: reason,
          });
        }
      }
      const settings = yield* legacy(() => {
        const tenant = getTenantStub(env, tenantId);
        return patch.setup !== undefined
          ? tenant.patchSettings(patch).catch(error =>
            settingsRpcError(error, "patchSettings", "Saving setup isn't available on this account yet. Try again later today."))
          : tenant.updateSettings(patch).catch(error => settingsRpcError(error, "updateSettings"));
      });
      return yield* withAvailability(env, tenantId, settings, Boolean(patch.defaultModel));
    }),
  };
}

export class AccountSettings extends Context.Service<AccountSettings, ReturnType<typeof settingsService>>()("camelrun/AccountSettings") {
  static readonly layer = Layer.effect(this, Effect.map(Models, settingsService)).pipe(Layer.provide(Models.layer));
}

export async function getAccountSettings(env: Env, tenantId: string) {
  return runLegacy(AccountSettings.use((settings) => settings.get(env, tenantId)).pipe(Effect.provide(AccountSettings.layer)));
}

export async function updateAccountSettings(env: Env, tenantId: string, body: unknown) {
  return runLegacy(AccountSettings.use((settings) => settings.update(env, tenantId, body)).pipe(Effect.provide(AccountSettings.layer)));
}
