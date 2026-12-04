import * as Schema from "effect/Schema";
import { type TenantState, neverInitialized } from "./runtime.ts";
import { getTenantStub } from "../tenant-rpc.ts";
import { assertNotManuallySuspendedEffect } from "../abuse-controls.ts";
import { mintTenantApiKey, openSecret, sealSecret, vaultSecret } from "../crypto.ts";
import { STARTER_CREDIT_MODEL } from "../starter-credit.ts";
import { CONSOLE_SESSION_KEY_NAME, isConsoleSignInKeyName, type DeclaredModelSpec, type ProviderApiStyle, type ProviderCredentials } from "../types.ts";
import { type TenantProfile, requireProfile, readProfileOrNull } from "./accounts.ts";

export interface ApiKeyView {
  id: string;
  name: string;
  prefix: string;
  scopes: string[];
  createdAt: number;
  lastUsedAt: number | null;
}

export interface VerifiedApiKey {
  auth: { tenantId: string; keyId: string; scopes: string[] };
  isConsoleSignInKey: boolean;
  isLegacyConsoleKeyCandidate: boolean;
}

// Before #1327, self-serve console signups used the default key that initTenant created at the profile's timestamp.
const LEGACY_CONSOLE_KEY_CUTOFF = Date.UTC(2026, 11, 2);

const ApiKeyRow = Schema.Struct({
  id: Schema.String,
  name: Schema.String,
  prefix: Schema.String,
  scopes_json: Schema.String,
  created_at: Schema.Number,
  last_used_at: Schema.NullOr(Schema.Number),
});

const apiKeyColumns = "id, name, prefix, scopes_json, created_at, last_used_at";

function apiKeyFromRow(row: typeof ApiKeyRow.Type, scopes: string[]): ApiKeyView {
  return { id: row.id, name: row.name, prefix: row.prefix, scopes, createdAt: row.created_at, lastUsedAt: row.last_used_at };
}

export function activeApiKeySync(runtime: TenantState, column: "key_hash" | "id", value: string): ApiKeyView | null {
  const row = runtime.queryOne(ApiKeyRow, `SELECT ${apiKeyColumns} FROM api_keys WHERE ${column} = ?1 LIMIT 1`, value);
  if (!row) return null;
  // A valid key of an operator-suspended account is refused (403), never treated as unknown.
  runtime.runSync(assertNotManuallySuspendedEffect());
  let scopes: string[] = [];
  try {
    const parsed: unknown = JSON.parse(row.scopes_json);
    if (Array.isArray(parsed)) scopes = parsed.filter((s): s is string => typeof s === "string" && s.trim().length > 0);
  } catch {
    // Unreadable scopes fall back below, as verification always has.
  }
  // A key stored without usable scopes is a full-access key: the same rule for authentication and for the cap write.
  return apiKeyFromRow(row, scopes.length ? scopes : ["*"]);
}

export function verifyApiKeySync(
  runtime: TenantState,
  profile: TenantProfile,
  keyHash: string,
): VerifiedApiKey | null {
  const row = activeApiKeySync(runtime, "key_hash", keyHash);
  if (!row) return null;
  const now = runtime.now();
  const lastTouched = runtime.lastKeyTouchAt.get(row.id) ?? row.lastUsedAt ?? 0;
  if (now - lastTouched >= 300_000) {
    runtime.lastKeyTouchAt.set(row.id, now);
    runtime.ctx.waitUntil(
      Promise.resolve().then(() => {
        try {
          runtime.sql.exec(
            `UPDATE api_keys SET last_used_at = ?1 WHERE id = ?2`,
            now,
            row.id,
          );
        } catch {
          // Non-critical telemetry timestamp
        }
      }),
    );
  }

  return {
    auth: { tenantId: profile.id, keyId: row.id, scopes: row.scopes },
    isConsoleSignInKey: isConsoleSignInKeyName(row.name),
    isLegacyConsoleKeyCandidate: row.name === "default" && row.createdAt === profile.createdAt && profile.createdAt < LEGACY_CONSOLE_KEY_CUTOFF,
  };
}

