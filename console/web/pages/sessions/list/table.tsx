import { Requester } from "@/lib/requester";
import { useContext, useMemo, type ComponentProps, type ReactNode } from "react";
import { InlineLink } from "@/components/obs/inline-link";
import { StatusDot } from "@/components/obs/status-dot";
import { Skeleton } from "@/components/ui/skeleton";
import {
  EmptyCell, Table, TableBody, TableCell, TableFrame, TableHead, TableHeader, TableMeta, TableRow,
} from "@/components/ui/table";
import type { Preview, Session } from "@/lib/client/types";
import { useSessionPreviews } from "@/lib/client/sessions";
import { navigate } from "@/lib/router";
import { formatAgo, formatElapsed } from "@/lib/time-words";
import { cn } from "@/lib/utils";
import { sessionHref } from "../links";
import { readSentRuns, SentRunScope } from "../session/sent-runs";
import { lastActivity, lastRunFailed, lastRunHandedOff, sessionStatus } from "../model";

/** Mock F's heads: Figtree 12/16, muted, sentence case, over the console's Silkscreen (set inline, hence !important). */
export function Head({ className, ...props }: ComponentProps<typeof TableHead>) {
  return <TableHead className={cn("!font-sans text-xs/4 font-medium tracking-normal normal-case", className)} {...props} />;
}

/** The status words, as the Status tabs say them, and inside a sentence ("Clara Moss is waiting for an answer."). */
export const STATUS_WORDS = { running: "Running", waiting: "Waiting for an answer", queued: "Queued", idle: "Idle" } as const;
export const STATUS_IN_SENTENCE = { running: "running", waiting: "waiting for an answer", queued: "queued", idle: "idle" } as const;

const STATUS_TONES = { running: "live", waiting: "ink", queued: "hollow" } as const;

/**
 * Running has the live square; Waiting the ink one (it needs you); Queued a hollow one (it's in line for a slot); Idle
 * is a muted word with none. The squares hang in
 * the cell's left gutter, so every status word starts in line with the "Status" heading.
 */
function StatusCell({ session }: { session: Session }) {
  const status = sessionStatus(session);
  if (status === "idle") return <span className="text-muted-foreground text-[13px]/5">{STATUS_WORDS[status]}</span>;
  return (
    <span className="-ml-4 inline-flex">
      <StatusDot tone={STATUS_TONES[status]}>{STATUS_WORDS[status]}</StatusDot>
    </span>
  );
}

/** "Working 6 min", "Paused 2 days", "Queued 9 min", "7 min ago", "Created 3 days ago", then " · Failed" when the latest run failed. */
export function lastActivityWords(session: Session, now: number) {
  const { at, kind } = lastActivity(session);
  switch (kind) {
    case "working": return `Working ${formatElapsed(now - at)}`;
    case "paused": return `Paused ${formatElapsed(now - at)}`;
    case "queued": return `Queued ${formatElapsed(now - at)}`;
    case "ran": return formatAgo(at, now);
    case "created": return `Created ${formatAgo(at, now)}`;
  }
}

function LastActivityCell({ session, now }: { session: Session; now: number }) {
  return (
    <span className="inline-flex items-center justify-end">
      {lastActivityWords(session, now)}
      {lastRunFailed(session) && (
        <>
          <span aria-hidden="true" className="text-placeholder mx-1.5">·</span>
          <StatusDot tone="error"><span className="sr-only">Latest run </span>Failed</StatusDot>
        </>
      )}
      {lastRunHandedOff(session) && (
        <>
          <span aria-hidden="true" className="text-placeholder mx-1.5">·</span>
          <StatusDot tone="handedOff"><span className="sr-only">Latest run </span>Handed off</StatusDot>
        </>
      )}
    </span>
  );
}

/**
 * Each row's line, kept while a newer one is read: a running session changes on every poll, and its line shouldn't
 * blink back to a bar each time.
 */
export function useSteadyPreviews(sessions: Session[]) {
  // What this browser sent to a session isn't what the session last said: the line skips those exchanges.
  const scope = useContext(SentRunScope);
  const previews = useSessionPreviews(sessions, id => readSentRuns(scope, id), scope);
  const last = useMemo(() => new Map<string, Preview | null>(), [scope]);
  const steady: Record<string, Preview | null | undefined> = {};
  for (const { id } of sessions) {
    const value = previews[id];
    if (value !== undefined) last.set(id, value);
    steady[id] = value ?? (value === null ? null : last.get(id));
  }
  return steady;
}

