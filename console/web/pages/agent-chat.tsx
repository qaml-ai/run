import { Fragment, memo, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type FormEvent, type ReactNode } from "react";
import { AlertTriangle, ArrowUp, Check, ChevronRight, Loader2, Paperclip, X } from "lucide-react";
import { AgentMarkdown } from "@/components/agent-markdown";
import { creditRecovery, CreditRecoveryAlert } from "@/components/credit-recovery-alert";
import { DocsLink, InfoTip } from "@/components/info-tip";
import { PreciseMoney } from "@/components/money";
import { RelativeTime } from "@/components/relative-time";
import { Alert, AlertAction, AlertDescription, AlertTitle } from "@/components/ui/alert";
import { Tag } from "@/components/status";
import { Button } from "@/components/ui/button";
import { Collapsible, CollapsibleContent, CollapsibleTrigger } from "@/components/ui/collapsible";
import { Input } from "@/components/ui/input";
import { Skeleton } from "@/components/ui/skeleton";
import { ToggleGroup, ToggleGroupItem } from "@/components/ui/toggle-group";
import {
  api,
  ApiError,
  fetchConsole,
  v2Path,
  type AgentEventRecord,
  type Billing,
  type PendingInputView,
  type RunRecord,
  type StoredMessage,
} from "@/lib/api";
import { useBillingContext } from "@/lib/billing-context";
import { followsDefault } from "@/lib/default-model";
import { formatDateTime } from "@/lib/format";
import { answerableHere, inputOptions, inputText, replyFrom, type ReplyFrom } from "@/lib/inputs";
import { Link } from "@/lib/router";
import { cn, fileToBase64 } from "@/lib/utils";
import { errorLabel, isCreditErrorCode, sanitizeErrorSummary } from "./agent/errors";
import { transcriptsByRun, type RunAttachment } from "./agent/run-history";

interface LiveToolCall {
  id: string;
  name: string;
  argsJson?: string;
  status: "running" | "done" | "error";
  result?: string;
}

/** An approval you gave or refused, kept in the transcript as one line. */
interface Decision {
  id: string;
  runId: string;
  toolCallId: string;
  /** The tool it was about, when the request names one. */
  tool?: string;
  approved: boolean;
}

const toolOf = (input: PendingInputView) => (typeof input.prompt?.tool === "string" ? input.prompt.tool : undefined);

/** The approvals the runs record as answered or denied. They come with the runs list, so they survive a reload. */
export function decisionsFrom(runs: RunRecord[]): Decision[] {
  return runs.flatMap(run => (run.inputs ?? [])
    .filter(input => input.kind === "approval" && (input.status === "answered" || input.status === "denied"))
    .map(input => ({ id: input.id, runId: input.runId, toolCallId: input.toolCallId, tool: toolOf(input), approved: input.status === "answered" })));
}

/** "You approved merge_pull_request", after the tool call it was about. */
function DecisionLine({ decision }: { decision: Decision }) {
  const Mark = decision.approved ? Check : X;
  return (
    <p data-decision={decision.id} className="text-muted-foreground flex items-center gap-2 text-[13px]/5">
      <Mark className="size-3.5 shrink-0" aria-hidden="true" />
      <span className="min-w-0 break-words">
        You {decision.approved ? "approved" : "denied"}{" "}
        {decision.tool ? <span className="text-foreground font-mono text-xs">{decision.tool}</span> : "the request"}
      </span>
    </p>
  );
}

/** The empty chat's suggestions: first messages that suit any agent, whatever its instructions say. */
export const CHAT_STARTERS = [
  "Explain what you do in two sentences",
  "List the tools you can use",
  "Walk me through a typical task",
];

/** Under a finished run's last reply: what the run cost, when it ended, and a link to it in Runs. */
function RunLine({ agentId, run }: { agentId: string; run: RunRecord }) {
  return (
    <p data-run-line={run.id} className="text-muted-foreground -mt-4 flex flex-wrap items-center gap-x-1.5 text-[13px]/5">
      <span className="sr-only">Cost</span>
      <PreciseMoney usd={run.usage?.costUsd ?? 0} className="font-mono text-xs tabular-nums" />
      <span aria-hidden="true">·</span>
      <RelativeTime value={run.endedAt ?? run.startedAt} />
      <span aria-hidden="true">·</span>
      <Link
        to={`agents/${agentId}/runs?run=${encodeURIComponent(run.id)}`}
        className="text-foreground font-medium whitespace-nowrap underline underline-offset-4"
      >
        Open run
      </Link>
    </p>
  );
}

const FINISHED = new Set<RunRecord["status"]>(["completed", "failed", "cancelled"]);

/** Parses an SSE ReadableStream into individual event records. */
async function consumeSse(
  response: Response,
  onEvent: (event: AgentEventRecord) => void,
  signal: AbortSignal,
) {
  if (!response.body) return;
  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let buffer = "";
  let dataLines: string[] = [];

  const flush = () => {
    if (!dataLines.length) return;
    const raw = dataLines.join("\n");
    dataLines = [];
    if (!raw || raw === "[DONE]") return;
    try {
      const parsed = JSON.parse(raw) as AgentEventRecord;
      if (parsed && typeof parsed.type === "string") onEvent(parsed);
    } catch {
      // ignore heartbeat/malformed chunks
    }
  };

  try {
    while (!signal.aborted) {
      const { done, value } = await reader.read();
      if (done) break;
      buffer += decoder.decode(value, { stream: true });
      let idx: number;
      while ((idx = buffer.indexOf("\n")) !== -1) {
        let line = buffer.slice(0, idx);
        buffer = buffer.slice(idx + 1);
        if (line.endsWith("\r")) line = line.slice(0, -1);
        if (line === "") {
          flush();
          continue;
        }
        if (line.startsWith(":")) continue;
        if (line.startsWith("data:")) {
          const rest = line.slice(5);
          dataLines.push(rest.startsWith(" ") ? rest.slice(1) : rest);
        }
      }
    }
    flush();
  } finally {
    try { await reader.cancel(); } catch {}
    reader.releaseLock();
  }
}

/** A name in a sentence: a channel, a tool, the user an actor names. Names break between words, never inside one. */
const Mono = ({ children }: { children: ReactNode }) => <span className="text-foreground font-mono text-xs break-words">{children}</span>;

