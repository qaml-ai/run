import { API, withQuery } from "./paths";
import { inclusive, request, useRead } from "./request";
import type { Admission, AdmissionEvent, AdmissionQuery, AdmissionSummary, AdmissionSummaryQuery, Poll } from "./types";
import type * as Wire from "./wire";

function filters(q: AdmissionQuery): Wire.AdmissionQuery {
  return {
    ...inclusive(q), agent: q.session, actor: q.actor, origin: q.origin, limit: q.limit,
    kind: Array.isArray(q.kind) ? q.kind.join(",") : q.kind,
  };
}

function mapScope({ filters: { agent, ...filters }, ...scope }: Wire.AdmissionScope) {
  return { ...scope, filters: { ...filters, ...(agent !== undefined && { session: agent }) } };
}

export async function listAdmissionEvents(q: AdmissionQuery, signal?: AbortSignal): Promise<Admission> {
  const params: Wire.AdmissionListQuery = { ...filters(q), cursor: q.cursor, errorCode: q.errorCode };
  const path = withQuery(API.admission, params);
  const { scope, events, ...page } = await request<Wire.Admission>(path, signal);
  return {
    ...page, scope: mapScope(scope),
    events: events.map(({ agentId, userId, entryKind, ...row }): AdmissionEvent => ({
      ...row, sessionId: agentId, personId: userId, entryKind: entryKind === "agent" ? "session" : entryKind,
    })),
  };
}
export const useAdmissionEvents = (query: AdmissionQuery, options?: Poll) => useRead(listAdmissionEvents, query, options);

export async function summarizeAdmission(q: AdmissionSummaryQuery, signal?: AbortSignal): Promise<AdmissionSummary> {
  const groupBy = q.groupBy === "session" ? "agent" : q.groupBy;
  const params: Wire.AdmissionSummaryQuery = { ...filters(q), groupBy };
  const { scope, window, ...summary } = await request<Wire.AdmissionSummary>(withQuery(API.admissionSummary, params), signal);
  return {
    ...summary, groupBy: q.groupBy, scope: { ...mapScope(scope), groupBy: q.groupBy },
    window: { since: window.since, until: window.until + 1 },
  };
}
export const useAdmissionSummary = (query: AdmissionSummaryQuery, options?: Poll) => useRead(summarizeAdmission, query, options);
