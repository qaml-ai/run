import type { ReactNode } from "react";
import { CartesianGrid, Line, LineChart, Tooltip, XAxis, YAxis } from "recharts";
import {
  ChartKey, ChartTooltipLine, ObsChart, TONES, UsualBand, lineProps, xAxisProps, yAxisProps, type Tone,
} from "@/components/obs/chart";
import { Card } from "@/components/ui/card";
import { formatCount, formatDayLabel, formatDayRange } from "@/lib/time-words";
import type { Daily } from "./data";
import type { GoalPeople } from "./people";
import { Bone, LoadError } from "./parts";
import { plural } from "../usage/words";
import { formatShare, shareChangeWords } from "./words";

type Row = {
  day: string; label: string; people: number | null; reached: number | null; rate: number | null;
  current: number | null; previous: number | null; inRange: boolean;
};

function tooltipText(row: Row) {
  if (row.people === null) return `${row.label} · not counted`;
  if (row.label === "Today") return tooltipText({ ...row, label: "Today so far" });
  if (!row.people) return `${row.label} · no one had a run`;
  if (row.rate === null) return `${row.label} · ${plural(row.reached ?? 0, "person", "people")} reached a goal`;
  return `${row.label} · ${formatShare(row.rate)} of that day's ${plural(row.people, "person", "people")} reached a goal`;
}

function percentTick(ticks: number[]) {
  const whole = ticks.every(t => Math.abs(t * 100 - Math.round(t * 100)) < 1e-9);
  return (value: number) => (value * 100).toFixed(whole ? 0 : 1) + "%";
}

/** A window fitted to the rates with as much room again around them, at least two points, and round gridlines. Like the
 *  mock's 75–100%, it shows a move without stretching a few tenths into a cliff. */
export function rateTicks(values: (number | null)[]) {
  const known = values.filter((v): v is number => v !== null && Number.isFinite(v));
  if (!known.length) return [0, 0.05, 0.1];
  const lo = Math.min(...known);
  const hi = Math.max(...known);
  const pad = Math.max(0.01, (hi - lo) / 2);
  const step = [0.005, 0.01, 0.02, 0.025, 0.05, 0.1, 0.2, 0.25].find(s =>
    Math.ceil((hi + pad) / s - 1e-9) - Math.max(0, Math.floor((lo - pad) / s + 1e-9)) <= 3) ?? 0.25;
  const first = Math.max(0, Math.floor((lo - pad) / step + 1e-9));
  const last = Math.min(Math.ceil((hi + pad) / step - 1e-9), Math.round(1 / step));
  return Array.from({ length: last - first + 1 }, (_, i) => Number(((first + i) * step).toFixed(4)));
}

