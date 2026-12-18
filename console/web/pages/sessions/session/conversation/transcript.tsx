import { ChevronRight } from "lucide-react";
import { useEffect, useLayoutEffect, useRef, useState, type ReactNode } from "react";
import { AgentMarkdown } from "@/components/agent-markdown";
import { CodeBlock } from "@/components/common";
import { InlineLink } from "@/components/obs/inline-link";
import { StatusDot } from "@/components/obs/status-dot";
import { Collapsible, CollapsibleContent, CollapsibleTrigger } from "@/components/ui/collapsible";
import { Skeleton } from "@/components/ui/skeleton";
import type { RunStatus } from "@/lib/client/types";
import { openDrawer } from "@/lib/drawers";
import { formatClock, formatRunCost } from "@/lib/time-words";
import { cn } from "@/lib/utils";
import { errorLabel } from "@/pages/agent/errors";
import { HandedOffDot } from "@/pages/sessions/handed-off";
import { runAnchor } from "@/pages/sessions/links";
import type { Block, ConversationStep } from "@/pages/sessions/model";
import type { RunIssue } from "./issues";
import { lowerFirst, plural, runDuration } from "./words";

export type RunBlock = Extract<Block, { kind: "run" }>;
/** A tool call's arguments and result, for the step that opens to show them. */
export type ToolDetail = { args?: string; result?: string };
/**
 * A run's footer figures: from the runs index, or from the run's own record until the index has it. `failedSteps`:
 * tool steps that failed. `activeMs`: the time it spent working (not queued, not waiting for an answer). `started`:
 * false for a run that never got going (no tool steps, no tokens); unknown without figures.
 */
export type Figures = {
  errorCode?: string; durationMs?: number; costUsd?: number; failedSteps?: number; activeMs?: number; started?: boolean;
};
/** A run you sent that's still live: its line says what it's doing, and the reply comes when it ends. */
export type LiveKind = "running" | "queued" | "waiting";

export type Row =
  | { kind: "day"; key: string; label: string }
  | {
    kind: "run"; key: string; block: RunBlock;
    /** The last block carries the run's reply line and footer. */
    last: boolean;
    /** The first block of a run carries its anchor (`#<runId>`); a run split by a day has more than one. */
    anchor: boolean;
    /** Who wrote the message, when it's the session's person. */
    person?: string;
    /** This browser's console sent the message: it reads as yours, and the reply as to you. */
    mine?: boolean;
    /** Your run is live: the line under your message stands in for its steps, reply and footer. */
    live?: LiveKind;
    /** The run paused for an answer (a question, an approval) before it ended. */
    paused?: boolean;
    figures?: Figures; status?: RunStatus; handedOff?: boolean;
    /** The open issue this run is part of, named as the Issues list names it. */
    issue?: RunIssue;
  };

/** A day between hairlines: "Dec 12", "Today · Slack". */
export function DayDivider({ label }: { label: string }) {
  return (
    <h3 className="text-muted-foreground before:bg-border after:bg-border mt-5 mb-3 flex items-center gap-3 text-xs/4 font-normal before:h-px before:flex-1 after:h-px after:flex-1 first:mt-0">
      {label}
    </h3>
  );
}

