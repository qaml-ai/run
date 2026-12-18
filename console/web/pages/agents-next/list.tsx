import { Suspense, useMemo, useState } from "react";
import { Bot, Plus, X } from "lucide-react";
import { InlineLink } from "@/components/obs/inline-link";
import { EmptyState, ErrorAlert } from "@/components/common";
import { PageHeader } from "@/components/page-header";
import { Button } from "@/components/ui/button";
import { Skeleton } from "@/components/ui/skeleton";
import { Tooltip, TooltipContent, TooltipTrigger } from "@/components/ui/tooltip";
import { EmptyCell, Table, TableBody, TableCell, TableFrame, TableHead, TableMeta, TableName, TableRow } from "@/components/ui/table";
import { useAgents } from "@/lib/client/agents";
import { useRead } from "@/lib/client/request";
import { useSessions } from "@/lib/client/sessions";
import type { Agent } from "@/lib/client/types";
import { agentPath } from "@/lib/config-changes";
import { navigate } from "@/lib/router";
import { lazyNamed } from "@/lib/utils";
import { formatCount, formatDayLabel, formatPercent, formatSpend } from "@/lib/time-words";
import { agentLabel, failedChange, isUntitledAgent, readAgentStats, readUntitledStats, type AgentStats as Stats, type UntitledStats } from "./list-data";
import { Defined } from "@/pages/home/usage/obs-table";
import { dayInSentence, formatReply } from "./parts";

// Today's agent form is large; it loads when it opens.
const AgentSheet = lazyNamed(() => import("./agent-sheet"), "AgentSheet");

const NOTE_KEY = "camelrun.agents-sessions-note";
function useNote() {
  const [hidden, setHidden] = useState(() => {
    try {
      return localStorage.getItem(NOTE_KEY) === "dismissed";
    } catch {
      return false;
    }
  });
  const dismiss = () => {
    setHidden(true);
    try {
      localStorage.setItem(NOTE_KEY, "dismissed");
    } catch {
      // Private browsing can block writes; it stays hidden for this visit.
    }
  };
  return { hidden, dismiss };
}

/** Returning users knew this address as their list of conversations. Said once, until closed. */
function SessionsNote() {
  const sessions = useSessions();
  const { hidden, dismiss } = useNote();
  if (hidden || !sessions.data?.sessions.length) return null;
  return (
    <div className="bg-card mb-4 flex min-h-11 items-center gap-3 border py-1.5 pr-1.5 pl-4 text-[13px]/5">
      <p className="min-w-0 flex-1 text-pretty">
        Looking for conversations with your customers? They're Sessions now.{" "}
        <InlineLink to="sessions">Open Sessions</InlineLink>
      </p>
      <Button variant="ghost" size="icon-sm" aria-label="Dismiss" onClick={dismiss}><X /></Button>
    </div>
  );
}

function ModelCell({ agent }: { agent: Agent }) {
  // As on Overview, a model reads without its provider here; the agent's page shows the full id.
  const { model } = agent.config;
  if (model) return <span className="font-mono text-xs">{model.slice(model.indexOf("/") + 1)}</span>;
  return <span className="text-muted-foreground">{agent.config.modelNeedsChoosing ? "Pick a model" : "Account default"}</span>;
}

// Typical reply and Spend a session step aside below 1280px, so the table never scrolls sideways.
const secondary = (i: number) => (i === 3 || i === 4 ? "max-xl:hidden" : undefined);

/**
 * Failed runs and their share. Against the 7 days before, the share says "up from" or "down from" only when the change
 * is clear by the agent page's rule (a two-proportion test), so noise never reads as news.
 */
function FailedRate({ stats }: { stats: Stats }) {
  const totals = stats.summary!.totals;
  const change = failedChange(stats);
  const rate = formatPercent(totals.failureRate, 1);
  return (
    <>
      {formatCount(totals.failed)}
      <TableMeta>
        {rate} of runs{change && <>, <Defined tip="Against the 7 days before. Shown only when the change is clear, not noise.">
          {change.moved} from {formatPercent(change.previousRate, 1)}
        </Defined></>}
      </TableMeta>
    </>
  );
}

/**
 * Untitled agents, as one row: v3 makes one for every session started without an agent, so a busy account can have
 * thousands. They stay out of the list (and out of its per-agent reads), counted together here from analytics.
 */
