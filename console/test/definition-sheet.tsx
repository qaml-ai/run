import { useState } from "react";
import { render } from "@testing-library/react";
import { NavigationPrompt } from "@/components/navigation-prompt";
import type { Agent } from "@/lib/client/types";
import { AgentSheet } from "@/pages/agents-next/agent-sheet";

export function renderDefinitionSheet(agent?: Agent, agents?: Agent[], mode: "edit" | "copy" = "edit") {
  function Form() {
    const [open, setOpen] = useState(true);
    const close = () => setOpen(false);
    return open && <AgentSheet
      editing={agent ? { mode, agent } : { mode: "new" }}
      agents={agents}
      onClose={close}
      onSaved={close}
    />;
  }
  return render(<><Form /><NavigationPrompt /></>);
}
