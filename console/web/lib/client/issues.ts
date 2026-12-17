import { API, withQuery } from "./paths";
import { request, useRead } from "./request";
import type { Bounds, Issue, Issues, IssuesQuery, Poll } from "./types";
import type * as Wire from "./wire";

export async function listIssues(q: IssuesQuery, signal?: AbortSignal): Promise<Issues> {
  const params: Wire.IssuesQuery = {
    since: q.since, until: q.until, layer: q.layer, category: q.category, tool: q.tool, model: q.model,
    agentId: q.session, actor: q.actor, userId: q.personId, limit: q.limit, offset: q.offset,
    recovered: typeof q.recovered === "boolean" ? (q.recovered ? "true" : "false") : q.recovered,
  };
  const { scope, issues, ...page } = await request<Wire.Issues>(withQuery(API.issues, params), signal);
  const { agentId, userId, recovered, ...filters } = scope.filters;
  return {
    ...page,
    scope: {
      ...scope, groupBy: ["key", "layer", "category", "tool"],
      filters: {
        ...filters,
        ...(agentId !== undefined && { session: agentId }),
        ...(userId !== undefined && { personId: userId }),
        ...(recovered !== undefined && { recovered: recovered === "all" ? "all" : recovered === "true" }),
      },
    },
    issues: issues.map(({ issueKey, affectedUsers, exampleRuns, ...row }): Issue => ({
      ...row, key: issueKey, affectedPeople: affectedUsers,
      exampleRuns: exampleRuns.map(({ agentId, callId, ...example }) => ({ ...example, sessionId: agentId, stepId: callId })),
    })),
  };
}
export const useIssues = (query: IssuesQuery, options?: Poll) => useRead(listIssues, query, options);

// PR 3 (Issues) defines which groups count as open issues and supplies the tab count.
export function useIssueCount(_window: Bounds, _agent?: string, _options?: Poll): {
  data: number | undefined; loading?: boolean; error?: Error;
} {
  return { data: undefined };
}
