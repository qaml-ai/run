import type { ReactNode } from "react";
import type { HomeState } from "@/lib/home-state";
import { weekdayLabel } from "./words";

/** "in the last 7 days", "today", "on Fri Dec 12": the range as the end of a sentence. */
export function rangeWords({ range, day, window }: HomeState) {
  if (day) return day === window.days.at(-1) ? "today" : "on " + weekdayLabel(day);
  return range === "today" ? "today" : "in the " + window.label.toLowerCase();
}

/** The runs list's filter for a time span, keeping the agent filter. */
export function runsFilter(since: number, until: number, agent?: string, extra: Record<string, string> = {}) {
  const query = new URLSearchParams({ ...extra, since: String(since), until: String(until) });
  if (agent) query.set("agent", agent);
  return query.toString();
}

/** A local calendar day's half-open bounds, by calendar arithmetic. */
export function dayBounds(day: string) {
  const start = new Date(day + "T00:00:00");
  return { since: +start, until: +new Date(start.getFullYear(), start.getMonth(), start.getDate() + 1) };
}

/** A section title with its controls at the right. */
export function SectionHead({ title, description, children }: { title: string; description?: ReactNode; children?: ReactNode }) {
  return (
    <div className="mb-3 flex flex-wrap items-end justify-between gap-3">
      <div className="flex min-w-0 flex-col gap-0.5">
        <h2 className="text-base/6 font-semibold">{title}</h2>
        {description && <p className="text-muted-foreground text-[13px]/5">{description}</p>}
      </div>
      {children}
    </div>
  );
}
