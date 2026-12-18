import { cleanup, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { IssueDrawer } from "@/components/obs/drawers/issue";
import { OpenIssuesSection } from "@/components/obs/open-issues";
import { api } from "@/lib/client/api";
import { ApiError } from "@/lib/client/request";
import type { IssueDetail, IssueGroup, IssueGroups, Issues, RunsSummary, SqlResult } from "@/lib/client/types";
import { useHomeState } from "@/lib/home-state";
import { buildIssueList } from "@/lib/issue-model";
import { IssuesTab } from "@/pages/home/issues";
import { countTicks, dayLabels } from "@/pages/home/issues/failed-chart";
import { IssueStateActions } from "@/pages/home/issues/state";

vi.mock("@/lib/client/api", async importOriginal => {
  const { api, columns } = await importOriginal<typeof import("@/lib/client/api")>();
  return {
    columns, api: {
      ...api, sql: vi.fn(), listIssueGroups: vi.fn(), getIssueDetail: vi.fn(), listIssueRuns: vi.fn(), summarizeRuns: vi.fn(), getLimits: vi.fn(), findRuns: vi.fn(async () => { throw new Error("no handoff index"); }),
      // Issue states load and say nothing: every issue is open.
      listIssues: vi.fn(async () => ({ issues: [], truncated: false })),
    },
  };
});

const now = +new Date(2026, 11, 14, 13, 5);
const day = (date: number, hour = 0) => +new Date(2026, 11, date, hour);
const group = (over: Partial<IssueGroup>): IssueGroup => ({
  key: "tool:timeout:create_refund", source: "errors", layer: "tool", category: "timeout", toolName: "create_refund",
  summary: "create_refund times out after 30s", firstSeen: day(10), lastSeen: now - 7 * 60_000,
  errors: 300, runs: 143, failedRuns: 141, finishedRuns: 2, people: 61, daily: [0, 0, 17, 22, 22, 27, 55], ...over,
});
const groups: IssueGroups = {
  groups: [
    group({}),
    group({
      key: "admission:queued", source: "queue", layer: "admission", category: "queued", toolName: "", summary: "",
      firstSeen: day(1), lastSeen: now - 4 * 3_600_000, errors: 412, runs: 412, failedRuns: 0, finishedRuns: 0, people: 74,
      daily: [54, 56, 58, 60, 66, 60, 58],
    }),
    group({
      key: "tool:tool_execution:update_address", category: "tool_execution", toolName: "update_address",
      summary: "update_address failed, but the agent said it worked", firstSeen: day(11), errors: 24, runs: 23,
      failedRuns: 0, finishedRuns: 23, people: 17, daily: [0, 0, 0, 4, 6, 6, 7],
    }),
    group({
      key: "model:provider_error", layer: "model", category: "provider_error", toolName: "", summary: "The provider was overloaded",
      firstSeen: day(2), errors: 26, runs: 26, failedRuns: 26, finishedRuns: 0, people: 23, daily: [5, 4, 3, 4, 4, 3, 3],
    }),
    group({
      key: "tool:not_found:get_order_status", category: "not_found", toolName: "get_order_status", summary: "",
      firstSeen: day(1), lastSeen: day(10), errors: 8, runs: 8, failedRuns: 8, finishedRuns: 0, people: 8,
      daily: [5, 3, 0, 0, 0, 0, 0],
    }),
    group({
      key: "tool:rate_limit:web_search", category: "rate_limit", toolName: "web_search", summary: "web_search: rate limited (429)",
      firstSeen: day(14, 9), lastSeen: day(14, 9), errors: 1, runs: 1, failedRuns: 1, finishedRuns: 0, people: 1,
      daily: [0, 0, 0, 0, 0, 0, 1],
    }),
  ],
  truncated: false, freshnessLagMs: 0,
};
const detail: IssueDetail = {
  agents: [{ agent: "support-agent", runs: 118 }, { agent: "returns-agent", runs: 25 }], models: [], failedRunSpend: 35.24,
  first: { runId: "run_first", sessionId: "s1", at: day(10, 9), agent: "support-agent", person: "ana@example.com", status: "failed", summary: "create_refund times out after 30s" },
  latest: { runId: "run_latest", sessionId: "s2", at: day(14, 12), agent: "returns-agent", person: "", status: "completed", summary: "" },
  calls: { okCalls: 319, failedCalls: 286, typicalMs: 9000, slowMs: 22000, failedTypicalMs: 30000, failedMinMs: 30000, failedMaxMs: 30100 },
  waits: null,
};
const summary = (runs: number, costUsd: number, days: Record<string, number> = {}) => ({
  totals: { runs, costUsd }, groups: Object.entries(days).map(([key, n]) => ({ key, runs: n, costUsd: 0 })),
  truncated: false, scannedWindow: { since: 0, until: 0 },
}) as unknown as RunsSummary;
const unavailable = () => new ApiError(503, "Unavailable", "analytics_backend_unavailable");

beforeEach(() => {
  vi.spyOn(Date, "now").mockReturnValue(now);
  vi.mocked(api.listIssueGroups).mockResolvedValue(groups);
  vi.mocked(api.getIssueDetail).mockResolvedValue(detail);
  vi.mocked(api.listIssueRuns).mockResolvedValue({
    runs: [{ runId: "run_one", sessionId: "s", issueKey: "tool:rate_limit:web_search", at: day(14, 9), agent: "catalog-writer", person: "", status: "failed", summary: "web_search: rate limited (429)" }],
    truncated: false,
  });
  failing({ "2026-12-12": 27, "2026-12-13": 41, "2026-12-14": 64 });
  vi.mocked(api.getLimits).mockResolvedValue({ tier: "pro", rateLimitRpm: 600, concurrentSessions: { busy: 2, limit: 10, queued: 0 } });
});
afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  vi.resetAllMocks();
  history.replaceState(null, "", "/console/");
});

