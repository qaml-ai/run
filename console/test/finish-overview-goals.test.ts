import { createRequire } from "node:module";
import { cleanup, renderHook, waitFor } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import { timeFilter } from "@/lib/client/analytics";
import type { Goal, Session } from "@/lib/client/types";
import { rangeWindow, type HomeState } from "@/lib/home-state";
import { readGoalPeople, readGoalPeopleDaily } from "@/pages/home/outcomes/people";
import { readDaily, readGoalWindow } from "@/pages/home/overview/daily";
import { isActive, isWaiting, useLiveSessions, useOverview, useTopIssue, type Overview } from "@/pages/home/overview/data";
import { SQL_MAX_QUERY_CHARS } from "../../v2/shared/observability";

vi.mock("@/lib/client/api", async importOriginal => {
  const { selectApi } = await importOriginal<typeof import("@/lib/client/api")>();
  return selectApi(true);
});

const state = { range: "7d", window: rangeWindow("7d", new Date(2026, 11, 14, 15)) } as HomeState;
const { since, until, prevSince, prevUntil } = state.window;
const bounds = { since, until };
const iso = (at: number) => new Date(at).toISOString();
const page = (rows: object[]) => ({ rows, coverage: {}, scope: { tables: ["runs", "outcomes"] } });

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

it("ranks the leading error among runs that ended in the window, never the queue issue", async () => {
  const seen: string[] = [];
  vi.stubGlobal("fetch", async (_url: string, init: RequestInit) => {
    const { sql } = JSON.parse(String(init.body));
    seen.push(sql);
    return Response.json(page([{ issue_key: "error-4", n: 20 }]));
  });
  const { result } = renderHook(() => useTopIssue(bounds, 30));
  await waitFor(() => expect(result.current).toEqual({ key: "error-4", failedRunCount: 20 }));
  expect(seen[0]).toContain("'failed'");
  expect(seen[0]).not.toContain("admission");
});

function respondSql(answer: (sql: string) => object) {
  const read = vi.fn(async (_url: string, init: RequestInit) => {
    const { sql } = JSON.parse(String(init.body));
    return Response.json(answer(sql));
  });
  vi.stubGlobal("fetch", read);
  return read;
}

