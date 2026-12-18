import { Fragment, useMemo, useState, type ReactNode } from "react";
import { ChevronRight, List, X } from "lucide-react";
import { Bar, BarChart, Cell, LabelList, XAxis, YAxis } from "recharts";
import { Button } from "@/components/ui/button";
import { ChartTooltip } from "@/components/ui/chart";
import { Skeleton } from "@/components/ui/skeleton";
import { useActorNames, useIssue, useIssueDetail, useIssueList } from "@/lib/client/issues";
import { useLimits } from "@/lib/client/limits";
import { useRecordedRuns, useRun } from "@/lib/client/runs";
import type { Issue, IssueDetail, IssueExample, IssueState } from "@/lib/client/types";
import { openDrawer } from "@/lib/drawers";
import { useHomeState, type HomeState } from "@/lib/home-state";
import { issueRef, shownStatus, type IssueList, type IssueView } from "@/lib/issue-model";
import { IssueStateActions } from "@/pages/home/issues/state";
import { Link } from "@/lib/router";
import {
  formatAgo, formatClock, formatCount, formatDayLabel, formatDayRange, formatElapsed, formatSpend,
} from "@/lib/time-words";
import { cn } from "@/lib/utils";
import { ChartTooltipLine, ObsChart, TONES, barProps, xAxisProps } from "../chart";
import { CopyAsPrompt } from "../copy-as-prompt";
import { ObsDrawer } from "../drawer";
import { InlineLink, inlineLinkStyle } from "../inline-link";
import { dayBounds, dayStart, IssueStatusDot, markTool, Parts, rangeWords } from "../issue-table";
import { openRuns } from "./runs-filter";
import { StatusDot } from "../status-dot";

const SUPPORT = "support@camelai.com";
const plural = (n: number, one: string, many = one + "s") => `${formatCount(n)} ${n === 1 ? one : many}`;
/** "Dec 11", or "today" inside a sentence. */
const dayWords = (ms: number) => {
  const label = formatDayLabel(ms);
  return label === "Today" ? "today" : label;
};

