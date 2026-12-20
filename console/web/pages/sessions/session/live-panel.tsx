import { Requester, requester } from "@/lib/requester";
import { useCallback, useEffect, useId, useLayoutEffect, useRef, useState, type ReactNode, type RefObject } from "react";
import { Loader2 } from "lucide-react";
import { DocsLink } from "@/components/info-tip";
import { InlineLink } from "@/components/obs/inline-link";
import { Button } from "@/components/ui/button";
import { Collapsible, CollapsibleContent } from "@/components/ui/collapsible";
import { Textarea } from "@/components/ui/textarea";
import { openDrawer } from "@/lib/drawers";
import { cancelRun } from "@/lib/client/sessions";
import { ApiError } from "@/lib/client/request";
import type { Message, PendingInput, SessionDetail, SessionEvent } from "@/lib/client/types";
import { formatAgo, formatElapsed, formatRunCost } from "@/lib/time-words";
import { cn } from "@/lib/utils";
import { CONTROL, HOLD_ROW, secondsLeft, type Answering, type Choice } from "./answer";
import {
  agentSubject, approvalSummary, approvalTool, argumentRows, argumentsJson, elapsedSince, expiryWords, liveSince, liveSteps, modelName,
  ordinal, quoteBeforePause, questionText, suggestedAnswers, useNow, type Live, type LiveStep,
} from "./live";
import { Link } from "@/lib/router";
import type { Toaster } from "./toast";

type QueueCause = "concurrency" | "rate_limit";
type Who = { first?: string; full?: string };
type Ref = RefObject<HTMLDivElement | null>;

const sentence = (text: string) => /[.!?…]$/.test(text.trim()) ? text.trim() : `${text.trim()}.`;

/** Stopping the live run, after an inline confirm. */
export function useStopRun({ sessionId, toast, onSettled }: { sessionId: string; toast: Toaster; onSettled: () => Promise<unknown> }) {
  const [confirming, setConfirming] = useState<string>();
  const [stopping, setStopping] = useState(false);
  const [problem, setProblem] = useState<{ runId: string; text: string }>();
  const stop = useCallback(async (runId: string, queued = false) => {
    setStopping(true);
    setProblem(undefined);
    try {
      const run = await cancelRun(sessionId, runId);
      // A queued run can start in the moment you confirm: then it did start, and it keeps what it did.
      const started = run.toolSteps.length > 0 || run.usage.inputTokens > 0;
      toast.show({ text: queued && !started ? "Cancelled. The run never started." : "Stopped. The run stays in this session, with its steps so far." });
      // The confirm stays, busy, until the page has read the session again and the panel moves on.
      await onSettled();
      setConfirming(undefined);
    } catch (error) {
      if (error instanceof ApiError && error.code === "run_changed") {
        // It ended on its own while you decided.
        toast.show({ text: `It already finished, so there was nothing to ${queued ? "cancel" : "stop"}.` });
        await onSettled();
        setConfirming(undefined);
      } else {
        setProblem({ runId, text: `The run wasn't ${queued ? "cancelled" : "stopped"}: ${sentence((error as Error).message || "something went wrong")}` });
      }
    } finally {
      setStopping(false);
    }
  }, [sessionId, toast, onSettled]);
  const ask = useCallback((runId?: string) => {
    setConfirming(runId);
    setProblem(undefined);
  }, []);
  return { confirming, stopping, problem, stop, ask };
}
export type Stopping = ReturnType<typeof useStopRun>;

// ---- Pieces ----------------------------------------------------------------------------------------------------------

function Meta({ parts }: { parts: (ReactNode | false | undefined)[] }) {
  const shown = parts.filter(Boolean);
  if (!shown.length) return null;
  return (
    <p className="text-muted-foreground mt-0.5 flex flex-wrap items-center gap-x-1.5 text-[13px]/[18px]">
      {shown.map((part, at) => (
        <span key={at} className="flex items-center gap-x-1.5">
          {at > 0 && <span aria-hidden="true" className="text-placeholder">·</span>}
          {part}
        </span>
      ))}
    </p>
  );
}

