import { useMemo, useState } from "react";
import { ArrowRight } from "lucide-react";
import { CopyAsPrompt } from "@/components/obs/copy-as-prompt";
import { ObsDrawer } from "@/components/obs/drawer";
import { StatusDot } from "@/components/obs/status-dot";
import { Button } from "@/components/ui/button";
import { Skeleton } from "@/components/ui/skeleton";
import { useMe } from "@/lib/client/me";
import { usePerson } from "@/lib/client/people";
import { useRead } from "@/lib/client/request";
import { useRunTitles } from "@/lib/client/runs";
import { getSession } from "@/lib/client/sessions";
import type { Run, SummaryEntry } from "@/lib/client/types";
import { homeFilters } from "@/lib/home-filters";
import { Link, useSearch } from "@/lib/router";
import { formatAgo, formatCount, formatDayLabel, formatSpend } from "@/lib/time-words";
import { usePersonRuns } from "./person-runs";
import { fromRun } from "./run-list";
import { RunTable } from "./run-table";
import {
  ActionsSkeleton, Code, DrawerMessage, DrawerSkeleton, Dots, localDay, MetaSkeleton, promptDates, promptLead, RetryButton, shortWhen,
  useDrawerWindow, useReturnToPlace, whenPhrase,
} from "./shared";

const PAGE = 25;

export function PersonDrawer({ value }: { value: string }) {
  const person = usePerson(value);
  const window = useDrawerWindow();
  const { agent } = homeFilters(new URLSearchParams(useSearch()));
  const [shown, setShown] = useState<number>(() => history.state?.personShown ?? PAGE);
  const runs = usePersonRuns({ personId: person.data?.id ?? "", agent, ...window }, shown);
  const { list, summary } = runs;
  const visible = useMemo(() => list?.slice(0, shown) ?? [], [list, shown]);
  const sessions = useMemo(() => {
    const ids = new Set(visible.map(run => run.sessionId));
    return sessionsOf(list ?? [], summary?.groups, runs.hasMore).filter(session => ids.has(session.id));
  }, [list, summary, runs.hasMore, visible]);
  const titles = useRunTitles([...new Set(visible.filter(run => !run.title).map(run => run.sessionId))]);
  const messages = new Map(titles.data);
  for (const run of visible) if (run.title) messages.set(run.id, run.title);
  const team = useMe().data?.name;
  useReturnToPlace(!!list?.length && !runs.paging && !!titles.data);

  if (person.error?.status === 404) {
    return <ObsDrawer title="Person not found"><DrawerMessage>No one with the ID or alias <Code>{value}</Code> has used your agents.</DrawerMessage></ObsDrawer>;
  }
  if (person.error) {
    return (
      <ObsDrawer title="Couldn't load this person">
        <DrawerMessage action={<RetryButton onClick={() => void person.reload()} />}>
          Something went wrong on our side. Try again in a moment.
        </DrawerMessage>
      </ObsDrawer>
    );
  }
  const data = person.data;
  if (!data) return <ObsDrawer title="Person" meta={<MetaSkeleton />} actions={<ActionsSkeleton />}><DrawerSkeleton rows={4} /></ObsDrawer>;

  const name = displayName(data.aliases, data.resolvedFromAlias, data.id);
  const others = data.aliases.filter(alias => alias !== name);
  const when = whenPhrase(window);
  const prompt = `${promptLead(team)} customer ${name}${name !== data.id ? ` (${data.id})` : ""}${agent ? ` on ${agent}` : ""}, ${when} (${promptDates(window)}): `
    + "every session and run, what failed, and what they cost.";
  const changeShown = (next: number) => {
    setShown(next);
    history.replaceState({ ...history.state, personShown: next }, "");
  };

  return (
    <ObsDrawer title={name}
      meta={(
        <>
          <div>
            <Dots>{[
              data.firstSeen !== null && `First seen ${formatDayLabel(data.firstSeen)}`,
              summary && `${formatSpend(summary.spend)} ${when}`,
              <span key="id" className="font-mono text-xs/5 select-all">{data.id}</span>,
            ]}</Dots>
          </div>
          {others.length > 0 && <div className="mt-0.5">Also {others.join(", ")}</div>}
        </>
      )}
      actions={<CopyAsPrompt prompt={prompt} variant="default" />}>
      {runs.error ? (
        <DrawerMessage title="Couldn't load their runs" action={<RetryButton onClick={() => void runs.reload()} />}>
          Something went wrong on our side. Try again in a moment.
        </DrawerMessage>
      ) : !list || !summary ? <DrawerSkeleton rows={4} /> : (
        <>
          <dl className="bg-card grid grid-cols-4 border">
            <Stat label="Sessions" value={formatCount(summary.sessions)} />
            <Stat label="Runs" value={formatCount(summary.count)} />
            <Stat label="Failed" value={formatCount(summary.failed)} />
            <Stat label="Failed along the way" value={formatCount(summary.toolFailed)} />
          </dl>
          {sessions.length > 0 && (
            <section className="mt-8" aria-labelledby="person-sessions">
              <h3 id="person-sessions" className="mb-3 text-[15px]/[22px] font-semibold">{summary.sessions === 1 ? "Their session" : "Their sessions"}</h3>
              <ul className="bg-card border">
                {sessions.map(session => <SessionRow key={session.id} session={session} when={summary.sessions > 1 ? shortWhen(window) : undefined} />)}
              </ul>
            </section>
          )}
          <section className="mt-8" aria-labelledby="person-runs">
            <h3 id="person-runs" className="mb-3 text-[15px]/[22px] font-semibold">Their runs {when}</h3>
            {list.length
              ? <RunTable runs={visible.map(fromRun)} name="message" titles={messages} total={runs.hasMore ? summary.count : list.length}
                  agentColumn={new Set(list.map(run => run.agent)).size > 1}
                  dayHeaders={localDay(window.since) !== localDay(window.until - 1)}
                  onMore={runs.paging ? undefined : () => changeShown(shown + PAGE)} />
              : <DrawerMessage>No runs {when}.</DrawerMessage>}
          </section>
        </>
      )}
    </ObsDrawer>
  );
}

