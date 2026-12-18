import { Fragment, useEffect, useState, type FormEvent, type ReactNode } from "react";
import { ArrowUp, ChevronDown, Loader2 } from "lucide-react";
import { trackOnboarding } from "@/lib/onboarding-events";
import { readGetStarted } from "@/lib/get-started";
import { AddCredit, CreditNotice, ExternalAction, MEMBER_CREDIT, NoticeRow, useFunding, fundingError } from "./funding";
import { SetupBand } from "@/components/brand";
import { ErrorAlert } from "@/components/common";
import { Button } from "@/components/ui/button";
import { Collapsible, CollapsibleContent, CollapsibleTrigger } from "@/components/ui/collapsible";
import { finished, type LiveRun } from "./live";
import { formatUsd, joinWords, plural } from "@/lib/format";
import { Link } from "@/lib/router";
import { usePreview } from "@/lib/preview";
import { cn } from "@/lib/utils";
import { elapsed, FileList, Label, Reply, StepList } from "./results";
import { pagesRead, writtenFiles } from "@/lib/work-steps";
import { CopyLabelButton, Dot, goToCode, LINK, MONO, runPath, useNow } from "./parts";

/** What a finished run did, in one line: "Read 6 pages and saved 1 file". */
function didLine(run: LiveRun) {
  const count = (tool: string) => run.steps.filter(step => step.tool === tool && step.status === "done").length;
  const files = writtenFiles(run.steps).filter(file => file.status === "done").length;
  const parts = [
    count("web_fetch") && `read ${plural(count("web_fetch"), "page")}`,
    count("web_search") && `searched the web${count("web_search") === 2 ? " twice" : count("web_search") > 2 ? ` ${count("web_search")} times` : ""}`,
    count("bash") && `ran ${plural(count("bash"), "command")}`,
    count("read") && `checked ${plural(count("read"), "file")}`,
    files && `saved ${plural(files, "file")}`,
  ].filter((part): part is string => !!part);
  const line = parts.length ? joinWords(parts) : "answered";
  return line.charAt(0).toUpperCase() + line.slice(1);
}

export const working = (run?: LiveRun) => run?.status === "queued" || run?.status === "running";
export const stopped = (run?: LiveRun) => run?.status === "failed" || run?.status === "cancelled";

function RunStatus({ run, now }: { run?: LiveRun; now: number }) {
  const time = run?.status === "running" && elapsed(run, now);
  const [tone, status] = run?.status === "cancelled" ? ["idle", "Cancelled"] as const
    : run?.status === "failed" ? ["failed", "Stopped"] as const
    : run?.status === "queued" ? ["idle", "Queued"] as const
    : run?.status === "input_required" ? ["waiting", "Needs you"] as const
    : ["live", run ? "Running" : "Starting"] as const;
  return (
    <span role="status" className="text-muted-foreground flex shrink-0 items-center gap-2 text-[13px]/5">
      <Dot tone={tone} />
      {status}
      {time && <span className="tabular-nums">· {time}</span>}
    </span>
  );
}

type Recovery = {
  onRetry?: () => Promise<void>;
  retryDisabled?: boolean;
  slug?: string | null;
  onAnotherSite?: () => void;
  choosingSite?: boolean;
  savedAgent?: boolean;
};

function RunAction({ run, onRetry, retryDisabled, slug, onAnotherSite, choosingSite, site, savedAgent, className }: Recovery & {
  run: LiveRun; site?: string; className?: string;
}) {
  const funding = useFunding();
  const preview = usePreview();
  const [retrying, setRetrying] = useState(false);
  const [refused, setRefused] = useState(false);
  if (run.status === "input_required") {
    const prompt = run.inputs.find(input => input.status === "pending" && input.kind === "question")?.prompt;
    const question = [prompt?.question, prompt?.message].find((text): text is string => typeof text === "string" && !!text.trim())?.trim();
    return (
      <NoticeRow kind="question" title={question} className={className} actions={
        <ExternalAction href={`/console/${runPath(preview, run.sessionId)}`}>Answer</ExternalAction>
      }>{question ?? "It has a question for you."}</NoticeRow>
    );
  }
  const cancelled = run.status === "cancelled" && !refused;
  const credit = !cancelled && (fundingError(run.error) || refused);
  async function retry() {
    if (!funding.ready || !onRetry || retryDisabled || retrying) return;
    setRetrying(true);
    try {
      await onRetry();
    } catch (error) {
      // The stopped card remains retryable. Never expose the provider's error text.
      setRefused(fundingError(error));
    } finally {
      setRetrying(false);
    }
  }
  const timedOut = run.error?.category === "timeout" || run.error?.code === "timeout";
  const message = cancelled ? "This run was stopped before it finished." : credit ? (
    <>You&apos;re out of credit.{savedAgent && " Your agent is saved."}{funding.admin === false && " " + MEMBER_CREDIT}</>
  ) : onAnotherSite ? (
    <>Couldn&apos;t finish reading {site}.{timedOut && " The site took too long to answer."}</>
  ) : "It stopped before finishing.";
  return (
    <NoticeRow kind={cancelled ? "cancelled" : "warning"} className={className} actions={choosingSite ? null : !onRetry ? (
      <OpenAgent agentId={run.sessionId} slug={slug} variant="link" />
    ) : credit ? (
      <>
        {funding.admin !== false && <AddCredit />}
        <button type="button" className={LINK} disabled={retryDisabled || retrying} onClick={retry}>Try again</button>
      </>
    ) : (
      <>
        <Button type="button" size="sm" disabled={retryDisabled || retrying} onClick={retry}>Try again</Button>
        {onAnotherSite && <button type="button" className={LINK} onClick={onAnotherSite}>Use another site</button>}
      </>
    )}>
      {message}
    </NoticeRow>
  );
}