function Section({ title, children, className }: { title: string; children: ReactNode; className?: string }) {
  return (
    <div className={cn("mt-5", className)}>
      <h3 className="text-sm/5 font-semibold">{title}</h3>
      <div className="mt-2">{children}</div>
    </div>
  );
}

const Mono = ({ children }: { children: ReactNode }) => <code className="font-mono text-[0.92em]">{children}</code>;

/** Long text shows four lines, then "Show all". */
function Clamped({ children, className }: { children: ReactNode; className?: string }) {
  const ref = useRef<HTMLParagraphElement>(null);
  const [long, setLong] = useState(false);
  const [open, setOpen] = useState(false);
  useLayoutEffect(() => {
    const element = ref.current;
    if (element && !open) setLong(element.scrollHeight > element.clientHeight + 1);
  }, [children, open]);
  return (
    <>
      <p ref={ref} className={cn(className, !open && "line-clamp-4")}>{children}</p>
      {long && (
        <p className="mt-1.5 text-[13px]/5">
          <InlineLink onClick={() => setOpen(!open)}>{open ? "Show less" : "Show all"}</InlineLink>
        </p>
      )}
    </>
  );
}

function Quote({ who, text }: { who?: string; text: string }) {
  return (
    <blockquote className="border-foreground border-l-2 py-1 pr-2 pl-3.5">
      {who && <p className="text-muted-foreground text-xs/4">{who}</p>}
      <Clamped className={cn("text-sm/[21px] break-words whitespace-pre-line", who && "mt-1")}>“{text.trim()}”</Clamped>
    </blockquote>
  );
}

function Title({ id, children }: { id: string; children: ReactNode }) {
  return <h2 id={id} tabIndex={-1} className="text-base/6 font-semibold break-words outline-none">{children}</h2>;
}

function Problem({ children }: { children?: ReactNode }) {
  return children ? <p role="alert" className="text-destructive mt-3 text-[13px]/5">{children}</p> : null;
}

/** The inline confirm that stands in for the panel's actions. */
function Confirm({ question, action, keep, stopping, problem, onStop, onKeep, actionsRef }: {
  question: string; action: string; keep: string; stopping: boolean; problem?: string; onStop: () => void; onKeep: () => void;
  actionsRef?: Ref;
}) {
  const box = useRef<HTMLDivElement>(null);
  useEffect(() => { box.current?.focus({ preventScroll: true }); }, []);
  return (
    <div
      ref={box}
      role="group"
      aria-label={action === "Cancel run" ? "Cancel this run" : "Stop this run"}
      tabIndex={-1}
      onKeyDown={event => {
        if (event.key === "Escape" && !stopping) {
          event.preventDefault();
          onKeep();
        }
      }}
      className="border-strong bg-background mt-4 border px-3.5 py-3 text-sm/5 outline-none"
    >
      <p>{question}</p>
      <div ref={actionsRef} className="mt-3 flex flex-wrap gap-2">
        <Button disabled={stopping} onClick={onStop}>
          {stopping && <Loader2 className="animate-spin" data-icon="inline-start" />}
          {action}
        </Button>
        <Button variant="outline" disabled={stopping} onClick={onKeep}>{keep}</Button>
      </div>
      <Problem>{problem}</Problem>
    </div>
  );
}

