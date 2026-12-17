import "./use-v2-client";
import { act, cleanup, render, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { App } from "@/main";

vi.mock("react-dom/client", () => ({ createRoot: () => ({ render: vi.fn() }) }));

const now = +new Date(2026, 11, 14, 13, 5);
const responses: Record<string, unknown> = {
  me: { name: "Maya", tenantId: "test", tenant: "test" },
  "me/v1-migration": { notice: null },
  billing: { balanceUsd: 12 },
  agents: { agents: [], failures24h: { agents: 0, runs: 0 } },
  definitions: { definitions: [{ slug: "support-agent", config: {} }] },
};
const goals = [
  { slug: "purchase", name: "Order paid", agent: "store", enabled: true, matcher: { kind: "tool_call", tool: "checkout" } },
  { slug: "signup", name: "Signed up", agent: null, enabled: true, matcher: { kind: "customer_event", event: "signup" } },
];

function summary(q: Record<string, string>) {
  const window = { since: +q.since, until: +q.until };
  const current = window.until === now - 1;
  const quiet = q.definitionSlug === "support-agent";
  const all = current ? { runs: 20, completed: 14 } : { runs: 12, completed: 6 };
  const conversions: Record<string, { eligibleRuns: number; convertedRuns: number }> = {
    purchase: { eligibleRuns: 12, convertedRuns: current ? 4 : 2 },
    signup: { eligibleRuns: all.runs, convertedRuns: current ? 9 : 2 },
  };
  const conversion = conversions[q.goal];
  const goalHits = quiet ? 0 : conversions.purchase.convertedRuns + conversions.signup.convertedRuns;
  const empty = { runs: 0, completed: 0, failed: 0, cancelled: 0, active: 0, goalHits: 0, distinctUsers: 0 };
  let totals;
  if (q.groupBy === "day") {
    totals = empty;
  } else if (q.goalHit === "false" && q.tool === "checkout") {
    totals = { ...empty, runs: 3, failed: 3, distinctUsers: 2 };
  } else if (q.goalHit === "true") {
    const runs = conversion?.convertedRuns ?? (current ? 10 : 4);
    totals = quiet ? empty : { ...empty, runs, completed: runs, goalHits, distinctUsers: 4 };
  } else {
    totals = {
      ...all, failed: 4, cancelled: 2, active: 0, goalHits, distinctUsers: 8,
      conversion: conversion && { goal: q.goal, ...conversion, convertedRuns: quiet ? 0 : conversion.convertedRuns },
    };
  }
  return {
    scope: { filters: {}, groupBy: q.groupBy }, window, scannedWindow: window, truncated: false, groups: [], totals,
    counts: { matchedRuns: totals.runs, distinctUsers: totals.distinctUsers },
  };
}

beforeEach(() => {
  localStorage.setItem("camelrun:setup:test", "skipped");
  vi.spyOn(Date, "now").mockReturnValue(now);
  // jsdom doesn't lay out the responsive chart.
  vi.spyOn(Element.prototype, "clientWidth", "get").mockReturnValue(640);
  vi.spyOn(Element.prototype, "clientHeight", "get").mockReturnValue(176);
});

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  localStorage.clear();
  sessionStorage.clear();
  history.replaceState(null, "", "/console/");
});

/**
 * Goals are counted over people with analytics SQL: one row a window for the headline and each goal (in the goals'
 * order; "Order paid" is scoped to the store session, so it has its own eligible people), and complete, empty daily
 * buckets for the chart.
 */
function people(statement: string) {
  const page = (rows: object[]) => Response.json({ rows, scope: { tables: ["runs", "outcomes"] }, coverage: { source: "iceberg", truncated: false } });
  if (statement.includes("CASE WHEN ts <")) return page([]);
  const current = statement.includes(new Date(now).toISOString());
  const quiet = statement.includes("'support-agent'");
  const reached = (n: number) => quiet ? 0 : n;
  return page([current
    ? { people: 8, reached: reached(4), reached_0: reached(2), eligible_0: 5, reached_1: reached(3) }
    : { people: 6, reached: reached(2), reached_0: reached(1), eligible_0: 4, reached_1: reached(1) }]);
}

