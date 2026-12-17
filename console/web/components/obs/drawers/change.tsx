import { useState } from "react";
import { Skeleton } from "@/components/ui/skeleton";
import { EmptyCell, Table, TableBody, TableCell, TableMeta, TableRow } from "@/components/ui/table";
import { localDay, shortHash, useAgentVersions } from "@/lib/client/agents";
import { isAnalyticsUnavailable } from "@/lib/client/request";
import type { Bounds, SummaryEntry } from "@/lib/client/types";
import { agentPath, describeChange, errorWords, parseChangeKey, useChangeDetail, versionSide, type ChangeDetail, type VersionSide } from "@/lib/config-changes";
import { openDrawer } from "@/lib/drawers";
import { formatClock, formatCount, formatDayLabel, formatDayRange, formatRunCost } from "@/lib/time-words";
import { CopyAsPrompt } from "../copy-as-prompt";
import { ObsDrawer } from "../drawer";
import { InlineLink } from "../inline-link";

const HOUR = 3_600_000;
const reply = (ms: number | null | undefined) => ms == null ? undefined : ms < 60_000 ? `${(ms / 1000).toFixed(1)}s` : `${(ms / 60_000).toFixed(1)} min`;
const perDay = (n: number, days: number) => {
  const value = n / days;
  return value < 10 ? value.toFixed(1).replace(/\.0$/, "") : formatCount(Math.round(value));
};
const plural = (n: number, one: string) => `${formatCount(Math.round(n))} ${Math.round(n) === 1 ? one : one + "s"}`;
const capital = (text: string) => text.charAt(0).toUpperCase() + text.slice(1);

/** "Dec 8–10", with the year when it isn't this year. */
function span({ since, until }: Bounds, now: number) {
  const first = localDay(new Date(since)), last = localDay(new Date(until - 1));
  const text = formatDayRange(first, last);
  const year = new Date(until - 1).getFullYear();
  return year !== new Date(now).getFullYear() && !/\d{4}/.test(text) ? `${text}, ${year}` : text;
}

type Row = { side: VersionSide; label: string; totals?: SummaryEntry; errors?: SummaryEntry[] };

