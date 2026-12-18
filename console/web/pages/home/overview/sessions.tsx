import { Requester } from "@/lib/requester";
import { useState, type ReactNode } from "react";
import { openRuns } from "@/components/obs/drawers/runs-filter";
import { InlineLink, inlineLinkStyle } from "@/components/obs/inline-link";
import { Button } from "@/components/ui/button";
import { Skeleton } from "@/components/ui/skeleton";
import { Tooltip, TooltipContent, TooltipTrigger } from "@/components/ui/tooltip";
import { useRead } from "@/lib/client/request";
import type { Session, SummaryQuery } from "@/lib/client/types";
import type { HomeState } from "@/lib/home-state";
import { midnight } from "@/lib/local-day";
import { Link } from "@/lib/router";
import { formatAgo, formatChange, formatClock, formatCount, formatDayLabel, formatElapsed } from "@/lib/time-words";
import { cn } from "@/lib/utils";
import { summarizeAll, useLiveSessions, type LiveSessions, type Overview } from "./data";
import { SlotsChart, useSlots } from "./slots";
import { rangePhrases } from "./words";

function slotLabel(session: Session | undefined, now: number) {
  if (!session?.lastRun) return "In use";
  const agent = session.agent ? " · " + session.agent : "";
  return `${session.key}${agent} · running ${formatElapsed(now - session.lastRun.at)}`;
}

const inset = "shadow-[inset_0_0_0_1px_var(--border-strong)]";

function Meter({ live }: { live: LiveSessions }) {
  const { busy, active, slots, now } = live;
  if (!busy || active == null || busy.limit <= 0) return null;
  const { limit } = busy;
  if (limit > 30) return (
    <div aria-hidden="true" data-slot-meter="" className={cn("h-2.5 max-w-[172px] flex-1", inset)}>
      <div className="bg-chart-1 h-full" style={{ width: Math.min(1, busy.active / limit) * 100 + "%" }} />
    </div>
  );
  return (
    <div aria-hidden="true" data-slot-meter="" className="flex max-w-[172px] flex-1 gap-[3px]">
      {Array.from({ length: limit }, (_, i) => {
        const filled = i < active || i < busy.active;
        return (
          <Tooltip key={i}>
            <TooltipTrigger render={<span />}
              className={cn("h-3.5", limit <= 10 ? "w-[14.5px] shrink-0" : "flex-1",
                i < active ? "bg-chart-1" : filled ? "bg-chart-4" : inset + " opacity-60")} />
            <TooltipContent side="bottom">{filled ? slotLabel(slots[i], now) : "Free slot"}</TooltipContent>
          </Tooltip>
        );
      })}
    </div>
  );
}

function runningSub({ busy, agent, active: mine, lastRunAt, now }: LiveSessions): ReactNode {
  if (!busy) return;
  const { active, limit, queued } = busy;
  const waiting = queued ? <Link to="sessions?show=queued" className={inlineLinkStyle}>{formatCount(queued)} queued</Link> : null;
  if (limit <= 0) return <>No limit on sessions at the same time{waiting && <> · {waiting}</>}</>;
  if (agent) return `${agent} · all agents: ${formatCount(active)} of ${formatCount(limit)}`;
  // Nothing running: say when something last ran, so a quiet account still reads as alive.
  if (!mine && !queued && lastRunAt) return `Last run ${formatAgo(lastRunAt, now)}`;
  const free = Math.max(0, limit - active);
  if (queued) return <>{free ? formatCount(free) + " slots free" : "Every slot in use"} · {waiting}</>;
  return `${formatCount(free)} ${free === 1 ? "slot" : "slots"} free · No queue`;
}

function waitingSub({ waiting, split, oldestWaitingAt, oldest, now }: LiveSessions): ReactNode {
  // What belongs here is in the name's tooltip; an empty list just says so.
  if (waiting === 0) return "None right now";
  if (!split) return;
  const { approval, question } = split;
  const counts = [
    approval && formatCount(approval) + (approval === 1 ? " approval" : " approvals"),
    question && formatCount(question) + (question === 1 ? " question" : " questions"),
    oldestWaitingAt && "oldest " + formatElapsed(Math.max(0, now - oldestWaitingAt)),
  ].filter(Boolean).join(" · ");
  if (!oldest) return counts;
  // The oldest request, named and linked: who it is, what it wants in its own words, and how long it has waited.
  const wait = oldestWaitingAt && formatElapsed(Math.max(0, now - oldestWaitingAt));
  const words = [oldest.person, oldest.text].filter(Boolean).join(", ");
  return (
    <>
      {counts}
      <span className="text-foreground mt-0.5 line-clamp-2">
        <Link to={`sessions/${encodeURIComponent(oldest.id)}`} className={inlineLinkStyle}>
          Oldest: <bdi>{words}{wait && ", " + wait}</bdi>
        </Link>
      </span>
      {oldest.requester && <Requester person={oldest.requester} />}
    </>
  );
}