function StopControls({ runId, queued = false, stopping, question, keep, actionsRef }: {
  runId: string; queued?: boolean; stopping: Stopping; question: string; keep: string; actionsRef?: Ref;
}) {
  const action = queued ? "Cancel run" : "Stop run";
  const button = useRef<HTMLButtonElement>(null);
  const restore = useRef(false);
  const open = stopping.confirming === runId;
  useEffect(() => {
    if (open || !restore.current) return;
    restore.current = false;
    button.current?.focus();
  }, [open]);
  if (open) {
    return (
      <Confirm
        actionsRef={actionsRef}
        question={question}
        action={action}
        keep={keep}
        stopping={stopping.stopping}
        problem={stopping.problem?.runId === runId ? stopping.problem.text : undefined}
        onStop={() => void stopping.stop(runId, queued)}
        onKeep={() => {
          restore.current = true;
          stopping.ask(undefined);
        }}
      />
    );
  }
  return (
    <div ref={actionsRef} className="mt-4 flex">
      <Button ref={button} variant="outline" onClick={() => stopping.ask(runId)}>{action}</Button>
    </div>
  );
}

// ---- Waiting ---------------------------------------------------------------------------------------------------------

/**
 * While an answer is held or on its way, the control you pressed keeps its full look, picked with an ink border as
 * the console marks a choice, and everything else in the panel dims. Nothing takes a click; the text you wrote stays.
 */
const off = "pointer-events-none opacity-50";
function heldLook(answer: Answering, control: string) {
  if (answer.phase === "ready") return undefined;
  return answer.chosen?.pressed === control ? "pointer-events-none border-foreground" : off;
}

/** During a hold and after it, until the panel moves on, a line stands in for the panel's buttons. */
const holdsRow = (answer: Answering) => answer.phase === "holding" || answer.phase === "sending"
  || (answer.phase === "sent" && answer.chosen?.outcome === "sent");

function decisionWords(choice: Choice, agent: string | null) {
  const tool = approvalTool(choice.input);
  const summary = approvalSummary(choice.input);
  const named = summary ? <bdi>{summary}</bdi> : tool ? <Mono>{tool}</Mono> : "the tool";
  const who = agentSubject(agent);
  switch (choice.kind) {
    case "approve": return { doing: <>Approving {named}</>, done: <>Approved. {who} is running {named}.</> };
    case "deny": return { doing: <>Denying {named}</>, done: <>Denied. {who} carries on without {named}.</> };
    case "answer": return { doing: <>Sending your answer</>, done: <>Sent. {who} has your answer and is working again.</> };
  }
}

function HoldCountdown({ endsAt }: { endsAt: number }) {
  const now = useNow(200);
  return <>{secondsLeft(endsAt, now)}</>;
}

/**
 * Where you clicked, the hold counts down: "Approving create_refund in 4 sec" and Undo, which has the focus. Once it's
 * on its way the line says so, then what happened, until the panel moves on. The toast says the same in a second place.
 */
function HoldRow({ answer, agent, actionsRef, className }: { answer: Answering; agent: string | null; actionsRef?: Ref; className?: string }) {
  const undo = useRef<HTMLButtonElement>(null);
  const lineId = useId();
  const holding = answer.phase === "holding";
  useEffect(() => {
    if (holding) undo.current?.focus({ preventScroll: true });
  }, [holding]);
  if (!answer.chosen) return null;
  const { doing, done } = decisionWords(answer.chosen, agent);
  return (
    <div ref={actionsRef} {...{ [HOLD_ROW]: "" }} className={cn("flex min-h-8 flex-wrap items-center gap-x-4 gap-y-2", className)}>
      {holding && answer.endsAt !== undefined ? (
        <>
          <p id={lineId} className="text-sm/5 tabular-nums">{doing} in <HoldCountdown endsAt={answer.endsAt} /> sec</p>
          <Button ref={undo} variant="outline" aria-describedby={lineId} onClick={answer.undo}>Undo</Button>
        </>
      ) : answer.phase === "sending" ? (
        <p className="text-muted-foreground inline-flex items-center gap-2 text-sm/5">
          <Loader2 aria-hidden="true" className="size-3.5 animate-spin" />
          <span>{doing}…</span>
        </p>
      ) : (
        <p className="text-muted-foreground text-sm/5">{done}</p>
      )}
    </div>
  );
}