/** Failed runs a day by error, the biggest move first: what broke, in words, without naming an issue. */
function Errors({ rows, detail }: { rows: Row[]; detail: ChangeDetail }) {
  const [before, after] = rows;
  if (!before?.errors || !after?.errors) return null;
  const count = (row: Row, key: string) => (row.errors!.find(g => g.key === key)?.runs ?? 0);
  const move = (key: string) => Math.abs(count(after, key) / after.side.days - count(before, key) / before.side.days);
  const keys = [...new Set([...before.errors, ...after.errors].map(g => g.key))].sort((x, y) => move(y) - move(x)).slice(0, 5);
  if (!keys.length) return null;
  const failed = ({ side }: Row, key: string) => new URLSearchParams({
    agent: side.version.agent, configHash: side.version.hash, status: "failed", errorCode: key,
    since: String(side.window.since), until: String(side.window.until),
  }).toString();
  return (
    <section className="mt-8">
      <h3 className="mb-2 text-base/6 font-semibold">Failed runs a day, by error</h3>
      <div className="bg-card border">
        <Table>
          <thead className="border-b">
            <tr className="text-muted-foreground text-xs/4 [&>th]:h-10 [&>th]:px-3 [&>th]:font-medium [&>th]:whitespace-nowrap">
              <th className="text-left">Error</th>
              <th className="text-right">{before.label}</th>
              <th className="text-right">{after.label}</th>
            </tr>
          </thead>
          <TableBody>
            {keys.map(key => {
              const tool = detail.driver?.code === key ? detail.driver.tool : undefined;
              return (
                <TableRow key={key} lines={2} className="hover:bg-transparent">
                  <TableCell>
                    {errorWords(key).label}
                    <TableMeta className="font-mono text-xs">{[key || undefined, tool && `mostly ${tool}`].filter(Boolean).join(" · ")}</TableMeta>
                  </TableCell>
                  {[before, after].map((row, i) => {
                    const n = count(row, key);
                    return (
                      <TableCell key={i} numeric>
                        {n ? <InlineLink onClick={() => openDrawer("runs", failed(row, key))}>{perDay(n, row.side.days)}</InlineLink>
                          : <span className="text-muted-foreground">0</span>}
                      </TableCell>
                    );
                  })}
                </TableRow>
              );
            })}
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
  const detail = useChangeDetail(target?.agent ?? "", next, previous);
  const hashes = list.map(v => v.hash);
  const name = (hash: string) => `cfg ${shortHash(hash, hashes)}`;

  const agent = target?.agent ?? "This agent";
  const title = next ? `${previous ? `${name(previous.hash)} → ` : ""}${name(next.hash)}` : "Compare runs";
  if (!target || versions.error || (versions.data && !next)) {
    const text = !target ? "This link doesn't name a version." : versions.error && isAnalyticsUnavailable(versions.error)
      ? "Run analytics isn't answering right now, so versions can't be compared. The agent and its sessions are unaffected."
      : versions.error ? "Versions couldn't load. Close this and try again."
        : `${agent} has no runs on this version.`;
    return (
      <ObsDrawer title={title}>
        <p className="text-muted-foreground text-sm/5">{text}</p>
        {target && <p className="mt-3 text-[13px]/5"><InlineLink to={agentPath(target.agent)}>Open {target.agent}</InlineLink></p>}
      </ObsDrawer>
    );
  }
  if (!next) {
    return <ObsDrawer title="Compare runs"><Skeleton className="h-6 w-64" /><Skeleton className="mt-6 h-32 w-full" /></ObsDrawer>;
  }

  const rows: Row[] = [
    ...(previous ? [{ side: versionSide(previous), label: "Before", totals: detail.data?.before?.totals, errors: detail.data?.before?.errors }] : []),
    { side: versionSide(next), label: previous ? "New setup" : "This version", totals: detail.data?.after.totals, errors: detail.data?.after.errors },
  ];
  const toNow = (side: VersionSide) => now - side.version.lastAt < HOUR;
  const words = describeChange(detail.data);
  const text = words && [capital(words.rate) + ".", words.driver, words.steady && capital(words.steady) + "."].filter(Boolean).join(" ");
  const [first, last] = [rows[0], rows.at(-1)!];
  const prompt = previous
    ? `Use the camelRun MCP server to compare the ${agent} agent's runs on config ${previous.hash} (${span(first.side.window, now)}) with its runs on config ${next.hash} (${span(last.side.window, now)}). Tell me what changed in its failed runs and replies, and whether the new setup caused it.`
    : `Use the camelRun MCP server to look at the ${agent} agent's runs on config ${next.hash} (${span(last.side.window, now)}) and tell me how that setup is doing.`;
  const runsOf = ({ side }: Row, failedOnly = false) => new URLSearchParams({
    agent, configHash: side.version.hash, ...(failedOnly && { status: "failed" }),
    since: String(side.window.since), until: String(side.window.until),
  }).toString();
  return (
    <ObsDrawer
      title={title}
      status={<span className="text-muted-foreground text-[13px]/5">{agent} · new setup first ran {formatDayLabel(next.firstAt, now)}, {formatClock(next.firstAt)}</span>}
      meta={previous ? "Each version over its last 7 days of runs, as in the Versions table." : "The earliest version recorded, over its last 7 days of runs."}
      actions={<CopyAsPrompt prompt={prompt} />}
    >
      <section>
        <h3 className="mb-2 text-base/6 font-semibold">{previous ? "Runs before and after" : "Runs"}</h3>
        {previous && (detail.loading ? <Skeleton className="mb-3 h-5 w-4/5" /> : text && <p className="mb-3 max-w-[75ch] text-sm/5 text-pretty">{text}</p>)}
        {detail.error && <p className="text-muted-foreground mb-3 text-[13px]/5">These figures couldn't load. Close this and try again.</p>}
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
              {rows.map(row => {
                const { side, totals } = row;
                const open = () => openDrawer("runs", runsOf(row));
                return (
                  <TableRow key={side.version.hash} lines={2} className="cursor-pointer"
                    onClick={event => { if (!(event.target as Element).closest("button")) open(); }}>
                    <TableCell>
                      <InlineLink onClick={open}><span className="font-mono text-xs">{name(side.version.hash)}</span></InlineLink>
                      <TableMeta>{row.label}</TableMeta>
                    </TableCell>
                    <TableCell>
                      {span(side.window, now)}
                      <TableMeta>{plural(side.days, "day")}{toNow(side) ? ", to now" : ""}</TableMeta>
                    </TableCell>
                    {detail.loading ? (
                      Array.from({ length: 4 }, (_, i) => <TableCell key={i} numeric><Skeleton className="ml-auto h-4 w-10" /></TableCell>)
                    ) : !totals?.runs ? (
                      <TableCell colSpan={4} className="text-muted-foreground text-right">
                        {totals ? "No run details were recorded for these days" : <EmptyCell label="Couldn't load" />}
                      </TableCell>
                    ) : (
                      <>
                        <TableCell numeric>{perDay(totals.runs, side.days)}</TableCell>
                        <TableCell numeric>
                          {totals.failed ? <InlineLink onClick={() => openDrawer("runs", runsOf(row, true))}>{perDay(totals.failed, side.days)}</InlineLink> : "0"}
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
      {previous && detail.data && <Errors rows={rows} detail={detail.data} />}
      <p className="text-muted-foreground mt-8 border-t pt-4 text-[13px]/[18px] text-pretty">
        camelRun keeps each version's runs but not its settings{previous ? ", so this shows how the versions ran rather than what changed in them" : ""}.
      </p>
    </ObsDrawer>
  );
}
