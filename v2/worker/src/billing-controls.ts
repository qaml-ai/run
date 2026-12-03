import { fmtUsd, nextMonthStartUtc } from "./funding-guard.ts";
import { ApiError } from "./types.ts";

const minUsd = 1;
const maxUsd = 10000;

const billingErrors = {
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

export function monthlyCapControl(selfServe: boolean) {
  return { selfServe, minUsd, maxUsd };
}

export function capConfirmation(fromUsd: number, toUsd: number, monthSpendUsd: number, now: number) {
  // Setting a finite cap on an unlimited account lowers it.
  const raise = fromUsd > 0 && toUsd > fromUsd;
  const blocksNow = monthSpendUsd >= toUsd;
  if (!raise && !blocksNow) return;

  const roomUsd = Number(Math.max(0, toUsd - monthSpendUsd).toFixed(8));
  const date = nextMonthStartUtc(now);
  const roomText = roomUsd > 0 && roomUsd < 0.01 ? "less than $0.01" : fmtUsd(roomUsd);
  const message = raise
    ? `This leaves ${roomText} under your monthly cap.`
    : "New runs and paid calls on camelRun models are refused until the 1st (UTC) or until you raise the cap. Runs on your own model keys can still start and use running time, and work already running can finish within the budget it started with.";
  return {
    error: { code: "confirmation_required", message: `${message} Send confirm: true to apply it.` },
    effect: { message, monthlyCap: { fromUsd, toUsd, direction: raise ? "raise" : "lower",
      roomUsd, monthSpendUsd, blocksNow, resetsAt: new Date(date).toISOString() } },
  };
}
