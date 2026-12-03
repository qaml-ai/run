import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import type { TenantState } from "./runtime.ts";
import { createConsoleSessionCookie } from "../../../shared/console-session.ts";
import { SCAN_LOGIN_TTL_SECONDS } from "../../../shared/scan-login.ts";
import { mintTenantApiKey, randomId } from "../crypto.ts";
import { ApiError, SCAN_LOGIN_SESSION_KEY_NAME } from "../types.ts";
import { requireProfile, readProfileOrNull } from "./profile.ts";
import { insertApiKey } from "./keys.ts";
import { ensureSql } from "./schema.ts";
import { BadRequestError, ForbiddenError, ConflictError } from "../effect/errors.ts";
import { DoSqlite } from "../effect/do-sqlite.ts";

export interface V1MigrationClaim {
  v1Tenant: string;
  /** The owning v2 tenant; null for an excluded v1 account. */
  v2Tenant: string | null;
  /** `claiming` until applied, `done` after, `manual` when migrated by hand before this flow, `excluded` for abuse. */
  state: "claiming" | "done" | "manual" | "excluded";
  at: number;
  /** True only for the caller that holds the claim's lease and must apply it now. */
  apply: boolean;
}

type V1MigrationRow = {
  v1_tenant: string;
  v2_tenant: string | null;
  state: string;
  at: number;
  matched_by: string | null;
  lease_until: number | null;
  summary_json: string | null;
};

export interface V1MigrationNoticeEntry {
  v1Tenant: string;
  at: number;
  creditUsd: number;
  definitions: number;
  agents: number;
  schedules: number;
  channels: number;
  /** Definitions kept without a model because their v1 model has no v2 equivalent. */
  modelsToChoose: string[];
  /** What to set up again because its secrets did not move: MCP servers with tokens, channels, webhooks. */
  secretsToReenter: string[];
  providerKeys: string[];
}

export interface V1MigrationNotice {
  entries: V1MigrationNoticeEntry[];
  dismissedAt: number | null;
}

export const CONSOLE_ACCOUNTS_DO_NAME = "__console_accounts__";

export function legacyGithubMissingEmail(account: { id: string; tenantId: string }): ApiError {
  console.warn({ code: "legacy_github_missing_email", accountId: account.id, tenantId: account.tenantId });
  return new ApiError(409, "account_link_required", "This legacy GitHub account has no email on file. Email support@camelai.com for one-time account linking.");
}

export function isScanLoginTenantId(tenantId: string): boolean {
  return /^tnt_scan_[a-f0-9]{32}$/.test(tenantId);
}

/** The one-time console notice of what moved from v1 accounts (merged per v1 tenant), until dismissed. */
export async function recordV1MigrationNotice(runtime: TenantState, entry: V1MigrationNoticeEntry): Promise<void> {
  requireProfile(runtime);
  runtime.transactionSync(() => {
    const raw = runtime.sql.exec<{ v: string }>(`SELECT v FROM tenant_kv WHERE k = 'v1_migration_notice'`).toArray()[0]?.v;
    const notice = (raw ? JSON.parse(raw) : { entries: [], dismissedAt: null }) as V1MigrationNotice;
    const entries = notice.entries.filter(existing => existing.v1Tenant !== entry.v1Tenant);
    entries.push(entry);
    runtime.sql.exec(
      `INSERT OR REPLACE INTO tenant_kv (k, v) VALUES ('v1_migration_notice', ?1)`,
      JSON.stringify({ entries, dismissedAt: null } satisfies V1MigrationNotice),
    );
  });
}

export async function getV1MigrationNotice(runtime: TenantState): Promise<V1MigrationNotice | null> {
  requireProfile(runtime);
  const raw = runtime.sql.exec<{ v: string }>(`SELECT v FROM tenant_kv WHERE k = 'v1_migration_notice'`).toArray()[0]?.v;
  return raw ? (JSON.parse(raw) as V1MigrationNotice) : null;
}

export async function dismissV1MigrationNotice(runtime: TenantState): Promise<boolean> {
  requireProfile(runtime);
  const raw = runtime.sql.exec<{ v: string }>(`SELECT v FROM tenant_kv WHERE k = 'v1_migration_notice'`).toArray()[0]?.v;
  if (!raw) return false;
  const notice = JSON.parse(raw) as V1MigrationNotice;
  runtime.sql.exec(
    `UPDATE tenant_kv SET v = ?1 WHERE k = 'v1_migration_notice'`,
    JSON.stringify({ ...notice, dismissedAt: notice.dismissedAt ?? runtime.now() }),
  );
  return true;
}

// ---- Scan login (dedicated tenant) ----

