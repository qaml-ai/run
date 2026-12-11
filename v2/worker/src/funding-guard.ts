/**
 * Funding guard: what a tenant's funding would refuse, and the alerts before and on a refusal.
 *
 * - `computeFundingHeadroom`: balance, monthly cap and spend for one tenant, with days of headroom at the trailing
 *   7-day rate. TenantDO computes it (`getFundingHeadroom`); deep health, the ops Health tab and the ops account
 *   view show it.
 * - `capChangeEffect`: what an ops cap or billing change would refuse. `PATCH /v2/admin/ops/account` refuses a change
 *   that would block work, at once or within a day, unless the request carries `confirm: true` and a reason.
 * - `reportFundingBlocked`: every 402 `monthly_cap_exceeded` or `insufficient_credits` writes a `funding_blocked`
 *   analytics point, and alerts (`ops.funding_blocked`, at most once per tenant per hour) when the tenant is an
 *   operator tenant.
 * - `runFundingMonitor`: the 15-minute cron checks every operator tenant for spend at 80% and 100% of its cap and for
 *   a day's spend far above its trailing rate (`ops.funding_warning`).
 *
 * Alerts go where the canary's go (`sendOpsAlert`, `OPS_ABUSE_ALERT_TENANT_ID`). Setup: `v2/docs/MONITORING.md`.
 */
import { getTenantStub } from "./tenant-rpc.ts";
import { CONSOLE_ACCOUNTS_DO_NAME } from "./tenant/shared.ts";
import { extractApiError, type Env } from "./types.ts";

export const FUNDING_BLOCK_CODES = new Set(["monthly_cap_exceeded", "insufficient_credits"]);
/** Spend at this share of the cap warns. */
export const CAP_WARN_FRACTION = 0.8;
/** A UTC day's spend above this multiple of the trailing 7-day daily rate warns... */
export const SPEND_SPIKE_FACTOR = 3;
/** ...when it is also above this many USD, so a quiet tenant's first busy day does not page. */
export const SPEND_SPIKE_MIN_USD = 25;
/** A cap change leaving less than this many days at the trailing rate needs confirmation. */
export const CAP_CONFIRM_DAYS = 1;
export const BLOCK_ALERT_INTERVAL_MS = 60 * 60_000;
export const STARTER_CREDIT_BILLING_URL = "https://run.camelai.com/console/settings/billing";

function formatStarterCreditUsd(remainingUsd: number): string {
  const clamped = Math.max(0, remainingUsd);
  return clamped > 0 && clamped < 0.01 ? `$${clamped.toFixed(4)}` : `$${clamped.toFixed(2)}`;
}

/**
 * Shared 402 `insufficient_credits` message for every surface (native /v2, Anthropic & OpenAI compat, Hosted MCP,
 * dreams, decisions, media, voice, admission queue) when an account still has free starter credit left.
 */
export function starterCreditRefusal(
  remainingUsd?: number,
  requestedModel?: string,
  starterModel = "azure/gpt-6-luna",
): string {
  const amount = remainingUsd !== undefined && Number.isFinite(remainingUsd)
    ? `Your ${formatStarterCreditUsd(remainingUsd)} free starter credit`
    : "Your free starter credit";
  const requested = requestedModel?.trim();
  const otherModel = requested && requested.toLowerCase() !== starterModel.toLowerCase() ? requested : undefined;
  const lead = otherModel
    ? `${amount} only covers model "${starterModel}" (requested "${otherModel}"). Pass model: "${starterModel}" to run for free now. `
    : `${amount} only covers model "${starterModel}". `;
  return `${lead}Starter credit covers ${starterModel} on our keys. To use other models free of model charges, ` +
    `add your own provider key (BYOK); your starter credit still covers agent time and VM. Or add credits at ${STARTER_CREDIT_BILLING_URL} to use ${otherModel ? "this model" : "other models"} on our keys.`;
}