/** What went wrong with an answer, and for a send that didn't arrive, Try again (it sends at once). */
function AnswerProblem({ answer }: { answer: Answering }) {
  const { problem } = answer;
  if (!problem) return null;
  return (
    <Problem>
      {problem.text}
      {problem.retry && <>{" "}<InlineLink onClick={answer.retry}>Try again</InlineLink></>}
    </Problem>
  );
}

function ApprovalControls({ input, answer, agent, actionsRef }: { input: PendingInput; answer: Answering; agent: string | null; actionsRef?: Ref }) {
  const [noting, setNoting] = useState(false);
  const [note, setNote] = useState("");
  const field = useRef<HTMLTextAreaElement>(null);
  const opener = useRef<HTMLSpanElement>(null);
  const back = useRef(false);
  const busy = answer.phase !== "ready";
  useEffect(() => {
    if (noting) field.current?.focus();
    else if (back.current) {
      back.current = false;
      opener.current?.querySelector("button")?.focus();
    }
  }, [noting]);
  const decide = (kind: "approve" | "deny") => {
    if (!busy) answer.decide({ kind, input, pressed: kind, ...(kind === "deny" && noting && { text: note }) });
  };
  // Cancel closes the note and forgets it: Approve and Deny come back as they were.
  const closeNote = () => {
    if (busy) return;
    back.current = true;
    setNote("");
    setNoting(false);
  };
  const tool = approvalTool(input);
  const control = (name: string) => ({ [CONTROL]: name });
  return (
    <>
      {/* With the note open only Deny is offered, so the line about approving goes while the note is open. */}
      <Collapsible open={!noting}>
        <CollapsibleContent>
          <div className="mt-5 border px-3.5 py-3 text-[13px]/[19px]">
            <p className="font-medium">Approve or deny. The agent continues with your decision.</p>
            <p className="text-muted-foreground mt-1">
              Approve, and {tool ? <Mono>{tool}</Mono> : "the tool"} runs and the agent gets its result. Deny, and it doesn't
              run; the agent is told you declined, with your note if you add one.
            </p>
          </div>
        </CollapsibleContent>
      </Collapsible>
      <Collapsible open={noting}>
        <CollapsibleContent>
          <div className="pt-5">
            <Textarea
              ref={field}
              value={note}
              readOnly={busy}
              aria-label="A note for the agent"
              placeholder="Tell the agent why. It reads this before it goes on."
              onChange={event => setNote(event.target.value)}
              className={cn("bg-background max-h-44 min-h-14 overflow-y-auto", busy && off)}
            />
          </div>
        </CollapsibleContent>
      </Collapsible>
      {holdsRow(answer) ? (
        <HoldRow answer={answer} agent={agent} actionsRef={actionsRef} className="mt-3.5" />
      ) : (
        // With the note open only Deny is offered, so a note can never be dropped by approving.
        <div ref={actionsRef} className="mt-3.5 flex flex-wrap items-center gap-2">
          {noting ? (
            <>
              <Button {...control("deny")} aria-disabled={busy || undefined} className={heldLook(answer, "deny")} onClick={() => decide("deny")}>Deny</Button>
              <Button {...control("cancel")} aria-disabled={busy || undefined} variant="outline" className={heldLook(answer, "cancel")} onClick={closeNote}>Cancel</Button>
            </>
          ) : (
            <>
              <Button {...control("approve")} aria-disabled={busy || undefined} className={heldLook(answer, "approve")} onClick={() => decide("approve")}>Approve</Button>
              <Button {...control("deny")} aria-disabled={busy || undefined} variant="outline" className={heldLook(answer, "deny")} onClick={() => decide("deny")}>Deny</Button>
              <span ref={opener} className={cn("ml-2 text-[13px]/5", busy && off)}>
                <InlineLink onClick={() => { if (!busy) setNoting(true); }}>Deny with a note</InlineLink>
              </span>
            </>
          )}
        </div>
      )}
    </>
  );
}

