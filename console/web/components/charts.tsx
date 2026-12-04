import { useEffect, useId, useState } from "react";
import { Tooltip, TooltipContent, TooltipTrigger } from "@/components/ui/tooltip";
import { formatDay, formatUsd, formatUsdPrecise } from "@/lib/format";
import type { UsageLine, UsageSummary } from "@/lib/usage";
import { cn } from "@/lib/utils";

/** One day's bar: its spend, and what made it up (biggest first) for the tooltip. */
export interface DayBar {
  /** A UTC day, YYYY-MM-DD. */
  day: string;
  value: number;
  /** `mono` sets a model id in Geist Mono, as everywhere else. */
  parts?: { key: string; label: string; value: number; mono?: boolean }[];
}

/** How many parts a bar's tooltip lists before "N more". */
const TOOLTIP_PARTS = 3;

/**
 * Which bars get a date under them: the last bar, then every `step` bars back, at most `target` of them. Ranges of two
 * weeks or more step by whole weeks, so the ticks fall on the same weekday as today.
 */
export function tickIndices(count: number, target: number): number[] {
  if (count <= 0) return [];
  if (count <= target) return Array.from({ length: count }, (_, at) => at);
  let step = Math.ceil((count - 1) / Math.max(1, target - 1));
  if (count >= 14) step = Math.ceil(step / 7) * 7;
  const ticks: number[] = [];
  for (let at = count - 1; at >= 0; at -= step) ticks.unshift(at);
  return ticks;
}

/** Cents, as everywhere; only a day under a cent shows its four places ("$0.0021"), so it never reads "<$0.01". */
const tipUsd = (value: number) => (value > 0 && value < 0.01 ? formatUsdPrecise(value) : formatUsd(value));

/**
 * Daily spend as plain bars that fill their container's height. Above the plot: the peak day ("Peak $2.52 on Nov 18")
 * and a key for the dashed daily-average line, which gives "normal" a place to stand. Dates sit under their bars
 * ("Nov 17", the last one "Today"). Every bar has a tooltip with its day, spend and top parts ("Nov 17 · $2.41") on
 * hover, focus, or a tap on phones, beside the bar so the labels above stay readable. Today's bar is lighter: the day
 * isn't over, so it stays out of the average too. Give the figure a height (or put it in a flex column); the plot
 * takes what the labels leave.
 */
