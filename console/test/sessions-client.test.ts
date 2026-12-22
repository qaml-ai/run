import { act, cleanup, renderHook, waitFor } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import { api } from "@/lib/client/api";
import { ApiError } from "@/lib/client/request";
import {
  useHeldDecision, useSessionEvents, usePendingInputs, usePersonSessions, useSessionHistory, useSessionLive,
  useSessionPreviews, useSessionRuns, useSessionTotals, useTypicalRunTime,
} from "@/lib/client/sessions";
import type { PendingInput, Run, Runs, RunsSummary, Session, SessionEvent, SessionHistory } from "@/lib/client/types";
import { useFilteredSessions } from "@/pages/sessions/list/reads";

vi.mock("@/lib/client/api", () => ({
  api: {
    getSessionHistory: vi.fn(), listSessions: vi.fn(), listRuns: vi.fn(), summarizeRuns: vi.fn(), listPendingInputs: vi.fn(),
    followSession: vi.fn(), listSessionEvents: vi.fn(),
  },
}));

afterEach(() => {
  cleanup();
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.resetAllMocks();
});

const now = Date.UTC(2026, 11, 15);
const weekAgo = now - 7 * 86_400_000;
const tick = (ms: number) => act(() => vi.advanceTimersByTimeAsync(ms));
const message = (seq: number, text = String(seq)) => ({ seq, at: seq, runId: "r", role: "user" as const, text });
const page = (earlier: number | null, ...seqs: number[]): SessionHistory => ({ earlier, messages: seqs.map(n => message(n)) });
const input: PendingInput = {
  id: "q", runId: "r", actor: "Ben", kind: "question", prompt: { question: "When?" }, runStartedAt: 2, expiresAt: 20,
};
const event: SessionEvent = { seq: 1, runId: "r", type: "input_required", at: 100, data: {} };

it("prepends earlier history once, refreshes overlapping messages, and stops at the first page", async () => {
  const read = vi.mocked(api.getSessionHistory);
  read.mockResolvedValueOnce(page(5, 5, 6)).mockResolvedValueOnce(page(3, 3, 4))
    .mockResolvedValueOnce({ earlier: 6, messages: [message(6, "updated"), message(7)] })
    .mockResolvedValueOnce(page(null, 1, 2));
  const { result } = renderHook(() => useSessionHistory("s"));
  expect(result.current).toMatchObject({ loading: true, messages: [], hasEarlier: false });
  await waitFor(() => expect(result.current.hasEarlier).toBe(true));
  expect(read).toHaveBeenCalledWith({ id: "s", before: "latest", limit: 100 }, expect.any(AbortSignal));
  await act(async () => { await Promise.all([result.current.loadEarlier(), result.current.loadEarlier()]); });
  expect(read).toHaveBeenCalledTimes(2);
  expect(read).toHaveBeenLastCalledWith({ id: "s", before: 5, limit: 100 }, expect.any(AbortSignal));
  expect(result.current.messages).toEqual(page(3, 3, 4, 5, 6).messages);
  await act(() => result.current.reload());
  expect(result.current.messages.map(m => m.text)).toEqual(["3", "4", "5", "updated", "7"]);
  await act(() => result.current.loadEarlier());
  expect(read).toHaveBeenLastCalledWith({ id: "s", before: 3, limit: 100 }, expect.any(AbortSignal));
  expect(result.current).toMatchObject({ hasEarlier: false, loading: false });
  expect(result.current.messages.map(m => m.seq)).toEqual([1, 2, 3, 4, 5, 6, 7]);
  await act(() => result.current.loadEarlier());
  expect(read).toHaveBeenCalledTimes(4);
});

