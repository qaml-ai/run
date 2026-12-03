import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import type { HttpServerRequest } from "effect/http";
import { HttpApiBuilder, HttpApiEndpoint, HttpApiGroup } from "effect/http-api";
import { WorkerEnv } from "../../effect/config.ts";
import { getTenantStub } from "../../tenant-rpc.ts";
import { ApiError } from "../../types.ts";
import type { CamelRunApi } from "../contract.ts";
import { CamelRunAuthMiddleware, CurrentAuth, TenantScope } from "../middleware.ts";
import { apiErrors, json, legacy, optionalQuery, query } from "../support.ts";

const totals = {
  cost: Schema.Number, responses: Schema.Number, input: Schema.Number, output: Schema.Number, vmMs: Schema.Number, agentMs: Schema.Number,
};
const model = { model: Schema.String, kind: Schema.String };
const days = Schema.Array(Schema.Struct({ day: Schema.String, ...model, platformCost: Schema.Number, ...totals }));
const byAgent = Schema.Struct({
  days,
  agents: Schema.Array(Schema.Struct({
    agentId: Schema.String, agentKey: Schema.NullOr(Schema.String), deleted: Schema.Boolean,
    models: Schema.Array(Schema.Struct({ ...model, ...totals })), ...totals,
  })),
  otherAgents: Schema.NullOr(Schema.Struct({ count: Schema.Number, ...totals })),
  unattributed: Schema.Struct(totals),
  attributedSince: Schema.NullOr(Schema.String),
});

export const UsageGroup = HttpApiGroup.make("usage").add(
  HttpApiEndpoint.get("usage", "/v2/usage", {
    query: optionalQuery("days", "by", "agent", "limit"),
    success: Schema.Union([byAgent, Schema.Struct({ days })]), error: apiErrors(400, 404, 500),
  }).annotate(TenantScope, { scope: "billing:read", disallowOAuth: true }),
).middleware(CamelRunAuthMiddleware);

export function usageHandlers(api: typeof CamelRunApi) {
  return HttpApiBuilder.group(api, "usage", (handlers) => handlers
    .handleRaw("usage", Effect.fn("Usage.get")(function*({ request }: { request: HttpServerRequest.HttpServerRequest }) {
      const env = yield* WorkerEnv;
      const { tenantId } = yield* CurrentAuth;
      return yield* legacy(async () => {
        const rawDays = Number(query(request, "days") ?? 30);
        const days = Number.isFinite(rawDays) ? Math.min(365, Math.max(1, Math.floor(rawDays))) : 30;
        const by = query(request, "by");
        const agent = query(request, "agent");
        const tenant = getTenantStub(env, tenantId);
        if (by !== undefined) {
          if (by !== "agent") throw new ApiError(400, "invalid_request", "by must be agent");
          if (agent !== undefined) throw new ApiError(400, "invalid_request", "Supply only one of by and agent");
          const rawLimit = query(request, "limit");
          const limit = Number(rawLimit ?? 100);
          if (rawLimit !== undefined && (!/^\d+$/.test(rawLimit) || limit < 1 || limit > 1000)) {
            throw new ApiError(400, "invalid_request", "limit must be an integer from 1 to 1000");
          }
          return json(await tenant.getUsageByAgent(days, limit));
        }
        const rows = agent === undefined ? await tenant.getUsageDays(days) : await tenant.getAgentUsageDays(agent, days);
        return json({ days: rows });
      });
    })));
}
