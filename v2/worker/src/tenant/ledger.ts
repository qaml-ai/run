import * as Schema from "effect/Schema";
import { AutoTopUp, AUTO_TOP_UP_JOB, type AutoTopUpAction, type AutoTopUpAuth } from "../auto-top-up.ts";
import { recordCamelRunAnalytics } from "../analytics.ts";
import { sendOpsAlert } from "../canary.ts";
import { fetchOpenRouterGenerationCost } from "../pi/openrouter-generation.ts";
import { isProductionRuntime } from "../lib/runtime-env.ts";
import { TENANT_PENDING_COSTS_JOB, scheduleJob, type TenantState, ensureSql, neverInitialized } from "./runtime.ts";
import { billingError, billingPatch, capConfirmation, monthlyCapControl } from "../billing-controls.ts";
import { decodeBillingCursor, readBillingActivity, validateBillingLimit } from "../billing-activity.ts";
import { recordDailyUsage, readUsageDaysEffect, readUsageByAgentEffect } from "../tenant-usage.ts";
import { getTenantStub } from "../tenant-rpc.ts";
import { randomId } from "../crypto.ts";
import { assertScope } from "../lib/scopes.ts";
import { readLegacyInfraCredit, type InfraCreditRecord } from "../ops-metadata.ts";
import { STARTER_CREDIT_MODEL, isInternalBilling, isStarterCreditModel } from "../starter-credit.ts";
import { expandModelAlias } from "../pi/models.ts";
import { recordCriticalSignal } from "../critical-signal.ts";
import {
  BLOCK_ALERT_INTERVAL_MS, computeFundingHeadroom, fundingWarnings, isConfiguredFirstPartyTenant,
  reportFundingBlocked, type FundingHeadroom,
} from "../funding-guard.ts";
import { ApiError, type Env } from "../types.ts";
import { type TenantProfile, requireProfile, readProfileOrNull } from "./accounts.ts";
import { activeApiKeySync } from "./keys.ts";
import { pruneExpiredLeases, resolveAgentSync } from "./agents.ts";
import { recordOpsAuditSync } from "./ops.ts";
import { abuseControls } from "./abuse.ts";
import { ensureVoiceTables } from "./voice.ts";
import { BadRequestError, UnauthorizedError, NotFoundError, ConflictError, ProviderError, ServiceUnavailableError } from "../effect/errors.ts";

export function platformCreditReserve(env: Env, tenantId: string) {
  if (tenantId === env.BUILDER_CUTOVER_CREDIT_TENANT_ID) {
    return { prefix: "builder-cutover-reserve:", note: "Temporary Camel Bots cutover credit reserve", code: "builder_credit_reserve" };
  }
  if (env.APP_RUNTIME_CREDIT_TENANT_IDS?.split(",").includes(tenantId)) {
    return { prefix: "app-runtime-reserve:", note: "App platform runtime credit reserve", code: "app_runtime_credit_reserve" };
  }
  return null;
}

/**
 * MONEY: admission for a run on the tenant's own provider key (BYOK). Tokens cost $0 but the run still burns platform
 * infrastructure (agent time and VM), so it needs platform balance or infra credit above zero, like a platform-paid run
 * needs balance. Pass `balanceUsd` when the caller already has it. Throws `insufficient_credits` (402) otherwise. The
 * settlement clamp in settleUsage stays as the backstop for a run that outlasts its funds.
 */
export async function assertByokInfraFunds(env: Env, tenantId: string, balanceUsd?: number): Promise<void> {
  const stub = getTenantStub(env, tenantId);
  const balance = balanceUsd ?? (await stub.getProfile())?.balanceUsd ?? 0;
  if (balance > 0) return;
  const infra = await stub.getInfraCredit().catch(() => null);
  if ((infra?.remainingUsd ?? 0) > 0) return;
  // Internal (operator) tenants are never refused for funding; the profile is read only on this refusal path.
  if (isInternalBilling(await stub.getProfile(), !!platformCreditReserve(env, tenantId))) return;
  const error = new ApiError(
    402,
    "insufficient_credits",
    "Tenant balance and infra credit are exhausted. Runs on your own provider key still pay for agent time and VM compute: top up credits.",
  );
  await reportFundingBlocked(env, error, { tenantId, billing: "byok", surface: "byok_infra" });
  throw error;
}

export function roundUsd(value: number): number {
  return Number(value.toFixed(8));
}

const StarterCreditRow = Schema.Struct({
  granted_usd: Schema.Number,
  used_usd: Schema.Number,
  allowed_model: Schema.String,
});

export function readStarterCredit(runtime: TenantState) {
  const row = runtime.queryOne(StarterCreditRow, "SELECT granted_usd, used_usd, allowed_model FROM starter_credit WHERE id = 1");
  return row ? {
    grantedUsd: row.granted_usd, usedUsd: row.used_usd,
    remainingUsd: roundUsd(Math.max(0, row.granted_usd - row.used_usd)), allowedModel: row.allowed_model,
  } : null;
}

export function getMonthSpendUsd(runtime: TenantState, now = runtime.now()): number {
  ensureSql(runtime);
  const firstDay = new Date(now).toISOString().slice(0, 7) + "-01";
  return roundUsd(runtime.sql.exec<{ total: number }>(
    "SELECT COALESCE(SUM(cost_usd), 0) AS total FROM usage_daily WHERE day >= ?1", firstDay,
  ).one().total);
}

export function starterOnly(runtime: TenantState, profile: TenantProfile, starterCreditUsd: number) {
  return profile.balanceUsd <= 0 && starterCreditUsd > 0 && profile.billingMode !== "internal" && !platformCreditReserve(runtime.env, profile.id);
}

export function starterModelSettings(runtime: TenantState, profile: TenantProfile, workerDefault = runtime.env.DEFAULT_MODEL) {
  const starter = readStarterCredit(runtime);
  const starterCreditUsd = starter?.remainingUsd ?? 0;
  const starterCreditModel = starter?.allowedModel ?? STARTER_CREDIT_MODEL;
  const platformDefaultModel = expandModelAlias("camelrun/default", { DEFAULT_MODEL: workerDefault });
  const defaultModel = profile.defaultModel
    ? expandModelAlias(profile.defaultModel, { DEFAULT_MODEL: workerDefault })
    : starterOnly(runtime, profile, starterCreditUsd) ? starterCreditModel : platformDefaultModel;
  return { starterCreditUsd, starterCreditModel, defaultModel, accountDefaultModel: profile.defaultModel, platformDefaultModel };
}

// Billing summaries and controls

type DailyUsageRow = {
  day: string;
  model: string;
  runsCount: number;
  inputTokens: number;
  outputTokens: number;
  vmMs: number;
  agentMs: number | null;
  costUsd: number;
};

const usageMetric = {
  cacheReadTokens: "cache_read_tokens AS cacheReadTokens",
  ownKeyRuns: "own_key_runs AS ownKeyRuns",
};

export function readDailyUsage<Metric extends keyof typeof usageMetric>(sql: SqlStorage, since: string, metric: Metric) {
  return sql.exec<DailyUsageRow & Record<Metric, number | null>>(
    `SELECT day, model, runs_count AS runsCount, input_tokens AS inputTokens, output_tokens AS outputTokens,
       ${usageMetric[metric]}, vm_ms AS vmMs, agent_ms AS agentMs, cost_usd AS costUsd
     FROM usage_daily WHERE day >= ?1 ORDER BY day DESC, model ASC`, since,
  ).toArray();
}

