import { useMemo, useState } from "react";
import { InlineLink } from "@/components/obs/inline-link";
import { WorthALook, type WorthALookRow } from "@/components/obs/worth-a-look";
import { Card } from "@/components/ui/card";
import type { RunFilters } from "@/lib/client/types";
import { openDrawer } from "@/lib/drawers";
import type { HomeState } from "@/lib/home-state";
import { formatCount, formatDayLabel } from "@/lib/time-words";
import type { UsualRange } from "@/lib/usual-range";
import { useHomePromptAsk } from "./home";
import { chartQuery } from "./outcomes/chart-days";
import { useDaily, useGoalRows, useNewPeople, useTotals, type Daily } from "./outcomes/data";
import { GoalsReached } from "./outcomes/goals-reached";
import { GoalsTable, NoGoals } from "./outcomes/goals-table";
import { NewPeople } from "./outcomes/new-people";
import { Section } from "./outcomes/parts";
import { RunsEnded } from "./outcomes/runs-ended";
import { formatRate, periodWords, runsValue, thenWords, vsWords } from "./outcomes/words";

const ASK = "Show how often each goal was reached, which goals slipped, and why. "
  + "Use the conversations to tell which runs really tried for each goal.";
const NO_GOALS_ASK = "Suggest goals that would show whether my agents help people, and how to set them up.";

const listing = (values: string[]) => values.length < 2 ? values.join("") : values.slice(0, -1).join(", ") + " and " + values.at(-1);

const usualWords = ({ low, high }: UsualRange) => `usually ${(low * 100).toFixed(1)}–${formatRate(high)}`;

/** Days in the range whose share of runs reaching a goal sits clearly outside the usual range: past its edge by a
 *  tenth of its middle or more, so a shift of a few hundredths never reads as news. Days that moved the same way share
 *  a row. Nothing while a day is picked. */
function worthRows(daily: Daily | undefined, now: number, pick: (day: string) => void): WorthALookRow[] {
  const usual = daily?.usual;
  if (!daily || !usual) return [];
  const margin = (usual.low + usual.high) / 2 * 0.1;
  const days = daily.days.filter(d => d.inRange && d.rate !== null && !!d.runs);
  const label = (day: string) => formatDayLabel(day, now);
  const on = (day: string) => label(day) === "Today" ? "today" : "on " + label(day);
  const rows: WorthALookRow[] = [];
  const moves = [
    ["fell", days.filter(d => d.rate! < usual.low - margin)],
    ["rose", days.filter(d => d.rate! > usual.high + margin)],
  ] as const;
  for (const [verb, list] of moves) {
    if (!list.length) continue;
    const extreme = list.reduce((a, b) => (verb === "fell" ? b.rate! < a.rate! : b.rate! > a.rate!) ? b : a);
    const values = list.length <= 3
      ? listing(list.map(d => formatRate(d.rate) + " " + on(d.day)))
      : `${verb === "fell" ? "as low as" : "as high as"} ${formatRate(extreme.rate)} on ${list.length} days`;
    rows.push({
      key: verb,
      when: list.length === 1 ? label(list[0].day) : `${label(list[0].day)}–${label(list.at(-1)!.day)}`,
      text: `Runs reaching a goal ${verb} to ${values} (${usualWords(usual)}).`,
      action: { label: "Show " + label(extreme.day), onClick: () => pick(extreme.day) },
      days: list.map(d => d.day),
    });
  }
  return rows;
}

