import { useEffect, useMemo, useState } from "react";
import { ArrowRight, Bot, ChevronRight, Copy, Plus, Search, Trash2 } from "lucide-react";
import { DeleteAgentDialog, DuplicateAgentDialog } from "@/components/agent-dialogs";
import { AgentModel } from "@/components/agent-model";
import { AgentName, agentNameText } from "@/components/agent-name";
import { NewAgentSheet } from "@/components/agent-new-sheet";
import { EmptyState, ErrorAlert } from "@/components/common";
import { PageHeader } from "@/components/page-header";
import { RelativeTime } from "@/components/relative-time";
import { RowMenu } from "@/components/row-menu";
import { Status } from "@/components/status";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Skeleton } from "@/components/ui/skeleton";
import {
  EmptyCell, RefLink, Table, TableBody, TableCell, TableFrame, TableHead, TableHeader, TableMeta, TableName, TableRow,
} from "@/components/ui/table";
import { ToggleGroup, ToggleGroupItem } from "@/components/ui/toggle-group";
import { useApi, type AgentSummary, type Channel } from "@/lib/api";
import { useAgentIndex, useAgentSearch } from "@/lib/agent-index";
import { useAgentPreviews } from "@/lib/agent-previews";
import { AGENT_IS, AGENT_PATTERNS, channelConversation, listedAgents } from "@/lib/agents";
import { useSetupClosed } from "@/lib/onboarding";
import { Link, navigate, useSearch } from "@/lib/router";
import { STATUS, agentStatus, byAttention, needsYou } from "@/lib/status";
import { errorLabel } from "@/pages/agent/errors";

/** `?show=`: Running, Needs you (waiting for an answer, or the latest run failed), or Failed · 24h (Overview links here). */
type Filter = "all" | "running" | "needs-you" | "failed";
const FILTERS: Filter[] = ["all", "running", "needs-you", "failed"];
const DAY = 86_400_000;
/**
 * Had a failed run in the last 24 hours. Past the 200 most recently active, the list doesn't count an agent's failed
 * runs: there, a latest run that failed in the last day is what tells.
 */
const failedToday = (agent: AgentSummary) => agent.failedRuns24h !== undefined
  ? agent.failedRuns24h > 0
  : agent.latestRun?.status === "failed" && Date.now() - agent.latestRun.at < DAY;
/** Rows shown at a time; each shown row reads its last reply, so the page grows on request. */
const PAGE = 30;
const count = new Intl.NumberFormat("en-US");

