import { Suspense, useMemo, useState } from "react";
import { Bot, Plus, X } from "lucide-react";
import { InlineLink } from "@/components/obs/inline-link";
import { EmptyState, ErrorAlert } from "@/components/common";
import { PageHeader } from "@/components/page-header";
import { Button } from "@/components/ui/button";
import { Skeleton } from "@/components/ui/skeleton";
import { EmptyCell, Table, TableBody, TableCell, TableFrame, TableMeta, TableName, TableRow } from "@/components/ui/table";
import { useAgents } from "@/lib/client/agents";
import { useRead } from "@/lib/client/request";
import { summarizeRuns } from "@/lib/client/runs";
import { useSessions } from "@/lib/client/sessions";
import type { Agent, Bounds, RunsSummary } from "@/lib/client/types";
import { agentPath } from "@/lib/config-changes";
import { navigate } from "@/lib/router";
import { lazyNamed } from "@/lib/utils";
import { formatCount, formatDayLabel, formatPercent, formatSpend } from "@/lib/time-words";
import { dayInSentence, formatReply, Head } from "./parts";

type Stats = { slug: string; summary?: RunsSummary; failed?: true };

// Today's agent form is large; it loads when it opens.
const AgentSheet = lazyNamed(() => import("./agent-sheet"), "AgentSheet");

// Only four summaries can be in flight. Feed the queue incrementally so a
// large list never queues hundreds of requests ahead of other cards.
async function readStats({ slugs, since, until }: Bounds & { slugs: string[] }, signal?: AbortSignal) {
  const pending = slugs.entries();
  const stats: Stats[] = [];
  async function worker() {
    for (const [i, slug] of pending) {
      signal?.throwIfAborted();
      try {
        const summary = await summarizeRuns({ agent: slug, since, until, groupBy: "session", limit: 1 }, signal);
        stats[i] = { slug, summary };
      } catch {
        stats[i] = { slug, failed: true };
      }
    }
  }
  await Promise.all(Array.from({ length: 4 }, worker));
  return stats;
}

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
      <TableCell numeric>
        {formatCount(totals.failed)}
        <TableMeta>{formatPercent(totals.failureRate, 1)} of runs</TableMeta>
      </TableCell>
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
  const slugs = useMemo(() => agents.data?.map(agent => agent.slug).sort() ?? [], [agents.data]);
  const stats = useRead(readStats, { slugs, since: week.since, until: week.until }, undefined, slugs.length > 0);
  const [creating, setCreating] = useState(false);

  const bySlug = new Map(stats.data?.map(row => [row.slug, row]));
  // Busiest first once the figures are in; by name until then, so rows move once at most.
  const rows = [...(agents.data ?? [])].sort((a, b) => {
    const runs = (slug: string) => bySlug.get(slug)?.summary?.totals.runs ?? -1;
    return runs(b.slug) - runs(a.slug) || a.slug.localeCompare(b.slug, "en-US");
  });
  const partial = stats.data?.some(row => row.summary?.truncated);
  const unreadable = stats.data?.some(row => row.failed);
  const newButton = <Button onClick={() => setCreating(true)}><Plus data-icon="inline-start" />New agent</Button>;

  return (
    <>
      <PageHeader
        title="Agents"
        info="An agent is instructions, a model and tools, saved once. A session is one agent working with one person or job over time, so an agent runs in many sessions."
        infoLabel="About agents"
        description={agents.loading || rows.length ? "Each agent's sessions, runs, failures and spend over the last 7 days." : undefined}
        actions={agents.loading || rows.length ? newButton : undefined}
      />
      <SessionsNote />
      <ErrorAlert error={agents.error} />
      {agents.error ? null : !agents.loading && !rows.length ? (
        <EmptyState icon={<Bot />} title="No agents yet" action={newButton} docs="definitions" docsLabel="Agents docs">
          Save a model, instructions and tools once as an agent, then start any number of sessions from it.
        </EmptyState>
      ) : (
        <TableFrame>
          <Table>
            <thead className="border-b">
              <tr>
                <Head>Agent</Head>
                <Head>Model</Head>
                <Head numeric>Sessions</Head>
                <Head numeric>Runs</Head>
                <Head numeric>Failed</Head>
                <Head numeric className="max-xl:hidden">Typical reply</Head>
                <Head numeric className="max-xl:hidden">Spend a session</Head>
                <Head numeric>Spend</Head>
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
                        {agent.slug}
                      </TableName>
                      {Number.isFinite(agent.updatedAt) && <TableMeta>Edited {dayInSentence(formatDayLabel(agent.updatedAt, now))}</TableMeta>}
                    </TableCell>
                    <TableCell><ModelCell agent={agent} /></TableCell>
                    <Figures stats={stats.error ? { slug: agent.slug, failed: true } : bySlug.get(agent.slug)} />
                  </TableRow>
                );
              })}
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
