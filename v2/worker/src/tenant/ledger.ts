import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import type { AutoTopUp } from "../auto-top-up.ts";
import { DoSqlite } from "../effect/do-sqlite.ts";
import type { TenantState } from "./runtime.ts";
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
import { reportFundingBlocked, isConfiguredFirstPartyTenant } from "../funding-guard.ts";
import { ApiError, type Env } from "../types.ts";
import { type TenantProfile, requireProfile, readProfileOrNull } from "./profile.ts";
import { activeApiKeySync } from "./keys.ts";
import { resolveAgentSync } from "./agents.ts";
import { recordOpsAuditSync } from "./ops.ts";
import { ensureSql } from "./schema.ts";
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

const loadStarterCredit = Effect.fn("TenantLedger.loadStarterCredit")(function*() {
  const db = yield* DoSqlite;
  const [row] = yield* db.queryDecoded(
    StarterCreditRow, "SELECT granted_usd, used_usd, allowed_model FROM starter_credit WHERE id = 1",
  );
  return row;
});

export function readStarterCredit(runtime: TenantState) {
  const row = runtime.runSync(loadStarterCredit());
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

// ---- 3. Billing, Credits, Concurrency Slots & Rate Limits ----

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
  usage: Array<{
    day: string;
    model: string;
    runsCount: number;
    inputTokens: number;
    outputTokens: number;
    cacheReadTokens: number;
    vmMs: number;
    agentMs: number;
    costUsd: number;
  }>;
} {
  const p = requireProfile(runtime);
  const now = runtime.now();
  runtime.sql.exec(`DELETE FROM active_leases WHERE expires_at <= ?1`, now);
  const busyRow = runtime.sql
    .exec<{ busy: number }>(`SELECT COUNT(DISTINCT agent_id) AS busy FROM active_leases WHERE expires_at > ?1`, now)
    .toArray()[0];
  const rows = runtime.sql
    .exec<{
      day: string;
      model: string;
      runs_count: number;
      input_tokens: number;
      output_tokens: number;
      cache_read_tokens: number;
      vm_ms: number;
      agent_ms: number;
      cost_usd: number;
    }>(`SELECT * FROM usage_daily WHERE day >= ?1 ORDER BY day DESC, model ASC`, new Date(now - 30 * 86_400_000).toISOString().slice(0, 10))
    .toArray();
  const monthSpendUsd = runtime.rpc.getMonthSpendUsd(now);
  return {
    ...(runtime.autoTopUp.tracksCharges() ? { autoTopUp: runtime.autoTopUp.summary(p.monthlyCapUsd, monthSpendUsd) } : {}),
    balanceUsd: p.balanceUsd,
    monthlyCapUsd: p.monthlyCapUsd,
    monthSpendUsd,
    ...starterModelSettings(runtime, p),
    tier: p.tier,
    rateLimitRpm: p.rateLimitRpm,
    busyAgents: {
      busy: Number(busyRow?.busy ?? 0),
      limit: p.concurrencyLimit > 0 ? p.concurrencyLimit : null,
    },
    usage: rows.map((u) => ({
      day: u.day,
      model: u.model,
      runsCount: u.runs_count,
      inputTokens: u.input_tokens,
      outputTokens: u.output_tokens,
      cacheReadTokens: Number(u.cache_read_tokens ?? 0),
      vmMs: u.vm_ms,
      agentMs: Number(u.agent_ms ?? 0),
      costUsd: u.cost_usd,
    })),
  };
}

