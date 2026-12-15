import { act, cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { tickIndices } from "../web/components/charts";
import type { AgentSummary, AgentUsage, UsageByAgentResponse, UsageDay } from "../web/lib/api";
import { formatDay } from "../web/lib/format";
import { resetSetupMemory, skipSetup } from "../web/lib/onboarding";
import { agentUsageCsv, changeWords, percentChange, shortChange, summarizeUsage, usageCsv, utcDay } from "../web/lib/usage";
import { OverviewPage } from "../web/pages/overview";
import { UsagePage } from "../web/pages/usage";

const NOW = Date.parse("2026-11-21T12:00:00Z");
const json = (body: unknown) => new Response(JSON.stringify(body), { headers: { "Content-Type": "application/json" } });
const usageRow = (overrides: Partial<UsageDay>): UsageDay => ({
  day: utcDay(NOW),
  model: "azure/gpt-6.2-sol",
  kind: "turn",
  cost: 0,
  platformCost: 0,
  responses: 0,
  input: 0,
  output: 0,
  ...overrides,
});

const usageDays = [
  usageRow({ model: "openai/gpt-5", cost: 3.25, platformCost: 3.25, responses: 7, input: 4200, output: 800 }),
  usageRow({ model: "image:resvg", kind: "image", responses: 25 }),
];

function stubOverview(days: UsageDay[], agents: AgentSummary[]) {
  vi.stubGlobal("fetch", vi.fn(async (path: string) => {
    if (path.startsWith("/console/v2/usage?")) return json({ days });
    if (path === "/console/v2/agents") return json({ agents });
    throw new Error(`Unexpected fetch: ${path}`);
  }));
}

function stubUsage(days: UsageDay[]) {
  const fetch = vi.fn(async (path: string) => {
    if (path.startsWith("/console/v2/admission-events/summary?")) return json({ totals: { events: 0 }, groups: [] });
    return json({ days });
  });
  vi.stubGlobal("fetch", fetch);
  return fetch;
}

function figure(label: string) {
  return within(screen.getByText(label, { selector: "dt" }).parentElement!);
}

beforeEach(() => {
  vi.useFakeTimers({ now: NOW, toFake: ["Date"] });
  history.replaceState(null, "", "/console/");
  resetSetupMemory();
  localStorage.clear();
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

describe("overview & usage v2", () => {
  it("summarizes 30-day spend and prior-period comparison", () => {
    const summary = summarizeUsage(
      {
        days: [
          usageRow({ cost: 4, platformCost: 3, responses: 12 }),
          usageRow({ day: utcDay(NOW, 29), cost: 1.5, responses: 2 }),
          usageRow({ day: utcDay(NOW, 30), cost: 2, responses: 5 }),
          usageRow({ day: utcDay(NOW, 59), cost: 0.5, responses: 5 }),
          usageRow({ day: utcDay(NOW, 60), cost: 100, responses: 100 }),
        ],
      },
      30,
      NOW,
    );
    expect(summary.range).toBe(30);
    expect(summary.today).toBe(utcDay(NOW));
    expect(summary.days).toHaveLength(30);
    expect(summary.days[0]).toBe(utcDay(NOW, 29));
    expect(summary.days[29]).toBe(summary.today);
    expect(summary.totals).toEqual({ calls: 14, input: 0, output: 0, cost: 5.5 });
    expect(summary.prior).toBe(2.5);
    expect(summary.callsToday).toBe(12);
    expect(summary.rows.map(row => row.day)).toEqual([summary.today, utcDay(NOW, 29)]);
  });

  it("summarizes grouped spend lines and counts only model calls", () => {
    const yesterday = utcDay(NOW, 1);
    // Legacy API rows can omit kind.
    const missingKind = {
      day: yesterday, model: "legacy-model", responses: 3, input: 5, output: 7, cost: 0, platformCost: 0,
    } as UsageDay;
    const summary = summarizeUsage(
      {
        days: [
          usageRow({ cost: 4, responses: 1, input: 1000, output: 500 }),
          usageRow({ day: yesterday, model: "legacy-model", kind: "", cost: 1, responses: 2, input: 100, output: 50 }),
          missingKind,
          usageRow({ model: "image:resvg", kind: "image", cost: 0.25, responses: 25, input: 10, output: 20 }),
          usageRow({
            day: yesterday, model: "image:other", kind: "image", cost: 0.5, responses: 3, input: 4, output: 5,
          }),
          usageRow({ model: "firecracker", kind: "vm", cost: 2, responses: 1, input: 2, output: 3 }),
          usageRow({ day: yesterday, model: "container", kind: "vm", cost: 0.5, responses: 2, input: 5, output: 7 }),
          usageRow({ model: "azure/gpt-6.2-sol", kind: "batch", cost: 0.125, responses: 7, input: 1 }),
        ],
      },
      2,
      NOW,
    );
    expect(summary.callsToday).toBe(1);
    expect(summary.totals).toEqual({ calls: 6, input: 1127, output: 592, cost: 8.375 });
    expect(summary.daily.map(day => day.calls)).toEqual([5, 1]);
    expect(summary.lines).toEqual([
      {
        key: "model:azure/gpt-6.2-sol", label: "azure/gpt-6.2-sol", kind: "model",
        responses: 1, input: 1000, output: 500, cost: 4,
      },
      {
        key: "model:legacy-model", label: "legacy-model", kind: "model",
        responses: 5, input: 105, output: 57, cost: 1,
      },
      { key: "image", label: "Image rendering", kind: "image", responses: 28, input: 14, output: 25, cost: 0.75 },
      {
        key: "batch:azure/gpt-6.2-sol", label: "azure/gpt-6.2-sol (batch)", kind: "other",
        responses: 7, input: 1, output: 0, cost: 0.125,
      },
      // Running time isn't a model: it comes last, whatever it cost.
      { key: "sandbox", label: "Running time", kind: "sandbox", responses: 3, input: 7, output: 10, cost: 2.5 },
    ]);
  });

  it("summarizes daily usage with zero days and folds future rows into today", () => {
    const first = usageRow({ day: utcDay(NOW, 2), cost: 4, responses: 1 });
    const today = usageRow({ cost: 0.25, responses: 2, input: 4, output: 2 });
    const image = usageRow({ model: "image:resvg", kind: "image", cost: 1, responses: 8, input: 1, output: 2 });
    const future = usageRow({ day: utcDay(NOW, -1), cost: 0.5, responses: 3, input: 8, output: 3 });
    const summary = summarizeUsage({ days: [today, first, future, image] }, 3, NOW);

    expect(summary.days).toEqual([first.day, utcDay(NOW, 1), today.day]);
    expect(summary.daily).toEqual([
      {
        day: first.day, calls: 1, input: 0, output: 0, cost: 4,
        lines: [{
          key: "model:azure/gpt-6.2-sol", label: "azure/gpt-6.2-sol", kind: "model",
          responses: 1, input: 0, output: 0, cost: 4,
        }],
      },
      { day: utcDay(NOW, 1), calls: 0, input: 0, output: 0, cost: 0, lines: [] },
      {
        day: today.day, calls: 5, input: 13, output: 7, cost: 1.75,
        lines: [
          { key: "image", label: "Image rendering", kind: "image", responses: 8, input: 1, output: 2, cost: 1 },
          {
            key: "model:azure/gpt-6.2-sol", label: "azure/gpt-6.2-sol", kind: "model",
            responses: 5, input: 12, output: 5, cost: 0.75,
          },
        ],
      },
    ]);
    expect(summary.totals).toEqual({ calls: 6, input: 13, output: 7, cost: 5.75 });
    expect(summary.callsToday).toBe(2);
    expect(summary.rows).toEqual([future, image, today, first]);
  });

  it("sorts spend lines by cost, responses, and label and omits all-zero lines", () => {
    const summary = summarizeUsage(
      {
        days: [
          usageRow({ model: "zero" }),
          usageRow({ model: "output-only", output: 1 }),
          usageRow({ model: "zeta", cost: 1, responses: 2 }),
          usageRow({ model: "alpha", cost: 1, responses: 2 }),
          usageRow({ model: "priciest", cost: 2 }),
          usageRow({ model: "busiest", cost: 1, responses: 3 }),
          usageRow({ model: "input-only", input: 1 }),
        ],
      },
      1,
      NOW,
    );

    const labels = ["priciest", "busiest", "alpha", "zeta", "input-only", "output-only"];
    expect(summary.lines.map(line => line.label)).toEqual(labels);
    expect(summary.daily[0].lines.map(line => line.label)).toEqual(labels);
    expect(summary.rows).toHaveLength(7);
  });

  it("rounds signed percent changes and skips invalid comparisons", () => {
    expect(percentChange(11, 9)).toBe(22);
    expect(percentChange(6, 9)).toBe(-33);
    expect(percentChange(9, 9)).toBe(0);
    expect(percentChange(11, 0)).toBeUndefined();
    expect(percentChange(11, -1)).toBeUndefined();
    expect(percentChange(Infinity, 9)).toBeUndefined();
    expect(percentChange(11, NaN)).toBeUndefined();
  });

  it("exports grouped model CSV with quoted labels and a trailing newline", () => {
    const summary = summarizeUsage(
      {
        days: [
          usageRow({ model: "openai/model, \"preview\"", responses: 2, input: 10, output: 4, cost: 1.2345678 }),
          usageRow({ model: "image:resvg", kind: "image", responses: 3 }),
        ],
      },
      1,
      NOW,
    );
    expect(usageCsv(summary, "model")).toBe(
      "model,responses,input,output,cost_usd\n"
      + "\"openai/model, \"\"preview\"\"\",2,10,4,1.234568\n"
      + "Image rendering,3,0,0,0.000000\n",
    );
  });

  it("exports daily CSV with raw models and kinds and a trailing newline", () => {
    const summary = summarizeUsage(
      {
        days: [
          usageRow({ day: utcDay(NOW, 1), model: "legacy", kind: "", responses: 1, cost: 2 }),
          usageRow({ model: "image:resvg\rfailed", kind: "image", responses: 3 }),
          usageRow({ model: "worker", kind: "batch\nbeta", input: 2, output: 1, cost: 0.25 }),
        ],
      },
      2,
      NOW,
    );
    expect(usageCsv(summary, "day")).toBe(
      "day,model,kind,responses,input,output,cost_usd\n"
      + "2026-11-21,worker,\"batch\nbeta\",0,2,1,0.250000\n"
      + "2026-11-21,\"image:resvg\rfailed\",image,3,0,0,0.000000\n"
      + "2026-11-20,legacy,,1,0,0,2.000000\n",
    );
  });

  it("keeps chart ticks within the target and aligns long ranges to today", () => {
    expect(tickIndices(0, 8)).toEqual([]);
    expect(tickIndices(7, 8)).toEqual([0, 1, 2, 3, 4, 5, 6]);
    expect(tickIndices(7, 4)).toEqual([0, 2, 4, 6]);
    expect(tickIndices(30, 8)).toEqual([1, 8, 15, 22, 29]);
    expect(tickIndices(90, 8)).toEqual([5, 19, 33, 47, 61, 75, 89]);
  });

  it("keeps each line's prior-period spend so a model can say how it moved", () => {
    const summary = summarizeUsage(
      {
        days: [
          usageRow({ model: "a", cost: 3 }),
          usageRow({ model: "a", day: utcDay(NOW, 9), cost: 2 }),
          usageRow({ model: "b", cost: 1 }),
          usageRow({ model: "firecracker", kind: "vm", day: utcDay(NOW, 8), cost: 0.5 }),
        ],
      },
      7,
      NOW,
    );
    expect(summary.priorByLine).toEqual({ "model:a": 2, sandbox: 0.5 });
    expect(shortChange(3, summary.priorByLine["model:a"])).toBe("↑ 50%");
    expect(shortChange(1, summary.priorByLine["model:b"])).toBe("New");
    expect(shortChange(1, 2)).toBe("↓ 50%");
    expect(shortChange(2, 2)).toBe("±0%");
    expect(shortChange(0, undefined)).toBe("–");
  });

  it("describes spend changes and yesterday's spend", () => {
    expect(changeWords(11, 9, 30)).toBe("↑ 22% vs prior 30 days");
    expect(changeWords(6, 9, 7)).toBe("↓ 33% vs prior 7 days");
    expect(changeWords(9, 9, 30)).toBe("Same as the prior 30 days");
    expect(changeWords(5, 0, 30)).toBe("No spend in the prior 30 days");
    // Today isn't over, so a one-day range shows yesterday's figure instead of a misleading percentage.
    expect(changeWords(1, 4.5, 1)).toBe("So far · yesterday $4.50");
    expect(changeWords(1, 0, 1)).toBe("So far · no spend yesterday");
  });

  it("shows Overview spend, model calls, and running agents first", async () => {
    stubOverview(
      [usageRow({ cost: 12.5, platformCost: 12.5, responses: 42, input: 10000, output: 2000 })],
      [
        {
          id: "agt_2", key: "helper", model: "openai/gpt-5", repoId: null, branch: "refs/heads/main",
          definition: null, running: false, createdAt: NOW - 20000, updatedAt: NOW - 5000,
        },
        {
          id: "agt_1", key: "research-bot", model: "azure/gpt-6.2-sol", repoId: "repo_1", branch: "refs/heads/main",
          definition: null, running: true, createdAt: NOW - 10000, updatedAt: NOW - 1000,
        },
      ],
    );

    render(<OverviewPage billing={{ balanceUsd: 42.5, monthlyCapUsd: 1000, busyAgents: { busy: 1, limit: 25 }, usage: [] }} />);
    expect(await figure("Spend · 30 days").findByText("$12.50")).toBeTruthy();
    expect(await figure("Model calls today").findByText("42")).toBeTruthy();
    // "1 of 25", with the line under it saying what the 25 is.
    const running = figure("Running now");
    expect(await running.findByText("1")).toBeTruthy();
    expect(running.getByText("of 25")).toBeTruthy();
    expect(running.getByText("Your plan runs up to 25 at once")).toBeTruthy();

    const agentsTable = within(await screen.findByRole("table"));
    const agentLinks = agentsTable.getAllByRole("link");
    expect(agentLinks).toEqual([
      agentsTable.getByRole("link", { name: "research-bot" }),
      agentsTable.getByRole("link", { name: "helper" }),
    ]);
    const researchBot = agentsTable.getByRole("row", { name: /research-bot/ });
    expect(within(researchBot).getByText("Running")).toBeTruthy();
    // An idle agent's status is muted text, never a blank cell.
    expect(within(agentsTable.getByRole("row", { name: /helper/ })).getByText("Idle")).toBeTruthy();
    expect(agentsTable.getByRole("columnheader", { name: "Last run" }).className).toContain("text-right");
    expect(screen.getByRole("link", { name: "All agents" }).getAttribute("href")).toBe("/console/agents");
    expect(screen.queryByText("$42.50")).toBeNull();
    expect(screen.queryByText(/\b(?:credit|balance)\b/i)).toBeNull();
  });

  it("explains Overview in its InfoTip, not spend", async () => {
    stubOverview([], []);
    render(<OverviewPage />);
    fireEvent.click(screen.getByRole("button", { name: "About overview" }));
    const tip = await screen.findByText(/Figures cover all your agents/);
    expect(tip.textContent).toContain("Usage breaks spend down by agent, by model and by day");
    expect(tip.textContent).not.toMatch(/agent time/i);
  });

  it("lists running time last in Top models, apart from the models", async () => {
    const models = ["a", "b", "c", "d", "e", "f", "g"].map((name, at) =>
      usageRow({ model: `provider/${name}`, cost: 10 - at, platformCost: 10 - at, responses: 1 }));
    stubOverview([usageRow({ model: "firecracker", kind: "vm", cost: 20, platformCost: 20 }), ...models], []);
    render(<OverviewPage />);

    const panel = within((await screen.findByText("Top models")).closest("[data-slot=card]") as HTMLElement);
    const rows = panel.getAllByRole("listitem");
    // Five rows of models (four and "3 more models"), then running time, under its rule, whatever it cost.
    expect(rows).toHaveLength(6);
    expect(rows[4].textContent).toContain("3 more models");
    expect(rows[5].textContent).toContain("Running time · agents at work");
    expect(rows[5].className).toContain("border-t");
    expect(within(rows[5]).getByText("Running time", { exact: false }).className).not.toContain("font-mono");
  });

  it("offers to run a first agent on a quiet Overview with setup open", async () => {
    stubOverview([], []);
    render(<OverviewPage />);

    expect(await screen.findByText("Nothing has run yet")).toBeTruthy();
    const start = await screen.findByRole("link", { name: "Run your first agent" });
    expect(start.getAttribute("href")).toBe("/console/start");
    expect(screen.queryByText("Spend · 30 days")).toBeNull();
  });

  it("offers to create an agent on a quiet Overview with setup closed", async () => {
    stubOverview([], []);
    skipSetup();
    render(<OverviewPage />);

    expect(await screen.findByText("Nothing has run yet")).toBeTruthy();
    const create = await screen.findByRole("link", { name: "New agent" });
    expect(create.getAttribute("href")).toBe("/console/agents?new=1");
  });

  it("runs tenant SQL on demand, keeping dotted columns distinct and showing query fixes", async () => {
    const sql = "SELECT * FROM runs JOIN calls ON runs.run_id = calls.run_id";
    const message = "Column 'run_id' is ambiguous. Use runs.run_id or calls.run_id.";
    const queries: unknown[] = [];
    vi.stubGlobal("fetch", vi.fn(async (path: string, init: RequestInit) => {
      if (path.startsWith("/console/v2/admission-events/summary?")) return json({ totals: { events: 0 }, groups: [] });
      if (path !== "/console/v2/analytics/sql") return json({ days: [] });
      queries.push([init.method, JSON.parse(String(init.body))]);
      if (queries.length > 1) return Response.json({ error: { code: "sql_query_rejected", message } }, { status: 400 });
      return json({
        columns: [{ name: "runs.model" }, { name: "calls.model" }],
        rows: [{ "calls.model": "attempt", "runs.model": "default" }],
        cut: true, coverage: { note: "Data delayed." },
      });
    }));
    render(<UsagePage />);
    fireEvent.click(screen.getByText("Analytics SQL"));
    const editor = screen.getByLabelText("SQL query");
    fireEvent.change(editor, { target: { value: sql } });
    fireEvent.change(screen.getByLabelText(/Row limit/), { target: { value: "1" } });
    expect(queries).toEqual([]);
    fireEvent.click(screen.getByText("Run query"));
    const table = within(await screen.findByRole("table", { name: "SQL results" }));
    expect(queries).toEqual([["POST", { sql, limit: 1 }]]);
    expect(table.getAllByRole("columnheader").map(cell => cell.textContent)).toEqual(["runs.model", "calls.model"]);
    expect(table.getAllByRole("cell").map(cell => cell.textContent)).toEqual(["default", "attempt"]);
    expect(screen.getByText(/Results truncated.*Data delayed/)).toBeTruthy();
    fireEvent.change(editor, { target: { value: sql.replace("*", "run_id") } });
    fireEvent.click(screen.getByText("Run query"));
    expect(await screen.findByText(message)).toBeTruthy();
    expect(screen.queryByRole("table", { name: "SQL results" })).toBeNull();
  });

  it("shows Usage by model with image renders excluded from model calls", async () => {
    history.replaceState(null, "", "/console/usage?tab=model");
    stubUsage(usageDays);
    render(<UsagePage />);

    const panel = await screen.findByRole("tabpanel", { name: "By model" });
    const table = within(within(panel).getByRole("table"));
    expect(table.getByText("openai/gpt-5")).toBeTruthy();
    const images = table.getByRole("row", { name: /Image rendering/ });
    expect(within(images).getAllByText("25 images").length).toBeGreaterThan(0);
    expect(figure("Model calls").getByText("7")).toBeTruthy();
    expect(figure("Spend").getByText("$3.25")).toBeTruthy();
    expect(screen.getByRole("button", { name: "Export CSV" })).toBeTruthy();
    expect(screen.getByText("Days are UTC.")).toBeTruthy();
  });

  it("ends Usage's model list with running time, set apart and with dashes where a model would have figures", async () => {
    history.replaceState(null, "", "/console/usage?tab=model");
    stubUsage([...usageDays, usageRow({ model: "firecracker", kind: "vm", cost: 9, platformCost: 9, responses: 2, input: 5 })]);
    render(<UsagePage />);

    const panel = await screen.findByRole("tabpanel", { name: "By model" });
    const bodies = panel.querySelectorAll("tbody");
    expect(bodies).toHaveLength(2);
    expect(bodies[1].className).toContain("border-strong");
    const running = within(bodies[1] as HTMLElement).getByRole("row");
    expect(running.textContent).toContain("Running time · agents at work");
    expect(within(running).getAllByText("–", { exact: true }).length).toBeGreaterThanOrEqual(4);
    expect(running.lastElementChild?.textContent).toContain("$9.00");
  });

  it("picks the Usage range from four short toggles and keeps it in the URL", async () => {
    history.replaceState(null, "", "/console/usage");
    stubUsage(usageDays);
    render(<UsagePage />);

    const range = within(await screen.findByRole("group", { name: "Range" }));
    expect(range.getAllByRole("button").map(button => button.textContent)).toEqual(["Today", "7 days", "30 days", "90 days"]);
    expect(range.getByRole("button", { name: "30 days" }).getAttribute("aria-pressed")).toBe("true");
    fireEvent.click(range.getByRole("button", { name: "7 days" }));
    expect(new URLSearchParams(location.search).get("days")).toBe("7");
  });

  it("loads run and tool spend on demand for the selected UTC days and flags incomplete results", async () => {
    history.replaceState(null, "", "/console/usage?days=7&tab=model");
    const queries: string[] = [];
    vi.stubGlobal("fetch", vi.fn(async (path: string, init: RequestInit) => {
      if (path.startsWith("/console/v2/usage?")) return json({ days: usageDays });
      if (path.startsWith("/console/v2/admission-events/summary?")) return json({ totals: { events: 0 } });
      if (path !== "/console/v2/analytics/sql" || init.method !== "POST") throw new Error(path);
      const { sql } = JSON.parse(String(init.body));
      queries.push(sql);
      const tool = sql.includes("tool_name");
      return json({
        rows: [{ label: tool ? "web_search" : sql.includes("user_id") ? "usr_alice" : "support", spend: tool ? 0.003 : 1.25 }],
        cut: tool,
        coverage: { dataStartAt: "2026-09-01T00:00:00Z", costs: { pendingCount: tool ? 1 : 0 } },
      });
    }));
    render(<UsagePage />);
    await screen.findByRole("tabpanel", { name: "By model" });
    expect(queries).toEqual([]);

    const select = (name: string) => fireEvent.click(screen.getByRole("button", { name }));
    select("Definition");
    expect(await screen.findByRole("row", { name: /support.*\$1\.25/ })).toBeTruthy();
    expect(queries[0]).toMatch(/definition_slug.*SUM\(cost_usd\)[\s\S]*FROM runs WHERE/);
    expect(queries[0]).toContain("ts >= '2026-11-15T00:00:00.000Z' AND ts < '2026-11-22T00:00:00.000Z'");
    select("Tool");
    expect(await screen.findByRole("row", { name: /web_search.*\$0\.003/ })).toBeTruthy();
    expect(queries[1]).toContain("FROM calls WHERE call_kind = 'tool'");
    expect(screen.getByText(/Only the highest spending groups.*provisional costs/)).toBeTruthy();
    select("User");
    expect(await screen.findByRole("row", { name: /usr_alice.*\$1\.25/ })).toBeTruthy();
    expect(queries[2]).toMatch(/user_id.*SUM\(cost_usd\)[\s\S]*FROM runs WHERE/);
    select("Today");
    await screen.findByRole("row", { name: /usr_alice.*\$1\.25/ });
    expect(queries[3]).toContain("ts >= '2026-11-21T00:00:00.000Z'");
    for (const sql of queries) expect(sql).toContain("GROUP BY 1 ORDER BY spend DESC");
  });

  it("reads the Usage range and day tab from the URL and opens a day breakdown", async () => {
    history.replaceState(null, "", "/console/usage?days=7&tab=day");
    const fetch = stubUsage(usageDays);
    render(<UsagePage />);

    const dayTab = await screen.findByRole("tab", { name: "By day" });
    expect(dayTab.getAttribute("aria-selected")).toBe("true");
    expect(fetch).toHaveBeenCalledWith(expect.stringContaining("/v2/usage?days=14"), expect.anything());

    const panel = within(screen.getByRole("tabpanel", { name: "By day" }));
    const date = formatDay(utcDay(NOW));
    const trigger = panel.getByRole("button", { name: name => name.startsWith(date) });
    expect(within(trigger).getByText(date)).toBeTruthy();
    expect(panel.queryByText("openai/gpt-5")).toBeNull();
    fireEvent.click(trigger);
    expect(trigger.getAttribute("aria-expanded")).toBe("true");
    expect(await panel.findByText("openai/gpt-5")).toBeTruthy();
  });

  it("offers to run a first agent on Usage before any spend", async () => {
    stubUsage([]);
    render(<UsagePage />);

    expect(await screen.findByText("No spend yet")).toBeTruthy();
    const start = await screen.findByRole("link", { name: "Run your first agent" });
    expect(start.getAttribute("href")).toBe("/console/start");
    expect(screen.queryByRole("button", { name: "Export CSV" })).toBeNull();
  });

  it("says when an empty range last had spend and extends it to 90 days", async () => {
    history.replaceState(null, "", "/console/usage?days=7");
    const lastDay = utcDay(NOW, 40);
    // The 14-day read is empty; the one-year look-back finds spend 40 days ago.
    const fetch = vi.fn(async (path: string) =>
      json({ days: path.includes("days=365") ? [usageRow({ day: lastDay, cost: 1, responses: 2 })] : [] }));
    vi.stubGlobal("fetch", fetch);
    skipSetup();
    render(<UsagePage />);

    expect(await screen.findByText("Nothing spent in the last 7 days")).toBeTruthy();
    expect(screen.getByText(`Your agents last spent on ${formatDay(lastDay)}.`)).toBeTruthy();
    expect(fetch).toHaveBeenCalledWith(expect.stringContaining("/v2/usage?days=365"), expect.anything());
    fireEvent.click(await screen.findByRole("button", { name: "Show the last 90 days" }));
    expect(new URLSearchParams(location.search).get("days")).toBe("90");
  });

  it("treats a range with no spend in the past year as a new account, even after setup is skipped", async () => {
    history.replaceState(null, "", "/console/usage?days=7");
    stubUsage([]);
    skipSetup();
    render(<UsagePage />);

    expect(await screen.findByText("No spend yet")).toBeTruthy();
    expect((await screen.findByRole("link", { name: "New agent" })).getAttribute("href")).toBe("/console/agents?new=1");
    expect(screen.queryByRole("button", { name: "Export CSV" })).toBeNull();
    expect(screen.queryByRole("group", { name: "Range" })).toBeNull();
  });
});

describe("usage by agent", () => {
  const zero = { cost: 0, responses: 0, input: 0, output: 0, vmMs: 0, agentMs: 0 };
  const agent = (key: string, cost: number, extra: Partial<AgentUsage> = {}): AgentUsage => ({
    ...zero, agentId: `agt_${key}`, agentKey: key, deleted: false, cost, responses: 10, input: 1000, output: 200,
    models: [{ ...zero, model: "openai/gpt-5", kind: "turn", cost, responses: 10, input: 1000, output: 200 }],
    ...extra,
  });
  const days = [usageRow({ model: "openai/gpt-5", cost: 100, platformCost: 100, responses: 70, input: 7000, output: 1400 })];
  const split = (overrides: Partial<UsageByAgentResponse> = {}): UsageByAgentResponse => ({
    days,
    agents: [agent("support", 40), agent("billing", 20), agent("triage", 10), agent("digest", 8), agent("sales", 6), agent("janitor", 4)],
    otherAgents: null,
    unattributed: { ...zero, cost: 12, responses: 10 },
    attributedSince: utcDay(NOW, 60),
    ...overrides,
  });
  function stubSplit(body: UsageByAgentResponse | (() => Response)) {
    const fetch = vi.fn(async (path: string) =>
      path.includes("by=agent") ? (typeof body === "function" ? body() : json(body)) : json({ days }));
    vi.stubGlobal("fetch", fetch);
    return fetch;
  }
  /** A row's cells as they read. */
  const cells = (row: HTMLElement) => within(row).getAllByRole("cell").map(cell => cell.textContent);

  it("opens on By agent: the top five with their share, each linked to its page, then what had no agent", async () => {
    history.replaceState(null, "", "/console/usage");
    const fetch = stubSplit(split());
    render(<UsagePage />);

    const panel = within(await screen.findByRole("tabpanel", { name: "By agent" }));
    expect(fetch).toHaveBeenCalledWith(expect.stringContaining("/v2/usage?days=30&by=agent&limit=100"), expect.anything());
    const rows = await panel.findAllByRole("row");
    // Header, five agents, Show all, then Not tied to an agent.
    expect(rows).toHaveLength(8);
    expect(panel.getByRole("link", { name: "support" }).getAttribute("href")).toBe("/console/agents/agt_support");
    // Wide screens show the models; the phone line (hidden there) says the calls and share. The stub answers twice the
    // range with the same figures, so nothing was spent in the days before: New (usage-by-agent-change.test.tsx has more).
    expect(cells(rows[1])).toEqual(["supportopenai/gpt-510 calls · 40% of spend", "10", "1.2K", "40%", "New", "$40.00New"]);
    expect(cells(rows[7])[0]).toMatch(/^Not tied to an agent/);
    expect(panel.queryByText("janitor")).toBeNull();

    fireEvent.click(panel.getByRole("button", { name: "Show all 6 agents" }));
    expect(panel.getByRole("link", { name: "janitor" })).toBeTruthy();
    expect(panel.getByRole("button", { name: "Show the top 5" })).toBeTruthy();
    expect(screen.getByText("Not tied to an agent: one-off runs, decisions, images and transcriptions.")).toBeTruthy();
  });

  it("says when the split starts inside the range, so no agent reads $0 for the days before", async () => {
    history.replaceState(null, "", "/console/usage");
    // $70 was spent yesterday, before the split; $30 today had no agent (a one-off run).
    const earlier = [usageRow({ day: utcDay(NOW, 1), cost: 70, platformCost: 70, responses: 50 }), usageRow({ cost: 30, platformCost: 30, responses: 20 })];
    stubSplit(split({ days: earlier, agents: [], unattributed: { ...zero, cost: 100, responses: 70 }, attributedSince: utcDay(NOW) }));
    render(<UsagePage />);

    const panel = within(await screen.findByRole("tabpanel", { name: "By agent" }));
    const today = formatDay(utcDay(NOW));
    expect(await panel.findByText(`No agent has spent since ${today}.`)).toBeTruthy();
    // The days before the split have a line of their own, so they don't read as spend with no agent.
    const rows = panel.getAllByRole("row");
    expect(cells(rows.at(-2)!)[0]).toMatch(/^Not tied to an agent/);
    expect(cells(rows.at(-2)!).at(-1)).toContain("$30.00");
    expect(cells(rows.at(-1)!)[0]).toMatch(new RegExp(`^Before ${today}`));
    expect(cells(rows.at(-1)!).at(-1)).toContain("$70.00");
    expect(screen.getByText(`Spend is split by agent from ${today}, so spend before then has a line of its own and there's nothing to compare with yet. Not tied to an agent: one-off runs, decisions, images and transcriptions.`)).toBeTruthy();
    expect(panel.queryByText("$0.00")).toBeNull();
  });

  it("names deleted agents by id and sums the agents past the list", async () => {
    history.replaceState(null, "", "/console/usage");
    stubSplit(split({
      agents: [agent("gone", 30, { agentKey: null, deleted: true })],
      otherAgents: { ...zero, count: 812, cost: 5, responses: 9 },
    }));
    render(<UsagePage />);

    const panel = within(await screen.findByRole("tabpanel", { name: "By agent" }));
    expect(await panel.findByText("agt_gone")).toBeTruthy();
    expect(panel.getByText("Deleted agent")).toBeTruthy();
    expect(panel.queryByRole("link")).toBeNull();
    expect(panel.getByText("812 more agents")).toBeTruthy();
  });

  it("says plainly when the account's data can't split by agent yet", async () => {
    history.replaceState(null, "", "/console/usage");
    const message = "Spend by agent isn't available on this account yet. Try again later today.";
    vi.useRealTimers();
    vi.useFakeTimers({ now: NOW });
    let updating = true;
    const fetch = stubSplit(() => updating
      ? Response.json({ error: { code: "usage_by_agent_unavailable", message } }, { status: 503 })
      : json({ days }));
    render(<UsagePage />);
    await act(() => vi.advanceTimersByTimeAsync(4999));
    expect(screen.queryByRole("alert")).toBeNull();
    expect(screen.queryByText(message)).toBeNull();
    updating = false;
    const before = fetch.mock.calls.length;
    await act(() => vi.advanceTimersByTimeAsync(1));
    expect(fetch.mock.calls.length).toBe(before + 2);
    expect(screen.getByText(message)).toBeTruthy();
    expect(screen.queryByRole("alert")).toBeNull();
  });

  it("exports By agent as CSV: a line per agent and model, the rest summed, then what had no agent", () => {
    const csv = agentUsageCsv(split({ agents: [agent("support", 40)], otherAgents: { ...zero, count: 2, cost: 1.5, responses: 3 } }));
    expect(csv).toBe([
      "agent,agent_id,model,responses,input,output,cost_usd",
      "support,agt_support,openai/gpt-5,10,1000,200,40.000000",
      "(2 more agents),,,3,0,0,1.500000",
      "(not tied to an agent),,,10,0,0,12.000000",
      "",
    ].join("\n"));
  });
});

describe("overview: failed runs", () => {
  const agent = (key: string, extra: Partial<AgentSummary> = {}): AgentSummary => ({
    id: `agt_${key}`, key, model: "openai/gpt-5", repoId: null, branch: "main", definition: null,
    running: false, createdAt: NOW - 86_400_000, updatedAt: NOW - 3_600_000, ...extra,
  });
  function stub(agents: AgentSummary[], failures24h?: { runs: number; agents: number }) {
    vi.stubGlobal("fetch", vi.fn(async (path: string) => {
      if (path.startsWith("/console/v2/usage?")) return json({ days: usageDays });
      if (path === "/console/v2/agents") return json(failures24h ? { agents, failures24h } : { agents });
      throw new Error(`Unexpected fetch: ${path}`);
    }));
  }

  it("shows Failed · 24h in alert red, linking to the agents that failed", async () => {
    stub([agent("a", { failedRuns24h: 3, latestRun: { id: "run_1", status: "failed", at: NOW } })], { runs: 3, agents: 1 });
    render(<OverviewPage />);

    await screen.findByText("Failed · 24h", { selector: "dt" });
    const failed = figure("Failed · 24h");
    expect(failed.getByText("1").className).toContain("text-destructive");
    expect(failed.getByText("agent")).toBeTruthy();
    expect(failed.queryByText(/runs? failed/)).toBeNull();
    expect(failed.getByRole("link", { name: "Show them" }).getAttribute("href")).toBe("/console/agents?show=failed");
    expect(screen.queryByText("Agents", { selector: "dt" })).toBeNull();
  });

  it("reads 0 and No failed runs, in plain ink, when nothing failed", async () => {
    stub([agent("a")], { runs: 0, agents: 0 });
    render(<OverviewPage />);

    await screen.findByText("Failed · 24h", { selector: "dt" });
    const failed = figure("Failed · 24h");
    expect(await failed.findByText("No failed runs")).toBeTruthy();
    expect(failed.queryByRole("link")).toBeNull();
  });

  it("keeps the Agents figure while the server can't report failures yet", async () => {
    stub([agent("a")]);
    render(<OverviewPage />);

    expect(await screen.findByText("Agents", { selector: "dt" })).toBeTruthy();
    expect(screen.queryByText("Failed · 24h")).toBeNull();
  });

  it("opens on the figures and says failures once: failed agents keep their last-run place in Agents", async () => {
    stub([
      agent("quiet", { updatedAt: NOW, latestRun: { id: "r1", status: "completed", at: NOW } }),
      agent("broken", { failedRuns24h: 1, updatedAt: NOW - 7_200_000, latestRun: { id: "r2", status: "failed", at: NOW - 7_200_000 } }),
      agent("asking", { updatedAt: NOW - 9_000_000, latestRun: { id: "r3", status: "input_required", at: NOW - 9_000_000 } }),
      agent("busy", { running: true, updatedAt: NOW - 20_000_000, latestRun: { id: "r4", status: "running", at: NOW - 20_000_000 } }),
    ], { runs: 1, agents: 1 });
    render(<OverviewPage />);

    await screen.findByRole("link", { name: "quiet" });
    // The figures come first, straight under the header, before any panel.
    const figures = screen.getByText("Failed · 24h", { selector: "dt" }).closest("dl")!;
    for (const panel of document.querySelectorAll("[data-slot=card], [data-slot=table-frame]")) {
      expect(figures.compareDocumentPosition(panel) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    }
    expect(screen.getAllByRole("link", { name: /^Show them|All failed/ })).toHaveLength(1);
    const agents = screen.getByRole("heading", { name: "Agents" }).closest<HTMLElement>("[data-slot=table-frame]")!;
    expect([...agents.querySelectorAll("tbody [data-slot=table-name]")].map(name => name.textContent)).toEqual(["busy", "quiet", "broken", "asking"]);
    // A failed row says why in its Last run; model ids drop their provider, as in Top models.
    const broken = within(agents).getByRole("row", { name: /broken/ });
    expect(broken.textContent).toContain("Error · ");
    expect(agents.textContent).toContain("gpt-5");
    expect(agents.textContent).not.toContain("openai/");
    expect(screen.getAllByRole("heading").map(heading => heading.textContent)).not.toContain("Latest run failed");
  });
});
