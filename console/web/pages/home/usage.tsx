import { useRef, useState, type ReactNode } from "react";
import { ConfigMarkers } from "@/components/obs/config-markers";
import { WorthALook, type WorthALookRow } from "@/components/obs/worth-a-look";
import { Skeleton } from "@/components/ui/skeleton";
import { ToggleGroup, ToggleGroupItem } from "@/components/ui/toggle-group";
import { useConfigChanges } from "@/lib/config-changes";
import { openDrawer } from "@/lib/drawers";
import type { HomeState } from "@/lib/home-state";
import { navigate } from "@/lib/router";
import { formatChange, formatCount, formatDayLabel } from "@/lib/time-words";
import { isUnusual, type UsualRange } from "@/lib/usual-range";
import { AgentsTable } from "./usage/agents-table";
import { ChartCard, DailyChart, type KeyItem } from "./usage/daily-chart";
import { useAgentRows, useDaily, usePeople, usePeriodTotals, useTools } from "./usage/data";
import type { ChartDay, Daily, PeopleSort, PeriodTotals, Read } from "./usage/model";
import { PeopleTable } from "./usage/people-table";
import { CoverageNotes, EmptyLine, LoadError, Loading, TableSkeleton, WarehouseDown } from "./usage/states";
import { dayBounds, rangeWords, runsFilter, SectionHead } from "./usage/shared";
import { ToolsView } from "./usage/tools-view";
import { periodWords, spanLabel, usualWords, useUrlOption } from "./usage/words";

const VIEWS = ["agents", "people", "tools"] as const;
type View = typeof VIEWS[number];
const titles: Record<View, string> = { agents: "By agent", people: "By person", tools: "By tool" };
const CHART_HEIGHT = 96;

/** Days clearly outside the usual range, consecutive ones merged. Today can only be unusually busy, never quiet. */
export function unusualRuns(days: ChartDay[], usual: UsualRange | undefined, agent?: string): WorthALookRow[] {
  if (!usual) return [];
  const odd = days.filter(day => day.inRange && isUnusual(day.runs, usual) && !(day.isToday && day.runs < usual.low));
  const groups: ChartDay[][] = [];
  for (const day of odd) {
    const last = groups.at(-1)?.at(-1);
    const next = last && days.indexOf(last) + 1 === days.indexOf(day) && (last.runs > usual.high) === (day.runs > usual.high);
    if (next) groups.at(-1)!.push(day);
    else groups.push([day]);
  }
  const usually = `usually ${usualWords(usual, "count")}`;
  return groups
    .map(group => {
      const high = group[0].runs > usual.high;
      const counts = group.map(day => formatCount(day.runs));
      const text = group.length === 1 ? `${counts[0]} runs (${usually}).`
        : group.length === 2 ? `${counts[0]} and ${counts[1]} runs (${usually}).`
        : `Runs were ${high ? "above" : "below"} your usual ${usualWords(usual, "count")} on ${group.length} days in a row, ${high ? "up to" : "down to"} ${formatCount(high ? Math.max(...group.map(d => d.runs)) : Math.min(...group.map(d => d.runs)))}.`;
      const first = dayBounds(group[0].day);
      const last = dayBounds(group.at(-1)!.day);
      const when = group.length === 1 ? formatDayLabel(group[0].day)
        : `${formatDayLabel(group[0].day)}–${formatDayLabel(group.at(-1)!.day)}`;
      const distance = Math.max(...group.map(day => Math.max(day.runs - usual.high, usual.low - day.runs) / (usual.high || 1)));
      return { distance, row: { key: group[0].day, when, text, days: group.map(day => day.day), action: {
        label: "See runs", onClick: () => openDrawer("runs", runsFilter(first.since, last.until, agent)),
      } } };
    })
    .sort((a, b) => b.distance - a.distance)
    .map(({ row }) => row);
}

function useRangeKey(days: ChartDay[] | undefined) {
  const before = days?.filter(day => !day.inRange).map(day => day.day) ?? [];
  const during = days?.filter(day => day.inRange).map(day => day.day) ?? [];
  return { before, during };
}