/** What a finished run did, how long it took and what it cost: "Read 6 pages… · 26 sec · $0.06". */
function RunLine({ run, now }: { run: LiveRun; now: number }) {
  return (
    <>
      {didLine(run)}
      <span className="text-muted-foreground">
        {elapsed(run, now) && ` · ${elapsed(run, now)}`}
        {run.costUsd !== undefined && <> · <span className={MONO}>{formatUsd(run.costUsd)}</span></>}
      </span>
    </>
  );
}

/**
 * An agent at work, then done, on every path. While it works: its name and job, the task it was given, each step as
 * it happens and each file as it's written. Done: one line for what it did (its task and steps a click away), its
 * answer with Copy, its files with Download, then `extra` and `children` (the follow-ups), all inside the card.
 * `answer` replaces the run's own text (the demo shows its opening without the questions).
 */
export function AgentRunCard({ title, line, task, run, site, starting, limit = 8, answer, extra, children, showReply = true, ...recovery }: Recovery & {
  title: ReactNode;
  line?: ReactNode;
  task?: string;
  run?: LiveRun;
  site?: string;
  starting?: string;
  limit?: number;
  answer?: string;
  /** Under the files: a quiet line, like the keys it uses. */
  extra?: ReactNode;
  /** The follow-ups, at the card's foot. */
  children?: ReactNode;
  showReply?: boolean;
}) {
  const done = run?.status === "completed";
  const now = useNow(run?.status === "running");
  const count = pagesRead(run?.steps ?? []);
  const subtitle = run?.status === "queued" ? "Starting in a moment"
    : site && stopped(run) ? count ? `Stopped after reading ${plural(count, "page")}` : "Stopped before reading any pages"
    : line;
  const emptyQueue = run?.status === "queued" && !run.steps.length;
  const files = writtenFiles(run?.steps ?? []);
  const [stepsOpen, setStepsOpen] = useState(false);
  const text = answer ?? run?.text;
  return (
    <section aria-label={typeof title === "string" ? title : "Your agent"} className="bg-card border">
      <header className="flex items-start gap-4 px-4 py-4 sm:px-5">
        <div className="min-w-0 flex-1">
          <h2 className="text-[15px]/[22px] font-semibold text-pretty">{title}</h2>
          {subtitle && <p className="text-muted-foreground mt-0.5 text-[13px]/5 text-pretty">{subtitle}</p>}
        </div>
        {!done && <RunStatus run={run} now={now} />}
      </header>

      {task && !done && !emptyQueue && (
        <div className="border-t px-4 py-3 sm:px-5">
          <Label>First task</Label>
          <p className="text-[13px]/5 text-pretty">{task}</p>
        </div>
      )}

      {!done && (!run || run.status === "running" || run.steps.length > 0) && (
        <div className="border-t px-4 py-2.5 sm:px-5">
          <StepList run={run} site={site} starting={starting} limit={limit} />
        </div>
      )}

      {done && run && (
        <Collapsible open={stepsOpen} onOpenChange={setStepsOpen} className="border-t">
          <CollapsibleTrigger className="group/row hover:bg-muted/60 focus-visible:ring-ring flex w-full cursor-pointer flex-wrap items-center gap-x-2.5 gap-y-1.5 px-4 py-2.5 text-left outline-none transition-colors focus-visible:ring-2 focus-visible:ring-inset sm:px-5">
            <span className="flex w-full min-w-0 items-start gap-2.5 sm:flex-1 sm:items-center">
              <Dot tone="done" className="max-sm:mt-[7px]" />
              <span className="min-w-0 flex-1 text-[13px]/5"><RunLine run={run} now={now} /></span>
            </span>
            <span className="text-muted-foreground group-hover/row:text-foreground flex shrink-0 items-center gap-1 text-[13px]/5 font-medium transition-colors">
              {stepsOpen ? "Hide steps" : task ? "Task and steps" : "Show steps"}
              <ChevronDown aria-hidden="true" className="size-3.5 transition-transform duration-150 group-data-panel-open/row:rotate-180 motion-reduce:transition-none" />
            </span>
          </CollapsibleTrigger>
          <CollapsibleContent>
            <div className="flex flex-col gap-3 px-4 pb-3 sm:px-5">
              {task && (
                <div className="pl-4">
                  <Label>First task</Label>
                  <p className="text-[13px]/5 text-pretty">{task}</p>
                </div>
              )}
              <StepList run={run} site={site} />
            </div>
          </CollapsibleContent>
        </Collapsible>
      )}

      {done && showReply && text && (
        <div className="animate-in fade-in flex flex-col gap-3 border-t px-4 pt-4 pb-3 duration-300 motion-reduce:animate-none sm:px-5">
          <Reply text={text} />
          <div className="-ml-2.5">
            <CopyLabelButton value={text} label="Copy answer" />
          </div>
        </div>
      )}

      {files.length > 0 && (
        <div className="border-t px-4 py-2.5 sm:px-5">
          <FileList files={files} />
        </div>
      )}
      {run && (stopped(run) || run.status === "input_required") && (
        <RunAction key={run.id} run={run} site={site} className="border-t px-4 py-3 sm:px-5" {...recovery} />
      )}
      {done && extra}
      {done && children}
    </section>
  );
}

