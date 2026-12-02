import type { AgentSummary } from "@/lib/api";
import { followsDefault } from "@/lib/default-model";

/**
 * An agent's model in a list: the model it runs on now, then "· default" when it follows the account default. From a
 * server that doesn't say what that is, "Account default". Sits in a mono cell; the words are sans.
 */
export function AgentModel({ agent, short, suffix = true }: {
  agent: Pick<AgentSummary, "model" | "effectiveModel">;
  /** Shortens the id for tight rows ("claude-sonnet-4-5"). */
  short?: (id: string) => string;
  /** "· default" after the id; tight phone lines leave it out. */
  suffix?: boolean;
}) {
  const follows = followsDefault(agent.model);
  if (follows && !agent.effectiveModel) return <span className="font-sans">Account default</span>;
  const id = agent.effectiveModel ?? agent.model;
  return (
    <>
      {short ? short(id) : id}
      {follows && suffix && <span className="font-sans text-xs"> · default</span>}
    </>
  );
}
