// TenantDO API keys, agent tokens and provider secrets.
// Moved verbatim from the TenantDO class: each function takes the instance as `t` (see ./context.ts).
import type { Tenant } from "./context.ts";
import { getTenantStub } from "../tenant-rpc.ts";
import { assertNotManuallySuspended } from "../abuse-controls.ts";
import { mintTenantApiKey, openSecret, sealSecret, vaultSecret } from "../crypto.ts";
import { STARTER_CREDIT_MODEL } from "../starter-credit.ts";
import { CONSOLE_SESSION_KEY_NAME, isConsoleSignInKeyName, type DeclaredModelSpec, type ProviderApiStyle, type ProviderCredentials } from "../types.ts";
import type { ApiKeyView, SealedProviderRow, TenantProfile, VerifiedApiKey } from "./shared.ts";
import { readProfileOrNull, requireProfile } from "./accounts.ts";
import { neverInitialized } from "./runtime.ts";

// Before #1327, self-serve console signups used the default key that initTenant created at the profile's timestamp.
export const LEGACY_CONSOLE_KEY_CUTOFF = Date.UTC(2026, 11, 2);

export function activeApiKeySync(t: Tenant, column: "key_hash" | "id", value: string) {
  const row = t.ctx.storage.sql
    .exec<{ id: string; name: string; prefix: string; scopes_json: string; created_at: number; last_used_at: number | null }>(
      `SELECT id, name, prefix, scopes_json, created_at, last_used_at FROM api_keys WHERE ${column} = ?1 LIMIT 1`,
      value,
    )
    .toArray()[0];
  if (!row) return null;
  // A valid key of an operator-suspended account is refused (403), never treated as unknown.
  assertNotManuallySuspended(t.ctx.storage.sql);
  let scopes: string[] = [];
  try {
    const parsed: unknown = JSON.parse(row.scopes_json);
    if (Array.isArray(parsed)) scopes = parsed.filter((s): s is string => typeof s === "string" && s.trim().length > 0);
  } catch {
    // Unreadable scopes fall back below, as verification always has.
  }
  // A key stored without usable scopes is a full-access key: the same rule for authentication and for the cap write.
  return { id: row.id, name: row.name, createdAt: row.created_at, prefix: row.prefix, lastUsedAt: row.last_used_at, scopes: scopes.length ? scopes : ["*"] };
}

