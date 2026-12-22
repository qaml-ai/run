import { useCallback, useEffect, useReducer, useRef, useState } from "react";
import { StatusPanel } from "@/components/brand";
import { ErrorAlert } from "@/components/common";
import { PageBreadcrumb } from "@/components/obs/page-breadcrumb";
import { LinkTabs } from "@/components/page-header";
import { buttonVariants } from "@/components/ui/button";
import { Collapsible, CollapsibleContent } from "@/components/ui/collapsible";
import { Skeleton } from "@/components/ui/skeleton";
import { api } from "@/lib/client/api";
import { useRead } from "@/lib/client/request";
import {
  getSessionHistory, listSessionSchedules, sessionUnavailable, usePendingInputs, useSession, useSessionEvents, useSessionLive,
  useSessionRuns, useTypicalRunTime,
} from "@/lib/client/sessions";
import type { Run } from "@/lib/client/types";
import { usePageName } from "@/lib/nav";
import { Link } from "@/lib/router";
import { cn } from "@/lib/utils";
import { sessionHref } from "./links";
import { isJobSession, personName } from "./model";
import { useAnswer } from "./session/answer";
import { SessionConversation } from "./session/conversation";
import { useSessionRecords } from "./session/conversation/reads";
import { SessionHeader } from "./session/header";
import { KeptTab, SessionDialogs, useKept, type Dialog, type KeptTabName } from "./session/kept-tabs";
import { liveRunId, liveSince, liveState, personFullName, type Live } from "./session/live";
import { LeaveDuringHold } from "./session/leave-guard";
import { LivePanel, useStopRun } from "./session/live-panel";
import { NightRuns, runsDaily } from "./session/nights";
import { someoneElses } from "./session/owner";
import { useSentRuns } from "./session/sent-runs";
import { Toast, useToast } from "./session/toast";

type Tab = { tab?: KeptTabName | "conversation"; label: string };
/** A person's session opens on its conversation. */
const PERSON_TABS: Tab[] = [
  { label: "Conversation" }, { tab: "runs", label: "Runs" }, { tab: "evals", label: "Evals" }, { tab: "files", label: "Files" },
  { tab: "schedules", label: "Schedules" }, { tab: "settings", label: "Settings" },
];
/** A scheduled job opens on its runs, by night; its Conversation and Evals are one tab away, as for any session. */
const JOB_TABS: Tab[] = [
  { label: "Runs" }, { tab: "conversation", label: "Conversation" }, { tab: "evals", label: "Evals" },
  { tab: "files", label: "Files" }, { tab: "schedules", label: "Schedules" }, { tab: "settings", label: "Settings" },
];

const HISTORY = { before: "latest" as const, limit: 40 };

/**
 * One session: its name, what it is and what it costs, what's live right now (a paused run to answer, a run at work,
 * one waiting for a slot), then its tabs. Everything reads the client; the kept tabs bridge to today's record.
 */
