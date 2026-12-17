import { Fragment, useMemo, useState, type ReactNode } from "react";
import { ArrowRight, List, X } from "lucide-react";
import { Bar, BarChart, Cell, LabelList, XAxis, YAxis } from "recharts";
import { Button } from "@/components/ui/button";
import { ChartTooltip } from "@/components/ui/chart";
import { Skeleton } from "@/components/ui/skeleton";
import { ToggleGroup, ToggleGroupItem } from "@/components/ui/toggle-group";
import { useIssueDetail, useIssueList } from "@/lib/client/issues";
import { useLimits } from "@/lib/client/limits";
import type { IssueDetail, IssueExample } from "@/lib/client/types";
import { openDrawer } from "@/lib/drawers";
import { useHomeState, type HomeState } from "@/lib/home-state";
import { issueRef, type IssueList, type IssueView } from "@/lib/issue-model";
import { Link } from "@/lib/router";
import {
  formatAgo, formatClock, formatCount, formatDayLabel, formatDayRange, formatElapsed, formatSpend,
} from "@/lib/time-words";
import { cn } from "@/lib/utils";
import { ChartTooltipLine, ObsChart, TONES, barProps, xAxisProps } from "../chart";
import { CopyAsPrompt } from "../copy-as-prompt";
import { ObsDrawer } from "../drawer";
import { InlineLink, inlineLinkStyle } from "../inline-link";
import { dayStart, daysQuery, IssueStatusDot, markTool, Parts, rangeWords } from "../issue-table";
import { StatusDot } from "../status-dot";

const SUPPORT = "support@camelai.com";
const plural = (n: number, one: string, many = one + "s") => `${formatCount(n)} ${n === 1 ? one : many}`;
const firstSeen = (ms: number) => {
  const label = formatDayLabel(ms);
  return `First seen ${label === "Today" ? "today" : label}`;
};

/** "9s", "0.4s", "22s", "1.2 min". */
function formatDuration(ms: number) {
  if (ms >= 60_000) return `${(ms / 60_000).toFixed(1).replace(/\.0$/, "")} min`;
  if (ms < 100) return "<0.1s";
  const seconds = ms / 1000;
  return `${seconds >= 10 ? Math.round(seconds) : seconds.toFixed(1).replace(/\.0$/, "")}s`;
}

/** Mark as resolved arrives when the API stores issue state. */
export function IssueStateActions(_props: { issue: IssueView }) {
  return null;
}

/** The drawer reads a picked day only when the issue happened that day; otherwise it shows the whole range. */
type Scope = { day?: string; since: number; until: number; runs: number; words: string };

function useScope(state: HomeState, list: IssueList | undefined, issue: IssueView | undefined): Scope | undefined {
  const days = state.window.days;
  const last = days[days.length - 1];
  const rangeUntil = useMemo(() => Math.min(Date.now(), dayStart(last, 1)), [last]);
  if (!list || !issue) return undefined;
  const at = state.day ? list.bucketDays.indexOf(state.day) : -1;
  const dayRuns = at < 0 ? 0 : issue.daily[at] ?? 0;
  if (state.day && dayRuns) {
    return { day: state.day, since: state.window.since, until: state.window.until, runs: dayRuns, words: rangeWords(state.range, state.day) };
  }
  const whole = state.day ? { since: dayStart(days[0]), until: rangeUntil } : state.window;
  return { since: whole.since, until: whole.until, runs: issue.runs, words: rangeWords(state.range) };
}

/** "over the last 7 days (Dec 8–14, 2026)", "today (Dec 14, 2026)", "on Dec 12, 2026". */
function promptWhen({ range, window }: HomeState, day?: string) {
  if (day) return `on ${formatDayRange(day, day)}, ${day.slice(0, 4)}`;
  const year = window.days[0].slice(0, 4);
  const dates = window.days[window.days.length - 1].startsWith(year) ? `${window.dates}, ${year}` : window.dates;
  return `${range === "today" ? "" : "over the "}${window.label.toLowerCase()} (${dates})`;
}

function promptFor(issue: IssueView, state: HomeState, day?: string) {
  const when = promptWhen(state, day);
  const only = state.agent ? `, only the ${state.agent} agent` : "";
  return issue.source === "queue"
    ? `Use the camelRun MCP server to look at why runs waited for a free slot in my camelRun account ${when}${only}. Tell me when it happens, which agents it affects, and whether raising my limit would help.`
    : `Use the camelRun MCP server to look into the issue "${issue.titleText}" (${issue.key}) in my camelRun account ${when}${only}. Read a few of its runs, tell me why it happens, and suggest a fix.`;
}