it("keeps the latest compaction when an older page arrives and clears it on a refresh without one", async () => {
  const first = { id: "cmp_2", upToSeq: 1, summary: "First" };
  const latest = { id: "cmp_5", upToSeq: 4, summary: "Updated" };
  const older = Promise.withResolvers<SessionHistory>();
  vi.mocked(api.getSessionHistory).mockResolvedValueOnce({ ...page(3, 3, 4), compaction: first })
    .mockReturnValueOnce(older.promise).mockResolvedValueOnce({ ...page(6, 6), compaction: latest })
    .mockResolvedValueOnce(page(null));
  const { result } = renderHook(() => useSessionHistory("s"));
  await waitFor(() => expect(result.current.compaction).toEqual(first));
  act(() => { void result.current.loadEarlier(); });
  await act(() => result.current.reload());
  expect(result.current.compaction).toEqual(latest);
  await act(async () => { older.resolve({ ...page(null, 1), compaction: first }); });
  expect(result.current.compaction).toEqual(latest);
  await act(() => result.current.reload());
  expect(result.current.compaction).toBeUndefined();
});

it("keeps both pages when a live refresh arrives during an earlier read", async () => {
  const older = Promise.withResolvers<SessionHistory>();
  vi.mocked(api.getSessionHistory).mockResolvedValueOnce(page(3, 3, 4))
    .mockReturnValueOnce(older.promise).mockResolvedValueOnce(page(4, 4, 5));
  const { result } = renderHook(() => useSessionHistory("s"));
  await waitFor(() => expect(result.current.hasEarlier).toBe(true));
  act(() => { void result.current.loadEarlier(); });
  await act(() => result.current.reload());
  expect(result.current.loading).toBe(true);
  await act(async () => { older.resolve(page(null, 1, 2)); });
  expect(result.current).toMatchObject({ loading: false, hasEarlier: false, messages: page(null, 1, 2, 3, 4, 5).messages });
});

it("preserves history after errors, drops late reloads and aborts older pages when a session changes", async () => {
  const late = Promise.withResolvers<SessionHistory>();
  const older = Promise.withResolvers<SessionHistory>();
  const error = new ApiError(503, "Unavailable");
  const read = vi.mocked(api.getSessionHistory);
  read.mockResolvedValueOnce(page(3, 3)).mockRejectedValueOnce(error).mockReturnValueOnce(late.promise)
    .mockResolvedValueOnce(page(3, 3, 4)).mockReturnValueOnce(older.promise).mockResolvedValueOnce(page(null, 9));
  const { result, rerender, unmount } = renderHook((id: string) => useSessionHistory(id), { initialProps: "a" });
  await waitFor(() => expect(result.current.loading).toBe(false));
  await act(() => result.current.loadEarlier());
  expect(result.current).toMatchObject({ error, hasEarlier: true, messages: [message(3)], loading: false });
  await act(async () => {
    void result.current.reload();
    await result.current.reload();
    late.resolve({ earlier: null, messages: [message(3, "old")] });
  });
  expect(result.current.error).toBeUndefined();
  expect(result.current.messages).toEqual([message(3), message(4)]);
  act(() => { void result.current.loadEarlier(); });
  expect(result.current.loading).toBe(true);
  rerender("b");
  expect(read.mock.calls[4][1]?.aborted).toBe(true);
  expect(result.current.messages).toEqual([]);
  await act(async () => { older.resolve(page(null, 1, 2)); });
  expect(result.current.messages).toEqual([message(9)]);
  unmount();
  expect(read.mock.calls.at(-1)![1]?.aborted).toBe(true);
});

function runsPage(id: string, nextCursor: string | null): Runs {
  return {
    count: 1, truncated: !!nextCursor, nextCursor, runs: [{ id } as Run],
    scope: { filters: {}, timeRange: { since: 1, untilExclusive: now } },
  };
}

