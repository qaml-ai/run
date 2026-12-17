import { useRef, useState, type ReactNode } from "react";
import { Info } from "lucide-react";
import { ConfigMarkers } from "@/components/obs/config-markers";
import { WorthALook, type WorthALookRow } from "@/components/obs/worth-a-look";
import { Skeleton } from "@/components/ui/skeleton";
import { ToggleGroup, ToggleGroupItem } from "@/components/ui/toggle-group";
import { useConfigChanges } from "@/lib/config-changes";
import type { HomeState } from "@/lib/home-state";
import { navigate } from "@/lib/router";
import { formatChange, formatDayLabel, formatSpend } from "@/lib/time-words";
import { isUnusual } from "@/lib/usual-range";
import { useHomePromptAsk } from "./home";
import { CapCard } from "./spend/cap-card";
import { useBreakdown, useCap, useCostNotes, useFailedSpend } from "./spend/data";
import { FailedSpendTable } from "./spend/failed-spend";
import { WhereItWent } from "./spend/where-it-went";
import { ChartCard, DailyChart, type KeyItem } from "./usage/daily-chart";
import { useDaily, usePeriodTotals } from "./usage/data";
import type { Breakdown, BreakdownBy, Daily, PeriodTotals, Read } from "./usage/model";
import { dayBounds, rangeWords, SectionHead } from "./usage/shared";
import { CoverageNotes, EmptyLine, LoadError, Loading, TableSkeleton, WarehouseDown } from "./usage/states";
import { periodWords, shareWords, shortModel, spanLabel, usualWords, useUrlOption } from "./usage/words";

const VIEWS = ["model", "agent", "person", "tool"] as const;
const CHART_HEIGHT = 284;

/** Days in the range with spend clearly outside the usual range, as one row, with the model that drove most of it. */
export function unusualSpend(daily: Daily | undefined, models: Breakdown | undefined, onModels: () => void): WorthALookRow[] {
  const usual = daily?.usual.spend;
  if (!daily || !usual) return [];
  const range = daily.days.filter(day => day.inRange);
  const odd = range.filter(day => isUnusual(day.spend, usual) && !(day.isToday && day.spend < usual.low));
  if (!odd.length) return [];
  const above = odd.filter(day => day.spend > usual.high);
  const below = odd.filter(day => day.spend < usual.low);
  const days = above.length >= below.length ? above : below;
  const high = days === above;
  const usually = usualWords(usual, "money");
  const when = days.length === 1 ? formatDayLabel(days[0].day) : `${formatDayLabel(days[0].day)}–${formatDayLabel(days.at(-1)!.day)}`;
  let driver: ReactNode = null;
  if (high && models) {
    const growth = models.total.spend - models.total.previous;
    const top = models.rows.filter(row => row.kind === "model" && row.previous)
      .map(row => ({ row, delta: row.spend - row.previous! }))
      .sort((a, b) => b.delta - a.delta)[0];
    if (growth > 0 && top && top.delta > growth / 2) {
      const percent = Math.round((top.delta / top.row.previous!) * 100);
      driver = <>; <code>{shortModel(top.row.name)}</code> (+{percent}%) drove most of it</>;
    }
  }
  const text = days.length === 1
    ? <>Spend was {formatSpend(days[0].spend)}, {high ? "above" : "below"} your usual {usually}{driver}.</>
    : <>Spend was {high ? "above" : "below"} your usual {usually} on {days.length} of {range.length} days{driver}.</>;
  return [{
    key: "spend", when, text, days: days.map(day => day.day),
    action: { label: "See by model", onClick: onModels },
  }];
}

