import { useEffect, useLayoutEffect, useMemo, useRef, useState, type RefObject } from "react";
import { ErrorAlert } from "@/components/common";
import { InlineLink } from "@/components/obs/inline-link";
import { useBillingContext } from "@/lib/billing-context";
import { usePersonSessions, useSessionHistory, useSessionRuns, useSessionTotals } from "@/lib/client/sessions";
import type { Message, Run, RunStatus, SessionDetail, SessionRun, SessionSchedule } from "@/lib/client/types";
import { navigate } from "@/lib/router";
import { formatDayLabel } from "@/lib/time-words";
import { cn } from "@/lib/utils";
import { isCreditErrorCode } from "@/pages/agent/errors";
import { runAnchor } from "@/pages/sessions/links";
import { groupConversation, personFullName, personName, type Block } from "@/pages/sessions/model";
import { RunsCalendar } from "./conversation/calendar";
import { Composer, type SentMessage } from "./conversation/composer";
import { useKeepEndInView, useOpeningPosition } from "./conversation/opening";
import { Rail } from "./conversation/rail";
import { useRunIssues, type RunIssue } from "./conversation/issues";
import { usePersonDetail } from "./conversation/reads";
import {
  DayDivider, RunView, TranscriptSkeleton, type Figures, type LiveKind, type Row, type ToolDetail,
} from "./conversation/transcript";
import { channelWord } from "./live";

/**
 * The Conversation tab with its right rail and composer (SPEC.md section 4). The session page owns everything above
 * the tabs and passes what it already knows; this component reads the history, the runs index and the person itself.
 */
export type SessionConversationProps = {
  session: SessionDetail;
  /** A scheduled job, not a person: no person wording, the rail shows the schedule. */
  job: boolean;
  schedules: SessionSchedule[];
  /**
   * The live run, shown in the page's live panel. Someone else's is left out of the transcript; one you sent from here
   * stays at the bottom with a line saying what it's doing (`liveKind`).
   */
  liveRunId?: string;
  liveKind?: LiveKind;
  /** The live panel waits for an answer: no composer then (a message would cancel the question). */
  waiting: boolean;
  /** Bring the live panel into view ("See it live"). */
  onSeeLive?: () => void;
  /** The session's own run records, which the page reads (and reads again) for the header too. */
  records: { data?: SessionRun[]; loading: boolean };
  /** Runs this browser's console started: their message is yours. */
  sent: ReadonlySet<string>;
  /** Bumped by the page when live events arrive or after answering, stopping or sending: read again. */
  refreshKey: number;
  /** The composer started a run: the page reads its live state again. */
  onSent: (runId: string) => void;
  onModelSwitched?: () => void;
};

const ENDED = new Set<RunStatus>(["completed", "failed", "cancelled"]);
type GroupRun = Run & { inputs?: SessionRun["inputs"] };