function ensureScanLoginTables(runtime: TenantState): void {
  if (runtime.scanLoginSchemaReady) return;
  runtime.runSync(createScanLoginTables());
  runtime.scanLoginSchemaReady = true;
}

const createScanLoginTables = Effect.fn("TenantConsole.createScanLoginTables")(function*() {
  const db = yield* DoSqlite;
  yield* db.exec(`
    CREATE TABLE IF NOT EXISTS scan_login_tokens (
      id TEXT PRIMARY KEY,
      token_hash TEXT NOT NULL UNIQUE,
      expires_at INTEGER NOT NULL
    );
    CREATE TABLE IF NOT EXISTS scan_login_audit (
      id INTEGER PRIMARY KEY,
      account_id TEXT NOT NULL,
      ip TEXT NOT NULL,
      token_hash_prefix TEXT NOT NULL,
      created_at INTEGER NOT NULL
    );
  `);
});

const TenantValue = Schema.Struct({ v: Schema.String });
const readScanLoginStatus = Effect.fn("TenantConsole.readScanLoginStatus")(function*() {
  const db = yield* DoSqlite;
  const [row] = yield* db.queryDecoded(TenantValue, "SELECT v FROM tenant_kv WHERE k = 'scan_login_account'");
  return row?.v;
});

export function scanLoginAccountStatus(runtime: TenantState): string | undefined {
  return runtime.runSync(readScanLoginStatus());
}

function readScanLoginAccount(runtime: TenantState) {
  const profile = readProfileOrNull(runtime);
  if (!profile || !isScanLoginTenantId(profile.id) || scanLoginAccountStatus(runtime) !== "active") return null;
  return { id: profile.id, name: profile.name, createdAt: profile.createdAt };
}

export async function listScanLoginAccounts(runtime: TenantState) {
  const account = readScanLoginAccount(runtime);
  return { accounts: account ? [account] : [] };
}

export async function createScanLoginAccount(runtime: TenantState, tenantId: string) {
  ensureSql(runtime);
  if (!isScanLoginTenantId(tenantId) || runtime.ctx.id.toString() !== runtime.env.TENANT_DO.idFromName(tenantId).toString()) {
    return null;
  }
  return runtime.transactionSync(() => {
    const account = readScanLoginAccount(runtime);
    if (account) return { account, created: false };
    if (scanLoginAccountStatus(runtime) || readProfileOrNull(runtime)) return null;
    const createdAt = runtime.now();
    const name = "Scan login";
    const sql = runtime.sql;
    sql.exec(
      `INSERT INTO tenant_profile
         (id, tenant_id, name, tier, balance_usd, monthly_cap_usd, concurrency_limit, rate_limit_rpm, created_at)
       VALUES (1, ?1, ?2, 'pro', 0, 1, 1, 120, ?3)`,
      tenantId, name, createdAt,
    );
    sql.exec("INSERT INTO tenant_kv (k, v) VALUES ('scan_login_account', 'active')");
    sql.exec("INSERT INTO tenant_kv (k, v) VALUES ('infra_credit_imported', ?1)", String(createdAt));
    return { account: { id: tenantId, name, createdAt }, created: true };
  });
}

export async function removeScanLoginAccount(runtime: TenantState): Promise<boolean> {
  if (!readScanLoginAccount(runtime)) return false;
  ensureScanLoginTables(runtime);
  return runtime.transactionSync(() => {
    const sql = runtime.sql;
    sql.exec("UPDATE tenant_kv SET v = 'removed' WHERE k = 'scan_login_account'");
    sql.exec("DELETE FROM scan_login_tokens");
    sql.exec("DELETE FROM api_keys");
    return true;
  });
}

export async function storeScanLoginToken(runtime: TenantState, id: string, hash: string): Promise<number | null> {
  if (!readScanLoginAccount(runtime)) return null;
  ensureScanLoginTables(runtime);
  return runtime.transactionSync(() => {
    const now = runtime.now();
    const expiresAt = now + SCAN_LOGIN_TTL_SECONDS * 1000;
    runtime.sql.exec("DELETE FROM scan_login_tokens WHERE expires_at <= ?1", now);
    runtime.sql.exec(
      "INSERT INTO scan_login_tokens (id, token_hash, expires_at) VALUES (?1, ?2, ?3)", id, hash, expiresAt,
    );
    return expiresAt;
  });
}

export async function revokeScanLoginToken(runtime: TenantState, id: string): Promise<boolean> {
  if (!readScanLoginAccount(runtime)) return false;
  ensureScanLoginTables(runtime);
  return runtime.sql.exec(
    "DELETE FROM scan_login_tokens WHERE id = ?1 RETURNING id", id,
  ).toArray().length > 0;
}