// Each test reads its own agent, since the issue list is shared for a minute per range and agent.
function at(path: string) {
  history.replaceState(null, "", "/console/" + path);
}
function Issues() {
  return <IssuesTab state={useHomeState()} />;
}
function Overview() {
  return <OpenIssuesSection state={useHomeState()} />;
}
const titles = () => screen.getAllByRole("row").slice(1).map(row => within(row).queryAllByRole("button")[0]?.textContent);

it("lists issues by Recommended with their statuses, and names the picked day's runs", async () => {
  at("issues?agent=list");
  const view = render(<Issues />);
  expect(await screen.findByRole("button", { name: "61 people hit create_refund timeouts" })).toBeTruthy();
  expect(titles()).toEqual([
    "61 people hit create_refund timeouts", "17 people hit update_address errors", "74 people waited for a free slot",
    "23 people hit model provider errors", "8 people hit get_order_status not-found errors",
  ]);
  expect(screen.getAllByText("Escalating")).toHaveLength(2);
  expect(screen.getByText("Sorted by recommended: issues that came back or are growing first, then people affected, weighted by how fast each is growing.")).toBeTruthy();
  expect(screen.getByText("Quiet")).toBeTruthy();
  expect(screen.getByRole("columnheader", { name: "Runs" })).toBeTruthy();
  expect(screen.getByText("Failed runs a day")).toBeTruthy();
  expect(await screen.findByText("226")).toBeTruthy();
  expect(screen.getAllByText("same as the previous 7 days")).toHaveLength(2);
  expect(screen.getByText("3% of spend")).toBeTruthy();
  view.unmount();

  at("issues?agent=list&day=2026-12-12");
  render(<Issues />);
  expect(await screen.findByRole("columnheader", { name: "Runs, Dec 12" })).toBeTruthy();
  // The quiet issue had no runs that day.
  expect(titles()).not.toContain("8 people hit get_order_status not-found errors");
});