it("walks five index pages at a fixed upper bound and starts a fresh walk on reload", async () => {
  vi.useFakeTimers();
  vi.setSystemTime(now);
  const read = vi.mocked(api.listRuns);
  for (let i = 0; i < 5; i++) read.mockResolvedValueOnce(runsPage("r" + i, "c" + i));
  read.mockResolvedValueOnce(runsPage("first", "more")).mockResolvedValueOnce(runsPage("second", null));
  const { result } = renderHook(() => useSessionRuns("s", 1));
  await tick(0);
  expect(read).toHaveBeenCalledTimes(5);
  expect(read.mock.calls.map(([q]) => q.cursor)).toEqual([undefined, "c0", "c1", "c2", "c3"]);
  expect(read.mock.calls[4][0]).toEqual({ session: "s", since: 1, until: now + 60_000, limit: 200, cursor: "c3" });
  expect(result.current.truncated).toBe(true);
  expect(result.current.runs.map(r => r.id)).toEqual(["r0", "r1", "r2", "r3", "r4"]);
  expect(result.current.byId.get("r3")).toBe(result.current.runs[3]);
  await tick(10_000);
  await act(() => result.current.reload());
  expect(read.mock.calls[5][0]).toMatchObject({ until: now + 70_000 });
  expect(result.current.truncated).toBe(false);
  expect([...result.current.byId.keys()]).toEqual(["first", "second"]);
});

it("polls pending inputs and reads the newest pause only for the selected run", async () => {
  vi.useFakeTimers();
  const pending = vi.mocked(api.listPendingInputs).mockResolvedValueOnce([input]).mockResolvedValue([]);
  const events = vi.mocked(api.listSessionEvents).mockResolvedValue([
    event, { ...event, seq: 2, at: 102 }, { ...event, seq: 3, at: 103, type: "run_resumed" },
    { ...event, seq: 4, at: 104, runId: "other" },
  ]);
  const { result, rerender, unmount } = renderHook((runId?: string) => ({
    pending: usePendingInputs("s", { pollMs: 1000 }), at: useSessionEvents("s", runId).pausedAt,
  }));
  await tick(0);
  expect(result.current.pending.inputs).toEqual([input]);
  expect(events).not.toHaveBeenCalled();
  rerender("r");
  await tick(1000);
  expect(result.current.pending.inputs).toEqual([]);
  expect(result.current.at).toBe(102);
  expect(events).toHaveBeenCalledWith({ id: "s", runId: "r" }, expect.any(AbortSignal));
  rerender(undefined);
  expect(result.current.at).toBeUndefined();
  unmount();
  await tick(1000);
  expect(pending).toHaveBeenCalledTimes(2);
});

const session = (id: string, waitingForAnswer = false, updatedAt = 10): Session => ({
  id, key: id, updatedAt, waitingForAnswer, createdAt: 1, model: "example", agent: null, branch: "main", repoId: null,
});

it("walks older pages with the channel and prefix even without an agent", async () => {
  const list = vi.mocked(api.listSessions)
    .mockResolvedValueOnce({ sessions: [session("a1")], nextCursor: "older", complete: false })
    .mockResolvedValueOnce({ sessions: [session("a2")], complete: false });
  const filters = { channel: "email", prefix: "a" };
  const { result } = renderHook(() => useFilteredSessions(filters, 10, true));
  await waitFor(() => expect(result.current.data).toEqual([session("a1"), session("a2")]));
  expect(list.mock.calls.map(([query]) => query)).toEqual([
    { ...filters, limit: 200 }, { ...filters, limit: 200, cursor: "older" },
  ]);
});

it("previews a form's question, and a sign-in without its page's address", async () => {
  const url = "https://linear.app/connect?state=s3cr3t";
  vi.mocked(api.listPendingInputs)
    .mockResolvedValueOnce([{ ...input, prompt: { question: "Where to?", elicitation: { mode: "form", requestedSchema: {} } } }])
    .mockResolvedValueOnce([{ ...input, prompt: { question: `Connect at ${url}`, elicitation: { mode: "url", url } } }])
    .mockResolvedValueOnce([{ ...input, prompt: { elicitation: { mode: "url", url } } }]);
  const sessions = [session("a", true), session("b", true), session("c", true)];
  const { result } = renderHook(() => useSessionPreviews(sessions));
  await waitFor(() => expect(result.current.c).toBeTruthy());
  expect(result.current).toEqual({
    a: { kind: "asked", text: "Where to?" }, b: { kind: "signIn", text: "Connect at (link hidden)" }, c: { kind: "signIn", text: "" },
  });
});