export function SessionPage({ id, tab }: { id: string; tab?: string }) {
  const session = useSession(id);
  const data = sessionUnavailable(session.error) ? undefined : session.data;
  // The tab is named by the session's id until its name arrives (and when it's gone).
  usePageName(data?.key || id);
  const pending = usePendingInputs(id);
  const history = useRead(getSessionHistory, { id, ...HISTORY });
  const schedules = useRead(listSessionSchedules, id);
  const scheduled = !!schedules.data?.some(s => s.enabled);
  // Only a session with a schedule can be a job: then its runs say whether anyone ever wrote to it.
  const runs = useSessionRuns(id, data?.createdAt ?? 0, !!data && scheduled);
  const job = scheduled && !runs.loading && isJobSession(schedules.data ?? [], runs.runs);

  // The session's own run records: approvals and denials in the conversation, and the runs the index doesn't hold yet.
  const records = useSessionRecords(id);
  // Kept by the session's id: the address can name the session by its name instead.
  const sent = useSentRuns(data?.id ?? id);

  // The Conversation's runs reach further back than the records do, so an older one can still say whose session this is.
  const [indexed, setIndexed] = useState<{ id: string; runs: Run[] }>();

  const toast = useToast();
  const [refreshKey, bump] = useReducer((n: number) => n + 1, 0);
  // Inputs someone else answered first: this page stops offering them at once, whatever a slower read still says.
  const [gone, setGone] = useState<ReadonlySet<string>>(() => new Set());
  const live: Live = data ? liveState(data, pending.inputs.filter(input => !gone.has(input.id))) : { kind: "idle" };
  const liveId = liveRunId(live);
  const runEvents = useSessionEvents(id, live.kind === "queued" ? undefined : liveId);

  const { reload: reloadSession } = session;
  const { reload: reloadInputs } = pending;
  const { reload: reloadHistory } = history;
  const { reload: reloadRecords } = records;
  const { reload: reloadEvents, pausedAt } = runEvents;
  const readAgain = useCallback(() => {
    bump();
    return Promise.all([reloadSession(), reloadInputs(), reloadHistory(), reloadRecords(), reloadEvents()]);
  }, [reloadSession, reloadInputs, reloadHistory, reloadRecords, reloadEvents]);

  // The panel keeps showing what was live while it folds away.
  const lastLive = useRef<Exclude<Live, { kind: "idle" }>>(undefined);
  if (live.kind !== "idle") lastLive.current = live;
  const shownLive = live.kind !== "idle" ? live : lastLive.current;
  const mine = !!shownLive && sent.has(liveRunId(shownLive) ?? "");

  useSessionLive(id, () => void readAgain(), { enabled: !!data, active: live.kind !== "idle" });
  const onGone = useCallback((inputId: string) => setGone(old => new Set(old).add(inputId)), []);
  const answer = useAnswer({
    sessionId: id, agent: data?.agent ?? null, toast, onSettled: readAgain, onGone,
    // While the panel folds away it still shows its input, with the controls as they were left.
    current: shownLive?.kind === "waiting" ? shownLive.input.id : undefined,
  });
  const stopping = useStopRun({ sessionId: id, toast, onSettled: readAgain });
  const typical = useTypicalRunTime(live.kind === "running" ? data?.agent ?? undefined : undefined);
  const { data: limits } = useRead(api.getLimits, undefined, {}, live.kind === "queued");
  // Why the live run is queued: its own admission event says whether it waited for a slot or for the rate limit.
  const queuedRunId = live.kind === "queued" ? live.run.id : undefined;
  const queuedSince = live.kind === "queued" ? liveSince(live) : undefined;
  const admission = useRead(api.listAdmissionEvents, {
    since: (queuedSince ?? 0) - 60_000, until: (queuedSince ?? 0) + 60_000, session: data?.id ?? id, kind: "queued", limit: 50,
  }, {}, queuedRunId !== undefined && !!data);
  const queuedEvent = admission.data?.events.find(event => event.runId === queuedRunId);
  const queueCause = queuedEvent?.detail === "rate_limit" ? "rate_limit" : queuedEvent?.detail === "concurrency" ? "concurrency" : undefined;
  // With no slot or rate limit to blame, a queued run may be waiting on this session's own run.
  const behind = live.kind === "queued" && !queueCause && data?.activeRunId && data.activeRunId !== live.run.id ? data.activeRunId : undefined;

  // "See it live", under a message you sent: up to the live panel, its title focused. When the page's top holds the
  // whole panel, go to the top, as the page opens while a run is live.
  const panel = useRef<HTMLDivElement>(null);
  const seeLive = useCallback(() => {
    const element = panel.current;
    if (!element) return;
    const box = element.getBoundingClientRect();
    const top = box.top + scrollY;
    const behavior = matchMedia("(prefers-reduced-motion: reduce)").matches ? "instant" : "smooth";
    scrollTo({ top: top + box.height + 24 <= innerHeight ? 0 : top - 24, behavior });
    element.querySelector<HTMLElement>("h2[tabindex]")?.focus({ preventScroll: true });
  }, []);

  // A job's bare address is its runs; "conversation" is its Conversation. For anyone else the Conversation is the bare address.
  const shownTab = job ? tab ?? "runs" : tab === "conversation" ? undefined : tab;
  const kept = useKept(id, shownTab);
  const [dialog, setDialog] = useState<Dialog>();
  // Moving to another tab reads the session again, so the header is current where you land.
  const seenTab = useRef(tab);
  useEffect(() => {
    if (seenTab.current === tab) return;
    seenTab.current = tab;
    void reloadSession();
    void schedules.reload();
  }, [tab]);

  const actions = useRef<HTMLDivElement>(null);

  if (session.error?.status === 404) {
    return (
      <StatusPanel
        code="404"
        label="Session not found"
        detail="This session doesn't exist, or it was deleted."
        action={<Link to="sessions" className={cn(buttonVariants())}>Back to sessions</Link>}
      />
    );
  }
  const ready = !!data && !pending.loading && (!!schedules.data || !!schedules.error) && (!scheduled || !runs.loading)
    && (live.kind === "idle" || !history.loading)
    // A sign-in's page is only for a session of your own, and the records can say it isn't.
    && !(live.kind === "waiting" && live.ask === "sign-in" && records.loading);
  if (!data || !ready) {
    return (
      <>
        <ErrorAlert error={session.error} />
        {!session.error && <HeaderSkeleton />}
      </>
    );
  }

  const actor = live.kind === "waiting" ? live.input.actor : data.lastRun?.actor;
  const owner = someoneElses(data, [
    ...pending.inputs, ...(data.lastRun ? [data.lastRun] : []), ...(records.data ?? []), ...runs.runs,
    ...(indexed?.id === data.id ? indexed.runs : []),
  ]) ?? (records.data ? undefined : "unknown");
  const who = job ? {} : { first: personName(actor, data.key), full: personFullName(actor, data.key) };
  const tabs = job ? JOB_TABS : PERSON_TABS;
  const base = sessionHref(id);
  const isActive = (item: Tab) => (item.tab ?? (job ? "runs" : undefined)) === shownTab;

  return (
    <>
      <SessionHeader
        session={data}
        live={live}
        job={job}
        schedules={schedules.data ?? []}
        since={liveSince(live, runEvents.data)}
        records={records.data}
        onDialog={setDialog}
      />

      <Collapsible open={live.kind !== "idle"}>
        <CollapsibleContent>
          {shownLive && (
            <LivePanel
              ref={panel}
              live={shownLive}
              session={data}
              owner={owner}
              onCheckAgain={() => void readAgain()}
              job={job}
              // A run sent from this console is between you and the agent: no person's name on it.
              who={mine ? {} : who}
              mine={mine}
              messages={history.data?.messages}
              events={runEvents.data}
              pausedAt={pausedAt}
              typical={typical}
              slots={limits?.concurrentSessions.limit}
              queueCause={queueCause}
              behind={behind}
              answer={answer}
              stopping={stopping}
              actionsRef={actions}
            />
          )}
        </CollapsibleContent>
      </Collapsible>

      <LinkTabs
        label="Session"
        items={tabs.map(item => ({
          to: item.tab ? sessionHref(id, item.tab) : base,
          label: item.label,
          active: isActive(item),
          marker: item.tab === "settings" && kept.unsaved ? (
            <>
              <span aria-hidden="true" className="bg-foreground ml-1.5 inline-block size-1.5" />
              <span className="sr-only"> (unsaved changes)</span>
            </>
          ) : undefined,
        }))}
      />

      {shownTab === undefined || shownTab === "conversation" ? (
        <SessionConversation
          session={data}
          job={job}
          schedules={schedules.data ?? []}
          liveRunId={liveId}
          liveKind={live.kind === "idle" ? undefined : live.kind}
          waiting={live.kind === "waiting"}
          onSeeLive={seeLive}
          records={records}
          sent={sent}
          refreshKey={refreshKey}
          onRuns={setIndexed}
          onSent={() => void readAgain()}
        />
      ) : shownTab === "runs" && job && runsDaily(schedules.data ?? []) ? (
        <NightRuns
          sessionId={data.id} createdAt={data.createdAt} schedules={schedules.data ?? []} index={runs}
          live={live.kind === "waiting" ? { id: live.input.runId, startedAt: live.input.runStartedAt, waiting: true }
            : live.kind === "running" && live.run ? { id: live.runId, startedAt: live.run.startedAt, waiting: false } : undefined}
        />
      ) : (
        <KeptTab
          key={shownTab}
          tab={shownTab as KeptTabName}
          id={id}
          kept={kept}
          onChanged={() => void readAgain()}
          onDialog={setDialog}
        />
      )}

      <SessionDialogs
        dialog={dialog}
        onDialog={setDialog}
        session={{ id: data.id, key: data.key }}
        kept={kept}
        toast={toast}
        onChanged={() => void readAgain()}
      />
      <LeaveDuringHold ids={[id, data.id]} answer={answer} />
      <Toast toast={toast.toast} avoid={actions} />
    </>
  );
}

/** The page's shape while the session loads: breadcrumb, title, meta line, tabs, then the tab's body. */
function HeaderSkeleton() {
  return (
    <div aria-busy="true" aria-label="Loading session">
      <div className="pb-6">
        {/* The way back is known before the session is. */}
        <div className="mb-2 flex h-5 items-center"><PageBreadcrumb to="sessions" label="Sessions" /></div>
        <div className="flex h-8 items-center justify-between gap-3">
          <Skeleton className="h-6 w-56" />
          <Skeleton className="h-8 w-36" />
        </div>
        <div className="mt-1 flex h-5 items-center"><Skeleton className="h-3.5 w-72" /></div>
      </div>
      <div className="mb-6 flex gap-6 border-b pt-1 pb-3">
        {PERSON_TABS.map(({ label }) => <Skeleton key={label} className="h-4 w-14" />)}
      </div>
      <Skeleton className="h-64 w-full" />
    </div>
  );
}