export function OutcomesTab({ state }: { state: HomeState }) {
  const { window, agent, day, range } = state;
  // The chart keeps the whole range in view when a day is picked; the figures follow the picked day.
  const now = useMemo(() => Date.now(), [range, agent]);
  const current = { since: window.since, until: window.until, agent };
  const previous = { since: window.prevSince, until: window.prevUntil, agent };
  const totals = useTotals({ current, previous });
  const goals = useGoalRows({ current, previous });
  const daily = useDaily(chartQuery(range, now, agent));
  const people = useNewPeople(current);
  const [hovered, setHovered] = useState<string[]>();
  const hasGoals = !!goals.data?.length;
  // Under an agent filter, goals it never reached in either period say nothing about it: no chart for those alone.
  const active = goals.data?.filter(r => !agent || r.current.reachedRuns || r.previous.reachedRuns) ?? [];
  useHomePromptAsk(goals.data && !goals.data.length && !agent ? NO_GOALS_ASK : ASK);

  const when = periodWords(state);
  // Until the API records tries, a rate's denominator is every run the goal applies to. Say so, so a low rate isn't
  // read as failure.
  const counted = [...new Set(active.map(r => r.current.eligibleRuns))];
  const goalsNote = `Each rate counts every run a goal applies to${counted.length === 1 ? ` (${formatCount(counted[0])})` : ""}, `
    + "even runs that never tried for it, so rates stay low. Watch how they move.";
  const then = thenWords(state);
  const openRuns = (filters: Omit<RunFilters, "since" | "until">) =>
    openDrawer("runs", runsValue({ since: window.since, until: window.until, agent, ...filters }));
  const pick = (next: string) => state.setDay(next === day ? undefined : next);
  // Today has no other day to pick, and its own figure already compares it with yesterday.
  const worth = day || range === "today" ? [] : worthRows(daily.data, now, pick);
  const firstSeen = { personFirstSeenSince: window.since, personFirstSeenUntil: window.until };

  return (
    <div className="pb-16">
      <RunsEnded period={totals.data?.current} loading={totals.loading} failed={!!totals.error && !totals.data}
        onRetry={totals.reload} when={when} onOpen={status => openRuns({ status })} />

      {goals.error && !goals.data ? (
        <Section title="Goals"><GoalsTable loading={false} failed onRetry={goals.reload} vs="" when={when} onOpen={() => {}} /></Section>
      ) : hasGoals && !active.length ? (
        <Section title="Goals">
          <GoalsTable rows={goals.data} loading={false} failed={false} onRetry={goals.reload}
            vs={vsWords(state)} agent={agent} when={when} onOpen={slug => openDrawer("goal", slug)} />
        </Section>
      ) : goals.loading || hasGoals ? (
        <>
          <div className="mt-4">
            <GoalsReached daily={daily.data} dailyState={{ loading: daily.loading, failed: !!daily.error && !daily.data, retry: daily.reload }}
              totals={totals.data} totalsState={{ loading: totals.loading, failed: !!totals.error && !totals.data, retry: totals.reload }}
              then={then} now={now} highlight={hovered ?? (day ? [day] : undefined)} onPick={pick} />
          </div>
          <WorthALook rows={worth} onHighlight={setHovered} />
          <Section title="Goals" description={goalsNote}>
            <GoalsTable rows={goals.data} loading={goals.loading} failed={false} onRetry={goals.reload}
              vs={vsWords(state)} agent={agent} when={when} onOpen={slug => openDrawer("goal", slug)} />
          </Section>
          {hasGoals && !!people.data?.people && (
            <Section title="New people" description={`People who used one of your agents for the first time ${when}. A step opens their runs.`}>
              {people.data.truncated ? (
                <Card className="px-5 py-4 text-[13px]/5">
                  <p>
                    {range === "30d" && !day
                      ? <>New people are counted over 7 days or less. <InlineLink onClick={() => state.setRange("7d")}>Show the last 7 days</InlineLink></>
                      : `There were too many runs ${when} to count new people.`}
                  </p>
                </Card>
              ) : (
                <NewPeople people={people.data} when={when}
                  onOpen={reached => openRuns({ ...firstSeen, ...(reached && { goalHit: true }) })} />
              )}
            </Section>
          )}
        </>
      ) : (
        <Section title="Goals"><NoGoals agent={agent} /></Section>
      )}
    </div>
  );
}
