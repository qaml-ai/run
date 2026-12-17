import { Fragment, type ReactNode } from "react";
import { InlineLink, inlineLinkStyle } from "@/components/obs/inline-link";
import { StatusDot } from "@/components/obs/status-dot";
import {
  EmptyCell, Table, TableBody, TableCell, TableFrame, TableHeader, TableMeta, TableRow,
} from "@/components/ui/table";
import type { RunStatus } from "@/lib/client/types";
import { openDrawer } from "@/lib/drawers";
import { cn } from "@/lib/utils";
import { formatClock, formatCount, formatDayLabel, formatRunCost } from "@/lib/time-words";
import { byLocalDay, formatTook, runReason, type ListRun } from "./run-list";

/** One vocabulary: red failed, blue working now, ink waiting for someone; everything else a plain word. */
export function RunStatusWord({ status }: { status: RunStatus }) {
  if (status === "failed") return <StatusDot tone="error">Failed</StatusDot>;
  if (status === "running") return <StatusDot tone="live">Running</StatusDot>;
  if (status === "input_required") return <StatusDot tone="ink">Waiting</StatusDot>;
  return <span className="text-[13px]/5">{status === "completed" ? "Completed" : status === "cancelled" ? "Stopped" : "Queued"}</span>;
}

const quoted = (text: string) => `“${text}”`;

type Props = {
  runs: ListRun[];
  /** The runs list names each run by its person; a person's own list names it by what they asked. */
  name: "person" | "message";
  titles?: Map<string, string>;
  /** An issue's own list leaves the reason out: the issue is the reason. */
  reason?: boolean;
  total?: number;
  onMore?: () => void;
};

// Mock F's plain column heads, the same as the run's Steps.
function Head({ children, numeric }: { children: ReactNode; numeric?: boolean }) {
  return <th className={cn("text-muted-foreground h-10 px-3 text-xs/4 font-normal", numeric ? "text-right" : "text-left")}>{children}</th>;
}

export function RunTable({ runs, name, titles, reason = true, total, onMore }: Props) {
  const more = total !== undefined && total > runs.length && onMore;
  // When every run is on one agent, the column only repeats it.
  const agents = new Set(runs.map(run => run.agent)).size > 1;
  return (
    <TableFrame>
      <Table className="table-fixed">
        <colgroup>
          <col />
          {agents && <col className="w-[118px]" />}
          <col className="w-[96px]" />
          <col className="w-[84px]" />
          <col className="w-[52px]" />
          <col className="w-[76px]" />
        </colgroup>
        <TableHeader>
          <tr className="bg-muted/40 border-b">
            <Head>Run</Head>
            {agents && <Head>Agent</Head>}
            <Head>Status</Head>
            <Head numeric>Started</Head>
            <Head numeric>Took</Head>
            <Head numeric>Spend</Head>
          </tr>
        </TableHeader>
        <TableBody>
          {byLocalDay(runs).map(({ day, runs: list }) => (
            <Fragment key={day}>
              <tr className="bg-muted/40 border-b">
                <th scope="colgroup" colSpan={agents ? 6 : 5} className="text-muted-foreground h-9 px-3 text-left text-[13px]/5 font-normal">
                  {formatDayLabel(day)}
                </th>
              </tr>
              {list.map(run => <RunRow key={run.id} run={run} name={name} title={titles?.get(run.id)} reason={reason} agents={agents} />)}
            </Fragment>
          ))}
        </TableBody>
      </Table>
      {more && (
        <div className="text-muted-foreground flex h-11 items-center justify-between border-t px-3 text-[13px]/5">
          <span>Showing {formatCount(runs.length)} of {formatCount(total)}</span>
          <InlineLink onClick={onMore}>Show {Math.min(25, total - runs.length)} more</InlineLink>
        </div>
      )}
    </TableFrame>
  );
}

function RunRow({ run, name, title, reason, agents }: { run: ListRun; name: Props["name"]; title?: string; reason: boolean; agents: boolean }) {
  const why = reason ? runReason(run) : undefined;
  const label: ReactNode = name === "person"
    ? run.actor || run.personId || run.sessionKey || "Run at " + formatClock(run.startedAt)
    : title ? quoted(title) : "Run at " + formatClock(run.startedAt);
  const open = () => openDrawer("run", run.id);
  return (
    <TableRow lines={why ? 2 : 1} className="cursor-pointer" onClick={open}>
      <TableCell className="max-w-0">
        {/* The row opens the run; this button is the row's one keyboard target. */}
        <button type="button" onClick={event => { event.stopPropagation(); open(); }}
          className={inlineLinkStyle + " focus-visible:ring-ring block max-w-full truncate text-left text-sm/5 font-medium outline-none focus-visible:ring-2"}>
          {label}
        </button>
        {why && <TableMeta>{why}</TableMeta>}
      </TableCell>
      {agents && <TableCell className="max-w-0 truncate font-mono text-xs/5">{run.agent || <EmptyCell />}</TableCell>}
      <TableCell><RunStatusWord status={run.status} /></TableCell>
      <TableCell numeric>{formatClock(run.startedAt)}</TableCell>
      <TableCell numeric>{run.durationMs === null ? <EmptyCell /> : formatTook(run.durationMs)}</TableCell>
      <TableCell numeric>{formatRunCost(run.costUsd)}</TableCell>
    </TableRow>
  );
}
