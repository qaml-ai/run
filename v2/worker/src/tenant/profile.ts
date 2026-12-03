import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import { DoSqlite } from "../effect/do-sqlite.ts";
import type { TenantState } from "./runtime.ts";
import { randomId } from "../crypto.ts";
import { STARTER_CREDIT_MODEL, isStarterCreditModel, type PlatformBilling } from "../starter-credit.ts";
import { getProviderLookupCandidates } from "../pi/models.ts";
import { assertModelNotRetired } from "../model-availability.ts";
import { BROWSER_TENANT_SESSION_LIMIT_DEFAULT } from "../browser.ts";
import { accountSettingsPatch, CONSOLE_SESSION_KEY_NAME, type AccountSettingsPatch, type SetupState } from "../types.ts";
import { isScanLoginTenantId, scanLoginAccountStatus } from "./console-auth.ts";
import { findSealedProviderRow } from "./providers.ts";
import { roundUsd, applyInfraCreditGrantSync, starterModelSettings, starterOnly } from "./ledger.ts";
import { countBusyAgents } from "./slots.ts";
import { ensureSql, neverInitialized } from "./schema.ts";
import { BadRequestError, NotFoundError } from "../effect/errors.ts";
import { abuseControls } from "./abuse.ts";
import type { VerifiedApiKey } from "./keys.ts";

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

const readProfileRow = Effect.fn("TenantProfile.readRow")(function*() {
  const db = yield* DoSqlite;
  const [row] = yield* db.queryDecoded(ProfileRow, `SELECT * FROM tenant_profile WHERE id = 1`);
  return row;
});

export function readProfileOrNull(runtime: TenantState): TenantProfile | null {
  ensureSql(runtime);
  const row = runtime.runSync(readProfileRow());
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
const loadFirstApiRun = Effect.fn("TenantProfile.readFirstApiRun")(function*() {
  const db = yield* DoSqlite;
  const [row] = yield* db.queryDecoded(FirstApiRunRow,
    "SELECT first_api_key_run_at AS at, first_api_key_run_credential AS credential FROM tenant_profile WHERE id = 1",
  );
  if (!row || row.at === null) return null;
  return { at: Number(row.at), credential: row.credential === "api_key" || row.credential === "agent_token" ? row.credential : null } satisfies FirstApiRun;
});

export function readFirstApiRun(runtime: TenantState): FirstApiRun | null {
  return runtime.runSync(loadFirstApiRun());
}

// ---- 1. Tenant Lifecycle & Auth ----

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
