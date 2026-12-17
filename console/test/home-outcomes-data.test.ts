import "./use-v2-client";
import { createRequire } from "node:module";
import { cleanup, renderHook, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { Goal } from "@/lib/client/types";
import { rangeWindow } from "@/lib/home-state";
import {
  readDaily, readGoalDetail, readGoalRows, readNewPeople, readToolIssues, readTotals, useGoalDetail, useOutcomes, useToolIssues,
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

const nov = (day: number) => +new Date(2025, 10, day);
const dec = (day: number, hour = 0) => +new Date(2025, 11, day, hour);
const current = { since: dec(8), until: dec(15), agent: "support" };
const previous = { since: dec(1), until: dec(8), agent: "support" };
const comparison = { current, previous };
const wire = ({ since, until }: typeof current) => ({
  since: String(since), until: String(until - 1), definitionSlug: "support",
});

function summary(q: Query, runs = 0, distinctUsers = 0) {
  const window = { since: Number(q.since), until: Number(q.until) };
  return {
    scope: { filters: {}, groupBy: q.groupBy }, window, scannedWindow: window, truncated: false, groups: [],
    totals: { runs, distinctUsers, completed: runs, failed: 0, cancelled: 0, active: 0, goalHits: 0 },
    counts: { matchedRuns: runs, distinctUsers },
  };
}

function conversions(q: Query, eligibleRuns: number, convertedRuns: number, convertedUsers = 0) {
  const result = summary(q, 20, 12);
  const conversion = { goal: q.goal, eligibleRuns, convertedRuns, convertedUsers };
  return { ...result, totals: { ...result.totals, conversion } };
}

it("keeps distinct reached runs separate from hits and withholds an incomplete period's share", async () => {
  const queries: Query[] = [];
  respond((q, path) => {
    if (path.endsWith("/goals")) return { goals: [{ slug: "paid", enabled: true, matcher: { kind: "run_status" } }] };
    queries.push(q);
    if (q.goal) return conversions(q, 10, 3);
    if (q.since === String(previous.since)) return summary(q);
    if (q.goalHit === "true") return { ...summary(q, 3), truncated: true };
    const all = summary(q, 10);
    return { ...all, totals: { ...all.totals, completed: 6, failed: 1, cancelled: 2, active: 1, goalHits: 5 } };
  });
  const { result } = renderHook(() => useOutcomes(comparison));
  await waitFor(() => expect(result.current.totals.data).toBeDefined());
  expect(result.current.totals.data?.current).toEqual({
    runs: 10, completed: 6, failed: 1, stopped: 2, active: 1, goalHits: 5, reachedRuns: 3, rate: null, truncated: true,
  });
  expect(result.current.totals.data?.previous).toMatchObject({ runs: 0, reachedRuns: 0, rate: null, truncated: false });
  expect(queries).toHaveLength(6);
  for (const scope of [current, previous]) {
    expect(queries).toContainEqual({ ...wire(scope), groupBy: "agent", limit: "200" });
    expect(queries).toContainEqual({ ...wire(scope), groupBy: "model", goalHit: "true" });
  }
});

it("reads the two 30-day totals and reached counts in four requests with no day or weekly splits", async () => {
  const periods = [{ since: dec(1), until: dec(31) }, { since: nov(1), until: dec(1) }];
  const queries: Query[] = [];
  respond(q => {
    queries.push(q);
    const page = summary(q, q.goalHit ? 2000 : 5000);
    return { ...page, truncated: !q.goalHit && +q.since === nov(1) };
  });
  const { current, previous } = await readTotals({ current: periods[0], previous: periods[1] });
  expect(current).toMatchObject({ runs: 5000, reachedRuns: 2000, rate: 0.4, truncated: false });
  expect(previous).toMatchObject({ rate: null, truncated: true });
  expect(queries).toHaveLength(4);
  for (const { since, until } of periods) {
    const query = { since: String(since), until: String(until - 1), groupBy: "model" };
    expect(queries).toContainEqual(query);
    expect(queries).toContainEqual({ ...query, goalHit: "true" });
  }
});

it("reads only enabled goals with eligible sessions in either complete period", async () => {
  const queried: string[] = [];
  respond((q, path) => {
    if (path.endsWith("/goals")) return {
      goals: ["now", "before", "absent", "disabled"].map(slug => ({
        slug, agent: slug, enabled: slug !== "disabled", matcher: { kind: "run_status" },
      })),
    };
    if (q.goal) {
      queried.push(q.goal);
      return conversions(q, 1, 1);
    }
    return { ...summary(q, 1), groups: [{ key: "id", agentKey: +q.since === current.since ? "now" : "before", runs: 1 }],
      counts: { groupsTotal: 1, matchedRuns: 1 } };
  });
  const { result } = renderHook(() => useOutcomes(comparison));
  await waitFor(() => expect(result.current.active).toHaveLength(2));
  expect(new Set(queried)).toEqual(new Set(["now", "before"]));
});

it("never reports 100% from the newest 20,000 of 25,000 eligible runs when the oldest 5,000 missed", async () => {
  const goal = { slug: "paid", enabled: true } as Goal;
  respond((q, path) => {
    if (path.endsWith("/runs")) return { runs: [], scope: { filters: {} } };
    if (+q.since === previous.since) return conversions(q, 10, 5);
    return { ...conversions(q, 20_000, 20_000), truncated: true };
  });
  const [row] = await readGoalRows({ ...comparison, goals: [goal] });
  const drawer = await readGoalDetail({ ...comparison, slug: goal.slug, missesAreTries: false });
  for (const result of [row, drawer]) {
    expect(result.current).toMatchObject({ truncated: true, rate: null });
    expect(result.previous).toMatchObject({ truncated: false, rate: 0.5 });
  }
});

it.each([[2, 8, 23], [10, 1, 25]])("uses one guarded daily query across local DST in month %i", async (month, date, hours) => {
  vi.stubEnv("TZ", "America/Chicago");
  const local = (offset: number) => +new Date(2026, month, date + offset);
  const until = local(2) - 1000;
  const days = rangeWindow("30d", until).days;
  const usualDays = rangeWindow("30d", local(-28) - 1).days.slice(-28);
  const guard = await vi.importActual<{
    guardAndRewriteSql: (sql: string, options: { tenantId: string }) => unknown;
  }>("../../v2/worker/src/observability/sql-guard.ts");
  const { DatabaseSync } = createRequire(import.meta.url)("node:sqlite");
  const db = new DatabaseSync(":memory:");
  try {
    db.exec(`CREATE TABLE runs(ts TEXT, run_id TEXT, agent_id TEXT, definition_slug TEXT);
      CREATE TABLE outcomes(run_id TEXT, agent_id TEXT);
      INSERT INTO outcomes VALUES ('a', 's'), ('a', 's'), ('b', 'other');`);
    const insert = db.prepare("INSERT INTO runs VALUES (?, ?, 's', ?)");
    for (const [ms, id, agent] of [[local(0), "a", "support"], [local(1) - 1, "b", "support"],
      [local(1), "c", "support"], [until, "d", "support"], [local(0), "e", "other"]] as const) {
      insert.run(new Date(ms).toISOString(), id, agent);
    }
    fetcher.mockImplementation(async (url, init) => {
      expect(url).toBe("/console/v2/analytics/sql");
      const { sql, limit } = JSON.parse(String(init.body));
      expect(limit).toBe(58);
      guard.guardAndRewriteSql(sql, { tenantId: "test" });
      return Response.json({ scope: { tables: ["runs", "outcomes"] }, coverage: {}, rows: db.prepare(sql).all() });
    });
    const daily = await readDaily({ days, inRange: days, until, usualDays, agent: "support" });
    expect(local(1) - local(0)).toBe(hours * 3_600_000);
    expect(daily.days.slice(-3)).toMatchObject([
      { runs: 0, reachedRuns: 0, rate: null }, { runs: 2, reachedRuns: 1, rate: 0.5 }, { runs: 1, reachedRuns: 0, rate: 0 },
    ]);
    expect(fetcher).toHaveBeenCalledTimes(1);
  } finally {
    db.close();
  }
});

it.each([13, 14])("uses %i complete daily rates for the usual range without reading overlapping days twice", async n => {
  const days = rangeWindow("30d", dec(14)).days;
  const rows = days.slice(0, n).map(day => ({ day, runs: 10, reached: 7 }));
  fetcher.mockResolvedValue(Response.json({ scope: { tables: [] }, coverage: {}, rows }));
  const result = await readDaily({ days: days.slice(-14), inRange: days.slice(-7), until: dec(15), usualDays: days.slice(0, 23) });
  expect(result.usual).toEqual(n === 14 ? { low: 0.7, high: 0.7 } : undefined);
  expect(fetcher).toHaveBeenCalledTimes(1);
});

it.each(["cut", "coverage", "truncated", "unavailable"])("leaves the chart and usual range blank for %s data", async failure => {
  const days = rangeWindow("30d", dec(14)).days;
  const rows = days.map(day => ({ day, runs: 20_000, reached: 20_000 }));
  fetcher.mockResolvedValue(failure === "unavailable"
    ? Response.json({ error: { code: "analytics_backend_unavailable" } }, { status: 503 })
    : Response.json({ scope: { tables: [] }, rows, [failure]: true, coverage: { truncated: failure === "coverage" } }));
  const result = await readDaily({ days: days.slice(-14), inRange: days.slice(-7), until: dec(15), usualDays: days.slice(0, 23) });
  expect(result.days.every(day => day.runs === null && day.rate === null)).toBe(true);
  expect(result.usual).toBeUndefined();
  expect(result.unavailable).toBe(failure === "unavailable");
  expect(result.truncated).toBe(failure !== "unavailable");
});

it("keeps enabled goals in API order when eligible in either period", async () => {
  const slugs = ["shipped", "irrelevant", "paid"];
  respond((q, path) => {
    if (path === "/console/v2/goals") {
      expect(q).toEqual({ enabled: "true" });
      return { goals: slugs.map(slug => ({ slug, enabled: true, matcher: { kind: "tool_call", tool: slug } })) };
    }
    expect(path).toBe("/console/v2/runs/summary");
    if (!q.goal) return summary(q);
    expect(q).toMatchObject({ definitionSlug: "support", groupBy: "model" });
    expect(q.goalHit).toBeUndefined();
    if (q.goal === "shipped" && +q.since === previous.since) return conversions(q, 8, 3);
    if (q.goal === "paid" && +q.since === current.since) return conversions(q, 10, 0);
    return conversions(q, 0, 0);
  });
  const rows = await readGoalRows(comparison);
  expect(fetcher).toHaveBeenCalledTimes(7);
  expect(rows.map(row => row.goal.slug)).toEqual(["shipped", "paid"]);
  expect(rows[0].current).toEqual({ truncated: false, eligibleRuns: 0, reachedRuns: 0, rate: null });
  expect(rows[0].previous).toEqual({ truncated: false, eligibleRuns: 8, reachedRuns: 3, rate: 0.375 });
  expect(rows[1].current).toEqual({ truncated: false, eligibleRuns: 10, reachedRuns: 0, rate: 0 });
});

it("skips all goal summaries when no goals are enabled", async () => {
  respond(() => ({ goals: [] }));
  expect(await readGoalRows(comparison)).toEqual([]);
  expect(fetcher).toHaveBeenCalledTimes(1);
});

it.each(["neither", "all", "reached"])("counts distinct new people with matching bounds (truncated: %s)", async cut => {
  respond((q, path) => {
    expect(path).toBe("/console/v2/runs/summary");
    expect(q).toMatchObject({
      ...wire(current), groupBy: "model", userFirstSeenSince: String(current.since), userFirstSeenUntil: String(current.until - 1),
    });
    const reached = q.goalHit === "true";
    if (reached) return { ...summary(q, 6, 3), truncated: cut === "reached" };
    return { ...summary(q, 20, 9), truncated: cut === "all" };
  });
  expect(await readNewPeople(current)).toEqual({ people: 9, reached: 3, truncated: cut !== "neither" });
  expect(fetcher).toHaveBeenCalledTimes(2);
});

it.each([
  { tool: undefined, missesAreTries: false }, { tool: "checkout", missesAreTries: false },
  { tool: undefined, missesAreTries: true }, { tool: "checkout", missesAreTries: true },
])("loads the requested run samples for %o", async ({ tool, missesAreTries }) => {
  respond((q, path) => {
    expect(q.goal).toBe("paid");
    if (path === "/console/v2/runs/summary" && q.goalHit === undefined) {
      expect(q.groupBy).toBe("model");
      return +q.since === current.since ? conversions(q, 10, 4, 2) : conversions(q, 8, 2, 1);
    }
    expect(q).toMatchObject(wire(current));
    if (q.tool) expect(q.tool).toBe("checkout");
    if (path === "/console/v2/runs") {
      expect(q.limit).toBe("5");
      expect(["true", "false"]).toContain(q.goalHit);
      const runId = q.goalHit === "true" ? "hit" : q.tool ? "stuck" : "miss";
      return { scope: { filters: {} }, runs: [{ runId }], count: 1 };
    }
    expect(path).toBe("/console/v2/runs/summary");
    expect(q).toMatchObject({ groupBy: "model", goalHit: "false" });
    return q.tool ? summary(q, 3, 2) : summary(q, 6, 5);
  });
  const result = await readGoalDetail({ ...comparison, slug: "paid", tool, missesAreTries });
  expect(result.current).toEqual({ truncated: false, eligibleRuns: 10, reachedRuns: 4, rate: 0.4 });
  expect(result.previous).toEqual({ truncated: false, eligibleRuns: 8, reachedRuns: 2, rate: 0.25 });
  expect(result.reached).toMatchObject({ runs: [{ id: "hit" }], count: 4, people: null });
  if (tool) expect(result.stuck).toMatchObject({ runs: [{ id: "stuck" }], count: 3, people: 2 });
  else expect(result).not.toHaveProperty("stuck");
  if (missesAreTries) expect(result.misses).toMatchObject({ runs: [{ id: "miss" }], count: 6, people: 5 });
  else expect(result).not.toHaveProperty("misses");
  expect(fetcher).toHaveBeenCalledTimes(3 + (tool ? 2 : 0) + (missesAreTries ? 2 : 0));
});

it("uses a single summary per fortnight for conversions, stuck runs and distinct people", async () => {
  const fortnight = { ...current, since: dec(1) };
  respond((q, path) => {
    expect(q.goal).toBe("paid");
    if (q.goalHit === "false") expect(q).toMatchObject({ tool: "checkout", agent: "store" });
    else expect(q.agent).toBeUndefined();
    if (path === "/console/v2/runs") {
      expect(q).toMatchObject({ ...wire(fortnight), limit: "5" });
      return { scope: { filters: {} }, runs: [{ runId: q.tool ? "stuck" : "hit" }], count: 1 };
    }
    expect(path).toBe("/console/v2/runs/summary");
    expect(q.groupBy).toBe("model");
    if (q.goalHit === "false") return summary(q, 6, 3);
    if (+q.since < dec(1)) return conversions(q, 0, 0);
    return conversions(q, 16, 5);
  });
  const result = await readGoalDetail({
    current: fortnight, previous: { ...previous, since: nov(17), until: dec(1) },
    slug: "paid", tool: "checkout", session: "store", missesAreTries: false,
  });
  expect(result.current).toEqual({ truncated: false, eligibleRuns: 16, reachedRuns: 5, rate: 5 / 16 });
  expect(result.stuck).toMatchObject({ runs: [{ id: "stuck" }], count: 6, people: 3 });
  expect(fetcher).toHaveBeenCalledTimes(5);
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

it("serializes drawer filters in product order, keeping false and exclusive bounds", () => {
  expect(runsValue({
    tool: "checkout", personFirstSeenUntil: 100, goalHit: false, goal: "paid", since: 0,
    agent: "support", personFirstSeenSince: 0, status: "failed", until: 100,
  })).toBe("since=0&until=100&agent=support&status=failed&goal=paid&goalHit=false&tool=checkout&personFirstSeenSince=0&personFirstSeenUntil=100");
  const params = new URLSearchParams(runsValue({
    since: 1, until: 2, status: ["failed", "cancelled"], agent: undefined, goalHit: true, tool: "pay&ship",
  }));
  expect(Object.fromEntries(params)).toEqual({ since: "1", until: "2", status: "failed,cancelled", goalHit: "true", tool: "pay&ship" });
});
