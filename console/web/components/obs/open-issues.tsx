import type { ReactNode } from "react";
import { useIssueList } from "@/lib/client/issues";
import type { HomeState } from "@/lib/home-state";
import { formatCount } from "@/lib/time-words";
import { InlineLink } from "./inline-link";
import { IssueTable, periodLabel, rangeWords, runsLabel } from "./issue-table";

export type OpenIssuesSectionProps = { state: HomeState; limit?: number };

function Note({ children }: { children: ReactNode }) {
  return <p className="bg-card text-muted-foreground flex min-h-11 flex-wrap items-center gap-x-1 border px-3 py-2.5 text-[13px]/[18px]">{children}</p>;
}

/**
 * The top open issues for this Home filter, by Recommended, and a link to all of them. Resolved and ignored issues
 * leave it; a regressed one is open again and says so.
 */
export function OpenIssuesSection({ state, limit = 3 }: OpenIssuesSectionProps) {
  const list = useIssueList({ days: state.window.days, agent: state.agent, pickedDay: state.day });
  const all = list.data?.issues.filter(issue => issue.bucket === "open");
  const open = all?.filter(issue => issue.status !== "Quiet");
  const count = all?.length ?? 0;
  let body: ReactNode;
  if (list.unavailable) {
    body = <Note>Issues can't load right now. <InlineLink onClick={list.reload}>Try again</InlineLink></Note>;
  } else if (list.error) {
    body = <Note>We couldn't load issues. <InlineLink onClick={list.reload}>Try again</InlineLink></Note>;
  } else if (open && !open.length) {
    body = <Note>No open issues {rangeWords(state.range, state.day)}.</Note>;
  } else {
    body = <IssueTable issues={open} limit={limit} periodLabel={periodLabel(state.range)} runsLabel={runsLabel(state.day)} />;
  }
  return (
    <section>
      <div className="mb-3 flex items-baseline justify-between gap-4">
        <h2 className="text-base/6 font-semibold">Open issues</h2>
        {count > 0 && (
          <span className="text-[13px]/5">
            <InlineLink to={state.hrefFor("issues")}>{count > limit ? `All ${formatCount(count)} open issues` : "Go to Issues"}</InlineLink>
          </span>
        )}
      </div>
      {body}
    </section>
  );
}
