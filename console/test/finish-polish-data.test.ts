import { createRequire } from "node:module";
import { cleanup, renderHook, waitFor } from "@testing-library/react";
import { afterEach, expect, it, onTestFinished, vi } from "vitest";
import { ApiError } from "@/lib/api";
import { isAnalyticsUnavailable, timeFilter } from "@/lib/client/analytics";
import { api } from "@/lib/client/api";
import type { Agent, Goal, RunsSummary, SqlResult } from "@/lib/client/types";
import { rangeWindow, type HomeState } from "@/lib/home-state";
import { failedChange, isUntitledAgent, readAgentStats, readUntitledStats } from "@/pages/agents-next/list-data";
import { chartQuery } from "@/pages/home/outcomes/chart-days";
import { readDaily, readGoalRows, useDaily, useGoalRows } from "@/pages/home/outcomes/data";
import { goalScope, readGoalPeople, readGoalPeopleDaily } from "@/pages/home/outcomes/people";
import { useDaily as useUsageDaily, usePeriodTotals, useTools } from "@/pages/home/usage/data";
import { incomplete, readRows, warehouseTotals } from "@/pages/home/usage/queries";

vi.mock("@/lib/client/api", async importOriginal => {
  const { selectApi } = await importOriginal<typeof import("@/lib/client/api")>();
  const { api, columns } = selectApi(true);
  return { columns, api: { ...api, sql: vi.fn(), summarizeRuns: vi.fn(), listGoals: vi.fn() } };
});

const sql = vi.mocked(api.sql);
const summarize = vi.mocked(api.summarizeRuns);
const now = +new Date(2026, 11, 14, 10);
const state = { range: "7d", window: rangeWindow("7d", now), agent: "sales" } as HomeState;
const { since, until, prevSince, prevUntil } = state.window;
const current = { since, until, agent: "sales" };
const previous = { since: prevSince, until: prevUntil, agent: "sales" };
const days = state.window.days;
const down = { status: 503, code: "analytics_backend_unavailable" };

afterEach(() => {
  cleanup();
  vi.resetAllMocks();
  vi.unstubAllEnvs();
});

function page(rows: object[] = [], flags: object = {}) {
  return { rows, cut: false, truncated: false, coverage: { truncated: false }, ...flags } as SqlResult<never>;
}

const missingTable = { coverage: { unavailableTables: [{ table: "runs", status: "not_available_yet" }] } };
const partial = [
  ["cut", { cut: true }], ["truncated", { truncated: true }],
  ["coverage truncated", { coverage: { truncated: true } }], ["missing table", missingTable],
] as const;

it("identifies an incomplete answer as analytics downtime", () => {
  expect(incomplete()).toBeInstanceOf(ApiError);
  expect(incomplete()).toMatchObject({ ...down, message: "Analytics returned an incomplete answer" });
  expect(isAnalyticsUnavailable(incomplete("Partial totals"))).toBe(true);
  expect(incomplete("Partial totals").message).toBe("Partial totals");
});

it("continues cut pages but rejects an unavailable table even on the last page", async () => {
  sql.mockResolvedValueOnce(page([{ n: 1 }], { cut: true }))
    .mockResolvedValueOnce(page([{ n: 2 }], { truncated: true }))
    .mockResolvedValueOnce(page([{ n: 3 }], { coverage: { truncated: true } }))
    .mockResolvedValueOnce(page([{ n: 4 }], missingTable));
  await expect(readRows("SELECT n FROM runs ORDER BY 1", undefined, 4)).rejects.toMatchObject(down);
  expect(sql.mock.calls.map(([statement]) => statement.split(" LIMIT ")[1])).toEqual([
    "4", "3 OFFSET 1", "2 OFFSET 2", "1 OFFSET 3",
  ]);
});

it.each(partial)("rejects %s answers for all single-statement aggregates", async (_, flags) => {
  // Even a fully populated row can be a partial result.
  sql.mockResolvedValue(page([{ idx: 0, people: 5, reached: 1, sessions: 6, runs: 9, failed: 2, spend: 1 }], flags));
  await expect(warehouseTotals(state)).rejects.toMatchObject(down);
  await expect(readGoalPeople({ ...current, goals: [] })).rejects.toMatchObject(down);
  await expect(readGoalPeopleDaily({ days, until, goals: [] })).rejects.toMatchObject(down);
  await expect(readUntitledStats({ since, until, exclude: [] })).rejects.toMatchObject(down);
  const chart = await readDaily({ days, until, goals: [], usualDays: [], inRange: days.slice(1) });
  expect(chart).toEqual({
    truncated: false, unavailable: true,
    days: days.map((day, i) => ({ day, inRange: i > 0, people: null, reached: null, rate: null })),
  });
});

