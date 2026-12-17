import { rangeWindow, type Range } from "@/lib/home-state";
import type { DailyQuery } from "./data";

const two = (n: number) => String(n).padStart(2, "0");

/** Calendar arithmetic on local `YYYY-MM-DD` days, never multiples of 24 hours. */
export function shiftDay(ymd: string, offset: number) {
  const [y, m, d] = ymd.split("-").map(Number);
  const date = new Date(y, m - 1, d + offset);
  return `${date.getFullYear()}-${two(date.getMonth() + 1)}-${two(date.getDate())}`;
}

const span = (last: string, length: number) => Array.from({ length }, (_, i) => shiftDay(last, i - length + 1));

/**
 * The days the Goals reached chart draws for a range, whatever day is picked. Last 7 days shows the 7 days before it,
 * lighter; Today shows the 6 days before it as context; Last 30 days shows only its own days. The usual range comes
 * from the 28 days before the range.
 */
export function chartQuery(range: Range, now: number, agent?: string): DailyQuery {
  const { days: inRange, until } = rangeWindow(range, now);
  const first = inRange[0];
  const before = range === "7d" ? 7 : range === "today" ? 6 : 0;
  const days = [...span(shiftDay(first, -1), before), ...inRange];
  return { days, inRange, until, usualDays: span(shiftDay(first, -1), 28), agent };
}
