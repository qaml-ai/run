import { useState } from "react";
import { useOffset, usePlotArea, useXAxisDomain, useXAxisScale } from "recharts";
import { Tooltip, TooltipContent, TooltipTrigger } from "@/components/ui/tooltip";
import type { ConfigChange } from "@/lib/config-changes";
import { formatClock, formatDayLabel } from "@/lib/time-words";
import { cn } from "@/lib/utils";
import { InlineLink } from "./inline-link";

export type ConfigMarkersProps = {
  changes: ConfigChange[];
  /** The chart's x-axis categories in order, as local YYYY-MM-DD days. */
  days: string[];
  onCompare: (change: ConfigChange) => void;
};

const short = (hash: string) => hash.slice(0, 4);
const DIAMOND = 7;

function Diamond({ active, className }: { active?: boolean; className?: string }) {
  return (
    <span aria-hidden="true" className={cn("block rotate-45 border-[1.25px] border-foreground", active ? "bg-foreground" : "bg-card", className)}
      style={{ width: DIAMOND, height: DIAMOND }} />
  );
}

/** "◇ Config changed", for the chart's key when it has markers. */
export function ConfigMarkerKey() {
  return <span className="text-muted-foreground inline-flex items-center gap-1.5 text-xs/4"><Diamond className="mx-px" />Config changed</span>;
}

function Marker({ x, top, bottom, y, day, changes, onCompare }: {
  x: number; top: number; bottom: number; y: number; day: string; changes: ConfigChange[]; onCompare: ConfigMarkersProps["onCompare"];
}) {
  const [open, setOpen] = useState(false);
  const agents = new Set(changes.map(c => c.agent));
  const date = formatDayLabel(day);
  const title = agents.size === 1 ? `${changes[0].agent} changed on ${date}` : `${agents.size} agents changed on ${date}`;
  return (
    <g>
      {open && <line x1={x} x2={x} y1={top} y2={bottom} stroke="var(--foreground)" strokeWidth={1} strokeDasharray="2 3" />}
      <foreignObject x={x - 8} y={y - 8} width={16} height={16} overflow="visible">
        {/* A tooltip the pointer can move into (the console's shared one); Enter on the diamond compares the first change. */}
        <Tooltip open={open} onOpenChange={setOpen}>
          <TooltipTrigger delay={80} closeDelay={160}
            render={<button type="button" aria-label={`${title}. Compare runs`} />}
            onClick={() => { setOpen(false); onCompare(changes[0]); }}
            className="focus-visible:ring-ring grid size-4 cursor-pointer place-items-center outline-none focus-visible:ring-2">
            <Diamond active={open} />
          </TooltipTrigger>
          <TooltipContent side="bottom" sideOffset={6} className="w-[288px] max-w-[288px] p-0 text-[13px]/5">
            <p className="border-b px-3 py-2 text-[13px]/5 font-semibold">{title}</p>
            <ul className="divide-y">
              {changes.map(change => (
                <li key={`${change.agent}:${change.toHash}`} className="grid gap-0.5 px-3 py-2.5 text-[13px]/5">
                  <span><span className="font-medium">{change.agent}</span><span className="text-muted-foreground"> · new setup first ran {formatClock(change.at)}</span></span>
                  <span className="text-muted-foreground font-mono text-xs/4">cfg {short(change.fromHash)} → cfg {short(change.toHash)}</span>
                  <span className="mt-1"><InlineLink onClick={() => { setOpen(false); onCompare(change); }}>Compare runs</InlineLink></span>
                </li>
              ))}
            </ul>
          </TooltipContent>
        </Tooltip>
      </foreignObject>
    </g>
  );
}

/**
 * Diamonds under the x axis on the days an agent's setup changed. Render it inside a category-axis chart, after its
 * axes, like `LimitLine`. It sits in the axis's room below the tick labels; a chart with no bottom margin needs 8px.
 * Hovering a diamond draws a dotted line up the chart and opens the changes that day, each with "Compare runs"
 * (pass `openConfigChange` from `lib/config-changes` as `onCompare` to open the agent's before-and-after drawer).
 */
export function ConfigMarkers({ changes, days, onCompare }: ConfigMarkersProps) {
  const plot = usePlotArea();
  const offset = useOffset();
  const scale = useXAxisScale();
  const domain = useXAxisDomain();
  if (!plot || !offset || !scale || !domain || !changes.length) return null;
  const byDay = new Map<string, ConfigChange[]>();
  for (const change of changes) {
    if (days.includes(change.day)) byDay.set(change.day, [...(byDay.get(change.day) ?? []), change]);
  }
  const bottom = plot.y + plot.height;
  return [...byDay].map(([day, list]) => {
    const category = domain[days.indexOf(day)];
    const x = category === undefined ? undefined : scale(category, { position: "middle" });
    if (x === undefined) return null;
    return <Marker key={day} x={x} top={plot.y} bottom={bottom} y={bottom + offset.bottom - 7} day={day} changes={list} onCompare={onCompare} />;
  });
}
