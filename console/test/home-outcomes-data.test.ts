import "./use-v2-client";
import { cleanup, renderHook } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { Goal } from "@/lib/client/types";
import { rangeWindow } from "@/lib/home-state";
import {
  readDaily, readGoalDetail, readGoalRows, readNewPeople, readToolIssues, readTotals, useGoalDetail, useToolIssues, weeks,
} from "@/pages/home/outcomes/data";
import {
  countChangeWords, formatRate, goalHow, periodWords, rateChange, rateChangeWords, runsValue, thenWords, vsWords, wordsText,
} from "@/pages/home/outcomes/words";

// The analytics row the adapter reads for a local day (see lib/client/v2/daily.ts). Tests stay outside the adapter.
type RunDay = {
  day: string; runs: number; completed: number; failed: number; cancelled: number;
  people: number; actors: number; goal_hits_count: number; tool_errors: number; tool_steps: number;
  cost_usd: number; input_tokens: number; output_tokens: number; cache_read_tokens: number; cache_write_tokens: number;
};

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

type DailyFixture = { day: string; runs: number; reachedRuns: number };
type AnalyticsFailure = "unavailable" | "empty";

function respondDaily(fixtures: DailyFixture[], {
  index = summary,
  analyticsFailure,
}: {
  index?: (q: Query, runs: number) => ReturnType<typeof summary>;
  analyticsFailure?: (since: number, reached: boolean) => AnalyticsFailure | undefined;
} = {}) {
  const days = fixtures.map(fixture => ({ ...fixture, start: +new Date(fixture.day + "T00:00:00") }));
  function rowsFor(since: number, until: number, reached: boolean): RunDay[] {
    return days.filter(({ start }) => start >= since && start < until)
      .map(({ day, runs, reachedRuns }) => ({ day, runs: reached ? reachedRuns : runs }))
      .filter(({ runs }) => runs > 0)
      .map(({ day, runs }) => ({
        day, runs, completed: runs, failed: 0, cancelled: 0, people: 0, actors: 0,
        goal_hits_count: reached ? runs : 0, tool_errors: 0, tool_steps: 0, cost_usd: 0,
        input_tokens: 0, output_tokens: 0, cache_read_tokens: 0, cache_write_tokens: 0,
      }));
  }

  fetcher.mockImplementation(async (url, init) => {
    const target = new URL(url, location.origin);
    if (target.pathname === "/console/v2/analytics/sql") {
      expect(init.method).toBe("POST");
      const { sql } = JSON.parse(String(init.body)) as { sql: string };
      const bounds = /ts >= '([^']+)' AND ts < '([^']+)'/.exec(sql);
      if (!bounds) throw new Error("Expected a half-open time range in daily SQL");
      const since = Date.parse(bounds[1]);
      const reached = sql.includes("AND hits IS NOT NULL");
      const failure = analyticsFailure?.(since, reached);
      if (failure === "unavailable") {
        return Response.json({ error: { code: "analytics_backend_unavailable", message: "Unavailable" } }, { status: 503 });
      }
      const rows = failure === "empty" ? [] : rowsFor(since, Date.parse(bounds[2]), reached);
      return Response.json({ rows, scope: { tables: ["runs"] }, coverage: { source: "iceberg", truncated: false } });
    }
    expect(target.pathname).toBe("/console/v2/runs/summary");
    const q = Object.fromEntries(target.searchParams);
    expect(q.groupBy).toBe("day");
    const rows = rowsFor(+q.since, +q.until + 1, q.goalHit === "true");
    const runs = rows.reduce((total, row) => total + row.runs, 0);
    return Response.json({ ...index(q, runs), coverage: { source: "runs_index", truncated: false } });
  });
}

function conversions(q: Query, eligibleRuns: number, convertedRuns: number, convertedUsers = 0) {
  const result = summary(q, 20, 12);
  const conversion = { goal: q.goal, eligibleRuns, convertedRuns, convertedUsers };
  return { ...result, totals: { ...result.totals, conversion } };
}

