import type { RunLimitsConfig } from "../lib/run-limits.ts";
// TenantDO profile and settings, the first API run, v1 migration, scan-login and console accounts.
// Moved verbatim from the TenantDO class: each function takes the instance as `t` (see ./context.ts).
import { ensureAccountEmailTables, lookupAddress } from "./account-email.ts";
import type { Tenant } from "./context.ts";
import { createConsoleSessionCookie, type ConsoleProvider } from "../../../shared/console-session.ts";
import { SCAN_LOGIN_TTL_SECONDS } from "../../../shared/scan-login.ts";
import { constantTimeEqual, mintTenantApiKey, openSecret, randomId, vaultKeys } from "../crypto.ts";
import { recordFirstApiKeyRunAnalytics } from "../funnel-analytics.ts";
import { STARTER_CREDIT_MODEL, isStarterCreditModel, type PlatformBilling } from "../starter-credit.ts";
import { assertModelNotRetired, getProviderLookupCandidates } from "../model-ids.ts";
import { BROWSER_TENANT_SESSION_LIMIT_DEFAULT } from "../lib/browser-defaults.ts";
import { parseAccountSettingsPatch } from "../lib/run-limits.ts";
import { ApiError, CONSOLE_SESSION_KEY_NAME, SCAN_LOGIN_SESSION_KEY_NAME, type AccountSettingsPatch, type SetupState } from "../types.ts";
import { applyInfraCreditGrantSync, starterModelSettings, starterOnly } from "./ledger.ts";
import { abuseControls } from "./abuse.ts";
import { isOtelEnabled } from "./otel-storage.ts";
import { countBusyAgents } from "./agents.ts";
import { countQueuedRuns } from "./admission-queue.ts";
import { findSealedProviderRow, insertApiKey } from "./keys.ts";
import { ensureColumns, ensureMemberMirror, ensureSql, neverInitialized } from "./runtime.ts";
import { refuseBindingPending, tenantBindingPending } from "../lib/transfer-window.ts";
import { type BillingMode, type FirstApiRun, type TenantProfile, type V1MigrationClaim, type V1MigrationNotice, type V1MigrationNoticeEntry, type VerifiedApiKey, isScanLoginTenantId, roundUsd } from "./shared.ts";

export type V1MigrationRow = {
  v1_tenant: string;
  v2_tenant: string | null;
  state: string;
  at: number;
  matched_by: string | null;
  lease_until: number | null;
  summary_json: string | null;
};

export function legacyGithubMissingEmail(account: { id: string; tenantId: string }): ApiError {
  console.warn({ code: "legacy_github_missing_email", accountId: account.id, tenantId: account.tenantId });
  return new ApiError(409, "account_link_required", "This legacy GitHub account has no email on file. Email support@camelai.com for one-time account linking.");
}

type ProfileWithMeta = {
  profile: TenantProfile;
  setupState: SetupState | null;
  firstApiKeyRunAt: number | null;
};

function readProfileWithMeta(t: Tenant): ProfileWithMeta | null {
  ensureSql(t);
  const row = t.ctx.storage.sql
    .exec<{
      tenant_id: string;
      name: string;
      tier: string;
      balance_usd: number;
      monthly_cap_usd: number;
      concurrency_limit: number;
      rate_limit_rpm: number;
      created_at: number;
      billing_mode: string | null;
      hard_monthly_cap: number | null;
      default_model: string | null;
      browser_session_limit?: number | null;
      setup_state?: string | null;
      first_api_key_run_at?: number | null;
    }>(`SELECT * FROM tenant_profile WHERE id = 1`)
    .toArray()[0];
  if (!row) return null;
  if (isScanLoginTenantId(row.tenant_id) && scanLoginAccountStatus(t) === "removed") return null;
  const firstApiKeyRunAt = row.first_api_key_run_at == null ? null : Number(row.first_api_key_run_at);
  t.firstApiKeyRunKnown = firstApiKeyRunAt !== null;
  const setupState: SetupState | null = row.setup_state === "skipped" || row.setup_state === "done" ? row.setup_state : null;
  return {
    profile: {
      defaultModel: row.default_model,
      id: row.tenant_id,
      name: row.name,
      tier: row.tier,
      balanceUsd: Number(row.balance_usd),
      monthlyCapUsd: Number(row.monthly_cap_usd),
      concurrencyLimit: Number(row.concurrency_limit),
      rateLimitRpm: Number(row.rate_limit_rpm),
      browserSessionLimit: row.browser_session_limit === null || row.browser_session_limit === undefined ? BROWSER_TENANT_SESSION_LIMIT_DEFAULT : Number(row.browser_session_limit),
      createdAt: Number(row.created_at),
      billingMode: row.billing_mode === "internal" ? "internal" : "prepaid",
      hardMonthlyCap: Number(row.hard_monthly_cap ?? 0) === 1,
    },
    setupState,
    firstApiKeyRunAt,
  };
}

export function readProfileOrNull(t: Tenant): TenantProfile | null {
  return readProfileWithMeta(t)?.profile ?? null;
}

export function requireProfile(t: Tenant): TenantProfile {
  const profile = readProfileOrNull(t);
  if (!profile) {
    throw new ApiError(404, "tenant_not_found", "Tenant not found");
  }
  return profile;
}

/**
 * The account's first run started with an API key or agent token, not the console's own sign-in key (V2-L20). One
 * row written per account, ever. `readProfileOrNull`, which every run authorization calls, sets the flag from the
 * column, so later runs run no statement for it, an evicted object included. A legacy console key reads the
 * identity kind once per object life while the fact is unset (a reclassification shows after the object restarts).
 */
export function recordFirstApiKeyRun(t: Tenant, credential: "agent_token" | VerifiedApiKey): void {
  if (t.firstApiKeyRunKnown) return;
  if (credential !== "agent_token") {
    if (credential.isConsoleSignInKey) return;
    if (credential.isLegacyConsoleKeyCandidate) {
      const kind = t.legacyKeyIdentityKind ?? abuseControls(t).identityKind();
      if (kind === null) return;
      t.legacyKeyIdentityKind = kind;
      if (kind === "self_serve") return;
    }
  }
  const at = Date.now();
  const credentialKind = credential === "agent_token" ? "agent_token" : "api_key";
  const updated = t.ctx.storage.sql.exec<{ tenant_id: string; created_at: number | null }>(
    `UPDATE tenant_profile SET first_api_key_run_at = ?1, first_api_key_run_credential = ?2
       WHERE id = 1 AND first_api_key_run_at IS NULL RETURNING tenant_id, created_at`,
    at, credentialKind,
  ).toArray()[0];
  t.firstApiKeyRunKnown = true;
  if (updated) {
    try {
      recordFirstApiKeyRunAnalytics(t.env, { tenantId: updated.tenant_id, credential: credentialKind, at, createdAt: updated.created_at });
    } catch {
      // Analytics never decides whether a run is authorized.
    }
  }
}

