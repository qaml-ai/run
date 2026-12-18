import { useState, type ReactNode } from "react";
import { Bar, BarChart, CartesianGrid, Cell, Text, XAxis, YAxis, usePlotArea, type XAxisTickContentProps } from "recharts";
import { ChartKey, ChartTooltipLine, ObsChart, TONES, UsualBand, barProps } from "@/components/obs/chart";
import { ConfigMarkers } from "@/components/obs/config-markers";
import { InlineLink } from "@/components/obs/inline-link";
import { dayStart, rangeWords } from "@/components/obs/issue-table";
import { ChartTooltip } from "@/components/ui/chart";
import { Skeleton } from "@/components/ui/skeleton";
import { useConfigChanges } from "@/lib/config-changes";
import { openEndedRuns as openRuns } from "@/components/obs/drawers/runs-filter";
import type { HomeState } from "@/lib/home-state";
import { formatCount, formatDayLabel, formatDayRange, formatPercent, formatSpend } from "@/lib/time-words";
import { cn } from "@/lib/utils";
import { usualWords, type FailedRuns, type Figures } from "./failed-runs";

type Row = { day: string; failed: number; earlier: boolean };
const weekday = new Intl.DateTimeFormat("en-US", { weekday: "short" });

/**
 * What the key figures compare with: the previous period, yesterday by now, or the same weekday a week before.
 * `then` follows "up from 136"; `same` follows "same as".
 */
function comparedWith({ range, day, window }: HomeState): { then: string; same: string } {
  if (day) {
    const then = `${weekday.format(window.prevSince)} ${formatDayLabel(window.prevSince)}${formatDayLabel(day) === "Today" ? " by this time" : ""}`;
    return { then: "on " + then, same: then };
  }
  if (range === "today") return { then: "yesterday by this time", same: "yesterday by this time" };
  return { then: `in the previous ${window.days.length} days`, same: `the previous ${window.days.length} days` };
}

/** "up from 136 in the previous 7 days", "same as yesterday by this time"; nothing when both are zero. */
function changeWords(now: number, before: number, words: { then: string; same: string }, format: (n: number) => string) {
  if (now === before) return now ? `same as ${words.same}` : undefined;
  return `${now > before ? "up" : "down"} from ${format(before)} ${words.then}`;
}

function keyItems({ range, window }: HomeState, days: string[]) {
  const first = window.days[0], last = window.days[window.days.length - 1];
  const earlier = days.filter(day => day < first);
  const current = range === "today" ? "Today" : formatDayRange(first, last);
  return [
    ...(earlier.length ? [{ label: formatDayRange(earlier[0], earlier[earlier.length - 1]), tone: "muted" as const }] : []),
    { label: current, tone: "ink" as const },
  ];
}

/**
 * Which days get a label: every day while they fit; when they're crowded, every other day counting back from the last;
 * over 30 days, every fifth. The last day (Today) and a picked day always keep theirs, and labels too close to the
 * picked one give way.
 */
export function dayLabels(count: number, { crowded = false, picked = -1 }: { crowded?: boolean; picked?: number } = {}) {
  const last = count - 1;
  const month = count > 14;
  const quarter = count > 45;
  // How many days apart two labels sit at the least.
  const room = quarter ? 5 : month ? 3 : crowded ? 2 : 1;
  const regular = (i: number) => (quarter ? i % 14 === 0 : month ? i % 5 === 0 : !crowded || (last - i) % 2 === 0);
  return (i: number) => i === last || i === picked || (regular(i) && (picked < 0 || Math.abs(i - picked) >= room));
}

/** About how wide a 12px day label is, for keeping two of them apart. */
const labelWidth = (label: string) => label.length * 6.5;