/** Probe before reading the profile so an invalid credential cannot initialize a fresh TenantDO. */
export function readCredentialProfile(runtime: TenantState): TenantProfile | null {
  return neverInitialized(runtime) ? null : readProfileOrNull(runtime);
}

export async function verifyApiKey(
  runtime: TenantState,
  keyHash: string,
): Promise<{ tenantId: string; keyId: string; scopes: string[] } | null> {
  const profile = readCredentialProfile(runtime);
  if (!profile) return null;
  return verifyApiKeySync(runtime, profile, keyHash)?.auth ?? null;
}

const AgentTokenRow = Schema.Struct({ id: Schema.String });

export function verifyAgentTokenSync(
  runtime: TenantState,
  profile: TenantProfile,
  agentId: string,
  tokenHash: string,
): { tenantId: string; agentId: string } | null {
  const row = runtime.queryOne(AgentTokenRow, "SELECT id FROM agents_index WHERE id = ?1 AND token_hash = ?2 LIMIT 1", agentId, tokenHash);
  if (!row) return null;
  runtime.runSync(assertNotManuallySuspendedEffect());
  return { tenantId: profile.id, agentId: row.id };
}

export async function verifyAgentToken(
  runtime: TenantState,
  agentId: string,
  tokenHash: string,
): Promise<{ tenantId: string; agentId: string } | null> {
  const profile = readCredentialProfile(runtime);
  if (!profile) return null;
  return verifyAgentTokenSync(runtime, profile, agentId, tokenHash);
}

export function insertApiKey(runtime: TenantState, input: {
  id: string;
  name: string;
  prefix: string;
  keyHash: string;
  scopes: string[];
}): ApiKeyView {
  const createdAt = runtime.now();
  runtime.sql.exec(
    `INSERT INTO api_keys (id, name, prefix, key_hash, scopes_json, created_at)
     VALUES (?1, ?2, ?3, ?4, ?5, ?6)`,
    input.id,
    input.name,
    input.prefix,
    input.keyHash,
    JSON.stringify(input.scopes),
    createdAt,
  );
  return {
    id: input.id,
    name: input.name,
    prefix: input.prefix,
    scopes: input.scopes,
    createdAt,
    lastUsedAt: null,
  };
}

export async function createApiKey(runtime: TenantState, input: Parameters<typeof insertApiKey>[1]): Promise<ApiKeyView> {
  requireProfile(runtime);
  const key = insertApiKey(runtime, input);
  runtime.lastKeyTouchAt.set(input.id, key.createdAt);
  return key;
}

/** A dedicated object per tenant serializes signups and rotations while both the account
 * directory and the tenant holding api_keys can still be serving the previous version. */
export async function ensureConsoleSessionKey(
  runtime: TenantState,
  tenantId: string,
  name: string,
  credits: { initialStarterCreditUsd?: number; initialInfraCreditUsd?: number },
): Promise<string> {
  return runtime.ctx.blockConcurrencyWhile(async () => {
    const tenant = getTenantStub(runtime.env, tenantId);
    const profile = await tenant.getProfile();
    const saved = runtime.ctx.storage.kv.get<{ id: string; sealed: string }>("console_session_key");
    if (profile) {
      const keys = await tenant.listApiKeys();
      const active = saved && keys.some(key => key.id === saved.id);
      for (const key of keys) {
        if (key.name === CONSOLE_SESSION_KEY_NAME && key.id !== saved?.id) await tenant.deleteApiKey(key.id);
      }
      if (saved && active) return saved.sealed;
    }
    const key = await mintTenantApiKey(tenantId);
    const sealed = await sealSecret(key.token, vaultSecret(runtime.env));
    // Save first. After interruption, membership in api_keys decides whether this key was issued.
    runtime.ctx.storage.kv.put("console_session_key", { id: key.id, sealed });
    if (profile) {
      await tenant.createApiKey({ id: key.id, name: CONSOLE_SESSION_KEY_NAME, prefix: key.prefix, keyHash: key.keyHash, scopes: ["*"] });
    } else {
      await tenant.initTenant({
        tenantId, name, tier: "pro", initialCreditsUsd: 0, ...credits, starterCreditModel: STARTER_CREDIT_MODEL,
        keyId: key.id, keyPrefix: key.prefix, keyHash: key.keyHash, consoleSession: true,
      });
    }
    return sealed;
  });
}