/** One run: what the person said, the steps it took, the agent's reply, and a line with how it ended. */
export function RunView({ row, agent, details, flash, onSeeLive }: {
  row: Extract<Row, { kind: "run" }>;
  agent?: string;
  details: Map<string, ToolDetail>;
  flash: boolean;
  /** Bring the live panel into view. */
  onSeeLive?: () => void;
}) {
  const { block, last, person, status, mine, live } = row;
  const tint = useTint(flash);
  const neverStarted = status === "cancelled" && row.figures?.started === false;
  return (
    <section
      id={row.anchor ? runAnchor(block.runId) : undefined}
      data-block=""
      data-run={block.runId ?? undefined}
      className={cn(
        "-mx-3 scroll-mt-24 px-3 py-1 transition-colors ease-out motion-reduce:transition-none",
        tint === "on" ? "bg-accent duration-0" : "duration-[1600ms]",
      )}
    >
      {block.ask && (
        <Said who={mine ? "You, to the agent" : person} at={block.ask.at} className={mine ? yours : "bg-card"}>
          <Clamp max={160}><p className="break-words whitespace-pre-wrap">{block.ask.text}</p></Clamp>
        </Said>
      )}
      {live ? (
        last && <LiveLine kind={live} agent={agent} onSeeLive={onSeeLive} />
      ) : (
        <>
          <Steps steps={block.steps} details={details} />
          {block.reply ? (
            <Said who={mine ? `${agent ?? "The agent"}, to you` : agent} at={block.reply.at} className={cn("ml-auto", mine ? yours : "border")}>
              <Clamp max={240}><AgentMarkdown text={block.reply.text} className="space-y-2 text-sm/5" /></Clamp>
            </Said>
          ) : last && (status === "failed" || status === "cancelled") && (
            <p className="text-muted-foreground my-2 px-3.5 text-[13px]/5">
              {status === "failed" ? `No reply: the run failed before ${agent ?? "the agent"} answered.`
                : neverStarted ? "No reply: the run was cancelled before it started." : "No reply: the run was stopped."}
            </p>
          )}
          {last && block.runId && (
            <RunFooter
              runId={block.runId} figures={row.figures} status={status} handedOff={row.handedOff} paused={row.paused}
              issue={row.issue}
            />
          )}
        </>
      )}
    </section>
  );
}

/**
 * Under a message you just sent, while its run is live above: what the agent is doing, and the way up to watch it.
 * The reply lands here when the run ends.
 */
function LiveLine({ kind, agent, onSeeLive }: { kind: LiveKind; agent?: string; onSeeLive?: () => void }) {
  const who = agent ?? "The agent";
  const doing = kind === "waiting" ? `${who} is waiting for an answer`
    : kind === "queued" ? `${who} starts on it when a slot frees up` : `${who} is working on it`;
  return (
    <p className="text-muted-foreground my-2 flex flex-wrap items-center gap-x-2 px-3.5 text-[13px]/5">
      <span>{doing}</span>
      {onSeeLive && (
        <>
          <span aria-hidden="true">·</span>
          <InlineLink onClick={onSeeLive}>See it live</InlineLink>
        </>
      )}
    </p>
  );
}

/** Your own exchange with the agent: no tint, a dashed rule, so it never reads as the person's. */
const yours = "border-strong border border-dashed";

/** Arriving at a run tints it, holds a moment, then fades over about two seconds (under reduced motion it holds, then goes). */
function useTint(flash: boolean) {
  const [tint, setTint] = useState<"on" | "fading" | "off">(flash ? "on" : "off");
  useEffect(() => {
    if (!flash) {
      setTint("off");
      return;
    }
    setTint("on");
    const still = matchMedia("(prefers-reduced-motion: reduce)").matches;
    const timer = window.setTimeout(() => setTint("fading"), still ? 2_000 : 500);
    return () => window.clearTimeout(timer);
  }, [flash]);
  return tint;
}

function Said({ who, at, className, children }: { who?: string; at: number; className?: string; children: ReactNode }) {
  return (
    <div className={cn("my-2 max-w-[520px] px-3.5 py-2.5 text-sm/5", className)}>
      <div className="text-muted-foreground mb-0.5 flex items-baseline gap-4 text-xs/4">
        {who && <span className="min-w-0 truncate">{who}</span>}
        <time dateTime={new Date(at).toISOString()} className="ml-auto shrink-0 tabular-nums">{formatClock(at)}</time>
      </div>
      {children}
    </div>
  );
}

/**
 * Long messages fold to a few lines with "Show more", and only when that hides a good bit (never a line or two).
 * Opening and closing animate the height.
 */
function Clamp({ max, children }: { max: number; children: ReactNode }) {
  const inner = useRef<HTMLDivElement>(null);
  const [full, setFull] = useState(0);
  const [open, setOpen] = useState(false);
  useLayoutEffect(() => {
    const element = inner.current;
    if (!element) return;
    const measure = () => setFull(element.offsetHeight);
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(element);
    return () => observer.disconnect();
  }, []);
  const folds = full > max + 48;
  return (
    <>
      <div
        style={folds ? { maxHeight: open ? full : max } : undefined}
        className={cn(
          folds && "overflow-hidden transition-[max-height] duration-150 ease-out motion-reduce:transition-none",
          folds && !open && "[mask-image:linear-gradient(to_bottom,black_calc(100%-48px),transparent)]",
        )}
      >
        <div ref={inner}>{children}</div>
      </div>
      {folds && (
        <p className="mt-1 text-xs/4">
          <InlineLink onClick={() => setOpen(!open)}>{open ? "Show less" : "Show more"}</InlineLink>
        </p>
      )}
    </>
  );
}