function readBillingUsage(sql: SqlStorage, since: string) {
  return readDailyUsage(sql, since, "cacheReadTokens").map((row) => ({
    ...row, cacheReadTokens: Number(row.cacheReadTokens ?? 0), agentMs: Number(row.agentMs ?? 0),
  }));
}

function billingSummarySync(runtime: TenantState): {
  autoTopUp?: ReturnType<AutoTopUp["summary"]>;
  starterCreditUsd: number;
  starterCreditModel: string;
  defaultModel: string;
  platformDefaultModel?: string;
  accountDefaultModel?: string | null;
  monthSpendUsd: number;
  balanceUsd: number;
  monthlyCapUsd: number;
  tier: string;
  rateLimitRpm: number;
  busyAgents: { busy: number; limit: number | null };
  usage: ReturnType<typeof readBillingUsage>;
} {
  const p = requireProfile(runtime);
  const now = runtime.now();
  pruneExpiredLeases(runtime, now);
  const { busy } = runtime.sql.exec<{ busy: number }>(
    "SELECT COUNT(DISTINCT agent_id) AS busy FROM active_leases WHERE expires_at > ?1", now,
  ).one();
  const usage = readBillingUsage(runtime.sql, new Date(now - 30 * 86_400_000).toISOString().slice(0, 10));
  const monthSpendUsd = runtime.rpc.getMonthSpendUsd(now);
  return {
    ...(runtime.autoTopUp.tracksCharges() ? { autoTopUp: runtime.autoTopUp.summary(p.monthlyCapUsd, monthSpendUsd) } : {}),
    balanceUsd: p.balanceUsd,
    monthlyCapUsd: p.monthlyCapUsd,
    monthSpendUsd,
    ...starterModelSettings(runtime, p),
    tier: p.tier,
    rateLimitRpm: p.rateLimitRpm,
    busyAgents: { busy: Number(busy ?? 0), limit: p.concurrencyLimit > 0 ? p.concurrencyLimit : null },
    usage,
  };
}

export function readCreditLedger(sql: SqlStorage, limit: number, fundingOnly = false) {
  const where = fundingOnly ? "WHERE kind IN ('topup', 'purchase', 'refund')" : "";
  return sql.exec<{
    id: string; ref_id: string; amount_usd: number; kind: string; note: string | null; created_at: number;
  }>(`SELECT id, ref_id, amount_usd, kind, note, created_at FROM credit_ledger
     ${where} ORDER BY created_at DESC LIMIT ?1`, limit).toArray().map((row) => ({
    id: row.id, refId: row.ref_id, amountUsd: Number(row.amount_usd),
    kind: row.kind, note: row.note, createdAt: Number(row.created_at),
  }));
}

/** For Workers from before getBillingPage (a rollout or a rollback); remove a release after V2-L18 ships. */
export async function getBillingSummary(runtime: TenantState) {
  return { ...billingSummarySync(runtime), recent: readCreditLedger(runtime.sql, 50) };
}

export async function getBillingPage(runtime: TenantState, input: { limit: number; cursor?: string }) {
  const limit = validateBillingLimit(input.limit);
  const before = decodeBillingCursor(input.cursor);
  return {
    ...billingSummarySync(runtime),
    ...readBillingActivity(runtime.sql, { limit, before }, () => ensureVoiceTables(runtime)),
  };
}

function selfServeCap(runtime: TenantState, profile: TenantProfile) {
  return !isInternalBilling(profile, isConfiguredFirstPartyTenant(runtime.env, profile.id));
}

export async function getBillingControls(runtime: TenantState) {
  return { monthlyCapControl: monthlyCapControl(selfServeCap(runtime, requireProfile(runtime))) };
}

// V2-L24. The key, spend and audit are checked or written before the first await.
export async function applyBillingPatch(runtime: TenantState, body: unknown, keyId: string) {
  const profile = readProfileOrNull(runtime);
  const key = profile && activeApiKeySync(runtime, "id", keyId);
  if (!profile || !key) throw new UnauthorizedError({ code: "unauthorized", message: "Invalid API key" });
  assertScope({ kind: "tenant", tenantId: profile.id, scopes: key.scopes }, "billing:write");
  if (!selfServeCap(runtime, profile)) throw billingError("cap_managed_by_camelrun");
  const { monthlyCapUsd, confirm } = billingPatch(body);
  const previous = profile.monthlyCapUsd;
  return runtime.transactionSync(() => {
    if (monthlyCapUsd !== previous) {
      const now = runtime.now();
      if (!confirm) {
        const preview = capConfirmation(previous, monthlyCapUsd, runtime.rpc.getMonthSpendUsd(now), now);
        if (preview) return preview;
      }

      runtime.sql.exec("UPDATE tenant_profile SET monthly_cap_usd=?, limits_updated_at=? WHERE id=1", monthlyCapUsd, now);
      recordOpsAuditSync(runtime, [{ action: "self_serve", field: "monthly_cap_usd", oldValue: previous, newValue: monthlyCapUsd }],
        `api_key:${key.prefix}`, null);
    }
    return { monthlyCapUsd, monthlyCapControl: monthlyCapControl(true) };
  });
}

export async function getUsageDays(runtime: TenantState, days = 30) {
  requireProfile(runtime);
  return runtime.runSync(readUsageDaysEffect(days));
}

export async function getUsageByAgent(runtime: TenantState, days: number, limit: number) {
  requireProfile(runtime);
  return runtime.runSync(readUsageByAgentEffect(days, limit));
}

export async function getAgentUsageDays(runtime: TenantState, idOrKey: string, days: number) {
  const profile = requireProfile(runtime);
  const agentId = resolveAgentSync(runtime, profile, idOrKey)?.id ?? (idOrKey.startsWith("agt_") ? idOrKey : null);
  if (!agentId) throw new NotFoundError({ code: "agent_not_found", message: `Agent '${idOrKey}' not found` });
  return runtime.runSync(readUsageDaysEffect(days, agentId));
}

const decodeStripeCheckout = Schema.decodeUnknownSync(Schema.Struct({
  order_id: Schema.String,
  credit_micros: Schema.Number,
  billing_url: Schema.String,
  created_at: Schema.Number,
}));

export async function prepareStripeCheckout(runtime: TenantState, input: { requestId: string; live: boolean; creditMicros: number; billingUrl: string }): Promise<{ orderId: string; billingUrl: string }> {
  requireProfile(runtime);
  return runtime.transactionSync(() => {
    const sql = runtime.sql;
    sql.exec(`INSERT OR IGNORE INTO stripe_checkout_orders (request_id, live, order_id, credit_micros, billing_url, created_at)
      VALUES (?1, ?2, ?3, ?4, ?5, ?6)`, input.requestId, Number(input.live), crypto.randomUUID(), input.creditMicros, input.billingUrl, runtime.now());
    const row = decodeStripeCheckout(sql.exec(
      `SELECT order_id, credit_micros, billing_url, created_at FROM stripe_checkout_orders WHERE request_id = ?1 AND live = ?2`, input.requestId, Number(input.live),
    ).one());
    if (row.credit_micros !== input.creditMicros) throw new ConflictError({ code: "checkout_conflict", message: "requestId was already used for another credit amount" });
    // Stripe can forget idempotency keys after 24h. An ambiguous old create must never be repeated.
    if (runtime.now() - row.created_at >= 23 * 60 * 60_000) throw new ConflictError({ code: "checkout_expired", message: "Refresh your balance and start a new purchase" });
    return { orderId: row.order_id, billingUrl: row.billing_url };
  });
}

