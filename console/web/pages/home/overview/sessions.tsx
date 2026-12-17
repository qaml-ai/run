import { useState } from "react";
import { InlineLink, inlineLinkStyle } from "@/components/obs/inline-link";
import { Button } from "@/components/ui/button";
import { Tooltip, TooltipContent, TooltipTrigger } from "@/components/ui/tooltip";
import type { Session } from "@/lib/client/types";
import type { HomeState } from "@/lib/home-state";
import { midnight } from "@/lib/local-day";
import { Link } from "@/lib/router";
import { formatClock, formatCount, formatDayLabel, formatElapsed } from "@/lib/time-words";
import { cn } from "@/lib/utils";
import { Card, Figure } from "./card";
import { useLiveSessions, type LiveSessions, type Overview } from "./data";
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

function runningSub({ busy, agent }: LiveSessions) {
  if (!busy) return;
  const { active, limit, queued } = busy;
  if (limit <= 0) return queued ? `No limit on sessions at the same time · ${formatCount(queued)} queued` : "No limit on sessions at the same time";
  if (agent) return `${formatCount(active)} of ${formatCount(limit)} slots in use across all agents`;
  const free = Math.max(0, limit - active);
  if (queued) return `${free ? formatCount(free) + " slots free" : "Every slot in use"} · ${formatCount(queued)} queued`;
  return `${formatCount(free)} ${free === 1 ? "slot" : "slots"} free · No queue`;
}

function waitingSub({ waiting, split }: LiveSessions) {
  if (waiting === 0) return "Runs paused on an approval or a question show up here.";
  if (!split) return;
  const { approval, question } = split;
  return [
    approval && formatCount(approval) + (approval === 1 ? " approval" : " approvals"),
    question && formatCount(question) + (question === 1 ? " question" : " questions"),
  ].filter(Boolean).join(" · ");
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

type SessionCardProps = {
  live: LiveSessions; show: "running" | "waiting"; label: string; tooltip: string;
  value?: number; small?: string; sub?: string;
};

function SessionCard({ live, show, label, tooltip, value, small, sub }: SessionCardProps) {
  const title = (
    <Tooltip>
      <TooltipTrigger render={<span />}>{label}</TooltipTrigger>
      <TooltipContent align="start">{tooltip}</TooltipContent>
    </Tooltip>
  );
  return (
    <Card to={"sessions?show=" + show} title={title} caption={<LiveCaption />}>
      <Figure loading={live.loading && !live.error} value={live.error ? undefined : value}
        small={small} sub={live.error ? "Couldn't load." : sub}>
        {!live.error && show === "running" && <Meter live={live} />}
      </Figure>
    </Card>
  );
}

function Upgrade({ live, now }: { live: LiveSessions; now: string }) {
  if (!live.queue) return null;
  const { at } = live.queue;
  const today = midnight(new Date(live.now));
  const day = at >= +today ? "today" : at >= +midnight(today, -1) ? "yesterday" : formatDayLabel(at, live.now);
  const limit = live.queue.limit ?? live.busy?.limit;
  // A one-day range already names the day.
  const when = now === "today" || now.startsWith("on ") ? "at " + formatClock(at) : `${day} at ${formatClock(at)}`;
  return (
    <div className="mt-3.5 bg-card border flex flex-wrap items-center justify-between gap-x-6 gap-y-2 min-h-11 px-[18px] py-2.5 text-[13px]/[18px]">
      <span>Some runs had to wait {now} because {limit ? `all ${formatCount(limit)} slots were` : "every slot was"} busy, most recently {when}.</span>
      <div className="flex flex-wrap items-center gap-x-3.5 gap-y-2">
        <Button variant="outline" size="sm" render={<Link to="settings/billing" />}>Raise your limit</Button>
        <a className={inlineLinkStyle} href="mailto:support@camelai.com">Need more? Contact us</a>
      </div>
    </div>
  );
}

function SessionGrid({ latest, now }: { latest: LiveSessions; now: string }) {
  const [held, setHeld] = useState<{ snapshot: LiveSessions; pointer?: boolean; focus?: boolean }>();
  function hold(source: "pointer" | "focus", inside: boolean) {
    const entered = Date.now();
    setHeld(old => {
      const next = { ...old, snapshot: old?.snapshot ?? { ...latest, now: entered }, [source]: inside };
      return next.pointer || next.focus ? next : undefined;
    });
  }
  const live = held?.snapshot ?? latest;
  const limit = live.busy?.limit;
  const capacity = limit ? ` Up to ${formatCount(limit)} sessions can be busy at the same time; past that, new runs wait in a queue and start as slots free up.` : "";
  return (
    <div onPointerEnter={() => hold("pointer", true)} onPointerLeave={() => hold("pointer", false)}
      onFocus={() => hold("focus", true)} onBlur={event => {
        if (!event.currentTarget.contains(event.relatedTarget)) hold("focus", false);
      }}>
      <div className="grid grid-cols-1 gap-3.5 md:grid-cols-2">
        <SessionCard live={live} show="running" label="Running now" value={live.active}
          small={live.agent ?? (limit ? "of " + formatCount(limit) : undefined)} sub={runningSub(live)}
          tooltip={"Sessions with a run working right now." + capacity} />
        <SessionCard live={live} show="waiting" label="Waiting for an answer" value={live.waiting} sub={waitingSub(live)}
          tooltip="Sessions whose run is paused on an approval or a question. While they wait they hold no slot. Open one in Sessions to answer it." />
      </div>
      <Upgrade live={live} now={now} />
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
      <SessionGrid key={JSON.stringify([state.agent, state.window.since, state.window.until])} latest={latest} now={rangePhrases(state).now} />
    </section>
  );
}
