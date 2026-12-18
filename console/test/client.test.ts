import { act, cleanup, renderHook, waitFor } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import { useAgents } from "@/lib/client/agents";
import { api } from "@/lib/client/api";
import { useIssueCount } from "@/lib/client/issues";
import { useLimits } from "@/lib/client/limits";
import { useReplay, useReplayPoints } from "@/lib/client/replay";
import {
  findRuns, knownRun, locateRun, readRunMessages, readRunTitles, useRecordedRuns, useRun, useRunErrors,
  useRunList, useRunMessages, useRuns, useRunTitles,
} from "@/lib/client/runs";
import { useSessions } from "@/lib/client/sessions";
import { useSlotHistory } from "@/lib/client/slots";
import type { History, HistoryMessage, RecordedRun, RecordedRuns, Run, Runs, RunsSummary } from "@/lib/client/types";

vi.mock("@/lib/client/api", () => ({
  api: {
    listAgents: vi.fn(), listRuns: vi.fn(), listIssues: vi.fn(), listSessions: vi.fn(), useSessionIndex: vi.fn(), getLimits: vi.fn(),
    getRun: vi.fn(), listRunErrors: vi.fn(), findRuns: vi.fn(), listHistory: vi.fn(), summarizeRuns: vi.fn(), getSlotHistory: vi.fn(),
    listReplayPoints: vi.fn(), getReplay: vi.fn(),
    listIssueGroups: vi.fn(), getIssueDetail: vi.fn(), listIssueRuns: vi.fn(), isAnalyticsUnavailable: () => false,
  },
}));

afterEach(() => {
  cleanup();
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.resetAllMocks();
});

const window = { since: Date.UTC(2026, 11, 8), until: Date.UTC(2026, 11, 15) };

it("waits for a run and replay ID, then polls only the replay until disabled", async () => {
  vi.useFakeTimers();
  const query = { session: "s", run: "r" };
  const points = vi.mocked(api.listReplayPoints).mockResolvedValue([{ turn: 1, atSeq: 3, after: "User input" }]);
  const read = vi.mocked(api.getReplay).mockResolvedValue({
    id: "evr_1", sessionId: "s", runId: "r", turn: 1, status: "running", original: { text: "", calls: [] }, trials: [],
  });
  const { result, rerender } = renderHook((enabled: boolean) => ({
    points: useReplayPoints(enabled ? query : undefined),
    replay: useReplay(enabled ? "evr_1" : undefined, { pollMs: 1000 }),
  }), { initialProps: false });
  expect(points).not.toHaveBeenCalled();
  expect(read).not.toHaveBeenCalled();
  rerender(true);
  await act(() => vi.advanceTimersByTimeAsync(1000));
  expect(points).toHaveBeenCalledExactlyOnceWith(query, expect.any(AbortSignal));
  expect(read).toHaveBeenCalledTimes(2);
  expect(read).toHaveBeenCalledWith("evr_1", expect.any(AbortSignal));
  expect(result.current.points.data?.[0].turn).toBe(1);
  expect(result.current.replay.data?.status).toBe("running");
  rerender(false);
  await act(() => vi.advanceTimersByTimeAsync(1000));
  expect(read).toHaveBeenCalledTimes(2);
  expect(read.mock.calls[1][1]?.aborted).toBe(true);
  expect(points.mock.calls[0][1]?.aborted).toBe(true);
});

it("polls slot history with the selected bounds and cancels on unmount", async () => {
  vi.useFakeTimers();
  const query = { ...window, bucketMs: 3_600_000 };
  const read = vi.mocked(api.getSlotHistory).mockResolvedValue({
    buckets: [], nextCursor: null,
    scope: { tenantId: "team", groupBy: "tenant", filters: {}, bucketMs: query.bucketMs,
      timeRange: { since: window.since, untilExclusive: window.until } },
    coverage: { source: "slot_history", sampled: false, truncated: false, availableSince: window.since, untilExclusive: window.until },
  });
  const { result, unmount } = renderHook(() => useSlotHistory(query, { pollMs: 1000 }));
  await act(() => vi.advanceTimersByTimeAsync(1000));
  expect(read).toHaveBeenCalledTimes(2);
  expect(read).toHaveBeenCalledWith(query, expect.any(AbortSignal));
  expect(result.current.data?.buckets).toEqual([]);
  unmount();
  expect(read.mock.calls[1][1]?.aborted).toBe(true);
});