type CreditKind = "topup" | "grant" | "refund" | "usage";

function creditReceipt(sql: SqlStorage, refId: string) {
  return sql.exec<{ amount_usd: number; kind: string; created_at: number }>(
    "SELECT amount_usd, kind, created_at FROM credit_ledger WHERE ref_id = ?1", refId,
  ).toArray()[0];
}

function appendCredit(sql: SqlStorage, refId: string, amountUsd: number, kind: CreditKind, note: string | null, now: number): void {
  sql.exec(
    "INSERT INTO credit_ledger (id, ref_id, amount_usd, kind, note, created_at) VALUES (?1, ?2, ?3, ?4, ?5, ?6)",
    randomId("led", 8), refId, amountUsd, kind, note, now,
  );
}

function adjustBalance(sql: SqlStorage, amountUsd: number): void {
  sql.exec("UPDATE tenant_profile SET balance_usd = balance_usd + ?1 WHERE id = 1", amountUsd);
}

export async function reverseStripeCredit(runtime: TenantState, input: { paymentIntent: string; refId: string; creditMicros: number; totalCents: number; amountCents: number; automatic?: boolean }): Promise<{ balanceUsd: number }> {
  requireProfile(runtime);
  const sql = runtime.sql;
  const paid = creditReceipt(sql, `stripe:${input.paymentIntent}`);
  if (paid?.kind !== "topup") {
    if (input.automatic) runtime.autoTopUp.turnOff("refunded");
    throw new ServiceUnavailableError({ code: "stripe_payment_pending", message: "The original Stripe credit has not arrived; retry" });
  }
  // MONEY: receipt, cumulative proportional debit and balance commit together. Out-of-order refunds retry.
  runtime.transactionSync(() => {
    if (Math.round(paid.amount_usd * 1e6) !== input.creditMicros) throw new ProviderError({ code: "stripe_credit_conflict", message: "The original Stripe credit amount differs" });
    const existing = sql.exec<{ payment_intent: string; amount_cents: number }>(`SELECT payment_intent, amount_cents FROM stripe_credit_reversals WHERE ref_id = ?1`, input.refId).toArray()[0];
    if (existing) {
      if (existing.payment_intent !== input.paymentIntent || existing.amount_cents !== input.amountCents) throw new ProviderError({ code: "stripe_credit_conflict", message: "Stripe reversal differs from its receipt" });
      return;
    }
    const before = sql.exec<{ cents: number }>(`SELECT COALESCE(SUM(amount_cents), 0) AS cents FROM stripe_credit_reversals WHERE payment_intent = ?1`, input.paymentIntent).one().cents;
    const proportional = (cents: number) => Number((BigInt(input.creditMicros) * BigInt(Math.min(cents, input.totalCents)) + BigInt(Math.floor(input.totalCents / 2))) / BigInt(input.totalCents));
    const debitMicros = proportional(before + input.amountCents) - proportional(before);
    sql.exec(`INSERT INTO stripe_credit_reversals (ref_id, payment_intent, amount_cents) VALUES (?1, ?2, ?3)`, input.refId, input.paymentIntent, input.amountCents);
    // A lost dispute overlapping a refund cannot remove more than the originally purchased credit.
    appendCredit(sql, input.refId, -debitMicros / 1e6, "refund", `Stripe reversal of ${input.paymentIntent}`, runtime.now());
    adjustBalance(sql, -debitMicros / 1e6);
    if (input.automatic) runtime.autoTopUp.turnOff("refunded");
  });
  return { balanceUsd: requireProfile(runtime).balanceUsd };
}

export async function addCredits(runtime: TenantState, input: {
  amountUsd: number;
  refId: string;
  autoTopUpCustomer?: string | null;
  note?: string;
  kind?: "topup" | "grant";
  /** An operator's adjustment: recorded in ops_audit with the balance before and after. */
  audit?: { actor: string; reason?: string | null };
}): Promise<{ balanceUsd: number }> {
  ensureSql(runtime);
  runtime.transactionSync(() => addCreditsSync(runtime, input));
  return { balanceUsd: requireProfile(runtime).balanceUsd };
}

function addCreditsSync(runtime: TenantState, input: Parameters<typeof addCredits>[1]): void {
  const profile = requireProfile(runtime);
  const refId = input.refId.trim();
  if (input.autoTopUpCustomer !== undefined) runtime.autoTopUp.assertCreditCustomer(input.autoTopUpCustomer, refId);
  const kind = input.kind === "grant" ? "grant" : "topup";
  const reserve = platformCreditReserve(runtime.env, profile.id);
  if (reserve && refId.startsWith(reserve.prefix)) {
    throw new BadRequestError({ code: "invalid_credit_ref", message: "The credit reserve reference is reserved" });
  }
  const existing = creditReceipt(runtime.sql, refId);
  if (existing) {
    if (refId.startsWith("stripe:") && (existing.amount_usd !== input.amountUsd || existing.kind !== kind)) {
      throw new ProviderError({ code: "stripe_credit_conflict", message: "Stripe payment differs from its receipt" });
    }
    return;
  }
  if (reserve && input.amountUsd < 0 && profile.balanceUsd + input.amountUsd <= 0) {
    throw new ConflictError({ code: reserve.code, message: "The reserve tenant must retain a positive balance" });
  }
  appendCredit(runtime.sql, refId, input.amountUsd, kind, input.note ?? null, runtime.now());
  adjustBalance(runtime.sql, input.amountUsd);
  if (input.audit) {
    recordOpsAuditSync(runtime, [{
      action: `credit_${kind}`, field: "balance_usd", oldValue: profile.balanceUsd, newValue: roundUsd(profile.balanceUsd + input.amountUsd),
    }], input.audit.actor, input.audit.reason ?? `${input.amountUsd > 0 ? "+" : ""}${input.amountUsd} USD (${refId})`);
  }
}

/**
 * MONEY: a downward correction of a usage charge already settled under `originalRefId` (an ElevenLabs estimate
 * replaced by the provider's shorter duration, #1442). In one transaction: one credit under `refId`
 * (`<originalRefId>:<suffix>`; a retry is a no-op), all corrections of a charge together capped at the charge, and
 * the same amount taken off the original charge's UTC day for `model` (and `agentId`) in usage_daily, so the
 * monthly cap and /v2/usage see the corrected spend. A missing original charge is an error the caller retries,
 * never a credit against nothing. Writes: the ledger row, the balance and one or two usage rows, once per refund.
 */
