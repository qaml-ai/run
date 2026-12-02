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
 * An agent's state, what needs the reader first: Needs input, then Running, then Failed (its latest run failed), then
 * Idle (its latest run finished or was stopped). On its own page the agent knows its status. In lists, an agent that
 * hasn't reported a run yet (it reports from its next run on) says "Not running": "Idle" would claim all is well.
 */
export function agentStatus(
  agent: Pick<AgentSummary, "running" | "latestRun"> | Pick<AgentDetail, "status">,
): StatusDisplay {
  if ("status" in agent) return agent.status === "running" ? STATUS.running : STATUS.idle;
  const latest = agent.latestRun?.status;
  if (latest === "input_required") return STATUS.needsInput;
  if (agent.running || latest === "running") return STATUS.running;
  if (latest === "failed") return STATUS.failed;
  return latest ? STATUS.idle : STATUS.notRunning;
}

/** Waiting on a person, or its latest run failed: what the Agents list's "Needs you" shows. */
export const needsYou = (agent: Pick<AgentSummary, "running" | "latestRun">) => {
  const label = agentStatus(agent).label;
  return label === STATUS.needsInput.label || label === STATUS.failed.label;
};

/**
 * Needs input, Running, Failed first, then by last run, newest first, as lists' "Last run" column reads; agents that
 * haven't reported a run go last, by when they were last active (all of them, from a server without run status).
 */
export function byAttention(a: AgentSummary, b: AgentSummary) {
  const rank = (agent: AgentSummary) => ({ [STATUS.needsInput.label]: 0, [STATUS.running.label]: 1, [STATUS.failed.label]: 2 } as Record<string, number>)[agentStatus(agent).label] ?? 3;
  const ran = (agent: AgentSummary) => agent.latestRun?.at ?? -Infinity;
  return rank(a) - rank(b) || (ran(b) === ran(a) ? 0 : ran(b) > ran(a) ? 1 : -1) || b.updatedAt - a.updatedAt;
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
