import { useMemo, useState } from "react";
import { Skeleton } from "@/components/ui/skeleton";
import { EmptyCell, Table, TableBody, TableCell, TableMeta, TableRow } from "@/components/ui/table";
import { localDay, shortHash, useAgentVersions, type AgentVersion } from "@/lib/client/agents";
import { isAnalyticsUnavailable, useRead } from "@/lib/client/request";
import { summarizeRuns } from "@/lib/client/runs";
import type { Bounds, RunsSummary } from "@/lib/client/types";
import { parseChangeKey } from "@/lib/config-changes";
import { openDrawer } from "@/lib/drawers";
import { formatClock, formatCount, formatDayLabel, formatDayRange, formatRunCost } from "@/lib/time-words";
import { CopyAsPrompt } from "../copy-as-prompt";
import { ObsDrawer } from "../drawer";
import { InlineLink } from "../inline-link";

const midnight = (at: number, offset = 0) => {
  const d = new Date(at);
  return +new Date(d.getFullYear(), d.getMonth(), d.getDate() + offset);
};
const reply = (ms: number | null | undefined) => ms == null ? undefined : ms < 60_000 ? `${(ms / 1000).toFixed(1)}s` : `${(ms / 60_000).toFixed(1)} min`;
const perDay = (n: number, days: number) => {
  const value = n / days;
  return value < 10 ? value.toFixed(1).replace(/\.0$/, "") : formatCount(Math.round(value));
};

type Side = { version: AgentVersion; window: Bounds; days: number; dates: string };

/** Equal spans either side of the day the new setup first ran: up to 7 days, as many as it has run. */
function sides(next: AgentVersion, previous: AgentVersion | undefined, now: number): Side[] {
  const day = midnight(next.firstAt);
  let days = 1;
  while (days < 7 && midnight(day, days) <= Math.min(now, next.lastAt)) days++;
  const dates = (since: number, until: number) => formatDayRange(localDay(new Date(since)), localDay(new Date(until - 1)));
  const after: Side = { version: next, days, window: { since: day, until: Math.min(midnight(day, days), now) }, dates: dates(day, midnight(day, days)) };
  if (!previous) return [after];
  const before: Side = { version: previous, days, window: { since: midnight(day, -days), until: day }, dates: dates(midnight(day, -days), day) };
  return [before, after];
}

async function readSides({ agent, sides: list }: { agent: string; sides: { hash: string; since: number; until: number }[] }, signal?: AbortSignal) {
  return Promise.all(list.map(({ hash, since, until }) =>
    summarizeRuns({ agent, configHash: hash, since, until, groupBy: "model", limit: 1 }, signal)));
}

function verdict(rows: { side: Side; summary?: RunsSummary }[], name: (hash: string) => string) {
  const [before, after] = rows.map(r => r.summary && { ...r.summary.totals, days: r.side.days });
  if (!before || !after) return undefined;
  if (!before.runs) return `${name(rows[0].side.version.hash)} had no runs in the ${before.days === 1 ? "day" : `${before.days} days`} before.`;
  const f0 = before.failed / before.days, f1 = after.failed / after.days;
  const failures = Math.abs(f1 - f0) < 0.5
    ? `Failed runs stayed about the same, ${perDay(before.failed, before.days)} a day before and ${perDay(after.failed, after.days)} after`
    : `Failed runs went from ${perDay(before.failed, before.days)} to ${perDay(after.failed, after.days)} a day`;
  return failures + ".";
}