/** What the session last asked or said, in one muted line. Nothing while reading but a thin bar. */
function PreviewLine({ preview }: { preview: Preview | null | undefined }) {
  if (preview === undefined) {
    return <span className="flex h-[18px] items-center" aria-hidden="true"><Skeleton className="h-2 w-56 max-w-full" /></span>;
  }
  if (!preview) return <span className="block h-[18px]" aria-hidden="true" />;
  const text = preview.kind === "asked" ? `Asked: ${preview.text}`
    : preview.kind === "wants" ? (preview.summary ?? `Wants to run ${preview.tool}`)
      : preview.who === "agent" ? `Agent: ${preview.text}` : preview.text;
  return <TableMeta className="mt-px"><bdi>{text}</bdi>{preview.kind === "wants" && preview.person && <> · <Requester person={preview.person} /></>}</TableMeta>;
}

function SessionRow({ session, preview, now }: { session: Session; preview: Preview | null | undefined; now: number }) {
  const to = sessionHref(session.id);
  return (
    <TableRow
      lines={2}
      className="hover:bg-accent cursor-pointer"
      onClick={event => {
        if (event.defaultPrevented || (event.target as HTMLElement).closest("a, button")) return;
        navigate(to);
      }}
    >
      <TableCell className="w-full max-w-0">
        <div className="truncate text-sm/5 font-medium"><InlineLink to={to}>{session.key}</InlineLink></div>
        <PreviewLine preview={preview} />
      </TableCell>
      <TableCell className="hidden pr-1 sm:table-cell"><StatusCell session={session} /></TableCell>
      <TableCell className="hidden truncate pr-1 lg:table-cell">
        {session.agent ?? <EmptyCell label="No agent" />}
      </TableCell>
      <TableCell numeric><LastActivityCell session={session} now={now} /></TableCell>
    </TableRow>
  );
}

function SkeletonRow() {
  return (
    <TableRow lines={2} className="hover:bg-transparent">
      <TableCell className="w-full max-w-0">
        <Skeleton className="h-3 w-32" />
        <Skeleton className="mt-2.5 h-2 w-64 max-w-full" />
      </TableCell>
      <TableCell className="hidden pr-1 sm:table-cell"><Skeleton className="h-3 w-20" /></TableCell>
      <TableCell className="hidden pr-1 lg:table-cell"><Skeleton className="h-3 w-24" /></TableCell>
      <TableCell numeric><Skeleton className="ml-auto h-3 w-16" /></TableCell>
    </TableRow>
  );
}

/** The table, or skeleton rows while the list is read; the footer sits inside the frame. */
export function SessionsTable({ sessions, previews, now, footer }: {
  /** Undefined while reading. */
  sessions?: Session[];
  previews: Record<string, Preview | null | undefined>;
  now: number;
  footer?: ReactNode;
}) {
  return (
    <TableFrame aria-busy={sessions ? undefined : true}>
      {/*
        Fixed layout: the columns keep their widths whatever the rows hold, so a filter never shifts them. From 1100 wide,
        Session takes half the table; the others take a share of it, which at 1100 is just their longest words ("Waiting
        for an answer", the longest agent name, "59 min ago · Handed off"), and below that they keep those widths. The words
        carry their own gap, so their right padding is small.
      */}
      <Table className="table-fixed">
        <TableHeader>
          <TableRow className="hover:bg-transparent">
            <Head>Session</Head>
            <Head className="hidden w-[142px] pr-1 sm:table-cell min-[1100px]:w-[17.5%]">Status</Head>
            <Head className="hidden w-[102px] pr-1 lg:table-cell min-[1100px]:w-[12.5%]">Agent</Head>
            <Head numeric className="w-[190px] min-[1100px]:w-[20%]">Last activity</Head>
          </TableRow>
        </TableHeader>
        <TableBody>
          {sessions
            ? sessions.map(session => <SessionRow key={session.id} session={session} preview={previews[session.id]} now={now} />)
            : Array.from({ length: 8 }, (_, at) => <SkeletonRow key={at} />)}
        </TableBody>
      </Table>
      {sessions && footer}
    </TableFrame>
  );
}

/** "Showing 30 of 44 sessions" and "Show 14 more", inside the frame. */
export function TableFooter({ children, action }: { children: ReactNode; action?: ReactNode }) {
  return (
    <div className="text-muted-foreground flex min-h-11 items-center justify-between gap-4 border-t px-3 py-2.5 text-[13px]/5">
      <span className="min-w-0">{children}</span>
      {action}
    </div>
  );
}

/** Why the list is empty, in one line, with what to do about it on the right (mock F 91). */
export function EmptyPanel({ children, action }: { children: ReactNode; action?: ReactNode }) {
  return (
    <TableFrame role="status" className="flex min-h-14 items-center justify-between gap-4 px-4 py-3 text-sm/5">
      <span className="min-w-0 break-words">{children}</span>
      {action && <span className="shrink-0 text-[13px]/5">{action}</span>}
    </TableFrame>
  );
}
