import { apiError } from "../lib/error-codes.ts";
import { groupKey, ISSUES_MAX_OFFSET, queryIssues } from "../observability/issues.ts";
import { callTenantRpcOrPending, getTenantStub } from "../tenant-rpc.ts";
import type { AuthContext, Env } from "../types.ts";
import type { Change } from "../tenant/issues.ts";
import { isAgentId } from "./model.ts";

export async function issues(env: Env, auth: AuthContext, url: string, id?: string, body?: object) {
  const tenant = getTenantStub(env, auth.tenantId);
  let change: Change | undefined;
  if (body !== undefined) {
    const state = "state" in body && body.state;
    if (Object.keys(body).length !== 1 || (state !== "open" && state !== "ignored" && state !== "resolved")) {
      throw apiError("invalid_request", "Set state to open, ignored or resolved");
    }
    const actor = auth.accountId ?? auth.keyId;
    if (!actor) throw apiError("forbidden", "A user or API key is required");
    change = { state, actor };
  }
  const { agent, state, session, personId, cursor, ...raw } = Object.fromEntries(new URL(url).searchParams);
  if (cursor !== undefined) {
    if (raw.offset !== undefined) throw apiError("invalid_request", "Use cursor or offset, not both");
    raw.offset = cursor;
  }
  if (agent !== undefined && !agent.trim() || state !== undefined && !["open", "resolved", "ignored", "regressed"].includes(state)
    || "agentId" in raw || "userId" in raw) throw apiError("invalid_request", "Invalid issue filter");
  const missing = () => apiError("not_found", "Issue not found");
  const group = id && await callTenantRpcOrPending("issueGroup", () => tenant.issueGroup(id));
  if (id && !group) throw missing();
  const exact = !id && agent && isAgentId(agent);
  const sessions = exact ? await callTenantRpcOrPending("issueSessions", () => tenant.issueSessions(agent)) : undefined;
  const states: Awaited<ReturnType<typeof tenant.observeIssues>> = [];
  const report = await queryIssues(env, auth.tenantId, id ? { since: 0 } : {
    ...raw, agentId: session, userId: personId,
  }, {
    publicOrigin: url, oauth: auth.kind === "oauth",
    v3: {
      group, sessions, slug: id || exact ? undefined : agent, state: id ? undefined : state,
      async select(rows) {
        const observations = rows.map(row => ({
          group: groupKey(row), first: Date.parse(String(row.earliest)), latest: Date.parse(String(row.latest)),
        }));
        const current = await callTenantRpcOrPending("observeIssues", () => tenant.observeIssues(observations, !!id, change));
        return current.map(item => {
          if (!id && state && item.state !== state) return false;
          states.push(item);
          return true;
        });
      },
    },
  });
  const items = report.issues.map(({ issueKey, affectedUsers, exampleRuns, ...item }, i) => ({
    ...item, key: issueKey, affectedPeople: affectedUsers, ...states[i + (state && !id ? report.offset : 0)],
    exampleRuns: exampleRuns.map(({ agentId, callId, ...run }) => ({
      ...run, sessionId: agentId, ...(callId && { stepId: callId }),
    })),
  }));
  const scope = { ...report.scope, groupBy: ["key", "layer", "category", "tool"] };
  if (id) {
    if (!items.length) throw missing();
    if (change) return items[0]!;
    return { ...items[0], scope: { ...scope, filters: { id } }, coverage: report.coverage };
  }
  const { agentId, userId, recovered, ...filters } = report.scope.filters;
  const next = report.offset + items.length;
  const nextCursor = report.truncated && next <= ISSUES_MAX_OFFSET ? String(next) : null;
  return { ...report, issues: items, nextCursor, scope: { ...scope,
    filters: { ...filters, session: agentId, personId: userId, recovered: recovered ? recovered === "true" : "all", agent, state } } };
}
