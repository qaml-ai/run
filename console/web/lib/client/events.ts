import { api } from "./api";
import { useRead } from "./request";
import type { EventsQuery, Poll } from "./types";

export const { listEvents } = api;
export const useEvents = (query: EventsQuery, options?: Poll) => useRead(listEvents, query, options);