export async function redeemScanLoginToken(runtime: TenantState, hash: string, ip: string, requestUrl: string): Promise<string | null> {
  const account = readScanLoginAccount(runtime);
  const secret = runtime.env.CONSOLE_SESSION_SECRET;
  if (!account || !secret) return null;
  ensureScanLoginTables(runtime);
  const sql = runtime.sql;
  if (!sql.exec(
    "SELECT 1 FROM scan_login_tokens WHERE token_hash = ?1 AND expires_at > ?2", hash, runtime.now(),
  ).toArray().length) return null;

  // Prepare the normal stateless cookie before modifying SQLite. Its API key is the durable
  // session credential, so the cookie becomes usable only when this transaction commits.
  const key = await mintTenantApiKey(account.id);
  const cookie = await createConsoleSessionCookie(
    { tenantId: account.id, apiKey: key.token, name: account.name },
    secret,
    new URL(requestUrl),
  );
  return runtime.transactionSync(() => {
    const now = runtime.now();
    if (!readScanLoginAccount(runtime)) return null;
    const redeemed = sql.exec(
      "DELETE FROM scan_login_tokens WHERE token_hash = ?1 AND expires_at > ?2 RETURNING id", hash, now,
    ).toArray();
    if (!redeemed.length) return null;
    insertApiKey(runtime, { id: key.id, name: SCAN_LOGIN_SESSION_KEY_NAME, prefix: key.prefix, keyHash: key.keyHash, scopes: ["*"] });
    sql.exec(
      "INSERT INTO scan_login_audit (account_id, ip, token_hash_prefix, created_at) VALUES (?1, ?2, ?3, ?4)",
      account.id, ip, hash.slice(0, 12), now,
    );
    return cookie;
  });
}

// ---- 10. Console Accounts Directory (used on singleton TenantDO "__console_accounts__") ----

export async function hasScanLoginAccountConflict(runtime: TenantState, tenantId: string): Promise<boolean> {
  ensureConsoleAccountTables(runtime);
  return runtime.sql.exec(
    `SELECT 1 FROM ops_tenants WHERE tenant_id = ?1
     UNION ALL SELECT 1 FROM console_accounts WHERE tenant_id = ?1 LIMIT 1`,
    tenantId,
  ).toArray().length > 0;
}

export function ensureConsoleAccountTables(runtime: TenantState): void {
  if (runtime.consoleAccountsSchemaReady) return;
  runtime.runSync(createConsoleAccountTables());
  runtime.consoleAccountsSchemaReady = true;
}

const SqliteColumn = Schema.Struct({ name: Schema.String });
const createConsoleAccountTables = Effect.fn("TenantConsole.createAccountTables")(function*() {
  const db = yield* DoSqlite;
  yield* db.exec(`
    CREATE TABLE IF NOT EXISTS console_accounts (
      id TEXT PRIMARY KEY,
      tenant_id TEXT NOT NULL,
      email TEXT,
      login TEXT,
      name TEXT,
      password_hash TEXT,
      password_salt TEXT,
      sealed_console_key TEXT,
      created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL
    );
    DROP INDEX IF EXISTS idx_console_accounts_email;
    CREATE INDEX IF NOT EXISTS idx_console_accounts_email_lookup
      ON console_accounts(email) WHERE email IS NOT NULL;
    CREATE INDEX IF NOT EXISTS idx_console_accounts_normalized_email ON console_accounts(lower(trim(email))) WHERE email IS NOT NULL;
    CREATE TABLE IF NOT EXISTS console_identities (
      identity_key TEXT PRIMARY KEY,
      account_id TEXT NOT NULL,
      created_at INTEGER NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_console_identities_account
      ON console_identities(account_id);
    CREATE TABLE IF NOT EXISTS console_identity_proofs (
      identity_key TEXT PRIMARY KEY,
      account_id TEXT NOT NULL,
      verified_emails TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS ops_tenants (
      tenant_id TEXT PRIMARY KEY,
      name TEXT,
      kind TEXT NOT NULL DEFAULT 'self_serve',
      sign_in TEXT,
      email TEXT,
      login TEXT,
      signup_source_json TEXT,
      created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL
    );
    CREATE TABLE IF NOT EXISTS channel_routes (
      channel_id TEXT PRIMARY KEY,
      tenant_id TEXT NOT NULL,
      created_at INTEGER NOT NULL
    );
    CREATE TABLE IF NOT EXISTS channel_email_routes (
      address TEXT PRIMARY KEY,
      channel_id TEXT NOT NULL,
      tenant_id TEXT NOT NULL,
      created_at INTEGER NOT NULL
    );
    CREATE TABLE IF NOT EXISTS v1_migrations (
      v1_tenant TEXT PRIMARY KEY,
      v2_tenant TEXT,
      state TEXT NOT NULL,
      at INTEGER NOT NULL,
      matched_by TEXT,
      lease_until INTEGER,
      summary_json TEXT
    );
  `);
  const opsCols = yield* db.queryDecoded(SqliteColumn, "PRAGMA table_info(ops_tenants)");
  if (!opsCols.some(({ name }) => name === "signup_source_json")) {
    yield* db.exec("ALTER TABLE ops_tenants ADD COLUMN signup_source_json TEXT");
  }
});

