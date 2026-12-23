// TenantDO credit ledger, billing, usage, auto top-up, infra credit, pending costs and funding alerts.
// Moved verbatim from the TenantDO class: each function takes the instance as `t` (see ./context.ts).
import type { Tenant } from "./context.ts";
import { AutoTopUp, AUTO_TOP_UP_JOB, type AutoTopUpAction, type AutoTopUpAuth } from "../auto-top-up.ts";
import { recordDailyUsage, readUsageDays, readUsageByAgent } from "../tenant-usage.ts";
import { randomId } from "../crypto.ts";
import { assertScope } from "../lib/scopes.ts";
import { readLegacyInfraCredit, type InfraCreditRecord } from "../ops-metadata.ts";
import { STARTER_CREDIT_MODEL, isInternalBilling, isStarterCreditModel } from "../starter-credit.ts";
import { retirementOf, storedModelId } from "../model-ids.ts";
import { recordCamelRunAnalytics } from "../analytics.ts";
import { recordCriticalSignal } from "../critical-signal.ts";
import { BLOCK_ALERT_INTERVAL_MS, computeFundingHeadroom, fundingWarnings, isConfiguredFirstPartyTenant, type FundingHeadroom } from "../funding-guard.ts";
import { buildErrorRecord } from "../observability/records.ts";
import { enqueueObsRecords } from "./obs-outbox.ts";
import { isProductionRuntime } from "../lib/runtime-env.ts";
import { ApiError, type CostSource } from "../types.ts";
import { TENANT_PENDING_COSTS_JOB, type TenantProfile, platformCreditReserve, roundUsd } from "./shared.ts";
import { abuseControls } from "./abuse.ts";
import { readProfileOrNull, requireProfile } from "./accounts.ts";
import { countQueuedRuns } from "./admission-queue.ts";
import { resolveAgentSync } from "./agents.ts";
import { activeApiKeySync } from "./keys.ts";
import { recordOpsAuditSync } from "./ops.ts";
import { ensureSql, neverInitialized, scheduleJob } from "./runtime.ts";
import { ensureVoiceTables } from "./voice.ts";

/** Failed generation-cost lookups (about 4 minutes of backoff) before a pending cost is unresolved and its model paused. */
export const PENDING_COST_UNRESOLVED_ATTEMPTS = 7;

/** Longest `lookbackDays` getOpsSnapshot accepts (730); daily aggregates past it are pruned. */
const OPS_DAILY_RETENTION_DAYS = 730;

const USAGE_AGENT_RETENTION_DAYS = 400;

export async function changeAutoTopUp(t: Tenant, auth: AutoTopUpAuth, action: AutoTopUpAction, body: unknown, requestUrl: string) {
  return t.autoTopUp.change(auth, action, body, requestUrl);
}

export async function disputeAutoTopUp(t: Tenant) { return t.autoTopUp.dispute(); }

export async function unlockAutoTopUp(t: Tenant, actor: string, reason: string, attemptId: string | undefined, revision: number) {
  if (t.env.STRIPE_AUTO_TOP_UP !== "on") return null;
  requireProfile(t);
  const cleared = t.ctx.storage.transactionSync(() => {
    const { locked, clearedAttempt } = t.autoTopUp.unlock(revision, attemptId);
    const action = "auto_top_up_unlock";
    recordOpsAuditSync(t, [{ action, field: "locked", oldValue: locked, newValue: 0 },
      ...(clearedAttempt ? [{ action, field: "unknown_attempt", oldValue: clearedAttempt, newValue: null }] : [])], actor, reason);
    return clearedAttempt;
  });
  if (cleared) await t.alarmJobs.cancel(AUTO_TOP_UP_JOB);
  return t.autoTopUp.summary();
}

/**
 * Drops `agent_actors_daily`, `agent_usage_daily`, and `usage_agent_daily` rows past the ops/usage retention windows.
 */
export function pruneUsageLedger(t: Tenant, now: number): void {
  const sql = t.ctx.storage.sql;
  const oldestDay = new Date(now - OPS_DAILY_RETENTION_DAYS * 86_400_000).toISOString().slice(0, 10);
  sql.exec(`DELETE FROM agent_actors_daily WHERE day < ?1`, oldestDay);
  sql.exec(`DELETE FROM agent_usage_daily WHERE day < ?1`, oldestDay);
  const oldestUsageDay = new Date(now - USAGE_AGENT_RETENTION_DAYS * 86_400_000).toISOString().slice(0, 10);
  sql.exec(`DELETE FROM usage_agent_daily WHERE day < ?1`, oldestUsageDay);
}

export function readStarterCredit(t: Tenant) {
  const row = t.ctx.storage.sql.exec<{ granted_usd: number; used_usd: number; allowed_model: string }>(
    "SELECT granted_usd, used_usd, allowed_model FROM starter_credit WHERE id = 1",
  ).toArray()[0];
  return row ? {
    grantedUsd: row.granted_usd, usedUsd: row.used_usd,
    remainingUsd: roundUsd(Math.max(0, row.granted_usd - row.used_usd)), allowedModel: retirementOf(row.allowed_model) ? STARTER_CREDIT_MODEL : row.allowed_model,
  } : null;
}

export function getMonthSpendUsd(t: Tenant, now = Date.now()): number {
  ensureSql(t);
  const firstDay = new Date(now).toISOString().slice(0, 7) + "-01";
  return roundUsd(t.ctx.storage.sql.exec<{ total: number }>(
    "SELECT COALESCE(SUM(cost_usd), 0) AS total FROM usage_daily WHERE day >= ?1", firstDay,
  ).one().total);
}

export function starterOnly(t: Tenant, profile: TenantProfile, starterCreditUsd: number) {
  return profile.balanceUsd <= 0 && starterCreditUsd > 0 && profile.billingMode !== "internal" && !platformCreditReserve(t.env, profile.id);
}

export function starterModelSettings(t: Tenant, profile: TenantProfile, workerDefault = t.env.DEFAULT_MODEL) {
  const starter = readStarterCredit(t);
  const starterCreditUsd = starter?.remainingUsd ?? 0;
  const starterCreditModel = starter?.allowedModel ?? STARTER_CREDIT_MODEL;
  const env = { DEFAULT_MODEL: workerDefault };
  const platformDefaultModel = storedModelId("camelrun/default", env);
  const accountDefaultModel = retirementOf(profile.defaultModel, env)?.replacement ?? profile.defaultModel;
  const defaultModel = accountDefaultModel
    ? storedModelId(accountDefaultModel, env)
    : starterOnly(t, profile, starterCreditUsd) ? starterCreditModel : platformDefaultModel;
  return { starterCreditUsd, starterCreditModel, defaultModel, accountDefaultModel, platformDefaultModel };
}

// ---- Costs settled after the response (P4): a cost_reported model's response without usage.cost ----

