// TenantDO API keys, agent tokens and provider secrets.
// Moved verbatim from the TenantDO class: each function takes the instance as `t` (see ./context.ts).
import type { Tenant } from "./context.ts";
import { getTenantStub } from "../tenant-rpc.ts";
import { assertNotManuallySuspended } from "../abuse-controls.ts";
import { mintTenantApiKey, openSecret, sealSecret, vaultKeys } from "../crypto.ts";
import { STARTER_CREDIT_MODEL } from "../starter-credit.ts";
import type { OAuthCutoffs, MemberRevision } from "../teams.ts";
import { ApiError, CONSOLE_MEMBER_KEY_NAME, CONSOLE_SESSION_KEY_NAME, extractApiError, isConsoleSignInKeyName, type DeclaredModelSpec, type ProviderApiStyle, type ProviderCredentials } from "../types.ts";
import type { ApiKeyView, SealedProviderRow, TenantProfile, VerifiedApiKey } from "./shared.ts";
import { readProfileOrNull, requireProfile } from "./accounts.ts";
import { apiError } from "../lib/error-codes.ts";
import { assertCanMintScopes, tenantKeyAuth } from "../lib/scopes.ts";
import { recordOpsAuditSync } from "./ops.ts";
import { neverInitialized } from "./runtime.ts";

// Before #1327, self-serve console signups used the default key that initTenant created at the profile's timestamp.
export const LEGACY_CONSOLE_KEY_CUTOFF = Date.UTC(2026, 11, 2);

export function activeApiKeySync(t: Tenant, column: "key_hash" | "id", value: string) {
  const row = t.ctx.storage.sql
    .exec<{ id: string; name: string; prefix: string; account_id: string | null; created_by_account_id: string | null; scopes_json: string; created_at: number; last_used_at: number | null }>(
      `SELECT id, name, prefix, account_id, created_by_account_id, scopes_json, created_at, last_used_at FROM api_keys WHERE ${column} = ?1 LIMIT 1`,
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
  return { accountId: row.account_id, createdByAccountId: row.created_by_account_id, id: row.id, name: row.name, createdAt: row.created_at, prefix: row.prefix, lastUsedAt: row.last_used_at, scopes: scopes.length ? scopes : ["*"] };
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
    auth: {
      tenantId: profile.id, keyId: row.id, scopes: row.scopes,
      ...(row.accountId && { accountId: row.accountId }),
      ...(row.createdByAccountId && { createdByAccountId: row.createdByAccountId }),
      ...(row.scopes.includes("member") && (row.accountId || t.ctx.storage.sql.exec(
        "SELECT 1 FROM tenant_kv WHERE k=?", `member_scope:${row.id}`).toArray().length) && { memberGrant: true as const }),
    },
    isConsoleSignInKey: isConsoleSignInKeyName(row.name) && (row.name !== CONSOLE_MEMBER_KEY_NAME || !!row.accountId),
    isLegacyConsoleKeyCandidate: row.name === "default" && row.createdAt === profile.createdAt && profile.createdAt < LEGACY_CONSOLE_KEY_CUTOFF,
  };
}

export async function verifyApiKey(t: Tenant, keyHash: string): Promise<VerifiedApiKey["auth"] | null> {
  if (neverInitialized(t)) return null;
  const profile = readProfileOrNull(t);
  if (!profile) return null;
  return verifyApiKeySync(t, profile, keyHash)?.auth ?? null;
}

/**
 * Inspect an API key by its public `keyId` for workflow wake re-authorization.
 * Returns `{ active: false }` if the key was deleted or the tenant is suspended.
 */
