import { cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { parseRunsFilter } from "@/components/obs/drawers/runs-filter";
import { api } from "@/lib/client/api";
import type { Run, SessionDetail, SessionSchedule } from "@/lib/client/types";
import { routeFor } from "@/lib/nav";
import { usePath } from "@/lib/router";
import { SessionPage } from "@/pages/sessions/session";
import { batchLabel, groupBatches, runsDaily, withMissedDays } from "@/pages/sessions/session/nights";
import { now, run, session, stubRuns } from "./finish-sessions-fixtures";

vi.mock("@/lib/client/api", () => import("./finish-sessions-api"));

const at = (date: number, hour: number, minute = 0) => +new Date(2026, 11, date, hour, minute);
const daily: SessionSchedule = {
  id: "sch", enabled: true, cron: "0 2 * * *", intervalSeconds: null, nextDueAt: at(18, 2), prompt: "Check inventory",
};

it.each([
  ["0 2 * * *", true], ["30 23 * * 1-5", true], ["*/15 * * * *", false], ["0 */6 * * *", false],
] as const)("classifies the cron %s as daily = %s", (cron, expected) => {
  expect(runsDaily([{ ...daily, cron }])).toBe(expected);
});

it("requires an enabled schedule and a 24-hour interval for interval jobs", () => {
  expect(runsDaily([{ ...daily, cron: null, intervalSeconds: 86_400 }])).toBe(true);
  expect(runsDaily([{ ...daily, cron: null, intervalSeconds: 3_600 }])).toBe(false);
  expect(runsDaily([{ ...daily, enabled: false }])).toBe(false);
  expect(runsDaily([])).toBe(false);
});

it("requires exactly one enabled schedule even if both schedules are daily", () => {
  const evening = { ...daily, id: "evening", cron: "0 20 * * *" };
  expect(runsDaily([daily, evening])).toBe(false);
  expect(runsDaily([{ ...evening, enabled: false }, daily])).toBe(true);
});

it("keeps gaps up to six hours together across midnight, counts each outcome and drops a truncated tail", () => {
  const start = at(15, 23);
  const end = at(16, 6);
  const next = at(16, 12) + 1;
  const runs = [
    run("waiting", end, { status: "input_required", costUsd: 0.25 }),
    run("done", start, { costUsd: 10 }),
    run("next", next, { costUsd: 2 }),
    run("running", at(16, 0), { status: "running", costUsd: 1 }),
    run("queued", at(16, 0), { status: "queued" }),
    run("failed", start + 1, { status: "failed", costUsd: 9 }),
    run("stopped", start + 2, { status: "cancelled" }),
  ];
  const newest = { start: next, end: next, runs: 1, failed: 0, stopped: 0, waiting: 0, running: 0, spend: 2 };
  expect(groupBatches(runs, false)).toEqual([
    newest, { start, end, runs: 6, failed: 1, stopped: 1, waiting: 1, running: 2, spend: 20.25 },
  ]);
  expect(groupBatches(runs, true)).toEqual([newest]);
});

it("fills missing local days across a month boundary and up to the last due day, newest first", () => {
  const batches = groupBatches([run("nov", +new Date(2026, 10, 29, 2)), run("dec", at(2, 2))], false);
  const lastDue = at(4, 2);
  const [newer, older] = batches.map(batch => ({ kind: "batch", batch }));
  const between = [newer, { kind: "missed", at: at(1, 2) }, { kind: "missed", at: +new Date(2026, 10, 30, 2) }, older];
  expect(withMissedDays(batches, { everyDay: true })).toEqual(between);
  expect(withMissedDays(batches, { everyDay: true, lastDue })).toEqual([
    { kind: "missed", at: lastDue }, { kind: "missed", at: at(3, 2) }, ...between,
  ]);
  expect(withMissedDays(batches, { everyDay: false, lastDue })).toEqual([newer, older]);
  expect(withMissedDays([], { everyDay: true, lastDue })).toEqual([]);
});

it.each([
  [17, 2, true, "Last night"], [16, 23, true, "Last night"], [17, 20, true, "Tonight"],
  [17, 11, false, "Today"], [16, 11, false, "Yesterday"], [13, 2, true, "Sun, Dec 13"],
] as const)("labels the batch at Dec %i, %i:00 (night = %s) as %s", (day, hour, night, label) => {
  expect(batchLabel(at(day, hour), at(17, 22), night)).toBe(label);
});

beforeEach(() => {
  vi.spyOn(Date, "now").mockReturnValue(now);
});

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  vi.resetAllMocks();
  history.replaceState(null, "", "/");
});

