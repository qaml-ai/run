import { ApiError } from "./types.ts";

export const SELF_SERVE_STARTER_CREDIT_USD = 1;
export const STARTER_CREDIT_MODEL = "azure/gpt-6-luna";

export function isStarterCreditModel(rawModel: string | null | undefined): boolean {
  return rawModel?.trim().toLowerCase() === STARTER_CREDIT_MODEL;
}

export function requestsDefaultModel(model: string | null | undefined): boolean {
  return model == null || model.trim() === "camelrun/default";
}

export interface PlatformBilling {
  balanceUsd: number;
  starterCreditUsd: number;
  monthlyCapUsd: number;
  monthSpendUsd: number;
}

/** Only call for platform-billed work. Media and voice omit model to require cash. */
export function assertPlatformFunds(billing: PlatformBilling | null, model?: string): number {
  if (billing && billing.monthlyCapUsd > 0 && billing.monthSpendUsd >= billing.monthlyCapUsd) {
    throw new ApiError(402, "monthly_cap_exceeded", `Monthly spending cap of $${billing.monthlyCapUsd} reached.`);
  }
  const cash = Math.max(0, billing?.balanceUsd ?? 0);
  const starter = billing?.starterCreditUsd ?? 0;
  const available = cash + (isStarterCreditModel(model) ? starter : 0);
  if (available > 0) return available;
  const reason = starter > 0 ? `Starter credit covers only ${STARTER_CREDIT_MODEL}.` : "Tenant balance is exhausted.";
  throw new ApiError(402, "insufficient_credits", `${reason} Add credits or configure a BYOK provider key.`);
}
