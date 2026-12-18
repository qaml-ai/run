import { useMemo, useState } from "react";
import { ArrowRight, ChevronDown, ChevronRight } from "lucide-react";
import { CopyAsPrompt } from "@/components/obs/copy-as-prompt";
import { ObsDrawer } from "@/components/obs/drawer";
import { inlineLinkStyle, InlineLink } from "@/components/obs/inline-link";
import { Parts } from "@/components/obs/issue-table";
import { StatusMark } from "@/components/obs/status-dot";
import { Button } from "@/components/ui/button";
import { Collapsible, CollapsibleContent } from "@/components/ui/collapsible";
import { Skeleton } from "@/components/ui/skeleton";
import { isAnalyticsUnavailable, listSteps } from "@/lib/client/analytics";
import { useIssueList } from "@/lib/client/issues";
import { useMe } from "@/lib/client/me";
import { useRead } from "@/lib/client/request";
import { knownRun, locateRun, requiresRunSession, useRun, useRunErrors, useRunMessages } from "@/lib/client/runs";
import { getSession } from "@/lib/client/sessions";
import type { SessionRun } from "@/lib/client/types";
import { openDrawer } from "@/lib/drawers";
import { rangeWindow, useHomeState } from "@/lib/home-state";
import type { TitlePart } from "@/lib/issue-model";
import { routeFor } from "@/lib/nav";
import { Link, usePath } from "@/lib/router";
import { formatClock, formatCount, formatDayLabel, formatPercent, formatRunCost } from "@/lib/time-words";
import { cn } from "@/lib/utils";
import { formatStepTook, formatTook, fromRun, isHandedOff, runReason } from "./run-list";
import { buildRunSteps, type RunSteps, type StepRow } from "./run-steps";
import { RunAgain, RunMenu } from "./run-actions";
import { RunReason, RunStatusWord } from "./run-table";
import {
  ActionsSkeleton, Code, DrawerMessage, DrawerSkeleton, Dots, MetaSkeleton, promptLead, RetryButton, whenPhrase,
} from "./shared";

const OPEN = new Set(["queued", "running", "input_required"]);
const TITLE_MAX = 90;
const LIVE_MS = 5_000;
/** Cut at the last whole word that fits. */
function cut(text: string, max: number) {
  if (text.length <= max) return text;
  // A word that ends right at the limit still fits before the "…".
  const space = text.lastIndexOf(" ", max - 1);
  return (space > max / 2 ? text.slice(0, space) : text.slice(0, max - 1)).replace(/[\s,;:.\-–—]+$/u, "") + "…";
}