export async function correctUsageCharge(runtime: TenantState, input: {
  originalRefId: string;
  refId: string;
  amountUsd: number;
  model: string;
  agentId?: string;
  note?: string;
}): Promise<{ creditedUsd: number; balanceUsd: number }> {
  requireProfile(runtime);
  if (!Number.isFinite(input.amountUsd) || input.amountUsd < 0) {
    throw new BadRequestError({ code: "invalid_amount", message: "A usage correction must be a non-negative amount" });
  }
  if (!input.refId.startsWith(`${input.originalRefId}:`)) {
    throw new BadRequestError({ code: "invalid_credit_ref", message: "A usage correction's refId extends the original charge's refId" });
  }
  const creditedUsd = runtime.transactionSync(() => {
    const sql = runtime.sql;
    const prior = creditReceipt(sql, input.refId);
    if (prior) return roundUsd(prior.amount_usd);
    const original = creditReceipt(sql, input.originalRefId);
    if (original?.kind !== "usage") throw new ConflictError({ code: "usage_charge_not_found", message: `No usage charge ${input.originalRefId} to correct` });
    const corrected = sql.exec<{ total: number }>(
      `SELECT COALESCE(SUM(amount_usd), 0) AS total FROM credit_ledger WHERE kind = 'grant' AND ref_id GLOB ?1`,
      `${input.originalRefId.replace(/[*?[]/g, "[$&]")}:*`,
    ).one().total;
    const credit = roundUsd(Math.min(input.amountUsd, Math.max(0, -original.amount_usd - corrected)));
    if (credit <= 0) return 0;
    appendCredit(sql, input.refId, credit, "grant", input.note ?? null, runtime.now());
    adjustBalance(sql, credit);
    const day = new Date(original.created_at).toISOString().slice(0, 10);
    sql.exec(`UPDATE usage_daily SET cost_usd = MAX(0, cost_usd - ?1) WHERE day = ?2 AND model = ?3`, credit, day, input.model);
    if (input.agentId) {
      sql.exec(`UPDATE usage_agent_daily SET cost_usd = MAX(0, cost_usd - ?1) WHERE day = ?2 AND agent_id = ?3 AND model = ?4`,
        credit, day, input.agentId, input.model);
    }
    return credit;
  });
  return { creditedUsd, balanceUsd: requireProfile(runtime).balanceUsd };
}

/**
 * v1 migration credit, once per v1 tenant (refIds `v1-migrate:<v1>:paid` and `:grant`), in one transaction so
 * concurrent claims into this tenant cannot exceed the cap. Unused paid credit moves in full. The unused free grant
 * moves only when this tenant never received a v2 starter grant (cash or Luna), and all v1 grants into this
 * tenant together stay within `grantCapUsd`. A retry returns what the first call recorded.
 */
export async function applyV1MigrationCredits(runtime: TenantState, input: { v1Tenant: string; paidUsd: number; grantUsd: number; grantCapUsd: number }): Promise<{
  paidUsd: number;
  grantUsd: number;
  grantSkipped: "v2_starter_credit" | "cap_reached" | null;
  balanceUsd: number;
}> {
  requireProfile(runtime);
  const paidRef = `v1-migrate:${input.v1Tenant}:paid`;
  const grantRef = `v1-migrate:${input.v1Tenant}:grant`;
  const money = (value: number) => (Number.isFinite(value) && value > 0 ? Math.floor(value * 1_000_000) / 1_000_000 : 0);
  const result = runtime.transactionSync(() => {
    const sql = runtime.sql;
    const insert = (refId: string, amountUsd: number, kind: "topup" | "grant", note: string) => {
      appendCredit(sql, refId, amountUsd, kind, note, runtime.now());
      adjustBalance(sql, amountUsd);
    };
    const priorPaid = creditReceipt(sql, paidRef);
    let paidUsd = Number(priorPaid?.amount_usd ?? 0);
    if (!priorPaid && money(input.paidUsd) > 0) {
      paidUsd = money(input.paidUsd);
      insert(paidRef, paidUsd, "topup", "Unused paid credit from your previous camelRun account");
    }

    const priorGrant = creditReceipt(sql, grantRef);
    const decision = sql.exec<{ v: "v2_starter_credit" | "cap_reached" }>(
      "SELECT v FROM tenant_kv WHERE k = ?1", `decision:${grantRef}`,
    ).toArray()[0];
    let grantUsd = Number(priorGrant?.amount_usd ?? 0);
    let grantSkipped = decision?.v ?? null;
    if (!priorGrant && !grantSkipped && money(input.grantUsd) > 0) {
      const starter = sql.exec(`SELECT 1 FROM credit_ledger WHERE (ref_id = 'initial_grant' OR ref_id GLOB 'starter_grant:*') AND amount_usd > 0
        UNION ALL SELECT 1 FROM starter_credit WHERE granted_usd > 0 LIMIT 1`).toArray().length > 0;
      const granted = Number(sql.exec<{ total: number | null }>(
        `SELECT SUM(amount_usd) AS total FROM credit_ledger WHERE ref_id LIKE 'v1-migrate:%:grant'`,
      ).toArray()[0]?.total ?? 0);
      const room = money(Math.max(0, input.grantCapUsd - granted));
      grantUsd = starter ? 0 : Math.min(money(input.grantUsd), room);
      grantSkipped = starter ? "v2_starter_credit" : grantUsd <= 0 ? "cap_reached" : null;
      if (grantUsd > 0) insert(grantRef, grantUsd, "grant", "Unused free credit from your previous camelRun account");
      else sql.exec(`INSERT OR REPLACE INTO tenant_kv (k, v) VALUES (?1, ?2)`, `decision:${grantRef}`, grantSkipped);
    }
    return { paidUsd, grantUsd, grantSkipped };
  });
  return { ...result, balanceUsd: requireProfile(runtime).balanceUsd };
}

// ---- Infra credit (BYOK VM time) ----
//
// MONEY: infra credit lives here, in the tenant's own SQLite, so a BYOK settlement consumes it in the SAME
// transaction that writes the ledger row. It used to be an R2 JSON read-modify-write with no etag, where parallel
// runs lost decrements and a transient read error turned covered cost into a platform charge.

function readInfraCreditSync(runtime: TenantState): InfraCreditRecord | null {
  const profile = readProfileOrNull(runtime);
  const row = runtime.sql
    .exec<{ granted_usd: number; used_usd: number; note: string | null; created_at: number; updated_at: number }>(
      `SELECT granted_usd, used_usd, note, created_at, updated_at FROM infra_credit WHERE id = 1`,
    )
    .toArray()[0];
  if (!row) return null;
  const grantedUsd = roundUsd(Number(row.granted_usd));
  const usedUsd = roundUsd(Number(row.used_usd));
  return {
    tenantId: profile?.id ?? (runtime.ctx.id.name ?? ""),
    grantedUsd,
    usedUsd,
    remainingUsd: roundUsd(Math.max(0, grantedUsd - usedUsd)),
    note: row.note,
    createdAt: Number(row.created_at),
    updatedAt: Number(row.updated_at),
  };
}

function infraCreditRemainingSync(runtime: TenantState): number {
  const row = runtime.sql
    .exec<{ remaining: number | null }>(`SELECT granted_usd - used_usd AS remaining FROM infra_credit WHERE id = 1`)
    .toArray()[0];
  return roundUsd(Math.max(0, Number(row?.remaining ?? 0)));
}

function hasInfraCreditRef(sql: SqlStorage, refId: string): boolean {
  return sql.exec("SELECT 1 FROM infra_credit_refs WHERE ref_id = ?1 LIMIT 1", refId).toArray().length > 0;
}

function recordInfraCreditRef(sql: SqlStorage, refId: string, kind: "grant" | "usage", amountUsd: number, now: number): void {
  sql.exec("INSERT INTO infra_credit_refs (ref_id, kind, amount_usd, created_at) VALUES (?1, ?2, ?3, ?4)",
    refId, kind, amountUsd, now);
}

/** Apply a signed grant inside the caller's transaction. Idempotent on `refId`; returns false when already applied. */
export function applyInfraCreditGrantSync(runtime: TenantState, amountUsd: number, refId: string, note: string | null, now: number): boolean {
  if (hasInfraCreditRef(runtime.sql, refId)) return false;
  recordInfraCreditRef(runtime.sql, refId, "grant", amountUsd, now);
  runtime.sql.exec(
    `INSERT INTO infra_credit (id, granted_usd, used_usd, note, created_at, updated_at)
     VALUES (1, MAX(0, ?1), 0, ?2, ?3, ?3)
     ON CONFLICT(id) DO UPDATE SET
       granted_usd = MAX(0, infra_credit.granted_usd + ?1),
       note = COALESCE(?2, infra_credit.note),
       updated_at = ?3`,
    amountUsd, note, now,
  );
  return true;
}

