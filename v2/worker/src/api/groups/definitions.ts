import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import type { HttpServerRequest } from "effect/http";
import { HttpApiBuilder, HttpApiEndpoint, HttpApiGroup, OpenApi } from "effect/http-api";
import { WorkerEnv } from "../../effect/config.ts";
import { languageInput } from "../../lib/language.ts";
import { normalizeWebTools } from "../../lib/web-tool-policy.ts";
import { redactDefinition, restoreDefinitionForWrite } from "../../lib/redact.ts";
import { normalizeBrowserConfig } from "../../browser.ts";
import { normalizeSearchConfig } from "../../pi/web-search.ts";
import { getTenantStub, isMissingRpcMethod } from "../../tenant-rpc.ts";
import { ApiError, normalizeCompactOnIdleConfig, type AgentUpsertInput } from "../../types.ts";
import type { CamelRunApi } from "../contract.ts";
import { CamelRunAuthMiddleware, CurrentAuth, TenantScope } from "../middleware.ts";
import { apiErrors, json, legacy, optionalQuery, query, readJson } from "../support.ts";

const collection = "/v2/definitions";
const item = "/v2/definitions/:slug";
const params = { slug: Schema.String };
const definition = Schema.Struct({
  slug: Schema.String,
  config: Schema.Record(Schema.String, Schema.Unknown),
  createdAt: Schema.optionalKey(Schema.Number),
  updatedAt: Schema.Number,
});

export const DefinitionsGroup = HttpApiGroup.make("definitions").add(
  HttpApiEndpoint.put("putDefinition", item, {
    params, query: optionalQuery("secretsFrom"),
    headers: { "x-tenant-id": Schema.optionalKey(Schema.String), "if-none-match": Schema.optionalKey(Schema.String) },
    payload: Schema.Record(Schema.String, Schema.Unknown), success: definition, error: apiErrors(400, 412, 500, 503),
  })
    .annotate(TenantScope, { scope: "*", allowAdmin: true })
    .annotate(OpenApi.Override, { security: [{ bearer: [] }, { adminKey: [] }] }),
  HttpApiEndpoint.get("listDefinitions", collection, {
    success: Schema.Struct({ definitions: Schema.Array(definition) }), error: apiErrors(500),
  }),
  HttpApiEndpoint.get("getDefinition", item, { params, success: definition, error: apiErrors(404, 500) }),
  HttpApiEndpoint.delete("deleteDefinition", item, {
    params, success: Schema.Struct({ deleted: Schema.Literal(true) }), error: apiErrors(404, 500),
  }),
).middleware(CamelRunAuthMiddleware);

function normalizeDefinition(config: AgentUpsertInput) {
  if (config.language !== undefined) {
    const normalizedLanguage = languageInput(config.language);
    if (normalizedLanguage === null) {
      delete config.language;
    } else {
      config.language = normalizedLanguage;
    }
  }
  if (config.browser !== undefined) {
    const normalized = normalizeBrowserConfig(config.browser);
    if (normalized === null) delete config.browser;
    else config.browser = normalized;
  }
  if (config.search !== undefined) {
    const normalized = normalizeSearchConfig(config.search);
    if (normalized === null) delete config.search;
    else config.search = normalized;
  }
  // Validated here too: a delegated child applies its definition's lists as stored (combineWebTools).
  if (config.webTools !== undefined) {
    const normalized = normalizeWebTools(config.webTools);
    if (normalized === null) delete config.webTools;
    else config.webTools = normalized;
  }
  if (config.compactOnIdle !== undefined) {
    const normalized = normalizeCompactOnIdleConfig(config.compactOnIdle);
    if (normalized === null || normalized === undefined) {
      delete config.compactOnIdle;
    } else {
      config.compactOnIdle = normalized;
    }
  }
  return config;
}

export function definitionsHandlers(api: typeof CamelRunApi) {
  return HttpApiBuilder.group(api, "definitions", (group) => group
    .handleRaw("putDefinition", Effect.fn("Definitions.put")(function* ({ request, params: { slug } }: { request: HttpServerRequest.HttpServerRequest; params: { slug: string } }) {
      const env = yield* WorkerEnv;
      const { tenantId } = yield* CurrentAuth;
      return yield* legacy(async () => {
        if (!tenantId.trim()) throw new ApiError(400, "invalid_request", "X-Tenant-Id is required");
        const ifNoneMatch = request.headers["if-none-match"];
        if (ifNoneMatch !== undefined && ifNoneMatch.trim() !== "*") {
          throw new ApiError(400, "invalid_request", "`If-None-Match` must be `*` (create only); this API has no ETags");
        }
        const config = normalizeDefinition(await readJson<AgentUpsertInput>(request));
        const tenant = getTenantStub(env, tenantId);
        const restored = await restoreDefinitionForWrite(tenant, slug, config, query(request, "secretsFrom"));
        const saved = ifNoneMatch === undefined
          ? await tenant.upsertDefinition(slug, restored)
          : await tenant.createDefinition(slug, restored).catch(error => {
            if (isMissingRpcMethod(error, "createDefinition")) {
              throw new ApiError(503, "create_only_unavailable", "Create-only writes aren't available on this account yet, so nothing was saved. Try again later today.");
            }
            throw error;
          });
        return json(redactDefinition(saved));
      });
    }))
    .handle("listDefinitions", Effect.fn("Definitions.list")(function* () {
      const env = yield* WorkerEnv;
      const { tenantId } = yield* CurrentAuth;
      const definitions = yield* legacy(() => getTenantStub(env, tenantId).listDefinitions());
      return json({ definitions: definitions.map(redactDefinition) });
    }))
    .handle("getDefinition", Effect.fn("Definitions.get")(function* ({ params: { slug } }: { params: { slug: string } }) {
      const env = yield* WorkerEnv;
      const { tenantId } = yield* CurrentAuth;
      return yield* legacy(async () => {
        const definition = await getTenantStub(env, tenantId).getDefinition(slug);
        if (!definition) throw new ApiError(404, "not_found", `Definition '${slug}' not found`);
        return json(redactDefinition(definition));
      });
    }))
    .handle("deleteDefinition", Effect.fn("Definitions.delete")(function* ({ params: { slug } }: { params: { slug: string } }) {
      const env = yield* WorkerEnv;
      const { tenantId } = yield* CurrentAuth;
      return yield* legacy(async () => {
        if (!await getTenantStub(env, tenantId).deleteDefinition(slug)) {
          throw new ApiError(404, "not_found", `Definition '${slug}' not found`);
        }
        return json({ deleted: true });
      });
    })));
}