/** The configured first-party reserve tenants: explicit config, read the same way as `platformCreditReserve`. */
export function isConfiguredFirstPartyTenant(env: Pick<Env, "BUILDER_CUTOVER_CREDIT_TENANT_ID" | "APP_RUNTIME_CREDIT_TENANT_IDS">, tenantId: string): boolean {
  if (env.BUILDER_CUTOVER_CREDIT_TENANT_ID?.trim() && tenantId === env.BUILDER_CUTOVER_CREDIT_TENANT_ID.trim()) return true;
  return (env.APP_RUNTIME_CREDIT_TENANT_IDS ?? "").split(",").map((s) => s.trim()).filter(Boolean).includes(tenantId);
}

export function configuredFirstPartyTenantIds(env: Pick<Env, "BUILDER_CUTOVER_CREDIT_TENANT_ID" | "APP_RUNTIME_CREDIT_TENANT_IDS">): string[] {
  return [...new Set([
    ...(env.BUILDER_CUTOVER_CREDIT_TENANT_ID?.trim() ? [env.BUILDER_CUTOVER_CREDIT_TENANT_ID.trim()] : []),
    ...(env.APP_RUNTIME_CREDIT_TENANT_IDS ?? "").split(",").map((s) => s.trim()).filter(Boolean),
  ])];
}

export interface FundingInputs {
  tenantId: string;
  billingMode: "prepaid" | "internal";
  /** In BUILDER_CUTOVER_CREDIT_TENANT_ID or APP_RUNTIME_CREDIT_TENANT_IDS: billed as internal. */
  configuredFirstParty: boolean;
  /** An operator tenant: internal billing, configured first-party, or registered with kind operator. */
  operator: boolean;
  hardMonthlyCap: boolean;
  balanceUsd: number;
  /** Starter credit left (new self-serve accounts get $1), and the one platform-billed model it pays for. */
  starterCreditUsd?: number;
  starterCreditModel?: string | null;
  monthlyCapUsd: number;
  monthSpendUsd: number;
  todaySpendUsd: number;
  /** Mean daily spend over the 7 whole UTC days before today. */
  trailingDailyUsd: number;
  now: number;
}

export type FundingStatus = "ok" | "warn" | "blocked";

export interface FundingHeadroom {
  tenantId: string;
  billingMode: "prepaid" | "internal";
  /** The billing actually applied: internal when billingMode is internal or the tenant is configured first-party. */
  effectiveBilling: "prepaid" | "internal";
  operator: boolean;
  balanceUsd: number;
  /** Starter credit left; it pays only for `starterCreditModel` on platform keys (0: none). */
  starterCreditUsd: number;
  starterCreditModel: string | null;
  /** What pays for work, in plain words: "balance $5.00", "starter credit $1.00 (...)", "internal billing". */
  funding: string;
  /** Prepaid only: days the balance lasts at the trailing rate (null: internal, or no recent spend). */
  balanceDays: number | null;
  monthlyCapUsd: number;
  /** Whether reaching the cap refuses work (prepaid, or internal with a hard cap) or only alerts. */
  capEnforced: boolean;
  monthSpendUsd: number;
  todaySpendUsd: number;
  trailingDailyUsd: number;
  /** Cap minus month-to-date spend (null: no cap). */
  capHeadroomUsd: number | null;
  capHeadroomDays: number | null;
  capUsedFraction: number | null;
  status: FundingStatus;
  /** Why the status is not ok, in plain words. */
  reasons: string[];
}