export function AgentsPage() {
  // Every agent, from the console's one agent list (shared with Overview and the sidebar), read again every 10 s.
  const index = useAgentIndex({ pollMs: 10_000 });
  // Channel names, so an agent a channel made reads as its channel and conversation: one read for the whole list.
  const channels = useApi<{ channels: Channel[] }>("/v2/channels").data?.channels;
  const [query, setQuery] = useState("");
  const [filter, setFilterState] = useState<Filter>(() => {
    const show = new URLSearchParams(location.search).get("show") as Filter | null;
    return show && FILTERS.includes(show) ? show : "all";
  });
  // The filter stays in the address, so Overview can link to it and a reload keeps it.
  const setFilter = (next: Filter) => {
    setFilterState(next);
    const params = new URLSearchParams(location.search);
    if (next === "all") params.delete("show");
    else params.set("show", next);
    const rest = params.toString();
    history.replaceState(history.state, "", `${location.pathname}${rest ? `?${rest}` : ""}`);
  };
  const [creating, setCreating] = useState(false);
  const [duplicating, setDuplicating] = useState<AgentSummary>();
  const [deleting, setDeleting] = useState<AgentSummary>();
  const setupClosed = useSetupClosed();

  // Other pages link to agents?new=1 to open New agent; the param goes once it has.
  const search = useSearch();
  useEffect(() => {
    const params = new URLSearchParams(search);
    if (params.get("new") !== "1") return;
    setCreating(true);
    params.delete("new");
    const rest = params.toString();
    history.replaceState(history.state, "", `${location.pathname}${rest ? `?${rest}` : ""}`);
  }, [search]);

  // What needs you first (waiting, running, failed), then the most recently active. A channel's test agent isn't listed.
  const all = useMemo(() => index.agents && listedAgents(index.agents).sort(byAttention), [index.agents]);
  const running = all?.filter(agent => agentStatus(agent).label === STATUS.running.label).length ?? 0;
  const waiting = all?.filter(agent => agentStatus(agent).label === STATUS.needsInput.label).length ?? 0;
  const failing = all?.filter(agent => agentStatus(agent).label === STATUS.failed.label).length ?? 0;
  const failedRecently = all?.filter(failedToday).length ?? 0;
  // A server from before run status reports none: it can't tell what needs you, so those filters and the line stay away.
  const statusKnown = index.failures24h !== undefined;
  const needle = query.trim().toLowerCase();
  // An account with more agents than the list loads: search asks the server too, which finds any agent by the start
  // of its name or ID.
  const partial = !!all && !index.complete && !index.walking;
  const remote = useAgentSearch(query, !!all && !index.complete && !!needle);
  const pool = useMemo(() => {
    if (!all || !needle || !remote.agents) return all ?? [];
    const loaded = new Set(all.map(agent => agent.id));
    return [...all, ...listedAgents(remote.agents).filter(agent => !loaded.has(agent.id))].sort(byAttention);
  }, [all, needle, remote.agents]);
  const shown = pool.filter(agent => {
    if (filter === "running" && agentStatus(agent).label !== STATUS.running.label) return false;
    if (filter === "needs-you" && !needsYou(agent)) return false;
    if (filter === "failed" && !failedToday(agent)) return false;
    if (needle) {
      const words = `${agent.key} ${agentNameText(agent.key, channels)} ${agent.id} ${agent.model} ${agent.effectiveModel ?? ""} ${agent.definition ?? ""}`;
      return words.toLowerCase().includes(needle);
    }
    return true;
  });
  // Under All, with no search, a channel's quiet conversations (each an agent of its own) fold into one row per
  // channel at the end; a conversation that needs you or is running keeps its place. The row searches for them.
  const groups = new Map<string, { channel: Channel; agents: AgentSummary[] }>();
  const rows = filter !== "all" || needle || !channels ? shown : shown.filter(agent => {
    const found = channelConversation(agent.key, channels);
    if (!found || needsYou(agent) || agentStatus(agent).label === STATUS.running.label) return true;
    const group = groups.get(found.channel.id) ?? { channel: found.channel, agents: [] };
    group.agents.push(agent);
    groups.set(found.channel.id, group);
    return false;
  });
  // A page of rows at a time; a new search or filter starts from the top.
  const [limit, setLimit] = useState(PAGE);
  useEffect(() => setLimit(PAGE), [filter, needle]);
  const visible = rows.slice(0, limit);
  const previews = useAgentPreviews(visible);
  const empty = all?.length === 0;
  // How many the account has: the listed ones when every agent is loaded, else the server's count.
  const total = index.complete || index.total === undefined ? all?.length ?? 0 : index.total;

  return (
    <>
      <PageHeader
        title="Agents"
        info="Your code finds an agent by its name, and each run picks up where the last one left off. It sleeps when idle and wakes when you send it a run."
        docs="concepts"
        docsLabel="Agents docs"
        description={`${AGENT_IS} ${AGENT_PATTERNS}`}
        actions={!empty && <Button onClick={() => setCreating(true)}><Plus data-icon="inline-start" />New agent</Button>}
      />
      <ErrorAlert error={index.error} />
      {!all ? (
        index.error ? null : <ListSkeleton />
      ) : empty ? (
        <EmptyState
          icon={<Bot />}
          title="No agents yet"
          action={<Button onClick={() => setCreating(true)}><Plus data-icon="inline-start" />New agent</Button>}
          docs="concepts"
          docsLabel="Agents docs"
        >
          {AGENT_IS} {AGENT_PATTERNS}
          {!setupClosed && (
            <span className="mt-2 block">
              New here? <Link to="start" className="text-foreground font-medium underline underline-offset-4">Run your first agent</Link> in Get started.
            </span>
          )}
        </EmptyState>
      ) : (
        <>
          {statusKnown && waiting + failing > 0 && filter === "all" && (
            <NeedsYouStrip waiting={waiting} failing={failing} loaded={index.complete ? undefined : all.length} onShow={() => setFilter("needs-you")} />
          )}
          <div className="mb-4 flex flex-col gap-3 sm:flex-row sm:items-center">
            <div className="relative sm:w-64">
              <Search aria-hidden="true" className="text-muted-foreground pointer-events-none absolute top-1/2 left-2.5 size-3.5 -translate-y-1/2" />
              <Input
                type="search"
                aria-label="Search agents"
                placeholder="Search agents"
                className="pl-8"
                value={query}
                onChange={event => setQuery(event.target.value)}
              />
            </div>
            <div className="flex items-center justify-between gap-3 sm:contents">
              {/* Phones: the filters share the row's full width, and the count gives way to them. */}
              <ToggleGroup value={[filter]} onValueChange={value => setFilter(value[0] as Filter)} aria-label="Show" className="max-sm:w-full">
                <ToggleGroupItem value="all" className="max-sm:flex-1 max-sm:px-2">All</ToggleGroupItem>
                <ToggleGroupItem value="running" className="max-sm:flex-1 max-sm:px-2">
                  Running
                  <span className="text-muted-foreground font-mono text-xs tabular-nums">{running}</span>
                </ToggleGroupItem>
                {/* Each only while it has something to show (or is chosen): an empty filter is noise. */}
                {statusKnown && (waiting + failing > 0 || filter === "needs-you") && (
                  <ToggleGroupItem value="needs-you" className="max-sm:flex-1 max-sm:px-2">
                    Needs you
                    <span className="text-muted-foreground font-mono text-xs tabular-nums">{waiting + failing}</span>
                  </ToggleGroupItem>
                )}
                {statusKnown && (failedRecently > 0 || filter === "failed") && (
                  <ToggleGroupItem value="failed" className="max-sm:flex-1 max-sm:px-2">
                    Failed · 24h
                    <span className="text-muted-foreground font-mono text-xs tabular-nums">{failedRecently}</span>
                  </ToggleGroupItem>
                )}
              </ToggleGroup>
              <p aria-live="polite" className="text-muted-foreground text-[13px]/5 tabular-nums max-sm:hidden sm:ml-auto">
                {index.walking
                  ? `Loading ${count.format(all.length)} of ${countLabel(total)}…`
                  : needle && remote.loading
                    ? "Searching…"
                    : filter === "all" && !needle
                      ? all.length === total ? countLabel(total) : `${count.format(all.length)} of ${countLabel(total)}`
                      : `${count.format(shown.length)} of ${countLabel(total)}`}
              </p>
            </div>
          </div>
          {/* Past what's loaded, the server finds names by how they start, 200 at a time. */}
          {needle && remote.agents && remote.total !== undefined && remote.total > remote.agents.length ? (
            <p className="text-muted-foreground -mt-1 mb-4 text-[13px]/5">
              {count.format(remote.total)} agents' names start with “{query.trim()}”. Type more of the name to find one past
              the first {count.format(remote.agents.length)}.
            </p>
          ) : filter === "failed" && index.failures24h && index.failures24h.agents > failedRecently ? (
            <p className="text-muted-foreground -mt-1 mb-4 text-[13px]/5">
              {countLabel(index.failures24h.agents)} had a failed run in the last 24 hours, and {count.format(failedRecently)} {failedRecently === 1 ? "is" : "are"} listed.
              The others have run fine since, and only your 200 most recently active agents say how many of their runs failed.
            </p>
          ) : partial && (
            <p className="text-muted-foreground -mt-1 mb-4 text-[13px]/5">
              Your {count.format(all.length)} most recently active agents are loaded, of {count.format(total)}. Search finds any
              agent by the start of its name.
            </p>
          )}
          {shown.length === 0 ? (
            <EmptyState
              icon={<Search />}
              title={needle ? "No agents match" : EMPTY[filter].title}
              action={
                <Button variant="outline" onClick={() => { setQuery(""); setFilter("all"); }}>
                  Show all agents
                </Button>
              }
            >
              {needle
                ? partial ? "Try the start of its name or ID: past the agents loaded here, search goes by those." : "Try another name, model or definition."
                : EMPTY[filter].text}
            </EmptyState>
          ) : (
            <TableFrame>
              <Table className="max-sm:block">
                <TableHeader className="max-sm:hidden">
                  <TableRow className="hover:bg-transparent">
                    <TableHead>Agent</TableHead>
                    {/* Fixed widths, so columns stay put when a filter changes the rows. */}
                    <TableHead className="w-44">Status</TableHead>
                    <TableHead className="hidden w-64 lg:table-cell">Model</TableHead>
                    <TableHead className="hidden w-44 xl:table-cell">Definition</TableHead>
                    <TableHead numeric className="hidden sm:table-cell">Last run</TableHead>
                    <TableHead className="w-12"><span className="sr-only">Actions</span></TableHead>
                  </TableRow>
                </TableHeader>
                <TableBody className="max-sm:block">
                  {visible.map(agent => (
                    <AgentRow
                      key={agent.id}
                      agent={agent}
                      channels={channels}
                      failures={filter === "failed"}
                      preview={previews[agent.id]}
                      onDuplicate={() => setDuplicating(agent)}
                      onDelete={() => setDeleting(agent)}
                    />
                  ))}
                  {visible.length === rows.length && [...groups.values()].map(group => (
                    <ChannelRow key={group.channel.id} channel={group.channel} agents={group.agents} onShow={() => setQuery(group.channel.name)} />
                  ))}
                </TableBody>
              </Table>
            </TableFrame>
          )}
          {rows.length > visible.length && (
            <div className="mt-3 flex items-center gap-3">
              <Button variant="outline" onClick={() => setLimit(current => current + PAGE)}>
                Show {Math.min(PAGE, rows.length - visible.length)} more
              </Button>
            </div>
          )}
        </>
      )}
      <NewAgentSheet open={creating} onOpenChange={setCreating} agents={all} />
      {duplicating && (
        <DuplicateAgentDialog agent={duplicating} open onOpenChange={open => { if (!open) setDuplicating(undefined); }} />
      )}
      {deleting && (
        <DeleteAgentDialog
          agent={deleting}
          open
          onOpenChange={open => { if (!open) setDeleting(undefined); }}
          onDeleted={() => void index.reload()}
        />
      )}
    </>
  );
}