it("previews a pending question or approval before falling back to the newest spoken text", async () => {
  const inputs = vi.mocked(api.listPendingInputs).mockResolvedValueOnce([input])
    .mockResolvedValueOnce([{ ...input, prompt: { question: " ", message: " Say when " } }])
    .mockResolvedValueOnce([input, { ...input, id: "p", kind: "approval", prompt: { tool: "write", summary: " Save draft ", person: { id: "42", name: "Ada Lovelace" } } }])
    .mockResolvedValueOnce([]);
  const history = vi.mocked(api.getSessionHistory).mockResolvedValueOnce({
    earlier: null, messages: [
      message(1), { ...message(2, " OK "), role: "assistant" }, { ...message(3), role: "tool" }, message(4, " "),
    ],
  }).mockResolvedValueOnce(page(null, 7)).mockResolvedValueOnce(page(null));
  const sessions = [session("a", true), session("b", true), session("c", true), session("d", true), session("e"), session("f")];
  const { result, rerender } = renderHook(() => useSessionPreviews(sessions));
  expect(result.current.a).toBeUndefined();
  await waitFor(() => expect(result.current.f).toBeNull());
  expect(result.current).toEqual({
    a: { kind: "asked", text: "When?" }, b: { kind: "asked", text: "Say when" }, c: { kind: "wants", tool: "write", summary: "Save draft", person: { id: "42", name: "Ada Lovelace" } },
    d: { kind: "said", who: "agent", text: "OK" }, e: { kind: "said", who: "person", text: "7" }, f: null,
  });
  rerender();
  expect(inputs).toHaveBeenCalledTimes(4);
  expect(history).toHaveBeenCalledTimes(3);
  expect(history).toHaveBeenCalledWith({ id: "d", before: "latest", limit: 20 }, expect.any(AbortSignal));
});

it("follows two cursors past sent runs to the newest other reply, only for the sending session", async () => {
  const read = vi.mocked(api.getSessionHistory).mockImplementation(async ({ before }) => {
    if (before === "latest") return { earlier: 80, messages: [{ ...message(80, "Private reply"), role: "assistant" }] };
    if (before === 80) return page(30, 30, 31);
    return { earlier: 10, messages: [
      { ...message(10, "Any news?"), runId: "theirs" },
      { ...message(11, "Refunded."), runId: "theirs", role: "assistant" },
      message(12, "Private request"),
    ] };
  });
  const rows = [session("first"), session("second")];
  const sent = (id: string) => new Set(id === "first" ? ["r"] : []);
  const { result } = renderHook(() => useSessionPreviews(rows, sent));
  await waitFor(() => expect(result.current.first).toEqual({ kind: "said", who: "agent", text: "Refunded." }));
  expect(result.current.second).toEqual({ kind: "said", who: "agent", text: "Private reply" });
  const queries = read.mock.calls.map(([query]) => query);
  expect(queries.filter(q => q.id === "second")).toEqual([{ id: "second", before: "latest", limit: 20 }]);
  expect(queries.filter(q => q.id === "first")).toEqual([
    { id: "first", before: "latest", limit: 20 },
    { id: "first", before: 80, limit: 50 },
    { id: "first", before: 30, limit: 50 },
  ]);
});

it.each([
  { reason: "three pages of sent runs", pages: [page(150, 150), page(100, 100), page(50, 50)] },
  { reason: "a page with no sent runs", pages: [
    page(100, 100), { earlier: 50, messages: [{ ...message(50), runId: "other", role: "tool" as const }] },
  ] },
  { reason: "no earlier cursor", pages: [page(null, 1)] },
])("stops looking for a preview after $reason", async ({ pages }) => {
  const read = vi.mocked(api.getSessionHistory);
  for (const history of pages) read.mockResolvedValueOnce(history);
  const { result } = renderHook(() => useSessionPreviews([session("s")], () => new Set(["r"])));
  await waitFor(() => expect(result.current.s).toBeNull());
  expect(read).toHaveBeenCalledTimes(pages.length);
});