/** The figures beside a chart: a skeleton while loading, nothing when the totals can't be read at all. */
function figure(totals: Read<PeriodTotals>, value: (t: PeriodTotals) => ReactNode, note?: (t: PeriodTotals) => ReactNode) {
  const data = totals.data;
  if (!data) return { value: totals.loading ? <Skeleton className="h-6 w-24 rounded-none" /> : "–" };
  return { value: value(data), note: data.comparable ? note?.(data) : undefined };
}

function RunsCard({ state, daily, totals }: { state: HomeState; daily: Read<Daily>; totals: Read<PeriodTotals> }) {
  const [hover, setHover] = useState<string[]>();
  const words = periodWords(state);
  const days = daily.data?.days;
  const { before, during } = useRangeKey(days);
  const changes = useConfigChanges({
    since: days?.[0] ? dayBounds(days[0].day).since : state.window.since, until: state.window.until, agent: state.agent,
  }).data ?? [];
  const keyItems: KeyItem[] = [
    ...(before.length ? [{ label: spanLabel(before), tone: "muted" as const }] : []),
    ...(during.length ? [{ label: spanLabel(during), tone: "strong" as const }] : []),
    ...(changes.length ? [{ label: "Config changed", shape: "diamond" as const }] : []),
  ];
  const rows = (days ?? []).map(day => ({ ...day, before: day.inRange ? 0 : day.runs, during: day.inRange ? day.runs : 0 }));
  const usual = daily.data?.usual.runs;
  const worth = !state.day && days ? unusualRuns(days, usual, state.agent) : [];
  const t = (n: number) => formatCount(n);
  let chart: ReactNode;
  if (daily.unavailable) {
    chart = <WarehouseDown what="Runs by day and the breakdowns below" onRetry={daily.reload} height={CHART_HEIGHT + 24}
      kept={totals.data?.source === "runIndex" ? "The totals beside this come straight from your runs." : undefined} />;
  } else if (daily.error) {
    chart = <LoadError what="Runs a day" error={daily.error} onRetry={daily.reload} />;
  } else if (!days) {
    chart = <><Skeleton aria-hidden="true" className="w-full rounded-none" style={{ height: CHART_HEIGHT + 24 }} /><Loading what="runs a day" /></>;
  } else {
    chart = (
      <DailyChart rows={rows} height={CHART_HEIGHT + 24} ariaLabel="Runs a day"
        series={[{ key: "before", tone: "muted" }, { key: "during", tone: "strong" }]}
        max={Math.max(0, ...days.map(day => day.runs))} usual={usual}
        highlight={hover} picked={state.day} onPick={state.setDay}
        tooltip={row => `${formatDayLabel(row.day)} · ${t(row.runs)} runs${usual ? ` · usually ${usualWords(usual, "count")}` : ""}`} />
    );
  }
  return (
    <>
      <ChartCard
        title="Runs a day"
        keyItems={days ? keyItems : undefined}
        figures={[
          { label: "Runs", ...figure(totals, d => t(d.current.runs), d => formatChange(d.current.runs, d.previous.runs, { then: words.then, kind: "count" })) },
          { label: "Sessions", ...figure(totals, d => t(d.current.sessions)) },
          { label: "People", ...figure(totals, d => t(d.current.people), d => formatChange(d.current.people, d.previous.people, { then: words.then, kind: "count" })) },
        ]}
        below={<>
          {days && changes.length > 0 && (
            <ConfigMarkers changes={changes} days={days.map(day => day.day)}
              onCompare={change => navigate(`agents/${encodeURIComponent(change.agent)}`)} />
          )}
          <CoverageNotes dataStartsAt={daily.data?.dataStartsAt} lagMs={daily.data?.lagMs} countedSince={totals.data?.countedSince} />
        </>}
      >
        {chart}
      </ChartCard>
      <WorthALook rows={worth} onHighlight={setHover} />
    </>
  );
}