it.each([[2, 8, 167], [10, 1, 169]])("splits at local midnights across DST in month %i and keeps a partial week", (month, day, hours) => {
  vi.stubEnv("TZ", "America/Chicago");
  const local = (offset: number, hour = 0) => +new Date(2026, month, day + offset, hour);
  const pieces = weeks(local(-3), local(13, 16));
  expect(pieces).toEqual([
    [local(-3), local(4)], [local(4), local(11)], [local(11), local(13, 16)],
  ]);
  expect(pieces[0][1] - pieces[0][0]).toBe(hours * 3_600_000);
});

it("counts reached runs separately from goal hits and keeps both periods' scan flags", async () => {
  const queries: Query[] = [];
  respond((q, path) => {
    expect(path).toBe("/console/v2/runs/summary");
    queries.push(q);
    if (q.since === String(previous.since)) return summary(q);
    if (q.goalHit === "true") return { ...summary(q, 3), truncated: true };
    const all = summary(q, 10);
    return { ...all, totals: { ...all.totals, completed: 6, failed: 1, cancelled: 2, active: 1, goalHits: 5 } };
  });
  const { signal } = new AbortController();
  const totals = await readTotals(comparison, signal);
  expect(totals.current).toEqual({
    runs: 10, completed: 6, failed: 1, stopped: 2, active: 1, goalHits: 5, reachedRuns: 3, rate: 0.3, truncated: true,
  });
  expect(totals.previous).toMatchObject({ runs: 0, reachedRuns: 0, rate: null, truncated: false });
  expect(queries).toHaveLength(4);
  for (const scope of [current, previous]) {
    const all = { ...wire(scope), groupBy: "model" };
    expect(queries).toContainEqual(all);
    expect(queries).toContainEqual({ ...all, goalHit: "true" });
  }
  for (const [, init] of fetcher.mock.calls) expect(init.signal).toBe(signal);
});

it("sums five weekly pieces for each 30-day series before computing the rates", async () => {
  const queries: Query[] = [];
  respond(q => {
    queries.push(q);
    const start = +q.since;
    if (start < dec(1)) {
      const result = summary(q, q.goalHit ? 1 : 2);
      return { ...result, totals: { ...result.totals, goalHits: 1 } };
    }
    const last = start === dec(29);
    if (q.goalHit) return { ...summary(q, last ? 2 : 3), truncated: start === dec(15) };
    const counts = last
      ? { runs: 5, completed: 3, failed: 1, cancelled: 1, active: 0, goalHits: 3 }
      : { runs: 10, completed: 6, failed: 2, cancelled: 1, active: 1, goalHits: 4 };
    return { ...summary(q, counts.runs), totals: counts };
  });
  const totals = await readTotals({
    current: { since: dec(1), until: dec(31), agent: "support" },
    previous: { since: nov(1), until: dec(1), agent: "support" },
  });
  expect(totals.current).toEqual({
    runs: 45, completed: 27, failed: 9, stopped: 5, active: 4, goalHits: 19, reachedRuns: 14, rate: 14 / 45, truncated: true,
  });
  expect(totals.previous).toEqual({
    runs: 10, completed: 10, failed: 0, stopped: 0, active: 0, goalHits: 5, reachedRuns: 5, rate: 0.5, truncated: false,
  });
  expect(queries).toHaveLength(20);
  for (const month of [nov, dec]) {
    for (const day of [1, 8, 15, 22, 29]) {
      const scope = { since: month(day), until: month(Math.min(day + 7, 31)), agent: "support" };
      const all = { ...wire(scope), groupBy: "model" };
      expect(queries).toContainEqual(all);
      expect(queries).toContainEqual({ ...all, goalHit: "true" });
    }
  }
});

