import type { Issue } from "@/lib/client/types";
import type { HomeState } from "@/lib/home-state";
import { formatCount, formatDayLabel, formatElapsed, formatPercent } from "@/lib/time-words";

export function rangePhrases({ range, day, window }: Pick<HomeState, "range" | "day" | "window">) {
  if (day && day !== window.days.at(-1)) {
    const weekday = new Date(window.prevSince).toLocaleDateString("en-US", { weekday: "short" });
    const then = weekday + " " + formatDayLabel(window.prevSince);
    return { now: "on " + formatDayLabel(day), then, thenCard: "on " + then };
  }
  if (day || range === "today") {
    const weekday = new Date(window.prevSince).toLocaleDateString("en-US", { weekday: "long" });
    const then = day ? "this time last " + weekday : "this time yesterday";
    return { now: "today", then, thenCard: "by " + then };
  }
  const days = range === "7d" ? 7 : 30;
  const then = `the previous ${days} days`;
  return { now: `in the last ${days} days`, then, thenCard: "in " + then };
}

export function replyTime(ms: number) {
  return ms < 60_000 ? (ms / 1000).toFixed(ms < 10_000 ? 1 : 0) + "\u00a0sec" : formatElapsed(ms).replace(" ", "\u00a0");
}

export const runsText = (n: number) => formatCount(n) + (n === 1 ? " run" : " runs");
export const peopleText = (n: number) => formatCount(n) + (n === 1 ? " person" : " people");

export function trend(runs: number, previous: number | undefined, then: string, preposition: "on" | "from") {
  if (!previous) return "";
  const change = Math.round((runs - previous) / previous * 100);
  if (!change) return ", about the same as " + then;
  return `, ${change > 0 ? "up" : "down"} ${formatPercent(Math.abs(change) / 100)} ${preposition} ${then}`;
}

export function compareRates(rate: number, previous: number | undefined, then: string, digits = 0) {
  if (previous == null) return "";
  const from = formatPercent(previous, digits);
  if (formatPercent(rate, digits) === from) return ", the same as " + then;
  return `, ${rate > previous ? "up" : "down"} from ${from}`;
}

export function issuePhrase({ layer, category, toolName }: Pick<Issue, "layer" | "category" | "toolName">) {
  const word = category === "timeout" ? "timeout" : category === "rate_limit" ? "rate limit" :
    ["provider_error", "upstream_unavailable", "model_unavailable"].includes(category) ? "provider error" : "error";
  return { subject: toolName || (layer === "api" ? "API" : layer), category: word };
}

export function monthlyPace(monthSpend: number, now: number) {
  const date = new Date(now);
  const year = date.getUTCFullYear();
  const month = date.getUTCMonth();
  const start = Date.UTC(year, month, 1);
  if (date.getUTCDate() < 3) return;
  const elapsed = (now - start) / (Date.UTC(year, month + 1, 1) - start);
  return Math.round(monthSpend / elapsed);
}

export const wholeDollars = (n: number) => "$" + formatCount(Math.round(n));
