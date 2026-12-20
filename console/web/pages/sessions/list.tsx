import { useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { MessageSquare, X } from "lucide-react";
import { NewAgentSheet } from "@/components/agent-new-sheet";
import { EmptyState, ErrorAlert } from "@/components/common";
import { InlineLink } from "@/components/obs/inline-link";
import { PageHeader } from "@/components/page-header";
import { Button } from "@/components/ui/button";
import { useApi, type Channel } from "@/lib/api";
import { useSessions } from "@/lib/client/sessions";
import type { Session } from "@/lib/client/types";
import { navigate, useSearch } from "@/lib/router";
import { formatCount } from "@/lib/time-words";
import { cn } from "@/lib/utils";
import { countShows, filterSessions, knowsHandoffs, knowsStates, lastRunHandedOff, sessionStatus, type Show } from "./model";
import { countSessions, listHref, listWindow, readParams, type ListParams, type ListWindow } from "./list/params";
import { useFilteredSessions, useWindowSessions } from "./list/reads";
import { sessionHref } from "./links";
import { EmptyPanel, SessionsTable, STATUS_IN_SENTENCE, TableFooter, useSteadyPreviews } from "./list/table";
import { AgentMenu, ChannelMenu, SearchBox, StatusTabs } from "./list/toolbar";

/** Rows at a time; each shown row reads what it last asked or said. */
const PAGE = 30;
const NOTE_KEY = "camelrun.sessions-renamed-note";

const STATUS_EMPTY: Record<Exclude<Show, "all">, string> = {
  running: "Nothing is running right now.",
  waiting: "Nothing is waiting for an answer.",
  queued: "Nothing is queued right now.",
  failed: "No session's latest run failed.",
  "handed-off": "No session's latest run ended in a handoff.",
  idle: "Every session is busy right now.",
};
/** The same, when an agent, a window or a search already narrowed the list: it's these sessions, not every one. */
const STATUS_EMPTY_SCOPED: Record<Exclude<Show, "all">, string> = {
  running: "None of these sessions are running.",
  waiting: "None of these sessions are waiting for an answer.",
  queued: "None of these sessions are queued.",
  failed: "None of these sessions had a failed latest run.",
  "handed-off": "None of these sessions were handed off.",
  idle: "None of these sessions are idle.",
};

/** "2 returns-agent sessions", "1 session". */
const sessionsOf = (n: number, agent?: string) => agent ? `${formatCount(n)} ${agent} ${n === 1 ? "session" : "sessions"}` : countSessions(n);

/** Elapsed words ("Working 6 min") follow the clock between reads. */
function useNow(everyMs = 10_000) {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    const timer = window.setInterval(() => setNow(Date.now()), everyMs);
    return () => window.clearInterval(timer);
  }, [everyMs]);
  return now;
}

