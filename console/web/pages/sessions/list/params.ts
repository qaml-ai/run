import { ranges, rangeWindow, type Range } from "@/lib/home-state";
import { formatCount, formatDayLabel } from "@/lib/time-words";
import { parseShow, type Show } from "../model";

/** The list's filters, all in the URL: `?q=`, `?show=`, `?agent=`, `?channel=`, and a window from `?day=` or `?range=`. */
export type ListParams = { q: string; show: Show; agent?: string; channel?: string; day?: string; range?: Range };
export const LIST_KEYS = ["q", "show", "agent", "channel", "day", "range"] as const;

const two = (n: number) => String(n).padStart(2, "0");
const ymd = (date: Date) => `${date.getFullYear()}-${two(date.getMonth() + 1)}-${two(date.getDate())}`;

/** A real calendar day as YYYY-MM-DD, or nothing. */
function validDay(value: string | null): string | undefined {
  if (!value || !/^\d{4}-\d{2}-\d{2}$/.test(value)) return;
  const [y, m, d] = value.split("-").map(Number);
  return ymd(new Date(y, m - 1, d)) === value ? value : undefined;
}

export function readParams(search: string): ListParams {
  const query = new URLSearchParams(search);
  const range = ranges.find(value => value === query.get("range"));
  return {
    q: query.get("q") ?? "",
    show: parseShow(query.get("show")),
    agent: query.get("agent") || undefined,
    channel: query.get("channel") || undefined,
    day: validDay(query.get("day")),
    range,
  };
}

/** The list's URL with some filters changed; anything else in the query (an open drawer) stays. */
export function listHref(search: string, next: Partial<ListParams>): string {
  const query = new URLSearchParams(search);
  const merged = { ...readParams(search), ...next };
  for (const key of LIST_KEYS) query.delete(key);
  if (merged.q) query.set("q", merged.q);
  if (merged.show !== "all") query.set("show", merged.show);
  if (merged.agent) query.set("agent", merged.agent);
  if (merged.channel) query.set("channel", merged.channel);
  if (merged.day) query.set("day", merged.day);
  else if (merged.range) query.set("range", merged.range);
  return query.size ? `sessions?${query}` : "sessions";
}

/**
 * The window the list is narrowed to: one local day (it wins over a range) or a range ending now, half-open. `when`
 * finishes "69 sessions ran …" and "jordan didn't run …"; `chip` is the removable "Showing Dec 12".
 */
export type ListWindow = { since: number; until: number; when: string; chip: string; clears: "day" | "range" };

export function listWindow({ day, range }: Pick<ListParams, "day" | "range">, now: number): ListWindow | undefined {
  if (day) {
    const [y, m, d] = day.split("-").map(Number);
    const label = formatDayLabel(day, now);
    const today = label === "Today";
    return {
      since: +new Date(y, m - 1, d), until: +new Date(y, m - 1, d + 1),
      when: today ? "today" : `on ${label}`, chip: today ? "Showing today" : `Showing ${label}`, clears: "day",
    };
  }
  if (!range) return;
  const { since } = rangeWindow(range, now);
  const when = { today: "today", "7d": "in the last 7 days", "30d": "in the last 30 days" }[range];
  const chip = { today: "today", "7d": "last 7 days", "30d": "last 30 days" }[range];
  return { since, until: now, when, chip: `Showing ${chip}`, clears: "range" };
}

export const countSessions = (n: number) => (n === 1 ? "1 session" : `${formatCount(n)} sessions`);
