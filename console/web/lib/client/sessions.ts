import { elicitation, questionOf } from "@/lib/elicitation";
import { requester } from "@/lib/requester";
import { useCallback, useEffect, useEffectEvent, useMemo, useRef, useState } from "react";
import { api } from "./api";
import { ApiError, useRead } from "./request";
import { listRuns, summarizeRuns } from "./runs";
import type { Held, Poll, Preview, Run, Session, SessionEvent, SessionHistory, SessionQuery } from "./types";

export type { AttachedFile, Held, Preview, SendMessageOptions } from "./types";
export const {
  listSessions, resetSessionModels, getSession, getSessionHistory, listSessionRuns, listPendingInputs,
  answerInput, cancelRun, sendMessage, followSession, listSessionEvents, listSessionSchedules,
} = api;
// The default list shares the shell's polling. Explicit queries read one page.
export function useSessions(query?: SessionQuery, options?: Poll) {
  const index = api.useSessionIndex({ ...options, enabled: !query });
  const page = useRead(listSessions, query, options, !!query);
  return query ? page : index;
}

export const useSession = (id: string, options?: Poll) => useRead(getSession, id, options);

const asApiError = (error: unknown) => error instanceof ApiError ? error : new ApiError(0, String(error));

function mergeHistory(old: SessionHistory | undefined, page: SessionHistory, older: boolean): SessionHistory {
  if (!old) return page;
  const latest = older ? old : page;
  const usePageCursor = older || !old.messages.length || (page.messages.length > 0 && page.messages[0].seq <= old.messages[0].seq);
  const merged = new Map(old.messages.map(message => [message.seq, message]));
  for (const message of page.messages) merged.set(message.seq, message);
  return {
    ...latest,
    messages: [...merged.values()].sort((a, b) => a.seq - b.seq),
    earlier: usePageCursor ? page.earlier : old.earlier,
  };
}

export function useSessionHistory(id: string) {
  const [state, setState] = useState<{ id: string; page?: SessionHistory; error?: ApiError; loading: boolean }>();
  const current = state?.id === id ? state : undefined;
  const active = useRef<{ id: string; signal: AbortSignal; latest: number; paging: boolean } | null>(null);
  const read = useCallback(async (before: number | "latest") => {
    const request = active.current;
    if (!request || request.id !== id || request.signal.aborted) return;
    const older = before !== "latest";
    if (older && request.paging) return;
    if (older) {
      request.paging = true;
      setState(old => old && { ...old, loading: true });
    }
    const version = older ? undefined : ++request.latest;
    const stale = () => request.signal.aborted || (!older && request.latest !== version);
    try {
      const page = await getSessionHistory({ id, before, limit: 100 }, request.signal);
      if (stale()) return;
      const loading = !older && request.paging;
      setState(old => {
        const previous = old?.id === id ? old.page : undefined;
        return { id, loading, page: mergeHistory(previous, page, older) };
      });
    } catch (error) {
      if (stale()) return;
      const loading = !older && request.paging;
      setState(old => ({ id, loading, page: old?.id === id ? old.page : undefined, error: asApiError(error) }));
    } finally {
      if (older) request.paging = false;
    }
  }, [id]);
  const reload = useCallback(() => read("latest"), [read]);
  useEffect(() => {
    const controller = new AbortController();
    setState(undefined);
    active.current = { id, signal: controller.signal, latest: 0, paging: false };
    void reload();
    return () => controller.abort();
  }, [id, reload]);
  const earlier = current?.page?.earlier;
  const loadEarlier = useCallback(async () => {
    if (earlier != null) await read(earlier);
  }, [read, earlier]);
  return {
    messages: current?.page?.messages ?? [], error: current?.error, loading: current?.loading ?? true,
    compaction: current?.page?.compaction, hasEarlier: earlier != null, loadEarlier, reload,
  };
}

