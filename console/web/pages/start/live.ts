import { useEffect, useMemo, useRef, useState } from "react";
import { pollWhileVisible } from "@/lib/api";
import { useRead } from "@/lib/client/request";
import { getRun } from "@/lib/client/runs";
import { getSessionHistory, listSessionRuns, sessionUnavailable, useSessionEvents, useSessionLive } from "@/lib/client/sessions";
import type { Message, SessionEvent, SessionRun } from "@/lib/client/types";
import type { Origin } from "@/lib/setup-runs";
import { followCard, watchJob, settleJob } from "@/lib/setup-jobs";
import type { WorkStep } from "@/lib/work-steps";
import { useFunding } from "./funding";

export type LiveRun = SessionRun & { prompt?: string; steps: WorkStep[]; costUsd?: number };
export const finished = (run?: SessionRun) => !!run && ["completed", "failed", "cancelled"].includes(run.status);

/** The run record alone decides status. Pair transcript calls/results with live steps by call id. */
export function present(run: SessionRun, messages: Message[], events: SessionEvent[]): LiveRun {
  const steps = new Map<string, WorkStep>();
  let prompt: string | undefined;
  let reply = "";
  for (const message of messages) {
    if (message.runId !== run.id) continue;
    if (message.role === "user") prompt ??= message.text;
    if (message.role === "assistant" && message.text) reply = message.text;
    for (const call of message.toolCalls ?? []) {
      steps.set(call.id, { id: call.id, tool: call.name, args: call.args, status: "running" });
    }
    const result = message.toolResult;
    const step = result && steps.get(result.callId);
    if (step && result) {
      step.status = result.ok ? "done" : "error";
      step.result = result.text;
    }
  }
  let streaming = "";
  for (const { runId, type, data } of events) {
    if (runId !== run.id) continue;
    if (type === "run_started" && typeof data.prompt === "string") prompt ??= data.prompt;
    const id = data.callId;
    if (type === "text_delta" && typeof data.delta === "string") streaming += data.delta;
    if (type === "text_reset" && typeof data.text === "string") streaming = data.text;
    if (typeof id !== "string") continue;
    if (type === "tool_call_start" && typeof data.name === "string") {
      const args = data.args && typeof data.args === "object" ? data.args as Record<string, unknown> : undefined;
      const step = steps.get(id);
      if (step) step.args ??= args;
      else steps.set(id, { id, tool: data.name, args, status: "running" });
    }
    const step = steps.get(id);
    if (step && type === "tool_call_end") {
      step.status = data.ok === false || data.isError || step.status === "error" ? "error" : "done";
      step.result ??= typeof data.result === "string" ? data.result : JSON.stringify(data.result);
    }
  }
  for (const call of run.toolSteps) {
    const step = steps.get(call.id);
    const status = call.ok && step?.status !== "error" ? "done" : "error";
    steps.set(call.id, { id: call.id, tool: call.name, ...step, status });
  }
  if (finished(run)) {
    for (const step of steps.values()) if (step.status === "running") step.status = "error";
  }
  const text = finished(run) ? run.text || reply : streaming || run.text || reply;
  return { ...run, prompt: prompt ?? run.title ?? undefined, steps: [...steps.values()], text, costUsd: run.usage.costUsd };
}

type Query = { id: string; ids: string[] };
// The session snapshot keeps only recent terminal runs. Read older jobs by exact id.
async function older({ id, ids }: Query, signal?: AbortSignal) {
  return Promise.all(ids.map(run => getRun({ session: id, run }, signal)));
}

async function history({ id, ids }: Query, signal?: AbortSignal) {
  const messages: Message[] = [];
  const wanted = new Set(ids);
  let before: number | "latest" | null = "latest";
  while (before !== null && wanted.size) {
    const page = await getSessionHistory({ id, before, limit: 200 }, signal);
    messages.unshift(...page.messages);
    for (const message of page.messages) if (message.role === "user" && message.runId) wanted.delete(message.runId);
    before = page.earlier;
  }
  return messages;
}