function start(path: string, { noGoals, failTotalsOnce, issues, truncated }: {
  truncated?: "current" | "previous"; noGoals?: boolean; failTotalsOnce?: boolean; issues?: () => Promise<Response>;
} = {}) {
  vi.stubGlobal("fetch", vi.fn(async (url: string, init?: RequestInit) => {
    const target = new URL(url, location.origin);
    const route = target.pathname.replace("/console/v2/", "");
    const q = Object.fromEntries(target.searchParams);
    if (route in responses) return Response.json(responses[route]);
    const statement = route === "analytics/sql" ? String(JSON.parse(String(init?.body)).sql) : "";
    if (statement.includes(" AS reached")) return people(statement);
    if (route === "goals") return Response.json({ goals: noGoals ? [] : goals });
    if (route.startsWith("goals/")) {
      const goal = goals.find(g => route === "goals/" + g.slug);
      return goal ? Response.json(goal) : Response.json({ error: { code: "goal_not_found" } }, { status: 404 });
    }
    if (route === "runs/summary") {
      if (failTotalsOnce && q.groupBy === "model" && !q.goal && !q.goalHit) {
        failTotalsOnce = false;
        return Response.json({ error: { message: "Summary failed" } }, { status: 500 });
      }
      if (truncated === (+q.until === now - 1 ? "current" : "previous")) {
        const page = summary(q);
        return Response.json({ ...page, truncated: true, counts: { matchedRuns: 20_000 },
          totals: { ...page.totals, runs: 20_000, completed: 20_000, goalHits: 20_000,
            conversion: { goal: q.goal, eligibleRuns: 20_000, convertedRuns: 20_000 } } });
      }
      return Response.json(summary(q));
    }
    if (route === "analytics/sql") return Response.json({ rows: [], scope: { tables: [] }, coverage: {} });
    if (route === "runs") {
      const stuck = q.goalHit === "false";
      const run = {
        runId: stuck ? "miss" : "hit", userId: stuck ? "Jo" : "Sam", status: stuck ? "failed" : "completed",
        agentId: "ticket", definitionSlug: "store", failedTools: stuck ? ["checkout"] : [],
        startedAt: now - 60_000, durationMs: 500, costUsd: 0.02,
      };
      return Response.json({ scope: { filters: {} }, runs: [run], count: 1 });
    }
    if (route === "analytics/sql") {
      const { sql } = JSON.parse(String(init.body));
      const group = sql.includes("FROM errors") && sql.includes("AS finished_runs");
      if (group && issues) return issues();
      const error = (tool: string, category: string, people: number, quiet = false) => ({
        issue_key: `tool:${category}:${tool}`, layer: "tool", tool_name: tool, category, people,
        runs: people + 1, errors: people + 1, failed_runs: people + 1, finished_runs: 0,
        first_ts: new Date(2026, 11, 8).toISOString(),
        last_ts: new Date(quiet ? +new Date(2026, 11, 8) : now - 60_000).toISOString(),
        d0: quiet ? people + 1 : 1, d1: 0, d2: 0, d3: 0, d4: 0, d5: 0, d6: quiet ? 0 : people,
      });
      // A quiet issue ranks lower in Issues, but reached the most people for this goal's tool.
      const rows = group ? [
        error("refund", "timeout", 8), error("checkout", "timeout", 2), error("checkout", "auth", 1),
        error("checkout", "tool_execution", 4, true), error("checkout", "rate_limit", 3),
      ] : [];
      return Response.json({ scope: { tables: group ? ["errors"] : [] }, coverage: {}, truncated: false, rows });
    }
    throw new Error("Unexpected request " + url);
  }));
  history.replaceState({ consoleIndex: 0 }, "", "/console/" + path);
  localStorage.setItem("camelrun.preview:test", "new-console");
  return render(<App />);
}