it("rejects missing aggregate rows even though a grouped query may legitimately return no days", async () => {
  sql.mockResolvedValue(page());
  await expect(readGoalPeople({ since, until, goals: [] })).rejects.toMatchObject(down);
  await expect(readUntitledStats({ since, until, exclude: [] })).rejects.toMatchObject(down);
  expect(await readGoalPeopleDaily({ days, until, goals: [] })).toEqual(
    days.map(day => ({ day, people: 0, reached: 0, eligible: 0, rate: null })),
  );
});

it.each(partial)("marks Usage and Tools unavailable for %s daily results alone", async (_, flags) => {
  sql.mockImplementation(async statement => statement.includes(" AS idx,") ? page([], flags) : page());
  const { result } = renderHook(() => ({ usage: useUsageDaily(state), tools: useTools(state, true) }));
  await waitFor(() => {
    for (const read of Object.values(result.current)) {
      expect(read).toMatchObject({ unavailable: true, loading: false, data: undefined, error: undefined });
    }
  });
});

it("treats complete empty Usage and Tools groups as zero", async () => {
  sql.mockResolvedValue(page());
  const zeros = { runs: 0, sessions: 0, people: 0, failedRuns: 0, spend: 0, failedSpend: 0, durationMs: 0 };
  expect(await warehouseTotals(state)).toMatchObject({ current: zeros, previous: zeros });
  expect(await readRows("SELECT * FROM runs")).toEqual([]);
  const { result } = renderHook(() => ({ usage: useUsageDaily(state), tools: useTools(state, true) }));
  await waitFor(() => expect(result.current.tools.data?.days).toHaveLength(14));
  expect(result.current.usage.data?.days).toHaveLength(14);
  for (const day of result.current.usage.data!.days) expect(day).toMatchObject({ runs: 0, failedRuns: 0, spend: 0 });
  for (const day of result.current.tools.data!.days) expect(day).toMatchObject({ calls: 0, failed: 0 });
});

it("falls back to both index windows on an incomplete warehouse answer", async () => {
  sql.mockResolvedValue(page([{ period: "current", runs: 1 }], missingTable));
  summarize.mockImplementation(async q => ({
    totals: { runs: q.since === since ? 42 : 33, failed: 4, costUsd: 5 }, counts: { groupsTotal: 9, distinctPeople: 8 },
    truncated: false,
  } as RunsSummary));
  const { result } = renderHook(() => usePeriodTotals(state));
  await waitFor(() => expect(result.current.data).toMatchObject({
    source: "runIndex", current: { runs: 42, people: 8, failedSpend: null }, previous: { runs: 33 },
  }));
  expect(result.current.unavailable).toBe(false);
  expect(summarize.mock.calls.map(([q]) => q)).toEqual([current, previous].map(q => ({ ...q, groupBy: "session", limit: 1 })));
});

function goal(slug: string, session: string | null = null, enabled = true): Goal {
  return {
    slug, session, enabled, name: slug, description: "", source: "runtime", createdAt: 0, updatedAt: 0,
    matcher: { kind: "run_status", status: "completed" },
  };
}

const many = Array.from({ length: 11 }, (_, i) => goal("g" + i, "s" + i));

it("uses distinct enabled sessions up to ten, with unscoped goals covering everyone", () => {
  expect(goalScope([])).toEqual([]);
  expect(goalScope([goal("a", "x"), goal("b", "x"), goal("c", "y"), goal("off", null, false)])).toEqual(["x", "y"]);
  expect(goalScope([...many.slice(0, 10), goal("another", "s0")])).toHaveLength(10);
  expect(goalScope(many)).toBeUndefined();
  expect(goalScope([...many, goal("all")])).toEqual([]);
});

