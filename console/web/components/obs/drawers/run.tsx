import { useMemo, useState } from "react";
import { ArrowRight, ChevronDown, ChevronRight } from "lucide-react";
import { CopyAsPrompt } from "@/components/obs/copy-as-prompt";
import { ObsDrawer } from "@/components/obs/drawer";
import { inlineLinkStyle, InlineLink } from "@/components/obs/inline-link";
import { Button } from "@/components/ui/button";
import { Collapsible, CollapsibleContent } from "@/components/ui/collapsible";
import { Skeleton } from "@/components/ui/skeleton";
import { isAnalyticsUnavailable, listSteps } from "@/lib/client/analytics";
import { useIssueList } from "@/lib/client/issues";
import { useMe } from "@/lib/client/me";
import { useRead } from "@/lib/client/request";
import { knownRun, locateRun, requiresRunSession, useRun, useRunErrors, useRunMessages } from "@/lib/client/runs";
import { getSession } from "@/lib/client/sessions";
import type { RunStepError, SessionRun } from "@/lib/client/types";
import { openDrawer } from "@/lib/drawers";
import { useHomeState } from "@/lib/home-state";
import { routeFor } from "@/lib/nav";
import { Link, usePath } from "@/lib/router";
import { formatClock, formatCount, formatDayLabel, formatPercent, formatRunCost } from "@/lib/time-words";
import { cn } from "@/lib/utils";
import { formatStepTook, formatTook, fromRun, runReason } from "./run-list";
import { buildRunSteps, type RunSteps, type StepRow } from "./run-steps";
import { RunStatusWord } from "./run-table";
import {
  ActionsSkeleton, Code, DrawerMessage, DrawerSkeleton, Dots, MetaSkeleton, promptLead, RetryButton, whenPhrase,
} from "./shared";

const OPEN = new Set(["queued", "running", "input_required"]);
const TITLE_MAX = 90;
const LIVE_MS = 5_000;
const cut = (text: string, max: number) => text.length > max ? text.slice(0, max - 1).trimEnd() + "…" : text;
const layerWords: Record<string, string> = {
  api: "API error", admission: "Queued", model: "Model error", tool: "Tool error", harness: "Run error", delivery: "Delivery error",
};

