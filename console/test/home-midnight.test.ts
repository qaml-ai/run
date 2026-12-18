import { createRequire } from "node:module";
import { createElement } from "react";
import { cleanup, render, renderHook, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { byLocalDay } from "@/components/obs/drawers/run-list";
import { usePersonRuns } from "@/components/obs/drawers/person-runs";
import { RunsDrawer } from "@/components/obs/drawers/runs";
import { parseRunsFilter, runsDrawerValue } from "@/components/obs/drawers/runs-filter";
import { api } from "@/lib/client/api";
import type { Goal, SqlResult } from "@/lib/client/types";
import { rangeWindow, type HomeState } from "@/lib/home-state";
import { endedAgents, endedRows, endedTotals, type EndedFilter } from "@/pages/home/ended";
import { readFailedIssues, useFailedRuns } from "@/pages/home/issues/failed-runs";
import { readDaily, readEnded, readGoalDetail, readGoalRows, readNewPeople } from "@/pages/home/outcomes/data";
import { useOverview } from "@/pages/home/overview/data";
import { runDays } from "@/pages/home/run-days";
import { useBreakdown, useFailedSpend } from "@/pages/home/spend/data";
import { useAgentRows, useDaily, usePeople, usePeriodTotals, useTools } from "@/pages/home/usage/data";

vi.mock("@/lib/client/api", async importOriginal => {
  const { selectApi } = await importOriginal<typeof import("@/lib/client/api")>();
  const { api, columns } = selectApi(true);
  return { columns, api: {
    ...api, sql: vi.fn(), summarizeRuns: vi.fn(), listRuns: vi.fn(),
    listPeople: async () => ({ people: [{ id: "p" }] }), getPerson: async () => ({}),
    listAgents: async () => [], getMe: async () => ({}), listGoals: async () => [], getBudget: async () => ({}), useSessionIndex: () => ({ data: { total: 1 } }),
  } };
});

const monday = "2026-12-14", tuesday = "2026-12-15";
const start = +new Date(2026, 11, 14, 23, 59);
const end = +new Date(2026, 11, 15, 0, 1);
const now = +new Date(2026, 11, 16, 12);
const state = (day: string, at = now) => ({
  range: "7d", day, agent: "support", window: rangeWindow("7d", at, day),
} as HomeState);
const scope = ({ window, agent }: HomeState) => ({ since: window.since, until: window.until, agent });
const cases = [[monday, 0], [tuesday, 1]] as const;
const iso = (ms: number) => new Date(ms).toISOString();
const { DatabaseSync } = createRequire(import.meta.url)("node:sqlite");
let db: InstanceType<typeof DatabaseSync>;
const errors: unknown[] = [];

beforeEach(async () => {
  vi.spyOn(Date, "now").mockReturnValue(now);
  const { guardAndRewriteSql } = await vi.importActual<{
    guardAndRewriteSql(query: string, options: { tenantId: string; schemaVersion: string }): unknown;
  }>("../../v2/worker/src/observability/sql-guard.ts");
  db = new DatabaseSync(":memory:");
  // The error, tool call, model charge and goal all precede midnight. Only the run ends on Tuesday.
  db.exec(`
    CREATE TABLE runs(run_id, session_id, agent, user_id, actor, ts, status, duration_ms, cost_usd, handoff, title, error_code, error_summary);
    CREATE TABLE calls(run_id, session_id, ts, call_id, started_at, call_kind, tool_name, model, ok, error_category, duration_ms, cost_usd, cost_status);
    CREATE TABLE errors(run_id, session_id, ts, issue_key, layer, category, tool_name);
    CREATE TABLE outcomes(run_id, session_id, ts, user_id, goal_slug);
    INSERT INTO runs VALUES ('overnight','s','support','p','','${iso(end)}','failed',${end - start},8,FALSE,'Help','timeout','Timeout');
    INSERT INTO calls VALUES
      ('overnight','s','${iso(start)}','1','${iso(start)}','model','','m',TRUE,'',500,7,'billed'),
      ('overnight','s','${iso(start + 1000)}','2','${iso(start)}','tool','lookup','',FALSE,'timeout',1000,1,'billed');
    INSERT INTO errors VALUES ('overnight','s','${iso(start + 1000)}','slow','tool','timeout','lookup');
    INSERT INTO outcomes VALUES ('overnight','s','${iso(start + 2000)}','p','contact');
  `);
  vi.mocked(api.sql).mockImplementation(async (query, limit) => {
    try {
      guardAndRewriteSql(query, { tenantId: "test", schemaVersion: "v3" });
      const rows = db.prepare(query).all();
      return { rows: rows.slice(0, limit), coverage: {}, truncated: rows.length > limit } as SqlResult<never>;
    } catch (e) {
      errors.push(e);
      throw e;
    }
  });
});

afterEach(() => {
  cleanup();
  db.close();
  history.replaceState(null, "", "/console/");
  vi.restoreAllMocks();
  expect(errors.splice(0)).toEqual([]);
  expect(api.listRuns).not.toHaveBeenCalled();
  expect(api.summarizeRuns).not.toHaveBeenCalled();
});

async function drill(q: EndedFilter, n: number) {
  const link = runsDrawerValue({ ...q, ended: true, status: q.status && [q.status].flat() });
  const filter = parseRunsFilter(link);
  expect(filter.ended).toBe(true);
  const query = { ...filter, since: q.since, until: q.until };
  expect(await endedTotals(query)).toMatchObject({ runs: n, failed: n, costUsd: n * 8 });
  const rows = await endedRows(query, 25);
  expect(rows).toHaveLength(n);
  if (n) {
    expect(rows[0]).toMatchObject({ id: "overnight", status: "failed", startedAt: start, endedAt: end, costUsd: 8 });
    expect(byLocalDay(rows).map(group => group.day)).toEqual([tuesday]);
  }
}

it.each(cases)("Overview on %s agrees with the local-day bars and previous period", async (day, n) => {
  const picked = state(day);
  const { result } = renderHook(() => useOverview(picked));
  await waitFor(() => expect(result.current.current.data).toMatchObject({ runs: n, failed: n, costUsd: n * 8 }));
  expect(result.current.failedPeople).toBe(n);
  for (const [date, count] of cases) {
    expect(result.current.series.data?.days.find(d => d.date === date)).toMatchObject({
      runs: count, failed: count, spend: count * 8, failedSpend: count * 8,
    });
  }
  const next = state(day === monday ? "2026-12-21" : "2026-12-22", +new Date(2026, 11, 23));
  const comparison = renderHook(() => useOverview(next));
  await waitFor(() => expect(comparison.result.current.previous).toMatchObject({ runs: n, failed: n, costUsd: n * 8 }));
  await drill(scope(picked), n);
});

it.each(cases)("Usage on %s counts the run at completion and the tool at call time", async (day, n) => {
  const picked = state(day);
  const { result } = renderHook(() => ({
    periods: usePeriodTotals(picked), daily: useDaily(picked), agents: useAgentRows(picked), tools: useTools(picked, true),
    people: usePeople(picked, { sort: "runs", limit: 5 }), person: usePersonRuns({ ...scope(picked), personId: "p" }, 25, true),
  }));
  await waitFor(() => expect(result.current.person.summary).toMatchObject({ count: n, failed: n, spend: n * 8 }));
  const { periods, daily, agents, tools, people, person } = result.current;
  const totals = { runs: n, failedRuns: n, spend: n * 8 };
  expect(periods.data?.current).toMatchObject(totals);
  expect(daily.data?.days.find(d => d.day === day)).toMatchObject(totals);
  expect(agents.data?.total).toMatchObject(totals);
  expect(people.data?.rows).toHaveLength(n);
  if (n) expect(people.data?.rows[0]).toMatchObject({ goalHits: 1, runs: 1, spend: 8 });
  expect(person.list).toHaveLength(n);
  expect(tools.data?.current).toMatchObject({ calls: 1 - n, failed: 1 - n });
  expect(tools.data?.days.find(d => d.day === monday)).toMatchObject({ calls: 1, failed: 1 });
});

it.each(cases)("Spend on %s reconciles charges, failed spend, daily bars and run drawers", async (day, n) => {
  const picked = state(day);
  const { result } = renderHook(() => ({
    totals: usePeriodTotals(picked), daily: useDaily(picked), failed: useFailedSpend(picked),
    models: useBreakdown(picked, "model", { limit: 5 }), tools: useBreakdown(picked, "tool", { limit: 5 }),
  }));
  await waitFor(() => expect(result.current.tools.data?.total.spend).toBe(n * 8));
  const { totals, daily, failed, models, tools } = result.current;
  const expected = { runs: n, failedRuns: n, spend: n * 8, failedSpend: n * 8 };
  expect(totals.data?.current).toMatchObject(expected);
  expect(daily.data?.days.find(d => d.day === day)).toMatchObject(expected);
  expect(failed.data?.total).toEqual({ failedRuns: n, spend: n * 8 });
  expect(models.data?.total.spend).toBe(8 * n);
  expect(models.data?.rows.find(row => row.key === "m")?.spend ?? 0).toBe(7 * n);
  expect(tools.data?.rows.find(row => row.name === "lookup")?.spend ?? 0).toBe(n);
  await drill({ ...scope(picked), model: "m" }, n);
  await drill({ ...scope(picked), calledTool: "lookup" }, n);
});

it.each(cases)("Issues on %s uses end time for failed totals, chart and list", async (day, n) => {
  const picked = state(day);
  const { result } = renderHook(() => useFailedRuns(picked));
  await waitFor(() => expect(result.current.figures.data).toMatchObject({
    failed: { runs: n, costUsd: n * 8 }, all: { runs: n, costUsd: n * 8 },
  }));
  expect(result.current.counts?.get(monday) ?? 0).toBe(0);
  expect(result.current.counts?.get(tuesday)).toBe(1);
  const causes = await readFailedIssues({ ...scope(picked), days: [day] });
  expect(causes.get("slow")?.get(day) ?? 0).toBe(n);
  await drill({ ...scope(picked), status: "failed" }, n);
});

it.each(cases)("Outcomes on %s uses terminal rows for endings, goal days, samples and lists", async (day, n) => {
  const current = scope(state(day));
  const previous = scope(state(monday));
  const goals = [{ enabled: true, slug: "contact", session: null }] as Goal[];
  expect(await readEnded(current)).toMatchObject({ runs: n, failed: n, costUsd: n * 8, active: 0 });
  const daily = await readDaily({ goals, days: [monday, tuesday], inRange: [day], usualDays: [], until: end + 1 });
  expect(daily.days.map(d => [d.people, d.reached])).toEqual([[0, 0], [1, 1]]);
  const series = await runDays(current);
  expect(series.rows).toEqual(n ? [{ day: tuesday, runs: 1, reached: 1 }] : []);
  expect((await readGoalRows({ goals, current, previous })).current).toMatchObject({ people: n, reached: n });
  const detail = await readGoalDetail({ current, previous, session: "s", slug: "contact", missesAreTries: true });
  expect(detail.current).toMatchObject({ eligibleRuns: n, reachedRuns: n });
  expect(detail.previous.eligibleRuns).toBe(0);
  expect(detail.reached.runs).toHaveLength(n);
  expect(detail.misses?.count).toBe(0);
  await drill({ ...current, session: "s", goal: "contact", goalHit: true }, n);
  expect(await readNewPeople(current)).toMatchObject({ people: n, reached: n });
  const first = { ...current, personFirstSeenSince: current.since, personFirstSeenUntil: current.until };
  expect(await endedAgents(first)).toEqual(n ? { support: 1 } : {});
  await drill(first, n);
});

it.each(cases)("the failed-run drawer for %s shows the terminal count and matching rows", async (day, n) => {
  history.replaceState(null, "", "/console/issues?day=" + day);
  const value = runsDrawerValue({ ...scope(state(day)), ended: true, status: ["failed"] });
  render(createElement(RunsDrawer, { value }));
  await screen.findByRole("dialog", { name: n ? /^1 failed run / : /^No failed runs / });
  expect(document.querySelectorAll("[data-run]")).toHaveLength(n);
  if (n) expect(document.querySelector('[data-run="overnight"]')?.closest("tr")?.textContent).toContain("$8");
});

it.each(cases)("comparison windows for %s agree on runs, failed spend and goals", async (day, n) => {
  const next = state(day === monday ? "2026-12-21" : "2026-12-22", +new Date(2026, 11, 23));
  const { result } = renderHook(() => ({
    usage: usePeriodTotals(next), failed: useFailedRuns(next), spend: useBreakdown(next, "model", { limit: 5 }),
  }));
  await waitFor(() => expect(result.current.spend.data?.total.previous).toBe(8 * n));
  expect(result.current.usage.data?.previous).toMatchObject({ runs: n, failedRuns: n, spend: 8 * n, failedSpend: 8 * n });
  expect(result.current.failed.figures.data?.prevFailed).toEqual({ runs: n, costUsd: 8 * n });
  const detail = await readGoalDetail({
    current: scope(next), previous: scope(state(day)), slug: "contact", missesAreTries: false,
  });
  expect(detail.previous).toMatchObject({ eligibleRuns: n, reachedRuns: n });
});

it("counts a confirmed handoff once as completed even after a terminal failure", async () => {
  db.exec("UPDATE runs SET handoff = TRUE");
  const picked = state(tuesday);
  const query = scope(picked);
  expect(await readEnded(query)).toMatchObject({ runs: 1, failed: 0, completed: 1, handedOff: 1 });
  const { result } = renderHook(() => usePeriodTotals(picked));
  await waitFor(() => expect(result.current.data?.current).toMatchObject({ failedRuns: 0, spend: 8, failedSpend: 0 }));
  expect(await endedRows({ ...query, status: "failed" }, 25)).toEqual([]);
  expect(await endedRows({ ...query, status: "completed", handedOff: false }, 25)).toEqual([]);
  expect(await endedRows({ ...query, handedOff: true }, 25)).toMatchObject([{ id: "overnight", status: "completed" }]);
});