/** "This is a real camelRun agent at work in your account." Said once, above the agent while it works. */
export function RealAgentLine({ children = "This is a real camelRun agent at work in your account." }: { children?: ReactNode }) {
  return (
    <p className="animate-in fade-in text-muted-foreground text-[13px]/5 duration-300 motion-reduce:animate-none">{children}</p>
  );
}

// ---- Talking to it

export const COMPOSER_ID = "start-composer";

/**
 * Follow-ups with the agent, at the foot of its card: each question, what it did (with time and cost) and its answer,
 * then a box to ask another. `suggestions` are questions to tap (the demo's visitor questions); each goes once asked.
 */
export function Conversation({ session, name, asked, runs, onAsk, suggestions = [], site, placeholder }: {
  session: string;
  name: string;
  asked: { runId: string; prompt: string }[];
  runs: Record<string, LiveRun>;
  onAsk: (prompt: string, source: "typed" | "suggested") => Promise<void>;
  suggestions?: string[];
  site?: string;
  placeholder?: string;
}) {
  const [draft, setDraft] = useState(() => {
    return readGetStarted().attempts?.ask?.findLast(row => row.form?.session === session)?.form?.value ?? "";
  });
  const [sending, setSending] = useState(false);
  const [error, setError] = useState<string>();
  const funding = useFunding();
  const busy = sending || asked.some(item => !finished(runs[item.runId]));
  const left = suggestions.filter(question => !asked.some(item => item.prompt === question));
  const now = useNow(busy);

  const last = asked.at(-1);
  const failed = last && runs[last.runId];
  useEffect(() => {
    if (last && fundingError(failed?.error)) setDraft(current => current || last.prompt);
  }, [last, failed?.error]);
  async function send(text: string, source: "typed" | "suggested" = "typed") {
    const prompt = text.trim();
    if (!prompt || busy || !funding.ready) return;
    setSending(true);
    setError(undefined);
    setDraft("");
    try {
      await onAsk(prompt, source);
    } catch (caught) {
      if (!fundingError(caught)) setError((caught as Error).message || "It didn't go through. Try again.");
      setDraft(current => current || prompt);
    } finally {
      setSending(false);
    }
  }

  return (
    <div aria-label={`Talk to ${name}`} role="group" className="flex flex-col gap-4 border-t px-4 pt-4 pb-4 sm:px-5">
      {asked.length > 0 && (
        <div className="flex flex-col gap-4" aria-live="polite">
          {asked.map(item => {
            const run = runs[item.runId];
            const done = finished(run);
            return (
              <Fragment key={item.runId}>
                <div className="flex justify-end">
                  <div className="bg-muted max-w-[85%] border px-3.5 py-2 text-sm/5 break-words whitespace-pre-wrap">{item.prompt}</div>
                </div>
                <div className="flex min-w-0 flex-col gap-2">
                  {run?.status === "completed"
                    ? <p className="flex items-center gap-2.5 text-[13px]/5"><Dot tone="done" /><span><RunLine run={run} now={now} /></span></p>
                    : (run?.steps.length ?? 0) > 0 && <StepList run={run} site={site} />}
                  {run && (run.status === "input_required" || run.status === "queued") ? <RunStatus run={run} now={now} /> : run?.text && !stopped(run)
                    ? <Reply text={run.text} streaming={!done} />
                    : !done && (run?.steps.length ?? 0) === 0 && (
                      <p className="text-muted-foreground flex items-center gap-2.5 text-[13px]/5"><Dot tone="live" />Thinking…</p>
                    )}
                  {run && (run.status === "input_required" || (stopped(run) && !fundingError(run.error))) && (
                    <RunAction run={run} onRetry={() => send(item.prompt)} className="border-t pt-3" />
                  )}
                </div>
              </Fragment>
            );
          })}
        </div>
      )}

      {left.length > 0 && (
        <div className="flex flex-wrap gap-2">
          {left.map(question => (
            <Button
              key={question}
              type="button"
              variant="outline"
              className="h-auto max-w-full py-1.5 text-left whitespace-normal"
              disabled={busy || !funding.ready}
              onClick={() => void send(question, "suggested")}
            >
              {question}
            </Button>
          ))}
        </div>
      )}

      <ErrorAlert error={error} title="That didn't go through" className="mb-0" />

      <form
        onSubmit={(event: FormEvent) => {
          event.preventDefault();
          void send(draft);
        }}
      >
        <div className="focus-within:border-ring focus-within:ring-ring bg-background flex items-end gap-2 border p-1.5 pl-2 transition-shadow focus-within:ring-1">
          <textarea
            id={COMPOSER_ID}
            aria-label={`Message ${name}`}
            rows={1}
            className="placeholder:text-placeholder max-h-40 min-h-8 flex-1 resize-none bg-transparent px-1.5 py-1 text-base/6 outline-none [field-sizing:content] md:text-sm/6"
            placeholder={placeholder ?? "Ask it a follow-up…"}
            value={draft}
            onChange={event => setDraft(event.target.value)}
            onKeyDown={event => {
              if (event.key === "Enter" && !event.shiftKey && !event.nativeEvent.isComposing && event.keyCode !== 229) {
                event.preventDefault();
                void send(draft);
              }
            }}
          />
          <Button type="submit" size="sm" variant="outline" disabled={!funding.ready || busy || !draft.trim()} className={cn("mb-0.5", busy && "cursor-progress")}>
            {busy ? <Loader2 className="animate-spin" data-icon="inline-start" /> : <ArrowUp data-icon="inline-start" />}
            Send
          </Button>
        </div>
      </form>
      <CreditNotice fullWidth />
    </div>
  );
}

