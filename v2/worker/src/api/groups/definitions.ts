import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import type { HttpServerRequest } from "effect/http";
import { HttpApiBuilder, HttpApiEndpoint, HttpApiGroup, OpenApi } from "effect/http-api";
import { languageInput } from "../../lib/language.ts";
import { normalizeWebTools } from "../../lib/web-tool-policy.ts";
import { redactDefinition, restoreDefinitionForWrite } from "../../lib/redact.ts";
import { normalizeBrowserConfig } from "../../browser.ts";
import { normalizeSearchConfig } from "../../pi/web-search.ts";
import { getTenantStub } from "../../tenant-rpc.ts";
import { ApiError, normalizeCompactOnIdleConfig, type AgentUpsertInput } from "../../types.ts";
import { normalizeAgentField } from "../agent-upsert.ts";
import type { CamelRunApi } from "../contract.ts";
import { CamelRunAuthMiddleware, TenantScope, tenantRequest, tenantRpc } from "../middleware.ts";
import { apiErrors, createOnlyRequested, createOnlyRpcError, json, legacy, optionalQuery, query, readJson } from "../support.ts";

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
  normalizeAgentField(config, "language", languageInput, true);
  normalizeAgentField(config, "browser", normalizeBrowserConfig, true);
  normalizeAgentField(config, "search", normalizeSearchConfig, true);
  // Validated here too: a delegated child applies its definition's lists as stored (combineWebTools).
  normalizeAgentField(config, "webTools", normalizeWebTools, true);
  normalizeAgentField(config, "compactOnIdle", normalizeCompactOnIdleConfig, true);
  return config;
}

export function definitionsHandlers(api: typeof CamelRunApi) {
  return HttpApiBuilder.group(api, "definitions", (group) => group
    .handleRaw("putDefinition", Effect.fn("Definitions.put")(function* ({ request, params: { slug } }: { request: HttpServerRequest.HttpServerRequest; params: { slug: string } }) {
      const { env, auth: { tenantId } } = yield* tenantRequest;
      return yield* legacy(async () => {
        if (!tenantId.trim()) throw new ApiError(400, "invalid_request", "X-Tenant-Id is required");
        const createOnly = createOnlyRequested(request.headers["if-none-match"]);
        const config = normalizeDefinition(await readJson<AgentUpsertInput>(request));
        const tenant = getTenantStub(env, tenantId);
        const restored = await restoreDefinitionForWrite(tenant, slug, config, query(request, "secretsFrom"));
        const saved = createOnly
          ? await tenant.createDefinition(slug, restored).catch(error => createOnlyRpcError(error, "createDefinition"))
          : await tenant.upsertDefinition(slug, restored);
        return json(redactDefinition(saved));
      });
    }))
    .handle("listDefinitions", Effect.fn("Definitions.list")(function* () {
      const definitions = yield* tenantRpc((tenant) => tenant.listDefinitions());
      return json({ definitions: definitions.map(redactDefinition) });
    }))
    .handle("getDefinition", Effect.fn("Definitions.get")(function* ({ params: { slug } }: { params: { slug: string } }) {
      return yield* tenantRpc(async (tenant) => {
        const definition = await tenant.getDefinition(slug);
        if (!definition) throw new ApiError(404, "not_found", `Definition '${slug}' not found`);
        return json(redactDefinition(definition));
      });
    }))
    .handle("deleteDefinition", Effect.fn("Definitions.delete")(function* ({ params: { slug } }: { params: { slug: string } }) {
      return yield* tenantRpc(async (tenant) => {
        if (!await tenant.deleteDefinition(slug)) {
          throw new ApiError(404, "not_found", `Definition '${slug}' not found`);
        }
        return json({ deleted: true });
      });
    })));
}
