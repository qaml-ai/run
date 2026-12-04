import * as Schema from "effect/Schema";
import { createConsoleSessionCookie } from "../../../shared/console-session.ts";
import { SCAN_LOGIN_TTL_SECONDS } from "../../../shared/scan-login.ts";
import { mintTenantApiKey, randomId } from "../crypto.ts";
import { STARTER_CREDIT_MODEL, isStarterCreditModel, type PlatformBilling } from "../starter-credit.ts";
import { getProviderLookupCandidates } from "../pi/models.ts";
import { assertModelNotRetired } from "../model-availability.ts";
import { BROWSER_TENANT_SESSION_LIMIT_DEFAULT } from "../browser.ts";
import { ApiError, accountSettingsPatch, CONSOLE_SESSION_KEY_NAME, SCAN_LOGIN_SESSION_KEY_NAME, type AccountSettingsPatch, type SetupState } from "../types.ts";
import { BadRequestError, ConflictError, ForbiddenError, NotFoundError } from "../effect/errors.ts";
import { findSealedProviderRow, insertApiKey, type VerifiedApiKey } from "./keys.ts";
import { roundUsd, applyInfraCreditGrantSync, starterModelSettings, starterOnly } from "./ledger.ts";
import { countBusyAgents } from "./agents.ts";
import { abuseControls } from "./abuse.ts";
import { addMissingColumns, ensureSql, neverInitialized, type TenantState } from "./runtime.ts";

export interface TenantProfile {
  defaultModel: string | null;
  id: string;
  name: string;
  tier: string;
  balanceUsd: number;
  monthlyCapUsd: number;
  concurrencyLimit: number;
  rateLimitRpm: number;
  /**
   * Open Chromium (Browser Run) sessions the tenant may hold across all its agents: the operator-set value, else
   * `BROWSER_TENANT_SESSION_LIMIT_DEFAULT` (20). `browser_open` past it is `429 browser_session_limit`.
   */
  browserSessionLimit: number;
  createdAt: number;
  /**
   * `prepaid` (every self-serve and operator_made tenant): funding is checked before work starts. `internal`: one of
   * camelAI's own products (an operator tenant). Usage is metered and settled the same way, but funding never refuses
   * work. Set explicitly (tenant creation with kind operator, register-tenant, the ops account PATCH), never inferred.
   */
  billingMode: BillingMode;
  /** For an internal tenant: whether `monthlyCapUsd` refuses work (an operator set it with confirm) or only alerts. */
  hardMonthlyCap: boolean;
}

export type BillingMode = "prepaid" | "internal";

/**
 * An account's first run started with its own API key or an agent token (`TenantDO.getFirstApiRun`): the same record
 * as `GET /v2/settings` `firstApiKeyRunAt`. `credential` is null for a mark written before it was kept.
 */
export interface FirstApiRun {
  at: number;
  credential: "api_key" | "agent_token" | null;
}

/** One operator change to a tenant's billing, cap, limits or credit (`ops_audit`). Values are as stored, as text. */
export interface OpsAuditEntry {
  id: number;
  at: number;
  actor: string;
  action: string;
  field: string;
  oldValue: string | null;
  newValue: string | null;
  reason: string | null;
}

const ProfileNumber = Schema.Union([Schema.Number, Schema.String]);
const ProfileRow = Schema.Struct({
  tenant_id: Schema.String,
  name: Schema.String,
  tier: Schema.String,
  balance_usd: ProfileNumber,
  monthly_cap_usd: ProfileNumber,
  concurrency_limit: ProfileNumber,
  rate_limit_rpm: ProfileNumber,
  created_at: ProfileNumber,
  billing_mode: Schema.NullOr(Schema.String),
  hard_monthly_cap: Schema.NullOr(ProfileNumber),
  default_model: Schema.NullOr(Schema.String),
  browser_session_limit: Schema.optionalKey(Schema.NullOr(ProfileNumber)),
  first_api_key_run_at: Schema.optionalKey(Schema.NullOr(ProfileNumber)),
});

export function readProfileOrNull(runtime: TenantState): TenantProfile | null {
  ensureSql(runtime);
  const row = runtime.queryOne(ProfileRow, "SELECT * FROM tenant_profile WHERE id = 1");
  if (!row) return null;
  if (isScanLoginTenantId(row.tenant_id) && scanLoginAccountStatus(runtime) === "removed") return null;
  runtime.firstApiKeyRunKnown = row.first_api_key_run_at != null;
  return {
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
  };
}

