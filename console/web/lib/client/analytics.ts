import { api } from "./api";
import { useRead } from "./request";
import type { Poll, StepsQuery } from "./types";

export { inQueries } from "./in-queries";
export { columns } from "./api";
export { isAnalyticsUnavailable } from "./request";
export const { sql, literal, timeFilter, listSteps } = api;
function readSql<Row>({ query, limit }: { query: string; limit: number }, signal?: AbortSignal) {
  return sql<Row>(query, limit, signal);
}
export function useSql<Row>(query: string, limit: number, options?: Poll) {
  return useRead(readSql<Row>, { query, limit }, options);
}

export const useSteps = (query: StepsQuery, options?: Poll) => useRead(listSteps, query, options);