export function RunDrawer({ value: runId }: { value: string }) {
  const path = usePath();
  const route = routeFor(path, { preview: true });
  const onSession = route.page === "session" ? route.id : undefined;
  const known = knownRun(runId);
  // Quick find can open a run from another session over the current one. Only the legacy API, which can't look a run
  // up by its ID, takes the session on screen as the run's.
  const direct = known?.sessionId ?? (requiresRunSession ? onSession : undefined);

  const [live, setLive] = useState(false);
  const poll = { pollMs: live ? LIVE_MS : undefined };
  // A pasted link has only the run ID, and v3 finds its session. Only if that fails does analytics look the run up.
  const byId = useRun(direct || requiresRunSession ? undefined : { run: runId }, poll);
  const byIdFailed = !direct && (!!requiresRunSession || (!!byId.error && !byId.data));
  const located = useRead(locateRun, runId, {}, byIdFailed);
  const owner = direct ?? byId.data?.sessionId ?? located.data?.sessionId;
  const inSession = useRun(direct || located.data ? { session: owner!, run: runId } : undefined, poll);
  const read = direct || byIdFailed ? inSession : byId;
  const run = read.data;
  const session = run?.sessionId ?? owner;
  if (run && OPEN.has(run.status) !== live) setLive(OPEN.has(run.status));
  // An indexed-only run is its summary alone: its session or its place in it is gone.
  const kept = !run?.indexedOnly;
  const detail = useRead(getSession, session ?? "", poll, !!session && kept);
  const messages = useRunMessages(run && session && kept ? { session, run: runId, historyAfter: run.historyAfter } : undefined, poll);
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

  const notFound = read.error?.status === 404 || (byIdFailed && located.data === null)
    || (byId.error?.status === 404 && !!located.error && isAnalyticsUnavailable(located.error));
  if (notFound) {
    return (
      <ObsDrawer title="Run not found">
        <DrawerMessage action={!direct && <RetryButton onClick={() => {
          void byId.reload();
          void located.reload();
        }} />}>
          {direct ? <>No run <Code>{runId}</Code> in this session. It may have been deleted with its session.</>
            : <>No run has the ID <Code>{runId}</Code>. Check the link: a run that just started can take a moment to show up.</>}
        </DrawerMessage>
      </ObsDrawer>
    );
  }
  const failed = read.error ?? (byIdFailed && located.error ? located.error : undefined);
  if (failed) {
    return (
      <ObsDrawer title="Couldn't load this run">
        <DrawerMessage action={<RetryButton onClick={() => {
          // A pasted link retries both ways of finding the run.
          if (!byIdFailed) return void read.reload();
          void byId.reload();
          void (located.error ? located.reload() : read.reload());
        }} />}>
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

  const agent = run.agent || detail.data?.agent || known?.run?.agent;
  const person = run.actor || known?.run?.personId;
  const personValue = known?.run?.personId || run.actor;
  const handedOff = run.handedOff ?? known?.run?.handedOff;
  const handed = isHandedOff({ status: run.status, handedOff });
  // Named by what the person asked, in their quotes; without a message, by the person.
  const message = run.title || model.title;
  const said = message && cut(message, TITLE_MAX);
  // A person's words are quoted; a schedule's prompt isn't anyone's.
  const quoted = !!said && !!(run.actor || known?.run?.personId);
  const titleText = said ? (quoted ? `“${said}”` : said) : person ? `Run for ${person}` : `Run on ${agent || "an agent"}, ${when(run.startedAt)}`;
  const title = quoted ? <><span aria-hidden="true" className="-ml-[0.36em]">“</span>{said}<span aria-hidden="true">”</span></> : titleText;
  const { inputTokens, outputTokens, cacheReadTokens = 0 } = run.usage;
  const cached = inputTokens > 0 && cacheReadTokens > 0 ? ` (${formatPercent(cacheReadTokens / inputTokens)} cached)` : "";
  const prompt = `${promptLead(me.data?.name)} run ${runId}${session ? ` in session ${session}` : ""}${person ? ` for ${person}` : ""}. `
    + (handed
      ? "It ended with the agent handing the person to our team. Walk me through each step, say why it handed off, whether it should have, and what it cost."
      : "Walk me through each step, say where it went wrong and why, and what it cost.");
  // What "Run again" sends: the words and files of the messages this run answered, as the agent read them.
  const asked = (messages.data ?? []).filter(message => message.role === "user" && message.runId === runId);
  const again = { prompt: asked.map(message => message.text?.trim()).filter(Boolean).join("\n\n"), files: asked.flatMap(message => message.files ?? []) };
  const settled = run.status === "completed" || run.status === "failed" || run.status === "cancelled";
  const replayable = settled && kept && !detail.error ? detail.data : undefined;
  const issues = [...new Set((errors.data ?? []).map(error => error.issueKey).filter(Boolean))];
  // The same words the lists use for this run. A pasted link learns its failed tools from analytics.
  const failedSteps = steps.data?.steps.filter(step => step.kind === "tool" && !step.ok);
  const listed = known?.run ? fromRun(known.run) : {
    id: runId, sessionId: session ?? "", agent: agent ?? "", personId: "", actor: run.actor ?? "", startedAt: run.startedAt,
    durationMs: model.durationMs, costUsd: run.usage.costUsd, errorCode: run.error?.code ?? null,
    errorCategory: failedSteps?.[0]?.errorCategory || null, errorSummary: run.error?.message || null,
    failedTools: [...new Set(run.toolSteps.length ? run.toolSteps.filter(step => !step.ok).map(step => step.name) : failedSteps?.map(step => step.toolName))],
  };
  const reasonRun = { ...listed, status: run.status, handedOff };
  const reason = runReason(reasonRun);

  return (
    <ObsDrawer
      title={title}
      titleText={titleText}
      status={(
        <span className="inline-flex flex-wrap items-center text-[13px]/5">
          <RunStatusWord status={run.status} handedOff={handedOff} />
          {reason && <><span aria-hidden="true" className="text-muted-foreground/60 px-1.5">·</span><span className="text-muted-foreground"><RunReason run={reasonRun} /></span></>}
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
          {session && session !== onSession && kept && !detail.error && (
            <Button variant="outline" render={<Link to={`sessions/${encodeURIComponent(session)}#${encodeURIComponent(runId)}`} />}>
              Open session <ArrowRight />
            </Button>
          )}
          {!kept && <span className="text-muted-foreground self-center text-[13px]/5">Its conversation is gone</span>}
          {replayable && again.prompt && (
            <RunAgain session={replayable.id} sessionKey={replayable.key} prompt={again.prompt} files={again.files}
              waiting={replayable.lastRun?.status === "input_required"} />
          )}
          {replayable && !again.prompt && (
            <span className="text-muted-foreground order-last basis-full text-[13px]/5">
              This run's prompt is no longer in the conversation's recent messages, so it can't be sent again from here.
            </span>
          )}
          {replayable && <RunMenu session={replayable} runId={runId} />}
        </>
      )}
    >
      {run.status === "input_required" && (
        <p className="text-muted-foreground -mt-4 mb-6 text-[13px]/5">
          This run is paused until someone answers it. Answer it from its session.
        </p>
      )}
      {issues.length > 0 && <RunIssues keys={issues} at={run.startedAt} agent={agent} />}
      <Steps model={model} run={run} stepsError={steps.error} partial={partial} stepsLoading={steps.loading} live={live}
        handedOff={handed} quote={!!message && (message.length > TITLE_MAX || !quoted)} onRetry={() => void steps.reload()} />
    </ObsDrawer>
  );
}

const compact = new Intl.NumberFormat("en-US", { notation: "compact", maximumFractionDigits: 1 });
const tokens = (n: number) => compact.format(n);
const tokensWord = tokens;

function when(ts: number) {
  return `${formatDayLabel(ts)}, ${formatClock(ts)}`;
}

type RunIssue = { key: string; title?: TitlePart[]; size?: string };

/** The issues this run counts toward, named as Issues names them: in Home's range when the run falls in it, otherwise
 *  over the last 30 days. Only a run with issues subscribes to the shared list, which also holds one-offs and the
 *  distinct count for the day picked on Home. */
function RunIssues({ keys, at, agent }: { keys: string[]; at: number; agent?: string }) {
  const state = useHomeState();
  // Only a run outside Home's range reads the longer list.
  const inRange = at >= state.window.since && at < state.window.until;
  const window = useMemo(() => inRange ? state.window : rangeWindow("30d", Date.now()), [inRange, state.window]);
  // Home's agent filter names issues by that agent's runs; a run on another agent counts account-wide.
  const list = useIssueList({
    days: window.days, agent: state.agent && state.agent === agent ? state.agent : undefined, pickedDay: inRange ? state.day : undefined,
  });
  const issues = keys.map((key): RunIssue => {
    const issue = list.data && (list.data.issues.find(i => i.key === key) ?? list.data.oneOffs.find(i => i.key === key));
    if (!issue) return { key };
    const n = issue.runsShown;
    return { key, title: issue.title, size: `${formatCount(n)} ${n === 1 ? "run" : "runs"} ${whenPhrase(window)}` };
  });
  return <div className="mb-8 space-y-2">{issues.map(issue => <PartOf key={issue.key} issue={issue} />)}</div>;
}

/** The one issue this run counts toward. Issues are raised only in Issues; a run links to its issue. */
function PartOf({ issue }: { issue: RunIssue }) {
  return (
    <button type="button" onClick={() => openDrawer("issue", issue.key)}
      className="group bg-card hover:bg-muted/60 focus-visible:ring-ring flex min-h-11 w-full cursor-pointer items-center gap-3 border px-3 py-2.5 text-left text-[13px]/5 outline-none focus-visible:ring-2">
      <span className="min-w-0 flex-1 truncate">
        <span className="text-muted-foreground">Part of{issue.title ? ": " : " "}</span>
        <span className={cn(inlineLinkStyle, "group-hover:decoration-foreground text-sm/5 font-medium")}>
          {issue.title ? <Parts parts={issue.title} /> : "an issue"}
        </span>
      </span>
      {issue.size && <span className="text-muted-foreground shrink-0">{issue.size}</span>}
      <ChevronRight className="text-muted-foreground size-4 shrink-0" />
    </button>
  );
}

const GRID = "grid grid-cols-[minmax(0,1fr)_minmax(0,168px)_56px_72px] items-start gap-x-4";

function Steps({ model, run, stepsError, partial, stepsLoading, live, handedOff, quote, onRetry }: {
  model: RunSteps; run: SessionRun; stepsError?: unknown; partial: boolean; stepsLoading: boolean; live: boolean; handedOff: boolean;
  quote: boolean; onRetry: () => void;
}) {
  const timed = model.timed;
  // Only the first failure opens by itself; a retry that failed the same way stays one click away.
  const firstFailure = model.rows.find(row => row.failed && row.kind === "tool")?.key;
  // The call that handed the person over, by its ID, or else the last call to the handoff tool. It opens by itself too.
  const handoff = handedOff && run.handoff
    ? (model.rows.find(row => row.key === run.handoff!.callId) ?? model.rows.findLast(row => row.kind === "tool" && row.name === run.handoff!.tool))?.key
    : undefined;
  const span = model.durationMs ?? Math.max(1, Date.now() - run.startedAt);
  const ended = run.endedAt ?? Date.now();
  // A cut step list would put the missing calls' costs on running time, so it reads as unavailable.
  const unavailable = partial || (!!stepsError && isAnalyticsUnavailable(stepsError));
  // An indexed-only run keeps its record; what the agent and the person said went with its session.
  const gone = "Its conversation is gone, usually because its session was deleted.";
  if (run.indexedOnly && !timed && !stepsLoading) {
    return (
      <DrawerMessage action={stepsError ? <RetryButton onClick={onRetry} /> : undefined}>
        {gone} {unavailable ? "Its steps come from analytics, which isn't available right now."
          : stepsError ? "Its steps couldn't load." : "Analytics has no steps for it either."}
      </DrawerMessage>
    );
  }
  const note = live ? "Step times and costs appear a few minutes after the run ends."
    : stepsLoading ? undefined
    : run.indexedOnly ? `${gone} Steps, times and costs come from analytics.`
    : unavailable ? "Step times and costs aren't available right now. These steps are from the conversation."
    : stepsError ? "Step times and costs couldn't load. These steps are from the conversation."
    : !timed && Date.now() - ended < 15 * 60_000 ? "Step times and costs appear a few minutes after a run ends."
    : !timed ? "No step times were recorded for this run. These steps are from the conversation." : undefined;
  return (
    <section aria-labelledby="run-steps">
      <div className="mb-3 flex items-baseline justify-between gap-4">
        <h3 id="run-steps" className="text-[15px]/[22px] font-semibold">Steps</h3>
        {handedOff && (
          <span className="text-muted-foreground text-[13px]/5">
            Ended by handing off to your team{run.handoff?.tool && <> with <code className="text-foreground font-mono text-xs/5">{run.handoff.tool}</code></>}
          </span>
        )}
      </div>
      {note && (
        <p className="text-muted-foreground -mt-1 mb-3 text-[13px]/5">
          {note}{!!stepsError && !run.indexedOnly && <> <InlineLink onClick={onRetry}>Try again</InlineLink></>}
        </p>
      )}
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
              span={span} timed={timed} open={row.key === firstFailure || row.key === handoff} handoff={row.key === handoff} />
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

function Step({ row, span, timed, open: openAtFirst, handoff }: { row: StepRow; span: number; timed: boolean; open: boolean; handoff: boolean }) {
  // Details add only what the line above doesn't already say.
  const error = row.error && row.error !== row.text ? row.error : undefined;
  const result = !row.failed && row.result && row.result.split(/\r?\n/, 1)[0] !== row.text?.replace(/…$/, "") ? row.result : undefined;
  const tokens = row.kind === "model" && row.tokens && (row.tokens.input || row.tokens.output) ? row.tokens : undefined;
  const details = row.input || error || result || tokens || row.errorDetail;
  const [open, setOpen] = useState(openAtFirst);
  const name = (
    <span className="flex min-w-0 items-baseline gap-2 text-[13px]/5">
      <StatusMark className="translate-y-px" tone={row.failed ? "error" : handoff ? "handedOff" : row.kind === "person" || row.kind === "reply" ? "ink" : "muted"} />
      <span className="text-muted-foreground shrink-0">{row.retry ? "Retry" : row.kind === "person" && !row.name ? "Prompt" : kindWords[row.kind]}</span>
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
