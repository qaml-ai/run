import { starterCreditRefusal } from "./funding-guard.ts";
import { ApiError } from "./types.ts";

export { starterCreditRefusal };

export const SELF_SERVE_STARTER_CREDIT_USD = 1;
export const STARTER_CREDIT_MODEL = "azure/gpt-6-luna";

export function isStarterCreditModel(rawModel: string | null | undefined): boolean {
  return rawModel?.trim().toLowerCase() === STARTER_CREDIT_MODEL;
}

export function requestsDefaultModel(model: string | null | undefined): boolean {
  const trimmed = model?.trim();
  return !trimmed || trimmed === "camelrun/default";
}

export interface PlatformBilling {
  balanceUsd: number;
  starterCreditUsd: number;
  monthlyCapUsd: number;
  monthSpendUsd: number;
  /** `internal`: one of camelAI's own products. Absent: prepaid. */
  billingMode?: "prepaid" | "internal";
  /** Internal tenants only: the cap refuses work (an operator set it with confirm) instead of only alerting. */
  hardMonthlyCap?: boolean;
}

/**
 * Internal billing: the tenant's own `billingMode`, or one of the configured first-party reserve tenants
 * (`BUILDER_CUTOVER_CREDIT_TENANT_ID`, `APP_RUNTIME_CREDIT_TENANT_IDS`). Both are explicit; nothing is inferred.
 */
export function isInternalBilling(billing: Pick<PlatformBilling, "billingMode"> | null | undefined, configuredFirstParty = false): boolean {
  return configuredFirstParty || billing?.billingMode === "internal";
}

/** Whether a tenant runs solely on starter credit (no cash balance, positive starter credit, not internal billing). */
export function isStarterOnlyBilling(billing: PlatformBilling | null | undefined, configuredFirstParty = false): boolean {
  return Boolean(billing) && (billing?.balanceUsd ?? 0) <= 0 && (billing?.starterCreditUsd ?? 0) > 0 && !isInternalBilling(billing, configuredFirstParty);
}

/** Resolves an omitted preset model to the tenant's starter-aware default when the account has only starter credit. */
export async function resolveStarterPresetModel(opts: {
  explicitModel?: string;
  configuredFirstParty: boolean;
  getProfile?: () => Promise<(PlatformBilling & { defaultModel?: string; effectiveDefaultModel?: string; starterCreditModel?: string }) | null>;
}): Promise<string | undefined> {
  if (opts.explicitModel || typeof opts.getProfile !== "function") return opts.explicitModel;
  const profile = await opts.getProfile();
  if (!isStarterOnlyBilling(profile, opts.configuredFirstParty)) return undefined;
  return profile!.effectiveDefaultModel ?? profile!.starterCreditModel ?? profile!.defaultModel ?? STARTER_CREDIT_MODEL;
}

/** Whether the monthly cap refuses work: always for prepaid tenants, only with a hard cap for internal ones. */
export function monthlyCapEnforced(billing: PlatformBilling | null | undefined, configuredFirstParty = false): boolean {
  if ((billing?.monthlyCapUsd ?? 0) <= 0) return false;
  return !isInternalBilling(billing, configuredFirstParty) || billing?.hardMonthlyCap === true;
}

/**
 * Only call for platform-billed work. Media and voice omit model to require cash.
 *
 * Prepaid tenants need cash (or, for Luna only, starter credit; BYOK runs use starter credit for agent time and VM,
 * see `assertByokInfraFunds`) and headroom under their monthly cap. Internal tenants
 * (`isInternalBilling`) are never refused for balance, and their cap only alerts unless an operator made it hard.
 */
export function assertPlatformFunds(billing: PlatformBilling | null, model?: string, configuredFirstParty = false): number {
  const cap = billing?.monthlyCapUsd ?? 0;
  const monthlyRemaining = monthlyCapEnforced(billing, configuredFirstParty)
    ? Math.max(0, cap - (billing?.monthSpendUsd ?? 0))
    : Infinity;
  if (monthlyRemaining === 0) {
    throw new ApiError(402, "monthly_cap_exceeded", `Monthly spending cap of $${cap} reached.`);
  }
  if (isInternalBilling(billing, configuredFirstParty)) return monthlyRemaining;
  const cash = Math.max(0, billing?.balanceUsd ?? 0);
  const starter = billing?.starterCreditUsd ?? 0;
  const available = cash + (isStarterCreditModel(model) ? starter : 0);
  if (available > 0) return Math.min(available, monthlyRemaining);
  if (starter > 0) {
    throw new ApiError(402, "insufficient_credits", starterCreditRefusal(starter, model, STARTER_CREDIT_MODEL), {
      starterCreditModel: STARTER_CREDIT_MODEL,
    });
  }
  throw new ApiError(402, "insufficient_credits", "Tenant balance is exhausted. Add credits or configure a BYOK provider key.");
}