it("limits preview reads to four, caches failures by version and ignores replaced and unmounted reads", async () => {
  const requests = Array.from({ length: 7 }, () => Promise.withResolvers<SessionHistory>());
  const read = vi.mocked(api.getSessionHistory);
  for (const request of requests) read.mockReturnValueOnce(request.promise);
  const rows = ["a", "b", "c", "d", "e"].map(id => session(id));
  const { result, rerender, unmount } = renderHook(useSessionPreviews, { initialProps: rows });
  expect(read).toHaveBeenCalledTimes(4);
  await act(async () => { requests[0].reject(new Error()); });
  expect(result.current.a).toBeNull();
  expect(read).toHaveBeenCalledTimes(5);
  rerender([...rows]);
  expect(read).toHaveBeenCalledTimes(5);
  rerender([session("a", false, 11), session("b", false, 11), rows[2], rows[3]]);
  expect(result.current.a).toBeUndefined();
  expect(read.mock.calls[1][1]?.aborted).toBe(true);
  expect(read.mock.calls[4][1]?.aborted).toBe(true);
  expect(read).toHaveBeenCalledTimes(7);
  await act(async () => {
    requests[5].resolve(page(null, 2));
    requests[6].resolve(page(null, 3));
    requests[1].resolve(page(null, 1));
  });
  expect(result.current.a).toEqual({ kind: "said", who: "person", text: "2" });
  expect(result.current.b).toEqual({ kind: "said", who: "person", text: "3" });
  unmount();
  expect(read.mock.calls[2][1]?.aborted).toBe(true);
});

function summary(flags: Partial<RunsSummary> = {}): RunsSummary {
  return {
    totals: { runs: 19, costUsd: 12, durationMs: { p50: 42 } }, counts: { groupsTotal: 9, groupsReturned: 2 },
    truncated: false, ...flags,
  } as RunsSummary;
}

it("uses stable summary windows, distinct group counts and the agent median", async () => {
  vi.useFakeTimers();
  vi.setSystemTime(now);
  const read = vi.mocked(api.summarizeRuns).mockResolvedValue(summary());
  const { result, rerender } = renderHook((value?: string) => ({
    typical: useTypicalRunTime(value), count: usePersonSessions(value, 5), totals: useSessionTotals("s", 123),
  }));
  expect(result.current).toEqual({ typical: undefined, count: undefined, totals: {} });
  await tick(0);
  expect(read).toHaveBeenCalledTimes(2);
  expect(result.current.totals).toEqual({ spendSoFar: 12, indexedRuns: 19, last7: { runs: 19, spend: 12 } });
  rerender("a");
  await tick(100);
  rerender("a");
  expect(result.current).toMatchObject({ typical: 42, count: 9 });
  expect(read.mock.calls.map(([q]) => q)).toEqual([
    { session: "s", groupBy: "day", since: 123, until: now },
    { session: "s", groupBy: "day", since: weekAgo, until: now },
    { agent: "a", groupBy: "day", since: weekAgo, until: now },
    { personId: "a", groupBy: "session", since: 5, until: now },
  ]);
});

it("withholds incomplete totals independently and keeps a zero median", async () => {
  vi.mocked(api.summarizeRuns).mockResolvedValueOnce(summary({ truncated: true })).mockResolvedValueOnce(summary())
    .mockResolvedValueOnce(summary({ totals: { durationMs: { p50: 0 } } as RunsSummary["totals"] }))
    .mockResolvedValueOnce(summary()).mockResolvedValueOnce(summary({ cut: true }));
  const { result, rerender } = renderHook((id: string) => ({
    totals: useSessionTotals(id, 1), typical: useTypicalRunTime("support"),
  }), { initialProps: "a" });
  await waitFor(() => expect(result.current.typical).toBe(0));
  expect(result.current.totals).toStrictEqual({ last7: { runs: 19, spend: 12 } });
  rerender("b");
  await waitFor(() => expect(result.current.totals).toStrictEqual({ spendSoFar: 12, indexedRuns: 19 }));
});

