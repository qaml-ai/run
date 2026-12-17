import { Fragment, type ReactNode } from "react";
import { InlineLink, inlineLinkStyle } from "@/components/obs/inline-link";
import { markTool, Parts } from "@/components/obs/issue-table";
import { StatusDot } from "@/components/obs/status-dot";
import {
  EmptyCell, Table, TableBody, TableCell, TableFrame, TableHeader, TableMeta, TableRow,
} from "@/components/ui/table";
import type { RunStatus } from "@/lib/client/types";
import { openDrawer } from "@/lib/drawers";
import { cn } from "@/lib/utils";
import { formatClock, formatCount, formatDayLabel, formatRunCost } from "@/lib/time-words";
import { byLocalDay, formatTook, isHandedOff, runReason, runTitle, type ListRun } from "./run-list";

/** One vocabulary (mock F, round 4): red failed, blue working now, ink waiting for someone, half-filled grey handed off;
 *  Completed, Stopped and Queued are a muted word. A completed run reads Handed off only when the API says a handoff
 *  ended it. */
export function RunStatusWord({ status, handedOff, align }: { status: RunStatus; handedOff?: boolean; align?: boolean }) {
  if (isHandedOff({ status, handedOff })) return <StatusDot tone="handedOff">Handed off</StatusDot>;
  if (status === "failed") return <StatusDot tone="error">Failed</StatusDot>;
  if (status === "running") return <StatusDot tone="live">Running</StatusDot>;
  if (status === "input_required") return <StatusDot tone="ink">Waiting</StatusDot>;
  const word = status === "completed" ? "Completed" : status === "cancelled" ? "Stopped" : "Queued";
  // In a column, a plain word keeps the marker's room so every status starts at the same x.
  return align
    ? <span className="text-muted-foreground inline-flex items-center gap-2 text-[13px]/5"><span aria-hidden="true" className="size-2 shrink-0" />{word}</span>
    : <span className="text-muted-foreground text-[13px]/5">{word}</span>;
}

/** A run's reason in words, its tool name in Geist Mono. */
export function RunReason({ run }: { run: ListRun }) {
  const reason = runReason(run);
  return reason ? <Parts parts={markTool(reason, run.failedTools[0])} /> : null;
}

/** Where a drawer list left off, so Back from a run returns to the same row. */
export function rememberPlace(run: string) {
  const body = document.querySelector<HTMLElement>("[data-slot=sheet-body]");
  history.replaceState({ ...history.state, drawerPlace: { run, scroll: body?.scrollTop ?? 0 } }, "");
}

export const quoted = (text: string) => `“${text}”`;

/** A customer's words in curly quotes. The opening quote hangs left so the words line up with the line under them, and
 *  both quotes stay in view when the words are cut. */
export function Quoted({ text }: { text: string }) {
  return (
    <span className="flex max-w-full min-w-0">
      <span aria-hidden="true" className="-ml-[0.36em] shrink-0">“</span>
      <span className="min-w-0 truncate">{text}</span>
      <span aria-hidden="true" className="shrink-0">”</span>
    </span>
  );
}

/** Who a run was for, as lists and headers name them. */
export const runPerson = (run: Pick<ListRun, "actor" | "personId" | "sessionKey">) => run.actor || run.personId || run.sessionKey || "";

type Props = {
  runs: ListRun[];
  /** Runs are named by what the person asked. Across people, a run without a message is named by its person, and the
   *  person sits under the message; a person's own list never repeats them. */
  name: "person" | "message";
  /** Messages read from conversations, for runs whose source has no title. */
  titles?: Map<string, string>;
  /** An issue's own list names the reason only on runs that didn't fail: for the rest, the issue is the reason. */
  reason?: "all" | "unfailed";
  /** Names the agent under each run when the list spans agents. Status stays out when the filter fixes it. Both are
   *  decided by the filter so the layout never jumps. */
  agentColumn?: boolean; statusColumn?: boolean;
  /** A one-day range doesn't need a header for its day. */
  dayHeaders?: boolean;
  total?: number;
  onMore?: () => void;
};