// ---- The finish

/** The brand's second moment: one job done. It doesn't claim more (it runs when asked). */
export function FinishBand({ name }: { name: string }) {
  return (
    <div className="animate-in fade-in slide-in-from-top-1 duration-300 motion-reduce:animate-none">
      <SetupBand eyebrow="YOU'RE SET UP" title="First job done">
        {name} did one job. It keeps its files and memory, so you can ask it again or call it from your code.
      </SetupBand>
    </div>
  );
}

/** Opens the agent in the console. */
export function OpenAgent({ agentId, slug, variant = "outline" }: { agentId: string; slug?: string | null; variant?: "outline" | "default" | "link" }) {
  const to = runPath(usePreview(), agentId, slug);
  const track = () => trackOnboarding({ type: "action", action: "next_link", option: "open_agent" });
  if (variant === "link") return <Link className={LINK} to={to} onClick={track}>Open agent</Link>;
  return <Button variant={variant} render={<Link to={to} onClick={track} />}>Open agent</Button>;
}

/** "Developer? Call it from code": the code steps, quietly, where the person probably isn't one. */
export function DevLink({ agentKey }: { agentKey: string }) {
  return (
    <p className="text-muted-foreground text-[13px]/5">
      Developer?{" "}
      <button type="button" className={LINK} onClick={() => goToCode(agentKey)}>Call it from code</button>
    </p>
  );
}

/** An optional sentence and link, then two buttons, the main one last. */
export function EndRow({ children, link, secondary, primary }: { children?: ReactNode; link?: ReactNode; secondary: ReactNode; primary: ReactNode }) {
  return (
    <section aria-label="What next" className="flex flex-col gap-3 sm:flex-row sm:items-center sm:justify-between sm:gap-6">
      <div className="flex max-w-md flex-col gap-1">
        {children && <p className="text-muted-foreground text-[13px]/5 text-pretty">{children}</p>}
        {link}
      </div>
      <div className="flex shrink-0 gap-2">
        {secondary}
        {primary}
      </div>
    </section>
  );
}
