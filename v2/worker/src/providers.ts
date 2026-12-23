import { CREDENTIAL_PROVIDER_PREFIX, validateCredentialRecordUpsert } from "./browser-session/origin-credentials.ts";
import { BrowserBlockedUrlError, cdpEndpointFromRecord } from "./browser.ts";
import { apiError } from "./lib/reliable.ts";
import { isProductionRuntime } from "./lib/runtime-env.ts";
import { assertSafePublicUrl } from "./lib/webhook-url.ts";
import { assertModelNotRetired } from "./model-ids.ts";
import { getTenantStub } from "./tenant-rpc.ts";
import { ApiError, type AuthContext, type DeclaredModelSpec, type Env, type ProviderApiStyle } from "./types.ts";

export const ALLOWED_API_STYLES = new Set([
  "openai-chat",
  "openai-responses",
  "openai-codex",
  "anthropic",
  "gemini",
]);

/** `models`: `{ "<model id>": { contextWindow, maxTokens, input?, reasoning? } }` for models the catalog lacks. */
export function parseDeclaredModels(raw: unknown): Record<string, DeclaredModelSpec> | undefined {
  if (raw === undefined) return undefined;
  const bad = () =>
    new ApiError(
      400,
      "invalid_request",
      "`models` must map model IDs to { contextWindow, maxTokens, input?, reasoning? } with positive integer contextWindow and maxTokens",
    );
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

export function normalizeProviderScope(raw: string | undefined, maxLen?: number): string | undefined {
  if (raw === undefined) return undefined;
  const scope = raw.trim();
  if (!scope || (maxLen !== undefined && scope.length > maxLen)) {
    throw new ApiError(400, "invalid_request", maxLen ? `Key scope must be 1-${maxLen} characters` : "Key scope is required");
  }
  return scope;
}

export interface ProviderUpsertBody {
  apiKey?: unknown;
  baseUrl?: unknown;
  modelAliases?: unknown;
  headers?: unknown;
  apiStyle?: unknown;
  models?: unknown;
}

export function parseProviderUpsertBody(provider: string, body: ProviderUpsertBody, env?: Env) {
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
  const allowTestLoopback = env ? !isProductionRuntime(env) || env.ALLOW_MOCK_MODELS === "1" : true;
  if (provider === "exa" || provider === "brave" || provider === "parallel") {
    // A web_search provider: a key (or headers) and optionally an https endpoint of the tenant's own; nothing model-shaped.
    if (body.modelAliases !== undefined || body.apiStyle !== undefined) {
      throw new ApiError(400, "invalid_request", `${provider} is a web_search provider: \`modelAliases\` and \`apiStyle\` do not apply`);
    }
    if (baseUrlText && !/^https:\/\//i.test(baseUrlText) && !/^http:\/\/127\.0\.0\.1:\d+/.test(baseUrlText)) {
      throw new ApiError(400, "invalid_request", `${provider}'s \`baseUrl\` must be an https URL`);
    }
    if (baseUrlText) {
      assertSafePublicUrl(baseUrlText, {
        allowHttp: false,
        allowTestLoopback,
        label: "Provider baseUrl",
        createError: (message) => apiError("invalid_request", message),
      });
    }
  } else if (provider.startsWith(CREDENTIAL_PROVIDER_PREFIX)) {
    // A per-origin browser credential (browser-session/origin-credentials.ts): the exact origin, headers, cookies in apiKey.
    validateCredentialRecordUpsert(provider, body);
  } else if (["browser-use", "context", "firecrawl"].includes(provider.trim().toLowerCase())) {
    if (!apiKey || body.baseUrl != null || headers || body.modelAliases !== undefined || body.apiStyle != null || body.models !== undefined) {
      throw new ApiError(400, "invalid_request", `${provider} accepts only an apiKey`);
    }
  } else if (provider === "cdp") {
    // A tenant's own browser: the DevTools WebSocket URL is the record; a token goes in apiKey (as {apiKey} in the
    // URL, or Bearer) or headers, both sealed. An unauthenticated endpoint (a private Chrome container) needs neither.
    if (!baseUrlText) {
      throw new ApiError(400, "invalid_request", "a cdp provider needs `baseUrl`: the browser's DevTools WebSocket URL");
    }
    try {
      cdpEndpointFromRecord(
        {
          provider: "cdp",
          apiKey,
          baseUrl: baseUrlText,
          headers: headers ?? undefined,
        },
        env ?? ({} as Env),
      );
    } catch (err) {
      if (err instanceof BrowserBlockedUrlError || err instanceof ApiError) {
        throw apiError("invalid_request", err.message);
      }
      throw err;
    }
  } else if (baseUrlText) {
    assertSafePublicUrl(baseUrlText, {
      allowHttp: false,
      allowTestLoopback,
      label: "Provider baseUrl",
      createError: (message) => apiError("invalid_request", message),
    });
  }

  if (provider !== "cdp" && !apiKey && (!headers || Object.keys(headers).length === 0)) {
    throw new ApiError(400, "invalid_request", "`apiKey` or non-empty `headers` is required");
  }
  const aliases = body.modelAliases;
  if (
    aliases !== undefined &&
    (aliases === null ||
      typeof aliases !== "object" ||
      Array.isArray(aliases) ||
      Object.entries(aliases as Record<string, unknown>).some(
        ([model, deployment]) =>
          !model.trim() ||
          model !== model.trim() ||
          typeof deployment !== "string" ||
          !deployment.trim() ||
          deployment !== deployment.trim(),
      ))
  ) {
    throw new ApiError(400, "invalid_request", "`modelAliases` must map model IDs to non-empty upstream model names");
  }
  for (const [alias, upstream] of Object.entries((aliases ?? {}) as Record<string, string>)) {
    assertModelNotRetired(`${provider}/${alias}`);
    if (provider !== "azure") assertModelNotRetired(`${provider}/${upstream}`);
  }
  let apiStyle: ProviderApiStyle | null | undefined = undefined;
  if (body.apiStyle !== undefined) {
    if (body.apiStyle === null || body.apiStyle === "") {
      apiStyle = null;
    } else if (typeof body.apiStyle === "string" && ALLOWED_API_STYLES.has(body.apiStyle)) {
      apiStyle = body.apiStyle as ProviderApiStyle;
    } else {
      throw new ApiError(400, "invalid_request", "`apiStyle` must be one of openai-chat, openai-responses, openai-codex, anthropic, gemini");
    }
  }
  const models = parseDeclaredModels(body.models);
  for (const modelId of Object.keys(models ?? {})) {
    assertModelNotRetired(`${provider}/${modelId}`);
  }
  return {
    apiKey,
    baseUrl: baseUrlText || null,
    modelAliases: aliases as Record<string, string> | undefined,
    headers,
    apiStyle,
    models,
  };
}

export async function upsertProvider(
  env: Env,
  auth: AuthContext,
  rawProvider: string,
  body: ProviderUpsertBody,
  rawScope?: string,
) {
  const scope = normalizeProviderScope(rawScope, 100);
  const provider = rawProvider.trim().toLowerCase();
  if (!provider) throw apiError("invalid_request", "`provider` is required");
  const parsed = parseProviderUpsertBody(provider, body, env);
  return getTenantStub(env, auth.tenantId).setProviderSecret(
    provider,
    parsed.apiKey,
    parsed.baseUrl,
    parsed.modelAliases,
    {
      ...(scope !== undefined ? { scope } : {}),
      ...(parsed.headers !== undefined ? { headers: parsed.headers } : {}),
      ...(parsed.apiStyle !== undefined ? { apiStyle: parsed.apiStyle } : {}),
      ...(parsed.models !== undefined ? { models: parsed.models } : {}),
    },
  );
}

export async function listProviders(env: Env, auth: AuthContext, rawScope?: string) {
  const scope = normalizeProviderScope(rawScope);
  const providers = await getTenantStub(env, auth.tenantId).listProviders(scope);
  return scope !== undefined ? { scope, providers } : { providers };
}

export async function deleteProvider(
  env: Env,
  auth: AuthContext,
  rawProvider: string,
  rawScope?: string,
): Promise<{ deleted: true }> {
  const provider = rawProvider.trim();
  if (!provider) throw apiError("invalid_request", "`provider` is required");
  const scope = rawScope !== undefined ? rawScope.trim() : undefined;
  await getTenantStub(env, auth.tenantId).deleteProvider(provider, scope);
  return { deleted: true };
}

export async function deleteKeyScope(env: Env, auth: AuthContext, rawScope: string): Promise<{ deleted: true }> {
  const scope = normalizeProviderScope(rawScope);
  if (!scope) throw apiError("invalid_request", "Key scope is required");
  await getTenantStub(env, auth.tenantId).deleteKeyScope(scope);
  return { deleted: true };
}
