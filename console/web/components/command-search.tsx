import { useEffect, useId, useMemo, useRef, useState, type KeyboardEvent, type ReactNode } from "react";
import { Search } from "lucide-react";
import { Dialog as DialogPrimitive } from "@base-ui/react/dialog";
import { Dialog, DialogDescription, DialogOverlay, DialogPortal, DialogTitle } from "@/components/ui/dialog";
import { useAgents } from "@/lib/client/agents";
import { useModels } from "@/lib/client/models";
import { useRead } from "@/lib/client/request";
import { listSessions, useSessions } from "@/lib/client/sessions";
import type { Agent, Model, Session } from "@/lib/client/types";
import { agentPath } from "@/lib/config-changes";
import { openDrawer } from "@/lib/drawers";
import { ownsDrawers, routeFor } from "@/lib/nav";
import { navigate } from "@/lib/router";
import { formatAgo } from "@/lib/time-words";
import { cn } from "@/lib/utils";
import { agentLabel, isUntitledAgent } from "@/pages/agents-next/untitled";
import { sessionStatus } from "@/pages/sessions/model";

export type FindKind = "Run" | "Agent" | "Session" | "Model" | "Page";
type Field = readonly [label: string, value: string];
export type FindItem = {
  kind: FindKind; title: string; detail?: string; to: string;
  /** Other values a query may match, each shown as "Label value" when it is what matched. */
  fields?: readonly Field[];
  /** Model ids and other identifiers read in mono. */
  mono?: boolean;
};
export type FindHit = FindItem & { score: number; why?: Field };

const page = (title: string, to: string, detail?: string, about?: string): FindItem =>
  ({ kind: "Page", title, to, ...(detail && { detail }), ...(about && { fields: [["About", about]] }) });

/** Pages of the preview console, in sidebar order. `about` holds the words people search for to reach them. */
export const FIND_PAGES: FindItem[] = [
  page("Overview", "", "Home", "home, dashboard"),
  page("Usage", "usage", "Home", "runs, people, tools"),
  page("Spend", "spend", "Home", "cost, monthly cap, budget"),
  page("Issues", "issues", "Home", "errors, failures"),
  page("Outcomes", "outcomes", "Home", "goals"),
  page("Agents", "agents"),
  page("Sessions", "sessions", undefined, "conversations"),
  page("Experiments", "experiments", undefined, "A/B tests, evals, try a change"),
  page("API keys", "api-keys", "Setup", "tokens"),
  page("Models", "models", "Setup", "default model, provider keys"),
  page("Repositories", "repos", "Setup", "files, code"),
  page("Integrations", "integrations/channels", "Setup", "channels, webhooks, credentials, Slack, email"),
  page("Billing", "settings/billing", "Settings", "settings, credit, limits, sessions at the same time, queue, raise limit, monthly cap, auto top-up, card"),
  page("Team", "settings/team", "Settings", "settings, members, invite"),
  page("Account", "settings/account", "Settings", "settings, sign out, password, API endpoint, account ID"),
];

