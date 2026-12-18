import { useMemo } from "react";
import { listErrorIssues, useIssueList } from "@/lib/client/issues";
import { useRead } from "@/lib/client/request";
import { findRuns } from "@/lib/client/runs";
import type { Bounds, Issue } from "@/lib/client/types";
import { useHomeState } from "@/lib/home-state";
import type { TitlePart } from "@/lib/issue-model";

/** The issue a run counts toward, named as the Issues list names it. */
export type RunIssue = { key: string; title: TitlePart[]; titleText: string };

/** A session's open issues are matched to its runs one issue at a time: past this many, the rest aren't linked. */
const MAX_ISSUES = 5;

/** v2 had no issue states: everything it listed was open. A regressed issue came back, so it's open again. */
const isOpen = ({ state }: Issue) => state === undefined || state === "open" || state === "regressed";

/** Which of the session's runs hit each of its open issues, in the window: run ID → issue key. */
async function readOpenIssueRuns({ session, since, until }: Bounds & { session: string }, signal?: AbortSignal) {
  const issues = await listErrorIssues({ session, since, until, limit: 50 }, signal);
  const open = issues.filter(isOpen).slice(0, MAX_ISSUES);
  const matches = await Promise.all(open.map(async issue => {
    const { runs } = await findRuns({ session, issue: issue.key, since, until, limit: 200 }, signal);
    return runs.map(run => [run.id, issue.key] as const);
  }));
  // A run in two issues links the one with more errors here (the issues come most errors first).
  const byRun = new Map<string, string>();
  for (const pairs of matches) for (const [run, key] of pairs) if (!byRun.has(run)) byRun.set(run, key);
  return byRun;
}

/**
 * The session's runs that are part of an open issue, each with that issue's name from the Issues list. Issues are
 * raised only there: a run links only an issue the list shows, in the window the list (and its drawer) uses. Until
 * both reads land, or when analytics can't answer, no run links anything.
 */
export function useRunIssues(sessionId: string): Map<string, RunIssue> {
  const state = useHomeState();
  const { since, until, days } = state.window;
  const list = useIssueList({ days, agent: state.agent });
  const runs = useRead(readOpenIssueRuns, { session: sessionId, since, until });
  return useMemo(() => {
    const linked = new Map<string, RunIssue>();
    if (!runs.data || !list.data) return linked;
    const byKey = new Map(list.data.issues.map(issue => [issue.key, issue]));
    for (const [run, key] of runs.data) {
      const issue = byKey.get(key);
      if (issue) linked.set(run, { key, title: issue.title, titleText: issue.titleText });
    }
    return linked;
  }, [runs.data, list.data]);
}