function Section({ title, children }: { title: string; children: ReactNode }) {
  return (
    <section className="mt-8 first:mt-0">
      <h3 className="mb-3 text-[15px]/[22px] font-semibold">{title}</h3>
      {children}
    </section>
  );
}

const Lines = ({ count = 2 }: { count?: number }) => (
  <div className="space-y-2">{Array.from({ length: count }, (_, i) => <Skeleton key={i} className={cn("h-4", i ? "w-2/3" : "w-full")} />)}</div>
);

type DayRow = { day: string; runs: number; earlier: boolean };

function AffectedRuns({ issue, list, state }: { issue: IssueView; list: IssueList; state: HomeState }) {
  const [hover, setHover] = useState<number>();
  const rows: DayRow[] = list.bucketDays.map((day, i) => ({ day, runs: issue.daily[i] ?? 0, earlier: !list.rangeDays.includes(day) }));
  const labels = rows.length <= 14;
  const open = (row?: DayRow) => {
    if (row && !row.earlier) openDrawer("runs", daysQuery(row.day, row.day, { issue: issue.key, agent: state.agent }));
  };
  const at = (index: unknown) => (index == null ? undefined : rows[Number(index)]);
  return (
    <Section title="Affected runs a day">
      <ObsChart config={{ runs: { label: "Affected runs", color: TONES.ink } }} height={140} ariaLabel="Affected runs a day">
        <BarChart data={rows} margin={{ top: labels ? 20 : 4, right: 0, bottom: 0, left: 0 }}
          style={{ cursor: at(hover) && !at(hover)!.earlier ? "pointer" : undefined }}
          onMouseMove={({ activeIndex }) => setHover(activeIndex == null ? undefined : Number(activeIndex))}
          onMouseLeave={() => setHover(undefined)}
          onClick={({ activeIndex }) => open(at(activeIndex))}>
          <XAxis dataKey="day" {...xAxisProps({ ends: !labels })} tickFormatter={day => formatDayLabel(day)} />
          <YAxis hide domain={[0, "dataMax"]} />
          <ChartTooltip content={<ChartTooltipLine<DayRow> format={row => `${formatDayLabel(row.day)} · ${plural(row.runs, "run")}`} />} />
          <Bar {...barProps({ highlight: state.day ? [state.day] : undefined })} activeBar={false} dataKey="runs">
            {rows.map(row => <Cell key={row.day} fill={row.earlier ? TONES.muted : TONES.ink} />)}
            {labels && (
              <LabelList dataKey="runs" position="top" offset={6} fill="var(--muted-foreground)" fontSize={12}
                formatter={value => (Number(value) ? formatCount(Number(value)) : "")} />
            )}
          </Bar>
        </BarChart>
      </ObsChart>
      <p className="text-muted-foreground mt-2 text-xs/4">Click a day to see its runs.</p>
    </Section>
  );
}

