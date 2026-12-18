import { Copy, Trash2 } from "lucide-react";
import { Suspense, useMemo, useState } from "react";
import { CopyAsPrompt } from "@/components/obs/copy-as-prompt";
import { InlineLink } from "@/components/obs/inline-link";
import { PreviewBreadcrumb } from "@/components/obs/placeholder";
import { ErrorAlert } from "@/components/common";
import { RowMenu } from "@/components/row-menu";
import { PageHeader } from "@/components/page-header";
import { Skeleton } from "@/components/ui/skeleton";
import { localDay, shortHash, useAgent, useAgentVersions, type AgentVersion } from "@/lib/client/agents";
import { isAnalyticsUnavailable } from "@/lib/client/request";
import type { Agent } from "@/lib/client/types";
import { agentPath } from "@/lib/config-changes";
import { usePageName } from "@/lib/nav";
import { navigate } from "@/lib/router";
import { formatDayLabel } from "@/lib/time-words";
import { lazyNamed } from "@/lib/utils";
import { ActivityCard } from "./activity";
import { DeleteAgentDialog } from "./delete-agent";
import { ExperimentNote } from "./experiment-note";
import { dayInSentence, Section } from "./parts";
import { RecentSessions } from "./sessions";
import { SetupCard } from "./setup-card";
import { Versions, VersionsSkeleton } from "./versions";

// Today's agent form is large; it loads when Edit opens it.
const AgentSheet = lazyNamed(() => import("./agent-sheet"), "AgentSheet");

function dates(agent: Agent, now: number) {
  const day = (at: number) => Number.isFinite(at) ? dayInSentence(formatDayLabel(at, now)) : undefined;
  const created = day(agent.createdAt), edited = day(agent.updatedAt);
  if (!created) return edited ? `Edited ${edited}` : undefined;
  return !edited || created === edited ? `Created ${created}` : `Created ${created} · edited ${edited}`;
}

function prompt(slug: string, versions: AgentVersion[] | undefined, now: number) {
  const [newest, before] = versions ?? [];
  const start = `Use the camelRun MCP server to look at the ${slug} agent.`;
  if (!newest || !before) return `${start} Tell me how it's doing over the last 7 days, what goes wrong most often, and the one thing to change first.`;
  return `${start} Its newest setup (config ${newest.hash}) first ran ${dayInSentence(formatDayLabel(newest.firstAt, now))}, after config ${before.hash}. `
    + "Compare runs on the two setups: failures, reply times and spend. Tell me whether the change helped, and what to change next.";
}

export function AgentDetailPage({ slug }: { slug: string }) {
  usePageName(slug);
  const agent = useAgent(slug);
  const versions = useAgentVersions(slug);
  const [now] = useState(() => Date.now());
  const [editing, setEditing] = useState<"edit" | "copy" | false>(false);
  const [deleting, setDeleting] = useState(false);
  const breadcrumb = <PreviewBreadcrumb to="agents" label="Agents" />;
  const [retries, setRetries] = useState(0);
  const list = versions.data?.versions.filter(v => v.agent === slug);
  // The day each newer setup first ran, marked on the calendar.
  const marks = useMemo(() => {
    const hashes = list?.map(v => v.hash) ?? [];
    return Object.fromEntries((list ?? []).slice(0, -1).map(v => [localDay(new Date(v.firstAt)), `new setup cfg ${shortHash(v.hash, hashes)}`]));
  }, [list]);

  if (agent.error?.status === 404) {
    return (
      <>
        <PageHeader title="Agent not found" breadcrumb={breadcrumb} />
        <div className="border border-dashed px-6 py-12 text-center">
          <p className="text-sm/5 font-semibold">There's no agent called <code className="font-mono">{slug}</code></p>
          <p className="text-muted-foreground mt-1 text-sm/5">It may have been deleted, or the link has a typo.</p>
          <p className="mt-4 text-[13px]/5"><InlineLink to="agents">See all agents</InlineLink></p>
        </div>
      </>
    );
  }

  const home = `overview?${new URLSearchParams({ agent: slug })}`;
  const when = agent.data && dates(agent.data, now);
  const analyticsDown = !!versions.error && isAnalyticsUnavailable(versions.error);
  return (
    <>
      <PageHeader
        title={slug}
        breadcrumb={breadcrumb}
        description={agent.data ? <>{when && <>{when} · </>}<InlineLink to={home}>See on Home</InlineLink></> : "\u00a0"}
        actions={agent.data && (
          <>
            <CopyAsPrompt prompt={prompt(slug, list, now)} />
            <RowMenu label={`Actions for ${slug}`} items={[
              { label: "Duplicate agent", description: "Copy this agent, with its saved secrets, under a new name.", icon: <Copy />, onSelect: () => setEditing("copy") },
              { label: "Delete agent", icon: <Trash2 />, destructive: true, onSelect: () => setDeleting(true) },
            ]} />
          </>
        )}
      />
      <ErrorAlert error={agent.error} />
      {agent.loading ? (
        <>
          <div className="flex min-h-13 items-center gap-4 border px-4" aria-hidden="true">
            <Skeleton className="h-4 w-44" /><Skeleton className="h-4 w-24" /><Skeleton className="h-4 w-80" />
          </div>
          <Section title="Versions"><VersionsSkeleton /></Section>
        </>
      ) : agent.data && (
        <>
          <div className="grid grid-cols-[minmax(0,1fr)] gap-4">
            <ExperimentNote agent={slug} />
            <SetupCard agent={agent.data} onEdit={() => setEditing("edit")} />
          </div>
          <Versions agent={slug} createdAt={agent.data.createdAt} versions={versions.data} error={versions.error} now={now}
            onRetry={() => { setRetries(n => n + 1); void versions.reload(); }} />
          <ActivityCard key={retries} agent={slug} now={now} marks={marks} covered={analyticsDown} />
          <RecentSessions agent={slug} now={now} />
          {editing && (
            <Suspense>
              <AgentSheet editing={{ mode: editing, agent: agent.data }} onClose={() => setEditing(false)}
                // A copy lands on the new agent's own page.
                onSaved={saved => { if (editing === "copy") navigate(agentPath(saved)); else void agent.reload(); }} />
            </Suspense>
          )}
          <DeleteAgentDialog slug={slug} open={deleting} onClose={() => setDeleting(false)}
            onDeleted={() => navigate("agents")} />
        </>
      )}
    </>
  );
}