function SpendCard({ state, daily, totals, hover }: {
  state: HomeState; daily: Read<Daily>; totals: Read<PeriodTotals>; hover?: string[];
}) {
  const words = periodWords(state);
  const days = daily.data?.days;
  const before = days?.filter(day => !day.inRange).map(day => day.day) ?? [];
  const during = days?.filter(day => day.inRange) ?? [];
  const changes = useConfigChanges({
    since: days?.[0] ? dayBounds(days[0].day).since : state.window.since, until: state.window.until, agent: state.agent,
  }).data ?? [];
  const current = totals.data?.current;
  const multiDay = during.length > 1 && !state.day && !!current?.spend;
  const average = multiDay && current ? current.spend / during.length : undefined;
  const peak = multiDay ? during.reduce((a, b) => (b.spend > a.spend ? b : a), during[0]) : undefined;
  const keyItems: KeyItem[] = [
    ...(before.length ? [{ label: spanLabel(before), tone: "muted" as const }] : []),
    ...(during.length ? [{ label: spanLabel(during.map(day => day.day)), tone: "strong" as const }] : []),
    { label: "Failed runs", tone: "error" },
    ...(average !== undefined ? [{ label: "Average", shape: "dash" as const }] : []),
    ...(changes.length ? [{ label: "Config changed", shape: "diamond" as const }] : []),
  ];
  const rows = (days ?? []).map(day => ({
    ...day,
    beforeOk: day.inRange ? 0 : day.spend - day.failedSpend, beforeFailed: day.inRange ? 0 : day.failedSpend,
    duringOk: day.inRange ? day.spend - day.failedSpend : 0, duringFailed: day.inRange ? day.failedSpend : 0,
  }));
  const headline = (
    <div className="flex flex-wrap items-end justify-between gap-x-6 gap-y-2">
      <div className="flex flex-col gap-0.5">
        <span className="text-muted-foreground text-[13px]/5">{words.label}</span>
        <span className="flex flex-wrap items-baseline gap-x-2">
          <span className="text-2xl/8 font-medium tabular-nums">
            {current ? formatSpend(current.spend) : totals.loading ? <Skeleton className="h-7 w-32 rounded-none" /> : "–"}
          </span>
          {current && totals.data?.comparable && (
            <span className="text-muted-foreground text-[13px]/5">
              {formatChange(current.spend, totals.data.previous.spend, { then: words.then, kind: "money" })}
            </span>
          )}
        </span>
      </div>
      {peak && average !== undefined && days && (
        <div className="text-muted-foreground flex gap-5 text-[13px]/5">
          <span>Peak <span className="text-foreground font-medium tabular-nums">{formatSpend(peak.spend)}</span> {peak.isToday ? "today" : "on " + formatDayLabel(peak.day)}</span>
          <span>Average <span className="text-foreground font-medium tabular-nums">{formatSpend(average)}</span> a day</span>
        </div>
      )}
    </div>
  );
  let chart: ReactNode;
  if (daily.unavailable) {
    chart = <WarehouseDown what="Spend by day and the breakdowns below" onRetry={daily.reload} height={CHART_HEIGHT}
      kept={totals.data?.source === "runIndex" ? "The total above comes straight from your runs." : undefined} />;
  } else if (daily.error) {
    chart = <LoadError what="Spend a day" error={daily.error} onRetry={daily.reload} />;
  } else if (!days) {
    chart = <><Skeleton aria-hidden="true" className="w-full rounded-none" style={{ height: CHART_HEIGHT }} /><Loading what="spend a day" /></>;
  } else {
    chart = (
      <DailyChart rows={rows} height={CHART_HEIGHT} ariaLabel="Spend a day, spend on failed runs in red"
        series={[
          { key: "beforeOk", tone: "muted" }, { key: "beforeFailed", tone: "error", opacity: 0.45 },
          { key: "duringOk", tone: "strong" }, { key: "duringFailed", tone: "error" },
        ]}
        max={Math.max(0, ...days.map(day => day.spend))} average={average}
        highlight={hover} picked={state.day} onPick={state.setDay}
        tooltip={row => `${formatDayLabel(row.day)} · ${formatSpend(row.spend)}${row.failedSpend ? ` · ${formatSpend(row.failedSpend)} on failed runs` : ""}`} />
    );
  }
  return (
    <ChartCard title="Spend a day" keyItems={days ? keyItems : undefined} top={headline}
      below={<>
        {days && changes.length > 0 && (
          <ConfigMarkers changes={changes} days={days.map(day => day.day)}
            onCompare={change => navigate(`agents/${encodeURIComponent(change.agent)}`)} />
        )}
        <CoverageNotes dataStartsAt={daily.data?.dataStartsAt} lagMs={daily.data?.lagMs} countedSince={totals.data?.countedSince} />
      </>}>
      {chart}
    </ChartCard>
  );
}

function Footnote({ children }: { children: ReactNode }) {
  return (
    <p className="text-muted-foreground mt-6 flex items-start gap-2 text-[13px]/5">
      <Info aria-hidden="true" className="mt-0.5 size-3.5 shrink-0" />
      <span>{children}</span>
    </p>
  );
}