function Steps({ steps, details }: { steps: ConversationStep[]; details: Map<string, ToolDetail> }) {
  if (!steps.length) return null;
  return (
    <ul aria-label="Steps" className="my-2 ml-3.5 grid gap-1 text-xs/4">
      {steps.map((step, at) => <li key={at}><Step step={step} detail={step.kind === "tool" ? details.get(step.id) : undefined} /></li>)}
    </ul>
  );
}

const square = "mt-[5px] size-1.5 shrink-0 self-start";
const mono = "font-mono text-[11.5px]";

/** When a decision or an answer reached the run: "· 3:06 PM". */
function At({ at }: { at?: number }) {
  if (at === undefined) return null;
  return <> · <time dateTime={new Date(at).toISOString()} className="tabular-nums">{formatClock(at)}</time></>;
}

function Step({ step, detail }: { step: ConversationStep; detail?: ToolDetail }) {
  switch (step.kind) {
    case "asked":
      return (
        <div className="text-muted-foreground flex gap-2">
          <span aria-hidden="true" className={cn(square, "bg-strong")} />
          <div className="min-w-0 break-words">
            <p>Asked “{step.text}”</p>
            {step.answer !== undefined && <p>Answered “{step.answer}”<At at={step.answeredAt} /></p>}
          </div>
        </div>
      );
    case "answer":
      return (
        <div className="text-muted-foreground flex gap-2">
          <span aria-hidden="true" className={cn(square, "bg-strong")} />
          <p className="min-w-0 break-words">Answered “{step.text}”<At at={step.at} /></p>
        </div>
      );
    case "decision":
      return (
        <div className="text-muted-foreground flex gap-2">
          <span aria-hidden="true" className={cn(square, "bg-strong")} />
          <p className="min-w-0 break-words">
            {step.approved ? "Approved" : "Denied"}{step.tool && <> <code className={mono}>{step.tool}</code></>}
            <At at={step.at} />
            {step.note && <> “{step.note}”</>}
          </p>
        </div>
      );
    case "tool": {
      const failed = step.ok === false;
      const line = (
        <>
          <span aria-hidden="true" className={cn(square, failed ? "bg-destructive" : step.ok ? "bg-strong" : "border-strong border")} />
          <span className="min-w-0 break-words">
            <code className={cn(mono, "mr-2")}>{step.tool}</code>
            {step.ok && <span>ok</span>}
            {failed && <span className="text-destructive">{step.error ? lowerFirst(step.error) : "failed"}</span>}
          </span>
        </>
      );
      if (!detail?.args && detail?.result === undefined) return <div className="text-muted-foreground flex gap-2">{line}</div>;
      return (
        <Collapsible>
          <CollapsibleTrigger className="group/step text-muted-foreground hover:text-foreground focus-visible:ring-ring flex max-w-full cursor-pointer gap-2 text-left outline-none focus-visible:ring-2 focus-visible:ring-offset-2 focus-visible:ring-offset-background">
            {line}
            <ChevronRight
              aria-hidden="true"
              className="mt-px size-3.5 shrink-0 self-start opacity-0 transition-[transform,opacity] duration-150 group-hover/step:opacity-100 group-focus-visible/step:opacity-100 group-data-panel-open/step:rotate-90 group-data-panel-open/step:opacity-100 motion-reduce:transition-none"
            />
          </CollapsibleTrigger>
          <CollapsibleContent>
            <div className="grid gap-2 pt-2 pb-1 pl-3.5">
              {detail.args && <CodeBlock code={detail.args} language="Arguments" maxHeight={200} />}
              {detail.result !== undefined && <CodeBlock code={detail.result || "(empty)"} language={failed ? "Error" : "Result"} maxHeight={200} />}
            </div>
          </CollapsibleContent>
        </Collapsible>
      );
    }
  }
}

/**
 * How the run ended, in one quiet line: status (and what a completed run got past), what went wrong, how long (for a
 * run that paused for an answer, its working time and its wait), what it cost, and the way into it. A run cancelled
 * before it started has no time or cost to show; a cost of nothing is left out.
 */
