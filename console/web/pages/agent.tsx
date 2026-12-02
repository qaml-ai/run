import { useEffect, useState } from "react";
import { Check, CircleStop, Copy, Eraser, Minimize2, Trash2 } from "lucide-react";
import { ConfirmDialog, DeleteAgentDialog, DuplicateAgentDialog } from "@/components/agent-dialogs";
import { StatusPanel } from "@/components/brand";
import { ErrorAlert } from "@/components/common";
import { AgentModel } from "@/components/agent-model";
import { DetailHeader, LinkTabs } from "@/components/page-header";
import { RowMenu } from "@/components/row-menu";
import { Status } from "@/components/status";
import { Breadcrumb, BreadcrumbItem, BreadcrumbLink, BreadcrumbList, BreadcrumbPage, BreadcrumbSeparator } from "@/components/ui/breadcrumb";
import { Button, buttonVariants } from "@/components/ui/button";
import { Skeleton } from "@/components/ui/skeleton";
import { RefLink } from "@/components/ui/table";
import { api, useApi, type AgentDetail } from "@/lib/api";
import { followsDefault, useAccountDefault } from "@/lib/default-model";
import { routeFor } from "@/lib/nav";
import { Link, navigate, useNavigationGuard, usePath } from "@/lib/router";
import { formatDuration, formatUsd } from "@/lib/format";
import { STATUS, type StatusDisplay } from "@/lib/status";
import { cn } from "@/lib/utils";
import { ConsoleAgentChat } from "./agent-chat";
import { AgentSchedules } from "./agent-schedules";
import { AgentFiles } from "./agent/files";
import { AgentRuns } from "./agent/runs";
import { AgentSettings, draftIsDirty, type SettingsDraft } from "./agent/settings";

const TABS = [
  { tab: undefined, label: "Chat" },
  { tab: "runs", label: "Runs" },
  { tab: "files", label: "Files" },
  { tab: "schedules", label: "Schedules" },
  { tab: "settings", label: "Settings" },
] as const;

type Dialog = "duplicate" | "summarize" | "clear" | "delete" | "stop";

/**
 * One agent, as a page with URL tabs: Chat (no tab), Runs, Files, Schedules and Settings. The header names it, says
 * whether it's running, and holds the lifecycle actions: Stop run while it runs, the rest in the `…` menu.
 */