export function ChangeDrawer({ value }: { value: string }) {
  const target = parseChangeKey(value);
  const versions = useAgentVersions(target?.agent);
  const [now] = useState(() => Date.now());
  const list = versions.data?.versions.filter(v => v.agent === target?.agent) ?? [];
  const index = list.findIndex(v => v.hash === target?.hash);
  const next = list[index];
  const previous = index >= 0 ? list[index + 1] : undefined;
  const hashes = list.map(v => v.hash);
  const name = (hash: string) => `cfg ${shortHash(hash, hashes)}`;
  const spans = useMemo(() => next ? sides(next, previous, now) : [], [next, previous, now]);
  const stats = useRead(readSides, {
    agent: target?.agent ?? "", sides: spans.map(s => ({ hash: s.version.hash, ...s.window })),
  }, undefined, spans.length > 0);

  const agent = target?.agent ?? "This agent";
  const title = next ? `${agent}: ${previous ? `${name(previous.hash)} → ` : ""}${name(next.hash)}` : "What changed";
  if (!target || versions.error || (versions.data && !next)) {
    const text = !target ? "This link doesn't name a version." : versions.error && isAnalyticsUnavailable(versions.error)
      ? "Run analytics isn't answering right now, so versions can't be compared. Your agent and its sessions are unaffected."
      : versions.error ? "Versions couldn't load. Close this and try again."
        : `${agent} has no runs on this version.`;
    return (
      <ObsDrawer title={title}>
        <p className="text-muted-foreground text-sm/5">{text}</p>
        {target && <p className="mt-3 text-[13px]/5"><InlineLink to={`agents/${target.agent}`}>Open {target.agent}</InlineLink></p>}
      </ObsDrawer>
    );
  }
  if (!next) {
    return <ObsDrawer title="What changed"><Skeleton className="h-6 w-64" /><Skeleton className="mt-6 h-32 w-full" /></ObsDrawer>;
  }

  const rows = spans.map((side, i) => ({ side, summary: stats.data?.[i] }));
  const [first, last] = [spans[0], spans.at(-1)!];
  const prompt = previous
    ? `Use the camelRun MCP server to compare the ${agent} agent's runs on config ${previous.hash} (${first.dates}) with its runs on config ${next.hash} (${last.dates}). Tell me what changed in its failed runs and replies, and whether the new setup caused it.`
    : `Use the camelRun MCP server to look at the ${agent} agent's runs on config ${next.hash} (${last.dates}) and tell me how that setup is doing.`;
  const text = verdict(rows, name);
  return (
    <ObsDrawer
      title={title}
      status={<span className="text-muted-foreground text-[13px]/5">First run {formatDayLabel(next.firstAt, now)}, {formatClock(next.firstAt)} · {agent}</span>}
      meta={previous ? `${first.dates} against ${last.dates} · ${last.days === 1 ? "1 day" : `${last.days} days`} each` : `${last.dates} · the earliest version recorded`}
      actions={<CopyAsPrompt prompt={prompt} />}
    >
      <p className="text-muted-foreground text-[13px]/5 text-pretty">
        Earlier setups aren't stored, so this compares how each version ran.{" "}
        <InlineLink to={`agents/${agent}`}>See the current setup</InlineLink>
      </p>
      <section className="mt-8">
        <div className="mb-2 flex items-baseline justify-between gap-4">
          <h3 className="text-base/6 font-semibold">Runs before and after</h3>
          <span className="text-muted-foreground text-xs/4">A row lists that version's runs</span>
        </div>
        {stats.loading ? <Skeleton className="mb-3 h-5 w-4/5" /> : text && <p className="mb-3 text-sm/5 text-pretty">{text}</p>}
        {stats.error && <p className="text-muted-foreground mb-3 text-[13px]/5">These figures couldn't load. Close this and try again.</p>}
        <div className="bg-card border">
          <Table>
            <thead className="border-b">
              <tr className="text-muted-foreground text-xs/4 [&>th]:h-10 [&>th]:px-3 [&>th]:font-medium [&>th]:whitespace-nowrap">
                <th className="text-left">Version</th>
                <th className="text-left">Days</th>
                <th className="text-right">Runs a day</th>
                <th className="text-right">Failed a day</th>
                <th className="text-right">Typical reply</th>
                <th className="text-right">Spend a run</th>
              </tr>
            </thead>
            <TableBody>
              {rows.map(({ side, summary }) => {
                const totals = summary?.totals;
                const query = new URLSearchParams({
                  agent, configHash: side.version.hash, since: String(side.window.since), until: String(side.window.until),
                }).toString();
                return (
                  <TableRow key={side.version.hash} lines={2} className="cursor-pointer"
                    onClick={event => { if (!(event.target as Element).closest("button")) openDrawer("runs", query); }}>
                    <TableCell>
                      <InlineLink onClick={() => openDrawer("runs", query)}><span className="font-mono text-xs">{name(side.version.hash)}</span></InlineLink>
                      <TableMeta>{side.version === next ? "New setup" : "Before"}</TableMeta>
                    </TableCell>
                    <TableCell>{side.dates}<TableMeta>{side.days === 1 ? "1 day" : `${side.days} days`}</TableMeta></TableCell>
                    {!totals?.runs ? (
                      Array.from({ length: 4 }, (_, i) => <TableCell key={i} numeric>{stats.loading ? <Skeleton className="ml-auto h-4 w-10" /> : <EmptyCell label="Not available" />}</TableCell>)
                    ) : (
                      <>
                        <TableCell numeric>{perDay(totals.runs, side.days)}</TableCell>
                        <TableCell numeric>{perDay(totals.failed, side.days)}</TableCell>
                        <TableCell numeric>{reply(totals.durationMs.p50) ?? <EmptyCell />}</TableCell>
                        <TableCell numeric>{formatRunCost(totals.costUsd / totals.runs)}</TableCell>
                      </>
                    )}
                  </TableRow>
                );
              })}
            </TableBody>
          </Table>
        </div>
      </section>
    </ObsDrawer>
  );
}
