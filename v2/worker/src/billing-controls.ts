import type { BillingControls, BillingPatch } from "../../sdk/src/types.ts";
import { ApiError, type Env } from "./types.ts";
import { getTenantStub, isMissingRpcMethod } from "./tenant-rpc.ts";

export const billingErrors = {
  console_required: [403, "Only a signed-in person can raise the monthly cap or auto top-up. Use Settings › Billing in the console."],
  cap_above_self_serve_max: [400, "Monthly caps above $10,000 are set by camelRun support: email support@camelai.com."],
  cap_managed_by_camelrun: [409, "camelRun manages this account's billing. To change the monthly cap, email support@camelai.com."],
  card_action_required: [409, "Confirm this card or save a new one before turning auto top-up back on (Settings › Billing in the console)."],
  card_required: [409, "Save a card first: POST /v2/billing/card, or Settings › Billing in the console."],
  monthly_cap_required: [409, "Auto top-up needs a monthly cap. Set one first."],
  amount_above_monthly_cap: [409, "Auto top-up can't add more than your monthly cap in a month. Lower the amount or raise the cap."],
  auto_top_up_unavailable: [409, "Auto top-up isn't available on this account."],
  billing_settings_unavailable: [503, "Billing settings aren't available on this account yet. Try again later today."],
  card_session_not_found: [404, "No card setup with that session on this account."],
  card_session_incomplete: [409, "Stripe hasn't finished saving this card yet."],
  card_setup_superseded: [409, "A newer card setup replaced this one, so its card wasn't saved."],
  card_not_saveable: [409, "Stripe couldn't identify this card, so auto top-up can't use it. Save a different card."],
  dispute_unresolved: [409, "A payment dispute on this account needs camelRun support before a card can be saved: email support@camelai.com."],
  card_disputed: [409, "This card has a payment dispute, so auto top-up can't use it. Save a different card, or email support@camelai.com."],
  card_not_found: [404, "No card is saved."],
} as const;

export function billingError(code: keyof typeof billingErrors) {
  const [status, message] = billingErrors[code];
  return new ApiError(status, code, message);
}

export function billingRpcError(error: unknown, method: string): never {
  if (isMissingRpcMethod(error, method)) throw billingError("billing_settings_unavailable");
  throw error;
}

export function maskBillingControls(env: Env, controls: BillingControls) {
  if (env.STRIPE_AUTO_TOP_UP !== "on") controls.autoTopUp.available = false;
  return controls;
}

export async function readBillingControls(env: Env, tenantId: string, optional: boolean) {
  try {
    const controls = await getTenantStub(env, tenantId).getBillingControls();
    return maskBillingControls(env, controls);
  } catch (error) {
    if (optional && isMissingRpcMethod(error, "getBillingControls")) return undefined;
    billingRpcError(error, "getBillingControls");
  }
}

export type BillingActor = { kind: "console" | "api_key"; keyId: string; keyPrefix: string };
export const actorLabel = (actor: BillingActor) => actor.kind === "console" ? "console" : `api_key:${actor.keyPrefix}`;

export function invalidBillingInput(message: string): never {
  throw new ApiError(400, "invalid_request", message);
}

export function objectInput(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value)) invalidBillingInput("Expected a JSON object.");
  return value as Record<string, unknown>;
}

export function validateConfirm(value: unknown): boolean | undefined {
  if (value !== undefined && typeof value !== "boolean") invalidBillingInput("`confirm` must be true or false.");
  return value;
}

export function billingPatch(value: unknown): BillingPatch {
  const body = objectInput(value);
  const { monthlyCapUsd } = body;
  const confirm = validateConfirm(body.confirm);
  if (monthlyCapUsd !== undefined) {
    if (typeof monthlyCapUsd !== "number" || !Number.isSafeInteger(monthlyCapUsd) || monthlyCapUsd < 1) invalidBillingInput("`monthlyCapUsd` must be whole dollars from $1 to $10,000.");
    if (monthlyCapUsd > 10000) throw billingError("cap_above_self_serve_max");
  }
  let autoTopUp: BillingPatch["autoTopUp"];
  if (body.autoTopUp !== undefined) {
    const { enabled, thresholdUsd, amountUsd } = objectInput(body.autoTopUp);
    if (enabled !== undefined && typeof enabled !== "boolean") invalidBillingInput("`autoTopUp.enabled` must be true or false.");
    if (thresholdUsd !== undefined && (typeof thresholdUsd !== "number" || !Number.isInteger(thresholdUsd) || thresholdUsd < 1 || thresholdUsd > 1000)) invalidBillingInput("`autoTopUp.thresholdUsd` must be whole dollars from $1 to $1,000.");
    if (amountUsd !== undefined && (typeof amountUsd !== "number" || !Number.isInteger(amountUsd) || amountUsd < 5 || amountUsd > 1000)) invalidBillingInput("`autoTopUp.amountUsd` must be whole dollars from $5 to $1,000.");
    if (enabled === undefined && thresholdUsd === undefined && amountUsd === undefined) invalidBillingInput("Send `enabled`, `thresholdUsd` or `amountUsd` in `autoTopUp`.");
    autoTopUp = { enabled, thresholdUsd, amountUsd };
  }
  if (monthlyCapUsd === undefined && !autoTopUp) invalidBillingInput("Send `monthlyCapUsd` or `autoTopUp`.");
  return { monthlyCapUsd, confirm, autoTopUp };
}
