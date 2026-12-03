import { capChangeEffect, fmtUsd, nextMonthStartUtc, type FundingHeadroom } from "./funding-guard.ts";
import { getTenantStub, isMissingRpcMethod } from "./tenant-rpc.ts";
import { ApiError, type Env } from "./types.ts";

export type BillingActor = { kind: "console" } | { kind: "api_key"; keyPrefix: string };
export const actorLabel = (actor: BillingActor) => actor.kind === "console" ? "console" : `api_key:${actor.keyPrefix}`;

const minUsd = 1;
const maxUsd = 10000;

const billingErrors = {
  console_required: [403, "Only a signed-in person can raise the monthly cap. Use Settings › Billing in the console."],
  cap_above_self_serve_max: [400, "Monthly caps above $10,000 are set by camelRun support: email support@camelai.com."],
  cap_managed_by_camelrun: [409, "camelRun manages this account's billing. To change the monthly cap, email support@camelai.com."],
  billing_settings_unavailable: [503, "Billing settings aren't available on this account yet. Try again later today."],
} as const;

export function billingError(code: keyof typeof billingErrors) {
  const [status, message] = billingErrors[code];
  return new ApiError(status, code, message);
}

function invalid(message: string): never {
  throw new ApiError(400, "invalid_request", message);
}

export function billingPatch(value: unknown) {
  if (!value || typeof value !== "object" || Array.isArray(value)) invalid("Expected a JSON object.");
  const body = value as Record<string, unknown>;
  if (Object.keys(body).some(key => key !== "monthlyCapUsd" && key !== "confirm")) {
    invalid("`PATCH /v2/billing` takes only `monthlyCapUsd` and `confirm`.");
  }
  const { monthlyCapUsd, confirm } = body;
  if (monthlyCapUsd === undefined) invalid("Send `monthlyCapUsd`.");
  if (typeof monthlyCapUsd !== "number" || !Number.isSafeInteger(monthlyCapUsd) || monthlyCapUsd < minUsd) {
    invalid("`monthlyCapUsd` must be whole dollars from $1 to $10,000.");
  }
  if (monthlyCapUsd > maxUsd) throw billingError("cap_above_self_serve_max");
  if (confirm !== undefined && typeof confirm !== "boolean") invalid("`confirm` must be true or false.");
  return { monthlyCapUsd, confirm };
}

type CapAudit = { at: number; actor: string; action: string };
function lastChange(row?: CapAudit) {
  if (!row) return null;
  const { at, actor, action } = row;
  if (action === "self_serve") {
    if (actor === "console") return { at, by: "console" as const };
    if (actor.startsWith("api_key:")) return { at, by: "api_key" as const, keyPrefix: actor.slice("api_key:".length) };
  }
  return { at, by: "support" as const };
}

export function monthlyCapControl(sql: SqlStorage, selfServe: boolean) {
  const audit = sql.exec<CapAudit>(
    "SELECT at, actor, action FROM ops_audit WHERE field='monthly_cap_usd' ORDER BY id DESC LIMIT 1",
  ).toArray()[0];
  return { selfServe, minUsd, maxUsd, lastChange: lastChange(audit) };
}

export async function readBillingControls(env: Env, tenantId: string, optional: boolean) {
  try {
    return await getTenantStub(env, tenantId).getBillingControls();
  } catch (error) {
    const missing = isMissingRpcMethod(error, "getBillingControls");
    if (!optional) {
      if (missing) throw billingError("billing_settings_unavailable");
      throw error;
    }
    if (!missing) console.error(JSON.stringify({ event: "billing_controls_read_failed", tenantId, message: String(error) }));
  }
}

export function capConfirmation(current: FundingHeadroom, toUsd: number, raise: boolean, hardMonthlyCap: boolean, now: number) {
  const { blocksNow, blocksInDays, requiresConfirmation, monthSpendUsd, trailingDailyUsd } =
    capChangeEffect(current, { monthlyCapUsd: toUsd }, false, hardMonthlyCap, now);
  if (!raise && !requiresConfirmation && !blocksNow) return;
  const roomUsd = Math.max(0, toUsd - monthSpendUsd);
  const date = nextMonthStartUtc(now);
  const parts: string[] = [];
  if (raise) parts.push(`A ${fmtUsd(toUsd)} monthly cap lets your agents spend ${fmtUsd(roomUsd)} more this month.`);
  if (blocksNow) {
    parts.push(`You've spent ${fmtUsd(monthSpendUsd)} this month, so a ${fmtUsd(toUsd)} monthly cap stops new runs now, until 00:00 UTC on ${date}.`);
  } else if (requiresConfirmation) {
    // blocksInDays is already rounded to hundredths of a day. Round only once for the hourly estimate.
    const hours = Math.round(24 * roomUsd / trailingDailyUsd);
    const when = hours < 1 ? "in less than an hour" : hours === 1 ? "in about an hour" : `in about ${hours} hours`;
    parts.push(`At your recent rate of ${fmtUsd(trailingDailyUsd)} a day, a ${fmtUsd(toUsd)} monthly cap is reached ${when}. New runs then stop until 00:00 UTC on ${date}.`);
  }
  const message = parts.join(" ");
  return {
    error: { code: "confirmation_required", message: `${message} Send confirm: true to apply it.` },
    effect: { message, monthlyCap: { fromUsd: current.monthlyCapUsd, toUsd, direction: raise ? "raise" : "lower",
      roomUsd, monthSpendUsd, blocksNow, blocksInDays, trailingDailyUsd, resetsAt: new Date(date).toISOString() } },
  };
}
