import type { HomeState } from "@/lib/home-state";

export type OpenIssuesSectionProps = { state: HomeState; limit?: number };

/** PR 3 (Issues) will show the top open issues and a link to all issues for this Home filter. */
export function OpenIssuesSection({ state, limit = 3 }: OpenIssuesSectionProps) {
  return null;
}