function AgentsView({ state, comparable }: { state: HomeState; comparable: boolean }) {
  const agents = useAgentRows(state);
  if (agents.unavailable) return null;
  if (agents.error) return <LoadError what="By agent" error={agents.error} onRetry={agents.reload} />;
  if (!agents.data) return <><TableSkeleton rows={4} /><Loading what="runs by agent" /></>;
  if (!agents.data.rows.length) return <EmptyLine>No runs {rangeWords(state)}.</EmptyLine>;
  return <AgentsTable data={agents.data} column={periodWords(state).column} comparable={comparable} />;
}

function PeopleView({ state, totals }: { state: HomeState; totals?: PeriodTotals }) {
  const [sort, setSort] = useState<PeopleSort>("runs");
  const [shown, setShown] = useState(5);
  const people = usePeople(state, { sort, limit: shown });
  // Showing more keeps the rows already on screen while the longer list loads. Any other change starts fresh.
  const key = JSON.stringify([state.window.since, state.window.until, state.agent, sort]);
  const last = useRef<{ key: string; data: NonNullable<typeof people.data> }>(undefined);
  if (people.data) last.current = { key, data: people.data };
  const data = people.data ?? (last.current?.key === key ? last.current.data : undefined);
  const changeSort = (next: PeopleSort) => { setSort(next); setShown(5); };
  if (people.unavailable) return null;
  if (people.error) return <LoadError what="By person" error={people.error} onRetry={people.reload} />;
  if (!data) return <><TableSkeleton /><Loading what="people" /></>;
  if (!data.rows.length) {
    const runs = totals?.current.runs ?? 0;
    if (!runs) return <EmptyLine>No runs {rangeWords(state)}.</EmptyLine>;
    const who = state.agent ? `${state.agent}'s runs` : "These runs";
    return (
      <EmptyLine>{who} {rangeWords(state)} aren't tied to a person, so there's no one to list.</EmptyLine>
    );
  }
  return (
    <PeopleTable data={data} sort={sort} onSort={changeSort} people={totals?.current.people ?? data.rows.length}
      shown={shown}
      onMore={data.more ? () => setShown(shown + 25) : undefined}
      onFewer={shown > 5 ? () => setShown(5) : undefined} />
  );
}

function ToolsSection({ state, comparable }: { state: HomeState; comparable: boolean }) {
  const tools = useTools(state, true);
  if (tools.unavailable) return null;
  if (tools.error) return <LoadError what="By tool" error={tools.error} onRetry={tools.reload} />;
  if (!tools.data) return <><TableSkeleton /><Loading what="tools" /></>;
  return (
    <>
      <ToolsView state={state} data={tools.data} comparable={comparable} />
      {!tools.data.rows.length && <div className="mt-4"><EmptyLine>No tool calls {rangeWords(state)}.</EmptyLine></div>}
    </>
  );
}

export function UsageTab({ state }: { state: HomeState }) {
  const [view, setView] = useUrlOption<View>("view", VIEWS, "agents");
  const daily = useDaily(state);
  const totals = usePeriodTotals(state);
  const comparable = totals.data?.comparable ?? true;
  return (
    <div className="flex flex-col">
      <RunsCard state={state} daily={daily} totals={totals} />
      {!daily.unavailable && (
        <section className="mt-8" aria-label={titles[view]}>
          <SectionHead title={titles[view]}>
            <ToggleGroup aria-label="Break down by" value={[view]} onValueChange={value => setView(value[0] as View)}>
              <ToggleGroupItem value="agents">Agents</ToggleGroupItem>
              <ToggleGroupItem value="people">People</ToggleGroupItem>
              <ToggleGroupItem value="tools">Tools</ToggleGroupItem>
            </ToggleGroup>
          </SectionHead>
          {view === "agents" && <AgentsView state={state} comparable={comparable} />}
          {view === "people" && <PeopleView state={state} totals={totals.data} />}
          {view === "tools" && <ToolsSection state={state} comparable={comparable} />}
        </section>
      )}
    </div>
  );
}