it("shows how runs ended and opens the failed runs", async () => {
  const user = userEvent.setup();
  start("outcomes");
  // The first test also waits for the shell's lazy chunks.
  await screen.findByText("20 runs in the last 7 days", undefined, { timeout: 5000 });
  expect(screen.getByRole("heading", { name: "How runs ended" })).toBeTruthy();
  expect(screen.getByRole("button", { name: "Completed 14 70.0% of runs" })).toBeTruthy();
  expect(screen.getByRole("button", { name: "Stopped 2 10.0% of runs" })).toBeTruthy();
  await user.click(screen.getByRole("button", { name: "Failed 4 20.0% of runs" }));
  const runs = new URLSearchParams(location.search).get("runs");
  expect(new URLSearchParams(runs ?? "").get("status")).toBe("failed");
});

it("measures each goal over people, and opens the clicked row by slug", async () => {
  const user = userEvent.setup();
  start("outcomes");
  const table = within(await screen.findByRole("table"));
  expect(screen.getByRole("heading", { name: "People who reached a goal" })).toBeTruthy();
  // The range's share, with who it's out of and its change, under the range's own name.
  await screen.findByText("4 of 8 people in the last 7 days, up from 33% in the previous 7 days");
  expect(screen.getByText("Reached a goal at least once")).toBeTruthy();
  expect(screen.getByText("50%")).toBeTruthy();
  const headers = table.getAllByRole("columnheader").map(cell => cell.textContent);
  const values = (row: HTMLElement) => Object.fromEntries(
    within(row).getAllByRole("cell").map((cell, i) => [headers[i], cell.textContent]),
  );
  const paid = table.getByRole("row", { name: /Order paid/ });
  // The goals apply to different people (one is scoped to a session), so each row names its own.
  expect(values(paid)).toMatchObject({ Goal: "Order paid", People: "5", Reached: "2", Share: "40%" });
  expect(values(table.getByRole("row", { name: /Signed up/ }))).toMatchObject({
    Goal: "Signed up", People: "8", Reached: "3", Share: "38%",
  });
  expect(screen.getByText(/^Each share is out of the people a goal applies to/)).toBeTruthy();
  await user.click(paid);
  expect(new URLSearchParams(location.search).get("goal")).toBe("purchase");
});

it("says where goals are set and links to how they work when there are no enabled goals", async () => {
  start("outcomes", { noGoals: true });
  await screen.findByText("No goals yet. Goals are set with the API or your coding tool");
  const link = screen.getByRole("link", { name: "How goals work (opens in a new tab)" });
  expect(link.getAttribute("href")).toBe("https://github.com/qaml-ai/run/blob/main/docs/guides/mcp-server.md#end-users-goals-and-customer-events");
  expect(link.getAttribute("target")).toBe("_blank");
});