/**
 * One-time import of the legacy R2 record (`ops/infra-credits/<tenant>.json`). Runs before the first infra-credit
 * read or write of this object; a failing R2 read THROWS so the caller retries (the settlement outbox, an operator)
 * instead of silently starting the tenant at $0.
 */
async function ensureInfraCreditImported(runtime: TenantState, tenantId: string): Promise<void> {
  ensureSql(runtime);
  const imported = () => runtime.sql.exec("SELECT 1 FROM tenant_kv WHERE k = 'infra_credit_imported'").toArray().length > 0;
  if (imported()) return;
  const legacy = await readLegacyInfraCredit(runtime.env, tenantId);
  const now = runtime.now();
  runtime.transactionSync(() => {
    if (imported()) return;
    if (legacy) {
      runtime.sql.exec(
        `INSERT INTO infra_credit (id, granted_usd, used_usd, note, created_at, updated_at)
         VALUES (1, ?1, ?2, ?3, ?4, ?5)
         ON CONFLICT(id) DO UPDATE SET
           granted_usd = infra_credit.granted_usd + ?1,
           used_usd = infra_credit.used_usd + ?2,
           note = COALESCE(infra_credit.note, ?3),
           updated_at = ?5`,
        legacy.grantedUsd, legacy.usedUsd, legacy.note ?? null, legacy.createdAt, now,
      );
      // The legacy record kept only the ids of applied grants/settlements; carry them so a late retry of an
      // already-applied ref is still a no-op.
      for (const [kind, refs] of [["grant", legacy.grantRefs], ["usage", legacy.settledRefs]] as const) {
        for (const ref of refs ?? []) {
          runtime.sql.exec(
            "INSERT OR IGNORE INTO infra_credit_refs (ref_id, kind, amount_usd, created_at) VALUES (?1, ?2, 0, ?3)",
            ref, kind, now,
          );
        }
      }
    }
    runtime.sql.exec("INSERT INTO tenant_kv (k, v) VALUES ('infra_credit_imported', ?1)", String(now));
  });
}

export async function getInfraCredit(runtime: TenantState): Promise<InfraCreditRecord | null> {
  const profile = readProfileOrNull(runtime);
  if (!profile) return null;
  await ensureInfraCreditImported(runtime, profile.id);
  return readInfraCreditSync(runtime);
}

export async function grantInfraCredit(runtime: TenantState, input: {
  amountUsd: number;
  refId: string;
  note?: string | null;
  audit?: { actor: string; reason?: string | null };
}): Promise<InfraCreditRecord> {
  const profile = requireProfile(runtime);
  const amountUsd = roundUsd(Number(input.amountUsd));
  if (!Number.isFinite(amountUsd) || amountUsd === 0) {
    throw new BadRequestError({ code: "invalid_request", message: "`amountUsd` must be a non-zero number" });
  }
  const refId = input.refId.trim();
  if (!refId) {
    throw new BadRequestError({ code: "invalid_request", message: "`refId` is required" });
  }
  await ensureInfraCreditImported(runtime, profile.id);
  const now = runtime.now();
  runtime.transactionSync(() => {
    const before = readInfraCreditSync(runtime)?.remainingUsd ?? 0;
    applyInfraCreditGrantSync(runtime, amountUsd, refId, input.note ?? null, now);
    const after = readInfraCreditSync(runtime)?.remainingUsd ?? 0;
    if (input.audit && after !== before) {
      recordOpsAuditSync(runtime, [{ action: "infra_credit_grant", field: "infra_credit_usd", oldValue: before, newValue: after }],
        input.audit.actor, input.audit.reason ?? `${amountUsd} USD (${refId})`, now);
    }
  });
  return readInfraCreditSync(runtime)!;
}

