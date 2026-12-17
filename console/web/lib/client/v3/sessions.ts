import { useAgentIndex, type AgentIndexState } from "../../agent-index";
import type { Poll, Sessions } from "../types";
import { common } from "./session-index";

function sessions({ agents, counts, failures24h, total, complete }: AgentIndexState): Sessions | undefined {
  if (!agents) return;
  return {
    sessions: agents.map(row => ({
      ...common(row), agent: row.definition, isRunning: row.running, waitingForAnswer: row.needsInput, lastRun: row.latestRun,
    })),
    total: total ?? counts?.total ?? (complete ? agents.length : undefined), complete,
    counts: counts && { total: counts.total, waitingForAnswer: counts.needsInput, lastRunFailed: counts.latestFailed },
    failures24h: failures24h && { runs: failures24h.runs, sessions: failures24h.agents },
  };
}

export function useSessionIndex(options: Poll & { enabled: boolean }) {
  const index = useAgentIndex(options);
  const data = sessions(index);
  return { data, loading: !data && !index.error, error: index.error, reload: index.reload };
}
