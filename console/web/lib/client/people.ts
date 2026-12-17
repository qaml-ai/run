import { api } from "./api";
import { useRead } from "./request";
import type { PeopleQuery, Poll } from "./types";

export const { listPeople, getPerson } = api;
export const usePeople = (query: PeopleQuery, options?: Poll) => useRead(listPeople, query, options);
export const usePerson = (id: string, options?: Poll) => useRead(getPerson, id, options);