export function SessionsListPage() {
  const search = useSearch();
  const params = readParams(search);
  const { show, agent, channel, day, range } = params;
  const set = (next: Partial<ListParams>) => navigate(listHref(location.search, next), { replace: true });

  // Typing keeps the text here and in the URL (replaced, not pushed); Clear filters and Back reset it.
  const [text, setText] = useState(params.q);
  useEffect(() => setText(params.q), [params.q]);
  const needle = text.trim();
  const searchRef = useRef<HTMLInputElement>(null);
  const type = (value: string) => {
    setText(value);
    set({ q: value });
  };

  const index = useSessions(undefined, { pollMs: 10_000 });
  const all = index.data?.sessions;
  const [limit, setLimit] = useState(PAGE);
  useEffect(() => setLimit(PAGE), [show, agent, channel, needle, day, range]);
  // The index doesn't say which channel a session came from, so a channel is always asked of the API.
  const remoteSearch = !!all && (!!channel || (!index.data?.complete && !!(needle || agent)));
  const remote = useFilteredSessions({ agent, channel, prefix: needle }, limit, remoteSearch);
  // v2 until v3 has channels
  const channels = useApi<{ channels: Channel[] }>("/v2/channels").data?.channels;

  const now = useNow();
  // Fixed per period, so the runs read keeps one set of bounds.
  const windowNow = useMemo(() => Date.now(), [day, range]);
  const period = listWindow({ day, range }, windowNow);
  const ran = useWindowSessions(period && { since: period.since, until: period.until, agent });

  const base = remoteSearch ? remote.data : all;
  const ids = ran.data?.ids;
  const ready = !!base && (!period || !!ids);
  const filters = { agent, search: needle, ids: period ? ids : undefined };
  const pool = useMemo(() => (ready ? filterSessions(base!, { show: "all", ...filters }) : undefined), [ready, base, agent, needle, ids]);
  const rows = useMemo(() => (ready ? filterSessions(base!, { show, ...filters }) : undefined), [ready, base, show, agent, needle, ids]);
  const counts = pool && countShows(pool);
  // Sessions that ran in the window but aren't in the list at all (deleted, or past what the list holds).
  const missing = period && ids && base && !channel
    ? Math.max(0, ids.size - base.filter(session => ids.has(session.id) && (!agent || session.agent === agent)).length) : 0;

  const visible = useMemo(() => rows?.slice(0, limit), [rows, limit]);
  const previews = useSteadyPreviews(visible ?? []);

  const slugs = useMemo(() => [...new Set(all?.flatMap(s => s.agent ?? []))].sort((a, b) => a.localeCompare(b, "en-US")), [all]);
  const empty = all?.length === 0 && !remoteSearch;
  const filtered = !!needle || !!agent || !!channel || show !== "all" || !!period;
  const error = (!all && index.error) || (period && ran.error) || (remoteSearch && remote.error) || undefined;

  // Other pages (and the switch from Agents › New agent) open New session with ?new=1; the param goes once it has.
  const [creating, setCreating] = useState(false);
  useEffect(() => {
    const query = new URLSearchParams(search);
    if (query.get("new") !== "1") return;
    setCreating(true);
    query.delete("new");
    const rest = query.toString();
    history.replaceState(history.state, "", `${location.pathname}${rest ? `?${rest}` : ""}`);
  }, [search]);

  const channelName = channel ? channels?.find(option => option.id === channel)?.name ?? channel : undefined;
  const line = rows ? statusLine({ rows, needle, remoteSearch, show, agent, period }) : "";
  const nothing = !error && rows && rows.length === 0 ? emptyResult({
    base: base!, pool: pool!, needle, remoteSearch, show, agent, channel: channelName, period, ids, cut: !!ran.data?.cut,
    onShow: value => set(value),
    onClearSearch: () => {
      type("");
      searchRef.current?.focus();
    },
  }) : undefined;

  const clearAll = () => {
    setText("");
    set({ q: "", show: "all", agent: undefined, channel: undefined, day: undefined, range: undefined });
    searchRef.current?.focus();
  };

  const header = (
    <PageHeader
      title="Sessions"
      description="Each session is one agent working with one person or job over time."
      actions={!empty && <Button onClick={() => setCreating(true)}>New session</Button>}
    />
  );
  const sheet = <NewAgentSheet open={creating} onOpenChange={setCreating} agents={all} />;

  if (empty) {
    return (
      <>
        {header}
        <EmptyState
          icon={<MessageSquare />}
          title="No sessions yet"
          action={<Button onClick={() => setCreating(true)}>New session</Button>}
        >
          A session starts when your code, a channel or a schedule sends one of your agents its first message.
        </EmptyState>
        {sheet}
      </>
    );
  }

  return (
    <>
      {header}
      {!!all?.length && <RenamedNote onDismiss={() => searchRef.current?.focus()} />}
      <SearchBox value={text} onChange={type} inputRef={searchRef} />
      <div className="mt-4 flex flex-wrap items-center justify-between gap-3">
        <StatusTabs
          show={show}
          counts={counts}
          handoffs={!!all && knowsHandoffs(all)}
          states={!!all && knowsStates(all)}
          onChange={value => set({ show: value })}
        />
        <div className="flex flex-wrap items-center gap-2">
          <AgentMenu agent={agent} slugs={slugs} onChange={value => set({ agent: value })} />
          {/* Only an account with a channel has this filter, or one already looking at a channel. */}
          {(!!channels?.length || !!channel) && (
            <ChannelMenu channel={channel} channels={channels ?? []} onChange={value => set({ channel: value })} />
          )}
        </div>
      </div>
      <div className="text-muted-foreground mt-1.5 flex min-h-10 flex-wrap items-center gap-y-1 py-1.5 text-[13px]/5">
        {/* With nothing to say, the line takes no room, so the window's chip lines up with the table. */}
        <span aria-live="polite" className={cn(line && "mr-3")}>{line}</span>
        {period && (
          <Button
            size="sm"
            variant="outline"
            className="bg-card dark:bg-card hover:border-strong text-foreground font-normal"
            onClick={() => {
              set(period.clears === "day" ? { day: undefined } : { range: undefined });
              searchRef.current?.focus();
            }}
          >
            {period.chip}
            <span className="sr-only">, clear</span>
            <X className="text-muted-foreground group-hover/button:text-foreground size-3" />
          </Button>
        )}
        {/* An empty result that offers its own way out (Show all statuses, Clear search) doesn't need this one too. */}
        {filtered && !nothing?.action && (
          <span className="text-foreground ml-auto pl-3"><InlineLink onClick={clearAll}>Clear filters</InlineLink></span>
        )}
      </div>
      {error ? (
        <ErrorAlert error={error} />
      ) : nothing ? (
        <EmptyPanel action={nothing.action}>{nothing.text}</EmptyPanel>
      ) : (
        <SessionsTable
          sessions={visible}
          previews={previews}
          now={now}
          footer={rows && visible && (
            <Footer rows={rows} shown={visible.length} period={period} missing={missing} cut={!!ran.data?.cut}
              onMore={() => setLimit(current => current + PAGE)} />
          )}
        />
      )}
      {sheet}
    </>
  );
}

