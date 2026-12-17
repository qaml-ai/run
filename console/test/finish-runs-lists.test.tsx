import { cleanup, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterAll, afterEach, beforeEach, expect, it, vi } from "vitest";
import { DrawerHost } from "@/components/obs/drawer-host";
import { api } from "@/lib/client/api";
import type { RecordedRun, RunStatus } from "@/lib/client/types";
import { RunList } from "@/pages/home/outcomes/run-list";
import { waitForDrawerFocus } from "./drawer-fixtures";

vi.mock("@/lib/client/api", async importOriginal => {
  const { selectApi } = await importOriginal<typeof import("@/lib/client/api")>();
  return selectApi(true);
});

const now = +new Date(2026, 11, 14, 13);
const since = +new Date(2026, 11, 8);
const email = "sam@example.com";
const question = "Please help with this refund.";
const issue = "tool:timeout:refund";
const issueTitle = "2 people hit refund timeouts";

function row(id: string, hours: number, status: RunStatus, title: string | null | undefined, handedOff?: boolean, sessionId = "order") {
  const startedAt = now - hours * 3_600_000;
  return {
    id, runId: id, sessionId, agent: "support", personId: "sam", actor: email, startedAt, endedAt: startedAt + 1500,
    status, title, handedOff, failedTools: id === "transfer" ? ["refund"] : [], durationMs: 1500, costUsd: .02,
  };
}
const transfer = row("transfer", 1, "completed", question, true);
const another = row("another", 2, "completed", "Talk to a person", true);
const plain = row("plain", 3, "completed", null, false);
const failed = row("failed", 4, "failed", "What is my balance?", undefined, "balance");
const stopped = row("stopped", 5, "cancelled", "Wrong order");
const rows = [transfer, another, plain, failed, stopped];

beforeEach(() => { vi.spyOn(Date, "now").mockReturnValue(now); });
afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  history.replaceState(null, "", "/console/");
});
afterAll(waitForDrawerFocus);

function index(data = rows, echo = true) {
  const requests: URL[] = [];
  vi.stubGlobal("fetch", async (url: string, init: RequestInit) => {
    const target = new URL(url, location.origin);
    requests.push(target);
    const path = target.pathname.replace("/console/v3/", "");
    const q = Object.fromEntries(target.searchParams);
    if (path === "me") return Response.json({ name: "Maya" });
    if (path === "agents") return Response.json({ agents: [{ slug: "support", config: {} }] });
    if (path === "people/sam") return Response.json({ id: "sam", aliases: [email], firstSeen: since });
    if (path.endsWith("/history")) return Response.json({ messages: [], nextBefore: null });
    if (path.startsWith("sessions/")) {
      const id = path.split("/")[1];
      const last = data.find(run => run.sessionId === id)!;
      return Response.json({
        id, state: "idle", agent: last.agent,
        lastRun: { ...last, inputs: [], toolCalls: [], usage: { costUsd: last.costUsd } },
      });
    }
    if (path === "analytics/sql") {
      const { sql } = JSON.parse(String(init.body));
      const errors = sql.includes("FROM errors");
      return Response.json({
        coverage: {}, scope: { tables: [errors ? "errors" : "admission_events"] },
        rows: errors ? [{
          issue_key: issue, layer: "tool", category: "timeout", tool_name: "refund",
          first_ts: new Date(since).toISOString(), last_ts: new Date(now - 5000).toISOString(),
          runs: 4, people: 2, failed_runs: 1, finished_runs: 3, errors: 4, d0: 1, d1: 0, d2: 0, d3: 0, d4: 0, d5: 0, d6: 3,
        }] : [],
      });
    }
    if (path === "runs" || path === "runs/summary") {
      const filter = echo && q.handedOff !== undefined ? q.handedOff === "true" : undefined;
      const scope = { filters: { handedOff: filter } };
      const runs = data.filter(run => (!q.status || run.status === q.status) &&
        (filter === undefined || run.handedOff === filter));
      if (path === "runs") return Response.json({ scope, runs, count: runs.length, nextCursor: null });
      const window = { since: +q.since, until: +q.until };
      const count = (status: string) => runs.filter(run => run.status === status).length;
      const totals = { runs: runs.length, failed: count("failed"), completed: count("completed"), cancelled: count("cancelled"), active: 0 };
      return Response.json({ scope, window, scannedWindow: window, counts: {}, groups: [], totals, truncated: false });
    }
    throw new Error("Unexpected request " + url);
  });
  return (path: string) => requests.filter(r => r.pathname === "/console/v3/" + path).map(r => Object.fromEntries(r.searchParams));
}

