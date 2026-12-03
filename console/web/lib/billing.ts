import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import type { Billing } from "@/lib/api";
import { formatDay } from "@/lib/format";

const decodeWholeDollars = Schema.decodeUnknownOption(
  Schema.String.check(Schema.isPattern(/^\d+(?:\.0*)?$/)).pipe(Schema.decodeTo(Schema.NumberFromString)),
);

/** Whole dollars typed into a field, or undefined: "50" is 50; "", "5.5", "-1" and "1e3" are not. */
export function wholeDollars(text: string): number | undefined {
  return Option.getOrUndefined(decodeWholeDollars(text.replace(/[ ,]/g, "")));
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
