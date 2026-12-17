import { InlineLink } from "@/components/obs/inline-link";
import { StatusDot } from "@/components/obs/status-dot";
import { Skeleton } from "@/components/ui/skeleton";
import { EmptyCell, TableCell, TableHead, TableName, TableRow } from "@/components/ui/table";
import { useSessions } from "@/lib/client/sessions";
import type { Session } from "@/lib/client/types";
import { navigate } from "@/lib/router";
import { formatAgo, formatCount, formatDayLabel, formatElapsed } from "@/lib/time-words";
import { Section, Unavailable } from "./parts";

const SHOWN = 5;

/** A session's state: v3 says it; v2 has running and waiting for an answer, and otherwise it's idle. */
function state(session: Session) {
  if (session.state) return session.state === "active" ? "running" : session.state;
  return session.isRunning ? "running" : session.waitingForAnswer ? "waiting" : "idle";
}

function Status({ session }: { session: Session }) {
  const now = state(session);
  if (now === "running") return <StatusDot tone="live">Running</StatusDot>;
  return <span className="text-muted-foreground">{now === "waiting" ? "Waiting for an answer" : now === "queued" ? "Queued" : "Idle"}</span>;
}

function LastActivity({ session, now }: { session: Session; now: number }) {
  const last = session.lastRun;
  const at = last?.at ?? session.updatedAt;
  const current = state(session);
  if (current === "running") return <>Working {formatElapsed(now - at)}</>;
  if (current === "waiting") return <>Paused {formatElapsed(now - at)}</>;
  return (
    <span className="inline-flex items-center gap-2">
      {formatAgo(at, now)}
      {last?.status === "failed" && <><span className="text-muted-foreground">·</span><StatusDot tone="error">Failed</StatusDot></>}
    </span>
  );
}

/** The agent's most recent sessions; the rest are a filter on Sessions. */
export function RecentSessions({ agent, now }: { agent: string; now: number }) {
  const sessions = useSessions({ agent, limit: SHOWN, order: "recent" });
  const list = sessions.data?.sessions ?? [];
  const total = sessions.data?.total;
  const all = total !== undefined && total > list.length
    ? <InlineLink to={`sessions?${new URLSearchParams({ agent })}`}>All {formatCount(total)} sessions</InlineLink>
    : undefined;
  return (
    <Section title="Sessions" action={all}
      sub={list.length > 0 && <span className="text-muted-foreground text-[13px]/[18px]">The most recent first. Each keeps the setup it started with.</span>}>
      {sessions.error ? (
        <Unavailable>Sessions couldn't load. Reload the page to try again.</Unavailable>
      ) : sessions.loading ? (
        <Skeleton className="h-40 w-full" />
      ) : !list.length ? (
        <Unavailable>No sessions yet. Sessions your code starts with this agent show up here.</Unavailable>
      ) : (
        <div className="bg-card overflow-x-auto border">
          <table className="w-full min-w-[560px] text-[13px]/5">
            <thead className="border-b">
              <tr><TableHead>Session</TableHead><TableHead>Status</TableHead><TableHead>Started</TableHead><TableHead numeric>Last activity</TableHead></tr>
            </thead>
            <tbody className="[&_tr:last-child]:border-0">
              {list.map(session => (
                <TableRow key={session.id} className="cursor-pointer"
                  onClick={event => { if (!(event.target as Element).closest("a")) navigate(`sessions/${encodeURIComponent(session.id)}`); }}>
                  <TableCell className="max-w-80">
                    <TableName to={`sessions/${encodeURIComponent(session.id)}`} className="w-fit underline decoration-dashed decoration-muted-foreground underline-offset-[3px] hover:underline hover:decoration-foreground">
                      {session.key}
                    </TableName>
                  </TableCell>
                  <TableCell><Status session={session} /></TableCell>
                  <TableCell className="text-muted-foreground">{Number.isFinite(session.createdAt) ? formatDayLabel(session.createdAt, now) : <EmptyCell />}</TableCell>
                  <TableCell numeric><LastActivity session={session} now={now} /></TableCell>
                </TableRow>
              ))}
            </tbody>
          </table>
        </div>
      )}
    </Section>
  );
}