it("filters by kind and silent failures, clears filters and sorts", async () => {
  const user = userEvent.setup();
  at("issues?agent=filters");
  render(<Issues />);
  await screen.findByRole("button", { name: "61 people hit create_refund timeouts" });
  expect(screen.getByText("Silent failures").textContent).toBe("Silent failures 1");

  await user.click(screen.getByRole("button", { name: "All kinds" }));
  await user.click(await screen.findByRole("menuitemradio", { name: "Queued" }));
  expect(titles()).toEqual(["74 people waited for a free slot"]);
  expect(screen.getByText("Silent failures").textContent).toBe("Silent failures 0");

  await user.click(screen.getByRole("switch", { name: /Silent failures/ }));
  expect(screen.getByText("No issues match these filters.")).toBeTruthy();
  expect(screen.getByText(/Silent failures: runs that finished while something went wrong/)).toBeTruthy();
  await user.click(screen.getByRole("button", { name: "Clear filters" }));
  expect(titles()).toHaveLength(5);

  expect(screen.getByText("Silent failure")).toBeTruthy();
  await user.click(screen.getByRole("switch", { name: /Silent failures/ }));
  expect(titles()).toEqual(["17 people hit update_address errors"]);
  // Every row is one, so the detail line doesn't say so.
  expect(screen.queryByText("Silent failure")).toBeNull();
  expect(screen.getByText(/failed, but the agent said it worked/).parentElement!.textContent).toBe("Tool error · update_address failed, but the agent said it worked");
  await user.click(screen.getByRole("switch", { name: /Silent failures/ }));

  await user.click(screen.getByRole("button", { name: /Sort/ }));
  await user.click(await screen.findByRole("menuitemradio", { name: "Most runs" }));
  expect(titles()[0]).toBe("74 people waited for a free slot");
  expect(screen.getByText("Sorted by most runs: the most affected runs first.")).toBeTruthy();
});

it("keeps the chart when the analytics store is down and tries again", async () => {
  const user = userEvent.setup();
  vi.mocked(api.listIssueGroups).mockRejectedValueOnce(unavailable()).mockResolvedValue(groups);
  at("issues?agent=down");
  render(<Issues />);
  expect(await screen.findByText("Issues can't load right now")).toBeTruthy();
  expect(screen.getByText("They come from the analytics store, which isn't answering. The totals above are current.")).toBeTruthy();
  expect(screen.getByText("Failed runs a day")).toBeTruthy();
  expect(await screen.findByText("226")).toBeTruthy();
  await user.click(screen.getByRole("button", { name: "Try again" }));
  expect(await screen.findByRole("button", { name: "61 people hit create_refund timeouts" })).toBeTruthy();
});

it("says when there are no issues and still offers the one-offs", async () => {
  vi.mocked(api.listIssueGroups).mockResolvedValue({ ...groups, groups: groups.groups.slice(-1) });
  at("issues?agent=empty");
  render(<Issues />);
  expect(await screen.findByText("No issues in the last 7 days")).toBeTruthy();
  expect(screen.getByText("1 error happened in one run.")).toBeTruthy();
  expect(screen.queryByRole("button", { name: "All kinds" })).toBeNull();
});

it("reads the one-off runs only once they're asked for, and opens a run", async () => {
  const user = userEvent.setup();
  at("issues?agent=oneoffs");
  render(<Issues />);
  const see = await screen.findByRole("button", { name: "See them" });
  expect(api.listIssueRuns).not.toHaveBeenCalled();
  await user.click(see);
  expect(api.listIssueRuns).toHaveBeenCalledTimes(1);
  expect(vi.mocked(api.listIssueRuns).mock.calls[0][0]).toMatchObject({
    issues: [{ key: "tool:rate_limit:web_search", source: "errors", layer: "tool", category: "rate_limit", toolName: "web_search" }],
    agent: "oneoffs",
  });
  const run = await screen.findByRole("button", { name: /rate limited \(429\)/ });
  expect(run.textContent).toContain("catalog-writer · Today, 9:00 AM");
  await user.click(screen.getByRole("button", { name: "Hide" }));
  await user.click(screen.getByRole("button", { name: "See them" }));
  expect(api.listIssueRuns).toHaveBeenCalledTimes(1);
  await user.click(await screen.findByRole("button", { name: /rate limited \(429\)/ }));
  expect(new URLSearchParams(location.search).get("run")).toBe("run_one");
});

