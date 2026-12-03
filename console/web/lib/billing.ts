import type { Billing } from "@/lib/api";
import { formatDay } from "@/lib/format";

/** Whole dollars typed into a field, or undefined: "50" is 50; "", "5.5", "-1" and "1e3" are not. */
export function wholeDollars(text: string): number | undefined {
  const trimmed = text.replace(/[ ,]/g, "");
  return /^\d+(?:\.0*)?$/.test(trimmed) ? Number(trimmed) : undefined;
}

/** The 1st of next month (UTC), when the monthly cap starts over: "Jan 1". */
export function nextMonthStart(now = Date.now()) {
  const date = new Date(now);
  const first = new Date(Date.UTC(date.getUTCFullYear(), date.getUTCMonth() + 1, 1));
  return formatDay(first.toISOString().slice(0, 10));
}

/** This month's spend has reached a self-serve account's cap: new runs cannot start until the 1st. */
export const capReached = (billing: Billing, spendUsd = billing.monthSpendUsd) =>
  !!billing.monthlyCapControl?.selfServe && billing.monthlyCapUsd > 0 && spendUsd !== undefined && spendUsd >= billing.monthlyCapUsd;