async function readSessionRuns({ id, since }: { id: string; since: number }, signal?: AbortSignal) {
  const query = { session: id, since, until: Date.now() + 60_000, limit: 200 };
  const byId = new Map<string, Run>();
  let cursor: string | undefined;
  let truncated = false;
  for (let i = 0; i < 5; i++) {
    signal?.throwIfAborted();
    const page = await listRuns({ ...query, cursor }, signal);
    for (const run of page.runs) byId.set(run.id, run);
    truncated = !!(page.nextCursor || page.truncated || page.cut || page.coverage?.truncated);
    if (!page.nextCursor) break;
    cursor = page.nextCursor;
  }
  return { byId, runs: [...byId.values()], truncated };
}

export function useSessionRuns(id: string, since: number, enabled = true) {
  const { data, ...status } = useRead(readSessionRuns, { id, since }, {}, enabled);
  return { ...status, byId: data?.byId ?? new Map<string, Run>(), runs: data?.runs ?? [], truncated: data?.truncated ?? false };
}

export function usePendingInputs(id: string, options?: Poll) {
  const { data, ...status } = useRead(listPendingInputs, id, options);
  return { ...status, inputs: data ?? [] };
}

export function useSessionEvents(id: string, runId?: string) {
  const read = useMemo(() => {
    let events: SessionEvent[] = [];
    // Serialize refreshes so an event arriving during the first walk reads from its end.
    let pending = Promise.resolve();
    return (query: { id: string; runId: string }, signal?: AbortSignal) => {
      const next = pending.then(async () => {
        signal?.throwIfAborted();
        // The event API's nextAfter is the last returned sequence, even across gaps.
        const after = events.at(-1)?.seq;
        const page = await listSessionEvents(after === undefined ? query : { ...query, after }, signal);
        signal?.throwIfAborted();
        if (page.length) events = events.concat(page);
        return events;
      });
      pending = next.then(() => {}, () => {});
      return next;
    };
  }, [id, runId]);
  const result = useRead(read, { id, runId: runId ?? "" }, {}, !!runId);
  const pausedAt = result.data?.findLast(event => event.runId === runId && event.type === "input_required")?.at;
  return { ...result, pausedAt };
}

const WEEK = 7 * 86_400_000;

export function useTypicalRunTime(agent?: string): number | undefined {
  const until = useMemo(() => Date.now(), [agent]);
  const { data } = useRead(summarizeRuns, { agent, since: until - WEEK, until, groupBy: "day" }, {}, !!agent);
  return data?.totals.durationMs.p50 ?? undefined;
}

export function useSessionTotals(id: string, createdAt: number): {
  spendSoFar?: number; indexedRuns?: number; last7?: { runs: number; spend: number };
} {
  const until = useMemo(() => Date.now(), [id, createdAt]);
  const filter = { session: id, until, groupBy: "day" } as const;
  const { data: all } = useRead(summarizeRuns, { ...filter, since: createdAt });
  const { data: week } = useRead(summarizeRuns, { ...filter, since: until - WEEK });
  return {
    ...(all && !all.truncated && !all.cut && { spendSoFar: all.totals.costUsd, indexedRuns: all.totals.runs }),
    ...(week && !week.truncated && !week.cut && { last7: { runs: week.totals.runs, spend: week.totals.costUsd } }),
  };
}

export function usePersonSessions(personId?: string, since = 0): number | undefined {
  const until = useMemo(() => Date.now(), [personId, since]);
  const { data } = useRead(summarizeRuns, { personId, since, until, groupBy: "session" }, {}, !!personId);
  return data?.counts.groupsTotal;
}

const retryDelays = [2_000, 5_000, 10_000, 30_000];

export function sessionUnavailable(error: unknown) {
  return error instanceof ApiError && [401, 403, 404, 410].includes(error.status);
}

