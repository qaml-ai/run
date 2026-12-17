import { useState } from "react";
import { Bar, BarChart, CartesianGrid, Line, LineChart, ReferenceLine, XAxis, YAxis } from "recharts";
import {
  ChartKey, ChartTooltipLine, DayDividers, LimitLine, LiveLabel, ObsChart, Sparkline, TONES, UsualBand,
  barProps, gridProps, lineProps, niceTicks, rightLabel, squarePoint, xAxisProps, yAxisProps,
} from "@/components/obs/chart";
import { ConfigMarkerKey, ConfigMarkers } from "@/components/obs/config-markers";
import { WorthALook } from "@/components/obs/worth-a-look";
import { ChartTooltip } from "@/components/ui/chart";
import { Card, CardAction, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { formatCount, formatDayLabel, formatHourSpan, formatPercent } from "@/lib/time-words";
import { formatUsual, usualRange } from "@/lib/usual-range";

const hours = Array.from({ length: 160 }, (_, i) => {
  const hour = i % 24;
  const day = Math.floor(i / 24);
  const now = i === 159;
  const queued = hour === 10 ? [19, 22, 16, 24, 44, 28, 33][day] : day > 2 && Math.abs(hour - 10) === 1 ? 8 : 0;
  const running = now ? 4 : queued ? 10 : Math.round(1 + 6 * Math.sin(Math.PI * hour / 24) ** 2);
  const start = new Date(2026, 11, 8 + day, hour);
  return {
    start: +start, date: "Dec " + (8 + day), span: formatHourSpan(start, +start + 3_600_000),
    running: now ? 0 : running, queued, live: now ? 4 : 0,
  };
});
const hourStarts = hours.map(h => h.start);
const hourTicks = [12, 36, 60, 84, 108, 132, 154].map(i => hourStarts[i]);
const days = [0.97, 0.94, 0.94, 0.91, 0.89, 0.77, 0.81].map((rate, i) => ({
  date: `2026-12-${String(8 + i).padStart(2, "0")}`,
  day: i === 6 ? "Today" : "Dec " + (8 + i), rate, runs: [1080, 1090, 1120, 1150, 1280, 1130, 1120][i],
  failed: [15, 13, 21, 30, 27, 41, 64][i],
}));
const changes = [
  { at: +new Date(2026, 11, 11, 9, 12), day: "2026-12-11", agent: "support-agent", fromHash: "7c1a", toHash: "9e40" },
  { at: +new Date(2026, 11, 11, 1, 40), day: "2026-12-11", agent: "catalog-writer", fromHash: "8e02", toHash: "3b71" },
];
const runTicks = niceTicks(Math.max(...days.map(d => d.runs + d.failed)));
const failedTicks = niceTicks(Math.max(...days.map(d => d.failed)));
const usualFailures = usualRange([
  14, 16, 18, 20, 27, 19, 22, 21, 16, 23, 25, 15, 19, 20,
  22, 24, 19, 14, 20, 17, 24, 18, 25, 19, 22, 24, 21, 26,
])!;
const slots = {
  running: { label: "Running", color: TONES.muted },
  queued: { label: "Queued", color: TONES.ink },
  live: { label: "Live", color: TONES.live },
};

export function GalleryCharts() {
  const [highlight, setHighlight] = useState<string[]>();
  return (
    <div className="grid min-w-0 gap-4 sm:grid-cols-2">
      <Card className="min-w-0 sm:col-span-2">
        <CardHeader>
          <CardTitle>Slots in use</CardTitle>
          <CardAction><ChartKey items={[{ label: "Running", tone: "muted" }, { label: "Queued", tone: "ink" }]} /></CardAction>
        </CardHeader>
        <CardContent>
          <ObsChart config={slots} height={220} ariaLabel="Slots in use">
            <BarChart data={hours} barCategoryGap="10%">
              <CartesianGrid {...gridProps} />
              <XAxis {...xAxisProps()} dataKey="start" ticks={hourTicks}
                tickFormatter={start => formatDayLabel(start, hourStarts.at(-1))} />
              <YAxis {...yAxisProps()} ticks={[30, 50]} domain={[0, 60]} tickFormatter={n => `${n - 10} queued`} />
              <DayDividers starts={hourStarts} />
              <ChartTooltip content={<ChartTooltipLine<typeof hours[number]> format={r => `${r.date}, ${r.span} · ${formatCount(r.running + r.live)} running · ${formatCount(r.queued)} queued`} />} />
              <Bar {...barProps()} dataKey="running" stackId="slots" fill="var(--color-running)" />
              <Bar {...barProps()} dataKey="queued" stackId="slots" fill="var(--color-queued)" />
              <Bar {...barProps()} dataKey="live" stackId="slots" fill="var(--color-live)" />
              <LimitLine y={10} label="Limit 10" />
              <ReferenceLine y={4} stroke="none" label={{ ...rightLabel, value: "4 now", content: LiveLabel }} />
            </BarChart>
          </ObsChart>
        </CardContent>
      </Card>
      <Card className="min-w-0">
        <CardHeader><CardTitle>Goals reached</CardTitle></CardHeader>
        <CardContent>
          <ObsChart config={{ rate: { color: TONES.ink } }} height={180} ariaLabel="Goals reached">
            <LineChart data={days}>
              <CartesianGrid {...gridProps} strokeDasharray="4 3" />
              <XAxis {...xAxisProps({ ends: true })} dataKey="day" />
              <YAxis {...yAxisProps({ side: "left" })} domain={[0.75, 1]} ticks={[0.75, 1]} tickFormatter={n => formatPercent(n)} />
              <ChartTooltip content={<ChartTooltipLine<typeof days[number]> format={r => `${r.day} · ${formatPercent(r.rate)}`} />} />
              <Line {...lineProps} dataKey="rate" dot={squarePoint} />
            </LineChart>
          </ObsChart>
        </CardContent>
      </Card>
      <Card className="min-w-0">
        <CardHeader>
          <CardTitle>Runs a day</CardTitle>
          <CardAction><ChartKey items={[{ label: "Runs", tone: "strong" }, { label: "Failed", tone: "error" }]} /></CardAction>
        </CardHeader>
        <CardContent>
          <ObsChart config={{ runs: { color: TONES.strong }, failed: { color: TONES.error } }} height={180} ariaLabel="Runs a day, failed runs in red">
            <BarChart data={days}>
              <CartesianGrid {...gridProps} />
              <XAxis {...xAxisProps({ ends: true })} dataKey="date" tickFormatter={(_, i) => days[i].day} />
              <YAxis {...yAxisProps()} domain={[0, runTicks.at(-1)!]} ticks={runTicks} tickFormatter={formatCount} />
              <ChartTooltip content={<ChartTooltipLine<typeof days[number]> format={r => `${r.day} · ${formatCount(r.runs + r.failed)} runs · ${formatCount(r.failed)} failed`} />} />
              <Bar {...barProps()} dataKey="runs" stackId="daily" fill="var(--color-runs)" />
              <Bar {...barProps()} dataKey="failed" stackId="daily" fill="var(--color-failed)" />
            </BarChart>
          </ObsChart>
        </CardContent>
      </Card>
      <Card className="min-w-0 sm:col-span-2">
        <CardHeader>
          <CardTitle>Failed runs a day</CardTitle>
          <CardAction><ConfigMarkerKey /></CardAction>
        </CardHeader>
        <CardContent>
          <ObsChart config={{ failed: { color: TONES.ink } }} height={180} ariaLabel="Failed runs a day">
            <BarChart data={days}>
              <CartesianGrid {...gridProps} />
              <XAxis {...xAxisProps({ ends: true })} dataKey="date" tickFormatter={(_, i) => days[i].day} />
              <YAxis {...yAxisProps()} domain={[0, failedTicks.at(-1)!]} ticks={failedTicks} tickFormatter={formatCount} />
              <UsualBand range={highlight ? usualFailures : undefined} />
              <ChartTooltip content={<ChartTooltipLine<typeof days[number]> format={r => `${r.day} · ${formatCount(r.failed)} failed`} />} />
              <Bar {...barProps({ highlight, xKey: "date" })} dataKey="failed" fill="var(--color-failed)" />
              <ConfigMarkers changes={changes} days={days.map(d => d.date)} onCompare={() => {}} />
            </BarChart>
          </ObsChart>
        </CardContent>
      </Card>
      <div className="flex flex-wrap gap-6 sm:col-span-2">
        <Sparkline values={[0, 0, 1, 2, 4, 7, 5]} tone="strong" summary="Issues" />
        <Sparkline values={[2, 2, 0, 1, 1, 4, 3]} tone="muted" summary="Runs" />
        <Sparkline values={days.map(d => d.failed)} tone="ink" summary="Failed runs" />
      </div>
      <div className="sm:col-span-2">
        <WorthALook onHighlight={setHighlight} rows={[
          { key: "refunds", when: "Dec 11–Today", text: <>30, 27, 41 and 64 failed ({formatUsual(usualFailures, formatCount)}), mostly <code>create_refund</code>.</>,
            days: ["2026-12-11", "2026-12-12", "2026-12-13", "2026-12-14"], action: { label: "Open issue", to: "issues" } },
          { key: "spend", when: "Dec 8–14", text: <>Spend was above your usual $225–$245 on 6 of 7 days; <code>claude-sonnet-4-5</code> (+14%) drove most of it.</>,
            action: { label: "See by model", to: "spend" } },
        ]} />
      </div>
    </div>
  );
}
