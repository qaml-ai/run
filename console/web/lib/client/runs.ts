import { api } from "./api";
import { useRead } from "./request";
import type { Poll, RunsQuery, SummaryQuery } from "./types";

export const { listRuns, summarizeRuns } = api;
export const useRuns = (query: RunsQuery, options?: Poll) => useRead(listRuns, query, options);
export const useRunsSummary = (query: SummaryQuery, options?: Poll) => useRead(summarizeRuns, query, options);