/** Who is expected to reply, in one sentence (`replyFrom`). It never makes it the reader's job unless no one else is. */
function whoReplies(from: ReplyFrom, { approval, channel, tool, form }: { approval: boolean; channel?: string; tool?: string; form: boolean }): ReactNode {
  const where = channel ? <Mono>{channel}</Mono> : "its channel";
  switch (from.kind) {
    case "anyone":
      if (form) return "It needs a form or a sign-in the console can't show yet, so your app replies.";
      return approval ? "Anyone on your account can approve or deny it here." : "Anyone on your account can reply here.";
    case "channel":
      if (approval) return <>An approver in {where} replies in {from.platform}.</>;
      if (from.platform === "Email") return <>The person who wrote to {where} replies by email.</>;
      return <>The person who wrote in {where} replies in {from.platform}.</>;
    case "server":
      return from.user
        ? <>Asked for <Mono>{from.user}</Mono> through {where}, so your server replies.</>
        : <>Asked through {where}, so your server replies.</>;
    case "actor":
      return <>Your app started this for its user <Mono>{from.actor}</Mono>, who replies through your app. The console can't reply for them.</>;
    case "code":
      return <>Your app runs {tool ? <Mono>{tool}</Mono> : "this tool"} and sends back its result.</>;
  }
}

/** Past this, a value is laid out as code under its name rather than in the line. */
const INLINE_CHARS = 80;
/**
 * A value as it reads in the line: a string as sent, anything else as compact JSON (a short array stays on one line).
 * Undefined when it has to be laid out as code: a multi-line or long string, or JSON too long for the line.
 */
function inlineArgument(value: unknown): string | undefined {
  const text = typeof value === "string" ? value : JSON.stringify(value);
  return text !== undefined && !text.includes("\n") && text.length <= INLINE_CHARS ? text : undefined;
}
/** Whitespace can change a command, and a comma can be part of an array item: code keeps each argument intact. */
const codeArgument = (value: unknown) => typeof value === "string" ? value : JSON.stringify(value, null, 2);

/**
 * A tool's arguments, name by name, in one muted frame. A short value reads in the line. A long or multi-line one is
 * laid out exactly as sent, scrolling sideways rather than wrapping, so a long command never seems to have a line
 * break it doesn't have; it sits bare in the frame (no second box, no header bar). Names break between words.
 */
function ToolArgs({ args }: { args: unknown }) {
  if (!args || typeof args !== "object" || Array.isArray(args)) {
    const inline = inlineArgument(args);
    return inline !== undefined
      ? <p className="bg-muted border px-3 py-2 font-mono text-xs/5 wrap-anywhere whitespace-pre-wrap">{inline}</p>
      : <pre className="bg-muted overflow-x-auto border px-3 py-2 font-mono text-xs/5 whitespace-pre">{codeArgument(args)}</pre>;
  }
  return (
    <dl className="bg-muted grid grid-cols-[auto_minmax(0,1fr)] gap-x-4 gap-y-1.5 border px-3 py-2 text-[13px]/5">
      {Object.entries(args).map(([name, value]) => {
        const inline = inlineArgument(value);
        return (
          <Fragment key={name}>
            <dt className="text-muted-foreground font-mono text-xs/5 break-words">{name}</dt>
            {inline !== undefined
              ? <dd className="min-w-0 font-mono wrap-anywhere whitespace-pre-wrap">{inline}</dd>
              : <dd className="min-w-0"><pre className="overflow-x-auto font-mono text-[13px]/5 whitespace-pre">{codeArgument(value)}</pre></dd>}
          </Fragment>
        );
      })}
    </dl>
  );
}

/**
 * A run paused for a reply: what it asks, who is expected to reply (`replyFrom`: the person in a channel
 * conversation, a user the account's app named, that app, or anyone on the account), and until when. The reply
 * controls show where the console can reply: first when no one in particular was asked, behind "Reply here instead"
 * ("Approve or deny here instead" for an approval) when the person in a channel conversation is the one expected, and not at all where only the account's app can (the
 * API refuses the console there).
 */
