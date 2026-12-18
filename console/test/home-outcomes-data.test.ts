import "./use-v2-client";
import { createRequire } from "node:module";
import { cleanup, renderHook, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { Goal } from "@/lib/client/types";
import { rangeWindow } from "@/lib/home-state";
import {
  readDaily, readEnded, readGoalDetail, readGoalRows, readNewPeople, readToolIssues, useGoalDetail, useToolIssues,
} from "@/pages/home/outcomes/data";
import {
  countChangeWords, formatRate, goalHow, periodWords, rateChange, rateChangeWords, runsValue, thenWords, vsWords, wordsText,
} from "@/pages/home/outcomes/words";

const fetcher = vi.fn<(url: string, init: RequestInit) => Promise<Response>>();
beforeEach(() => { vi.stubGlobal("fetch", fetcher); });
afterEach(() => {
  cleanup();
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
  fetcher.mockReset();
});

type Query = Record<string, string>;
function respond(reply: (q: Query, path: string) => unknown) {
  fetcher.mockImplementation(async url => {
    const target = new URL(url, location.origin);
    return Response.json(reply(Object.fromEntries(target.searchParams), target.pathname));
  });
}

const dec = (day: number, hour = 0) => +new Date(2025, 11, day, hour);
const current = { since: dec(8), until: dec(15), agent: "support" };
const previous = { since: dec(1), until: dec(8), agent: "support" };
const comparison = { current, previous };
const totals = { runs: 10, failed: 1, cancelled: 2, spend: 8, sessions: 2, people: 4, failed_people: 1,
  known: 0, handed: 0, handed_people: 0 };

function sqlPage(rows: object[]) {
  return Response.json({ rows, scope: { tables: ["runs", "outcomes"] }, coverage: { source: "iceberg", truncated: false } });
}

it("counts only terminal runs in one half-open aggregate and flags a clipped result", async () => {
  const { signal } = new AbortController();
  fetcher.mockResolvedValueOnce(sqlPage([totals]));
  expect(await readEnded(current, signal)).toMatchObject({
    runs: 10, completed: 7, failed: 1, stopped: 2, active: 0, truncated: false,
  });
  expect(fetcher.mock.calls[0][1].signal).toBe(signal);
  const { sql } = JSON.parse(String(fetcher.mock.calls[0][1].body));
  expect(sql).toContain(`r.ts >= '${new Date(current.since).toISOString()}' AND r.ts < '${new Date(current.until).toISOString()}'`);
  expect(sql).toContain("r.definition_slug = 'support'");
  fetcher.mockResolvedValueOnce(Response.json({ rows: [totals], coverage: {}, truncated: true, scope: { tables: ["runs"] } }));
  expect((await readEnded(current)).truncated).toBe(true);
});

it("fills missing days with zero people and skips an empty usual span", async () => {
  const days = ["2025-12-11", "2025-12-12", "2025-12-13", "2025-12-14"];
  const until = dec(14, 16);
  fetcher.mockResolvedValueOnce(Response.json({ goals: [] })).mockResolvedValueOnce(sqlPage([
    { idx: 2, people: 1, reached: 0 }, { idx: 3, people: 4, reached: 1 },
  ]));
  const chart = await readDaily({ days, until, inRange: days.slice(2), usualDays: [], agent: "support" });
  expect(fetcher).toHaveBeenCalledTimes(2);
  expect(fetcher.mock.calls[0][0]).toBe("/console/v2/goals?enabled=true");
  const [url, init] = fetcher.mock.calls[1];
  expect(url).toBe("/console/v2/analytics/sql");
  const { sql, limit } = JSON.parse(String(init.body));
  expect(limit).toBe(4);
  expect(sql).toContain(`ts >= '${new Date(dec(11)).toISOString()}' AND ts < '${new Date(until).toISOString()}'`);
  expect(sql).toContain("definition_slug = 'support'");
  expect(chart.truncated).toBe(false);
  expect(chart.unavailable).toBe(false);
  expect(chart.usual).toBeUndefined();
  expect(chart.days).toEqual([
    { day: days[0], inRange: false, people: 0, reached: 0, rate: null },
    { day: days[1], inRange: false, people: 0, reached: 0, rate: null },
    { day: days[2], inRange: true, people: 1, reached: 0, rate: 0 },
    { day: days[3], inRange: true, people: 4, reached: 1, rate: 0.25 },
  ]);
});

it.each([13, 14])("uses %i non-null daily rates before the range, ending at local midnight across DST", async samples => {
  const days = ["2026-03-09"];
  const until = +new Date(2026, 2, 9, 10);
  const usualDays = rangeWindow("30d", new Date(2026, 2, 10)).days.slice(0, 28);
  const history = Array.from({ length: samples }, (_, i) => ({ idx: 28 - samples + i, people: 20, reached: i }));
  fetcher.mockResolvedValueOnce(sqlPage([...history, { idx: 28, people: 1, reached: 1 }]));
  const result = await readDaily({ days, inRange: days, until, usualDays, goals: [] });
  expect(result.usual).toEqual(samples === 14 ? { low: 0.1, high: 0.55 } : undefined);
  expect(fetcher).toHaveBeenCalledTimes(1);
  const { sql, limit } = JSON.parse(String(fetcher.mock.calls[0][1].body));
  expect(limit).toBe(29);
  expect(sql).toContain(`WHEN ts < '${new Date(2026, 2, 9).toISOString()}' THEN 27`);
});

it("marks the whole chart unavailable when analytics is down", async () => {
  const days = rangeWindow("7d", dec(28)).days;
  const inRange = days.slice(2);
  fetcher.mockResolvedValueOnce(Response.json({
    error: { code: "analytics_backend_unavailable", message: "Unavailable" },
  }, { status: 503 }));
  const chart = await readDaily({ days, inRange, until: dec(29), usualDays: [], goals: [] });
  expect(chart).toEqual({
    unavailable: true, truncated: false,
    days: days.map(day => ({ day, inRange: inRange.includes(day), people: null, reached: null, rate: null })),
  });
});

it("keeps enabled goals in API order when eligible in either period", async () => {
  const slugs = ["shipped", "irrelevant", "paid"];
  fetcher.mockImplementation(async (url, init) => {
    if (url === "/console/v2/goals?enabled=true") {
      return Response.json({ goals: slugs.map(slug => ({ slug, enabled: true, agent: slug, matcher: { kind: "tool_call", tool: slug } })) });
    }
    expect(url).toBe("/console/v2/analytics/sql");
    const { sql } = JSON.parse(String(init.body));
    expect(sql).toContain("definition_slug = 'support'");
    expect(sql).toContain("agent_id IN ('shipped', 'irrelevant', 'paid')");
    const now = sql.includes(new Date(current.since).toISOString() + "' AND ts <");
    return sqlPage([{
      people: 12, eligible: now ? 10 : 8, reached: now ? 0 : 3,
      eligible_0: now ? 0 : 8, reached_0: now ? 0 : 3, eligible_1: 0, reached_1: 0, eligible_2: now ? 10 : 0, reached_2: 0,
    }]);
  });
  const { rows, current: now, previous: then } = await readGoalRows(comparison);
  expect(fetcher).toHaveBeenCalledTimes(3);
  expect(now).toMatchObject({ people: 12, eligible: 10, reached: 0, rate: 0 });
  expect(then).toMatchObject({ people: 12, eligible: 8, reached: 3, rate: 0.375 });
  expect(rows.map(row => row.goal.slug)).toEqual(["shipped", "paid"]);
  expect(rows[0].current).toEqual({ eligible: 0, reached: 0, rate: undefined });
  expect(rows[0].previous).toEqual({ eligible: 8, reached: 3, rate: 0.375 });
  expect(rows[1].current).toEqual({ eligible: 10, reached: 0, rate: 0 });
});

it("keeps the headline for each window when no goals are enabled", async () => {
  fetcher.mockResolvedValueOnce(Response.json({ goals: [] }))
    .mockResolvedValueOnce(sqlPage([{ people: 8, reached: 2 }])).mockResolvedValueOnce(sqlPage([{ people: 0, reached: 0 }]));
  expect(await readGoalRows(comparison)).toEqual({
    rows: [], current: { people: 8, reached: 2, eligible: 8, rate: 0.25, goals: {} },
    previous: { people: 0, reached: 0, eligible: 0, rate: undefined, goals: {} },
  });
  expect(fetcher).toHaveBeenCalledTimes(3);
});

it("intersects first-seen people with terminal records for the chosen agent", async () => {
  fetcher.mockImplementation(async (url, init) => {
    const target = new URL(url, location.origin);
    if (target.pathname.endsWith("/users")) {
      expect(Object.fromEntries(target.searchParams)).toMatchObject({
        firstSeenSince: String(current.since), firstSeenUntil: String(current.until - 1),
      });
      return Response.json({ scope: { filters: {} }, users: [{ userId: "new" }, { userId: "other" }] });
    }
    expect(JSON.parse(String(init.body)).sql).toContain("r.definition_slug = 'support'");
    return sqlPage([{ id: "new", hits: 2 }, { id: "old", hits: 1 }]);
  });
  expect(await readNewPeople(current)).toEqual({ people: 1, reached: 1, truncated: false });
  expect(fetcher).toHaveBeenCalledTimes(2);
});

it.each([
  { tool: undefined, missesAreTries: false }, { tool: "checkout", missesAreTries: false },
  { tool: undefined, missesAreTries: true }, { tool: "checkout", missesAreTries: true },
])("loads the requested run samples for %o", async ({ tool, missesAreTries }) => {
  fetcher.mockImplementation(async (url, init) => {
    expect(url).toContain("/analytics/sql");
    const { sql } = JSON.parse(String(init.body));
    if (sql.startsWith("SELECT run_id, tool_name")) return sqlPage([]);
    expect(sql).toContain("goal_slug = 'paid'");
    expect(sql).toContain("r.definition_slug = 'support'");
    if (sql.includes("COUNT(*) AS eligible")) return sqlPage([sql.includes(new Date(current.until).toISOString())
      ? { eligible: 10, hits: 4 } : { eligible: 8, hits: 2 }]);
    const stuck = sql.includes("= 'checkout'");
    if (sql.startsWith("SELECT r.run_id,")) {
      expect(sql).toContain("LIMIT 5");
      return sqlPage([{ run_id: stuck ? "stuck" : sql.includes("NOT IN") ? "miss" : "hit", ts: new Date(current.since).toISOString() }]);
    }
    expect(sql).toContain("NOT IN");
    return sqlPage([{ ...totals, runs: stuck ? 3 : 6, people: stuck ? 2 : 5 }]);
  });
  const result = await readGoalDetail({ ...comparison, slug: "paid", tool, missesAreTries });
  expect(result.current).toEqual({ truncated: false, eligibleRuns: 10, reachedRuns: 4, rate: 0.4 });
  expect(result.previous).toEqual({ truncated: false, eligibleRuns: 8, reachedRuns: 2, rate: 0.25 });
  expect(result.reached).toMatchObject({ runs: [{ id: "hit" }], count: 4, people: null });
  if (tool) expect(result.stuck).toMatchObject({ runs: [{ id: "stuck" }], count: 3, people: 2 });
  else expect(result).not.toHaveProperty("stuck");
  if (missesAreTries) expect(result.misses).toMatchObject({ runs: [{ id: "miss" }], count: 6, people: 5 });
  else expect(result).not.toHaveProperty("misses");
  expect(fetcher).toHaveBeenCalledTimes(4 + (tool ? 3 : 0) + (missesAreTries ? 3 : 0));
});

it("skips disabled drawer reads while the goal is loading", () => {
  const { result } = renderHook(() => ({
    detail: useGoalDetail({ ...comparison, slug: "paid", missesAreTries: true }, false),
    issues: useToolIssues({ ...current, tool: "" }, false),
  }));
  expect(result.current.detail.loading).toBe(false);
  expect(result.current.issues.loading).toBe(false);
  expect(fetcher).not.toHaveBeenCalled();
});

it("ranks only the first page of 50 tool issues by affected people and falls back to the category", async () => {
  respond((q, path) => {
    expect(path).toBe("/console/v2/issues");
    expect(q).toEqual({ since: String(current.since), until: String(current.until), tool: "checkout", limit: "50" });
    const issue = (issueKey: string, affectedUsers: number, sampleSummary?: string) => ({
      issueKey, affectedUsers, sampleSummary, toolName: "checkout", category: "timeout", failedRunCount: 4, exampleRuns: [],
    });
    const issues = Array.from({ length: 47 }, (_, i) => issue(String(i), 1));
    issues.push(issue("b", 3), issue("c", 2, "Busy"), issue("d", 6, "Too slow"));
    return { issues, scope: { filters: {} }, coverage: {}, truncated: true };
  });
  expect(await readToolIssues({ ...current, tool: "checkout" })).toEqual([
    { key: "d", summary: "Too slow", people: 6, failedRuns: 4 },
    { key: "b", summary: "checkout: timeout", people: 3, failedRuns: 4 },
    { key: "c", summary: "Busy", people: 2, failedRuns: 4 },
  ]);
  expect(fetcher).toHaveBeenCalledTimes(1);
});

it("omits unavailable analytics but propagates unrelated errors", async () => {
  const query = { ...current, tool: "checkout" };
  const fail = (code: string) => Response.json({ error: { code, message: "Unavailable" } }, { status: 503 });
  fetcher.mockResolvedValueOnce(fail("analytics_backend_unavailable")).mockResolvedValueOnce(fail("other"));
  await expect(readToolIssues(query)).resolves.toBeUndefined();
  await expect(readToolIssues(query)).rejects.toMatchObject({ status: 503, code: "other" });
});

function how(matcher: Goal["matcher"]) {
  return goalHow({
    slug: "paid", name: "Paid", description: "", session: null, source: "runtime", enabled: true,
    createdAt: 0, updatedAt: 0, matcher,
  });
}
const conditions = [{ path: "receipt", op: "exists" as const }];

it("marks tool and event names as code and mentions only nonempty conditions", () => {
  const tool = { kind: "tool_step", tool: "checkout" } as const;
  expect(how({ ...tool, argConditions: [] })).toEqual([{ code: "checkout" }, " succeeds"]);
  for (const key of ["argConditions", "outputConditions"]) {
    expect(wordsText(how({ ...tool, [key]: conditions }))).toBe("checkout succeeds, with conditions");
  }
  const event = { kind: "customer_event", event: "paid" } as const;
  expect(how(event)).toEqual(["Your event ", { code: "paid" }, " within 24 hours"]);
  expect(wordsText(how({ ...event, propertyConditions: conditions }))).toBe("Your event paid within 24 hours, with conditions");
  for (const [minutes, window] of [[1, "1 minute"], [30, "30 minutes"], [60, "1 hour"], [120, "2 hours"], [2880, "2 days"]] as const) {
    expect(wordsText(how({ ...event, windowMs: minutes * 60_000 }))).toBe("Your event paid within " + window);
  }
});

it("describes terminal statuses and rubric decisions in product words", () => {
  expect(how({ kind: "run_status", status: "completed" })).toEqual(["The run completes"]);
  expect(how({ kind: "run_status", status: "cancelled" })).toEqual(["The run is stopped"]);
  expect(how({ kind: "run_status", status: "failed" })).toEqual(["The run fails"]);
  expect(how({ kind: "rubric_outcome" })).toEqual(["The rubric says ", "satisfied"]);
  for (const [result, label] of [
    ["satisfied", "satisfied"], ["needs_revision", "needs revision"], ["max_iterations_reached", "out of tries"], ["failed", "failed"],
  ] as const) {
    expect(how({ kind: "rubric_outcome", outcomeId: "accuracy", result })).toEqual(["Rubric ", { code: "accuracy" }, " says ", label]);
  }
});

it("compares today with yesterday and a picked local day with the same weekday last week", () => {
  const now = dec(14, 12);
  const labels = (range: "today" | "7d" | "30d", day?: string) => {
    const state = { range, day };
    return [periodWords(state, now), thenWords(state), vsWords(state)];
  };
  expect(labels("7d")).toEqual(["in the last 7 days", "in the previous 7 days", "vs previous 7 days"]);
  expect(labels("30d")).toEqual(["in the last 30 days", "in the previous 30 days", "vs previous 30 days"]);
  expect(labels("today")).toEqual(["today", "yesterday by this time", "vs yesterday"]);
  expect(labels("7d", "2025-12-12")).toEqual(["on Dec 12", "on Fri Dec 5", "vs Fri Dec 5"]);
  expect(labels("today", "2025-12-14")).toEqual(["today", "on Sun Dec 7", "vs Sun Dec 7"]);
});

it("distinguishes unavailable rates, zero and percentage point changes", () => {
  expect(formatRate(null)).toBe("–");
  expect(formatRate(0)).toBe("0.0%");
  expect(formatRate(0.114)).toBe("11.4%");
  expect(rateChange(null, 0)).toBeNull();
  expect(rateChange(0, null)).toBeNull();
  expect(rateChange(0.12, 0.11)).toEqual({ arrow: "↑", text: "1 pt" });
  expect(rateChange(0.1, 0.12)).toEqual({ arrow: "↓", text: "2 pts" });
  expect(rateChange(0.114, 0.118)).toEqual({ arrow: "↓", text: "0.4 pts" });
  expect(rateChange(0.114, 0.1144)).toEqual({ arrow: null, text: "Same" });
  expect(rateChange(0.8005, 0.8)).toEqual({ arrow: "↑", text: "0.1 pts" });
});

it("compares displayed rates to one decimal and groups counts", () => {
  const then = "in the previous 7 days";
  expect(rateChangeWords(0.114, 0.121, then)).toBe("down from 12.1% in the previous 7 days");
  expect(rateChangeWords(0.1, 0, then)).toBe("up from 0.0% in the previous 7 days");
  expect(rateChangeWords(0.1144, 0.1136, then)).toBe("same as in the previous 7 days");
  expect(rateChangeWords(0.1, null, then)).toBeUndefined();
  expect(rateChangeWords(null, 0.1, then)).toBeUndefined();
  expect(countChangeWords(100, 1125, then)).toBe("down from 1,125 in the previous 7 days");
  expect(countChangeWords(1, 0, then)).toBe("up from 0 in the previous 7 days");
  expect(countChangeWords(2, 2, then)).toBe("same as in the previous 7 days");
});

it("serializes drawer filters through the shared runs filter, keeping false and exclusive bounds", () => {
  expect(runsValue({
    tool: "checkout", personFirstSeenUntil: 100, goalHit: false, goal: "paid", since: 0,
    agent: "support", personFirstSeenSince: 0, status: "failed", until: 100,
  })).toBe("since=0&until=100&agent=support&status=failed&tool=checkout&goal=paid&goalHit=false&personFirstSeenSince=0&personFirstSeenUntil=100");
  const params = new URLSearchParams(runsValue({
    since: 1, until: 2, status: ["failed", "cancelled"], agent: undefined, goalHit: true, tool: "pay&ship",
  }));
  expect(Object.fromEntries(params)).toEqual({ since: "1", until: "2", status: "failed,cancelled", goalHit: "true", tool: "pay&ship" });
});