export function RunDrawer({ value: runId }: { value: string }) {
  const path = usePath();
  const route = routeFor(path, { preview: true });
  const onSession = route.page === "session" ? route.id : undefined;
  const known = knownRun(runId);
  // Quick find can open a run from another session over the current one.
  const direct = known?.sessionId ?? (requiresRunSession ? onSession : undefined);
  const located = useRead(locateRun, runId, {}, !!requiresRunSession && !direct);
  const owner = direct ?? located.data?.sessionId;
  const query = owner ? { session: owner, run: runId } : requiresRunSession ? undefined : { run: runId };

  const [live, setLive] = useState(false);
  const read = useRun(query, { pollMs: live ? LIVE_MS : undefined });
  const run = read.data;
  const session = run?.sessionId ?? owner;
  if (run && OPEN.has(run.status) !== live) setLive(OPEN.has(run.status));
  const detail = useRead(getSession, session ?? "", {}, !!session);
  const messages = useRunMessages(run && session ? { session, run: runId, historyAfter: run.historyAfter } : undefined,
    { pollMs: live ? LIVE_MS : undefined });
  // Steps and errors reach analytics after a run ends; their window stays fixed so reads don't repeat.
  const bounds = run?.endedAt ? { since: run.startedAt - 60_000, until: run.endedAt + 15 * 60_000 } : undefined;
  const steps = useRead(listSteps, { runId, limit: 200, since: bounds?.since ?? 0, until: bounds?.until ?? 0 }, {}, !!bounds);
  const errors = useRunErrors(bounds ? { runId, ...bounds } : undefined);
  const me = useMe();

  // A partial price list would attribute the missing calls to running time.
  const partial = !!(steps.data?.cut || steps.data?.truncated || steps.data?.coverage.truncated);
  const model = useMemo(() => run && buildRunSteps({
    run, actor: run.actor, steps: partial ? undefined : steps.data?.steps, messages: messages.data ?? [],
  }), [run, steps.data, partial, messages.data]);

  const notFound = (!direct && located.data === null) || read.error?.status === 404;
  if (notFound) {
    return (
      <ObsDrawer title="Run not found">
        <DrawerMessage>
          {direct ? <>No run <Code>{runId}</Code> in this session. It may have been deleted with its session.</>
            : <>No finished run has the ID <Code>{runId}</Code>. A run shows up here a few minutes after it ends.</>}
        </DrawerMessage>
      </ObsDrawer>
    );
  }
  if (located.error && isAnalyticsUnavailable(located.error)) {
    return (
      <ObsDrawer title="Can't open this run right now">
        <DrawerMessage action={<RetryButton onClick={() => void located.reload()} />}>
          A link with only a run ID, like <Code>{runId}</Code>, needs analytics to find the run, and analytics isn't available
          right now. Opening the run from its session or its customer still works.
        </DrawerMessage>
      </ObsDrawer>
    );
  }
  const failed = read.error ?? (located.error && !located.data ? located.error : undefined);
  if (failed) {
    return (
      <ObsDrawer title="Couldn't load this run">
        <DrawerMessage action={<RetryButton onClick={() => void (read.error ? read.reload() : located.reload())} />}>
          Something went wrong on our side. Try again in a moment.
        </DrawerMessage>
      </ObsDrawer>
    );
  }
  if (!run || !model || (messages.loading && !messages.data)) {
    return (
      <ObsDrawer title="Run" status={<Skeleton aria-hidden="true" className="h-3 w-24 rounded-none" />} meta={<MetaSkeleton />} actions={<ActionsSkeleton />}>
        <DrawerSkeleton rows={5} heading />
      </ObsDrawer>
    );
  }

  const agent = detail.data?.agent ?? known?.run?.agent;
  const person = run.actor || known?.run?.personId;
  const personValue = known?.run?.personId || run.actor;
  const title = model.title ? cut(model.title, TITLE_MAX) : `Run on ${agent ?? "an agent"}, ${when(run.startedAt)}`;
  const { inputTokens, outputTokens, cacheReadTokens = 0 } = run.usage;
  const cached = inputTokens > 0 && cacheReadTokens > 0 ? ` (${formatPercent(cacheReadTokens / inputTokens)} cached)` : "";
  const prompt = `${promptLead(me.data?.name)} run ${runId}${session ? ` in session ${session}` : ""}${person ? ` for ${person}` : ""}. `
    + "Walk me through each step, say where it went wrong and why, and what it cost.";
  const issues = uniqueIssues(errors.data);
  // The same words the lists use for this run.
  const reason = runReason({
    ...(known?.run ? fromRun(known.run) : {
      id: runId, sessionId: session ?? "", agent: agent ?? "", personId: "", actor: run.actor ?? "", startedAt: run.startedAt,
      durationMs: model.durationMs, costUsd: run.usage.costUsd, errorCode: run.error?.code ?? null,
      errorCategory: steps.data?.steps.find(step => step.kind === "tool" && !step.ok)?.errorCategory || null,
      errorSummary: run.error?.message ?? null,
      failedTools: [...new Set(run.toolSteps.filter(step => !step.ok).map(step => step.name))],
    }),
    status: run.status,
  });

  return (
    <ObsDrawer
      title={title}
      status={(
        <span className="inline-flex flex-wrap items-center text-[13px]/5">
          <RunStatusWord status={run.status} />
          {reason && <><span aria-hidden="true" className="text-muted-foreground/60 px-1.5">·</span><span className="text-muted-foreground">{reason}</span></>}
        </span>
      )}
      meta={(
        <>
          <div>
            <Dots>{[
              person && (personValue ? <InlineLink key="p" onClick={() => openDrawer("person", personValue)}>{person}</InlineLink> : person),
              agent, when(run.startedAt),
              model.durationMs !== null ? formatTook(model.durationMs) : "Running for " + formatTook(Date.now() - run.startedAt),
            ]}</Dots>
          </div>
          <div className="text-foreground mt-0.5">
            <Dots>{[
              `${tokens(inputTokens)} input${cached}`, `${tokens(outputTokens)} output`,
              model.modelCalls !== null && `${model.modelCalls} model ${model.modelCalls === 1 ? "call" : "calls"}`,
              formatRunCost(run.usage.costUsd),
              <span key="id" className="text-muted-foreground font-mono text-xs/5 select-all">{runId}</span>,
            ]}</Dots>
          </div>
        </>
      )}
      actions={(
        <>
          <CopyAsPrompt prompt={prompt} variant="default" />
          {session && session !== onSession && (
            <Button variant="outline" render={<Link to={`sessions/${encodeURIComponent(session)}#${encodeURIComponent(runId)}`} />}>
              Open session <ArrowRight />
            </Button>
          )}
        </>
      )}
    >
      {run.status === "input_required" && (
        <p className="text-muted-foreground -mt-4 mb-6 text-[13px]/5">
          This run is paused until someone answers it. Answer it from its session.
        </p>
      )}
      {issues.length > 0 && <RunIssues issues={issues} />}
      <Steps model={model} run={run} stepsError={steps.error} partial={partial} stepsLoading={steps.loading} live={live}
        quote={!!model.title && model.title.length > TITLE_MAX} />
    </ObsDrawer>
  );
}

