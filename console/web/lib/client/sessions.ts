import { api } from "./api";
import { useRead } from "./request";
import type { Poll, SessionQuery } from "./types";

export const { listSessions, getSession } = api;
// The default list shares the shell's polling. Explicit queries read one page.
export function useSessions(query?: SessionQuery, options?: Poll) {
  const index = api.useSessionIndex({ ...options, enabled: !query });
  const page = useRead(listSessions, query, options, !!query);
  return query ? page : index;
}

export const useSession = (id: string, options?: Poll) => useRead(getSession, id, options);
