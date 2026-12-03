import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import { DoSqlite } from "../effect/do-sqlite.ts";
import type { TenantState } from "./runtime.ts";
import { getTenantStub } from "../tenant-rpc.ts";
import { assertNotManuallySuspendedEffect } from "../abuse-controls.ts";
import { mintTenantApiKey, sealSecret, vaultSecret } from "../crypto.ts";
import { STARTER_CREDIT_MODEL } from "../starter-credit.ts";
import { CONSOLE_SESSION_KEY_NAME, isConsoleSignInKeyName } from "../types.ts";
import { type TenantProfile, requireProfile, readProfileOrNull } from "./profile.ts";
import { neverInitialized } from "./schema.ts";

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

const readActiveApiKey = Effect.fn("TenantKeys.readActiveApiKey")(function*(
  column: "key_hash" | "id", value: string,
) {
  const db = yield* DoSqlite;
  const [row] = yield* db.queryDecoded(
    ApiKeyRow,
    `SELECT id, name, prefix, scopes_json, created_at, last_used_at FROM api_keys WHERE ${column} = ?1 LIMIT 1`,
    value,
  );
  if (!row) return null;
  // A valid key of an operator-suspended account is refused (403), never treated as unknown.
  yield* assertNotManuallySuspendedEffect();
  return row;
});

export function activeApiKeySync(runtime: TenantState, column: "key_hash" | "id", value: string) {
  const row = runtime.runSync(readActiveApiKey(column, value));
  if (!row) return null;
  let scopes: string[] = [];
  try {
    const parsed: unknown = JSON.parse(row.scopes_json);
    if (Array.isArray(parsed)) scopes = parsed.filter((s): s is string => typeof s === "string" && s.trim().length > 0);
  } catch {
    // Unreadable scopes fall back below, as verification always has.
  }
  // A key stored without usable scopes is a full-access key: the same rule for authentication and for the cap write.
  return {
    id: row.id, name: row.name, createdAt: row.created_at, prefix: row.prefix,
    lastUsedAt: row.last_used_at, scopes: scopes.length ? scopes : ["*"],
  };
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

export async function verifyApiKey(
  runtime: TenantState,
  keyHash: string,
): Promise<{ tenantId: string; keyId: string; scopes: string[] } | null> {
  if (neverInitialized(runtime)) return null;
  const profile = readProfileOrNull(runtime);
  if (!profile) return null;
  return verifyApiKeySync(runtime, profile, keyHash)?.auth ?? null;
}

const AgentTokenRow = Schema.Struct({ id: Schema.String });

const readActiveAgentToken = Effect.fn("TenantKeys.readActiveAgentToken")(function*(agentId: string, tokenHash: string) {
  const db = yield* DoSqlite;
  const [row] = yield* db.queryDecoded(
    AgentTokenRow,
    `SELECT id FROM agents_index WHERE id = ?1 AND token_hash = ?2 LIMIT 1`,
    agentId,
    tokenHash,
  );
  if (!row) return null;
  yield* assertNotManuallySuspendedEffect();
  return row;
});

export function verifyAgentTokenSync(
  runtime: TenantState,
  profile: TenantProfile,
  agentId: string,
  tokenHash: string,
): { tenantId: string; agentId: string } | null {
  const row = runtime.runSync(readActiveAgentToken(agentId, tokenHash));
  return row && { tenantId: profile.id, agentId: row.id };
}

export async function verifyAgentToken(
  runtime: TenantState,
  agentId: string,
  tokenHash: string,
): Promise<{ tenantId: string; agentId: string } | null> {
  if (neverInitialized(runtime)) return null;
  const profile = readProfileOrNull(runtime);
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
  const rows = runtime.sql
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

export async function deleteApiKey(runtime: TenantState, keyId: string): Promise<boolean> {
  requireProfile(runtime);
  const existing = runtime.sql
    .exec<{ id: string }>(`SELECT id FROM api_keys WHERE id = ?1 LIMIT 1`, keyId)
    .toArray();
  if (existing.length === 0) return false;
  runtime.sql.exec(`DELETE FROM api_keys WHERE id = ?1`, keyId);
  return true;
}
