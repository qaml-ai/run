import { afterEach, expect, it, vi } from "vitest";
import { api } from "@/lib/client/api";
import type { RunsSummary, SummaryQuery } from "@/lib/client/types";
import { readDays } from "@/pages/home/issues/failed-runs";

vi.mock("@/lib/client/api", () => ({ api: { summarizeRuns: vi.fn() } }));
afterEach(() => vi.resetAllMocks());

const day = (d: number) => +new Date(2026, 11, d);
function page(runs: number, groups: [string, number][], truncated = false) {
  return {
    truncated, totals: { runs }, groups: groups.map(([key, n]) => ({ key, runs: n })),
    scannedWindow: { since: 0, until: 0 },
  } as unknown as RunsSummary;
}

it("splits a window the runs index cut short at a local midnight and adds the halves", async () => {
  vi.mocked(api.summarizeRuns).mockImplementation(async (q: SummaryQuery) => {
    if (q.until - q.since > 2 * 86_400_000) return page(20_001, [], true);
    const first = new Date(q.since).getDate();
    return page(3, [[`2026-12-${String(first).padStart(2, "0")}`, 3]]);
  });
  const days = await readDays({ since: day(8), until: day(12), status: "failed" });
  expect(days && Object.fromEntries(days)).toEqual({ "2026-12-08": 3, "2026-12-10": 3 });
  for (const [q] of vi.mocked(api.summarizeRuns).mock.calls) {
    expect(new Date(q.since).getHours()).toBe(0);
    expect(q.status).toBe("failed");
  }
});

it("never turns a missing day split into zeros", async () => {
  vi.mocked(api.summarizeRuns).mockResolvedValue(page(226, []));
  expect(await readDays({ since: day(8), until: day(15) })).toBeNull();
});

it("keeps an empty window empty", async () => {
  vi.mocked(api.summarizeRuns).mockResolvedValue(page(0, []));
  expect(await readDays({ since: day(8), until: day(15) })).toEqual(new Map());
});

it("gives up on a single day the index can't read in full", async () => {
  vi.mocked(api.summarizeRuns).mockResolvedValue(page(20_001, [], true));
  expect(await readDays({ since: day(8), until: day(9) })).toBeNull();
});