/** An email or a readable handle reads better than an opaque ID. */
function displayName(aliases: string[], resolvedFrom: string | undefined, id: string) {
  if (resolvedFrom) return resolvedFrom;
  return aliases.find(alias => alias.includes("@")) ?? aliases[0] ?? id;
}

type PersonSession = { id: string; key: string; agent: string; runs?: number; spend?: number; last: number };

/** Their sessions in this range, most recent first, from their own runs. */
function sessionsOf(runs: Run[], groups: Map<string, SummaryEntry> | undefined, partial: boolean): PersonSession[] {
  const byId = new Map<string, PersonSession>();
  for (const run of runs) {
    const entry = byId.get(run.sessionId) ?? { id: run.sessionId, key: run.sessionKey, agent: run.agent, runs: 0, spend: 0, last: 0 };
    if (partial) {
      const group = groups?.get(run.sessionId);
      entry.runs = group?.runs;
      entry.spend = group?.costUsd;
    } else {
      entry.runs = (entry.runs ?? 0) + 1;
      entry.spend = (entry.spend ?? 0) + run.costUsd;
    }
    entry.last = Math.max(entry.last, run.startedAt);
    byId.set(run.sessionId, entry);
  }
  return [...byId.values()].sort((a, b) => b.last - a.last);
}

function Stat({ label, value }: { label: string; value: string }) {
  return (
    <div className="border-l px-4 py-2.5 first:border-l-0">
      <dt className="text-muted-foreground text-[13px]/5">{label}</dt>
      <dd className="mt-0.5 text-lg/7 font-medium tabular-nums">{value}</dd>
    </div>
  );
}

function SessionRow({ session, when }: { session: PersonSession; when?: string }) {
  const detail = useRead(getSession, session.id, {});
  const state = detail.data;
  const last = state?.lastRun;
  const word = !state ? undefined
    : state.status === "running" ? <StatusDot tone="live">Running</StatusDot>
    : last?.status === "input_required" ? <StatusDot tone="ink">Waiting for an answer</StatusDot>
    : "Idle";
  return (
    <li className="flex min-h-15 items-center gap-4 border-b px-3 py-2.5 last:border-0">
      <span className="min-w-0 flex-1">
        <span className="block truncate text-sm/5 font-medium">{session.agent || "Session"}</span>
        <span className="text-muted-foreground flex items-center text-[13px]/5">
          {state ? <Dots>{[word, last && `last run ${formatAgo(last.startedAt)}`]}</Dots>
            : detail.loading ? <Skeleton className="h-2.5 w-32 rounded-none" /> : session.runs === undefined ? null : `${formatCount(session.runs)} ${session.runs === 1 ? "run" : "runs"}`}
        </span>
      </span>
      {/* With one session its spend is the header's; it's repeated only to tell several apart. */}
      {when && session.spend !== undefined && <span className="text-[13px]/5 tabular-nums">{formatSpend(session.spend)} <span className="text-muted-foreground">{when}</span></span>}
      <Button variant="outline" size="sm" render={<Link to={`sessions/${encodeURIComponent(session.id)}`} />}>
        Open session <ArrowRight />
      </Button>
    </li>
  );
}