export function requireProfile(runtime: TenantState): TenantProfile {
  const profile = readProfileOrNull(runtime);
  if (!profile) {
    throw new NotFoundError({ code: "tenant_not_found", message: "Tenant not found" });
  }
  return profile;
}

/**
 * The account's first run started with an API key or agent token, not the console's own sign-in key (V2-L20). One
 * row written per account, ever. `readProfileOrNull`, which every run authorization calls, sets the flag from the
 * column, so later runs run no statement for it, an evicted object included. A legacy console key reads the
 * identity kind once per object life while the fact is unset (a reclassification shows after the object restarts).
 */
export function recordFirstApiKeyRun(runtime: TenantState, credential: "agent_token" | VerifiedApiKey): void {
  if (runtime.firstApiKeyRunKnown) return;
  if (credential !== "agent_token") {
    if (credential.isConsoleSignInKey) return;
    if (credential.isLegacyConsoleKeyCandidate) {
      const kind = runtime.legacyKeyIdentityKind ?? abuseControls(runtime).identityKind();
      if (kind === null) return;
      runtime.legacyKeyIdentityKind = kind;
      if (kind === "self_serve") return;
    }
  }
  runtime.exec(
    `UPDATE tenant_profile SET first_api_key_run_at = ?1, first_api_key_run_credential = ?2
     WHERE id = 1 AND first_api_key_run_at IS NULL`,
    runtime.now(), credential === "agent_token" ? "agent_token" : "api_key",
  );
  runtime.firstApiKeyRunKnown = true;
}

/**
 * The account's first run with its own API key or agent token (`recordFirstApiKeyRun`), or null: none yet, or only
 * before it was recorded. The same row `getSettings` answers `firstApiKeyRunAt` from.
 */
export async function getFirstApiRun(runtime: TenantState): Promise<FirstApiRun | null> {
  ensureSql(runtime);
  return readFirstApiRun(runtime);
}

const FirstApiRunRow = Schema.Struct({ at: Schema.NullOr(ProfileNumber), credential: Schema.NullOr(Schema.String) });
export function readFirstApiRun(runtime: TenantState): FirstApiRun | null {
  const row = runtime.queryOne(FirstApiRunRow,
    "SELECT first_api_key_run_at AS at, first_api_key_run_credential AS credential FROM tenant_profile WHERE id = 1",
  );
  if (!row || row.at === null) return null;
  return { at: Number(row.at), credential: row.credential === "api_key" || row.credential === "agent_token" ? row.credential : null };
}

// Tenant lifecycle and settings