// ---- v1 account migration claims (singleton "__console_accounts__") ----
// One row per v1 tenant, written compare-and-set: the first v2 tenant to claim it owns it for good. `claiming`
// carries a lease so a concurrent claim for the same v2 tenant waits instead of applying twice; an expired lease
// (a crashed attempt) is taken over by the same v2 tenant's next sign-in. See worker/src/v1-migration.ts.

export async function claimV1Migration(runtime: TenantState, input: {
  v1Tenant: string;
  v2Tenant: string;
  matchedBy: string;
  disposition: "migrate" | "excluded" | "premigrated";
  premigratedTo?: string | null;
  leaseMs?: number;
}): Promise<V1MigrationClaim> {
  ensureConsoleAccountTables(runtime);
  if (!input.v1Tenant || !input.v2Tenant) throw new BadRequestError({ code: "invalid_request", message: "v1Tenant and v2Tenant are required" });
  const now = runtime.now();
  const leaseUntil = now + Math.max(1_000, input.leaseMs ?? 5 * 60_000);
  return runtime.transactionSync(() => {
    const sql = runtime.sql;
    const row = sql.exec<V1MigrationRow>(`SELECT * FROM v1_migrations WHERE v1_tenant = ?1`, input.v1Tenant).toArray()[0];
    if (!row) {
      const state = input.disposition === "excluded" ? "excluded" : input.disposition === "premigrated" ? "manual" : "claiming";
      const owner = input.disposition === "excluded" ? null : input.disposition === "premigrated" ? (input.premigratedTo ?? null) : input.v2Tenant;
      sql.exec(
        `INSERT INTO v1_migrations (v1_tenant, v2_tenant, state, at, matched_by, lease_until) VALUES (?1, ?2, ?3, ?4, ?5, ?6)`,
        input.v1Tenant, owner, state, now, input.matchedBy, state === "claiming" ? leaseUntil : null,
      );
      return { v1Tenant: input.v1Tenant, v2Tenant: owner, state, at: now, apply: state === "claiming" };
    }
    const view = { v1Tenant: row.v1_tenant, v2Tenant: row.v2_tenant, state: row.state as V1MigrationClaim["state"], at: Number(row.at) };
    if (row.state === "claiming" && row.v2_tenant === input.v2Tenant && Number(row.lease_until ?? 0) <= now) {
      sql.exec(`UPDATE v1_migrations SET lease_until = ?2 WHERE v1_tenant = ?1`, input.v1Tenant, leaseUntil);
      return { ...view, apply: true };
    }
    return { ...view, apply: false };
  });
}

export async function completeV1Migration(runtime: TenantState, input: { v1Tenant: string; v2Tenant: string; summary: unknown }): Promise<boolean> {
  ensureConsoleAccountTables(runtime);
  const cursor = runtime.sql.exec(
    `UPDATE v1_migrations SET state = 'done', at = ?3, lease_until = NULL, summary_json = ?4
     WHERE v1_tenant = ?1 AND v2_tenant = ?2 AND state = 'claiming'`,
    input.v1Tenant, input.v2Tenant, runtime.now(), JSON.stringify(input.summary ?? null),
  );
  return cursor.rowsWritten > 0;
}

export async function releaseV1MigrationLease(runtime: TenantState, input: { v1Tenant: string; v2Tenant: string }): Promise<void> {
  ensureConsoleAccountTables(runtime);
  runtime.sql.exec(
    `UPDATE v1_migrations SET lease_until = 0 WHERE v1_tenant = ?1 AND v2_tenant = ?2 AND state = 'claiming'`,
    input.v1Tenant, input.v2Tenant,
  );
}

export async function getV1Migration(runtime: TenantState, v1Tenant: string): Promise<(V1MigrationClaim & { matchedBy: string | null; summary: unknown }) | null> {
  ensureConsoleAccountTables(runtime);
  const row = runtime.sql.exec<V1MigrationRow>(`SELECT * FROM v1_migrations WHERE v1_tenant = ?1`, v1Tenant).toArray()[0];
  if (!row) return null;
  return {
    v1Tenant: row.v1_tenant, v2Tenant: row.v2_tenant, state: row.state as V1MigrationClaim["state"], at: Number(row.at), apply: false,
    matchedBy: row.matched_by, summary: row.summary_json ? JSON.parse(row.summary_json) : null,
  };
}

