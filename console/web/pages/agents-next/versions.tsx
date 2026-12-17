import { useState } from "react";
import { ChevronDown } from "lucide-react";
import { inlineLinkStyle } from "@/components/obs/inline-link";
import { Collapsible, CollapsibleContent, CollapsibleTrigger } from "@/components/ui/collapsible";
import { Skeleton } from "@/components/ui/skeleton";
import { EmptyCell, TableCell, TableMeta, TableRow } from "@/components/ui/table";
import { shortHash, versionWindow, type AgentVersion, type AgentVersions } from "@/lib/client/agents";
import { isAnalyticsUnavailable, useRead, type ApiError } from "@/lib/client/request";
import { summarizeRuns } from "@/lib/client/runs";
import type { RunsSummary } from "@/lib/client/types";
import { openConfigChange } from "@/lib/config-changes";
import { formatAgo, formatCount, formatDayLabel, formatPercent, formatRunCost } from "@/lib/time-words";
import { cn } from "@/lib/utils";
import { formatReply, Head, Section, Unavailable } from "./parts";

const SHOWN = 3;
const DAY = 86_400_000;

type Stat = { summary?: RunsSummary; days: number };

async function readStats({ agent, versions }: { agent: string; versions: { hash: string; since: number; until: number; days: number }[] }, signal?: AbortSignal) {
  const settled = await Promise.allSettled(versions.map(({ hash, since, until }) =>
    summarizeRuns({ agent, configHash: hash, since, until, groupBy: "model", limit: 1 }, signal)));
  return settled.map((result, i): Stat => ({ summary: result.status === "fulfilled" ? result.value : undefined, days: versions[i].days }));
}

function useStats(agent: string, versions: AgentVersion[], enabled = true) {
  const query = versions.map(v => ({ hash: v.hash, ...versionWindow(v) }));
  return useRead(readStats, { agent, versions: query }, undefined, enabled && versions.length > 0);
}

const rate = (summary?: RunsSummary) => summary && summary.totals.runs ? summary.totals.failed / summary.totals.runs : undefined;

function FailureRate({ value, before }: { value?: number; before?: number }) {
  if (value === undefined) return <EmptyCell />;
  const text = formatPercent(value, 1);
  if (before === undefined) return <>{text}</>;
  const was = formatPercent(before, 1);
  const word = text === was ? "same as" : value > before ? "up from" : "down from";
  return <>{text} <span className="text-muted-foreground">· {word} {was}</span></>;
}

function Row({ version, index, previous, stat, before, loading, names, recordedSince, now, agent }: {
  version: AgentVersion; index: number; previous?: AgentVersion; stat?: Stat; before?: number; loading: boolean;
  names: string[]; recordedSince: number | null; now: number; agent: string;
}) {
  const name = `cfg ${shortHash(version.hash, names)}`;
  const open = previous ? () => openConfigChange({ agent, toHash: version.hash }) : undefined;
  const totals = stat?.summary?.totals;
  const firstRun = formatDayLabel(version.firstAt, now);
  const early = recordedSince !== null && version.firstAt - recordedSince < DAY;
  return (
    <TableRow lines={2} className={open ? "cursor-pointer" : "hover:bg-transparent"}
      onClick={event => { if (open && !(event.target as Element).closest("button")) open(); }}>
      <TableCell>
        {open
          ? <button type="button" onClick={open} className={cn(inlineLinkStyle, "cursor-pointer font-mono text-xs outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-2")}>{name}</button>
          : <span className="font-mono text-xs">{name}</span>}
        <TableMeta>{index === 0 ? "Newest" : `Last run ${formatAgo(version.lastAt, now)}`}</TableMeta>
      </TableCell>
      <TableCell>{early ? `${firstRun} or earlier` : firstRun}</TableCell>
      {loading ? (
        Array.from({ length: 4 }, (_, i) => <TableCell key={i} numeric><Skeleton className="ml-auto h-4 w-12" /></TableCell>)
      ) : !totals?.runs ? (
        // Analytics saw runs that the run index doesn't hold (it starts later), or the read failed: no figure, never 0.
        Array.from({ length: 4 }, (_, i) => <TableCell key={i} numeric><EmptyCell label={totals ? "Not available" : "Couldn't load"} /></TableCell>)
      ) : (
        <>
          <TableCell numeric>{formatCount(Math.round(totals.runs / stat!.days))}</TableCell>
          <TableCell numeric><FailureRate value={rate(stat?.summary)} before={before} /></TableCell>
          <TableCell numeric>{formatReply(totals.durationMs.p50) ?? <EmptyCell />}</TableCell>
          <TableCell numeric>{formatRunCost(totals.costUsd / totals.runs)}</TableCell>
        </>
      )}
    </TableRow>
  );
}