export function SpendTab({ state }: { state: HomeState }) {
  useHomePromptAsk(state.agent
    ? "Break down its spend by model, person and tool, explain what its failed runs cost, and tell me how much of my monthly cap it uses."
    : "Break down spend by model, agent, person and tool, explain what failed runs cost, and tell me whether I'll stay under my monthly cap.");
  const [by, setBy] = useUrlOption<BreakdownBy>("by", VIEWS, "model");
  const [shown, setShown] = useState(5);
  const [hover, setHover] = useState<string[]>();
  const where = useRef<HTMLElement>(null);
  const daily = useDaily(state);
  const totals = usePeriodTotals(state);
  const cap = useCap();
  const models = useBreakdown(state, "model", { limit: 5 });
  const other = useBreakdown(state, by === "model" ? "agent" : by, { limit: shown }, by !== "model");
  const breakdown = by === "model" ? models : other;
  const failed = useFailedSpend(state);
  const notes = useCostNotes(state);
  const showModels = () => {
    setBy("model");
    where.current?.scrollIntoView({ behavior: "smooth", block: "start" });
  };
  const worth = !state.day ? unusualSpend(daily.data, models.data, showModels) : [];
  const current = totals.data?.current;
  const changeBy = (next: BreakdownBy) => { setBy(next); setShown(5); };
  const includesToday = state.window.days.at(-1) === daily.data?.days.at(-1)?.day && (!state.day || state.day === state.window.days.at(-1));
  const footnotes = [
    by === "model" && notes.data?.estimatedCalls
      ? `≈ marks estimates: ${notes.data.estimatedCalls === 1 ? "1 call is" : `${notes.data.estimatedCalls} calls are`} priced from token counts, not billed amounts.` : "",
    includesToday && notes.data?.pendingCalls
      ? `${notes.data.pendingCalls === 1 ? "1 call is" : `${notes.data.pendingCalls} calls are`} still waiting for a final price, so today's spend can still change a little.` : "",
  ].filter(Boolean).join(" ");
  return (
    <div className="flex flex-col">
      <div className="grid gap-4 lg:grid-cols-[minmax(0,1fr)_minmax(300px,380px)]">
        <SpendCard state={state} daily={daily} totals={totals} hover={hover} />
        <CapCard cap={cap} agent={state.agent} />
      </div>
      <WorthALook rows={worth} onHighlight={setHover} />
      {!daily.unavailable && (
        <>
          <section ref={where} className="mt-8 scroll-mt-6" aria-label="Where it went">
            <SectionHead title="Where it went">
              <ToggleGroup aria-label="Break down by" value={[by]} onValueChange={value => changeBy(value[0] as BreakdownBy)}>
                <ToggleGroupItem value="model">Model</ToggleGroupItem>
                <ToggleGroupItem value="agent">Agent</ToggleGroupItem>
                <ToggleGroupItem value="person">Person</ToggleGroupItem>
                <ToggleGroupItem value="tool">Tool</ToggleGroupItem>
              </ToggleGroup>
            </SectionHead>
            {breakdown.unavailable ? null
              : breakdown.error ? <LoadError what="Where it went" error={breakdown.error} onRetry={breakdown.reload} />
              : !breakdown.data || breakdown.data.by !== by ? <><TableSkeleton /><Loading what="spend breakdown" /></>
              : !breakdown.data.total.spend && !breakdown.data.total.previous ? <EmptyLine>No spend {rangeWords(state)}.</EmptyLine>
              : (
                <WhereItWent state={state} data={breakdown.data} setBy={changeBy} shown={shown}
                  onMore={by === "person" && breakdown.data.more ? () => setShown(shown + 25) : undefined}
                  onFewer={by === "person" && shown > 5 ? () => setShown(5) : undefined} />
              )}
          </section>
          <section className="mt-8" aria-label="Spend on failed runs">
            <SectionHead title="Spend on failed runs" description={
              failed.data && current?.spend
                ? `What runs that failed cost ${rangeWords(state)} · ${shareWords(failed.data.total.spend, current.spend)} of spend`
                : `What runs that failed cost ${rangeWords(state)}`
            } />
            {failed.unavailable ? null
              : failed.error ? <LoadError what="Spend on failed runs" error={failed.error} onRetry={failed.reload} />
              : !failed.data ? <><TableSkeleton rows={3} /><Loading what="spend on failed runs" /></>
              : !failed.data.total.failedRuns ? <EmptyLine>No runs failed {rangeWords(state)}.</EmptyLine>
              : <FailedSpendTable data={failed.data} />}
          </section>
          {footnotes && <Footnote>{footnotes}</Footnote>}
        </>
      )}
    </div>
  );
}