it("leaves the tab count undefined until the range read settles", async () => {
  vi.mocked(api.listIssueGroups).mockResolvedValue({ groups: [], truncated: false, freshnessLagMs: null });
  const { result } = renderHook(() => useIssueCount(window, "support"));
  expect(result.current.data).toBeUndefined();
  await waitFor(() => expect(result.current.data).toBe(0));
  expect(api.listIssueGroups).toHaveBeenCalledTimes(1);
  expect(vi.mocked(api.listIssueGroups).mock.calls[0][0].agent).toBe("support");
  // Issue states are the team's: one read for the whole range, never per agent.
  expect(api.listIssues).toHaveBeenCalledTimes(1);
  expect(vi.mocked(api.listIssues).mock.calls[0][0]).toMatchObject({ limit: 200, offset: 0 });
  expect(vi.mocked(api.listIssues).mock.calls[0][0]).not.toHaveProperty("agent");
});

it("uses the shared session list unless a page was requested", async () => {
  const data = { sessions: [], complete: true };
  vi.mocked(api.useSessionIndex).mockReturnValue({ data, loading: false, reload: vi.fn() });
  vi.mocked(api.listSessions).mockResolvedValue({ ...data, complete: false, nextCursor: "next" });
  const { result, rerender } = renderHook((agent?: string) => useSessions(agent ? { agent } : undefined));
  expect(result.current.data).toBe(data);
  expect(api.listSessions).not.toHaveBeenCalled();
  await act(async () => rerender("support"));
  expect(api.useSessionIndex).toHaveBeenLastCalledWith({ enabled: false });
  expect(api.listSessions).toHaveBeenCalledWith({ agent: "support" }, expect.any(AbortSignal));
  expect(result.current.data?.nextCursor).toBe("next");
});

it("forwards the limits result and cancels the read on unmount", async () => {
  const limits = { tier: "paid", rateLimitRpm: 120, concurrentSessions: { busy: 4, limit: null, queued: 2 } };
  vi.mocked(api.getLimits).mockResolvedValue(limits);
  const { result, unmount } = renderHook(() => useLimits());
  await waitFor(() => expect(result.current.data).toEqual(limits));
  const signal = vi.mocked(api.getLimits).mock.calls[0][1];
  unmount();
  expect(signal?.aborted).toBe(true);
});

it("aborts when filters change and drops late answers from older reads", async () => {
  const late = Promise.withResolvers<Runs>();
  const stale = Promise.withResolvers<Runs>();
  const page: Runs = {
    scope: { timeRange: { since: window.since, untilExclusive: window.until }, filters: {} },
    runs: [], count: 0, truncated: false, nextCursor: null,
  };
  const read = vi.mocked(api.listRuns);
  read.mockReturnValueOnce(late.promise).mockReturnValueOnce(stale.promise).mockResolvedValueOnce(page);
  const { result, rerender } = renderHook((agent: string) => useRuns({ ...window, agent }), { initialProps: "a" });
  const first = read.mock.calls[0][1];
  rerender("b");
  expect(first?.aborted).toBe(true);
  await act(() => result.current.reload());
  await act(async () => {
    stale.resolve({ ...page, nextCursor: "stale" });
    late.resolve({ ...page, nextCursor: "late" });
  });
  expect(result.current.data).toBe(page);
});

it("polls only when visible and catches up once", async () => {
  vi.useFakeTimers();
  const visibility = vi.spyOn(document, "visibilityState", "get").mockReturnValue("hidden");
  vi.mocked(api.listAgents).mockResolvedValue([]);
  renderHook(() => useAgents({ pollMs: 1000 }));
  await act(() => vi.advanceTimersByTimeAsync(3000));
  expect(api.listAgents).toHaveBeenCalledTimes(1);
  visibility.mockReturnValue("visible");
  await act(async () => { document.dispatchEvent(new Event("visibilitychange")); });
  expect(api.listAgents).toHaveBeenCalledTimes(2);
});

const message = (seq: number, runId = "r", role: HistoryMessage["role"] = "user"): HistoryMessage =>
  ({ seq, runId, role, text: String(seq), at: seq });
const historyPage = (messages: HistoryMessage[], nextBefore: number | null = null): History =>
  ({ messages, nextBefore, nextAfter: messages.at(-1)?.seq ?? null });

