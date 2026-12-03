import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import type { HttpServerRequest } from "effect/http";
import { HttpApiBuilder, HttpApiEndpoint, HttpApiGroup } from "effect/http-api";
import { CREDENTIAL_PROVIDER_PREFIX, validateCredentialRecordUpsert } from "../../browser-session/origin-credentials.ts";
import { WorkerEnv } from "../../effect/config.ts";
import { BadRequestError } from "../../effect/errors.ts";
import { getTenantStub } from "../../tenant-rpc.ts";
import { ApiError, type DeclaredModelSpec } from "../../types.ts";
import type { CamelRunApi } from "../contract.ts";
import { CamelRunAuthMiddleware, CurrentAuth, TenantScope } from "../middleware.ts";
import { apiErrors, json, legacy, readJson } from "../support.ts";

const ALLOWED_API_STYLES = new Set([
  "openai-chat",
  "openai-responses",
  "openai-codex",
  "anthropic",
  "gemini",
]);

function parseProviderUpsertBody(provider: string, body: {
  apiKey?: unknown;
  baseUrl?: unknown;
  modelAliases?: unknown;
  headers?: unknown;
  apiStyle?: unknown;
  models?: unknown;
}) {
  const apiKey = typeof body.apiKey === "string" ? body.apiKey.trim() : "";
  const headersRaw = body.headers;
  let headers: Record<string, string> | null | undefined = undefined;
  if (headersRaw !== undefined) {
    if (headersRaw === null) {
      headers = null;
    } else if (typeof headersRaw !== "object" || Array.isArray(headersRaw)) {
      throw new ApiError(400, "invalid_request", "`headers` must be a map of header names to string values");
    } else {
      headers = {};
      for (const [k, v] of Object.entries(headersRaw as Record<string, unknown>)) {
        if (!k.trim() || typeof v !== "string" || !v.trim()) {
          throw new ApiError(400, "invalid_request", "`headers` must map non-empty header names to non-empty strings");
        }
        headers[k.trim()] = v.trim();
      }
    }
  }
  const baseUrlText = typeof body.baseUrl === "string" ? body.baseUrl.trim() : "";
  if (provider === "exa" || provider === "brave" || provider === "parallel") {
    // A web_search provider: a key (or headers) and optionally an https endpoint of the tenant's own; nothing model-shaped.
    if (body.modelAliases !== undefined || body.apiStyle !== undefined) {
      throw new ApiError(400, "invalid_request", `${provider} is a web_search provider: \`modelAliases\` and \`apiStyle\` do not apply`);
    }
    if (baseUrlText && !/^https:\/\//i.test(baseUrlText) && !/^http:\/\/127\.0\.0\.1:\d+/.test(baseUrlText)) {
      throw new ApiError(400, "invalid_request", `${provider}'s \`baseUrl\` must be an https URL`);
    }
  }
  if (provider.startsWith(CREDENTIAL_PROVIDER_PREFIX)) {
    // A per-origin browser credential (browser-session/credentials.ts): the exact origin, headers, cookies in apiKey.
    validateCredentialRecordUpsert(provider, body);
  }
  if (provider === "cdp") {
    // A tenant's own browser: the DevTools WebSocket URL is the record; a token goes in apiKey (as {apiKey} in the
    // URL, or Bearer) or headers, both sealed. An unauthenticated endpoint (a private Chrome container) needs neither.
    if (!baseUrlText) throw new ApiError(400, "invalid_request", "a cdp provider needs `baseUrl`: the browser's DevTools WebSocket URL");
  } else if (!apiKey && (!headers || Object.keys(headers).length === 0)) {
    throw new ApiError(400, "invalid_request", "`apiKey` or non-empty `headers` is required");
  }
  const aliases = body.modelAliases;
  if (aliases !== undefined && (
    aliases === null || typeof aliases !== "object" || Array.isArray(aliases) ||
    Object.entries(aliases as Record<string, unknown>).some(([model, deployment]) =>
      !model.trim() || model !== model.trim() || typeof deployment !== "string" ||
      !deployment.trim() || deployment !== deployment.trim())
  )) {
    throw new ApiError(400, "invalid_request", "`modelAliases` must map model IDs to non-empty upstream model names");
  }
  let apiStyle: "openai-chat" | "openai-responses" | "openai-codex" | "anthropic" | "gemini" | null | undefined = undefined;
  if (body.apiStyle !== undefined) {
    if (body.apiStyle === null || body.apiStyle === "") {
      apiStyle = null;
    } else if (typeof body.apiStyle === "string" && ALLOWED_API_STYLES.has(body.apiStyle)) {
      apiStyle = body.apiStyle as "openai-chat" | "openai-responses" | "openai-codex" | "anthropic" | "gemini";
    } else {
      throw new ApiError(400, "invalid_request", "`apiStyle` must be one of openai-chat, openai-responses, openai-codex, anthropic, gemini");
    }
  }
  return {
    apiKey,
    baseUrl: typeof body.baseUrl === "string" ? body.baseUrl.trim() || null : null,
    modelAliases: aliases as Record<string, string> | undefined,
    headers,
    apiStyle,
    models: parseDeclaredModels(body.models),
  };
}

