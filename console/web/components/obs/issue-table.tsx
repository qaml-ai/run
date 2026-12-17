import type { ComponentProps, ReactNode } from "react";
import { Skeleton } from "@/components/ui/skeleton";
import { Table, TableBody, TableCell, TableFrame, TableRow } from "@/components/ui/table";
import { Tooltip, TooltipContent, TooltipTrigger } from "@/components/ui/tooltip";
import { openDrawer } from "@/lib/drawers";
import type { Range } from "@/lib/home-state";
import { shownStatus, STATUS_TIPS, type IssueStatus, type IssueView, type TitlePart } from "@/lib/issue-model";
import { formatAgo, formatCount, formatDayLabel } from "@/lib/time-words";
import { cn } from "@/lib/utils";
import { inlineLinkStyle } from "./inline-link";
import { StatusDot } from "./status-dot";

/** Words for the selected period inside a sentence: "in the last 7 days", "today", "on Dec 12". */
export function rangeWords(range: Range, day?: string) {
  if (day) {
    const label = formatDayLabel(day);
    return label === "Today" ? "today" : `on ${label}`;
  }
  return range === "today" ? "today" : range === "30d" ? "in the last 30 days" : "in the last 7 days";
}

export const periodLabel = (range: Range) => (range === "30d" ? "Last 30 days" : "Last 7 days");
export const runsLabel = (day?: string) => (day ? `Runs, ${formatDayLabel(day)}` : "Runs");

/** Local midnight of a `YYYY-MM-DD` day, `offset` days later. Calendar arithmetic, never multiples of 24 hours. */
export function dayStart(day: string, offset = 0) {
  const [year, month, date] = day.split("-").map(Number);
  return +new Date(year, month - 1, date + offset);
}

/** Bounds for a run list over whole days, as the runs drawer reads them. The last day ends now at the latest. */
export function dayBounds(first: string, last: string) {
  return { since: dayStart(first), until: Math.min(Date.now(), dayStart(last, 1)) };
}

/** Marks every occurrence of a tool name as code. */
export function markTool(text: string, tool?: string): TitlePart[] {
  if (!tool) return [{ text }];
  return text.split(tool).flatMap((part, i) => [
    ...(i ? [{ text: tool, code: true }] : []), ...(part ? [{ text: part }] : []),
  ]);
}

/** Generated words with tool names and models in Geist Mono. */
export function Parts({ parts }: { parts: TitlePart[] }) {
  return parts.map((part, i) => part.code
    ? <code key={i} className="font-mono text-xs">{part.text}</code>
    : <span key={i}>{part.text}</span>);
}

/** Only the statuses that ask for attention get a square: red when it's growing or came back, ink when it's new. */
const statusTones: Partial<Record<IssueStatus | "Resolved" | "Ignored", ComponentProps<typeof StatusDot>["tone"]>> = {
  Escalating: "error", Regressed: "error", New: "ink",
};

/**
 * In a column (`align`), the other statuses keep the square's room so the words line up; at a line's start they don't.
 * Without a square, Ongoing, Quiet, Resolved and Ignored step back to the secondary tone, so the ink words are the ones
 * to act on. Every word explains itself on hover.
 */
export function IssueStatusDot({ status, align = true }: { status: IssueStatus | "Resolved" | "Ignored"; align?: boolean }) {
  const tone = statusTones[status];
  return (
    <Tooltip>
      <TooltipTrigger delay={200} render={<span />}>
        {tone ? <StatusDot tone={tone}>{status}</StatusDot> : (
          <span className="text-muted-foreground inline-flex items-center gap-2 text-[13px]/5">
            {align && <span aria-hidden="true" className="size-2 shrink-0" />}
            {status}
          </span>
        )}
      </TooltipTrigger>
      <TooltipContent side="top" className="max-w-sm">{STATUS_TIPS[status]}</TooltipContent>
    </Tooltip>
  );
}

/** Mock F's table heads: Figtree 12/16 medium, muted, sentence case. Numbers sit right. */
function Head({ numeric, className, ...props }: ComponentProps<"th"> & { numeric?: boolean }) {
  return (
    <th className={cn("text-muted-foreground h-10 px-3 text-left align-middle text-xs/4 font-medium whitespace-nowrap", numeric && "text-right", className)}
      {...props} />
  );
}

