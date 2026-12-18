import { Fragment } from "react";
import { Skeleton } from "@/components/ui/skeleton";
import { EmptyCell, RefLink } from "@/components/ui/table";
import { Tooltip, TooltipContent, TooltipTrigger } from "@/components/ui/tooltip";
import { plural } from "@/lib/format";

/** An agent that uses something: its id for the link, its name to show. */
export interface UsedByAgent {
  id: string;
  key: string;
  definition?: string | null;
}

export interface AgentModelUse {
  slug: string;
  followsDefault: boolean;
}

/** "3 agents", with the names in a tooltip. */
function Counted({ names, noun }: { names: string[]; noun: string }) {
  const shown = names.slice(0, 8);
  return (
    <Tooltip>
      <TooltipTrigger render={<span />} className="decoration-muted-foreground/50 cursor-default underline decoration-dotted underline-offset-4">
        {plural(names.length, noun)}
      </TooltipTrigger>
      <TooltipContent side="top" className="py-1.5">
        <ul className="grid gap-0.5 font-mono">
          {shown.map((name, at) => <li key={`${at}:${name}`}>{name}</li>)}
          {names.length > shown.length && <li className="text-muted-foreground font-sans">and {names.length - shown.length} more</li>}
        </ul>
      </TooltipContent>
    </Tooltip>
  );
}

/** Sessions using a repository and the agents they run. */
export function UsedByCell({ agents: list, agentSlugs: slugs }: {
  agents: UsedByAgent[];
  agentSlugs: string[];
}) {
  const parts = [
    slugs.length
      ? <UsedByAgentsCell key="definitions" agents={slugs.map(slug => ({ slug, followsDefault: false }))} />
      : null,
    list.length === 1 && !slugs.length
      ? <RefLink key="agent" to={`sessions/${encodeURIComponent(list[0].id)}`}>{list[0].key}</RefLink>
      : list.length > 0 ? <Counted key="agents" names={list.map(agent => agent.key)} noun="session" /> : null,
  ].filter(Boolean);
  if (!parts.length) return <EmptyCell label="Not used" />;
  return (
    <span className="inline-flex max-w-full min-w-0 items-center gap-1.5">
      {parts.map((part, at) => (
        <Fragment key={at}>
          {at > 0 && <span aria-hidden="true" className="text-muted-foreground">·</span>}
          {part}
        </Fragment>
      ))}
    </span>
  );
}

export function UsedByAgentsCell({ agents }: { agents: AgentModelUse[] | undefined }) {
  if (!agents) return <Skeleton className="h-4 w-24" />;
  if (!agents.length) return <EmptyCell label="No agent uses it" />;
  if (agents.length > 2) {
    const names = agents.map(({ slug, followsDefault }) => followsDefault ? `${slug} (follows default)` : slug);
    return <Counted names={names} noun="agent" />;
  }
  return (
    <span className="min-w-0 truncate">
      {agents.map(({ slug, followsDefault }, index) => (
        <Fragment key={slug}>
          {index > 0 && ", "}
          <RefLink to={`agents/${encodeURIComponent(slug)}`}>{slug}</RefLink>
          {followsDefault && <span className="text-muted-foreground"> (follows default)</span>}
        </Fragment>
      ))}
    </span>
  );
}
