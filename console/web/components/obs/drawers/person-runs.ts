import { useEffect, useState } from "react";
import { useRead } from "@/lib/client/request";
import { listRuns, summarizeRuns } from "@/lib/client/runs";
import type { Bounds, Run, Runs } from "@/lib/client/types";
import { columns } from "@/lib/client/analytics";
import { endedRows, endedWhere } from "@/pages/home/ended";
import { readRows, runStatus } from "@/pages/home/usage/queries";
import { fromRun, isHandedOff } from "./run-list";

type Filter = Bounds & { personId: string; agent?: string };
const limit = 200;

function checkPage(page: Runs, cursor?: string) {
  if (page.nextCursor ? page.nextCursor === cursor : page.truncated || page.cut || page.coverage?.truncated) {
    throw new Error("Incomplete run list");
  }
  return page;
}

async function readPage(query: Filter & { cursor?: string }, signal?: AbortSignal) {
  return checkPage(await listRuns({ ...query, limit }, signal), query.cursor);
}

/** Handed-off runs across the whole filter. Counted only when the API echoes the filter back, so an API that ignores it
 *  never passes every run off as handed off. */
async function readHandoffs(filter: Filter, signal?: AbortSignal) {
  const summary = await summarizeRuns({ ...filter, handedOff: true, groupBy: "session", limit: 1 }, signal);
  return summary.scope.filters.handedOff === true && !summary.truncated && !summary.cut ? summary.totals.runs : undefined;
}

async function readActivity(filter: Filter, signal?: AbortSignal) {
  const [summary, handoffs, first] = await Promise.all([
    summarizeRuns({ ...filter, groupBy: "session", limit }, signal),
    // Without a handoff count the drawer shows the runs that failed along the way instead.
    readHandoffs(filter, signal).catch(() => undefined),
    readPage(filter, signal),
  ]);
  // The group limit can cut the session breakdown without cutting the totals.
  // A truncated index scan, however, misses runs even in the totals.
  const { totals, counts, truncated } = summary;
  const runs = [...first.runs];
  let cursor = first.nextCursor;
  // toolErrors counts calls, including retries and calls on failed runs. Only
  // read further for totals if the scan stopped or errors remain unaccounted for.
  let remaining = totals.toolErrors;
  for (const run of runs) remaining -= run.toolErrorCount;
  while (cursor && (truncated || remaining > 0)) {
    signal?.throwIfAborted();
    const page = await readPage({ ...filter, cursor }, signal);
    for (const run of page.runs) remaining -= run.toolErrorCount;
    runs.push(...page.runs);
    cursor = page.nextCursor;
  }
  const groups = new Map(summary.groups.map(group => [group.key, group]));
  return {
    runs, nextCursor: cursor, groups: truncated ? undefined : groups,
    spend: truncated ? runs.reduce((sum, run) => sum + run.costUsd, 0) : totals.costUsd,
    count: truncated ? runs.length : totals.runs,
    sessions: truncated ? new Set(runs.map(run => run.sessionId)).size : counts.groupsTotal,
    failed: truncated ? runs.filter(run => run.status === "failed").length : totals.failed,
    toolFailed: runs.filter(run => run.status !== "failed" && run.failedTools.length > 0).length,
    // Only when every run read says whether a handoff ended it. Every run was read when the scan stopped.
    handedOff: !runs.every(run => run.status !== "completed" || run.handedOff !== undefined) ? undefined
      : truncated ? runs.filter(isHandedOff).length : handoffs,
  };
}

async function endedActivity({ filter, shown }: { filter: Filter; shown: number }, signal?: AbortSignal) {
  type Group = { id: string; runs: number; spend: number; failed: number; tool_failed: number; handed: number; known: number };
  const handoff = columns.agent === "agent" ? "r.handoff" : "NULL";
  const [rows, list] = await Promise.all([
    readRows<Group>(`SELECT r.${columns.sessionId} AS id, COUNT(*) AS runs, SUM(r.cost_usd) AS spend,
      COUNT(CASE WHEN ${runStatus} = 'failed' THEN 1 END) AS failed,
      COUNT(CASE WHEN ${runStatus} <> 'failed' AND r.run_id IN
        (SELECT run_id FROM calls WHERE call_kind = 'tool' AND ok = FALSE) THEN 1 END) AS tool_failed,
      COUNT(CASE WHEN ${handoff} = TRUE THEN 1 END) AS handed, COUNT(${handoff}) AS known
      FROM runs r WHERE ${endedWhere(filter)} GROUP BY 1 ORDER BY 1`, signal),
    endedRows(filter, shown, signal),
  ]);
  const sum = (key: Exclude<keyof Group, "id">) => rows.reduce((n, g) => n + Number(g[key]), 0);
  const count = sum("runs");
  const groups = new Map(rows.map(g => [g.id, { runs: g.runs, costUsd: g.spend }]));
  return {
    list, groups, count, spend: sum("spend"), sessions: groups.size, failed: sum("failed"), toolFailed: sum("tool_failed"),
    handedOff: sum("known") === count ? sum("handed") : undefined,
  };
}

export function usePersonRuns(filter: Filter, shown: number, ended: boolean) {
  const take = Math.ceil(shown / limit) * limit;
  const activity = useRead(endedActivity, { filter, shown: take }, {}, !!filter.personId && ended);
  const first = useRead(readActivity, filter, {}, !!filter.personId && !ended);
  const [pages, setPages] = useState<{ first: typeof first.data; runs: Run[]; nextCursor: string | null }>();
  const current = pages && pages.first === first.data ? pages : first.data;
  const cursor = current && current.runs.length < shown ? current.nextCursor : null;
  const next = useRead(readPage, { ...filter, cursor: cursor ?? undefined }, {}, !!cursor);
  useEffect(() => {
    const page = next.data;
    if (!page || !current) return;
    setPages({ first: first.data, runs: [...current.runs, ...page.runs], nextCursor: page.nextCursor });
  }, [first.data, current, next.data]);
  if (ended) return {
    summary: activity.data, list: activity.data?.list, hasMore: (activity.data?.count ?? 0) > take,
    paging: activity.loading, error: activity.error, reload: activity.reload,
  };
  return {
    summary: first.data, list: current?.runs.map(fromRun), hasMore: !!current?.nextCursor, paging: !!cursor,
    error: first.error ?? next.error, reload: next.error ? next.reload : first.reload,
  };
}