const compact = new Intl.NumberFormat("en-US", { notation: "compact", maximumFractionDigits: 1 });
const tokens = (n: number) => compact.format(n);
const tokensWord = tokens;

function when(ts: number) {
  return `${formatDayLabel(ts)}, ${formatClock(ts)}`;
}

function uniqueIssues(errors?: RunStepError[]) {
  const seen = new Map<string, RunStepError>();
  for (const error of errors ?? []) if (error.issueKey && !seen.has(error.issueKey)) seen.set(error.issueKey, error);
  return [...seen.values()];
}

// Subscribe only for runs that have issues. The shared list also holds
// one-offs and the distinct count for the day picked on Home.
function RunIssues({ issues }: { issues: RunStepError[] }) {
  const { window, agent, day } = useHomeState();
  const { data } = useIssueList({ days: window.days, agent, pickedDay: day });
  const sizes = new Map(data && [...data.issues, ...data.oneOffs].map(issue => [issue.key, issue.runsShown]));
  return (
    <div className="mb-8 space-y-2">
      {issues.map(issue => {
        const n = sizes.get(issue.issueKey);
        const size = n === undefined ? undefined : `${formatCount(n)} ${n === 1 ? "run" : "runs"} ${whenPhrase(window)}`;
        return <PartOf key={issue.issueKey} issue={issue} size={size} />;
      })}
    </div>
  );
}

/** The one issue this run counts toward. Issues are raised only in Issues; a run links to its issue. */
function PartOf({ issue, size }: { issue: RunStepError; size?: string }) {
  return (
    <button type="button" onClick={() => openDrawer("issue", issue.issueKey)}
      className="group bg-card hover:bg-muted/60 focus-visible:ring-ring flex min-h-11 w-full cursor-pointer items-center gap-3 border px-3 py-2.5 text-left text-[13px]/5 outline-none focus-visible:ring-2">
      <span className="min-w-0 flex-1 truncate">
        <span className="text-muted-foreground">Part of </span>
        <span className={cn(inlineLinkStyle, "group-hover:decoration-foreground text-sm/5 font-medium")}>{issue.summary || layerWords[issue.layer] || "an issue"}</span>
      </span>
      {size && <span className="text-muted-foreground shrink-0">{size}</span>}
      <ChevronRight className="text-muted-foreground size-4 shrink-0" />
    </button>
  );
}

const GRID = "grid grid-cols-[minmax(0,1fr)_minmax(0,168px)_56px_72px] items-start gap-x-4";