export async function listApiKeys(runtime: TenantState): Promise<ApiKeyView[]> {
  requireProfile(runtime);
  const rows = runtime.sql.exec<typeof ApiKeyRow.Type>(`SELECT ${apiKeyColumns} FROM api_keys ORDER BY created_at DESC`).toArray();
  return rows.map(row => apiKeyFromRow(row, JSON.parse(row.scopes_json) as string[]));
}

export async function deleteApiKey(runtime: TenantState, keyId: string): Promise<boolean> {
  requireProfile(runtime);
  return runtime.sql.exec("DELETE FROM api_keys WHERE id = ?1", keyId).rowsWritten > 0;
}

// Provider and scoped credentials

export type SealedProviderRow = {
  provider: string;
  sealed_api_key: string;
  base_url: string | null;
  model_aliases_json: string | null;
  sealed_headers_json?: string | null;
  api_style?: string | null;
  model_specs_json?: string | null;
  scope?: string | null;
};

function providerKeyTable(scope: string | null): "scoped_provider_keys" | "provider_keys" {
  return scope ? "scoped_provider_keys" : "provider_keys";
}

export async function setProviderSecret(
  runtime: TenantState,
  provider: string,
  apiKey: string,
  baseUrl?: string | null,
  modelAliases?: Record<string, string>,
  options?: {
    scope?: string | null;
    headers?: Record<string, string> | null;
    apiStyle?: ProviderApiStyle | null;
    models?: Record<string, DeclaredModelSpec>;
  },
): Promise<{
  provider: string;
  scope?: string;
  baseUrl: string | null;
  apiStyle?: ProviderApiStyle | null;
  modelAliases?: Record<string, string>;
  updated: true;
}> {
  requireProfile(runtime);
  const norm = provider.toLowerCase();
  const scope = options?.scope?.trim() || null;
  const sealed = apiKey ? await sealSecret(apiKey, vaultSecret(runtime.env)) : "";
  const sealedHeaders = options?.headers !== undefined
    ? (options.headers && Object.keys(options.headers).length > 0
      ? await sealSecret(JSON.stringify(options.headers), vaultSecret(runtime.env))
      : null)
    : undefined;
  const apiStyle = options?.apiStyle;
  const table = providerKeyTable(scope);
  const scopeColumn = scope ? "scope, " : "";
  runtime.sql.exec(
    `INSERT INTO ${table} (${scopeColumn}provider, sealed_api_key, base_url, updated_at, model_aliases_json, sealed_headers_json, api_style, model_specs_json)
     VALUES (${scope ? "?, " : ""}?, ?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT(${scopeColumn}provider) DO UPDATE SET
       sealed_api_key = excluded.sealed_api_key,
       base_url = excluded.base_url,
       updated_at = excluded.updated_at,
       model_aliases_json = coalesce(excluded.model_aliases_json, ${table}.model_aliases_json),
       sealed_headers_json = CASE WHEN ? THEN excluded.sealed_headers_json ELSE ${table}.sealed_headers_json END,
       api_style = CASE WHEN ? THEN excluded.api_style ELSE ${table}.api_style END,
       model_specs_json = coalesce(excluded.model_specs_json, ${table}.model_specs_json)`,
    ...(scope ? [scope] : []),
    norm, sealed, baseUrl ?? null, runtime.now(),
    modelAliases === undefined ? null : JSON.stringify(modelAliases),
    sealedHeaders ?? null, apiStyle ?? null,
    options?.models === undefined ? null : JSON.stringify(options.models),
    Number(options?.headers !== undefined), Number(apiStyle !== undefined),
  );
  return {
    provider: norm,
    ...(scope ? { scope } : {}),
    baseUrl: baseUrl ?? null,
    ...(apiStyle !== undefined ? { apiStyle } : {}),
    ...(modelAliases && { modelAliases }),
    updated: true,
  };
}

export async function getProviderSecret(runtime: TenantState, provider: string, scope?: string | null): Promise<ProviderCredentials | null> {
  if (!readProfileOrNull(runtime)) return null;
  const row = findSealedProviderRow(runtime, [provider], scope);
  return row && await openProviderCredentials(runtime, row);
}

