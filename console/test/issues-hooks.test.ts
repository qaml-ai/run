import { act, cleanup, renderHook, waitFor } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import { api } from "@/lib/client/api";
import { useIssueCount, useIssueDetail, useIssueList, useIssueRuns } from "@/lib/client/issues";
import { ApiError } from "@/lib/client/request";
import type { IssueGroup, IssueGroups } from "@/lib/client/types";

vi.mock("@/lib/client/api", async importOriginal => {
  const { api } = await importOriginal<typeof import("@/lib/client/api")>();
  return { api: { ...api, listIssueGroups: vi.fn(), getIssueDetail: vi.fn(), listIssueRuns: vi.fn() } };
});
afterEach(() => {
  cleanup();
  vi.useRealTimers();
  vi.resetAllMocks();
});

const days = ["2026-03-06", "2026-03-07", "2026-03-08", "2026-03-09", "2026-03-10", "2026-03-11", "2026-03-12"];
const day = (date: number, hour = 0) => +new Date(2026, 2, date, hour);
const bounds = { since: day(6), until: day(13) };
const common: IssueGroup = {
  source: "errors", key: "tool:timeout:lookup", layer: "tool", category: "timeout", toolName: "lookup",
  summary: "", errors: 3, runs: 2, people: 2, failedRuns: 1, finishedRuns: 1,
  daily: [1, 0, 1, 0, 0, 0, 0], firstSeen: day(6), lastSeen: day(8),
};
const page: IssueGroups = {
  groups: [
    common,
    { ...common, key: "other", daily: [0, 2, 0, 0, 0, 0, 0] },
    { ...common, key: "single", runs: 1, daily: [0, 0, 1, 0, 0, 0, 0] },
  ],
  truncated: false, freshnessLagMs: 5,
};
const empty: IssueGroups = { ...page, groups: [] };
const read = vi.mocked(api.listIssueGroups);

it("shares the whole range across subscribers, unmounts and picked days, including a clock change", async () => {
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(day(15));
  const pending = Promise.withResolvers<IssueGroups>();
  read.mockReturnValueOnce(pending.promise);
  const agent = "shared";
  const list = renderHook(() => useIssueList({ days, agent }));
  const count = renderHook(({ since, until }) => useIssueCount({ days: [...days], since, until }, agent), {
    initialProps: { since: day(8), until: day(9) },
  });
  expect(count.result.current.data).toBeUndefined();
  expect(read).toHaveBeenCalledTimes(1);
  expect(read.mock.calls[0][0]).toEqual({ ...bounds, buckets: days.map((_, i) => day(6 + i)), agent });
  list.unmount();
  expect(read.mock.calls[0][1]?.aborted).not.toBe(true);
  await act(async () => pending.resolve(page));
  expect(count.result.current.data).toBe(1);
  count.rerender({ since: day(9), until: day(9, 15) });
  expect(count.result.current.data).toBe(0);
  count.rerender(bounds);
  expect(count.result.current.data).toBe(2);
  const { result, rerender } = renderHook((pickedDay?: string) => useIssueList({ days, agent, pickedDay }));
  expect(result.current.data?.issues).toHaveLength(2);
  rerender(days[2]);
  expect(result.current.data?.issues).toMatchObject([{ runsShown: 1, runs: 2 }]);
  expect(result.current.data?.oneOffs).toHaveLength(1);
  expect(read).toHaveBeenCalledTimes(1);
});

it("derives days from half-open bounds and pads Today with six local midnights before the range", async () => {
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(day(10, 14));
  read.mockResolvedValue(page);
  const { result } = renderHook(() => useIssueCount({ since: day(10), until: day(10, 14) }, "today"));
  await waitFor(() => expect(result.current.data).toBe(2));
  expect(read.mock.calls[0][0]).toEqual({
    since: day(10), until: day(10, 14), buckets: [day(4), day(5), day(6), day(7), day(8), day(9), day(10)], agent: "today",
  });
  const list = renderHook(() => useIssueList({ days: ["2026-03-10"], agent: "today" }));
  expect(list.result.current.data?.rangeDays).toEqual(["2026-03-10"]);
  expect(list.result.current.data?.bucketDays).toEqual(["2026-03-04", "2026-03-05", ...days.slice(0, 5)]);
  expect(read).toHaveBeenCalledTimes(1);
});