export function SessionConversation({
  session, job, schedules, liveRunId, liveKind = "running", waiting, onSeeLive, records, sent: mine, refreshKey, onSent, onModelSwitched,
}: SessionConversationProps) {
  const billingContext = useBillingContext();
  const history = useSessionHistory(session.id);
  const index = useSessionRuns(session.id, session.createdAt);
  const totals = useSessionTotals(session.id, session.createdAt);
  const issues = useRunIssues(session.id);

  // The page says when something changed; every read here follows (the page reads the records itself).
  const seenKey = useRef(refreshKey);
  useEffect(() => {
    if (seenKey.current === refreshKey) return;
    seenKey.current = refreshKey;
    void history.reload();
    void index.reload();
  }, [refreshKey]);

  const recordById = useMemo(() => new Map((records.data ?? []).map(record => [record.id, record])), [records.data]);
  const statusOf = (runId: string) => index.byId.get(runId)?.status ?? recordById.get(runId)?.status
    ?? (session.lastRun?.id === runId ? session.lastRun.status : undefined);
  // Someone else's live run is the panel's alone. One you sent stays here, where you sent it.
  const hiddenRun = liveRunId !== undefined && !mine.has(liveRunId) ? liveRunId : undefined;

  // What you just sent shows at once, at the bottom, until the history has it.
  const [justSent, setJustSent] = useState<SentMessage>();
  const sentInHistory = !!justSent && history.messages.some(message => message.runId === justSent.runId);
  useEffect(() => {
    if (sentInHistory) setJustSent(undefined);
  }, [sentInHistory]);

  // Runs the index doesn't have yet still bring their approvals and denials from the session's records.
  const groupRuns = useMemo(() => {
    const runs = new Map<string, GroupRun>(index.byId);
    for (const record of recordById.values()) {
      const run = runs.get(record.id);
      runs.set(record.id, run ? { ...run, inputs: record.inputs } : { startedAt: record.startedAt, inputs: record.inputs } as GroupRun);
    }
    return runs;
  }, [index.byId, recordById]);
  // A page of history can start partway through a run: that run waits until its first message is read.
  const shown = useMemo(() => {
    const read = fromRunStart(history.messages, history.hasEarlier);
    if (!justSent || sentInHistory) return read;
    const { runId, text, at } = justSent;
    return [...read, { seq: Number.MAX_SAFE_INTEGER, runId, role: "user" as const, at, text }];
  }, [history.messages, history.hasEarlier, justSent, sentInHistory]);
  const latest = records.data?.[0];
  const failed = !liveRunId && latest?.status === "failed" && isCreditErrorCode(latest.error?.code) ? latest : undefined;
  // A just-sent message can precede history. Older histories may omit the run id.
  const prompt = failed && (shown.findLast(message => message.role === "user" && message.runId === failed.id)?.text
    ?? shown.findLast(message => message.role === "user")?.text);

  const { blocks, liveOmitted } = useMemo(
    () => groupConversation(shown, groupRuns, hiddenRun),
    [shown, groupRuns, hiddenRun],
  );
  const details = useMemo(() => toolDetails(history.messages), [history.messages]);

  const name = job ? undefined : personName(session.lastRun?.actor, session.key);
  const fullName = job ? undefined : personFullName(session.lastRun?.actor, session.key);
  const actorOf = (runId: string) => index.byId.get(runId)?.actor || recordById.get(runId)?.actor;
  // When runs name their person, a run that names no one came from your team or your code, not from them.
  const actorsNamed = useMemo(
    () => index.runs.some(run => run.actor) || [...recordById.values()].some(record => record.actor),
    [index.runs, recordById],
  );
  // A run you sent that just ended keeps its line until the history read after it lands, so the reply takes its place
  // rather than the footer arriving first. A reply already read needs no wait.
  const [settling, setSettling] = useState<{ runId: string; messages: Message[] }>();
  const wasLive = useRef(liveRunId);
  useEffect(() => {
    const was = wasLive.current;
    wasLive.current = liveRunId;
    if (!was || was === liveRunId || !mine.has(was)) return;
    const replied = blocks.some(block => block.kind === "run" && block.runId === was && block.reply);
    if (!replied) setSettling({ runId: was, messages: history.messages });
  }, [liveRunId]);
  useEffect(() => {
    if (!settling) return;
    if (history.messages !== settling.messages) {
      setSettling(undefined);
      return;
    }
    const timer = window.setTimeout(() => setSettling(undefined), 3_000);
    return () => window.clearTimeout(timer);
  }, [settling, history.messages]);
  const liveOf = (runId: string): LiveKind | undefined => {
    if (!mine.has(runId)) return;
    if (runId === liveRunId) return liveKind;
    if (runId === settling?.runId) return "running";
    // Just sent, before the page reads it live: working, unless it has already ended.
    const status = statusOf(runId);
    if (runId === justSent?.runId && !sentInHistory && !(status && ENDED.has(status))) return "running";
  };

  const rows = buildRows(blocks, {
    channel: session.channel?.kind ? channelWord(session.channel.kind) : undefined,
    runs: index.byId,
    records: recordById,
    issues,
    mine,
    statusOf,
    liveOf,
    personOf: block => {
      if (job) return;
      const actor = block.runId ? actorOf(block.runId) : undefined;
      if (actor) return personName(actor, session.key);
      const known = block.runId && (index.byId.has(block.runId) || recordById.has(block.runId));
      return actorsNamed && known ? undefined : name;
    },
  });

  // Pages read further back keep what's on screen where it was.
  const column = useRef<HTMLDivElement>(null);
  /** The end of the conversation column, under the composer when there is one. */
  const end = useRef<HTMLDivElement>(null);
  const kept = useRef<{ element: Element; top: number } | null>(null);
  function showEarlier() {
    const first = column.current?.querySelector("[data-block]");
    kept.current = first ? { element: first, top: first.getBoundingClientRect().top } : null;
    void history.loadEarlier();
  }
  const loadingEarlier = history.loading && history.messages.length > 0;
  useLayoutEffect(() => {
    const anchor = kept.current;
    if (!anchor || loadingEarlier) return;
    kept.current = null;
    if (anchor.element.isConnected) scrollBy({ top: anchor.element.getBoundingClientRect().top - anchor.top, behavior: "instant" });
  }, [history.messages, loadingEarlier]);

  const firstLoad = history.loading && !history.messages.length;
  // Someone else's run is live above: the transcript says where it is.
  const liveAbove = hiddenRun !== undefined || liveOmitted;
  const { opened, flash } = useOpeningPosition({
    ready: !firstLoad && !index.loading && !records.loading,
    live: liveRunId !== undefined,
    hasEarlier: history.hasEarlier,
    loadingEarlier,
    loadEarlier: () => void history.loadEarlier(),
    column,
    end,
  });

  const last = rows.at(-1);
  const endKey = [
    last?.key, last?.kind === "run" && [last.block.steps.length, last.block.reply?.at, last.status, last.live].join(":"),
    liveAbove,
  ].join("|");
  useKeepEndInView(end, { enabled: opened, endKey });

  const personId = job ? undefined : newestPersonId(index.runs);
  const person = usePersonDetail(personId);
  const sessions = usePersonSessions(personId);
  const runCount = new Set(rows.flatMap(row => row.kind === "run" ? [row.block.runId] : [])).size;
  // A day in the calendar: its first run, as a link to it would open it (Back returns to where you were).
  const pickDay = (date: string) => {
    const [y, m, d] = date.split("-").map(Number);
    const since = +new Date(y, m - 1, d), until = +new Date(y, m - 1, d + 1);
    const first = index.runs.filter(run => run.startedAt >= since && run.startedAt < until)
      .reduce<Run | undefined>((earliest, run) => (!earliest || run.startedAt < earliest.startedAt ? run : earliest), undefined);
    const anchor = first && runAnchor(first.id);
    if (!anchor) return;
    if (location.hash === `#${anchor}`) {
      document.getElementById(anchor)?.scrollIntoView({ block: "center", behavior: "smooth" });
      return;
    }
    navigate(`${location.pathname.replace(/^\/console\//, "")}${location.search}#${anchor}`);
  };
  const side = useRef<HTMLDivElement>(null);
  const sideFits = useFitsViewport(side);

  const intro = job ? "Talk to this agent."
    : name ? `Talk to this agent. ${name} won't see this.` : "Talk to this agent. Only your team sees this.";

  return (
    <div className="mt-5 grid items-start gap-x-7 gap-y-10 xl:grid-cols-[minmax(0,1fr)_300px]">
      <div ref={column} className="max-w-[720px] min-w-0">
        <ErrorAlert error={history.error} title="Couldn't load the conversation" />
        {history.hasEarlier && (
          <p className="mb-3 text-center text-[13px]/5">
            {loadingEarlier
              ? <span className="text-muted-foreground" role="status">Loading earlier messages…</span>
              : <InlineLink onClick={showEarlier}>Show earlier messages</InlineLink>}
          </p>
        )}
        {firstLoad ? <TranscriptSkeleton /> : rows.map(row => row.kind === "day"
          ? <DayDivider key={row.key} label={row.label} />
          : (
            <RunView
              key={row.key} row={row} agent={session.agent ?? undefined} details={details} flash={row.block.runId === flash}
              onSeeLive={onSeeLive}
            />
          ))}
        {!firstLoad && !history.error && !runCount && !liveAbove && (
          <p className="text-muted-foreground border px-4 py-6 text-center text-[13px]/5">
            No messages yet. A message from your code, a channel or the box below starts the first run.
          </p>
        )}
        {!firstLoad && liveAbove && (
          <p className="text-muted-foreground mt-4 border px-3.5 py-2.5 text-[13px]/5 first:mt-0">
            {runCount ? "Its newest run is live above." : "This is the session's first run. It's live above."}
          </p>
        )}
        {/* While the run above waits for an answer, the answer goes there: a message here would cancel it. */}
        {!waiting && (
          <Composer
            key={session.id}
            session={session}
            billingContext={billingContext}
            failed={failed}
            failedPrompt={prompt}
            onModelSwitched={onModelSwitched}
            intro={intro}
            onSent={message => {
              setJustSent(message);
              onSent(message.runId);
            }}
          />
        )}
        <div ref={end} />
      </div>
      {/* Beside the conversation, and staying in view while it scrolls, as long as the whole column fits the window. */}
      <div ref={side} className={cn("grid max-w-[720px] gap-3", sideFits && "xl:sticky xl:top-6")}>
        {/* Below the two columns the cards run the conversation's width; the calendar keeps the rail's. */}
        {!job && <RunsCalendar className="max-xl:max-w-[300px]" sessionId={session.id} createdAt={session.createdAt} onPickDay={pickDay} />}
        <Rail
          sessionId={session.id}
          last7={totals.last7}
          {...job
            ? { job: true, schedules }
            : { job: false, title: fullName ?? session.key, name, personId, person: person.data, sessions, startedAt: session.createdAt }}
        />
      </div>
    </div>
  );
}