function stubJob(schedule: SessionSchedule, runs: Run[], live?: { id: string; startedAt: number; status: "running" | "input_required" }) {
  const job: SessionDetail = {
    ...session, key: "Inventory", createdAt: +new Date(2026, 10, 1),
    status: live ? "running" : "idle", activeRunId: live?.id ?? null,
    lastRun: live ? {
      ...live, sessionId: session.id, idempotencyKey: null, text: "", output: null, batchedInto: null,
      inputs: [], toolSteps: [], filesChanged: [], error: null, usage: { inputTokens: 0, outputTokens: 0, costUsd: 0, vmMs: 0 },
    } : null,
  };
  vi.mocked(api.getSession).mockResolvedValue(job);
  vi.mocked(api.listSessionSchedules).mockResolvedValue([schedule]);
  vi.mocked(api.listPendingInputs).mockResolvedValue(live?.status === "input_required" ? [{
    id: "input", runId: live.id, runStartedAt: live.startedAt, kind: "question",
    prompt: { question: "Which warehouse?" }, expiresAt: at(18, 12),
  }] : []);
  vi.mocked(api.listSessionEvents).mockResolvedValue([]);
  vi.mocked(api.listSessionRuns).mockResolvedValue([]);
  vi.mocked(api.getSessionHistory).mockResolvedValue({ messages: [], earlier: null });
  vi.mocked(api.followSession).mockImplementation(() => new Promise(() => {}));
  stubRuns(runs);

  // The Runs and Evals tabs still read through the original API.
  vi.stubGlobal("fetch", vi.fn(async (path: string) => {
    const base = "/console/v2/agents/s1";
    if (path === "/console/v2/evals/suggestions?agent=s1") return Response.json({ suggestions: [], nextCursor: null });
    if (path === base) return Response.json({ ...job, definition: null });
    if (path.startsWith(base + "/history")) return Response.json({ messages: [] });
    if (path === base + "/runs") return Response.json({
      runs: runs.map(r => ({ ...r, agentId: session.id, text: "Inventory checked", toolCalls: [], inputs: [] })),
    });
    throw new Error(`Unexpected request: ${path}`);
  }));
}

function openJob(...args: Parameters<typeof stubJob>) {
  history.replaceState(null, "", "/console/sessions/s1/runs");
  stubJob(...args);
  render(<SessionPage id={session.id} tab="runs" />);
}

it("opens a daily job on its nights and follows the Conversation and Evals links", async () => {
  function RoutedSession() {
    const route = routeFor(usePath(), { preview: true });
    return route.page === "session" && route.id ? <SessionPage id={route.id} tab={route.tab} /> : null;
  }
  history.replaceState(null, "", "/console/sessions/s1");
  vi.stubGlobal("scrollTo", vi.fn());
  stubJob(daily, [run("r1", at(17, 2))]);
  render(<RoutedSession />);
  const tabs = within(await screen.findByRole("navigation", { name: "Session" }));
  const current = () => tabs.getByRole("link", { current: "page" }).textContent;
  expect(current()).toBe("Runs");
  expect(screen.getByRole("columnheader", { name: "Night" })).toBeTruthy();
  expect(screen.queryByRole("button", { name: "Send to the agent" })).toBeNull();

  fireEvent.click(tabs.getByRole("link", { name: "Conversation" }));
  expect(location.pathname).toBe("/console/sessions/s1/conversation");
  expect(current()).toBe("Conversation");
  expect(await screen.findByRole("textbox", { name: "Talk to this agent." })).toBeTruthy();
  expect(screen.getByRole("button", { name: "Send to the agent" })).toBeTruthy();
  expect(screen.queryByRole("columnheader", { name: "Night" })).toBeNull();

  fireEvent.click(tabs.getByRole("link", { name: "Evals" }));
  expect(location.pathname).toBe("/console/sessions/s1/evals");
  expect(current()).toBe("Evals");
  expect(await screen.findByText("Suggested evals")).toBeTruthy();
  expect(fetch).toHaveBeenCalledWith("/console/v2/evals/suggestions?agent=s1", expect.anything());
  expect(screen.queryByRole("button", { name: "Send to the agent" })).toBeNull();
});

