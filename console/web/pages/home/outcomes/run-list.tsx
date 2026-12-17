import { formatTook, runTitle } from "@/components/obs/drawers/run-list";
import { quoted, runPerson, RunStatusWord } from "@/components/obs/drawers/run-table";
import { InlineLink } from "@/components/obs/inline-link";
import {
  EmptyCell, Table, TableBody, TableCell, TableFrame, TableHead, TableHeader, TableMeta, TableName, TableRow,
} from "@/components/ui/table";
import type { Run } from "@/lib/client/types";
import { openDrawer } from "@/lib/drawers";
import { formatClock, formatCount, formatDayLabel, formatRunCost } from "@/lib/time-words";

function started(at: number, now: number) {
  const day = formatDayLabel(at, now);
  return day === "Today" ? formatClock(at) : `${day}, ${formatClock(at)}`;
}

/** The person, as a link to their drawer. Clicks stay off the row, which opens the run. */
function Person({ run }: { run: Run }) {
  const who = runPerson(run);
  if (!who) return <span className="text-muted-foreground font-normal">No person</span>;
  if (!run.personId) return <>{who}</>;
  return (
    <span onClick={event => event.stopPropagation()}>
      <InlineLink onClick={() => openDrawer("person", run.personId)}>{who}</InlineLink>
    </span>
  );
}

/** A few runs, newest first. A row is named by what the person asked, or by the person when there's no message; it
 *  opens its run, and the person opens their drawer. */
export function RunList({ runs, now, total, onAll }: { runs: Run[]; now: number; total: number; onAll: () => void }) {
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
                {run.title ? (
                  <>
                    <TableName>{quoted(runTitle(run.title)!)}</TableName>
                    <TableMeta>{runPerson(run) ? <><Person run={run} /> · {run.agent}</> : run.agent}</TableMeta>
                  </>
                ) : (
                  <>
                    <TableName><Person run={run} /></TableName>
                    <TableMeta>{[run.agent, run.sessionKey !== runPerson(run) && run.sessionKey].filter(Boolean).join(" · ")}</TableMeta>
                  </>
                )}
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