export function useSessionLive(id: string, onChange: () => void, { active, enabled = true }: { active: boolean; enabled?: boolean }) {
  const change = useEffectEvent(onChange);
  const poll = useRef<number | undefined>(undefined);
  const startPolling = useEffectEvent(() => {
    window.clearInterval(poll.current);
    poll.current = window.setInterval(change, active ? 5_000 : 20_000);
  });
  useEffect(() => {
    if (poll.current !== undefined) startPolling();
  }, [active]);

  useEffect(() => {
    if (!enabled) return;
    let stream: AbortController | undefined;
    let debounce: number | undefined;
    let retry: number | undefined;
    let attempts = 0;

    function stopPolling() {
      window.clearInterval(poll.current);
      poll.current = undefined;
    }
    function stop() {
      stream?.abort();
      stream = undefined;
      window.clearTimeout(debounce);
      window.clearTimeout(retry);
      stopPolling();
      attempts = 0;
    }
    async function connect() {
      const controller = stream = new AbortController();
      const { signal } = controller;
      try {
        await followSession(id, () => {
          if (signal.aborted) return;
          attempts = 0;
          stopPolling();
          window.clearTimeout(debounce);
          debounce = window.setTimeout(change, 300);
        }, signal);
      } catch (error) {
        if (signal.aborted) return;
        if (sessionUnavailable(error)) {
          document.removeEventListener("visibilitychange", visibilityChanged);
          stop();
          return;
        }
      }
      if (signal.aborted) return;
      // A quiet reconnect has no data yet. Keep polling until the first event.
      if (poll.current === undefined) startPolling();
      retry = window.setTimeout(connect, retryDelays[Math.min(attempts++, retryDelays.length - 1)]);
    }
    function visibilityChanged() {
      if (document.visibilityState === "hidden") stop();
      else if (!stream) {
        change();
        void connect();
      }
    }
    document.addEventListener("visibilitychange", visibilityChanged);
    if (document.visibilityState !== "hidden") void connect();
    return () => {
      document.removeEventListener("visibilitychange", visibilityChanged);
      stop();
    };
  }, [id, enabled]);
}

const nonempty = (value: unknown) => typeof value === "string" ? value.trim() : "";

/** Runs this browser started itself, by session: what you sent isn't what the session last said. */
export type SentRuns = (sessionId: string) => ReadonlySet<string>;
const none: ReadonlySet<string> = new Set();

async function readPreview({ id, waitingForAnswer }: Session, sent: ReadonlySet<string>, signal: AbortSignal): Promise<Preview | null> {
  if (waitingForAnswer) {
    const input = (await listPendingInputs(id, signal)).at(-1);
    if (input?.kind === "question") {
      const text = questionOf(input.prompt);
      const asked = elicitation(input.prompt);
      if (asked && asked.mode !== "form") return { kind: "signIn", text };
      if (text) return { kind: "asked", text };
    } else if (input?.kind === "approval") {
      const tool = nonempty(input.prompt.tool);
      const summary = nonempty(input.prompt.summary);
      const person = requester(input.prompt.person);
      if (tool) return { kind: "wants", tool, ...(summary && { summary }), ...(person && { person }) };
    }
  }
  // The newest message from someone else: exchanges this browser sent are skipped, the message and the reply to it.
  let before: number | "latest" | null = "latest";
  for (let page = 0; page < 3 && before !== null; page++) {
    signal.throwIfAborted();
    const { messages, earlier } = await getSessionHistory({ id, before, limit: page ? 50 : 20 }, signal);
    const last = messages.findLast(m => (m.role === "user" || m.role === "assistant") && !!m.text?.trim()
      && !(m.runId && sent.has(m.runId)));
    if (last?.text) return { kind: "said", who: last.role === "user" ? "person" : "agent", text: last.text.trim() };
    // Read further back only past what this browser sent.
    if (!messages.some(m => m.runId && sent.has(m.runId))) break;
    before = earlier;
  }
  return null;
}