function PendingInputCard({
  agentId,
  agentName,
  channelName,
  input,
  run,
  onResolved,
}: {
  agentId: string;
  agentName: string;
  /** The channel that made this agent, to say where its person answers. */
  channelName?: string;
  input: PendingInputView;
  /** The run it paused, for who started it. */
  run?: Pick<RunRecord, "actor">;
  /** Called once the answer is in; `approved` is false for a denial. */
  onResolved: (approved: boolean) => void;
}) {
  const [answer, setAnswer] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string>();

  async function respond(payload: { approved?: boolean; answer?: unknown }) {
    setBusy(true);
    setError(undefined);
    try {
      await api(`/v2/agents/${encodeURIComponent(agentId)}/inputs/${encodeURIComponent(input.id)}`, {
        method: "POST",
        body: { ...payload, wait: false },
      });
      onResolved(payload.approved !== false);
    } catch (caught) {
      setError(caught instanceof ApiError && caught.status === 403 && caught.code === "input_actor_mismatch"
        ? "Only the person this question is for can reply. The console can't reply for them."
        : (caught as Error).message);
    } finally {
      setBusy(false);
    }
  }

  const prompt = input.prompt ?? {};
  const tool = typeof prompt.tool === "string" ? prompt.tool : undefined;
  const approval = input.kind === "approval";
  const options = inputOptions(input);
  const from = replyFrom(run, input);
  const here = answerableHere(from, input);
  const asked = approval && tool
    ? <>{agentName} wants to run <Tag>{tool}</Tag></>
    : typeof prompt.question === "string" || typeof prompt.message === "string" || prompt.clientTool === true
      ? inputText(input)
      : approval ? `${agentName} wants an approval to go on.` : `${agentName} needs a reply to go on.`;

  // A channel can point someone to a sign-in URL, but its text replies can't supply a form's structured answer.
  const elicitation = prompt.elicitation as { mode?: string } | undefined;
  const channelForm = from.kind === "channel" && elicitation?.mode === "form";
  const who = channelForm
    ? `This question is a form, which can't be answered from ${from.platform} or here. Answer it through the API.`
    : whoReplies(from, { approval, channel: channelName, tool, form: elicitation !== undefined });
  const after = approval ? <>it goes on without running {tool ? <Mono>{tool}</Mono> : "the tool"}</> : "it goes on without one";
  // Where only the account's app can reply, the docs say how.
  const docs = !here && (from.kind !== "channel" || channelForm);
  const opened = useRef<HTMLDivElement>(null);

  const controls = approval ? (
    <div className="flex gap-2">
      <Button disabled={busy} onClick={() => void respond({ approved: true })}>
        {busy && <Loader2 className="animate-spin" data-icon="inline-start" />}Approve
      </Button>
      <Button variant="outline" disabled={busy} onClick={() => void respond({ approved: false })}>
        Deny
      </Button>
    </div>
  ) : (
    <div className="grid gap-2">
      {options.length > 0 && (
        // The agent's own suggestions reply in one click; the field below takes anything else.
        <div className="flex flex-wrap gap-2" role="group" aria-label="Suggested replies">
          {options.map(option => (
            <Button key={option} variant="outline" disabled={busy} className="h-auto min-h-8 max-w-full py-1.5 text-left whitespace-normal" onClick={() => void respond({ approved: true, answer: option })}>
              {option}
            </Button>
          ))}
        </div>
      )}
      <form
        className="flex gap-2"
        onSubmit={(event: FormEvent) => {
          event.preventDefault();
          if (!answer.trim()) return;
          void respond({ approved: true, answer: answer.trim() });
        }}
      >
        <Input
          aria-label="Your reply"
          placeholder={options.length ? "Or type a reply…" : "Type your reply…"}
          value={answer}
          disabled={busy}
          onChange={event => setAnswer(event.target.value)}
        />
        <Button type="submit" disabled={busy || !answer.trim()}>
          {busy && <Loader2 className="animate-spin" data-icon="inline-start" />}Reply
        </Button>
      </form>
    </div>
  );

  return (
    <div data-input-id={input.id} className="bg-card grid gap-3 border p-4 text-sm/5">
      <div className="grid gap-1">
        <p className="text-muted-foreground text-[13px]/5">{approval ? "Waiting for an approval" : "Waiting for a reply"}</p>
        <p className="font-medium break-words">{asked}</p>
      </div>
      {approval && typeof prompt.summary === "string" && <p className="break-words"><bdi>{prompt.summary}</bdi></p>}
      {approval && prompt.args !== undefined && <ToolArgs args={prompt.args} />}
      {here && from.kind === "anyone" && controls}
      <p className="text-muted-foreground text-[13px]/5">
        {who} With no reply by {formatDateTime(input.expiresAt)}, {after}.
        {docs && <> <DocsLink page="human-input" /></>}
      </p>
      {here && from.kind !== "anyone" && (
        // The person in the conversation is the one asked; the account may reply instead, one step further in.
        <Collapsible
          className="-mt-1"
          onOpenChange={open => {
            // The composer sits right under the card: bring the reply into view, ready to type.
            if (open) requestAnimationFrame(() => {
              opened.current?.scrollIntoView({ block: "nearest", behavior: matchMedia("(prefers-reduced-motion: reduce)").matches ? "auto" : "smooth" });
              (opened.current?.querySelector<HTMLElement>("input") ?? opened.current?.querySelector<HTMLElement>("button"))?.focus({ preventScroll: true });
            });
          }}
        >
          <CollapsibleTrigger className="group/answer text-foreground focus-visible:ring-ring flex h-7 w-fit cursor-pointer items-center gap-1.5 text-[13px]/5 font-medium outline-none focus-visible:ring-2">
            <ChevronRight className="size-3.5 shrink-0 transition-transform duration-150 group-data-panel-open/answer:rotate-90 motion-reduce:transition-none" aria-hidden="true" />
            {approval ? "Approve or deny here instead" : "Reply here instead"}
          </CollapsibleTrigger>
          <CollapsibleContent>
            <div ref={opened} className="grid scroll-mb-10 gap-2 pt-2">
              <p className="text-muted-foreground text-[13px]/5">Your reply goes to the agent, not to the person who wrote.</p>
              {controls}
            </div>
          </CollapsibleContent>
        </Collapsible>
      )}
      {error && <p role="alert" className="text-destructive text-[13px]/5">{error}</p>}
    </div>
  );
}

/** A tool call in the transcript: its name, with a mark for done, failed or running. Open it for what went in and out. */
function ToolChip({ name, status, args, result }: {
  name: string;
  status: "running" | "done" | "error";
  args?: string;
  result?: string;
}) {
  const mark = (
    <span
      aria-hidden="true"
      className={cn(
        "size-1.5 shrink-0",
        status === "error" ? "bg-destructive" : status === "done" ? "bg-muted-foreground" : "bg-chart-1 motion-safe:animate-pulse",
      )}
    />
  );
  return (
    <Collapsible className="bg-card w-fit max-w-full border text-xs data-open:w-full">
      <CollapsibleTrigger className="group/chip hover:bg-muted/60 focus-visible:ring-ring flex h-7 max-w-full cursor-pointer items-center gap-2 px-2.5 text-left outline-none transition-colors focus-visible:ring-2 focus-visible:ring-inset">
        {mark}
        <span className="text-foreground min-w-0 truncate font-mono font-medium">{status === "running" ? `${name}…` : name}</span>
        {status === "error" && <span className="text-destructive shrink-0">failed</span>}
        <ChevronRight className="text-muted-foreground size-3 shrink-0 transition-transform duration-150 group-data-panel-open/chip:rotate-90 motion-reduce:transition-none" aria-hidden="true" />
      </CollapsibleTrigger>
      <CollapsibleContent>
        <div className="grid gap-2 border-t p-2.5">
          {args && <pre className="bg-muted max-h-48 overflow-auto px-2.5 py-2 font-mono text-xs/5">{args}</pre>}
          {result !== undefined && <pre className="bg-muted max-h-48 overflow-auto px-2.5 py-2 font-mono text-xs/5">{result.slice(0, 4000) || "(empty)"}</pre>}
          {!args && result === undefined && <p className="text-muted-foreground px-0.5">No details yet.</p>}
        </div>
      </CollapsibleContent>
    </Collapsible>
  );
}

