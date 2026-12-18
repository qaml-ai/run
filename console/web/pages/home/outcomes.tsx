import { useMemo, useState } from "react";
import { InlineLink } from "@/components/obs/inline-link";
import { WorthALook, type WorthALookRow } from "@/components/obs/worth-a-look";
import { Card } from "@/components/ui/card";
import { TableFrame } from "@/components/ui/table";
import { openEndedRuns as openRunsDrawer, type RunsFilter } from "@/components/obs/drawers/runs-filter";
import { isAnalyticsUnavailable } from "@/lib/client/request";
import { openDrawer } from "@/lib/drawers";
import type { HomeState } from "@/lib/home-state";
import { formatCount, formatDayLabel, formatDayRange } from "@/lib/time-words";
import type { UsualRange } from "@/lib/usual-range";
import { useHomePromptAsk } from "./home";
import { chartQuery } from "./outcomes/chart-days";
import { useDaily, useEnded, useGoalRows, useNewPeople, type Daily } from "./outcomes/data";
import { GoalsReached } from "./outcomes/goals-reached";
import { GoalsTable, NoGoals } from "./outcomes/goals-table";
import { NewPeople } from "./outcomes/new-people";
import { Section } from "./outcomes/parts";
import { RunsEnded } from "./outcomes/runs-ended";
import { formatShare, periodWords, thenWords, vsWords } from "./outcomes/words";

const ASK = "Show what share of people reached each goal, which goals slipped, and why. "
  + "Use the conversations to tell who really tried for each goal.";
const NO_GOALS_ASK = "Suggest goals that would show whether my agents help people, and how to set them up.";

const listing = (values: string[]) => values.length < 2 ? values.join("") : values.slice(0, -1).join(", ") + " and " + values.at(-1);

const usualWords = ({ low, high }: UsualRange) => `usually ${Math.round(low * 100)}–${formatShare(high)}`;

/** Whole days in the range (today is still filling in, and goals like a purchase can land a day later) whose share of
 *  people reaching a goal sits clearly outside the usual range: past its edge by a
 *  tenth of its middle or more, so a shift of a few hundredths never reads as news. Days that moved the same way share
 *  a row. Nothing while a day is picked. */
function worthRows(daily: Daily | undefined, now: number, pick: (day: string) => void): WorthALookRow[] {
  const usual = daily?.usual;
  if (!daily || !usual) return [];
  const margin = (usual.low + usual.high) / 2 * 0.1;
  const label = (day: string) => formatDayLabel(day, now);
  const days = daily.days.filter(d => d.inRange && d.rate !== null && !!d.people && label(d.day) !== "Today");
  const on = (day: string) => "on " + label(day);
  const rows: WorthALookRow[] = [];
  const moves = [
    ["fell", days.filter(d => d.rate! < usual.low - margin)],
    ["rose", days.filter(d => d.rate! > usual.high + margin)],
  ] as const;
  for (const [verb, list] of moves) {
    if (!list.length) continue;
    const extreme = list.reduce((a, b) => (verb === "fell" ? b.rate! < a.rate! : b.rate! > a.rate!) ? b : a);
    const values = list.length <= 3
      ? listing(list.map(d => formatShare(d.rate) + " " + on(d.day)))
      : `${verb === "fell" ? "as low as" : "as high as"} ${formatShare(extreme.rate)} on ${list.length} days`;
    rows.push({
      key: verb,
      when: list.length === 1 ? label(list[0].day) : formatDayRange(list[0].day, list.at(-1)!.day),
      text: `People reaching a goal ${verb} to ${values} (${usualWords(usual)}).`,
      action: { label: "Show " + label(extreme.day), onClick: () => pick(extreme.day) },
      days: list.map(d => d.day),
    });
  }
  return rows;
}