function QuestionControls({ input, answer, agent, who, job, actionsRef }: {
  input: PendingInput; answer: Answering; agent: string | null; who: Who; job: boolean; actionsRef?: Ref;
}) {
  const [text, setText] = useState("");
  const busy = answer.phase !== "ready";
  const send = () => {
    if (!busy && text.trim()) answer.decide({ kind: "answer", input, text, pressed: "send" });
  };
  const goesAs = job || !who.first
    ? "Your answer is sent to the agent as the reply to its question."
    : `Your answer is sent to the agent as ${who.first}'s reply.`;
  return (
    <div className="mt-5">
      <Textarea
        value={text}
        readOnly={busy}
        aria-label="Your answer"
        aria-describedby={`answer-goes-${input.id}`}
        placeholder="Your answer"
        onChange={event => setText(event.target.value)}
        onKeyDown={event => {
          if (event.key === "Enter" && (event.metaKey || event.ctrlKey)) {
            event.preventDefault();
            send();
          }
        }}
        className={cn("bg-background max-h-44 min-h-14 overflow-y-auto", busy && off)}
      />
      <p id={`answer-goes-${input.id}`} className="text-muted-foreground mt-1.5 text-[13px]/[18px]">{goesAs}</p>
      {holdsRow(answer) ? (
        <HoldRow answer={answer} agent={agent} actionsRef={actionsRef} className="mt-3" />
      ) : (
        <div ref={actionsRef} className="mt-3 flex">
          <Button
            {...{ [CONTROL]: "send" }}
            className={heldLook(answer, "send")}
            aria-disabled={busy || undefined}
            disabled={!busy && !text.trim()}
            onClick={send}
          >
            Send
          </Button>
        </div>
      )}
    </div>
  );
}

/** A flat set of plain arguments as names and values; anything else as JSON. */
function Arguments({ input, tool }: { input: PendingInput; tool?: string }) {
  const rows = argumentRows(input);
  const json = rows ? undefined : argumentsJson(input);
  return (
    <div className="border">
      <div className={cn("px-3 py-2.5 text-[13px]/[18px]", (rows || json) && "border-b")}>
        <code className="font-mono font-medium">{tool}</code>
      </div>
      {rows && (
        <dl aria-label={`Arguments for ${tool}`} className="grid grid-cols-[auto_minmax(0,1fr)] gap-x-6 gap-y-1 px-3 py-2.5 font-mono text-xs/[18px]">
          {rows.map(([key, value]) => (
            <div key={key} className="contents">
              <dt className="text-muted-foreground max-w-[32ch] break-words">{key}</dt>
              <dd className="break-words">{value}</dd>
            </div>
          ))}
        </dl>
      )}
      {json && (
        <pre tabIndex={0} aria-label={`Arguments for ${tool}`} className="focus-visible:ring-ring max-h-[200px] overflow-auto px-3 py-2.5 font-mono text-xs/[18px] whitespace-pre outline-none focus-visible:ring-2 focus-visible:ring-inset">
          {json}
        </pre>
      )}
    </div>
  );
}

