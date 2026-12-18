import { useAgentIndex } from "@/lib/agent-index";
import { listedAgents } from "@/lib/agents";
import type { Definition } from "@/lib/api";
import type { Agent } from "@/lib/client/types";
import { agentPath } from "@/lib/config-changes";
import { navigate } from "@/lib/router";
import { DefinitionSheet } from "@/pages/definitions";

/**
 * Today's definition form, for making or editing an agent. The form reads the saved definition again before it saves,
 * so the agent here only fills its fields (model, instructions, tools, limits), which keep their names in the client.
 */
const asDefinition = (agent: Agent) => agent as unknown as Definition;

export function AgentSheet({ editing, agents, onClose, onSaved }: {
  editing: { mode: "new" } | { mode: "edit" | "copy"; agent: Agent };
  agents?: Agent[];
  onClose: () => void;
  /** Called with the name it was saved under. */
  onSaved: (slug: string) => void;
}) {
  // "Start from a session" lists the shell's shared session list; nothing new is read.
  const index = useAgentIndex({ enabled: editing.mode === "new" });
  return (
    <DefinitionSheet
      key={editing.mode === "new" ? "new" : `${editing.mode}:${editing.agent.slug}`}
      editing={editing.mode === "new" ? editing : { mode: editing.mode, definition: asDefinition(editing.agent) }}
      definitions={agents?.map(asDefinition)}
      agents={index.agents && listedAgents(index.agents)}
      onClose={onClose}
      onSaved={onSaved}
      onEdit={definition => {
        // A name that's taken opens that agent's own page, where Edit opens its form.
        navigate(agentPath(definition.slug));
      }}
    />
  );
}