// Exercise the same guard as the Worker, then execute the statement against local tables.
const guardPath = "../../v2/worker/src/observability/sql-guard.ts";
const { guardAndRewriteSql } = await import(guardPath);
function warehouse(fixtures: string) {
  const { DatabaseSync } = createRequire(import.meta.url)("node:sqlite");
  const db = new DatabaseSync(":memory:");
  onTestFinished(() => db.close());
  db.exec(`
    CREATE TABLE runs (run_id, session_id, agent, user_id, ts, status, cost_usd);
    CREATE TABLE outcomes (run_id, goal_slug);
    ${fixtures}`);
  sql.mockImplementation(async (query, limit) => {
    guardAndRewriteSql(query, { tenantId: "tenant", schemaVersion: "v3", oauth: true, defaultLimit: limit });
    const rows = db.prepare(query).all();
    expect(rows.length).toBeLessThanOrEqual(limit);
    return page(rows);
  });
}

const iso = (ms: number) => new Date(ms).toISOString();

it("counts a person once across sessions, runs and hits while keeping each goal's own denominator", async () => {
  warehouse(`
    INSERT INTO runs (run_id, session_id, agent, user_id, ts) VALUES
      ('a', 's''1', 'a''b', 'amy', '${iso(since)}'),
      ('b', 's2', 'a''b', 'amy', '${iso(since + 1)}'),
      ('c', 's2', 'a''b', 'bea', '${iso(until - 1)}'),
      ('d', 's3', 'a''b', 'cam', '${iso(since)}'),
      ('e', 's2', 'a''b', '', '${iso(since)}'),
      ('f', 's2', 'a''b', NULL, '${iso(since)}'),
      ('g', 's2', 'other', 'dee', '${iso(since)}'),
      ('h', 's2', 'a''b', 'eve', '${iso(until)}');
    INSERT INTO outcomes VALUES
      ('a', 'go''al'), ('a', 'go''al'), ('a', 'all'), ('b', 'paid'), ('b', 'all'),
      ('c', 'past'), ('e', 'paid'), ('f', 'paid'), ('g', 'paid'), ('h', 'paid');`);
  const scoped = [goal("go'al", "s'1"), goal("paid", "s2")];
  const q = { since, until, agent: "a'b", goals: [...scoped, goal("all"), goal("off", null, false)] };
  const { signal } = new AbortController();
  expect(await readGoalPeople(q, signal)).toEqual({
    people: 3, reached: 2, eligible: 3, rate: 2 / 3,
    goals: {
      "go'al": { eligible: 1, reached: 1, rate: 1 }, paid: { eligible: 2, reached: 1, rate: 0.5 },
      all: { eligible: 3, reached: 1, rate: 1 / 3 },
    },
  });
  expect(sql).toHaveBeenCalledTimes(1);
  const statement = sql.mock.calls[0][0];
  expect(sql).toHaveBeenCalledWith(statement, 1, signal);
  expect(statement).toContain(timeFilter(q) + " AND agent = 'a''b'");
  expect(statement).toContain("goal_slug = 'go''al'");
  expect(statement).toContain("session_id = 's''1'");
  expect(statement).not.toContain(" AS eligible_2");
  expect(statement).not.toContain(" AS reached_3");
  expect(statement).not.toContain(" IN (");
  expect(await readGoalPeople({ ...q, goals: scoped })).toMatchObject({ people: 3, eligible: 2, reached: 2, rate: 1 });
  expect(sql.mock.calls[1][0]).toContain("session_id IN ('s''1', 's2')");
  expect(await readGoalPeople({ ...q, goals: [] })).toEqual({ people: 3, reached: 2, eligible: 3, rate: 2 / 3, goals: {} });
  expect(sql.mock.calls[2][0]).toContain("SELECT run_id AS hit_run FROM outcomes GROUP BY 1");
});

it("keeps per-goal rates and daily counts when the headline scope is unknown", async () => {
  warehouse(`INSERT INTO runs (run_id, session_id, user_id, ts) VALUES ('a', 's0', 'one', '${iso(since)}');
    INSERT INTO outcomes VALUES ('a', 'g0');`);
  const result = await readGoalPeople({ since, until, goals: many });
  expect(result).toMatchObject({ people: 1, reached: 1, eligible: undefined, rate: undefined });
  expect(result.goals.g0).toEqual({ eligible: 1, reached: 1, rate: 1 });
  expect(result.goals.g1).toEqual({ eligible: 0, reached: 0, rate: undefined });
  const daily = await readGoalPeopleDaily({ days, until, goals: many });
  expect(daily[0]).toEqual({ day: days[0], people: 1, reached: 1, eligible: undefined, rate: null });
  expect(daily[1]).toEqual({ day: days[1], people: 0, reached: 0, eligible: undefined, rate: null });
  for (const [query] of sql.mock.calls) expect(query).not.toContain(" IN (");
});

