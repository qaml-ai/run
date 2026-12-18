import { useId, useMemo } from "react";
import { ActivityGrid, ActivityLegend } from "@/components/obs/activity-grid";
import { Skeleton } from "@/components/ui/skeleton";
import { useActivity } from "@/lib/client/agents";
import { isAnalyticsUnavailable } from "@/lib/client/request";
import { formatDayLabel } from "@/lib/time-words";
import { cn } from "@/lib/utils";

/** The calendar's limit: the week of the session's first day, or this many weeks back. */
const WEEKS = 26;

/** Since the session's first day (clipped to the last 26 weeks), read once per visit. */
function useCalendarWindow(createdAt: number) {
  return useMemo(() => {
    const now = Date.now();
    const today = new Date(now);
    const earliest = +new Date(today.getFullYear(), today.getMonth(), today.getDate() - today.getDay() - (WEEKS - 1) * 7);
    const created = new Date(createdAt);
    const first = +new Date(created.getFullYear(), created.getMonth(), created.getDate());
    return { since: Math.max(first, earliest), until: now, clipped: first < earliest };
  }, [createdAt]);
}

/**
 * Runs a day, as mock F's small calendar beside the conversation: a day with runs is shaded, red when one failed.
 * Clicking a day with runs jumps the conversation to its first run (`onPickDay`). Nothing shows for a session that
 * hasn't run yet; when analytics can't answer, the card says so rather than showing empty days.
 */
export function RunsCalendar({ sessionId, createdAt, onPickDay, className }: {
  sessionId: string;
  createdAt: number;
  /** A day with runs, as local YYYY-MM-DD. */
  onPickDay: (date: string) => void;
  className?: string;
}) {
  const titleId = useId();
  const window = useCalendarWindow(createdAt);
  const activity = useActivity({ session: sessionId, since: window.since, until: window.until });
  const data = activity.data;

  if (data && !data.runs) return null;

  let body;
  if (activity.error) {
    body = (
      <p className="text-muted-foreground mt-2 text-[13px]/5">
        {isAnalyticsUnavailable(activity.error) ? "Runs a day can't load right now." : "Runs a day couldn't load. Reload the page to try again."}
      </p>
    );
  } else if (!data) {
    // About a two-week calendar and its legend, so the card barely moves when they arrive.
    body = <Skeleton className="mt-3 h-[112px] w-full" />;
  } else {
    body = (
      <>
        <div className="mt-3">
          <ActivityGrid
            days={data.days}
            span="6-months"
            label="Runs a day in this session"
            recordedSince={data.recordedSince}
            // No picked outline: the grid draws it like today's, and the run it jumps to is tinted already.
            onPickDay={onPickDay}
          />
        </div>
        <div className="mt-3"><ActivityLegend span="6-months" /></div>
        {!data.complete && <p className="text-muted-foreground mt-2 text-xs/4">Some runs couldn't be counted, so a few days may read low.</p>}
      </>
    );
  }

  return (
    <section aria-labelledby={titleId} className={cn("bg-card border p-4", className)}>
      <div className="flex items-baseline justify-between gap-3">
        <h2 id={titleId} className="text-sm/5 font-semibold">Runs a day</h2>
        <span className="text-muted-foreground text-xs/4">{window.clipped ? "Last 6 months" : `Since ${formatDayLabel(createdAt)}`}</span>
      </div>
      {body}
    </section>
  );
}