export function AgentPage({ id }: { id: string }) {
  const current = routeFor(usePath()).tab;
  const [running, setRunning] = useState(false);
  // One agent, polled while you look at it: often while it runs, so the badge and Stop run go when it finishes.
  const agent = useApi<AgentDetail>(`/v2/agents/${encodeURIComponent(id)}`, running ? 5_000 : 20_000);
  const data = agent.data;
  const accountDefault = useAccountDefault();
  useEffect(() => setRunning(data?.status === "running"), [data?.status]);

  const [dialog, setDialog] = useState<Dialog>();
  const [notice, setNotice] = useState<string>();
  // Bumped after the history changes (summarized, cleared) so the chat loads it again.
  const [chatEpoch, setChatEpoch] = useState(0);
  // Unsaved Settings edits live here, so a look at another tab doesn't lose them.
  const [draft, setDraft] = useState<SettingsDraft>({});
  // Set once the agent is deleted: its edits go with it, so leaving asks nothing.
  const [deleted, setDeleted] = useState(false);
  const unsaved = !!data && !deleted && draftIsDirty(data, draft);

  // Leaving with unsaved Settings edits asks first; this agent's own tabs keep the draft, so moving between them doesn't.
  const own = (to: string) => [id, data?.id].some(key => key && (to === `agents/${key}` || to.startsWith(`agents/${key}/`)));
  useNavigationGuard(unsaved, {
    title: "Discard unsaved changes?",
    description: "Your edits to this agent's settings haven't been saved.",
    allows: own,
  });
  useEffect(() => {
    if (deleted) navigate("agents");
  }, [deleted]);

  useEffect(() => {
    if (!notice) return;
    const timer = setTimeout(() => setNotice(undefined), 6_000);
    return () => clearTimeout(timer);
  }, [notice]);

  if (agent.error?.status === 404) {
    return (
      <StatusPanel
        code="404"
        label="Agent not found"
        detail="This agent doesn't exist, or it belongs to another account."
        action={<Link to="agents" className={cn(buttonVariants())}>Back to agents</Link>}
      />
    );
  }
  if (!data) {
    return (
      <>
        <ErrorAlert error={agent.error} />
        {!agent.error && <HeaderSkeleton />}
      </>
    );
  }

  const isRunning = data.status === "running";
  const base = `/v2/agents/${encodeURIComponent(data.id)}`;

  // The run Stop would end: the agent's latest run while one is active.
  const active = isRunning && data.lastRun && (data.lastRun.status === "running" || data.lastRun.id === data.activeRunId) ? data.lastRun : undefined;

  return (
    <>
      <DetailHeader
        breadcrumb={
          <Breadcrumb>
            <BreadcrumbList>
              <BreadcrumbItem><BreadcrumbLink render={<Link to="agents" />}>Agents</BreadcrumbLink></BreadcrumbItem>
              <BreadcrumbSeparator />
              <BreadcrumbItem><BreadcrumbPage>{data.key}</BreadcrumbPage></BreadcrumbItem>
            </BreadcrumbList>
          </Breadcrumb>
        }
        title={data.key}
        info="Your code reaches this agent by its name. Its history and files stay between runs."
        infoLabel="About this agent"
        docs="concepts"
        docsLabel="Agents docs"
        status={<Status status={headerStatus(data)} />}
        actions={
          <>
            {isRunning && (
              // On phones it's an icon, so the status stays on the name's line.
              <Button variant="outline" aria-label="Stop run" className="sm:pl-2.5 max-sm:size-8 max-sm:p-0" onClick={() => setDialog("stop")}>
                <CircleStop />
                <span className="max-sm:hidden">Stop run</span>
              </Button>
            )}
            <RowMenu
              size="icon"
              label={`More actions for ${data.key}`}
              items={[
                { label: "Duplicate", description: "Copy this agent with its history and files.", icon: <Copy />, onSelect: () => setDialog("duplicate") },
                { label: "Summarize history", description: "Replaces old messages with a summary to save tokens.", icon: <Minimize2 />, onSelect: () => setDialog("summarize") },
                { label: "Clear conversation", description: "Deletes every message. Files, settings and schedules stay.", icon: <Eraser />, onSelect: () => setDialog("clear") },
                { label: "Delete agent", description: "Deletes it with its history. Its repository stays.", icon: <Trash2 />, destructive: true, onSelect: () => setDialog("delete") },
              ]}
            />
          </>
        }
        meta={[
          // One that follows the account default shows the model it runs on, and says so.
          <RefLink key="model" to={`agents/${data.id}/settings`}>
            <AgentModel agent={{ model: data.model, effectiveModel: followsDefault(data.model) ? accountDefault : undefined }} />
          </RefLink>,
          data.definition && (
            <span key="definition" className="flex min-w-0 items-baseline gap-1">
              from
              <RefLink to={`definitions?edit=${encodeURIComponent(data.definition)}`}>{data.definition}</RefLink>
            </span>
          ),
        ]}
        tabs={
          <LinkTabs
            label="Agent"
            items={TABS.map(({ tab, label }) => ({
              to: `agents/${id}${tab ? `/${tab}` : ""}`,
              label,
              active: (tab ?? undefined) === current,
              marker: tab === "settings" && unsaved ? (
                <>
                  <span aria-hidden="true" className="bg-foreground ml-1.5 inline-block size-1.5" />
                  <span className="sr-only"> (unsaved changes)</span>
                </>
              ) : undefined,
            }))}
          />
        }
      />
      {notice && (
        <p role="status" className="bg-card mb-4 flex items-center gap-2 border px-3.5 py-2.5 text-[13px]/5">
          <Check className="text-muted-foreground size-4 shrink-0" aria-hidden="true" />
          {notice}
        </p>
      )}

      {current === "runs" ? (
        <AgentRuns agent={data} />
      ) : current === "files" ? (
        <AgentFiles agent={data} onRepoReady={() => void agent.reload()} />
      ) : current === "schedules" ? (
        <AgentSchedules agentId={data.id} />
      ) : current === "settings" ? (
        <AgentSettings
          agent={data}
          draft={draft}
          onDraftChange={setDraft}
          onSaved={() => agent.reload()}
          onClear={() => setDialog("clear")}
          onDelete={() => setDialog("delete")}
        />
      ) : (
        <ConsoleAgentChat
          key={`${data.id}:${chatEpoch}`}
          agentId={data.id}
          agentName={data.key}
          repoId={data.repoId}
          branch={data.branch}
          instructions={data.instructions}
          onAgentChanged={agent.reload}
        />
      )}

      <ConfirmDialog
        open={dialog === "stop"}
        onOpenChange={open => setDialog(open ? "stop" : undefined)}
        title={`Stop ${data.key}'s run?`}
        description={
          active
            ? `It started ${formatDuration(Date.now() - active.startedAt)} ago and has spent ${formatUsd(active.usage?.costUsd ?? 0)} so far. It stops where it is, and messages waiting behind it are dropped. The conversation so far stays.`
            : "It stops where it is, and messages waiting behind it are dropped. The conversation so far stays."
        }
        confirm="Stop run"
        onConfirm={async () => {
          await api(`${base}/abort`, { method: "POST", body: {} });
          setNotice("Run stopped.");
          await agent.reload();
        }}
      />
      <DuplicateAgentDialog agent={data} open={dialog === "duplicate"} onOpenChange={open => setDialog(open ? "duplicate" : undefined)} />
      <ConfirmDialog
        open={dialog === "summarize"}
        onOpenChange={open => setDialog(open ? "summarize" : undefined)}
        title={`Summarize ${data.key}'s history?`}
        description="Older messages are replaced with one summary, so each run sends fewer tokens. Files and settings don't change."
        confirm="Summarize history"
        onConfirm={async () => {
          const result = await api<{ compactedCount: number }>(`${base}/compact`, { method: "POST", body: {} });
          setNotice(result.compactedCount
            ? `Summarized ${result.compactedCount} message${result.compactedCount === 1 ? "" : "s"}.`
            : "There was nothing old enough to summarize.");
          setChatEpoch(n => n + 1);
          await agent.reload();
        }}
      />
      <ConfirmDialog
        open={dialog === "clear"}
        onOpenChange={open => setDialog(open ? "clear" : undefined)}
        title={`Clear ${data.key}'s conversation?`}
        description="Every message goes, and the next run starts fresh. Files, settings and schedules stay. This can't be undone."
        confirm="Clear conversation"
        destructive
        onConfirm={async () => {
          await api(`${base}/reset-context`, { method: "POST", body: { keepLast: 0 } });
          setNotice("Conversation cleared.");
          setChatEpoch(n => n + 1);
          await agent.reload();
        }}
      />
      <DeleteAgentDialog
        agent={data}
        open={dialog === "delete"}
        onOpenChange={open => setDialog(open ? "delete" : undefined)}
        onDeleted={() => setDeleted(true)}
      />
    </>
  );
}