/** One quiet line, once: the rename, and where the shared setup went. Closing it means never again. */
function RenamedNote({ onDismiss }: { onDismiss: () => void }) {
  const [hidden, setHidden] = useState(() => {
    try {
      return localStorage.getItem(NOTE_KEY) !== null;
    } catch {
      return false;
    }
  });
  if (hidden) return null;
  return (
    <div className="text-muted-foreground mb-4 flex items-center gap-3 border py-1.5 pr-1.5 pl-3 text-[13px]/5">
      <p className="min-w-0 flex-1">
        These used to be called agents. Agents now means the setup they share: instructions, model and tools.{" "}
        <span className="text-foreground whitespace-nowrap"><InlineLink to="agents">Open Agents</InlineLink></span>
      </p>
      <Button
        variant="ghost"
        size="icon-sm"
        aria-label="Dismiss"
        className="text-muted-foreground hover:text-foreground"
        onClick={() => {
          try {
            localStorage.setItem(NOTE_KEY, "dismissed");
          } catch {
            // Without storage it still closes for this visit.
          }
          setHidden(true);
          onDismiss();
        }}
      >
        <X />
      </Button>
    </div>
  );
}

/** The muted line above the table: what's listed and in what order, or how many of those listed ran in the period. */
function statusLine({ rows, needle, remoteSearch, show, agent, period }: {
  rows: Session[]; needle: string; remoteSearch: boolean; show: Show; agent?: string; period?: ListWindow;
}): string {
  const n = rows.length;
  if (needle) {
    if (remoteSearch) return `Sessions whose name starts with “${needle}”`;
    const matches = `${countSessions(n)} ${n === 1 ? "matches" : "match"} “${needle}”`;
    const order = show === "waiting" ? "oldest" : show === "running" ? "longest running" : "most recent";
    return show === "all" || !n ? matches : `${matches}, ${order} first`;
  }
  // With nothing listed, the panel below says why.
  if (period) return n ? `${sessionsOf(n, agent)} ran ${period.when}` : "";
  if (show === "waiting" && n) {
    return n === 1
      ? "1 session waiting for an answer. Its run is paused on an approval or a question. Open it to answer it here."
      : `${formatCount(n)} sessions waiting for an answer, oldest first. Each run is paused on an approval or a question. Open one to answer it here.`;
  }
  if (show === "handed-off" && n) {
    return n === 1
      ? "1 session handed off. Its latest run passed the conversation to your team."
      : `${formatCount(n)} sessions handed off, most recent first. Each one's latest run passed the conversation to your team.`;
  }
  if (!n) return "";
  if (show === "running") return "Longest running first";
  return show === "all" ? "Waiting and running sessions first, then most recent" : "Most recent first";
}

/**
 * "Showing 30 of 44 sessions · Show 14 more"; in a period, one quiet line more for the sessions that ran in it but
 * aren't in the list at all.
 */
