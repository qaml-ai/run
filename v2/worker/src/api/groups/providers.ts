import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import type { HttpServerRequest } from "effect/http";
import { HttpApiBuilder, HttpApiEndpoint, HttpApiGroup } from "effect/http-api";
import { CREDENTIAL_PROVIDER_PREFIX, validateCredentialRecordUpsert } from "../../browser-session/origin-credentials.ts";
import { BadRequestError } from "../../effect/errors.ts";
import { getTenantStub } from "../../tenant-rpc.ts";
import { ApiError, type DeclaredModelSpec } from "../../types.ts";
import type { CamelRunApi } from "../contract.ts";
import { CamelRunAuthMiddleware, tenantRequest, tenantRpc, TenantScope } from "../middleware.ts";
import { apiErrors, decodeOrBadRequest, json, legacy, readJson } from "../support.ts";

const { optionalKey } = Schema;
const nonEmptyTrimmedString = Schema.Trimmed.check(Schema.isNonEmpty());
const nonEmpty = Schema.Trim.check(Schema.isNonEmpty());
const trimmedString = Schema.decodeUnknownOption(Schema.Trim);
const isRecord = Schema.is(Schema.Record(Schema.String, Schema.Unknown));
const isHttps = Schema.is(Schema.String.check(Schema.isPattern(/^https:\/\//i)));
const isLoopbackHttp = Schema.is(Schema.String.check(Schema.isPattern(/^http:\/\/127\.0\.0\.1:\d+/)));
const aliasesSchema = Schema.Record(Schema.String, nonEmptyTrimmedString)
  .check(Schema.isPropertyNames(nonEmptyTrimmedString));

function parseHeaders(raw: unknown) {
  if (raw === undefined || raw === null) return raw;
  if (!isRecord(raw)) {
    throw new ApiError(400, "invalid_request", "`headers` must be a map of header names to string values");
  }
  const message = "`headers` must map non-empty header names to non-empty strings";
  const headers: Record<string, string> = {};
  for (const [key, value] of Object.entries(raw)) {
    const name = decodeOrBadRequest(nonEmpty, key, message);
    headers[name] = decodeOrBadRequest(nonEmpty, value, message);
  }
  return headers;
}

function parseProviderUpsertBody(provider: string, body: {
  apiKey?: unknown;
  baseUrl?: unknown;
  modelAliases?: unknown;
  headers?: unknown;
  apiStyle?: unknown;
  models?: unknown;
}) {
  const apiKey = Option.getOrElse(trimmedString(body.apiKey), () => "");
  const headers = parseHeaders(body.headers);
  const baseUrlText = Option.getOrElse(trimmedString(body.baseUrl), () => "");
  if (provider === "exa" || provider === "brave" || provider === "parallel") {
    // A web_search provider: a key (or headers) and optionally an https endpoint of the tenant's own; nothing model-shaped.
    if (body.modelAliases !== undefined || body.apiStyle !== undefined) {
      throw new ApiError(400, "invalid_request", `${provider} is a web_search provider: \`modelAliases\` and \`apiStyle\` do not apply`);
    }
    if (baseUrlText && !isHttps(baseUrlText) && !isLoopbackHttp(baseUrlText)) {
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
  const modelAliases = body.modelAliases === undefined ? undefined : decodeOrBadRequest(
    aliasesSchema, body.modelAliases, "`modelAliases` must map model IDs to non-empty upstream model names",
  );
  const style = body.apiStyle === undefined ? undefined : decodeOrBadRequest(
    apiStyleInput, body.apiStyle, "`apiStyle` must be one of openai-chat, openai-responses, openai-codex, anthropic, gemini",
  );
  return {
    apiKey,
    baseUrl: baseUrlText || null,
    modelAliases,
    headers,
    apiStyle: style === "" ? null : style,
    models: parseDeclaredModels(body.models),
  };
}

const positiveInt = Schema.Int.check(Schema.isGreaterThan(0));
const modelInput = Schema.Literals(["text", "image"]);
const declaredModel = Schema.Struct({
  contextWindow: positiveInt,
  maxTokens: positiveInt,
  input: optionalKey(Schema.mutable(Schema.Array(modelInput)).check(Schema.isNonEmpty())),
  reasoning: optionalKey(Schema.Boolean),
}).check(Schema.makeFilter(({ contextWindow, maxTokens }) => maxTokens <= contextWindow));

const declaredModels = Schema.Record(Schema.String, declaredModel).check(Schema.isPropertyNames(nonEmptyTrimmedString));

function parseDeclaredModels(raw: unknown): Record<string, DeclaredModelSpec> | undefined {
  if (raw === undefined) return undefined;
  const message = "`models` must map model IDs to { contextWindow, maxTokens, input?, reasoning? } with positive integer contextWindow and maxTokens";
  const declared = decodeOrBadRequest(declaredModels, raw, message);
  const out: Record<string, DeclaredModelSpec> = {};
  for (const [name, spec] of Object.entries(declared)) out[name] = spec;
  return out;
}

const strings = Schema.Record(Schema.String, Schema.String);
const apiStyle = Schema.NullOr(Schema.Literals(["openai-chat", "openai-responses", "openai-codex", "anthropic", "gemini"]));
const apiStyleInput = Schema.Union([apiStyle, Schema.Literal("")]);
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

const upsert = Effect.fn("Providers.upsert")(function*(request: HttpServerRequest.HttpServerRequest, provider: string, scope?: string) {
  const { env, auth: { tenantId } } = yield* tenantRequest;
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

const list = Effect.fn("Providers.list")(function*(scope?: string) {
  if (scope === "") return yield* new BadRequestError({ code: "invalid_request", message: "Key scope is required" });
  const providers = yield* tenantRpc((target) => scope === undefined ? target.listProviders() : target.listProviders(scope));
  return json(scope === undefined ? { providers } : { scope, providers });
});

function remove(name: string, run: (target: ReturnType<typeof getTenantStub>) => Promise<void>) {
  return tenantRpc(run).pipe(Effect.as(json({ deleted: true })), Effect.withSpan(name));
}

export function providersHandlers(api: typeof CamelRunApi) {
  return HttpApiBuilder.group(api, "providers", (handlers) => handlers
    .handleRaw("upsert", ({ request, params }) => upsert(request, params.provider.toLowerCase()))
    .handleRaw("upsertScoped", ({ request, params }) => upsert(request, params.provider.toLowerCase(), params.scope.trim()))
    .handleRaw("list", () => list())
    .handleRaw("listScoped", ({ params }) => list(params.scope.trim()))
    .handleRaw("delete", ({ params }) => remove("Providers.delete", (target) => target.deleteProvider(params.provider)))
    .handleRaw("deleteScoped", ({ params }) => remove("Providers.deleteScoped", (target) => target.deleteProvider(params.provider, params.scope.trim())))
    .handleRaw("deleteScope", ({ params }) => remove("Providers.deleteScope", (target) => target.deleteKeyScope(params.scope.trim()))));
}