function WaitingPanel({ live, session, job, who, mine, messages, pausedAt, answer, stopping, titleId, actionsRef }: {
  live: Extract<Live, { kind: "waiting" }>; session: SessionDetail; job: boolean; who: Who; mine?: boolean; messages?: Message[];
  pausedAt?: number; answer: Answering; stopping: Stopping; titleId: string; actionsRef?: Ref;
}) {
  const { input, more, answerable } = live;
  const now = useNow(30_000);
  const agent = agentSubject(session.agent);
  const tool = approvalTool(input);
  const approval = input.kind === "approval" || (!!tool && input.prompt.clientTool === true);
  const question = questionText(input);
  const summary = approval ? approvalSummary(input) : undefined;
  const person = approval && requester(input.prompt.person);
  const options = suggestedAnswers(input);
  const busy = answer.phase !== "ready";
  const quote = messages && quoteBeforePause(messages, input.runId, job);
  const quoteWho = quote?.role === "assistant" ? session.agent ?? "Agent"
    : job ? "Schedule" : mine && quote?.runId === input.runId ? "You" : who.full;

  return (
    <>
      {more > 0 && (
        <p className="text-muted-foreground mb-1 text-[13px]/[18px]">
          {more === 1 ? "1 more is waiting after this one." : `${more} more are waiting after this one.`}
        </p>
      )}
      {/* A summary says what's being approved in the person's words; the tool and its arguments sit under it. */}
      <Title id={titleId}>
        {summary ? <bdi>{summary}</bdi>
          : approval && tool ? <>{agent} wants to run <Mono>{tool}</Mono></> : `${agent} asked a question`}
      </Title>
      {person && <p><Requester person={person} /></p>}
      {summary && (
        <p className="text-muted-foreground mt-0.5 text-[13px]/[18px] break-words">
          {agent} wants to run {tool ? <Mono>{tool}</Mono> : "a tool"}
        </p>
      )}
      <Meta parts={[
        pausedAt !== undefined && `paused ${formatAgo(pausedAt, now)}`,
        `expires ${expiryWords(input.expiresAt, now)} if no one answers`,
      ]} />

      {!answerable ? (
        <>
          <p className="text-muted-foreground mt-4 text-[13px]/5">
            Your app answers this one through the API, so it can't be answered here.{" "}
            <DocsLink page="human-input" className="font-normal" />
          </p>
          {/* Nothing here can answer it, so a run that will never be answered has a way out other than waiting to expire. */}
          <StopControls
            runId={input.runId}
            stopping={stopping}
            question={job || !who.first
              ? "Stop this run now? It's waiting on an answer this page can't give. The session stays open; a new message starts a new run."
              : `Stop this run now? It's waiting on an answer this page can't give, so ${who.first} won't get a reply to this message. The session stays open; a new message starts a new run.`}
            keep="Keep waiting"
            actionsRef={actionsRef}
          />
        </>
      ) : (
        <>
          {approval ? (
            <Section title="What it wants to run">
              <Arguments input={input} tool={tool} />
            </Section>
          ) : (
            <Section title="What it asked">
              <Clamped className="text-base/6 break-words whitespace-pre-line">“{question || "…"}”</Clamped>
              {options.length > 0 && (
                <div className="mt-3 flex flex-wrap gap-2" role="group" aria-label="Suggested answers">
                  {options.map(option => (
                    <Button
                      key={option}
                      {...{ [CONTROL]: `option:${option}` }}
                      variant="outline"
                      aria-disabled={busy || undefined}
                      className={cn("bg-background", heldLook(answer, `option:${option}`))}
                      onClick={() => { if (!busy) answer.decide({ kind: "answer", input, text: option, pressed: `option:${option}` }); }}
                    >
                      {option}
                    </Button>
                  ))}
                </div>
              )}
            </Section>
          )}
          {quote?.text && (
            <Section title={job ? "From the session" : "From the conversation"}>
              <Quote who={quoteWho} text={quote.text} />
            </Section>
          )}
          {approval
            ? <ApprovalControls key={input.id} input={input} answer={answer} agent={session.agent} actionsRef={actionsRef} />
            : <QuestionControls key={input.id} input={input} answer={answer} agent={session.agent} who={who} job={job} actionsRef={actionsRef} />}
          <AnswerProblem answer={answer} />
        </>
      )}
    </>
  );
}

// ---- Running and queued ----------------------------------------------------------------------------------------------

/** A message row (the person's, yours, the schedule's) has no square: a square says a status. Its word still lines up. */
const MESSAGE_KINDS = new Set<LiveStep["kind"]>(["Person", "You", "Schedule"]);