export function DailyBars({ bars, today, label = "Daily spend", className }: {
  bars: DayBar[];
  /** The current UTC day, drawn as in progress. */
  today?: string;
  /** What the bars measure, for screen readers. */
  label?: string;
  className?: string;
}) {
  const id = useId();
  const [tip, setTip] = useState<{ open: boolean; trigger: string | null }>({ open: false, trigger: null });
  const count = bars.length;
  const max = Math.max(0, ...bars.map(bar => bar.value));
  const peak = max > 0 ? bars.find(bar => bar.value === max) : undefined;
  const settled = bars.filter(bar => bar.day !== today);
  const average = settled.length >= 3 ? settled.reduce((sum, bar) => sum + bar.value, 0) / settled.length : 0;
  // Narrow ranges get slimmer bars so a week doesn't read as seven slabs.
  const width = count <= 10 ? 0.3 : 0.7;
  const summary = count
    ? `${label}, ${formatDay(bars[0].day)} to ${formatDay(bars[count - 1].day)}.` +
      (peak ? ` Highest ${formatUsd(peak.value)} on ${formatDay(peak.day)}.` : " Nothing spent.") +
      (average > 0 ? ` Average ${formatUsd(average)} a day.` : "")
    : label;

  // A tap opens a bar's tooltip (hover is mouse-only); a tap anywhere else closes it.
  useEffect(() => {
    if (!tip.open) return;
    const close = (event: PointerEvent) => {
      if (event.pointerType !== "mouse" && !(event.target as Element).closest?.(`[data-bars="${id}"]`)) setTip(value => ({ ...value, open: false }));
    };
    addEventListener("pointerdown", close);
    return () => removeEventListener("pointerdown", close);
  }, [tip.open, id]);

  return (
    <figure data-slot="daily-bars" className={cn("flex min-h-44 flex-col", className)}>
      <figcaption className="sr-only">{summary}</figcaption>
      <div aria-hidden="true" className="text-muted-foreground flex h-4 items-center justify-between gap-3 text-xs/4">
        <span className="truncate">
          {peak && <>Peak <span className="text-foreground font-mono tabular-nums">{formatUsd(peak.value)}</span> on {formatDay(peak.day)}</>}
        </span>
        {average > 0 && (
          <span className="flex shrink-0 items-center gap-1.5">
            <span className="border-chart-2 w-4 border-t border-dashed" />
            Average <span className="text-foreground font-mono tabular-nums">{formatUsd(average)}</span>
          </span>
        )}
      </div>
      <div data-bars={id} className="relative mt-2 min-h-0 flex-1">
        <Tooltip
          disableHoverablePopup
          open={tip.open}
          triggerId={tip.trigger}
          onOpenChange={(open, details) => setTip(value => ({ open, trigger: (open && details.trigger?.id) || value.trigger }))}
        >
          {({ payload }) => {
            const at = typeof payload === "number" ? payload : -1;
            const active = bars[at];
            // Beside the bar, level with the top of the plot, so it never covers the Peak and Average labels above it:
            // to the right in the left half, to the left in the right half.
            const side = at < count / 2 ? "right" : "left";
            return (
              <>
                <svg
                  viewBox={`0 0 ${count} 100`}
                  preserveAspectRatio="none"
                  aria-hidden="true"
                  className="absolute inset-0 size-full overflow-visible"
                >
                  {bars.map((bar, at) => {
                    const height = max > 0 && bar.value > 0 ? Math.max(1.5, (bar.value / max) * 100) : 0;
                    return (
                      <g key={bar.day}>
                        <TooltipTrigger
                          id={`${id}-${at}`}
                          payload={at}
                          delay={0}
                          closeOnClick={false}
                          onClick={() => setTip({ open: true, trigger: `${id}-${at}` })}
                          render={<rect x={at} y={0} width={1} height={100} />}
                          className="peer fill-transparent outline-none data-popup-open:fill-foreground/6"
                        />
                        {height > 0 && (
                          <rect
                            x={at + (1 - width) / 2}
                            width={width}
                            y={100 - height}
                            height={height}
                            shapeRendering="crispEdges"
                            className={cn(
                              "pointer-events-none transition-[fill] duration-100",
                              bar.day === today ? "fill-chart-2" : "fill-chart-3",
                              "peer-data-popup-open:fill-chart-5",
                            )}
                          />
                        )}
                      </g>
                    );
                  })}
                  {average > 0 && max > 0 && (
                    <line
                      x1="0" x2={count}
                      y1={100 - (average / max) * 100} y2={100 - (average / max) * 100}
                      stroke="var(--chart-2)" strokeDasharray="4 3" vectorEffect="non-scaling-stroke"
                      className="pointer-events-none"
                    />
                  )}
                  <line x1="0" x2={count} y1="100" y2="100" stroke="var(--ring)" vectorEffect="non-scaling-stroke" />
                </svg>
                <TooltipContent side={side} align="start" sideOffset={6} className="min-w-36 px-2.5 py-2">
                  {active && <BarTip bar={active} today={active.day === today} />}
                </TooltipContent>
              </>
            );
          }}
        </Tooltip>
      </div>
      <Ticks days={bars.map(bar => bar.day)} today={today} />
    </figure>
  );
}

export function DailySpend({ summary, className }: { summary: UsageSummary; className?: string }) {
  const bars = summary.daily.map(day => ({
    day: day.day,
    value: day.cost,
    parts: day.lines.map(line => ({ key: line.key, label: line.label, value: line.cost, mono: line.kind === "model" })),
  }));
  return <DailyBars className={className} today={summary.today} bars={bars} />;
}