const round = (n: number, digits = 2) => Number(n.toFixed(digits));
export const fmtUsd = (n: number) => `$${n.toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;

export function nextMonthStartUtc(now: number): string {
  const d = new Date(now);
  return new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth() + 1, 1)).toISOString().slice(0, 10);
}

export function computeFundingHeadroom(input: FundingInputs): FundingHeadroom {
  const internal = input.billingMode === "internal" || input.configuredFirstParty;
  const cap = input.monthlyCapUsd > 0 ? input.monthlyCapUsd : 0;
  const capEnforced = cap > 0 && (!internal || input.hardMonthlyCap);
  const daily = Math.max(0, input.trailingDailyUsd);
  const capHeadroomUsd = cap > 0 ? round(cap - input.monthSpendUsd, 6) : null;
  const capHeadroomDays = capHeadroomUsd !== null && daily > 0 ? round(Math.max(0, capHeadroomUsd) / daily) : null;
  const balanceDays = !internal && daily > 0 ? round(Math.max(0, input.balanceUsd) / daily) : null;
  const capUsedFraction = cap > 0 ? round(input.monthSpendUsd / cap, 4) : null;
  const reasons: string[] = [];
  let status: FundingStatus = "ok";
  const raise = (to: FundingStatus, why: string) => {
    reasons.push(why);
    if (to === "blocked" || status === "ok") status = to;
  };
  if (capEnforced && capHeadroomUsd !== null && capHeadroomUsd <= 0) {
    raise("blocked", `month-to-date spend ${fmtUsd(input.monthSpendUsd)} has reached the ${fmtUsd(cap)} cap: platform-billed work is refused with monthly_cap_exceeded`);
  } else if (cap > 0 && capUsedFraction !== null && capUsedFraction >= 1) {
    raise("warn", `month-to-date spend ${fmtUsd(input.monthSpendUsd)} is over the ${fmtUsd(cap)} alert threshold (not enforced: internal billing)`);
  } else if (cap > 0 && capUsedFraction !== null && capUsedFraction >= CAP_WARN_FRACTION) {
    raise("warn", `month-to-date spend ${fmtUsd(input.monthSpendUsd)} is ${Math.round(capUsedFraction * 100)}% of the ${fmtUsd(cap)} cap${capEnforced ? "" : " (alert only)"}`);
  } else if (capEnforced && capHeadroomDays !== null && capHeadroomDays < CAP_CONFIRM_DAYS) {
    raise("warn", `the cap leaves ${fmtUsd(capHeadroomUsd ?? 0)}, under a day at ${fmtUsd(daily)}/day`);
  }
  const starter = Math.max(0, input.starterCreditUsd ?? 0);
  const starterModel = input.starterCreditModel ?? null;
  const starterText = `starter credit ${fmtUsd(starter)} (default model${starterModel ? ` ${starterModel}` : ""} only)`;
  if (!internal && input.balanceUsd <= 0) {
    if (starter > 0 && !input.operator) {
      // A new account on its starter credit: its default model runs; nothing to warn about.
    } else {
      raise(input.operator ? "blocked" : "warn", starter > 0
        ? `balance is ${fmtUsd(input.balanceUsd)}: only the ${starterText} pays; other platform-billed work is refused with insufficient_credits`
        : `balance is ${fmtUsd(input.balanceUsd)}: platform-billed work is refused with insufficient_credits`);
    }
  }
  if (input.operator && !internal) {
    raise("warn", "an operator tenant on prepaid billing: mark it internal (PATCH /v2/admin/ops/account billingMode)");
  }
  if (daily > 0 && input.todaySpendUsd > SPEND_SPIKE_FACTOR * daily && input.todaySpendUsd > SPEND_SPIKE_MIN_USD) {
    raise("warn", `today's spend ${fmtUsd(input.todaySpendUsd)} is ${round(input.todaySpendUsd / daily, 1)}x the trailing ${fmtUsd(daily)}/day`);
  }
  return {
    tenantId: input.tenantId,
    billingMode: input.billingMode,
    effectiveBilling: internal ? "internal" : "prepaid",
    operator: input.operator,
    balanceUsd: round(input.balanceUsd, 6),
    starterCreditUsd: round(starter, 6),
    starterCreditModel: starterModel,
    funding: internal
      ? "internal billing (never refused for balance)"
      : input.balanceUsd > 0
        ? `balance ${fmtUsd(input.balanceUsd)}${starter > 0 ? ` + ${starterText}` : ""}`
        : starter > 0
          ? `${starterText}; balance ${fmtUsd(input.balanceUsd)}`
          : `balance ${fmtUsd(input.balanceUsd)}, refused`,
    balanceDays,
    monthlyCapUsd: input.monthlyCapUsd,
    capEnforced,
    monthSpendUsd: round(input.monthSpendUsd, 6),
    todaySpendUsd: round(input.todaySpendUsd, 6),
    trailingDailyUsd: round(daily, 6),
    capHeadroomUsd,
    capHeadroomDays,
    capUsedFraction,
    status,
    reasons,
  };
}

