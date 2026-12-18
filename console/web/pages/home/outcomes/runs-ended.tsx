import type { RunStatus } from "@/lib/client/types";
import { TONES } from "@/components/obs/chart";
import { openRuns } from "@/components/obs/drawers/runs-filter";
import { inlineLinkStyle } from "@/components/obs/inline-link";
import { StatusDot } from "@/components/obs/status-dot";
import { Card } from "@/components/ui/card";
import { Tooltip, TooltipContent, TooltipTrigger } from "@/components/ui/tooltip";
import { useHomeState } from "@/lib/home-state";
import { formatCount, formatPercent } from "@/lib/time-words";
import { cn } from "@/lib/utils";
import type { Endings } from "./data";
import { useCanHandOff, useHandedOff } from "./handed-off";
import { Bone, LoadError } from "./parts";

type Key = "completed" | "handedOff" | "failed" | "stopped";
type Ending = { key: Key; label: string; color: string; tone?: "handedOff" | "error"; count: number; open: () => void };

/** What each ending means, on hover, so Completed isn't read as "solved". */
const meanings: Record<Key, string> = {
  completed: "The agent finished without an error or a handoff. That doesn't mean the person's problem was solved.",
  handedOff: "The agent ended the run with its handoff tool, passing the person to your team.",
  failed: "The run ended with an error before the agent could finish.",
  stopped: "Someone stopped the run before it finished.",
};

// Mock F's bar: completed in dark grey, handed off hatched in light greys, failed red, stopped pale.
const HATCH = "repeating-linear-gradient(135deg, var(--placeholder) 0 2px, var(--chart-4) 2px 5px)";
const share = (n: number, of: number) => formatPercent(of ? n / of : 0, 1);

function Head({ total }: { total?: string }) {
  return (
    <div className="flex items-baseline justify-between gap-4 px-5">
      <h2 className="text-[15px]/[22px] font-semibold">How runs ended</h2>
      {total && <span className="text-muted-foreground text-[13px]/5 tabular-nums">{total}</span>}
    </div>
  );
}

/** Every run ends one way; the parts add up to the total. A part opens its runs. Handed off is a completed run a
 *  handoff ended: it gets its own part when the API counts handoffs, and stays out for accounts whose agents can't hand
 *  off and never did. */
export function RunsEnded({ period, loading, failed, onRetry, when, onOpen }: {
  period?: Endings; loading: boolean; failed: boolean; onRetry: () => void; when: string;
  onOpen: (status: RunStatus) => void;
}) {
  const { window, agent } = useHomeState();
  const scope = { since: window.since, until: window.until, agent };
  const handed = useHandedOff(scope);
  const canHandOff = useCanHandOff(agent);
  // A failed or unsupported handoff count leaves the three parts the totals know about.
  const handedOff = handed.data?.runs;
  const split = handedOff !== undefined && (handedOff > 0 || canHandOff !== false);

  if (loading || failed || !period || handed.loading) {
    return (
      <Card className="gap-0 py-5">
        <Head />
        <div className="px-5">
          {failed ? <div className="mt-4"><LoadError what="how runs ended" onRetry={onRetry} /></div> : (
            <>
              <Bone className="mt-4 h-3.5 w-full" />
              <div className="mt-3 grid grid-cols-4 border-t pt-3">
                {[0, 1, 2, 3].map(i => <Bone key={i} className="mr-3.5 h-[54px]" />)}
              </div>
            </>
          )}
        </div>
      </Card>
    );
  }
  // Parts read from a summary that stopped short wouldn't add up.
  if (period.truncated || handed.data?.truncated) {
    return (
      <Card className="gap-0 py-5">
        <Head />
        <p className="text-muted-foreground mt-3 px-5 text-sm/5">How runs ended can't be measured for this range.</p>
      </Card>
    );
  }
  const { runs, active } = period;
  const finished = runs - active;
  const total = `${formatCount(runs)} ${runs === 1 ? "run" : "runs"} ${when}` + (active ? ` · ${formatCount(active)} not finished yet` : "");
  if (!runs) {
    return (
      <Card className="gap-0 py-5">
        <Head />
        <p className="text-muted-foreground mt-3 px-5 text-sm/5">No runs {when}.</p>
      </Card>
    );
  }
  const endings: Ending[] = [
    split ? {
      key: "completed", label: "Completed", color: TONES.strong, count: Math.max(0, period.completed - handedOff),
      open: () => openRuns({ ...scope, status: ["completed"], handedOff: false }),
    } : { key: "completed", label: "Completed", color: TONES.strong, count: period.completed, open: () => onOpen("completed") },
    ...(split ? [{
      key: "handedOff", label: "Handed off", color: HATCH, tone: "handedOff", count: handedOff,
      open: () => openRuns({ ...scope, handedOff: true }),
    } satisfies Ending] : []),
    { key: "failed", label: "Failed", color: TONES.error, tone: "error", count: period.failed, open: () => onOpen("failed") },
    { key: "stopped", label: "Stopped", color: TONES.muted, count: period.stopped, open: () => onOpen("cancelled") },
  ];
  return (
    <Card className="gap-0 pt-5 pb-1">
      <Head total={total} />
      <div className="px-5">
        <div className="mt-4 flex h-3.5 gap-0.5" role="img"
          aria-label={endings.map(e => `${e.label} ${formatCount(e.count)}`).join(", ")}>
          {finished > 0 && endings.filter(e => e.count > 0).map(e => (
            <Tooltip key={e.key}>
              <TooltipTrigger render={<span />} delay={0} className="block h-full min-w-[3px] cursor-default"
                style={{ flexGrow: e.count, background: e.color }} />
              <TooltipContent side="bottom">{e.label} · {formatCount(e.count)} · {share(e.count, runs)}</TooltipContent>
            </Tooltip>
          ))}
        </div>
        <div className={cn("mt-3 grid border-t", endings.length === 4 ? "grid-cols-4" : "grid-cols-3")}>
          {endings.map((e, i) => (
            <button key={e.key} type="button" onClick={e.open}
              className={cn(
                "group grid cursor-pointer content-start gap-0.5 py-3 pr-3.5 text-left outline-none",
                "focus-visible:ring-ring focus-visible:ring-2 focus-visible:ring-inset",
                i > 0 && "border-l pl-3.5",
              )}>
              <Tooltip>
                <TooltipTrigger render={<span />} delay={300} className="w-fit text-[13px]/5">
                  {e.tone ? <StatusDot tone={e.tone}>{e.label}</StatusDot> : e.label}
                </TooltipTrigger>
                <TooltipContent side="top" align="start" className="max-w-64">{meanings[e.key]}</TooltipContent>
              </Tooltip>
              <span className="text-[22px]/7 tabular-nums">
                <span className={inlineLinkStyle + " group-hover:decoration-foreground group-focus-visible:decoration-foreground"}>
                  {formatCount(e.count)}
                </span>
              </span>
              <span className="text-muted-foreground text-xs/4">{share(e.count, runs)} of runs</span>
            </button>
          ))}
        </div>
        {!split && handed.data && canHandOff === false && (
          <p className="text-muted-foreground border-t py-2.5 text-xs/4">
            {agent ? `${agent} has no handoff tool` : "None of your agents has a handoff tool"}, so no run counts as handed off.
          </p>
        )}
      </div>
    </Card>
  );
}