it("disables drawer reads until their queries are known", () => {
  const { result } = renderHook(() => [
    useRun(undefined), useRunMessages(undefined), useRunErrors(undefined), useRecordedRuns(undefined),
  ]);
  expect(result.current.every(read => !read.loading && !read.data)).toBe(true);
  for (const read of [api.getRun, api.listHistory, api.listRunErrors, api.findRuns]) expect(read).not.toHaveBeenCalled();
});

it("reads forward from a zero baseline through the next run's first prompt", async () => {
  const history = vi.mocked(api.listHistory);
  history.mockResolvedValueOnce(historyPage(Array.from({ length: 200 }, (_, i) => message(i + 1, "r", "assistant"))))
    .mockResolvedValueOnce(historyPage([message(201, "r", "tool"), message(202, "next"), message(203)]));
  const messages = await readRunMessages({ session: "s", run: "r", historyAfter: 0 });
  expect(messages).toHaveLength(201);
  expect(messages.at(-1)?.seq).toBe(201);
  expect(history.mock.calls.map(([query]) => query)).toEqual([
    { session: "s", after: 0, limit: 200 }, { session: "s", after: 200, limit: 200 },
  ]);
});

it("walks backward across the first user messages and stops before older runs or after five pages", async () => {
  const history = vi.mocked(api.listHistory);
  history.mockResolvedValueOnce(historyPage([message(5), message(6, "r", "assistant"), message(7, "next")], 5))
    .mockResolvedValueOnce(historyPage([message(3, "older"), message(4)], 3));
  expect((await readRunMessages({ session: "s", run: "r" })).map(m => m.seq)).toEqual([4, 5, 6]);
  expect(history.mock.calls.map(([q]) => q.before)).toEqual(["latest", 5]);
  history.mockReset().mockImplementation(async ({ before }) => {
    const seq = Number(before === "latest" ? 100 : before) - 1;
    return historyPage([message(seq)], seq);
  });
  expect(await readRunMessages({ session: "s", run: "absent" })).toEqual([]);
  expect(history).toHaveBeenCalledTimes(5);
});

it("uses only the latest 500 messages for titles and keeps the first prompt across pages", async () => {
  const history = vi.mocked(api.listHistory).mockImplementation(async ({ before, limit }) => {
    const first = Number(before === "latest" ? 501 : before) - limit!;
    return historyPage(Array.from({ length: limit! }, (_, i) => message(first + i, first + i < 400 ? "r" : "s")), first);
  });
  expect(await readRunTitles("session")).toEqual(new Map([["r", "1"], ["s", "400"]]));
  expect(history.mock.calls.map(([q]) => q.limit)).toEqual([200, 200, 100]);
});

it("reads titles for at most three distinct sessions at once", async () => {
  const gate = Promise.withResolvers<void>();
  const history = vi.mocked(api.listHistory).mockImplementation(async ({ session }) => {
    await gate.promise;
    return historyPage([message(1, session)]);
  });
  const { result } = renderHook(() => useRunTitles(["a", "b", "a", "c", "d"]));
  expect(history).toHaveBeenCalledTimes(3);
  gate.resolve();
  await waitFor(() => expect(result.current.data?.size).toBe(4));
  expect(history).toHaveBeenCalledTimes(4);
  expect(result.current.data?.get("d")).toBe("1");
});

const recorded: RecordedRun = {
  id: "recorded", sessionId: "s", agent: "support", actor: "web", personId: "p", status: "completed",
  startedAt: window.since, endedAt: window.since + 1000, durationMs: 1000, costUsd: .01, model: "m",
  configHash: "h", errorCode: null, errorSummary: null, failedTools: ["refund"], errorCategory: "timeout",
};
const recordedPage: RecordedRuns = {
  runs: [recorded], total: 2, byAgent: { support: 2 },
  byStatus: { completed: 1, failed: 1, cancelled: 0 }, truncated: false,
  coverage: {
    source: "iceberg", dataStartAt: null, freshnessLagMs: 0, queueDepth: 0, deliveryFailures: 0, deliveryDrops: 0,
    truncated: false, sampled: false, pipelineConfigured: null,
    costs: { pendingCount: 0, unresolvedCount: 0, estimatedCount: 0, unpricedCount: 0, estimatedNote: "", openrouterPricingUrl: "" },
  },
};