/** Whether the element, with the page's margins, is no taller than the window. */
function useFitsViewport(element: RefObject<HTMLElement | null>) {
  const [fits, setFits] = useState(true);
  useLayoutEffect(() => {
    const node = element.current;
    if (!node) return;
    const check = () => setFits(node.offsetHeight + 48 <= innerHeight);
    check();
    const observer = typeof ResizeObserver === "function" ? new ResizeObserver(check) : undefined;
    observer?.observe(node);
    addEventListener("resize", check);
    return () => {
      observer?.disconnect();
      removeEventListener("resize", check);
    };
  }, [element]);
  return fits;
}

function fromRunStart(messages: Message[], hasEarlier: boolean) {
  if (!hasEarlier) return messages;
  const start = messages.findIndex((message, at) => message.role === "user" && at > 0 && message.runId !== messages[at - 1].runId);
  return messages[0]?.role === "user" || start < 0 ? messages : messages.slice(start);
}

function newestPersonId(runs: Run[]) {
  let newest: Run | undefined;
  for (const run of runs) {
    if (run.personId?.trim() && (!newest || run.startedAt > newest.startedAt)) newest = run;
  }
  return newest?.personId;
}

function toolDetails(messages: Message[]) {
  const details = new Map<string, ToolDetail>();
  for (const { toolCalls, toolResult, text } of messages) {
    for (const { id, args } of toolCalls ?? []) {
      const json = args && Object.keys(args).length ? JSON.stringify(args, null, 2) : undefined;
      details.set(id, { ...details.get(id), ...(json && { args: json }) });
    }
    if (toolResult) {
      const result = toolResult.text ?? text;
      details.set(toolResult.callId, { ...details.get(toolResult.callId), ...(result !== undefined && { result }) });
    }
  }
  return details;
}

