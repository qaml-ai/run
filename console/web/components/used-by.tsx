import { Fragment } from "react";
import { EmptyCell, RefLink } from "@/components/ui/table";
import { Tooltip, TooltipContent, TooltipTrigger } from "@/components/ui/tooltip";

/** An agent that uses something: its id for the link, its name to show. */
export interface UsedByAgent {
  id: string;
  key: string;
}

const plural = (count: number, one: string) => `${count} ${one}${count === 1 ? "" : "s"}`;

/** "3 agents", with the names in a tooltip. */
function Counted({ names, noun, mono }: { names: string[]; noun: string; mono?: boolean }) {
  const shown = names.slice(0, 8);
  return (
    <Tooltip>
      <TooltipTrigger render={<span />} className="decoration-muted-foreground/50 cursor-default underline decoration-dotted underline-offset-4">
        {plural(names.length, noun)}
      </TooltipTrigger>
      <TooltipContent side="top" className="py-1.5">
        <ul className={mono ? "grid gap-0.5 font-mono" : "grid gap-0.5"}>
          {shown.map((name, at) => <li key={`${at}:${name}`}>{name}</li>)}
          {names.length > shown.length && <li className="text-muted-foreground font-sans">and {names.length - shown.length} more</li>}
        </ul>
      </TooltipContent>
    </Tooltip>
  );
}

/**
 * What uses something (a definition, a repository), from lists the page already loaded: a muted "–" for nothing; one
 * agent as a link to it; several as "3 agents" with their names in a tooltip. Channels are counted after the agents:
 * "support-agent · 1 channel", "3 agents · 2 channels".
 */
export function UsedByCell({ agents, channels = [] }: { agents: UsedByAgent[] | undefined; channels?: string[] }) {
  const list = agents ?? [];
  if (!list.length && !channels.length) return <EmptyCell label="Not used" />;
  const parts = [
    list.length === 1
      ? <RefLink key="agent" to={`agents/${encodeURIComponent(list[0].id)}`}>{list[0].key}</RefLink>
      : list.length > 1 ? <Counted key="agents" names={list.map(agent => agent.key)} noun="agent" mono /> : null,
    channels.length ? <Counted key="channels" names={channels} noun="channel" /> : null,
  ].filter(Boolean);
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
