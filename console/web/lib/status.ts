import type { AgentDetail, AgentSummary, RunStatus } from "@/lib/api";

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
 * An agent's state: Running while a run is at work, then Waiting (its latest run paused for a reply), then Failed (its
 * latest run failed), else Idle: its latest run finished or was stopped, or it has no run to report (never run, or not
 * since the update that added reports). Idle claims nothing about a run; lists' "Last run" says "–" when there's none.
 * One word, as on the agent's own page.
 */
export function agentStatus(
  agent: Pick<AgentSummary, "running" | "latestRun"> | Pick<AgentDetail, "status">,
): StatusDisplay {
  if ("status" in agent) return agent.status === "running" ? STATUS.running : STATUS.idle;
  const latest = agent.latestRun?.status;
  if (agent.running || latest === "running") return STATUS.running;
  if (latest === "input_required") return STATUS.waiting;
  if (latest === "failed") return STATUS.failed;
  return STATUS.idle;
}

/** Its latest run paused for a reply. Who gives it depends on who started the run (`lib/inputs.ts`). */
export const isWaiting = (agent: Pick<AgentSummary, "running" | "latestRun">) => agentStatus(agent).label === STATUS.waiting.label;

/** Its latest run failed: what Overview's top panel and the count on the sidebar's Agents item hold. */
export const latestRunFailed = (agent: Pick<AgentSummary, "running" | "latestRun">) => agentStatus(agent).label === STATUS.failed.label;

/**
 * Running, then Failed first, then by last run, newest first, as lists' "Last run" column reads (an agent waiting for
 * a reply sits where its question puts it); agents that haven't reported a run go last, by when they were last active
 * (all of them, from a server without run status).
 */
export function byAttention(a: AgentSummary, b: AgentSummary) {
  const rank = (agent: AgentSummary) => ({ [STATUS.running.label]: 0, [STATUS.failed.label]: 1 } as Record<string, number>)[agentStatus(agent).label] ?? 2;
  const ran = (agent: AgentSummary) => agent.latestRun?.at ?? -Infinity;
  return rank(a) - rank(b) || (ran(b) === ran(a) ? 0 : ran(b) > ran(a) ? 1 : -1) || b.updatedAt - a.updatedAt;
}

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
