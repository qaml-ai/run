import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import {
  Bar, BarChart, CartesianGrid, DefaultZIndexes, ReferenceArea, ReferenceLine, Text, XAxis, YAxis, ZIndexLayer,
  useActiveTooltipDataPoints, usePlotArea, useXAxisScale, useYAxisScale,
} from "recharts";
import {
  ChartKey, ChartTooltipLine, ObsChart, TONES, TOOLTIP_BAND, gridProps, xAxisProps, yAxisProps, type ObsChartConfig,
} from "@/components/obs/chart";
import { InlineLink } from "@/components/obs/inline-link";
import { ChartTooltip } from "@/components/ui/chart";
import { Skeleton } from "@/components/ui/skeleton";
import { Tooltip, TooltipContent, TooltipTrigger } from "@/components/ui/tooltip";
import { useRead } from "@/lib/client/request";
import { getSlotHistory, useSlotHistory } from "@/lib/client/slots";
import type { Bounds } from "@/lib/client/types";
import { useIssueList } from "@/lib/client/issues";
import { openDrawer } from "@/lib/drawers";
import type { HomeState } from "@/lib/home-state";
import { cn } from "@/lib/utils";
import { formatCount, formatDayLabel } from "@/lib/time-words";
import {
  BUCKET_MS, dayStarts, slotHeadline, slotRows, slotScale, slotSpan, slotTicksX, slotTooltip, slotsExplainer, tickLabel,
  type Live, type SlotBucket, type SlotRow, type SlotSpan,
} from "./slots-model";
import { rangePhrases } from "./words";

const HEIGHT = 252;
const GAPS: Record<SlotSpan, string> = { day: "20%", week: "12%", month: "18%" };
// Cut bars write their value in a row of its own, between the tooltip and the plot.
const CUT_ROW = 16;
// Hover strengthens the hovered bar's greys one step; the queue is already ink and now is already blue.
const config: ObsChartConfig = {
  mine: { label: "This agent", color: TONES.mid, activeColor: TONES.strong },
  rest: { label: "Running", color: TONES.running, activeColor: TONES.mid },
  queued: { label: "Queued", color: TONES.ink },
  nowMine: { label: "This agent now", color: TONES.live },
  nowRest: { label: "Now", color: TONES.live },
  nowQueued: { label: "Queued now", color: TONES.ink },
};

/** Stack keys: an agent's share at the bottom, the other sessions in progress, then the queue. */
function stack(row: SlotRow) {
  const past = row.kind === "past";
  const now = row.kind === "now";
  return {
    ...row,
    mine: past ? row.mine : undefined, rest: past ? row.running! - (row.mine ?? 0) : undefined,
    nowMine: now ? row.nowMine : undefined, nowRest: now ? row.nowRunning! - (row.nowMine ?? 0) : undefined,
    queued: past ? row.queued : undefined,
  };
}
const tick = { fill: "var(--muted-foreground)", fontSize: 12, fontFamily: "inherit" };

type Query = Bounds & { bucketMs: number; agent?: string };

// Each page holds 288 buckets. The retained 30 days fit in three, even with a partial first hour.
async function readHours({ since, until }: Bounds, signal?: AbortSignal) {
  const step = 288 * BUCKET_MS.week;
  const pages: Promise<{ buckets: SlotBucket[] }>[] = [];
  for (let start = since; start < until; start += step) {
    pages.push(getSlotHistory({ since: start, until: Math.min(until, start + step), bucketMs: BUCKET_MS.week }, signal));
  }
  return (await Promise.all(pages)).flatMap(page => page.buckets);
}

