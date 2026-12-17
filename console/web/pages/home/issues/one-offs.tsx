import { useMemo, useState } from "react";
import { ChevronRight } from "lucide-react";
import { inlineLinkStyle } from "@/components/obs/inline-link";
import { markTool, Parts } from "@/components/obs/issue-table";
import { Collapsible, CollapsibleContent, CollapsibleTrigger } from "@/components/ui/collapsible";
import { Skeleton } from "@/components/ui/skeleton";
import { useIssueRuns } from "@/lib/client/issues";
import type { IssueRun } from "@/lib/client/types";
import { openDrawer } from "@/lib/drawers";
import type { HomeState } from "@/lib/home-state";
import { issueRef, type IssueView } from "@/lib/issue-model";
import { formatClock, formatCount, formatDayLabel } from "@/lib/time-words";
import { cn } from "@/lib/utils";

const row = "grid min-h-11 w-full grid-cols-[minmax(0,1fr)_auto_14px] items-center gap-4 px-3 py-2.5 text-left text-[13px]/[18px]";

function RunRow({ run, issue }: { run: IssueRun; issue?: IssueView }) {
  const summary = run.summary ? markTool(run.summary, issue?.toolName) : issue?.detail ?? [{ text: "Error" }];
  return (
    <li>
      <button type="button" onClick={() => openDrawer("run", run.runId)}
        className={cn(row, "group hover:bg-secondary focus-visible:ring-ring cursor-pointer outline-none focus-visible:ring-2 focus-visible:ring-inset")}>
        <span className={cn(inlineLinkStyle, "group-hover:decoration-foreground truncate")}><Parts parts={summary} /></span>
        <span className="text-muted-foreground whitespace-nowrap max-sm:hidden">
          {[run.person, run.agent, `${formatDayLabel(run.at)}, ${formatClock(run.at)}`].filter(Boolean).join(" · ")}
        </span>
        <ChevronRight aria-hidden="true" className="text-muted-foreground size-3.5" />
      </button>
    </li>
  );
}

/** The table's footer on the Issues tab: errors that happened in a single run, listed once asked for. */
export function OneOffs({ oneOffs, state }: { oneOffs: IssueView[]; state: HomeState }) {
  const [open, setOpen] = useState(false);
  const [asked, setAsked] = useState(false);
  const runs = useIssueRuns(asked ? {
    issues: oneOffs.map(issueRef), since: state.window.since, until: state.window.until, agent: state.agent,
  } : undefined);
  const byKey = useMemo(() => new Map(oneOffs.map(issue => [issue.key, issue])), [oneOffs]);
  const n = oneOffs.length;
  if (!n) return null;
  return (
    <Collapsible open={open} onOpenChange={next => { setOpen(next); setAsked(true); }} className="border-t">
      <div className="text-muted-foreground flex min-h-11 items-center justify-between gap-4 px-3 py-2.5 text-[13px]/[18px]">
        <p>
          {n === 1 ? "1 one-off error isn't part of an issue. It happened in a single run."
            : `${formatCount(n)} one-off errors aren't part of an issue. Each happened in a single run.`}
        </p>
        <CollapsibleTrigger className={cn(inlineLinkStyle, "focus-visible:ring-ring focus-visible:ring-offset-background shrink-0 cursor-pointer outline-none focus-visible:ring-2 focus-visible:ring-offset-2")}>
          {open ? "Hide" : "See them"}
        </CollapsibleTrigger>
      </div>
      <CollapsibleContent>
        <ul className="divide-y border-t">
          {runs.loading && Array.from({ length: 3 }, (_, i) => (
            <li key={i} className={row}><Skeleton className="h-4 w-64 max-w-full" /><Skeleton className="h-3.5 w-48" /><span /></li>
          ))}
          {runs.error && <li className={cn(row, "text-muted-foreground")}>Couldn't load these runs.</li>}
          {runs.data?.runs.map(run => <RunRow key={run.runId + run.issueKey} run={run} issue={byKey.get(run.issueKey)} />)}
        </ul>
      </CollapsibleContent>
    </Collapsible>
  );
}
