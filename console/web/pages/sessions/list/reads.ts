import { useMemo } from "react";
import { HEAD_LIMIT, WALK_LIMIT, WALK_REFRESH_MS } from "@/lib/agent-index";
import { useRead } from "@/lib/client/request";
import { listRuns } from "@/lib/client/runs";
import { listSessions } from "@/lib/client/sessions";
import type { Session, SessionQuery } from "@/lib/client/types";

/** Pages of 200 runs read for a window; past them the count is a floor ("At least 69 sessions ran on Dec 12"). */
const PAGES = 10;

type WindowQuery = { since: number; until: number; agent?: string };

/** The sessions that ran in a window, from the runs index, newest runs first. */
async function readWindow({ since, until, agent }: WindowQuery, signal?: AbortSignal) {
  const ids = new Set<string>();
  let cursor: string | undefined;
  for (let page = 0; page < PAGES; page++) {
    const result = await listRuns({ since, until, limit: 200, cursor, ...(agent && { agent }) }, signal);
    for (const run of result.runs) ids.add(run.sessionId);
    if (!result.nextCursor) return { ids, cut: !!(result.truncated || result.cut) };
    cursor = result.nextCursor;
  }
  return { ids, cut: true };
}

export function useWindowSessions(query: WindowQuery | undefined) {
  return useRead(readWindow, query ?? { since: 0, until: 0 }, {}, !!query);
}

async function readOlder({ query, max }: { query: SessionQuery; max: number }, signal?: AbortSignal) {
  const rows: Session[] = [];
  let cursor = query.cursor;
  while (cursor && rows.length < max) {
    signal?.throwIfAborted();
    const page = await listSessions({ ...query, cursor }, signal);
    rows.push(...page.sessions);
    if (!page.sessions.length || page.nextCursor === cursor) break;
    cursor = page.nextCursor;
  }
  return rows;
}

type SessionFilters = Pick<SessionQuery, "agent" | "channel" | "prefix">;

/** An agent or channel's most recent sessions may be missing from the account index. */
export function useFilteredSessions({ agent, channel, prefix }: SessionFilters, shown: number, enabled: boolean) {
  const query = { agent, channel: channel || undefined, prefix: prefix || undefined, limit: HEAD_LIMIT };
  const scoped = !!(agent || channel);
  const head = useRead(listSessions, query, { pollMs: scoped && !prefix ? 10_000 : undefined }, enabled);
  const cursor = head.data?.nextCursor;
  // As in the shared index, poll recent activity often and older pages only occasionally.
  const max = Math.max(WALK_LIMIT, Math.ceil((shown + 1) / HEAD_LIMIT) * HEAD_LIMIT) - HEAD_LIMIT;
  const older = useRead(readOlder, { query: { ...query, cursor }, max }, { pollMs: WALK_REFRESH_MS }, scoped && !!cursor);
  const data = useMemo(() => {
    if (!head.data || older.loading) return;
    const rows = new Map(head.data.sessions.map(session => [session.id, session]));
    for (const session of older.data ?? []) if (!rows.has(session.id)) rows.set(session.id, session);
    return [...rows.values()];
  }, [head.data, older.data, older.loading]);
  return { data, error: head.error ?? older.error };
}