function UntitledRow({ count, stats, failed }: { count: number; stats?: UntitledStats; failed: boolean }) {
  const cells = !stats
    ? Array.from({ length: 6 }, (_, i) => (
      <TableCell key={i} numeric className={secondary(i)}>
        {failed ? <EmptyCell label="Couldn't load" /> : <Skeleton className="ml-auto h-4 w-12" />}
      </TableCell>
    ))
    : <>
      <TableCell numeric>{formatCount(stats.sessions)}</TableCell>
      <TableCell numeric>{formatCount(stats.runs)}</TableCell>
      <TableCell numeric>
        {formatCount(stats.failed)}
        {stats.runs > 0 && <TableMeta>{formatPercent(stats.failed / stats.runs, 1)} of runs</TableMeta>}
      </TableCell>
      <TableCell numeric className={secondary(3)}><EmptyCell label="Not counted for untitled agents" /></TableCell>
      <TableCell numeric className={secondary(4)}>{stats.sessions ? formatSpend(stats.spendUsd / stats.sessions) : <EmptyCell />}</TableCell>
      <TableCell numeric>{formatSpend(stats.spendUsd)}</TableCell>
    </>;
  return (
    <TableRow lines={2} className="hover:bg-transparent">
      <TableCell className="max-w-72">
        <TableName className="w-fit max-w-full">
          <Tooltip>
            <TooltipTrigger render={<span tabIndex={0} className="decoration-placeholder cursor-help underline decoration-dotted underline-offset-[3px] outline-none focus-visible:ring-2 focus-visible:ring-ring" />}>
              Untitled agents
            </TooltipTrigger>
            <TooltipContent side="right" className="max-w-72 text-pretty">
              camelRun makes one each time your code starts a session without naming an agent. Name a saved agent when
              you create sessions to see them under it.
            </TooltipContent>
          </Tooltip>
        </TableName>
        <TableMeta>Made for {formatCount(count)} {count === 1 ? "session" : "sessions"} without an agent</TableMeta>
      </TableCell>
      <TableCell><EmptyCell label="Each has its own" /></TableCell>
      {cells}
    </TableRow>
  );
}

function Figures({ stats }: { stats?: Stats }) {
  if (!stats) {
    return Array.from({ length: 6 }, (_, i) => (
      <TableCell key={i} numeric className={secondary(i)}><Skeleton className="ml-auto h-4 w-12" /></TableCell>
    ));
  }
  const totals = stats.summary?.totals;
  const sessions = stats.summary?.counts.groupsTotal;
  if (!totals) {
    return Array.from({ length: 6 }, (_, i) => <TableCell key={i} numeric className={secondary(i)}><EmptyCell label="Couldn't load" /></TableCell>);
  }
  if (!totals.runs) {
    const zero = ["0", "0", undefined, undefined, undefined, formatSpend(0)];
    return zero.map((text, i) => (
      <TableCell key={i} numeric className={secondary(i)}>{text ? <span className="text-muted-foreground">{text}</span> : <EmptyCell label="No runs" />}</TableCell>
    ));
  }
  return (
    <>
      <TableCell numeric>{formatCount(sessions ?? 0)}</TableCell>
      <TableCell numeric>{formatCount(totals.runs)}</TableCell>
      <TableCell numeric><FailedRate stats={stats} /></TableCell>
      <TableCell numeric className={secondary(3)}>{formatReply(totals.durationMs.p50) ?? <EmptyCell />}</TableCell>
      <TableCell numeric className={secondary(4)}>{sessions ? formatSpend(totals.costUsd / sessions) : <EmptyCell />}</TableCell>
      <TableCell numeric>{formatSpend(totals.costUsd)}</TableCell>
    </>
  );
}