export async function settleUsage(runtime: TenantState, input: {
  refId: string;
  model: string;
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens?: number;
  vmMs: number;
  /** Wall-clock ms a run spent in `running` status; already priced into `costUsd` (and for BYOK, into the infra charge). */
  agentMs?: number;
  /**
   * Platform-paid amount. For a BYOK settlement this is the infra (VM) cost: infra credit covers it first, and
   * only the uncovered remainder is charged to the balance (never below zero).
   */
  costUsd: number;
  note?: string;
  agentId?: string;
  actor?: string;
  byok?: boolean;
  skipLedger?: boolean;
  /** pending_cost rows only (owePendingCost): the OpenRouter generation whose cost is settled. Ignored here. */
  generationId?: string | null;
  /** Individual model responses; auxiliary metering passes zero. Omitted by legacy callers. */
  responseCount?: number;
}): Promise<{ settled: true; infraCoveredUsd?: number }> {
  const profile = readProfileOrNull(runtime);
  if (!profile) {
    // A charge addressed to a tenant that never ran initTenant (or was deleted) has nowhere to land. Acknowledge
    // it so outboxes do not retry forever, but say so.
    console.error(JSON.stringify({
      event: "settlement_dropped",
      source: "tenant-do",
      reason: "tenant_not_initialized",
      refId: input.refId,
      costUsd: input.costUsd,
    }));
    recordCriticalSignal(runtime.env.ANALYTICS, "settlement_dropped", { costUsd: input.costUsd, detail: `tenant-do ${input.refId}: tenant_not_initialized` });
    return { settled: true };
  }
  const now = runtime.now();
  const day = new Date(now).toISOString().slice(0, 10);
  const isByok = input.byok === true;
  const responseCount = input.responseCount ?? 1;
  if (!Number.isSafeInteger(responseCount) || responseCount < 0) {
    throw new BadRequestError({ code: "invalid_response_count", message: "responseCount must be a non-negative integer" });
  }

  // Free/zero-cost metered events (e.g. image:resvg renders) record usage_daily without polluting
  // credit_ledger / /v2/billing's money ledger with $0 entries.
  if (input.skipLedger && Math.abs(input.costUsd) === 0) {
    runtime.transactionSync(() => recordDailyUsage(runtime.sql, day, input, responseCount, 0));
    return { settled: true };
  }

  const rawCharge = Math.abs(input.costUsd);
  if (isByok && rawCharge > 0) {
    // The legacy R2 record must be in SQLite before infra credit is consumed; a failed read throws and the
    // outbox retries the whole settlement.
    await ensureInfraCreditImported(runtime, profile.id);
  }

  let infraCoveredUsd = 0;
  const wroteLedgerRow = runtime.transactionSync(() => {
    const existing = runtime.sql
      .exec(`SELECT 1 FROM credit_ledger WHERE ref_id = ?1
             UNION ALL SELECT 1 FROM starter_credit_refs WHERE kind = 'usage' AND ref_id = ?1 LIMIT 1`, input.refId)
      .toArray();
    if (existing.length) return false;
    const currentProfile = readProfileOrNull(runtime);
    if (!currentProfile) return false;
    const currentBalance = currentProfile.balanceUsd;
    // MONEY: Record the infra-credit draw, the usage charge, and any internal reserve grant atomically.
    // A BYOK settlement's costUsd is infra (VM) cost: infra credit covers it first, then the remainder is
    // clamped to the balance so BYOK never drives platform balanceUsd negative.
    let platformDue = rawCharge;
    if (!isByok && rawCharge > 0 && isStarterCreditModel(input.model)) {
      const starter = readStarterCredit(runtime);
      if (starter) {
        const starterCoveredUsd = roundUsd(Math.min(starter.remainingUsd, rawCharge));
        if (starterCoveredUsd > 0) {
          runtime.sql.exec(
            "INSERT INTO starter_credit_refs (ref_id, kind, amount_usd, created_at) VALUES (?1, 'usage', ?2, ?3)",
            input.refId, starterCoveredUsd, now,
          );
          runtime.sql.exec("UPDATE starter_credit SET used_usd = used_usd + ?1, updated_at = ?2 WHERE id = 1", starterCoveredUsd, now);
        }
        // Waive only the spillover on the draw that exhausts starter funds at zero cash.
        platformDue = starterCoveredUsd > 0 && currentBalance <= 0 ? 0 : roundUsd(Math.max(0, rawCharge - starterCoveredUsd));
      }
    }
    if (isByok && rawCharge > 0) {
      if (!hasInfraCreditRef(runtime.sql, input.refId)) {
        infraCoveredUsd = roundUsd(Math.min(infraCreditRemainingSync(runtime), rawCharge));
        if (infraCoveredUsd > 0) {
          runtime.sql.exec("UPDATE infra_credit SET used_usd = used_usd + ?1, updated_at = ?2 WHERE id = 1", infraCoveredUsd, now);
        }
        recordInfraCreditRef(runtime.sql, input.refId, "usage", infraCoveredUsd, now);
      }
      platformDue = roundUsd(Math.max(0, rawCharge - infraCoveredUsd));
    }
    const charge = isByok
      ? Math.min(Math.max(0, currentBalance), roundUsd(platformDue))
      : platformDue;
    const remaining = currentBalance - charge;
    appendCredit(runtime.sql, input.refId, -charge, "usage", input.note ?? null, now);
    // BYOK meters the cash charge after infra credit and clamping. Platform usage includes starter-covered spend.
    recordDailyUsage(runtime.sql, day, input, responseCount, isByok ? charge : rawCharge);
    if (input.agentId && input.actor && input.actor.trim()) {
      runtime.sql.exec(
        `INSERT OR IGNORE INTO agent_actors_daily (day, agent_id, actor) VALUES (?1, ?2, ?3)`,
        day, input.agentId, input.actor.trim(),
      );
    }
    if (input.agentId) {
      runtime.sql.exec(
        `UPDATE agents_index SET updated_at = MAX(updated_at, ?1) WHERE id = ?2`,
        now, input.agentId,
      );
    }
    const reserve = platformCreditReserve(runtime.env, currentProfile.id);
    if (reserve && remaining < 15) {
      appendCredit(runtime.sql, reserve.prefix + input.refId, 25 - remaining, "grant", reserve.note, now);
      runtime.sql.exec("UPDATE tenant_profile SET balance_usd = 25 WHERE id = 1");
    } else if (charge > 0) {
      adjustBalance(runtime.sql, -charge);
    }
    return true;
  });
  if (wroteLedgerRow && runtime.env.STRIPE_AUTO_TOP_UP === "on") await runtime.autoTopUp.maybeTopUp();
  return { settled: true, ...(isByok ? { infraCoveredUsd } : {}) };
}

// Stripe auto top-up

export function makeAutoTopUp(runtime: TenantState, canEnableCharges: (auth: AutoTopUpAuth) => boolean): AutoTopUp {
  return new AutoTopUp(runtime.env, runtime.ctx.storage, () => requireProfile(runtime),
    () => runtime.rpc.getMonthSpendUsd(), async (time) => {
      // An existing attempt already owns its job. Restore a lost lookup without pulling a retry forward.
      const due = runtime.alarmJobs.dueAt(AUTO_TOP_UP_JOB);
      if (due === undefined || time !== undefined && (time < due || runtime.runningJobs.has(AUTO_TOP_UP_JOB))) {
        await runtime.alarmJobs.push({
          id: AUTO_TOP_UP_JOB, fn: AUTO_TOP_UP_JOB, time: Math.min(time ?? runtime.now(), due ?? Infinity), retry: "retry",
        });
      }
    }, (input) => addCreditsSync(runtime, input), canEnableCharges);
}

export async function changeAutoTopUp(runtime: TenantState, auth: AutoTopUpAuth, action: AutoTopUpAction, body: unknown, requestUrl: string) {
  return runtime.autoTopUp.change(auth, action, body, requestUrl);
}

export async function disputeAutoTopUp(runtime: TenantState) {
  return runtime.autoTopUp.dispute();
}

export async function unlockAutoTopUp(runtime: TenantState, actor: string, reason: string, attemptId: string | undefined, revision: number) {
  if (runtime.env.STRIPE_AUTO_TOP_UP !== "on") return null;
  requireProfile(runtime);
  const cleared = runtime.transactionSync(() => {
    const { locked, clearedAttempt } = runtime.autoTopUp.unlock(revision, attemptId);
    const action = "auto_top_up_unlock";
    recordOpsAuditSync(runtime, [{ action, field: "locked", oldValue: locked, newValue: 0 },
      ...(clearedAttempt ? [{ action, field: "unknown_attempt", oldValue: clearedAttempt, newValue: null }] : [])], actor, reason);
    return clearedAttempt;
  });
  if (cleared) await runtime.alarmJobs.cancel(AUTO_TOP_UP_JOB);
  return runtime.autoTopUp.summary();
}

// Funding guard

function isOperatorTenant(runtime: TenantState, profile: TenantProfile, configuredFirstParty: boolean, operatorHint: boolean): boolean {
  if (operatorHint || profile.billingMode === "internal" || configuredFirstParty) return true;
  try {
    return abuseControls(runtime).identityKind() === "operator";
  } catch {
    return false;
  }
}

function fundingHeadroom(runtime: TenantState, profile: TenantProfile, operatorHint = false, now = runtime.now()): FundingHeadroom {
  const configuredFirstParty = isConfiguredFirstPartyTenant(runtime.env, profile.id);
  const today = new Date(now).toISOString().slice(0, 10);
  const weekAgo = new Date(now - 7 * 86_400_000).toISOString().slice(0, 10);
  const spend = runtime.sql.exec<{ today: number; week: number }>(
    `SELECT COALESCE(SUM(CASE WHEN day = ?1 THEN cost_usd END), 0) AS today,
            COALESCE(SUM(CASE WHEN day >= ?2 AND day < ?1 THEN cost_usd END), 0) AS week
     FROM usage_daily WHERE day >= ?2`, today, weekAgo,
  ).one();
  return computeFundingHeadroom({
    tenantId: profile.id,
    billingMode: profile.billingMode,
    configuredFirstParty,
    operator: isOperatorTenant(runtime, profile, configuredFirstParty, operatorHint),
    hardMonthlyCap: profile.hardMonthlyCap,
    balanceUsd: profile.balanceUsd,
    monthlyCapUsd: profile.monthlyCapUsd,
    monthSpendUsd: runtime.rpc.getMonthSpendUsd(now),
    todaySpendUsd: Number(spend.today),
    trailingDailyUsd: Number(spend.week) / 7,
    now,
  });
}

function readFundingProfile(runtime: TenantState) {
  return neverInitialized(runtime) ? null : readProfileOrNull(runtime);
}

