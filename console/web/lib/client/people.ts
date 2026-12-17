import { API, detail, withQuery } from "./paths";
import { inclusive, request, useRead } from "./request";
import type { People, PeopleQuery, Person, PersonDetail, Poll } from "./types";
import type { UserDetail, Users, UsersQuery } from "./wire";

export async function listPeople(q: PeopleQuery, signal?: AbortSignal): Promise<People> {
  const { since, until } = inclusive(q);
  const query: UsersQuery = {
    ...(q.seen === "first" ? { firstSeenSince: since, firstSeenUntil: until } : { lastSeenSince: since, lastSeenUntil: until }),
    goal: q.goal, goalHit: q.goalHit, cursor: q.cursor, limit: q.limit,
  };
  const { users, scope, ...page } = await request<Users>(withQuery(API.users, query), signal);
  const { firstSeenUntil, lastSeenUntil, ...filters } = scope.filters;
  return {
    ...page,
    scope: {
      ...scope, filters: {
        ...filters,
        ...(firstSeenUntil !== undefined && { firstSeenUntil: firstSeenUntil + 1 }),
        ...(lastSeenUntil !== undefined && { lastSeenUntil: lastSeenUntil + 1 }),
      },
    },
    people: users.map(({ userId, ...row }): Person => ({ ...row, id: userId })),
  };
}
export const usePeople = (query: PeopleQuery, options?: Poll) => useRead(listPeople, query, options);

export async function getPerson(id: string, signal?: AbortSignal): Promise<PersonDetail> {
  const { userId, ...row } = await request<UserDetail>(detail(API.users, id), signal);
  return { ...row, id: userId };
}
export const usePerson = (id: string, options?: Poll) => useRead(getPerson, id, options);