/** For Workers from before getBillingPage (a rollout or a rollback); remove a release after V2-L18 ships. */
export async function getBillingSummary(runtime: TenantState) {
  const summary = billingSummarySync(runtime);
  const ledgerRows = runtime.sql
    .exec<{
      id: string;
      ref_id: string;
      amount_usd: number;
      kind: string;
      note: string | null;
      created_at: number;
    }>(`SELECT id, ref_id, amount_usd, kind, note, created_at FROM credit_ledger ORDER BY created_at DESC LIMIT 50`)
    .toArray();
  return {
    ...summary,
    recent: ledgerRows.map((l) => ({
      id: l.id,
      refId: l.ref_id,
      amountUsd: Number(l.amount_usd),
      kind: l.kind,
      note: l.note,
      createdAt: Number(l.created_at),
    })),
  };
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

export async function reverseStripeCredit(runtime: TenantState, input: { paymentIntent: string; refId: string; creditMicros: number; totalCents: number; amountCents: number; automatic?: boolean }): Promise<{ balanceUsd: number }> {
  requireProfile(runtime);
  const sql = runtime.sql;
  const paid = sql.exec<{ amount_usd: number }>(`SELECT amount_usd FROM credit_ledger WHERE ref_id = ?1 AND kind = 'topup'`, `stripe:${input.paymentIntent}`).toArray()[0];
  if (!paid) {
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
    sql.exec(`INSERT INTO credit_ledger (id, ref_id, amount_usd, kind, note, created_at) VALUES (?1, ?2, ?3, 'refund', ?4, ?5)`,
      randomId("led", 8), input.refId, -debitMicros / 1e6, `Stripe reversal of ${input.paymentIntent}`, runtime.now());
    sql.exec(`UPDATE tenant_profile SET balance_usd = balance_usd - ?1 WHERE id = 1`, debitMicros / 1e6);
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

export function addCreditsSync(runtime: TenantState, input: Parameters<typeof addCredits>[1]): void {
  const profile = requireProfile(runtime);
  const refId = input.refId.trim();
  if (input.autoTopUpCustomer !== undefined) runtime.autoTopUp.assertCreditCustomer(input.autoTopUpCustomer, refId);
  const kind = input.kind === "grant" ? "grant" : "topup";
  const reserve = platformCreditReserve(runtime.env, profile.id);
  if (reserve && refId.startsWith(reserve.prefix)) {
    throw new BadRequestError({ code: "invalid_credit_ref", message: "The credit reserve reference is reserved" });
  }
  const existing = runtime.sql
    .exec<{ id: string; amount_usd: number; kind: string }>(`SELECT id, amount_usd, kind FROM credit_ledger WHERE ref_id = ?1 LIMIT 1`, refId)
    .toArray();
  if (refId.startsWith("stripe:") && existing.length && (existing[0].amount_usd !== input.amountUsd || existing[0].kind !== kind)) {
    throw new ProviderError({ code: "stripe_credit_conflict", message: "Stripe payment differs from its receipt" });
  }
  if (existing.length === 0) {
    if (reserve && input.amountUsd < 0 && profile.balanceUsd + input.amountUsd <= 0) {
      throw new ConflictError({ code: reserve.code, message: "The reserve tenant must retain a positive balance" });
    }
    runtime.sql.exec(
      `INSERT INTO credit_ledger (id, ref_id, amount_usd, kind, note, created_at)
       VALUES (?1, ?2, ?3, ?4, ?5, ?6)`,
      randomId("led", 8),
      refId,
      input.amountUsd,
      kind,
      input.note ?? null,
      runtime.now(),
    );
    runtime.sql.exec(
      `UPDATE tenant_profile SET balance_usd = balance_usd + ?1 WHERE id = 1`,
      input.amountUsd,
    );
    if (input.audit) {
      recordOpsAuditSync(runtime, [{
        action: `credit_${kind}`, field: "balance_usd", oldValue: profile.balanceUsd, newValue: roundUsd(profile.balanceUsd + input.amountUsd),
      }], input.audit.actor, input.audit.reason ?? `${input.amountUsd > 0 ? "+" : ""}${input.amountUsd} USD (${refId})`);
    }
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
    const prior = sql.exec<{ amount_usd: number }>(`SELECT amount_usd FROM credit_ledger WHERE ref_id = ?1`, input.refId).toArray()[0];
    if (prior) return roundUsd(prior.amount_usd);
    const original = sql.exec<{ amount_usd: number; created_at: number }>(
      `SELECT amount_usd, created_at FROM credit_ledger WHERE ref_id = ?1 AND kind = 'usage'`, input.originalRefId,
    ).toArray()[0];
    if (!original) throw new ConflictError({ code: "usage_charge_not_found", message: `No usage charge ${input.originalRefId} to correct` });
    const corrected = sql.exec<{ total: number }>(
      `SELECT COALESCE(SUM(amount_usd), 0) AS total FROM credit_ledger WHERE kind = 'grant' AND ref_id GLOB ?1`,
      `${input.originalRefId.replace(/[*?[]/g, "[$&]")}:*`,
    ).one().total;
    const credit = roundUsd(Math.min(input.amountUsd, Math.max(0, -original.amount_usd - corrected)));
    if (credit <= 0) return 0;
    sql.exec(`INSERT INTO credit_ledger (id, ref_id, amount_usd, kind, note, created_at) VALUES (?1, ?2, ?3, 'grant', ?4, ?5)`,
      randomId("led", 8), input.refId, credit, input.note ?? null, runtime.now());
    sql.exec(`UPDATE tenant_profile SET balance_usd = balance_usd + ?1 WHERE id = 1`, credit);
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
    const find = (refId: string) =>
      sql.exec<{ amount_usd: number }>(`SELECT amount_usd FROM credit_ledger WHERE ref_id = ?1 LIMIT 1`, refId).toArray()[0];
    const insert = (refId: string, amountUsd: number, kind: "topup" | "grant", note: string) => {
      sql.exec(
        `INSERT INTO credit_ledger (id, ref_id, amount_usd, kind, note, created_at) VALUES (?1, ?2, ?3, ?4, ?5, ?6)`,
        randomId("led", 8), refId, amountUsd, kind, note, runtime.now(),
      );
      sql.exec(`UPDATE tenant_profile SET balance_usd = balance_usd + ?1 WHERE id = 1`, amountUsd);
    };
    const decision = (refId: string) =>
      sql.exec<{ v: string }>(`SELECT v FROM tenant_kv WHERE k = ?1`, `decision:${refId}`).toArray()[0]?.v ?? null;

    let paidUsd = Number(find(paidRef)?.amount_usd ?? 0);
    if (!find(paidRef) && money(input.paidUsd) > 0) {
      paidUsd = money(input.paidUsd);
      insert(paidRef, paidUsd, "topup", "Unused paid credit from your previous camelRun account");
    }

    const priorGrant = find(grantRef);
    let grantUsd = Number(priorGrant?.amount_usd ?? 0);
    let grantSkipped = (decision(grantRef) as "v2_starter_credit" | "cap_reached" | null) ?? null;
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

/** Apply a signed grant inside the caller's transaction. Idempotent on `refId`; returns false when already applied. */
export function applyInfraCreditGrantSync(runtime: TenantState, amountUsd: number, refId: string, note: string | null, now: number): boolean {
  const existing = runtime.sql
    .exec(`SELECT 1 FROM infra_credit_refs WHERE ref_id = ?1 LIMIT 1`, refId)
    .toArray();
  if (existing.length > 0) return false;
  runtime.sql.exec(
    `INSERT INTO infra_credit_refs (ref_id, kind, amount_usd, created_at) VALUES (?1, 'grant', ?2, ?3)`,
    refId,
    amountUsd,
    now,
  );
  runtime.sql.exec(
    `INSERT INTO infra_credit (id, granted_usd, used_usd, note, created_at, updated_at)
     VALUES (1, MAX(0, ?1), 0, ?2, ?3, ?3)
     ON CONFLICT(id) DO UPDATE SET
       granted_usd = MAX(0, infra_credit.granted_usd + ?1),
       note = COALESCE(?2, infra_credit.note),
       updated_at = ?3`,
    amountUsd,
    note,
    now,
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
  const done = runtime.sql
    .exec(`SELECT 1 FROM tenant_kv WHERE k = 'infra_credit_imported' LIMIT 1`)
    .toArray();
  if (done.length > 0) return;
  const legacy = await readLegacyInfraCredit(runtime.env, tenantId);
  const now = runtime.now();
  runtime.transactionSync(() => {
    const again = runtime.sql
      .exec(`SELECT 1 FROM tenant_kv WHERE k = 'infra_credit_imported' LIMIT 1`)
      .toArray();
    if (again.length > 0) return;
    if (legacy) {
      runtime.sql.exec(
        `INSERT INTO infra_credit (id, granted_usd, used_usd, note, created_at, updated_at)
         VALUES (1, ?1, ?2, ?3, ?4, ?5)
         ON CONFLICT(id) DO UPDATE SET
           granted_usd = infra_credit.granted_usd + ?1,
           used_usd = infra_credit.used_usd + ?2,
           note = COALESCE(infra_credit.note, ?3),
           updated_at = ?5`,
        legacy.grantedUsd,
        legacy.usedUsd,
        legacy.note ?? null,
        legacy.createdAt,
        now,
      );
      // The legacy record kept only the ids of applied grants/settlements; carry them so a late retry of an
      // already-applied ref is still a no-op.
      for (const ref of legacy.grantRefs ?? []) {
        runtime.sql.exec(
          `INSERT OR IGNORE INTO infra_credit_refs (ref_id, kind, amount_usd, created_at) VALUES (?1, 'grant', 0, ?2)`,
          ref,
          now,
        );
      }
      for (const ref of legacy.settledRefs ?? []) {
        runtime.sql.exec(
          `INSERT OR IGNORE INTO infra_credit_refs (ref_id, kind, amount_usd, created_at) VALUES (?1, 'usage', 0, ?2)`,
          ref,
          now,
        );
      }
    }
    runtime.sql.exec(
      `INSERT INTO tenant_kv (k, v) VALUES ('infra_credit_imported', ?1)`,
      String(now),
    );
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
    runtime.transactionSync(() => {
      recordDailyUsage(runtime.sql, day, input, responseCount, 0);
    });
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
    if (existing.length === 0) {
      const currentProfile = readProfileOrNull(runtime);
      if (!currentProfile) return;
      const currentBalance = currentProfile.balanceUsd;
      // MONEY: Record the infra-credit draw, the usage charge, and any internal reserve grant atomically.
      // A BYOK settlement's costUsd is infra (VM) cost: infra credit covers it first, then the remainder is
      // clamped to the balance so BYOK never drives platform balanceUsd negative.
      let platformDue = rawCharge;
      let starterCoveredUsd = 0;
      if (!isByok && rawCharge > 0 && isStarterCreditModel(input.model)) {
        const starter = readStarterCredit(runtime);
        if (starter) {
          starterCoveredUsd = roundUsd(Math.min(starter.remainingUsd, rawCharge));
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
        const alreadyDrawn = runtime.sql
          .exec(`SELECT 1 FROM infra_credit_refs WHERE ref_id = ?1 LIMIT 1`, input.refId)
          .toArray();
        if (alreadyDrawn.length === 0) {
          infraCoveredUsd = roundUsd(Math.min(infraCreditRemainingSync(runtime), rawCharge));
          if (infraCoveredUsd > 0) {
            runtime.sql.exec(
              `UPDATE infra_credit SET used_usd = used_usd + ?1, updated_at = ?2 WHERE id = 1`,
              infraCoveredUsd,
              now,
            );
          }
          runtime.sql.exec(
            `INSERT INTO infra_credit_refs (ref_id, kind, amount_usd, created_at) VALUES (?1, 'usage', ?2, ?3)`,
            input.refId,
            infraCoveredUsd,
            now,
          );
        }
        platformDue = roundUsd(Math.max(0, rawCharge - infraCoveredUsd));
      }
      const charge = isByok
        ? Math.min(Math.max(0, currentBalance), roundUsd(platformDue))
        : platformDue;
      const remaining = currentBalance - charge;
      runtime.sql.exec(
        `INSERT INTO credit_ledger (id, ref_id, amount_usd, kind, note, created_at)
         VALUES (?1, ?2, ?3, 'usage', ?4, ?5)`,
        randomId("led", 8),
        input.refId,
        -charge,
        input.note ?? null,
        now,
      );
      // BYOK meters the cash charge after infra credit and clamping. Platform usage includes starter-covered spend.
      recordDailyUsage(runtime.sql, day, input, responseCount, isByok ? charge : rawCharge);
      if (input.agentId && input.actor && input.actor.trim()) {
        runtime.sql.exec(
          `INSERT OR IGNORE INTO agent_actors_daily (day, agent_id, actor) VALUES (?1, ?2, ?3)`,
          day,
          input.agentId,
          input.actor.trim(),
        );
      }
      if (input.agentId) {
        runtime.sql.exec(
          `UPDATE agents_index SET updated_at = MAX(updated_at, ?1) WHERE id = ?2`,
          now,
          input.agentId,
        );
      }
      const reserve = platformCreditReserve(runtime.env, currentProfile.id);
      if (reserve && remaining < 15) {
        runtime.sql.exec(
          `INSERT INTO credit_ledger (id, ref_id, amount_usd, kind, note, created_at)
           VALUES (?1, ?2, ?3, 'grant', ?4, ?5)`,
          randomId("led", 8),
          reserve.prefix + input.refId,
          25 - remaining,
          reserve.note,
          now,
        );
        runtime.sql.exec(`UPDATE tenant_profile SET balance_usd = 25 WHERE id = 1`);
      } else if (charge > 0) {
        runtime.sql.exec(`UPDATE tenant_profile SET balance_usd = balance_usd - ?1 WHERE id = 1`, charge);
      }
      return true;
    }
  });
  if (wroteLedgerRow && runtime.env.STRIPE_AUTO_TOP_UP === "on") await runtime.autoTopUp.maybeTopUp();
  return { settled: true, ...(isByok ? { infraCoveredUsd } : {}) };
}