/** Balance, cap and spend headroom at the trailing 7-day rate; null for a tenant that was never created. */
export async function getFundingHeadroom(runtime: TenantState, options: { operator?: boolean; now?: number } = {}): Promise<FundingHeadroom | null> {
  const profile = readFundingProfile(runtime);
  return profile && fundingHeadroom(runtime, profile, options.operator, options.now);
}

const FundingAlertRow = Schema.Struct({ last_at: Schema.Number });

/** True once per `key` per interval (or ever, for intervalMs Infinity): the alert dedupe. */
function claimFundingAlertSync(runtime: TenantState, key: string, now: number, intervalMs: number): boolean {
  const last = runtime.queryOne(FundingAlertRow, "SELECT last_at FROM funding_alerts WHERE key = ?1", key);
  if (last && now - Number(last.last_at) < intervalMs) return false;
  runtime.sql.exec(
    `INSERT INTO funding_alerts (key, last_at) VALUES (?1, ?2) ON CONFLICT(key) DO UPDATE SET last_at = excluded.last_at`, key, now,
  );
  // Keys carry their day or month; anything older than 40 days is dead.
  runtime.sql.exec(`DELETE FROM funding_alerts WHERE last_at < ?1`, now - 40 * 86_400_000);
  return true;
}

/**
 * The customer-attention alert's dedupe (`customer-health.ts`): true at most once per `intervalMs` for this tenant,
 * and never twice for the same `fingerprint` (the evidence: reasons and failure counts). Claims both when true.
 */
export async function claimCustomerAttentionAlert(runtime: TenantState, input: { fingerprint: string; now?: number; intervalMs: number }): Promise<boolean> {
  ensureSql(runtime);
  const now = input.now ?? runtime.now();
  const evidenceKey = `customer_attention_fp:${input.fingerprint.slice(0, 200)}`;
  const rows = runtime.sql.exec<{ key: string; last_at: number }>(
    `SELECT key, last_at FROM funding_alerts WHERE key IN ('customer_attention', ?1)`, evidenceKey,
  ).toArray();
  if (rows.some((row) => row.key === evidenceKey)) return false;
  const last = rows.find((row) => row.key === "customer_attention");
  if (last && now - Number(last.last_at) < input.intervalMs) return false;
  claimFundingAlertSync(runtime, "customer_attention", now, 0);
  claimFundingAlertSync(runtime, evidenceKey, now, Infinity);
  return true;
}

/** The monitor's check: warnings for an operator tenant, each sent once (per month or day, by its key). */
export async function checkFundingAlerts(runtime: TenantState, options: { operator?: boolean; now?: number } = {}): Promise<FundingHeadroom | null> {
  const profile = readFundingProfile(runtime);
  if (!profile) return null;
  const now = options.now ?? runtime.now();
  const headroom = fundingHeadroom(runtime, profile, options.operator, now);
  const due = fundingWarnings(headroom, now).filter((w) => claimFundingAlertSync(runtime, w.key, now, Infinity));
  if (due.length) {
    await sendOpsAlert(runtime.env, "ops.funding_warning", `funding_warning:${headroom.tenantId}:${due.map((w) => w.key).join(",")}`, {
      tenantId: headroom.tenantId, warnings: due.map(({ kind, detail }) => ({ kind, detail })), headroom,
    });
  }
  return headroom;
}

/**
 * One funding refusal (402 monthly_cap_exceeded or insufficient_credits): a `funding_blocked` analytics point
 * always, and for an operator tenant an `ops.funding_blocked` alert at most once an hour.
 */
export async function noteFundingBlocked(runtime: TenantState, input: { tenantId: string; code: string; message: string; model?: string; billing: "platform" | "byok"; surface: string }): Promise<{ alerted: boolean }> {
  recordCamelRunAnalytics(runtime.env, {
    event: "funding_blocked",
    tenantId: input.tenantId,
    agentId: `funding:${input.surface}`,
    model: input.model ?? "",
    errorCode: input.code,
    errorSummary: input.message,
    billingMode: input.billing,
  });
  console.warn(JSON.stringify({ event: "funding_blocked", tenantId: input.tenantId, code: input.code, model: input.model ?? null, billing: input.billing, surface: input.surface }));
  const profile = readFundingProfile(runtime);
  if (!profile) return { alerted: false };
  const now = runtime.now();
  const headroom = fundingHeadroom(runtime, profile, false, now);
  if (!headroom.operator || !claimFundingAlertSync(runtime, "blocked", now, BLOCK_ALERT_INTERVAL_MS)) return { alerted: false };
  await sendOpsAlert(runtime.env, "ops.funding_blocked", `funding_blocked:${input.tenantId}:${Math.floor(now / BLOCK_ALERT_INTERVAL_MS)}`, {
    tenantId: input.tenantId, code: input.code, message: input.message, model: input.model ?? null, billing: input.billing,
    surface: input.surface, headroom,
  });
  return { alerted: true };
}

// Costs settled after the response

/** Failed generation-cost lookups (about 4 minutes of backoff) before a pending cost is unresolved and its model paused. */
export const PENDING_COST_UNRESOLVED_ATTEMPTS = 7;

function ensurePendingCostTable(runtime: TenantState): void {
  runtime.exec(`CREATE TABLE IF NOT EXISTS pending_costs (
    ref_id TEXT PRIMARY KEY,
    model TEXT NOT NULL,
    generation_id TEXT,
    input_json TEXT NOT NULL,
    created_at INTEGER NOT NULL,
    next_attempt_at INTEGER NOT NULL,
    attempts INTEGER NOT NULL DEFAULT 0,
    unresolved_at INTEGER
  )`);
}

/**
 * Owe a charge whose amount is not known yet: OpenRouter's response for a 0-priced or variable-priced model carried
 * no usage.cost. The exact cost is read from OpenRouter's generation record (GET /api/v1/generation) by the alarm,
 * with backoff, and settled under `refId`. Never guessed: after PENDING_COST_UNRESOLVED_ATTEMPTS failed lookups
 * (or with no generation id at all) the row is marked unresolved, alerted, and the model is refused for this
 * tenant (assertModelCostResolved) until it settles. Idempotent on refId.
 */
export async function owePendingCost(runtime: TenantState, input: {
  refId: string;
  model: string;
  generationId: string | null;
  note?: string;
  agentId?: string;
  actor?: string;
}): Promise<{ queued: true }> {
  requireProfile(runtime);
  ensurePendingCostTable(runtime);
  const now = runtime.now();
  runtime.sql.exec(
    `INSERT OR IGNORE INTO pending_costs (ref_id, model, generation_id, input_json, created_at, next_attempt_at, attempts, unresolved_at)
     VALUES (?1, ?2, ?3, ?4, ?5, ?5, 0, ?6)`,
    input.refId,
    input.model,
    input.generationId,
    JSON.stringify({ note: input.note, agentId: input.agentId, actor: input.actor }),
    now,
    input.generationId ? null : now,
  );
  if (!input.generationId) alertUnresolvedCost(runtime, input.refId, input.model, "no generation id");
  await scheduleJob(runtime, TENANT_PENDING_COSTS_JOB, now + 1_000);
  return { queued: true };
}

const PendingReference = Schema.Struct({ ref_id: Schema.String });