it("leaves partial days blank, fills covered gaps with zero and skips an empty usual span", async () => {
  const days = ["2025-12-11", "2025-12-12", "2025-12-13", "2025-12-14"];
  const until = dec(14, 16);
  respondDaily([
    { day: days[0], runs: 2, reachedRuns: 0 },
    { day: days[2], runs: 1, reachedRuns: 0 },
    { day: days[3], runs: 4, reachedRuns: 1 },
  ], {
    index(q, runs) {
      expect(q).toMatchObject({ since: String(dec(11)), until: String(until - 1), groupBy: "day", definitionSlug: "support" });
      return {
        ...summary(q, runs), truncated: true, scannedWindow: { since: q.goalHit ? dec(11, 12) : dec(11), until: until - 1 },
      };
    },
  });
  const chart = await readDaily({ days, until, inRange: days.slice(2), usualDays: [], agent: "support" });
  expect(fetcher).toHaveBeenCalledTimes(4);
  expect(chart.truncated).toBe(true);
  expect(chart.unavailable).toBe(false);
  expect(chart.usual).toBeUndefined();
  expect(chart.days).toEqual([
    { day: days[0], inRange: false, runs: null, reachedRuns: null, rate: null },
    { day: days[1], inRange: false, runs: 0, reachedRuns: 0, rate: null },
    { day: days[2], inRange: true, runs: 1, reachedRuns: 0, rate: 0 },
    { day: days[3], inRange: true, runs: 4, reachedRuns: 1, rate: 0.25 },
  ]);
});

it.each([13, 14])("uses %i complete daily rates before the range, ending at local midnight across DST", async samples => {
  const days = ["2026-03-09"];
  const until = +new Date(2026, 2, 9, 10);
  const usualDays = rangeWindow("30d", new Date(2026, 2, 10)).days.slice(0, 28);
  const feb = (day: number, hour = 0) => +new Date(2026, 1, day, hour);
  const boundary = +new Date(2026, 2, 9);
  const bounds = [feb(9), feb(16), feb(23), +new Date(2026, 2, 2), boundary, until];
  const queries: Query[] = [];
  const fixtures = usualDays.slice(-15).map((day, i) => ({ day, runs: 20, reachedRuns: Math.max(0, i - 1) }));
  respondDaily(fixtures, {
    index(q, runs) {
      queries.push(q);
      const result = summary(q, runs);
      // The Feb 22 rate is 0% and remains complete when the next week loses one or two days.
      if (+q.since !== feb(23) || q.goalHit !== "true") return result;
      return { ...result, truncated: true, scannedWindow: { since: feb(23 + (14 - samples), 12), until: +q.until } };
    },
  });
  const result = await readDaily({ days, inRange: days, until, usualDays });
  expect(result.truncated).toBe(false);
  expect(result.usual).toEqual(samples === 14 ? { low: 0.1, high: 0.55 } : undefined);
  expect(queries).toHaveLength(10);
  for (const [i, from] of bounds.slice(0, -1).entries()) {
    const all = { since: String(from), until: String(bounds[i + 1] - 1), groupBy: "day" };
    expect(queries).toContainEqual(all);
    expect(queries).toContainEqual({ ...all, goalHit: "true" });
  }
});

it.each([
  ["unavailable", "all"], ["unavailable", "reached"], ["empty", "all"], ["empty", "reached"],
] as const)("leaves a chunk unknown and skips its usual rates when SQL is %s for %s runs", async (failure, series) => {
  const usualDays = rangeWindow("30d", dec(14)).days.slice(-21);
  const days = rangeWindow("30d", dec(28)).days.slice(-14);
  const inRange = days.slice(2);
  const fixtures = [usualDays, days].flatMap(span =>
    span.map((day, i) => ({ day, runs: 10, reachedRuns: i < 7 ? 1 : 7 })));
  respondDaily(fixtures, {
    analyticsFailure(since, reached) {
      if ((since === nov(24) || since === dec(15)) && reached === (series === "reached")) return failure;
    },
  });
  const chart = await readDaily({ days, inRange, until: dec(29), usualDays });
  expect(chart).toEqual({
    unavailable: failure === "unavailable",
    truncated: false,
    usual: { low: 0.7, high: 0.7 },
    days: [
      ...days.slice(0, 7).map(day => ({ day, inRange: inRange.includes(day), runs: null, reachedRuns: null, rate: null })),
      ...days.slice(7).map(day => ({ day, inRange: true, runs: 10, reachedRuns: 7, rate: 0.7 })),
    ],
  });
});