it("counts each identified person once per window or local day across multiple goals, runs and sessions", async () => {
  const { guardAndRewriteSql } = await vi.importActual<{
    guardAndRewriteSql(sql: string, options: { tenantId: string; schemaVersion: string }): unknown;
  }>("../../v2/worker/src/observability/sql-guard.ts");
  const { DatabaseSync } = createRequire(import.meta.url)("node:sqlite");
  const db = new DatabaseSync(":memory:");
  try {
    db.exec(`CREATE TABLE runs(run_id, session_id, agent, user_id, ts, status, cost_usd);
      CREATE TABLE outcomes(run_id, goal_slug);
      INSERT INTO runs VALUES
        ('a', 's''1', 'a''b', 'one', '${iso(since)}', 'completed', 1),
        ('b', 's2', 'a''b', 'one', '${iso(since)}', 'completed', 2),
        ('c', 's2', 'a''b', 'two', '${iso(since)}', 'failed', 3),
        ('d', 's3', 'a''b', 'three', '${iso(since)}', 'completed', 1),
        ('e', 's2', 'a''b', '', '${iso(since)}', 'completed', 1),
        ('f', 's2', 'a''b', NULL, '${iso(since)}', 'completed', 1),
        ('g', 's2', 'a''b', 'one', '${iso(until - 1)}', 'completed', 1),
        ('h', 's2', 'other', 'four', '${iso(since)}', 'completed', 1),
        ('i', 's2', 'a''b', 'late', '${iso(until)}', 'completed', 1);
      ALTER TABLE runs ADD COLUMN handoff;
      INSERT INTO outcomes VALUES ('a', 'g0'), ('a', 'other'), ('b', 'g1'), ('e', 'g1'),
        ('f', 'g1'), ('g', 'g1'), ('h', 'g1'), ('i', 'g1');`);
    const read = respondSql(sql => {
      guardAndRewriteSql(sql, { tenantId: "tenant", schemaVersion: "v3" });
      return page(db.prepare(sql).all());
    });
    const scoped = { ...bounds, sessions: ["s'1", "s2"], agent: "a'b" };
    const { signal } = new AbortController();
    expect(await readGoalWindow({ ...bounds, sessions: [] }, signal)).toEqual({ reached: 2, eligible: 4, rate: .5 });
    const overview = await readGoalWindow(scoped);
    expect(overview).toEqual({ reached: 1, eligible: 2, rate: .5 });
    expect(await readGoalWindow({ ...scoped, sessions: undefined })).toStrictEqual({
      reached: 1, eligible: undefined, rate: undefined,
    });
    expect(read).toHaveBeenCalledTimes(3);
    expect(read.mock.calls[0][1].signal).toBe(signal);
    for (const [i, [url, init]] of read.mock.calls.entries()) {
      expect(url).toBe("/console/v3/analytics/sql");
      const { sql, limit } = JSON.parse(String(init.body));
      expect(limit).toBe(1);
      expect(sql.length).toBeLessThanOrEqual(SQL_MAX_QUERY_CHARS);
      expect(sql).toContain("COUNT(DISTINCT NULLIF(user_id, '')) AS people");
      expect(sql).toContain("COUNT(DISTINCT CASE WHEN hit_run IS NOT NULL THEN NULLIF(user_id, '') END) AS reached");
      expect(sql).toContain("FROM runs LEFT JOIN (SELECT run_id AS hit_run FROM outcomes GROUP BY 1) AS goals ON run_id = hit_run");
      expect(sql).toContain("WHERE " + timeFilter(bounds) + (i ? " AND agent = 'a''b'" : ""));
      if (i === 1) expect(sql).toContain("COUNT(DISTINCT CASE WHEN session_id IN ('s''1', 's2') THEN NULLIF(user_id, '') END) AS eligible");
      else expect(sql).not.toContain("AS eligible");
    }

    const { days } = await readDaily({ ...scoped, length: 7 });
    expect(days[0]).toEqual({
      date: "2026-12-08", runs: 6, failed: 1, spend: 9, failedSpend: 3, other: 6, reachedPeople: 1, eligiblePeople: 2, rate: .5,
    });
    expect(days[1]).toMatchObject({ reachedPeople: 0, eligiblePeople: 0, rate: null });
    expect(days[6]).toMatchObject({ reachedPeople: 1, eligiblePeople: 1, rate: 1 });

    const goals = scoped.sessions.map((session, i): Goal => ({
      slug: "g" + i, name: "g" + i, session, enabled: true, description: "", source: "runtime",
      matcher: { kind: "run_status", status: "completed" }, createdAt: 0, updatedAt: 0,
    }));
    const outcomes = await readGoalPeople({ ...bounds, agent: scoped.agent, goals });
    expect(outcomes).toMatchObject(overview);
    const daily = await readGoalPeopleDaily({ days: state.window.days, until, agent: scoped.agent, goals });
    expect(daily).toMatchObject(days.map(({ date, reachedPeople, eligiblePeople, rate }) => ({
      day: date, reached: reachedPeople, eligible: eligiblePeople, rate,
    })));
  } finally {
    db.close();
  }
});

