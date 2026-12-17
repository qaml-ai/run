import { Children, cloneElement, isValidElement, type ReactElement, type ReactNode } from "react";
import {
  Bar, CartesianGrid, getNiceTickValues, Line, Rectangle, ReferenceArea, ReferenceLine, Text, Tooltip, XAxis, YAxis,
  useActiveTooltipDataPoints, useActiveTooltipLabel, usePlotArea, useXAxisScale,
  type BarShapeProps, type LabelProps, type XAxisTickContentProps,
} from "recharts";
import { ChartContainer, type ChartConfig } from "@/components/ui/chart";
import type { UsualRange } from "@/lib/usual-range";
import { cn } from "@/lib/utils";

export type { ChartConfig };

export const TONES = {
  ink: "var(--foreground)", muted: "var(--chart-4)", strong: "var(--chart-3)", faint: "var(--border)",
  live: "var(--chart-1)", error: "var(--destructive)",
};
export type Tone = keyof typeof TONES;

const tick = { fill: "var(--muted-foreground)", fontSize: 12, fontFamily: "inherit" };
function EndTick({ y, index, payload, tickFormatter, className }: XAxisTickContentProps) {
  const plot = usePlotArea();
  if (!plot) return null;
  const x = index === 0 ? plot.x : plot.x + plot.width;
  return (
    <Text {...tick} className={className} x={x} y={y} verticalAnchor="start" textAnchor={index === 0 ? "start" : "end"}>
      {tickFormatter ? tickFormatter(payload.value, index) : payload.value}
    </Text>
  );
}
const endTick = (props: XAxisTickContentProps) =>
  props.index === 0 || props.index === props.visibleTicksCount - 1 ? <EndTick {...props} /> : null;
export const xAxisProps = ({ ends = false } = {}) => ({
  axisLine: { stroke: "var(--border)" }, tickLine: false, tickMargin: 8,
  ...(ends ? { interval: 0, tick: endTick } : { tick }),
});

/** Round, zero-based ticks for an explicit domain, e.g. the peak of a daily stack. */
export function niceTicks(max: number, count = 4) {
  return getNiceTickValues([0, max], count, true, "snap125");
}

// Measure the widest rendered tick. A zero text width keeps multi-word ticks and labels on one line.
const singleLineTick = { ...tick, width: 0 };
export const yAxisProps = ({ side = "right" }: { side?: "left" | "right" } = {}) => ({
  orientation: side, axisLine: false, tickLine: false, tickSize: 0, tickMargin: 8, tick: singleLineTick, width: "auto" as const,
  niceTicks: "snap125" as const, tickCount: 4,
});
export const rightLabel = { ...singleLineTick, position: "right", offset: 8 } as const;
export function LiveLabel({ x, y, value }: LabelProps) {
  return (
    <g transform={`translate(${x}, ${y})`}>
      <rect width={8} height={8} y={-4} fill={TONES.live} />
      <Text {...singleLineTick} fill={TONES.ink} x={14} y={0} verticalAnchor="middle">{value}</Text>
    </g>
  );
}

export const gridProps = { horizontal: true, vertical: false, syncWithTicks: true, stroke: "var(--border)", strokeWidth: 1 };
// Recharts 3's auto subscribes to prefers-reduced-motion, including changes while mounted.
const motion = { isAnimationActive: "auto", animationDuration: 200, animationBegin: 0 } as const;
export const tooltipProps = { ...motion, cursor: false, position: { y: 8 } };
const bars = { ...motion, radius: 0, maxBarSize: 48, activeBar: { fill: TONES.ink } };

function PlotTooltip({ tooltip }: { tooltip: ReactElement<Record<string, unknown>> }) {
  const plot = usePlotArea();
  const scale = useXAxisScale();
  const label = useActiveTooltipLabel();
  const start = scale?.(label, { position: "start" });
  const end = scale?.(label, { position: "end" });
  const width = start == null || end == null ? 0 : Math.min(Math.abs(end - start), bars.maxBarSize);
  // Recharts tracks the active category's centre and flips the tooltip when it reaches the right edge.
  return cloneElement(tooltip, {
    ...tooltipProps, position: { y: (plot?.y ?? 0) + 4 }, offset: width / 2 + 6, ...tooltip.props,
  });
}

function highlightShape(matches: (bar: BarShapeProps) => boolean) {
  return (props: BarShapeProps) => (
    <Rectangle {...props} className="motion-safe:transition-opacity motion-safe:duration-[120ms]"
      opacity={matches(props) ? 1 : 0.35} />
  );
}

/** Match the XAxis dataKey, before formatting. Keep the same shape on mouse leave so bars fade both ways. */
export function barProps(options?: { highlight?: string[]; xKey?: string }) {
  if (!options) return bars;
  const { highlight, xKey = "day" } = options;
  return {
    ...bars,
    shape: highlightShape(props => !highlight || highlight.includes(String(props.payload[xKey]))),
  };
}

