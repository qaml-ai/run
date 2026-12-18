import { useAgentIndex, type AgentIndexState } from "../../agent-index";
import type { AgentEventRecord, RunLimitsConfig } from "../../api";
import type { Poll, SessionEvent, Sessions } from "../types";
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

export function runLimits({ maxIdenticalToolCalls, ...limits }: RunLimitsConfig) {
  return { ...limits, maxIdenticalToolSteps: maxIdenticalToolCalls };
}

export function sessionEvent({ seq, runId, type, data, createdAt }: AgentEventRecord): SessionEvent {
  return { seq, runId, type, data, at: createdAt };
}

export async function consumeEvents(response: Response, onEvent: (event: SessionEvent) => void, signal: AbortSignal) {
  if (!response.body) return;
  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let buffer = "";
  const emit = (frame: string) => {
    const data = frame.split(/\r?\n/).filter(line => line.startsWith("data:")).map(line => line.slice(5)).join("\n");
    if (!data || signal.aborted) return;
    let event: AgentEventRecord;
    try { event = JSON.parse(data); } catch { return; }
    if (typeof event?.type === "string" && typeof event.seq === "number") onEvent(sessionEvent(event));
  };
  const cancel = () => { void reader.cancel().catch(() => {}); };
  signal.addEventListener("abort", cancel);
  try {
    while (!signal.aborted) {
      const { done, value } = await reader.read();
      buffer += decoder.decode(value, { stream: !done });
      const frames = buffer.split(/\r?\n\r?\n/);
      buffer = frames.pop()!;
      frames.forEach(emit);
      if (done) {
        emit(buffer);
        break;
      }
    }
  } finally {
    signal.removeEventListener("abort", cancel);
    cancel();
  }
}
