import { useState } from "react";
import { ChevronDown } from "lucide-react";
import { InlineLink, inlineLinkStyle } from "@/components/obs/inline-link";
import { Button } from "@/components/ui/button";
import { Collapsible, CollapsibleContent, CollapsibleTrigger } from "@/components/ui/collapsible";
import { Skeleton } from "@/components/ui/skeleton";
import { EmptyCell, TableCell, TableMeta, TableRow } from "@/components/ui/table";
import { shortHash, versionWindow, type AgentVersion, type AgentVersions } from "@/lib/client/agents";
import { isAnalyticsUnavailable, useRead, type ApiError } from "@/lib/client/request";
import { summarizeRuns } from "@/lib/client/runs";
import type { RunsSummary } from "@/lib/client/types";
import { compareRates, describeChange, openConfigChange, useChangeDetail, type Moved } from "@/lib/config-changes";
import { formatAgo, formatCount, formatDayLabel, formatPercent, formatRunCost } from "@/lib/time-words";
import { cn } from "@/lib/utils";
import { dayInSentence, formatReply, Head, Section, Unavailable } from "./parts";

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

const totalsOf = (stat?: Stat) => stat?.summary?.totals.runs ? stat.summary.totals : undefined;
const rate = (stat?: Stat) => {
  const totals = totalsOf(stat);
  return totals && totals.failed / totals.runs;
};

/** The newest row's failure rate against the version before: a real move reads in ink, noise reads muted. */
function FailureRate({ value, before, moved }: { value?: number; before?: number; moved?: Moved }) {
  if (value === undefined) return <EmptyCell />;
  const text = formatPercent(value, 1);
  if (before === undefined || moved === undefined) return <>{text}</>;
  const was = formatPercent(before, 1);
  if (moved === "same") return <>{text} <span className="text-muted-foreground">· about the same as {was}</span></>;
  return <>{text} · {moved} from {was}</>;
}

/**
 * The answer to "did the last change help?", in the same words and figures as Compare runs: the failure rate, then
 * what drove it. Rows below show each version's own figures over the same windows.
 */
function Answer({ newest, previous, now, agent }: { newest: AgentVersion; previous: AgentVersion; now: number; agent: string }) {
  const detail = useChangeDetail(agent, newest, previous);
  if (detail.loading) return <Skeleton className="mt-1 h-5 w-[min(560px,100%)]" />;
  const words = describeChange(detail.data);
  if (!words) return null;
  return (
    <p className="max-w-[80ch]">
      Since its newest setup first ran {dayInSentence(formatDayLabel(newest.firstAt, now))}, {words.rate}.
      {words.driver && <> {words.driver}</>}{" "}
      <InlineLink onClick={() => openConfigChange({ agent, toHash: newest.hash })}>Compare runs</InlineLink>
    </p>
  );
}

