import { useMemo } from "react";
import { ActivityGrid, ActivityLegend, missedDays, ymd } from "@/components/obs/activity-grid";
import { Skeleton } from "@/components/ui/skeleton";
import { useActivity } from "@/lib/client/agents";
import { isAnalyticsUnavailable } from "@/lib/client/request";
import { openDrawer } from "@/lib/drawers";
import { formatCount, formatDayLabel } from "@/lib/time-words";

const listDates = (dates: string[]) => {
  const labels = dates.map(date => formatDayLabel(date));
  return labels.length < 3 ? labels.join(" and ") : `${labels.slice(0, -1).join(", ")} and ${labels.at(-1)}`;
};

/**
 * A year of runs a day, Monday-first weeks ending this week. A day opens its runs. Days a new setup first ran carry a
 * diamond. When the Versions notice already says analytics is down, the card steps aside instead of repeating it.
 */
export function ActivityCard({ agent, now, marks, covered }: {
  agent: string; now: number; marks?: Record<string, string>; covered?: boolean;
}) {
  const window = useMemo(() => {
    const today = new Date(now);
    const monday = new Date(today.getFullYear(), today.getMonth(), today.getDate() - ((today.getDay() + 6) % 7) - 52 * 7);
    return { since: +monday, until: now };
  }, [now]);
  const activity = useActivity({ agent, ...window });
  const data = activity.data;
  const missed = data ? missedDays(data.days, data.recordedSince) : [];
  // Said only when whole days of the year before recording began are blank.
  const recordedLate = data?.recordedSince && ymd(new Date(data.recordedSince)) > ymd(new Date(window.since)) ? data.recordedSince : undefined;

  function openDay(date: string) {
    const [y, m, d] = date.split("-").map(Number);
    const since = +new Date(y, m - 1, d);
    const until = Math.min(+new Date(y, m - 1, d + 1), now);
    openDrawer("runs", new URLSearchParams({ agent, since: String(since), until: String(until) }).toString());
  }

  if (covered && activity.error && isAnalyticsUnavailable(activity.error)) return null;
  let body;
  if (activity.error) {
    body = (
      <p className="text-muted-foreground mt-3 text-[13px]/5">
        {isAnalyticsUnavailable(activity.error)
          ? "Run analytics isn't answering right now, so this calendar can't be drawn."
          : "This calendar couldn't load. Reload the page to try again."}
      </p>
    );
  } else if (!data) {
    body = <Skeleton className="mt-4 h-[132px] w-full" />;
  } else {
    body = (
      <>
        <div className="mt-3.5">
          <ActivityGrid days={data.days} span="year" label={`${agent}'s runs a day, last 12 months`}
            recordedSince={data.recordedSince} onPickDay={openDay} marks={marks} />
        </div>
        {(recordedLate || missed.length > 0) && (
          <div className="text-muted-foreground mt-4 grid gap-1 text-[13px]/[18px]">
            {missed.length > 0 && <p>Didn't run on {listDates(missed)}. A steady job shows as one even shade.</p>}
            {recordedLate && <p>Runs are recorded from {formatDayLabel(recordedLate, now)}.</p>}
          </div>
        )}
      </>
    );
  }

  return (
    <div className="bg-card mt-4 border p-5">
      <div className="flex items-start justify-between gap-3">
        <div>
          <h2 className="text-[15px]/[22px] font-semibold">Runs a day, last 12 months</h2>
          {!activity.error && (
            <p className="text-muted-foreground mt-0.5 min-h-[18px] text-[13px]/[18px]">
              {data && `${formatCount(data.runs)} ${data.runs === 1 ? "run" : "runs"}. Click a day to see its runs.`}
            </p>
          )}
        </div>
        {data && <div className="pt-1"><ActivityLegend span="year" marked={marks && Object.keys(marks).length ? "New setup" : undefined} /></div>}
      </div>
      {body}
    </div>
  );
}
