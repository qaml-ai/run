import { useEffect, useMemo, useState } from "react";
import { ArrowRight, Bot, Copy, Plus, Search, Trash2 } from "lucide-react";
import { DeleteAgentDialog, DuplicateAgentDialog } from "@/components/agent-dialogs";
import { NewAgentSheet } from "@/components/agent-new-sheet";
import { EmptyState, ErrorAlert } from "@/components/common";
import { PageHeader } from "@/components/page-header";
import { RelativeTime } from "@/components/relative-time";
import { RowMenu } from "@/components/row-menu";
import { Status, StatusBadge } from "@/components/status";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Skeleton } from "@/components/ui/skeleton";
import {
  EmptyCell, RefLink, Table, TableBody, TableCell, TableFrame, TableHead, TableHeader, TableMeta, TableName, TableRow,
} from "@/components/ui/table";
import { ToggleGroup, ToggleGroupItem } from "@/components/ui/toggle-group";
import { useApi, type AgentSummary } from "@/lib/api";
import { useAgentPreviews } from "@/lib/agent-previews";
import { useSetupClosed } from "@/lib/onboarding";
import { Link, navigate, useSearch } from "@/lib/router";
import { agentStatus } from "@/lib/status";

type Filter = "all" | "running";

export function AgentsPage() {
  const agentsRes = useApi<{ agents: AgentSummary[] }>("/v2/agents", 10_000);
  const [query, setQuery] = useState("");
  const [filter, setFilter] = useState<Filter>("all");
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

  // Running first, then the most recently active.
  const all = useMemo(() => agentsRes.data?.agents && byActivity(agentsRes.data.agents), [agentsRes.data]);
  const running = all?.filter(agent => agent.running).length ?? 0;
  const needle = query.trim().toLowerCase();
  const shown = (all ?? []).filter(agent => {
    if (filter === "running" && !agent.running) return false;
    if (needle) return `${agent.key} ${agent.id} ${agent.model} ${agent.definition ?? ""}`.toLowerCase().includes(needle);
    return true;
  });
  const previews = useAgentPreviews(shown.slice(0, 30));
  const empty = all?.length === 0;

  return (
    <>
      <PageHeader
        title="Agents"
        info="An agent is a conversation that keeps its history, files and settings. It sleeps when idle and wakes when you send it a run."
        docs="concepts"
        docsLabel="Agents docs"
        description="Each agent keeps its own conversation, files and settings between runs."
        actions={!empty && <Button onClick={() => setCreating(true)}><Plus data-icon="inline-start" />New agent</Button>}
      />
      <ErrorAlert error={agentsRes.error} />
      {!all ? (
        agentsRes.error ? null : <ListSkeleton />
      ) : empty ? (
        <EmptyState
          icon={<Bot />}
          title="No agents yet"
          action={<Button onClick={() => setCreating(true)}><Plus data-icon="inline-start" />New agent</Button>}
          docs="concepts"
          docsLabel="Agents docs"
        >
          An agent is a conversation that remembers. Create one here or from your code.
          {!setupClosed && (
            <span className="mt-2 block">
              New here? <Link to="start" className="text-foreground font-medium underline underline-offset-4">Run your first agent</Link> in Get started.
            </span>
          )}
        </EmptyState>
      ) : (
        <>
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
              <ToggleGroup value={[filter]} onValueChange={value => setFilter(value[0] as Filter)} aria-label="Show">
                <ToggleGroupItem value="all">All</ToggleGroupItem>
                <ToggleGroupItem value="running">
                  Running
                  <span className="text-muted-foreground font-mono text-xs tabular-nums">{running}</span>
                </ToggleGroupItem>
              </ToggleGroup>
              <p className="text-muted-foreground text-[13px]/5 tabular-nums sm:ml-auto">
                {shown.length === all.length ? countLabel(all.length) : `${shown.length} of ${countLabel(all.length)}`}
              </p>
            </div>
          </div>
          {shown.length === 0 ? (
            <EmptyState
              icon={<Search />}
              title={filter === "running" && !needle ? "Nothing is running" : "No agents match"}
              action={
                <Button variant="outline" onClick={() => { setQuery(""); setFilter("all"); }}>
                  Show all agents
                </Button>
              }
            >
              {filter === "running" && !needle
                ? "Agents show here while they work on a run."
                : "Try another name, model or definition."}
            </EmptyState>
          ) : (
            <TableFrame>
              <Table className="max-sm:block">
                <TableHeader className="max-sm:hidden">
                  <TableRow className="hover:bg-transparent">
                    <TableHead>Agent</TableHead>
                    <TableHead>Status</TableHead>
                    <TableHead className="hidden lg:table-cell">Model</TableHead>
                    <TableHead className="hidden xl:table-cell">Definition</TableHead>
                    <TableHead numeric className="hidden sm:table-cell">Last active</TableHead>
                    <TableHead className="w-12"><span className="sr-only">Actions</span></TableHead>
                  </TableRow>
                </TableHeader>
                <TableBody className="max-sm:block">
                  {shown.map(agent => (
                    <AgentRow
                      key={agent.id}
                      agent={agent}
                      preview={previews[agent.id]}
                      onDuplicate={() => setDuplicating(agent)}
                      onDelete={() => setDeleting(agent)}
                    />
                  ))}
                </TableBody>
              </Table>
            </TableFrame>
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
          onDeleted={() => void agentsRes.reload()}
        />
      )}
    </>
  );
}

const countLabel = (n: number) => (n === 1 ? "1 agent" : `${n} agents`);

/** Running agents first, then by last activity, newest first. */
const byActivity = (agents: AgentSummary[]) =>
  [...agents].sort((a, b) => Number(!!b.running) - Number(!!a.running) || b.updatedAt - a.updatedAt);

/**
 * One agent: its name and last reply, its status, the model, the definition it started from, and when it was last
 * active. The whole row opens the agent. Below 640px the row stacks: name and badge, the reply, then the model and time
 * on one muted line.
 */
function AgentRow({ agent, preview, onDuplicate, onDelete }: {
  agent: AgentSummary;
  preview?: string;
  onDuplicate: () => void;
  onDelete: () => void;
}) {
  const to = `agents/${agent.id}`;
  const status = agentStatus(agent);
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
          <TableName to={to}>{agent.key}</TableName>
          <StatusBadge status={status} className="sm:hidden" />
        </div>
        <TableMeta>
          {preview === undefined ? <span className="opacity-60">Loading…</span> : preview || "No messages yet"}
        </TableMeta>
        <p className="text-muted-foreground mt-0.5 flex min-w-0 items-center gap-1.5 text-xs/4 lg:hidden">
          <span className="truncate font-mono">{agent.model}</span>
          {agent.definition && <span className="hidden shrink-0 font-mono sm:inline">· {agent.definition}</span>}
          <span className="shrink-0 sm:hidden">· <RelativeTime value={agent.updatedAt} /></span>
        </p>
      </TableCell>
      <TableCell className="max-sm:hidden">
        <Status status={status} />
      </TableCell>
      <TableCell className="text-muted-foreground hidden font-mono text-xs lg:table-cell">{agent.model}</TableCell>
      <TableCell className="hidden xl:table-cell">
        {agent.definition
          ? <RefLink to={`definitions?edit=${encodeURIComponent(agent.definition)}`}>{agent.definition}</RefLink>
          : <EmptyCell />}
      </TableCell>
      <TableCell numeric className="text-muted-foreground hidden sm:table-cell">
        <RelativeTime value={agent.updatedAt} />
      </TableCell>
      <TableCell className="w-12 text-right max-sm:-my-1 max-sm:block max-sm:p-0">
        <RowMenu
          label={`Actions for ${agent.key}`}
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
