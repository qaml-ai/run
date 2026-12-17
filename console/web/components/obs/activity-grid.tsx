import { useMemo, useRef, useState, type CSSProperties, type KeyboardEvent } from "react";
import { formatCount, formatDayLabel } from "@/lib/time-words";
import { cn } from "@/lib/utils";

export type ActivityGridProps = {
  days: { date: string /* YYYY-MM-DD local */; runs: number; failed: number }[];
  span: "year" | "6-months";
  onPickDay?: (date: string) => void;
  label: string;
  /** Days before this instant weren't recorded: they read "Not recorded", never "no runs". */
  recordedSince?: number | null;
  /** The picked day keeps its outline. */
  picked?: string;
  /** Local YYYY-MM-DD; defaults to the browser's today. */
  today?: string;
  /** Days to mark with a small diamond, with words for the tooltip ("new setup cfg 9e40"). */
  marks?: Record<string, string>;
};

type Day = ActivityGridProps["days"][number];
type Cell = { date: string; runs: number; failed: number; recorded: boolean; out: boolean };

const two = (n: number) => String(n).padStart(2, "0");
export const ymd = (d: Date) => `${d.getFullYear()}-${two(d.getMonth() + 1)}-${two(d.getDate())}`;
const parse = (date: string) => {
  const [y, m, d] = date.split("-").map(Number);
  return new Date(y, m - 1, d);
};
const addDays = (date: Date, n: number) => new Date(date.getFullYear(), date.getMonth(), date.getDate() + n);
const weekday = new Intl.DateTimeFormat("en-US", { weekday: "short" });
const month = new Intl.DateTimeFormat("en-US", { month: "short" });

/**
 * Shades come from the grid's own quartiles of busy days, darkest at about 60% ink, so a steady job reads calm.
 * A steady series (the middle 80% within 35% of the median) gets one even shade.
 */
export function activityShape(days: readonly Day[]) {
  const values = days.map(d => d.runs).filter(n => n > 0).sort((a, b) => a - b);
  const q = (f: number) => values[Math.min(values.length - 1, Math.floor(f * values.length))] ?? 0;
  const steady = values.length > 0 && (q(0.9) - q(0.1)) / Math.max(1, q(0.5)) < 0.35;
  return { cuts: [q(0.25), q(0.5), q(0.75)], steady };
}

/** A steady job's missed days: zero-run days between its first and last run, when there are only a few. */
export function missedDays(days: readonly Day[], recordedSince?: number | null) {
  const first = days.findIndex(d => d.runs > 0);
  let last = days.length - 1;
  while (last >= 0 && !days[last].runs) last--;
  if (first < 0 || !activityShape(days).steady) return [];
  const since = recordedSince ? ymd(new Date(recordedSince)) : "";
  const missed = days.slice(first, last + 1).filter(d => !d.runs && d.date >= since).map(d => d.date);
  return missed.length <= 3 ? missed : [];
}

const SHADES = [16, 28, 42, 58];
const shade = (percent: number): CSSProperties => ({ background: `color-mix(in oklab, var(--foreground) ${percent}%, var(--card))` });

function level(runs: number, { cuts, steady }: ReturnType<typeof activityShape>) {
  if (steady) return 1;
  return runs < cuts[0] ? 0 : runs < cuts[1] ? 1 : runs < cuts[2] ? 2 : 3;
}

function tip(cell: Cell, today: string, mark?: string) {
  const name = cell.date === today ? "Today" : `${weekday.format(parse(cell.date))}, ${formatDayLabel(cell.date, parse(today))}`;
  const suffix = mark ? ` · ${mark}` : "";
  if (!cell.recorded) return `${name} · not recorded`;
  if (!cell.runs) return `${name} · no runs${suffix}`;
  return `${name} · ${formatCount(cell.runs)} ${cell.runs === 1 ? "run" : "runs"}${cell.failed ? ` · ${formatCount(cell.failed)} failed` : ""}${suffix}`;
}

