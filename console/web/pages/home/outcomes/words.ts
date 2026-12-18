import { runsDrawerValue } from "@/components/obs/drawers/runs-filter";
import type { Goal, RunFilters } from "@/lib/client/types";
import type { HomeState } from "@/lib/home-state";
import { formatChange, formatPercent } from "@/lib/time-words";

/** A goal's "how it's counted", as text runs. Code parts render in mono. */
export type Words = (string | { code: string })[];

function eventWindow(ms = 86_400_000) {
  const hours = ms / 3_600_000;
  if (hours >= 48 && hours % 24 === 0) return `${hours / 24} days`;
  if (Number.isInteger(hours)) return hours === 1 ? "1 hour" : `${hours} hours`;
  const minutes = ms / 60_000;
  if (Number.isInteger(minutes)) return minutes === 1 ? "1 minute" : `${minutes} minutes`;
  return `${ms / 1000} seconds`;
}

export function goalHow(goal: Goal): Words {
  const m = goal.matcher;
  switch (m.kind) {
    case "tool_step": {
      const words: Words = [{ code: m.tool }, " succeeds"];
      if (m.argConditions?.length || m.outputConditions?.length) words.push(", with conditions");
      return words;
    }
    case "customer_event": {
      const words: Words = ["Your event ", { code: m.event }, " within " + eventWindow(m.windowMs)];
      if (m.propertyConditions?.length) words.push(", with conditions");
      return words;
    }
    case "run_status":
      return [{ completed: "The run completes", failed: "The run fails", cancelled: "The run is stopped" }[m.status]];
    case "rubric_outcome": {
      const result = {
        satisfied: "satisfied", needs_revision: "needs revision", max_iterations_reached: "out of tries", failed: "failed",
      }[m.result ?? "satisfied"];
      return m.outcomeId ? ["Rubric ", { code: m.outcomeId }, " says ", result] : ["The rubric says ", result];
    }
  }
}

export function wordsText(words: Words): string {
  return words.map(part => typeof part === "string" ? part : part.code).join("");
}

type PeriodState = Pick<HomeState, "range" | "day">;
const days = { "7d": "7 days", "30d": "30 days", "90d": "90 days" };

export function periodWords({ range, day }: PeriodState, now = Date.now()): string {
  if (!day) return range === "today" ? "today" : "in the last " + days[range];
  const picked = new Date(day + "T00:00:00");
  if (picked.toDateString() === new Date(now).toDateString()) return "today";
  return "on " + picked.toLocaleDateString("en-US", { month: "short", day: "numeric" });
}

function previousWeekday(day: string) {
  const date = new Date(day + "T00:00:00");
  date.setDate(date.getDate() - 7);
  return date.toLocaleDateString("en-US", { weekday: "short", month: "short", day: "numeric" }).replace(",", "");
}

export function thenWords({ range, day }: PeriodState): string {
  if (day) return "on " + previousWeekday(day);
  return range === "today" ? "yesterday by this time" : "in the previous " + days[range];
}

export function vsWords({ range, day }: PeriodState): string {
  if (day) return "vs " + previousWeekday(day);
  return range === "today" ? "vs yesterday" : "vs previous " + days[range];
}

export function formatRate(rate: number | null): string {
  return rate === null ? "–" : formatPercent(rate, 1);
}

export function rateChange(current: number | null, previous: number | null): {
  arrow: "↓" | "↑" | null; text: string;
} | null {
  if (current === null || previous === null) return null;
  // Subtracting two rates can put a half-tenth just below the rounding boundary.
  const points = Math.round((Math.abs(current - previous) + Number.EPSILON) * 1000) / 10;
  if (points === 0) return { arrow: null, text: "Same" };
  return { arrow: current > previous ? "↑" : "↓", text: points === 1 ? "1 pt" : `${points} pts` };
}

export function rateChangeWords(current: number | null, previous: number | null, then: string): string | undefined {
  if (current === null || previous === null) return undefined;
  const from = formatRate(previous);
  if (formatRate(current) === from) return "same as " + then;
  return `${current > previous ? "up" : "down"} from ${from} ${then}`;
}

/** A share of people, in whole percents ("62%"), the way Overview says it. */
export function formatShare(rate: number | null | undefined): string {
  return rate == null ? "–" : formatPercent(rate);
}

/** "down from 66% in the previous 7 days", for a share of people. Nothing when either side is unknown. */
export function shareChangeWords(current: number | null | undefined, previous: number | null | undefined, then: string): string | undefined {
  if (current == null || previous == null) return undefined;
  const from = formatShare(previous);
  if (formatShare(current) === from) return "same as " + then;
  return `${current > previous ? "up" : "down"} from ${from} ${then}`;
}

/** A change in a share of people, in whole points between the two shares as shown: "↓ 4 pts", "Same". */
export function shareChange(current: number | null | undefined, previous: number | null | undefined): {
  arrow: "↓" | "↑" | null; text: string;
} | null {
  if (current == null || previous == null) return null;
  const points = Math.round(current * 100) - Math.round(previous * 100);
  if (points === 0) return { arrow: null, text: "Same" };
  const size = Math.abs(points);
  return { arrow: points > 0 ? "↑" : "↓", text: size === 1 ? "1 pt" : `${size} pts` };
}

export function countChangeWords(current: number, previous: number, then: string): string {
  return formatChange(current, previous, { kind: "count", then });
}

/**
 * The runs drawer's value, from the one serializer in `runs-filter.ts`. Kept under this name only for the goal drawer,
 * which still imports it; new code calls `openRuns()` or `runsDrawerValue()` directly.
 */
export const runsValue = ({ status, limit: _, ...filters }: RunFilters): string =>
  runsDrawerValue({ ...filters, ...(status !== undefined && { status: [status].flat() }) });
