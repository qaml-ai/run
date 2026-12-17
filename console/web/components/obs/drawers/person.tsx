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
import { listRuns, useRunTitles } from "@/lib/client/runs";
import { getSession } from "@/lib/client/sessions";
import type { Run } from "@/lib/client/types";
import { Link } from "@/lib/router";
import { formatAgo, formatCount, formatDayLabel, formatSpend } from "@/lib/time-words";
import { fromRun } from "./run-list";
import { RunTable } from "./run-table";
import { DrawerMessage, DrawerSkeleton, Dots, MetaSkeleton, promptDates, promptLead, RetryButton, useDrawerWindow, whenPhrase } from "./shared";

const PAGE = 25;
const LIMIT = 200;

export function PersonDrawer({ value }: { value: string }) {
  const person = usePerson(value);
  const window = useDrawerWindow();
  const id = person.data?.id;
  const runs = useRead(listRuns, { personId: id ?? "", ...window, limit: LIMIT }, {}, !!id);
  const list = id ? runs.data?.runs : undefined;
  const sessions = useMemo(() => sessionsOf(list ?? []), [list]);
  const titles = useRunTitles(sessions.map(s => s.id));
  const [shown, setShown] = useState<number>(() => history.state?.personShown ?? PAGE);
  const team = useMe().data?.name;

  if (person.error?.status === 404) {
    return <ObsDrawer title="Person not found"><DrawerMessage>No one with this ID or alias has used your agents.</DrawerMessage></ObsDrawer>;
  }
  if (person.error) {
    return (
      <ObsDrawer title="Person">
        <DrawerMessage title="Couldn't load this person" action={<RetryButton onClick={() => void person.reload()} />}>
          Something went wrong on our side. Try again in a moment.
        </DrawerMessage>
      </ObsDrawer>
    );
  }
  const data = person.data;
  if (!data) return <ObsDrawer title="Person" meta={<MetaSkeleton />}><DrawerSkeleton rows={4} /></ObsDrawer>;

  const name = displayName(data.aliases, data.resolvedFromAlias, data.id);
  const others = data.aliases.filter(alias => alias !== name);
  const when = whenPhrase(window);
  const spend = list?.reduce((sum, run) => sum + run.costUsd, 0);
  const more = runs.data?.nextCursor ? "+" : "";
  const failed = list?.filter(run => run.status === "failed").length;
  const prompt = `${promptLead(team)} customer ${name}${name !== data.id ? ` (${data.id})` : ""}, ${when} (${promptDates(window)}): `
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
              spend !== undefined && `${formatSpend(spend)} ${when}`,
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
      ) : !list ? <DrawerSkeleton rows={4} /> : (
        <>
          <dl className="bg-card grid grid-cols-3 border">
            <Stat label="Sessions" value={formatCount(sessions.length) + more} />
            <Stat label="Runs" value={formatCount(list.length) + more} />
            <Stat label="Failed" value={formatCount(failed ?? 0)} />
          </dl>
          {sessions.length > 0 && (
            <section className="mt-8" aria-labelledby="person-sessions">
              <h3 id="person-sessions" className="mb-3 text-[15px]/[22px] font-semibold">{sessions.length === 1 ? "Their session" : "Their sessions"}</h3>
              <ul className="bg-card border">
                {sessions.map(session => <SessionRow key={session.id} session={session} />)}
              </ul>
            </section>
          )}
          <section className="mt-8" aria-labelledby="person-runs">
            <h3 id="person-runs" className="mb-3 text-[15px]/[22px] font-semibold">Their runs {when}</h3>
            {list.length
              ? <RunTable runs={list.slice(0, shown).map(fromRun)} name="message" titles={titles.data} total={list.length}
                  onMore={() => changeShown(shown + PAGE)} />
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

type PersonSession = { id: string; key: string; agent: string; runs: number; spend: number; last: number };

/** Their sessions in this range, most recent first, from their own runs. */
function sessionsOf(runs: Run[]): PersonSession[] {
  const byId = new Map<string, PersonSession>();
  for (const run of runs) {
    const entry = byId.get(run.sessionId) ?? { id: run.sessionId, key: run.sessionKey, agent: run.agent, runs: 0, spend: 0, last: 0 };
    entry.runs++;
    entry.spend += run.costUsd;
    entry.last = Math.max(entry.last, run.startedAt);
    byId.set(run.sessionId, entry);
  }
  return [...byId.values()].sort((a, b) => b.last - a.last);
}

function Stat({ label, value }: { label: string; value: string }) {
  return (
    <div className="border-l px-4 py-3 first:border-l-0">
      <dt className="text-muted-foreground text-[13px]/5">{label}</dt>
      <dd className="mt-1 text-xl/7 font-medium tabular-nums">{value}</dd>
    </div>
  );
}

function SessionRow({ session }: { session: PersonSession }) {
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
            : detail.loading ? <Skeleton className="h-2.5 w-32 rounded-none" /> : `${formatCount(session.runs)} ${session.runs === 1 ? "run" : "runs"}`}
        </span>
      </span>
      <span className="text-[13px]/5 tabular-nums">{formatSpend(session.spend)}</span>
      <Button variant="outline" size="sm" render={<Link to={`sessions/${encodeURIComponent(session.id)}`} />}>
        Open session <ArrowRight />
      </Button>
    </li>
  );
}