/** A slanted gap near the top of each cut bar, and its queue written above it. */
function CutMarks({ rows }: { rows: SlotRow[] }) {
  const plot = usePlotArea();
  const x = useXAxisScale();
  if (!plot || !x) return null;
  return <ZIndexLayer zIndex={DefaultZIndexes.label}>{rows.filter(row => row.cut).map(row => {
    const start = x(row.i, { position: "start" });
    const end = x(row.i, { position: "end" });
    if (start == null || end == null) return null;
    const band = end - start;
    const width = row.barScale ? band * row.barScale : band;
    const left = start + (band - width) / 2 - 1;
    const right = left + width + 2;
    const top = plot.y;
    const queued = row.kind === "now" ? row.nowQueued! : row.queued!;
    return (
      <g key={row.i} aria-hidden="true">
        <path d={`M${left},${top + 9} L${right},${top + 5} L${right},${top + 8} L${left},${top + 12} Z`} fill="var(--card)" />
        <Text {...tick} fontSize={11} x={(start + end) / 2} y={top - 3} textAnchor="middle" verticalAnchor="end">
          {formatCount(queued || row.top)}
        </Text>
      </g>
    );
  })}</ZIndexLayer>;
}

/**
 * "4 now", with the blue square that marks live things. Over a day it sits beside the bar for now; when now is the right
 * edge it sits in the axis gutter, stepping off any tick label it would land on.
 */
function NowMark({ row, value, beside, ticks }: { row: SlotRow; value: number; beside: boolean; ticks: number[] }) {
  const plot = usePlotArea();
  const x = useXAxisScale();
  const y = useYAxisScale();
  if (!plot || !x || !y) return null;
  const bottom = plot.y + plot.height;
  let top = Math.min(y(value) ?? bottom, bottom - (beside ? 10 : 7));
  const text = formatCount(value) + " now";
  let left: number;
  if (beside) {
    left = (x(row.i, { position: "end" }) ?? plot.x + plot.width) + 6;
    // Keep the label off the limit line it would sit on.
    const limit = ticks.map(t => y(t) ?? -100);
    for (const at of limit) if (Math.abs(top - at) < 9) top = at + 10;
  } else {
    left = plot.x + plot.width + 8;
    for (const at of ticks.map(t => y(t) ?? -100)) if (Math.abs(top - at) < 14) top = at + 14;
  }
  return (
    <ZIndexLayer zIndex={DefaultZIndexes.label}>
      <g aria-hidden="true" transform={`translate(${left}, ${Math.round(top)})`}>
        {beside && <rect x={-3} y={-9} width={text.length * 7 + 18} height={18} fill="var(--card)" />}
        <rect y={-3} width={6} height={6} fill={TONES.live} />
        <Text {...tick} fill={TONES.ink} fontWeight={500} x={10} y={0} verticalAnchor="middle">{text}</Text>
      </g>
    </ZIndexLayer>
  );
}

/** Time and day labels; the first one starts at the plot's left edge so it never clips. */
function XTick({ x, y, payload, index, label }: {
  x?: number | string; y?: number | string; payload?: { value: unknown }; index?: number; label: (i: number) => string;
}) {
  const plot = usePlotArea();
  if (x == null || y == null || payload == null || !plot) return null;
  const text = label(Number(payload.value));
  const first = index === 0 && Number(x) - plot.x < text.length * 4;
  return (
    <Text {...tick} x={first ? plot.x : x} y={y} textAnchor={first ? "start" : "middle"} verticalAnchor="start">{text}</Text>
  );
}

function AxisTick({ x, y, payload, limit }: { x?: number | string; y?: number | string; payload?: { value: unknown }; limit: number | null }) {
  if (x == null || y == null || typeof payload?.value !== "number") return null;
  const strong = payload.value === limit;
  return (
    <Text {...tick} fontSize={11} fill={strong ? "var(--muted-foreground)" : "var(--placeholder)"} x={x} y={y}
      verticalAnchor="middle" width={0}>
      {tickLabel(payload.value, limit)}
    </Text>
  );
}

const queuedRow = (row?: SlotRow) => !!row && ((row.queued ?? 0) > 0 || (row.nowQueued ?? 0) > 0);

/** Reports the keyboard- or pointer-active row's key, so Enter can open its queue. */
function ActiveRow({ onChange }: { onChange: (i: number | undefined) => void }) {
  const i = (useActiveTooltipDataPoints()?.[0] as SlotRow | undefined)?.i;
  useEffect(() => onChange(i), [i, onChange]);
  return null;
}

