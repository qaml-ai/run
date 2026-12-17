import { describeNext, localTimeZone } from "@/pages/agent/schedule-text";
import type { SessionSchedule } from "@/lib/client/types";
import { formatCount, formatElapsed } from "@/lib/time-words";

/** A run's length: "0.4s", "65s" under two minutes, then "3 min", "2 hr". */
export function runDuration(ms: number): string {
  if (ms < 1_000) return `${(Math.max(ms, 0) / 1_000).toFixed(1)}s`;
  if (ms < 120_000) return `${Math.round(ms / 1_000)}s`;
  return formatElapsed(ms);
}

/** A tool's error reads on after its name: "timed out after 30s". Acronyms keep their case ("HTTP 500"). */
export function lowerFirst(text: string): string {
  return /^\p{Lu}\p{Ll}/u.test(text) ? text.charAt(0).toLowerCase() + text.slice(1) : text;
}

export const plural = (count: number, one: string, many: string) => `${formatCount(count)} ${count === 1 ? one : many}`;

/** "All of Ben's sessions"; an email or handle doesn't take a possessive well. */
export const allSessionsLabel = (name: string | undefined) =>
  name && !/[@\s]/.test(name) ? `All of ${name}'s sessions` : "All of this person's sessions";

/** A job's next run, in the reader's own time: "Tue, Dec 15 · 2:00 AM UTC". */
export function nextRunWords(schedules: readonly SessionSchedule[]): string | undefined {
  const schedule = schedules.find(s => s.enabled);
  return schedule?.nextDueAt ? describeNext(schedule.nextDueAt, localTimeZone()) : undefined;
}
