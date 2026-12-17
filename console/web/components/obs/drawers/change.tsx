import { useMemo, useState } from "react";
import { Skeleton } from "@/components/ui/skeleton";
import { EmptyCell, Table, TableBody, TableCell, TableMeta, TableRow } from "@/components/ui/table";
import { localDay, shortHash, useAgentVersions, versionWindow, type AgentVersion } from "@/lib/client/agents";
import { isAnalyticsUnavailable, useRead } from "@/lib/client/request";
import { summarizeRuns } from "@/lib/client/runs";
import type { Bounds, RunsSummary } from "@/lib/client/types";
import { compareRates, parseChangeKey } from "@/lib/config-changes";
import { openDrawer } from "@/lib/drawers";
import { formatClock, formatCount, formatDayLabel, formatDayRange, formatPercent, formatRunCost } from "@/lib/time-words";
import { CopyAsPrompt } from "../copy-as-prompt";
import { ObsDrawer } from "../drawer";
import { InlineLink } from "../inline-link";

const DAY = 86_400_000;
const midnight = (at: number, offset = 0) => {
  const d = new Date(at);
  return +new Date(d.getFullYear(), d.getMonth(), d.getDate() + offset);
};
const reply = (ms: number | null | undefined) => ms == null ? undefined : ms < 60_000 ? `${(ms / 1000).toFixed(1)}s` : `${(ms / 60_000).toFixed(1)} min`;
const perDay = (n: number, days: number) => {
  const value = n / days;
  return value < 10 ? value.toFixed(1).replace(/\.0$/, "") : formatCount(Math.round(value));
};
const plural = (n: number, one: string) => `${formatCount(n)} ${n === 1 ? one : one + "s"}`;

/** "Dec 8–10", with the year when it isn't this year. */
function span({ since, until }: Bounds, now: number) {
  const first = localDay(new Date(since)), last = localDay(new Date(until - 1));
  const text = formatDayRange(first, last);
  const year = new Date(until - 1).getFullYear();
  return year !== new Date(now).getFullYear() && !/\d{4}/.test(text) ? `${text}, ${year}` : text;
}

type Side = { version: AgentVersion; window: Bounds; days: number; label: string; partial: boolean };

/**
 * Equal spans either side of the day the new setup first ran, up to 7 days. The new side runs to now, so today's runs
 * count; its per-day figures divide by the time that has passed. A setup that first ran today is compared with the
 * same hours yesterday.
 */
function sides(next: AgentVersion, previous: AgentVersion | undefined, now: number): Side[] {
  if (!previous) {
    const { since, until, days } = versionWindow(next);
    return [{ version: next, window: { since, until }, days, label: "This version", partial: false }];
  }
  const day = midnight(next.firstAt);
  if (day >= midnight(now)) {
    const elapsed = now - day;
    return [
      { version: previous, window: { since: day - DAY, until: day - DAY + elapsed }, days: 1, label: "Before", partial: true },
      { version: next, window: { since: day, until: now }, days: 1, label: "New setup", partial: true },
    ];
  }
  let days = 1;
  while (days < 7 && midnight(day, days) <= Math.min(now, next.lastAt)) days++;
  const until = Math.min(midnight(day, days), now);
  return [
    { version: previous, window: { since: midnight(day, -days), until: day }, days, label: "Before", partial: false },
    { version: next, window: { since: day, until }, days: until === now ? (now - day) / DAY : days, label: "New setup", partial: until === now },
  ];
}

type Read = { totals: RunsSummary; errors: RunsSummary };
async function readSides({ agent, sides: list }: { agent: string; sides: { hash: string; since: number; until: number }[] }, signal?: AbortSignal) {
  return Promise.all(list.map(async ({ hash, since, until }): Promise<Read> => {
    const query = { agent, configHash: hash, since, until };
    const [totals, errors] = await Promise.all([
      summarizeRuns({ ...query, groupBy: "model", limit: 1 }, signal),
      summarizeRuns({ ...query, status: "failed", groupBy: "errorCode", limit: 8 }, signal),
    ]);
    return { totals, errors };
  }));
}

