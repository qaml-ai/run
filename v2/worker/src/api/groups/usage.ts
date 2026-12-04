import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import type { HttpServerRequest } from "effect/http";
import { HttpApiBuilder, HttpApiEndpoint, HttpApiGroup } from "effect/http-api";
import { ApiError } from "../../types.ts";
import type { CamelRunApi } from "../contract.ts";
import { CamelRunAuthMiddleware, TenantScope, tenantRpc } from "../middleware.ts";
import { apiErrors, decodeOrBadRequest, json, optionalQuery, positiveIntegerParam, requestQuery } from "../support.ts";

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

const usageLimit = positiveIntegerParam.check(Schema.isLessThanOrEqualTo(1000));

export function usageHandlers(api: typeof CamelRunApi) {
  return HttpApiBuilder.group(api, "usage", (handlers) => handlers
    .handleRaw("usage", Effect.fn("Usage.get")(function*({ request }: { request: HttpServerRequest.HttpServerRequest }) {
      return yield* tenantRpc(async (tenant) => {
        const query = requestQuery(request);
        const rawDays = Number(query.get("days") ?? 30);
        const days = Number.isFinite(rawDays) ? Math.min(365, Math.max(1, Math.floor(rawDays))) : 30;
        const by = query.get("by");
        const agent = query.get("agent");
        if (by !== null) {
          if (by !== "agent") throw new ApiError(400, "invalid_request", "by must be agent");
          if (agent !== null) throw new ApiError(400, "invalid_request", "Supply only one of by and agent");
          const limit = decodeOrBadRequest(usageLimit, query.get("limit") ?? "100", "limit must be an integer from 1 to 1000");
          return json(await tenant.getUsageByAgent(days, limit));
        }
        const rows = agent === null ? await tenant.getUsageDays(days) : await tenant.getAgentUsageDays(agent, days);
        return json({ days: rows });
      });
    })));
}