const countLabel = (n: number) => (n === 1 ? "1 agent" : `${count.format(n)} agents`);

const EMPTY: Record<Filter, { title: string; text: string }> = {
  all: { title: "No agents match", text: "Try another name, model or definition." },
  running: { title: "Nothing is running", text: "Agents show here while they work on a run." },
  "needs-you": { title: "Nothing needs you", text: "Agents show here when they wait for an answer or their latest run fails." },
  failed: { title: "No failed runs in the last 24 hours", text: "Agents show here for a day after a run of theirs fails." },
};

/**
 * One quiet line above the full list while an agent waits for an answer or its latest run failed, in the badges'
 * order. "Show them" opens Needs you; the badges say the rest.
 */
function NeedsYouStrip({ waiting, failing, loaded, onShow }: {
  waiting: number;
  failing: number;
  /** Set when the list holds only the most recent agents: how many. */
  loaded?: number;
  onShow: () => void;
}) {
  const total = waiting + failing;
  const parts = total === 1
    ? [waiting ? "it's waiting for an answer" : "its latest run failed"]
    : [waiting ? `${waiting} waiting for an answer` : "", failing ? `${failing} whose latest run failed` : ""].filter(Boolean);
  return (
    <div role="status" className="bg-card mb-4 flex flex-wrap items-center gap-x-3 gap-y-1 border px-3 py-2 text-[13px]/5">
      <span className="flex min-w-0 items-center gap-2">
        <span aria-hidden="true" className="bg-foreground size-1.5 shrink-0" />
        <span>
          {total === 1 ? "1 agent needs you" : `${total} agents need you`}: {parts.join(", ")}.
          {loaded !== undefined && ` That's among your ${count.format(loaded)} most recently active.`}
        </span>
      </span>
      <button
        type="button"
        className="text-foreground focus-visible:ring-ring focus-visible:ring-offset-background cursor-pointer font-medium underline underline-offset-4 outline-none focus-visible:ring-2 focus-visible:ring-offset-2"
        onClick={onShow}
      >
        Show {total === 1 ? "it" : "them"}
      </button>
    </div>
  );
}

