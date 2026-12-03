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
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import type { Mutable } from "effect/Types";
import { InsufficientCreditsError, MonthlyCapExceededError } from "./effect/errors.ts";
import { getTenantStub } from "./tenant-rpc.ts";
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

/** The configured first-party reserve tenants: explicit config, read the same way as `platformCreditReserve`. */
export function isConfiguredFirstPartyTenant(env: Pick<Env, "BUILDER_CUTOVER_CREDIT_TENANT_ID" | "APP_RUNTIME_CREDIT_TENANT_IDS">, tenantId: string): boolean {
  const builderId = env.BUILDER_CUTOVER_CREDIT_TENANT_ID?.trim();
  if (builderId && tenantId === builderId) return true;
  return tenantId !== "" && (env.APP_RUNTIME_CREDIT_TENANT_IDS ?? "").split(",").some((id) => id.trim() === tenantId);
}

export function configuredFirstPartyTenantIds(env: Pick<Env, "BUILDER_CUTOVER_CREDIT_TENANT_ID" | "APP_RUNTIME_CREDIT_TENANT_IDS">): string[] {
  const ids = [env.BUILDER_CUTOVER_CREDIT_TENANT_ID ?? "", ...(env.APP_RUNTIME_CREDIT_TENANT_IDS ?? "").split(",")];
  return [...new Set(ids.map((id) => id.trim()).filter(Boolean))];
}

const FundingSnapshot = Schema.Struct({
  tenantId: Schema.String,
  billingMode: Schema.Literals(["prepaid", "internal"]),
  /** In BUILDER_CUTOVER_CREDIT_TENANT_ID or APP_RUNTIME_CREDIT_TENANT_IDS: billed as internal. */
  configuredFirstParty: Schema.Boolean,
  /** Internal billing, configured first-party, or registered with kind operator. */
  operator: Schema.Boolean,
  hardMonthlyCap: Schema.Boolean,
  balanceUsd: Schema.Number,
  monthlyCapUsd: Schema.Number,
  monthSpendUsd: Schema.Number,
  todaySpendUsd: Schema.Number,
  /** Mean daily spend over the 7 whole UTC days before today. */
  trailingDailyUsd: Schema.Number,
});
type FundingSnapshot = Mutable<typeof FundingSnapshot.Type>;
const decodeFundingSnapshot = Schema.decodeUnknownEffect(FundingSnapshot);