export interface CapChangeProposal {
  monthlyCapUsd?: number;
  hardMonthlyCap?: boolean;
  billingMode?: "prepaid" | "internal";
}

export interface CapChangeEffect {
  /** The change needs `confirm: true` (and a reason). */
  requiresConfirmation: boolean;
  /** Whether work would be refused right after the change. */
  blocksNow: boolean;
  /** Days until the cap would refuse work at the trailing rate (null: it never would, or no recent spend). */
  blocksInDays: number | null;
  after: { monthlyCapUsd: number; capEnforced: boolean; billing: "prepaid" | "internal" };
  monthSpendUsd: number;
  trailingDailyUsd: number;
  message: string;
}

/** What a cap, hard-cap or billing-mode change would refuse, against the tenant's current spend. */
/** Headroom under this many dollars counts as none (rounding between stored spend and a typed cap). */
export const CAP_AT_SPEND_EPSILON_USD = 0.01;

export function capChangeEffect(current: FundingHeadroom, proposal: CapChangeProposal, configuredFirstParty: boolean, hardMonthlyCap: boolean, now: number): CapChangeEffect {
  const cap = proposal.monthlyCapUsd ?? current.monthlyCapUsd;
  const billingMode = proposal.billingMode ?? current.billingMode;
  const internal = billingMode === "internal" || configuredFirstParty;
  const hard = proposal.hardMonthlyCap ?? hardMonthlyCap;
  const capEnforced = cap > 0 && (!internal || hard);
  const mtd = current.monthSpendUsd;
  const daily = current.trailingDailyUsd;
  // Spend arrives rounded (micros, toFixed(6)) and a typed cap is a decimal; within a cent counts as at the cap, so a cap
  // set "at" month-to-date spend always needs confirmation even with no trailing-rate history to project from.
  const headroom = cap - mtd < CAP_AT_SPEND_EPSILON_USD ? 0 : cap - mtd;
  const blocksNow = (capEnforced && headroom <= 0) || (!internal && current.balanceUsd <= 0 && current.effectiveBilling === "internal");
  const blocksInDays = capEnforced && headroom > 0 && daily > 0 ? round(headroom / daily) : capEnforced && headroom <= 0 ? 0 : null;
  const soon = blocksInDays !== null && blocksInDays < CAP_CONFIRM_DAYS;
  const turnsOnHardCap = internal && proposal.hardMonthlyCap === true && !hardMonthlyCap;
  const leavesInternal = current.effectiveBilling === "internal" && !internal;
  const requiresConfirmation = blocksNow || soon || turnsOnHardCap || leavesInternal;
  const until = nextMonthStartUtc(now);
  const parts: string[] = [];
  if (capEnforced && headroom <= 0) {
    parts.push(`A ${fmtUsd(cap)} monthly cap is at or below this tenant's month-to-date spend of ${fmtUsd(mtd)}: every platform-billed run, decision, voice call and media request on this tenant (all its users) would be refused with 402 monthly_cap_exceeded until ${until} UTC.`);
  } else if (capEnforced && soon) {
    parts.push(`A ${fmtUsd(cap)} monthly cap leaves ${fmtUsd(headroom)} over the month-to-date spend of ${fmtUsd(mtd)}, under a day at the trailing 7-day rate of ${fmtUsd(daily)}/day: platform-billed work on this tenant would be refused with 402 monthly_cap_exceeded in about ${blocksInDays} days, until ${until} UTC.`);
  } else if (capEnforced) {
    parts.push(`A ${fmtUsd(cap)} monthly cap leaves ${fmtUsd(headroom)} over the month-to-date spend of ${fmtUsd(mtd)}${blocksInDays !== null ? `, about ${blocksInDays} days at ${fmtUsd(daily)}/day` : ""}.`);
  } else if (cap > 0) {
    parts.push(`A ${fmtUsd(cap)} monthly cap only alerts on this internal tenant (month-to-date ${fmtUsd(mtd)}); it refuses nothing.`);
  } else {
    parts.push("No monthly cap: nothing is refused for monthly spend.");
  }
  if (turnsOnHardCap) parts.push("Making the cap hard means reaching it refuses this internal tenant's work.");
  if (leavesInternal) parts.push(`Prepaid billing refuses work once the balance (${fmtUsd(current.balanceUsd)}) is spent.`);
  if (requiresConfirmation) parts.push("Send confirm: true with a reason to apply it.");
  return {
    requiresConfirmation,
    blocksNow,
    blocksInDays,
    after: { monthlyCapUsd: cap, capEnforced, billing: internal ? "internal" : "prepaid" },
    monthSpendUsd: mtd,
    trailingDailyUsd: daily,
    message: parts.join(" "),
  };
}