export function useSessionPreviews(sessions: Session[], sentRuns?: SentRuns, scope?: string): Record<string, Preview | null | undefined> {
  const reading = useRef(new Map<string, AbortController>());
  const [found, setFound] = useState<Record<string, { updatedAt: number; value: Preview | null }>>({});
  const previews: Record<string, Preview | null | undefined> = {};
  const pending = new Map<string, Session>();
  for (const session of sessions) {
    const { id, updatedAt } = session;
    const key = JSON.stringify([scope, id]);
    if (found[key]?.updatedAt === updatedAt) previews[id] = found[key].value;
    else pending.set(`${key}:${updatedAt}`, session);
  }
  const sentOf = useEffectEvent((id: string) => sentRuns?.(id) ?? none);

  useEffect(() => {
    const requests = reading.current;
    return () => {
      requests.forEach(controller => controller.abort());
      requests.clear();
    };
  }, []);

  const key = JSON.stringify([...pending.keys()]);
  useEffect(() => {
    const requests = reading.current;
    for (const [version, controller] of requests) {
      if (!pending.has(version)) {
        controller.abort();
        requests.delete(version);
      }
    }
    for (const [version, session] of pending) {
      if (requests.size >= 4) break;
      if (requests.has(version)) continue;
      const controller = new AbortController();
      requests.set(version, controller);
      void readPreview(session, sentOf(session.id), controller.signal).catch(() => null).then(value => {
        if (controller.signal.aborted) return;
        requests.delete(version);
        setFound(old => ({ ...old, [JSON.stringify([scope, session.id])]: { updatedAt: session.updatedAt, value } }));
      });
    }
  }, [key]);
  return previews;
}

type Decision = { key: string; send: (keepalive: boolean) => Promise<void> };
type DecisionResult = { key: string; ok: true } | { key: string; ok: false; error: ApiError };

/**
 * A decision held for 5 seconds before it's sent, so it can be undone. Leaving the page sends what's held at once
 * (with keepalive when the page itself goes away).
 */
export function useHeldDecision() {
  const [held, setHeld] = useState<Held>();
  const [result, setResult] = useState<DecisionResult>();
  const pending = useRef<(Decision & { timer?: number }) | undefined>(undefined);
  const lastSend = useRef(0);
  /** The send on its way, settling to whether it arrived. */
  const inflight = useRef<Promise<boolean>>(undefined);

  // Claim the hold synchronously, before any send can yield or pagehide can race unmount.
  const take = useCallback(() => {
    const decision = pending.current;
    if (decision) {
      pending.current = undefined;
      window.clearTimeout(decision.timer);
      setHeld(undefined);
    }
    return decision;
  }, []);
  const flush = useCallback((keepalive: boolean): Promise<boolean> | undefined => {
    const decision = take();
    if (!decision) return;
    const { key, send } = decision;
    const version = ++lastSend.current;
    setResult(undefined);
    const sent = send(keepalive).then(() => {
      if (version === lastSend.current) setResult({ key, ok: true });
      return true;
    }, (error: unknown) => {
      if (version === lastSend.current) setResult({ key, ok: false, error: asApiError(error) });
      return false;
    });
    inflight.current = sent;
    void sent.finally(() => {
      if (inflight.current === sent) inflight.current = undefined;
    });
    return sent;
  }, [take]);
  const hold = useCallback((decision: Decision) => {
    void flush(false);
    const endsAt = Date.now() + 5_000;
    pending.current = { ...decision, timer: window.setTimeout(() => void flush(false), 5_000) };
    setHeld({ key: decision.key, endsAt });
  }, [flush]);
  /** Send without a hold (trying again after a failed send). */
  const sendNow = useCallback((decision: Decision) => {
    void flush(false);
    pending.current = decision;
    return flush(false)!;
  }, [flush]);
  /** Send what's held now, or wait for what's on its way: whether it arrived (true when nothing was left to send). */
  const settle = useCallback(() => flush(false) ?? inflight.current ?? Promise.resolve(true), [flush]);
  const undo = useCallback(() => !!take(), [take]);

  useEffect(() => {
    const leave = () => { void flush(true); };
    window.addEventListener("pagehide", leave);
    return () => {
      window.removeEventListener("pagehide", leave);
      leave();
    };
  }, [flush]);
  return { held, hold, sendNow, settle, undo, result };
}