/** "9s", "0.4s", "22s", "1.2 min". */
function formatDuration(ms: number) {
  if (ms >= 60_000) return `${(ms / 60_000).toFixed(1).replace(/\.0$/, "")} min`;
  if (ms < 100) return "<0.1s";
  const seconds = ms / 1000;
  return `${seconds >= 10 ? Math.round(seconds) : seconds.toFixed(1).replace(/\.0$/, "")}s`;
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
  const back = issue.status === "Regressed" ? " It was marked resolved and then happened again." : "";
  const id = issue.change?.id ?? issue.key;
  return issue.source === "queue"
    ? `Use the camelRun MCP server to look at why runs waited for a free slot (${id}) in my camelRun account ${when}${only}.${back} Tell me when it happens, which agents it affects, and whether raising my limit would help.`
    : `Use the camelRun MCP server to look into the issue "${issue.titleText}" (${id}) in my camelRun account ${when}${only}.${back} Read a few of its runs, tell me why it happens, and suggest a fix.`;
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
    if (row && !row.earlier) openRuns({ ...dayBounds(row.day, row.day), issue: issue.key, agent: state.agent });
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
  // Said only when runs hit it about twice or more each.
  const perRun = runs ? Math.round(failed / runs) : 0;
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
        {formatCount(failed)} of {formatCount(calls.okCalls + failed)} <code className="font-mono text-xs">{issue.toolName}</code> calls {verb} across {plural(runs, "run")} {words}
        {perRun >= 2 ? `, about ${formatCount(perRun)} a run.` : "."}
        {timedOut && typical != null && ` A typical call takes ${formatDuration(typical)}.`}
      </p>
      {/* How long calls take only explains a timeout. */}
      {timedOut && bars.length > 0 && (
        <div className={cn("relative mt-4", limit && "pt-6")}>
          {limit && (
            <div aria-hidden="true" className="pointer-events-none absolute inset-y-0"
              style={{ left: `calc(184px + (100% - 240px) * ${limit / scale})` }}>
              <span className="text-muted-foreground absolute top-0 -translate-x-1/2 text-xs/4 whitespace-nowrap">All stopped at {formatDuration(limit)}</span>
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

function WhatFailed({ issue, detail, loading, runs, words, handedOff }: {
  issue: IssueView; detail?: IssueDetail; loading: boolean; runs: number; words: string; handedOff: number;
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
          {!handedOff
            ? "These runs finished anyway, so they count as successes."
            : handedOff >= issue.finishedRuns ? "These runs were handed off." : "These runs finished anyway or were handed off."}{" "}
          Open an example to see what the agent told the person after the step failed.
        </p>
      )}
    </Section>
  );
}

function WhatHelps() {
  return (
    <Section title="What helps">
      <p className="text-sm/5">Raising your limit lets these runs start right away.</p>
      <div className="mt-3 flex flex-wrap items-center gap-x-4 gap-y-2 text-[13px]/5">
        <Button variant="outline" size="sm" render={<Link to="settings/billing?from=limit" />}>Raise your limit</Button>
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

/**
 * "■ Failed · Today, 2:58 PM": only a failed run gets the red square. A finished run the API says was handed off reads
 * "Handed off", with its own half-filled square, as everywhere else.
 */
function RunEnded({ status, at, handedOff }: { status: string; at: number; handedOff?: boolean }) {
  const handed = status === "completed" && handedOff === true;
  const word = handed ? "Handed off" : statusWords[status] ?? status.charAt(0).toUpperCase() + status.slice(1).replaceAll("_", " ");
  const words = <span className="text-muted-foreground"><span className="text-foreground">{word}</span> · {formatDayLabel(at)}, {formatClock(at)}</span>;
  if (handed) return <StatusDot tone="handedOff">{words}</StatusDot>;
  return status === "failed" ? <StatusDot tone="error">{words}</StatusDot> : <span className="text-[13px]/5">{words}</span>;
}

/** One example run as a row like the one-offs: which one, who and where, how it ended and when. */
function ExampleRow({ label, issue, example }: { label: string; issue: IssueView; example: IssueExample }) {
  // Whether a finished example was handed off is on its run's record, not in the error rows the examples come from.
  const run = useRun(example.status === "completed" ? { run: example.runId } : undefined);
  // The issue's own detail sits at the top of the drawer: repeat only a summary that says something else.
  const summary = example.summary && example.summary !== issue.detail.map(part => part.text).join("")
    ? markTool(example.summary, issue.toolName) : undefined;
  const who = [example.person, example.agent].filter(Boolean).join(" · ") || "A run";
  return (
    <li className="border-b">
      <button type="button" onClick={() => openDrawer("run", example.runId)}
        className="group hover:bg-secondary focus-visible:ring-ring -mx-3 grid w-[calc(100%+24px)] cursor-pointer grid-cols-[48px_minmax(0,1fr)_auto_14px] items-start gap-x-4 px-3 py-3 text-left text-[13px]/5 outline-none focus-visible:ring-2 focus-visible:ring-inset">
        <span className="text-muted-foreground">{label}</span>
        <span className="min-w-0">
          <span className={cn(inlineLinkStyle, "group-hover:decoration-foreground block truncate")}>{who}</span>
          {summary && <span className="text-muted-foreground mt-0.5 line-clamp-2 [&_code]:text-foreground"><Parts parts={summary} /></span>}
        </span>
        <span className="whitespace-nowrap"><RunEnded status={example.status} at={example.at} handedOff={run.data?.handedOff} /></span>
        <ChevronRight aria-hidden="true" className="text-muted-foreground group-hover:text-foreground mt-[3px] size-3.5" />
      </button>
    </li>
  );
}

function Examples({ issue, detail, loading }: { issue: IssueView; detail?: IssueDetail; loading: boolean }) {
  if (loading) return <Section title="Examples"><Lines count={2} /></Section>;
  const { latest, first } = detail ?? {};
  if (!latest) return null;
  return (
    <Section title="Examples">
      <ul className="border-t">
        <ExampleRow label="Latest" issue={issue} example={latest} />
        {first && first.runId !== latest.runId && <ExampleRow label="First" issue={issue} example={first} />}
      </ul>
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
      <IssueStatusDot status={shownStatus(issue)} align={false} />
      {issue.silent && <>{sep}<span className="text-[13px]/5 font-medium">Silent failure</span></>}
      {sep}<span className="text-muted-foreground text-[13px]/5">{issue.kind}</span>
      {agents.slice(0, 3).map(({ agent }) => (
        <Fragment key={agent}>{sep}<span className="text-[13px]/5"><InlineLink to={`agents/${agent}`}>{agent}</InlineLink></span></Fragment>
      ))}
      {agents.length > 3 && <span className="text-muted-foreground text-[13px]/5">+{agents.length - 3} more</span>}
    </>
  );
}

type Change = NonNullable<Issue["history"]>[number];

/** The API's record, plus this tab's own change when the API hasn't answered for it yet. */
function withLatest(history: Change[] | undefined, latest: IssueView["change"]) {
  if (!history || !latest || latest.version <= (history[history.length - 1]?.version ?? 0)) return history;
  return [...history, { state: latest.state, actor: latest.actor, at: latest.at, version: latest.version }];
}

/** What a manual move back to Open is called: after Ignore it's "Stopped ignoring", otherwise "Reopened". */
const reopenWord = (before?: IssueState) => (before === "ignored" ? "Stopped ignoring" : "Reopened");

function ChangeStatus({ state, first, before }: { state: IssueState; first: boolean; before?: IssueState }) {
  if (state === "regressed") return <StatusDot tone="error">Regressed</StatusDot>;
  if (state === "open" && first) return <StatusDot tone="ink">New</StatusDot>;
  const word = state === "open" ? reopenWord(before) : state === "resolved" ? "Resolved" : "Ignored";
  return <span className="text-muted-foreground inline-flex items-center gap-2 text-[13px]/5"><span aria-hidden="true" className="size-2 shrink-0" />{word}</span>;
}

/** The middle column already says what happened: the words say who, or what only a sentence can. */
function changeWords({ state, actor }: Change, first: boolean, nameOf: (actor: string) => string | undefined) {
  if (state === "regressed") return "Happened again after it was resolved, so it reopened.";
  if (state === "open" && first) return "First seen.";
  const who = nameOf(actor);
  return who ? `By ${who}` : "";
}

/** One record of what happened to the issue, newest first: when it was first seen, resolved, ignored, reopened or came back. */
function History({ history, firstSeen, loading, nameOf }: {
  history?: Change[]; firstSeen: number; loading: boolean; nameOf: (actor: string) => string | undefined;
}) {
  if (loading) return <Section title="History"><Lines count={2} /></Section>;
  if (!history?.length) return null;
  return (
    <Section title="History">
      <ol className="border-t">
        {history.map((change, i) => ({ change, i })).reverse().map(({ change, i }) => {
          // The record starts when the API first saw the issue; the errors can go back further.
          const at = i === 0 && change.state === "open" ? Math.min(change.at, firstSeen) : change.at;
          return (
            <li key={change.version} className="grid min-h-11 grid-cols-[124px_124px_minmax(0,1fr)] items-center gap-x-4 border-b py-2.5 text-[13px]/5">
              <span className="text-muted-foreground tabular-nums">{formatDayLabel(at)}, {formatClock(at)}</span>
              <ChangeStatus state={change.state} first={i === 0} before={history[i - 1]?.state} />
              <span>{changeWords(change, i === 0, nameOf)}</span>
            </li>
          );
        })}
      </ol>
    </Section>
  );
}

function QueueLimit() {
  const limit = useLimits().data?.concurrentSessions.limit;
  return limit != null
    ? <>More sessions were busy than your limit of {formatCount(limit)}, so new runs waited for a free slot.</>
    : <>More sessions were busy than your limit, so new runs waited for a free slot.</>;
}

/**
 * How the range's affected runs ended: ": 141 failed, 2 finished anyway", ": 141 failed, 2 handed off", ": all handed off".
 * Runs a handoff ended are counted as handed off, never as finished: only runs that completed on their own finished.
 */
function ended({ silent, runs, failedRuns, finishedRuns }: IssueView, handedOff: number) {
  const handed = Math.min(handedOff, finishedRuns);
  const finished = finishedRuns - handed;
  const parts = [
    failedRuns && !silent && `${formatCount(failedRuns)} failed`,
    finished && `${formatCount(finished)} finished anyway`,
    handed && `${formatCount(handed)} handed off`,
  ].filter(Boolean);
  if (silent && finishedRuns === runs && parts.length === 1) {
    return finished ? ": all finished anyway" : ": all handed off";
  }
  return silent || (failedRuns && finishedRuns) ? `: ${parts.join(", ")}` : "";
}

/** The drawer's title: the Issues list's words, with the tool name in Geist Mono a step smaller so it sits on the line. */
function TitleParts({ issue }: { issue: IssueView }) {
  return issue.title.map((part, i) => part.code
    ? <code key={i} className="font-mono text-[0.9em]">{part.text}</code>
    : <span key={i}>{part.text}</span>);
}

/**
 * When it was first and last seen, or, once someone has acted on it, what happened: "Regressed Dec 11 · resolved Nov 3 ·
 * last seen 7 min ago". History holds the full record.
 */
function seenWords(issue: IssueView, history: Change[] | undefined, nameOf: (actor: string) => string | undefined): (string | false | undefined)[] {
  const first = `first seen ${dayWords(issue.firstSeen)}`;
  const last = `last seen ${formatAgo(issue.lastSeen)}`;
  const change = issue.change;
  const by = (actor: string) => {
    const who = nameOf(actor);
    return who ? ` by ${who}` : "";
  };
  if (change && issue.status === "Regressed") {
    const resolved = history?.findLast(entry => entry.state === "resolved");
    return [`Regressed ${dayWords(change.at)}`, resolved && `resolved ${dayWords(resolved.at)}${by(resolved.actor)}`, last];
  }
  // As the Resolved and Ignored tabs say it: "4 days ago by Ken Ito".
  if (change && issue.bucket === "resolved") return [`Resolved ${formatAgo(change.at)}${by(change.actor)}`, first, last];
  if (change && issue.bucket === "ignored") return [`Ignored ${formatAgo(change.at)}${by(change.actor)}`, first, last];
  // Moved back to Open by hand: say who, so it doesn't read as untouched.
  if (change && change.state === "open" && change.actor !== "system") {
    const before = history && history.length > 1 ? history[history.length - 2].state : undefined;
    return [`${reopenWord(before)} ${formatAgo(change.at)}${by(change.actor)}`, first, last];
  }
  return [`First seen ${dayWords(issue.firstSeen)}`, last];
}

function Found({ state, list, issue }: { state: HomeState; list: IssueList; issue: IssueView }) {
  const scope = useScope(state, list, issue)!;
  const detail = useIssueDetail({ since: scope.since, until: scope.until, issue: issueRef(issue), agent: state.agent });
  const record = useIssue(issue.change?.id);
  const nameOf = useActorNames();
  const history = withLatest(record.data?.history, issue.change);
  const data = detail.data;
  const loading = detail.loading;
  const queue = issue.source === "queue";
  // Runs a handoff ended completed too, but they were passed to the team: they are counted apart from the finished ones.
  const recorded = useRecordedRuns(queue || scope.day ? undefined : { issue: issue.key, since: scope.since, until: scope.until, agent: state.agent, limit: 1 });
  const handedOff = recorded.data?.handedOff ?? 0;
  // Two lines: how many runs and what they cost, then when it was first and last seen.
  const facts = queue ? [
    `${plural(scope.runs, "run")} waited ${scope.words}`,
    data?.waits?.averageMs != null && `average wait ${formatElapsed(data.waits.averageMs)}`,
    data?.waits?.longestMs != null && `longest ${formatElapsed(data.waits.longestMs)}`,
  ] : [
    `${plural(scope.runs, "run")} ${scope.words}${scope.day ? "" : ended(issue, handedOff)}`,
    (data?.failedRunSpend ?? 0) > 0 && `${formatSpend(data!.failedRunSpend!)} on failed runs`,
  ];
  const seen = seenWords(issue, history, nameOf);
  const runs = { issue: issue.key, since: scope.since, until: scope.until, agent: state.agent };
  const id = issue.change?.id;
  return (
    <ObsDrawer
      label={id && <><span>Issue</span><code className="truncate font-mono text-xs">{id}</code></>}
      title={<TitleParts issue={issue} />}
      titleText={issue.titleText}
      status={<StatusLine issue={issue} detail={data} />}
      meta={
        <>
          <p className="text-foreground text-[15px]/[22px] [&_code]:text-[13px]">
            {queue ? <QueueLimit /> : <Parts parts={issue.detail} />}
          </p>
          <p className="mt-1">{facts.filter(Boolean).join(" · ")}</p>
          {/* A regression's line needs the record for when it was resolved: hold it rather than let it grow. */}
          {issue.status === "Regressed" && record.loading
            ? <Skeleton className="my-0.5 h-4 w-72" />
            : <p>{seen.filter(Boolean).join(" · ")}</p>}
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
          <Button variant="outline" onClick={() => openRuns(runs)}><List />See {plural(scope.runs, "run")}</Button>
          <IssueStateActions issue={issue} />
        </>
      }
    >
      <AffectedRuns issue={issue} list={list} state={state} />
      {!queue && <WhatFailed issue={issue} detail={data} loading={loading} runs={scope.runs} words={scope.words} handedOff={handedOff} />}
      {queue && <WhatHelps />}
      {!queue && <Examples issue={issue} detail={data} loading={loading} />}
      <WhereItShowsUp detail={data} loading={loading} />
      {id && <History history={history} firstSeen={issue.firstSeen} loading={record.loading} nameOf={nameOf} />}
    </ObsDrawer>
  );
}

export function IssueDrawer({ value }: { value: string }) {
  const state = useHomeState();
  const list = useIssueList({ days: state.window.days, agent: state.agent });
  const data = list.data;
  // Opened by its key from the console, or by the API's issue ID ("iss_…" from the top bar, the MCP server or a teammate).
  const match = (issue: IssueView) => issue.key === value || issue.change?.id === value;
  const issue = data && (data.issues.find(match) ?? data.oneOffs.find(match));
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
        {state.range !== "30d" && state.range !== "90d" && <> <InlineLink onClick={() => state.setRange("30d")}>Show the last 30 days</InlineLink></>}
      </>
    );
  }
  return <ObsDrawer title="Issue"><p className="text-muted-foreground text-sm/5">{body}</p></ObsDrawer>;
}