function show(filter = `since=${since}&until=${now}`, previousDrawerTitle?: string) {
  history.replaceState({ consoleIndex: 0, previousDrawerTitle }, "", "/console/issues?runs=" + encodeURIComponent(filter));
  render(<DrawerHost />);
}

async function statuses() {
  // Wait for the sheet's initial focus before opening a menu in its portal.
  await waitFor(() => expect(document.activeElement?.getAttribute("data-slot")).toBe("sheet-body"), { timeout: 3000 });
  await userEvent.click(screen.getByRole("button", { name: "All statuses" }));
  return within(await screen.findByRole("menu"));
}

it.each([
  ["Handed off 2", "true", [`“${question}”`, "“Talk to a person”"]],
  ["Completed 1", "false", [email]],
] as const)("splits completed runs and requests only %s from both index endpoints", async (choice, handedOff, names) => {
  const queries = index();
  show();
  // The first list also waits for DrawerHost to load the runs drawer.
  await screen.findByText("1 failed · 1 completed · 2 handed off · 1 stopped", undefined, { timeout: 5000 });
  expect(queries("runs/summary")).toContainEqual({
    since: String(since), until: String(now - 1), groupBy: "model", handedOff: "true",
  });
  const table = within(await screen.findByRole("table"));
  const first = table.getByRole("button", { name: `“${question}”` }).closest("tr")!;
  expect(within(first).getByText(email + " · refund failed before the handoff")).toBeTruthy();
  expect(within(first).getByText("Handed off")).toBeTruthy();
  expect(table.getByRole("button", { name: email }).dataset.run).toBe("plain");
  const menu = await statuses();
  await userEvent.click(menu.getByRole("menuitemradio", { name: choice }));
  await screen.findByRole("button", { name: "Clear filters" });
  for (const endpoint of ["runs", "runs/summary"]) {
    expect(queries(endpoint).at(-1)).toMatchObject({ status: "completed", handedOff });
  }
  const filtered = within(await screen.findByRole("table"));
  expect(filtered.getAllByRole("button").map(b => b.textContent)).toEqual(names);
});

it("does not turn the entire index into handoffs when the summary ignores the filter", async () => {
  const queries = index(rows.map(run => ({ ...run, handedOff: undefined })), false);
  show();
  await screen.findByText("1 failed · 3 completed · 1 stopped");
  expect(queries("runs/summary").some(q => q.handedOff === "true")).toBe(true);
  const menu = await statuses();
  expect(menu.getByRole("menuitemradio", { name: "Completed 3" })).toBeTruthy();
  expect(menu.queryByRole("menuitemradio", { name: /Handed off/ })).toBeNull();
});

it("explains a handoff-only list once and omits both the status column and menu", async () => {
  const queries = index();
  show("handedOff=true");
  await screen.findByRole("dialog", { name: "2 runs handed off in the last 7 days" });
  expect(screen.getByText("Each ended with the agent's handoff tool, which passed the person to your team.")).toBeTruthy();
  const table = within(await screen.findByRole("table"));
  expect(table.getAllByRole("button")).toHaveLength(2);
  expect(table.queryByRole("columnheader", { name: "Status" })).toBeNull();
  expect(screen.queryByRole("button", { name: "All statuses" })).toBeNull();
  expect(queries("runs")[0]).toMatchObject({ handedOff: "true" });
});

it("keeps the person link distinct from a titled handoff in a goal's sample runs", async () => {
  const longTitle = "🐪".repeat(120);
  index([{ ...transfer, title: longTitle }, plain]);
  const { runs } = await api.listRuns({ since, until: now });
  history.replaceState({ consoleIndex: 0 }, "", "/console/outcomes?goal=refund");
  render(<RunList runs={runs} total={2} now={now} onAll={vi.fn()} />);
  const name = screen.getByText(`“${longTitle}…”`);
  const first = within(name.closest("tr")!);
  expect(first.getByText("Handed off")).toBeTruthy();
  await userEvent.click(first.getByRole("button", { name: email }));
  expect(location.search).toBe("?person=sam");
  await userEvent.click(name);
  expect(location.search).toBe("?run=transfer");
});

function person(data: typeof rows) {
  const queries = index(data);
  history.replaceState({ consoleIndex: 0 }, "", "/console/issues?person=sam");
  render(<DrawerHost />);
  return queries;
}

const stats = () => screen.getAllByRole("term").map(t => [t.textContent, t.nextElementSibling?.textContent]);