function Chart({ daily, now, highlight, onPick }: {
  daily: Daily; now: number; highlight?: string[]; onPick: (day: string) => void;
}) {
  const firstIn = daily.days.findIndex(d => d.inRange);
  const rows: Row[] = daily.days.map((d, i) => ({
    day: d.day, label: formatDayLabel(d.day, now), people: d.people, reached: d.reached, rate: d.rate, inRange: d.inRange,
    current: d.inRange ? d.rate : null,
    // The lighter line joins the first day of the range, as one line that changes tone.
    previous: firstIn > 0 && i <= firstIn ? d.rate : null,
  }));
  const ticks = rateTicks([...rows.map(r => r.rate), daily.usual?.low ?? null, daily.usual?.high ?? null]);
  const many = rows.length > 14;
  // Two weeks label every other day back from the last, so labels never crowd at 1280; a month labels every fifth.
  const last = rows.length - 1;
  const tickDays = rows.filter((_, i) => many ? i === last || i % 5 === 0 && i < last - 2 : rows.length <= 10 || (last - i) % 2 === 0)
    .map(r => r.day);
  const square = (tone: string) => ({ cx, cy }: { cx?: number; cy?: number }) =>
    cx == null || cy == null ? <g /> : <rect x={cx - 4} y={cy - 4} width={8} height={8} fill={tone} />;
  const faded = (day: string) => !!highlight?.length && !highlight.includes(day);
  const dot = (tone: string, series: "current" | "previous") => ({ cx, cy, payload }: { cx?: number; cy?: number; payload?: Row }) => {
    if (cx == null || cy == null || !payload || payload[series] == null) return <g />;
    const big = highlight?.includes(payload.day) && series === "current";
    const size = big ? 8 : 6;
    // Today is still filling in (and some goals land a day later): a hollow square, never a settled point.
    const open = payload.label === "Today";
    return <rect x={cx - size / 2 + (open ? 0.75 : 0)} y={cy - size / 2 + (open ? 0.75 : 0)} width={size - (open ? 1.5 : 0)} height={size - (open ? 1.5 : 0)}
      fill={open ? "var(--card)" : tone} stroke={open ? tone : undefined} strokeWidth={open ? 1.5 : undefined} opacity={faded(payload.day) ? 0.35 : 1} />;
  };
  return (
    <ObsChart config={{ current: { color: TONES.ink }, previous: { color: TONES.muted } }} height={176}
      ariaLabel="Share of people who reached a goal, by day">
      <LineChart data={rows} margin={{ top: 8, right: 8, bottom: 0, left: 0 }} className="[&_.recharts-surface]:cursor-pointer"
        onClick={state => {
          const row = rows[Number(state?.activeTooltipIndex)];
          if (row?.inRange) onPick(row.day);
        }}>
        <CartesianGrid vertical={false} strokeDasharray="4 3" />
        <XAxis {...xAxisProps()} dataKey="day" ticks={tickDays} interval={0}
          padding={{ left: 14, right: 14 }}
          tickFormatter={day => formatDayLabel(day, now)} />
        <YAxis {...yAxisProps({ side: "left" })} domain={[ticks[0], ticks.at(-1)!]} ticks={ticks} tickFormatter={percentTick(ticks)} />
        <UsualBand range={daily.usual} />
        <Tooltip content={<ChartTooltipLine<Row> format={tooltipText} />} />
        <Line {...lineProps} dataKey="previous" stroke={TONES.muted} dot={dot(TONES.muted, "previous")} activeDot={square(TONES.muted)} />
        <Line {...lineProps} dataKey="current" strokeOpacity={highlight?.length ? 0.35 : 1}
          dot={dot(TONES.ink, "current")} activeDot={square(TONES.ink)} />
      </LineChart>
    </ObsChart>
  );
}

function Fig({ label, value, note }: { label: string; value: string; note?: string }) {
  return (
    <div className="flex flex-col gap-0.5 py-2 first:pt-0 last:pb-0">
      <dt className="text-muted-foreground text-[13px]/4">{label}</dt>
      <dd className="text-[20px]/6 font-medium tabular-nums">{value}</dd>
      {note && <dd className="text-muted-foreground text-[13px]/[18px]">{note}</dd>}
    </div>
  );
}

/** The middle of the range's known daily shares: what the line shows on an ordinary day. */
function typicalDay(daily?: Daily) {
  const rates = (daily?.days ?? []).filter(d => d.inRange && d.rate !== null).map(d => d.rate!).sort((a, b) => a - b);
  if (rates.length < 2) return undefined;
  const middle = rates.length / 2;
  return rates.length % 2 ? rates[Math.floor(middle)] : (rates[middle - 1] + rates[middle]) / 2;
}

/**
 * The share of people who reached a goal: over the whole range beside the chart, and day by day in it. A person who
 * comes back on several days counts once in the range but on each of their days, so a range's share runs above its
 * days'; the figures say both, so the two never read as one number that disagrees with itself.
 */
