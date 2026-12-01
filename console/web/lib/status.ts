import type { AgentDetail, AgentSummary, RunStatus } from "@/lib/api";

/**
 * The console's one status vocabulary (console/DESIGN.md). A badge appears only for a state that is live or needs
 * the reader: Running, Needs input, Failed, Queued, and plan names. Normal states are muted plain text, never a badge
 * and never a blank cell: an agent is "Idle" (in lists, "Not running"), a finished run "Done", a cancelled one "Stopped" (`Status` draws both
 * kinds). One word per state: "Running", never "Working" or "busy".
 */
export type StatusTone = "live" | "attention" | "destructive" | "outline";

export interface StatusDisplay {
  /** How a `StatusBadge` draws it; `null` means the state shows no badge. */
  tone: StatusTone | null;
  /** The words, in sentence case. Badges set them in Silkscreen capitals; muted text keeps the case. */
  label: string;
}

export const STATUS = {
  running: { tone: "live", label: "Running" },
  needsInput: { tone: "attention", label: "Needs input" },
  failed: { tone: "destructive", label: "Failed" },
  queued: { tone: "outline", label: "Queued" },
  idle: { tone: null, label: "Idle" },
  notRunning: { tone: null, label: "Not running" },
  completed: { tone: null, label: "Done" },
  stopped: { tone: null, label: "Stopped" },
} as const satisfies Record<string, StatusDisplay>;

/**
 * An agent is Running while a run is active. Otherwise the agent's own page (which knows its status) says "Idle",
 * while lists say "Not running": `GET /v2/agents` doesn't tell a failed or waiting agent from an idle one yet, and
 * "Idle" would claim all is well.
 */
export function agentStatus(agent: Pick<AgentSummary, "running"> | Pick<AgentDetail, "status">): StatusDisplay {
  if ("status" in agent) return agent.status === "running" ? STATUS.running : STATUS.idle;
  return agent.running ? STATUS.running : STATUS.notRunning;
}

/** A run's state. Completed ("Done") and cancelled runs get no badge; a cancelled run reads "Stopped", as "Stop run" does. */
export function runStatus(status: RunStatus): StatusDisplay {
  switch (status) {
    case "running": return STATUS.running;
    case "input_required": return STATUS.needsInput;
    case "failed": return STATUS.failed;
    case "queued": return STATUS.queued;
    case "cancelled": return STATUS.stopped;
    case "completed": return STATUS.completed;
  }
}

/** A plan (usage tier) by name, for an outline badge: "free" -> "Free", "scale" -> "Scale". */
export function planLabel(tier: string | null | undefined): string {
  const name = (tier ?? "").trim().replace(/[_-]+/g, " ");
  return name ? name.charAt(0).toUpperCase() + name.slice(1).toLowerCase() : "Free";
}