export async function listV1Migrations(runtime: TenantState): Promise<Array<Omit<V1MigrationClaim, "apply"> & { matchedBy: string | null }>> {
  ensureConsoleAccountTables(runtime);
  return runtime.sql.exec<V1MigrationRow>(`SELECT * FROM v1_migrations ORDER BY at`).toArray().map(row => ({
    v1Tenant: row.v1_tenant, v2Tenant: row.v2_tenant, state: row.state as V1MigrationClaim["state"], at: Number(row.at), matchedBy: row.matched_by,
  }));
}

const nullableText = Schema.NullOr(Schema.String);
const ConsoleAccountRow = Schema.Struct({
  id: Schema.String,
  tenant_id: Schema.String,
  email: nullableText,
  login: nullableText,
  name: nullableText,
  password_hash: nullableText,
  password_salt: nullableText,
  sealed_console_key: nullableText,
  created_at: Schema.Number,
  updated_at: Schema.Number,
});

const readConsoleAccount = Effect.fn("TenantConsole.readAccount")(function*(accountId: string) {
  const db = yield* DoSqlite;
  const [row] = yield* db.queryDecoded(ConsoleAccountRow,
    `SELECT * FROM console_accounts WHERE id = ?1 LIMIT 1`, accountId,
  );
  return row;
});

function readConsoleAccountById(runtime: TenantState, accountId: string): {
  id: string;
  tenantId: string;
  email: string | null;
  login: string | null;
  name: string | null;
  passwordHash: string | null;
  passwordSalt: string | null;
  sealedConsoleKey: string | null;
  createdAt: number;
  updatedAt: number;
} | null {
  const row = runtime.runSync(readConsoleAccount(accountId));
  if (!row) return null;
  return {
    id: row.id,
    tenantId: row.tenant_id,
    email: row.email,
    login: row.login,
    name: row.name,
    passwordHash: row.password_hash,
    passwordSalt: row.password_salt,
    sealedConsoleKey: row.sealed_console_key,
    createdAt: Number(row.created_at),
    updatedAt: Number(row.updated_at),
  };
}

function consoleOAuthKey(runtime: TenantState, keys: string[]): string | undefined {
  return keys.find(key => /^(github|google):/.test(key));
}

function saveConsoleIdentityProof(runtime: TenantState, keys: string[], accountId: string, emails: string[] | undefined): void {
  const key = consoleOAuthKey(runtime, keys);
  if (!key || emails === undefined) return;
  runtime.sql.exec("INSERT INTO console_identity_proofs(identity_key, account_id, verified_emails) VALUES (?, ?, ?) ON CONFLICT(identity_key) DO UPDATE SET account_id=excluded.account_id, verified_emails=excluded.verified_emails", key, accountId, JSON.stringify(emails));
}

function assertConsoleOAuthLink(runtime: TenantState, account: NonNullable<ReturnType<typeof readConsoleAccountById>>, keys: string[]): void {
  const oauthKey = consoleOAuthKey(runtime, keys);
  if (!oauthKey || !account.passwordHash) return;
  const alreadyLinked = runtime.sql.exec(
    "SELECT 1 FROM console_identities WHERE identity_key = ?1 AND account_id = ?2", oauthKey, account.id,
  ).toArray().length > 0;
  if (!alreadyLinked) {
    // No sender currently verifies password signups. Email ownership alone must
    // not retain a password that somebody else may have registered first.
    throw new ConflictError({ code: "account_link_required", message: "This email already has a password account. Sign in with its password, or contact support to recover the account and link GitHub or Google." });
  }
}

function saveConsoleIdentity(runtime: TenantState, key: string, accountId: string, now: number): void {
  const previous = runtime.sql.exec<{ account_id: string }>(
    "SELECT account_id FROM console_identities WHERE identity_key = ?1", key,
  ).toArray()[0];
  if (previous && previous.account_id !== accountId) {
    // Usernames can be recycled. A new account can authenticate by its stable
    // provider ID without transferring an older account's username alias.
    if (key.startsWith("github_login:")) return;
    if (key.startsWith("email:")) {
      console.warn({ code: "oauth_email_identity_conflict", message: "Existing email identity retained" });
      return;
    }
    throw new ConflictError({ code: "identity_conflict", message: "This sign-in identity changed during account creation. Please sign in again." });
  }
  runtime.sql.exec(
    "INSERT OR IGNORE INTO console_identities (identity_key, account_id, created_at) VALUES (?1, ?2, ?3)", key, accountId, now,
  );
}

