import { InlineLink } from "@/components/obs/inline-link";
import { StatusDot } from "@/components/obs/status-dot";
import {
  EmptyCell, Table, TableBody, TableCell, TableFrame, TableHead, TableHeader, TableMeta, TableName, TableRow,
} from "@/components/ui/table";
import type { Run, RunStatus } from "@/lib/client/types";
import { openDrawer } from "@/lib/drawers";
import { formatClock, formatCount, formatDayLabel, formatElapsed, formatRunCost } from "@/lib/time-words";

function Status({ status }: { status: RunStatus }) {
  switch (status) {
    case "failed": return <StatusDot tone="error">Failed</StatusDot>;
    case "running": return <StatusDot tone="live">Running</StatusDot>;
    case "queued": return <span className="text-[13px]/5">Queued</span>;
    case "input_required": return <span className="text-[13px]/5">Waiting</span>;
    case "cancelled": return <span className="text-[13px]/5">Stopped</span>;
    default: return <span className="text-[13px]/5">Completed</span>;
  }
}

function started(at: number, now: number) {
  const day = formatDayLabel(at, now);
  return day === "Today" ? formatClock(at) : `${day}, ${formatClock(at)}`;
}

/** A few runs, newest first. A row opens its run; a person opens them. */
export function RunList({ runs, now, total, onAll }: { runs: Run[]; now: number; total: number; onAll: () => void }) {
  return (
    <TableFrame>
      <Table className="table-fixed">
        <colgroup><col /><col className="w-[104px]" /><col className="w-[112px]" /><col className="w-[64px]" /><col className="w-[76px]" /></colgroup>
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
                <TableName>
                  {run.personId
                    ? <span onClick={event => event.stopPropagation()}>
                        <InlineLink onClick={() => openDrawer("person", run.personId)}>{run.personId}</InlineLink>
                      </span>
                    : <span className="text-muted-foreground font-normal">No person</span>}
                </TableName>
                <TableMeta>{[run.agent, run.sessionKey !== run.personId && run.sessionKey].filter(Boolean).join(" · ")}</TableMeta>
              </TableCell>
              <TableCell><Status status={run.status} /></TableCell>
              <TableCell numeric>{started(run.startedAt, now)}</TableCell>
              <TableCell numeric>{run.durationMs == null ? <EmptyCell label="Not finished" /> : formatElapsed(run.durationMs)}</TableCell>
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
