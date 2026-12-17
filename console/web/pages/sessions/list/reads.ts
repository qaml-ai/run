import { useRead } from "@/lib/client/request";
import { listRuns } from "@/lib/client/runs";
import { listSessions } from "@/lib/client/sessions";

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

/** A very large account's index holds only its most recently active sessions: search asks the server, by prefix. */
export function usePrefixSearch(prefix: string, enabled: boolean) {
  return useRead(listSessions, { prefix, limit: 200 }, {}, enabled && !!prefix);
}