function CallBars({ issue, calls, runs, words }: {
  issue: IssueView; calls: NonNullable<IssueDetail["calls"]>; runs: number; words: string;
}) {
  const timedOut = issue.category === "timeout";
  const verb = timedOut ? "timed out" : "failed";
  const failed = calls.failedCalls;
  const typical = calls.typicalMs;
  // The slowest tenth adds nothing when it reads the same as a typical call.
  const slow = calls.slowMs != null && (typical == null || formatDuration(calls.slowMs) !== formatDuration(typical)) ? calls.slowMs : null;
  const bars = [
    { label: "Typical call", ms: typical, fill: TONES.ink },
    { label: "Slowest 10% that finished", ms: slow, fill: TONES.strong },
    { label: `${plural(failed, "call")} ${verb}`, ms: calls.failedTypicalMs, fill: TONES.error },
  ].filter((bar): bar is typeof bar & { ms: number } => bar.ms != null);
  const scale = Math.max(1, ...bars.map(bar => bar.ms)) * 1.1;
  const { failedTypicalMs: cut, failedMinMs: min, failedMaxMs: max } = calls;
  // Timeouts that all end at about the same time were cut off there: say so instead of showing a duration.
  const limit = cut != null && min != null && max != null && min >= cut * 0.9 && max <= cut * 1.1 ? cut : undefined;
  return (
    <>
      <p className="text-sm/5">
        {formatCount(failed)} of {formatCount(calls.okCalls + failed)} <code className="font-mono text-xs">{issue.toolName}</code> calls {verb} across {plural(runs, "run")} {words}.
        {typical != null && ` A typical call takes ${formatDuration(typical)}.`}
      </p>
      {/* How long calls take only explains a timeout. */}
      {timedOut && bars.length > 0 && (
        <div className={cn("relative mt-4", limit && "pt-6")}>
          {limit && (
            <div aria-hidden="true" className="pointer-events-none absolute inset-y-0"
              style={{ left: `calc(184px + (100% - 240px) * ${limit / scale})` }}>
              <span className="text-muted-foreground absolute top-0 -translate-x-1/2 text-xs/4 whitespace-nowrap">Gives up at {formatDuration(limit)}</span>
              <span className="border-foreground absolute top-5 bottom-0 border-l border-dashed" />
            </div>
          )}
          {bars.map(bar => (
            <div key={bar.label} className="grid h-[30px] grid-cols-[172px_minmax(0,1fr)_44px] items-center gap-3 text-[13px]/[18px]">
              <span className="text-muted-foreground truncate">{bar.label}</span>
              <span className="bg-border relative h-2.5">
                <span className="absolute inset-y-0 left-0" style={{ width: `${(bar.ms / scale) * 100}%`, background: bar.fill }} />
              </span>
              <span className="text-right tabular-nums">{formatDuration(bar.ms)}</span>
            </div>
          ))}
        </div>
      )}
      {timedOut && limit && (
        <p className="text-muted-foreground mt-3 text-[13px]/[18px]">
          We can't see how long those {plural(failed, "call")} would have taken: each one is cut off at {formatDuration(limit)}.
        </p>
      )}
    </>
  );
}

function WhatFailed({ issue, detail, loading, runs, words }: {
  issue: IssueView; detail?: IssueDetail; loading: boolean; runs: number; words: string;
}) {
  const tool = issue.layer === "tool" && !!issue.toolName;
  if (!tool && !issue.silent) return null;
  if (loading) return <Section title="What failed"><Lines /></Section>;
  const calls = tool && detail?.calls && detail.calls.failedCalls > 0 ? detail.calls : undefined;
  if (!calls && !issue.silent) return null;
  return (
    <Section title="What failed">
      {calls && <CallBars issue={issue} calls={calls} runs={runs} words={words} />}
      {issue.silent && (
        <p className={cn("text-muted-foreground text-sm/5", calls && "mt-4")}>
          These runs finished anyway, so they count as successes. Open an example to see what the agent told the person
          after the step failed.
        </p>
      )}
    </Section>
  );
}

function WhatHelps({ limit }: { limit?: number | null }) {
  return (
    <Section title="What helps">
      <p className="text-sm/5">
        {limit != null
          ? `Runs wait when more sessions are busy than your limit of ${formatCount(limit)} at the same time.`
          : "Runs wait when more sessions are busy than your limit at the same time."}
      </p>
      <div className="mt-3 flex flex-wrap items-center gap-x-4 gap-y-2 text-[13px]/5">
        <Button variant="outline" size="sm" render={<Link to="settings/billing" />}>Raise your limit</Button>
        <a href={`mailto:${SUPPORT}`} className={cn(inlineLinkStyle, "focus-visible:ring-ring focus-visible:ring-offset-background outline-none focus-visible:ring-2 focus-visible:ring-offset-2")}>
          Need more? Contact us
        </a>
      </div>
    </Section>
  );
}

const statusWords: Record<string, string> = {
  failed: "Failed", completed: "Finished", cancelled: "Stopped", input_required: "Waiting",
};

/** "Failed · Today, 2:58 PM": only a failed run gets the red square. */
function RunEnded({ status, at }: { status: string; at: number }) {
  const word = statusWords[status] ?? status.charAt(0).toUpperCase() + status.slice(1).replaceAll("_", " ");
  const words = <span className="text-muted-foreground"><span className="text-foreground">{word}</span> · {formatDayLabel(at)}, {formatClock(at)}</span>;
  return status === "failed" ? <StatusDot tone="error">{words}</StatusDot> : <span className="text-[13px]/5">{words}</span>;
}