it("debounces on the trailing edge, uses the current callback and cancels on hide or unmount", async () => {
  vi.useFakeTimers();
  const visibility = vi.spyOn(document, "visibilityState", "get").mockReturnValue("visible");
  const follow = vi.mocked(api.followSession).mockImplementation(() => new Promise(() => {}));
  const first = vi.fn();
  const latest = vi.fn();
  const { rerender, unmount } = renderHook((onChange: () => void) => useSessionLive("s", onChange, { active: true }),
    { initialProps: first });
  const [, emit, signal] = follow.mock.calls[0];
  emit(event);
  await tick(200);
  emit(event);
  rerender(latest);
  await tick(299);
  expect(first).not.toHaveBeenCalled();
  expect(latest).not.toHaveBeenCalled();
  await tick(1);
  expect(latest).toHaveBeenCalledOnce();
  expect(follow).toHaveBeenCalledTimes(1);
  emit(event);
  visibility.mockReturnValue("hidden");
  document.dispatchEvent(new Event("visibilitychange"));
  expect(signal.aborted).toBe(true);
  emit(event);
  await tick(30_000);
  expect(latest).toHaveBeenCalledTimes(1);
  visibility.mockReturnValue("visible");
  document.dispatchEvent(new Event("visibilitychange"));
  expect(follow).toHaveBeenCalledTimes(2);
  expect(latest).toHaveBeenCalledTimes(2);
  follow.mock.calls[1][1](event);
  unmount();
  expect(follow.mock.calls[1][2].aborted).toBe(true);
  await tick(1000);
  expect(latest).toHaveBeenCalledTimes(2);
});

it("retries clean ends and failures at 2, 5, 10 and repeated 30 second intervals while polling every 5 seconds", async () => {
  vi.useFakeTimers();
  vi.setSystemTime(now);
  const attempts: number[] = [];
  const polls: number[] = [];
  const follow = vi.mocked(api.followSession).mockImplementation(async () => {
    attempts.push(Date.now() - now);
    if (attempts.length % 2) throw new Error();
  });
  const { unmount } = renderHook(() => useSessionLive("s", () => polls.push(Date.now() - now), { active: true }));
  await tick(77_000);
  expect(attempts).toEqual([0, 2000, 7000, 17_000, 47_000, 77_000]);
  expect(polls).toEqual(Array.from({ length: 15 }, (_, i) => (i + 1) * 5_000));
  unmount();
  await tick(35_000);
  expect(follow).toHaveBeenCalledTimes(6);
  expect(polls).toHaveLength(15);
});

it("polls inactive sessions every 20 seconds, stops on recovery and resets retry backoff", async () => {
  vi.useFakeTimers();
  const change = vi.fn();
  const recovered = Promise.withResolvers<void>();
  const follow = vi.mocked(api.followSession).mockRejectedValueOnce(new Error()).mockRejectedValueOnce(new Error())
    .mockReturnValueOnce(recovered.promise).mockImplementation(() => new Promise(() => {}));
  const { rerender } = renderHook((active: boolean) => useSessionLive("s", change, { active }), { initialProps: false });
  await tick(19_999);
  expect(change).not.toHaveBeenCalled();
  await tick(1);
  expect(change).toHaveBeenCalledOnce();
  rerender(true);
  await tick(5000);
  expect(follow).toHaveBeenCalledTimes(3);
  expect(change).toHaveBeenCalledTimes(2);
  follow.mock.calls[2][1](event);
  await tick(20_000);
  expect(change).toHaveBeenCalledTimes(3);
  recovered.resolve();
  await tick(1999);
  expect(follow).toHaveBeenCalledTimes(3);
  await tick(1);
  expect(follow).toHaveBeenCalledTimes(4);
});

it.each([403, 404])("stops polling and reconnecting when a stream returns %i", async status => {
  vi.useFakeTimers();
  const change = vi.fn();
  const follow = vi.mocked(api.followSession).mockRejectedValueOnce(new Error("offline"))
    .mockRejectedValue(new ApiError(status, "Unavailable"));
  renderHook(() => useSessionLive("s", change, { active: false }));
  await tick(2000);
  document.dispatchEvent(new Event("visibilitychange"));
  await tick(60_000);
  expect(follow).toHaveBeenCalledTimes(2);
  expect(change).not.toHaveBeenCalled();
});