it("hides the chart when the selected agent reached no goals in either period", async () => {
  start("outcomes?agent=support-agent");
  await screen.findByText(/^support-agent didn't reach any of your \d+ goals in the last 7 days\.$/);
  expect(screen.queryByRole("heading", { name: "People who reached a goal" })).toBeNull();
});

it("keeps the goals table available while retrying a failed runs summary", async () => {
  const user = userEvent.setup();
  start("outcomes", { failTotalsOnce: true });
  const error = await screen.findByText("Couldn't load how runs ended.");
  const table = within(await screen.findByRole("table"));
  expect(table.getByRole("row", { name: /Order paid/ })).toBeTruthy();
  await user.click(within(error).getByRole("button", { name: "Try again" }));
  await screen.findByText("20 runs in the last 7 days");
});

it("shows the goal's reach, failed tool attempts and related issue in the drawer", async () => {
  start("outcomes?goal=purchase");
  const drawer = within(await screen.findByRole("dialog", { name: "Order paid" }));
  await drawer.findByText("4 runs reached it in the last 7 days.");
  expect(drawer.getByText(/of (all|the) 12 runs/)).toBeTruthy();
  expect(drawer.getByRole("heading", { name: "When checkout failed" })).toBeTruthy();
  expect(drawer.getByText(/^In 3 runs that didn't reach it/).textContent).toContain("In 3 runs that didn't reach it, checkout was called and failed");
  const parts = await drawer.findAllByText(/^Tracked in Issues:/);
  expect(parts.map(part => within(part).getByRole("button").textContent)).toEqual([
    "4 people hit checkout errors", "3 people hit checkout rate limits", "2 people hit checkout timeouts",
  ]);
  for (const part of parts) expect(within(part).getByText("checkout", { selector: "code" })).toBeTruthy();
  await userEvent.click(drawer.getByRole("button", { name: "See the 4 runs" }));
  const filter = new URLSearchParams(new URLSearchParams(location.search).get("runs")!);
  expect(Object.fromEntries(filter)).toEqual({
    since: String(+new Date(2026, 11, 8)), until: String(now), session: "store", goal: "purchase", goalHit: "true",
  });
  await screen.findByRole("dialog", { name: "4 runs reached purchase in the last 7 days" });
});

it.each([["See all 3", "false"], ["See the 4 runs", "true"]])("keeps the goal session in %s", async (name, hit) => {
  start("outcomes?goal=purchase");
  const drawer = within(await screen.findByRole("dialog", { name: "Order paid" }));
  await userEvent.click(await drawer.findByRole("button", { name }));
  const filter = new URLSearchParams(new URLSearchParams(location.search).get("runs")!);
  expect(Object.fromEntries(filter)).toMatchObject({ session: "store", goal: "purchase", goalHit: hit });
  const table = within(await screen.findByRole("table"));
  expect(await table.findByRole("button", { name: hit === "true" ? "Sam" : "Jo" })).toBeTruthy();
  const requests = vi.mocked(fetch).mock.calls.map(([url]) => new URL(String(url), location.origin));
  const list = requests.findLast(url => url.pathname === "/console/v2/runs");
  expect(Object.fromEntries(list!.searchParams)).toMatchObject({ agent: "store", goal: "purchase", goalHit: hit });
});

it("keeps the failed tool section without an issue line when analytics is unavailable", async () => {
  const pending = Promise.withResolvers<Response>();
  const issues = vi.fn(() => pending.promise);
  // Issue reads are shared for a minute per range and agent. Use a fresh scope for the outage.
  start("outcomes?goal=purchase&range=today", { issues });
  const drawer = within(await screen.findByRole("dialog", { name: "Order paid" }));
  await drawer.findByRole("heading", { name: "When checkout failed" });
  expect(issues).toHaveBeenCalled();
  await act(async () => pending.resolve(Response.json({
    error: { code: "analytics_backend_unavailable", message: "Unavailable" },
  }, { status: 503 })));
  expect(drawer.getByRole("heading", { name: "When checkout failed" })).toBeTruthy();
  expect(drawer.queryByText(/Tracked in Issues/)).toBeNull();
  expect(drawer.getByText(/^In 3 runs that didn't reach it/).textContent).toContain("checkout was called and failed, for 2 people.");
});

it("explains a missing goal in the drawer", async () => {
  start("outcomes?goal=deleted");
  const drawer = within(await screen.findByRole("dialog", { name: "Goal" }));
  await drawer.findByText("This goal no longer exists.");
});

it("withholds clipped 20,000-of-25,000 rates in runs ended and the goal drawer", async () => {
  start("outcomes?goal=purchase", { truncated: "current" });
  await screen.findByText("How runs ended can't be measured for this range.");
  const dialog = await screen.findByRole("dialog", { name: "Order paid" });
  await within(dialog).findByText("This goal's rate can't be measured for this range.");
  expect(dialog.textContent).not.toMatch(/100\.0%|20,000|up from|down from/);
  expect(screen.getByText("How runs ended can't be measured for this range.").textContent).not.toMatch(/20,000/);
});

it("never compares the goal drawer's figures against a clipped period", async () => {
  start("outcomes?goal=purchase", { truncated: "previous" });
  const dialog = await screen.findByRole("dialog", { name: "Order paid" });
  await within(dialog).findByText(/The change can't be measured for this range/);
  expect(dialog.textContent).not.toMatch(/20,000|up from|down from/);
});