function Plot({ rows, span, limit, live, agent, label, queueIssue }: {
  rows: SlotRow[]; span: SlotSpan; limit: number | null; live?: Live; agent?: string; label: string;
  /** The Issues list's queue issue: a bar with a queue opens it. */
  queueIssue?: string;
}) {
  const [activeKey, setActive] = useState<number>();
  const active = activeKey == null ? undefined : rows.find(row => row.i === activeKey);
  const opens = (row?: SlotRow) => !!queueIssue && queuedRow(row);
  const open = (row?: SlotRow) => { if (opens(row)) openDrawer("issue", queueIssue!); };
  // Everything the chart is drawn from keeps its identity until the data changes. Recharts redraws its bars when an
  // axis or its callbacks change, and a bar redrawn between pointer down and up never gets the click.
  const latest = useRef({ rows, open });
  latest.current = { rows, open };
  const drawn = useMemo(() => {
    const scale = slotScale(rows, limit, span);
    const labels = slotTicksX(rows, span, Date.now());
    return {
      ...scale, data: rows.map(stack), labels, xTicks: [...labels.keys()],
      grid: scale.ticks.filter(value => value !== limit), now: rows.find(row => row.kind === "now"),
      unrecorded: rows.filter(row => row.kind === "unrecorded"), dividers: span === "week" ? dayStarts(rows) : [],
      margin: { top: TOOLTIP_BAND + (scale.cut ? CUT_ROW : 0), right: 0, bottom: 0, left: 0 },
    };
  }, [rows, limit, span]);
  const { max, ticks, cut, data, labels, xTicks, grid, now, unrecorded, dividers, margin } = drawn;
  const xTick = useCallback((props: Omit<Parameters<typeof XTick>[0], "label">) => <XTick {...props} label={i => labels.get(i) ?? ""} />, [labels]);
  const yTick = useCallback((props: Omit<Parameters<typeof AxisTick>[0], "limit">) => <AxisTick {...props} limit={limit} />, [limit]);
  const click = useCallback((state: { activeLabel?: unknown }) => {
    const { rows, open } = latest.current;
    open(rows.find(row => String(row.i) === String(state.activeLabel)));
  }, []);
  return (
    <div className={cn(opens(active) && "[&_.recharts-surface]:cursor-pointer")}
      onKeyDown={event => {
        if (event.key === "Enter" && opens(active)) {
          event.preventDefault();
          open(active);
        } else if ((event.key === "Home" || event.key === "End") && event.target instanceof Element && !event.altKey && !event.ctrlKey && !event.metaKey) {
          // Recharts moves one bar per arrow key and stops at the ends (the first press from nowhere lands on the first
          // bar, or on the last going left), so Home and End are that many presses of the arrow that goes there.
          event.preventDefault();
          const key = event.key === "Home" ? "ArrowLeft" : "ArrowRight";
          for (let press = 0; press < rows.length; press++) event.target.dispatchEvent(new KeyboardEvent("keydown", { key, bubbles: true }));
        }
      }}>
    <ObsChart config={config} height={HEIGHT} ariaLabel={label} hover="strengthen" lift={cut ? CUT_ROW : 0}>
      <BarChart data={data} barCategoryGap={GAPS[span]} margin={margin} onClick={click}>
        <CartesianGrid {...gridProps} syncWithTicks={false} horizontalValues={grid.length ? grid : [max * 2]} />
        <XAxis {...xAxisProps()} dataKey="i" ticks={xTicks} interval={0} tick={xTick} />
        <YAxis {...yAxisProps()} width={66} domain={[0, max]} ticks={ticks} interval={0} allowDataOverflow
          tick={yTick} />
        {dividers.map(i => <ReferenceLine key={i} x={i} position="start" stroke="var(--border)" strokeWidth={1} />)}
        {unrecorded.length > 0 && (
          <ReferenceArea x1={unrecorded[0].i} x2={unrecorded.at(-1)!.i} fill="var(--foreground)" fillOpacity={0.035} stroke="none"
            label={{ value: "Not recorded", position: "insideBottom", offset: 10, fill: "var(--muted-foreground)", fontSize: 12 }} />
        )}
        {limit != null && limit > 0 && (
          <ReferenceLine y={limit} stroke="var(--muted-foreground)" strokeWidth={1} strokeDasharray="4 4" ifOverflow="hidden" />
        )}
        {/* Bars are a few pixels wide: a faint column ties the tooltip to the stretch it describes. */}
        <ChartTooltip cursor={{ fill: "var(--foreground)", fillOpacity: 0.04 }}
          content={<ChartTooltipLine<SlotRow> format={row => slotTooltip(row, span, limit, agent)}
            hint={row => opens(row) ? "Opens the queue issue" : undefined} />} />
        <Bar dataKey="mine" stackId="slots" fill="var(--color-mine)" />
        <Bar dataKey="rest" stackId="slots" fill="var(--color-rest)" />
        <Bar dataKey="queued" stackId="slots" fill="var(--color-queued)" />
        <Bar dataKey="nowMine" stackId="slots" fill="var(--color-nowMine)" />
        <Bar dataKey="nowRest" stackId="slots" fill="var(--color-nowRest)" fillOpacity={agent ? 0.45 : 1} />
        <Bar dataKey="nowQueued" stackId="slots" fill="var(--color-nowQueued)" />
        <CutMarks rows={rows} />
        {now && live && <NowMark row={now} value={live.mine ?? live.running} beside={span === "day"} ticks={ticks} />}
        <ActiveRow onChange={setActive} />
      </BarChart>
    </ObsChart>
    </div>
  );
}

