import { useIssueList } from "@/lib/client/issues";
import type { HomeState } from "@/lib/home-state";
import type { IssueView } from "@/lib/issue-model";

type IssueViews = {
  /** Every issue in the range, one-offs included, by key. */
  byKey?: Map<string, IssueView>;
  /** By tool: the issue with the most failed runs among the tool's issues (not its one-offs). */
  byTool?: Map<string, IssueView>;
  loading: boolean;
};

/**
 * One issue, one name: the Issues list's own view of each issue in the range, so a failure cause on Spend or a tool's
 * issue on Usage reads exactly as the issue does on Issues. Names stay range-wide when a day is picked, as they do
 * there. The shell already reads this list, so it costs no extra request.
 */
export function useIssueViews({ window, agent }: Pick<HomeState, "window" | "agent">): IssueViews {
  const list = useIssueList({ days: window.days, agent });
  if (!list.data) return { loading: list.loading };
  const { issues, oneOffs } = list.data;
  const byTool = new Map<string, IssueView>();
  for (const issue of issues) {
    if (!issue.toolName) continue;
    const best = byTool.get(issue.toolName);
    if (!best || issue.failedRuns > best.failedRuns || (issue.failedRuns === best.failedRuns && issue.runs > best.runs)) {
      byTool.set(issue.toolName, issue);
    }
  }
  return { byKey: new Map([...issues, ...oneOffs].map(issue => [issue.key, issue])), byTool, loading: false };
}