export function GoalsReached({ daily, dailyState, totals, totalsState, when, then, now, highlight, onPick }: {
  daily?: Daily; dailyState: { loading: boolean; failed: boolean; retry: () => void };
  totals?: { current: GoalPeople; previous: GoalPeople };
  totalsState: { loading: boolean; failed: boolean; unavailable?: boolean; retry: () => void };
  /** "in the last 7 days", "today", "on Dec 12". */
  when: string;
  then: string; now: number; highlight?: string[]; onPick: (day: string) => void;
}) {
  const previousDays = daily?.days.filter(d => !d.inRange) ?? [];
  const currentDays = daily?.days.filter(d => d.inRange) ?? [];
  const known = daily?.days.filter(d => d.people !== null).length ?? 0;
  const keys: { label: string; tone: Tone }[] = [];
  if (previousDays.length && known) keys.push({ label: formatDayRange(previousDays[0].day, previousDays.at(-1)!.day), tone: "muted" });
  if (previousDays.length && currentDays.length && known) {
    const single = currentDays.length === 1;
    keys.push({ label: single ? formatDayLabel(currentDays[0].day, now) : formatDayRange(currentDays[0].day, currentDays.at(-1)!.day), tone: "ink" });
  }
  if (daily?.usual) keys.push({ label: "Usual range", tone: "faint" });
  const gaps = !!daily && known > 0 && known < daily.days.length;

  let chart: ReactNode;
  if (dailyState.failed) chart = <div className="py-6"><LoadError what="the chart" onRetry={dailyState.retry} /></div>;
  else if (!daily) chart = <Bone className="h-[176px] w-full opacity-50" />;
  else if (!known) {
    chart = (
      <p role="status" className="text-muted-foreground py-6 text-[13px]/5">
        {daily.unavailable ? "Day-by-day numbers can't load right now. Your agents are running normally." : "These days couldn't be counted."}
      </p>
    );
  }
  else chart = <Chart daily={daily} now={now} highlight={highlight} onPick={onPick} />;

  let figures: ReactNode;
  if (totalsState.unavailable) figures = <p role="status" className="text-muted-foreground text-[13px]/5">These figures can't load right now.</p>;
  else if (totalsState.failed) figures = <LoadError what="these figures" onRetry={totalsState.retry} />;
  else if (!totals) figures = <div className="flex w-full flex-col gap-4"><Bone className="h-11 w-3/4" /><Bone className="h-11 w-1/2" /></div>;
  else {
    const { current: c, previous: p } = totals;
    const of = c.eligible === undefined ? undefined
      : `${formatCount(c.reached)} of ${plural(c.eligible, "person", "people")}${c.eligible === c.people ? "" : " your goals apply to"}`;
    const change = shareChangeWords(c.rate, p.rate, then);
    const typical = typicalDay(daily);
    figures = (
      <dl className="w-full divide-y">
        <Fig label="Reached a goal at least once" value={formatShare(c.rate)}
          note={[of && `${of} ${when}`, change].filter(Boolean).join(", ")} />
        {typical !== undefined && <Fig label="On a typical day" value={formatShare(typical)} note="of that day's people" />}
      </dl>
    );
  }

  return (
    <Card className="grid gap-0 py-0 lg:grid-cols-[minmax(0,1fr)_275px] xl:grid-cols-[minmax(0,1fr)_320px]">
      <div className="min-w-0 px-5 pt-4 pb-3">
        <div className="mb-2 flex flex-wrap items-start justify-between gap-x-4 gap-y-1">
          <div>
            <h2 className="text-[15px]/[22px] font-semibold">People who reached a goal</h2>
            <p className="text-muted-foreground text-[13px]/5">Share of each day's people, by day</p>
          </div>
          {keys.length > 0 && <ChartKey items={keys} />}
        </div>
        {chart}
        {gaps && <p className="text-muted-foreground mt-1 text-xs/4">Days left blank couldn't be counted.</p>}
      </div>
      <div className="flex items-start border-t px-5 py-4 lg:border-t-0 lg:border-l lg:pt-[18px]">{figures}</div>
    </Card>
  );
}
