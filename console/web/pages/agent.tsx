import { Suspense, useEffect, useRef, useState } from "react";
import { Check, CircleStop, Code, Copy, Eraser, Minimize2, Trash2 } from "lucide-react";
import { ChannelAgentInfo, ChannelOrigin, DefinitionChannels, TestConversationNote } from "@/components/agent-channels";
import { CallFromCodeDialog } from "@/components/agent-code";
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
import { refreshAgentIndex, reloadAgentIndex } from "@/lib/agent-index";
import { AGENT_IS, channelAgentName, channelConversation, isChannelTestAgent } from "@/lib/agents";
import { api, useApi, type AgentDetail, type Billing, type Channel } from "@/lib/api";
import { useBillingContext } from "@/lib/billing-context";
import { followsDefault, useAccountDefault } from "@/lib/default-model";
import { routeFor, usePageName } from "@/lib/nav";
import { Link, navigate, useNavigationGuard, usePath } from "@/lib/router";
import { formatDuration, formatUsd } from "@/lib/format";
import { agentStatus } from "@/lib/status";
import { cn, lazyNamed } from "@/lib/utils";
import { ConsoleAgentChat } from "./agent-chat";
import { draftIsDirty, type SettingsDraft } from "./agent/settings-save";

const AgentSchedules = lazyNamed(() => import("./agent-schedules"), "AgentSchedules");
const AgentFiles = lazyNamed(() => import("./agent/files"), "AgentFiles");
const AgentRuns = lazyNamed(() => import("./agent/runs"), "AgentRuns");
const SuggestedEvals = lazyNamed(() => import("./evals"), "SuggestedEvals");
const AgentSettings = lazyNamed(() => import("./agent/settings"), "AgentSettings");

const TABS = [
  { tab: undefined, label: "Chat" },
  { tab: "runs", label: "Runs" },
  { tab: "evals", label: "Evals" },
  { tab: "files", label: "Files" },
  { tab: "schedules", label: "Schedules" },
  { tab: "settings", label: "Settings" },
] as const;

type Dialog = "code" | "duplicate" | "summarize" | "clear" | "delete" | "stop";

/**
 * One agent, as a page with URL tabs: Chat (no tab), Runs, Evals, Files, Schedules and Settings. The header names it, says
 * whether it's running, and holds the actions: Stop run while it runs, the rest in the `…` menu, Call from code first.
 * An agent a channel made is named by its channel and conversation; a channel's test agent says so, with the way back.
 */
