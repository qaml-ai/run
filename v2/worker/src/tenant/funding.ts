import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import { DoSqlite } from "../effect/do-sqlite.ts";
import type { TenantState } from "./runtime.ts";
import { recordCamelRunAnalytics } from "../analytics.ts";
import { sendOpsAlert } from "../canary.ts";
import { BLOCK_ALERT_INTERVAL_MS, computeFundingHeadroom, fundingWarnings, isConfiguredFirstPartyTenant, type FundingHeadroom } from "../funding-guard.ts";
import { type TenantProfile, requireProfile, readProfileOrNull } from "./profile.ts";
import { ensureSql, neverInitialized } from "./schema.ts";
import { abuseControls } from "./abuse.ts";

// ---- Funding guard (`funding-guard.ts`) ----

function isOperatorTenantSync(runtime: TenantState, profile: TenantProfile, operatorHint = false): boolean {
  if (operatorHint || profile.billingMode === "internal" || isConfiguredFirstPartyTenant(runtime.env, profile.id)) return true;
  try {
    return abuseControls(runtime).identityKind() === "operator";
  } catch {
    return false;
  }
}

function fundingHeadroomSync(runtime: TenantState, operatorHint = false, now = runtime.now()): FundingHeadroom {
  const profile = requireProfile(runtime);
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
    configuredFirstParty: isConfiguredFirstPartyTenant(runtime.env, profile.id),
    operator: isOperatorTenantSync(runtime, profile, operatorHint),
    hardMonthlyCap: profile.hardMonthlyCap,
    balanceUsd: profile.balanceUsd,
    monthlyCapUsd: profile.monthlyCapUsd,
    monthSpendUsd: runtime.rpc.getMonthSpendUsd(now),
    todaySpendUsd: Number(spend.today),
    trailingDailyUsd: Number(spend.week) / 7,
    now,
  });
}

/** Balance, cap and spend headroom at the trailing 7-day rate; null for a tenant that was never created. */
export async function getFundingHeadroom(runtime: TenantState, options: { operator?: boolean; now?: number } = {}): Promise<FundingHeadroom | null> {
  if (neverInitialized(runtime) || !readProfileOrNull(runtime)) return null;
  return fundingHeadroomSync(runtime, options.operator, options.now);
}

const FundingAlertRow = Schema.Struct({ last_at: Schema.Number });

const readFundingAlert = Effect.fn("TenantFunding.readAlert")(function*(key: string) {
  const db = yield* DoSqlite;
  const [row] = yield* db.queryDecoded(FundingAlertRow, `SELECT last_at FROM funding_alerts WHERE key = ?1`, key);
  return row;
});

/** True once per `key` per interval (or ever, for intervalMs Infinity): the alert dedupe. */
function claimFundingAlertSync(runtime: TenantState, key: string, now: number, intervalMs: number): boolean {
  const last = runtime.runSync(readFundingAlert(key));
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
  if (neverInitialized(runtime) || !readProfileOrNull(runtime)) return null;
  const now = options.now ?? runtime.now();
  const headroom = fundingHeadroomSync(runtime, options.operator, now);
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
  if (neverInitialized(runtime) || !readProfileOrNull(runtime)) return { alerted: false };
  const now = runtime.now();
  const headroom = fundingHeadroomSync(runtime, false, now);
  if (!headroom.operator || !claimFundingAlertSync(runtime, "blocked", now, BLOCK_ALERT_INTERVAL_MS)) return { alerted: false };
  await sendOpsAlert(runtime.env, "ops.funding_blocked", `funding_blocked:${input.tenantId}:${Math.floor(now / BLOCK_ALERT_INTERVAL_MS)}`, {
    tenantId: input.tenantId, code: input.code, message: input.message, model: input.model ?? null, billing: input.billing,
    surface: input.surface, headroom,
  });
  return { alerted: true };
}