function Example({ issue, example }: { issue: IssueView; example: IssueExample }) {
  // The issue's own detail sits at the top of the drawer: repeat only a summary that says something else.
  const summary = example.summary && example.summary !== issue.detail.map(part => part.text).join("")
    ? markTool(example.summary, issue.toolName) : undefined;
  const who = [example.person, example.agent].filter(Boolean).join(" · ");
  return (
    <div className="bg-card divide-y border">
      {who && <p className="text-muted-foreground truncate px-3.5 py-2.5 text-[13px]/[18px]">{who}</p>}
      {summary && <p className="px-3.5 py-3.5 text-sm/5 break-words"><Parts parts={summary} /></p>}
      <div className="flex min-h-11 items-center justify-between gap-3 px-3.5 text-[13px]/5">
        <RunEnded status={example.status} at={example.at} />
        <span className="inline-flex shrink-0 items-center gap-1">
          <InlineLink onClick={() => openDrawer("run", example.runId)}>Open run</InlineLink>
          <ArrowRight aria-hidden="true" className="size-3.5" />
        </span>
      </div>
    </div>
  );
}

function Examples({ issue, detail, loading }: { issue: IssueView; detail?: IssueDetail; loading: boolean }) {
  const [which, setWhich] = useState<"Latest" | "First">("Latest");
  if (loading) return <Section title="Examples"><Skeleton className="h-[132px] w-full" /></Section>;
  const { latest, first } = detail ?? {};
  if (!latest) return null;
  const both = !!first && first.runId !== latest.runId;
  return (
    <Section title="Examples">
      {both && (
        <ToggleGroup size="sm" value={[which]} onValueChange={value => setWhich(value[0] as typeof which)} aria-label="Example" className="mb-3">
          <ToggleGroupItem value="Latest">Latest</ToggleGroupItem>
          <ToggleGroupItem value="First">First</ToggleGroupItem>
        </ToggleGroup>
      )}
      <Example issue={issue} example={both && which === "First" ? first! : latest} />
    </Section>
  );
}

function WhereItShowsUp({ detail, loading }: { detail?: IssueDetail; loading: boolean }) {
  if (loading) return <Section title="Where it shows up"><Lines count={3} /></Section>;
  const agents = detail?.agents.filter(row => row.agent) ?? [];
  const models = detail?.models.filter(row => row.model) ?? [];
  if (!agents.length && !models.length) return null;
  const row = "flex min-h-11 items-center justify-between gap-4 border-b py-2 text-[13px]/5";
  return (
    <Section title="Where it shows up">
      <div className="border-t">
        {agents.map(({ agent, runs }) => (
          <div key={agent} className={row}>
            <span className="min-w-0 truncate"><InlineLink to={`agents/${agent}`}>{agent}</InlineLink></span>
            <span className="tabular-nums">{plural(runs, "run")}</span>
          </div>
        ))}
        {models.map(({ model, runs }) => (
          <div key={model} className={row}>
            <span className="min-w-0 truncate"><span className="text-muted-foreground">Model</span> <code className="font-mono text-xs">{model}</code></span>
            <span className="tabular-nums">{plural(runs, "run")}</span>
          </div>
        ))}
      </div>
    </Section>
  );
}

function StatusLine({ issue, detail }: { issue: IssueView; detail?: IssueDetail }) {
  const sep = <span aria-hidden="true" className="text-placeholder text-[13px]/5">·</span>;
  const agents = detail?.agents.filter(row => row.agent) ?? [];
  return (
    <>
      <IssueStatusDot status={issue.status} align={false} />
      {issue.silent && <>{sep}<span className="text-[13px]/5 font-medium">Silent failure</span></>}
      {sep}<span className="text-muted-foreground text-[13px]/5">{issue.kind}</span>
      {agents.slice(0, 3).map(({ agent }) => (
        <Fragment key={agent}>{sep}<span className="text-[13px]/5"><InlineLink to={`agents/${agent}`}>{agent}</InlineLink></span></Fragment>
      ))}
      {agents.length > 3 && <span className="text-muted-foreground text-[13px]/5">+{agents.length - 3} more</span>}
    </>
  );
}

function QueueLimit() {
  const limit = useLimits().data?.concurrentSessions.limit;
  return limit != null
    ? <>More sessions were busy than your limit of {formatCount(limit)}, so new runs waited for a free slot.</>
    : <>More sessions were busy than your limit, so new runs waited for a free slot.</>;
}

function QueueHelps() {
  return <WhatHelps limit={useLimits().data?.concurrentSessions.limit} />;
}

/** How the range's affected runs ended: ": 141 failed, 2 finished", ": all finished". */
function ended({ silent, runs, failedRuns, finishedRuns }: IssueView) {
  if (silent) return finishedRuns === runs ? ": all finished" : `: ${formatCount(finishedRuns)} finished`;
  return failedRuns && finishedRuns ? `: ${formatCount(failedRuns)} failed, ${formatCount(finishedRuns)} finished` : "";
}