it("refreshes all subscribers once after expiration and isolates different agents", async () => {
  vi.useFakeTimers();
  vi.setSystemTime(day(14));
  read.mockResolvedValueOnce(page).mockResolvedValueOnce(empty).mockResolvedValueOnce(empty);
  const list = renderHook(() => useIssueList({ days, agent: "poll" }));
  const count = renderHook(() => useIssueCount(bounds, "poll", { pollMs: 10_000 }));
  const other = renderHook(() => useIssueList({ days, agent: "other" }));
  await act(() => vi.advanceTimersByTimeAsync(59_999));
  expect(read).toHaveBeenCalledTimes(2);
  expect(list.result.current.data?.issues).toHaveLength(2);
  expect(count.result.current.data).toBe(2);
  expect(other.result.current.data?.issues).toHaveLength(0);
  await act(() => vi.advanceTimersByTimeAsync(1));
  expect(read).toHaveBeenCalledTimes(3);
  expect(count.result.current.data).toBe(0);
  expect(list.result.current.data?.issues).toHaveLength(0);
});

it("discards a late answer overtaken by a shared manual reload", async () => {
  const pending = Promise.withResolvers<IssueGroups>();
  read.mockReturnValueOnce(pending.promise).mockResolvedValueOnce(empty);
  const list = renderHook(() => useIssueList({ days, agent: "reload" }));
  const count = renderHook(() => useIssueCount({ ...bounds, days }, "reload"));
  await act(async () => list.result.current.reload());
  expect(count.result.current.data).toBe(0);
  await act(async () => pending.resolve(page));
  expect(count.result.current.data).toBe(0);
  expect(list.result.current.data?.issues).toHaveLength(0);
  expect(read).toHaveBeenCalledTimes(2);
});

it("shares a 503 without fabricating a count and retries on reload", async () => {
  const error = new ApiError(503, "Unavailable", "analytics_backend_unavailable");
  read.mockRejectedValueOnce(error).mockResolvedValueOnce(page);
  const list = renderHook(() => useIssueList({ days, agent: "down" }));
  await waitFor(() => expect(list.result.current).toMatchObject({ unavailable: true, error, loading: false }));
  const count = renderHook(() => useIssueCount({ ...bounds, days }, "down"));
  expect(count.result.current.data).toBeUndefined();
  expect(count.result.current.error).toBe(error);
  await act(async () => list.result.current.reload());
  expect(list.result.current.unavailable).toBe(false);
  expect(count.result.current.data).toBe(2);
  expect(read).toHaveBeenCalledTimes(2);
});

it("disables absent queries and surfaces unavailable details independently of runs", async () => {
  const error = new ApiError(503, "Unavailable", "analytics_backend_unavailable");
  vi.mocked(api.getIssueDetail).mockRejectedValue(error);
  vi.mocked(api.listIssueRuns).mockResolvedValue({ runs: [], truncated: false });
  const { result, rerender, unmount } = renderHook((enabled: boolean) => ({
    detail: useIssueDetail(enabled ? { ...bounds, issue: common } : undefined),
    runs: useIssueRuns(enabled ? { ...bounds, issues: [common] } : undefined),
  }), { initialProps: false });
  expect(api.getIssueDetail).not.toHaveBeenCalled();
  expect(api.listIssueRuns).not.toHaveBeenCalled();
  expect(result.current).toMatchObject({ detail: { loading: false, unavailable: false }, runs: { loading: false } });
  await act(async () => rerender(true));
  expect(result.current.detail).toMatchObject({ error, unavailable: true, loading: false });
  expect(result.current.runs.data).toEqual({ runs: [], truncated: false });
  unmount();
  expect(vi.mocked(api.listIssueRuns).mock.calls[0][1]?.aborted).toBe(true);
});