export function verifyApiKeySync(t: Tenant, profile: TenantProfile, keyHash: string): VerifiedApiKey | null {
  const row = activeApiKeySync(t, "key_hash", keyHash);
  if (!row) return null;
  const now = Date.now();
  const lastTouched = t.lastKeyTouchAt.get(row.id) ?? row.lastUsedAt ?? 0;
  if (now - lastTouched >= 300_000) {
    t.lastKeyTouchAt.set(row.id, now);
    t.ctx.waitUntil(
      Promise.resolve().then(() => {
        try {
          t.ctx.storage.sql.exec(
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

export async function verifyApiKey(t: Tenant, keyHash: string): Promise<{ tenantId: string; keyId: string; scopes: string[] } | null> {
  if (neverInitialized(t)) return null;
  const profile = readProfileOrNull(t);
  if (!profile) return null;
  return verifyApiKeySync(t, profile, keyHash)?.auth ?? null;
}

export function verifyAgentTokenSync(t: Tenant, profile: TenantProfile, agentId: string, tokenHash: string): { tenantId: string; agentId: string } | null {
  const row = t.ctx.storage.sql
    .exec<{ id: string }>(
      `SELECT id FROM agents_index WHERE id = ?1 AND token_hash = ?2 LIMIT 1`,
      agentId,
      tokenHash,
    )
    .toArray()[0];
  if (!row) return null;
  assertNotManuallySuspended(t.ctx.storage.sql);

  return {
    tenantId: profile.id,
    agentId: row.id,
  };
}

export async function verifyAgentToken(t: Tenant, agentId: string, tokenHash: string): Promise<{ tenantId: string; agentId: string } | null> {
  if (neverInitialized(t)) return null;
  const profile = readProfileOrNull(t);
  if (!profile) return null;
  return verifyAgentTokenSync(t, profile, agentId, tokenHash);
}

export function insertApiKey(t: Tenant, input: {
    id: string;
    name: string;
    prefix: string;
    keyHash: string;
    scopes: string[];
  }): ApiKeyView {
  const createdAt = Date.now();
  t.ctx.storage.sql.exec(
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

export async function createApiKey(t: Tenant, input: Parameters<typeof insertApiKey>[1]): Promise<ApiKeyView> {
  requireProfile(t);
  const key = insertApiKey(t, input);
  t.lastKeyTouchAt.set(input.id, key.createdAt);
  return key;
}

/** A dedicated object per tenant serializes signups and rotations while both the account
 * directory and the tenant holding api_keys can still be serving the previous version. */
export async function ensureConsoleSessionKey(t: Tenant, tenantId: string, name: string, credits: { initialStarterCreditUsd?: number; initialInfraCreditUsd?: number }): Promise<string> {
  return t.ctx.blockConcurrencyWhile(async () => {
    const tenant = getTenantStub(t.env, tenantId);
    const profile = await tenant.getProfile();
    const saved = t.ctx.storage.kv.get<{ id: string; sealed: string }>("console_session_key");
    if (profile) {
      const keys = await tenant.listApiKeys();
      const active = saved && keys.some(key => key.id === saved.id);
      for (const key of keys) {
        if (key.name === CONSOLE_SESSION_KEY_NAME && key.id !== saved?.id) await tenant.deleteApiKey(key.id);
      }
      if (saved && active) return saved.sealed;
    }
    const key = await mintTenantApiKey(tenantId);
    const sealed = await sealSecret(key.token, vaultSecret(t.env));
    // Save first. After interruption, membership in api_keys decides whether this key was issued.
    t.ctx.storage.kv.put("console_session_key", { id: key.id, sealed });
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

export async function listApiKeys(t: Tenant): Promise<ApiKeyView[]> {
  requireProfile(t);
  const rows = t.ctx.storage.sql
    .exec<{
      id: string;
      name: string;
      prefix: string;
      scopes_json: string;
      created_at: number;
      last_used_at: number | null;
    }>(`SELECT id, name, prefix, scopes_json, created_at, last_used_at FROM api_keys ORDER BY created_at DESC`)
    .toArray();
  return rows.map((r) => ({
    id: r.id,
    name: r.name,
    prefix: r.prefix,
    scopes: JSON.parse(r.scopes_json) as string[],
    createdAt: r.created_at,
    lastUsedAt: r.last_used_at,
  }));
}

export async function deleteApiKey(t: Tenant, keyId: string): Promise<boolean> {
  requireProfile(t);
  const existing = t.ctx.storage.sql
    .exec<{ id: string }>(`SELECT id FROM api_keys WHERE id = ?1 LIMIT 1`, keyId)
    .toArray();
  if (existing.length === 0) return false;
  t.ctx.storage.sql.exec(`DELETE FROM api_keys WHERE id = ?1`, keyId);
  return true;
}

// ---- 2. Provider Keys ----

export async function setProviderSecret(t: Tenant, provider: string, apiKey: string, baseUrl?: string | null, modelAliases?: Record<string, string>, options?: {
      scope?: string | null;
      headers?: Record<string, string> | null;
      apiStyle?: ProviderApiStyle | null;
      models?: Record<string, DeclaredModelSpec>;
    }): Promise<{
    provider: string;
    scope?: string;
    baseUrl: string | null;
    apiStyle?: ProviderApiStyle | null;
    modelAliases?: Record<string, string>;
    updated: true;
  }> {
  requireProfile(t);
  const norm = provider.toLowerCase();
  const scope = options?.scope?.trim() || null;
  const sealed = apiKey ? await sealSecret(apiKey, vaultSecret(t.env)) : "";
  const sealedHeaders = options?.headers !== undefined
    ? (options.headers && Object.keys(options.headers).length > 0
      ? await sealSecret(JSON.stringify(options.headers), vaultSecret(t.env))
      : null)
    : undefined;
  const apiStyle = options?.apiStyle === undefined ? undefined : (options.apiStyle ?? null);
  const now = Date.now();
  if (scope) {
    t.ctx.storage.sql.exec(
      `INSERT INTO scoped_provider_keys (scope, provider, sealed_api_key, base_url, updated_at, model_aliases_json, sealed_headers_json, api_style, model_specs_json)
         VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?11)
         ON CONFLICT(scope, provider) DO UPDATE SET
           model_specs_json = coalesce(excluded.model_specs_json, scoped_provider_keys.model_specs_json),
           sealed_api_key = excluded.sealed_api_key,
           base_url = excluded.base_url,
           updated_at = excluded.updated_at,
           model_aliases_json = coalesce(excluded.model_aliases_json, scoped_provider_keys.model_aliases_json),
           sealed_headers_json = CASE WHEN ?9 = 1 THEN excluded.sealed_headers_json ELSE scoped_provider_keys.sealed_headers_json END,
           api_style = CASE WHEN ?10 = 1 THEN excluded.api_style ELSE scoped_provider_keys.api_style END`,
      scope,
      norm,
      sealed,
      baseUrl ?? null,
      now,
      modelAliases === undefined ? null : JSON.stringify(modelAliases),
      sealedHeaders ?? null,
      apiStyle ?? null,
      options?.headers !== undefined ? 1 : 0,
      options?.apiStyle !== undefined ? 1 : 0,
      options?.models === undefined ? null : JSON.stringify(options.models),
    );
  } else {
    t.ctx.storage.sql.exec(
      `INSERT INTO provider_keys (provider, sealed_api_key, base_url, updated_at, model_aliases_json, sealed_headers_json, api_style, model_specs_json)
         VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?10)
         ON CONFLICT(provider) DO UPDATE SET
           model_specs_json = coalesce(excluded.model_specs_json, provider_keys.model_specs_json),
           sealed_api_key = excluded.sealed_api_key,
           base_url = excluded.base_url,
           updated_at = excluded.updated_at,
           model_aliases_json = coalesce(excluded.model_aliases_json, provider_keys.model_aliases_json),
           sealed_headers_json = CASE WHEN ?8 = 1 THEN excluded.sealed_headers_json ELSE provider_keys.sealed_headers_json END,
           api_style = CASE WHEN ?9 = 1 THEN excluded.api_style ELSE provider_keys.api_style END`,
      norm,
      sealed,
      baseUrl ?? null,
      now,
      modelAliases === undefined ? null : JSON.stringify(modelAliases),
      sealedHeaders ?? null,
      apiStyle ?? null,
      options?.headers !== undefined ? 1 : 0,
      options?.apiStyle !== undefined ? 1 : 0,
      options?.models === undefined ? null : JSON.stringify(options.models),
    );
  }
  return {
    provider: norm,
    ...(scope ? { scope } : {}),
    baseUrl: baseUrl ?? null,
    ...(apiStyle !== undefined ? { apiStyle } : {}),
    ...(modelAliases && { modelAliases }),
    updated: true,
  };
}

export async function getProviderSecret(t: Tenant, provider: string, scope?: string | null): Promise<ProviderCredentials | null> {
  if (!readProfileOrNull(t)) return null;
  const row = findSealedProviderRow(t, [provider], scope);
  return row && await openProviderCredentials(t, row);
}

export async function openProviderCredentials(t: Tenant, row: SealedProviderRow): Promise<ProviderCredentials> {
  const headers = row.sealed_headers_json
    ? JSON.parse(await openSecret(row.sealed_headers_json, vaultSecret(t.env))) as Record<string, string>
    : undefined;
  return {
    provider: row.provider,
    apiKey: row.sealed_api_key ? await openSecret(row.sealed_api_key, vaultSecret(t.env)) : "",
    baseUrl: row.base_url,
    ...(row.model_aliases_json && { modelAliases: JSON.parse(row.model_aliases_json) as Record<string, string> }),
    ...(headers && Object.keys(headers).length > 0 && { headers }),
    ...(row.api_style && { apiStyle: row.api_style as ProviderApiStyle }),
    ...(row.model_specs_json && { models: JSON.parse(row.model_specs_json) as Record<string, DeclaredModelSpec> }),
    ...(row.scope && { scope: row.scope }),
  };
}

export async function listProviders(t: Tenant, scope?: string | null): Promise<
    Array<{
      provider: string;
      baseUrl: string | null;
      apiStyle: ProviderApiStyle | null;
      modelAliases?: Record<string, string>;
      models?: Record<string, DeclaredModelSpec>;
      updatedAt: number;
    }>
  > {
  requireProfile(t);
  const normScope = scope?.trim() || null;
  const rows = normScope
    ? t.ctx.storage.sql
      .exec<{ provider: string; base_url: string | null; api_style: string | null; model_aliases_json: string | null; model_specs_json: string | null; updated_at: number }>(
        `SELECT provider, base_url, api_style, model_aliases_json, model_specs_json, updated_at FROM scoped_provider_keys WHERE scope = ?1 ORDER BY provider ASC`,
        normScope,
      )
      .toArray()
    : t.ctx.storage.sql
      .exec<{ provider: string; base_url: string | null; api_style: string | null; model_aliases_json: string | null; model_specs_json: string | null; updated_at: number }>(
        `SELECT provider, base_url, api_style, model_aliases_json, model_specs_json, updated_at FROM provider_keys ORDER BY provider ASC`,
      )
      .toArray();
  return rows.map((r) => ({
    provider: r.provider,
    baseUrl: r.base_url,
    apiStyle: (r.api_style as ProviderApiStyle | null) ?? null,
    ...(r.model_aliases_json ? { modelAliases: JSON.parse(r.model_aliases_json) as Record<string, string> } : {}),
    ...(r.model_specs_json ? { models: JSON.parse(r.model_specs_json) as Record<string, DeclaredModelSpec> } : {}),
    updatedAt: r.updated_at,
  }));
}

export async function deleteProvider(t: Tenant, provider: string, scope?: string | null): Promise<void> {
  requireProfile(t);
  const normScope = scope?.trim() || null;
  if (normScope) {
    t.ctx.storage.sql.exec(
      `DELETE FROM scoped_provider_keys WHERE scope = ?1 AND provider = ?2`,
      normScope,
      provider.toLowerCase(),
    );
  } else {
    t.ctx.storage.sql.exec(
      `DELETE FROM provider_keys WHERE provider = ?1`,
      provider.toLowerCase(),
    );
  }
}

export async function deleteKeyScope(t: Tenant, scope: string): Promise<void> {
  requireProfile(t);
  const normScope = scope.trim();
  if (!normScope) return;
  t.ctx.storage.sql.exec(`DELETE FROM scoped_provider_keys WHERE scope = ?1`, normScope);
}

// ---- 5. Agents Directory (`agents_index`) ----

export function findSealedProviderRow(t: Tenant, candidates: string[], scope?: string | null): SealedProviderRow | null {
  const normScope = scope?.trim() || null;
  if (normScope) {
    for (const candidate of candidates) {
      const row = t.ctx.storage.sql
        .exec<SealedProviderRow>(
          `SELECT scope, provider, sealed_api_key, base_url, model_aliases_json, sealed_headers_json, api_style, model_specs_json
             FROM scoped_provider_keys WHERE scope = ?1 AND provider = ?2 LIMIT 1`,
          normScope,
          candidate.toLowerCase(),
        )
        .toArray()[0];
      if (row) return row;
    }
    return null;
  }
  for (const candidate of candidates) {
    const row = t.ctx.storage.sql
      .exec<SealedProviderRow>(
        `SELECT provider, sealed_api_key, base_url, model_aliases_json, sealed_headers_json, api_style, model_specs_json
           FROM provider_keys WHERE provider = ?1 LIMIT 1`,
        candidate.toLowerCase(),
      )
      .toArray()[0];
    if (row) return row;
  }
  return null;
}