function findConsoleAccountByIdentityKeys(runtime: TenantState, keys: string[], verifiedEmails: string[] = []): ReturnType<typeof readConsoleAccountById> {
  // A bound immutable provider ID wins over display aliases and changed emails.
  for (const key of keys.filter(key => key && !key.startsWith("github_login:") && !key.startsWith("email:"))) {
    const ident = runtime.sql
      .exec<{ account_id: string }>(`SELECT account_id FROM console_identities WHERE identity_key = ?1 LIMIT 1`, key)
      .toArray()[0];
    if (ident) {
      const acct = readConsoleAccountById(runtime, ident.account_id);
      if (!acct) continue;
      assertConsoleOAuthLink(runtime, acct, keys);
      return acct;
    }
  }
  if (keys.some(key => key.startsWith("github:"))) {
    for (const alias of keys.filter(key => key.startsWith("github_login:"))) {
      const row = runtime.sql.exec<{ account_id: string }>(
        "SELECT account_id FROM console_identities WHERE identity_key = ?", alias,
      ).toArray()[0];
      if (!row) continue;
      const bound = runtime.sql.exec(
        "SELECT 1 FROM console_identities WHERE account_id = ? AND identity_key LIKE 'github:%' LIMIT 1", row.account_id,
      ).toArray().length > 0;
      if (bound) continue;
      const account = readConsoleAccountById(runtime, row.account_id);
      if (!account) continue;
      if (!account.email) throw legacyGithubMissingEmail(account);
      if (!verifiedEmails.includes(account.email.trim().toLowerCase())) {
        throw new ConflictError({ code: "account_link_required", message: "This GitHub username belongs to a legacy account. Verify that account's email address on GitHub, or contact support to recover and link the account." });
      }
      assertConsoleOAuthLink(runtime, account, keys);
      return account;
    }
  }
  for (const key of keys.filter(key => key.startsWith("email:"))) {
    const row = runtime.sql.exec<{ account_id: string }>("SELECT account_id FROM console_identities WHERE identity_key = ?", key).toArray()[0];
    const account = row ? readConsoleAccountById(runtime, row.account_id) : null;
    if (account) { assertConsoleOAuthLink(runtime, account, keys); return account; }
  }
  return null;
}

export async function consoleIdentityInventory(runtime: TenantState): Promise<{ githubAliasOnlyAccounts: number }> {
  ensureConsoleAccountTables(runtime);
  const row = runtime.sql.exec<{ count: number }>(
    "SELECT COUNT(*) AS count FROM console_accounts a WHERE EXISTS (SELECT 1 FROM console_identities i WHERE i.account_id = a.id AND i.identity_key LIKE 'github_login:%') AND NOT EXISTS (SELECT 1 FROM console_identities i WHERE i.account_id = a.id AND i.identity_key LIKE 'github:%')",
  ).one();
  return { githubAliasOnlyAccounts: Number(row.count) };
}

export async function lookupConsoleAccount(runtime: TenantState, input: {
  identityKeys: string[];
  email?: string | null;
  matchNormalizedEmail?: boolean;
  verifiedEmails?: string[];
  unclaimedGithubLogin?: string | null;
  rejectPasswordLink?: boolean;
}): Promise<{
  id: string;
  tenantId: string;
  email: string | null;
  login: string | null;
  name: string | null;
  passwordHash: string | null;
  passwordSalt: string | null;
  sealedConsoleKey: string | null;
  providerVerifiedEmails?: string[];
} | null> {
  ensureConsoleAccountTables(runtime);
  const lookupKeys = input.rejectPasswordLink ? input.identityKeys.filter(key => !key.startsWith("email:")) : [...input.identityKeys];
  if (input.unclaimedGithubLogin && !lookupKeys.some(key => key.startsWith("github_login:"))) lookupKeys.push(`github_login:${input.unclaimedGithubLogin.trim().toLowerCase()}`);
  const byIdent = findConsoleAccountByIdentityKeys(runtime, lookupKeys, input.verifiedEmails);
  if (byIdent) {
    const key = consoleOAuthKey(runtime, input.identityKeys);
    const proof = key ? runtime.sql.exec<{ verified_emails: string }>("SELECT verified_emails FROM console_identity_proofs WHERE identity_key = ? AND account_id = ?", key, byIdent.id).toArray()[0] : null;
    return { ...byIdent, ...(proof ? { providerVerifiedEmails: JSON.parse(proof.verified_emails) as string[] } : {}) };
  }
  if (input.email) {
    // Grant eligibility also checks historical directory rows saved before email normalization.
    const emailColumn = input.matchNormalizedEmail ? "lower(trim(email))" : "email";
    const email = input.matchNormalizedEmail ? input.email.trim().toLowerCase() : input.email;
    const row = runtime.sql
      .exec<{ id: string }>(`SELECT id FROM console_accounts WHERE email IS NOT NULL AND ${emailColumn} = ?1
        AND (?2 = 0 OR password_hash IS NULL) LIMIT 1`, email, input.rejectPasswordLink ? 1 : 0)
      .toArray()[0];
    if (row) {
      const account = readConsoleAccountById(runtime, row.id);
      if (account) assertConsoleOAuthLink(runtime, account, input.identityKeys);
      return account;
    }
  }
  return null;
}

