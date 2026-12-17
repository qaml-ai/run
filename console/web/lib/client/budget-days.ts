import { creditUsage } from "@/components/billing-banner";
import type { Billing } from "../api";
import type { Budget } from "./types";

/** Keep the cap's full spend separate from charges to the balance shown in Billing. */
export function budgetDays(billing: Pick<Billing, "balanceUsd" | "starterCreditUsd" | "starterCreditModel" | "usage">): Budget["days"] {
  const daily = new Map<string, number>();
  const credit = new Map<string, number>();
  for (const { day, costUsd } of billing.usage) daily.set(day, (daily.get(day) ?? 0) + costUsd);
  for (const { day, costUsd } of creditUsage(billing)) credit.set(day, (credit.get(day) ?? 0) + costUsd);
  return [...daily.keys()].sort().map(day => {
    const spendUsd = daily.get(day)!;
    const creditSpendUsd = credit.get(day) ?? 0;
    return { day, spendUsd, ...(creditSpendUsd !== spendUsd && { creditSpendUsd }) };
  });
}
