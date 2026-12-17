import { useState } from "react";
import { CopyAsPrompt } from "@/components/obs/copy-as-prompt";
import { InlineLink } from "@/components/obs/inline-link";
import { PreviewBreadcrumb } from "@/components/obs/placeholder";
import { ErrorAlert } from "@/components/common";
import { PageHeader } from "@/components/page-header";
import { Button } from "@/components/ui/button";
import { Skeleton } from "@/components/ui/skeleton";
import { useAgent, useAgentVersions, type AgentVersion } from "@/lib/client/agents";
import type { Agent } from "@/lib/client/types";
import { usePageName } from "@/lib/nav";
import { Link } from "@/lib/router";
import { formatDayLabel } from "@/lib/time-words";
import { ActivityCard } from "./activity";
import { AgentSheet } from "./agent-sheet";
import { ExperimentNote } from "./experiment-note";
import { dayInSentence, Section } from "./parts";
import { RecentSessions } from "./sessions";
import { SetupCard } from "./setup-card";
import { Versions } from "./versions";

function dates(agent: Agent, now: number) {
  const day = (at: number) => Number.isFinite(at) ? dayInSentence(formatDayLabel(at, now)) : undefined;
  const created = day(agent.createdAt), edited = day(agent.updatedAt);
  if (!created) return edited ? `Edited ${edited}` : "\u00a0";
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
  const [editing, setEditing] = useState(false);
  const breadcrumb = <PreviewBreadcrumb to="agents" label="Agents" />;
  const list = versions.data?.versions.filter(v => v.agent === slug);

  if (agent.error?.status === 404) {
    return (
      <>
        <PageHeader title={slug} breadcrumb={breadcrumb} />
        <div className="border border-dashed px-6 py-12 text-center">
          <p className="text-sm/5 font-semibold">There's no agent called {slug}</p>
          <p className="text-muted-foreground mt-1 text-sm/5">It may have been deleted, or the link has a typo.</p>
          <p className="mt-4 text-[13px]/5"><InlineLink to="agents">See all agents</InlineLink></p>
        </div>
      </>
    );
  }

  const home = `overview?${new URLSearchParams({ agent: slug })}`;
  return (
    <>
      <PageHeader
        title={slug}
        breadcrumb={breadcrumb}
        description={agent.data ? dates(agent.data, now) : "\u00a0"}
        actions={agent.data && <>
          <Button variant="outline" render={<Link to={home} />}>See on Home</Button>
          <CopyAsPrompt prompt={prompt(slug, list, now)} />
        </>}
      />
      <ErrorAlert error={agent.error} />
      {agent.loading ? (
        <>
          <div className="flex min-h-13 items-center gap-4 border px-4" aria-hidden="true">
            <Skeleton className="h-4 w-44" /><Skeleton className="h-4 w-24" /><Skeleton className="h-4 w-80" />
          </div>
          <Section title="Versions"><Skeleton className="h-36 w-full" /></Section>
        </>
      ) : agent.data && (
        <>
          <div className="grid gap-4">
            <ExperimentNote agent={slug} />
            <SetupCard agent={agent.data} onEdit={() => setEditing(true)} />
          </div>
          <Versions agent={slug} versions={versions.data} error={versions.error} now={now} />
          <ActivityCard agent={slug} now={now} />
          <RecentSessions agent={slug} now={now} />
          {editing && (
            <AgentSheet editing={{ mode: "edit", agent: agent.data }} onClose={() => setEditing(false)}
              onSaved={() => void agent.reload()} />
          )}
        </>
      )}
    </>
  );
}