export interface FundingWarning {
  /** Dedupe key in the tenant's funding_alerts: one alert per key. */
  key: string;
  kind: "cap_80" | "cap_100" | "spend_spike" | "balance_out" | "prepaid_operator";
  detail: string;
}

/** Proactive warnings for an operator tenant, each deduplicated by its key (per month, per day). */
export function fundingWarnings(h: FundingHeadroom, now: number): FundingWarning[] {
  if (!h.operator) return [];
  const day = new Date(now).toISOString().slice(0, 10);
  const month = day.slice(0, 7);
  const out: FundingWarning[] = [];
  if (h.capUsedFraction !== null && h.capUsedFraction >= 1) {
    out.push({ key: `cap_100:${month}:${h.monthlyCapUsd}`, kind: "cap_100", detail: `Month-to-date spend ${fmtUsd(h.monthSpendUsd)} reached the ${fmtUsd(h.monthlyCapUsd)} cap (${h.capEnforced ? "enforced: work is refused" : "alert only"}).` });
  } else if (h.capUsedFraction !== null && h.capUsedFraction >= CAP_WARN_FRACTION) {
    out.push({ key: `cap_80:${month}:${h.monthlyCapUsd}`, kind: "cap_80", detail: `Month-to-date spend ${fmtUsd(h.monthSpendUsd)} is ${Math.round(h.capUsedFraction * 100)}% of the ${fmtUsd(h.monthlyCapUsd)} cap${h.capHeadroomDays !== null ? `, about ${h.capHeadroomDays} days at ${fmtUsd(h.trailingDailyUsd)}/day` : ""} (${h.capEnforced ? "enforced" : "alert only"}).` });
  }
  if (h.trailingDailyUsd > 0 && h.todaySpendUsd > SPEND_SPIKE_FACTOR * h.trailingDailyUsd && h.todaySpendUsd > SPEND_SPIKE_MIN_USD) {
    out.push({ key: `spend_spike:${day}`, kind: "spend_spike", detail: `Spend today ${fmtUsd(h.todaySpendUsd)} is ${round(h.todaySpendUsd / h.trailingDailyUsd, 1)}x the trailing 7-day ${fmtUsd(h.trailingDailyUsd)}/day.` });
  }
  if (h.effectiveBilling === "prepaid") {
    out.push({ key: `prepaid_operator:${day}`, kind: "prepaid_operator", detail: "An operator tenant is on prepaid billing: funding can refuse its work. Mark it internal." });
    if (h.balanceUsd <= 0) out.push({ key: `balance_out:${day}`, kind: "balance_out", detail: `Balance ${fmtUsd(h.balanceUsd)}: platform-billed work is refused with insufficient_credits.` });
  }
  return out;
}