it("requests two weekly summaries per series for a 14-day chart span", async () => {
  const until = dec(14, 16);
  const days = rangeWindow("30d", until).days.slice(-14);
  const queries: Query[] = [];
  respond((q, path) => {
    expect(path).toBe("/console/v2/runs/summary");
    queries.push(q);
    return summary(q);
  });
  await readDaily({ days, until, inRange: days.slice(-7), usualDays: [], agent: "support" });
  expect(queries).toHaveLength(4);
  for (const scope of [previous, { ...current, until }]) {
    const all = { ...wire(scope), groupBy: "day" };
    expect(queries).toContainEqual(all);
    expect(queries).toContainEqual({ ...all, goalHit: "true" });
  }
});

it("keeps enabled goals in API order when eligible in either period", async () => {
  const slugs = ["shipped", "irrelevant", "paid"];
  respond((q, path) => {
    if (path === "/console/v2/goals") {
      expect(q).toEqual({ enabled: "true" });
      return { goals: slugs.map(slug => ({ slug, enabled: true, matcher: { kind: "tool_call", tool: slug } })) };
    }
    expect(path).toBe("/console/v2/runs/summary");
    expect(q).toMatchObject({ definitionSlug: "support", groupBy: "model" });
    expect(q.goalHit).toBeUndefined();
    if (q.goal === "shipped" && +q.since === previous.since) return conversions(q, 8, 3);
    if (q.goal === "paid" && +q.since === current.since) return conversions(q, 10, 0);
    return conversions(q, 0, 0);
  });
  const rows = await readGoalRows(comparison);
  expect(fetcher).toHaveBeenCalledTimes(7);
  expect(rows.map(row => row.goal.slug)).toEqual(["shipped", "paid"]);
  expect(rows[0].current).toEqual({ eligibleRuns: 0, reachedRuns: 0, rate: null });
  expect(rows[0].previous).toEqual({ eligibleRuns: 8, reachedRuns: 3, rate: 0.375 });
  expect(rows[1].current).toEqual({ eligibleRuns: 10, reachedRuns: 0, rate: 0 });
});

it("skips all summaries when no goals are enabled", async () => {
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
  expect(result.current).toEqual({ eligibleRuns: 10, reachedRuns: 4, rate: 0.4 });
  expect(result.previous).toEqual({ eligibleRuns: 8, reachedRuns: 2, rate: 0.25 });
  expect(result.reached).toMatchObject({ runs: [{ id: "hit" }], count: 4, people: null });
  if (tool) expect(result.stuck).toMatchObject({ runs: [{ id: "stuck" }], count: 3, people: 2 });
  else expect(result).not.toHaveProperty("stuck");
  if (missesAreTries) expect(result.misses).toMatchObject({ runs: [{ id: "miss" }], count: 6, people: 5 });
  else expect(result).not.toHaveProperty("misses");
  expect(fetcher).toHaveBeenCalledTimes(3 + (tool ? 2 : 0) + (missesAreTries ? 2 : 0));
});

it("adds conversions and stuck runs across two weeks without double-counting people", async () => {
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
    if (q.goalHit === "false") return summary(q, +q.since === dec(1) ? 4 : 2, 2);
    if (+q.since < dec(1)) return conversions(q, 0, 0);
    return +q.since === dec(1) ? conversions(q, 10, 4) : conversions(q, 6, 1);
  });
  const result = await readGoalDetail({
    current: fortnight, previous: { ...previous, since: nov(17), until: dec(1) },
    slug: "paid", tool: "checkout", session: "store", missesAreTries: false,
  });
  expect(result.current).toEqual({ eligibleRuns: 16, reachedRuns: 5, rate: 5 / 16 });
  expect(result.stuck).toMatchObject({ runs: [{ id: "stuck" }], count: 6, people: null });
  expect(fetcher).toHaveBeenCalledTimes(8);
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