// ---- 1. Tenant Lifecycle & Auth ----

type TenantInit = {
  tenantId: string;
  name: string;
  tier?: string;
  initialCreditsUsd?: number;
  initialStarterCreditUsd?: number;
  starterCreditModel?: string;
  /** BYOK infra (VM time) starter credit, granted in the same transaction that creates the tenant. */
  initialInfraCreditUsd?: number;
  monthlyCapUsd?: number;
  concurrencyLimit?: number;
  rateLimitRpm?: number;
  consoleSession?: boolean;
  /** `internal` only for a tenant created as kind operator (one of camelAI's own products). */
  billingMode?: BillingMode;
};
type InitialKey = { keyId: string; keyPrefix: string; keyHash: string };

export async function initTenant(t: Tenant, input: TenantInit & InitialKey) {
  return initializeProfile(t, input, input);
}

/** A retry uses the existing profile and grants. The directory issues the member key after the account is saved. */
export async function initPersonalTeam(t: Tenant, input: TenantInit) {
  return readProfileOrNull(t) ?? initializeProfile(t, input, null);
}

function initializeProfile(t: Tenant, input: TenantInit, key: InitialKey | null): TenantProfile {
  ensureSql(t);
  const now = Date.now();
  const initialCredits = Number(input.initialCreditsUsd ?? 0);
  const initialStarterCredit = roundUsd(Number(input.initialStarterCreditUsd ?? 0));
  if (!Number.isFinite(initialStarterCredit) || initialStarterCredit < 0 || !isStarterCreditModel(input.starterCreditModel ?? STARTER_CREDIT_MODEL)) {
    throw new ApiError(400, "invalid_request", `Starter credit requires a non-negative amount and model ${STARTER_CREDIT_MODEL}`);
  }
  const initialInfraCredit = roundUsd(Number(input.initialInfraCreditUsd ?? 0));
  if (!Number.isFinite(initialInfraCredit) || initialInfraCredit < 0) {
    throw new ApiError(400, "invalid_request", "`initialInfraCreditUsd` must be a non-negative number");
  }

  t.ctx.storage.transactionSync(() => {
    t.ctx.storage.sql.exec(
      `INSERT INTO tenant_profile (id, tenant_id, name, tier, balance_usd, monthly_cap_usd, concurrency_limit, rate_limit_rpm, created_at, billing_mode)
         VALUES (1, ?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9)`,
      input.tenantId,
      input.name,
      input.tier ?? "pro",
      initialCredits,
      input.monthlyCapUsd ?? 1000,
      input.concurrencyLimit ?? 250,
      input.rateLimitRpm ?? 6000,
      now,
      input.billingMode === "internal" ? "internal" : "prepaid",
    );
    ensureMemberMirror(t.ctx.storage.sql);
    if (key) t.ctx.storage.sql.exec(
      `INSERT INTO api_keys (id, name, prefix, key_hash, scopes_json, created_at)
         VALUES (?1, ?5, ?2, ?3, '["*"]', ?4)`,
      key.keyId,
      key.keyPrefix,
      key.keyHash,
      now,
      input.consoleSession ? CONSOLE_SESSION_KEY_NAME : "default",
    );
    if (initialCredits !== 0) {
      t.ctx.storage.sql.exec(
        `INSERT INTO credit_ledger (id, ref_id, amount_usd, kind, note, created_at)
           VALUES (?1, 'initial_grant', ?2, 'grant', 'Initial tenant credits', ?3)`,
        randomId("led", 8),
        initialCredits,
        now,
      );
    }
    // Commit both signup grants with the tenant so concurrent attempts cannot miss or repeat them.
    if (initialStarterCredit > 0) {
      t.ctx.storage.sql.exec(
        `INSERT INTO starter_credit (id, granted_usd, allowed_model, note, created_at, updated_at)
           VALUES (1, ?1, ?2, 'Self-serve starter credit', ?3, ?3)`, initialStarterCredit, STARTER_CREDIT_MODEL, now,
      );
      t.ctx.storage.sql.exec(
        `INSERT INTO starter_credit_refs (ref_id, kind, amount_usd, created_at) VALUES ('initial_starter_grant', 'grant', ?1, ?2)`,
        initialStarterCredit, now,
      );
    }
    if (initialInfraCredit > 0) {
      applyInfraCreditGrantSync(t, initialInfraCredit, "initial_infra_grant", "Initial BYOK infra credit", now);
    }
    // A tenant created here is new: there is no legacy R2 record to import.
    t.ctx.storage.sql.exec(
      `INSERT OR IGNORE INTO tenant_kv (k, v) VALUES ('infra_credit_imported', ?1)`,
      String(now),
    );
  });

  if (key) t.lastKeyTouchAt.set(key.keyId, now);
  return requireProfile(t);
}

export async function getSettings(t: Tenant) {
  const meta = readProfileWithMeta(t);
  if (!meta) throw new ApiError(404, "tenant_not_found", "Tenant not found");
  const { profile, setupState: setup, firstApiKeyRunAt } = meta;
  const runLimits = t.ctx.storage.kv.get<RunLimitsConfig>("runLimits");
  const webProviders = t.ctx.storage.kv.get<import("../types.ts").WebProviders>("webProviders");
  const settings = starterModelSettings(t, profile);
  const isStarterOnly = starterOnly(t, profile, settings.starterCreditUsd);
  const defaultModelBlockedByStarterCredit = isStarterOnly && settings.accountDefaultModel !== null &&
    settings.defaultModel !== settings.starterCreditModel &&
    !findSealedProviderRow(t, getProviderLookupCandidates(t.env, settings.defaultModel).candidates);
  const agents = t.ctx.storage.sql.exec<{ followDefault: number; ownModel: number; ownModelInKeySet: number }>(
    `SELECT COUNT(*) FILTER (WHERE model = 'camelrun/default') AS followDefault,
              COUNT(*) FILTER (WHERE model <> 'camelrun/default') AS ownModel,
              COUNT(*) FILTER (WHERE model <> 'camelrun/default' AND key_scope IS NOT NULL) AS ownModelInKeySet
       FROM agents_index`,
  ).one();
  return {
    agents,
    ...(runLimits ? { runLimits } : {}),
    ...(webProviders ? { webProviders } : {}),
    defaultModelBlockedByStarterCredit,
    ...(isStarterOnly && { starterCreditModel: settings.starterCreditModel }),
    defaultModel: settings.accountDefaultModel,
    platformDefaultModel: settings.platformDefaultModel,
    effectiveDefaultModel: settings.defaultModel,
    setup,
    firstApiKeyRunAt,
  };
}

