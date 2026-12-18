import type { ReactNode } from "react";
import { Button } from "@/components/ui/button";
import { Skeleton } from "@/components/ui/skeleton";
import type { HomeState } from "@/lib/home-state";
import { ymd } from "@/lib/local-day";
import { Link } from "@/lib/router";
import { formatChange, formatCount, formatDayLabel, formatPercent, formatSpend } from "@/lib/time-words";
import { Card, Figure } from "./card";
import { Bars, GoalLine, titles, type Tab } from "./charts";
import type { Overview } from "./data";
import { peopleText, rangePhrases } from "./words";

type MetricProps = {
  state: HomeState; tab: Tab; data: Overview; value?: number; format?: (n: number) => string; small?: ReactNode; change?: string;
};

function DailyChart({ state, tab, data }: Pick<MetricProps, "state" | "tab" | "data">) {
  const daily = data.series.data;
  if (!daily || (tab === "outcomes" && daily.days.every(day => day.eligiblePeople == null))) {
    return (
      <div className="text-muted-foreground flex h-full items-center justify-center text-center text-[13px]/[18px] text-pretty">
        {titles[tab]} by day can't load right now.
      </div>
    );
  }
  return tab === "outcomes" ? <GoalLine state={state} daily={daily} /> : <Bars state={state} tab={tab} daily={daily} />;
}

function Metric({ state, tab, data, value, format, small, change }: MetricProps) {
  const goals = tab === "outcomes";
  const { current } = data;
  const loading = current.loading || (goals && data.goalLoading);
  const error = current.error || (goals && data.goalError);
  const empty = goals && !data.hasGoals && !loading && !error;
  const today = state.range === "today" || state.day === state.window.days.at(-1);
  const caption = today ? "Today so far" : state.day ? formatDayLabel(state.day) : state.window.label;
  return (
    <Card to={state.hrefFor(tab)} title={titles[tab]} caption={caption}>
      {empty ? (
        <div className="mt-2 text-[13px]/[18px]">
          No goals yet.
          <div className="text-muted-foreground">A goal marks a run that did what you wanted, like an order tracked.</div>
        </div>
      ) : (
        <>
          <Figure loading={loading && !error} value={error ? undefined : value} format={format ?? (tab === "spend" ? formatSpend : formatCount)}
            small={small && <>· {small}</>} sub={current.error ? undefined : error ? "Couldn't load." : change} />
          {!current.error && (
            <div className="mt-auto h-[142px]">
              {!error && (loading || data.seriesLoading
                ? <Skeleton className="mt-[30px] h-[88px] motion-reduce:animate-none" />
                : <DailyChart state={state} tab={tab} data={data} />)}
            </div>
          )}
        </>
      )}
    </Card>
  );
}

// Nothing now and nothing then says nothing worth a line.
const change = (current: number, previous: number, options: Parameters<typeof formatChange>[2]) =>
  current === 0 && previous === 0 ? undefined : formatChange(current, previous, options);

function goalChange({ goal, previousGoal }: Overview, then: string) {
  if (!goal || !previousGoal) return;
  if (goal.rate == null || previousGoal.rate == null) return change(goal.reached, previousGoal.reached, { then, kind: "count" });
  const from = formatPercent(previousGoal.rate);
  if (formatPercent(goal.rate) === from) return "same share as " + then;
  return `${goal.rate > previousGoal.rate ? "up" : "down"} from ${from} ${then}`;
}

export function Cards({ state, data }: { state: HomeState; data: Overview }) {
  if (data.newAccount) return (
    <div className="bg-card border mt-6 px-[18px] py-4 flex flex-wrap items-center justify-between gap-4">
      <span className="text-[13px]/[18px]">Runs, spend and failures show up here once your agents start working.</span>
      <Button variant="outline" size="sm" render={<Link to="start" />}>Open Get started</Button>
    </div>
  );
  const { current, previous, people, failedPeople, goal } = data;
  const totals = current.data;
  const { thenCard: then } = rangePhrases(state);
  const shared = { state, data };
  // Where the previous period predates the recording, say so instead of comparing with unrecorded time.
  const noPast = data.recordedSince === undefined ? undefined : "No data before " + formatDayLabel(ymd(new Date(data.recordedSince)));
  return (
    <div className="mt-6 grid grid-cols-2 gap-3.5 lg:grid-cols-4">
      <Metric {...shared} tab="usage" value={totals?.runs}
        small={people != null && totals?.runs ? peopleText(people) : undefined}
        change={totals && (previous ? change(totals.runs, previous.runs, { then, kind: "count" }) : noPast)} />
      <Metric {...shared} tab="spend" value={totals?.costUsd}
        change={totals && (previous ? change(totals.costUsd, previous.costUsd, { then, kind: "money" }) : noPast)} />
      <Metric {...shared} tab="issues" value={totals?.failed}
        small={totals?.failed && failedPeople != null ? peopleText(failedPeople) : undefined}
        change={totals && (previous ? change(totals.failed, previous.failed, { then, kind: "count" }) : noPast)} />
      <Metric {...shared} tab="outcomes" value={goal?.rate ?? goal?.reached}
        format={goal?.rate != null ? formatPercent : formatCount}
        small={goal && peopleText(goal.reached)}
        change={goal?.eligible === 0 ? "No people recorded on these runs" : goalChange(data, then) ?? noPast} />
    </div>
  );
}
