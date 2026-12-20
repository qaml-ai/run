import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, expect, it, vi } from "vitest";
import { selectApi } from "@/lib/client/api";
import { sessionUsageCsv, usageCsv } from "@/lib/usage-export";
import { App } from "@/main";

vi.mock("react-dom/client", () => ({ createRoot: () => ({ render: vi.fn() }) }));

afterEach(() => {
  cleanup();
  localStorage.clear();
  sessionStorage.clear();
  history.replaceState(null, "", "/console/");
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

const now = +new Date(2026, 11, 17, 12);
const meta = { scope: { tables: ["runs"], filters: {} }, coverage: { truncated: false } };
const sessions = [{ id: "agt_1", key: "Invoice sync", agent: "billing-agent", createdAt: now - 1000 }];
const charges = Array.from({ length: 31 }, (_, i) => ({
  label: "agt_" + (i + 1), n: i ? 1 : 3, spend: i ? 1 : 7.5, previous: 0, previous_runs: 0,
}));

// Only the period totals and the ranked sessions need data. The index knows just the first session.
function homeRows(sql: string, limit: number) {
  if (sql.includes("AS sessions")) return [
    { period: "current", runs: 33, sessions: 31, people: 1, spend: 37.5, failed: 0, failed_spend: 0, duration: 0 },
  ];
  if (sql.includes("r.session_id AS label")) return charges.slice(0, limit);
  return [];
}

function start(path: string, reply?: { sql?: Response | ((sql: string, limit: number) => Response); usage?: Response }) {
  selectApi(true);
  vi.spyOn(Element.prototype, "clientWidth", "get").mockReturnValue(640);
  vi.spyOn(Element.prototype, "clientHeight", "get").mockReturnValue(176);
  vi.spyOn(Date, "now").mockReturnValue(now);
  localStorage.setItem("camelrun:setup:test", "skipped");
  localStorage.setItem("camelrun.preview:test", "new-console");
  history.replaceState({ consoleIndex: 0 }, "", "/console/" + path);
  const fetcher = vi.fn(async (url: string, init: RequestInit) => {
    switch (url.split("?")[0]) {
      case "/console/v2/me": return Response.json({ tenantId: "test", name: "Test" });
      case "/console/v2/me/v1-migration": return Response.json({ notice: null });
      case "/console/v2/billing": case "/console/v3/billing": return Response.json({ balanceUsd: 12, monthSpendUsd: 1 });
      case "/console/v3/sessions": return Response.json({ sessions, total: sessions.length });
      case "/console/v3/agents": return Response.json({ agents: [{ slug: "billing-agent", config: {} }] });
      case "/console/v3/issues": return Response.json({ ...meta, issues: [] });
      case "/console/v3/analytics/sql": {
        if (reply?.sql instanceof Response) return reply.sql;
        const { sql, limit } = JSON.parse(String(init.body));
        if (reply?.sql) return reply.sql(sql, limit);
        return Response.json({ ...meta, rows: homeRows(sql, limit), cut: false, truncated: false });
      }
      case "/console/v3/usage": if (reply?.usage) return reply.usage;
    }
    throw new Error("Unexpected request " + url);
  });
  vi.stubGlobal("fetch", fetcher);
  render(<App />);
  return fetcher;
}

it("opens Query with SQL from Home's header", async () => {
  const user = userEvent.setup();
  start("usage");
  const link = await screen.findByRole("link", { name: "Query with SQL" }, { timeout: 4000 });
  expect(link.getAttribute("href")).toBe("/console/sql");
  await user.click(link);
  await screen.findByRole("heading", { name: "Query with SQL", level: 1 });
  expect(location.pathname).toBe("/console/sql");
});

function openSql(sql: Response) {
  const fetcher = start("sql", { sql });
  return () => fetcher.mock.calls.filter(([url]) => url === "/console/v3/analytics/sql")
    .map(([, init]) => ({ method: init.method, body: JSON.parse(String(init.body)) }));
}

it("runs the example and renders the returned columns in order, including NULL and JSON", async () => {
  const user = userEvent.setup();
  const columns = [{ name: "model", type: "VARCHAR" }, { name: "details", type: "JSON" }];
  const rows = [{ details: { calls: 3 }, model: null, consoleUrl: "/console/sessions/agt_1" }];
  const posted = openSql(Response.json({ ...meta, columns, rows, cut: false, truncated: false }));
  const sql = "SELECT * FROM runs ORDER BY ts DESC LIMIT 10";
  expect((await screen.findByRole<HTMLTextAreaElement>("textbox", { name: "SQL query" })).value).toBe(sql);
  expect(posted()).toEqual([]);
  await user.click(screen.getByRole("button", { name: "Run query" }));
  const result = within(await screen.findByRole("region", { name: "Results" }));
  expect(posted()).toEqual([{ method: "POST", body: { sql, limit: 100, schemaVersion: "v3" } }]);
  expect(result.getByRole("status").textContent).toBe("1 row");
  const table = within(result.getByRole("table", { name: "Query results" }));
  expect(table.getAllByRole("columnheader").map(th => th.textContent)).toEqual(["model", "details"]);
  const [first, second] = table.getAllByRole("cell");
  expect(first).toBe(table.getByRole("cell", { name: "NULL" }));
  expect(second.textContent).toBe('{"calls":3}');
});

it("submits edited SQL and the row limit with Cmd+Enter and flags a cut result", async () => {
  const sql = "SELECT model FROM runs";
  const columns = [{ name: "model", type: "VARCHAR" }];
  const posted = openSql(Response.json({ ...meta, columns, rows: [{ model: "a" }, { model: "b" }], cut: true, truncated: false }));
  const editor = await screen.findByRole("textbox", { name: "SQL query" });
  fireEvent.change(editor, { target: { value: sql } });
  fireEvent.change(screen.getByRole("spinbutton", { name: /Row limit/ }), { target: { value: "2" } });
  fireEvent.keyDown(editor, { key: "Enter", metaKey: true });
  const result = within(await screen.findByRole("region", { name: "Results" }));
  expect(posted()).toEqual([{ method: "POST", body: { sql, limit: 2, schemaVersion: "v3" } }]);
  expect(result.getByRole("status").textContent).toBe("The first 2 rows. There are more: select fewer columns, or page with OFFSET.");
});

it("shows the API message when the SQL guard rejects a query", async () => {
  const message = "Expected FROM at the end of the query.";
  openSql(Response.json({ error: { code: "sql_query_rejected", message } }, { status: 400 }));
  fireEvent.change(await screen.findByRole("textbox", { name: "SQL query" }), { target: { value: "SELECT 1" } });
  fireEvent.click(screen.getByRole("button", { name: "Run query" }));
  const alert = within(await screen.findByRole("alert"));
  expect(alert.getByText("The query failed")).toBeTruthy();
  expect(alert.getByText(message)).toBeTruthy();
  expect(screen.queryByRole("region", { name: "Results" })).toBeNull();
});

// jsdom lacks object URLs and Blob.text(). Read the actual download with its FileReader.
URL.createObjectURL ??= () => "blob:usage";
URL.revokeObjectURL ??= () => {};

function downloads() {
  const create = vi.spyOn(URL, "createObjectURL").mockReturnValue("blob:usage");
  const files: { name: string; href: string }[] = [];
  vi.spyOn(HTMLAnchorElement.prototype, "click").mockImplementation(function (this: HTMLAnchorElement) {
    files.push({ name: this.download, href: this.href });
  });
  return { create, files };
}

function readText(blob: Blob) {
  return new Promise<string>((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(String(reader.result));
    reader.onerror = () => reject(reader.error);
    reader.readAsText(blob);
  });
}

const totals = { responses: 1, input: 4, output: 3, cost: 0.25 };
const model = { ...totals, model: "m", kind: "turn" };
const days = ["2026-09-18", "2026-09-19", "2026-12-17", "2026-12-18"].map(day => ({ ...model, day }));
const split = {
  sessions: [{ ...totals, sessionId: "agt_1", sessionKey: "Invoice sync", models: [model] }],
  otherSessions: null, unattributed: totals,
};

it.each(["day", "model", "session"] as const)("exports Usage by %s for the Home window", async by => {
  const user = userEvent.setup();
  const { create, files } = downloads();
  const usage = Response.json({ ...meta, days, ...(by === "session" && split) });
  const fetcher = start("usage?range=90d&agent=billing-agent", { usage });
  await user.click(await screen.findByRole("button", { name: "Export CSV" }));
  const menu = within(await screen.findByRole("menu"));
  expect(menu.getByText("Covers all agents, not only this one. Days are UTC, so the file covers the UTC days this range touches.")).toBeTruthy();
  expect(menu.getAllByRole("menuitem")).toHaveLength(3);
  for (const label of ["By day", "By model", "By session"]) expect(menu.getByText(label)).toBeTruthy();
  await user.click(menu.getByRole("menuitem", { name: new RegExp("^By " + by) }));
  await waitFor(() => expect(files).toHaveLength(1));
  const query = "days=91" + (by === "session" ? "&by=session&limit=1000" : "");
  const reads = fetcher.mock.calls.filter(([url]) => url.startsWith("/console/v3/usage"));
  expect(reads).toEqual([["/console/v3/usage?" + query, expect.objectContaining({ method: "GET" })]]);
  expect(files).toEqual([{ name: "camelrun-usage-2026-09-19-to-2026-12-17-by-" + by + ".csv", href: "blob:usage" }]);
  expect(create).toHaveBeenCalledTimes(1);
  const blob = create.mock.calls[0][0] as Blob;
  expect(blob.type).toBe("text/csv");
  // Include both endpoints but neither neighboring UTC day.
  expect(await readText(blob)).toBe(by === "session" ? sessionUsageCsv(split) : usageCsv(days.slice(1, 3), by));
});

it("reports a failed usage read without creating a download", async () => {
  const user = userEvent.setup();
  const { create, files } = downloads();
  const fetcher = start("usage", { usage: new Response(null, { status: 500 }) });
  await user.click(await screen.findByRole("button", { name: "Export CSV" }));
  await user.click(await screen.findByRole("menuitem", { name: /^By day/ }));
  expect(await screen.findByText("Couldn't export. Try again.")).toBeTruthy();
  expect(fetcher).toHaveBeenCalledWith("/console/v3/usage?days=8", expect.objectContaining({ method: "GET" }));
  expect(create).not.toHaveBeenCalled();
  expect(files).toEqual([]);
});

it("shows session keys, fallback ids and per-run costs, then expands and collapses the ranked rows", async () => {
  const user = userEvent.setup();
  start("spend?by=session");
  const section = within(await screen.findByRole("region", { name: "Where it went" }));
  expect(section.getByRole("button", { name: "Session", pressed: true })).toBeTruthy();
  const known = within(await section.findByRole("row", { name: /Invoice sync/ }));
  expect(known.getByRole("link", { name: "Invoice sync" }).getAttribute("href")).toBe("/console/sessions/agt_1");
  expect(known.getByText("billing-agent · 3 runs · $2.5000 a run")).toBeTruthy();
  const unknown = within(section.getByRole("row", { name: /\bagt_2\b/ }));
  expect(unknown.getByRole("link", { name: "agt_2" }).getAttribute("href")).toBe("/console/sessions/agt_2");
  expect(unknown.getByText("1 run · $1.0000 a run")).toBeTruthy();
  expect(section.getByRole("row", { name: /Other sessions/ }).textContent).toContain("26 sessions · 26 runs");
  expect(section.getByText("31 sessions · top 5 by spend")).toBeTruthy();
  await user.click(section.getByRole("button", { name: "Show 25 more" }));
  await section.findByText("31 sessions · top 30 by spend");
  expect(section.getAllByRole("link")).toHaveLength(30);
  expect(section.getByRole("row", { name: /Other sessions/ }).textContent).toContain("1 session · 1 run");
  await user.click(section.getByRole("button", { name: "Show 25 more" }));
  await section.findByText("31 sessions · top 31 by spend");
  expect(section.getAllByRole("link")).toHaveLength(31);
  expect(section.queryByText("Other sessions")).toBeNull();
  expect(section.queryByRole("button", { name: "Show 25 more" })).toBeNull();
  await user.click(section.getByRole("button", { name: "Show fewer" }));
  await section.findByText("31 sessions · top 5 by spend");
  expect(section.getAllByRole("link")).toHaveLength(5);
  expect(section.getByText("Other sessions")).toBeTruthy();
  expect(section.queryByRole("button", { name: "Show fewer" })).toBeNull();
});

it("changes Spend to the last 90 days and compares against the previous 90 days", async () => {
  const user = userEvent.setup();
  start("spend");
  await user.click(await screen.findByRole("button", { name: "Last 7 days" }));
  await user.click(await screen.findByRole("menuitemradio", { name: /Last 90 days/ }));
  expect(location.search).toBe("?range=90d");
  expect(screen.getByRole("button", { name: "Last 90 days" })).toBeTruthy();
  const section = within(await screen.findByRole("region", { name: "Where it went" }));
  expect(await section.findByRole("columnheader", { name: "vs previous 90 days" })).toBeTruthy();
  await user.click(section.getByRole("button", { name: "Session" }));
  expect(new URLSearchParams(location.search).get("by")).toBe("session");
  expect(await section.findByRole("columnheader", { name: "Session" })).toBeTruthy();
});

// Both starts cover the 28 days used for usual ranges. Only June 1 covers the previous 90 days.
function comparisonSql(dataStartAt: string) {
  return (sql: string, limit: number) => {
    const current = { runs: 1000, sessions: 400, people: 200, spend: 500, failed: 0, failed_spend: 0, duration: 0 };
    const previous = { ...current, runs: 500, sessions: 200, people: 100, spend: 250 };
    let rows: object[] = [];
    if (sql.includes("AS sessions")) {
      rows = [{ ...current, period: "current" }, { ...previous, period: "previous" }];
    } else if (sql.includes("END AS idx")) {
      // Two busy days in the selected range, at the usual cost per run.
      rows = Array.from({ length: limit }, (_, idx) => {
        const runs = idx < 14 ? 10 : idx < 28 ? 20 : idx < 30 ? 60 : 10;
        return { idx, runs, spend: runs / 2, failed: 0, failed_spend: 0 };
      });
    } else if (sql.includes("WITH activity AS")) {
      rows = [{ ...current, agent: "billing-agent", previous_runs: previous.runs }];
    } else if (sql.includes("SELECT call_kind, label")) {
      rows = [{ label: "model-a", call_kind: "model", spend: current.spend, previous: previous.spend, n: 1000, estimated: 0 }];
    }
    return Response.json({ ...meta, rows, coverage: { ...meta.coverage, dataStartAt } });
  };
}

const fullHistory = "2026-06-01T00:00:00Z";
const partialHistory = "2026-08-01T00:00:00Z";

it.each([true, false])("shows only supported 90-day Usage comparisons (comparable=%s)", async comparable => {
  start("usage?range=90d", { sql: comparisonSql(comparable ? fullHistory : partialHistory) });
  const agents = within(await screen.findByRole("region", { name: "By agent" }));
  const row = await agents.findByRole("row", { name: /billing-agent/ });
  const headline = screen.getByRole("region", { name: "Runs a day" }).parentElement!;
  for (const value of ["1,000", "400", "200"]) expect(within(headline).getByText(value)).toBeTruthy();
  const worth = (await screen.findByRole("heading", { name: "Worth a look" })).closest("section")!;
  expect(within(worth).getByText("60 and 60 runs (usually 10–20).")).toBeTruthy();
  const column = agents.queryByRole("columnheader", { name: "vs previous 90 days" });
  if (comparable) {
    for (const value of ["500", "200", "100"]) {
      expect(within(headline).getByText(`up from ${value} in the previous 90 days`)).toBeTruthy();
    }
    expect(column).toBeTruthy();
    expect(row.textContent).toContain("Up 100%");
  } else {
    expect(headline.textContent).not.toMatch(/up from|down from|previous 90 days/);
    expect(row.textContent).not.toMatch(/Up|Down|New|Same|%/);
    expect(column).toBeNull();
  }
});

it.each([true, false])("shows only supported 90-day Spend comparisons (comparable=%s)", async comparable => {
  start("spend?range=90d", { sql: comparisonSql(comparable ? fullHistory : partialHistory) });
  const breakdown = within(await screen.findByRole("region", { name: "Where it went" }));
  const row = await breakdown.findByRole("row", { name: /model-a/ });
  const headline = screen.getByRole("region", { name: "Spend a day" });
  expect(within(headline).getByText("$500.00")).toBeTruthy();
  const worth = (await screen.findByRole("heading", { name: "Worth a look" })).closest("section")!;
  const column = breakdown.queryByRole("columnheader", { name: "vs previous 90 days" });
  const usual = "Spend was above your usual $5–$10 on 2 of 90 days";
  if (comparable) {
    expect(headline.textContent).toContain("up from $250.00 in the previous 90 days");
    expect(column).toBeTruthy();
    expect(row.textContent).toContain("Up 100%");
    expect(worth.textContent).toContain(usual + ": 100% more runs than in the previous 90 days");
  } else {
    expect(headline.textContent).not.toMatch(/up from|down from|previous 90 days/);
    expect(column).toBeNull();
    expect(row.textContent).not.toMatch(/Up|Down|New|Same/);
    expect(within(worth).getByText(usual + ".")).toBeTruthy();
  }
});