function DayTick({ x, y, index, payload, days, picked }: XAxisTickContentProps & { days: string[]; picked: number }) {
  const plot = usePlotArea();
  if (!plot) return null;
  const count = days.length, last = count - 1, perDay = plot.width / count;
  // A pick a day or two before Today shares the room with it: nudge the two labels apart when they'd touch.
  let nudge = 0;
  if (picked >= 0 && last - picked > 0 && last - picked <= 2) {
    const gap = (last - picked) * perDay - (labelWidth(formatDayLabel(days[picked])) + labelWidth(formatDayLabel(days[last]))) / 2;
    nudge = Math.max(0, (8 - gap) / 2);
  }
  // Over 30 days, a pick that would need more than a small nudge leaves the room to Today.
  const pick = count > 14 && nudge > 6 ? -1 : picked;
  if (!dayLabels(count, { crowded: perDay < 50, picked: pick })(index)) return null;
  const dx = pick < 0 ? 0 : index === pick ? -nudge : index === last ? nudge : 0;
  return (
    <Text x={Number(x) + dx} y={y} verticalAnchor="start" textAnchor="middle" fontSize={12} fontFamily="inherit"
      fill={index === pick ? "var(--foreground)" : "var(--muted-foreground)"}>
      {formatDayLabel(String(payload.value))}
    </Text>
  );
}

/**
 * The lowest round top at or above the peak with two or three labelled gridlines over zero (64 → 0, 25, 50, 75;
 * 6 → 0, 2, 4, 6). Steps are whole numbers: runs don't come in halves.
 */
export function countTicks(max: number) {
  let best: number[] | undefined;
  for (let power = 1; power <= Math.max(1, max); power *= 10) {
    for (const step of [1, 2, 2.5, 5].map(n => n * power)) {
      if (!Number.isInteger(step)) continue;
      for (const lines of [3, 2]) {
        const top = step * lines;
        if (top >= max && (!best || top < best[best.length - 1])) best = Array.from({ length: lines + 1 }, (_, i) => i * step);
      }
    }
  }
  return best ?? [0, Math.ceil(max)];
}

function Plot({ state, failed, highlight }: { state: HomeState; failed: FailedRuns; highlight?: string[] }) {
  const [hover, setHover] = useState<number>();
  const { days, counts, usual } = failed;
  const rows: Row[] = days.map(day => ({ day, failed: counts?.get(day) ?? 0, earlier: !state.window.days.includes(day) }));
  // Today is the whole range, so there's no day to pick in it.
  const pickable = (row?: Row) => !!row && !row.earlier && state.window.days.length > 1;
  const peak = Math.max(0, ...rows.map(row => row.failed));
  const ticks = peak ? countTicks(Math.max(peak, usual?.high ?? 0)) : [0, 1];
  const lit = state.day ? [state.day] : highlight;
  const ends = rows.length > 14;
  const picked = state.day ? days.indexOf(state.day) : -1;
  return (
    <div className="relative">
      <ObsChart config={{ failed: { label: "Failed runs", color: TONES.ink } }} height={180} ariaLabel="Failed runs a day">
        <BarChart data={rows} margin={{ top: 8, right: 0, bottom: 0, left: ends ? 12 : 0 }} barCategoryGap="28%"
          style={{ cursor: pickable(hover === undefined ? undefined : rows[hover]) ? "pointer" : undefined }}
          onMouseMove={({ activeIndex }) => setHover(activeIndex == null ? undefined : Number(activeIndex))}
          onMouseLeave={() => setHover(undefined)}
          onClick={({ activeIndex }) => {
            const row = activeIndex == null ? undefined : rows[Number(activeIndex)];
            if (row && pickable(row)) state.setDay(row.day === state.day ? undefined : row.day);
          }}>
          {peak > 0 && <CartesianGrid strokeOpacity={0.7} />}
          <XAxis dataKey="day" tickFormatter={day => formatDayLabel(day)} interval={0}
            tick={(props: XAxisTickContentProps) => <DayTick {...props} days={days} picked={picked} />} />
          <YAxis domain={[0, ticks[ticks.length - 1]]} ticks={ticks} tickFormatter={n => (n && peak ? formatCount(n) : "")} />
          <UsualBand range={lit ? usual : undefined} />
          {peak > 0 && (
            <ChartTooltip content={<ChartTooltipLine<Row> format={row => [
              formatDayLabel(row.day),
              `${formatCount(row.failed)} failed${formatDayLabel(row.day) === "Today" ? " so far" : ""}`,
              usual && usualWords(usual),
            ].filter(Boolean).join(" · ")} />} />
          )}
          {/* Hovering keeps each bar's own tone, so an earlier day never looks picked. */}
          <Bar {...barProps({ highlight: lit })} activeBar={false} dataKey="failed">
            {rows.map(row => <Cell key={row.day} fill={row.earlier ? TONES.muted : TONES.ink} />)}
          </Bar>
        </BarChart>
      </ObsChart>
      {peak === 0 && (
        <p className="text-muted-foreground pointer-events-none absolute inset-x-0 top-16 text-center text-[13px]/5">
          No failed runs {rangeWords(state.range)}.
        </p>
      )}
    </div>
  );
}

