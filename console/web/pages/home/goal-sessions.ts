import type { RunsSummary } from "@/lib/client/types";

// A short group list does not imply that an absent session had zero runs,
// even if the scan covered the whole window.
export function completeSessions({ truncated, groups, counts, totals }: RunsSummary) {
  if (truncated || groups.length !== counts.groupsTotal) return;
  if (groups.reduce((sum, group) => sum + group.runs, 0) !== totals.runs) return;
  return groups;
}
