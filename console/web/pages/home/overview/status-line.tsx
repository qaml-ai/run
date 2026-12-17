import { InlineLink } from "@/components/obs/inline-link";
import { Skeleton } from "@/components/ui/skeleton";
import type { Bounds, Budget } from "@/lib/client/types";
import { openDrawer } from "@/lib/drawers";
import type { HomeState } from "@/lib/home-state";
import { formatCount, formatPercent, formatSpend } from "@/lib/time-words";
import { useTopIssue, type Overview } from "./data";
import { compareRates, issuePhrase, monthlyPace, peopleText, rangePhrases, replyTime, runsText, trend, wholeDollars } from "./words";

function TopIssue({ window, failed }: { window: Bounds; failed: number }) {
  const issue = useTopIssue(window, failed);
  if (!issue) return null;
  const { subject, category } = issuePhrase(issue);
  return (
    <> {formatCount(issue.failedRunCount)} of the {formatCount(failed)} failed runs hit{" "}
      <InlineLink onClick={() => openDrawer("issue", issue.key)}>
        the same {issue.toolName ? <code className="font-mono text-[14px]">{subject}</code> : subject} {category}
      </InlineLink>.</>
  );
}

function Spend({ state, cost, billing, now }: { state: HomeState; cost: number; billing?: Budget; now: string }) {
  const to = state.hrefFor("spend");
  if (state.agent || state.day || billing?.monthlyCapUsd === null) {
    return <> {state.agent ? state.agent + " spent" : "Spend was"} <InlineLink to={to}>{formatSpend(cost)}</InlineLink> {now}.</>;
  }
  if (!billing || !Number.isFinite(billing.monthSpendUsd)) return null;
  const cap = billing.monthlyCapUsd;
  const pace = monthlyPace(billing.monthSpendUsd, state.window.until);
  const forecast = pace == null ? "" : `, on pace for ${wholeDollars(pace)}`;
  const relation = pace != null && pace > cap ? ", over" : pace != null && pace >= cap * 0.9 ? ", close to" : " of";
  return (
    <> Spend this month is <InlineLink to={to}>{wholeDollars(billing.monthSpendUsd)}</InlineLink>{forecast}{relation} your{" "}
      <InlineLink to="settings/billing">monthly cap</InlineLink> of {wholeDollars(cap)}.</>
  );
}

const style = "text-[15px]/[23px] tracking-[-0.003em] tabular-nums text-pretty";

export function StatusLine({ state, data }: { state: HomeState; data: Overview }) {
  const { current, previous, people, goal, previousGoal, billing } = data;
  if (current.loading) return (
    <div className={style + " flex flex-col"}>
      <Skeleton className="mt-[4px] mb-[4px] h-[15px] w-[86%] motion-reduce:animate-none" />
      <Skeleton className="mt-[4px] mb-[4px] h-[15px] w-[58%] motion-reduce:animate-none" />
    </div>
  );
  if (current.error || !current.data) return (
    <p className={style + " text-muted-foreground"}>
      Couldn't load this summary. <InlineLink onClick={current.reload}>Try again</InlineLink>
    </p>
  );
  const { now, then } = rangePhrases(state);
  const { runs, failed, durationMs, costUsd } = current.data.totals;
  if (data.newAccount) return <p className={style}>No runs yet.</p>;
  if (!runs) return <p className={style}>No runs {now}. Runs show up here as soon as they start.</p>;
  const comparison = state.day || state.range === "today" ? "from" : "on";
  const rate = failed / runs;
  const prevRate = previous?.runs ? previous.failed / previous.runs : undefined;
  const p50 = durationMs?.p50;
  return (
    <p className={style}>
      <InlineLink to={state.hrefFor("usage")}>
        {runsText(runs)}{people != null && " for " + peopleText(people)}
      </InlineLink> {now}{trend(runs, previous?.runs, then, comparison)}.{" "}
      {failed === 0 ? "None failed." : (
        <>
          <InlineLink to={state.hrefFor("issues")}>{formatPercent(rate, 1)} failed</InlineLink>{compareRates(rate, prevRate, then, 1)}.
          {!state.agent && <TopIssue window={state.window} failed={failed} />}
        </>
      )}
      {p50 != null && <> <InlineLink to={state.hrefFor("usage")}>Typical reply {replyTime(p50)}</InlineLink>.</>}
      {goal && goal.eligible !== 0 && (
        <> <InlineLink to={state.hrefFor("outcomes")}>{runsText(goal.hits)} reached a goal</InlineLink>
          {goal.rate != null && <>, {formatPercent(goal.rate)} of {goal.eligible === runs ? "all runs" : "the runs a goal applies to"}
            {compareRates(goal.rate, previousGoal?.rate, then)}</>}.</>
      )}
      <Spend state={state} cost={costUsd} billing={billing} now={now} />
      {!current.data.complete && <> <span className="text-muted-foreground">These figures cover the newest {formatCount(runs)} runs in this range.</span></>}
    </p>
  );
}