/**
 * The row's trend, as mock F draws it: 72px wide so 30 days still read, days with runs in the mid grey and days
 * without as a hairline. The shared Sparkline has no tone for that grey.
 */
function Trend({ values, summary }: { values: number[]; summary: string }) {
  const peak = Math.max(0, ...values);
  return (
    <>
      <span aria-hidden="true" className={cn("flex h-5 w-[72px] items-end", values.length > 14 ? "gap-px" : "gap-0.5")}>
        {values.map((value, i) => (
          <span key={i} className={cn("min-h-px flex-1", value > 0 ? "bg-chart-2" : "bg-border")}
            style={{ height: peak ? (Math.max(0, value) / peak) * 20 : 0 }} />
        ))}
      </span>
      <span className="sr-only">{summary}</span>
    </>
  );
}

// Below md the spark and status columns go; below sm, Last seen too, so the issue keeps its room.
const cols = {
  status: "w-32 max-md:hidden", spark: "w-26 max-md:hidden", runs: "w-22", seen: "w-[150px] max-sm:hidden",
};

/** "Dec 11", or "today" inside a sentence. */
const dayWords = (ms: number) => {
  const label = formatDayLabel(ms);
  return label === "Today" ? "today" : label;
};

/** When it was resolved or ignored and by whom, in place of when it was last seen. */
function ChangedCell({ issue, nameOf }: { issue: IssueView; nameOf?: (actor: string) => string | undefined }) {
  const change = issue.change!;
  const who = nameOf?.(change.actor);
  return (
    <>
      <span className="block text-sm/5">{formatAgo(change.at)}</span>
      {who && <span className="text-muted-foreground block truncate text-[13px]/[18px]">by {who}</span>}
    </>
  );
}

/** What the row says under when it was last seen: when it came back or was reopened, or ignored, or first seen. */
function sinceWords(issue: IssueView, nameOf?: (actor: string) => string | undefined) {
  const change = issue.change;
  if (change && issue.status === "Regressed") return `Regressed ${dayWords(change.at)}`;
  if (change && issue.bucket === "ignored") {
    const who = nameOf?.(change.actor);
    return who ? `Ignored by ${who}` : `Ignored ${dayWords(change.at)}`;
  }
  // Someone moved it back to Open by hand: say so, so it doesn't read as untouched.
  if (change && change.state === "open" && change.actor !== "system") return `Reopened ${dayWords(change.at)}`;
  return `First seen ${dayWords(issue.firstSeen)}`;
}

function IssueRow({ issue, period, silentOnly, changed, nameOf }: {
  issue: IssueView; period: string; silentOnly?: boolean; changed?: "Resolved" | "Ignored"; nameOf?: (actor: string) => string | undefined;
}) {
  const open = () => openDrawer("issue", issue.key);
  // A regressed issue says when it came back, so the row and the drawer tell the same story.
  const since = sinceWords(issue, nameOf);
  return (
    <TableRow className="hover:bg-secondary h-14 cursor-pointer" onClick={open}>
      <TableCell className="py-2 whitespace-normal">
        <button type="button" onClick={event => { event.stopPropagation(); open(); }}
          className={cn(inlineLinkStyle, "focus-visible:ring-ring focus-visible:ring-offset-background cursor-pointer text-left text-sm/5 font-medium outline-none focus-visible:ring-2 focus-visible:ring-offset-2")}>
          <Parts parts={issue.title} />
        </button>
        <p className="text-muted-foreground mt-0.5 line-clamp-2 text-[13px]/[18px] [&_code]:text-foreground">
          {issue.silent && !silentOnly && <><span className="text-foreground font-medium">Silent failure</span> · </>}
          {issue.kind} · <Parts parts={issue.detail} />
        </p>
      </TableCell>
      {/* Ignored issues keep happening, so their status says how: Escalating, Ongoing… Resolved ones have none to show. */}
      {changed !== "Resolved" && (
        <TableCell className={cols.status}><IssueStatusDot status={changed === "Ignored" ? issue.status : shownStatus(issue)} /></TableCell>
      )}
      <TableCell className={cols.spark}>
        <Trend values={issue.daily} summary={`${period}: ${issue.daily.map(formatCount).join(", ")} runs a day`} />
      </TableCell>
      <TableCell numeric className={cn(cols.runs, "text-sm/5")}>{formatCount(issue.runsShown)}</TableCell>
      <TableCell numeric className={cols.seen}>
        {changed === "Resolved" && issue.change ? <ChangedCell issue={issue} nameOf={nameOf} /> : (
          <>
            <span className="block text-sm/5">{formatAgo(issue.lastSeen)}</span>
            <span className="text-muted-foreground block text-[13px]/[18px]">{since}</span>
          </>
        )}
      </TableCell>
    </TableRow>
  );
}

