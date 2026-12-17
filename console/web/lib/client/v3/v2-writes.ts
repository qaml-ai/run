import type { AgentEventRecord, RunLimitsConfig } from "../../api";
import { request } from "../adapter-request";
import type { InputAnswer, SessionEvent, SessionRun } from "../types";
import { detail, withQuery } from "./paths";
import { runLimits, sessionEvent } from "./sessions";

// The v2 fallback uses the durable agent ID for the session.
const agentPath = (id: string, resource: "runs" | "inputs" | "events") => detail("/v2/agents", id) + "/" + resource;
const cancelPath = (id: string, runId: string) => detail(agentPath(id, "runs"), runId) + "/cancel";

type InputResponse = { approved: boolean; answer?: string; message?: string; actor?: string; wait: false };
type StartRun = { prompt: string; wait: false };
type RunRecord = Omit<SessionRun, "sessionId" | "inputs" | "runLimits" | "toolSteps" | "usage" | "totals"> & {
  agentId: string; runLimits?: RunLimitsConfig | null;
  inputs: (Omit<SessionRun["inputs"][number], "stepId"> & { toolCallId: string })[];
  toolCalls: SessionRun["toolSteps"];
  usage: Omit<SessionRun["usage"], "activeMs" | "browserSteps"> & { agentMs?: number; browserCalls?: number };
  totals?: (Omit<NonNullable<SessionRun["totals"]>, "activeTimeUsd"> & { agentTimeUsd: number }) | null;
};

function responseTotals({ agentTimeUsd, ...totals }: NonNullable<RunRecord["totals"]>) {
  return { ...totals, activeTimeUsd: agentTimeUsd };
}

function sparseSessionRun(record: RunRecord): SessionRun {
  const { agentId, runLimits: limits, inputs, toolCalls, usage, totals, ...run } = record;
  const { agentMs, browserCalls, ...metrics } = usage;
  return {
    ...run, sessionId: agentId,
    ...(limits !== undefined && { runLimits: limits && runLimits(limits) }),
    inputs: inputs.map(({ toolCallId, ...input }) => ({ ...input, stepId: toolCallId })),
    toolSteps: toolCalls,
    usage: {
      ...metrics,
      ...(agentMs !== undefined && { activeMs: agentMs }),
      ...(browserCalls !== undefined && { browserSteps: browserCalls }),
    },
    ...(totals !== undefined && { totals: totals && responseTotals(totals) }),
  };
}

// Console ingress rejects v3 input replies. Keep the paused person's actor on the v2 reply.
export async function answerInput(sessionId: string, inputId: string, { approved, answer, message, actor }: InputAnswer,
  { keepalive }: { keepalive?: boolean } = {}) {
  const path = detail(agentPath(sessionId, "inputs"), inputId);
  const body: InputResponse = { approved, answer, actor, ...(!approved && { message }), wait: false };
  return sparseSessionRun(await request<RunRecord>(path, undefined, { body, keepalive }));
}

// Console ingress rejects v3 cancellation POSTs.
export async function cancelRun(sessionId: string, runId: string) {
  return sparseSessionRun(await request<RunRecord>(cancelPath(sessionId, runId), undefined, { method: "POST" }));
}

// Console ingress rejects both v3 message and run creation POSTs.
export async function sendMessage(sessionId: string, text: string) {
  const body: StartRun = { prompt: text, wait: false };
  return sparseSessionRun(await request<RunRecord>(agentPath(sessionId, "runs"), undefined, { body }));
}

async function consumeEvents(response: Response, onEvent: (event: SessionEvent) => void, signal: AbortSignal) {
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

// v3 events are JSON pages only. Get the latest cursor and follow it over SSE on v2.
export async function followSession(sessionId: string, onEvent: (event: SessionEvent) => void, signal: AbortSignal) {
  const path = agentPath(sessionId, "events");
  const { nextAfter } = await request<{ nextAfter: number }>(withQuery(path, { after: "latest" }), signal);
  signal.throwIfAborted();
  return request<void>(withQuery(path, { after: nextAfter, follow: 1 }), signal, {
    headers: { Accept: "text/event-stream" },
    read: response => consumeEvents(response, onEvent, signal),
  });
}