function ensurePendingCostTable(t: Tenant): void {
  t.ctx.storage.sql.exec(`CREATE TABLE IF NOT EXISTS pending_costs (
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
 * Owe a charge whose amount is not known yet: OpenRouter's response for a paid model carried
 * no usage.cost. Spend checks and the alarm read the generation record (GET /api/v1/generation)
 * with backoff and settle under `refId`. Never guessed: after PENDING_COST_UNRESOLVED_ATTEMPTS failed lookups
 * (or with no generation id at all) the row is marked unresolved, alerted, and the model is refused for this
 * tenant (assertModelCostResolved) until it settles. Idempotent on refId.
 */
export async function owePendingCost(t: Tenant, input: {
    refId: string;
    model: string;
    generationId: string | null;
    note?: string;
    agentId?: string;
    actor?: string;
  }): Promise<{ queued: true }> {
  requireProfile(t);
  ensurePendingCostTable(t);
  // The outbox may replay after the original row was settled and removed.
  if (t.ctx.storage.sql.exec("SELECT 1 FROM credit_ledger WHERE ref_id = ?1", input.refId).toArray().length) return { queued: true };
  const now = Date.now();
  t.ctx.storage.sql.exec(
    `INSERT OR IGNORE INTO pending_costs (ref_id, model, generation_id, input_json, created_at, next_attempt_at, attempts, unresolved_at)
       VALUES (?1, ?2, ?3, ?4, ?5, ?5, 0, ?6)`,
    input.refId,
    input.model,
    input.generationId,
    JSON.stringify({ note: input.note, agentId: input.agentId, actor: input.actor }),
    now,
    input.generationId ? null : now,
  );
  if (!input.generationId) alertUnresolvedCost(t, input.refId, input.model, "no generation id");
  await scheduleJob(t, TENANT_PENDING_COSTS_JOB, now + 1_000);
  return { queued: true };
}

/** Refuse a model while a charge for it could not be resolved (see owePendingCost). */
export async function assertModelCostResolved(t: Tenant, model: string): Promise<void> {
  ensurePendingCostTable(t);
  const row = t.ctx.storage.sql
    .exec<{ ref_id: string }>("SELECT ref_id FROM pending_costs WHERE model = ?1 AND unresolved_at IS NOT NULL LIMIT 1", model)
    .toArray()[0];
  if (row) {
    throw new ApiError(
      503,
      "model_cost_unresolved",
      `Model '${model}' is paused for this account: the cost of an earlier call (${row.ref_id}) could not be read from the provider yet`,
    );
  }
}

function alertUnresolvedCost(t: Tenant, refId: string, model: string, reason: string): void {
  const tenantId = readProfileOrNull(t)?.id ?? "";
  console.error(JSON.stringify({ event: "model_cost_unresolved", tenantId, refId, model, reason }));
  if (t.env.ANALYTICS) {
    try {
      recordCamelRunAnalytics(t.env, {
        event: "model_cost_unresolved", tenantId, agentId: "", model, errorCode: "model_cost_unresolved", errorSummary: `${refId}: ${reason}`,
      });
    } catch {}
  }
}

/** Settles the pending costs that are due; returns when the next lookup is due, or null when none waits. */
export async function resolvePendingCosts(t: Tenant, refs?: string[]): Promise<number | null> {
  if (!readProfileOrNull(t)) return null;
  ensurePendingCostTable(t);
  const now = Date.now();
  const due = t.ctx.storage.sql
    .exec<{ ref_id: string; model: string; generation_id: string | null; input_json: string; attempts: number; unresolved_at: number | null }>(
      `SELECT ref_id, model, generation_id, input_json, attempts, unresolved_at FROM pending_costs
       WHERE generation_id IS NOT NULL AND next_attempt_at <= ?1
       AND (?2 IS NULL OR ref_id IN (SELECT value FROM json_each(?2))) ORDER BY next_attempt_at LIMIT 20`,
      now, refs ? JSON.stringify(refs) : null,
    )
    .toArray();
  const apiKey = t.env.OPENROUTER_API_KEY;
  const costs = apiKey && due.length > 0
    ? await (async () => {
        const { fetchOpenRouterGenerationCost } = await import("../pi/openrouter-generation.ts");
        return Promise.all(due.map((row) => fetchOpenRouterGenerationCost(apiKey, row.generation_id!)));
      })()
    : due.map(() => null);
  for (let i = 0; i < due.length; i++) {
    const row = due[i]!;
    const cost = costs[i]!;
    if (cost !== null) {
      const extra = JSON.parse(row.input_json) as { note?: string; agentId?: string; actor?: string };
      await t.settleUsage({
        refId: row.ref_id,
        model: row.model,
        inputTokens: 0,
        outputTokens: 0,
        vmMs: 0,
        costUsd: cost,
        costSource: "openrouter",
        responseCount: 0,
        note: extra.note ?? `OpenRouter generation ${row.generation_id}`,
        ...(extra.agentId ? { agentId: extra.agentId } : {}),
        ...(extra.actor ? { actor: extra.actor } : {}),
      });
      t.ctx.storage.sql.exec("DELETE FROM pending_costs WHERE ref_id = ?1", row.ref_id);
      if (row.unresolved_at !== null) console.warn(JSON.stringify({ event: "model_cost_resolved", refId: row.ref_id, model: row.model, costUsd: cost }));
      continue;
    }
    const attempts = row.attempts + 1;
    const next = now + Math.min(3_600_000, pendingCostRetryBaseMs(t) * 2 ** Math.min(attempts, 11));
    const unresolved = row.unresolved_at === null && attempts >= PENDING_COST_UNRESOLVED_ATTEMPTS;
    t.ctx.storage.sql.exec(
      "UPDATE pending_costs SET attempts = ?1, next_attempt_at = ?2, unresolved_at = CASE WHEN ?3 = 1 THEN ?4 ELSE unresolved_at END WHERE ref_id = ?5",
      attempts, next, unresolved ? 1 : 0, now, row.ref_id,
    );
    if (unresolved) alertUnresolvedCost(t, row.ref_id, row.model, `generation ${row.generation_id} has no cost after ${attempts} lookups`);
  }
  const nextDue = t.ctx.storage.sql
    .exec<{ at: number | null }>("SELECT MIN(next_attempt_at) AS at FROM pending_costs WHERE generation_id IS NOT NULL")
    .one().at;
  return nextDue === null ? null : Math.max(nextDue, now + 1_000);
}

/** MONEY: V2-L34. A running agent can request the same idempotent settlement as the alarm.
 * Read the ledger too, since the alarm may already have settled a previous step. */
export async function runGenerationCosts(t: Tenant, refs: string[]): Promise<Record<string, number>> {
  await resolvePendingCosts(t, refs);
  const rows = t.ctx.storage.sql.exec<{ ref_id: string; cost: number }>(
    `SELECT ref_id, -amount_usd AS cost FROM credit_ledger
     WHERE kind = 'usage' AND ref_id IN (SELECT value FROM json_each(?1))`, JSON.stringify(refs),
  );
  return Object.fromEntries(rows.toArray().map((row) => [row.ref_id, row.cost]));
}

/** 2 s, doubling. Tests (never production) may shorten it with PENDING_COST_RETRY_BASE_MS. */
function pendingCostRetryBaseMs(t: Tenant): number {
  const override = Number(t.env.PENDING_COST_RETRY_BASE_MS);
  return !isProductionRuntime(t.env) && Number.isFinite(override) && override > 0 ? override : 2_000;
}

/** The charges owed with an amount not settled yet, for operators (ops pending-costs). */
export async function listPendingCosts(t: Tenant): Promise<Array<{
    refId: string; model: string; generationId: string | null; createdAt: number; attempts: number; unresolvedAt: number | null;
  }>> {
  requireProfile(t);
  ensurePendingCostTable(t);
  return t.ctx.storage.sql
    .exec<{ ref_id: string; model: string; generation_id: string | null; created_at: number; attempts: number; unresolved_at: number | null }>(
      "SELECT ref_id, model, generation_id, created_at, attempts, unresolved_at FROM pending_costs ORDER BY created_at",
    )
    .toArray()
    .map((r) => ({ refId: r.ref_id, model: r.model, generationId: r.generation_id, createdAt: r.created_at, attempts: r.attempts, unresolvedAt: r.unresolved_at }));
}

/**
 * An operator settles a pending charge at an amount they established (e.g. from OpenRouter's dashboard) or clears it
 * without charging. Either way the model is unpaused for the tenant, and the action is audited: a row in
 * pending_cost_audit (who, why, what) and a structured log line.
 */
export async function operatorResolvePendingCost(t: Tenant, input: {
    refId: string;
    action: "settle" | "clear";
    costUsd?: number;
    reason: string;
    operator: string;
  }): Promise<{ refId: string; action: "settle" | "clear"; costUsd: number | null }> {
  const profile = requireProfile(t);
  ensurePendingCostTable(t);
  t.ctx.storage.sql.exec(`CREATE TABLE IF NOT EXISTS pending_cost_audit (
      id INTEGER PRIMARY KEY AUTOINCREMENT, ref_id TEXT NOT NULL, model TEXT NOT NULL, action TEXT NOT NULL,
      cost_usd REAL, reason TEXT NOT NULL, operator TEXT NOT NULL, at INTEGER NOT NULL
    )`);
  const row = t.ctx.storage.sql
    .exec<{ model: string; generation_id: string | null; input_json: string }>(
      "SELECT model, generation_id, input_json FROM pending_costs WHERE ref_id = ?1",
      input.refId,
    )
    .toArray()[0];
  if (!row) throw new ApiError(404, "pending_cost_not_found", `No pending charge '${input.refId}'`);
  if (input.action === "settle") {
    if (input.costUsd === undefined || !Number.isFinite(input.costUsd) || input.costUsd < 0) {
      throw new ApiError(400, "invalid_request", "`costUsd` (a non-negative amount) is required to settle");
    }
    const extra = JSON.parse(row.input_json) as { agentId?: string; actor?: string };
    await t.settleUsage({
      refId: input.refId,
      model: row.model,
      inputTokens: 0,
      outputTokens: 0,
      vmMs: 0,
      costUsd: input.costUsd,
      responseCount: 0,
      note: `Pending cost settled by ${input.operator}: ${input.reason}`,
      ...(extra.agentId ? { agentId: extra.agentId } : {}),
      ...(extra.actor ? { actor: extra.actor } : {}),
    });
  }
  const now = Date.now();
  t.ctx.storage.transactionSync(() => {
    t.ctx.storage.sql.exec("DELETE FROM pending_costs WHERE ref_id = ?1", input.refId);
    t.ctx.storage.sql.exec(
      "INSERT INTO pending_cost_audit (ref_id, model, action, cost_usd, reason, operator, at) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7)",
      input.refId, row.model, input.action, input.action === "settle" ? input.costUsd! : null, input.reason, input.operator, now,
    );
  });
  console.warn(JSON.stringify({
    event: "pending_cost_operator_resolved", tenantId: profile.id, refId: input.refId, model: row.model,
    action: input.action, costUsd: input.action === "settle" ? input.costUsd : null, operator: input.operator,
  }));
  return { refId: input.refId, action: input.action, costUsd: input.action === "settle" ? input.costUsd! : null };
}

// ---- 3. Billing, Credits, Concurrency Slots & Rate Limits ----

function billingSummarySync(t: Tenant): {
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
    busyAgents: { busy: number; limit: number | null; queued: number };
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
  const p = requireProfile(t);
  const now = Date.now();
  t.ctx.storage.sql.exec(`DELETE FROM active_leases WHERE expires_at <= ?1`, now);
  const busyRow = t.ctx.storage.sql
    .exec<{ busy: number }>(`SELECT COUNT(DISTINCT agent_id) AS busy FROM active_leases WHERE expires_at > ?1`, now)
    .toArray()[0];
  const rows = t.ctx.storage.sql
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
  const monthSpendUsd = t.getMonthSpendUsd(now);
  return {
    ...(t.autoTopUp.tracksCharges() ? { autoTopUp: t.autoTopUp.summary(p.monthlyCapUsd, monthSpendUsd) } : {}),
    balanceUsd: p.balanceUsd,
    monthlyCapUsd: p.monthlyCapUsd,
    monthSpendUsd,
    ...starterModelSettings(t, p),
    tier: p.tier,
    rateLimitRpm: p.rateLimitRpm,
    busyAgents: {
      busy: Number(busyRow?.busy ?? 0),
      limit: p.concurrencyLimit > 0 ? p.concurrencyLimit : null,
      queued: countQueuedRuns(t, now),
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

export async function getBillingPage(t: Tenant, input: { limit: number; cursor?: string }) {
  const { decodeBillingCursor, readBillingActivity, validateBillingLimit } = await import("../billing-activity.ts");
  const limit = validateBillingLimit(input.limit);
  const before = decodeBillingCursor(input.cursor);
  return {
    ...billingSummarySync(t),
    ...readBillingActivity(t.ctx.storage.sql, { limit, before }, () => ensureVoiceTables(t)),
  };
}

function selfServeCap(t: Tenant, profile: TenantProfile) {
  return !isInternalBilling(profile, isConfiguredFirstPartyTenant(t.env, profile.id));
}

export async function getBillingControls(t: Tenant) {
  const { monthlyCapControl } = await import("../billing-controls.ts");
  return { monthlyCapControl: monthlyCapControl(selfServeCap(t, requireProfile(t))) };
}

// V2-L24. The key, spend and audit are checked or written before the first await.
export async function applyBillingPatch(t: Tenant, body: unknown, keyId: string) {
  const { billingError, billingPatch, capConfirmation, monthlyCapControl } = await import("../billing-controls.ts");
  const profile = readProfileOrNull(t);
  const key = profile && activeApiKeySync(t, "id", keyId);
  if (!profile || !key) throw new ApiError(401, "unauthorized", "Invalid API key");
  assertScope({ kind: "tenant", tenantId: profile.id, scopes: key.scopes }, "billing:write");
  if (!selfServeCap(t, profile)) throw billingError("cap_managed_by_camelrun");
  const { monthlyCapUsd, confirm } = billingPatch(body);
  const previous = profile.monthlyCapUsd;
  return t.ctx.storage.transactionSync(() => {
    if (monthlyCapUsd !== previous) {
      const now = Date.now();
      if (!confirm) {
        const preview = capConfirmation(previous, monthlyCapUsd, t.getMonthSpendUsd(now), now);
        if (preview) return preview;
      }

      t.ctx.storage.sql.exec("UPDATE tenant_profile SET monthly_cap_usd=?, limits_updated_at=? WHERE id=1", monthlyCapUsd, now);
      recordOpsAuditSync(t, [{ action: "self_serve", field: "monthly_cap_usd", oldValue: previous, newValue: monthlyCapUsd }],
        key.accountId ? `account:${key.accountId}` : `api_key:${key.prefix}`, null);
    }
    return { monthlyCapUsd, monthlyCapControl: monthlyCapControl(true) };
  });
}

export async function getUsageDays(t: Tenant, days = 30) {
  requireProfile(t);
  return readUsageDays(t.ctx.storage.sql, days);
}

export async function getUsageByAgent(t: Tenant, days: number, limit: number) {
  requireProfile(t);
  return readUsageByAgent(t.ctx.storage.sql, days, limit);
}

export async function getAgentUsageDays(t: Tenant, idOrKey: string, days: number) {
  const profile = requireProfile(t);
  const agentId = resolveAgentSync(t, profile, idOrKey)?.id ?? (idOrKey.startsWith("agt_") ? idOrKey : null);
  if (!agentId) throw new ApiError(404, "agent_not_found", `Agent '${idOrKey}' not found`);
  return readUsageDays(t.ctx.storage.sql, days, agentId);
}

export async function prepareStripeCheckout(t: Tenant, input: { requestId: string; live: boolean; creditMicros: number; billingUrl: string }): Promise<{ orderId: string; billingUrl: string }> {
  requireProfile(t);
  return t.ctx.storage.transactionSync(() => {
    const sql = t.ctx.storage.sql;
    sql.exec(`INSERT OR IGNORE INTO stripe_checkout_orders (request_id, live, order_id, credit_micros, billing_url, created_at)
        VALUES (?1, ?2, ?3, ?4, ?5, ?6)`, input.requestId, Number(input.live), crypto.randomUUID(), input.creditMicros, input.billingUrl, Date.now());
    const row = sql.exec<{ order_id: string; credit_micros: number; billing_url: string; created_at: number }>(
      `SELECT order_id, credit_micros, billing_url, created_at FROM stripe_checkout_orders WHERE request_id = ?1 AND live = ?2`, input.requestId, Number(input.live),
    ).one();
    if (row.credit_micros !== input.creditMicros) throw new ApiError(409, "checkout_conflict", "requestId was already used for another credit amount");
    // Stripe can forget idempotency keys after 24h. An ambiguous old create must never be repeated.
    if (Date.now() - row.created_at >= 23 * 60 * 60_000) throw new ApiError(409, "checkout_expired", "Refresh your balance and start a new purchase");
    return { orderId: row.order_id, billingUrl: row.billing_url };
  });
}

export async function reverseStripeCredit(t: Tenant, input: { paymentIntent: string; refId: string; creditMicros: number; totalCents: number; amountCents: number; automatic?: boolean }): Promise<{ balanceUsd: number }> {
  requireProfile(t);
  const sql = t.ctx.storage.sql;
  const paid = sql.exec<{ amount_usd: number }>(`SELECT amount_usd FROM credit_ledger WHERE ref_id = ?1 AND kind = 'topup'`, `stripe:${input.paymentIntent}`).toArray()[0];
  if (!paid) {
    if (input.automatic) t.autoTopUp.turnOff("refunded");
    throw new ApiError(503, "stripe_payment_pending", "The original Stripe credit has not arrived; retry");
  }
  // MONEY: receipt, cumulative proportional debit and balance commit together. Out-of-order refunds retry.
  t.ctx.storage.transactionSync(() => {
    if (Math.round(paid.amount_usd * 1e6) !== input.creditMicros) throw new ApiError(502, "stripe_credit_conflict", "The original Stripe credit amount differs");
    const existing = sql.exec<{ payment_intent: string; amount_cents: number }>(`SELECT payment_intent, amount_cents FROM stripe_credit_reversals WHERE ref_id = ?1`, input.refId).toArray()[0];
    if (existing) {
      if (existing.payment_intent !== input.paymentIntent || existing.amount_cents !== input.amountCents) throw new ApiError(502, "stripe_credit_conflict", "Stripe reversal differs from its receipt");
      return;
    }
    const before = sql.exec<{ cents: number }>(`SELECT COALESCE(SUM(amount_cents), 0) AS cents FROM stripe_credit_reversals WHERE payment_intent = ?1`, input.paymentIntent).one().cents;
    const proportional = (cents: number) => Number((BigInt(input.creditMicros) * BigInt(Math.min(cents, input.totalCents)) + BigInt(Math.floor(input.totalCents / 2))) / BigInt(input.totalCents));
    const debitMicros = proportional(before + input.amountCents) - proportional(before);
    sql.exec(`INSERT INTO stripe_credit_reversals (ref_id, payment_intent, amount_cents) VALUES (?1, ?2, ?3)`, input.refId, input.paymentIntent, input.amountCents);
    // A lost dispute overlapping a refund cannot remove more than the originally purchased credit.
    sql.exec(`INSERT INTO credit_ledger (id, ref_id, amount_usd, kind, note, created_at) VALUES (?1, ?2, ?3, 'refund', ?4, ?5)`,
      randomId("led", 8), input.refId, -debitMicros / 1e6, `Stripe reversal of ${input.paymentIntent}`, Date.now());
    sql.exec(`UPDATE tenant_profile SET balance_usd = balance_usd - ?1 WHERE id = 1`, debitMicros / 1e6);
    if (input.automatic) t.autoTopUp.turnOff("refunded");
  });
  return { balanceUsd: requireProfile(t).balanceUsd };
}

export interface AddCreditsInput {
  amountUsd: number;
  refId: string;
  autoTopUpCustomer?: string | null;
  /**
   * A Checkout purchase: this account must hold the order (`stripe_checkout_orders`, written when it started the
   * Checkout) for the same credit and mode, so a Stripe payment whose metadata names this tenant is credited here only
   * if this tenant actually started it (security review R3).
   */
  stripeOrder?: { orderId: string; creditMicros: number; live: boolean };
  note?: string;
  kind?: "topup" | "grant";
  /** An operator's adjustment: recorded in ops_audit with the balance before and after. */
  audit?: { actor: string; reason?: string | null };
}

export async function addCredits(t: Tenant, input: AddCreditsInput): Promise<{ balanceUsd: number }> {
  t.ctx.storage.transactionSync(() => addCreditsSync(t, input));
  return { balanceUsd: requireProfile(t).balanceUsd };
}

export function addCreditsSync(t: Tenant, input: AddCreditsInput) {
  const profile = requireProfile(t);
  const refId = input.refId.trim();
  if (input.autoTopUpCustomer !== undefined) t.autoTopUp.assertCreditCustomer(input.autoTopUpCustomer, refId);
  if (input.stripeOrder) {
    const order = t.ctx.storage.sql.exec<{ credit_micros: number; live: number }>(
      `SELECT credit_micros, live FROM stripe_checkout_orders WHERE order_id = ?1`, input.stripeOrder.orderId).toArray()[0];
    if (!order || order.credit_micros !== input.stripeOrder.creditMicros || order.live !== Number(input.stripeOrder.live)) {
      throw new ApiError(502, "stripe_credit_conflict", "This account did not start that Stripe purchase");
    }
  }
  const kind = input.kind === "grant" ? "grant" : "topup";
  const reserve = platformCreditReserve(t.env, profile.id);
  if (reserve && refId.startsWith(reserve.prefix)) {
    throw new ApiError(400, "invalid_credit_ref", "The credit reserve reference is reserved");
  }
  const existing = t.ctx.storage.sql
    .exec<{ id: string; amount_usd: number; kind: string }>(`SELECT id, amount_usd, kind FROM credit_ledger WHERE ref_id = ?1 LIMIT 1`, refId)
    .toArray();
  if (refId.startsWith("stripe:") && existing.length && (existing[0].amount_usd !== input.amountUsd || existing[0].kind !== kind)) {
    throw new ApiError(502, "stripe_credit_conflict", "Stripe payment differs from its receipt");
  }
  if (existing.length === 0) {
    if (reserve && input.amountUsd < 0 && profile.balanceUsd + input.amountUsd <= 0) {
      throw new ApiError(409, reserve.code, "The reserve tenant must retain a positive balance");
    }
    t.ctx.storage.sql.exec(
      `INSERT INTO credit_ledger (id, ref_id, amount_usd, kind, note, created_at)
         VALUES (?1, ?2, ?3, ?4, ?5, ?6)`,
      randomId("led", 8),
      refId,
      input.amountUsd,
      kind,
      input.note ?? null,
      Date.now(),
    );
    t.ctx.storage.sql.exec(
      `UPDATE tenant_profile SET balance_usd = balance_usd + ?1 WHERE id = 1`,
      input.amountUsd,
    );
    if (input.audit) {
      recordOpsAuditSync(t, [{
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
export async function correctUsageCharge(t: Tenant, input: {
    originalRefId: string;
    refId: string;
    amountUsd: number;
    model: string;
    agentId?: string;
    note?: string;
  }): Promise<{ creditedUsd: number; balanceUsd: number }> {
  requireProfile(t);
  if (!Number.isFinite(input.amountUsd) || input.amountUsd < 0) {
    throw new ApiError(400, "invalid_amount", "A usage correction must be a non-negative amount");
  }
  if (!input.refId.startsWith(`${input.originalRefId}:`)) {
    throw new ApiError(400, "invalid_credit_ref", "A usage correction's refId extends the original charge's refId");
  }
  const creditedUsd = t.ctx.storage.transactionSync(() => {
    const sql = t.ctx.storage.sql;
    const prior = sql.exec<{ amount_usd: number }>(`SELECT amount_usd FROM credit_ledger WHERE ref_id = ?1`, input.refId).toArray()[0];
    if (prior) return roundUsd(prior.amount_usd);
    const original = sql.exec<{ amount_usd: number; created_at: number }>(
      `SELECT amount_usd, created_at FROM credit_ledger WHERE ref_id = ?1 AND kind = 'usage'`, input.originalRefId,
    ).toArray()[0];
    if (!original) throw new ApiError(409, "usage_charge_not_found", `No usage charge ${input.originalRefId} to correct`);
    const corrected = sql.exec<{ total: number }>(
      `SELECT COALESCE(SUM(amount_usd), 0) AS total FROM credit_ledger WHERE kind = 'grant' AND ref_id GLOB ?1`,
      `${input.originalRefId.replace(/[*?[]/g, "[$&]")}:*`,
    ).one().total;
    const credit = roundUsd(Math.min(input.amountUsd, Math.max(0, -original.amount_usd - corrected)));
    if (credit <= 0) return 0;
    sql.exec(`INSERT INTO credit_ledger (id, ref_id, amount_usd, kind, note, created_at) VALUES (?1, ?2, ?3, 'grant', ?4, ?5)`,
      randomId("led", 8), input.refId, credit, input.note ?? null, Date.now());
    sql.exec(`UPDATE tenant_profile SET balance_usd = balance_usd + ?1 WHERE id = 1`, credit);
    const day = new Date(original.created_at).toISOString().slice(0, 10);
    sql.exec(`UPDATE usage_daily SET cost_usd = MAX(0, cost_usd - ?1) WHERE day = ?2 AND model = ?3`, credit, day, input.model);
    if (input.agentId) {
      sql.exec(`UPDATE usage_agent_daily SET cost_usd = MAX(0, cost_usd - ?1) WHERE day = ?2 AND agent_id = ?3 AND model = ?4`,
        credit, day, input.agentId, input.model);
    }
    return credit;
  });
  return { creditedUsd, balanceUsd: requireProfile(t).balanceUsd };
}

/**
 * v1 migration credit, once per v1 tenant (refIds `v1-migrate:<v1>:paid` and `:grant`), in one transaction so
 * concurrent claims into this tenant cannot exceed the cap. Unused paid credit moves in full. The unused free grant
 * moves only when this tenant never received a v2 starter grant (cash or Luna), and all v1 grants into this
 * tenant together stay within `grantCapUsd`. A retry returns what the first call recorded.
 */
export async function applyV1MigrationCredits(t: Tenant, input: { v1Tenant: string; paidUsd: number; grantUsd: number; grantCapUsd: number }): Promise<{
    paidUsd: number;
    grantUsd: number;
    grantSkipped: "v2_starter_credit" | "cap_reached" | null;
    balanceUsd: number;
  }> {
  requireProfile(t);
  const paidRef = `v1-migrate:${input.v1Tenant}:paid`;
  const grantRef = `v1-migrate:${input.v1Tenant}:grant`;
  const money = (value: number) => (Number.isFinite(value) && value > 0 ? Math.floor(value * 1_000_000) / 1_000_000 : 0);
  const result = t.ctx.storage.transactionSync(() => {
    const sql = t.ctx.storage.sql;
    const find = (refId: string) =>
      sql.exec<{ amount_usd: number }>(`SELECT amount_usd FROM credit_ledger WHERE ref_id = ?1 LIMIT 1`, refId).toArray()[0];
    const insert = (refId: string, amountUsd: number, kind: "topup" | "grant", note: string) => {
      sql.exec(
        `INSERT INTO credit_ledger (id, ref_id, amount_usd, kind, note, created_at) VALUES (?1, ?2, ?3, ?4, ?5, ?6)`,
        randomId("led", 8), refId, amountUsd, kind, note, Date.now(),
      );
      sql.exec(`UPDATE tenant_profile SET balance_usd = balance_usd + ?1 WHERE id = 1`, amountUsd);
    };
    const decision = (refId: string) =>
      sql.exec<{ v: string }>(`SELECT v FROM tenant_kv WHERE k = ?1`, `decision:${refId}`).toArray()[0]?.v ?? null;

    const priorPaid = find(paidRef);
    let paidUsd = Number(priorPaid?.amount_usd ?? 0);
    if (!priorPaid && money(input.paidUsd) > 0) {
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
  return { ...result, balanceUsd: requireProfile(t).balanceUsd };
}

// ---- Infra credit (BYOK VM time) ----
//
// MONEY: infra credit lives here, in the tenant's own SQLite, so a BYOK settlement consumes it in the SAME
// transaction that writes the ledger row. It used to be an R2 JSON read-modify-write with no etag, where parallel
// runs lost decrements and a transient read error turned covered cost into a platform charge.

function readInfraCreditSync(t: Tenant, tenantId?: string): InfraCreditRecord | null {
  const row = t.ctx.storage.sql
    .exec<{ granted_usd: number; used_usd: number; note: string | null; created_at: number; updated_at: number }>(
      `SELECT granted_usd, used_usd, note, created_at, updated_at FROM infra_credit WHERE id = 1`,
    )
    .toArray()[0];
  if (!row) return null;
  const resolvedTenantId = tenantId ?? readProfileOrNull(t)?.id ?? (t.ctx.id.name ?? "");
  const grantedUsd = roundUsd(Number(row.granted_usd));
  const usedUsd = roundUsd(Number(row.used_usd));
  return {
    tenantId: resolvedTenantId,
    grantedUsd,
    usedUsd,
    remainingUsd: roundUsd(Math.max(0, grantedUsd - usedUsd)),
    note: row.note,
    createdAt: Number(row.created_at),
    updatedAt: Number(row.updated_at),
  };
}

export function infraCreditRemainingSync(t: Tenant): number {
  const row = t.ctx.storage.sql
    .exec<{ remaining: number | null }>(`SELECT granted_usd - used_usd AS remaining FROM infra_credit WHERE id = 1`)
    .toArray()[0];
  return roundUsd(Math.max(0, Number(row?.remaining ?? 0)));
}

/** Apply a signed grant inside the caller's transaction. Idempotent on `refId`; returns false when already applied. */
export function applyInfraCreditGrantSync(t: Tenant, amountUsd: number, refId: string, note: string | null, now: number): boolean {
  const existing = t.ctx.storage.sql
    .exec(`SELECT 1 FROM infra_credit_refs WHERE ref_id = ?1 LIMIT 1`, refId)
    .toArray();
  if (existing.length > 0) return false;
  t.ctx.storage.sql.exec(
    `INSERT INTO infra_credit_refs (ref_id, kind, amount_usd, created_at) VALUES (?1, 'grant', ?2, ?3)`,
    refId,
    amountUsd,
    now,
  );
  t.ctx.storage.sql.exec(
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
export async function ensureInfraCreditImported(t: Tenant, tenantId: string): Promise<void> {
  ensureSql(t);
  const done = t.ctx.storage.sql
    .exec(`SELECT 1 FROM tenant_kv WHERE k = 'infra_credit_imported' LIMIT 1`)
    .toArray();
  if (done.length > 0) return;
  const legacy = await readLegacyInfraCredit(t.env, tenantId);
  const now = Date.now();
  t.ctx.storage.transactionSync(() => {
    const again = t.ctx.storage.sql
      .exec(`SELECT 1 FROM tenant_kv WHERE k = 'infra_credit_imported' LIMIT 1`)
      .toArray();
    if (again.length > 0) return;
    if (legacy) {
      t.ctx.storage.sql.exec(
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
        t.ctx.storage.sql.exec(
          `INSERT OR IGNORE INTO infra_credit_refs (ref_id, kind, amount_usd, created_at) VALUES (?1, 'grant', 0, ?2)`,
          ref,
          now,
        );
      }
      for (const ref of legacy.settledRefs ?? []) {
        t.ctx.storage.sql.exec(
          `INSERT OR IGNORE INTO infra_credit_refs (ref_id, kind, amount_usd, created_at) VALUES (?1, 'usage', 0, ?2)`,
          ref,
          now,
        );
      }
    }
    t.ctx.storage.sql.exec(
      `INSERT INTO tenant_kv (k, v) VALUES ('infra_credit_imported', ?1)`,
      String(now),
    );
  });
}

export async function getInfraCredit(t: Tenant): Promise<InfraCreditRecord | null> {
  const profile = readProfileOrNull(t);
  if (!profile) return null;
  await ensureInfraCreditImported(t, profile.id);
  return readInfraCreditSync(t, profile.id);
}

export async function grantInfraCredit(t: Tenant, input: {
    amountUsd: number;
    refId: string;
    note?: string | null;
    audit?: { actor: string; reason?: string | null };
  }): Promise<InfraCreditRecord> {
  const profile = requireProfile(t);
  const amountUsd = roundUsd(Number(input.amountUsd));
  if (!Number.isFinite(amountUsd) || amountUsd === 0) {
    throw new ApiError(400, "invalid_request", "`amountUsd` must be a non-zero number");
  }
  const refId = input.refId.trim();
  if (!refId) {
    throw new ApiError(400, "invalid_request", "`refId` is required");
  }
  await ensureInfraCreditImported(t, profile.id);
  const now = Date.now();
  return t.ctx.storage.transactionSync(() => {
    const before = infraCreditRemainingSync(t);
    applyInfraCreditGrantSync(t, amountUsd, refId, input.note ?? null, now);
    const afterRecord = readInfraCreditSync(t, profile.id)!;
    if (input.audit && afterRecord.remainingUsd !== before) {
      recordOpsAuditSync(t, [{ action: "infra_credit_grant", field: "infra_credit_usd", oldValue: before, newValue: afterRecord.remainingUsd }],
        input.audit.actor, input.audit.reason ?? `${amountUsd} USD (${refId})`, now);
    }
    return afterRecord;
  });
}

export async function settleUsage(t: Tenant, input: {
    refId: string;
    model: string;
    inputTokens: number;
    outputTokens: number;
    cacheReadTokens?: number;
    vmMs: number;
    /** Wall-clock ms a run spent in `running` status; already priced into `costUsd` (and for BYOK, into the infra charge). */
    agentMs?: number;
    /**
     * Platform-paid amount. For a BYOK settlement this is the infra (agent time, VM) cost: infra credit covers it
     * first, then starter credit, and only the uncovered remainder is charged to the balance (never below zero).
     */
    costUsd: number;
    costSource?: CostSource;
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
  const profile = readProfileOrNull(t);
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
    recordCriticalSignal(t.env.ANALYTICS, "settlement_dropped", { costUsd: input.costUsd, detail: `tenant-do ${input.refId}: tenant_not_initialized` });
    return { settled: true };
  }
  const now = Date.now();
  const day = new Date(now).toISOString().slice(0, 10);
  const isByok = input.byok === true;
  const responseCount = input.responseCount ?? 1;
  if (!Number.isSafeInteger(responseCount) || responseCount < 0) {
    throw new ApiError(400, "invalid_response_count", "responseCount must be a non-negative integer");
  }

  // Free/zero-cost metered events (e.g. image:resvg renders) record usage_daily without polluting
  // credit_ledger / /v2/billing's money ledger with $0 entries.
  if (input.skipLedger && Math.abs(input.costUsd) === 0) {
    t.ctx.storage.transactionSync(() => {
      recordDailyUsage(t.ctx.storage.sql, day, input, responseCount, 0);
    });
    return { settled: true };
  }

  const rawCharge = Math.abs(input.costUsd);
  if (isByok && rawCharge > 0) {
    // The legacy R2 record must be in SQLite before infra credit is consumed; a failed read throws and the
    // outbox retries the whole settlement.
    await ensureInfraCreditImported(t, profile.id);
  }

  let infraCoveredUsd = 0;
  const wroteLedgerRow = t.ctx.storage.transactionSync(() => {
    const existing = t.ctx.storage.sql
      .exec(`SELECT 1 FROM credit_ledger WHERE ref_id = ?1
               UNION ALL SELECT 1 FROM starter_credit_refs WHERE kind = 'usage' AND ref_id = ?1 LIMIT 1`, input.refId)
      .toArray();
    if (existing.length === 0) {
      const currentProfile = readProfileOrNull(t);
      if (!currentProfile) return;
      const currentBalance = currentProfile.balanceUsd;
      // MONEY: Record the infra-credit draw, the usage charge, and any internal reserve grant atomically.
      // A BYOK settlement's costUsd is infra (VM) cost: infra credit covers it first, then the remainder is
      // clamped to the balance so BYOK never drives platform balanceUsd negative.
      let platformDue = rawCharge;
      let starterCoveredUsd = 0;
      if (!isByok && rawCharge > 0 && isStarterCreditModel(input.model)) {
        const starter = readStarterCredit(t);
        if (starter) {
          starterCoveredUsd = roundUsd(Math.min(starter.remainingUsd, rawCharge));
          if (starterCoveredUsd > 0) {
            t.ctx.storage.sql.exec(
              "INSERT INTO starter_credit_refs (ref_id, kind, amount_usd, created_at) VALUES (?1, 'usage', ?2, ?3)",
              input.refId, starterCoveredUsd, now,
            );
            t.ctx.storage.sql.exec("UPDATE starter_credit SET used_usd = used_usd + ?1, updated_at = ?2 WHERE id = 1", starterCoveredUsd, now);
          }
          // Waive only the spillover on the draw that exhausts starter funds at zero cash.
          platformDue = starterCoveredUsd > 0 && currentBalance <= 0 ? 0 : roundUsd(Math.max(0, rawCharge - starterCoveredUsd));
        }
      }
      if (isByok && rawCharge > 0) {
        const alreadyDrawn = t.ctx.storage.sql
          .exec(`SELECT 1 FROM infra_credit_refs WHERE ref_id = ?1 LIMIT 1`, input.refId)
          .toArray();
        if (alreadyDrawn.length === 0) {
          infraCoveredUsd = roundUsd(Math.min(infraCreditRemainingSync(t), rawCharge));
          if (infraCoveredUsd > 0) {
            t.ctx.storage.sql.exec(
              `UPDATE infra_credit SET used_usd = used_usd + ?1, updated_at = ?2 WHERE id = 1`,
              infraCoveredUsd,
              now,
            );
          }
          t.ctx.storage.sql.exec(
            `INSERT INTO infra_credit_refs (ref_id, kind, amount_usd, created_at) VALUES (?1, 'usage', ?2, ?3)`,
            input.refId,
            infraCoveredUsd,
            now,
          );
        }
        platformDue = roundUsd(Math.max(0, rawCharge - infraCoveredUsd));
        // Starter credit covers BYOK agent time and VM on any provider, after infra credit and before cash.
        const starter = platformDue > 0 ? readStarterCredit(t) : null;
        if (starter) {
          starterCoveredUsd = roundUsd(Math.min(starter.remainingUsd, platformDue));
          if (starterCoveredUsd > 0) {
            t.ctx.storage.sql.exec(
              "INSERT INTO starter_credit_refs (ref_id, kind, amount_usd, created_at) VALUES (?1, 'usage', ?2, ?3)",
              input.refId, starterCoveredUsd, now,
            );
            t.ctx.storage.sql.exec("UPDATE starter_credit SET used_usd = used_usd + ?1, updated_at = ?2 WHERE id = 1", starterCoveredUsd, now);
            platformDue = roundUsd(platformDue - starterCoveredUsd);
          }
        }
      }
      const charge = isByok
        ? Math.min(Math.max(0, currentBalance), roundUsd(platformDue))
        : platformDue;
      const remaining = currentBalance - charge;
      t.ctx.storage.sql.exec(
        `INSERT INTO credit_ledger (id, ref_id, amount_usd, kind, note, cost_source, created_at)
           VALUES (?1, ?2, ?3, 'usage', ?4, ?5, ?6)`,
        randomId("led", 8),
        input.refId,
        -charge,
        input.note ?? null,
        input.costSource ?? null,
        now,
      );
      // BYOK meters the cash charge after infra credit and clamping, plus any starter-covered part. Platform usage
      // includes starter-covered spend.
      recordDailyUsage(t.ctx.storage.sql, day, input, responseCount, isByok ? roundUsd(charge + starterCoveredUsd) : rawCharge);
      if (input.agentId && input.actor && input.actor.trim()) {
        t.ctx.storage.sql.exec(
          `INSERT OR IGNORE INTO agent_actors_daily (day, agent_id, actor) VALUES (?1, ?2, ?3)`,
          day,
          input.agentId,
          input.actor.trim(),
        );
      }
      if (input.agentId) {
        t.ctx.storage.sql.exec(
          `UPDATE agents_index SET updated_at = ?1 WHERE id = ?2 AND updated_at < ?1`,
          now,
          input.agentId,
        );
      }
      const reserve = platformCreditReserve(t.env, currentProfile.id);
      if (reserve && remaining < 15) {
        t.ctx.storage.sql.exec(
          `INSERT INTO credit_ledger (id, ref_id, amount_usd, kind, note, created_at)
             VALUES (?1, ?2, ?3, 'grant', ?4, ?5)`,
          randomId("led", 8),
          reserve.prefix + input.refId,
          25 - remaining,
          reserve.note,
          now,
        );
        t.ctx.storage.sql.exec(`UPDATE tenant_profile SET balance_usd = 25 WHERE id = 1`);
      } else if (charge > 0) {
        t.ctx.storage.sql.exec(`UPDATE tenant_profile SET balance_usd = balance_usd - ?1 WHERE id = 1`, charge);
      }
      return true;
    }
  });
  if (wroteLedgerRow && t.env.STRIPE_AUTO_TOP_UP === "on") await t.autoTopUp.maybeTopUp();
  return { settled: true, ...(isByok ? { infraCoveredUsd } : {}) };
}

// ---- Funding guard (`funding-guard.ts`) ----

function isOperatorTenantSync(t: Tenant, profile: TenantProfile, operatorHint = false): boolean {
  if (operatorHint || profile.billingMode === "internal" || isConfiguredFirstPartyTenant(t.env, profile.id)) return true;
  try {
    return abuseControls(t).identityKind() === "operator";
  } catch {
    return false;
  }
}

function fundingHeadroomSync(t: Tenant, profile: TenantProfile, operatorHint = false, now = Date.now()): FundingHeadroom {
  const today = new Date(now).toISOString().slice(0, 10);
  const weekAgo = new Date(now - 7 * 86_400_000).toISOString().slice(0, 10);
  const firstDay = new Date(now).toISOString().slice(0, 7) + "-01";
  const minDay = weekAgo < firstDay ? weekAgo : firstDay;
  const spend = t.ctx.storage.sql.exec<{ today: number; week: number; month: number }>(
    `SELECT COALESCE(SUM(CASE WHEN day = ?1 THEN cost_usd END), 0) AS today,
              COALESCE(SUM(CASE WHEN day >= ?2 AND day < ?1 THEN cost_usd END), 0) AS week,
              COALESCE(SUM(CASE WHEN day >= ?3 THEN cost_usd END), 0) AS month
       FROM usage_daily WHERE day >= ?4`, today, weekAgo, firstDay, minDay,
  ).one();
  const starter = readStarterCredit(t);
  return computeFundingHeadroom({
    tenantId: profile.id,
    billingMode: profile.billingMode,
    configuredFirstParty: isConfiguredFirstPartyTenant(t.env, profile.id),
    operator: isOperatorTenantSync(t, profile, operatorHint),
    hardMonthlyCap: profile.hardMonthlyCap,
    balanceUsd: profile.balanceUsd,
    starterCreditUsd: starter?.remainingUsd ?? 0,
    ...(starter ? { starterCreditModel: starter.allowedModel } : {}),
    monthlyCapUsd: profile.monthlyCapUsd,
    monthSpendUsd: roundUsd(Number(spend.month)),
    todaySpendUsd: Number(spend.today),
    trailingDailyUsd: Number(spend.week) / 7,
    now,
  });
}

/** Balance, cap and spend headroom at the trailing 7-day rate; null for a tenant that was never created. */
export async function getFundingHeadroom(t: Tenant, options: { operator?: boolean; now?: number } = {}): Promise<FundingHeadroom | null> {
  const profile = neverInitialized(t) ? null : readProfileOrNull(t);
  if (!profile) return null;
  return fundingHeadroomSync(t, profile, options.operator, options.now);
}

const FUNDING_ALERT_UPSERT_SQL =
  `INSERT INTO funding_alerts (key, last_at) VALUES (?1, ?2) ON CONFLICT(key) DO UPDATE SET last_at = excluded.last_at`;
const FUNDING_ALERT_PRUNE_SQL = `DELETE FROM funding_alerts WHERE last_at < ?1`;

/** True once per `key` per interval (or ever, for intervalMs Infinity): the alert dedupe. */
function claimFundingAlertSync(t: Tenant, key: string, now: number, intervalMs: number): boolean {
  const last = t.ctx.storage.sql.exec<{ last_at: number }>(`SELECT last_at FROM funding_alerts WHERE key = ?1`, key).toArray()[0];
  if (last && now - Number(last.last_at) < intervalMs) return false;
  t.ctx.storage.sql.exec(FUNDING_ALERT_UPSERT_SQL, key, now);
  // Keys carry their day or month; anything older than 40 days is dead.
  t.ctx.storage.sql.exec(FUNDING_ALERT_PRUNE_SQL, now - 40 * 86_400_000);
  return true;
}

/**
 * The customer-attention alert's dedupe (`customer-health.ts`): true at most once per `intervalMs` for this tenant,
 * and never twice for the same `fingerprint` (the evidence: reasons and failure counts). Claims both when true.
 */
export async function claimCustomerAttentionAlert(t: Tenant, input: { fingerprint: string; now?: number; intervalMs: number }): Promise<boolean> {
  ensureSql(t);
  const now = input.now ?? Date.now();
  const evidenceKey = `customer_attention_fp:${input.fingerprint.slice(0, 200)}`;
  return t.ctx.storage.transactionSync(() => {
    const rows = t.ctx.storage.sql.exec<{ key: string; last_at: number }>(
      `SELECT key, last_at FROM funding_alerts WHERE key IN ('customer_attention', ?1)`, evidenceKey,
    ).toArray();
    if (rows.some((row) => row.key === evidenceKey)) return false;
    const last = rows.find((row) => row.key === "customer_attention");
    if (last && now - Number(last.last_at) < input.intervalMs) return false;
    t.ctx.storage.sql.exec(FUNDING_ALERT_UPSERT_SQL, "customer_attention", now);
    t.ctx.storage.sql.exec(FUNDING_ALERT_UPSERT_SQL, evidenceKey, now);
    t.ctx.storage.sql.exec(FUNDING_ALERT_PRUNE_SQL, now - 40 * 86_400_000);
    return true;
  });
}

/** The monitor's check: warnings for an operator tenant, each sent once (per month or day, by its key). */
export async function checkFundingAlerts(t: Tenant, options: { operator?: boolean; now?: number } = {}): Promise<FundingHeadroom | null> {
  const profile = neverInitialized(t) ? null : readProfileOrNull(t);
  if (!profile) return null;
  const now = options.now ?? Date.now();
  const headroom = fundingHeadroomSync(t, profile, options.operator, now);
  const due = fundingWarnings(headroom, now).filter((w) => claimFundingAlertSync(t, w.key, now, Infinity));
  if (due.length) {
    const { sendOpsAlert } = await import("../canary.ts");
    await sendOpsAlert(t.env, "ops.funding_warning", `funding_warning:${headroom.tenantId}:${due.map((w) => w.key).join(",")}`, {
      tenantId: headroom.tenantId, warnings: due.map(({ kind, detail }) => ({ kind, detail })), headroom,
    });
  }
  return headroom;
}

/**
 * One funding refusal (402 monthly_cap_exceeded or insufficient_credits): a `funding_blocked` analytics point
 * always, and for an operator tenant an `ops.funding_blocked` alert at most once an hour.
 */
export async function noteFundingBlocked(t: Tenant, input: { tenantId: string; code: string; message: string; model?: string; billing: "platform" | "byok"; surface: string }): Promise<{ alerted: boolean }> {
  recordCamelRunAnalytics(t.env, {
    event: "funding_blocked",
    tenantId: input.tenantId,
    agentId: `funding:${input.surface}`,
    model: input.model ?? "",
    errorCode: input.code,
    errorSummary: input.message,
    billingMode: input.billing,
  });
  console.warn(JSON.stringify({ event: "funding_blocked", tenantId: input.tenantId, code: input.code, model: input.model ?? null, billing: input.billing, surface: input.surface }));
  if (t.env.ANALYTICS_PIPELINE_ENABLED === "true" && input.tenantId) {
    try {
      await enqueueObsRecords(t, [{
        stream: "errors",
        record: buildErrorRecord({
          source: "admission",
          source_id: `funding:${input.surface}:${input.code}:${Date.now()}`,
          tenant_id: input.tenantId,
          agent_id: "",
          issue_key: "admission:quota_or_budget",
          layer: "admission",
          category: "quota_or_budget",
          retryable: false,
          raw_code: input.code,
          error_summary: input.message,
          model: input.model ?? "",
        }),
      }]);
    } catch { /* Non-blocking admission telemetry. */ }
  }
  const profile = neverInitialized(t) ? null : readProfileOrNull(t);
  if (!profile) return { alerted: false };
  const now = Date.now();
  const headroom = fundingHeadroomSync(t, profile, false, now);
  if (!headroom.operator || !claimFundingAlertSync(t, "blocked", now, BLOCK_ALERT_INTERVAL_MS)) return { alerted: false };
  const { sendOpsAlert } = await import("../canary.ts");
  await sendOpsAlert(t.env, "ops.funding_blocked", `funding_blocked:${input.tenantId}:${Math.floor(now / BLOCK_ALERT_INTERVAL_MS)}`, {
    tenantId: input.tenantId, code: input.code, message: input.message, model: input.model ?? null, billing: input.billing,
    surface: input.surface, headroom,
  });
  return { alerted: true };
}
