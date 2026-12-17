import { useEffect, useLayoutEffect, useRef, useState, type ReactNode } from "react";
import { Bar, BarChart, XAxis, YAxis, useActiveTooltipLabel } from "recharts";
import { ChartTooltipLine, ObsChart, TONES, UsualBand, barProps, type Tone } from "@/components/obs/chart";
import { ChartTooltip } from "@/components/ui/chart";
import { Card } from "@/components/ui/card";
import { formatDayLabel } from "@/lib/time-words";
import type { UsualRange } from "@/lib/usual-range";
import { cn } from "@/lib/utils";

export type DayRow = { day: string; inRange: boolean; isToday: boolean } & Record<string, unknown>;
export type Series = { key: string; tone: Tone; opacity?: number };

/** Reports the keyboard- or pointer-active day, so Enter can pick it. */
function ActiveDay({ onChange }: { onChange: (day: string | undefined) => void }) {
  const label = useActiveTooltipLabel();
  useEffect(() => onChange(label == null ? undefined : String(label)), [label, onChange]);
  return null;
}

/**
 * One bar a local day, stacked bottom to top in `series` order. Days outside the range are context: lighter, a tooltip
 * only. Clicking or pressing Enter on a day inside the range picks it (or clears it when it's already picked).
 */
export function DailyChart<Row extends DayRow>({
  rows, series, height, ariaLabel, tooltip, highlight, picked, onPick, usual, showUsual = false, max, empty = "No runs ended on these days.", emptyAction,
}: {
  rows: Row[]; series: Series[]; height: number; ariaLabel: string; tooltip: (row: Row) => string;
  highlight?: string[]; picked?: string; onPick?: (day: string | undefined) => void;
  /** The usual range sets the scale always, and draws only while asked (a Worth a look row is hovered). */
  usual?: UsualRange; showUsual?: boolean; max: number; empty?: string; emptyAction?: ReactNode;
}) {
  const active = useRef<string>(undefined);
  // The chart fills its card: it takes the room left beside the figures, never less than `height`.
  const box = useRef<HTMLDivElement>(null);
  const [size, setSize] = useState<{ width: number; height: number }>();
  useLayoutEffect(() => {
    const element = box.current;
    if (!element || typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver(([entry]) => setSize({ width: entry.contentRect.width, height: entry.contentRect.height }));
    observer.observe(element);
    return () => observer.disconnect();
  }, []);
  const [hovered, setHovered] = useState<string>();
  const pickable = (day?: string) => !!day && !!onPick && rows.some(row => row.day === day && row.inRange);
  const pick = (day?: string) => {
    if (!pickable(day)) return;
    onPick!(day === picked ? undefined : day);
  };
  const lit = highlight ?? (picked ? [picked] : undefined);
  const config = Object.fromEntries(series.map(({ key, tone }) => [key, { color: TONES[tone] }]));
  const count = rows.length;
  // Long ranges label every fifth day and the last, so labels never crowd.
  const ticks = count > 14 ? rows.filter((_, i) => (i % 5 === 0 && i < count - 3) || i === count - 1).map(row => row.day) : undefined;
  // Narrow slots show day numbers, with the month on the first day and on the 1st.
  const compact = !!size && size.width / count < 46;
  const label = (day: string) => {
    const date = new Date(day + "T00:00:00");
    const row = rows.find(r => r.day === day);
    if (row?.isToday) return "Today";
    const shown = ticks ?? rows.map(r => r.day);
    const before = shown[shown.indexOf(day) - 1];
    const newMonth = !before || new Date(before + "T00:00:00").getMonth() !== date.getMonth();
    return compact && !newMonth ? String(date.getDate()) : formatDayLabel(day);
  };
  const top = Math.max(max, usual?.high ?? 0) * 1.08 || 1;
  if (max <= 0) {
    return (
      <div className="text-muted-foreground flex flex-col items-center justify-center gap-1 border border-dashed text-[13px]/5" style={{ height: Math.min(height, 120) }}>
        <span>{empty}</span>
        {emptyAction}
      </div>
    );
  }
  return (
    <div ref={box} className="relative flex-1" style={{ minHeight: height }}>
    <div
      className={cn("absolute inset-0 -mx-1", pickable(hovered) && "[&_.recharts-bar-rectangle]:cursor-pointer")}
      onKeyDown={event => {
        if ((event.key === "Enter" || event.key === " ") && pickable(active.current)) {
          event.preventDefault();
          pick(active.current);
        }
      }}
    >
      <ObsChart config={config} height={Math.max(height, size?.height ?? 0)} ariaLabel={ariaLabel}>
        <BarChart data={rows} barCategoryGap="22%" margin={{ top: 4, right: count > 14 ? 16 : 4, bottom: 0, left: count > 14 ? 16 : 4 }}
          onClick={state => pick(state.activeLabel == null ? undefined : String(state.activeLabel))}
          onMouseMove={state => setHovered(state.activeLabel == null ? undefined : String(state.activeLabel))}
          onMouseLeave={() => setHovered(undefined)}>
          {/* Every day keeps its label up to two weeks; the first and last labels stay inside the plot. */}
          <XAxis dataKey="day" ticks={ticks} interval={0} minTickGap={0}
            tickFormatter={(day: string) => label(day)} />
          <YAxis hide domain={[0, top]} />
          <UsualBand range={showUsual ? usual : undefined} />
          <ChartTooltip content={<ChartTooltipLine<Row> format={tooltip} />} />
          {series.map(({ key, opacity }) => (
            <Bar key={key} {...barProps({ highlight: lit, xKey: "day" })} dataKey={key} stackId="day"
              fill={`var(--color-${key})`} fillOpacity={opacity} />
          ))}
          <ActiveDay onChange={day => { active.current = day; }} />
        </BarChart>
      </ObsChart>
    </div>
    </div>
  );
}

export type KeyItem = { label: string; tone?: Tone; opacity?: number; shape?: "square" | "band" | "diamond" };

/** The chart's key: squares for bars, a pale block for the usual range while it shows, a diamond for config changes. */
export function Key({ items }: { items: KeyItem[] }) {
  return (
    <div className="text-muted-foreground flex flex-wrap items-center justify-end gap-x-4 gap-y-1 text-xs/4">
      {items.map(({ label, tone = "ink", opacity, shape = "square" }) => (
        <span key={label} className="inline-flex items-center gap-1.5 whitespace-nowrap">
          {shape === "square" && <span aria-hidden="true" className="size-2" style={{ background: TONES[tone], opacity }} />}
          {shape === "band" && <span aria-hidden="true" className="h-2.5 w-3 bg-[var(--foreground)] opacity-[0.12]" />}
          {shape === "diamond" && <span aria-hidden="true" className="size-2 rotate-45 border border-current" />}
          {label}
        </span>
      ))}
    </div>
  );
}

export type Figure = { label: ReactNode; value: ReactNode; note?: ReactNode };

/** The chart card: the chart on the left, its figures down the right (stacked under it on narrow screens). */
export function ChartCard({ title, keyItems, figures, top, children, below, className }: {
  title: string; keyItems?: KeyItem[]; figures?: Figure[]; top?: ReactNode; children: ReactNode; below?: ReactNode;
  className?: string;
}) {
  return (
    <Card className={cn("gap-0 py-0", className)}>
      <div className={cn("grid min-w-0", figures && "lg:grid-cols-[minmax(0,1fr)_minmax(260px,320px)]")}>
        <section aria-label={title} className="flex min-w-0 flex-col gap-3 p-5">
          <div className="flex flex-wrap items-start justify-between gap-x-6 gap-y-2">
            <h2 className="text-[15px]/[22px] font-semibold">{title}</h2>
            {keyItems && <Key items={keyItems} />}
          </div>
          {top}
          {children}
          {below}
        </section>
        {figures && (
          <dl className="flex flex-col border-t px-5 lg:border-t-0 lg:border-l">
            {figures.map((figure, i) => (
              <div key={i} className="flex flex-col border-b py-3 last:border-b-0">
                <dt className="text-muted-foreground text-[13px]/5">{figure.label}</dt>
                <dd className="flex flex-wrap items-baseline gap-x-2">
                  <span className="text-xl/7 font-medium tabular-nums">{figure.value}</span>
                  {figure.note && <span className="text-muted-foreground text-[13px]/5">{figure.note}</span>}
                </dd>
              </div>
            ))}
          </dl>
        )}
      </div>
    </Card>
  );
}