export async function initTenant(runtime: TenantState, input: {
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
  keyId: string;
  keyPrefix: string;
  keyHash: string;
  consoleSession?: boolean;
  /** `internal` only for a tenant created as kind operator (one of camelAI's own products). */
  billingMode?: BillingMode;
}): Promise<TenantProfile> {
  ensureSql(runtime);
  const now = runtime.now();
  const initialCredits = Number(input.initialCreditsUsd ?? 0);
  const initialStarterCredit = roundUsd(Number(input.initialStarterCreditUsd ?? 0));
  if (!Number.isFinite(initialStarterCredit) || initialStarterCredit < 0 || !isStarterCreditModel(input.starterCreditModel ?? STARTER_CREDIT_MODEL)) {
    throw new BadRequestError({ code: "invalid_request", message: `Starter credit requires a non-negative amount and model ${STARTER_CREDIT_MODEL}` });
  }
  const initialInfraCredit = roundUsd(Number(input.initialInfraCreditUsd ?? 0));
  if (!Number.isFinite(initialInfraCredit) || initialInfraCredit < 0) {
    throw new BadRequestError({ code: "invalid_request", message: "`initialInfraCreditUsd` must be a non-negative number" });
  }

  runtime.transactionSync(() => {
    runtime.sql.exec(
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
    runtime.sql.exec(
      `INSERT INTO api_keys (id, name, prefix, key_hash, scopes_json, created_at)
       VALUES (?1, ?5, ?2, ?3, '["*"]', ?4)`,
      input.keyId,
      input.keyPrefix,
      input.keyHash,
      now,
      input.consoleSession ? CONSOLE_SESSION_KEY_NAME : "default",
    );
    if (initialCredits !== 0) {
      runtime.sql.exec(
        `INSERT INTO credit_ledger (id, ref_id, amount_usd, kind, note, created_at)
         VALUES (?1, 'initial_grant', ?2, 'grant', 'Initial tenant credits', ?3)`,
        randomId("led", 8),
        initialCredits,
        now,
      );
    }
    // Commit both signup grants with the tenant so concurrent attempts cannot miss or repeat them.
    if (initialStarterCredit > 0) {
      runtime.sql.exec(
        `INSERT INTO starter_credit (id, granted_usd, allowed_model, note, created_at, updated_at)
         VALUES (1, ?1, ?2, 'Self-serve starter credit', ?3, ?3)`, initialStarterCredit, STARTER_CREDIT_MODEL, now,
      );
      runtime.sql.exec(
        `INSERT INTO starter_credit_refs (ref_id, kind, amount_usd, created_at) VALUES ('initial_starter_grant', 'grant', ?1, ?2)`,
        initialStarterCredit, now,
      );
    }
    if (initialInfraCredit > 0) {
      applyInfraCreditGrantSync(runtime, initialInfraCredit, "initial_infra_grant", "Initial BYOK infra credit", now);
    }
    // A tenant created here is new: there is no legacy R2 record to import.
    runtime.sql.exec(
      `INSERT OR IGNORE INTO tenant_kv (k, v) VALUES ('infra_credit_imported', ?1)`,
      String(now),
    );
  });

  runtime.lastKeyTouchAt.set(input.keyId, now);
  return requireProfile(runtime);
}

export async function getSettings(runtime: TenantState) {
  const profile = requireProfile(runtime);
  const settings = starterModelSettings(runtime, profile);
  const hasStarterCreditOnly = starterOnly(runtime, profile, settings.starterCreditUsd);
  const defaultModelBlockedByStarterCredit = hasStarterCreditOnly && settings.accountDefaultModel !== null &&
    settings.defaultModel !== settings.starterCreditModel &&
    !findSealedProviderRow(runtime, getProviderLookupCandidates(runtime.env, settings.defaultModel).candidates);
  const agents = runtime.sql.exec<{ followDefault: number; ownModel: number; ownModelInKeySet: number }>(
    `SELECT COUNT(*) FILTER (WHERE model = 'camelrun/default') AS followDefault,
            COUNT(*) FILTER (WHERE model <> 'camelrun/default') AS ownModel,
            COUNT(*) FILTER (WHERE model <> 'camelrun/default' AND key_scope IS NOT NULL) AS ownModelInKeySet
     FROM agents_index`,
  ).one();
  const { setup_state, first_api_key_run_at } = runtime.sql.exec<{ setup_state: string | null; first_api_key_run_at: number | null }>(
    "SELECT setup_state, first_api_key_run_at FROM tenant_profile WHERE id = 1",
  ).one();
  const setup: SetupState | null = setup_state === "skipped" || setup_state === "done" ? setup_state : null;
  if (first_api_key_run_at !== null) runtime.firstApiKeyRunKnown = true;
  return {
    agents,
    defaultModelBlockedByStarterCredit,
    ...(hasStarterCreditOnly && { starterCreditModel: settings.starterCreditModel }),
    defaultModel: settings.accountDefaultModel,
    platformDefaultModel: settings.platformDefaultModel,
    effectiveDefaultModel: settings.defaultModel,
    setup,
    firstApiKeyRunAt: first_api_key_run_at,
  };
}

export async function patchSettings(runtime: TenantState, patch: AccountSettingsPatch) {
  requireProfile(runtime);
  const { defaultModel, setup } = accountSettingsPatch(patch);
  assertModelNotRetired(defaultModel, runtime.env);
  runtime.transactionSync(() => {
    if (defaultModel !== undefined) {
      runtime.sql.exec("UPDATE tenant_profile SET default_model = ?1 WHERE id = 1", defaultModel);
    }
    if (setup !== undefined) {
      runtime.sql.exec("UPDATE tenant_profile SET setup_state = ?1 WHERE id = 1", setup);
    }
  });
  return runtime.rpc.getSettings();
}

export async function updateSettings(runtime: TenantState, patch: { defaultModel?: string | null }) {
  return runtime.rpc.patchSettings(patch);
}

export async function getMe(runtime: TenantState): Promise<{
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
  busyAgents: { active: number; limit: number };
}> {
  const p = requireProfile(runtime);
  return {
    tenantId: p.id,
    tenant: p.id,
    ...starterModelSettings(runtime, p),
    name: p.name,
    balanceUsd: p.balanceUsd,
    tier: p.tier,
    busyAgents: {
      active: countBusyAgents(runtime),
      limit: p.concurrencyLimit,
    },
  };
}

export async function getProfile(runtime: TenantState): Promise<(TenantProfile & PlatformBilling & {
  defaultModel: string;
  effectiveDefaultModel?: string;
  starterCreditModel: string;
  accountDefaultModel?: string | null;
  platformDefaultModel?: string;
}) | null> {
  if (neverInitialized(runtime)) return null;
  const profile = readProfileOrNull(runtime);
  if (!profile) return null;
  const settings = starterModelSettings(runtime, profile);
  return {
    ...profile,
    ...settings,
    // A rolled-back Decisions Worker uses this field for its starter/platform routing.
    defaultModel: starterOnly(runtime, profile, settings.starterCreditUsd) ? settings.starterCreditModel : settings.platformDefaultModel,
    effectiveDefaultModel: settings.defaultModel,
    monthSpendUsd: runtime.rpc.getMonthSpendUsd(),
  };
}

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

function migrationClaim(row: V1MigrationRow) {
  return { v1Tenant: row.v1_tenant, v2Tenant: row.v2_tenant, state: row.state as V1MigrationClaim["state"], at: Number(row.at) };
}

function readMigration(runtime: TenantState, v1Tenant: string): V1MigrationRow | undefined {
  return runtime.sql.exec<V1MigrationRow>("SELECT * FROM v1_migrations WHERE v1_tenant = ?1", v1Tenant).toArray()[0];
}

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

function migrationNoticeJson(runtime: TenantState): string | undefined {
  return runtime.sql.exec<{ v: string }>("SELECT v FROM tenant_kv WHERE k = 'v1_migration_notice'").toArray()[0]?.v;
}

/** The one-time console notice of what moved from v1 accounts (merged per v1 tenant), until dismissed. */
export async function recordV1MigrationNotice(runtime: TenantState, entry: V1MigrationNoticeEntry): Promise<void> {
  requireProfile(runtime);
  runtime.transactionSync(() => {
    const raw = migrationNoticeJson(runtime);
    const notice = raw ? JSON.parse(raw) as V1MigrationNotice : { entries: [] };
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
  const raw = migrationNoticeJson(runtime);
  return raw ? JSON.parse(raw) as V1MigrationNotice : null;
}

export async function dismissV1MigrationNotice(runtime: TenantState): Promise<boolean> {
  requireProfile(runtime);
  const raw = migrationNoticeJson(runtime);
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
  runtime.exec(`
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
  runtime.scanLoginSchemaReady = true;
}

const TenantValue = Schema.Struct({ v: Schema.String });
export function scanLoginAccountStatus(runtime: TenantState): string | undefined {
  return runtime.queryOne(TenantValue, "SELECT v FROM tenant_kv WHERE k = 'scan_login_account'")?.v;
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

// Console account directory (on the singleton TenantDO "__console_accounts__")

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
  runtime.exec(`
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
  addMissingColumns(runtime, "ops_tenants", [["signup_source_json", "TEXT"]]);
  runtime.consoleAccountsSchemaReady = true;
}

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
    const row = readMigration(runtime, input.v1Tenant);
    if (!row) {
      const state = input.disposition === "excluded" ? "excluded" : input.disposition === "premigrated" ? "manual" : "claiming";
      const owner = input.disposition === "excluded" ? null : input.disposition === "premigrated" ? (input.premigratedTo ?? null) : input.v2Tenant;
      sql.exec(
        `INSERT INTO v1_migrations (v1_tenant, v2_tenant, state, at, matched_by, lease_until) VALUES (?1, ?2, ?3, ?4, ?5, ?6)`,
        input.v1Tenant, owner, state, now, input.matchedBy, state === "claiming" ? leaseUntil : null,
      );
      return { v1Tenant: input.v1Tenant, v2Tenant: owner, state, at: now, apply: state === "claiming" };
    }
    const view = migrationClaim(row);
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
  const row = readMigration(runtime, v1Tenant);
  if (!row) return null;
  return {
    ...migrationClaim(row), apply: false,
    matchedBy: row.matched_by, summary: row.summary_json ? JSON.parse(row.summary_json) : null,
  };
}

export async function listV1Migrations(runtime: TenantState): Promise<Array<Omit<V1MigrationClaim, "apply"> & { matchedBy: string | null }>> {
  ensureConsoleAccountTables(runtime);
  return runtime.sql.exec<V1MigrationRow>(`SELECT * FROM v1_migrations ORDER BY at`).toArray().map(row => ({
    ...migrationClaim(row), matchedBy: row.matched_by,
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
  const row = runtime.queryOne(ConsoleAccountRow, "SELECT * FROM console_accounts WHERE id = ?1 LIMIT 1", accountId);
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

function consoleOAuthKey(keys: string[]): string | undefined {
  return keys.find(key => /^(github|google):/.test(key));
}

function saveConsoleIdentityProof(runtime: TenantState, keys: string[], accountId: string, emails: string[] | undefined): void {
  const key = consoleOAuthKey(keys);
  if (!key || emails === undefined) return;
  runtime.sql.exec("INSERT INTO console_identity_proofs(identity_key, account_id, verified_emails) VALUES (?, ?, ?) ON CONFLICT(identity_key) DO UPDATE SET account_id=excluded.account_id, verified_emails=excluded.verified_emails", key, accountId, JSON.stringify(emails));
}

function assertConsoleOAuthLink(runtime: TenantState, account: NonNullable<ReturnType<typeof readConsoleAccountById>>, keys: string[]): void {
  const oauthKey = consoleOAuthKey(keys);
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
  const previous = consoleIdentityOwner(runtime, key);
  if (previous !== undefined && previous !== accountId) {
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

function consoleIdentityOwner(runtime: TenantState, key: string): string | undefined {
  return runtime.sql.exec<{ account_id: string }>(
    "SELECT account_id FROM console_identities WHERE identity_key = ?1 LIMIT 1", key,
  ).toArray()[0]?.account_id;
}

function findConsoleAccountByIdentityKeys(runtime: TenantState, keys: string[], verifiedEmails: string[] = []): ReturnType<typeof readConsoleAccountById> {
  // A bound immutable provider ID wins over display aliases and changed emails.
  for (const key of keys.filter(key => key && !key.startsWith("github_login:") && !key.startsWith("email:"))) {
    const accountId = consoleIdentityOwner(runtime, key);
    if (accountId !== undefined) {
      const acct = readConsoleAccountById(runtime, accountId);
      if (!acct) continue;
      assertConsoleOAuthLink(runtime, acct, keys);
      return acct;
    }
  }
  if (keys.some(key => key.startsWith("github:"))) {
    for (const alias of keys.filter(key => key.startsWith("github_login:"))) {
      const accountId = consoleIdentityOwner(runtime, alias);
      if (accountId === undefined) continue;
      const bound = runtime.sql.exec(
        "SELECT 1 FROM console_identities WHERE account_id = ? AND identity_key LIKE 'github:%' LIMIT 1", accountId,
      ).toArray().length > 0;
      if (bound) continue;
      const account = readConsoleAccountById(runtime, accountId);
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
    const accountId = consoleIdentityOwner(runtime, key);
    const account = accountId === undefined ? null : readConsoleAccountById(runtime, accountId);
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

function consoleAccountByEmail(
  runtime: TenantState, email: string, rejectPasswordLink?: boolean, normalized?: boolean,
): ReturnType<typeof readConsoleAccountById> {
  // Grant eligibility includes directory rows saved before email normalization.
  const column = normalized ? "lower(trim(email))" : "email";
  const row = runtime.sql.exec<{ id: string }>(
    `SELECT id FROM console_accounts WHERE ${column} = ?1 AND (?2 = 0 OR password_hash IS NULL) LIMIT 1`,
    normalized ? email.trim().toLowerCase() : email, rejectPasswordLink ? 1 : 0,
  ).toArray()[0];
  return row ? readConsoleAccountById(runtime, row.id) : null;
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
    const key = consoleOAuthKey(input.identityKeys);
    const proof = key ? runtime.sql.exec<{ verified_emails: string }>("SELECT verified_emails FROM console_identity_proofs WHERE identity_key = ? AND account_id = ?", key, byIdent.id).toArray()[0] : null;
    return { ...byIdent, ...(proof ? { providerVerifiedEmails: JSON.parse(proof.verified_emails) as string[] } : {}) };
  }
  const account = input.email ? consoleAccountByEmail(runtime, input.email, input.rejectPasswordLink, input.matchNormalizedEmail) : null;
  if (account) assertConsoleOAuthLink(runtime, account, input.identityKeys);
  return account;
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
      existing = consoleAccountByEmail(runtime, input.email, input.rejectPasswordLink);
    }

    if (input.requireNewEmail && existing) {
      throw new ConflictError({ code: "email_exists", message: "An account with this email already exists" });
    }
    if (existing && existing.tenantId !== input.tenantId) {
      throw new ConflictError({ code: "account_changed", message: "This account changed during sign-in. Please sign in again." });
    }
    if (existing) {
      assertConsoleOAuthLink(runtime, existing, input.identityKeys);
      if (input.accountId && consoleOAuthKey(input.identityKeys)) {
        const current = findConsoleAccountByIdentityKeys(runtime, input.identityKeys, input.verifiedEmails);
        if (!current || current.id !== existing.id) {
          throw new ConflictError({ code: "identity_changed", message: "This sign-in identity changed during sign-in. Please sign in again." });
        }
      }
    }

    const bindsImmutableGithubId = input.identityKeys.some(key => key.startsWith("github:"));
    const accountId = existing?.id ?? (input.accountId || randomId("usr", 8));
    const skippedEmails = new Set<string>();
    let identityKeys = input.identityKeys;
    if (existing) {
      const oauthKey = consoleOAuthKey(input.identityKeys);
      const stableMatch = oauthKey && runtime.sql.exec(
        "SELECT 1 FROM console_identities WHERE identity_key = ? AND account_id = ?", oauthKey, existing.id,
      ).toArray().length > 0;
      identityKeys = input.identityKeys.filter(key => {
        if (!stableMatch || (!key.startsWith("email:") && !key.startsWith("oauth_email:"))) return true;
        const owner = consoleIdentityOwner(runtime, key);
        if (owner === undefined || owner === existing.id) return true;
        skippedEmails.add(key.slice(key.startsWith("oauth_email:") ? "oauth_email:".length : "email:".length));
        console.warn({ code: "oauth_email_identity_conflict", message: "Stable provider sign-in retained; conflicting email link skipped" });
        return false;
      });
    }

    const email = existing
      ? existing.email ?? (input.email && !skippedEmails.has(input.email) ? input.email : null)
      : input.email ?? null;
    const login = input.login ?? existing?.login ?? null;
    const name = input.name ?? existing?.name ?? null;
    const passwordHash = input.passwordHash ?? existing?.passwordHash ?? null;
    const passwordSalt = input.passwordSalt ?? existing?.passwordSalt ?? null;
    // If concurrent sign-ins repaired the same key, keep the first committed replacement.
    const replaceKey = existing && input.replaceConsoleKey && (input.previousSealedConsoleKey === undefined ||
      input.previousSealedConsoleKey === existing.sealedConsoleKey);
    const sealedConsoleKey = replaceKey && input.sealedConsoleKey
      ? input.sealedConsoleKey : existing?.sealedConsoleKey ?? input.sealedConsoleKey ?? null;
    if (existing) {
      runtime.sql.exec(
        `UPDATE console_accounts
         SET email = ?1, login = ?2, name = ?3, password_hash = ?4, password_salt = ?5,
             sealed_console_key = ?6, updated_at = ?7
         WHERE id = ?8`,
        email, login, name, passwordHash, passwordSalt, sealedConsoleKey, now, accountId,
      );
    } else {
      runtime.sql.exec(
        `INSERT INTO console_accounts
          (id, tenant_id, email, login, name, password_hash, password_salt, sealed_console_key, created_at, updated_at)
         VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?9)`,
        accountId, input.tenantId, email, login, name, passwordHash, passwordSalt, sealedConsoleKey, now,
      );
    }
    for (const key of identityKeys) {
      if (key) saveConsoleIdentity(runtime, key, accountId, now);
    }
    saveConsoleIdentityProof(runtime, input.identityKeys, accountId, input.verifiedEmails);
    if (existing && bindsImmutableGithubId) {
      runtime.sql.exec("DELETE FROM console_identities WHERE account_id = ? AND identity_key LIKE 'github_login:%'", accountId);
    }
    return { id: accountId, tenantId: input.tenantId, email, login, name, sealedConsoleKey, created: !existing };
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
    const existing = runtime.sql.exec<{ id: string }>(
      "SELECT id FROM console_accounts WHERE tenant_id = ?1 LIMIT 1", input.tenantId,
    ).toArray()[0];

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