export async function openProviderCredentials(runtime: TenantState, row: SealedProviderRow): Promise<ProviderCredentials> {
  const headers = row.sealed_headers_json
    ? JSON.parse(await openSecret(row.sealed_headers_json, vaultSecret(runtime.env))) as Record<string, string>
    : undefined;
  return {
    provider: row.provider,
    apiKey: row.sealed_api_key ? await openSecret(row.sealed_api_key, vaultSecret(runtime.env)) : "",
    baseUrl: row.base_url,
    ...(row.model_aliases_json && { modelAliases: JSON.parse(row.model_aliases_json) as Record<string, string> }),
    ...(headers && Object.keys(headers).length > 0 && { headers }),
    ...(row.api_style && { apiStyle: row.api_style as ProviderApiStyle }),
    ...(row.model_specs_json && { models: JSON.parse(row.model_specs_json) as Record<string, DeclaredModelSpec> }),
    ...(row.scope && { scope: row.scope }),
  };
}

const ProviderListRow = Schema.Struct({
  provider: Schema.String,
  base_url: Schema.NullOr(Schema.String),
  api_style: Schema.NullOr(Schema.String),
  model_aliases_json: Schema.NullOr(Schema.String),
  model_specs_json: Schema.NullOr(Schema.String),
  updated_at: Schema.Number,
});
export async function listProviders(runtime: TenantState, scope?: string | null): Promise<
  Array<{
    provider: string;
    baseUrl: string | null;
    apiStyle: ProviderApiStyle | null;
    modelAliases?: Record<string, string>;
    models?: Record<string, DeclaredModelSpec>;
    updatedAt: number;
  }>
> {
  requireProfile(runtime);
  const normScope = scope?.trim() || null;
  const rows = runtime.queryDecoded(
    ProviderListRow,
    `SELECT provider, base_url, api_style, model_aliases_json, model_specs_json, updated_at
     FROM ${providerKeyTable(normScope)} ${normScope ? "WHERE scope = ?" : ""} ORDER BY provider ASC`,
    ...(normScope ? [normScope] : []),
  );
  return rows.map((r) => ({
    provider: r.provider,
    baseUrl: r.base_url,
    apiStyle: (r.api_style as ProviderApiStyle | null) ?? null,
    ...(r.model_aliases_json ? { modelAliases: JSON.parse(r.model_aliases_json) as Record<string, string> } : {}),
    ...(r.model_specs_json ? { models: JSON.parse(r.model_specs_json) as Record<string, DeclaredModelSpec> } : {}),
    updatedAt: r.updated_at,
  }));
}

export async function deleteProvider(runtime: TenantState, provider: string, scope?: string | null): Promise<void> {
  requireProfile(runtime);
  const normScope = scope?.trim() || null;
  runtime.sql.exec(
    `DELETE FROM ${providerKeyTable(normScope)} WHERE ${normScope ? "scope = ? AND " : ""}provider = ?`,
    ...(normScope ? [normScope] : []), provider.toLowerCase(),
  );
}

export async function deleteKeyScope(runtime: TenantState, scope: string): Promise<void> {
  requireProfile(runtime);
  const normScope = scope.trim();
  if (!normScope) return;
  runtime.sql.exec(`DELETE FROM scoped_provider_keys WHERE scope = ?1`, normScope);
}

export function findSealedProviderRow(runtime: TenantState, candidates: string[], scope?: string | null): SealedProviderRow | null {
  const normScope = scope?.trim() || null;
  const query = `SELECT ${normScope ? "scope, " : ""}provider, sealed_api_key, base_url,
      model_aliases_json, sealed_headers_json, api_style, model_specs_json
    FROM ${providerKeyTable(normScope)} WHERE ${normScope ? "scope = ? AND " : ""}provider = ? LIMIT 1`;
  for (const candidate of candidates) {
    const [row] = runtime.sql.exec<SealedProviderRow>(query, ...(normScope ? [normScope] : []), candidate.toLowerCase()).toArray();
    if (row) return row;
  }
  return null;
}