function LiveCaption() {
  return (
    <Tooltip>
      <TooltipTrigger render={<span />} tabIndex={0}
        className="focus-visible:ring-ring focus-visible:ring-offset-background inline-flex items-center gap-1.5 outline-none focus-visible:ring-2 focus-visible:ring-offset-2">
        <span aria-hidden="true" className="bg-chart-1 size-1.5" />Live
      </TooltipTrigger>
      <TooltipContent align="start">Right now, whatever the date range. Updates every 15 seconds and holds still while your pointer is on it.</TooltipContent>
    </Tooltip>
  );
}

const titleStyle = "text-[14px]/5 font-medium decoration-dashed underline-offset-[3px] group-hover:underline";
const chevron = <span aria-hidden="true" className="text-muted-foreground text-lg/none font-normal group-hover:translate-x-0.5 motion-safe:transition-transform">›</span>;
const target = "group focus-visible:ring-ring focus-visible:ring-offset-background flex w-full items-center justify-between gap-3 text-left outline-none focus-visible:ring-2 focus-visible:ring-offset-2";

type FigureProps = {
  label: string; tooltip: string; to?: string; onOpen?: () => void;
  value?: number; small?: ReactNode; sub?: ReactNode; loading?: boolean; children?: ReactNode;
};

/** One figure in the column beside the chart: its name opens where it leads, then the number and a line under it. */
function Figure({ label, tooltip, to, onOpen, value, small, sub, loading, children }: FigureProps) {
  const name = (
    <Tooltip>
      <TooltipTrigger render={<span />} className={titleStyle}>{label}</TooltipTrigger>
      <TooltipContent align="start" className="max-w-80">{tooltip}</TooltipContent>
    </Tooltip>
  );
  return (
    <div>
      {to ? <Link to={to} className={target}>{name}{chevron}</Link>
        : <button type="button" onClick={onOpen} className={target}>{name}{chevron}</button>}
      <div className="mt-1.5 flex items-center gap-4">
        {loading ? <Skeleton className="h-8 w-24 max-w-full motion-reduce:animate-none" /> : (
          <>
            <div className={cn("min-w-0 text-2xl/8 font-medium tracking-[-0.01em] tabular-nums", !value && "text-placeholder")}>
              {value == null ? "–" : formatCount(value)}
              {value != null && small && (
                <span className="text-muted-foreground ml-1 text-[13px]/[18px] font-normal tracking-normal whitespace-nowrap">{small}</span>
              )}
            </div>
            {children}
          </>
        )}
      </div>
      <div className="text-muted-foreground mt-0.5 min-h-[18px] text-[13px]/[18px] text-pretty">
        {loading ? <Skeleton className="mt-1 h-3 w-40 max-w-full motion-reduce:animate-none" /> : sub}
      </div>
    </div>
  );
}

function LiveFigures({ live }: { live: LiveSessions }) {
  const limit = live.busy?.limit;
  const loading = live.loading && !live.error;
  const capacity = limit ? ` Up to ${formatCount(limit)} sessions can be busy at the same time; past that, new runs wait in a queue and start as slots free up.` : "";
  return (
    <div className="flex flex-col gap-4 px-[18px] pt-4 pb-3.5">
      <div className="text-muted-foreground -mb-2 flex text-[13px]/[18px]"><LiveCaption /></div>
      <Figure label="Running now" to="sessions?show=running" tooltip={"Sessions with a run working right now." + capacity}
        loading={loading} value={live.error ? undefined : live.active}
        small={!live.agent && limit ? "of " + formatCount(limit) : undefined}
        sub={live.error ? "Couldn't load." : runningSub(live)}>
        {!live.error && <Meter live={live} />}
      </Figure>
      <Figure label="Waiting for an answer" to="sessions?show=waiting" loading={loading}
        tooltip="Sessions whose run is paused on an approval or a question. While they wait they hold no slot. Open one in Sessions to answer it."
        value={live.error ? undefined : live.waiting} sub={live.error ? "Couldn't load." : waitingSub(live)} />
    </div>
  );
}

type Window = { since: number; until: number; agent?: string };
// A non-day summary: the handoff index has no daily breakdown.
const handedOffQuery = ({ since, until, agent }: Window): SummaryQuery =>
  ({ since, until, agent, handedOff: true, groupBy: "model", limit: 1 });

export function HandedOff({ state }: { state: HomeState }) {
  const { window, agent } = state;
  const now = useRead(summarizeAll, handedOffQuery({ since: window.since, until: window.until, agent }));
  const then = useRead(summarizeAll, handedOffQuery({ since: window.prevSince, until: window.prevUntil, agent }));
  const { now: phrase, thenCard } = rangePhrases(state);
  const caption = state.day ? (state.day === window.days.at(-1) ? "Today so far" : formatDayLabel(state.day)) : window.label;
  const value = now.data?.complete ? now.data.totals.runs : undefined;
  const previous = then.data?.complete ? then.data.totals.runs : undefined;
  const sub = now.error ? "Couldn't load." : value == null ? "" : previous == null || (!value && !previous) ? undefined
    : formatChange(value, previous, { then: thenCard, kind: "count" });
  return (
    <div className="flex flex-col gap-1 border-t px-[18px] pt-4 pb-3.5">
      <div className="text-muted-foreground -mb-0.5 text-[13px]/[18px]">{caption}</div>
      <Figure label="Handed off" loading={now.loading}
        onOpen={() => openRuns({ handedOff: true, since: window.since, until: window.until, agent })}
        tooltip={`Runs your agents passed to your team ${phrase} with their handoff tool. Your team picks them up in your helpdesk.`}
        value={now.error ? undefined : value} sub={sub} />
    </div>
  );
}