/** `models`: `{ "<model id>": { contextWindow, maxTokens, input?, reasoning? } }` for models the catalog lacks. */
function parseDeclaredModels(raw: unknown): Record<string, DeclaredModelSpec> | undefined {
  if (raw === undefined) return undefined;
  const bad = () => new ApiError(400, "invalid_request", "`models` must map model IDs to { contextWindow, maxTokens, input?, reasoning? } with positive integer contextWindow and maxTokens");
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) throw bad();
  const out: Record<string, DeclaredModelSpec> = {};
  for (const [id, spec] of Object.entries(raw as Record<string, unknown>)) {
    if (!id.trim() || id !== id.trim() || !spec || typeof spec !== "object" || Array.isArray(spec)) throw bad();
    const { contextWindow, maxTokens, input, reasoning } = spec as Record<string, unknown>;
    const posInt = (v: unknown) => typeof v === "number" && Number.isSafeInteger(v) && v > 0;
    if (!posInt(contextWindow) || !posInt(maxTokens) || (maxTokens as number) > (contextWindow as number)) throw bad();
    if (input !== undefined && (!Array.isArray(input) || input.length === 0 || input.some((m) => m !== "text" && m !== "image"))) throw bad();
    if (reasoning !== undefined && typeof reasoning !== "boolean") throw bad();
    out[id] = {
      contextWindow: contextWindow as number,
      maxTokens: maxTokens as number,
      ...(input ? { input: input as Array<"text" | "image"> } : {}),
      ...(reasoning !== undefined ? { reasoning: reasoning as boolean } : {}),
    };
  }
  return out;
}

const strings = Schema.Record(Schema.String, Schema.String);
const apiStyle = Schema.NullOr(Schema.Literals(["openai-chat", "openai-responses", "openai-codex", "anthropic", "gemini"]));
const models = Schema.Record(Schema.String, Schema.Struct({
  contextWindow: Schema.Number, maxTokens: Schema.Number,
  input: Schema.optionalKey(Schema.Array(Schema.Literals(["text", "image"]))),
  reasoning: Schema.optionalKey(Schema.Boolean),
}));
const payload = Schema.Struct({
  apiKey: Schema.optionalKey(Schema.String), baseUrl: Schema.optionalKey(Schema.NullOr(Schema.String)),
  modelAliases: Schema.optionalKey(strings), headers: Schema.optionalKey(Schema.NullOr(strings)),
  apiStyle: Schema.optionalKey(Schema.Union([apiStyle, Schema.Literal("")])), models: Schema.optionalKey(models),
});
const provider = {
  provider: Schema.String, baseUrl: Schema.NullOr(Schema.String), modelAliases: Schema.optionalKey(strings),
};
const updated = Schema.Struct({
  ...provider, scope: Schema.optionalKey(Schema.String), apiStyle: Schema.optionalKey(apiStyle), updated: Schema.Literal(true),
});
const providers = Schema.Array(Schema.Struct({
  ...provider, apiStyle, models: Schema.optionalKey(models), updatedAt: Schema.Number,
}));
const deleted = Schema.Struct({ deleted: Schema.Literal(true) });
const providerParams = { provider: Schema.String };
const scopeParams = { scope: Schema.String };
const scopedProviderParams = { ...scopeParams, ...providerParams };
const manage = { scope: "*" };