function Steps({ model, run, stepsError, partial, stepsLoading, live, quote }: {
  model: RunSteps; run: SessionRun; stepsError?: unknown; partial: boolean; stepsLoading: boolean; live: boolean; quote: boolean;
}) {
  const timed = model.timed;
  // Only the first failure opens by itself; a retry that failed the same way stays one click away.
  const firstFailure = model.rows.find(row => row.failed && row.kind === "tool")?.key;
  const span = model.durationMs ?? Math.max(1, Date.now() - run.startedAt);
  const ended = run.endedAt ?? Date.now();
  const note = live ? "Step times and costs appear a few minutes after the run ends."
    : stepsLoading ? undefined
    : partial || isAnalyticsUnavailable(stepsError) ? "Step times and costs aren't available right now. These steps are from the conversation."
    : stepsError ? "Step times and costs couldn't load. These steps are from the conversation."
    : !timed && Date.now() - ended < 15 * 60_000 ? "Step times and costs appear a few minutes after a run ends."
    : !timed ? "No step times were recorded for this run. These steps are from the conversation." : undefined;
  return (
    <section aria-labelledby="run-steps">
      <h3 id="run-steps" className="mb-3 text-[15px]/[22px] font-semibold">Steps</h3>
      {note && <p className="text-muted-foreground -mt-1 mb-3 text-[13px]/5">{note}</p>}
      <div className="bg-card border">
        {timed && (
          <div className={cn(GRID, "text-muted-foreground bg-muted/40 h-10 items-center border-b px-3 text-xs/4")}>
            <span>Step</span>
            <span>0 to {formatTook(span)}</span>
            <span className="text-right">Took</span>
            <span className="text-right">Cost</span>
          </div>
        )}
        <ol>
          {model.rows.map(row => (
            <Step key={row.key} row={row.kind === "person" && !quote ? { ...row, text: undefined } : row}
              span={span} timed={timed} open={row.key === firstFailure} />
          ))}
        </ol>
        {timed && (
          <div className={cn(GRID, "bg-muted/40 items-center px-3 py-2.5 text-[13px]/5")}>
            <span className="text-muted-foreground col-span-2 min-w-0 truncate">
              <Dots>{[
                model.modelCalls !== null && model.modelCostUsd !== null && `${model.modelCalls} model ${model.modelCalls === 1 ? "call" : "calls"} ${formatRunCost(model.modelCostUsd)}`,
                model.toolCostUsd ? `tools ${formatRunCost(model.toolCostUsd)}` : undefined,
                // What's left of the run's cost once each step's own charge is counted.
                model.runningCostUsd !== null && `${run.totals?.reconciles ? "running time" : "other charges"} ${formatRunCost(model.runningCostUsd)}`,
              ]}</Dots>
            </span>
            <span className="text-right font-medium tabular-nums">{model.durationMs !== null ? formatTook(model.durationMs) : ""}</span>
            <span className="text-right font-medium tabular-nums">{formatRunCost(model.totalCostUsd)}</span>
          </div>
        )}
      </div>
    </section>
  );
}

const kindWords = { person: "Person", model: "Model call", tool: "Tool", reply: "Reply" } as const;