/** The funding code of a 402 a tenant's funding raised, or null for anything else (end-user and run limits too). */
export function fundingBlockCode(error: unknown): string | null {
  const info = extractApiError(error);
  return info && info.status === 402 && FUNDING_BLOCK_CODES.has(info.code) ? info.code : null;
}

export interface FundingBlockedReport {
  tenantId: string;
  model?: string;
  billing: "platform" | "byok";
  /** Where the refusal happened: run, stateless_run, decision, voice, media, tool. */
  surface: string;
}

/**
 * Records a funding refusal: a `funding_blocked` analytics point and, for an operator tenant, an `ops.funding_blocked`
 * alert at most once an hour. Never throws: the refusal itself goes back to the caller unchanged.
 */
export async function reportFundingBlocked(env: Env, error: unknown, report: FundingBlockedReport): Promise<void> {
  const code = fundingBlockCode(error);
  if (!code) return;
  const message = error instanceof Error ? error.message : String(error);
  try {
    await getTenantStub(env, report.tenantId).noteFundingBlocked({ ...report, code, message });
  } catch (caught) {
    console.error(JSON.stringify({ event: "funding_blocked_report_failed", tenantId: report.tenantId, code, error: caught instanceof Error ? caught.message : String(caught) }));
  }
}

/** Runs `fn`; a funding 402 it throws is reported, then rethrown. */
export async function withFundingReport<T>(env: Env, report: FundingBlockedReport, fn: () => T | Promise<T>): Promise<T> {
  try {
    return await fn();
  } catch (error) {
    await reportFundingBlocked(env, error, report);
    throw error;
  }
}

/** The tenants the monitor watches: configured first-party tenants and registered operator tenants. */
export async function operatorTenantIds(env: Env): Promise<string[]> {
  const ids = new Set(configuredFirstPartyTenantIds(env));
  const registered = await getTenantStub(env, CONSOLE_ACCOUNTS_DO_NAME).listOpsTenants().catch((error: unknown) => {
    console.error(JSON.stringify({ event: "funding_monitor_registry_failed", error: error instanceof Error ? error.message : String(error) }));
    return [];
  });
  for (const t of registered) if (t.kind === "operator") ids.add(t.tenantId);
  return [...ids];
}

/** The 15-minute check: each operator tenant's headroom, with its warnings sent (deduplicated in its TenantDO). */
export async function runFundingMonitor(env: Env, now = Date.now()): Promise<FundingHeadroom[]> {
  if (!env.TENANT_DO) return [];
  const ids = await operatorTenantIds(env);
  const rows = await Promise.all(ids.map(async (id) => {
    try {
      return await getTenantStub(env, id).checkFundingAlerts({ operator: true, now });
    } catch (error) {
      console.error(JSON.stringify({ event: "funding_monitor_failed", tenantId: id, error: error instanceof Error ? error.message : String(error) }));
      return null;
    }
  }));
  return rows.filter((r): r is FundingHeadroom => r !== null);
}

/** Headroom of every operator tenant without sending anything (deep health). */
export async function operatorFundingHeadroom(env: Env, now = Date.now()): Promise<FundingHeadroom[]> {
  const ids = await operatorTenantIds(env);
  const rows = await Promise.all(ids.map((id) => getTenantStub(env, id).getFundingHeadroom({ operator: true, now }).catch(() => null)));
  return rows.filter((r): r is FundingHeadroom => r !== null);
}