function StepRow({ step, live, elapsed }: { step: LiveStep; live?: boolean; elapsed?: string }) {
  const square = live ? "bg-chart-1 motion-safe:animate-pulse" : step.failed ? "bg-destructive"
    : MESSAGE_KINDS.has(step.kind) ? "invisible" : "bg-placeholder";
  return (
    <li className="grid grid-cols-[76px_minmax(0,1fr)_auto] items-baseline gap-x-3 gap-y-0.5 border-b px-3 py-2.5 last:border-b-0 sm:grid-cols-[88px_minmax(0,150px)_minmax(0,1fr)_auto]">
      <span className="text-muted-foreground inline-flex items-center gap-2">
        <span aria-hidden="true" className={cn("size-2 shrink-0 -translate-y-px", square)} />
        {step.kind}
      </span>
      <span className={cn("truncate font-medium max-sm:col-start-2", !step.name && "max-sm:hidden")}>
        {step.name ? step.mono ? <code className="font-mono text-xs">{step.name}</code> : step.name : null}
      </span>
      <span className={cn("min-w-0 truncate max-sm:col-start-2", live ? "text-foreground" : step.failed ? "text-destructive" : "text-muted-foreground")}>
        {step.quoted ? `“${step.text}”` : step.text}
      </span>
      <span className="text-right tabular-nums max-sm:col-start-3 max-sm:row-start-1">{elapsed}</span>
    </li>
  );
}

function RunningPanel({ live, session, job, who, mine, messages, events, typical, stopping, titleId, actionsRef }: {
  live: Extract<Live, { kind: "running" }>; session: SessionDetail; job: boolean; who: Who; mine?: boolean; messages?: Message[];
  events?: SessionEvent[]; typical?: number; stopping: Stopping; titleId: string; actionsRef?: Ref;
}) {
  const now = useNow(1_000);
  const since = liveSince(live, events);
  const elapsed = elapsedSince(since, now);
  const cost = live.run?.usage.costUsd;
  const { steps, now: working } = liveSteps(messages ?? [], live.runId, {
    person: job ? undefined : who.full, model: modelName(session.model), job, mine, decisions: live.run?.inputs,
  });
  const question = job || !who.first
    ? "Stop this run now? It won't finish its reply. The session stays open, so a new message starts a new run."
    : `Stop this run now? ${who.first} won't get a reply to this message. The session stays open, so a new message starts a new run.`;
  return (
    <>
      <Title id={titleId}>{agentSubject(session.agent)} is working</Title>
      <Meta parts={[
        // The first second reads as a start, not as "0 sec".
        since !== undefined && (now - since < 1_000 ? "Just started" : `Working for ${elapsed}`),
        typical !== undefined && `${agentSubject(session.agent)} usually takes ${formatElapsed(typical)}`,
        !!cost && `${formatRunCost(cost)} on this run so far`,
      ]} />
      <StopControls runId={live.runId} stopping={stopping} question={question} keep="Keep it running" actionsRef={actionsRef} />
      <Section title="Steps so far">
        <Steps steps={steps} working={working} elapsed={elapsed} />
      </Section>
    </>
  );
}

/** A long run shows how it started and its latest steps; the ones between open on request. */
function Steps({ steps, working, elapsed }: { steps: LiveStep[]; working: LiveStep; elapsed?: string }) {
  const [all, setAll] = useState(false);
  const head = steps[0]?.quoted ? 1 : 0;
  const hidden = all || steps.length <= head + 5 ? 0 : steps.length - head - 4;
  return (
    <ol className="border text-[13px]/[18px]">
      {steps.slice(0, head).map((step, at) => <StepRow key={at} step={step} />)}
      {hidden > 0 && (
        <li className="border-b px-3 py-2.5">
          <InlineLink onClick={() => setAll(true)}>{hidden === 1 ? "Show 1 more step" : `Show ${hidden} more steps`}</InlineLink>
        </li>
      )}
      {steps.slice(head + hidden).map((step, at) => <StepRow key={head + hidden + at} step={step} />)}
      <StepRow step={working} live elapsed={elapsed} />
    </ol>
  );
}