/**
 * What a state means, in muted words: a failure's class and time ("Model error · 2h ago"), how long it has waited
 * ("Waiting · 4h ago"), and under Failed · 24h, why the agent is there when its latest run went fine ("2 failed runs in
 * 24h"). Nothing for a state that says it all.
 */
function statusDetail(agent: AgentSummary, failures: boolean) {
  const latest = agent.latestRun;
  const label = agentStatus(agent).label;
  if (latest && label === STATUS.failed.label) return <>{errorLabel(latest.error?.code)} · <RelativeTime value={latest.at} /></>;
  // Under Failed · 24h the failures are why the row is there, whatever the agent does now.
  const count = agent.failedRuns24h ?? 0;
  if (failures && count > 0) return count === 1 ? "1 failed run in 24h" : `${count} failed runs in 24h`;
  if (latest && label === STATUS.needsInput.label) return <>Waiting · <RelativeTime value={latest.at} /></>;
  return undefined;
}

/**
 * One agent: its name and last reply, its status, the model, the definition it started from, and when it was last
 * active. The whole row opens the agent. Below 640px the row stacks: name and badge, the reply, then the model and time
 * on one muted line.
 */
function AgentRow({ agent, channels, failures, preview, onDuplicate, onDelete }: {
  agent: AgentSummary;
  /** To name an agent a channel made by its channel and conversation. */
  channels?: readonly Channel[];
  /** Under Failed · 24h: say why the agent is there. */
  failures: boolean;
  preview?: string;
  onDuplicate: () => void;
  onDelete: () => void;
}) {
  const to = `agents/${agent.id}`;
  const status = agentStatus(agent);
  const detail = statusDetail(agent, failures);
  const latest = agent.latestRun;
  return (
    <TableRow
      lines={2}
      className="cursor-pointer max-sm:grid max-sm:h-auto max-sm:grid-cols-[minmax(0,1fr)_auto] max-sm:items-start max-sm:gap-x-2 max-sm:px-3 max-sm:py-3"
      onClick={event => {
        if (event.defaultPrevented || (event.target as HTMLElement).closest("a, button")) return;
        navigate(to);
      }}
    >
      <TableCell className="w-full max-w-0 max-sm:block max-sm:max-w-none max-sm:p-0">
        <div className="flex min-w-0 items-center gap-2">
          <TableName to={to}><AgentName agentKey={agent.key} channels={channels} /></TableName>
          {/* Phones have no Status column: the state sits by the name, a badge or muted words, never blank. */}
          <Status status={status} className="text-xs sm:hidden" />
        </div>
        <TableMeta>
          {preview === undefined ? <span className="opacity-60">Loading…</span> : preview || "No messages yet"}
        </TableMeta>
        <p className="text-muted-foreground mt-0.5 flex min-w-0 items-center gap-1.5 text-xs/4 lg:hidden">
          <span className="truncate font-mono"><AgentModel agent={agent} /></span>
          {agent.definition && <span className="hidden shrink-0 font-mono sm:inline">· {agent.definition}</span>}
          {(detail || latest) && <span className="shrink-0 sm:hidden">· {detail ?? <RelativeTime value={latest!.at} />}</span>}
        </p>
      </TableCell>
      <TableCell className="max-sm:hidden">
        <Status status={status} />
        {detail && <span className="text-muted-foreground mt-0.5 block text-xs/4 whitespace-nowrap">{detail}</span>}
      </TableCell>
      <TableCell className="text-muted-foreground hidden font-mono text-xs lg:table-cell"><AgentModel agent={agent} /></TableCell>
      <TableCell className="hidden xl:table-cell">
        {agent.definition
          ? <RefLink to={`definitions?edit=${encodeURIComponent(agent.definition)}`}>{agent.definition}</RefLink>
          : <EmptyCell />}
      </TableCell>
      <TableCell numeric className="text-muted-foreground hidden sm:table-cell">
        {/* When its latest run got to where it is; one that hasn't reported a run yet shows none. */}
        {latest ? <RelativeTime value={latest.at} /> : <EmptyCell label="No run reported yet" />}
      </TableCell>
      <TableCell className="w-12 text-right max-sm:-my-1 max-sm:block max-sm:p-0">
        <RowMenu
          label={`Actions for ${agentNameText(agent.key, channels)}`}
          items={[
            { label: "Open", icon: <ArrowRight />, onSelect: () => navigate(to) },
            { label: "Duplicate", icon: <Copy />, onSelect: onDuplicate },
            { label: "Delete agent", icon: <Trash2 />, destructive: true, onSelect: onDelete },
          ]}
        />
      </TableCell>
    </TableRow>
  );
}