export function AgentsListPage() {
  const agents = useAgents();
  const [now] = useState(() => Date.now());
  // The last 7 local days, today included, as Home's "Last 7 days".
  const week = useMemo(() => {
    const today = new Date(now);
    return { since: +new Date(today.getFullYear(), today.getMonth(), today.getDate() - 6), until: now };
  }, [now]);
  // Untitled agents (one per session started without an agent) are counted together, never read one by one.
  const listed = useMemo(() => agents.data?.filter(agent => !isUntitledAgent(agent)) ?? [], [agents.data]);
  const untitled = (agents.data?.length ?? 0) - listed.length;
  const slugs = useMemo(() => listed.map(agent => agent.slug).sort(), [listed]);
  const stats = useRead(readAgentStats, {
    slugs, since: week.since, until: week.until, prevSince: week.since - (week.until - week.since), prevUntil: week.since,
  }, undefined, slugs.length > 0);
  // A listed agent whose slug still looks generated (it was renamed) has its own row, so the untitled row leaves it out.
  const exclude = useMemo(() => slugs.filter(slug => /^untitled-/i.test(slug)), [slugs]);
  const untitledStats = useRead(readUntitledStats, { since: week.since, until: week.until, exclude }, undefined, untitled > 0);
  const [creating, setCreating] = useState(false);

  const bySlug = new Map(stats.data?.map(row => [row.slug, row]));
  // Busiest first once the figures are in; by name until then, so rows move once at most.
  const rows = [...listed].sort((a, b) => {
    const runs = (slug: string) => bySlug.get(slug)?.summary?.totals.runs ?? -1;
    return runs(b.slug) - runs(a.slug) || a.slug.localeCompare(b.slug, "en-US");
  });
  const partial = stats.data?.some(row => row.summary?.truncated);
  const unreadable = stats.data?.some(row => row.failed) || !!untitledStats.error;
  const newButton = <Button onClick={() => setCreating(true)}><Plus data-icon="inline-start" />New agent</Button>;

  return (
    <>
      <PageHeader
        title="Agents"
        info="An agent is instructions, a model and tools, saved once. A session is one agent working with one person or job over time, so an agent runs in many sessions."
        infoLabel="About agents"
        description={agents.loading || rows.length || untitled ? "Each agent's sessions, runs, failures and spend over the last 7 days." : undefined}
        actions={agents.loading || rows.length || untitled ? newButton : undefined}
      />
      <SessionsNote />
      <ErrorAlert error={agents.error} />
      {agents.error ? null : !agents.loading && !rows.length && !untitled ? (
        <EmptyState icon={<Bot />} title="No agents yet" action={newButton} docs="definitions" docsLabel="Agents docs">
          Save a model, instructions and tools once as an agent, then start any number of sessions from it.
        </EmptyState>
      ) : (
        <TableFrame>
          <Table>
            <thead className="border-b">
              <tr>
                <TableHead>Agent</TableHead>
                <TableHead>Model</TableHead>
                <TableHead numeric>Sessions</TableHead>
                <TableHead numeric>Runs</TableHead>
                <TableHead numeric>Failed</TableHead>
                <TableHead numeric className="max-xl:hidden">Typical reply</TableHead>
                <TableHead numeric className="max-xl:hidden">Spend a session</TableHead>
                <TableHead numeric>Spend</TableHead>
              </tr>
            </thead>
            <TableBody>
              {agents.loading && Array.from({ length: 3 }, (_, i) => (
                <TableRow key={i} lines={2} className="hover:bg-transparent">
                  <TableCell><Skeleton className="h-4 w-32" /><Skeleton className="mt-1.5 h-3 w-20" /></TableCell>
                  <TableCell><Skeleton className="h-4 w-36" /></TableCell>
                  <Figures />
                </TableRow>
              ))}
              {rows.map(agent => {
                const open = () => navigate(agentPath(agent.slug));
                return (
                  <TableRow key={agent.slug} lines={2} className="cursor-pointer"
                    onClick={event => { if (!(event.target as Element).closest("a")) open(); }}>
                    <TableCell className="max-w-72">
                      <TableName to={agentPath(agent.slug)} className="underline decoration-dashed decoration-muted-foreground underline-offset-[3px] hover:decoration-foreground hover:underline">
                        {agentLabel(agent)}
                      </TableName>
                      {Number.isFinite(agent.updatedAt) && <TableMeta>Edited {dayInSentence(formatDayLabel(agent.updatedAt, now))}</TableMeta>}
                    </TableCell>
                    <TableCell><ModelCell agent={agent} /></TableCell>
                    <Figures stats={stats.error ? { slug: agent.slug, failed: true } : bySlug.get(agent.slug)} />
                  </TableRow>
                );
              })}
              {untitled > 0 && <UntitledRow count={untitled} stats={untitledStats.data} failed={!!untitledStats.error} />}
            </TableBody>
          </Table>
          {(partial || unreadable || stats.error) && (
            <p className="text-muted-foreground border-t px-3 py-3 text-[13px]/[18px]">
              {partial && "Figures for a busy week cover its newest 20,000 runs. "}
              {(unreadable || stats.error) && "Some figures couldn't load; reload to try again."}
            </p>
          )}
        </TableFrame>
      )}
      {creating && (
        <Suspense>
          <AgentSheet
            editing={{ mode: "new" }}
            agents={agents.data}
            onClose={() => setCreating(false)}
            onSaved={() => void agents.reload()}
          />
        </Suspense>
      )}
    </>
  );
}