export function AgentPage({ id, billing, canAddCredit }: { id: string; billing?: Billing; canAddCredit?: boolean }) {
  const context = useBillingContext();
  const effectiveBilling = billing ?? context.billing;
  const allowAddCredit = canAddCredit ?? context.canAddCredit;
  const current = routeFor(usePath()).tab;
  const [running, setRunning] = useState(false);
  // One agent, polled while you look at it: often while it runs, so the badge and Stop run go when it finishes.
  const agent = useApi<AgentDetail>(`/v2/agents/${encodeURIComponent(id)}`, running ? 5_000 : 20_000);
  const data = agent.data;
  usePageName(data?.key);
  const accountDefault = useAccountDefault();
  useEffect(() => setRunning(data?.status === "running"), [data?.status]);
  // Moving to another tab reads the agent again, so the header is current where you land (Run again opens Chat).
  const { reload: reloadAgent } = agent;
  const shownTab = useRef(current);
  useEffect(() => {
    if (shownTab.current === current) return;
    shownTab.current = current;
    void reloadAgent();
  }, [current, reloadAgent]);
  // When this agent's state changes (a run starts or ends, an answer goes in), the shared agent list reads again, so
  // the sidebar's count follows without waiting for its next poll.
  const state = data ? `${data.status}:${data.lastRun?.id ?? ""}:${data.lastRun?.status ?? ""}` : undefined;
  const seenState = useRef(state);
  useEffect(() => {
    if (!state || seenState.current === state) return;
    const first = seenState.current === undefined;
    seenState.current = state;
    if (!first) void refreshAgentIndex();
  }, [state]);
  // Channels, read once: to name an agent a channel made (`ch_…`), and to show the ones that use this agent's definition.
  const madeByChannel = !!data?.key.startsWith("ch_");
  const channelsRes = useApi<{ channels?: Channel[] }>(madeByChannel || data?.definition ? "/v2/channels" : undefined);
  const channels = channelsRes.data?.channels;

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
    if (!deleted) return;
    // The lists (and the sidebar's count) drop it now, not at their next read.
    void reloadAgentIndex();
    navigate("agents");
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
  // A channel's agent waits for its channel's name rather than flash its key.
  if (!data || (madeByChannel && !channelsRes.data && !channelsRes.error)) {
    return (
      <>
        <ErrorAlert error={agent.error} />
        {!agent.error && <HeaderSkeleton />}
      </>
    );
  }

  const isRunning = data.status === "running";
  const base = `/v2/agents/${encodeURIComponent(data.id)}`;
  // A channel's agent goes by its channel and conversation ("support-bot · Test conversation"); with its channel not
  // found (deleted since), by its key.
  const fromChannel = channelConversation(data.key, channels);
  const named = channelAgentName(data.key, channels);
  const name = named ? `${named.channel} · ${named.conversation}` : data.key;
  const testAgent = isChannelTestAgent(data.key);

  // The run Stop would end: the agent's latest run while one is active.
  const active = isRunning && data.lastRun && (data.lastRun.status === "running" || data.lastRun.id === data.activeRunId) ? data.lastRun : undefined;

  return (
    <>
      <DetailHeader
        breadcrumb={
          <Breadcrumb>
            <BreadcrumbList>
              {/* A test agent isn't listed under Agents: it belongs to its channel. */}
              <BreadcrumbItem>
                {testAgent
                  ? <BreadcrumbLink render={<Link to="integrations/channels" />}>Channels</BreadcrumbLink>
                  : <BreadcrumbLink render={<Link to="agents" />}>Agents</BreadcrumbLink>}
              </BreadcrumbItem>
              <BreadcrumbSeparator />
              <BreadcrumbItem><BreadcrumbPage>{name}</BreadcrumbPage></BreadcrumbItem>
            </BreadcrumbList>
          </Breadcrumb>
        }
        title={named ? (
          <>
            {named.channel}
            {/* The conversation wraps whole, with its "·", and breaks anywhere only when it's longer than a line. */}
            <span className="text-muted-foreground font-normal"> <span className="inline-block max-w-full break-all">· {named.conversation}</span></span>
          </>
        ) : data.key}
        info={fromChannel ? <ChannelAgentInfo found={fromChannel} agentKey={data.key} /> : `${AGENT_IS} Your code reaches it by its name.`}
        infoLabel="About this agent"
        docs={fromChannel ? "channels" : "concepts"}
        docsLabel={fromChannel ? "Channels docs" : "Agents docs"}
        status={<Status status={agentStatus(data)} />}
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
              label={`More actions for ${name}`}
              items={[
                { label: "Call from code", description: "Code that sends it a message and prints the reply.", icon: <Code />, onSelect: () => setDialog("code") },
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
            <span key="definition" className="min-w-0">
              from <RefLink to={`definitions?edit=${encodeURIComponent(data.definition)}`}>{data.definition}</RefLink>
              {/* Channels answer with a definition, never with this agent: say which use the same one. */}
              {!fromChannel && channels?.some(channel => channel.definition === data.definition) && (
                <>
                  {" · "}<DefinitionChannels definition={data.definition} channels={channels} />{" "}
                  {channels.filter(channel => channel.definition === data.definition).length === 1 ? "answers" : "answer"} with it too
                </>
              )}
            </span>
          ),
          fromChannel && !testAgent && <ChannelOrigin key="channel" found={fromChannel} />,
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
      {testAgent && <TestConversationNote channel={fromChannel?.channel} />}
      {notice && (
        <p role="status" className="bg-card mb-4 flex items-center gap-2 border px-3.5 py-2.5 text-[13px]/5">
          <Check className="text-muted-foreground size-4 shrink-0" aria-hidden="true" />
          {notice}
        </p>
      )}

      {current === "runs" ? (
        <Suspense fallback={<Skeleton className="h-64 w-full" />}>
          <AgentRuns agent={data} />
        </Suspense>
      ) : current === "evals" ? (
        <Suspense fallback={<Skeleton className="h-64 w-full" />}>
          <SuggestedEvals key={data.id} agent={data.id} />
        </Suspense>
      ) : current === "files" ? (
        <Suspense fallback={<Skeleton className="h-64 w-full" />}>
          <AgentFiles agent={data} onRepoReady={() => void agent.reload()} />
        </Suspense>
      ) : current === "schedules" ? (
        <Suspense fallback={<Skeleton className="h-64 w-full" />}>
          <AgentSchedules agentId={data.id} />
        </Suspense>
      ) : current === "settings" ? (
        <Suspense fallback={<Skeleton className="h-64 w-full" />}>
          <AgentSettings
            agent={data}
            billing={effectiveBilling}
            canAddCredit={allowAddCredit}
            draft={draft}
            onDraftChange={setDraft}
            onSaved={() => agent.reload()}
            onClear={() => setDialog("clear")}
            onDelete={() => setDialog("delete")}
          />
        </Suspense>
      ) : (
        <ConsoleAgentChat
          key={`${data.id}:${chatEpoch}`}
          agentId={data.id}
          agentModel={data.model}
          effectiveModel={followsDefault(data.model) ? accountDefault : data.model}
          keyScope={data.keyScope}
          billing={effectiveBilling}
          canAddCredit={allowAddCredit}
          agentName={named?.channel ?? data.key}
          channelName={named?.channel}
          repoId={data.repoId}
          branch={data.branch}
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
      <CallFromCodeDialog agentKey={data.key} name={name} open={dialog === "code"} onOpenChange={open => setDialog(open ? "code" : undefined)} />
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