it("keeps the full 90-day scope while batching a tenant's 50 scoped goals", async () => {
  const guardPath = "../../v2/worker/src/observability/sql-guard.ts";
  const { guardAndRewriteSql } = await import(guardPath);
  const goals = Array.from({ length: 50 }, (_, i) => ({
    slug: "goal-" + i, session: "agt_" + i, enabled: true,
  } as Goal));
  const window = rangeWindow("90d", until);
  const read = respondSql(sql => {
    guardAndRewriteSql(sql, { tenantId: "tenant", schemaVersion: "v3" });
    expect(sql).toContain(timeFilter(window));
    const row: Record<string, number> = { people: 100, reached: 50 };
    for (const [, index] of sql.matchAll(/AS reached_(\d+)/g)) {
      row["reached_" + index] = Number(index);
      row["eligible_" + index] = 50;
    }
    return page([row]);
  });
  const result = await readGoalPeople({ ...window, goals });
  expect(read).toHaveBeenCalledTimes(2);
  expect(result).toMatchObject({ people: 100, reached: 50, eligible: undefined });
  expect(goals.map(goal => result.goals[goal.slug].reached)).toEqual(goals.map((_, i) => i));
});

it("parses decimal counts, preserves a zero share and leaves an empty denominator unrated", async () => {
  respondSql(() => page([{ people: "40", reached: "0", eligible: "0" }]));
  expect(await readGoalWindow({ ...bounds, sessions: [] })).toEqual({ reached: 0, eligible: 40, rate: 0 });
  expect(await readGoalWindow({ ...bounds, sessions: ["s"] })).toStrictEqual({ reached: 0, eligible: 0, rate: undefined });
});

it.each([
  [], [{ reached: 1 }], [{ people: " ", reached: 1 }], [{ people: 3, reached: null }], [{ people: 3, reached: "1x" }],
  [{ people: 3, reached: -1 }], [{ people: 3, reached: 1.5 }], [{ people: "9007199254740992", reached: 0 }],
].map(rows => ({ rows })))("rejects missing or invalid person counts in $rows", async ({ rows }) => {
  respondSql(() => page(rows));
  await expect(readGoalWindow({ ...bounds, sessions: [] })).rejects.toThrow();
});

it("requires a valid scoped count for each returned bucket and the whole window", async () => {
  respondSql(() => page([{ idx: 28, runs: 20, failed: 1, spend: 1, failed_spend: 0, people: 10, reached: 2 }]));
  const query = { ...bounds, sessions: ["s"] };
  await expect(readGoalWindow(query)).rejects.toThrow("Invalid analytics count");
  await expect(readDaily({ ...query, length: 7 })).rejects.toThrow("Invalid analytics count");
});

it.each([
  { cut: true }, { truncated: true }, { coverage: { truncated: true } },
  { coverage: { unavailableTables: [{ table: "outcomes", status: "not_available_yet" }] } },
])("rejects incomplete window and daily results %j", async partial => {
  respondSql(() => ({ ...page([{ people: 0, reached: 0 }]), ...partial }));
  const query = { ...bounds, sessions: [] };
  const incomplete = { status: 503, code: "analytics_backend_unavailable" };
  await expect(readGoalWindow(query)).rejects.toMatchObject(incomplete);
  await expect(readDaily({ ...query, length: 7 })).rejects.toMatchObject(incomplete);
});

it("checks both SQL lengths before sending the request", async () => {
  const read = respondSql(() => page([]));
  const query = { ...bounds, sessions: ["'".repeat(SQL_MAX_QUERY_CHARS / 2)] };
  await expect(readGoalWindow(query)).rejects.toThrow(/length/);
  await expect(readDaily({ ...query, length: 7 })).rejects.toThrow(/length/);
  expect(read).not.toHaveBeenCalled();
});

it("computes the usual share from rated history days only and keeps daily counts for unknown scope", async () => {
  const rows = Array.from({ length: 21 }, (_, idx) => ({
    idx, runs: 100, failed: 0, spend: 2, failed_spend: 0, people: "10", reached: idx < 7 ? "2" : "6",
  }));
  respondSql(() => page([...rows, { ...rows[0], idx: 28, reached: "9" }]));
  const query = { ...bounds, length: 7 };
  const daily = await readDaily({ ...query, sessions: [] });
  expect(daily.usual.rate).toEqual({ low: .2, high: .6 });
  expect(daily.days[0]).toMatchObject({ reachedPeople: 9, eligiblePeople: 10, rate: .9 });
  const unknown = await readDaily(query);
  expect(unknown.days[0].reachedPeople).toBe(9);
  expect(unknown.days.every(day => day.eligiblePeople === undefined && day.rate === null)).toBe(true);
  expect(unknown.usual.rate).toBeUndefined();
});