function Columns() {
  return (
    <colgroup>
      <col className="w-[22%]" /><col className="w-[18%]" /><col className="w-[13%]" /><col className="w-[21%]" /><col className="w-[13%]" /><col className="w-[13%]" />
    </colgroup>
  );
}

export function Versions({ agent, versions, error, now }: { agent: string; versions?: AgentVersions; error?: ApiError; now: number }) {
  const [open, setOpen] = useState(false);
  const list = versions?.versions.filter(v => v.agent === agent) ?? [];
  const top = list.slice(0, SHOWN), older = list.slice(SHOWN);
  const topStats = useStats(agent, top);
  const olderStats = useStats(agent, older, open);
  const names = list.map(v => v.hash);
  const sub = "Each row is one setup of this agent over its last 7 days of runs, so they compare fairly. Open a row to compare it with the one before.";

  let body;
  if (error) {
    body = <Unavailable>{isAnalyticsUnavailable(error)
      ? "Run analytics isn't answering right now, so versions can't be listed. The agent and its sessions are unaffected."
      : "Versions couldn't load. Reload the page to try again."}</Unavailable>;
  } else if (!versions) {
    body = <Skeleton className="h-36 w-full" />;
  } else if (!list.length) {
    body = <Unavailable>No runs yet. Each setup this agent runs with shows up here as a version.</Unavailable>;
  } else {
    const row = (version: AgentVersion, i: number, stats: typeof topStats, offset: number) => {
      const stat = stats.data?.[i - offset];
      // The newest version says how it compares with the one before: did the last change help?
      const before = i === 0 ? rate(stats.data?.[1]?.summary) : undefined;
      return (
        <Row key={version.hash} version={version} index={i} previous={list[i + 1]} stat={stat} before={before} loading={stats.loading}
          names={names} recordedSince={versions.recordedSince} now={now} agent={agent} />
      );
    };
    body = (
      <div className="bg-card border">
        <table className="w-full table-fixed text-[13px]/5">
          <Columns />
          <thead className="border-b">
            <tr>
              <Head>Version</Head><Head>First run</Head><Head numeric>Runs a day</Head><Head numeric>Failure rate</Head>
              <Head numeric>Typical reply</Head><Head numeric>Spend a run</Head>
            </tr>
          </thead>
          <tbody className="[&_tr:last-child]:border-0">{top.map((v, i) => row(v, i, topStats, 0))}</tbody>
        </table>
        {older.length > 0 && (
          <Collapsible open={open} onOpenChange={setOpen}>
            <CollapsibleContent>
              <table className="w-full table-fixed border-t text-[13px]/5">
                <Columns />
                <tbody className="[&_tr:last-child]:border-0">{older.map((v, i) => row(v, i + SHOWN, olderStats, SHOWN))}</tbody>
              </table>
            </CollapsibleContent>
            <CollapsibleTrigger className="group text-muted-foreground hover:text-foreground focus-visible:ring-ring flex h-11 w-full cursor-pointer items-center gap-1.5 border-t px-3 text-[13px]/5 outline-none focus-visible:ring-2 focus-visible:ring-inset">
              {open ? "Show fewer" : `Show ${older.length} older ${older.length === 1 ? "version" : "versions"}`}
              <ChevronDown className="size-3.5 transition-transform group-data-panel-open:rotate-180 motion-reduce:transition-none" />
            </CollapsibleTrigger>
          </Collapsible>
        )}
      </div>
    );
  }
  return (
    <Section title="Versions" sub={sub}>
      {body}
      {versions && !versions.complete && (
        <p className="text-muted-foreground mt-2 text-[13px]/[18px]">Some runs couldn't be read, so a version may be missing.</p>
      )}
    </Section>
  );
}