function SkeletonRow({ status }: { status: boolean }) {
  return (
    <TableRow className="h-14 hover:bg-transparent">
      <TableCell><Skeleton className="h-4 w-72 max-w-full" /><Skeleton className="mt-2 h-3 w-96 max-w-full" /></TableCell>
      {status && <TableCell className={cols.status}><Skeleton className="h-4 w-20" /></TableCell>}
      <TableCell className={cols.spark}><Skeleton className="h-5 w-[72px]" /></TableCell>
      <TableCell numeric className={cols.runs}><Skeleton className="ml-auto h-4 w-10" /></TableCell>
      <TableCell numeric className={cols.seen}><Skeleton className="ml-auto h-4 w-16" /><Skeleton className="mt-2 ml-auto h-3 w-24" /></TableCell>
    </TableRow>
  );
}

export type IssueTableProps = {
  /** Undefined while loading: the header and skeleton rows of the same height. */
  issues: IssueView[] | undefined;
  /** The sparkline column: "Last 7 days" or "Last 30 days". */
  periodLabel: string;
  /** "Runs", or "Runs, Dec 12" with a picked day. */
  runsLabel: string;
  footer?: ReactNode;
  /** Show at most this many rows (and as many skeleton rows while loading). */
  limit?: number;
  /** One row in place of the issues when there are none to show. */
  empty?: ReactNode;
  /** Every row is a silent failure (the Silent failures switch), so the detail lines leave out the tag. */
  silentOnly?: boolean;
  /**
   * The Resolved tab: the last column says when each issue was resolved and by whom, and the status column goes. The
   * Ignored tab: the status column says how the issue is going, and the last column who ignored it under last seen.
   */
  changed?: "Resolved" | "Ignored";
  /** "you", a teammate's name, or undefined, for an account that changed an issue's state. */
  nameOf?: (actor: string) => string | undefined;
};

export function IssueTable({ issues, periodLabel, runsLabel, footer, limit, empty, silentOnly, changed, nameOf }: IssueTableProps) {
  const rows = issues && (limit ? issues.slice(0, limit) : issues);
  return (
    <TableFrame>
      <Table className="table-fixed">
        <thead className="border-b">
          <tr>
            <Head>Issue</Head>
            {changed !== "Resolved" && <Head className={cols.status}>Status</Head>}
            <Head className={cols.spark}>{periodLabel}</Head>
            <Head numeric className={cols.runs}>{runsLabel}</Head>
            <Head numeric className={cols.seen}>{changed === "Resolved" ? "Resolved" : "Last seen"}</Head>
          </tr>
        </thead>
        <TableBody>
          {!rows && Array.from({ length: limit ?? 4 }, (_, i) => <SkeletonRow key={i} status={changed !== "Resolved"} />)}
          {rows?.map(issue => (
            <IssueRow key={issue.key} issue={issue} period={periodLabel} silentOnly={silentOnly} changed={changed} nameOf={nameOf} />
          ))}
          {rows && !rows.length && empty && (
            <tr><td colSpan={changed === "Resolved" ? 4 : 5} className="px-3 py-3">{empty}</td></tr>
          )}
        </TableBody>
      </Table>
      {footer}
    </TableFrame>
  );
}