export async function saveConsoleAccount(runtime: TenantState, input: {
  accountId?: string;
  tenantId: string;
  identityKeys: string[];
  email?: string | null;
  login?: string | null;
  name?: string | null;
  passwordHash?: string | null;
  passwordSalt?: string | null;
  sealedConsoleKey?: string | null;
  replaceConsoleKey?: boolean;
  previousSealedConsoleKey?: string | null;
  requireNewEmail?: boolean;
  verifiedEmails?: string[];
  unclaimedGithubLogin?: string | null;
  rejectPasswordLink?: boolean;
}): Promise<{
  id: string;
  tenantId: string;
  email: string | null;
  login: string | null;
  name: string | null;
  sealedConsoleKey: string | null;
  created: boolean;
}> {
  ensureConsoleAccountTables(runtime);
  const now = runtime.now();
  return runtime.transactionSync(() => {
    let existing = input.accountId ? readConsoleAccountById(runtime, input.accountId) : null;
    if (!existing) {
      existing = findConsoleAccountByIdentityKeys(runtime, input.rejectPasswordLink ? input.identityKeys.filter(key => !key.startsWith("email:")) : input.identityKeys, input.verifiedEmails);
    }
    if (!existing && input.email) {
      const row = runtime.sql
        .exec<{ id: string }>(`SELECT id FROM console_accounts WHERE email = ?1 AND (?2 = 0 OR password_hash IS NULL) LIMIT 1`, input.email, input.rejectPasswordLink ? 1 : 0)
        .toArray()[0];
      if (row) existing = readConsoleAccountById(runtime, row.id);
    }

    if (input.requireNewEmail && existing) {
      throw new ConflictError({ code: "email_exists", message: "An account with this email already exists" });
    }
    if (existing && existing.tenantId !== input.tenantId) {
      throw new ConflictError({ code: "account_changed", message: "This account changed during sign-in. Please sign in again." });
    }
    if (existing) {
      assertConsoleOAuthLink(runtime, existing, input.identityKeys);
      if (input.accountId && consoleOAuthKey(runtime, input.identityKeys)) {
        const current = findConsoleAccountByIdentityKeys(runtime, input.identityKeys, input.verifiedEmails);
        if (!current || current.id !== existing.id) {
          throw new ConflictError({ code: "identity_changed", message: "This sign-in identity changed during sign-in. Please sign in again." });
        }
      }
    }

    const bindsImmutableGithubId = input.identityKeys.some((k) => k.startsWith("github:"));

    if (existing) {
      const oauthKey = consoleOAuthKey(runtime, input.identityKeys);
      const stableMatch = oauthKey && runtime.sql.exec("SELECT 1 FROM console_identities WHERE identity_key = ? AND account_id = ?", oauthKey, existing.id).toArray().length > 0;
      const skippedEmails = new Set<string>();
      const identityKeys = input.identityKeys.filter(key => {
        if (!stableMatch || (!key.startsWith("email:") && !key.startsWith("oauth_email:"))) return true;
        const owner = runtime.sql.exec<{ account_id: string }>("SELECT account_id FROM console_identities WHERE identity_key = ?", key).toArray()[0];
        if (!owner || owner.account_id === existing.id) return true;
        skippedEmails.add(key.slice(key.startsWith("oauth_email:") ? "oauth_email:".length : "email:".length));
        console.warn({ code: "oauth_email_identity_conflict", message: "Stable provider sign-in retained; conflicting email link skipped" });
        return false;
      });
      const nextEmail = existing.email ?? (input.email && !skippedEmails.has(input.email) ? input.email : null);
      const nextLogin = input.login ?? existing.login ?? null;
      const nextName = input.name ?? existing.name ?? null;
      const nextPasswordHash = input.passwordHash ?? existing.passwordHash ?? null;
      const nextPasswordSalt = input.passwordSalt ?? existing.passwordSalt ?? null;
      // If concurrent sign-ins repaired the same key, keep the first committed replacement.
      const replaceKey = input.replaceConsoleKey && (input.previousSealedConsoleKey === undefined ||
        input.previousSealedConsoleKey === existing.sealedConsoleKey);
      const nextKey = replaceKey && input.sealedConsoleKey
        ? input.sealedConsoleKey : existing.sealedConsoleKey ?? input.sealedConsoleKey ?? null;
      runtime.sql.exec(
        `UPDATE console_accounts
         SET email = ?1, login = ?2, name = ?3, password_hash = ?4, password_salt = ?5,
             sealed_console_key = ?6, updated_at = ?7
         WHERE id = ?8`,
        nextEmail,
        nextLogin,
        nextName,
        nextPasswordHash,
        nextPasswordSalt,
        nextKey,
        now,
        existing.id,
      );
      for (const key of identityKeys) {
        if (!key) continue;
        saveConsoleIdentity(runtime, key, existing.id, now);
      }
      saveConsoleIdentityProof(runtime, input.identityKeys, existing.id, input.verifiedEmails);
      if (bindsImmutableGithubId) runtime.sql.exec("DELETE FROM console_identities WHERE account_id = ? AND identity_key LIKE 'github_login:%'", existing.id);
      return {
        id: existing.id,
        tenantId: existing.tenantId,
        email: nextEmail,
        login: nextLogin,
        name: nextName,
        sealedConsoleKey: nextKey,
        created: false,
      };
    }

    const accountId = input.accountId || randomId("usr", 8);
    runtime.sql.exec(
      `INSERT INTO console_accounts
        (id, tenant_id, email, login, name, password_hash, password_salt, sealed_console_key, created_at, updated_at)
       VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?9)`,
      accountId,
      input.tenantId,
      input.email ?? null,
      input.login ?? null,
      input.name ?? null,
      input.passwordHash ?? null,
      input.passwordSalt ?? null,
      input.sealedConsoleKey ?? null,
      now,
    );
    for (const key of input.identityKeys) {
      if (!key) continue;
      saveConsoleIdentity(runtime, key, accountId, now);
    }
    saveConsoleIdentityProof(runtime, input.identityKeys, accountId, input.verifiedEmails);
    return {
      id: accountId,
      tenantId: input.tenantId,
      email: input.email ?? null,
      login: input.login ?? null,
      name: input.name ?? null,
      sealedConsoleKey: input.sealedConsoleKey ?? null,
      created: true,
    };
  });
}

