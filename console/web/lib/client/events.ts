import { API, withQuery } from "./paths";
import { inclusive, request, useRead } from "./request";
import type { CustomerEvent, Events, EventsQuery, Poll } from "./types";
import type * as Wire from "./wire";

export async function listEvents(q: EventsQuery, signal?: AbortSignal): Promise<Events> {
  const query: Wire.EventsQuery = {
    ...inclusive(q), name: q.name, actor: q.actor, agent: q.session, userId: q.personId, runId: q.runId, cursor: q.cursor, limit: q.limit,
  };
  const { scope, events, ...page } = await request<Wire.Events>(withQuery(API.events, query), signal);
  const { agent, userId, ...filters } = scope.filters;
  return {
    ...page,
    scope: {
      ...scope, filters: {
        ...filters,
        ...(agent !== undefined && { session: agent }),
        ...(userId !== undefined && { personId: userId }),
      },
    },
    events: events.map(({ agent, userId, ...row }): CustomerEvent => ({ ...row, session: agent, personId: userId })),
  };
}
export const useEvents = (query: EventsQuery, options?: Poll) => useRead(listEvents, query, options);