export async function patchSettings(t: Tenant, patch: AccountSettingsPatch) {
  requireProfile(t);
  const { defaultModel, setup, webProviders, runLimits } = parseAccountSettingsPatch(patch);
  assertModelNotRetired(defaultModel, t.env);
  t.ctx.storage.transactionSync(() => {
    if (defaultModel !== undefined) {
      t.ctx.storage.sql.exec("UPDATE tenant_profile SET default_model = ?1 WHERE id = 1", defaultModel);
    }
    if (runLimits === null) t.ctx.storage.kv.delete("runLimits");
    else if (runLimits !== undefined) t.ctx.storage.kv.put("runLimits", runLimits);
    if (webProviders === null) t.ctx.storage.kv.delete("webProviders");
    else if (webProviders !== undefined) t.ctx.storage.kv.put("webProviders", webProviders);
    if (setup !== undefined) {
      t.ctx.storage.sql.exec("UPDATE tenant_profile SET setup_state = ?1 WHERE id = 1", setup);
    }
  });
  return t.getSettings();
}

export async function getMe(t: Tenant): Promise<{
    starterCreditUsd: number;
    starterCreditModel: string;
    defaultModel: string;
    accountDefaultModel?: string | null;
    platformDefaultModel?: string;
    tenantId: string;
    tenant: string;
    name: string;
    balanceUsd: number;
    tier: string;
    busyAgents: { active: number; limit: number; queued: number };
  }> {
  const p = requireProfile(t);
  return {
    tenantId: p.id,
    tenant: p.id,
    ...starterModelSettings(t, p),
    name: p.name,
    balanceUsd: p.balanceUsd,
    tier: p.tier,
    busyAgents: {
      active: countBusyAgents(t),
      limit: p.concurrencyLimit,
      queued: countQueuedRuns(t),
    },
  };
}

export async function getProfile(t: Tenant, agentId?: string): Promise<(TenantProfile & PlatformBilling & {
    otel?: boolean;
    runLimits?: RunLimitsConfig | null;
    defaultModel: string;
    effectiveDefaultModel?: string;
    starterCreditModel: string;
    accountDefaultModel?: string | null;
    platformDefaultModel?: string;
  }) | null> {
  if (neverInitialized(t)) return null;
  const profile = readProfileOrNull(t);
  if (!profile) return null;
  const settings = starterModelSettings(t, profile);
  return {
    ...profile,
    ...settings,
    ...(agentId && isOtelEnabled(t.ctx.storage.sql, agentId) ? { otel: true } : {}),
    runLimits: t.ctx.storage.kv.get<RunLimitsConfig>("runLimits") ?? null,
    // A rolled-back Decisions Worker uses this field for its starter/platform routing.
    defaultModel: starterOnly(t, profile, settings.starterCreditUsd) ? settings.starterCreditModel : settings.platformDefaultModel,
    effectiveDefaultModel: settings.defaultModel,
    monthSpendUsd: t.getMonthSpendUsd(),
  };
}

/** The one-time console notice of what moved from v1 accounts (merged per v1 tenant), until dismissed. */
export async function recordV1MigrationNotice(t: Tenant, entry: V1MigrationNoticeEntry): Promise<void> {
  requireProfile(t);
  t.ctx.storage.transactionSync(() => {
    const raw = t.ctx.storage.sql.exec<{ v: string }>(`SELECT v FROM tenant_kv WHERE k = 'v1_migration_notice'`).toArray()[0]?.v;
    const notice = (raw ? JSON.parse(raw) : { entries: [], dismissedAt: null }) as V1MigrationNotice;
    const entries = notice.entries.filter(existing => existing.v1Tenant !== entry.v1Tenant);
    entries.push(entry);
    t.ctx.storage.sql.exec(
      `INSERT OR REPLACE INTO tenant_kv (k, v) VALUES ('v1_migration_notice', ?1)`,
      JSON.stringify({ entries, dismissedAt: null } satisfies V1MigrationNotice),
    );
  });
}

export async function getV1MigrationNotice(t: Tenant): Promise<V1MigrationNotice | null> {
  requireProfile(t);
  const raw = t.ctx.storage.sql.exec<{ v: string }>(`SELECT v FROM tenant_kv WHERE k = 'v1_migration_notice'`).toArray()[0]?.v;
  return raw ? (JSON.parse(raw) as V1MigrationNotice) : null;
}

export async function dismissV1MigrationNotice(t: Tenant): Promise<boolean> {
  requireProfile(t);
  const raw = t.ctx.storage.sql.exec<{ v: string }>(`SELECT v FROM tenant_kv WHERE k = 'v1_migration_notice'`).toArray()[0]?.v;
  if (!raw) return false;
  const notice = JSON.parse(raw) as V1MigrationNotice;
  t.ctx.storage.sql.exec(
    `UPDATE tenant_kv SET v = ?1 WHERE k = 'v1_migration_notice'`,
    JSON.stringify({ ...notice, dismissedAt: notice.dismissedAt ?? Date.now() }),
  );
  return true;
}

// ---- Scan login (dedicated tenant) ----