it("rejects oversized goal queries before sending them", async () => {
  const goals = [goal("x".repeat(8192), "y".repeat(8192))];
  await expect(readGoalPeople({ since, until, goals })).rejects.toThrow(/length limit/);
  await expect(readGoalPeopleDaily({ days, until, goals })).rejects.toThrow(/length limit/);
  expect(sql).not.toHaveBeenCalled();
});

it("fits a 30-day chart and its full history into one guarded scoped statement", async () => {
  warehouse("");
  const chart = chartQuery("30d", now, "sales");
  const result = await readDaily({ ...chart, goals: many.slice(0, 10) });
  expect(result.days).toHaveLength(30);
  expect(sql).toHaveBeenCalledTimes(1);
  expect(sql).toHaveBeenCalledWith(expect.stringContaining("THEN 57"), 58, undefined);
});

it("accepts digit strings and preserves a zero rate", async () => {
  sql.mockResolvedValue(page([{ people: "5", eligible: "3", reached: "1", reached_0: "0", eligible_0: "3" }]));
  expect(await readGoalPeople({ ...current, goals: [goal("paid", "s")] })).toEqual({
    people: 5, reached: 1, eligible: 3, rate: 1 / 3, goals: { paid: { eligible: 3, reached: 0, rate: 0 } },
  });
});

it.each([null, undefined, "", " 1", "1.2", "1e2", "9007199254740992", 1.5, -1, NaN, Infinity, true, [1]].map(value => ({ value })))(
  "rejects malformed people counts ($value)", async ({ value }) => {
    sql.mockResolvedValue(page([{ people: 1, reached: 1, reached_0: value }]));
    await expect(readGoalPeople({ since, until, goals: [goal("one")] })).rejects.toThrow("Invalid analytics count");
  },
);

it.each([[2, 8], [10, 1]])("buckets distinct people across local midnight in month %i", async (month, date) => {
  vi.stubEnv("TZ", "America/Chicago");
  const local = (offset: number) => +new Date(2026, month, date + offset);
  const end = local(2) - 100;
  const span = rangeWindow("7d", end).days.slice(-3);
  warehouse(`
    INSERT INTO runs (run_id, session_id, agent, user_id, ts) VALUES
      ('a', 's', 'sales', 'amy', '${iso(local(0))}'),
      ('b', 's', 'sales', 'amy', '${iso(local(1) - 1)}'),
      ('c', 's', 'sales', 'bea', '${iso(local(1) - 1)}'),
      ('d', 'other', 'sales', 'cam', '${iso(local(1) - 1)}'),
      ('e', 's', 'sales', 'amy', '${iso(local(1))}'),
      ('f', 's', 'sales', 'bea', '${iso(end)}'),
      ('g', 's', 'other', 'dee', '${iso(local(-1))}');
    INSERT INTO outcomes VALUES ('a', 'paid'), ('a', 'shipped'), ('b', 'paid'), ('f', 'paid');`);
  const goals = [goal("paid", "s"), goal("shipped", "s")];
  const result = await readGoalPeopleDaily({ days: span, until: end, agent: "sales", goals });
  expect(result).toEqual([
    { day: span[0], people: 0, reached: 0, eligible: 0, rate: null },
    { day: span[1], people: 3, reached: 1, eligible: 2, rate: 0.5 },
    { day: span[2], people: 1, reached: 0, eligible: 1, rate: 0 },
  ]);
  expect(sql).toHaveBeenCalledTimes(1);
  const [query, limit] = sql.mock.calls[0];
  expect(limit).toBe(3);
  expect(query).toContain(timeFilter({ since: local(-1), until: end }));
  for (let i = 0; i < 3; i++) expect(query).toContain(`WHEN ts < '${iso(local(i))}' THEN ${i}`);
  expect(query).toContain("session_id IN ('s')");
});