function overview(sessions: (string | null)[], current: object[], previous: object[]) {
  const queries: string[] = [];
  vi.stubGlobal("fetch", async (url: string, init: RequestInit) => {
    const { pathname } = new URL(url, location.origin);
    switch (pathname) {
      case "/console/v3/goals":
        return Response.json({ goals: [
          ...sessions.map(session => ({ enabled: true, session, matcher: {} })),
          { enabled: false, session: null, matcher: {} },
        ] });
      case "/console/v3/analytics/sql": {
        const { sql } = JSON.parse(String(init.body));
        if (sql.includes("AS failed_people")) return Response.json(page([{ runs: 5000, people: 2000, spend: 0,
          failed: 0, failed_people: 0, sessions: 1, cancelled: 0, known: 0, handed: 0, handed_people: 0 }]));
        if (sql.includes("AS value")) return Response.json(page([]));
        queries.push(sql);
        if (sql.includes("END AS idx")) return Response.json(page([]));
        return Response.json(page(sql.includes(timeFilter(bounds)) ? current : previous));
      }
      case "/console/v3/billing": return Response.json({});
      case "/console/v3/sessions": return Response.json({ sessions: [] });
      default: throw new Error(pathname);
    }
  });
  const { result } = renderHook(() => useOverview(state));
  return { result, queries };
}

it("reads independent people totals for the two windows even when a lower count means a higher share", async () => {
  const { result, queries } = overview(["a", null], [{ people: 500, reached: 100 }], [{ people: 1000, reached: 120 }]);
  expect(result.current.goalLoading).toBe(true);
  await waitFor(() => expect(result.current.previousGoal).toBeDefined());
  expect(result.current).toMatchObject({
    hasGoals: true, goalLoading: false, goalError: false,
    goal: { reached: 100, eligible: 500, rate: .2 },
    previousGoal: { reached: 120, eligible: 1000, rate: .12 },
  });
  expect(queries.filter(q => !q.includes("END AS idx"))).toEqual([
    expect.stringContaining(timeFilter(bounds)), expect.stringContaining(timeFilter({ since: prevSince, until: prevUntil })),
  ]);
  expect(queries.every(q => !q.includes("AS eligible"))).toBe(true);
});

it.each([10, 11])("keeps reached counts across %i scoped sessions, ignoring disabled goals", async n => {
  const sessions = Array.from({ length: n }, (_, i) => "s" + i);
  const { result } = overview(sessions, [{ people: 1500, reached: 118, eligible: 1000 }], [{ people: 1450, reached: 121, eligible: 1000 }]);
  await waitFor(() => expect(result.current.previousGoal).toBeDefined());
  const eligible = n === 10 ? 1000 : undefined;
  expect(result.current.goal).toStrictEqual({ reached: 118, eligible, rate: eligible ? .118 : undefined });
  expect(result.current.previousGoal).toStrictEqual({ reached: 121, eligible, rate: eligible ? .121 : undefined });
});

it("skips both goal windows and the outcomes join without enabled goals", async () => {
  const { result, queries } = overview([], [], []);
  await waitFor(() => expect(result.current.series.data).toBeDefined());
  expect(result.current).toMatchObject({
    hasGoals: false, goalLoading: false, goalError: false, goal: undefined, previousGoal: undefined,
  });
  expect(queries).toHaveLength(1);
  expect(queries[0]).not.toContain("outcomes");
});

it("keeps the current share when only the comparison fails", async () => {
  const { result } = overview([null], [{ people: 10, reached: 7 }], []);
  await waitFor(() => expect(result.current.goal).toEqual({ reached: 7, eligible: 10, rate: .7 }));
  expect(result.current.previousGoal).toBeUndefined();
  expect(result.current.goalError).toBe(false);
});

