import { createElement, type ReactNode } from "react";
import { cleanup, renderHook, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { api } from "@/lib/client/api";
import { ApiError } from "@/lib/client/request";
import type { Agent, Budget, PersonDetail, SqlResult } from "@/lib/client/types";
import { rangeWindow, type HomeState } from "@/lib/home-state";
import { capView, useBreakdown, useCap, useCostNotes, useFailedSpend } from "@/pages/home/spend/data";
import { RenamedUntitled } from "@/pages/home/usage/queries";
import { useAgentRows, useDaily, usePeople, usePeriodTotals, useTools } from "@/pages/home/usage/data";
import type { Read } from "@/pages/home/usage/model";
import { bucketWidth, durationBucket, moneyBucket, nearestRank } from "@/pages/home/usage/percentiles";
import { chartDays, dayCase, historyDays } from "@/pages/home/usage/period";

vi.mock("@/lib/client/api", async importOriginal => {
  const { selectApi } = await importOriginal<typeof import("@/lib/client/api")>();
  const { api, columns } = selectApi(true);
  return { columns, api: { ...api, sql: vi.fn(), summarizeRuns: vi.fn(), listPeople: vi.fn(), getPerson: vi.fn(), getBudget: vi.fn() } };
});

// The console still uses Node 20 declarations. The test runner has Node's built-in SQLite.
type Database = {
  exec(sql: string): void;
  prepare(sql: string): { all(...args: number[]): Record<string, unknown>[] };
  close(): void;
};
const { DatabaseSync } = process.getBuiltinModule("node:sqlite") as { DatabaseSync: new (path: string) => Database };
let db: Database;
let histogramPage: number;
const iso = (ms: number) => new Date(ms).toISOString();
const now = +new Date(2026, 11, 14, 15, 5);
const state = { range: "7d", window: rangeWindow("7d", now) } as HomeState;
const { since, until, prevSince, prevUntil } = state.window;

beforeEach(() => {
  histogramPage = 1;
  db = new DatabaseSync(":memory:");
  db.exec(`
    CREATE TABLE runs (run_id, session_id, agent, user_id, ts, status, cost_usd, duration_ms, handoff);
    CREATE TABLE calls (run_id, session_id, ts, call_kind, model, tool_name, ok, cost_usd, cost_status, duration_ms);
    CREATE TABLE errors (run_id, session_id, ts, issue_key, layer, category, tool_name);
    CREATE TABLE outcomes (run_id, session_id, ts, user_id);
    INSERT INTO runs (run_id,session_id,agent,user_id,ts,status,cost_usd,duration_ms) VALUES
      ('a','s1','alpha','one','${iso(since)}','failed',4.25,1100),
      ('b','s1','alpha','two','${iso(since + 100)}','failed',2,9000),
      ('c','s2','beta','one','${iso(until - 1)}','failed',1,20200),
      ('d','s3',NULL,NULL,'${iso(since + 300)}','failed',0.5,999),
      ('e','s4','', '','${iso(since + 400)}','completed',0.25,1),
      ('f','s5','before','gone','${iso(prevSince)}','completed',5,2000),
      ('g','s1','alpha','one','${iso(prevUntil - 1)}','completed',3,2000),
      ('h','s2','beta',NULL,'${iso(prevUntil - 1)}','completed',1,2000),
      ('i','s2','beta','two','${iso(until)}','failed',400,300);
    INSERT INTO calls VALUES
      ('a','s1','${iso(since - 100)}','model','org/provider/m',NULL,TRUE,3,'estimated',300),
      ('a','s1','${iso(since - 50)}','tool',NULL,'write',FALSE,1,'billed',500),
      ('b','s1','${iso(since)}','tool',NULL,'write',TRUE,0.5,'pending',1200),
      ('g','s1','${iso(prevSince)}','tool',NULL,'read',TRUE,2,'billed',400),
      ('i','s2','${iso(until - 20)}','model','late',NULL,FALSE,300,'estimated',100);
    INSERT INTO outcomes VALUES
      ('a','s1','${iso(since)}','one'), ('c','s2','${iso(until - 1)}','one'),
      ('a','s1','${iso(until)}','one');
  `);
  vi.mocked(api.sql).mockImplementation(async (query, limit) => {
    // Normalize ISO literals to the storage precision, as the stand-in does.
    const normalized = query.replace(/T(\d\d:\d\d:\d\d)Z/g, "T$1.000Z");
    const rows = db.prepare(normalized.replace(/LIMIT \d+/, `LIMIT ${limit + 1}`)).all();
    // Simulate a reply cut short by the byte limit, even on a small histogram.
    const size = query.includes(" AS value,") ? Math.min(limit, histogramPage) : limit;
    const truncated = rows.length > size;
    const coverage = { truncated, dataStartAt: iso(prevSince), freshnessLagMs: 601_000 };
    return { rows: rows.slice(0, size), truncated, cut: truncated, coverage } as SqlResult<never>;
  });
  vi.mocked(api.listPeople).mockRejectedValue(new Error());
  vi.mocked(api.getPerson).mockRejectedValue(new ApiError(404, ""));
});

afterEach(() => {
  cleanup();
  db.close();
  vi.resetAllMocks();
});

async function read<T>(hook: () => Read<T>, agents?: Agent[]) {
  // Home reads the Agents list once and hands the renamed untitled ones to Usage and Spend.
  const wrapper = agents && (({ children }: { children: ReactNode }) =>
    createElement(RenamedUntitled, { agents, children }));
  const { result } = renderHook(hook, { wrapper });
  await waitFor(() => expect(result.current.loading).toBe(false));
  expect(result.current.error).toBeUndefined();
  expect(result.current.data).toBeDefined();
  return result.current.data!;
}

it.each([
  ["today", 7, 1, "2026-12-28"], ["7d", 14, 7, "2026-12-21"], ["30d", 30, 30, "2026-12-05"],
] as const)("builds %s context across New Year", (range, length, inside, start) => {
  const { days } = rangeWindow(range, new Date(2027, 0, 3, 12));
  const chart = chartDays({ range, days });
  expect(chart).toHaveLength(length);
  expect(chart[0].day).toBe(start);
  expect(chart.filter(d => d.inRange).map(d => d.day)).toEqual(days);
  expect(chart.filter(d => d.inRange)).toHaveLength(inside);
  expect(chart.filter(d => d.isToday)).toEqual([chart.at(-1)]);
  expect(chart.at(-1)?.until).toBe(+new Date(2027, 0, 4));
});

it.each([[2, 8], [10, 1]])("uses consecutive local midnights across DST in month %i", (month, date) => {
  const { days } = rangeWindow("7d", new Date(2026, month, date + 3));
  const chart = chartDays({ range: "7d", days });
  expect(chart[10]).toMatchObject({ since: +new Date(2026, month, date), until: +new Date(2026, month, date + 1) });
  expect(chart.every((d, i) => !i || d.since === chart[i - 1].until)).toBe(true);
});

it("fits all 58 days, including history, into a single guarded statement", () => {
  const { days } = rangeWindow("30d", now);
  const all = [...historyDays(days), ...chartDays({ range: "30d", days })];
  expect(all).toHaveLength(58);
  expect(all[27].until).toBe(all[28].since);
  const expression = dayCase("r.ts", all);
  expect(expression.length).toBeLessThan(3500);
  expect(expression).toContain("THEN 57");
});

it("keeps 90 days of agent-filtered runs, tools and session spend within the v3 SQL guard", async () => {
  const guardPath = "../../v2/worker/src/observability/sql-guard.ts";
  const { guardAndRewriteSql } = await import(guardPath);
  const home: HomeState = { ...state, range: "90d", window: rangeWindow("90d", now), agent: "alpha" };
  const daily = await read(() => useDaily(home));
  const tools = await read(() => useTools(home, true));
  const sessions = await read(() => useBreakdown(home, "session", { limit: 5 }));
  expect(daily.days.map(row => row.day)).toEqual(home.window.days);
  expect(tools.days.map(row => row.day)).toEqual(home.window.days);
  expect(sessions.rows[0]).toMatchObject({ key: "s1", runs: 3, spend: 9.25 });
  for (const [sql] of vi.mocked(api.sql).mock.calls) {
    guardAndRewriteSql(sql, { tenantId: "tenant", schemaVersion: "v3" });
  }
});

it("takes exact nearest ranks over a weighted unsorted histogram", () => {
  const histogram = [{ value: 8, n: 1 }, { value: 4, n: 10 }, { value: 6, n: 9 }];
  expect(nearestRank([], 0.5)).toBeNull();
  expect(nearestRank(histogram, 0.5)).toBe(4);
  expect(nearestRank(histogram, 0.95)).toBe(6);
  expect(nearestRank(histogram, 1)).toBe(8);
});

it("executes monotonic SQL buckets on both sides of every tier and cent boundary", () => {
  for (const [kind, sql, values] of [
    ["duration", durationBucket("v"), [0, 99, 100, 9999, 10000, 99999, 100000, 599999, 600000, 659999, 660000]],
    ["money", moneyBucket("v"), [0, 0.00999, 0.01, 0.28999999, 0.29, 9.999, 10, 10.1, 99.999, 100, 999.99, 1000, 1011]],
  ] as const) {
    const stmt = db.prepare(`SELECT ${sql} AS bucket FROM (SELECT ? AS v)`);
    let last = -1;
    for (const value of values) {
      const lower = Number(stmt.all(value)[0].bucket);
      expect(lower).toBeGreaterThanOrEqual(last);
      expect(lower).toBeLessThanOrEqual(value);
      expect(value).toBeLessThan(Number((lower + bucketWidth(lower, kind)).toFixed(2)));
      last = lower;
    }
  }
});

it("keeps half-open period totals, chart context, coverage and picked-day lag separate", async () => {
  const totals = await read(() => usePeriodTotals(state));
  expect(totals.current).toEqual({ runs: 5, failedRuns: 4, spend: 8, failedSpend: 7.75, people: 2, sessions: 4, durationMs: 31300 });
  expect(totals.previous.runs).toBe(3);
  expect(totals.comparable).toBe(true);
  const daily = await read(() => useDaily(state));
  expect(daily.days[7]).toMatchObject({ runs: 4, failedRuns: 3, spend: 7 });
  expect(daily.days.at(-1)).toMatchObject({ runs: 1, failedRuns: 1 });
  expect(daily.lagMs).toBe(601_000);
  expect(daily.usual.runs).toBeUndefined();
  const day = "2026-12-08";
  const picked = { ...state, day, window: rangeWindow("7d", now, day) };
  expect((await read(() => useDaily(picked))).lagMs).toBeUndefined();
  expect((await read(() => usePeriodTotals(picked))).current.runs).toBe(4);
});

it("pages duration histograms, counts distinct people once, and keeps previous-only agents", async () => {
  const agents = await read(() => useAgentRows(state));
  expect(agents.total).toMatchObject({ runs: 5, previousRuns: 3, people: 2, p50Ms: 1100, p95Ms: 20000 });
  expect(agents.rows.map(r => r.agent)).toEqual(["", "alpha", "beta", "before"]);
  expect(agents.rows.at(-1)).toMatchObject({ runs: 0, previousRuns: 1, p50Ms: null });
  expect(vi.mocked(api.sql).mock.calls.some(([s]) => s.endsWith("OFFSET 4"))).toBe(true);
});

const uuid = (n: number) => `untitled-0000000${n}-0000-4000-8000-00000000000${n}`;

it("folds untitled agents into one row on Usage and Spend, but not the ones someone renamed", async () => {
  db.exec(`INSERT INTO runs (run_id,session_id,agent,user_id,ts,status,cost_usd,duration_ms) VALUES
    ('u1','s6','${uuid(1)}','one','${iso(since + 500)}','failed',2,3000),
    ('u2','s7','${uuid(2)}','two','${iso(since + 600)}','completed',1,5000),
    ('u3','s8','${uuid(3)}','two','${iso(since + 700)}','completed',0.5,7000),
    ('u4','s9','${uuid(4)}','three','${iso(prevUntil - 1)}','completed',4,1000)`);
  const agent = (slug: string, name: string | null) => ({ slug, name }) as Agent;
  const listed = [agent("alpha", "alpha"), agent(uuid(1), "Untitled agent"), agent(uuid(2), null), agent(uuid(3), "Refund helper")];
  const usage = await read(() => useAgentRows(state), listed);
  expect(usage.rows.map(r => r.agent).sort()).toEqual(["", "alpha", "beta", "before", uuid(3), "untitled-*"].sort());
  expect(usage.rows.filter(r => r.agent === "untitled-*")).toEqual([
    expect.objectContaining({ runs: 2, previousRuns: 1, people: 2, failedRuns: 1, spend: 3, p50Ms: 3000, p95Ms: 5000 }),
  ]);
  expect(usage.rows.find(r => r.agent === uuid(3))).toMatchObject({ runs: 1, spend: 0.5 });
  expect(usage.rows.some(r => r.agent === uuid(1) || r.agent === uuid(2))).toBe(false);
  expect(usage.total).toMatchObject({ runs: 8, previousRuns: 4 });
  const spend = await read(() => useBreakdown(state, "agent", { limit: 5 }), listed);
  expect(spend.rows.filter(r => r.kind === "untitledAgents")).toEqual([
    expect.objectContaining({ key: "untitledAgents", name: "", spend: 3, previous: 4, runs: 2 }),
  ]);
  expect(spend.rows.filter(r => r.name === uuid(3))).toHaveLength(1);
  expect(spend.rows.reduce((sum, r) => sum + r.spend, 0)).toBeCloseTo(spend.total.spend);
});

it("carries the last bucket forward when the histogram exceeds the SQL offset ceiling", async () => {
  histogramPage = 1000;
  const values = Array.from({ length: 11_001 }, (_, i) => `('c','s2','${iso(since)}','tool','t''s',TRUE,0,${60_000 * (10 + i)})`);
  db.exec(`INSERT INTO calls (run_id,session_id,ts,call_kind,tool_name,ok,cost_usd,duration_ms) VALUES ${values.join(",")}`);
  const tools = await read(() => useTools(state, true));
  expect(tools.rows[0]).toMatchObject({ calls: 11_001, p50Ms: 5510 * 60_000, p95Ms: 10460 * 60_000 });
  const statements = vi.mocked(api.sql).mock.calls.map(([s]) => s);
  expect(statements.some(s => s.endsWith("OFFSET 10000"))).toBe(true);
  expect(statements.some(s => s.includes("OFFSET 11000"))).toBe(false);
});

it("withholds percentiles and time shares when durations are incomplete", async () => {
  db.exec("UPDATE runs SET duration_ms = NULL WHERE run_id = 'a'");
  db.exec("UPDATE calls SET duration_ms = NULL WHERE run_id IN ('a','b')");
  const agents = await read(() => useAgentRows(state));
  expect(agents.total.p50Ms).toBeNull();
  expect(agents.rows.find(r => r.agent === "alpha")?.p95Ms).toBeNull();
  expect(agents.rows.find(r => r.agent === "beta")?.p95Ms).toBe(20000);
  const tools = await read(() => useTools(state, true));
  expect(tools.rows[0]).toMatchObject({ p50Ms: null, p95Ms: null, shareOfRunTime: null });
});

it("treats a person's unzoned last visit as UTC", async () => {
  db.exec("UPDATE runs SET ts = '2026-12-13 02:00:00' WHERE run_id = 'c'");
  const people = await read(() => usePeople(state, { sort: "lastSeen", limit: 1 }));
  expect(people.rows[0]).toMatchObject({ id: "one", lastSeen: Date.UTC(2026, 11, 13, 2) });
});

it("enriches the shown people only, keeps optional reads optional and changes sort without stale data", async () => {
  vi.mocked(api.getPerson).mockResolvedValueOnce({ firstSeen: 100 } as PersonDetail);
  const { result, rerender } = renderHook((sort: "runs" | "lastSeen") => usePeople(state, { sort, limit: 1 }),
    { initialProps: "runs" as "runs" | "lastSeen" });
  await waitFor(() => expect(result.current.data?.more).toBe(true));
  expect(result.current.data?.rows).toEqual([{ id: "one", runs: 2, goalHits: 3, agent: "alpha", agentCount: 2,
    spend: 5.25, lastSeen: until - 1, firstSeen: 100 }]);
  expect(result.current.data?.newPeople).toBeUndefined();
  expect(api.getPerson).toHaveBeenCalledTimes(1);
  rerender("lastSeen");
  expect(result.current.data).toBeUndefined();
  await waitFor(() => expect(result.current.data?.rows[0].firstSeen).toBe(100));
  expect(api.getPerson).toHaveBeenCalledTimes(1);
  const filtered = await read(() => usePeople({ ...state, agent: "alpha" }, { sort: "spend", limit: 1 }));
  expect(filtered.rows[0]).toMatchObject({ id: "one", goalHits: 2, agentCount: 1 });
  expect(filtered.newPeople).toBeUndefined();
});

it("reads each person once when expanding People from 5 to 105 in steps of 25", async () => {
  for (let i = 0; i < 103; i++) {
    db.exec(`INSERT INTO runs (run_id,session_id,agent,user_id,ts,status,cost_usd,duration_ms) VALUES ('run${i}', 's1', 'alpha', 'person${i}', '${iso(since)}', 'completed', 1, 100)`);
  }
  vi.mocked(api.getPerson).mockResolvedValue({ firstSeen: 100 } as PersonDetail);
  const { result, rerender } = renderHook((limit: number) => usePeople(state, { sort: "runs", limit }), { initialProps: 5 });
  for (const n of [5, 30, 55, 80, 105]) {
    rerender(n);
    await waitFor(() => expect(result.current.data?.rows).toHaveLength(n));
    expect(api.getPerson).toHaveBeenCalledTimes(n);
    expect(new Set(vi.mocked(api.getPerson).mock.calls.map(([id]) => id)).size).toBe(n);
  }
});

it("attributes each step to the call day and gates tool reads", async () => {
  const { result } = renderHook(() => useTools(state, false));
  expect(result.current.loading).toBe(false);
  renderHook(() => useBreakdown(state, "agent", { limit: 5 }, false));
  expect(api.sql).not.toHaveBeenCalled();
  const tools = await read(() => useTools(state, true));
  expect(tools.current).toEqual({ calls: 1, failed: 0, spend: 0.5 });
  expect(tools.previous.calls).toBe(1);
  expect(tools.days[7]).toMatchObject({ calls: 1, failed: 0 });
  expect(tools.rows[0]).toMatchObject({ tool: "write", p50Ms: 1200, p95Ms: 1200, shareOfRunTime: 1700 / 31300 });
  expect(await read(() => useCostNotes(state))).toEqual({ estimatedCalls: 1, pendingCalls: 1 });
});

it.each(["model", "tool", "agent", "person", "session"] as const)("reconciles both periods for %s, including unassigned runs", async by => {
  const { rows, total, typical, more } = await read(() => useBreakdown(state, by, { limit: 1 }));
  expect(total).toEqual({ spend: 8, previous: 9 });
  expect(rows.reduce((n, r) => n + r.spend, 0)).toBe(total.spend);
  expect(rows.reduce((n, r) => n + (r.previous ?? 0), 0)).toBe(total.previous);
  expect(rows.every(r => r.spend >= 0 && (r.previous ?? 0) >= 0)).toBe(true);
  if (by === "model") {
    expect(rows[0]).toMatchObject({ kind: "notModelCalls", spend: 5, previous: 9 });
    expect(rows[1]).toMatchObject({ key: "org/provider/m", name: "m", spend: 3, estimatedCalls: 1, previous: null });
  } else if (by === "tool") {
    expect(rows.find(r => r.kind === "runningTime")).toMatchObject({ spend: 3.5, previous: 7 });
    expect(rows.find(r => r.name === "read")).toMatchObject({ spend: 0, calls: 0, previous: 2 });
  } else if (by === "agent") {
    expect(rows.find(r => r.kind === "noAgent")).toMatchObject({ runs: 2, spend: 0.75 });
  } else if (by === "session") {
    expect(more).toBe(true);
    expect(rows).toEqual([
      { kind: "session", key: "s1", name: "s1", runs: 2, spend: 6.25, previous: 3 },
      { kind: "otherSessions", key: "otherSessions", name: "", sessions: 3, runs: 3, spend: 1.75, previous: 6 },
    ]);
    const calls = vi.mocked(api.sql).mock.calls;
    expect(calls).toHaveLength(2);
    expect(calls[1][0]).toContain("ORDER BY spend DESC, label LIMIT 2");
  } else {
    expect(more).toBe(true);
    expect(typical).toEqual({ medianUnder: 2.01, topFivePercentOver: 5.25 });
    expect(rows).toMatchObject([
      { kind: "person", name: "one", spend: 5.25, previous: 3, agents: { first: "alpha", count: 2 } },
      { kind: "everyoneElse", people: 1, runs: 1, spend: 2, previous: 5 },
      { kind: "noPerson", runs: 2, spend: 0.75, previous: 1, agents: { first: "", count: 0 } },
    ]);
  }
});

it("ranks only current sessions, breaks ties by id and reconciles previous-only sessions", async () => {
  db.exec("UPDATE runs SET cost_usd = 1 WHERE session_id = 's3'");
  const { rows, total, more } = await read(() => useBreakdown(state, "session", { limit: 4 }));
  expect(more).toBe(false);
  expect(rows.map(row => row.key)).toEqual(["s1", "s2", "s3", "s4", "otherSessions"]);
  expect(rows[2]).toMatchObject({ name: "s3", runs: 1, spend: 1, previous: null });
  expect(rows.at(-1)).toMatchObject({ sessions: 0, runs: 0, spend: 0, previous: 5 });
  expect(rows.reduce((sum, row) => sum + row.spend, 0)).toBe(total.spend);
  expect(rows.reduce((sum, row) => sum + (row.previous ?? 0), 0)).toBe(total.previous);
});

it("distinguishes a new free session from one with previous runs at zero cost", async () => {
  db.exec("UPDATE runs SET cost_usd = 0 WHERE session_id IN ('s2', 's3')");
  const { rows } = await read(() => useBreakdown(state, "session", { limit: 5 }));
  expect(rows.find(row => row.key === "s2")?.previous).toBe(0);
  expect(rows.find(row => row.key === "s3")?.previous).toBeNull();
});

it("applies the agent filter to session rankings, run counts and both periods", async () => {
  const filtered = { ...state, agent: "beta" };
  const { rows, total, more } = await read(() => useBreakdown(filtered, "session", { limit: 1 }));
  expect(more).toBe(false);
  expect(total).toEqual({ spend: 1, previous: 1 });
  expect(rows).toMatchObject([
    { kind: "session", key: "s2", runs: 1, spend: 1, previous: 1 },
    { kind: "otherSessions", sessions: 0, runs: 0, spend: 0, previous: 0 },
  ]);
});

it("chooses the last error once per run, breaking ties by issue key before summing costs", async () => {
  db.exec(`INSERT INTO errors VALUES
    ('a','s1',1,'a','model','early',''),('a','s1',2,'z','tool','tie','other'),
    ('a','s1',2,'b','tool','late','write'),('a','s1',2,'b','tool','late','write'),
    ('b','s1',3,'b','tool','late','write'),('c','s2',1,'z','tool','tie','other'),
    ('e','s4',1,'b','tool','late','write')`);
  const failed = await read(() => useFailedSpend(state));
  expect(failed.causes).toEqual([{ key: "b", layer: "tool", category: "late", tool: "write", failedRuns: 2, people: 2, spend: 6.25 }]);
  expect(failed.other).toEqual({ failedRuns: 2, spend: 1.5 });
  expect(failed.total).toEqual({ failedRuns: 4, spend: 7.75 });
});

const down = new ApiError(503, "", "analytics_backend_unavailable");
it("keeps both periods unavailable during warehouse downtime, and surfaces ordinary SQL errors on reload", async () => {
  vi.mocked(api.sql).mockRejectedValueOnce(down).mockRejectedValueOnce(new ApiError(400, ""));
  const { result } = renderHook(() => usePeriodTotals(state));
  await waitFor(() => expect(result.current.unavailable).toBe(true));
  expect(result.current.error).toBeUndefined();
  result.current.reload();
  await waitFor(() => expect(result.current.error?.status).toBe(400));
  expect(result.current.unavailable).toBe(false);
  expect(api.summarizeRuns).not.toHaveBeenCalled();
});

it("projects only from complete UTC ledger days, including gaps but excluding today", async () => {
  const budget: Budget = {
    monthSpendUsd: 27, monthlyCapUsd: null, balanceUsd: 10, starterCreditUsd: 0, autoTopUp: null,
    days: [{ day: "2026-12-28", spendUsd: 3 }, { day: "2026-12-30", spendUsd: 9 }, { day: "2026-12-31", spendUsd: 15 }],
  };
  vi.mocked(api.getBudget).mockResolvedValue(budget);
  const cap = await read(() => useCap(Date.UTC(2026, 11, 31, 12)));
  expect(cap.pace).toEqual({ days: 3, firstDay: "2026-12-28", lastDay: "2026-12-30", perDayUsd: 4 });
  expect(cap.monthEndsAt).toBe(Date.UTC(2027, 0, 1));
  expect(cap.projectedUsd).toBe(29);
  expect(capView(budget, Date.UTC(2026, 11, 30))).toMatchObject({ pace: null, projectedUsd: null });
  expect(capView(budget, Date.UTC(2027, 0, 5)).pace).toMatchObject({ days: 7, firstDay: "2026-12-29" });
  expect(api.sql).not.toHaveBeenCalled();
});