it("rejects invalid or repeated buckets and propagates ordinary chart errors", async () => {
  const q = { days, until, goals: [], inRange: days, usualDays: [] };
  const row = { idx: "0", people: "2", reached: "1" };
  sql.mockResolvedValueOnce(page([row, row])).mockResolvedValueOnce(page([{ ...row, idx: days.length }]))
    .mockResolvedValueOnce(page([{ ...row, people: false }])).mockRejectedValueOnce(new ApiError(400, "Bad query"));
  await expect(readDaily(q)).rejects.toThrow("Invalid daily bucket");
  await expect(readDaily(q)).rejects.toThrow("Invalid daily bucket");
  await expect(readDaily(q)).rejects.toThrow("Invalid analytics count");
  await expect(readDaily(q)).rejects.toMatchObject({ status: 400 });
});

it("compares both windows in two queries and keeps goals with only hits or previous eligibility", async () => {
  const goals = [goal("prior", "a"), goal("unused", "b"), goal("hit", "c")];
  vi.mocked(api.listGoals).mockResolvedValue(goals);
  const empty = { reached_0: 0, eligible_0: 0, reached_1: 0, eligible_1: 0, reached_2: 0, eligible_2: 0 };
  sql.mockResolvedValueOnce(page([{ ...empty, people: 4, reached: 1, eligible: 0, reached_2: 1 }]))
    .mockResolvedValueOnce(page([{ ...empty, people: 7, reached: 0, eligible: 5, eligible_0: 5 }]));
  const { signal } = new AbortController();
  const table = await readGoalRows({ current, previous }, signal);
  expect(api.listGoals).toHaveBeenCalledWith({ enabled: true }, signal);
  expect(sql).toHaveBeenCalledTimes(2);
  for (const window of [current, previous]) {
    expect(sql).toHaveBeenCalledWith(expect.stringContaining(timeFilter(window)), 1, signal);
  }
  expect(table.current).toMatchObject({ people: 4, reached: 1, eligible: 0, rate: undefined });
  expect(table.previous).toMatchObject({ people: 7, reached: 0, eligible: 5, rate: 0 });
  expect(table.rows).toEqual([
    { goal: goals[0], current: table.current.goals.prior, previous: { eligible: 5, reached: 0, rate: 0 } },
    { goal: goals[2], current: { eligible: 0, reached: 1, rate: undefined }, previous: table.previous.goals.hit },
  ]);
});

it("shares enabled goals with the chart and reads overlapping context and usual days once", async () => {
  const goals = [goal("paid", "s")];
  vi.mocked(api.listGoals).mockResolvedValue(goals);
  const chart = chartQuery("7d", now, "sales");
  sql.mockImplementation(async query => {
    if (!query.includes(" AS idx,")) return page([{ people: 3, eligible: 0, reached: 0, eligible_0: 0, reached_0: 0 }]);
    const history = Array.from({ length: 14 }, (_, i) => ({ idx: String(14 + i), people: 30, eligible: "20", reached: i }));
    return page([...history, { idx: 28, people: 5, eligible: 4, reached: 3 }]);
  });
  const { result } = renderHook(() => {
    const table = useGoalRows({ current, previous });
    const daily = useDaily({ ...chart, goals: table.goals }, !!table.goals);
    return { table, daily };
  });
  await waitFor(() => expect(result.current.daily.data?.days).toHaveLength(14));
  expect(api.listGoals).toHaveBeenCalledTimes(1);
  expect(result.current.table.data?.rows).toEqual([]);
  expect(sql).toHaveBeenCalledTimes(3);
  expect(sql).toHaveBeenCalledWith(expect.stringContaining("session_id IN ('s')"), 35, expect.anything());
  expect(result.current.daily.data?.usual).toEqual({ low: 0.1, high: 0.55 });
  expect(result.current.daily.data?.days[6]).toEqual({ day: chart.days[6], inRange: false, people: 30, reached: 13, rate: 0.65 });
  expect(result.current.daily.data?.days[7]).toEqual({ day: days[0], inRange: true, people: 5, reached: 3, rate: 0.75 });
});

function summary(failed: number, runs = 100, truncated = false) {
  return { totals: { failed, runs }, truncated } as RunsSummary;
}