it("shows a person's known handoffs and latest session results without fetching history for titles or nulls", async () => {
  const queries = person(rows);
  const sessions = within(await screen.findByRole("region", { name: "Their sessions" }));
  expect(stats()).toEqual([["Sessions", "2"], ["Runs", "5"], ["Handed off", "2"], ["Failed", "1"]]);
  const order = (await sessions.findByText(`“${question}”`)).closest("li")!;
  expect(order.textContent).toContain("Idle·last run 1 hr ago·Handed off");
  const balance = sessions.getByText("“What is my balance?”").closest("li")!;
  expect(balance.textContent).toContain("Idle·last run 4 hr ago·Failed");
  const table = within(screen.getByRole("table"));
  expect(table.getByText("refund failed before the handoff")).toBeTruthy();
  expect(table.getByRole("button", { name: `“${question}”` })).toBeTruthy();
  expect(table.queryByText(email, { exact: false })).toBeNull();
  expect(queries("runs")[0]).toMatchObject({ personId: "sam" });
  expect(queries("sessions/order/history")).toEqual([]);
  expect(queries("sessions/balance/history")).toEqual([]);
});

it("falls back to tool failures if even one completion is unknown and reads only sessions missing titles", async () => {
  const queries = person([transfer, plain, { ...another, handedOff: undefined, title: undefined, sessionId: "old" }]);
  await screen.findByRole("table");
  expect(stats()).toEqual([["Sessions", "2"], ["Runs", "3"], ["Failed", "0"], ["Failed along the way", "1"]]);
  await waitFor(() => expect(queries("sessions/old/history")).toHaveLength(1));
  expect(queries("sessions/order/history")).toEqual([]);
});

// The stand-in exposes the recorded counts and row flags, but the SQL adapter doesn't supply them yet.
function recorded(handedOff: number) {
  index();
  const runs: RecordedRun[] = [transfer, another, plain, failed].map((run, i) => ({
    id: run.id, sessionId: run.sessionId, personId: run.personId, agent: run.agent, actor: run.actor,
    startedAt: run.startedAt, endedAt: run.endedAt, costUsd: run.costUsd, durationMs: run.durationMs,
    status: run === failed ? "failed" : "completed", handedOff: i < handedOff, failedTools: run.failedTools,
    model: "test", configHash: "abc", errorCode: null, errorCategory: null, errorSummary: null,
  }));
  return vi.spyOn(api, "findRuns").mockImplementation(async q => {
    const matching = runs.filter(r => !q.status || q.status.includes(r.status));
    return {
      runs: matching.slice(0, q.limit), total: matching.length, handedOff,
      byStatus: { completed: 3, failed: 1, cancelled: 0 }, byAgent: { support: matching.length }, truncated: false,
      coverage: {
        source: "iceberg", dataStartAt: null, freshnessLagMs: 0, queueDepth: 0, deliveryFailures: 0, deliveryDrops: 0,
        sampled: false, truncated: false, pipelineConfigured: null,
        costs: { pendingCount: 0, unresolvedCount: 0, estimatedCount: 0, unpricedCount: 0, estimatedNote: "", openrouterPricingUrl: "" },
      },
    };
  });
}

it.each([
  [1, "1 failed · 2 completed · 1 handed off", "Completed or handed off"],
  [3, "1 failed · 3 handed off", "Handed off"],
] as const)("separates %i recorded handoffs but filters all completions together", async (count, breakdown, label) => {
  const find = recorded(count);
  show("calledTool=refund");
  await screen.findByText(breakdown);
  const menu = await statuses();
  expect(menu.getAllByRole("menuitemradio")).toHaveLength(3);
  await userEvent.click(menu.getByRole("menuitemradio", { name: label + " 3" }));
  await screen.findByRole("button", { name: "Clear filters" });
  const [query] = find.mock.calls.at(-1)!;
  expect(query).toMatchObject({ calledTool: "refund", status: ["completed"] });
  expect(query).not.toHaveProperty("handedOff");
  expect(within(await screen.findByRole("table")).getAllByRole("button")).toHaveLength(3);
});

it("leaves the issue name to the back link when it already names the issue", async () => {
  recorded(1);
  show("issue=" + issue, issueTitle);
  const heading = await screen.findByRole("heading", { name: "4 runs in the last 7 days" });
  expect(screen.getByRole("button", { name: issueTitle })).toBeTruthy();
  expect(heading.previousElementSibling).toBeNull();
});

it("labels the recorded handoff and its failed tool consistently with the breakdown", async () => {
  recorded(1);
  show("calledTool=refund");
  await screen.findByText("1 failed · 2 completed · 1 handed off");
  const table = within(await screen.findByRole("table"));
  const first = table.getAllByRole("button", { name: email })[0];
  expect(first.dataset.run).toBe("transfer");
  const row = within(first.closest("tr")!);
  expect(row.getByRole("cell", { name: "Handed off" })).toBeTruthy();
  expect(row.getByText("refund failed before the handoff")).toBeTruthy();
});
