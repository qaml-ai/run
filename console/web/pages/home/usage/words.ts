import type { HomeState } from "@/lib/home-state";
import { navigate, usePath, useSearch } from "@/lib/router";
import { formatCount, formatDayLabel, formatPercent, formatSpend } from "@/lib/time-words";
import type { UsualRange } from "@/lib/usual-range";

const weekday = new Intl.DateTimeFormat("en-US", { weekday: "short", month: "short", day: "numeric" });
const local = (ymd: string) => new Date(ymd + "T00:00:00");
const ymd = (date: Date) =>
  `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, "0")}-${String(date.getDate()).padStart(2, "0")}`;

/** "Fri, Dec 5" without the comma, as the mock writes it: "Fri Dec 5". */
export const weekdayLabel = (day: string) => weekday.format(local(day)).replace(",", "");

/** How the current period and its comparison read, following the range and a picked day (mock F, ROUND5 C). */
export function periodWords({ range, day, window }: HomeState) {
  const today = window.days.at(-1)!;
  if (day) {
    const before = new Date(local(day));
    before.setDate(before.getDate() - 7);
    const then = weekdayLabel(ymd(before)) + (day === today ? " by this time" : "");
    return {
      label: day === today ? "Today so far" : weekdayLabel(day),
      then: "on " + then,
      column: "vs " + weekdayLabel(ymd(before)),
    };
  }
  if (range === "today") return { label: "Today so far", then: "yesterday by this time", column: "vs yesterday by now" };
  if (range === "30d") return { label: "Last 30 days", then: "in the previous 30 days", column: "vs previous 30 days" };
  return { label: "Last 7 days", then: "in the previous 7 days", column: "vs previous 7 days" };
}

/** "Dec 1–7" for the chart key. */
export function spanLabel(days: string[], now?: number) {
  if (!days.length) return "";
  if (days.length === 1) return formatDayLabel(days[0], now);
  const first = local(days[0]);
  const last = local(days.at(-1)!);
  const short = new Intl.DateTimeFormat("en-US", { month: "short", day: "numeric" });
  return first.getMonth() === last.getMonth()
    ? `${short.format(first)}–${last.getDate()}`
    : `${short.format(first)}–${short.format(last)}`;
}

/** The change in a table cell: "↑ 12%", "↓ 3%", "0%", or "New" when there was nothing before. */
export function changeCell(current: number, previous: number | null | undefined) {
  if (previous == null || (previous === 0 && current > 0)) return { text: "New", direction: "new" as const };
  if (previous === 0) return { text: "Same", direction: "same" as const };
  const percent = Math.round(((current - previous) / previous) * 100);
  if (percent === 0) return { text: "Same", direction: "same" as const };
  return { text: `${Math.abs(percent)}%`, direction: percent > 0 ? "up" as const : "down" as const };
}

/**
 * The usual range in words. Counts are exact. Money rounds inward to whole dollars, so a day flagged as outside the
 * range always reads as outside it.
 */
export function usualWords(range: UsualRange, kind: "count" | "money") {
  if (kind === "money") {
    const whole = (n: number) => formatSpend(n).replace(/\.00$/, "");
    const low = Math.ceil(range.low);
    const high = Math.floor(range.high);
    // A band narrower than a dollar keeps its cents rather than collapse to one figure.
    if (low >= high) return `${formatSpend(range.low)}–${formatSpend(range.high)}`;
    return `${whole(low)}–${whole(high)}`;
  }
  return `${formatCount(range.low)}–${formatCount(range.high)}`;
}

/** Durations at the precision the percentile buckets keep: 6.0s, 31s, 2.5 min, 12 min. */
export function formatDurationShort(ms: number | null | undefined) {
  if (ms == null) return undefined;
  if (ms < 10_000) return `${(Math.floor(ms / 100) / 10).toFixed(1)}s`;
  if (ms < 100_000) return `${Math.floor(ms / 1000)}s`;
  if (ms < 600_000) return `${(Math.floor(ms / 6000) / 10).toFixed(1)} min`;
  return `${Math.floor(ms / 60_000)} min`;
}

/** A share of a whole: "82%", "<1%" for a sliver, "0%" for nothing. */
export function shareWords(part: number, whole: number) {
  if (!whole || !part) return "0%";
  const share = part / whole;
  if (share > 0 && share < 0.005) return "<1%";
  return formatPercent(share);
}

export function plural(n: number, one: string, many: string) {
  return `${formatCount(n)} ${n === 1 ? one : many}`;
}

/** The short model id: "claude-sonnet-4-5" for "anthropic/claude-sonnet-4-5". */
export const shortModel = (id: string) => id.split("/").pop() || id;

/** A view or option kept in the URL, so Back undoes it and the link can be shared. */
export function useUrlOption<T extends string>(name: string, values: readonly T[], fallback: T) {
  const path = usePath();
  const search = useSearch();
  const raw = new URLSearchParams(search).get(name) as T | null;
  const value = raw && values.includes(raw) ? raw : fallback;
  const set = (next: T) => {
    const query = new URLSearchParams(search);
    if (next === fallback) query.delete(name);
    else query.set(name, next);
    navigate(path + (query.size ? "?" + query : "") + location.hash, { replace: true });
  };
  return [value, set] as const;
}

type Day = { day: string; inRange: boolean; isToday: boolean };

/** "Dec 12", "Dec 12–Today" for consecutive days, "Dec 12 and Today" for two apart, else first–last. */
export function daysLabel(days: Day[], all: Day[]) {
  const label = (d: Day) => formatDayLabel(d.day);
  if (days.length === 1) return label(days[0]);
  const consecutive = days.every((d, i) => i === 0 || all.indexOf(d) === all.indexOf(days[i - 1]) + 1);
  if (!consecutive && days.length === 2) return `${label(days[0])} and ${label(days[1])}`;
  return `${label(days[0])}–${label(days.at(-1)!)}`;
}

/**
 * When most of a range sits outside the usual range, the range itself has moved and the headline says by how much.
 * Days far above the rest of the range still stand out: at least 1.5 times its middle full day.
 */
export function spikes<T extends Day>(days: T[], value: (day: T) => number) {
  const full = days.filter(day => day.inRange && !day.isToday);
  const sorted = full.map(value).sort((a, b) => a - b);
  const middle = sorted[Math.ceil(sorted.length / 2) - 1] ?? 0;
  if (middle <= 0) return [];
  return full.filter(day => value(day) >= middle * 1.5)
    .sort((a, b) => value(b) - value(a)).slice(0, 3)
    .map(day => ({ day, times: Math.round((value(day) / middle) * 10) / 10 }));
}