/** Settled history rows, decisions, and run links — memoized so typing or streaming text skips re-rendering past turns. */
const ChatTranscript = memo(function ChatTranscript({
  agentId,
  messages,
  decided,
  justDecided,
  runs,
  alertedRunId,
}: {
  agentId: string;
  messages: StoredMessage[];
  decided: Decision[];
  justDecided: Decision[];
  runs: RunRecord[];
  alertedRunId?: string;
}) {
  const {
    toolResults,
    visibleMessages,
    toolCallHostSeq,
    toolCallName,
    lastMsgSeqByRun,
    lastReplySeqByRun,
    toolArgs,
  } = useMemo(() => {
    const toolResults = new Map<string, { text: string; isError?: boolean }>();
    const visibleMessages: StoredMessage[] = [];
    const toolCallHostSeq = new Map<string, number>();
    const toolCallName = new Map<string, string>();
    const lastMsgSeqByRun = new Map<string, number>();
    const lastReplySeqByRun = new Map<string, number>();
    const toolArgs = new Map<string, string>();

    for (const m of messages) {
      if (m.role === "tool" && m.content.toolCallId) {
        toolResults.set(m.content.toolCallId, { text: m.content.text ?? "", isError: m.content.isError });
        continue;
      }
      if (m.role !== "user" && m.role !== "assistant") continue;
      visibleMessages.push(m);
      if (m.runId) {
        lastMsgSeqByRun.set(m.runId, m.seq);
        if (m.role === "assistant") lastReplySeqByRun.set(m.runId, m.seq);
      }
      if (m.role === "assistant" && m.content.toolCalls) {
        for (const call of m.content.toolCalls) {
          if (!toolCallHostSeq.has(call.id)) toolCallHostSeq.set(call.id, m.seq);
          if (!toolCallName.has(call.id)) toolCallName.set(call.id, call.name);
          toolArgs.set(`${m.seq}:${call.id}`, call.argumentsJson || JSON.stringify(call.args ?? {}, null, 2));
        }
      }
    }

    return {
      toolResults,
      visibleMessages,
      toolCallHostSeq,
      toolCallName,
      lastMsgSeqByRun,
      lastReplySeqByRun,
      toolArgs,
    };
  }, [messages]);

  const { linesAfter, trailing, runLines } = useMemo(() => {
    // Each decision goes after the tool call it was about, else after its run's last message, else at the end.
    const seen = new Set(decided.map(known => known.id));
    const decisions = [...decided, ...justDecided.filter(mine => !seen.has(mine.id))];
    const linesAfter = new Map<number, Decision[]>();
    const trailing: Decision[] = [];
    for (const decision of decisions) {
      const resolved = { ...decision, tool: decision.tool ?? toolCallName.get(decision.toolCallId) };
      const hostSeq = toolCallHostSeq.get(decision.toolCallId) ?? lastMsgSeqByRun.get(decision.runId);
      if (hostSeq !== undefined) {
        const list = linesAfter.get(hostSeq);
        if (list) list.push(resolved);
        else linesAfter.set(hostSeq, [resolved]);
      } else {
        trailing.push(resolved);
      }
    }

    // A finished run's cost and link go once, under its last reply (by that reply's seq).
    const runLines = new Map<number, RunRecord>();
    for (const run of runs) {
      const seq = lastReplySeqByRun.get(run.id);
      if (seq !== undefined && FINISHED.has(run.status) && run.id !== alertedRunId) runLines.set(seq, run);
    }
    return { linesAfter, trailing, runLines };
  }, [decided, justDecided, runs, alertedRunId, toolCallHostSeq, toolCallName, lastMsgSeqByRun, lastReplySeqByRun]);

  return (
    <>
      {visibleMessages.map(msg => {
        const msgRun = runLines.get(msg.seq);
        return (
          <Fragment key={msg.seq}>
            <div className={msg.role === "user" ? "flex justify-end" : "flex min-w-0 flex-col gap-2"}>
              {msg.role === "user" ? (
                <div className="bg-muted max-w-[85%] border px-3.5 py-2.5 text-sm/5">
                  <div className="break-words whitespace-pre-wrap">{msg.content.text ?? ""}</div>
                  {msg.content.files && msg.content.files.length > 0 && (
                    <div className="text-muted-foreground mt-2 flex flex-wrap gap-1 font-mono text-xs">
                      {msg.content.files.map(f => (
                        <span key={f.path} className="bg-background border px-1.5 py-0.5">{f.path}</span>
                      ))}
                    </div>
                  )}
                </div>
              ) : (
                <>
                  {!!msg.content.toolCalls?.length && (
                    <div className="flex flex-wrap gap-1.5">
                      {msg.content.toolCalls.map(tc => {
                        const res = toolResults.get(tc.id);
                        return (
                          <ToolChip
                            key={tc.id}
                            name={tc.name}
                            status={res?.isError ? "error" : "done"}
                            args={toolArgs.get(`${msg.seq}:${tc.id}`)}
                            result={res?.text}
                          />
                        );
                      })}
                    </div>
                  )}
                  {msg.content.text && <AgentMarkdown text={msg.content.text} />}
                </>
              )}
            </div>
            {linesAfter.get(msg.seq)?.map(decision => <DecisionLine key={decision.id} decision={decision} />)}
            {msgRun && <RunLine agentId={agentId} run={msgRun} />}
          </Fragment>
        );
      })}

      {trailing.map(decision => <DecisionLine key={decision.id} decision={decision} />)}
    </>
  );
});

interface SendFailure {
  error: ApiError;
  prompt: string;
  attachedFiles?: RunAttachment[];
}