export const ProvidersGroup = HttpApiGroup.make("providers").add(
  HttpApiEndpoint.put("upsert", "/v2/providers/:provider", {
    params: providerParams, payload, success: updated, error: apiErrors(400, 500),
  }).annotate(TenantScope, manage),
  HttpApiEndpoint.get("list", "/v2/providers", {
    success: Schema.Struct({ providers }), error: apiErrors(500),
  }).annotate(TenantScope, manage),
  HttpApiEndpoint.delete("delete", "/v2/providers/:provider", {
    params: providerParams, success: deleted, error: apiErrors(500),
  }).annotate(TenantScope, manage),
  HttpApiEndpoint.put("upsertScoped", "/v2/key-scopes/:scope/providers/:provider", {
    params: scopedProviderParams, payload, success: updated, error: apiErrors(400, 500),
  }).annotate(TenantScope, manage),
  HttpApiEndpoint.get("listScoped", "/v2/key-scopes/:scope/providers", {
    params: scopeParams, success: Schema.Struct({ scope: Schema.String, providers }), error: apiErrors(400, 500),
  }).annotate(TenantScope, manage),
  HttpApiEndpoint.delete("deleteScoped", "/v2/key-scopes/:scope/providers/:provider", {
    params: scopedProviderParams, success: deleted, error: apiErrors(500),
  }).annotate(TenantScope, manage),
  HttpApiEndpoint.delete("deleteScope", "/v2/key-scopes/:scope", {
    params: scopeParams, success: deleted, error: apiErrors(500),
  }).annotate(TenantScope, manage),
).middleware(CamelRunAuthMiddleware);

const tenant = Effect.gen(function*() {
  const env = yield* WorkerEnv;
  const { tenantId } = yield* CurrentAuth;
  return yield* legacy(() => getTenantStub(env, tenantId));
});

const upsert = Effect.fn("Providers.upsert")(function*(request: HttpServerRequest.HttpServerRequest, provider: string, scope?: string) {
  const env = yield* WorkerEnv;
  const { tenantId } = yield* CurrentAuth;
  return yield* legacy(async () => {
    if (scope !== undefined && (!scope || scope.length > 100)) {
      throw new ApiError(400, "invalid_request", "Key scope must be 1-100 characters");
    }
    const parsed = parseProviderUpsertBody(provider, await readJson<Parameters<typeof parseProviderUpsertBody>[1]>(request));
    const { apiKey, baseUrl, modelAliases } = parsed;
    return json(await getTenantStub(env, tenantId).setProviderSecret(provider, apiKey, baseUrl, modelAliases, {
      ...(scope !== undefined ? { scope } : {}),
      ...(parsed.headers !== undefined ? { headers: parsed.headers } : {}),
      ...(parsed.apiStyle !== undefined ? { apiStyle: parsed.apiStyle } : {}),
      ...(parsed.models !== undefined ? { models: parsed.models } : {}),
    }));
  });
});

export function providersHandlers(api: typeof CamelRunApi) {
  return HttpApiBuilder.group(api, "providers", (handlers) => handlers
    .handleRaw("upsert", ({ request, params }) => upsert(request, params.provider.toLowerCase()))
    .handleRaw("upsertScoped", ({ request, params }) => upsert(request, params.provider.toLowerCase(), params.scope.trim()))
    .handleRaw("list", Effect.fn("Providers.list")(function*() {
      const target = yield* tenant;
      return json({ providers: yield* legacy(() => target.listProviders()) });
    }))
    .handleRaw("listScoped", Effect.fn("Providers.listScoped")(function*({ params }: { params: { scope: string } }) {
      const scope = params.scope.trim();
      if (!scope) return yield* new BadRequestError({ code: "invalid_request", message: "Key scope is required" });
      const target = yield* tenant;
      return json({ scope, providers: yield* legacy(() => target.listProviders(scope)) });
    }))
    .handleRaw("delete", Effect.fn("Providers.delete")(function*({ params }: { params: { provider: string } }) {
      const target = yield* tenant;
      yield* legacy(() => target.deleteProvider(params.provider));
      return json({ deleted: true });
    }))
    .handleRaw("deleteScoped", Effect.fn("Providers.deleteScoped")(function*({ params }: { params: { provider: string; scope: string } }) {
      const target = yield* tenant;
      yield* legacy(() => target.deleteProvider(params.provider, params.scope.trim()));
      return json({ deleted: true });
    }))
    .handleRaw("deleteScope", Effect.fn("Providers.deleteScope")(function*({ params }: { params: { scope: string } }) {
      const target = yield* tenant;
      yield* legacy(() => target.deleteKeyScope(params.scope.trim()));
      return json({ deleted: true });
    })));
}
