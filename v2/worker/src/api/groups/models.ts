import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import type { HttpServerRequest } from "effect/http";
import { HttpApiBuilder, HttpApiEndpoint, HttpApiGroup } from "effect/http-api";
import { Models, ModelView } from "../../models.ts";
import type { CamelRunApi } from "../contract.ts";
import { CamelRunAuthMiddleware, TenantScope, tenantRequest } from "../middleware.ts";
import { apiErrors, json, optionalQuery, requestQuery } from "../support.ts";

export const ModelsGroup = HttpApiGroup.make("models").add(
  HttpApiEndpoint.get("list", "/v2/models", {
    query: optionalQuery("include", "available", "provider", "keyScope"),
    success: Schema.Array(ModelView), error: apiErrors(500),
  }).annotate(TenantScope, { scope: ["models:read", "agent:read"] }),
).middleware(CamelRunAuthMiddleware);

export function modelsHandlers(api: typeof CamelRunApi) {
  return HttpApiBuilder.group(api, "models", (handlers) => handlers
    .handleRaw("list", Effect.fn("Models.get")(function*({ request }: { request: HttpServerRequest.HttpServerRequest }) {
      const { env, auth: { tenantId } } = yield* tenantRequest;
      const models = yield* Models;
      const query = requestQuery(request);
      const include = (query.get("include") ?? "").split(",").map(v => v.trim().toLowerCase());
      return json(yield* models.list(env, tenantId, {
        provider: query.get("provider") ?? undefined,
        availableOnly: !include.includes("unavailable") && query.get("available") !== "false",
        keyScope: query.get("keyScope") ?? undefined,
      }));
    })));
}
