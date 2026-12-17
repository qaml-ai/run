import { api } from "./api";
import { useRead } from "./request";
import type { Poll, SlotHistoryQuery } from "./types";

export const { getSlotHistory } = api;
export const useSlotHistory = (query: SlotHistoryQuery, options?: Poll) => useRead(getSlotHistory, query, options);
