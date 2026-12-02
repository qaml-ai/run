import type { Channel } from "@/lib/api";
import { channelAgentName } from "@/lib/agents";

/**
 * An agent's name as lists show it. One a channel made for a conversation reads as its channel, then the conversation
 * muted ("support-slack · C05SUPPORT_1733112233_000100"), as its own page titles it; any other agent, or one whose
 * channel isn't loaded, by its name.
 */
export function AgentName({ agentKey, channels }: { agentKey: string; channels?: readonly Channel[] }) {
  const named = channelAgentName(agentKey, channels);
  if (!named) return <>{agentKey}</>;
  return (
    <>
      {named.channel}
      <span className="text-muted-foreground font-normal"> · {named.conversation}</span>
    </>
  );
}

/** The same name as plain text, for labels and searching. */
export function agentNameText(agentKey: string, channels?: readonly Channel[]) {
  const named = channelAgentName(agentKey, channels);
  return named ? `${named.channel} · ${named.conversation}` : agentKey;
}
