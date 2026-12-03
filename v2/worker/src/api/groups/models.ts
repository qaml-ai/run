import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import type { HttpServerRequest } from "effect/http";
import { HttpApiBuilder, HttpApiEndpoint, HttpApiGroup } from "effect/http-api";
import { WorkerEnv } from "../../effect/config.ts";
import { Models, ModelView } from "../../models.ts";
import type { CamelRunApi } from "../contract.ts";
import { CamelRunAuthMiddleware, CurrentAuth, TenantScope } from "../middleware.ts";
import { apiErrors, json, optionalQuery, query } from "../support.ts";

export const ModelsGroup = HttpApiGroup.make("models").add(
  HttpApiEndpoint.get("list", "/v2/models", {
    query: optionalQuery("include", "available", "provider", "keyScope"),
    success: Schema.Array(ModelView), error: apiErrors(500),
  }).annotate(TenantScope, { scope: ["models:read", "agent:read"] }),
).middleware(CamelRunAuthMiddleware);

export function modelsHandlers(api: typeof CamelRunApi) {
  return HttpApiBuilder.group(api, "models", (handlers) => handlers
    .handleRaw("list", Effect.fn("Models.get")(function*({ request }: { request: HttpServerRequest.HttpServerRequest }) {
      const env = yield* WorkerEnv;
      const { tenantId } = yield* CurrentAuth;
      const models = yield* Models;
      const include = (query(request, "include") ?? "").split(",").map(v => v.trim().toLowerCase());
      return json(yield* models.list(env, tenantId, {
        provider: query(request, "provider"),
        availableOnly: !include.includes("unavailable") && query(request, "available") !== "false",
        keyScope: query(request, "keyScope"),
      }));
    })));
}
