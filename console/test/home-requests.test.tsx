import { act, cleanup, render, screen } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import { App } from "@/main";
import { selectApi } from "@/lib/client/api";
import { SQL_MAX_QUERY_CHARS } from "@/lib/client/sql-limits";

const guardPath = "../../v2/worker/src/observability/sql-guard.ts";
const { guardAndRewriteSql } = await import(guardPath);

vi.mock("react-dom/client", () => ({ createRoot: () => ({ render: vi.fn() }) }));

afterEach(() => {
  cleanup();
  localStorage.clear();
  sessionStorage.clear();
  history.replaceState(null, "", "/console/");
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

// End-time aggregates include handoffs in the same read. These counts stay within the
// previous budgets of 15/17, 10/10, 12/12, 10/10 and 11/13.
const counts = { overview: [13, 15], usage: [10, 10], spend: [12, 12], issues: [7, 7], outcomes: [10, 12] };
const tabs = Object.keys(counts) as (keyof typeof counts)[];
const shell = ["v2/me", "v2/me/v1-migration", "v2/billing", "v3/sessions"];
const coverage = { truncated: false, pipelineConfigured: null };
const scope = { tables: ["runs"], filters: {} };
let clock = +new Date(2026, 11, 17, 12);

// Count at fetch so a summary followed by a second warehouse request counts twice.
// One session per enabled goal, no waiting sessions, no retries or polls.
for (const goalCount of [0, 10]) {
  const cases = [30, 90].flatMap(days => tabs.map(tab => ({ days, tab })));
  it.each(cases)("counts $days-day $tab requests with " + goalCount + " goals", async ({ days, tab }) => {
    selectApi(true);
    vi.spyOn(Element.prototype, "clientWidth", "get").mockReturnValue(640);
    vi.spyOn(Element.prototype, "clientHeight", "get").mockReturnValue(176);
    vi.spyOn(Date, "now").mockReturnValue(clock += 120_000);
    localStorage.setItem("camelrun:setup:test", "skipped");
    localStorage.setItem("camelrun.preview:test", "new-console");
    history.replaceState(null, "", "/console/" + tab + "?range=" + days + "d");
    const goals = Array.from({ length: goalCount }, (_, i) => ({
      slug: "goal-" + i, name: "Goal " + i, session: "agt_" + i, enabled: true, matcher: { kind: "tool_call", tool: "test" },
    }));
    const sessions = Array.from({ length: 10 }, (_, i) => ({ id: "agt_" + i, key: "test" + i, createdAt: clock - 1000 }));
    const requests: string[] = [];
    const unexpected: string[] = [];
    const summaries: URLSearchParams[] = [];
    const statements: string[] = [];
    let pending = 0, peak = 0;
    vi.stubGlobal("fetch", vi.fn(async (url: string, init?: RequestInit) => {
      const { pathname, searchParams } = new URL(url, location.origin);
      const path = pathname.slice("/console/".length);
      requests.push(path);
      if (!shell.includes(path)) {
        peak = Math.max(peak, ++pending);
        await Promise.resolve();
        pending--;
      }
      const window = { since: Number(searchParams.get("since")), until: Number(searchParams.get("until")) };
      switch (path) {
        case "v2/me": case "v3/me": return Response.json({ tenantId: "test", name: "Test", busySessions: { active: 0, limit: 25 } });
        case "v2/me/v1-migration": return Response.json({ notice: null });
        case "v2/billing": case "v3/billing": return Response.json({ balanceUsd: 12, monthSpendUsd: 1 });
        case "v3/sessions": return Response.json({ sessions, total: 10 });
        case "v3/agents": return Response.json({ agents: [] });
        case "v3/goals": return Response.json({ goals });
        case "v3/people": return Response.json({ scope, coverage, people: [], nextCursor: null });
        case "v3/runs/summary": summaries.push(searchParams); throw new Error(path);
        case "v3/analytics/sql": {
          const { sql } = JSON.parse(String(init?.body));
          statements.push(sql);
          const row = { runs: 10, failed: 0, cancelled: 0, people: 1, failed_people: 0, spend: 1, failed_spend: 0,
            handed: 0, handed_people: 0, known: 10, sessions: 10, period: "current", reached: 0 };
          const rows = sql.includes("AS failed_people") || sql.includes("AS period") ? [row] : [];
          return Response.json({ scope, coverage, rows, cut: false, truncated: false });
        }
        case "v3/issues": return Response.json({ scope, coverage, issues: [] });
        case "v3/admission-events": return Response.json({ scope, coverage, events: [] });
        case "v3/admission-events/summary": return Response.json({ scope, coverage, window, groups: [], totals: { events: 0 } });
        case "v3/slots/history": return Response.json({ buckets: [], nextCursor: null,
          scope: { ...scope, tenantId: "test", groupBy: "tenant", bucketMs: Number(searchParams.get("bucketMs")) },
          coverage: { source: "slot_history", sampled: false, availableSince: window.since, untilExclusive: window.until + 1, truncated: false } });
        default: unexpected.push(path); throw new Error(path);
      }
    }));
    render(<App />);
    await screen.findByRole("heading", { name: "Home" }, { timeout: 4000 });
    await act(async () => { await vi.dynamicImportSettled(); });
    const home = requests.filter(path => !shell.includes(path));
    console.log(tab, days, goalCount, home.length, requests.length, "peak", peak);
    // Every chart includes the 28-day baseline. A missing query can also mean a client-side guard fired.
    expect(statements.some(sql => sql.match(/WHEN (?:r\.)?ts </g)?.length === days + 28)).toBe(true);
    for (const sql of statements) {
      expect(sql.length).toBeLessThanOrEqual(SQL_MAX_QUERY_CHARS);
      guardAndRewriteSql(sql, { tenantId: "test", schemaVersion: "v3" });
    }
    expect(home).toHaveLength(counts[tab][goalCount ? 1 : 0]);
    expect(peak).toBeLessThanOrEqual(4);
    expect(summaries).toHaveLength(0);
    expect(unexpected).toEqual([]);
    expect(requests.filter(p => shell.includes(p)).sort()).toEqual([...shell].sort());
  });
}
