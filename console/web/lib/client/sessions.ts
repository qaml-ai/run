import { HEAD_LIMIT, useAgentIndex, type AgentIndexState } from "../agent-index";
import { mapRoster } from "./agents";
import { API, detail, withQuery } from "./paths";
import { request, useRead } from "./request";
import type { Poll, SessionDetail, SessionQuery, Sessions } from "./types";
import type { AgentPage, AgentQuery, AgentView } from "./wire";

type SessionList = Pick<AgentIndexState, "counts" | "failures24h" | "total"> & {
  agents: NonNullable<AgentIndexState["agents"]>; nextCursor?: string;
};
function sessions({ agents, counts, failures24h, total, nextCursor }: SessionList, complete: boolean): Sessions {
  return {
    sessions: agents.map(({ definition, ...row }) => ({ ...row, agent: definition })),
    total: total ?? counts?.total ?? (complete ? agents.length : undefined), nextCursor, complete, counts,
    failures24h: failures24h && { runs: failures24h.runs, sessions: failures24h.agents },
  };
}

export async function listSessions(query: SessionQuery = {}, signal?: AbortSignal) {
  const { agent: definitionId, prefix, order = "recent", limit = HEAD_LIMIT, cursor } = query;
  const params: AgentQuery = { limit, order, prefix, definitionId, cursor };
  const page = await request<AgentPage>(withQuery(API.agents, params), signal);
  return sessions(page, !page.nextCursor && !cursor);
}

// The default list shares the shell's head, walks, and polling. Explicit queries read one server page.
export function useSessions(query?: SessionQuery, options?: Poll) {
  const index = useAgentIndex({ ...options, enabled: !query });
  const page = useRead(listSessions, query, options, !!query);
  if (query) return page;
  const data = index.agents && sessions({ ...index, agents: index.agents }, index.complete);
  return { data, loading: !data && !index.error, error: index.error, reload: index.reload };
}

export async function getSession(id: string, signal?: AbortSignal): Promise<SessionDetail> {
  const { definition, delegateRoster, lastRun, ...row } = await request<AgentView>(detail(API.agents, id), signal);
  const session = { ...row, agent: definition ?? null, ...(delegateRoster && { delegateRoster: mapRoster(delegateRoster) }) };
  if (!lastRun) return { ...session, lastRun: null };
  const { agentId, ...run } = lastRun;
  return { ...session, lastRun: { ...run, sessionId: agentId } };
}
export const useSession = (id: string, options?: Poll) => useRead(getSession, id, options);