function QueuedPanel({ live, session, job, who, slots, queueCause, behind, stopping, titleId, actionsRef }: {
  live: Extract<Live, { kind: "queued" }>; session: SessionDetail; job: boolean; who: Who; slots?: number | null;
  queueCause?: QueueCause; behind?: string;
  stopping: Stopping; titleId: string; actionsRef?: Ref;
}) {
  const now = useNow(1_000);
  const elapsed = elapsedSince(liveSince(live), now);
  const place = live.run.queuePosition;
  // Only a cause the run's own admission event names is said; otherwise it's just queued.
  const why = queueCause === "concurrency"
    ? `${slots ? `All ${slots} slots are` : "Every slot is"} busy. It starts when one frees up.`
    : queueCause === "rate_limit" ? "Waiting out a rate limit. It starts on its own in a moment."
    : behind ? null : "It starts on its own.";
  const after = !job && who.first ? ` ${who.first} sees a slower first reply, not an error.` : "";
  return (
    <>
      <Title id={titleId}>{agentSubject(session.agent)} is queued</Title>
      <Meta parts={[elapsed && `Queued ${elapsed}`, !!place && `${ordinal(place)} in line`]} />
      <p className="mt-3 text-sm/5 text-pretty">
        {why}
        {/* No slot or rate limit holds it, but this session's own run is still going: it starts when that one ends. */}
        {behind && <>It starts when <InlineLink onClick={() => openDrawer("run", behind)}>the current run</InlineLink> finishes.</>}
        {after}
      </p>
      {queueCause === "concurrency" && (
        <div className="mt-3">
          <Button variant="outline" size="sm" render={<Link to="settings/billing?from=limit" />}>Raise your limit</Button>
        </div>
      )}
      <StopControls
        runId={live.run.id}
        queued
        stopping={stopping}
        question="Take this run out of the queue? It won't run. The session stays open, so a new message starts a new run."
        keep="Keep it queued"
        actionsRef={actionsRef}
      />
    </>
  );
}

// ---- The panel -------------------------------------------------------------------------------------------------------

export type LivePanelProps = {
  live: Exclude<Live, { kind: "idle" }>;
  session: SessionDetail;
  job: boolean;
  who: Who;
  /** The live run was started from this browser's console: its message is yours. */
  mine?: boolean;
  /** The session's latest messages: the quote and the steps come from them. */
  messages?: Message[];
  /** The live run's events: a run that resumed has been working since then. */
  events?: SessionEvent[];
  pausedAt?: number;
  typical?: number;
  /** The account's limit on sessions running at once, when it has one. */
  slots?: number | null;
  /** Why the live run is queued, when its admission event says. */
  queueCause?: QueueCause;
  /** A queued run's own session has this other run going: it waits for it. */
  behind?: string;
  answer: Answering;
  stopping: Stopping;
  /** The panel's actions, which the toast never covers. */
  actionsRef?: Ref;
  /** The panel itself, to bring into view. */
  ref?: Ref;
};

/** The live run, above the tabs: a paused run to answer, a run at work, or one waiting for a slot. */
export function LivePanel({ ref, ...props }: LivePanelProps) {
  const { live } = props;
  const titleId = `live-${live.kind}-title`;
  // When the panel turns into the next state (sent, stopped), the button you pressed is gone: focus goes to the new
  // title, so the keyboard and screen readers carry on from here rather than from the top of the page.
  const state = live.kind === "waiting" ? `${live.kind}:${live.input.id}` : live.kind;
  const seen = useRef(state);
  useEffect(() => {
    if (seen.current === state) return;
    seen.current = state;
    if (!document.activeElement || document.activeElement === document.body) {
      document.getElementById(titleId)?.focus({ preventScroll: true });
    }
  }, [state, titleId]);
  return (
    <section ref={ref} aria-labelledby={titleId} className="bg-card mb-8 scroll-mt-6 border px-5 pt-[18px] pb-5">
      {live.kind === "waiting" ? <WaitingPanel {...props} live={live} titleId={titleId} />
        : live.kind === "running" ? <RunningPanel {...props} live={live} titleId={titleId} />
        : <QueuedPanel {...props} live={live} titleId={titleId} />}
    </section>
  );
}