it("settles current and previous summaries independently in slug order", async () => {
  const slugs = ["working", "no-current", "no-previous"];
  summarize.mockImplementation(async q => {
    const latest = q.since === since;
    if (q.agent === (latest ? "no-current" : "no-previous")) throw new Error("Unavailable");
    return summary(latest ? 10 : 4);
  });
  const { signal } = new AbortController();
  const rows = await readAgentStats({ slugs, since, until, prevSince, prevUntil }, signal);
  expect(rows).toEqual([
    { slug: slugs[0], summary: summary(10), previous: summary(4) },
    { slug: slugs[1], failed: true },
    { slug: slugs[2], summary: summary(10), previous: undefined },
  ]);
  expect(summarize).toHaveBeenCalledTimes(6);
  for (const agent of slugs) {
    for (const window of [current, previous]) {
      expect(summarize).toHaveBeenCalledWith({ ...window, agent, groupBy: "session", limit: 1 }, signal);
    }
  }
});

it("shows only significant failure changes with complete summaries", () => {
  const change = (previous?: RunsSummary, summary?: RunsSummary) => failedChange({ slug: "sales", previous, summary });
  expect(change(summary(2), summary(20))).toEqual({ moved: "up", previousRate: 0.02 });
  expect(change(summary(20), summary(2))).toEqual({ moved: "down", previousRate: 0.2 });
  expect(change(summary(10), summary(11))).toBeUndefined();
  expect(change(summary(0, 29), summary(80))).toBeUndefined();
  expect(change(summary(0), summary(20, 29))).toBeUndefined();
  expect(change(summary(20, 100, true), summary(0))).toBeUndefined();
  expect(change(summary(20), summary(0, 100, true))).toBeUndefined();
  expect(change(undefined, summary(20))).toBeUndefined();
  expect(change(summary(20))).toBeUndefined();
});

it("groups only generated agents with the default name or no v2 name", () => {
  const slug = "untitled-12345678-abcd-4abc-80ab-123456abcdef";
  const agent = { slug, name: "Untitled agent" } as Agent;
  expect(isUntitledAgent(agent)).toBe(true);
  expect(isUntitledAgent({ slug: slug.toUpperCase() } as Agent)).toBe(true);
  expect(isUntitledAgent({ ...agent, name: "Support" })).toBe(false);
  expect(isUntitledAgent({ ...agent, slug: "untitled-support" })).toBe(false);
  expect(isUntitledAgent({ ...agent, slug: slug + "f" })).toBe(false);
});

it("sums untitled runs by session and excludes renamed agents in the same statement", async () => {
  warehouse(`INSERT INTO runs (session_id, agent, ts, status, cost_usd) VALUES
    ('s1', 'untitled-a', '${iso(since)}', 'completed', 1.5),
    ('s1', 'untitled-a', '${iso(since)}', 'failed', 0.25),
    ('s2', 'untitled-b', '${iso(until - 1)}', 'failed', 0.5),
    ('s3', 'untitled-renamed', '${iso(since)}', 'completed', 3),
    ('s4', 'untitled-quote''s', '${iso(since)}', 'failed', 5),
    ('s5', 'other', '${iso(since)}', 'completed', 2),
    ('s6', 'untitled-a', '${iso(until)}', 'failed', 10);`);
  const exclude = ["untitled-renamed", "untitled-quote's"];
  const { signal } = new AbortController();
  expect(await readUntitledStats({ since, until, exclude }, signal)).toEqual({ sessions: 2, runs: 3, failed: 2, spendUsd: 2.25 });
  expect(sql).toHaveBeenCalledTimes(1);
  expect(sql).toHaveBeenCalledWith(expect.stringContaining(
    "agent LIKE 'untitled-%' AND agent NOT IN ('untitled-renamed', 'untitled-quote''s')",
  ), 1, signal);
  expect(await readUntitledStats({ ...previous, exclude: [] })).toEqual({ sessions: 0, runs: 0, failed: 0, spendUsd: 0 });
  expect(sql.mock.calls[1][0]).not.toContain("NOT IN");
});

it("parses numeric SQL strings for untitled agents and rejects invalid counts or spend", async () => {
  const q = { since, until, exclude: [] };
  const row = { sessions: "4", runs: "7", failed: "1", spend: "2.5e-3" };
  sql.mockResolvedValueOnce(page([row]));
  expect(await readUntitledStats(q)).toEqual({ sessions: 4, runs: 7, failed: 1, spendUsd: 0.0025 });
  for (const invalid of [{ runs: -1 }, { sessions: null }, { failed: "0.5" }, { spend: "" }, { spend: false }, { spend: Infinity }]) {
    sql.mockResolvedValueOnce(page([{ ...row, ...invalid }]));
    await expect(readUntitledStats(q)).rejects.toThrow("Invalid analytics");
  }
});