it("pages nights on a daily job and opens the session's runs for just the clicked batch", async () => {
  const runs = Array.from({ length: 28 }, (_, day) =>
    Array.from({ length: day === 0 ? 34 : 2 }, (_, i) => run(`r${day}-${i}`, at(17 - day, 2) + i * 60_000, {
      status: i === 0 ? "failed" : "completed", costUsd: i === 0 ? 12 : i === 1 ? 8.25 : 0,
    })),
  ).flat();
  openJob(daily, runs);
  const table = within(await screen.findByRole("table"));
  expect(table.getAllByRole("columnheader").map(cell => cell.textContent)).toEqual(["Night", "Runs", "Failed", "Spend"]);
  expect(screen.getByText("About 2 runs a night")).toBeTruthy();
  expect(screen.getByText("The 14 most recent nights. Open one to see its runs.")).toBeTruthy();
  const rows = table.getAllByRole("row");
  expect(rows).toHaveLength(15);
  const cells = within(rows[1]).getAllByRole("cell");
  expect(cells[0].textContent).toContain("Last night");
  expect(within(cells[0]).getByText("Started 2:00 AM today")).toBeTruthy();
  expect(cells.slice(1).map(cell => cell.textContent)).toEqual(["34", "1 · 2.9%", "$20.25"]);
  expect(cells[2].querySelector('[aria-hidden="true"].bg-destructive')).not.toBeNull();

  fireEvent.click(screen.getByRole("button", { name: "Show 14 more" }));
  expect(table.getAllByRole("row")).toHaveLength(29);
  expect(screen.getByText("All 28 nights. Open one to see its runs.")).toBeTruthy();
  expect(screen.queryByRole("button", { name: /Show .* more/ })).toBeNull();

  fireEvent.click(cells[2]);
  const value = new URLSearchParams(location.search).get("runs");
  expect(value).toBeTruthy();
  expect(parseRunsFilter(value!)).toEqual({ session: session.id, since: at(17, 2), until: at(17, 2) + 33 * 60_000 + 1 });
});

it.each([
  { kind: "cron", schedule: daily },
  { kind: "interval", schedule: { ...daily, cron: null, intervalSeconds: 86_400 } },
])("counts missed days in paging for a daily $kind job and leaves them inert", async ({ schedule }) => {
  openJob(schedule, [run("older", at(3, 2)), run("newer", at(16, 2, 1))]);
  const table = within(await screen.findByRole("table"));
  const rows = table.getAllByRole("row");
  expect(rows).toHaveLength(15);
  const missed = within(rows[1]);
  expect(missed.getByText("Last night").classList.contains("text-muted-foreground")).toBe(true);
  expect(missed.getByText("Didn't run")).toBeTruthy();
  expect(missed.queryByRole("button")).toBeNull();
  expect(missed.queryByRole("link")).toBeNull();
  expect(missed.getAllByRole("cell").slice(1).map(cell => cell.textContent)).toEqual(["–", "–", "–"]);
  fireEvent.click(missed.getByText("Last night"));
  expect(location.search).toBe("");
  expect(within(rows[2]).getByText("Started 2:01 AM")).toBeTruthy();
  expect(within(rows[3]).getByText("Tue, Dec 15")).toBeTruthy();
  expect(within(rows[3]).getByText("Didn't run")).toBeTruthy();
  expect(table.queryByText("Thu, Dec 3")).toBeNull();
  fireEvent.click(screen.getByRole("button", { name: "Show 1 more" }));
  expect(table.getByRole("button", { name: "Thu, Dec 3" })).toBeTruthy();
  expect(table.getAllByText("Didn't run")).toHaveLength(13);
  expect(screen.getByText("All 15 nights. Open one to see its runs.")).toBeTruthy();
});

