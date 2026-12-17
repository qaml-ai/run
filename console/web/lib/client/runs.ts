import { API, withQuery } from "./paths";
import { inclusive, request, useRead } from "./request";
import type { Poll, Run, RunFilters, RunGroup, Runs, RunsQuery, RunsSummary, SummaryEntry, SummaryQuery } from "./types";
import type { Entry, Group, ListRunsQuery, RunQuery, RunScope, Runs as WireRuns, Summary, SummaryQuery as WireSummaryQuery } from "./wire";

const groups: Record<RunGroup, Group> = {
  session: "agent", personId: "userId", model: "model", configHash: "configHash", errorCode: "errorCode", day: "day", actor: "actor",
};
function filters(q: RunFilters): RunQuery {
  return {
    ...inclusive(q), agent: q.session, definitionSlug: q.agent, userId: q.personId, actor: q.actor,
    status: Array.isArray(q.status) ? q.status.join(",") : q.status, limit: q.limit, tool: q.tool,
    goal: q.goal, goalHit: q.goalHit, model: q.model, configHash: q.configHash, errorCode: q.errorCode,
    errorLayer: q.errorLayer, errorCategory: q.errorCategory, userFirstSeenSince: q.personFirstSeenSince,
    userFirstSeenUntil: q.personFirstSeenUntil === undefined ? undefined : q.personFirstSeenUntil - 1,
  };
}

function mapScope<T extends number | null>({ filters, ...scope }: RunScope<T>) {
  const { agent, definitionSlug, userId, userFirstSeenSince, userFirstSeenUntil, ...rest } = filters;
  return {
    ...scope,
    filters: {
      ...rest,
      ...(agent !== undefined && { session: agent }),
      ...(definitionSlug !== undefined && { agent: definitionSlug }),
      ...(userId !== undefined && { personId: userId }),
      ...(userFirstSeenSince !== undefined && { personFirstSeenSince: userFirstSeenSince }),
      ...(userFirstSeenUntil !== undefined && { personFirstSeenUntil: userFirstSeenUntil + 1 }),
    },
  };
}

export async function listRuns(query: RunsQuery, signal?: AbortSignal): Promise<Runs> {
  const params: ListRunsQuery = { ...filters(query), cursor: query.cursor };
  const path = withQuery(API.runs, params);
  const { runs, scope, ...page } = await request<WireRuns>(path, signal);
  return {
    runs: runs.map(({ runId, agentId, agentKey, agentDeleted, definitionSlug, userId, ...rest }): Run => ({
      ...rest, id: runId, sessionId: agentId, sessionKey: agentKey, sessionDeleted: agentDeleted, agent: definitionSlug, personId: userId,
    })),
    ...page, scope: mapScope(scope),
  };
}
export const useRuns = (query: RunsQuery, options?: Poll) => useRead(listRuns, query, options);

function entry({ agentKey, agentDeleted, distinctUsers, conversion, ...row }: Entry): SummaryEntry {
  const base = { ...row, sessionKey: agentKey, sessionDeleted: agentDeleted, distinctPeople: distinctUsers };
  if (!conversion) return base;
  const { eligibleUsers, convertedUsers, userConversionRate, ...rates } = conversion;
  return { ...base, conversion: {
    ...rates, eligiblePeople: eligibleUsers, convertedPeople: convertedUsers, personConversionRate: userConversionRate,
  } };
}

export async function summarizeRuns(query: SummaryQuery, signal?: AbortSignal): Promise<RunsSummary> {
  const params: WireSummaryQuery = { ...filters(query), groupBy: groups[query.groupBy] };
  const path = withQuery(API.runsSummary, params);
  const { scope, groups: rows, counts, totals, ...summary } = await request<Summary>(path, signal);
  const { distinctUsers, ...rest } = counts;
  return {
    ...summary, groupBy: query.groupBy, scope: { ...mapScope(scope), groupBy: query.groupBy },
    counts: { ...rest, distinctPeople: distinctUsers },
    window: { since: summary.window.since, until: summary.window.until + 1 },
    scannedWindow: { since: summary.scannedWindow.since, until: summary.scannedWindow.until + 1 },
    totals: entry(totals), groups: rows.map(entry),
  };
}
export const useRunsSummary = (query: SummaryQuery, options?: Poll) => useRead(summarizeRuns, query, options);
