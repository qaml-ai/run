import { formatTook, runTitle, type ListRun } from "@/components/obs/drawers/run-list";
import { Quoted, runPerson, RunStatusWord } from "@/components/obs/drawers/run-table";
import { InlineLink, inlineLinkStyle } from "@/components/obs/inline-link";
import {
  EmptyCell, Table, TableBody, TableCell, TableFrame, TableHead, TableHeader, TableMeta, TableRow,
} from "@/components/ui/table";
import { openDrawer } from "@/lib/drawers";
import { formatClock, formatCount, formatDayLabel, formatRunCost } from "@/lib/time-words";
import { cn } from "@/lib/utils";

function started(at: number, now: number) {
  const day = formatDayLabel(at, now);
  return day === "Today" ? formatClock(at) : `${day}, ${formatClock(at)}`;
}

type SampleRun = Pick<ListRun,
  "id" | "title" | "agent" | "actor" | "personId" | "status" | "handedOff" | "startedAt" | "durationMs" | "costUsd">;

/** A few runs, newest first, named by what the person asked or else by the person. A row opens its run. */
export function RunList({ runs, now, total, onAll }: { runs: SampleRun[]; now: number; total: number; onAll: () => void }) {
  return (
    <TableFrame>
      <Table className="table-fixed">
        <colgroup><col /><col className="w-[112px]" /><col className="w-[112px]" /><col className="w-[64px]" /><col className="w-[76px]" /></colgroup>
        <TableHeader>
          <TableRow>
            <TableHead>Run</TableHead><TableHead>Status</TableHead>
            <TableHead numeric>Started</TableHead><TableHead numeric>Took</TableHead><TableHead numeric>Spend</TableHead>
          </TableRow>
        </TableHeader>
        <TableBody>
          {runs.map(run => (
            <TableRow key={run.id} lines={2} className="cursor-pointer" onClick={() => openDrawer("run", run.id)}>
              <TableCell className="max-w-0">
                {/* As in every runs list: what the person asked is the run's link; who and which agent sit under it. */}
                <button type="button" onClick={event => { event.stopPropagation(); openDrawer("run", run.id); }}
                  className={cn("focus-visible:ring-ring flex max-w-full cursor-pointer text-left text-sm/5 font-medium outline-none focus-visible:ring-2",
                    run.title || runPerson(run) ? inlineLinkStyle : "text-muted-foreground font-normal")}>
                  {run.title ? <Quoted text={runTitle(run.title)!} said={!!(run.actor || run.personId)} /> : <span className="truncate">{runPerson(run) || "Untitled run"}</span>}
                </button>
                <TableMeta>{[run.title && runPerson(run), run.agent].filter(Boolean).join(" · ")}</TableMeta>
              </TableCell>
              <TableCell><RunStatusWord status={run.status} handedOff={run.handedOff} align /></TableCell>
              <TableCell numeric>{started(run.startedAt, now)}</TableCell>
              <TableCell numeric>{run.durationMs == null ? <EmptyCell label="Not finished" /> : formatTook(run.durationMs)}</TableCell>
              <TableCell numeric>{formatRunCost(run.costUsd)}</TableCell>
            </TableRow>
          ))}
        </TableBody>
      </Table>
      {total > runs.length && (
        <div className="text-muted-foreground flex items-center justify-between gap-4 border-t px-3 py-2.5 text-[13px]/5">
          <span>The {formatCount(runs.length)} most recent of {formatCount(total)}</span>
          <InlineLink onClick={onAll}>See all {formatCount(total)}</InlineLink>
        </div>
      )}
    </TableFrame>
  );
}