it("pages the index to the requested size, uses summary totals and remembers richer index rows", async () => {
  const first: Run = {
    ...recorded, id: "indexed", sessionKey: "ticket", sessionDeleted: false, goals: [], failedTools: [],
    billingMode: "platform", providerError: null, inputTokens: 100, outputTokens: 10, cacheReadTokens: 0,
    cacheWriteTokens: 0, vmMs: 0, activeMs: 1000, firstTokenMs: null, firstToolMs: null, toolStepCount: 0,
    toolErrorCount: 0, filesChangedCount: 0, experimentId: null, experimentArm: null,
  };
  const index = vi.mocked(api.listRuns).mockResolvedValueOnce({ runs: [first], nextCursor: "more" } as Runs)
    .mockResolvedValueOnce({ runs: [{ ...first, id: "second" }, { ...first, id: "third" }], nextCursor: null } as Runs);
  const totals = { runs: 9, completed: 5, failed: 2, cancelled: 1, active: 1 };
  vi.mocked(api.summarizeRuns).mockResolvedValue({ totals, truncated: true } as RunsSummary);
  const query = { ...window, agent: "support" };
  const { result } = renderHook(() => useRunList({ kind: "index", query }, 2));
  await waitFor(() => expect(result.current.loading).toBe(false));
  expect(index.mock.calls.map(([q]) => q)).toEqual([{ ...query, limit: 2 }, { ...query, limit: 200, cursor: "more" }]);
  expect(api.summarizeRuns).toHaveBeenCalledWith({ ...query, groupBy: "model" }, expect.any(AbortSignal));
  expect(result.current).toMatchObject({
    total: 9, byStatus: { completed: 5, failed: 2, cancelled: 1, active: 1 }, byAgent: undefined, truncated: true,
  });
  expect(result.current.runs.map(r => r.id)).toEqual(["indexed", "second"]);
  expect(await locateRun(first.id)).toEqual({ sessionId: "s" });
  expect(api.findRuns).not.toHaveBeenCalled();
  vi.mocked(api.findRuns).mockResolvedValue({ ...recordedPage, runs: [{ ...recorded, id: first.id }] });
  await findRuns({ limit: 1 });
  expect(knownRun(first.id)?.run).toBe(first);
});

it("appends the 1,001st recorded run, restores the list on Back and resets the offset for another issue", async () => {
  const find = vi.mocked(api.findRuns).mockImplementation(async ({ limit, offset = 0 }) => ({
    ...recordedPage, total: 1001,
    runs: Array.from({ length: Math.min(limit, 1001 - offset) }, (_, i) => ({ ...recorded, id: String(offset + i + 1) })),
  }));
  const { result, rerender } = renderHook(({ issue, shown }) => useRunList({ kind: "recorded", query: { issue } }, shown),
    { initialProps: { issue: "timeout", shown: 1000 } });
  await waitFor(() => expect(result.current.runs).toHaveLength(1000));
  await act(async () => rerender({ issue: "timeout", shown: 1025 }));
  expect(result.current.runs).toHaveLength(1001);
  expect(result.current.runs[0].id).toBe("1");
  expect(result.current.runs.at(-1)?.id).toBe("1001");
  await act(async () => rerender({ issue: "other", shown: 25 }));
  await act(async () => rerender({ issue: "timeout", shown: 1025 }));
  expect(result.current.runs).toHaveLength(1001);
  expect(find.mock.calls.map(([q]) => q.offset)).toEqual([0, 1000, 0, 0, 1000]);
});

it("caps recorded pages, remembers sessions and locates missing ids without bounds", async () => {
  const find = vi.mocked(api.findRuns).mockResolvedValueOnce(recordedPage);
  const { result } = renderHook(() => useRunList({ kind: "recorded", query: { issue: "timeout" } }, 1100));
  await waitFor(() => expect(result.current.total).toBe(2));
  expect(find).toHaveBeenCalledWith({ issue: "timeout", limit: 1000, offset: 0 }, expect.any(AbortSignal));
  expect(result.current.byAgent).toEqual(recordedPage.byAgent);
  expect(result.current.runs[0]).toMatchObject({ id: "recorded", failedTools: ["refund"], errorCategory: "timeout" });
  expect(await locateRun("recorded")).toEqual({ sessionId: "s" });
  expect(find).toHaveBeenCalledTimes(1);
  find.mockResolvedValueOnce({ ...recordedPage, runs: [] }).mockRejectedValueOnce(new Error("offline"));
  expect(await locateRun("absent")).toBeNull();
  expect(find.mock.calls.at(-1)?.[0]).toEqual({ ids: ["absent"], limit: 1 });
  await expect(locateRun("absent")).rejects.toThrow("offline");
});