const KIND_ORDER: Record<FindKind, number> = { Run: 0, Agent: 1, Session: 2, Model: 3, Page: 4 };
const escape = (text: string) => text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
const bare = (text: string) => text.toLowerCase().replace(/^#/, "");

/**
 * One list ranked by how well each result matches, never by group: the exact name first, then an exact ID or other
 * field, then names that start with the query, then a word in the name, then anywhere in the name, then anywhere in
 * a field. Ties keep their kind's order (agents first) and then the order they came in.
 */
export function rankFind(items: FindItem[], query: string, max = 9): FindHit[] {
  const q = query.toLowerCase().trim();
  if (!q) return [];
  const word = new RegExp("\\b" + escape(q));
  const hits: (FindHit & { order: number })[] = [];
  items.forEach((item, order) => {
    const title = item.title.toLowerCase();
    const fields = item.fields?.filter(([, value]) => value) ?? [];
    const exact = fields.find(([, value]) => bare(value) === bare(q));
    const partial = fields.find(([, value]) => bare(value).includes(bare(q)));
    const score = title === q ? 0 : exact ? 1 : title.startsWith(q) ? 2 : word.test(title) ? 3 : title.includes(q) ? 4 : partial ? 5 : -1;
    if (score < 0) return;
    const why = score === 1 ? exact : score === 5 ? partial : undefined;
    hits.push({ ...item, score, ...(why && { why }), order });
  });
  hits.sort((a, b) => a.score - b.score || KIND_ORDER[a.kind] - KIND_ORDER[b.kind] || a.order - b.order);
  return hits.slice(0, max).map(({ order: _, ...hit }) => hit);
}

const shortModel = (id: string) => id.split("/").pop() ?? id;

function sessionState(session: Session, now: number) {
  const state = sessionStatus(session);
  if (state === "running") return "Running";
  if (state === "queued") return "Queued";
  if (state === "waiting") return "Waiting for an answer";
  const last = session.lastRun;
  if (last) return `${last.status === "failed" ? "Last run failed" : "Last run"} ${formatAgo(last.at, now)}`;
  return `Started ${formatAgo(session.createdAt, now)}`;
}

/** A session matches only its own fields (its key and ID), never its agent's name. */
export function sessionItem(session: Session, now = Date.now()): FindItem {
  return {
    kind: "Session", title: session.key, to: `sessions/${encodeURIComponent(session.id)}`,
    detail: [session.agent ?? "No agent", sessionState(session, now)].join(" · "),
    fields: [["Session ID", session.id]],
  };
}

export function agentItem(agent: Agent): FindItem {
  const model = agent.config.model;
  return { kind: "Agent", title: agentLabel(agent), to: agentPath(agent.slug), ...(model && { detail: shortModel(model) }) };
}

/** A whole run ID opens that run's drawer. There is no search by run ID, so only a complete one is offered. */
export function runItem(query: string): FindItem | undefined {
  const id = query.trim();
  if (!/^run_[A-Za-z0-9]{6,}$/.test(id)) return;
  return { kind: "Run", title: id, detail: "Look up this run ID", to: "", mono: true, fields: [["Run ID", id]] };
}

export function modelItem(model: Model): FindItem {
  return {
    kind: "Model", title: shortModel(model.id), detail: model.id, to: "models", mono: true,
    fields: [["Model", model.id], ...(model.aliases ?? []).map(alias => ["Also called", alias] as const)],
  };
}

/** Of a page's search words, only the ones the query found, so the line says why the page is here. */
export const keywordsMatching = (keywords: string, query: string) =>
  keywords.split(", ").filter(word => word.toLowerCase().includes(query.trim().toLowerCase())).slice(0, 2).join(", ") || keywords;

const isMac = () => typeof navigator !== "undefined" && /Mac|iPhone|iPad/.test(navigator.platform || navigator.userAgent);

function Kbd({ children, className }: { children: ReactNode; className?: string }) {
  return (
    <kbd className={cn("border-border bg-background text-muted-foreground inline-flex h-5 min-w-5 items-center justify-center border px-1 font-sans text-[11px] leading-none", className)}>
      {children}
    </kbd>
  );
}

/** The sidebar's search control, and ⌘K (Ctrl K) from anywhere in the preview. */
export function SidebarSearch() {
  const [open, setOpen] = useState(false);
  useEffect(() => {
    function onKey(event: globalThis.KeyboardEvent) {
      if (event.defaultPrevented || event.key.toLowerCase() !== "k" || !(event.metaKey || event.ctrlKey) || event.altKey || event.shiftKey) return;
      // The sidebar can mount twice (the phone menu); the first to hear the key answers it.
      event.preventDefault();
      setOpen(value => !value);
    }
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, []);
  return (
    <>
      <button
        type="button"
        onClick={() => setOpen(true)}
        aria-keyshortcuts="Meta+K Control+K"
        className="border-border bg-background text-muted-foreground hover:text-foreground focus-visible:ring-ring mb-2 flex h-8 w-full shrink-0 items-center gap-2.5 border px-2.5 text-[13px] font-medium outline-none transition-colors focus-visible:ring-2"
      >
        <Search aria-hidden="true" className="size-4 shrink-0" />
        Search
        <Kbd className="ml-auto">{isMac() ? "⌘K" : "Ctrl K"}</Kbd>
      </button>
      <Dialog open={open} onOpenChange={setOpen}>
        {open && <QuickFind close={() => setOpen(false)} />}
      </Dialog>
    </>
  );
}

function useDebounced(value: string, ms: number) {
  const [settled, setSettled] = useState(value);
  useEffect(() => {
    const timer = setTimeout(() => setSettled(value), ms);
    return () => clearTimeout(timer);
  }, [value, ms]);
  return settled;
}

function Marked({ text, query }: { text: string; query: string }) {
  const q = query.trim();
  const at = q ? text.toLowerCase().indexOf(q.toLowerCase()) : -1;
  if (at < 0) return <>{text}</>;
  return <>{text.slice(0, at)}<mark className="text-foreground bg-foreground/10 font-semibold">{text.slice(at, at + q.length)}</mark>{text.slice(at + q.length)}</>;
}

type Row = FindItem & { why?: Field; heading?: string };

function QuickFind({ close }: { close: () => void }) {
  const [query, setQuery] = useState("");
  const [active, setActive] = useState(0);
  const typed = query.trim();
  const settled = useDebounced(typed, 150);
  const searching = settled.length > 0;
  const [now] = useState(Date.now);
  const agents = useAgents();
  const recent = useSessions();
  const sessions = useRead(listSessions, { prefix: settled, limit: 8 }, undefined, searching);
  const models = useModels({ q: settled }, undefined, searching);
  const listId = useId();
  const listRef = useRef<HTMLDivElement>(null);

  const rows: Row[] = useMemo(() => {
    if (!typed) {
      const latest = (recent.data?.sessions ?? []).slice(0, 3).map(session => ({ ...sessionItem(session, now), heading: "Recent sessions" }));
      return [...latest, ...FIND_PAGES.map(page => ({ ...page, heading: "Pages" }))];
    }
    // Server matches arrive for the settled text; until then, rank what's already here.
    const fresh = settled === typed;
    const run = runItem(typed);
    // The server finds keys and IDs that start with the text; the sessions already loaded match anywhere.
    const found = new Map((recent.data?.sessions ?? []).map(session => [session.id, session]));
    for (const session of fresh ? sessions.data?.sessions ?? [] : []) found.set(session.id, session);
    const items = [
      ...(run ? [run] : []),
      // Untitled agents (one per session started without an agent) are found through their sessions, not one by one.
      ...(agents.data ?? []).filter(agent => !isUntitledAgent(agent)).map(agentItem),
      ...[...found.values()].map(session => sessionItem(session, now)),
      ...(fresh ? models.data ?? [] : []).map(modelItem),
      ...FIND_PAGES,
    ];
    return rankFind(items, typed);
  }, [typed, settled, agents.data, recent.data, sessions.data, models.data, now]);

  const pending = !!typed && (settled !== typed || agents.loading || sessions.loading || models.loading);
  const failed = !!typed && !pending && (!!agents.error || !!sessions.error || !!models.error);
  const current = Math.min(active, Math.max(0, rows.length - 1));
  useEffect(() => setActive(0), [typed]);
  useEffect(() => {
    listRef.current?.querySelector(`[data-index="${current}"]`)?.scrollIntoView({ block: "nearest" });
  }, [current]);

  function pick(row: Row | undefined) {
    if (!row) return;
    close();
    if (row.kind !== "Run") return navigate(row.to);
    // Drawers open only on pages that hold them. Elsewhere, Home holds the run.
    const path = location.pathname.slice("/console/".length).replace(/\/+$/, "");
    if (!ownsDrawers(routeFor(path, { preview: true }))) navigate("");
    openDrawer("run", row.title);
  }

  function onKeyDown(event: KeyboardEvent<HTMLInputElement>) {
    if (event.key === "ArrowDown" || event.key === "ArrowUp") {
      event.preventDefault();
      if (!rows.length) return;
      const step = event.key === "ArrowDown" ? 1 : -1;
      setActive((current + step + rows.length) % rows.length);
    } else if (event.key === "Enter" && !event.nativeEvent.isComposing) {
      event.preventDefault();
      pick(rows[current]);
    }
  }

  const optionId = (index: number) => `${listId}-${index}`;
  return (
    <DialogPortal>
      {/* Lighter than other dialogs: quick find is a step on the way somewhere, so the page stays readable under it. */}
      <DialogOverlay className="bg-black/30 supports-backdrop-filter:backdrop-blur-none" />
      <DialogPrimitive.Popup
        data-slot="dialog-content"
        className="bg-popover text-popover-foreground data-open:animate-in data-closed:animate-out data-closed:fade-out-0 data-open:fade-in-0 fixed top-[12vh] left-1/2 z-50 grid max-h-[76vh] w-full max-w-[calc(100%-2rem)] -translate-x-1/2 grid-rows-[auto_minmax(0,1fr)_auto] border text-[13px]/5 shadow-lg duration-100 outline-none sm:max-w-[640px]"
      >
      <DialogTitle className="sr-only">Quick find</DialogTitle>
      <DialogDescription className="sr-only">Find a session, agent, model, page or run ID, then press Enter to open it.</DialogDescription>
      <label className="flex h-12 items-center gap-2.5 border-b px-4">
        <Search aria-hidden="true" className="text-muted-foreground size-4 shrink-0" />
        <input
          autoFocus
          role="combobox"
          aria-expanded="true"
          aria-controls={listId}
          aria-autocomplete="list"
          aria-activedescendant={rows.length ? optionId(current) : undefined}
          aria-label="Quick find"
          autoComplete="off"
          spellCheck={false}
          value={query}
          onChange={event => setQuery(event.target.value)}
          onKeyDown={onKeyDown}
          placeholder="Find a session, agent, model, page or run ID"
          className="placeholder:text-muted-foreground min-w-0 flex-1 bg-transparent text-[15px] outline-none"
        />
        <Kbd>esc</Kbd>
      </label>
      <div ref={listRef} id={listId} role="listbox" aria-label="Results" className="overflow-y-auto p-1.5">
        {rows.map((row, index) => {
          const heading = row.heading && row.heading !== rows[index - 1]?.heading;
          const on = index === current;
          return (
            <div key={`${row.kind}:${row.to}:${row.title}`} role="presentation">
              {heading && <div role="presentation" className="text-muted-foreground px-2.5 pt-2.5 pb-1 text-xs/4 font-medium">{row.heading}</div>}
              <div
                id={optionId(index)}
                data-index={index}
                role="option"
                aria-selected={on}
                onMouseMove={() => { if (!on) setActive(index); }}
                onClick={() => pick(row)}
                className={cn("flex cursor-pointer items-center gap-4 px-2.5 py-2", on && "bg-accent")}
              >
                <div className="min-w-0 flex-1">
                  <div className={cn("truncate text-[13px]/5 font-medium", row.mono && "font-mono")}>
                    <Marked text={row.title} query={typed} />
                    {/* A page's place fits on its own line: "Usage · Home". */}
                    {row.kind === "Page" && row.detail && !row.why && <span className="text-muted-foreground font-normal"> · {row.detail}</span>}
                  </div>
                  {(row.why || (row.detail && row.kind !== "Page")) && (
                    <div className="text-muted-foreground truncate text-[13px]/5">
                      {row.why
                        ? row.why[0] === "About" ? <>{row.detail && `${row.detail} · `}<Marked text={keywordsMatching(row.why[1], typed)} query={typed} /></>
                          : <>{row.why[0]} <span className="font-mono"><Marked text={row.why[1]} query={typed.replace(/^#/, "")} /></span></>
                        : row.detail}
                    </div>
                  )}
                </div>
                <span className="text-muted-foreground flex shrink-0 items-center gap-2 text-xs/4">
                  {row.kind}
                  <Kbd className={cn(!on && "invisible")}>↵</Kbd>
                </span>
              </div>
            </div>
          );
        })}
        {!rows.length && (
          <p role="status" className="text-muted-foreground px-2.5 py-6 text-center text-[13px]/5 text-pretty">
            {pending ? "Searching…"
              : failed ? <>Nothing matches “{typed}” so far. Some results couldn't load, so try again in a moment.</>
                : <>Nothing matches “{typed}”. Try a session's name or ID, an agent, a model, a page or a whole run ID.</>}
          </p>
        )}
      </div>
      {rows.length > 0 && <div className="text-muted-foreground flex items-center gap-4 border-t px-4 py-2.5 text-xs/4 max-sm:hidden">
        <span className="flex items-center gap-1"><Kbd>↑</Kbd><Kbd>↓</Kbd> to move</span>
        <span className="flex items-center gap-1"><Kbd>↵</Kbd> to open</span>
        <span className="flex items-center gap-1"><Kbd>esc</Kbd> to close</span>
        {pending && rows.length > 0 && <span className="ml-auto">Searching…</span>}
      </div>}
      </DialogPrimitive.Popup>
    </DialogPortal>
  );
}