function Found({ state, list, issue }: { state: HomeState; list: IssueList; issue: IssueView }) {
  const scope = useScope(state, list, issue)!;
  const detail = useIssueDetail({ since: scope.since, until: scope.until, issue: issueRef(issue), agent: state.agent });
  const data = detail.data;
  const loading = detail.loading;
  const queue = issue.source === "queue";
  // Two lines: how many runs and what they cost, then when it was first and last seen.
  const facts = queue ? [
    `${plural(scope.runs, "run")} waited ${scope.words}`,
    data?.waits?.averageMs != null && `average wait ${formatElapsed(data.waits.averageMs)}`,
    data?.waits?.longestMs != null && `longest ${formatElapsed(data.waits.longestMs)}`,
  ] : [
    `${plural(scope.runs, "run")} ${scope.words}${scope.day ? "" : ended(issue)}`,
    (data?.failedRunSpend ?? 0) > 0 && `${formatSpend(data!.failedRunSpend!)} on failed runs`,
  ];
  const seen = [firstSeen(issue.firstSeen), `Last seen ${formatAgo(issue.lastSeen)}`];
  const runs = new URLSearchParams({ issue: issue.key, since: String(scope.since), until: String(scope.until) });
  if (state.agent) runs.set("agent", state.agent);
  return (
    <ObsDrawer
      title={issue.titleText}
      status={<StatusLine issue={issue} detail={data} />}
      meta={
        <>
          <p className="text-foreground text-[15px]/[22px] [&_code]:text-[13px]">
            {queue ? <QueueLimit /> : <Parts parts={issue.detail} />}
          </p>
          <p className="mt-1">{facts.filter(Boolean).join(" · ")}</p>
          <p>{seen.join(" · ")}</p>
          {scope.day && (
            <Button size="sm" variant="outline" className="bg-card dark:bg-card hover:border-strong mt-3 font-normal" onClick={() => state.clear("day")}>
              Showing {formatDayLabel(scope.day)}
              <span className="sr-only">, clear</span>
              <X className="text-muted-foreground group-hover/button:text-foreground size-3" />
            </Button>
          )}
        </>
      }
      actions={
        <>
          <CopyAsPrompt prompt={promptFor(issue, state, scope.day)} variant="default" />
          <Button variant="outline" onClick={() => openDrawer("runs", runs.toString())}><List />See {plural(scope.runs, "run")}</Button>
          <IssueStateActions issue={issue} />
        </>
      }
    >
      <AffectedRuns issue={issue} list={list} state={state} />
      {!queue && <WhatFailed issue={issue} detail={data} loading={loading} runs={scope.runs} words={scope.words} />}
      {queue && <QueueHelps />}
      {!queue && <Examples issue={issue} detail={data} loading={loading} />}
      <WhereItShowsUp detail={data} loading={loading} />
    </ObsDrawer>
  );
}

export function IssueDrawer({ value }: { value: string }) {
  const state = useHomeState();
  const list = useIssueList({ days: state.window.days, agent: state.agent });
  const data = list.data;
  const issue = data && (data.issues.find(issue => issue.key === value) ?? data.oneOffs.find(issue => issue.key === value));
  if (data && issue) return <Found state={state} list={data} issue={issue} />;
  if (list.loading) {
    return (
      <ObsDrawer title="Issue" meta={<div className="mt-2 space-y-2"><Skeleton className="h-5 w-3/4" /><Skeleton className="h-4 w-1/2" /><Skeleton className="h-4 w-1/3" /></div>}>
        <Skeleton className="h-[140px] w-full" />
      </ObsDrawer>
    );
  }
  let body: ReactNode;
  if (list.unavailable) {
    body = <>This issue can't load right now. <InlineLink onClick={list.reload}>Try again</InlineLink></>;
  } else if (list.error) {
    body = <>We couldn't load this issue. <InlineLink onClick={list.reload}>Try again</InlineLink></>;
  } else {
    body = (
      <>
        This issue didn't happen {rangeWords(state.range)}.
        {state.range !== "30d" && <> <InlineLink onClick={() => state.setRange("30d")}>Show the last 30 days</InlineLink></>}
      </>
    );
  }
  return <ObsDrawer title="Issue"><p className="text-muted-foreground text-sm/5">{body}</p></ObsDrawer>;
}