function Figure({ label, value, note, loading }: { label: string; value?: ReactNode; note?: ReactNode; loading?: boolean }) {
  return (
    <div className="border-l px-5 py-4 first:border-l-0 max-sm:border-t max-sm:border-l-0 max-sm:first:border-t-0 min-[1100px]:border-b min-[1100px]:border-l-0 min-[1100px]:px-0 min-[1100px]:first:pt-0 min-[1100px]:last:border-b-0 min-[1100px]:last:pb-0">
      <p className="text-muted-foreground text-[13px]/[18px]">{label}</p>
      {loading ? <Skeleton className="mt-2 h-6 w-40" /> : (
        <p className="mt-1 flex flex-wrap items-baseline gap-x-2">
          <span className="text-[22px]/7 font-medium tabular-nums">{value ?? <span className="text-muted-foreground">–</span>}</span>
          {note && <span className="text-muted-foreground text-[13px]/[18px]">{note}</span>}
        </p>
      )}
    </div>
  );
}

const share = ({ runs }: { runs: number }, all: { runs: number }) => runs / all.runs;
const oneDecimal = (fraction: number) => formatPercent(fraction, 1);

function KeyFigures({ state, figures }: { state: HomeState; figures: FailedRuns["figures"] }) {
  const data: Partial<Figures> = figures.data ?? {};
  const loading = figures.loading;
  const { failed, prevFailed, all, prevAll } = data;
  const then = comparedWith(state);
  const failedNote = failed && prevFailed && changeWords(failed.runs, prevFailed.runs, then, formatCount);
  let shareValue: ReactNode, shareNote: string | undefined;
  if (failed && all) {
    if (!all.runs) shareValue = <span className="text-muted-foreground">No runs</span>;
    else {
      const now = oneDecimal(share(failed, all));
      shareValue = now;
      if (prevFailed && prevAll?.runs) {
        const before = oneDecimal(share(prevFailed, prevAll));
        const diff = share(failed, all) - share(prevFailed, prevAll);
        if (now !== before) shareNote = `${diff > 0 ? "up" : "down"} from ${before} ${then.then}`;
        else if (failed.runs || prevFailed.runs) shareNote = `same as ${then.same}`;
      }
    }
  }
  let spendNote: string | undefined;
  if (failed?.costUsd && all?.costUsd) {
    const part = failed.costUsd / all.costUsd;
    spendNote = part < 0.005 ? "under 1% of spend" : `${formatPercent(part)} of spend`;
  }
  return (
    <div className="grid grid-cols-3 border-t max-sm:grid-cols-1 min-[1100px]:flex min-[1100px]:flex-col min-[1100px]:border-t-0 min-[1100px]:border-l min-[1100px]:p-5">
      <Figure label="Failed runs" loading={loading} value={failed && formatCount(failed.runs)} note={failedNote} />
      <Figure label="Share of runs" loading={loading} value={shareValue} note={shareNote} />
      <Figure label="Spend on failed runs" loading={loading} value={failed && formatSpend(failed.costUsd)} note={spendNote} />
    </div>
  );
}

