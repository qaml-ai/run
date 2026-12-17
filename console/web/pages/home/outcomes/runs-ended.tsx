import type { RunStatus } from "@/lib/client/types";
import { TONES } from "@/components/obs/chart";
import { inlineLinkStyle } from "@/components/obs/inline-link";
import { StatusDot } from "@/components/obs/status-dot";
import { Card } from "@/components/ui/card";
import { Tooltip, TooltipContent, TooltipTrigger } from "@/components/ui/tooltip";
import { formatCount, formatPercent } from "@/lib/time-words";
import { cn } from "@/lib/utils";
import type { Endings } from "./data";
import { Bone, LoadError } from "./parts";

type Ending = { key: "completed" | "failed" | "stopped"; label: string; status: RunStatus; color: string; marked: boolean };
const endings: Ending[] = [
  { key: "completed", label: "Completed", status: "completed", color: TONES.strong, marked: false },
  { key: "failed", label: "Failed", status: "failed", color: TONES.error, marked: true },
  { key: "stopped", label: "Stopped", status: "cancelled", color: TONES.muted, marked: false },
];

const share = (n: number, of: number) => formatPercent(of ? n / of : 0, 1);

function Head({ total }: { total?: string }) {
  return (
    <div className="flex items-baseline justify-between gap-4 px-5">
      <h2 className="text-[15px]/[22px] font-semibold">How runs ended</h2>
      {total && <span className="text-muted-foreground text-[13px]/5 tabular-nums">{total}</span>}
    </div>
  );
}

/** Every run ends one way; the parts add up to the total. A part opens its runs. */
export function RunsEnded({ period, loading, failed, onRetry, when, onOpen }: {
  period?: Endings; loading: boolean; failed: boolean; onRetry: () => void; when: string;
  onOpen: (status: RunStatus) => void;
}) {
  if (loading || failed || !period) {
    return (
      <Card className="gap-0 py-5">
        <Head />
        <div className="px-5">
          {failed ? <div className="mt-4"><LoadError what="how runs ended" onRetry={onRetry} /></div> : (
            <>
              <Bone className="mt-4 h-3.5 w-full" />
              <div className="mt-3 grid grid-cols-3 border-t pt-3">
                {endings.map(({ key }) => <Bone key={key} className="mr-3.5 h-[54px]" />)}
              </div>
            </>
          )}
        </div>
      </Card>
    );
  }
  if (period.truncated) {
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
  return (
    <Card className="gap-0 pt-5 pb-1">
      <Head total={total} />
      <div className="px-5">
        <div className="mt-4 flex h-3.5 gap-0.5" role="img"
          aria-label={endings.map(e => `${e.label} ${formatCount(period[e.key])}`).join(", ")}>
          {finished > 0 && endings.filter(e => period[e.key] > 0).map(e => (
            <Tooltip key={e.key}>
              <TooltipTrigger render={<span />} delay={0} className="block h-full min-w-[3px] cursor-default"
                style={{ flexGrow: period[e.key], background: e.color }} />
              <TooltipContent side="bottom">{e.label} · {formatCount(period[e.key])} · {share(period[e.key], runs)}</TooltipContent>
            </Tooltip>
          ))}
        </div>
        <div className="mt-3 grid grid-cols-3 border-t">
          {endings.map((e, i) => (
            <button key={e.key} type="button" onClick={() => onOpen(e.status)}
              className={cn(
                "group grid cursor-pointer content-start gap-0.5 py-3 pr-3.5 text-left outline-none",
                "focus-visible:ring-ring focus-visible:ring-2 focus-visible:ring-inset",
                i > 0 && "border-l pl-3.5",
              )}>
              <span className="text-[13px]/5">{e.marked ? <StatusDot tone="error">{e.label}</StatusDot> : e.label}</span>
              <span className="text-[22px]/7 tabular-nums">
                <span className={inlineLinkStyle + " group-hover:decoration-foreground group-focus-visible:decoration-foreground"}>
                  {formatCount(period[e.key])}
                </span>
              </span>
              <span className="text-muted-foreground text-xs/4">{share(period[e.key], runs)} of runs</span>
            </button>
          ))}
        </div>
      </div>
    </Card>
  );
}