/** Only when runs queued for a slot in the range (or are queued now), in the tense that's true. */
function Upgrade({ live, now, queuedInRange, isLive }: {
  live: LiveSessions; now: string; queuedInRange?: boolean; isLive: boolean;
}) {
  const busy = live.busy;
  let sentence: string;
  // A queue with free slots is held back by the rate limit, not the slot limit: no "all slots are busy" then.
  if (isLive && busy && busy.limit > 0 && busy.queued > 0 && busy.active >= busy.limit) {
    sentence = `Runs are waiting for a free slot now: all ${formatCount(busy.limit)} slots are busy.`;
  } else {
    // Slot history and admission events agree on whether anything queued; never show the line against a chart without a queue.
    if (!live.queue || queuedInRange === false) return null;
    const { at } = live.queue;
    const today = midnight(new Date(live.now));
    const day = at >= +today ? "today" : at >= +midnight(today, -1) ? "yesterday" : formatDayLabel(at, live.now);
    const limit = live.queue.limit ?? busy?.limit;
    // A one-day range already names the day.
    const when = now === "today" || now.startsWith("on ") ? "at " + formatClock(at) : `${day} at ${formatClock(at)}`;
    // After a raise, the slots that were full are the old limit's.
    const then = limit && busy && busy.limit > 0 && busy.limit !== limit ? " (your limit then)" : "";
    sentence = `Some runs had to wait ${now} because ${limit ? `all ${formatCount(limit)} slots were` : "every slot was"} busy${then}, most recently ${when}.`;
  }
  return (
    <div className="flex min-h-12 flex-wrap items-center justify-between gap-x-6 gap-y-2 border-t px-[18px] py-2.5 text-[13px]/[18px]">
      <span>{sentence}</span>
      <div className="flex flex-wrap items-center gap-x-3.5 gap-y-2">
        <Button variant="outline" size="sm" render={<Link to="settings/billing?from=limit" />}>Raise your limit</Button>
        <a className={inlineLinkStyle} href="mailto:support@camelai.com">Need more? Contact us</a>
      </div>
    </div>
  );
}

function SessionPanel({ state, latest }: { state: HomeState; latest: LiveSessions }) {
  const [held, setHeld] = useState<{ snapshot: LiveSessions; pointer?: boolean; focus?: boolean }>();
  function hold(source: "pointer" | "focus", inside: boolean) {
    const entered = Date.now();
    setHeld(old => {
      const next = { ...old, snapshot: old?.snapshot ?? { ...latest, now: entered }, [source]: inside };
      return next.pointer || next.focus ? next : undefined;
    });
  }
  const live = held?.snapshot ?? latest;
  const slots = useSlots(state);
  const known = !live.loading && !live.error && live.active != null && live.busy;
  // The bar for now is the team's, like every bar; under an agent filter its share is that agent's sessions.
  const nowBar = known ? {
    running: live.busy!.active, queued: live.busy!.queued, ...(live.agent && { mine: live.active! }),
  } : undefined;
  return (
    <div className="bg-card border"
      onPointerEnter={() => hold("pointer", true)} onPointerLeave={() => hold("pointer", false)}
      onFocus={() => hold("focus", true)} onBlur={event => {
        if (!event.currentTarget.contains(event.relatedTarget)) hold("focus", false);
      }}>
      <div className="grid grid-cols-1 lg:grid-cols-[minmax(0,1fr)_minmax(280px,320px)]">
        <SlotsChart state={state} slots={slots} live={nowBar} limit={live.busy && live.busy.limit > 0 ? live.busy.limit : undefined} />
        <div className="flex flex-col border-t lg:border-t-0 lg:border-l">
          <LiveFigures live={live} />
          <div className="mt-auto"><HandedOff state={state} /></div>
        </div>
      </div>
      <Upgrade live={live} now={rangePhrases(state).now} queuedInRange={slots.queuedInRange} isLive={slots.isLive} />
    </div>
  );
}

export function SessionsSection({ state, index }: { state: HomeState; index: Overview["index"] }) {
  const latest = useLiveSessions(state, index);
  return (
    <section>
      <div className="mb-3 flex items-end justify-between gap-4">
        <h2 className="text-base/6 font-semibold">Sessions</h2>
        <span className="text-[13px]/[18px]"><InlineLink to="sessions">All sessions</InlineLink></span>
      </div>
      <SessionPanel key={JSON.stringify([state.agent, state.window.since, state.window.until])} state={state} latest={latest} />
    </section>
  );
}