/** Follow one session at a time. An empty id list discovers the first job of an MCP or code session. */
export function useAgentRuns(session?: string, ids: string[] = [], since = 0, origin?: Origin) {
  const id = session ?? "";
  useEffect(() => id ? followCard(id) : undefined, [id]);
  const records = useRead(listSessionRuns, id, {}, !!id);
  const latestId = ids.at(-1);
  useEffect(() => {
    if (latestId && records.data && !records.data.some(row => row.id === latestId)) void records.reload();
  }, [id, latestId]);
  const missing = records.data ? ids.filter(run => !records.data!.some(row => row.id === run)) : [];
  const archived = useRead(older, { id, ids: missing }, {}, !!missing.length);
  const selected = useMemo(() => {
    const rows = [...(records.data ?? []), ...(archived.data ?? [])].filter(row => row.sessionId === id);
    if (ids.length) return ids.flatMap(run => rows.filter(row => row.id === run));
    const when = (row: SessionRun) => row.queuedAt ?? row.startedAt;
    const ordered = rows.filter(row => when(row) >= since).sort((a, b) => when(a) - when(b));
    // A code example can be run again after a refusal. Keep the stopped card until a retry arrives.
    if (since) {
      const attempt = ordered.find(row => row.status !== "failed" && row.status !== "cancelled") ?? ordered.at(-1);
      return attempt ? [attempt] : [];
    }
    return ordered.slice(0, 1);
  }, [id, records.data, archived.data, since, JSON.stringify(ids)]);
  const focus = id ? ids.at(-1) ?? selected[0]?.id : undefined;
  const transcript = useRead(history, { id, ids: ids.length ? ids : focus ? [focus] : [] }, {}, !!id && !!focus);
  const events = useSessionEvents(id, focus);
  const retryable = since > 0 && !ids.length && selected[0]?.status !== "completed";
  const active = !!id && !sessionUnavailable(records.error)
    && (retryable || !selected.length || selected.length < ids.length || selected.some(row => !finished(row)));
  function reload() {
    void records.reload();
    if (missing.length) void archived.reload();
    void events.reload();
    void transcript.reload();
  }
  useSessionLive(id, reload, { active, enabled: active });
  // Reconnecting at the latest event can skip a settlement. Only poll run status while work is live.
  const checking = active && selected.some(row => !finished(row));
  const checkArchive = missing.length > 0;
  useEffect(() => {
    if (!checking) return;
    return pollWhileVisible(() => {
      void records.reload();
      if (checkArchive) void archived.reload();
    }, 10_000);
  }, [checking, checkArchive, records.reload, archived.reload]);
  // Cover the gap between the initial read and SSE handshake. The domain hook handles reconnects.
  useEffect(() => {
    if (!active || document.visibilityState === "hidden") return;
    const timer = window.setTimeout(() => {
      if (document.visibilityState !== "hidden") reload();
    }, 5_000);
    return () => clearTimeout(timer);
  }, [id, focus, active, records.error]);

  const funding = useFunding();
  const settled = useRef(new Set<string>());
  const [refreshed, setRefreshed] = useState<string>();
  const runs = useMemo(() => {
    const result: Record<string, LiveRun> = Object.create(null);
    for (const row of selected) result[row.id] = present(row, transcript.data ?? [], events.data ?? []);
    return result;
  }, [selected, transcript.data, events.data]);
  // Discover only the first job on a new handoff or the selected code target. The build path already
  // recorded its run id at admission. Never infer success from a transcript or a session timestamp.
  const discovered = !ids.length ? selected[0] : undefined;
  useEffect(() => {
    if (discovered && !settled.current.has(discovered.id)) watchJob(discovered.sessionId, discovered.id, origin);
  }, [discovered?.sessionId, discovered?.id, origin]);
  const last = focus ? runs[focus] : undefined;
  useEffect(() => {
    if (!last || !finished(last) || settled.current.has(last.id)) return;
    settled.current.add(last.id);
    const fresh = settleJob(last);
    // A restored card can show a run whose settlement the shell or a previous visit already handled.
    if (fresh) void funding.settled(last.error).then(() => setRefreshed(last.id));
    else setRefreshed(last.id);
    void transcript.reload();
    void events.reload();
  }, [last, funding, events.reload, transcript.reload]);
  return { runs, refreshed, first: selected[0] && runs[selected[0].id], error: records.error ?? archived.error };
}
