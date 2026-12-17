import { api } from "./api";
import { useRead } from "./request";
import type { Bounds, IssuesQuery, Poll } from "./types";

export const { listIssues } = api;
export const useIssues = (query: IssuesQuery, options?: Poll) => useRead(listIssues, query, options);

// PR 3 (Issues) defines which groups count as open issues and supplies the tab count.
export function useIssueCount(_window: Bounds, _agent?: string, _options?: Poll): {
  data: number | undefined; loading?: boolean; error?: Error;
} {
  return { data: undefined };
}