export async function inspectApiKeyById(
  t: Tenant,
  keyId: string,
): Promise<{ active: boolean; scopes?: string[]; memberGrant?: true; accountId?: string }> {
  if (neverInitialized(t)) return { active: false };
  const profile = readProfileOrNull(t);
  if (!profile) return { active: false };
  let row: ReturnType<typeof activeApiKeySync>;
  try {
    row = activeApiKeySync(t, "id", keyId);
  } catch (err) {
    if (extractApiError(err)?.code === "tenant_suspended") return { active: false };
    throw err;
  }
  if (!row) return { active: false };
  const memberGrant =
    row.scopes.includes("member") &&
    (Boolean(row.accountId) ||
      t.ctx.storage.sql.exec("SELECT 1 FROM tenant_kv WHERE k=?", `member_scope:${row.id}`).toArray().length > 0);
  return {
    active: true,
    scopes: row.scopes,
    ...(memberGrant ? { memberGrant: true as const } : {}),
    ...(row.accountId ? { accountId: row.accountId } : {}),
  };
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
    createdByAccountId?: string;
  }): ApiKeyView {
  const createdAt = Date.now();
  t.ctx.storage.sql.exec(
    `INSERT INTO api_keys (id, name, prefix, key_hash, scopes_json, created_at, created_by_account_id)
       VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7)`,
    input.id,
    input.name,
    input.prefix,
    input.keyHash,
    JSON.stringify(input.scopes),
    createdAt,
    input.createdByAccountId ?? null,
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

export async function createApiKey(t: Tenant, input: Parameters<typeof insertApiKey>[1], memberGrant = false): Promise<ApiKeyView> {
  const tenantId = requireProfile(t).id;
  const key = t.ctx.storage.transactionSync(() => {
    if (input.createdByAccountId) {
      // Authentication and minting are separate RPCs. Removal or demotion can win between them.
      const member = mirrorRow(t, input.createdByAccountId);
      if (!member || member.role === "removed") throw apiError("unauthorized", "Team membership is no longer active");
      if (member.role === "member") {
        assertCanMintScopes(tenantKeyAuth({ tenantId, scopes: ["member"], memberGrant: true }), input.scopes);
      }
    }
    const created = insertApiKey(t, input);
    if (input.createdByAccountId) {
      recordOpsAuditSync(t, [{ action: "key_minted", field: input.id, oldValue: null, newValue: input.scopes }],
        `account:${input.createdByAccountId}`, null, created.createdAt);
    }
    if (memberGrant && input.scopes.includes("member")) {
      t.ctx.storage.sql.exec("INSERT INTO tenant_kv (k, v) VALUES (?, '1')", `member_scope:${input.id}`);
    }
    return created;
  });
  t.lastKeyTouchAt.set(input.id, key.createdAt);
  return key;
}

type MirrorRow = MemberRevision & { keyId: string | null; sealed: string | null };

function mirrorRow(t: Tenant, accountId: string): MirrorRow | null {
  return t.ctx.storage.sql.exec<MirrorRow>(`SELECT account_id AS accountId, role, rev, key_id AS keyId, key_sealed AS sealed
    FROM team_members WHERE account_id=?`, accountId).toArray()[0] ?? null;
}

export function getMemberMirror(t: Tenant, accountId: string): MemberRevision | null {
  requireProfile(t);
  const row = mirrorRow(t, accountId);
  return row && { accountId, role: row.role, rev: row.rev };
}

function insertMemberKey(t: Tenant, accountId: string, scopes: string, key: Awaited<ReturnType<typeof mintTenantApiKey>>) {
  t.ctx.storage.sql.exec(`INSERT INTO api_keys (id, name, prefix, key_hash, scopes_json, created_at, account_id)
    VALUES (?, ?, ?, ?, ?, ?, ?)`, key.id, CONSOLE_MEMBER_KEY_NAME, key.prefix, key.keyHash, scopes, Date.now(), accountId);
}

/**
 * Scopes that exceed a non-admin member's role or grant billing, token, or credential access.
 * Keys created by an account holding any of these scopes (or empty/unparseable scopes, which default to "*")
 * are revoked automatically when that account is demoted to member.
 */
function isDemotionRevokedScope(scope: string): boolean {
  return (
    scope === "*"
    || scope === "admin"
    || scope === "team:write"
    || scope === "team:*"
    || scope.startsWith("billing:")
    || scope.startsWith("tokens:")
    || scope.startsWith("credential:")
  );
}

function revokeElevatedKeysOnDemotionSync(t: Tenant, accountId: string): number {
  const sql = t.ctx.storage.sql;
  const rows = sql.exec<{ id: string; name: string; prefix: string; scopes_json: string }>(
    "SELECT id, name, prefix, scopes_json FROM api_keys WHERE created_by_account_id=? AND account_id IS NULL",
    accountId,
  ).toArray();
  const revoked: Array<{ action: string; field: string; oldValue: unknown; newValue: unknown }> = [];
  for (const row of rows) {
    const scopes = parseScopes(row.scopes_json).filter((s) => s.trim().length > 0);
    if (scopes.length === 0 || scopes.some(isDemotionRevokedScope)) {
      sql.exec("DELETE FROM api_keys WHERE id=?", row.id);
      sql.exec("DELETE FROM tenant_kv WHERE k=?", `member_scope:${row.id}`);
      revoked.push({
        action: "key_revoked_on_demotion",
        field: row.id,
        oldValue: { name: row.name, prefix: row.prefix, scopes: scopes.length ? scopes : ["*"] },
        newValue: null,
      });
    }
  }
  if (revoked.length) recordOpsAuditSync(t, revoked, `account:${accountId}`, "demoted_from_admin");
  return revoked.length;
}

export async function applyMember(t: Tenant, { accountId, role, rev }: MemberRevision, revokeKeysRev = 0, cutoffs?: OAuthCutoffs) {
  const tenantId = requireProfile(t).id;
  const sql = t.ctx.storage.sql;
  const before = mirrorRow(t, accountId);
  // Crypto yields. Recheck the revision and key inside the transaction before using this candidate.
  const needsFresh = role !== "removed" && (!before || (rev > before.rev && (!before.keyId || rev > before.rev + 1)));
  const candidate = needsFresh ? await mintTenantApiKey(tenantId) : null;
  const candidateSealed = candidate && await sealSecret(candidate.token, vaultKeys(t.env));
  const result = t.ctx.storage.transactionSync(() => {
    // Carry cutoffs across retries and coalesced revisions, including a rejoin before the alarm ran.
    for (const [key, at] of [[`team_grant_cutoff:${accountId}`, cutoffs?.removedGrantCutoff],
      ["team_legacy_grant_cutoff", cutoffs?.legacyGrantCutoff]] as const) {
      if (at) sql.exec(`INSERT INTO tenant_kv(k,v) VALUES(?,?) ON CONFLICT(k) DO UPDATE SET v=excluded.v
        WHERE CAST(tenant_kv.v AS INTEGER) < CAST(excluded.v AS INTEGER)`, key, String(at));
    }
    const current = mirrorRow(t, accountId);
    if (current && current.rev >= rev) {
      return { status: "stale" as const, rev: current.rev,
        sealed: current.rev === rev && current.role === role ? current.sealed : null };
    }
    // A rejoin can coalesce an unacknowledged removal. Purge once before issuing the new session.
    if (revokeKeysRev > (current?.rev ?? 0)) {
      sql.exec("DELETE FROM tenant_kv WHERE k IN (SELECT 'member_scope:' || id FROM api_keys WHERE created_by_account_id=?)", accountId);
      sql.exec("DELETE FROM api_keys WHERE created_by_account_id=?", accountId);
    }
    if (role === "member") {
      revokeElevatedKeysOnDemotionSync(t, accountId);
    }
    let keyId = current?.keyId ?? null;
    let sealed = current?.sealed ?? null;
    // A skipped revision may have removed the account before it rejoined. Retire the old session in that case.
    if (role === "removed" || (current && rev > current.rev + 1)) {
      if (keyId) sql.exec("DELETE FROM api_keys WHERE id=? AND account_id=?", keyId, accountId);
      keyId = null;
      sealed = null;
    }
    if (role !== "removed") {
      const scopes = JSON.stringify([role === "admin" ? "*" : "member"]);
      if (keyId) {
        sql.exec("UPDATE api_keys SET scopes_json=? WHERE id=? AND account_id=?", scopes, keyId, accountId);
      } else {
        if (!candidate || !candidateSealed) throw new Error("Missing candidate console key");
        keyId = candidate.id;
        sealed = candidateSealed;
        insertMemberKey(t, accountId, scopes, candidate);
      }
    }
    sql.exec(`INSERT INTO team_members (account_id, role, rev, key_id, key_sealed, updated_at) VALUES (?, ?, ?, ?, ?, ?)
      ON CONFLICT(account_id) DO UPDATE SET role=excluded.role, rev=excluded.rev, key_id=excluded.key_id,
      key_sealed=excluded.key_sealed, updated_at=excluded.updated_at`, accountId, role, rev, keyId, sealed, Date.now());
    return { status: "applied" as const, rev, sealed };
  });
  return { status: result.status, rev: result.rev, apiKey: result.sealed ? await openSecret(result.sealed, vaultKeys(t.env)) : null };
}

export async function rotateMemberKey(t: Tenant, accountId: string, notBefore: number) {
  const profile = readProfileOrNull(t);
  if (!profile) return false;
  const sql = t.ctx.storage.sql;
  const marker = `member_key_rotated:${accountId}`;
  const needsRotation = () => {
    const row = mirrorRow(t, accountId);
    if (!row?.keyId || row.role === "removed") return null;
    const last = sql.exec<{ v: string }>("SELECT v FROM tenant_kv WHERE k=?", marker).toArray()[0];
    return last && Number(last.v) >= notBefore ? null : row;
  };
  if (!needsRotation()) return false;
  const key = await mintTenantApiKey(profile.id);
  const sealed = await sealSecret(key.token, vaultKeys(t.env));
  return t.ctx.storage.transactionSync(() => {
    const row = needsRotation();
    if (!row?.keyId || !sql.exec("DELETE FROM api_keys WHERE id=? AND account_id=?", row.keyId, accountId).rowsWritten) return false;
    insertMemberKey(t, accountId, JSON.stringify([row.role === "admin" ? "*" : "member"]), key);
    sql.exec("UPDATE team_members SET key_id=?, key_sealed=? WHERE account_id=?", key.id, sealed, accountId);
    sql.exec("INSERT OR REPLACE INTO tenant_kv (k,v) VALUES (?,?)", marker, String(notBefore));
    return true;
  });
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
    const sealed = await sealSecret(key.token, vaultKeys(t.env));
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

// Internal console-session repair still needs the full key list.
const visibleToken = "account_id IS NULL AND name NOT IN ('console-session', 'scan-login-session')";

export async function listApiKeys(t: Tenant, visibleOnly = false): Promise<ApiKeyView[]> {
  requireProfile(t);
  const rows = t.ctx.storage.sql
    .exec<{
      id: string;
      name: string;
      prefix: string;
      scopes_json: string;
      created_at: number;
      last_used_at: number | null;
      created_by_account_id: string | null;
    }>(`SELECT id, name, prefix, scopes_json, created_at, last_used_at, created_by_account_id
      FROM api_keys ${visibleOnly ? `WHERE ${visibleToken}` : ""} ORDER BY created_at DESC`)
    .toArray();
  return rows.map((r) => ({
    id: r.id,
    name: r.name,
    prefix: r.prefix,
    scopes: JSON.parse(r.scopes_json) as string[],
    createdAt: r.created_at,
    lastUsedAt: r.last_used_at,
    createdBy: r.created_by_account_id ? { accountId: r.created_by_account_id, name: null } : null,
  }));
}

export function deleteVisibleToken(t: Tenant, id: string, activeId?: string): boolean {
  requireProfile(t);
  if (id === activeId && t.ctx.storage.sql.exec(`SELECT 1 FROM api_keys WHERE id=? AND ${visibleToken}`, id).toArray().length) {
    throw new ApiError(409, "cannot_revoke_active_key", "Cannot revoke the API key authenticating this request.");
  }
  return deleteKeyRow(t, id, true);
}

function deleteKeyRow(t: Tenant, id: string, visibleOnly: boolean): boolean {
  return t.ctx.storage.transactionSync(() => {
    const removed = t.ctx.storage.sql.exec(`DELETE FROM api_keys WHERE id=? ${visibleOnly ? `AND ${visibleToken}` : ""}`, id).rowsWritten;
    if (removed) t.ctx.storage.sql.exec("DELETE FROM tenant_kv WHERE k=?", `member_scope:${id}`);
    return removed > 0;
  });
}

export async function deleteApiKey(t: Tenant, keyId: string): Promise<boolean> {
  requireProfile(t);
  return deleteKeyRow(t, keyId, false);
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
  const sealed = apiKey ? await sealSecret(apiKey, vaultKeys(t.env)) : "";
  const sealedHeaders = options?.headers !== undefined
    ? (options.headers && Object.keys(options.headers).length > 0
      ? await sealSecret(JSON.stringify(options.headers), vaultKeys(t.env))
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
    ? JSON.parse(await openSecret(row.sealed_headers_json, vaultKeys(t.env))) as Record<string, string>
    : undefined;
  return {
    provider: row.provider,
    apiKey: row.sealed_api_key ? await openSecret(row.sealed_api_key, vaultKeys(t.env)) : "",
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

// ---- 6. Operator credential management (`/v2/admin/ops/tenants/:tenant/...`) ----
// Explicit, narrow operations on this tenant's stored credentials. Operators never act as the tenant: each call is
// one audited `ops_audit` row (operator identity + required reason), and no stored secret value ever leaves the DO.

/** One stored provider credential as an operator sees it: names, scope and the base URL's host, never values. */
export type OpsProviderKeyView = {
  provider: string;
  scope: string | null;
  baseUrlHost: string | null;
  apiStyle: string | null;
  hasApiKey: boolean;
  hasHeaders: boolean;
  modelAliasCount: number;
  updatedAt: number;
};

function baseUrlHost(baseUrl: string | null): string | null {
  if (!baseUrl) return null;
  try {
    return new URL(baseUrl).host || "unparseable";
  } catch {
    return "unparseable";
  }
}

type ProviderKeyRow = { scope: string | null; provider: string; base_url: string | null; api_style: string | null;
  has_key: number; has_headers: number; model_aliases_json: string | null; updated_at: number };

function providerKeyView(r: ProviderKeyRow): OpsProviderKeyView {
  let modelAliasCount = 0;
  try {
    const parsed: unknown = r.model_aliases_json ? JSON.parse(r.model_aliases_json) : null;
    if (parsed && typeof parsed === "object") modelAliasCount = Object.keys(parsed).length;
  } catch {
    // An unreadable alias map counts as none; the listing never fails on it.
  }
  return {
    provider: r.provider, scope: r.scope, baseUrlHost: baseUrlHost(r.base_url), apiStyle: r.api_style,
    hasApiKey: r.has_key === 1, hasHeaders: r.has_headers === 1, modelAliasCount, updatedAt: r.updated_at,
  };
}

const PROVIDER_KEY_COLUMNS = `provider, base_url, api_style, model_aliases_json, updated_at,
  (sealed_api_key IS NOT NULL AND sealed_api_key != '') AS has_key, (sealed_headers_json IS NOT NULL) AS has_headers`;

function readProviderKeyRows(t: Tenant): ProviderKeyRow[] {
  return [
    ...t.ctx.storage.sql.exec<ProviderKeyRow>(`SELECT NULL AS scope, ${PROVIDER_KEY_COLUMNS} FROM provider_keys ORDER BY provider`).toArray(),
    ...t.ctx.storage.sql.exec<ProviderKeyRow>(`SELECT scope, ${PROVIDER_KEY_COLUMNS} FROM scoped_provider_keys ORDER BY scope, provider`).toArray(),
  ];
}

/** Every stored provider credential (tenant-level and per key scope), with the read recorded in `ops_audit`. */
export function opsListProviderKeys(t: Tenant, actor: string, reason: string): OpsProviderKeyView[] {
  requireProfile(t);
  return t.ctx.storage.transactionSync(() => {
    const rows = readProviderKeyRows(t).map(providerKeyView);
    recordOpsAuditSync(t, [{ action: "provider_keys_listed", field: "provider_keys", oldValue: null, newValue: rows.length }], actor, reason);
    return rows;
  });
}

/** Removes one stored provider credential. False when there was none; the removal is audited with what it held. */
export function opsDeleteProviderKey(t: Tenant, provider: string, scope: string | null, actor: string, reason: string): OpsProviderKeyView | null {
  requireProfile(t);
  const norm = provider.toLowerCase();
  return t.ctx.storage.transactionSync(() => {
    const row = readProviderKeyRows(t).find((r) => r.provider === norm && r.scope === scope);
    if (!row) return null;
    if (scope) {
      t.ctx.storage.sql.exec(`DELETE FROM scoped_provider_keys WHERE scope = ?1 AND provider = ?2`, scope, norm);
    } else {
      t.ctx.storage.sql.exec(`DELETE FROM provider_keys WHERE provider = ?1`, norm);
    }
    const view = providerKeyView(row);
    recordOpsAuditSync(t, [{
      action: "provider_key_deleted", field: `provider_key:${scope ?? ""}:${norm}`,
      oldValue: { baseUrlHost: view.baseUrlHost, apiStyle: view.apiStyle, updatedAt: view.updatedAt }, newValue: null,
    }], actor, reason);
    return view;
  });
}

/** Every API key's metadata (never a value or hash), with the read recorded in `ops_audit`. */
export function opsListApiKeys(t: Tenant, actor: string, reason: string) {
  requireProfile(t);
  return t.ctx.storage.transactionSync(() => {
    const rows = t.ctx.storage.sql.exec<{ id: string; name: string; prefix: string; scopes_json: string; created_at: number;
      last_used_at: number | null; account_id: string | null; created_by_account_id: string | null }>(
      `SELECT id, name, prefix, scopes_json, created_at, last_used_at, account_id, created_by_account_id FROM api_keys ORDER BY created_at DESC`,
    ).toArray().map((r) => ({
      id: r.id, name: r.name, prefix: r.prefix, scopes: parseScopes(r.scopes_json), createdAt: r.created_at,
      lastUsedAt: r.last_used_at, accountId: r.account_id, createdByAccountId: r.created_by_account_id,
      // Console sign-in and team-member keys belong to their sessions; operators revoke only plain API keys.
      revocable: isOpsRevocable(r),
    }));
    recordOpsAuditSync(t, [{ action: "api_keys_listed", field: "api_keys", oldValue: null, newValue: rows.length }], actor, reason);
    return rows;
  });
}

function parseScopes(raw: string): string[] {
  try {
    const parsed: unknown = JSON.parse(raw);
    return Array.isArray(parsed) ? parsed.filter((v): v is string => typeof v === "string") : [];
  } catch {
    return [];
  }
}

function isOpsRevocable(r: { name: string; account_id: string | null }): boolean {
  return r.account_id === null && !isConsoleSignInKeyName(r.name);
}

/** Stores a key the API Worker minted for an operator (`mintTenantApiKey`); the token itself never reaches the DO. */
export function opsCreateApiKey(t: Tenant, input: { id: string; name: string; prefix: string; keyHash: string }, actor: string, reason: string): ApiKeyView {
  requireProfile(t);
  const key = t.ctx.storage.transactionSync(() => {
    const created = insertApiKey(t, { ...input, scopes: ["*"] });
    recordOpsAuditSync(t, [{ action: "key_minted", field: input.id, oldValue: null, newValue: { name: input.name, scopes: ["*"] } }],
      actor, reason, created.createdAt);
    return created;
  });
  t.lastKeyTouchAt.set(input.id, key.createdAt);
  return key;
}

/** Revokes one plain API key. `not_found` when it doesn't exist, `not_revocable` for a console or team-member key. */
export function opsRevokeApiKey(t: Tenant, id: string, actor: string, reason: string): "revoked" | "not_found" | "not_revocable" {
  requireProfile(t);
  return t.ctx.storage.transactionSync(() => {
    const row = t.ctx.storage.sql.exec<{ name: string; prefix: string; account_id: string | null }>(
      `SELECT name, prefix, account_id FROM api_keys WHERE id = ?1`, id).toArray()[0];
    if (!row) return "not_found";
    if (!isOpsRevocable(row)) return "not_revocable";
    t.ctx.storage.sql.exec("DELETE FROM api_keys WHERE id = ?1", id);
    t.ctx.storage.sql.exec("DELETE FROM tenant_kv WHERE k = ?1", `member_scope:${id}`);
    recordOpsAuditSync(t, [{ action: "key_revoked", field: id, oldValue: { name: row.name, prefix: row.prefix }, newValue: null }], actor, reason);
    return "revoked";
  });
}
