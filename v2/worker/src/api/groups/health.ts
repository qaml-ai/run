import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import type { HttpServerRequest } from "effect/http";
import { HttpApiBuilder, HttpApiEndpoint, HttpApiGroup, HttpApiSchema } from "effect/http-api";
import { WorkerEnv } from "../../effect/config.ts";
import { DeepHealth } from "../../health-deep.ts";
import { DURABLE_TASK_ENGINES } from "../../lib/durable-task.ts";
import { toolIdentityKeys } from "../../tool-identity.ts";
import type { CamelRunApi } from "../contract.ts";
import { AdminAuthMiddleware } from "../middleware.ts";
import { apiErrors, json, legacy, optionalQuery, query } from "../support.ts";

const Healthy = Schema.Struct({ ok: Schema.Literal(true), service: Schema.Literal("camelrun-worker-v2") });
const Probe = Schema.Struct({
  family: Schema.String, label: Schema.String, configured: Schema.Boolean,
  status: Schema.Literals(["ok", "failed", "not_configured"]),
  httpStatus: Schema.optionalKey(Schema.Number), latencyMs: Schema.optionalKey(Schema.Number),
  detail: Schema.optionalKey(Schema.String),
});
const BillingMode = Schema.Literals(["prepaid", "internal"]);
const NullableNumber = Schema.NullOr(Schema.Number);
const Funding = Schema.Struct({
  tenantId: Schema.String, billingMode: BillingMode, effectiveBilling: BillingMode, operator: Schema.Boolean,
  balanceUsd: Schema.Number, balanceDays: NullableNumber, monthlyCapUsd: Schema.Number,
  capEnforced: Schema.Boolean, monthSpendUsd: Schema.Number, todaySpendUsd: Schema.Number,
  trailingDailyUsd: Schema.Number, capHeadroomUsd: NullableNumber, capHeadroomDays: NullableNumber,
  capUsedFraction: NullableNumber, status: Schema.Literals(["ok", "warn", "blocked"]), reasons: Schema.Array(Schema.String),
});
const DeepReport = Schema.Struct({
  ok: Schema.Boolean, checkedAt: Schema.String, ageMs: Schema.Number, providers: Schema.Array(Probe),
  bindings: Schema.Record(Schema.String, Schema.Boolean),
  config: Schema.Struct({ missingRequired: Schema.Array(Schema.String), missingPending: Schema.Array(Schema.String) }),
  funding: Schema.Array(Funding),
  durableTasks: Schema.Record(Schema.String, Schema.Literals([
    ...DURABLE_TASK_ENGINES, "engine_not_selected", "engine_unknown", "engine_mismatch", "not_configured", "class_not_registered",
  ])),
});
const noStore = { "cache-control": "no-store" } as const;
const publicKeysCache = { "cache-control": "public, max-age=60" } as const;
const NoStoreHeaders = { "cache-control": Schema.Literal(noStore["cache-control"]) };
const Jwks = Schema.Struct({ keys: Schema.Array(Schema.Struct({
  kty: Schema.String, crv: Schema.String, x: Schema.String, kid: Schema.String, alg: Schema.String, use: Schema.String,
})) });

export const HealthGroup = HttpApiGroup.make("health").add(
  HttpApiEndpoint.get("healthz", "/healthz", { success: Healthy }),
  HttpApiEndpoint.get("version", "/v2", { success: Healthy }),
  HttpApiEndpoint.get("health", "/v2/health", { success: Healthy }),
  HttpApiEndpoint.get("deepHealth", "/v2/health/deep", {
    query: optionalQuery("refresh"),
    success: [
      HttpApiSchema.WithHeaders(DeepReport, NoStoreHeaders),
      HttpApiSchema.WithHeaders(DeepReport.pipe(HttpApiSchema.status(503)), NoStoreHeaders),
    ],
  }).middleware(AdminAuthMiddleware),
  HttpApiEndpoint.get("jwks", "/v2/.well-known/jwks.json", {
    success: HttpApiSchema.WithHeaders(Jwks, { "cache-control": Schema.Literal(publicKeysCache["cache-control"]) }),
    error: apiErrors(503),
  }),
);

const shallowHealth = () => Effect.succeed(json({ ok: true, service: "camelrun-worker-v2" }));

export const healthHandlers = (api: typeof CamelRunApi) => HttpApiBuilder.group(api, "health", (handlers) => handlers
  .handle("healthz", shallowHealth)
  .handle("version", shallowHealth)
  .handle("health", shallowHealth)
  .handle("deepHealth", Effect.fn("HealthApi.deepHealth")(function* ({ request }: { request: HttpServerRequest.HttpServerRequest }) {
    const env = yield* WorkerEnv;
    const service = yield* DeepHealth;
    const report = yield* service.get(env, { refresh: query(request, "refresh") === "1" });
    return json(report, report.ok ? 200 : 503, noStore);
  }))
  .handle("jwks", Effect.fn("HealthApi.jwks")(function* () {
    const env = yield* WorkerEnv;
    return json(yield* legacy(() => toolIdentityKeys(env)), 200, publicKeysCache);
  })));