function Row({ version, index, previous, stat, before, moved, loading, names, early, now, agent }: {
  version: AgentVersion; index: number; previous?: AgentVersion; stat?: Stat; before?: number; moved?: Moved;
  loading: boolean; names: string[]; early: boolean; now: number; agent: string;
}) {
  const name = `cfg ${shortHash(version.hash, names)}`;
  const open = previous ? () => openConfigChange({ agent, toHash: version.hash }) : undefined;
  const totals = totalsOf(stat);
  const firstRun = formatDayLabel(version.firstAt, now);
  return (
    <TableRow lines={2} className={open ? "cursor-pointer" : "hover:bg-transparent"}
      onClick={event => { if (open && !(event.target as Element).closest("button")) open(); }}>
      <TableCell>
        {open
          ? <button type="button" onClick={open} aria-label={`Compare runs on ${name} with the version before`}
              className={cn(inlineLinkStyle, "cursor-pointer font-mono text-xs outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-2")}>{name}</button>
          : <span className="font-mono text-xs">{name}</span>}
        <TableMeta>{index === 0 ? "Newest" : `Last run ${dayInSentence(formatAgo(version.lastAt, now))}`}</TableMeta>
      </TableCell>
      <TableCell>{early ? `${firstRun} or earlier` : firstRun}</TableCell>
      {loading ? (
        Array.from({ length: 4 }, (_, i) => <TableCell key={i} numeric><Skeleton className="ml-auto h-4 w-12" /></TableCell>)
      ) : !totals ? (
        // Analytics saw these runs, but the run index has no details for those dates (or the read failed).
        <TableCell colSpan={4} className="text-muted-foreground text-right">
          {stat?.summary ? "No run details were recorded for these days" : "Couldn't load"}
        </TableCell>
      ) : (
        <>
          <TableCell numeric>{formatCount(Math.round(totals.runs / stat!.days))}</TableCell>
          <TableCell numeric><FailureRate value={rate(stat)} before={before} moved={moved} /></TableCell>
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
      <col className="w-[20%]" /><col className="w-[17%]" /><col className="w-[12%]" /><col className="w-[25%]" /><col className="w-[13%]" /><col className="w-[13%]" />
    </colgroup>
  );
}

const TIP = "A version is one setup of model, instructions and tools this agent ran with. Sessions keep the setup they started with, so an older version can keep running after a newer one starts.";

export function VersionsSkeleton() {
  return (
    <div className="bg-card border" aria-hidden="true">
      <div className="h-10 border-b" />
      {[0, 1].map(i => (
        <div key={i} className="flex h-13 items-center gap-6 border-b px-3 last:border-0">
          <Skeleton className="h-4 w-20" /><Skeleton className="h-4 w-16" /><Skeleton className="ml-auto h-4 w-40" /><Skeleton className="h-4 w-24" />
        </div>
      ))}
    </div>
  );
}

export function Versions({ agent, createdAt, versions, error, now, onRetry }: {
  agent: string; createdAt: number; versions?: AgentVersions; error?: ApiError; now: number; onRetry: () => void;
}) {
  const [open, setOpen] = useState(false);
  const list = versions?.versions.filter(v => v.agent === agent) ?? [];
  const top = list.slice(0, SHOWN), older = list.slice(SHOWN);
  const topStats = useStats(agent, top);
  const olderStats = useStats(agent, older, open);
  const names = list.map(v => v.hash);
  const recordedSince = versions?.recordedSince ?? null;
  // "or earlier" only when the agent existed before recording began.
  const early = (v: AgentVersion) => recordedSince !== null && v.firstAt - recordedSince < DAY && createdAt < recordedSince - DAY;
  const [newest, previous] = list;
  const after = totalsOf(topStats.data?.[0]), before = totalsOf(topStats.data?.[1]);
  const newestMoved = after && before ? compareRates(before, after) : undefined;
  const retry = <Button variant="outline" size="sm" onClick={onRetry}>Try again</Button>;

  let body;
  if (error) {
    body = isAnalyticsUnavailable(error)
      ? <Unavailable action={retry}>Run analytics isn't answering right now, so versions and runs a day can't load. The agent and its sessions are unaffected.</Unavailable>
      : <Unavailable action={retry}>Versions couldn't load.</Unavailable>;
  } else if (!versions) {
    body = <VersionsSkeleton />;
  } else if (!list.length) {
    body = <Unavailable>No runs yet. Each setup this agent runs with shows up here as a version.</Unavailable>;
  } else {
    const row = (version: AgentVersion, i: number, stats: typeof topStats, offset: number) => (
      <Row key={version.hash} version={version} index={i} previous={list[i + 1]} stat={stats.data?.[i - offset]}
        before={i === 0 ? rate(stats.data?.[1]) : undefined} moved={i === 0 ? newestMoved : undefined}
        loading={stats.loading} names={names} early={early(version)} now={now} agent={agent} />
    );
    body = (
      <div className="bg-card overflow-x-auto border">
        <table className="w-full min-w-[720px] table-fixed text-[13px]/5">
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
              <table className="w-full min-w-[720px] table-fixed border-t text-[13px]/5">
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
    <Section title="Versions" tip={TIP} docs="observability"
      sub={newest && previous && !error ? <Answer newest={newest} previous={previous} now={now} agent={agent} /> : undefined}>
      {list.length > 0 && !error && (
        <p className="text-muted-foreground -mt-1 mb-3 text-[13px]/[18px]">
          Each row covers that version's last 7 days of runs.{list.length > 1 && " Open one to compare it with the version before."}
        </p>
      )}
      {body}
      {versions && !versions.complete && (
        <p className="text-muted-foreground mt-2 text-[13px]/[18px]">Some runs couldn't be read, so a version may be missing.</p>
      )}
    </Section>
  );
}
