import { act, cleanup, render, screen } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import { App } from "@/main";
import { selectApi } from "@/lib/client/api";

vi.mock("react-dom/client", () => ({ createRoot: () => ({ render: vi.fn() }) }));

afterEach(() => {
  cleanup();
  localStorage.clear();
  sessionStorage.clear();
  history.replaceState(null, "", "/console/");
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

// Tab reads before this change, with 0 / 10 enabled goals, were
// Overview 11 / 33, Usage 9 / 9, Spend 11 / 11, Issues 14 / 14 and Outcomes 62 / 162.
// Each tab reads the team's issue states once, for the Issues count. Outcomes' How runs ended adds one
// handed-off summary and the agents list (which agents can hand off). Overview's Sessions section adds slot
// history and two Handed off summaries; its goals are one SQL read per period.
const counts = { overview: [15, 17], usage: [10, 10], spend: [12, 12], issues: [10, 10], outcomes: [11, 13] };
const tabs = Object.keys(counts) as (keyof typeof counts)[];
const shell = ["v2/me", "v2/me/v1-migration", "v2/billing", "v3/sessions"];
const coverage = { truncated: false, pipelineConfigured: null };
const scope = { tables: ["runs"], filters: {} };
let clock = +new Date(2026, 11, 17, 12);

// Count at fetch so a summary followed by a second warehouse request counts twice.
// One session per enabled goal, no waiting sessions, no retries or polls.
for (const goalCount of [0, 10]) {
  it.each(tabs)("counts 30-day %s requests with " + goalCount + " goals", async tab => {
    selectApi(true);
    vi.spyOn(Element.prototype, "clientWidth", "get").mockReturnValue(640);
    vi.spyOn(Element.prototype, "clientHeight", "get").mockReturnValue(176);
    vi.spyOn(Date, "now").mockReturnValue(clock += 120_000);
    localStorage.setItem("camelrun:setup:test", "skipped");
    localStorage.setItem("camelrun.preview:test", "new-console");
    history.replaceState(null, "", "/console/" + tab + "?range=30d");
    const goals = Array.from({ length: goalCount }, (_, i) => ({
      slug: "goal-" + i, name: "Goal " + i, session: "agt_" + i, enabled: true, matcher: { kind: "tool_call", tool: "test" },
    }));
    const sessions = Array.from({ length: 10 }, (_, i) => ({ id: "agt_" + i, key: "test" + i, createdAt: clock - 1000 }));
    const requests: string[] = [];
    const unexpected: string[] = [];
    const summaries: URLSearchParams[] = [];
    let pending = 0, peak = 0;
    vi.stubGlobal("fetch", vi.fn(async (url: string) => {
      const { pathname, searchParams } = new URL(url, location.origin);
      const path = pathname.slice("/console/".length);
      requests.push(path);
      if (!shell.includes(path)) {
        peak = Math.max(peak, ++pending);
        await Promise.resolve();
        pending--;
      }
      const window = { since: Number(searchParams.get("since")), until: Number(searchParams.get("until")) };
      const runs = searchParams.has("status") || searchParams.has("personFirstSeenSince") ? 0 : searchParams.has("session") ? 1 : 10;
      const totals = { runs, completed: runs, active: 0, failed: 0, cancelled: 0, goalHits: goalCount, distinctPeople: 1,
        costUsd: 1, durationMs: {}, firstTokenMs: {}, conversion: { eligibleRuns: 1, convertedRuns: 1 } };
      switch (path) {
        case "v2/me": case "v3/me": return Response.json({ tenantId: "test", name: "Test", busySessions: { active: 0, limit: 25 } });
        case "v2/me/v1-migration": return Response.json({ notice: null });
        case "v2/billing": case "v3/billing": return Response.json({ balanceUsd: 12, monthSpendUsd: 1 });
        case "v3/sessions": return Response.json({ sessions, total: 10 });
        case "v3/agents": return Response.json({ agents: [] });
        case "v3/goals": return Response.json({ goals });
        case "v3/runs/summary": {
          summaries.push(searchParams);
          const groups = searchParams.get("groupBy") === "session"
            ? sessions.map(s => ({ key: s.id, sessionKey: s.key, runs: 1 })) : [];
          return Response.json({ scope, coverage, totals, window, scannedWindow: window,
            counts: { matchedRuns: runs, distinctPeople: 0, groupsTotal: groups.length }, groups, truncated: false });
        }
        case "v3/analytics/sql": return Response.json({ scope, coverage, rows: [], cut: false, truncated: false });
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
    console.log(tab, goalCount, home.length, requests.length, "peak", peak);
    expect(home).toHaveLength(counts[tab][goalCount ? 1 : 0]);
    expect(peak).toBeLessThanOrEqual(4);
    expect(summaries.some(q => q.get("groupBy") === "day")).toBe(false);
    if (tab === "overview") {
      const handedOff = summaries.filter(q => q.has("handedOff"));
      expect(handedOff.map(q => [q.get("handedOff"), q.get("groupBy")])).toEqual([["true", "model"], ["true", "model"]]);
    }
    if (tab === "outcomes") {
      // People are counted in SQL, so no goal has its own summaries on this tab.
      expect(summaries.filter(q => q.has("goal"))).toHaveLength(0);
      expect(summaries.filter(q => q.has("handedOff"))).toHaveLength(1);
      if (!goalCount) {
        const totals = summaries.filter(q => !q.has("handedOff"));
        expect(totals).toHaveLength(1);
        expect(totals[0].has("goalHit")).toBe(false);
      }
    }
    expect(unexpected).toEqual([]);
    expect(requests.filter(p => shell.includes(p)).sort()).toEqual([...shell].sort());
  });
}
