import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import type { HttpServerRequest } from "effect/http";
import { HttpApiBuilder, HttpApiEndpoint, HttpApiGroup, HttpApiSchema } from "effect/http-api";
import { AccountSettings, SettingsPatch, SettingsView } from "../../account-settings.ts";
import { WorkerEnv } from "../../effect/config.ts";
import { getTenantStub } from "../../tenant-rpc.ts";
import type { CamelRunApi } from "../contract.ts";
import { CamelRunAuthMiddleware, CurrentAuth, TenantScope } from "../middleware.ts";
import { apiErrors, json, legacy, readJson } from "../support.ts";

const Account = Schema.Struct({
  tenantId: Schema.String, tenant: Schema.String, name: Schema.String, balanceUsd: Schema.Number, tier: Schema.String,
  busyAgents: Schema.Struct({ active: Schema.Number, limit: Schema.Number }),
  defaultModel: Schema.String, accountDefaultModel: Schema.optionalKey(Schema.NullOr(Schema.String)),
  platformDefaultModel: Schema.optionalKey(Schema.String), starterCreditUsd: Schema.Number, starterCreditModel: Schema.String,
});

const MigrationNotice = Schema.Struct({
  entries: Schema.Array(Schema.Struct({
    v1Tenant: Schema.String, at: Schema.Number, creditUsd: Schema.Number, definitions: Schema.Number,
    agents: Schema.Number, schedules: Schema.Number, channels: Schema.Number,
    modelsToChoose: Schema.Array(Schema.String), secretsToReenter: Schema.Array(Schema.String), providerKeys: Schema.Array(Schema.String),
  })),
  dismissedAt: Schema.NullOr(Schema.Number),
});

const read = { scope: "tenant:read", disallowOAuth: true };

export const AccountGroup = HttpApiGroup.make("account").add(
  HttpApiEndpoint.get("me", "/v2/me", { success: Account, error: apiErrors(500) }).annotate(TenantScope, read),
  HttpApiEndpoint.get("settings", "/v2/settings", { success: SettingsView, error: apiErrors(500, 503) }).annotate(TenantScope, read),
  HttpApiEndpoint.patch("updateSettings", "/v2/settings", {
    payload: SettingsPatch, success: SettingsView, error: apiErrors(400, 500, 503),
  }).annotate(TenantScope, { scope: "*", disallowOAuth: true }),
  HttpApiEndpoint.get("migrationNotice", "/v2/me/v1-migration", {
    success: HttpApiSchema.WithHeaders(Schema.Struct({ notice: Schema.NullOr(MigrationNotice) }), {
      "cache-control": Schema.Literal("no-store"),
    }),
    error: apiErrors(500),
  }).annotate(TenantScope, { scope: "*" }),
  HttpApiEndpoint.post("dismissMigrationNotice", "/v2/me/v1-migration/dismiss", {
    success: Schema.Struct({ dismissed: Schema.Boolean }), error: apiErrors(500),
  }).annotate(TenantScope, { scope: "*" }),
).middleware(CamelRunAuthMiddleware);

export function accountHandlers(api: typeof CamelRunApi) {
  return HttpApiBuilder.group(api, "account", (handlers) => handlers
    .handleRaw("me", Effect.fn("Account.me")(function*() {
      const env = yield* WorkerEnv;
      const { tenantId } = yield* CurrentAuth;
      return json(yield* legacy(() => getTenantStub(env, tenantId).getMe()));
    }))
    .handleRaw("settings", Effect.fn("Account.settings")(function*() {
      const env = yield* WorkerEnv;
      const { tenantId } = yield* CurrentAuth;
      const settings = yield* AccountSettings;
      return json(yield* settings.get(env, tenantId));
    }))
    .handleRaw("updateSettings", Effect.fn("Account.updateSettings")(function*({ request }: { request: HttpServerRequest.HttpServerRequest }) {
      const env = yield* WorkerEnv;
      const { tenantId } = yield* CurrentAuth;
      const settings = yield* AccountSettings;
      const body = yield* legacy(() => readJson(request).catch(() => null));
      return json(yield* settings.update(env, tenantId, body));
    }))
    .handleRaw("migrationNotice", Effect.fn("Account.migrationNotice")(function*() {
      const env = yield* WorkerEnv;
      const { tenantId } = yield* CurrentAuth;
      const notice = yield* legacy(() => getTenantStub(env, tenantId).getV1MigrationNotice());
      return json({ notice: notice && !notice.dismissedAt && notice.entries.length ? notice : null }, 200, { "Cache-Control": "no-store" });
    }))
    .handleRaw("dismissMigrationNotice", Effect.fn("Account.dismissMigrationNotice")(function*() {
      const env = yield* WorkerEnv;
      const { tenantId } = yield* CurrentAuth;
      return json({ dismissed: yield* legacy(() => getTenantStub(env, tenantId).dismissV1MigrationNotice()) });
    })));
}