function useCells({ days, span, recordedSince, today }: Pick<ActivityGridProps, "days" | "span" | "recordedSince"> & { today: string }) {
  return useMemo(() => {
    const byDate = new Map(days.map(d => [d.date, d]));
    const end = parse(today);
    const since = recordedSince ? ymd(new Date(recordedSince)) : "";
    let start: Date;
    if (span === "year") {
      // 53 weeks, Monday first, ending with this week.
      start = addDays(end, -((end.getDay() + 6) % 7) - 52 * 7);
    } else {
      // A calendar from the week of the first day given, Sunday first, at most 26 weeks.
      const first = days.length ? parse(days[0].date) : end;
      const earliest = addDays(end, -end.getDay() - 25 * 7);
      const from = first < earliest ? earliest : first;
      start = addDays(from, -from.getDay());
    }
    const weeks = Math.ceil((Math.round((+end - +start) / 86_400_000) + 1) / 7);
    const first = span === "6-months" && days.length ? days[0].date : "";
    const cells: Cell[] = [];
    for (let i = 0; i < weeks * 7; i++) {
      const date = ymd(addDays(start, i));
      const day = byDate.get(date);
      cells.push({
        date, runs: day?.runs ?? 0, failed: day?.failed ?? 0,
        recorded: date >= since, out: date > today || date < first,
      });
    }
    return { cells, weeks, start };
  }, [days, span, recordedSince, today]);
}

/**
 * Above the day, kept inside the grid's frame: near the right edge its right side lines up with the day's, near the
 * left edge its left side does, and elsewhere it centres on the day.
 */
function Tooltip({ text, at }: { text: string; at: { x: number; y: number; width: number; half: number } }) {
  const style = at.x > at.width - 140 ? { right: at.width - at.x - at.half, top: at.y }
    : at.x < 140 ? { left: at.x - at.half, top: at.y } : { left: at.x, top: at.y };
  return (
    <div role="tooltip" style={style}
      className={cn("border-border bg-popover text-popover-foreground pointer-events-none absolute z-10 w-max -translate-y-full border px-2 py-1 text-xs/4 whitespace-nowrap shadow-md dark:border-strong/40",
        "left" in style && at.x >= 140 && "-translate-x-1/2")}>
      {text}
    </div>
  );
}