const CHANNEL_KIND: Record<string, string> = { telegram: "Telegram", slack: "Slack", email: "Email", http: "HTTP" };

/**
 * One channel's quiet conversations, folded into a row at the end of All: the channel's name, how many, when one last
 * ran. Opening it searches for the channel, which lists each conversation.
 */
function ChannelRow({ channel, agents, onShow }: { channel: Channel; agents: AgentSummary[]; onShow: () => void }) {
  const last = agents.reduce<number | undefined>((latest, agent) => {
    const at = agent.latestRun?.at;
    return at !== undefined && (latest === undefined || at > latest) ? at : latest;
  }, undefined);
  const kind = CHANNEL_KIND[channel.adapter ?? channel.kind] ?? "A";
  const conversations = agents.length === 1 ? "1 conversation" : `${count.format(agents.length)} conversations`;
  const models = [...new Set(agents.map(agent => agent.effectiveModel ?? agent.model))];
  return (
    <TableRow
      lines={2}
      className="cursor-pointer max-sm:grid max-sm:h-auto max-sm:grid-cols-[minmax(0,1fr)_auto] max-sm:items-start max-sm:gap-x-2 max-sm:px-3 max-sm:py-3"
      onClick={event => {
        if ((event.target as HTMLElement).closest("a, button")) return;
        onShow();
      }}
    >
      <TableCell className="w-full max-w-0 max-sm:block max-sm:max-w-none max-sm:p-0">
        <button
          type="button"
          onClick={onShow}
          aria-label={`Show ${channel.name}'s ${conversations}`}
          className="focus-visible:ring-ring focus-visible:ring-offset-background block w-fit max-w-full min-w-0 cursor-pointer truncate text-left text-sm/5 font-medium outline-none hover:underline underline-offset-4 focus-visible:ring-2 focus-visible:ring-offset-2"
        >
          {channel.name}
          <span className="text-muted-foreground font-normal"> · {conversations}</span>
        </button>
        <TableMeta>{kind} channel: each conversation is an agent of its own.</TableMeta>
      </TableCell>
      {/* The same cells as an agent's row, so the columns line up at every width. */}
      <TableCell className="max-sm:hidden">
        <Status status={agents.some(agent => agent.latestRun) ? STATUS.idle : STATUS.notRunning} />
      </TableCell>
      <TableCell className="text-muted-foreground hidden font-mono text-xs lg:table-cell">
        {models.length === 1 ? <AgentModel agent={agents[0]} /> : <EmptyCell label="Several models" />}
      </TableCell>
      <TableCell className="hidden xl:table-cell">
        {channel.definition
          ? <RefLink to={`definitions?edit=${encodeURIComponent(channel.definition)}`}>{channel.definition}</RefLink>
          : <EmptyCell />}
      </TableCell>
      <TableCell numeric className="text-muted-foreground hidden sm:table-cell">
        {last ? <RelativeTime value={last} /> : <EmptyCell label="No run reported yet" />}
      </TableCell>
      <TableCell className="text-muted-foreground w-12 text-right max-sm:block max-sm:p-0">
        <ChevronRight className="ml-auto size-4" aria-hidden="true" />
      </TableCell>
    </TableRow>
  );
}

function ListSkeleton() {
  return (
    <TableFrame aria-busy="true" aria-label="Loading agents">
      {Array.from({ length: 5 }, (_, at) => (
        <div key={at} className="flex items-center gap-4 border-b px-3 py-3.5 last:border-0">
          <div className="grid flex-1 gap-2">
            <Skeleton className="h-3.5 w-40" />
            <Skeleton className="h-3 w-3/4 max-w-md" />
          </div>
          <Skeleton className="hidden h-3 w-40 lg:block" />
          <Skeleton className="hidden h-3 w-16 sm:block" />
        </div>
      ))}
    </TableFrame>
  );
}