function Step({ row, span, timed, open: openAtFirst }: { row: StepRow; span: number; timed: boolean; open: boolean }) {
  // Details add only what the line above doesn't already say.
  const error = row.error && row.error !== row.text ? row.error : undefined;
  const result = !row.failed && row.result && row.result.split(/\r?\n/, 1)[0] !== row.text?.replace(/…$/, "") ? row.result : undefined;
  const tokens = row.kind === "model" && row.tokens && (row.tokens.input || row.tokens.output) ? row.tokens : undefined;
  const details = row.input || error || result || tokens || row.errorDetail;
  const [open, setOpen] = useState(openAtFirst);
  const name = (
    <span className="flex min-w-0 items-baseline gap-2 text-[13px]/5">
      <span aria-hidden="true" className={cn("size-2 shrink-0 translate-y-px", row.failed ? "bg-destructive" : row.kind === "person" || row.kind === "reply" ? "bg-foreground" : "bg-muted-foreground")} />
      <span className="text-muted-foreground shrink-0">{row.retry ? "Retry" : kindWords[row.kind]}</span>
      {row.name && <span className={cn("min-w-0 truncate", row.kind === "person" ? "" : "font-mono text-xs/5")}>{row.name}</span>}
      {details && <ChevronDown aria-hidden="true" className={cn("text-muted-foreground ml-auto size-3.5 shrink-0 self-center transition-transform duration-150 motion-reduce:transition-none", open && "rotate-180")} />}
    </span>
  );
  const text = row.text && (
    <span className={cn("block pl-4 text-[13px]/5 break-words",
      row.textTone === "error" ? "text-destructive" : row.textTone === "ink" ? "text-foreground" : "text-muted-foreground")}>
      {row.text}
    </span>
  );
  // The person's message and the reply have no time of their own, so their words take the timeline's room too.
  const words = row.kind === "person" || row.kind === "reply";
  const numbers = timed && (
    <>
      {row.durationMs !== undefined && row.offsetMs !== undefined
        ? <Bar offset={row.offsetMs} duration={row.durationMs} span={span} tone={row.failed ? "bad" : "step"} />
        : !words && <span />}
      <span className="text-right text-[13px]/5 tabular-nums">{row.durationMs !== undefined ? formatStepTook(row.durationMs) : <Dash />}</span>
      <span className="text-right text-[13px]/5 tabular-nums">{stepCost(row)}</span>
    </>
  );
  const head = (
    <>
      <span className={cn("min-w-0", timed && words && "col-span-2")}>{name}{text}</span>
      {numbers}
    </>
  );
  if (!details) {
    return <li className={cn(timed ? GRID : "block", "border-b px-3 py-3")}>{head}</li>;
  }
  return (
    <li className="border-b">
      <Collapsible open={open} onOpenChange={setOpen}>
        <button type="button" aria-expanded={open} onClick={() => setOpen(!open)}
          className={cn(timed ? GRID : "block", "hover:bg-muted/60 focus-visible:ring-ring w-full cursor-pointer px-3 py-3 text-left outline-none focus-visible:ring-2 focus-visible:ring-inset")}>
          {head}
        </button>
        <CollapsibleContent>
          <div className="px-3 pb-3 pl-7">
            <dl className="bg-background border px-3 py-2 font-mono text-xs/5">
              {tokens && <IoLine label="tokens" value={`${tokensWord(tokens.input)} input${tokens.cached ? ` (${tokensWord(tokens.cached)} cached)` : ""} · ${tokensWord(tokens.output)} output`} />}
              {row.input && <IoLine label="input" value={row.input} />}
              {error && <IoLine label="error" value={error} />}
              {row.errorDetail && <IoLine label="code" value={row.errorDetail} />}
              {result && <IoLine label="result" value={result} />}
            </dl>
          </div>
        </CollapsibleContent>
      </Collapsible>
    </li>
  );
}

/** Short JSON reads best on one line, as the agent sent it. */
function oneLine(value: string) {
  try {
    const compact = JSON.stringify(JSON.parse(value));
    if (compact.length <= 72) return compact.replace(/^([{[])/, "$1 ").replace(/([}\]])$/, " $1").replace(/":/g, '": ').replace(/,"/g, ', "');
  } catch {}
  return value;
}

function IoLine({ label, value }: { label: string; value: string }) {
  value = oneLine(value);
  return (
    <div className="grid grid-cols-[52px_minmax(0,1fr)] gap-2">
      <dt className="text-muted-foreground">{label}</dt>
      <dd className="max-h-48 overflow-auto break-words whitespace-pre-wrap">{value}</dd>
    </div>
  );
}

function Dash() {
  return <span className="text-muted-foreground"><span aria-hidden="true">–</span><span className="sr-only">None</span></span>;
}

function stepCost(row: StepRow) {
  if (row.costStatus === "pending") return <span className="text-muted-foreground">Pending</span>;
  if (row.costUsd === undefined || row.costStatus === "unpriced" || row.costUsd === 0) return <Dash />;
  return (row.costStatus === "estimated" ? "≈ " : "") + formatRunCost(row.costUsd);
}

function Bar({ offset, duration, span, tone }: { offset: number; duration: number; span: number; tone: "step" | "bad" | "all" }) {
  const left = Math.min(100, Math.max(0, (100 * offset) / span));
  const width = Math.min(100 - left, (100 * duration) / span);
  return (
    <span aria-hidden="true" className="relative mt-2 block h-1.5">
      <span className="bg-border absolute inset-x-0 top-1/2 h-px" />
      <span className={cn("absolute inset-y-0 min-w-0.5",
        tone === "bad" ? "bg-destructive" : tone === "all" ? "bg-foreground/25" : "bg-muted-foreground")}
        style={{ left: `${left}%`, width: `${width}%` }} />
    </span>
  );
}