export interface FundingInputs extends FundingSnapshot {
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
const isSpendSpike = (today: number, daily: number) =>
  daily > 0 && today > SPEND_SPIKE_FACTOR * daily && today > SPEND_SPIKE_MIN_USD;
export const fmtUsd = (n: number) => `$${n.toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;

export function nextMonthStartUtc(now: number): string {
  const d = new Date(now);
  return new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth() + 1, 1)).toISOString().slice(0, 10);
}

function calculateFundingHeadroom(input: FundingSnapshot): FundingHeadroom {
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
  } else if (capUsedFraction !== null && capUsedFraction >= 1) {
    raise("warn", `month-to-date spend ${fmtUsd(input.monthSpendUsd)} is over the ${fmtUsd(cap)} alert threshold (not enforced: internal billing)`);
  } else if (capUsedFraction !== null && capUsedFraction >= CAP_WARN_FRACTION) {
    raise("warn", `month-to-date spend ${fmtUsd(input.monthSpendUsd)} is ${Math.round(capUsedFraction * 100)}% of the ${fmtUsd(cap)} cap${capEnforced ? "" : " (alert only)"}`);
  } else if (capEnforced && capHeadroomDays !== null && capHeadroomDays < CAP_CONFIRM_DAYS) {
    raise("warn", `the cap leaves ${fmtUsd(capHeadroomUsd ?? 0)}, under a day at ${fmtUsd(daily)}/day`);
  }
  if (!internal && input.balanceUsd <= 0) {
    raise(input.operator ? "blocked" : "warn", `balance is ${fmtUsd(input.balanceUsd)}: platform-billed work is refused with insufficient_credits`);
  }
  if (input.operator && !internal) {
    raise("warn", "an operator tenant on prepaid billing: mark it internal (PATCH /v2/admin/ops/account billingMode)");
  }
  if (isSpendSpike(input.todaySpendUsd, daily)) {
    raise("warn", `today's spend ${fmtUsd(input.todaySpendUsd)} is ${round(input.todaySpendUsd / daily, 1)}x the trailing ${fmtUsd(daily)}/day`);
  }
  return {
    tenantId: input.tenantId,
    billingMode: input.billingMode,
    effectiveBilling: internal ? "internal" : "prepaid",
    operator: input.operator,
    balanceUsd: round(input.balanceUsd, 6),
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

/** Headroom under this many dollars counts as none (rounding between stored spend and a typed cap). */
export const CAP_AT_SPEND_EPSILON_USD = 0.01;

function describeCapChange(current: FundingHeadroom, proposal: CapChangeProposal, configuredFirstParty: boolean, hardMonthlyCap: boolean, now: number): CapChangeEffect {
  const cap = proposal.monthlyCapUsd ?? current.monthlyCapUsd;
  const billingMode = proposal.billingMode ?? current.billingMode;
  const internal = billingMode === "internal" || configuredFirstParty;
  const hard = proposal.hardMonthlyCap ?? hardMonthlyCap;
  const capEnforced = cap > 0 && (!internal || hard);
  const mtd = current.monthSpendUsd;
  const daily = current.trailingDailyUsd;
  // Spend arrives rounded (micros, toFixed(6)) and a typed cap is a decimal; within a cent counts as at the cap, so a cap
  // set "at" month-to-date spend always needs confirmation even with no trailing-rate history to project from.
  const remaining = cap - mtd;
  const headroom = remaining < CAP_AT_SPEND_EPSILON_USD ? 0 : remaining;
  const blocksAtCap = capEnforced && headroom <= 0;
  const leavesInternal = current.effectiveBilling === "internal" && !internal;
  const blocksNow = blocksAtCap || (leavesInternal && current.balanceUsd <= 0);
  const blocksInDays = blocksAtCap ? 0 : capEnforced && headroom > 0 && daily > 0 ? round(headroom / daily) : null;
  const soon = blocksInDays !== null && blocksInDays < CAP_CONFIRM_DAYS;
  const turnsOnHardCap = internal && proposal.hardMonthlyCap === true && !hardMonthlyCap;
  const requiresConfirmation = blocksNow || soon || turnsOnHardCap || leavesInternal;
  const until = nextMonthStartUtc(now);
  const parts: string[] = [];
  if (blocksAtCap) {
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

function warningsFor(h: FundingHeadroom, now: number): FundingWarning[] {
  if (!h.operator) return [];
  const day = new Date(now).toISOString().slice(0, 10);
  const month = day.slice(0, 7);
  const out: FundingWarning[] = [];
  if (h.capUsedFraction !== null && h.capUsedFraction >= 1) {
    out.push({ key: `cap_100:${month}:${h.monthlyCapUsd}`, kind: "cap_100", detail: `Month-to-date spend ${fmtUsd(h.monthSpendUsd)} reached the ${fmtUsd(h.monthlyCapUsd)} cap (${h.capEnforced ? "enforced: work is refused" : "alert only"}).` });
  } else if (h.capUsedFraction !== null && h.capUsedFraction >= CAP_WARN_FRACTION) {
    out.push({ key: `cap_80:${month}:${h.monthlyCapUsd}`, kind: "cap_80", detail: `Month-to-date spend ${fmtUsd(h.monthSpendUsd)} is ${Math.round(h.capUsedFraction * 100)}% of the ${fmtUsd(h.monthlyCapUsd)} cap${h.capHeadroomDays !== null ? `, about ${h.capHeadroomDays} days at ${fmtUsd(h.trailingDailyUsd)}/day` : ""} (${h.capEnforced ? "enforced" : "alert only"}).` });
  }
  if (isSpendSpike(h.todaySpendUsd, h.trailingDailyUsd)) {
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
  if (error instanceof InsufficientCreditsError || error instanceof MonthlyCapExceededError) {
    return FUNDING_BLOCK_CODES.has(error.code) ? error.code : null;
  }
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

class FundingGuardRpcError extends Schema.TaggedError<FundingGuardRpcError>()("FundingGuardRpcError", {
  cause: Schema.Defect(),
}) {}

const rpcFailure = (cause: unknown) => new FundingGuardRpcError({ cause });
const unwrapRpcFailure = Effect.mapError((error: FundingGuardRpcError) => error.cause);
const errorMessage = (error: unknown) => error instanceof Error ? error.message : String(error);

function bestEffortFundingRpc<A, B>(call: () => PromiseLike<A>, event: string, fallback: B, fields: Record<string, string> = {}) {
  return Effect.tryPromise({ try: call, catch: rpcFailure }).pipe(Effect.catch((error) => Effect.sync(() => {
    console.error(JSON.stringify({ event, ...fields, error: errorMessage(error.cause) }));
    return fallback;
  })));
}

const reportFundingBlockedEffect = Effect.fn("FundingGuardService.reportFundingBlocked")(function*(
  env: Env, error: unknown, report: FundingBlockedReport,
) {
  const code = fundingBlockCode(error);
  if (!code) return;
  const { tenantId } = report;
  yield* bestEffortFundingRpc(
    () => getTenantStub(env, tenantId).noteFundingBlocked({ ...report, code, message: errorMessage(error) }),
    "funding_blocked_report_failed", undefined, { tenantId, code },
  );
});

const operatorTenantIdsEffect = Effect.fn("FundingGuardService.operatorTenantIds")(function*(env: Env) {
  const ids = new Set(configuredFirstPartyTenantIds(env));
  const pending = yield* Effect.try({ try: () => getTenantStub(env, "__console_accounts__").listOpsTenants(), catch: rpcFailure });
  const registered = yield* bestEffortFundingRpc(() => pending, "funding_monitor_registry_failed", []);
  for (const t of registered) if (t.kind === "operator") ids.add(t.tenantId);
  return [...ids];
});

const readOperatorFunding = Effect.fn("FundingGuardService.readOperatorFunding")(function*(env: Env, alert: boolean, now?: number) {
  const at = now ?? (yield* Clock.currentTimeMillis);
  const ids = yield* operatorTenantIdsEffect(env);
  const rows = yield* Effect.forEach(ids, (tenantId) => Effect.gen(function*() {
    const input = { operator: true, now: at };
    if (alert) return yield* bestEffortFundingRpc(
      () => getTenantStub(env, tenantId).checkFundingAlerts(input), "funding_monitor_failed", null, { tenantId },
    );
    const pending = yield* Effect.try({ try: () => getTenantStub(env, tenantId).getFundingHeadroom(input), catch: rpcFailure });
    return yield* bestEffortFundingRpc(() => pending, "funding_headroom_failed", null, { tenantId });
  }), { concurrency: alert ? 1 : "unbounded" });
  return rows.filter((row): row is FundingHeadroom => alert ? Boolean(row) : row !== null);
});

const fundingGuardService = {
  computeFundingHeadroomEffect: Effect.fn("FundingGuardService.computeFundingHeadroom", { captureStackTrace: false })(
    (input: unknown) => decodeFundingSnapshot(input).pipe(Effect.map(calculateFundingHeadroom)),
  ),
  previewCapChangeEffect: Effect.fn("FundingGuardService.previewCapChange")(function*(
    current: FundingHeadroom, proposal: CapChangeProposal, configuredFirstParty: boolean, hardMonthlyCap: boolean, now?: number,
  ) {
    return describeCapChange(current, proposal, configuredFirstParty, hardMonthlyCap, now ?? (yield* Clock.currentTimeMillis));
  }),
  fundingWarningsEffect: Effect.fn("FundingGuardService.fundingWarnings")(function*(headroom: FundingHeadroom, now?: number) {
    return warningsFor(headroom, now ?? (yield* Clock.currentTimeMillis));
  }),
  reportFundingBlockedEffect,
  withFundingReportEffect: Effect.fn("FundingGuardService.withFundingReport")(function*<A, E>(
    env: Env, report: FundingBlockedReport, action: Effect.Effect<A, E>,
  ): Effect.fn.Return<A, E> {
    return yield* action.pipe(Effect.tapError((error) => reportFundingBlockedEffect(env, error, report)));
  }),
  operatorTenantIdsEffect,
  runFundingMonitorEffect: Effect.fn("FundingGuardService.runFundingMonitor")(function*(env: Env, now?: number) {
    return env.TENANT_DO ? yield* readOperatorFunding(env, true, now) : [];
  }),
  operatorFundingHeadroomEffect: (env: Env, now?: number) => readOperatorFunding(env, false, now),
};

export class FundingGuardService extends Context.Service<FundingGuardService, typeof fundingGuardService>()("camelrun/FundingGuardService") {
  static readonly layer = Layer.succeed(this)(fundingGuardService);
}

export function computeFundingHeadroom(input: FundingInputs): FundingHeadroom {
  return Effect.runSync(fundingGuardService.computeFundingHeadroomEffect(input));
}

/** What a cap, hard-cap or billing-mode change would refuse, against the tenant's current spend. */
export function capChangeEffect(current: FundingHeadroom, proposal: CapChangeProposal, configuredFirstParty: boolean, hardMonthlyCap: boolean, now: number): CapChangeEffect {
  return Effect.runSync(fundingGuardService.previewCapChangeEffect(current, proposal, configuredFirstParty, hardMonthlyCap, now));
}

/** Proactive warnings for an operator tenant, each deduplicated by its key (per month, per day). */
export function fundingWarnings(headroom: FundingHeadroom, now: number): FundingWarning[] {
  return Effect.runSync(fundingGuardService.fundingWarningsEffect(headroom, now));
}

/**
 * Records a funding refusal: a `funding_blocked` analytics point and, for an operator tenant, an `ops.funding_blocked`
 * alert at most once an hour. Never throws: the refusal itself goes back to the caller unchanged.
 */
export function reportFundingBlocked(env: Env, error: unknown, report: FundingBlockedReport): Promise<void> {
  return Effect.runPromise(reportFundingBlockedEffect(env, error, report));
}

/** Runs `fn`; a funding 402 it throws is reported, then rethrown. */
export function withFundingReport<T>(env: Env, report: FundingBlockedReport, fn: () => T | Promise<T>): Promise<T> {
  const action = Effect.tryPromise({ try: async () => fn(), catch: (error) => error });
  return Effect.runPromise(fundingGuardService.withFundingReportEffect(env, report, action));
}

/** The tenants the monitor watches: configured first-party tenants and registered operator tenants. */
export function operatorTenantIds(env: Env): Promise<string[]> {
  return Effect.runPromise(operatorTenantIdsEffect(env).pipe(unwrapRpcFailure));
}

/** The 15-minute check: each operator tenant's headroom, with its warnings sent (deduplicated in its TenantDO). */
export function runFundingMonitor(env: Env, now?: number): Promise<FundingHeadroom[]> {
  return Effect.runPromise(fundingGuardService.runFundingMonitorEffect(env, now).pipe(unwrapRpcFailure));
}

/** Headroom of every operator tenant without sending anything (deep health). */
export function operatorFundingHeadroom(env: Env, now?: number): Promise<FundingHeadroom[]> {
  return Effect.runPromise(fundingGuardService.operatorFundingHeadroomEffect(env, now).pipe(unwrapRpcFailure));
}
