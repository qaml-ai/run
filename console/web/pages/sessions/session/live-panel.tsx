import { Requester, requester } from "@/lib/requester";
import { Suspense, useCallback, useEffect, useRef, useState, type ReactNode } from "react";
import { Loader2 } from "lucide-react";
import { DocsLink } from "@/components/info-tip";
import { InlineLink } from "@/components/obs/inline-link";
import { Button } from "@/components/ui/button";
import { Collapsible, CollapsibleContent } from "@/components/ui/collapsible";
import { Skeleton } from "@/components/ui/skeleton";
import { Textarea } from "@/components/ui/textarea";
import { openDrawer } from "@/lib/drawers";
import { elicitation } from "@/lib/elicitation";
import { cancelRun } from "@/lib/client/sessions";
import { ApiError } from "@/lib/client/request";
import type { Message, PendingInput, SessionDetail, SessionEvent } from "@/lib/client/types";
import { formatAgo, formatElapsed, formatRunCost } from "@/lib/time-words";
import { cn, lazyNamed } from "@/lib/utils";
import { CONTROL, type Answering } from "./answer";
import {
  agentSubject, approvalSummary, approvalTool, argumentRows, argumentsJson, askedBy, elapsedSince, expiryWords, liveSince, liveSteps,
  modelName, ordinal, personFullName, quoteBeforePause, questionText, suggestedAnswers, useNow, type Live, type LiveStep,
} from "./live";
import { AnswerProblem, Clamped, heldLook, HoldRow, holdsRow, Mono, off, Problem, Section, type Ref } from "./panel-parts";
import type { SessionOwner } from "./owner";
import { BlockedSignIn, isYourSignIn, TheirSignIn, YourSignIn } from "./sign-in";
import { Link } from "@/lib/router";
import type { Toaster } from "./toast";

/** Few runs wait on a form, so what reads and draws one loads when one does. */
const RequestForm = lazyNamed(() => import("./request-form"), "RequestForm");

type QueueCause = "concurrency" | "rate_limit";
type Who = { first?: string; full?: string };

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

/** The form's shape while its code loads. */
function FormSkeleton({ schema }: { schema: Record<string, unknown> }) {
  const count = Math.min(4, Object.keys(schema.properties ?? {}).length);
  return (
    <div aria-hidden="true" className="mt-[52px] grid max-w-xl gap-5">
      {Array.from({ length: count }, (_, at) => <div key={at} className="grid gap-2"><Skeleton className="h-5 w-28" /><Skeleton className="h-8" /></div>)}
      <Skeleton className="h-8 w-36" />
    </div>
  );
}

function WaitingPanel({ live, session, owner, onCheckAgain, job, who, mine, messages, pausedAt, answer, stopping, titleId, actionsRef }: {
  live: Extract<Live, { kind: "waiting" }>; session: SessionDetail; owner: SessionOwner | "unknown" | undefined; onCheckAgain: () => void;
  job: boolean; who: Who; mine?: boolean; messages?: Message[];
  pausedAt?: number; answer: Answering; stopping: Stopping; titleId: string; actionsRef?: Ref;
}) {
  const { input, more, ask } = live;
  const now = useNow(30_000);
  const agent = agentSubject(session.agent);
  const tool = approvalTool(input);
  const approval = input.kind === "approval" || (!!tool && input.prompt.clientTool === true);
  const question = questionText(input);
  const summary = approval ? approvalSummary(input) : undefined;
  const person = approval && requester(input.prompt.person);
  const options = ask === "question" ? suggestedAnswers(input) : [];
  const busy = answer.phase !== "ready";
  const quote = messages && quoteBeforePause(messages, input.runId, job);
  const quoteWho = quote?.role === "assistant" ? session.agent ?? "Agent"
    : job ? "Schedule" : mine && quote?.runId === input.runId ? "You" : who.full;
  const yours = isYourSignIn(input, !!mine);
  const signInFor = yours ? "you" : personFullName(input.actor) ?? "someone";
  const from = ask === "form" || ask === "sign-in" ? askedBy(input, session.mcpServers) : {};
  const asked = elicitation(input.prompt);
  const stop = (reason: string) => (
    // Nothing here can answer it, so a run that will never be answered has a way out other than waiting to expire.
    <StopControls
      runId={input.runId}
      stopping={stopping}
      question={`Stop this run now? ${reason}${job || !who.first ? "" : `, so ${who.first} won't get a reply to this message`}. The session stays open; a new message starts a new run.`}
      keep="Keep waiting"
      actionsRef={actionsRef}
    />
  );
  const appAnswers = (
    <>
      <p className="text-muted-foreground mt-4 text-[13px]/5">
        Your app answers this one through the API, so it can't be answered here.{" "}
        <DocsLink page="human-input" className="font-normal" />
      </p>
      {stop("It's waiting on an answer this page can't give")}
    </>
  );
  const words = question && (
    <Section title="What it asked">
      <Clamped className="text-base/6 break-words whitespace-pre-line">“{question}”</Clamped>
    </Section>
  );
  const context = quote?.text && (
    <Section title={job ? "From the session" : "From the conversation"}>
      <Quote who={quoteWho} text={quote.text} />
    </Section>
  );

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
          : approval && tool ? <>{agent} wants to run <Mono>{tool}</Mono></>
          : ask === "form" ? `${agent} asked for some details`
          : ask !== "sign-in" ? `${agent} asked a question`
          : yours && owner ? `${agent} asked for a sign-in` : `${agent} is waiting for ${signInFor} to sign in`}
      </Title>
      {person && <p><Requester person={person} /></p>}
      {summary && (
        <p className="text-muted-foreground mt-0.5 text-[13px]/[18px] break-words">
          {agent} wants to run {tool ? <Mono>{tool}</Mono> : "a tool"}
        </p>
      )}
      {from.server && (
        <p className="text-muted-foreground mt-0.5 text-[13px]/[18px] break-words">
          Asked by the <Mono>{from.server}</Mono> MCP server{from.tool && <>, for <Mono>{from.tool}</Mono></>}
        </p>
      )}
      <Meta parts={[
        pausedAt !== undefined && `paused ${formatAgo(pausedAt, now)}`,
        `expires ${expiryWords(input.expiresAt, now)} if no one answers`,
      ]} />

      {ask === "app" ? appAnswers : ask === "sign-in" ? (
        yours && owner ? (
          <BlockedSignIn input={input} answer={answer} agent={session.agent} owner={owner} onCheckAgain={onCheckAgain} actionsRef={actionsRef} />
        ) : yours ? (
          <YourSignIn key={input.id} input={input} answer={answer} agent={session.agent} actionsRef={actionsRef} />
        ) : (
          <>
            <TheirSignIn input={input} job={job} owner={owner} />
            {stop("It's waiting on a sign-in this page can't finish")}
          </>
        )
      ) : asked?.mode === "form" ? (
        <>
          {words}
          {context}
          <Suspense fallback={<FormSkeleton schema={asked.schema} />}>
            <RequestForm
              key={input.id}
              input={input}
              schema={asked.schema}
              server={from.server}
              asWho={job ? undefined : who.first}
              answer={answer}
              agent={session.agent}
              actionsRef={actionsRef}
              otherwise={appAnswers}
            />
          </Suspense>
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
          {context}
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
  /** Whose session it is when it isn't yours, or "unknown" when the page couldn't check: no sign-in page then. */
  owner: SessionOwner | "unknown" | undefined;
  /** Read again what says whose session it is. */
  onCheckAgain: () => void;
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