type KeyItem = { label: string; tone: "mid" | "running" | "ink" };

function Frame({ caption, title, keyed, headline, children }: {
  caption: string; title: ReactNode; keyed?: KeyItem[]; headline: ReactNode; children: ReactNode;
}) {
  return (
    <div className="flex min-w-0 flex-col px-5 pt-4 pb-3.5">
      <div className="text-muted-foreground text-[13px]/[18px]">{caption}</div>
      <div className="mt-1 flex flex-wrap items-baseline justify-between gap-x-4 gap-y-1">
        <h3 className="text-[14px]/5 font-medium">{title}</h3>
        {!!keyed?.length && <ChartKey items={keyed} />}
      </div>
      <div className="text-muted-foreground mt-0.5 min-h-[18px] text-[13px]/[18px] text-pretty">{headline}</div>
      <div className="mt-1">{children}</div>
    </div>
  );
}

function Message({ children }: { children: ReactNode }) {
  return (
    <div className="text-muted-foreground flex items-center justify-center border border-dashed text-[13px]/5 text-center text-pretty"
      style={{ height: HEIGHT - TOOLTIP_BAND, marginTop: TOOLTIP_BAND }}>
      <div className="max-w-80 px-4">{children}</div>
    </div>
  );
}

/** The slot history the Sessions panel reads: the chart's bars, an agent's share, and hours for "most often". */
export function useSlots({ window, agent, day }: HomeState) {
  const span: SlotSpan = day ? "day" : slotSpan(window.days.length);
  const isLive = !day || day === window.days.at(-1);
  const bucketMs = BUCKET_MS[span];
  // Bars are always the team's: the limit is shared. Under an agent filter its own series marks its share.
  const history = useSlotHistory({ since: window.since, until: window.until, bucketMs });
  const own = useRead(getSlotHistory, { since: window.since, until: window.until, bucketMs, agent } as Query, {}, !!agent);
  const buckets = history.data?.buckets;
  const total = buckets?.reduce((sum, bucket) => sum + bucket.atLimitMs, 0) ?? 0;
  // The ledger retains at most 30 days. Start on the hour containing the first
  // covered instant, keeping the original grid when coverage starts mid-hour.
  const first = Math.max(window.since, history.data?.coverage.availableSince ?? window.since);
  const since = first - (first - window.since) % BUCKET_MS.week;
  const hours = useRead(readHours, { since, until: window.until }, {}, span === "month" && !agent && total > 0);
  // A queue for a slot, not one held back by the rate limit, as the queue line under the chart means.
  const queuedInRange = buckets && buckets.some(bucket => bucket.queuedByCause.concurrency > 0);
  return { span, isLive, history, own, hours, queuedInRange };
}
export type Slots = ReturnType<typeof useSlots>;

