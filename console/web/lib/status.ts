import type { AgentSummary, RunStatus } from "@/lib/api";

/**
 * The console's one status vocabulary (console/DESIGN.md). A badge appears only for a state that is live or needs
 * the reader: Running, Failed, Queued, and plan names. Normal states are muted plain text, never a badge and never a
 * blank cell: an agent is "Idle", a finished run "Done", a cancelled one "Stopped", and one paused for a reply
 * "Waiting" (`Status` draws both kinds). One word per state: "Running", never "Working" or "busy".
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
  // Paused for a reply (a question, an approval). Most replies come from someone other than the reader (the person in
  // a channel conversation, a user of their app), so it reads as a normal state, not an alarm.
  waiting: { tone: null, label: "Waiting" },
  failed: { tone: "destructive", label: "Failed" },
  queued: { tone: "outline", label: "Queued" },
  idle: { tone: null, label: "Idle" },
  completed: { tone: null, label: "Done" },
  stopped: { tone: null, label: "Stopped" },
} as const satisfies Record<string, StatusDisplay>;

/**
 * Waiting comes first because a run queued behind an open question can already hold a run slot. Otherwise the agent
 * reads Running while at work, Failed if its latest run failed, and Idle if it finished, stopped or has no run to report.
 */
export function agentStatus(
  agent: Pick<AgentSummary, "running" | "latestRun">,
): StatusDisplay {
  const latest = agent.latestRun?.status;
  const running = agent.running || latest === "running";
  if (latest === "input_required") return STATUS.waiting;
  if (running) return STATUS.running;
  if (latest === "failed") return STATUS.failed;
  return STATUS.idle;
}

export const latestRunFailed = (agent: Pick<AgentSummary, "running" | "latestRun">) => agentStatus(agent).label === STATUS.failed.label;

/**
 * A run's state. Completed ("Done"), cancelled and waiting runs get no badge; a cancelled run reads "Stopped", as
 * "Stop run" does.
 */
export function runStatus(status: RunStatus): StatusDisplay {
  switch (status) {
    case "running": return STATUS.running;
    case "input_required": return STATUS.waiting;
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