export function ensureScanLoginTables(t: Tenant): void {
  if (t.scanLoginSchemaReady) return;
  t.ctx.storage.sql.exec(`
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
  t.scanLoginSchemaReady = true;
}

export function scanLoginAccountStatus(t: Tenant): string | undefined {
  return t.ctx.storage.sql.exec<{ v: string }>(
    "SELECT v FROM tenant_kv WHERE k = 'scan_login_account'",
  ).toArray()[0]?.v;
}

export function readScanLoginAccount(t: Tenant) {
  const profile = readProfileOrNull(t);
  if (!profile || !isScanLoginTenantId(profile.id) || scanLoginAccountStatus(t) !== "active") return null;
  return { id: profile.id, name: profile.name, createdAt: profile.createdAt };
}

export async function listScanLoginAccounts(t: Tenant) {
  const account = readScanLoginAccount(t);
  return { accounts: account ? [account] : [] };
}

export async function createScanLoginAccount(t: Tenant, tenantId: string) {
  ensureSql(t);
  if (!isScanLoginTenantId(tenantId)) return null;
  if (tenantBindingPending(t.env)) refuseBindingPending(t.ctx, "tenant", t.bindingPending, "createScanLoginAccount");
  if (t.ctx.id.toString() !== t.env.TENANT_DO.idFromName(tenantId).toString()) {
    return null;
  }
  return t.ctx.storage.transactionSync(() => {
    const account = readScanLoginAccount(t);
    if (account) return { account, created: false };
    if (scanLoginAccountStatus(t) || readProfileOrNull(t)) return null;
    const createdAt = Date.now();
    const name = "Scan login";
    const sql = t.ctx.storage.sql;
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

export async function removeScanLoginAccount(t: Tenant): Promise<boolean> {
  if (!readScanLoginAccount(t)) return false;
  ensureScanLoginTables(t);
  return t.ctx.storage.transactionSync(() => {
    const sql = t.ctx.storage.sql;
    sql.exec("UPDATE tenant_kv SET v = 'removed' WHERE k = 'scan_login_account'");
    sql.exec("DELETE FROM scan_login_tokens");
    sql.exec("DELETE FROM api_keys");
    return true;
  });
}

export async function storeScanLoginToken(t: Tenant, id: string, hash: string): Promise<number | null> {
  if (!readScanLoginAccount(t)) return null;
  ensureScanLoginTables(t);
  return t.ctx.storage.transactionSync(() => {
    const now = Date.now();
    const expiresAt = now + SCAN_LOGIN_TTL_SECONDS * 1000;
    t.ctx.storage.sql.exec("DELETE FROM scan_login_tokens WHERE expires_at <= ?1", now);
    t.ctx.storage.sql.exec(
      "INSERT INTO scan_login_tokens (id, token_hash, expires_at) VALUES (?1, ?2, ?3)", id, hash, expiresAt,
    );
    return expiresAt;
  });
}

export async function revokeScanLoginToken(t: Tenant, id: string): Promise<boolean> {
  if (!readScanLoginAccount(t)) return false;
  ensureScanLoginTables(t);
  return t.ctx.storage.sql.exec(
    "DELETE FROM scan_login_tokens WHERE id = ?1 RETURNING id", id,
  ).toArray().length > 0;
}

export async function redeemScanLoginToken(t: Tenant, hash: string, ip: string, requestUrl: string): Promise<string | null> {
  const account = readScanLoginAccount(t);
  const secret = t.env.CONSOLE_SESSION_SECRET;
  if (!account || !secret) return null;
  ensureScanLoginTables(t);
  const sql = t.ctx.storage.sql;
  if (!sql.exec(
    "SELECT 1 FROM scan_login_tokens WHERE token_hash = ?1 AND expires_at > ?2", hash, Date.now(),
  ).toArray().length) return null;

  // Prepare the normal stateless cookie before modifying SQLite. Its API key is the durable
  // session credential, so the cookie becomes usable only when this transaction commits.
  const key = await mintTenantApiKey(account.id);
  const cookie = await createConsoleSessionCookie(
    { tenantId: account.id, apiKey: key.token, name: account.name },
    secret,
    new URL(requestUrl),
  );
  return t.ctx.storage.transactionSync(() => {
    const now = Date.now();
    if (!readScanLoginAccount(t)) return null;
    const redeemed = sql.exec(
      "DELETE FROM scan_login_tokens WHERE token_hash = ?1 AND expires_at > ?2 RETURNING id", hash, now,
    ).toArray();
    if (!redeemed.length) return null;
    insertApiKey(t, { id: key.id, name: SCAN_LOGIN_SESSION_KEY_NAME, prefix: key.prefix, keyHash: key.keyHash, scopes: ["*"] });
    sql.exec(
      "INSERT INTO scan_login_audit (account_id, ip, token_hash_prefix, created_at) VALUES (?1, ?2, ?3, ?4)",
      account.id, ip, hash.slice(0, 12), now,
    );
    return cookie;
  });
}

// ---- 10. Console Accounts Directory (used on singleton TenantDO "__console_accounts__") ----

export async function hasScanLoginAccountConflict(t: Tenant, tenantId: string): Promise<boolean> {
  ensureConsoleAccountTables(t);
  return t.ctx.storage.sql.exec(
    `SELECT 1 FROM ops_tenants WHERE tenant_id = ?1
       UNION ALL SELECT 1 FROM console_accounts WHERE tenant_id = ?1 LIMIT 1`,
    tenantId,
  ).toArray().length > 0;
}

export function ensureConsoleAccountTables(t: Tenant): void {
  if (t.consoleAccountsSchemaReady) return;
  t.ctx.storage.sql.exec(`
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
      CREATE TABLE IF NOT EXISTS team_members (
        tenant_id TEXT NOT NULL, account_id TEXT NOT NULL,
        role TEXT NOT NULL,
        rev INTEGER NOT NULL,
        joined_at INTEGER NOT NULL, invited_by TEXT, invite_id TEXT, invited_email TEXT,
        removed_at INTEGER, removed_by TEXT,
        PRIMARY KEY (tenant_id, account_id));
      CREATE INDEX IF NOT EXISTS idx_team_members_account ON team_members(account_id);
      CREATE INDEX IF NOT EXISTS idx_console_accounts_tenant ON console_accounts(tenant_id);
      CREATE TABLE IF NOT EXISTS team_invites (
        id TEXT PRIMARY KEY,
        tenant_id TEXT NOT NULL, email TEXT NOT NULL, email_norm TEXT NOT NULL,
        role TEXT NOT NULL, invited_by TEXT NOT NULL,
        token_hash TEXT NOT NULL UNIQUE,
        token_sealed TEXT NOT NULL,
        origin TEXT NOT NULL,
        status TEXT NOT NULL,
        created_at INTEGER NOT NULL, expires_at INTEGER NOT NULL, updated_at INTEGER NOT NULL,
        accepted_by TEXT, accepted_at INTEGER, revoked_by TEXT, revoked_at INTEGER,
        email_status TEXT NOT NULL,
        email_attempts INTEGER NOT NULL DEFAULT 0, email_next_at INTEGER, email_error TEXT,
        last_send_at INTEGER);
      CREATE INDEX IF NOT EXISTS idx_team_invites_tenant ON team_invites(tenant_id, status);
      CREATE INDEX IF NOT EXISTS idx_team_invites_due ON team_invites(email_next_at) WHERE email_status = 'sending';
      CREATE INDEX IF NOT EXISTS idx_team_invites_expiry ON team_invites(expires_at) WHERE status='pending';
      CREATE INDEX IF NOT EXISTS idx_team_invites_retention ON team_invites(updated_at) WHERE status<>'pending';
      CREATE TABLE IF NOT EXISTS team_invite_old_tokens (token_hash TEXT PRIMARY KEY, invite_id TEXT NOT NULL, replaced_at INTEGER NOT NULL);
      CREATE INDEX IF NOT EXISTS idx_team_invite_old_id ON team_invite_old_tokens(invite_id);
      CREATE TABLE IF NOT EXISTS team_email_sends (tenant_id TEXT NOT NULL, at INTEGER NOT NULL);
      CREATE INDEX IF NOT EXISTS idx_team_email_sends ON team_email_sends(tenant_id, at);
      CREATE INDEX IF NOT EXISTS idx_team_email_sends_at ON team_email_sends(at);
      CREATE TABLE IF NOT EXISTS team_sync (tenant_id TEXT NOT NULL, account_id TEXT NOT NULL, rev INTEGER NOT NULL,
        attempts INTEGER NOT NULL DEFAULT 0, next_at INTEGER NOT NULL, PRIMARY KEY (tenant_id, account_id));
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
  ensureColumns(t.ctx.storage.sql, "team_members", [["revoke_keys_rev", "INTEGER"],
    ["removed_grant_cutoff", "INTEGER"], ["legacy_grant_cutoff", "INTEGER"]]);
  // The account-email verification flow owns writes to email_verified and email_verified_at.
  ensureColumns(t.ctx.storage.sql, "console_accounts", [["last_team_id", "TEXT"], ["first_tenant_id", "TEXT"],
    ["pending_tenant_id", "TEXT"], ["pending_invite_id", "TEXT"], ["email_verified", "TEXT"], ["email_verified_at", "INTEGER"],
    ["welcome_email_at", "INTEGER DEFAULT 0"]]);
  ensureColumns(t.ctx.storage.sql, "ops_tenants", [["signup_source_json", "TEXT"]]);
  ensureAccountEmailTables(t.ctx.storage.sql);
  t.consoleAccountsSchemaReady = true;
}

// ---- v1 account migration claims (singleton "__console_accounts__") ----
// One row per v1 tenant, written compare-and-set: the first v2 tenant to claim it owns it for good. `claiming`
// carries a lease so a concurrent claim for the same v2 tenant waits instead of applying twice; an expired lease
// (a crashed attempt) is taken over by the same v2 tenant's next sign-in. See worker/src/v1-migration.ts.

export async function claimV1Migration(t: Tenant, input: {
    v1Tenant: string;
    v2Tenant: string;
    matchedBy: string;
    disposition: "migrate" | "excluded" | "premigrated";
    premigratedTo?: string | null;
    leaseMs?: number;
  }): Promise<V1MigrationClaim> {
  ensureConsoleAccountTables(t);
  if (!input.v1Tenant || !input.v2Tenant) throw new ApiError(400, "invalid_request", "v1Tenant and v2Tenant are required");
  const now = Date.now();
  const leaseUntil = now + Math.max(1_000, input.leaseMs ?? 5 * 60_000);
  return t.ctx.storage.transactionSync(() => {
    const sql = t.ctx.storage.sql;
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

export async function completeV1Migration(t: Tenant, input: { v1Tenant: string; v2Tenant: string; summary: unknown }): Promise<boolean> {
  ensureConsoleAccountTables(t);
  const cursor = t.ctx.storage.sql.exec(
    `UPDATE v1_migrations SET state = 'done', at = ?3, lease_until = NULL, summary_json = ?4
       WHERE v1_tenant = ?1 AND v2_tenant = ?2 AND state = 'claiming'`,
    input.v1Tenant, input.v2Tenant, Date.now(), JSON.stringify(input.summary ?? null),
  );
  return cursor.rowsWritten > 0;
}

export async function releaseV1MigrationLease(t: Tenant, input: { v1Tenant: string; v2Tenant: string }): Promise<void> {
  ensureConsoleAccountTables(t);
  t.ctx.storage.sql.exec(
    `UPDATE v1_migrations SET lease_until = 0 WHERE v1_tenant = ?1 AND v2_tenant = ?2 AND state = 'claiming'`,
    input.v1Tenant, input.v2Tenant,
  );
}

export async function getV1Migration(t: Tenant, v1Tenant: string): Promise<(V1MigrationClaim & { matchedBy: string | null; summary: unknown }) | null> {
  ensureConsoleAccountTables(t);
  const row = t.ctx.storage.sql.exec<V1MigrationRow>(`SELECT * FROM v1_migrations WHERE v1_tenant = ?1`, v1Tenant).toArray()[0];
  if (!row) return null;
  return {
    v1Tenant: row.v1_tenant, v2Tenant: row.v2_tenant, state: row.state as V1MigrationClaim["state"], at: Number(row.at), apply: false,
    matchedBy: row.matched_by, summary: row.summary_json ? JSON.parse(row.summary_json) : null,
  };
}

export function readConsoleAccountById(t: Tenant, accountId: string): {
    id: string;
    tenantId: string;
    email: string | null;
    emailVerified: string | null;
    login: string | null;
    name: string | null;
    passwordHash: string | null;
    passwordSalt: string | null;
    sealedConsoleKey: string | null;
    createdAt: number;
    updatedAt: number;
  } | null {
  const row = t.ctx.storage.sql
    .exec<{
      id: string;
      tenant_id: string;
      email: string | null;
      email_verified: string | null;
      login: string | null;
      name: string | null;
      password_hash: string | null;
      password_salt: string | null;
      sealed_console_key: string | null;
      created_at: number;
      updated_at: number;
    }>(`SELECT * FROM console_accounts WHERE id = ?1 LIMIT 1`, accountId)
    .toArray()[0];
  if (!row) return null;
  return {
    id: row.id,
    tenantId: row.tenant_id,
    email: row.email,
    emailVerified: row.email_verified,
    login: row.login,
    name: row.name,
    passwordHash: row.password_hash,
    passwordSalt: row.password_salt,
    sealedConsoleKey: row.sealed_console_key,
    createdAt: Number(row.created_at),
    updatedAt: Number(row.updated_at),
  };
}

function consoleOAuthKey(keys: string[]): string | undefined {
  return keys.find(key => /^(github|google):/.test(key));
}

export function saveConsoleIdentityProof(t: Tenant, keys: string[], accountId: string, emails: string[] | undefined): void {
  const key = consoleOAuthKey(keys);
  if (!key || emails === undefined) return;
  t.ctx.storage.sql.exec("INSERT INTO console_identity_proofs(identity_key, account_id, verified_emails) VALUES (?, ?, ?) ON CONFLICT(identity_key) DO UPDATE SET account_id=excluded.account_id, verified_emails=excluded.verified_emails", key, accountId, JSON.stringify(emails));
}

function readOAuthVerifiedEmailsSync(sql: SqlStorage, accountId: string): string[] {
  return sql.exec<{ email: string }>(
    `SELECT e.value AS email FROM console_identity_proofs p
       JOIN console_identities i USING(identity_key, account_id), json_each(p.verified_emails) e
       WHERE p.account_id=? AND (p.identity_key LIKE 'google:%' OR p.identity_key LIKE 'github:%') AND e.type='text'`,
    accountId,
  ).toArray().map((row) => row.email.trim().toLowerCase());
}

/** Proof belongs to the account and its currently bound immutable provider identities. */
export function accountEmailProofs(t: Tenant, accountId: string) {
  const sql = t.ctx.storage.sql;
  const account = sql.exec<{ email: string | null; name: string | null; password: number; email_verified: string | null }>(
    "SELECT email, name, password_hash IS NOT NULL AS password, email_verified FROM console_accounts WHERE id=?", accountId).toArray()[0];
  if (!account) return null;
  const verified = new Set(readOAuthVerifiedEmailsSync(sql, accountId));
  const emailNorm = account.email?.trim().toLowerCase();
  if (account.password && emailNorm && account.email_verified === emailNorm) verified.add(emailNorm);
  return { email: account.email, name: account.name, password: !!account.password, emailNorm, verified };
}

/**
 * The operator-relevant identity of one console account, read from this directory only: the emails its bound Google and
 * GitHub identities proved at sign-in, and its GitHub login when a GitHub identity is bound. /ops authorizes from this,
 * never from the identity a console cookie carries (security review R6). A password-verified address is not included.
 */
export function consoleOperatorIdentity(t: Tenant, accountId: string): {
  accountId: string; tenantId: string; providers: string[]; verifiedEmails: string[]; githubLogin: string | null;
} | null {
  ensureConsoleAccountTables(t);
  const sql = t.ctx.storage.sql;
  const account = sql.exec<{ tenant_id: string; login: string | null }>(
    "SELECT tenant_id, login FROM console_accounts WHERE id=?", accountId).toArray()[0];
  if (!account) return null;
  const providers = [...new Set(sql.exec<{ key: string }>(`SELECT identity_key AS key FROM console_identities
    WHERE account_id=? AND (identity_key LIKE 'google:%' OR identity_key LIKE 'github:%')`, accountId).toArray()
    .map(row => row.key.slice(0, row.key.indexOf(":"))))];
  const verifiedEmails = [...new Set(readOAuthVerifiedEmailsSync(sql, accountId))];
  return { accountId, tenantId: account.tenant_id, providers, verifiedEmails,
    githubLogin: providers.includes("github") ? account.login : null };
}

/** Without teams, a console key is per tenant: the one console account of that tenant and its sealed key, if any. */
export function legacyConsoleAccount(t: Tenant, tenantId: string): { id: string; sealedConsoleKey: string } | null {
  ensureConsoleAccountTables(t);
  const rows = t.ctx.storage.sql.exec<{ id: string; sealed_console_key: string | null }>(
    "SELECT id, sealed_console_key FROM console_accounts WHERE tenant_id=? LIMIT 2", tenantId).toArray();
  const row = rows.length === 1 ? rows[0]! : null;
  return row?.sealed_console_key ? { id: row.id, sealedConsoleKey: row.sealed_console_key } : null;
}

export function accountAddressVerified(t: Tenant, accountId: string): boolean {
  const proofs = accountEmailProofs(t, accountId);
  return !!proofs?.emailNorm && proofs.verified.has(proofs.emailNorm);
}

function passwordEmailVerified(account: NonNullable<ReturnType<typeof readConsoleAccountById>>, providerProof: readonly string[]) {
  const proof = account.emailVerified;
  return !!proof && account.email?.trim().toLowerCase() === proof && providerProof.includes(proof);
}

// Provider IDs and existing OAuth aliases resolve before this address fallback.
function verifiedPasswordLink(t: Tenant, input: { rejectPasswordLink?: boolean; identityKeys: string[]; verifiedEmails?: string[] }) {
  if (!input.rejectPasswordLink || !input.identityKeys.some(key => /^(github|google):/.test(key))) return null;
  const verifiedEmails = input.verifiedEmails ?? [];
  for (const email of verifiedEmails) {
    const match = lookupAddress(t, email);
    if (match.kind !== "password" || !match.verified) continue;
    const account = readConsoleAccountById(t, match.accountId);
    if (account && passwordEmailVerified(account, verifiedEmails)) return account;
  }
  return null;
}

export function assertConsoleOAuthLink(t: Tenant, account: NonNullable<ReturnType<typeof readConsoleAccountById>>, keys: string[], verifiedEmails: string[] = []): void {
  const oauthKey = consoleOAuthKey(keys);
  if (!oauthKey || !account.passwordHash) return;
  const bound = t.ctx.storage.sql.exec<{ account_id: string }>(
    "SELECT account_id FROM console_identities WHERE identity_key = ?", oauthKey,
  ).toArray()[0];
  if (bound?.account_id === account.id) return;
  if (bound || !passwordEmailVerified(account, verifiedEmails)) {
    throw new ApiError(409, "account_link_required", "This email already has a password account. Sign in with its password, or contact support to recover the account and link GitHub or Google.");
  }
}

export function saveConsoleIdentity(t: Tenant, key: string, accountId: string, now: number): void {
  const previous = t.ctx.storage.sql.exec<{ account_id: string }>(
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
    throw new ApiError(409, "identity_conflict", "This sign-in identity changed during account creation. Please sign in again.");
  }
  t.ctx.storage.sql.exec(
    "INSERT OR IGNORE INTO console_identities (identity_key, account_id, created_at) VALUES (?1, ?2, ?3)", key, accountId, now,
  );
}

export function findConsoleAccountByIdentityKeys(t: Tenant, keys: string[], verifiedEmails: string[] = []): ReturnType<typeof readConsoleAccountById> {
  // A bound immutable provider ID wins over display aliases and changed emails.
  for (const key of keys.filter(key => key && !key.startsWith("github_login:") && !key.startsWith("email:"))) {
    const ident = t.ctx.storage.sql
      .exec<{ account_id: string }>(`SELECT account_id FROM console_identities WHERE identity_key = ?1 LIMIT 1`, key)
      .toArray()[0];
    if (ident) {
      const acct = readConsoleAccountById(t, ident.account_id);
      if (!acct) continue;
      assertConsoleOAuthLink(t, acct, keys, verifiedEmails);
      return acct;
    }
  }
  if (keys.some(key => key.startsWith("github:"))) {
    for (const alias of keys.filter(key => key.startsWith("github_login:"))) {
      const row = t.ctx.storage.sql.exec<{ account_id: string }>(
        "SELECT account_id FROM console_identities WHERE identity_key = ?", alias,
      ).toArray()[0];
      if (!row) continue;
      const bound = t.ctx.storage.sql.exec(
        "SELECT 1 FROM console_identities WHERE account_id = ? AND identity_key LIKE 'github:%' LIMIT 1", row.account_id,
      ).toArray().length > 0;
      if (bound) continue;
      const account = readConsoleAccountById(t, row.account_id);
      if (!account) continue;
      if (!account.email) throw legacyGithubMissingEmail(account);
      if (!verifiedEmails.includes(account.email.trim().toLowerCase())) {
        throw new ApiError(409, "account_link_required", "This GitHub username belongs to a legacy account. Verify that account's email address on GitHub, or contact support to recover and link the account.");
      }
      assertConsoleOAuthLink(t, account, keys, verifiedEmails);
      return account;
    }
  }
  for (const key of keys.filter(key => key.startsWith("email:"))) {
    const row = t.ctx.storage.sql.exec<{ account_id: string }>("SELECT account_id FROM console_identities WHERE identity_key = ?", key).toArray()[0];
    const account = row ? readConsoleAccountById(t, row.account_id) : null;
    if (account) { assertConsoleOAuthLink(t, account, keys, verifiedEmails); return account; }
  }
  return null;
}

export async function consoleIdentityInventory(t: Tenant): Promise<{ githubAliasOnlyAccounts: number }> {
  ensureConsoleAccountTables(t);
  const row = t.ctx.storage.sql.exec<{ count: number }>(
    "SELECT COUNT(*) AS count FROM console_accounts a WHERE EXISTS (SELECT 1 FROM console_identities i WHERE i.account_id = a.id AND i.identity_key LIKE 'github_login:%') AND NOT EXISTS (SELECT 1 FROM console_identities i WHERE i.account_id = a.id AND i.identity_key LIKE 'github:%')",
  ).one();
  return { githubAliasOnlyAccounts: Number(row.count) };
}

export function resolveLegacySessionAccount(t: Tenant, provider: ConsoleProvider, email: string | null, providerId?: string) {
  ensureConsoleAccountTables(t);
  if (provider === "github" && providerId !== undefined) {
    return findConsoleAccountByIdentityKeys(t, [`github:${providerId}`])?.id ?? null;
  }
  if (!email) return null;
  if (provider === "password") {
    const account = findConsoleAccountByIdentityKeys(t, [`email:${email}`]);
    return account?.passwordHash ? account.id : null;
  }
  // The shared OAuth email alias can belong to an account that signs in with another provider.
  const row = t.ctx.storage.sql.exec<{ account_id: string }>(`SELECT a.account_id FROM console_identities a JOIN console_accounts c ON c.id=a.account_id
    WHERE a.identity_key=? AND EXISTS (SELECT 1 FROM console_identities i
      WHERE i.account_id=a.account_id AND i.identity_key GLOB ?)`, `oauth_email:${email}`, `${provider}:?*`).toArray()[0];
  return row?.account_id ?? null;
}

export async function lookupConsoleAccount(t: Tenant, input: {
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
  ensureConsoleAccountTables(t);
  const lookupKeys = input.rejectPasswordLink ? input.identityKeys.filter(key => !key.startsWith("email:")) : [...input.identityKeys];
  if (input.unclaimedGithubLogin && !lookupKeys.some(key => key.startsWith("github_login:"))) lookupKeys.push(`github_login:${input.unclaimedGithubLogin.trim().toLowerCase()}`);
  const byIdent = findConsoleAccountByIdentityKeys(t, lookupKeys, input.verifiedEmails) ?? verifiedPasswordLink(t, input);
  if (byIdent) {
    const key = consoleOAuthKey(input.identityKeys);
    const proof = key ? t.ctx.storage.sql.exec<{ verified_emails: string }>("SELECT verified_emails FROM console_identity_proofs WHERE identity_key = ? AND account_id = ?", key, byIdent.id).toArray()[0] : null;
    return { ...byIdent, ...(proof ? { providerVerifiedEmails: JSON.parse(proof.verified_emails) as string[] } : {}) };
  }
  if (input.email) {
    // Grant eligibility also checks historical directory rows saved before email normalization.
    const emailColumn = input.matchNormalizedEmail ? "lower(trim(email))" : "email";
    const email = input.matchNormalizedEmail ? input.email.trim().toLowerCase() : input.email;
    const row = t.ctx.storage.sql
      .exec<{ id: string }>(`SELECT id FROM console_accounts WHERE email IS NOT NULL AND ${emailColumn} = ?1
          AND (?2 = 0 OR password_hash IS NULL) LIMIT 1`, email, input.rejectPasswordLink ? 1 : 0)
      .toArray()[0];
    if (row) {
      const account = readConsoleAccountById(t, row.id);
      if (account) assertConsoleOAuthLink(t, account, input.identityKeys, input.verifiedEmails);
      return account;
    }
  }
  return null;
}

export type ConsoleAccountInput = {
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
};

export async function saveConsoleAccount(t: Tenant, input: ConsoleAccountInput) {
  ensureConsoleAccountTables(t);
  if (input.replaceConsoleKey && input.accountId && input.previousSealedConsoleKey) {
    // The directory and the key owner may have independently re-sealed the same key since this login read it.
    const current = readConsoleAccountById(t, input.accountId)?.sealedConsoleKey;
    if (current && current !== input.previousSealedConsoleKey) {
      const keys = vaultKeys(t.env);
      const [before, now] = await Promise.all([openSecret(input.previousSealedConsoleKey, keys), openSecret(current, keys)]);
      if (constantTimeEqual(before, now)) input = { ...input, previousSealedConsoleKey: current };
    }
  }
  return t.ctx.storage.transactionSync(() => saveConsoleAccountSync(t, input));
}

/** A concurrent sign-in may have finished creating this person's home since identity lookup. */
export async function saveTeamSignIn(t: Tenant, input: ConsoleAccountInput) {
  ensureConsoleAccountTables(t);
  return t.ctx.storage.transactionSync(() => {
    let current: ReturnType<typeof readConsoleAccountById> = null;
    if (input.accountId) {
      current = readConsoleAccountById(t, input.accountId);
      if (!current) throw new ApiError(409, "account_changed", "Account changed during sign-in");
      input = { ...input, tenantId: current.tenantId };
    }
    const account = saveConsoleAccountSync(t, input, current);
    if (account.created && account.tenantId) t.ctx.storage.sql.exec(
      "UPDATE console_accounts SET first_tenant_id=? WHERE id=?", account.tenantId, account.id);
    return account;
  });
}

export function saveConsoleAccountSync(t: Tenant, input: ConsoleAccountInput, preloadedExisting?: ReturnType<typeof readConsoleAccountById>) {
  const now = Date.now();
  let existing = preloadedExisting !== undefined ? preloadedExisting : (input.accountId ? readConsoleAccountById(t, input.accountId) : null);
  if (!existing) {
    existing = findConsoleAccountByIdentityKeys(t, input.rejectPasswordLink ? input.identityKeys.filter(key => !key.startsWith("email:")) : input.identityKeys, input.verifiedEmails) ?? verifiedPasswordLink(t, input);
  }
  if (!existing && input.email) {
    const row = t.ctx.storage.sql
      .exec<{ id: string }>(`SELECT id FROM console_accounts WHERE email = ?1 AND (?2 = 0 OR password_hash IS NULL) LIMIT 1`, input.email, input.rejectPasswordLink ? 1 : 0)
      .toArray()[0];
    if (row) existing = readConsoleAccountById(t, row.id);
  }

  if (input.requireNewEmail && existing) {
    throw new ApiError(409, "email_exists", "An account with this email already exists");
  }
  if (existing && existing.tenantId !== input.tenantId) {
    throw new ApiError(409, "account_changed", "This account changed during sign-in. Please sign in again.");
  }
  if (existing) {
    assertConsoleOAuthLink(t, existing, input.identityKeys, input.verifiedEmails);
    if (input.accountId && consoleOAuthKey(input.identityKeys)) {
      const current = findConsoleAccountByIdentityKeys(t, input.identityKeys, input.verifiedEmails) ?? verifiedPasswordLink(t, input);
      if (!current || current.id !== existing.id) {
        throw new ApiError(409, "identity_changed", "This sign-in identity changed during sign-in. Please sign in again.");
      }
    }
  }

  const bindsImmutableGithubId = input.identityKeys.some((k) => k.startsWith("github:"));

  if (existing) {
    const oauthKey = consoleOAuthKey(input.identityKeys);
    const stableMatch = oauthKey && t.ctx.storage.sql.exec("SELECT 1 FROM console_identities WHERE identity_key = ? AND account_id = ?", oauthKey, existing.id).toArray().length > 0;
    const skippedEmails = new Set<string>();
    const identityKeys = input.identityKeys.filter(key => {
      if (!stableMatch || (!key.startsWith("email:") && !key.startsWith("oauth_email:"))) return true;
      const owner = t.ctx.storage.sql.exec<{ account_id: string }>("SELECT account_id FROM console_identities WHERE identity_key = ?", key).toArray()[0];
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
    t.ctx.storage.sql.exec(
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
      saveConsoleIdentity(t, key, existing.id, now);
    }
    saveConsoleIdentityProof(t, input.identityKeys, existing.id, input.verifiedEmails);
    if (bindsImmutableGithubId) t.ctx.storage.sql.exec("DELETE FROM console_identities WHERE account_id = ? AND identity_key LIKE 'github_login:%'", existing.id);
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
  t.ctx.storage.sql.exec(
    `INSERT INTO console_accounts
        (id, tenant_id, email, login, name, password_hash, password_salt, sealed_console_key, created_at, updated_at, welcome_email_at)
       VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?9, NULL)`,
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
    saveConsoleIdentity(t, key, accountId, now);
  }
  saveConsoleIdentityProof(t, input.identityKeys, accountId, input.verifiedEmails);
  return {
    id: accountId,
    tenantId: input.tenantId,
    email: input.email ?? null,
    login: input.login ?? null,
    name: input.name ?? null,
    sealedConsoleKey: input.sealedConsoleKey ?? null,
    created: true,
  };
}

export async function linkConsoleAccountToTenant(t: Tenant, input: {
    tenantId: string;
    identityKeys: string[];
    email?: string | null;
    login?: string | null;
    name?: string | null;
    sealedConsoleKey?: string | null;
  }): Promise<{ id: string; tenantId: string; linkedKeys: string[] }> {
  if (isScanLoginTenantId(input.tenantId)) {
    throw new ApiError(403, "forbidden", "Scan accounts cannot be linked to console identities");
  }
  ensureConsoleAccountTables(t);
  const now = Date.now();
  const keys = [...new Set(input.identityKeys.filter(Boolean))];
  return t.ctx.storage.transactionSync(() => {
    const existing = t.ctx.storage.sql
      .exec<{ id: string; email: string | null; login: string | null; name: string | null; sealed_console_key: string | null }>(
        `SELECT id, email, login, name, sealed_console_key FROM console_accounts WHERE tenant_id = ?1 ORDER BY created_at, id LIMIT 1`,
        input.tenantId,
      )
      .toArray()[0];

    let accountId: string;
    if (existing) {
      accountId = existing.id;
      t.ctx.storage.sql.exec(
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
      t.ctx.storage.sql.exec(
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
      t.ctx.storage.sql.exec(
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

/**
 * The account's first run with its own API key or agent token (`recordFirstApiKeyRun`), or null: none yet, or only
 * before it was recorded. The same row `getSettings` answers `firstApiKeyRunAt` from.
 */
export async function getFirstApiRun(t: Tenant): Promise<FirstApiRun | null> {
  ensureSql(t);
  return firstApiRunSync(t);
}

export function firstApiRunSync(t: Tenant): FirstApiRun | null {
  const row = t.ctx.storage.sql.exec<{ at: number | null; credential: string | null }>(
    "SELECT first_api_key_run_at AS at, first_api_key_run_credential AS credential FROM tenant_profile WHERE id = 1",
  ).toArray()[0];
  if (!row || row.at === null) return null;
  return { at: Number(row.at), credential: row.credential === "api_key" || row.credential === "agent_token" ? row.credential : null };
}