function RunFooter({ runId, figures, status, handedOff, paused, issue }: {
  runId: string; figures?: Figures; status?: RunStatus; handedOff?: boolean; paused?: boolean; issue?: RunIssue;
}) {
  const parts: ReactNode[] = [];
  const neverStarted = status === "cancelled" && figures?.started === false;
  const failedSteps = figures?.failedSteps ?? 0;
  if (handedOff) {
    // Like "Completed after 2 failed steps": what it got past before it passed the conversation on (mock F).
    const after = failedSteps > 0 ? ` after ${plural(failedSteps, "failed step", "failed steps")}` : "";
    parts.push(<span className="[&>span]:text-xs/4"><HandedOffDot>Handed off{after}</HandedOffDot></span>);
  }
  else if (status === "failed") parts.push(<span className="[&>span]:text-xs/4"><StatusDot tone="error">Failed</StatusDot></span>);
  else if (status === "completed") {
    parts.push(failedSteps > 0 ? `Completed after ${plural(failedSteps, "failed step", "failed steps")}` : "Completed");
  } else if (status === "cancelled") parts.push(neverStarted ? "Cancelled" : "Stopped");
  if (status === "failed" && figures) parts.push(errorLabel(figures.errorCode));
  if (!neverStarted && figures?.durationMs !== undefined) {
    const { durationMs, activeMs } = figures;
    const waited = paused && activeMs ? durationMs - activeMs : 0;
    if (waited > 0) {
      parts.push(<span className="tabular-nums">{runDuration(activeMs!)} working</span>);
      parts.push(<span className="tabular-nums">waited {runDuration(waited)} for an answer</span>);
    } else parts.push(<span className="tabular-nums">{runDuration(durationMs)}</span>);
  }
  if (!neverStarted && figures?.costUsd && Number.isFinite(figures.costUsd)) {
    parts.push(<span className="tabular-nums">{formatRunCost(figures.costUsd)}</span>);
  }
  return (
    <div className="text-muted-foreground mt-1 mb-1 flex flex-wrap items-center justify-end gap-x-2 gap-y-1 text-xs/4">
      {issue && <IssueLink issue={issue} />}
      {/* One piece: when the issue's name leaves no room beside it, the whole line moves under it, not just its end. */}
      <span className="flex flex-wrap items-center justify-end gap-x-2 gap-y-1">
        {parts.map((part, at) => (
          <span key={at} className="inline-flex items-center gap-2">{part}<span aria-hidden="true">·</span></span>
        ))}
        <InlineLink onClick={() => openDrawer("run", runId)}>Open run</InlineLink>
      </span>
    </div>
  );
}

/**
 * The open issue the run counts toward, at the start of its footer: the Issues list's own name for it, tool names in
 * mono, opening the issue. The run is one of the issue's runs; the issue itself is raised only on Issues.
 */
function IssueLink({ issue }: { issue: RunIssue }) {
  return (
    <span className="mr-auto min-w-0 pr-4">
      Part of an open issue:{" "}
      <InlineLink onClick={() => openDrawer("issue", issue.key)}>
        {issue.title.map((part, at) => part.code
          ? <code key={at} className={mono}>{part.text}</code>
          : <span key={at}>{part.text}</span>)}
      </InlineLink>
    </span>
  );
}

/** Three exchanges' worth of placeholders while the conversation loads. */
export function TranscriptSkeleton() {
  return (
    <div aria-busy="true" aria-label="Loading the conversation" className="grid gap-7">
      {[["w-3/5", "w-4/5", "w-48"], ["w-2/5", "w-3/5", "w-40"], ["w-1/2", "w-2/3", "w-44"]].map(([said, reply, footer], at) => (
        <div key={at} className="grid gap-2">
          <Skeleton className={cn("h-14 max-w-[520px]", said)} />
          {at !== 1 && (
            <div className="my-1 ml-3.5 grid gap-1.5">
              <Skeleton className="h-3 w-44" />
              {at === 0 && <Skeleton className="h-3 w-56" />}
            </div>
          )}
          <Skeleton className={cn("ml-auto h-16 max-w-[520px]", reply)} />
          <Skeleton className={cn("ml-auto h-3", footer)} />
        </div>
      ))}
    </div>
  );
}