/** The Issues tab's top card: failed runs a day beside the key figures for the selected period. */
export function FailedRunsCard({ state, failed, highlight }: { state: HomeState; failed: FailedRuns; highlight?: string[] }) {
  const { days, usual } = failed;
  const changes = useConfigChanges({ since: dayStart(days[0]), until: failed.until, agent: state.agent }).data ?? [];
  const bars = !failed.error && !failed.loading && !failed.unsplit;
  // The usual band shows with a picked day or a hovered Worth a look row.
  const band = bars && !!(state.day || highlight);
  // Today is the whole range, so there's no day to pick in it; nor is there without a single bar.
  const canPick = bars && state.window.days.length > 1 && (!!state.day || days.some(day => (failed.counts?.get(day) ?? 0) > 0));
  let plot: ReactNode;
  if (failed.error) {
    plot = (
      <div className="text-muted-foreground flex h-[180px] items-center justify-center gap-1 text-[13px]/5">
        Couldn't load failed runs. <InlineLink onClick={failed.reload}>Try again</InlineLink>
      </div>
    );
  } else if (failed.loading) {
    plot = <Skeleton className="h-[180px] w-full" />;
  } else if (failed.unsplit) {
    plot = (
      <div className="text-muted-foreground flex h-[180px] items-center justify-center text-center text-[13px]/5">
        Failed runs by day can't load right now.
      </div>
    );
  } else {
    plot = <Plot state={state} failed={failed} highlight={highlight} />;
  }
  return (
    <section className="bg-card grid border min-[1100px]:grid-cols-[minmax(0,1fr)_320px]">
      <div className="min-w-0 p-5">
        <div className="mb-3 flex flex-wrap items-center justify-between gap-x-4 gap-y-2">
          <h2 className="text-[15px]/[22px] font-semibold">Failed runs a day</h2>
          {/* Without bars, the key has nothing to explain. */}
          {!failed.error && !failed.unsplit && (
            <div className="flex flex-wrap items-center gap-3">
              {/* A usual of none has no band to name. The item keeps its room, so the others stay put as the band comes and goes. */}
              {usual && usual.high > 0 && (
                <span aria-hidden={!band} className={cn(
                  "text-muted-foreground inline-flex items-center gap-1.5 text-xs/4 motion-safe:transition-[opacity,visibility] motion-safe:duration-[120ms]",
                  !band && "invisible opacity-0",
                )}>
                  <span aria-hidden="true" className="bg-foreground/[0.065] h-2 w-3" />
                  Usual {formatCount(usual.low)}–{formatCount(usual.high)}
                </span>
              )}
              <ChartKey items={keyItems(state, days)} />
              {changes.length > 0 && (
                <span className="text-muted-foreground inline-flex items-center gap-1.5 text-xs/4">
                  <span aria-hidden="true" className="border-foreground size-2 rotate-45 border" />Config changed
                </span>
              )}
            </div>
          )}
        </div>
        {plot}
        <ConfigMarkers changes={changes} days={days} onCompare={change => openRuns({
          agent: change.agent, since: dayStart(change.day, -7), until: Math.min(Date.now(), dayStart(change.day, 8)),
        })} />
        {canPick && (
          <p className="text-muted-foreground mt-2 text-xs/4">
            {state.day
              ? `Click ${formatDayLabel(state.day)} again to see all ${formatCount(state.window.days.length)} days.`
              : "Click a day to see its issues."}
          </p>
        )}
      </div>
      <KeyFigures state={state} figures={failed.figures} />
    </section>
  );
}