/**
 * Beside the name: Needs input while the latest run waits on an answer, Running while one is active, Failed when the
 * latest run failed (the chat says how, with a link to the run), otherwise a muted "Idle".
 */
function headerStatus(agent: AgentDetail): StatusDisplay {
  const last = agent.lastRun;
  // A run waiting on an answer counts as active, so check it before Running.
  if (last?.status === "input_required") return STATUS.needsInput;
  if (agent.status === "running") return STATUS.running;
  if (last?.status === "failed") return STATUS.failed;
  return STATUS.idle;
}

/** The header's shape while the agent loads: breadcrumb, title, meta line, tabs, then the tab's body. */
function HeaderSkeleton() {
  return (
    <div aria-busy="true" aria-label="Loading agent">
      <div className="pb-6">
        <div className="mb-2 flex h-5 items-center"><Skeleton className="h-3.5 w-32" /></div>
        <div className="flex h-8 items-center"><Skeleton className="h-6 w-56" /></div>
        <div className="mt-1 flex h-5 items-center"><Skeleton className="h-3.5 w-48" /></div>
      </div>
      <div className="mb-6 flex gap-6 border-b pt-1 pb-3">
        {TABS.map(({ label }) => <Skeleton key={label} className="h-4 w-14" />)}
      </div>
      <Skeleton className="h-64 w-full" />
    </div>
  );
}
