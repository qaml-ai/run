import { createRequire } from "node:module";
import { cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { afterAll, afterEach, expect, it, onTestFinished, vi } from "vitest";
import { App } from "@/main";
import { waitForDrawerFocus } from "./drawer-fixtures";

vi.mock("react-dom/client", () => ({ createRoot: () => ({ render: vi.fn() }) }));
// The agent's display name, including a rename, is part of the v3 response.
vi.mock("@/lib/client/api", async importOriginal => {
  const { selectApi } = await importOriginal<typeof import("@/lib/client/api")>();
  return selectApi(true);
});

const dec = (day: number, hour = 0) => +new Date(2026, 11, day, hour);
const now = dec(17, 12);
const loaded = { timeout: 5000 };
const generated = (n: number) => "untitled-4bf53f0a-7fa3-4229-a94f-895ac42d8b2" + n;
const agent = (slug: string, name = slug) => ({
  id: "id-" + slug, slug, name, config: { model: "provider/basic" }, createdAt: dec(1), updatedAt: dec(10),
});
const untitled = [agent(generated(1), "Untitled agent"), agent(generated(2), "Untitled agent")];
const renamed = agent(generated(3), "Support");

afterEach(() => {
  cleanup();
  vi.useRealTimers();
  vi.unstubAllGlobals();
  localStorage.clear();
  sessionStorage.clear();
  history.replaceState(null, "", "/console/");
  document.documentElement.removeAttribute("data-preview");
});
afterAll(waitForDrawerFocus);

type Rates = { current: number; previous: number; truncated?: boolean };

function start(agents: ReturnType<typeof agent>[], rates: Record<string, Rates> = {}, path = "agents") {
  vi.setSystemTime(now);
  localStorage.setItem("camelrun:setup:shop", "skipped");
  localStorage.setItem("camelrun.preview:maya", "new-console");
  history.replaceState({ consoleIndex: 0 }, "", "/console/" + path);
  const { DatabaseSync } = createRequire(import.meta.url)("node:sqlite");
  const db = new DatabaseSync(":memory:");
  onTestFinished(() => db.close());
  db.exec("CREATE TABLE runs (agent, session_id, ts, status, cost_usd, config_hash)");
  const insert = db.prepare("INSERT INTO runs VALUES (?, ?, ?, ?, ?, '')");
  for (const [i, { slug }] of agents.entries()) {
    const at = new Date(dec(14, 11)).toISOString();
    insert.run(slug, "s" + i, at, "completed", 1);
    insert.run(slug, "s" + i, at, "failed", 2);
  }

  const summaries: URLSearchParams[] = [];
  const statements: string[] = [];
  const responses: Record<string, unknown> = {
    "/console/v2/me": { tenantId: "shop", tenant: "shop", accountId: "maya", name: "Maya" },
    "/console/v2/me/v1-migration": { notice: null },
    "/console/v2/billing": { balanceUsd: 12 },
    "/console/v3/sessions": { sessions: [], total: 0, nextCursor: null, failures24h: { sessions: 0, runs: 0 } },
    "/console/v3/agents": { agents },
    "/console/v3/experiments": { experiments: [] },
    "/console/v3/runs": { scope: { filters: {} }, runs: [], count: 0 },
  };
  vi.stubGlobal("fetch", vi.fn(async (url: string, init?: RequestInit) => {
    const { pathname, searchParams: q } = new URL(url, location.origin);
    if (pathname in responses) return Response.json(responses[pathname]);
    if (pathname === "/console/v3/agents/calendar") return Response.json(agents[0]);
    if (pathname === "/console/v3/analytics/sql") {
      const { sql } = JSON.parse(String(init?.body));
      statements.push(sql);
      return Response.json({
        rows: db.prepare(sql).all(), scope: { tables: ["runs"] },
        coverage: { source: "iceberg", truncated: false }, truncated: false, cut: false,
      });
    }
    if (pathname === "/console/v3/runs/summary") {
      summaries.push(q);
      const window = { since: Number(q.get("since")), until: Number(q.get("until")) };
      const current = window.until === now - 1;
      const rate = rates[q.get("agent")!] ?? { current: 1, previous: 1 };
      const failed = current ? rate.current : rate.previous;
      return Response.json({
        window, scannedWindow: window, scope: { filters: {} }, truncated: !current && !!rate.truncated,
        counts: { groupsTotal: 10 }, groups: [],
        totals: { runs: 100, failed, failureRate: failed / 100, durationMs: { p50: 4000 }, costUsd: 25 },
      });
    }
    throw new Error("Unexpected request " + url);
  }));
  render(<App />);
  return { summaries, statements };
}

it("compares failure rates only for a clear change between two complete windows", async () => {
  const rates = {
    rising: { current: 25, previous: 2 },
    falling: { current: 2, previous: 25 },
    steady: { current: 12, previous: 11 },
    partial: { current: 30, previous: 1, truncated: true },
  };
  const { summaries } = start(Object.keys(rates).map(slug => agent(slug)), rates);
  await screen.findByText("up from 2.0%", undefined, loaded);
  const failed = (slug: string) => {
    const row = screen.getByRole("link", { name: slug }).closest("tr")!;
    return within(row).getAllByRole("cell")[4].querySelector('[data-slot="table-meta"]')?.textContent;
  };
  expect(failed("rising")).toBe("25.0% of runs, up from 2.0%");
  expect(failed("falling")).toBe("2.0% of runs, down from 25.0%");
  expect(failed("steady")).toBe("12.0% of runs");
  expect(failed("partial")).toBe("30.0% of runs");
  expect(summaries).toHaveLength(8);
});

it.each([true, false])("groups generated agents in one SQL row, with a renamed agent present=%s", async withRename => {
  const { summaries, statements } = start(withRename ? [...untitled, renamed] : untitled);
  const title = await screen.findByText("Untitled agents", undefined, loaded);
  const table = within(title.closest("table")!);
  const row = within(title.closest("tr")!);
  expect(row.getByText("Made for 2 sessions without an agent")).toBeTruthy();
  await row.findByText("$6.00");
  const [, , sessions, runs, failed, , perSession, spend] = row.getAllByRole("cell");
  expect([sessions, runs, perSession, spend].map(cell => cell.textContent)).toEqual(["2", "4", "$3.00", "$6.00"]);
  expect(within(failed).getByText("2")).toBeTruthy();
  expect(within(failed).getByText("50.0% of runs")).toBeTruthy();
  expect(screen.queryByText("No agents yet")).toBeNull();
  expect(table.getAllByRole("row")).toHaveLength(withRename ? 3 : 2);
  for (const { slug } of untitled) expect(table.queryByText(slug)).toBeNull();

  const queries = statements.filter(sql => sql.includes("LIKE 'untitled-%'"));
  expect(queries).toHaveLength(1);
  if (withRename) {
    const link = table.getByRole("link", { name: renamed.name });
    expect(link.getAttribute("href")).toBe("/console/agents/" + renamed.slug);
    expect(await within(link.closest("tr")!).findByText("$25.00")).toBeTruthy();
    expect(queries[0]).toContain(`agent NOT IN ('${renamed.slug}')`);
  } else {
    expect(queries[0]).not.toContain("NOT IN");
  }
  expect(summaries.map(q => q.get("agent"))).toEqual(withRename ? [renamed.slug, renamed.slug] : []);
});

it("opens an agent activity day with the ordered local-day bounds and agent slug", async () => {
  start([agent("calendar")], {}, "agents/calendar");
  const grid = await screen.findByRole("group", { name: "calendar's runs a day, last 12 months" }, loaded);
  const day = within(grid).getByLabelText("Mon, Dec 14 · 2 runs · 1 failed");
  fireEvent.click(day);
  expect(new URLSearchParams(location.search).get("runs")).toBe(`since=${dec(14)}&until=${dec(15)}&agent=calendar`);
});