export function OutcomesTab({ state }: { state: HomeState }) {
  const { window, agent, day, range } = state;
  // The chart keeps the whole range in view when a day is picked; the figures follow the picked day.
  const now = useMemo(() => day && day !== window.days.at(-1) ? Date.now() : window.until, [day, window]);
  const current = { since: window.since, until: window.until, agent };
  const previous = { since: window.prevSince, until: window.prevUntil, agent };
  const ended = useEnded(current);
  const goals = useGoalRows({ current, previous });
  // The chart counts the same goals as the table, so it waits for their list rather than reading it again.
  const daily = useDaily({ ...chartQuery(range, now, agent), goals: goals.goals }, !!goals.goals);
  const people = useNewPeople(current, !!goals.goals?.length);
  const [hovered, setHovered] = useState<string[]>();
  const rows = goals.data?.rows;
  const enabled = goals.goals;
  const hasGoals = !!enabled?.length;
  const unavailable = isAnalyticsUnavailable(goals.error);
  // Under an agent filter, goals it never reached in either period say nothing about it: no chart for those alone.
  const active = rows?.filter(r => !agent || r.current.reached || r.previous.reached) ?? [];
  useHomePromptAsk(enabled && !enabled.length && !agent ? NO_GOALS_ASK : ASK);

  const when = periodWords(state);
  // Until the API records goal tries, a share's denominator is everyone a goal applies to. Say so, so a low share isn't
  // read as failure.
  const counted = [...new Set(active.map(r => r.current.eligible))];
  const goalsNote = counted.length === 1 && counted[0] !== undefined
    ? `Each share is out of all ${formatCount(counted[0])} people with a run ${when}, and most never try every goal, so watch the change more than the size.`
    : "Each share is out of the people a goal applies to, and most never try every goal, so watch the change more than the size.";
  const then = thenWords(state);
  const openRuns = (filters: Omit<RunsFilter, "since" | "until">) =>
    openRunsDrawer({ since: window.since, until: window.until, agent, ...filters });
  const pick = (next: string) => state.setDay(next === day ? undefined : next);
  // Today has no other day to pick, and its own figure already compares it with yesterday.
  const worth = day || range === "today" ? [] : worthRows(daily.data, now, pick);
  const firstSeen = { personFirstSeenSince: window.since, personFirstSeenUntil: window.until };

  return (
    <div className="pb-16">
      <RunsEnded period={ended.data} loading={ended.loading} failed={!!ended.error && !ended.data}
        onRetry={ended.reload} when={when} onOpen={status => openRuns({ status: [status] })} />

      {goals.error && !goals.data ? (
        <Section title="Goals">
          <GoalsTable loading={false} failed unavailable={unavailable} onRetry={goals.reload} vs="" when={when} onOpen={() => {}} />
        </Section>
      ) : hasGoals && rows && !rows.length ? (
        <Section title="Goals">
          <TableFrame className="flex min-h-14 items-center px-5 py-3 text-sm/5">
            <span>
              {ended.data?.runs
                ? `${agent ? `${agent}'s runs` : "Runs"} ${when} aren't tied to a person, so there's no one to count toward goals.`
                : `No runs ${when}, so there's no one to count toward goals yet.`}
            </span>
          </TableFrame>
        </Section>
      ) : hasGoals && rows && !active.length ? (
        <Section title="Goals">
          <GoalsTable rows={rows} loading={false} failed={false} onRetry={goals.reload}
            vs={vsWords(state)} agent={agent} when={when} onOpen={slug => openDrawer("goal", slug)} />
        </Section>
      ) : goals.loading || hasGoals ? (
        <>
          <div className="mt-4">
            <GoalsReached daily={daily.data} dailyState={{ loading: daily.loading, failed: !!daily.error && !daily.data, retry: daily.reload }}
              totals={goals.data} totalsState={{ loading: goals.loading, failed: false, retry: goals.reload }}
              when={when} then={then} now={now} highlight={hovered ?? (day ? [day] : undefined)} onPick={pick} />
          </div>
          <WorthALook rows={worth} onHighlight={setHovered} />
          <Section title="Goals" description={goalsNote}>
            <GoalsTable rows={rows} loading={goals.loading} failed={false} onRetry={goals.reload}
              vs={vsWords(state)} agent={agent} when={when} onOpen={slug => openDrawer("goal", slug)} />
          </Section>
          {hasGoals && !!people.data?.people && (
            <Section title="New people">
              {people.data.truncated ? (
                <Card className="px-5 py-4 text-[13px]/5">
                  <p>
                    {(range === "30d" || range === "90d") && !day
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