it("stays stopped in a hidden tab even with an outstanding reconnect", async () => {
  vi.useFakeTimers();
  const visibility = vi.spyOn(document, "visibilityState", "get").mockReturnValue("hidden");
  const follow = vi.mocked(api.followSession).mockResolvedValue(undefined);
  const change = vi.fn();
  renderHook(() => useSessionLive("s", change, { active: true }));
  await tick(10_000);
  expect(follow).not.toHaveBeenCalled();
  visibility.mockReturnValue("visible");
  document.dispatchEvent(new Event("visibilitychange"));
  await tick(1);
  expect(follow).toHaveBeenCalledOnce();
  visibility.mockReturnValue("hidden");
  document.dispatchEvent(new Event("visibilitychange"));
  await tick(60_000);
  expect(change).toHaveBeenCalledOnce();
  expect(follow).toHaveBeenCalledOnce();
});

it("holds for exactly 5000 ms and reports success only after sending", async () => {
  vi.useFakeTimers();
  vi.setSystemTime(now);
  const sent = Promise.withResolvers<void>();
  const send = vi.fn(() => sent.promise);
  const { result } = renderHook(useHeldDecision);
  act(() => result.current.hold({ key: "a", send }));
  expect(result.current.held).toEqual({ key: "a", endsAt: now + 5000 });
  await tick(4999);
  expect(send).not.toHaveBeenCalled();
  await tick(1);
  expect(send.mock.calls).toEqual([[false]]);
  expect(result.current.held).toBeUndefined();
  expect(result.current.result).toBeUndefined();
  expect(result.current.undo()).toBe(false);
  await act(async () => { sent.resolve(); });
  expect(result.current.result).toEqual({ key: "a", ok: true });
});

it("undo cancels the send even on pagehide and unmount", async () => {
  vi.useFakeTimers();
  const send = vi.fn(async () => {});
  const { result, unmount } = renderHook(useHeldDecision);
  act(() => result.current.hold({ key: "a", send }));
  await tick(4999);
  act(() => { expect(result.current.undo()).toBe(true); });
  expect(result.current.held).toBeUndefined();
  expect(result.current.undo()).toBe(false);
  window.dispatchEvent(new Event("pagehide"));
  unmount();
  await tick(1000);
  expect(send).not.toHaveBeenCalled();
});

it("flushes a displaced hold immediately and ignores its late result after the next send", async () => {
  vi.useFakeTimers();
  const slow = Promise.withResolvers<void>();
  const one = vi.fn(() => slow.promise);
  const error = new ApiError(409, "Changed");
  const two = vi.fn().mockRejectedValue(error);
  const { result } = renderHook(useHeldDecision);
  act(() => {
    result.current.hold({ key: "a", send: one });
    result.current.hold({ key: "b", send: two });
  });
  expect(one.mock.calls).toEqual([[false]]);
  expect(two).not.toHaveBeenCalled();
  expect(result.current.held?.key).toBe("b");
  await tick(5000);
  expect(two.mock.calls).toEqual([[false]]);
  expect(result.current.result).toEqual({ key: "b", ok: false, error });
  await act(async () => { slow.resolve(); });
  expect(result.current.result?.key).toBe("b");
});

it.each(["pagehide", "unmount"])("flushes a pending decision once with keepalive on %s", async reason => {
  vi.useFakeTimers();
  const send = vi.fn(async () => {});
  const { result, unmount } = renderHook(useHeldDecision);
  act(() => result.current.hold({ key: "a", send }));
  await tick(100);
  if (reason === "pagehide") {
    await act(async () => { window.dispatchEvent(new Event("pagehide")); });
    expect(result.current.held).toBeUndefined();
    expect(result.current.result).toEqual({ key: "a", ok: true });
  }
  unmount();
  await tick(6000);
  expect(send.mock.calls).toEqual([[true]]);
});