const session: Session = {
  id: "one", key: "one", agent: "a", model: "m", repoId: null, branch: "main", createdAt: 1, updatedAt: 1,
};

it.each([
  ["active", false, true, true, false],
  ["waiting", true, false, false, true],
  ["idle", true, true, false, false],
  [undefined, true, false, true, false],
  [undefined, false, true, false, true],
  [undefined, undefined, undefined, false, false],
] as const)("prefers state %s over running=%s and waiting=%s", (state, isRunning, waitingForAnswer, active, waiting) => {
  const row = { ...session, state, isRunning, waitingForAnswer };
  expect(isActive(row)).toBe(active);
  expect(isWaiting(row)).toBe(waiting);
});

it("uses the account count until the index is complete, then counts and splits the same live waiting rows", async () => {
  const sessions: Session[] = [
    { ...session, state: "active", waitingForAnswer: true },
    { ...session, id: "two", state: "waiting", isRunning: true, lastRun: { id: "r2", status: "input_required", at: 200 } },
    { ...session, id: "three", agent: "b", state: "idle", isRunning: true, waitingForAnswer: true,
      lastRun: { id: "r3", status: "completed", at: 300 } },
    { ...session, id: "four", agent: "b", waitingForAnswer: true, lastRun: { id: "r4", status: "input_required", at: 100 } },
  ];
  const details: string[] = [];
  vi.stubGlobal("fetch", async (url: string) => {
    const { pathname } = new URL(url, location.origin);
    if (pathname.endsWith("/me")) return Response.json({ busySessions: { active: 1, limit: 10 } });
    if (pathname.endsWith("/admission-events")) return Response.json({ events: [] });
    const id = pathname.split("/").at(-1)!;
    details.push(id);
    const page = "https://linear.app/connect?state=s3cr3t";
    const inputs = [id === "two" ? { status: "pending", kind: "approval" }
      : { status: "pending", kind: "question", prompt: { question: `Sign in at ${page}`, elicitation: { mode: "url", url: page } } }];
    return Response.json({ id, lastRun: { usage: {}, toolCalls: [], inputs } });
  });
  const index = (complete: boolean, waitingForAnswer = 7): Overview["index"] => ({
    data: { complete, sessions, counts: { total: 10, waitingForAnswer, lastRunFailed: 0 } }, loading: false, reload: vi.fn(),
  });
  const initialProps: { complete: boolean; agent?: string; count?: number } = { complete: false };
  const { result, rerender } = renderHook(({ complete, agent, count }) =>
    useLiveSessions({ ...state, agent }, index(complete, count)), { initialProps });
  expect(result.current.waiting).toBe(7);
  expect(result.current.split).toBeUndefined();
  expect(result.current.oldestWaitingAt).toBeUndefined();
  expect(result.current.lastRunAt).toBe(300);
  expect(result.current.slots.map(row => row.id)).toEqual(["one"]);
  // The page can include every wait even when there are more sessions off the page.
  rerender({ complete: false, count: 2 });
  expect(result.current.oldestWaitingAt).toBe(100);
  rerender({ complete: true });
  await waitFor(() => expect(result.current.split).toEqual({ approval: 1, question: 0, signIn: 1 }));
  expect(result.current.waiting).toBe(2);
  expect(result.current.oldestWaitingAt).toBe(100);
  expect(details).toEqual(["four", "two"]);
  // The page to open is only for the person it's for.
  expect(result.current.oldest).toMatchObject({ id: "four", text: "Sign in at (link hidden)" });
  rerender({ complete: true, agent: "a" });
  expect(result.current).toMatchObject({
    active: 1, waiting: 1, split: { approval: 1, question: 0, signIn: 0 }, oldestWaitingAt: 200, lastRunAt: 200,
  });
});