function verdict(rows: { side: Side; read?: Read }[], name: (hash: string) => string) {
  const [before, after] = rows.map(r => r.read?.totals.totals);
  if (!before || !after) return undefined;
  const [b, a] = rows.map(r => r.side);
  if (!before.runs) return `${name(b.version.hash)} had no runs in the ${b.days === 1 ? "day" : `${b.days} days`} before.`;
  if (!after.runs) return `${name(a.version.hash)} has no runs to compare yet.`;
  const counts = b.partial
    ? `${formatCount(before.failed)} → ${formatCount(after.failed)} failed runs`
    : `${perDay(before.failed, b.days)} → ${perDay(after.failed, a.days)} failed runs a day`;
  const r0 = formatPercent(before.failureRate, 1), r1 = formatPercent(after.failureRate, 1);
  const moved = compareRates(before, after);
  if (moved === undefined) return `Too few runs to compare yet: ${formatCount(before.runs)} before and ${formatCount(after.runs)} after.`;
  if (moved === "same") return `The failure rate held steady: ${r0} before, ${r1} after (${counts}).`;
  return `The failure rate went ${moved} from ${r0} to ${r1} (${counts}).`;
}

/** Failed runs by error code on each side, the biggest change first: what broke, without naming an issue. */
function Errors({ rows }: { rows: { side: Side; read?: Read }[] }) {
  const [before, after] = rows;
  if (!before?.read || !after?.read) return null;
  const count = (read: Read, key: string) => read.errors.groups.find(g => g.key === key)?.runs ?? 0;
  const keys = [...new Set([...before.read.errors.groups, ...after.read.errors.groups].map(g => g.key))];
  const list = keys
    .map(key => ({ key, before: count(before.read!, key), after: count(after.read!, key) }))
    .sort((x, y) => (y.after - y.before) - (x.after - x.before) || y.after - x.after)
    .slice(0, 5);
  if (!list.length) return null;
  const failed = (side: Side, key: string) => new URLSearchParams({
    agent: side.version.agent, configHash: side.version.hash, status: "failed", errorCode: key,
    since: String(side.window.since), until: String(side.window.until),
  }).toString();
  return (
    <section className="mt-8">
      <h3 className="mb-2 text-base/6 font-semibold">Failed runs by error</h3>
      <div className="bg-card border">
        <Table>
          <thead className="border-b">
            <tr className="text-muted-foreground text-xs/4 [&>th]:h-10 [&>th]:px-3 [&>th]:font-medium [&>th]:whitespace-nowrap">
              <th className="text-left">Error</th>
              <th className="text-right">{before.side.label}</th>
              <th className="text-right">{after.side.label}</th>
            </tr>
          </thead>
          <TableBody>
            {list.map(row => (
              <TableRow key={row.key} className="hover:bg-transparent">
                <TableCell className="font-mono text-xs">{row.key || "no code"}</TableCell>
                {([[before.side, row.before], [after.side, row.after]] as const).map(([side, n], i) => (
                  <TableCell key={i} numeric>
                    {n ? <InlineLink onClick={() => openDrawer("runs", failed(side, row.key))}>{formatCount(n)}</InlineLink>
                      : <span className="text-muted-foreground">0</span>}
                  </TableCell>
                ))}
              </TableRow>
            ))}
          </TableBody>
        </Table>
      </div>
    </section>
  );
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
  const title = next ? `${agent}: ${previous ? `${name(previous.hash)} → ` : ""}${name(next.hash)}` : "Compare runs";
  if (!target || versions.error || (versions.data && !next)) {
    const text = !target ? "This link doesn't name a version." : versions.error && isAnalyticsUnavailable(versions.error)
      ? "Run analytics isn't answering right now, so versions can't be compared. The agent and its sessions are unaffected."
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
    return <ObsDrawer title="Compare runs"><Skeleton className="h-6 w-64" /><Skeleton className="mt-6 h-32 w-full" /></ObsDrawer>;
  }

  const rows = spans.map((side, i) => ({ side, read: stats.data?.[i] }));
  const [first, last] = [spans[0], spans.at(-1)!];
  const today = first.partial;
  const compared = today ? `Today so far against the same hours yesterday`
    : last.partial ? `${span(first.window, now)} against ${formatDayLabel(last.window.since, now)} to now`
      : `${span(first.window, now)} against ${span(last.window, now)} · ${plural(last.days, "day")} each`;
  const prompt = previous
    ? `Use the camelRun MCP server to compare the ${agent} agent's runs on config ${previous.hash} (${span(first.window, now)}) with its runs on config ${next.hash} (${span(last.window, now)}). Tell me what changed in its failed runs and replies, and whether the new setup caused it.`
    : `Use the camelRun MCP server to look at the ${agent} agent's runs on config ${next.hash} (${span(last.window, now)}) and tell me how that setup is doing.`;
  const text = previous ? verdict(rows, name) : undefined;
  const runsOf = (side: Side, failedOnly = false) => new URLSearchParams({
    agent, configHash: side.version.hash, ...(failedOnly && { status: "failed" }),
    since: String(side.window.since), until: String(side.window.until),
  }).toString();
  return (
    <ObsDrawer
      title={title}
      status={<span className="text-muted-foreground text-[13px]/5">First ran {formatDayLabel(next.firstAt, now)}, {formatClock(next.firstAt)} · {agent}</span>}
      meta={previous ? compared : `${span(last.window, now)} · the earliest version recorded`}
      actions={<CopyAsPrompt prompt={prompt} />}
    >
      <section>
        <div className="mb-2 flex items-baseline justify-between gap-4">
          <h3 className="text-base/6 font-semibold">{previous ? "Runs before and after" : "Runs"}</h3>
          <span className="text-muted-foreground text-xs/4">A row lists that version's runs</span>
        </div>
        {previous && (stats.loading ? <Skeleton className="mb-3 h-5 w-4/5" /> : text && <p className="mb-3 text-sm/5 text-pretty">{text}</p>)}
        {stats.error && <p className="text-muted-foreground mb-3 text-[13px]/5">These figures couldn't load. Close this and try again.</p>}
        <div className="bg-card border">
          <Table>
            <thead className="border-b">
              <tr className="text-muted-foreground text-xs/4 [&>th]:h-10 [&>th]:px-3 [&>th]:font-medium [&>th]:whitespace-nowrap">
                <th className="text-left">Version</th>
                <th className="text-left">Days</th>
                <th className="text-right">{today ? "Runs" : "Runs a day"}</th>
                <th className="text-right">{today ? "Failed" : "Failed a day"}</th>
                <th className="text-right">Typical reply</th>
                <th className="text-right">Spend a run</th>
              </tr>
            </thead>
            <TableBody>
              {rows.map(({ side, read }) => {
                const totals = read?.totals.totals;
                const open = () => openDrawer("runs", runsOf(side));
                return (
                  <TableRow key={side.version.hash} lines={2} className="cursor-pointer"
                    onClick={event => { if (!(event.target as Element).closest("button")) open(); }}>
                    <TableCell>
                      <InlineLink onClick={open}><span className="font-mono text-xs">{name(side.version.hash)}</span></InlineLink>
                      <TableMeta>{side.label}</TableMeta>
                    </TableCell>
                    <TableCell>{span(side.window, now)}<TableMeta>{side.partial ? "to now" : plural(side.days, "day")}</TableMeta></TableCell>
                    {stats.loading ? (
                      Array.from({ length: 4 }, (_, i) => <TableCell key={i} numeric><Skeleton className="ml-auto h-4 w-10" /></TableCell>)
                    ) : !totals?.runs ? (
                      <TableCell colSpan={4} className="text-muted-foreground text-right">{totals ? "No run details for these days" : <EmptyCell label="Couldn't load" />}</TableCell>
                    ) : (
                      <>
                        <TableCell numeric>{today ? formatCount(totals.runs) : perDay(totals.runs, side.days)}</TableCell>
                        <TableCell numeric>
                          {totals.failed
                            ? <InlineLink onClick={() => openDrawer("runs", runsOf(side, true))}>{today ? formatCount(totals.failed) : perDay(totals.failed, side.days)}</InlineLink>
                            : "0"}
                        </TableCell>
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
      {previous && <Errors rows={rows} />}
      <p className="text-muted-foreground mt-8 border-t pt-4 text-[13px]/[18px] text-pretty">
        camelRun keeps each version's runs but not its settings, so this compares how the versions ran rather than what
        changed in them.
      </p>
    </ObsDrawer>
  );
}