export function SlotsChart({ state, slots, live, limit: liveLimit }: { state: HomeState; slots: Slots; live?: Live; limit?: number }) {
  const { window, agent } = state;
  const { span, isLive, history, own, hours } = slots;
  const buckets = history.data?.buckets;
  const issues = useIssueList({ days: window.days, agent, pickedDay: state.day });
  const queueIssue = [...issues.data?.issues ?? [], ...issues.data?.oneOffs ?? []].find(issue => issue.source === "queue")?.key;
  const { now: phrase } = rangePhrases(state);
  const mine = agent ? own.data?.buckets : undefined;
  // Rows keep their identity across re-renders that change nothing (focus, the panel holding still), so a bar under
  // the pointer is never replaced between press and release and the click lands.
  const [running, queuedNow, mineNow] = [live?.running, live?.queued, live?.mine];
  const nowLive = useMemo(() => isLive && running != null && queuedNow != null ? { running, queued: queuedNow, mine: mineNow } : undefined,
    [isLive, running, queuedNow, mineNow]);
  const rows = useMemo(() => buckets?.length ? slotRows({ span, since: window.since, until: window.until, buckets, live: nowLive, mine }) : [],
    [span, window.since, window.until, buckets, nowLive, mine]);
  const caption = state.day ? (isLive ? "Today" : formatDayLabel(state.day)) : window.label;
  const limit = liveLimit ?? buckets?.findLast(bucket => bucket.limit != null)?.limit ?? null;
  const explainer = slotsExplainer(span, limit, isLive && !!live);
  const title = (
    <Tooltip>
      <TooltipTrigger render={<span />} tabIndex={0} className="decoration-dashed underline-offset-[3px] outline-none hover:underline focus-visible:underline">
        Slots in use
      </TooltipTrigger>
      <TooltipContent align="start" className="max-w-80">{explainer}</TooltipContent>
    </Tooltip>
  );

  if (history.loading || (agent && own.loading)) return (
    <Frame caption={caption} title={title} headline={<Skeleton className="mt-0.5 h-3 w-72 max-w-full motion-reduce:animate-none" />}>
      <Skeleton className="motion-reduce:animate-none" style={{ height: HEIGHT - TOOLTIP_BAND, marginTop: TOOLTIP_BAND }} />
    </Frame>
  );
  if (history.error || own.error || !buckets) return (
    <Frame caption={caption} title={title} headline="">
      <Message>
        Slot history can't load right now.{" "}
        <InlineLink onClick={() => { void history.reload(); if (own.error) void own.reload(); }}>Try again</InlineLink>
      </Message>
    </Frame>
  );
  const coverage = history.data!.coverage;
  if (!buckets.length) {
    const starts = coverage.availableSince > window.since && coverage.availableSince < window.until;
    return (
      <Frame caption={caption} title={title} headline="">
        <Message>
          {starts ? `Slot history starts ${formatDayLabel(coverage.availableSince)}.` : `No slot history was recorded ${phrase}.`}
        </Message>
      </Frame>
    );
  }
  const recordedFrom = rows.find(row => row.kind !== "unrecorded")?.start;
  const partial = rows[0].kind === "unrecorded" && recordedFrom != null;
  const headPhrase = partial ? "since " + (span === "day" ? formatDayLabel(recordedFrom) : formatDayLabel(recordedFrom)) : phrase;
  const headline = slotHeadline({
    span, buckets, phrase: headPhrase, limit, live: nowLive, hourly: hours.data, agent, mine, now: Date.now(),
  });
  const queued = rows.some(row => (row.queued ?? 0) > 0 || (row.nowQueued ?? 0) > 0);
  const key: KeyItem[] = [
    ...(agent ? [{ label: agent, tone: "mid" as const }, { label: "Other agents", tone: "running" as const }]
      : queued ? [{ label: "Running", tone: "running" as const }] : []),
    ...(queued ? [{ label: "Queued", tone: "ink" as const }] : []),
  ];
  return (
    <Frame caption={caption} title={title} keyed={key} headline={headline}>
      <Plot rows={rows} span={span} limit={limit} live={nowLive} agent={agent} label={headline || "Slots in use"} queueIssue={queueIssue} />
    </Frame>
  );
}