it("skips missed rows for weekday-only schedules and dates a late start under Last night", async () => {
  openJob({ ...daily, cron: "30 23 * * 1-5", nextDueAt: at(17, 23, 30) }, [
    run("friday", at(11, 23, 30)), run("wednesday", at(16, 23, 30)),
  ]);
  const table = within(await screen.findByRole("table"));
  const rows = table.getAllByRole("row");
  expect(rows).toHaveLength(3);
  expect(table.queryByText("Didn't run")).toBeNull();
  expect(within(rows[1]).getByText("Last night")).toBeTruthy();
  expect(within(rows[1]).getByText("Started 11:30 PM yesterday")).toBeTruthy();
  expect(within(rows[2]).getByText("Started 11:30 PM")).toBeTruthy();
});

it("does not mark a night missed before it was due", async () => {
  openJob({ ...daily, cron: "30 23 * * *", nextDueAt: at(18, 23, 30) }, [run("last", at(16, 23, 30))]);
  const table = within(await screen.findByRole("table"));
  expect(table.queryByText("Didn't run")).toBeNull();
  expect(screen.getByText("1 night so far. Open it to see its runs.")).toBeTruthy();
});

it("lists stopped, waiting and running counts in order, with a muted zero for failures", async () => {
  openJob(daily, [
    run("stopped", at(17, 2), { status: "cancelled" }),
    run("waiting", at(17, 2, 1), { status: "input_required" }),
    run("running", at(17, 2, 2), { status: "running" }),
    run("queued", at(17, 2, 3), { status: "queued" }),
  ]);
  const table = within(await screen.findByRole("table"));
  const cells = table.getAllByRole("cell");
  expect(within(cells[0]).getByText("Started 2:00 AM today · 1 stopped · 1 waiting for an answer · 2 still running")).toBeTruthy();
  expect(cells[1].textContent).toBe("4");
  expect(within(cells[2]).getByText("0").classList.contains("text-muted-foreground")).toBe(true);
  expect(cells[2].querySelector('[aria-hidden="true"]')).toBeNull();
  expect(screen.getByText("1 night so far. Open it to see its runs.")).toBeTruthy();
});

it.each([
  { status: "input_required", indexed: false, words: "1 more waiting for an answer" },
  { status: "running", indexed: false, words: "1 more still running" },
  { status: "input_required", indexed: true, words: "1 waiting for an answer" },
  { status: "running", indexed: true, words: "1 still running" },
] as const)("shows a $status run once in its own batch (indexed=$indexed)", async ({ status, indexed, words }) => {
  const live = { id: "live", startedAt: at(17, 2, 3), status };
  const runs = [run("prior", at(16, 2, 1)), run("first", at(17, 2))];
  if (indexed) runs.push(run(live.id, live.startedAt, { status }));
  openJob(daily, runs, live);
  const table = within(await screen.findByRole("table"));
  const [, latest, prior] = table.getAllByRole("row");
  expect(within(latest).getByText(`Started 2:00 AM today · ${words}`)).toBeTruthy();
  expect(within(latest).getAllByRole("cell")[1].textContent).toBe(indexed ? "2" : "1");
  expect(within(prior).getByText("Started 2:01 AM")).toBeTruthy();
});

it("keeps an unindexed wait with the earlier batch it started in", async () => {
  openJob(daily, [run("prior", at(16, 2)), run("latest", at(17, 2), { status: "cancelled" })], {
    id: "waiting", startedAt: at(16, 2, 3), status: "input_required",
  });
  const [, latest, prior] = within(await screen.findByRole("table")).getAllByRole("row");
  expect(within(latest).getByText("Started 2:00 AM today · 1 stopped")).toBeTruthy();
  expect(within(prior).getByText("Started 2:00 AM · 1 more waiting for an answer")).toBeTruthy();
  expect(within(prior).getAllByRole("cell")[1].textContent).toBe("1");
});

it("keeps the individual Runs tab for a job that fires every six hours", async () => {
  openJob({ ...daily, cron: "0 */6 * * *" }, [run("r1", at(17, 6))]);
  expect(await screen.findByText("1 recent run")).toBeTruthy();
  expect(screen.getByRole("row", { name: "Open run: Inventory checked" })).toBeTruthy();
  expect(screen.getByRole("link", { name: "Conversation" }).getAttribute("href")).toBe("/console/sessions/s1/conversation");
  expect(screen.queryByRole("columnheader", { name: "Night" })).toBeNull();
});