const allBars = highlightShape(() => true);

function StackedBar({ bar }: { bar: ReactElement<Record<string, unknown>> }) {
  // The tooltip points at the original row for both keyboard and pointer interaction.
  // Keep every segment's colour, and restore any external highlight on leave.
  const active = useActiveTooltipDataPoints();
  return cloneElement(bar, {
    ...bars, ...bar.props, activeBar: false,
    shape: active?.length ? highlightShape(props => active.includes(props.payload)) : bar.props.shape ?? allBars,
  });
}

export function squarePoint({ cx, cy }: { cx?: number; cy?: number }) {
  if (cx == null || cy == null) return null;
  return <rect x={cx - 3} y={cy - 3} width={6} height={6} fill={TONES.ink} />;
}
export const lineProps = {
  ...motion, stroke: TONES.ink, strokeWidth: 2, dot: false, activeDot: squarePoint,
};

// Apply presets to direct chart children as well as exporting them for nested compositions.
function defaults(child: ReactNode) {
  if (!isValidElement<Record<string, unknown>>(child)) return child;
  if (child.type === Tooltip) return <PlotTooltip tooltip={child} />;
  if (child.type === Bar && child.props.stackId != null) return <StackedBar bar={child} />;
  const preset = child.type === Bar ? barProps() : child.type === Line ? lineProps :
    child.type === XAxis ? xAxisProps() : child.type === YAxis ? yAxisProps() :
    child.type === CartesianGrid ? gridProps : undefined;
  return preset ? cloneElement(child, { ...preset, ...child.props }) : child;
}

export function ObsChart({ config, height, ariaLabel, className, children }: {
  config: ChartConfig; height: number; ariaLabel: string; className?: string;
  children: ReactElement<{ children?: ReactNode; accessibilityLayer?: boolean; "aria-label"?: string }>;
}) {
  return (
    <ChartContainer config={config} className={cn("aspect-auto w-full", className)} style={{ height }}>
      {cloneElement(children, { accessibilityLayer: true, "aria-label": ariaLabel }, Children.map(children.props.children, defaults))}
    </ChartContainer>
  );
}

export function ChartTooltipLine<Row>({ active, payload, format }: {
  active?: boolean; payload?: readonly { payload?: Row }[]; format: (row: Row) => string;
}) {
  const row = payload?.[0]?.payload;
  if (!active || row == null) return null;
  return (
    <div className="border-border bg-popover text-popover-foreground w-fit border px-2 py-1 font-sans text-xs/4 whitespace-nowrap shadow-md dark:border-strong/40">
      {format(row)}
    </div>
  );
}

export function UsualBand({ range }: { range: UsualRange | undefined }) {
  if (!range) return null;
  return <ReferenceArea y1={range.low} y2={range.high} fill="var(--foreground)" fillOpacity={0.065} stroke="none" ifOverflow="hidden" />;
}

/** Sub-day category axis keyed by bucket start, in epoch milliseconds. Divide days at the leading edge. */
export function DayDividers({ starts }: { starts: readonly number[] }) {
  return starts.map((start, i) => {
    if (i === 0 || new Date(start).setHours(0, 0, 0, 0) !== start) return null;
    return <ReferenceLine key={start} x={start} position="start" stroke="var(--border)" strokeWidth={1} zIndex={0} />;
  });
}

export function LimitLine({ y, label }: { y: number; label: string }) {
  return (
    <ReferenceLine y={y} stroke="var(--muted-foreground)" strokeWidth={1} strokeDasharray="4 3"
      label={{ ...rightLabel, value: label }} />
  );
}

export function ChartKey({ items }: { items: { label: string; tone: Tone }[] }) {
  return (
    <div className="text-muted-foreground flex flex-wrap gap-3 text-xs/4">
      {items.map(({ label, tone }) => (
        <span key={label} className="inline-flex items-center gap-1.5">
          <span aria-hidden="true" className="size-2" style={{ background: TONES[tone] }} />{label}
        </span>
      ))}
    </div>
  );
}

export function Sparkline({ values, tone, summary }: { values: number[]; tone: Tone; summary?: string }) {
  const peak = Math.max(0, ...values);
  return (
    <>
      <span aria-hidden="true" className="inline-flex h-5 w-14 items-end gap-0.5">
        {values.map((value, i) => (
          <span key={i} className="min-h-px flex-1" style={{
            background: value > 0 ? TONES[tone] : TONES.faint, height: peak ? Math.max(0, value) / peak * 20 : 0,
          }} />
        ))}
      </span>
      {summary && <span className="sr-only">{summary}</span>}
    </>
  );
}