export async function linkConsoleAccountToTenant(runtime: TenantState, input: {
  tenantId: string;
  identityKeys: string[];
  email?: string | null;
  login?: string | null;
  name?: string | null;
  sealedConsoleKey?: string | null;
}): Promise<{ id: string; tenantId: string; linkedKeys: string[] }> {
  if (isScanLoginTenantId(input.tenantId)) {
    throw new ForbiddenError({ code: "forbidden", message: "Scan accounts cannot be linked to console identities" });
  }
  ensureConsoleAccountTables(runtime);
  const now = runtime.now();
  const keys = [...new Set(input.identityKeys.filter(Boolean))];
  return runtime.transactionSync(() => {
    const existing = runtime.sql
      .exec<{ id: string; email: string | null; login: string | null; name: string | null; sealed_console_key: string | null }>(
        `SELECT id, email, login, name, sealed_console_key FROM console_accounts WHERE tenant_id = ?1 LIMIT 1`,
        input.tenantId,
      )
      .toArray()[0];

    let accountId: string;
    if (existing) {
      accountId = existing.id;
      runtime.sql.exec(
        `UPDATE console_accounts
         SET email = COALESCE(?1, email), login = COALESCE(?2, login), name = COALESCE(?3, name),
             sealed_console_key = COALESCE(?4, sealed_console_key), updated_at = ?5
         WHERE id = ?6`,
        input.email ?? null,
        input.login ?? null,
        input.name ?? null,
        input.sealedConsoleKey ?? null,
        now,
        accountId,
      );
    } else {
      accountId = randomId("usr", 8);
      runtime.sql.exec(
        `INSERT INTO console_accounts
          (id, tenant_id, email, login, name, password_hash, password_salt, sealed_console_key, created_at, updated_at)
         VALUES (?1, ?2, ?3, ?4, ?5, NULL, NULL, ?6, ?7, ?7)`,
        accountId,
        input.tenantId,
        input.email ?? null,
        input.login ?? null,
        input.name ?? null,
        input.sealedConsoleKey ?? null,
        now,
      );
    }

    for (const key of keys) {
      runtime.sql.exec(
        `INSERT INTO console_identities (identity_key, account_id, created_at)
         VALUES (?1, ?2, ?3)
         ON CONFLICT(identity_key) DO UPDATE SET account_id = excluded.account_id`,
        key,
        accountId,
        now,
      );
    }
    return { id: accountId, tenantId: input.tenantId, linkedKeys: keys };
  });
}