/** Daily runs as a year of weeks (an agent) or a small month calendar (a session). Days with runs open on click. */
export function ActivityGrid({ days, span, onPickDay, label, recordedSince, picked, today: todayProp, marks }: ActivityGridProps) {
  const today = todayProp ?? ymd(new Date());
  const { cells, weeks, start } = useCells({ days, span, recordedSince, today });
  const shape = useMemo(() => activityShape(days), [days]);
  const frame = useRef<HTMLDivElement>(null);
  const [hover, setHover] = useState<{ text: string; at: { x: number; y: number; width: number; half: number } }>();
  const firstFocus = cells.findIndex(c => c.date === (picked ?? today));
  const [focus, setFocus] = useState(firstFocus);
  const year = span === "year";

  function show(index: number, element: HTMLElement) {
    const box = frame.current?.getBoundingClientRect();
    const rect = element.getBoundingClientRect();
    if (!box) return;
    setHover({
      text: tip(cells[index], today, marks?.[cells[index].date]),
      at: { x: rect.left - box.left + rect.width / 2, y: rect.top - box.top - 6, width: box.width, half: rect.width / 2 },
    });
  }

  function move(event: KeyboardEvent<HTMLDivElement>) {
    const step = { ArrowUp: year ? -1 : -7, ArrowDown: year ? 1 : 7, ArrowLeft: year ? -7 : -1, ArrowRight: year ? 7 : 1 }[event.key];
    if (step === undefined) return;
    event.preventDefault();
    let next = focus + step;
    while (cells[next]?.out) next += Math.sign(step);
    if (!cells[next]) return;
    setFocus(next);
    frame.current?.querySelector<HTMLElement>(`[data-index="${next}"]`)?.focus();
  }

  const button = (cell: Cell, index: number, className: string, style?: CSSProperties, children?: string) => {
    if (cell.out) return <span key={cell.date} aria-hidden="true" />;
    const mark = marks?.[cell.date];
    const text = tip(cell, today, mark);
    const active = cell.date === picked;
    return (
      <button key={cell.date} type="button" data-index={index} aria-label={text} tabIndex={index === focus ? 0 : -1}
        aria-disabled={!cell.runs || !onPickDay ? true : undefined}
        className={cn(
          "focus-visible:outline-foreground outline-offset-1 hover:outline-[1.5px] hover:outline-foreground focus-visible:outline-[1.5px] focus-visible:outline",
          cell.runs && onPickDay ? "cursor-pointer" : "cursor-default",
          (cell.date === today || active) && "outline-foreground outline outline-[1.5px]",
          className,
        )}
        style={style}
        onMouseEnter={event => show(index, event.currentTarget)}
        onFocus={event => {
          setFocus(index);
          show(index, event.currentTarget);
        }}
        onMouseLeave={() => setHover(undefined)} onBlur={() => setHover(undefined)}
        onClick={() => { if (cell.runs) onPickDay?.(cell.date); }}>
        {children}
        {mark && year && (
          <span aria-hidden="true" className="border-foreground bg-card pointer-events-none absolute top-1/2 left-1/2 size-[7px] -translate-1/2 rotate-45 border-[1.25px]" />
        )}
        <span className="sr-only">{text}</span>
      </button>
    );
  };

  if (!year) {
    return (
      <div ref={frame} className="relative" role="group" aria-label={label} onKeyDown={move}>
        <div className="text-muted-foreground mb-1.5 grid grid-cols-7 gap-1 text-center text-xs/4" aria-hidden="true">
          {["S", "M", "T", "W", "T", "F", "S"].map((d, i) => <span key={i}>{d}</span>)}
        </div>
        <div className="grid grid-cols-7 gap-1">
          {cells.map((cell, i) => button(cell, i,
            cn("flex h-7 items-center justify-center text-xs/4 tabular-nums",
              !cell.recorded ? "text-muted-foreground" : !cell.runs ? "bg-background text-muted-foreground shadow-[inset_0_0_0_1px_var(--border)]"
                : cell.failed ? "bg-destructive text-white" : ""),
            cell.recorded && cell.runs && !cell.failed ? shade(SHADES[1]) : undefined,
            String(parse(cell.date).getDate())))}
        </div>
        {hover && <Tooltip {...hover} />}
      </div>
    );
  }

  const months: { at: number; text: string }[] = [];
  for (let w = 0; w < weeks; w++) {
    const sunday = addDays(start, w * 7 + 6);
    const previous = addDays(sunday, -7);
    const starts = w === 0 ? sunday.getDate() <= 7 : sunday.getMonth() !== previous.getMonth();
    if (starts && w <= weeks - 3) months.push({ at: w / weeks, text: month.format(sunday) });
  }
  return (
    <div ref={frame} className="relative flex gap-2" role="group" aria-label={label} onKeyDown={move}>
      <div className="text-muted-foreground grid shrink-0 grid-rows-[20px_repeat(7,minmax(0,1fr))] gap-y-[3px] text-[11px]/none" aria-hidden="true">
        <span />
        {["Mon", "", "Wed", "", "Fri", "", ""].map((d, i) => <span key={i} className="flex items-center">{d}</span>)}
      </div>
      <div className="min-w-0 flex-1">
        <div className="text-muted-foreground relative h-5 text-[11px]/4" aria-hidden="true">
          {months.map(m => <span key={m.at} className="absolute top-0" style={{ left: `${m.at * 100}%` }}>{m.text}</span>)}
        </div>
        <div className="grid grid-flow-col grid-rows-7 gap-[3px]" style={{ gridAutoColumns: "minmax(0, 1fr)" }}>
          {cells.map((cell, i) => button(cell, i,
            cn("relative aspect-square w-full", !cell.recorded ? "" : !cell.runs && "bg-background shadow-[inset_0_0_0_1px_var(--border)]"),
            !cell.recorded ? undefined : cell.runs ? shade(SHADES[level(cell.runs, shape)]) : undefined))}
        </div>
      </div>
      {hover && <Tooltip {...hover} />}
    </div>
  );
}

/** The key that goes beside an activity grid's title. `marked` adds the diamond's meaning. */
export function ActivityLegend({ span, marked }: { span: ActivityGridProps["span"]; marked?: string }) {
  if (span === "6-months") {
    return (
      <div className="text-muted-foreground flex gap-3 text-xs/4">
        <span className="inline-flex items-center gap-1.5"><span aria-hidden="true" className="size-2" style={shade(SHADES[1])} />Ran</span>
        <span className="inline-flex items-center gap-1.5"><span aria-hidden="true" className="bg-destructive size-2" />A run failed</span>
      </div>
    );
  }
  return (
    <div className="text-muted-foreground flex items-center gap-4 text-xs/4" aria-hidden="true">
      {marked && (
        <span className="inline-flex items-center gap-1.5">
          <span className="border-foreground bg-card mx-px size-[7px] rotate-45 border" />{marked}
        </span>
      )}
      <span className="inline-flex items-center gap-1.5">
        Less
        {SHADES.map(percent => <span key={percent} className="size-2.5" style={shade(percent)} />)}
        More
      </span>
    </div>
  );
}
