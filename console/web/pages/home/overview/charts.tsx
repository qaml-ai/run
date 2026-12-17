import { Bar, BarChart, CartesianGrid, Line, LineChart, XAxis, YAxis, type BarRectangleItem, type DotItemDotProps } from "recharts";
import {
  ChartKey, ChartTooltipLine, ObsChart, TONES, UsualBand, activePoint, barProps, gridProps, lineProps, niceTicks, squarePoint, xAxisProps, yAxisProps,
} from "@/components/obs/chart";
import { ChartTooltip } from "@/components/ui/chart";
import type { HomeState } from "@/lib/home-state";
import { navigate } from "@/lib/router";
import { formatCount, formatDayLabel, formatPercent, formatSpend } from "@/lib/time-words";
import { formatUsual, type UsualRange } from "@/lib/usual-range";
import type { Daily } from "./daily";
import { peopleText, runsText, wholeDollars } from "./words";

export const titles = { usage: "Runs", spend: "Spend", issues: "Failed runs", outcomes: "Goals reached" };
export type Tab = keyof typeof titles;
type Day = Daily["days"][number];
const fields = { usage: "runs", spend: "spend", issues: "failed" } as const;

/** The day and its value; the usual range on a second, quieter line, so the tooltip fits a small card. */
function tooltip(tab: Tab, row: Day, usual?: UsualRange) {
  const date = formatDayLabel(row.date);
  const format = tab === "spend" ? wholeDollars : tab === "outcomes" ? formatPercent : formatCount;
  const day = date;
  let value: string;
  switch (tab) {
    case "usage": value = runsText(row.runs); break;
    case "issues": value = formatCount(row.failed) + " failed"; break;
    case "spend":
      value = formatSpend(row.spend) + (row.failedSpend > 0 ? ` · ${formatSpend(row.failedSpend)} failed` : "");
      break;
    case "outcomes":
      if (row.rate == null || row.eligiblePeople == null) return "";
      value = `${formatPercent(row.rate)} · ${formatCount(row.reachedPeople)} of ${peopleText(row.eligiblePeople)}`;
      break;
  }
  const line = day + " · " + value;
  return usual && date !== "Today" ? [line, formatUsual(usual, format)] : line;
}

function pick(state: HomeState, tab: Tab, date: string) {
  if (state.range === "today" || !state.window.days.includes(date)) return;
  const [path, search] = state.hrefFor(tab).split("?");
  const params = new URLSearchParams(search);
  params.set("day", date);
  navigate(path + "?" + params);
}

type ChartProps = { state: HomeState; daily: Daily };

export function Bars({ state, tab, daily: { days, usual } }: ChartProps & { tab: Exclude<Tab, "outcomes"> }) {
  const key = fields[tab];
  const peak = Math.max(0, ...days.map(day => day[key]));
  if (!peak) return null;
  const band = state.day ? usual[key] : undefined;
  // A little headroom over the tallest day, and a floor so one or two failures never read as a spike.
  const max = Math.max(tab === "issues" ? 10 : 1, peak, band?.high ?? 0) * 1.08;
  const today = state.range === "today";
  const highlight = state.day ? [state.day] : today ? [days.at(-1)!.date] : undefined;
  const onClick = ({ payload }: BarRectangleItem) => pick(state, tab, payload?.date);
  const props = { ...barProps({ highlight, xKey: "date" }), stackId: "day", ...(!today && { cursor: "pointer", onClick }) };
  const spend = tab === "spend";
  const failedKey = spend && days.some(day => day.failedSpend > 0);
  return (
    <div className="relative">
      {failedKey && <div className="absolute top-0 right-0"><ChartKey items={[{ label: "Spend on failed runs", tone: "error" }]} /></div>}
      <ObsChart height={142} ariaLabel={titles[tab]}
        config={spend ? { other: { color: TONES.strong }, failedSpend: { color: TONES.error } } : { [key]: { color: TONES.strong } }}>
        <BarChart<Day> data={days} margin={{ top: 30, right: 0, bottom: 0, left: 0 }}>
          <XAxis {...xAxisProps({ ends: true })} dataKey="date" tickFormatter={date => formatDayLabel(date)} />
          <YAxis hide domain={[0, max]} />
          <UsualBand range={band} />
          <ChartTooltip content={<ChartTooltipLine<Day> format={row => tooltip(tab, row, usual[key])} />} />
          <Bar {...props} dataKey={spend ? "other" : key} fill={TONES.strong} />
          {spend && <Bar {...props} dataKey="failedSpend" fill={TONES.error} />}
        </BarChart>
      </ObsChart>
    </div>
  );
}

function rateTick(rate: number) {
  return formatPercent(rate, Number.isInteger(rate * 100) ? 0 : 1);
}

export function GoalLine({ state, daily: { days, usual } }: ChartProps) {
  const peak = Math.max(0, ...days.map(day => day.rate ?? 0));
  if (!peak) return null;
  const band = state.day ? usual.rate : undefined;
  const ticks = niceTicks(Math.max(peak, band?.high ?? 0, 0.01), 3).filter(t => t > 0).slice(-2);
  const today = state.range === "today";
  const highlight = state.day ?? (today ? days.at(-1)?.date : undefined);
  function point({ cx, cy, payload }: Pick<DotItemDotProps, "cx" | "cy" | "payload">, active = false) {
    const day: Day = payload;
    if (cx == null || cy == null || day.rate == null) return null;
    const picked = day.date === highlight;
    if (!picked && !active && days.length > 7) return null;
    // The hovered point lifts off the line like the picked one.
    if (active && !picked) return <g {...(today ? {} : { cursor: "pointer", onClick: () => pick(state, "outcomes", day.date) })}>{activePoint({ cx, cy })}</g>;
    const action = today ? {} : { cursor: "pointer", onClick: () => pick(state, "outcomes", day.date) };
    return (
      <g {...action}>
        {picked ? (
          <>
            <rect x={cx - 6} y={cy - 6} width={12} height={12} fill="var(--card)" />
            <rect x={cx - 4} y={cy - 4} width={8} height={8} fill={TONES.ink} />
          </>
        ) : today ? <rect x={cx - 3} y={cy - 3} width={6} height={6} fill={TONES.muted} /> : squarePoint({ cx, cy })}
      </g>
    );
  }
  return (
    <ObsChart height={142} ariaLabel={titles.outcomes} config={{ rate: { color: TONES.ink } }}>
      <LineChart<Day> data={days} margin={{ top: 30, right: 6, bottom: 0, left: 0 }}>
        <CartesianGrid {...gridProps} strokeDasharray="4 3" />
        <XAxis {...xAxisProps({ ends: true })} dataKey="date" tickFormatter={date => formatDayLabel(date)} />
        <YAxis {...yAxisProps({ side: "left" })} domain={[0, ticks.at(-1)!]} ticks={ticks} interval={0} tickFormatter={rateTick} />
        <UsualBand range={band} />
        <ChartTooltip content={<ChartTooltipLine<Day> format={row => tooltip("outcomes", row, usual.rate)} />} />
        <Line {...lineProps} dataKey="rate" dot={point} activeDot={props => point(props, true)} />
      </LineChart>
    </ObsChart>
  );
}