/**
 * Rows to render: days with their channel, and runs with stable keys (counted from the newest, so reading further
 * back keeps them) and each run's ending on its last block.
 */
function buildRows(blocks: Block[], { channel, runs, records, issues, mine, statusOf, liveOf, personOf }: {
  channel?: string;
  runs: Map<string, Run>;
  records: Map<string, SessionRun>;
  issues: Map<string, RunIssue>;
  mine: ReadonlySet<string>;
  statusOf: (runId: string) => RunStatus | undefined;
  liveOf: (runId: string) => LiveKind | undefined;
  personOf: (block: Extract<Block, { kind: "run" }>) => string | undefined;
}): Row[] {
  const keys = new Map<Block, string>();
  const counts = new Map<string, number>();
  const lastOf = new Map<string, Block>();
  // A run that asked a question or waited on an approval, in any of its blocks, and the steps you denied: a denied tool
  // counts as a failed tool call in the run's figures, but the transcript shows it as your denial, not as a failure.
  const paused = new Set<string>();
  const denied = new Map<string, number>();
  for (let at = blocks.length - 1; at >= 0; at--) {
    const block = blocks[at];
    if (block.kind !== "run") continue;
    const id = block.runId ?? "";
    const count = counts.get(id) ?? 0;
    counts.set(id, count + 1);
    keys.set(block, `run:${id}:${count}`);
    if (!lastOf.has(id)) lastOf.set(id, block);
    if (block.steps.some(step => step.kind !== "tool")) paused.add(id);
    const denials = block.steps.filter(step => step.kind === "decision" && !step.approved).length;
    if (denials) denied.set(id, (denied.get(id) ?? 0) + denials);
  }
  const rows: Row[] = [];
  // A run split by a day carries its anchor on its first part only.
  const anchored = new Set<string>();
  blocks.forEach((block, at) => {
    if (block.kind === "day") {
      const next = blocks[at + 1];
      const label = formatDayLabel(block.day) + (channel ? ` · ${channel}` : "");
      rows.push({ kind: "day", key: `day:${next ? keys.get(next) : block.day}`, label });
      return;
    }
    const { runId } = block;
    const anchor = !!runId && !anchored.has(runId);
    if (runId) anchored.add(runId);
    rows.push({
      kind: "run", key: keys.get(block)!, block, last: lastOf.get(runId ?? "") === block, anchor,
      person: personOf(block),
      ...(runId && {
        figures: figuresOf(runs.get(runId), records.get(runId), denied.get(runId)), status: statusOf(runId),
        handedOff: runs.get(runId)?.handedOff, issue: issues.get(runId),
        mine: mine.has(runId), live: liveOf(runId),
        paused: paused.has(runId) || !!records.get(runId)?.inputs.length,
      }),
    });
  });
  return rows;
}

const ENDED_RECORD = new Set<SessionRun["status"]>(["completed", "failed", "cancelled"]);

/**
 * A run's footer figures: from the runs index, or, until the index has the run, from its own record once it ended.
 * Failed tool steps leave out the ones you denied (`denied`).
 */
function figuresOf(run?: Run, record?: SessionRun, denied = 0): Figures | undefined {
  if (run) {
    return {
      errorCode: run.errorCode ?? undefined, durationMs: run.durationMs ?? undefined, costUsd: run.costUsd,
      failedSteps: Math.max(0, run.toolErrorCount - denied), activeMs: run.activeMs || undefined,
      started: run.toolStepCount > 0 || run.inputTokens > 0 || run.outputTokens > 0,
    };
  }
  if (!record || !ENDED_RECORD.has(record.status) || record.endedAt === undefined) return;
  const { toolSteps, usage } = record;
  return {
    errorCode: record.error?.code, durationMs: Math.max(0, record.endedAt - record.startedAt), costUsd: usage.costUsd,
    failedSteps: Math.max(0, toolSteps.filter(step => !step.ok).length - denied), activeMs: usage.activeMs || undefined,
    started: toolSteps.length > 0 || usage.inputTokens > 0 || usage.outputTokens > 0,
  };
}