function BarTip({ bar, today }: { bar: DayBar; today: boolean }) {
  const parts = (bar.parts ?? []).filter(part => part.value > 0);
  const shown = parts.slice(0, TOOLTIP_PARTS);
  const rest = parts.slice(TOOLTIP_PARTS);
  return (
    <div className="grid gap-1.5">
      <p className="text-[13px]/[18px] font-medium">
        {formatDay(bar.day)} · <span className="font-mono tabular-nums">{tipUsd(bar.value)}</span>
        {today && <span className="text-muted-foreground font-normal"> so far</span>}
      </p>
      {shown.length > 0 && (
        <dl className="grid grid-cols-[minmax(0,1fr)_auto] gap-x-4 gap-y-0.5 text-xs/4">
          {shown.map(part => (
            <div key={part.key} className="contents">
              <dt className={cn("text-muted-foreground truncate", part.mono && "font-mono")}>{part.label}</dt>
              <dd className="text-right font-mono tabular-nums">{tipUsd(part.value)}</dd>
            </div>
          ))}
          {rest.length > 0 && (
            <div className="contents">
              <dt className="text-muted-foreground">{rest.length} more</dt>
              <dd className="text-right font-mono tabular-nums">{tipUsd(rest.reduce((sum, part) => sum + part.value, 0))}</dd>
            </div>
          )}
        </dl>
      )}
    </div>
  );
}

/** Dates under their bars: more on wide screens, fewer on phones. The end ones hug the edges so none is clipped. */
function Ticks({ days, today }: { days: string[]; today?: string }) {
  const count = days.length;
  const tick = (at: number, phone: boolean) => {
    const start = at / count, end = (at + 1) / count;
    // Thin bars at the ends would push a centered date past the edge; a week's wide bars never do.
    const hug = count > 10;
    const style = hug && start < 0.08 ? { left: `${start * 100}%` }
      : hug && end > 0.92 ? { right: `${(1 - end) * 100}%` }
      : { left: `${((start + end) / 2) * 100}%`, transform: "translateX(-50%)" };
    return (
      <span key={`${phone ? "p" : "d"}${at}`} className={cn("absolute top-0 whitespace-nowrap", phone ? "sm:hidden" : "hidden sm:inline")} style={style}>
        {days[at] === today ? "Today" : formatDay(days[at])}
      </span>
    );
  };
  return (
    <div aria-hidden="true" className="text-muted-foreground relative mt-2 h-4 font-mono text-xs/4">
      {tickIndices(count, 8).map(at => tick(at, false))}
      {tickIndices(count, 4).map(at => tick(at, true))}
    </div>
  );
}

/** A model id without its provider ("anthropic/claude-opus-4-1" -> "claude-opus-4-1"), for phones. */
export const shortModel = (id: string) => id.slice(id.lastIndexOf("/") + 1);

/** What running time is, beside its name wherever it sits in a list of models. */
export const RUNNING_NOTE = "agents at work";

/**
 * A usage line's name: a model id in Geist Mono; "Running time" and "Image rendering" are words, in the body face, and
 * running time carries its muted note ("Running time · agents at work"), since it isn't a model. On phones a model
 * drops its provider, since the end of an id ("…-opus-4-1") is the part that tells models apart and an ellipsis would
 * cut it off.
 */
export function LineLabel({ line, className }: { line: Pick<UsageLine, "label" | "kind">; className?: string }) {
  const short = line.kind === "model" ? shortModel(line.label) : line.label;
  return (
    <span className={cn("min-w-0 truncate", line.kind === "model" && "font-mono", className)}>
      {short === line.label ? line.label : <><span className="sm:hidden">{short}</span><span className="hidden sm:inline">{line.label}</span></>}
      {line.kind === "sandbox" && <span className="text-muted-foreground"> · {RUNNING_NOTE}</span>}
    </span>
  );
}

/** A thin bar for a share of a whole, as in "Top models". */
export function ShareBar({ value, total, className }: { value: number; total: number; className?: string }) {
  const percent = total > 0 ? Math.max(1, Math.min(100, (value / total) * 100)) : 0;
  return (
    <div aria-hidden="true" className={cn("bg-chart-4/60 h-1 w-full", className)}>
      <div className="bg-chart-3 h-full" style={{ width: `${percent}%` }} />
    </div>
  );
}