function Footer({ rows, shown, period, missing, cut, onMore }: {
  rows: Session[]; shown: number; period?: ListWindow; missing: number; cut: boolean; onMore: () => void;
}) {
  const paging = shown < rows.length;
  if (!paging && !(period && missing)) return null;
  const more = Math.min(PAGE, rows.length - shown);
  return (
    <>
      {paging && (
        <TableFooter action={<InlineLink onClick={onMore}>Show {formatCount(more)} more</InlineLink>}>
          Showing {formatCount(shown)} of {countSessions(rows.length)}
        </TableFooter>
      )}
      {period && missing > 0 && <TableFooter>{notListed(missing, cut, period)}</TableFooter>}
    </>
  );
}

/** "67 more that ran on Dec 12 aren't in this list." */
function notListed(missing: number, cut: boolean, period: ListWindow) {
  const count = `${cut ? "At least " : ""}${formatCount(missing)} more`;
  return `${count} that ran ${period.when} ${missing === 1 && !cut ? "isn't" : "aren't"} in this list.`;
}

/**
 * Why nothing is listed, and what to do about it. A search names the one filter that hides its match (the status, then
 * the agent, then the period) and offers to drop it; otherwise it says nothing matches, in words scoped to the filters.
 */
function emptyResult({ base, pool, needle, remoteSearch, show, agent, channel, period, ids, cut, onShow, onClearSearch }: {
  base: Session[]; pool: Session[]; needle: string; remoteSearch: boolean; show: Show; agent?: string; channel?: string;
  period?: ListWindow; ids?: Set<string>; cut: boolean; onShow: (next: Partial<ListParams>) => void; onClearSearch: () => void;
}): { text: ReactNode; action?: ReactNode } {
  const many = (hits: Session[], where: string) => `${formatCount(hits.length)} sessions match ${where}.`;
  if (needle) {
    const byAgent = agent ? filterSessions(base, { show, search: needle, ids }) : [];
    const byWindow = period ? filterSessions(base, { show, agent, search: needle }) : [];
    if (show !== "all" && pool.length) {
      const [hit] = pool;
      return {
        text: pool.length === 1
          ? <><InlineLink to={sessionHref(hit.id)}>{hit.key}</InlineLink> is {lastRunHandedOff(hit) ? "handed off" : STATUS_IN_SENTENCE[sessionStatus(hit)]}.</>
          : many(pool, "in other statuses"),
        action: <InlineLink onClick={() => onShow({ show: "all" })}>Show all statuses</InlineLink>,
      };
    }
    if (byAgent.length) {
      const [hit] = byAgent;
      return {
        text: byAgent.length > 1 ? many(byAgent, "on other agents") : hit.agent ? `${hit.key} is on ${hit.agent}.` : `${hit.key} has no agent.`,
        action: <InlineLink onClick={() => onShow({ agent: undefined })}>Show all agents</InlineLink>,
      };
    }
    if (byWindow.length) {
      return {
        text: byWindow.length === 1 ? `${byWindow[0].key} didn't run ${period!.when}.` : many(byWindow, "on other days"),
        action: <InlineLink onClick={() => onShow({ day: undefined, range: undefined })}>Show all days</InlineLink>,
      };
    }
    return {
      text: remoteSearch ? `No session's name starts with “${needle}”.` : `No session's name or ID contains “${needle}”.`,
      action: <InlineLink onClick={onClearSearch}>Clear search</InlineLink>,
    };
  }
  if (show !== "all") return { text: (agent || channel || period ? STATUS_EMPTY_SCOPED : STATUS_EMPTY)[show] };
  if (channel) {
    return {
      text: period
        ? `No ${agent ? `${agent} ` : ""}sessions from ${channel} ran ${period.when}.`
        : `${agent ? `${agent} has` : channel + " has"} no sessions${agent ? ` from ${channel}` : ""}.`,
    };
  }
  if (period) {
    // Sessions can run in a window and be gone from the list since (deleted, or past what it holds): say so, rather
    // than that none ran.
    return {
      text: ids?.size
        ? `${cut ? "At least " : ""}${sessionsOf(ids.size, agent)} ran ${period.when}, but none of them are in this list.`
        : `No ${agent ? `${agent} ` : ""}sessions ran ${period.when}.`,
    };
  }
  return { text: `${agent} has no sessions.` };
}