// Mock F's plain column heads, the same as the run's Steps.
function Head({ children, numeric }: { children: ReactNode; numeric?: boolean }) {
  return <th className={cn("text-muted-foreground h-10 px-3 text-xs/4 font-normal", numeric ? "text-right" : "text-left")}>{children}</th>;
}

export function RunTable({ runs, name, titles, reason = "all", total, onMore, agentColumn = true, statusColumn = true, dayHeaders = true }: Props) {
  const more = total !== undefined && total > runs.length && onMore;
  const columns = 4 + (statusColumn ? 1 : 0);
  return (
    <TableFrame>
      <Table className="table-fixed">
        <colgroup>
          <col />
          {statusColumn && <col className="w-[112px]" />}
          <col className="w-[84px]" />
          <col className="w-[52px]" />
          <col className="w-[76px]" />
        </colgroup>
        <TableHeader>
          <tr className="bg-muted/40 border-b">
            <Head>Run</Head>
            {statusColumn && <Head>Status</Head>}
            <Head numeric>Started</Head>
            <Head numeric>Took</Head>
            <Head numeric>Spend</Head>
          </tr>
        </TableHeader>
        <TableBody>
          {byLocalDay(runs).map(({ day, runs: list }) => (
            <Fragment key={day}>
              {dayHeaders && <tr className="bg-muted/40 border-b">
                <th scope="colgroup" colSpan={columns} className="text-muted-foreground h-9 px-3 text-left text-[13px]/5 font-normal">
                  {formatDayLabel(day)}
                </th>
              </tr>}
              {list.map(run => <RunRow key={run.id} run={run} name={name} title={titles?.get(run.id)} reason={reason} agent={agentColumn} status={statusColumn} />)}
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

function RunRow({ run, name, title, reason, agent, status }: {
  run: ListRun; name: Props["name"]; title?: string; reason: NonNullable<Props["reason"]>; agent: boolean; status: boolean;
}) {
  const reasonText = reason === "all" || run.status !== "failed" ? runReason(run) : undefined;
  const why = reasonText && <Parts parts={markTool(reasonText, run.failedTools[0])} />;
  const message = runTitle(run.title) ?? (title?.replace(/\s+/g, " ").trim() || undefined);
  const who = name === "person" ? runPerson(run) : "";
  // Under the run's name: who it was for (when the name is their message), what went wrong, then the agent.
  const meta = [message && who, why, agent && run.agent].filter(Boolean) as ReactNode[];
  const open = () => {
    rememberPlace(run.id);
    openDrawer("run", run.id);
  };
  return (
    // Every row is the two-line height, so rows with and without a second line keep one rhythm.
    <TableRow lines={2} className="hover:bg-muted/60 cursor-pointer" onClick={open}>
      <TableCell className="max-w-0">
        {/* The row opens the run; this button is the row's one keyboard target. */}
        <button type="button" onClick={event => { event.stopPropagation(); open(); }}
          data-run={run.id}
          className={cn("focus-visible:ring-ring flex max-w-full cursor-pointer text-left text-sm/5 font-medium outline-none focus-visible:ring-2",
            message || who ? inlineLinkStyle : "text-muted-foreground font-normal")}>
          {message ? <Quoted text={message} /> : <span className="truncate">{who || "Untitled run"}</span>}
        </button>
        {meta.length > 0 && (
          <TableMeta>{meta.map((part, i) => <Fragment key={i}>{i > 0 && <span aria-hidden="true" className="px-1">·</span>}{part}</Fragment>)}</TableMeta>
        )}
      </TableCell>
      {status && <TableCell><RunStatusWord status={run.status} handedOff={run.handedOff} align /></TableCell>}
      <TableCell numeric>{formatClock(run.startedAt)}</TableCell>
      <TableCell numeric>{run.durationMs === null ? <EmptyCell /> : formatTook(run.durationMs)}</TableCell>
      <TableCell numeric>{formatRunCost(run.costUsd)}</TableCell>
    </TableRow>
  );
}