/** Refuse a model while a charge for it could not be resolved (see owePendingCost). */
export async function assertModelCostResolved(runtime: TenantState, model: string): Promise<void> {
  ensurePendingCostTable(runtime);
  const row = runtime.queryOne(PendingReference,
    "SELECT ref_id FROM pending_costs WHERE model = ?1 AND unresolved_at IS NOT NULL LIMIT 1", model);
  if (row) {
    throw new ServiceUnavailableError({ code: "model_cost_unresolved", message: `Model '${model}' is paused for this account: the cost of an earlier call (${row.ref_id}) could not be read from the provider yet` });
  }
}

function alertUnresolvedCost(runtime: TenantState, refId: string, model: string, reason: string): void {
  const tenantId = readProfileOrNull(runtime)?.id ?? "";
  console.error(JSON.stringify({ event: "model_cost_unresolved", tenantId, refId, model, reason }));
  if (runtime.env.ANALYTICS) {
    try {
      recordCamelRunAnalytics(runtime.env, {
        event: "model_cost_unresolved", tenantId, agentId: "", model, errorCode: "model_cost_unresolved", errorSummary: `${refId}: ${reason}`,
      });
    } catch {}
  }
}

type PendingCostRow = {
  ref_id: string;
  model: string;
  generation_id: string | null;
  input_json: string;
};

function settlePendingCost(runtime: TenantState, row: PendingCostRow, costUsd: number, operatorNote?: string) {
  const extra = JSON.parse(row.input_json) as { note?: string; agentId?: string; actor?: string };
  return runtime.rpc.settleUsage({
    refId: row.ref_id, model: row.model, costUsd, inputTokens: 0, outputTokens: 0, vmMs: 0, responseCount: 0,
    note: operatorNote ?? extra.note ?? `OpenRouter generation ${row.generation_id}`,
    ...(extra.agentId ? { agentId: extra.agentId } : {}),
    ...(extra.actor ? { actor: extra.actor } : {}),
  });
}

/** Settles the pending costs that are due; returns when the next lookup is due, or null when none waits. */
export async function resolvePendingCosts(runtime: TenantState): Promise<number | null> {
  if (!readProfileOrNull(runtime)) return null;
  ensurePendingCostTable(runtime);
  const now = runtime.now();
  const due = runtime.sql.exec<PendingCostRow & { generation_id: string; attempts: number; unresolved_at: number | null }>(
    `SELECT ref_id, model, generation_id, input_json, attempts, unresolved_at FROM pending_costs
     WHERE generation_id IS NOT NULL AND next_attempt_at <= ?1 ORDER BY next_attempt_at LIMIT 20`, now,
  ).toArray();
  for (const row of due) {
    const apiKey = runtime.env.OPENROUTER_API_KEY;
    const cost = apiKey ? await fetchOpenRouterGenerationCost(apiKey, row.generation_id) : null;
    if (cost !== null) {
      await settlePendingCost(runtime, row, cost);
      runtime.sql.exec("DELETE FROM pending_costs WHERE ref_id = ?1", row.ref_id);
      if (row.unresolved_at !== null) console.warn(JSON.stringify({ event: "model_cost_resolved", refId: row.ref_id, model: row.model, costUsd: cost }));
      continue;
    }
    const attempts = row.attempts + 1;
    const next = now + Math.min(3_600_000, pendingCostRetryBaseMs(runtime) * 2 ** Math.min(attempts, 11));
    const unresolved = row.unresolved_at === null && attempts >= PENDING_COST_UNRESOLVED_ATTEMPTS;
    runtime.sql.exec(
      "UPDATE pending_costs SET attempts = ?1, next_attempt_at = ?2, unresolved_at = CASE WHEN ?3 = 1 THEN ?4 ELSE unresolved_at END WHERE ref_id = ?5",
      attempts, next, unresolved ? 1 : 0, now, row.ref_id,
    );
    if (unresolved) alertUnresolvedCost(runtime, row.ref_id, row.model, `generation ${row.generation_id} has no cost after ${attempts} lookups`);
  }
  const nextDue = runtime.sql
    .exec<{ at: number | null }>("SELECT MIN(next_attempt_at) AS at FROM pending_costs WHERE generation_id IS NOT NULL")
    .one().at;
  return nextDue === null ? null : Math.max(nextDue, now + 1_000);
}

/** 2 s, doubling. Tests (never production) may shorten it with PENDING_COST_RETRY_BASE_MS. */
function pendingCostRetryBaseMs(runtime: TenantState): number {
  const override = Number(runtime.env.PENDING_COST_RETRY_BASE_MS);
  return !isProductionRuntime(runtime.env) && Number.isFinite(override) && override > 0 ? override : 2_000;
}

/** The charges owed with an amount not settled yet, for operators (ops pending-costs). */
export async function listPendingCosts(runtime: TenantState): Promise<Array<{
  refId: string; model: string; generationId: string | null; createdAt: number; attempts: number; unresolvedAt: number | null;
}>> {
  requireProfile(runtime);
  ensurePendingCostTable(runtime);
  return runtime.sql.exec<{
    refId: string; model: string; generationId: string | null; createdAt: number; attempts: number; unresolvedAt: number | null;
  }>(`SELECT ref_id AS refId, model, generation_id AS generationId, created_at AS createdAt, attempts,
            unresolved_at AS unresolvedAt FROM pending_costs ORDER BY created_at`).toArray();
}

/**
 * An operator settles a pending charge at an amount they established (e.g. from OpenRouter's dashboard) or clears it
 * without charging. Either way the model is unpaused for the tenant, and the action is audited: a row in
 * pending_cost_audit (who, why, what) and a structured log line.
 */
export async function operatorResolvePendingCost(runtime: TenantState, input: {
  refId: string;
  action: "settle" | "clear";
  costUsd?: number;
  reason: string;
  operator: string;
}): Promise<{ refId: string; action: "settle" | "clear"; costUsd: number | null }> {
  const profile = requireProfile(runtime);
  ensurePendingCostTable(runtime);
  runtime.sql.exec(`CREATE TABLE IF NOT EXISTS pending_cost_audit (
    id INTEGER PRIMARY KEY AUTOINCREMENT, ref_id TEXT NOT NULL, model TEXT NOT NULL, action TEXT NOT NULL,
    cost_usd REAL, reason TEXT NOT NULL, operator TEXT NOT NULL, at INTEGER NOT NULL
  )`);
  const { refId, action, reason, operator } = input;
  const row = runtime.sql.exec<PendingCostRow>(
    "SELECT ref_id, model, generation_id, input_json FROM pending_costs WHERE ref_id = ?1", refId,
  ).toArray()[0];
  if (!row) throw new NotFoundError({ code: "pending_cost_not_found", message: `No pending charge '${refId}'` });
  let costUsd: number | null = null;
  if (action === "settle") {
    const amount = input.costUsd;
    if (amount === undefined || !Number.isFinite(amount) || amount < 0) {
      throw new BadRequestError({ code: "invalid_request", message: "`costUsd` (a non-negative amount) is required to settle" });
    }
    costUsd = amount;
    await settlePendingCost(runtime, row, costUsd, `Pending cost settled by ${operator}: ${reason}`);
  }
  const now = runtime.now();
  runtime.sql.exec("DELETE FROM pending_costs WHERE ref_id = ?1", refId);
  runtime.sql.exec(
    "INSERT INTO pending_cost_audit (ref_id, model, action, cost_usd, reason, operator, at) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7)",
    refId, row.model, action, costUsd, reason, operator, now,
  );
  console.warn(JSON.stringify({
    event: "pending_cost_operator_resolved", tenantId: profile.id, refId, model: row.model, action, costUsd, operator,
  }));
  return { refId, action, costUsd };
}
