import {
  Children, cloneElement, isValidElement, useLayoutEffect, useRef, useState, type ReactElement, type ReactNode,
} from "react";
import {
  Bar, CartesianGrid, DefaultTooltipContent, getNiceTickValues, Line, Rectangle, ReferenceArea, ReferenceLine, Text, Tooltip,
  XAxis, YAxis, useActiveTooltipDataPoints, useChartWidth, usePlotArea,
  type BarShapeProps, type LabelProps, type TooltipContentProps, type XAxisTickContentProps,
} from "recharts";
import { ChartContainer, type ChartConfig } from "@/components/ui/chart";
import type { UsualRange } from "@/lib/usual-range";
import { cn } from "@/lib/utils";

export type { ChartConfig };
/** A series may name the colour its hovered bar takes when the chart strengthens instead of fading (`hover="strengthen"`). */
export type ObsChartConfig = Record<string, ChartConfig[string] & { activeColor?: string }>;

export const TONES = {
  ink: "var(--foreground)", muted: "var(--chart-4)", running: "var(--chart-running)", mid: "var(--chart-2)", strong: "var(--chart-3)", faint: "var(--border)",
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
// A one-line tooltip (26px) and its gap fit in the band every chart with a tooltip keeps above its plot.
export const TOOLTIP_BAND = 30;
const TOOLTIP_GAP = 4;
export const tooltipProps = { ...motion, cursor: false, offset: 0, allowEscapeViewBox: { x: true, y: true } };
const bars = { ...motion, radius: 0, maxBarSize: 48, activeBar: false };

/** Centred over the active category, kept inside the chart's width, its bottom edge just above the plot. */
function AboveThePlot({ x, children }: { x?: number; children: ReactNode }) {
  const chartWidth = useChartWidth();
  const box = useRef<HTMLDivElement>(null);
  const [width, setWidth] = useState(0);
  useLayoutEffect(() => {
    const measured = box.current?.offsetWidth ?? 0;
    if (measured !== width) setWidth(measured);
  });
  const left = x == null ? 0 : Math.max(0, Math.min((chartWidth ?? Infinity) - width, x - width / 2));
  // Never wider than the chart: a long line wraps instead of running past the card or the window.
  return (
    <div ref={box} data-tooltip-above="" className="w-max"
      style={{ maxWidth: chartWidth || undefined, transform: `translate(${left - (x ?? 0)}px, -100%)` }}>
      {children}
    </div>
  );
}

type TipContent = ReactElement<Record<string, unknown>> | ((props: TooltipContentProps) => ReactNode) | undefined;
function tipContent(content: TipContent, props: TooltipContentProps) {
  if (isValidElement(content)) return cloneElement(content, props as unknown as Record<string, unknown>);
  if (typeof content === "function") return content(props);
  return <DefaultTooltipContent {...props} />;
}

/**
 * Tooltips sit in the band above the plot, centred on the bar or point they describe, so they never cover the bars.
 * The wrapper owns placement: a chart's own position or offset is ignored.
 */
function PlotTooltip({ tooltip, lift = 0 }: { tooltip: ReactElement<Record<string, unknown>>; lift?: number }) {
  const plot = usePlotArea();
  const content = tooltip.props.content as TipContent;
  return cloneElement(tooltip, {
    ...tooltipProps, ...tooltip.props,
    position: { y: (plot?.y ?? TOOLTIP_BAND) - TOOLTIP_GAP - lift }, offset: 0, allowEscapeViewBox: { x: true, y: true },
    content: (props: TooltipContentProps) => <AboveThePlot x={props.coordinate?.x}>{tipContent(content, props)}</AboveThePlot>,
  });
}

/** A row may narrow its own bar with `barScale` (0–1, centred), like the Slots chart's bar for now beside a day. */
function geometry({ x, width, payload }: BarShapeProps) {
  const scale = (payload as { barScale?: unknown } | undefined)?.barScale;
  if (typeof scale !== "number" || !(scale > 0 && scale < 1) || x == null || width == null) return {};
  return { x: x + width * (1 - scale) / 2, width: width * scale };
}

function highlightShape(matches: (bar: BarShapeProps) => boolean, color?: string) {
  return (props: BarShapeProps) => {
    const on = matches(props);
    return (
      <Rectangle {...props} {...geometry(props)} className="motion-safe:transition-opacity motion-safe:duration-[120ms]"
        fill={on && color ? color : props.fill} opacity={on ? 1 : 0.35} />
    );
  };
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

export type Hover = "fade" | "strengthen";

function strengthenShape(matches: (bar: BarShapeProps) => boolean, color?: string) {
  return (props: BarShapeProps) => (
    <Rectangle {...props} {...geometry(props)} fill={color && matches(props) ? color : props.fill} />
  );
}

function HoverBar({ bar, keys, hover, color }: {
  bar: ReactElement<Record<string, unknown>>; keys: unknown[]; hover: Hover; color?: string;
}) {
  // The hovered category (pointer or keyboard) keeps full strength and every other bar fades, stacked or not, so the
  // hovered bar always reads stronger than the rest. Colours stay as they are. Leaving restores any outside highlight.
  // Dense, pale charts strengthen instead: nothing fades and the hovered bar takes its series' darker colour.
  // An empty category (no bar to show) changes nothing.
  const active = useActiveTooltipDataPoints()?.filter(row =>
    keys.some(key => typeof key === "string" && typeof (row as Record<string, unknown> | undefined)?.[key] === "number"));
  const matches = (props: BarShapeProps) => !!active?.includes(props.payload);
  const shape = !active?.length ? bar.props.shape ?? allBars
    : hover === "strengthen" ? strengthenShape(matches, color) : highlightShape(matches, color);
  return cloneElement(bar, { ...bars, ...bar.props, activeBar: false, shape });
}

export function squarePoint({ cx, cy }: { cx?: number; cy?: number }) {
  if (cx == null || cy == null) return null;
  return <rect x={cx - 3} y={cy - 3} width={6} height={6} fill={TONES.ink} />;
}
/** The hovered point: larger, with a card-coloured ring so it lifts off the line. */
export function activePoint({ cx, cy, fill = TONES.ink }: { cx?: number; cy?: number; fill?: string }) {
  if (cx == null || cy == null) return null;
  return (
    <g>
      <rect x={cx - 6} y={cy - 6} width={12} height={12} fill="var(--card)" />
      <rect x={cx - 4} y={cy - 4} width={8} height={8} fill={fill} />
    </g>
  );
}
export const lineProps = {
  ...motion, stroke: TONES.ink, strokeWidth: 2, dot: false, activeDot: activePoint,
};

// Apply presets to direct chart children as well as exporting them for nested compositions.
function defaults(child: ReactNode, keys: unknown[], hover: Hover, config: ObsChartConfig, lift: number) {
  if (!isValidElement<Record<string, unknown>>(child)) return child;
  if (child.type === Tooltip) return <PlotTooltip tooltip={child} lift={lift} />;
  if (child.type === Bar) {
    const key = child.props.dataKey;
    const series = typeof key === "string" ? config[key] : undefined;
    // A pale series steps up one tone when hovered, so it never reads weaker than darker bars faded around it.
    const color = series?.activeColor ?? (series?.color === TONES.muted ? TONES.mid : undefined);
    return <HoverBar bar={child} keys={keys} hover={hover} color={color} />;
  }
  const preset = child.type === Line ? lineProps :
    child.type === XAxis ? xAxisProps() : child.type === YAxis ? yAxisProps() :
    child.type === CartesianGrid ? gridProps : undefined;
  return preset ? cloneElement(child, { ...preset, ...child.props }) : child;
}

export function ObsChart({ config, height, ariaLabel, className, hover = "fade", lift = 0, children }: {
  config: ObsChartConfig; height: number; ariaLabel: string; className?: string; hover?: Hover;
  /** Room kept between the tooltip and the plot, for labels the chart writes just above its bars. */
  lift?: number;
  children: ReactElement<{
    children?: ReactNode; accessibilityLayer?: boolean; "aria-label"?: string; margin?: Partial<Record<"top" | "right" | "bottom" | "left", number>>;
  }>;
}) {
  const parts = Children.toArray(children.props.children);
  const tooltip = parts.some(part => isValidElement(part) && part.type === Tooltip);
  const keys = parts.flatMap(part => isValidElement<{ dataKey?: unknown }>(part) && part.type === Bar ? [part.props.dataKey] : []);
  const { margin } = children.props;
  // Keep the band the tooltip sits in, above the plot.
  const room = tooltip && (margin?.top ?? 5) < TOOLTIP_BAND + lift ? { margin: { ...margin, top: TOOLTIP_BAND + lift } } : {};
  return (
    <ChartContainer config={config} className={cn("aspect-auto w-full", className)} style={{ height }}>
      {cloneElement(children, { accessibilityLayer: true, "aria-label": ariaLabel, ...room }, Children.map(children.props.children, child => defaults(child, keys, hover, config, lift)))}
    </ChartContainer>
  );
}

/** A narrow chart's tooltip wraps between its " · " parts, never inside one ("114 of / 305 people"). */
function Parts({ text }: { text: string }) {
  return text.split(" · ").map((part, i) => (
    <span key={i}>{i > 0 && " · "}<span className="whitespace-nowrap">{part}</span></span>
  ));
}

/**
 * One line about the hovered row, or a few: lines after the first are secondary. `hint` adds a quiet "what a click
 * does" after the first line, on the same line.
 */
export function ChartTooltipLine<Row>({ active, payload, format, hint }: {
  active?: boolean; payload?: readonly { payload?: Row }[]; format: (row: Row) => string | string[];
  hint?: (row: Row) => string | undefined;
}) {
  const row = payload?.[0]?.payload;
  const text = active && row != null ? format(row) : "";
  const [first, ...more] = typeof text === "string" ? [text] : text;
  if (!first) return null;
  const note = hint?.(row!);
  return (
    <div className="border-border bg-popover text-popover-foreground w-fit border px-2 py-1 font-sans text-xs/4 shadow-md dark:border-strong/40">
      <div><Parts text={first} />{note && <span className="text-muted-foreground"> · <Parts text={note} /></span>}</div>
      {more.map(line => <div key={line} className="text-muted-foreground"><Parts text={line} /></div>)}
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