it("shows the top three open issues on Overview and links to all of them", async () => {
  at("?agent=overview");
  render(<Overview />);
  await screen.findByRole("button", { name: "61 people hit create_refund timeouts" });
  expect(titles()).toEqual([
    "61 people hit create_refund timeouts", "17 people hit update_address errors", "74 people waited for a free slot",
  ]);
  expect(screen.getByRole("link", { name: "All 5 open issues" }).getAttribute("href")).toBe("/console/issues?agent=overview");
});

it("says so on Overview when only quiet issues are left, or the store is down", async () => {
  vi.mocked(api.listIssueGroups).mockResolvedValueOnce({ ...groups, groups: [groups.groups[4]] });
  at("?agent=quiet");
  const view = render(<Overview />);
  expect(await screen.findByText("No open issues in the last 7 days.")).toBeTruthy();
  expect(screen.getByRole("link", { name: "Go to Issues" })).toBeTruthy();
  view.unmount();

  vi.mocked(api.listIssueGroups).mockRejectedValueOnce(unavailable());
  at("?agent=overview-down");
  render(<Overview />);
  expect(await screen.findByText(/Issues can't load right now./)).toBeTruthy();
  expect(screen.getByRole("button", { name: "Try again" })).toBeTruthy();
});

it("shows the issue drawer while loading, when unavailable and when not found", async () => {
  const user = userEvent.setup();
  const pending = Promise.withResolvers<IssueGroups>();
  vi.mocked(api.listIssueGroups).mockReturnValueOnce(pending.promise);
  at("issues?agent=drawer-loading&issue=x");
  const view = render(<IssueDrawer value="x" />);
  expect(screen.getByRole("heading", { name: "Issue" })).toBeTruthy();
  expect(document.querySelectorAll("[data-slot=skeleton]").length).toBeGreaterThan(0);
  view.unmount();

  vi.mocked(api.listIssueGroups).mockRejectedValueOnce(unavailable());
  at("issues?agent=drawer-down&issue=x");
  const down = render(<IssueDrawer value="x" />);
  expect(await screen.findByText(/This issue can't load right now./)).toBeTruthy();
  expect(screen.getByRole("button", { name: "Try again" })).toBeTruthy();
  down.unmount();

  at("issues?agent=drawer-missing&issue=nope");
  render(<IssueDrawer value="nope" />);
  expect(await screen.findByText(/This issue didn't happen in the last 7 days./)).toBeTruthy();
  await user.click(screen.getByRole("button", { name: "Show the last 30 days" }));
  expect(new URLSearchParams(location.search).get("range")).toBe("30d");
});

it("explains an error issue from its detail", async () => {
  at("issues?agent=drawer-refund&issue=tool%3Atimeout%3Acreate_refund");
  render(<IssueDrawer value="tool:timeout:create_refund" />);
  expect(await screen.findByRole("heading", { name: "61 people hit create_refund timeouts" })).toBeTruthy();
  expect(await screen.findByText("143 runs in the last 7 days: 141 failed, 2 finished anyway · $35.24 on failed runs")).toBeTruthy();
  expect(screen.getByText("First seen Dec 10 · last seen 7 min ago")).toBeTruthy();
  expect(screen.getByText(/286 of 605/).textContent).toBe(
    "286 of 605 create_refund calls timed out across 143 runs in the last 7 days, about 2 a run. A typical call takes 9s.",
  );
  expect(screen.getByText("All stopped at 30s")).toBeTruthy();
  expect(screen.getByText("Slowest 10% that finished")).toBeTruthy();
  expect(screen.getByRole("button", { name: /See 143 runs/ })).toBeTruthy();
  // Two plain rows, latest first. The latest has no summary of its own and no person: its agent, how it ended and when.
  const latest = screen.getByRole("button", { name: /^Latest/ });
  expect(latest.textContent).toBe("Latestreturns-agentFinished · Today, 12:00 PM");
  // The first one's summary is the issue's detail, already at the top, so it isn't repeated.
  expect(screen.getByRole("button", { name: /^First/ }).textContent).toBe("Firstana@example.com · support-agentFailed · Dec 10, 9:00 AM");
  expect(screen.getAllByText(/times out after 30s/)).toHaveLength(1);
  await userEvent.setup().click(latest);
  expect(new URLSearchParams(location.search).get("run")).toBe("run_latest");
  expect(screen.getAllByRole("link", { name: "support-agent" })[0].getAttribute("href")).toBe("/console/agents/support-agent");
  expect(vi.mocked(api.getIssueDetail).mock.calls[0][0]).toMatchObject({
    issue: { key: "tool:timeout:create_refund", source: "errors", toolName: "create_refund" }, agent: "drawer-refund",
  });
});

it("shows the queue's limit and what helps", async () => {
  vi.mocked(api.getIssueDetail).mockResolvedValue({
    ...detail, first: null, latest: null, calls: null, failedRunSpend: null, waits: { averageMs: 41_000, longestMs: 54_000 },
  });
  vi.mocked(api.listIssues).mockResolvedValueOnce({
    issues: [{ ...groups.groups[1], id: "iss_queue", state: "open", actor: "system", at: day(1), version: 1 }],
    truncated: false,
  } as unknown as Issues);
  at("issues?agent=drawer-queue&issue=admission%3Aqueued");
  render(<IssueDrawer value="admission:queued" />);
  expect(await screen.findByRole("heading", { name: "74 people waited for a free slot" })).toBeTruthy();
  expect(await screen.findByText("More sessions were busy than your limit of 10, so new runs waited for a free slot.")).toBeTruthy();
  expect(screen.getByRole("button", { name: "Mark as resolved" })).toBeTruthy();
  expect(screen.getByRole("button", { name: "More actions" })).toBeTruthy();
  expect(await screen.findByText(/412 runs waited in the last 7 days · average wait 41 sec · longest 54 sec/)).toBeTruthy();
  expect(screen.getByText("Raising your limit lets these runs start right away.")).toBeTruthy();
  expect(screen.getByRole("link", { name: "Raise your limit" }).getAttribute("href")).toBe("/console/settings/billing?from=limit");
  expect(screen.queryByText("Examples")).toBeNull();
  expect(screen.queryByText("What failed")).toBeNull();
});

it("counts the runs a handoff ended as handed off, not as finished", async () => {
  const recorded = (handedOff?: number) => ({
    handedOff, runs: [], total: 143, byStatus: { completed: 2, failed: 141, cancelled: 0 }, byAgent: {}, truncated: false,
    coverage: { truncated: false },
  }) as unknown as Awaited<ReturnType<typeof api.findRuns>>;
  vi.mocked(api.findRuns).mockResolvedValue(recorded(2));
  at("issues?agent=drawer-handoff&issue=tool%3Atimeout%3Acreate_refund");
  const first = render(<IssueDrawer value="tool:timeout:create_refund" />);
  expect(await screen.findByText("143 runs in the last 7 days: 141 failed, 2 handed off · $35.24 on failed runs")).toBeTruthy();
  expect(screen.queryByText(/finished anyway/)).toBeNull();
  expect(vi.mocked(api.findRuns)).toHaveBeenCalledWith(expect.objectContaining({ issue: "tool:timeout:create_refund", limit: 1 }), expect.anything());
  first.unmount();

  // One of the two completed on its own.
  vi.mocked(api.findRuns).mockResolvedValue(recorded(1));
  at("issues?agent=drawer-handoff-some&issue=tool%3Atimeout%3Acreate_refund");
  render(<IssueDrawer value="tool:timeout:create_refund" />);
  expect(await screen.findByText("143 runs in the last 7 days: 141 failed, 1 finished anyway, 1 handed off · $35.24 on failed runs")).toBeTruthy();
});

it("explains a failing tool call without timing bars", async () => {
  vi.mocked(api.getIssueDetail).mockResolvedValue({
    ...detail, calls: { okCalls: 40, failedCalls: 24, typicalMs: 1200, slowMs: 1240, failedTypicalMs: 900, failedMinMs: 300, failedMaxMs: 2000 },
  });
  at("issues?agent=drawer-silent&issue=tool%3Atool_execution%3Aupdate_address");
  render(<IssueDrawer value="tool:tool_execution:update_address" />);
  expect(await screen.findByRole("heading", { name: "17 people hit update_address errors" })).toBeTruthy();
  // About one call a run, and how long calls take only explains a timeout.
  expect((await screen.findByText(/24 of 64/)).textContent).toBe("24 of 64 update_address calls failed across 23 runs in the last 7 days.");
  expect(screen.queryByText("Typical call")).toBeNull();
  expect(screen.getByText(/^23 runs in the last 7 days: all finished anyway/)).toBeTruthy();
  // The status line reads like the list: status, silent, kind, then agents.
  const line = screen.getByText("Silent failure").parentElement!.textContent;
  expect(line).toMatch(/^Escalating·Silent failure·Tool error·support-agent·returns-agent$/);
});

it("keeps the slowest tenth out when it reads the same as a typical call", async () => {
  vi.mocked(api.getIssueDetail).mockResolvedValue({ ...detail, calls: { ...detail.calls!, slowMs: 9040 } });
  at("issues?agent=drawer-same&issue=tool%3Atimeout%3Acreate_refund");
  render(<IssueDrawer value="tool:timeout:create_refund" />);
  expect(await screen.findByText("Typical call")).toBeTruthy();
  expect(screen.queryByText("Slowest 10% that finished")).toBeNull();
});

it("shows one calm panel when there were no runs at all", async () => {
  vi.mocked(api.listIssueGroups).mockResolvedValue({ ...groups, groups: [] });
  vi.mocked(api.summarizeRuns).mockResolvedValue(summary(0, 0));
  at("issues?agent=no-runs");
  render(<Issues />);
  expect(await screen.findByText("No runs in the last 7 days")).toBeTruthy();
  expect(screen.getByText("When your agents run, failures that repeat show up here, grouped by cause.")).toBeTruthy();
  expect(screen.queryByText("Failed runs a day")).toBeNull();
  expect(screen.queryByText(/No issues/)).toBeNull();
});

it("leaves the change out when there were no failed runs either time", async () => {
  vi.mocked(api.listIssueGroups).mockResolvedValue({ ...groups, groups: [] });
  vi.mocked(api.summarizeRuns).mockImplementation(async query => query.status === "failed" ? summary(0, 0) : summary(9412, 1846.2));
  at("issues?agent=no-failed");
  render(<Issues />);
  expect(await screen.findByText("No issues in the last 7 days")).toBeTruthy();
  expect(screen.getByText("When a failure repeats or runs wait for a free slot, it shows up here, grouped by cause, with how many people it reached.")).toBeTruthy();
  const failed = (await screen.findByText("Failed runs")).parentElement!;
  await waitFor(() => expect(failed.textContent).toBe("Failed runs0"));
  expect(screen.queryByText(/same as/)).toBeNull();
});

it("marks only escalating and new issues, and mutes ongoing and quiet ones", async () => {
  at("issues?agent=marks");
  render(<Issues />);
  await screen.findByRole("button", { name: "61 people hit create_refund timeouts" });
  const square = (word: string) => screen.getAllByText(word)[0].querySelector("[aria-hidden]")!;
  expect(square("Escalating").className).toContain("bg-destructive");
  expect(square("Ongoing").className).not.toMatch(/bg-|border/);
  expect(square("Quiet").className).not.toMatch(/bg-|border/);
  expect(screen.getByText("Quiet").className).toContain("text-muted-foreground");
  expect(screen.getAllByText("Ongoing")[0].className).toContain("text-muted-foreground");
  expect(screen.getAllByText("Escalating")[0].className).not.toContain("text-muted-foreground");
});

it("renders no state actions for an issue the API keeps no state for", () => {
  const list = buildIssueList(groups, { rangeDays: [], bucketDays: [], now });
  const { container } = render(<IssueStateActions issue={list.issues[0]} />);
  expect(container.innerHTML).toBe("");
});

it("tops the chart at the lowest round value over the peak, with two or three gridlines", () => {
  expect(countTicks(64)).toEqual([0, 25, 50, 75]);
  expect(countTicks(51)).toEqual([0, 20, 40, 60]);
  expect(countTicks(6)).toEqual([0, 2, 4, 6]);
  expect(countTicks(1)).toEqual([0, 1, 2]);
  expect(countTicks(100)).toEqual([0, 50, 100]);
  expect(countTicks(1234)).toEqual([0, 500, 1000, 1500]);
});

it("labels every other day back from Today when crowded, and always Today and a picked day", () => {
  const shown = (count: number, options?: Parameters<typeof dayLabels>[1]) =>
    Array.from({ length: count }, (_, i) => i).filter(dayLabels(count, options));
  expect(shown(14)).toHaveLength(14);
  expect(shown(14, { crowded: true })).toEqual([1, 3, 5, 7, 9, 11, 13]);
  // A picked day takes its neighbours' room; one right before Today sits beside it.
  expect(shown(14, { crowded: true, picked: 10 })).toEqual([1, 3, 5, 7, 10, 13]);
  expect(shown(14, { crowded: true, picked: 12 })).toEqual([1, 3, 5, 7, 9, 12, 13]);
  expect(shown(30)).toEqual([0, 5, 10, 15, 20, 25, 29]);
  expect(shown(30, { picked: 12 })).toEqual([0, 5, 12, 15, 20, 25, 29]);
});

const two = (n: number) => String(n).padStart(2, "0");
/** Failed runs a day: 16 and 25 by turns over the 28 days before Dec 8, then `range` from Dec 8. */
function failedDays(range: Record<string, number>) {
  const days: Record<string, number> = {};
  for (let i = 0; i < 28; i++) {
    const date = new Date(2026, 10, 10 + i);
    days[`${date.getFullYear()}-${two(date.getMonth() + 1)}-${two(date.getDate())}`] = i % 2 ? 25 : 16;
  }
  return { ...days, ...range };
}
function failing(days: Record<string, number>) {
  vi.mocked(api.sql).mockResolvedValue({
    rows: Object.entries(days).map(([day, runs]) => ({ day, runs })), coverage: {},
  } as unknown as SqlResult<never>);
  vi.mocked(api.summarizeRuns).mockImplementation(async query => query.status === "failed" ? summary(226, 50.34, days) : summary(9412, 1846.2));
}

it("says how to pick a day and how to go back, and names the usual band while it shows", async () => {
  failing(failedDays({ "2026-12-12": 27, "2026-12-13": 41, "2026-12-14": 64 }));
  at("issues?agent=caption");
  const view = render(<Issues />);
  expect(await screen.findByText("Click a day to see its issues.")).toBeTruthy();
  // The key keeps the usual's room, so the other items don't move when the band comes and goes.
  expect(screen.getByText("Usual 16–25").getAttribute("aria-hidden")).toBe("true");
  view.unmount();

  at("issues?agent=caption&day=2026-12-12");
  const picked = render(<Issues />);
  expect(await screen.findByText("Click Dec 12 again to see all 7 days.")).toBeTruthy();
  expect(screen.getByText("Usual 16–25").getAttribute("aria-hidden")).toBe("false");
  picked.unmount();

  // Today is the whole range: there's no day to pick.
  at("issues?agent=caption&range=today");
  render(<Issues />);
  expect(await screen.findByText("Failed runs a day")).toBeTruthy();
  await screen.findByRole("button", { name: "61 people hit create_refund timeouts" });
  expect(screen.queryByText(/^Click /)).toBeNull();
});

it("keeps one Worth a look row per issue, the bigger outlier", async () => {
  failing({ "2026-12-10": 20, "2026-12-12": 27, "2026-12-13": 41, "2026-12-14": 64 });
  at("issues?agent=worth-same");
  render(<Issues />);
  const row = await screen.findByText(/27, 41 and 64 failed/);
  expect(row.textContent).toBe("27, 41 and 64 failed (usually none), mostly create_refund timeouts.");
  expect(screen.queryByText(/^20 failed/)).toBeNull();
  expect(screen.getAllByText("See issue")).toHaveLength(1);
});

it("reads a long stretch above usual as its length and its worst day", async () => {
  failing({ "2026-12-10": 20, "2026-12-11": 30, "2026-12-12": 27, "2026-12-13": 41, "2026-12-14": 64 });
  at("issues?agent=worth-long");
  render(<Issues />);
  const row = await screen.findByText(/days above usual/);
  expect(row.textContent).toBe("5 days above usual, up to 64 failed in a day (usually none), mostly create_refund timeouts.");
  expect(screen.getByText("Dec 10–Today")).toBeTruthy();
});
