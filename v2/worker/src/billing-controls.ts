import { CAP_CONFIRM_DAYS, fmtUsd, nextMonthStartUtc } from "./funding-guard.ts";
import { ApiError } from "./types.ts";

export type BillingActor = { kind: "console" | "api_key"; tokenHash: string };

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
  if (typeof monthlyCapUsd !== "number" || !Number.isInteger(monthlyCapUsd) || monthlyCapUsd < minUsd) {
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

export const latestCapChangeSql = "SELECT at, actor, action FROM ops_audit WHERE field='monthly_cap_usd' ORDER BY id DESC LIMIT 1";

export function monthlyCapControl(sql: SqlStorage, selfServe: boolean) {
  // Each tenant's first controls read scans ops_audit once to build the index. Later reads use an index seek.
  sql.exec("CREATE INDEX IF NOT EXISTS idx_ops_audit_monthly_cap ON ops_audit(id) WHERE field='monthly_cap_usd'");
  const audit = sql.exec<CapAudit>(latestCapChangeSql).toArray()[0];
  return { selfServe, minUsd, maxUsd, lastChange: lastChange(audit) };
}

export function capConfirmation(
  fromUsd: number, toUsd: number, raise: boolean, spend: { monthSpendUsd: number; trailingDailyUsd: number }, now: number,
) {
  const spendMicros = Math.round(spend.monthSpendUsd * 1e6);
  const roomMicros = Math.max(0, Math.round(toUsd * 1e6) - spendMicros);
  const monthSpendUsd = spendMicros / 1e6;
  const roomUsd = roomMicros / 1e6;
  const blocksNow = roomMicros === 0;
  const nearCap = roomMicros > 0 && roomMicros < 10_000;
  const trailingDailyUsd = Number(Math.max(0, spend.trailingDailyUsd).toFixed(6));
  const date = nextMonthStartUtc(now);
  const daysToCap = blocksNow ? 0 : spend.trailingDailyUsd > 0 ? roomUsd / spend.trailingDailyUsd : Infinity;
  const beforeReset = daysToCap < (Date.parse(date) - now) / 86_400_000;
  const blocksInDays = beforeReset ? Number(daysToCap.toFixed(2)) : null;
  const blocksSoon = beforeReset && daysToCap < CAP_CONFIRM_DAYS;
  const parts: string[] = [];
  if (raise) parts.push(`A ${fmtUsd(toUsd)} monthly cap lets your agents spend ${fmtUsd(roomUsd)} more this month.`);
  if (blocksNow) {
    parts.push(`You've spent ${fmtUsd(monthSpendUsd)} this month, so a ${fmtUsd(toUsd)} monthly cap stops new runs on included models now, until 00:00 UTC on ${date}.`);
  } else if (nearCap) {
    parts.push(`A ${fmtUsd(toUsd)} monthly cap leaves less than a cent to spend this month, so new runs on included models stop almost at once, until 00:00 UTC on ${date}.`);
  } else if (blocksSoon) {
    const hours = Math.round(24 * daysToCap);
    const when = hours < 1 ? "in less than an hour" : hours === 1 ? "in about an hour" : `in about ${hours} hours`;
    parts.push(`At your recent rate of ${fmtUsd(trailingDailyUsd)} a day, a ${fmtUsd(toUsd)} monthly cap is reached ${when}. New runs on included models then stop until 00:00 UTC on ${date}.`);
  }
  if (!parts.length) return;
  const message = parts.join(" ");
  return {
    error: { code: "confirmation_required", message: `${message} Send confirm: true to apply it.` },
    effect: { message, monthlyCap: { fromUsd, toUsd, direction: raise ? "raise" : "lower",
      roomUsd, monthSpendUsd, blocksNow, blocksInDays, trailingDailyUsd, resetsAt: new Date(date).toISOString() } },
  };
}
