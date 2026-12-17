import { InlineLink } from "@/components/obs/inline-link";
import { Skeleton } from "@/components/ui/skeleton";
import { useIssueList } from "@/lib/client/issues";
import type { Budget } from "@/lib/client/types";
import { openDrawer } from "@/lib/drawers";
import type { HomeState } from "@/lib/home-state";
import { formatCount, formatPercent, formatSpend } from "@/lib/time-words";
import { useTopIssue, type Overview } from "./data";
import { compareRates, monthlyPace, peopleText, rangePhrases, replyTime, runsText, trend, wholeDollars } from "./words";

/** The issue most failed runs share, by the name the Issues list gives it. */
function TopIssue({ state, failed }: { state: HomeState; failed: number }) {
  const issue = useTopIssue(state.window, failed);
  const list = useIssueList({ days: state.window.days, agent: state.agent, pickedDay: state.day });
  const view = issue && [...list.data?.issues ?? [], ...list.data?.oneOffs ?? []].find(row => row.key === issue.key);
  if (!issue || !view) return null;
  const parts = (list: typeof view.title) => list.map((part, i) => part.code
    ? <code key={i} className="font-mono text-[14px]">{part.text}</code> : <span key={i}>{part.text}</span>);
  // The title counts people over the whole range; a picked day names the issue by what its runs hit instead.
  if (state.day) return (
    <> {formatCount(issue.failedRunCount)} of the {formatCount(failed)} failed runs hit{" "}
      <InlineLink onClick={() => openDrawer("issue", issue.key)} aria-label={view.titleText}>{parts(view.shortName)}</InlineLink>.</>
  );
  return (
    <> {formatCount(issue.failedRunCount)} of the {formatCount(failed)} failed runs were one issue:{" "}
      <InlineLink onClick={() => openDrawer("issue", issue.key)} aria-label={view.titleText}>{parts(view.title)}</InlineLink>.</>
  );
}

function Goals({ state, data, then }: { state: HomeState; data: Overview; then: string }) {
  const { goal, previousGoal, goalScoped } = data;
  if (!goal || goal.eligible === 0) return null;
  const to = state.hrefFor("outcomes");
  if (goal.rate == null) return <> <InlineLink to={to}>{peopleText(goal.reached)} reached a goal</InlineLink>.</>;
  const who = goalScoped ? "of the people your goals apply to" : "of people";
  return (
    <> <InlineLink to={to}>{formatPercent(goal.rate)} {who} reached a goal</InlineLink>{compareRates(goal.rate, previousGoal?.rate, then)}.</>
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
  const { current, previous, people, billing } = data;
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
          {!state.agent && <TopIssue state={state} failed={failed} />}
        </>
      )}
      {p50 != null && <> <InlineLink to={state.hrefFor("usage")}>Typical reply {replyTime(p50)}</InlineLink>.</>}
      <Goals state={state} data={data} then={then} />
      <Spend state={state} cost={costUsd} billing={billing} now={now} />
      {!current.data.complete && <> <span className="text-muted-foreground">These figures cover the newest {formatCount(runs)} runs in this range.</span></>}
    </p>
  );
}
