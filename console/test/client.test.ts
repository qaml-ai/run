import { act, cleanup, renderHook, waitFor } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import { useAgents } from "@/lib/client/agents";
import { api } from "@/lib/client/api";
import { useIssueCount } from "@/lib/client/issues";
import { useLimits } from "@/lib/client/limits";
import { useRuns } from "@/lib/client/runs";
import { useSessions } from "@/lib/client/sessions";
import type { Runs } from "@/lib/client/types";

vi.mock("@/lib/client/api", () => ({
  api: {
    listAgents: vi.fn(), listRuns: vi.fn(), listIssues: vi.fn(), listSessions: vi.fn(), useSessionIndex: vi.fn(), getLimits: vi.fn(),
  },
}));

afterEach(() => {
  cleanup();
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.resetAllMocks();
});

const window = { since: Date.UTC(2026, 11, 8), until: Date.UTC(2026, 11, 15) };

it("leaves the tab count undefined without a request", () => {
  const { result } = renderHook(() => useIssueCount(window, "support"));
  expect(result.current).toEqual({ data: undefined });
  expect(api.listIssues).not.toHaveBeenCalled();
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