export function ConsoleAgentChat({
  agentId,
  agentModel,
  effectiveModel,
  keyScope,
  billing,
  canAddCredit,
  agentName = "The agent",
  channelName,
  repoId,
  branch,
  onAgentChanged,
}: {
  agentId: string;
  agentModel?: string;
  effectiveModel?: string;
  keyScope?: string | null;
  billing?: Billing;
  canAddCredit?: boolean;
  /** How the transcript names the agent: "pr-reviewer wants to run …". */
  agentName?: string;
  /** For an agent a channel made, the channel's name: a question there is its person's to answer. */
  channelName?: string;
  repoId: string | null;
  branch: string;
  /** Called when the agent's state may have changed (a run started or ended, an answer went in), so its header reloads. */
  onAgentChanged?: () => void | Promise<unknown>;
}) {
  const context = useBillingContext();
  const effectiveBilling = billing ?? context.billing;
  const allowAddCredit = canAddCredit ?? context.canAddCredit;
  const currentModel = effectiveModel ?? (followsDefault(agentModel) ? effectiveBilling?.defaultModel : agentModel);
  const frame = useRef<HTMLDivElement>(null);
  const scroller = useRef<HTMLDivElement>(null);

  useLayoutEffect(() => {
    const resize = () => {
      if (!frame.current) return;
      const viewport = window.visualViewport;
      const bottom = (viewport?.height ?? window.innerHeight) + (viewport?.offsetTop ?? 0);
      frame.current.style.height = `${Math.max(320, bottom - frame.current.getBoundingClientRect().top - 16)}px`;
    };
    const observer = new ResizeObserver(resize);
    for (let el = frame.current?.parentElement; el; el = el.parentElement) observer.observe(el);
    resize();
    window.addEventListener("resize", resize);
    window.visualViewport?.addEventListener("resize", resize);
    return () => {
      observer.disconnect();
      window.removeEventListener("resize", resize);
      window.visualViewport?.removeEventListener("resize", resize);
    };
  }, []);

  const composer = useRef<HTMLTextAreaElement>(null);

  const [messages, setMessages] = useState<StoredMessage[]>([]);
  const [compaction, setCompaction] = useState<{ id: string; upToSeq: number; summary: string } | null>(null);
  const [pendingInputs, setPendingInputs] = useState<PendingInputView[]>([]);
  // Who started each paused run (its actor), which says who is expected to answer.
  const [inputRuns, setInputRuns] = useState<Record<string, Pick<RunRecord, "actor">>>({});
  // Approvals answered or denied, from the runs; and the ones answered here that the runs don't show yet.
  const [decided, setDecided] = useState<Decision[]>([]);
  const [justDecided, setJustDecided] = useState<Decision[]>([]);
  // The runs the snapshot listed (the recent finished ones and any open), for each reply's cost and link.
  const [runs, setRuns] = useState<RunRecord[]>([]);
  const [streamingText, setStreamingText] = useState("");
  const [liveTools, setLiveTools] = useState<LiveToolCall[]>([]);
  const [isRunning, setIsRunning] = useState(false);
  const [queuedCount, setQueuedCount] = useState(0);
  // The latest run, when it failed: said at the end of the transcript, since a failed run leaves no reply.
  const [lastFailed, setLastFailed] = useState<RunRecord | null>(null);
  const [connected, setConnected] = useState(false);
  const [loadError, setLoadError] = useState<string>();
  const [loading, setLoading] = useState(true);

  const [draft, setDraft] = useState("");
  const [files, setFiles] = useState<(File | RunAttachment)[]>([]);
  const [sending, setSending] = useState(false);
  const [sendError, setSendError] = useState<SendFailure>();
  const [submitted, setSubmitted] = useState<{ runId: string; prompt: string; attachedFiles?: RunAttachment[] }>();
  const [switching, setSwitching] = useState(false);
  const [switchError, setSwitchError] = useState<string>();
  const [switchNotice, setSwitchNotice] = useState<string>();
  const [mode, setMode] = useState<"queue" | "steer">("queue");
  const fileInput = useRef<HTMLInputElement>(null);

  // On a desktop the Chat tab opens ready to type, once it has loaded. Not on phones or tablets, where focus would raise
  // the keyboard, and not while a question waits: a message would cancel it, and it may not be the reader's to answer.
  const focused = useRef(false);
  useEffect(() => {
    if (loading || focused.current) return;
    focused.current = true;
    if (pendingInputs.length === 0 && window.matchMedia?.("(hover: hover) and (pointer: fine) and (min-width: 1024px)").matches) {
      composer.current?.focus({ preventScroll: true });
    }
  }, [loading, pendingInputs.length]);

  const cursorRef = useRef(0);
  // Read through a ref: the page may pass a new callback on every render, and that must not reconnect the stream.
  const agentChanged = useRef(onAgentChanged);
  agentChanged.current = onAgentChanged;

  const stream = useRef<AbortController | null>(null);
  const loadSnapshot = useCallback(async () => {
    const signal = stream.current?.signal;
    if (!signal || signal.aborted) return;
    try {
      const [history, runState, inputsRes] = await Promise.all([
        api<{ messages: StoredMessage[]; compaction: { id: string; upToSeq: number; summary: string } | null }>(
          `/v2/agents/${encodeURIComponent(agentId)}/history?before=latest&limit=200`, { signal },
        ),
        api<{ cursor: number; activeRunId: string | null; runs: RunRecord[] }>(
          `/v2/agents/${encodeURIComponent(agentId)}/runs`, { signal },
        ),
        api<{ runs: RunRecord[] }>(`/v2/agents/${encodeURIComponent(agentId)}/inputs`, { signal }),
      ]);
      if (signal.aborted) return;
      setMessages(history.messages ?? []);
      setCompaction(history.compaction ?? null);
      const activeRuns = (runState.runs ?? []).filter(r => r.status === "running");
      const queued = (runState.runs ?? []).filter(r => r.status === "queued").length;
      setIsRunning(Boolean(runState.activeRunId) || activeRuns.length > 0);
      setQueuedCount(queued);
      const latest = [...(runState.runs ?? [])].sort((a, b) => b.startedAt - a.startedAt)[0];
      setLastFailed(latest?.status === "failed" ? latest : null);
      setPendingInputs((inputsRes.runs ?? []).flatMap(r => r.inputs ?? []).filter(i => i.status === "pending"));
      setInputRuns(Object.fromEntries((inputsRes.runs ?? []).map(r => [r.id, { actor: r.actor }])));
      setDecided(decisionsFrom(runState.runs ?? []));
      setRuns(runState.runs ?? []);
      if (runState.cursor > cursorRef.current) cursorRef.current = runState.cursor;
      setLoadError(undefined);
    } catch (caught) {
      if (!signal.aborted) setLoadError((caught as Error).message);
    } finally {
      if (!signal.aborted) setLoading(false);
    }
  }, [agentId]);

  // Initial load + live SSE subscription via /console/v2/agents/:id/events?after=...&follow=1
  useEffect(() => {
    const controller = stream.current = new AbortController();
    let reconnectTimer: ReturnType<typeof setTimeout> | undefined;

    const handleEvent = (ev: AgentEventRecord) => {
      if (typeof ev.seq === "number" && ev.seq > cursorRef.current) cursorRef.current = ev.seq;
      const data = ev.data ?? {};
      switch (ev.type) {
        case "run_started":
        case "run_resumed":
          setSendError(undefined);
          setLastFailed(null);
          setSwitchError(undefined);
          if (ev.type === "run_started") setQueuedCount(c => Math.max(0, c - 1));
          setIsRunning(true);
          setStreamingText("");
          setLiveTools([]);
          // The header says Running as soon as the run starts, not at its next poll.
          agentChanged.current?.();
          break;
        case "run_queued":
          setQueuedCount(c => c + 1);
          break;
        case "text_reset":
          if (typeof data.text === "string") setStreamingText(data.text);
          break;
        case "text_delta":
          if (typeof data.delta === "string") {
            setIsRunning(true);
            setStreamingText(prev => prev + data.delta);
          }
          break;
        case "tool_call_start": {
          const callId = String(data.callId ?? data.id ?? Math.random());
          const name = String(data.name ?? "tool");
          const argsJson = data.args && typeof data.args === "object" ? JSON.stringify(data.args, null, 2) : undefined;
          setLiveTools(prev => [...prev.filter(t => t.id !== callId), { id: callId, name, argsJson, status: "running" }]);
          break;
        }
        case "tool_call_end": {
          const callId = String(data.callId ?? data.id ?? "");
          const ok = data.ok !== false;
          const resultText = typeof data.result === "string"
            ? data.result
            : data.result !== undefined
              ? JSON.stringify(data.result, null, 2)
              : undefined;
          setLiveTools(prev =>
            prev.map(t => (t.id === callId ? { ...t, status: ok ? "done" : "error", result: resultText } : t)),
          );
          break;
        }
        case "run_completed":
        case "run_failed":
        case "run_cancelled":
        case "input_required":
        case "input_resolved":
        case "context_compacted":
        case "context_reset":
          if (ev.type.startsWith("run_")) {
            setSendError(undefined);
            setSwitchError(undefined);
          }
          setStreamingText("");
          setLiveTools([]);
          void loadSnapshot();
          agentChanged.current?.();
          break;
      }
    };

    const connect = async () => {
      await loadSnapshot();
      while (!controller.signal.aborted) {
        try {
          const res = await fetchConsole(
            v2Path(`/v2/agents/${encodeURIComponent(agentId)}/events?after=${cursorRef.current}&follow=1`),
            {
              headers: { Accept: "text/event-stream" },
              credentials: "same-origin",
              signal: controller.signal,
            },
          );
          if (!res.ok) throw new Error(`Stream HTTP ${res.status}`);
          setConnected(true);
          await consumeSse(res, handleEvent, controller.signal);
        } catch {
          if (controller.signal.aborted) break;
          setConnected(false);
        }
        if (controller.signal.aborted) break;
        await new Promise<void>(resolve => {
          reconnectTimer = setTimeout(resolve, 1500);
        });
      }
    };

    void connect();
    return () => {
      controller.abort();
      clearTimeout(reconnectTimer);
    };
  }, [agentId, loadSnapshot]);

  // Auto-scroll to bottom when messages or streaming text grow
  useEffect(() => {
    const el = scroller.current;
    if (el) el.scrollTop = el.scrollHeight;
  }, [messages.length, streamingText, liveTools.length, pendingInputs.length, lastFailed?.id]);

  async function sendPrompt(textToSend = draft, whileRunning = mode, retryAttachments?: RunAttachment[]) {
    const retrying = retryAttachments !== undefined;
    const clean = retrying ? textToSend : textToSend.trim();
    if (sending || (switching && !retrying) || !clean.trim()) return;
    setSending(true);
    setSendError(undefined);
    setSwitchError(undefined);
    const keepDraft = retrying && !sendError && (!!draft || files.length > 0);
    if (!retrying) setSwitchNotice(undefined);
    // A failed send can leave uploaded files in the draft. Only upload new selections.
    const uploads = retrying ? [] : files.filter((file): file is File => !("commit" in file));
    const uploaded = retryAttachments ?? files.filter((file): file is RunAttachment => "commit" in file);
    let attachedFiles: RunAttachment[] | undefined;
    try {
      if (uploads.length > 0) {
        let targetRepoId = repoId;
        let targetRef = branch || "refs/heads/main";
        if (!targetRepoId) {
          const ensured = await api<{ repoId: string; branch: string }>(`/v2/agents/${encodeURIComponent(agentId)}/repo`, {
            method: "PUT",
            body: {},
          });
          targetRepoId = ensured.repoId;
          targetRef = ensured.branch || targetRef;
          agentChanged.current?.();
        }
        const puts = await Promise.all(
          uploads.map(async file => ({
            path: `uploads/${Date.now()}-${file.name}`,
            base64: await fileToBase64(file),
          })),
        );
        const written = await api<{ commit: string }>(`/v2/repos/${encodeURIComponent(targetRepoId)}/write`, {
          method: "POST",
          body: { ref: targetRef, message: "console attachment upload", puts },
        });
        uploaded.push(...uploads.map((file, i) => ({
          path: puts[i]!.path,
          commit: written.commit,
          contentType: file.type || "application/octet-stream",
        })));
      }
      attachedFiles = uploaded.length ? uploaded : undefined;

      // Optimistic user bubble until history reload catches up
      const optimisticSeq = (messages.at(-1)?.seq ?? 0) + 0.5;
      setMessages(prev => [
        ...prev,
        {
          seq: optimisticSeq,
          runId: null,
          role: "user",
          content: { text: clean, ...(attachedFiles ? { files: attachedFiles } : {}) },
          tokensEst: 0,
          createdAt: Date.now(),
        },
      ]);
      if (!keepDraft) {
        setDraft("");
        setFiles([]);
        setMode("queue");
      }
      const wasRunning = isRunning;
      setIsRunning(true);

      const created = await api<RunRecord>(`/v2/agents/${encodeURIComponent(agentId)}/runs`, {
        method: "POST",
        body: {
          prompt: clean,
          whileRunning,
          wait: false,
          ...(attachedFiles ? { files: attachedFiles } : {}),
        },
      });
      setSubmitted({ runId: created.id, prompt: clean, attachedFiles });
      if (created.status === "failed") {
        setIsRunning(false);
        setLastFailed(created);
        void loadSnapshot();
      } else if (created.status === "queued" && created.queuedAt !== undefined) {
        setIsRunning(wasRunning);
        setQueuedCount(c => Math.max(1, c));
        void loadSnapshot();
      }
    } catch (caught) {
      const error = caught instanceof ApiError ? caught : new ApiError(0, String(caught));
      setSendError({ error, prompt: clean, attachedFiles });
      if (!keepDraft) {
        setDraft(prev => prev || clean);
        if (attachedFiles) setFiles(attachedFiles);
      }
      void loadSnapshot();
    } finally {
      setSending(false);
    }
  }

  const hasVisibleMessages = useMemo(
    () => messages.some(m => m.role === "user" || m.role === "assistant"),
    [messages],
  );
  const working = isRunning && pendingInputs.length === 0;
  // A rejected send takes precedence over the older run in the refreshed snapshot.
  const failedRun = !sendError && !isRunning && !streamingText ? lastFailed : null;
  const failure = sendError?.error ?? failedRun?.error;
  const creditError = sendError?.error.status === 402 || isCreditErrorCode(failure?.code);
  const recovery = creditRecovery(currentModel, effectiveBilling, failure?.starterCreditModel, keyScope);
  const transcript = useMemo(() => creditError && failedRun ? transcriptsByRun(messages).get(failedRun.id) : undefined,
    [creditError, failedRun, messages]);
  // A run can fail before its prompt reaches history. Never retry a different run's message.
  const fallback = submitted?.runId === failedRun?.id ? submitted : undefined;
  const retryPrompt = sendError?.prompt ?? transcript?.prompt ?? fallback?.prompt;
  const retryAttachments = sendError ? sendError.attachedFiles
    : transcript?.attachments.length ? transcript.attachments : fallback?.attachedFiles;

  async function switchToStarterAndRetry() {
    const { starterModel } = recovery;
    if (switching || sending || !starterModel || !retryPrompt) return;
    setSwitching(true);
    setSwitchError(undefined);
    try {
      await api(`/v2/agents/${encodeURIComponent(agentId)}/model`, {
        method: "PATCH",
        body: { model: starterModel, expectedModel: agentModel },
      });
      await agentChanged.current?.();
      context.reloadBilling?.();
      setLastFailed(null);
      setSwitchNotice(`Switched this agent to ${starterModel}.`);
      await sendPrompt(retryPrompt, "queue", retryAttachments ?? []);
    } catch (err) {
      setSwitchError(`Couldn't switch model: ${sanitizeErrorSummary((err as Error).message) ?? "Try again."}`);
    } finally {
      setSwitching(false);
    }
  }

  function failureAlert() {
    const runHref = failedRun ? `agents/${agentId}/runs?run=${encodeURIComponent(failedRun.id)}` : undefined;
    if (creditError) {
      return (
        <CreditRecoveryAlert
          {...recovery}
          noun="agent"
          canAddCredit={allowAddCredit}
          switching={switching || sending}
          switchError={switchError}
          fallbackMessage={failure?.message}
          onSwitchAndRetry={retryPrompt ? switchToStarterAndRetry : undefined}
          runHref={runHref}
          className={sendError ? "mb-2" : undefined}
        />
      );
    }
    const label = errorLabel(failure?.code);
    const clean = sanitizeErrorSummary(failure?.message);
    const summary = clean?.replace(/\.+$/, "").toLowerCase() === label.toLowerCase() ? undefined : clean;
    if (sendError) {
      return (
        <Alert variant="destructive" className="mb-2">
          <AlertTriangle />
          <AlertTitle>Couldn&apos;t send message</AlertTitle>
          <AlertDescription>{summary ?? label}</AlertDescription>
          <AlertAction>
            <Button type="button" size="sm" variant="ghost" onClick={() => setSendError(undefined)}>Dismiss</Button>
          </AlertAction>
        </Alert>
      );
    }
    if (!failedRun || !runHref) return null;
    return (
      <Alert variant="destructive">
        <AlertTriangle />
        <AlertTitle>The last run failed · {formatDateTime(failedRun.startedAt)}</AlertTitle>
        <AlertDescription className="break-words">
          {summary ? `${label}: ${summary}` : `${label}. The run shows the full error and what led to it.`}
        </AlertDescription>
        <AlertAction>
          <Link to={runHref} className="text-foreground text-[13px]/5 font-medium whitespace-nowrap underline underline-offset-4">
            Open run
          </Link>
        </AlertAction>
      </Alert>
    );
  }

  return (
    <div ref={frame} className="console-agent-chat flex min-h-0 flex-col">
      <div ref={scroller} className="relative min-h-0 flex-1 overflow-y-auto">
        {/* One reading column, centred under the tabs; the composer below shares it. */}
        <div className="mx-auto flex w-full max-w-3xl flex-col gap-6 pt-2 pb-6">
          {loadError && <p role="alert" className="text-destructive border-destructive/50 bg-card border px-3.5 py-3 text-[13px]/5">{loadError}</p>}

          {compaction?.summary && (
            <Collapsible className="bg-card border text-[13px]/5">
              <CollapsibleTrigger className="group/summary text-muted-foreground hover:text-foreground focus-visible:ring-ring flex h-9 w-full cursor-pointer items-center gap-2 px-3.5 text-left outline-none transition-colors focus-visible:ring-2 focus-visible:ring-inset">
                <ChevronRight className="size-3.5 shrink-0 transition-transform duration-150 group-data-panel-open/summary:rotate-90 motion-reduce:transition-none" aria-hidden="true" />
                Earlier messages were summarized
              </CollapsibleTrigger>
              <CollapsibleContent>
                <p className="border-t px-3.5 py-3 whitespace-pre-wrap">{compaction.summary}</p>
              </CollapsibleContent>
            </Collapsible>
          )}

          {loading && !hasVisibleMessages && (
            <div aria-busy="true" aria-label="Loading the conversation" className="grid gap-6">
              <Skeleton className="ml-auto h-12 w-2/3" />
              <div className="grid gap-2">
                <Skeleton className="h-3.5 w-full" />
                <Skeleton className="h-3.5 w-11/12" />
                <Skeleton className="h-3.5 w-3/5" />
              </div>
            </div>
          )}

          {!loading && !hasVisibleMessages && !streamingText && !isRunning && (
            <div className="py-16 text-center">
              <p className="text-sm/5 font-medium">Start a conversation</p>
              <p className="text-muted-foreground mt-1 text-[13px]/5">It remembers everything you say here, run after run.</p>
              <div className="mt-5 flex flex-wrap justify-center gap-2">
                {CHAT_STARTERS.map(prompt => (
                  <Button
                    key={prompt}
                    variant="outline"
                    className="h-auto max-w-full py-1.5 text-left whitespace-normal"
                    onClick={() => void sendPrompt(prompt)}
                  >
                    {prompt}
                  </Button>
                ))}
              </div>
            </div>
          )}

          <ChatTranscript
            agentId={agentId}
            messages={messages}
            decided={decided}
            justDecided={justDecided}
            runs={runs}
            alertedRunId={failedRun?.id}
          />

          {(streamingText || liveTools.length > 0) && (
            <div className="flex min-w-0 flex-col gap-2">
              {liveTools.length > 0 && (
                <div className="flex flex-wrap gap-1.5">
                  {liveTools.map(tool => (
                    <ToolChip
                      key={tool.id}
                      name={tool.name}
                      status={tool.status}
                      args={tool.argsJson}
                      result={tool.result}
                    />
                  ))}
                </div>
              )}
              {streamingText && <AgentMarkdown text={streamingText} streaming />}
            </div>
          )}

          {pendingInputs.map(input => (
            <PendingInputCard
              key={input.id}
              agentId={agentId}
              agentName={agentName}
              channelName={channelName}
              input={input}
              run={inputRuns[input.runId]}
              onResolved={approved => {
                if (input.kind === "approval") {
                  setJustDecided(current => [
                    ...current.filter(decision => decision.id !== input.id),
                    { id: input.id, runId: input.runId, toolCallId: input.toolCallId, tool: toolOf(input), approved },
                  ]);
                }
                setPendingInputs(current => current.filter(pending => pending.id !== input.id));
                void loadSnapshot();
                // The header's Waiting goes once the agent says so.
                agentChanged.current?.();
              }}
            />
          ))}

          {failedRun && failureAlert()}

          {working && (
            <p role="status" className="text-muted-foreground flex items-center gap-2 text-[13px]/5">
              <span aria-hidden="true" className="bg-chart-1 size-1.5 motion-safe:animate-pulse" />
              Working…
              {queuedCount > 0 && <span>· {queuedCount} more queued</span>}
            </p>
          )}
          {!working && queuedCount > 0 && pendingInputs.length === 0 && (
            <p role="status" className="text-muted-foreground text-[13px]/5">
              {queuedCount === 1 ? "Queued…" : `${queuedCount} runs queued…`}
            </p>
          )}
          {!loading && !connected && (
            <p className="text-muted-foreground text-xs/4">Reconnecting for live updates…</p>
          )}
        </div>
      </div>

      <form
        className="mx-auto w-full max-w-3xl shrink-0 pb-1"
        onSubmit={event => {
          event.preventDefault();
          void sendPrompt();
        }}
      >
        {sendError && failureAlert()}
        {switchNotice && (
          <div className="text-muted-foreground mb-2 flex items-center gap-1 text-xs/4">
            <span role="status">{switchNotice}</span>
            <Button type="button" variant="ghost" size="icon-sm" aria-label="Dismiss" onClick={() => setSwitchNotice(undefined)}><X /></Button>
          </div>
        )}
        {/* A new message supersedes an open question (v2 engine-runs): said once there's one to send, and kept while typing. */}
        {pendingInputs.length > 0 && draft.trim() && (
          <p role="status" className="text-muted-foreground mb-2 text-[13px]/5">
            Sending this cancels the {pendingInputs.length > 1 ? "questions" : pendingInputs[0].kind === "approval" ? "approval request" : "question"} above.
          </p>
        )}
        <div className="focus-within:border-ring focus-within:ring-1 focus-within:ring-ring bg-card border p-2 transition-shadow">
          {files.length > 0 && (
            <div className="mb-1 flex flex-wrap gap-1 px-1">
              {files.map((file, index) => {
                const name = "name" in file ? file.name : file.path.replace(/^uploads\/\d+-/, "");
                return (
                  <button
                    type="button"
                    key={`${name}-${index}`}
                    disabled={sending || switching}
                    className="bg-muted hover:bg-accent inline-flex h-6 cursor-pointer items-center gap-1 border px-2 font-mono text-xs transition-colors"
                    aria-label={`Remove ${name}`}
                    onClick={() => {
                      setSendError(undefined);
                      setFiles(curr => curr.filter((_, at) => at !== index));
                    }}
                  >
                    {name}
                    <X className="size-3" aria-hidden="true" />
                  </button>
                );
              })}
            </div>
          )}
          <textarea
            ref={composer}
            disabled={sending}
            readOnly={switching}
            aria-label="Message"
            rows={2}
            className="placeholder:text-placeholder max-h-48 min-h-14 w-full resize-none bg-transparent px-2 py-1 text-base/6 outline-none md:text-sm/6"
            placeholder="Message the agent…"
            value={draft}
            onChange={event => {
              setDraft(event.target.value);
              setSendError(undefined);
            }}
            onKeyDown={event => {
              if (event.key === "Enter" && !event.shiftKey && !event.nativeEvent.isComposing) {
                event.preventDefault();
                void sendPrompt(draft, event.altKey ? "steer" : mode);
              }
            }}
          />
          <input
            type="file"
            multiple
            hidden
            ref={fileInput}
            onChange={event => {
              const picked = Array.from(event.target.files ?? []);
              setSendError(undefined);
              setFiles(curr => [...curr, ...picked]);
              event.target.value = "";
            }}
          />
          <div className="flex items-center gap-2">
            <Button
              type="button"
              variant="ghost"
              size="icon-sm"
              aria-label="Attach files"
              className="text-muted-foreground hover:text-foreground"
              disabled={sending || switching}
              onClick={() => fileInput.current?.click()}
            >
              <Paperclip />
            </Button>
            <div className="flex-1" />
            {working && (
              <div className="flex items-center gap-1">
                <ToggleGroup size="sm" value={[mode]} onValueChange={value => setMode(value[0] as "queue" | "steer")} aria-label="While it's working">
                  <ToggleGroupItem value="queue">Queue</ToggleGroupItem>
                  <ToggleGroupItem value="steer">Interrupt</ToggleGroupItem>
                </ToggleGroup>
                <InfoTip label="About Queue and Interrupt" side="top" align="end">
                  Queue waits for the current run to finish. Interrupt sends your message into the run now. Alt+Enter
                  interrupts from the keyboard.
                </InfoTip>
              </div>
            )}
            <Button type="submit" size="sm" disabled={sending || switching || !draft.trim()} className={cn(sending && "cursor-progress")}>
              {sending ? <Loader2 className="animate-spin" data-icon="inline-start" /> : <ArrowUp data-icon="inline-start" />}
              Send
            </Button>
          </div>
        </div>
      </form>
    </div>
  );
}
