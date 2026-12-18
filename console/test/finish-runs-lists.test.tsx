import { act, cleanup, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterAll, afterEach, beforeEach, expect, it, vi } from "vitest";
import { DrawerHost } from "@/components/obs/drawer-host";
import { RunStatusWord } from "@/components/obs/drawers/run-table";
import { api } from "@/lib/client/api";
import type { RecordedRun, RunStatus } from "@/lib/client/types";
import { RunList } from "@/pages/home/outcomes/run-list";
import { waitForDrawerFocus } from "./drawer-fixtures";

vi.mock("@/lib/client/api", async importOriginal => {
  const { selectApi } = await importOriginal<typeof import("@/lib/client/api")>();
  return selectApi(true);
});

const now = +new Date(2026, 11, 14, 13);
const since = +new Date(2026, 11, 8);
const email = "sam@example.com";
const question = "Please help with this refund.";
const issue = "tool:timeout:refund";
const issueTitle = "2 people hit refund timeouts";

function row(id: string, hours: number, status: RunStatus, title: string | null | undefined, handedOff?: boolean, sessionId = "order") {
  const startedAt = now - hours * 3_600_000;
  return {
    id, runId: id, sessionId, agent: "support", personId: "sam", actor: email, startedAt, endedAt: startedAt + 1500,
    status, title, handedOff, failedTools: id === "transfer" ? ["refund"] : [], durationMs: 1500, costUsd: .02,
  };
}
const transfer = row("transfer", 1, "completed", question, true);
const another = row("another", 2, "completed", "Talk to a person", true);
const plain = row("plain", 3, "completed", null, false);
const failed = row("failed", 4, "failed", "What is my balance?", undefined, "balance");
const stopped = row("stopped", 5, "cancelled", "Wrong order");
const schedule = { ...row("schedule", 6, "completed", "Prepare the weekly sales report.", false), actor: "", personId: "" };
const rows = [transfer, another, plain, failed, stopped];

beforeEach(() => { vi.spyOn(Date, "now").mockReturnValue(now); });
afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  history.replaceState(null, "", "/console/");
});
afterAll(waitForDrawerFocus);

type Options = {
  echo?: boolean; truncated?: boolean; aliases?: string[];
  handoffReady?: Promise<void>;
  agents?: { slug: string; config: { handoffTools?: string[] } }[];
  messages?: Record<string, { runId: string; text: string }[]>;
};

function index(data = rows, options: Options = {}) {
  const { echo = true, truncated = false, aliases = [email], agents = [{ slug: "support", config: {} }], messages = {} } = options;
  const requests: URL[] = [];
  vi.stubGlobal("fetch", async (url: string, init: RequestInit) => {
    const target = new URL(url, location.origin);
    requests.push(target);
    const path = target.pathname.replace("/console/v3/", "");
    const q = Object.fromEntries(target.searchParams);
    if (path === "me") return Response.json({ name: "Maya" });
    if (path === "agents") return Response.json({ agents });
    if (path === "people/sam") return Response.json({ id: "sam", aliases, firstSeen: since });
    if (path.endsWith("/history")) {
      const history = messages[path.split("/")[1]] ?? [];
      return Response.json({
        messages: history.map(({ runId, text }, i) => ({ seq: i + 1, role: "user", runId, content: { text } })),
        nextBefore: null,
      });
    }
    if (path.startsWith("sessions/")) {
      const id = path.split("/")[1];
      const last = data.find(run => run.sessionId === id)!;
      return Response.json({
        id, state: "idle", agent: last.agent,
        lastRun: { ...last, inputs: [], toolCalls: [], usage: { costUsd: last.costUsd } },
      });
    }
    if (path === "analytics/sql") {
      const { sql } = JSON.parse(String(init.body));
      const errors = sql.includes("FROM errors");
      return Response.json({
        coverage: {}, scope: { tables: [errors ? "errors" : "admission_events"] },
        rows: errors ? [{
          issue_key: issue, layer: "tool", category: "timeout", tool_name: "refund",
          first_ts: new Date(since).toISOString(), last_ts: new Date(now - 5000).toISOString(),
          runs: 4, people: 2, failed_runs: 1, finished_runs: 3, errors: 4, d0: 1, d1: 0, d2: 0, d3: 0, d4: 0, d5: 0, d6: 3,
        }] : [],
      });
    }
    if (path === "runs" || path === "runs/summary") {
      const filter = echo && q.handedOff !== undefined ? q.handedOff === "true" : undefined;
      const scope = { filters: { handedOff: filter } };
      const runs = data.filter(run => (!q.status || run.status === q.status) &&
        (filter === undefined || run.handedOff === filter));
      if (path === "runs") return Response.json({ scope, runs, count: runs.length, nextCursor: null });
      if (filter && options.handoffReady) await options.handoffReady;
      const window = { since: +q.since, until: +q.until };
      const count = (status: string) => runs.filter(run => run.status === status).length;
      const totals = {
        runs: runs.length, failed: count("failed"), completed: count("completed"), cancelled: count("cancelled"), active: 0,
        costUsd: runs.reduce((sum, run) => sum + run.costUsd, 0), toolErrors: 0,
      };
      const counts = {
        distinctPeople: new Set(runs.map(r => r.personId).filter(Boolean)).size, groupsTotal: new Set(runs.map(r => r.sessionId)).size,
      };
      return Response.json({ scope, window, scannedWindow: window, counts, groups: [], totals, truncated });
    }
    throw new Error("Unexpected request " + url);
  });
  return (path: string) => requests.filter(r => r.pathname === "/console/v3/" + path).map(r => Object.fromEntries(r.searchParams));
}

function show(filter = `since=${since}&until=${now}`, previousDrawerTitle?: string) {
  history.replaceState({ consoleIndex: 0, previousDrawerTitle }, "", "/console/issues?runs=" + encodeURIComponent(filter));
  render(<DrawerHost />);
}

async function statuses() {
  // Wait for the sheet's initial focus before opening a menu in its portal.
  await waitFor(() => expect(document.activeElement?.getAttribute("data-slot")).toBe("sheet-body"), { timeout: 3000 });
  await userEvent.click(screen.getByRole("button", { name: "All statuses" }));
  return within(await screen.findByRole("menu"));
}

it("mutes completed, stopped and queued runs and marks the other results", () => {
  render(<>
    <RunStatusWord status="completed" />
    <RunStatusWord status="cancelled" />
    <RunStatusWord status="queued" />
    <RunStatusWord status="failed" />
    <RunStatusWord status="running" />
    <RunStatusWord status="input_required" />
    <RunStatusWord status="completed" handedOff />
  </>);
  for (const word of ["Completed", "Stopped", "Queued"]) {
    const status = screen.getByText(word);
    expect(status.classList.contains("text-muted-foreground")).toBe(true);
    expect(status.querySelector('[aria-hidden="true"]')).toBeNull();
  }
  for (const word of ["Failed", "Running", "Waiting", "Handed off"]) {
    expect(screen.getByText(word).querySelector('[aria-hidden="true"]')).toBeTruthy();
  }
});

it.each([
  ["Handed off 2", "true", [`“${question}”`, "“Talk to a person”"]],
  ["Completed 1", "false", [email]],
] as const)("splits completed runs and requests only %s from both index endpoints", async (choice, handedOff, names) => {
  const queries = index();
  show();
  // The first list also waits for DrawerHost to load the runs drawer.
  await screen.findByText("2 handed off · 1 completed · 1 failed · 1 stopped", undefined, { timeout: 5000 });
  expect(queries("runs/summary")).toContainEqual({
    since: String(since), until: String(now - 1), groupBy: "model", handedOff: "true",
  });
  const table = within(await screen.findByRole("table"));
  expect(table.queryByRole("columnheader", { name: "Agent" })).toBeNull();
  const button = table.getByRole("button", { name: `“${question}”` });
  expect(within(button).getByText(`“${question}”`, { selector: "span.truncate" })).toBeTruthy();
  const first = within(button.closest("tr")!);
  const tool = first.getByText("refund", { selector: "code" });
  expect(tool.closest('[data-slot="table-meta"]')?.textContent).toBe(email + "·refund failed before the handoff·support");
  expect(first.getByText("Handed off")).toBeTruthy();
  const untitled = table.getByRole("button", { name: email });
  expect(untitled.dataset.run).toBe("plain");
  expect(untitled.nextElementSibling?.textContent).toBe("support");
  const menu = await statuses();
  const choices = menu.getAllByRole("menuitemradio");
  expect(choices.map(item => item.textContent)).toEqual(["All statuses5", "Completed1", "Handed off2", "Failed1", "Stopped1"]);
  expect(choices[2].querySelector('[class*="linear-gradient"]')).toBeTruthy();
  expect(choices[3].querySelector(".bg-destructive")).toBeTruthy();
  await userEvent.click(menu.getByRole("menuitemradio", { name: choice }));
  const clear = await screen.findByRole("button", { name: "Clear filters" });
  expect(clear.parentElement?.textContent?.split(/\s*·\s*/)).toEqual(handedOff === "true"
    ? ["2 runs", "1 person passed to your team", "Clear filters"] : ["1 run", "Clear filters"]);
  for (const endpoint of ["runs", "runs/summary"]) {
    expect(queries(endpoint).at(-1)).toMatchObject({ status: "completed", handedOff });
  }
  const filtered = within(await screen.findByRole("table"));
  expect(filtered.getAllByRole("button").map(b => b.textContent)).toEqual(names);
});

it("waits for the handoff summary before showing the title count, breakdown and status menu", async () => {
  const handoffs = Promise.withResolvers<void>();
  const queries = index(rows, { handoffReady: handoffs.promise });
  show();
  await screen.findByRole("table");
  expect(queries("runs/summary").some(q => q.handedOff === "true")).toBe(true);
  expect(screen.getByRole("heading", { name: "Runs in the last 7 days" })).toBeTruthy();
  expect(screen.queryByText(/3 completed/)).toBeNull();
  expect(screen.queryByRole("button", { name: "All statuses" })).toBeNull();
  await act(async () => handoffs.resolve());
  await screen.findByRole("heading", { name: "5 runs in the last 7 days" });
  expect(screen.getByText("2 handed off · 1 completed · 1 failed · 1 stopped")).toBeTruthy();
  expect(screen.getByRole("button", { name: "All statuses" })).toBeTruthy();
});

it.each([false, true])("counts distinct people only for a complete Handed off selection (truncated = %s)", async truncated => {
  const third = { ...row("third", 3, "completed", "Need help", true), personId: "jules", actor: "Jules" };
  index([transfer, another, third, { ...failed, personId: "kai", actor: "Kai" }], { truncated });
  show();
  await screen.findByText("3 handed off · 1 failed");
  const menu = await statuses();
  await userEvent.click(menu.getByRole("menuitemradio", { name: "Handed off 3" }));
  const clear = await screen.findByRole("button", { name: "Clear filters" });
  expect(clear.parentElement?.textContent?.split(/\s*·\s*/)).toEqual(truncated
    ? ["3 runs", "Clear filters"] : ["3 runs", "2 people passed to your team", "Clear filters"]);
});

it("does not turn the entire index into handoffs when the summary ignores the filter", async () => {
  const queries = index(rows.map(run => ({ ...run, handedOff: undefined })), { echo: false });
  show();
  await screen.findByText("3 completed · 1 failed · 1 stopped");
  expect(queries("runs/summary").some(q => q.handedOff === "true")).toBe(true);
  const menu = await statuses();
  expect(menu.getByRole("menuitemradio", { name: "Completed 3" })).toBeTruthy();
  expect(menu.queryByRole("menuitemradio", { name: /Handed off/ })).toBeNull();
});

it("explains a handoff-only list once and omits both the status column and menu", async () => {
  const queries = index();
  show("handedOff=true");
  await screen.findByRole("dialog", { name: "2 runs handed off in the last 7 days" });
  expect(screen.getByText("1 person was passed to your team with the agent's handoff tool.")).toBeTruthy();
  const table = within(await screen.findByRole("table"));
  expect(table.getAllByRole("button")).toHaveLength(2);
  expect(table.queryByRole("columnheader", { name: "Status" })).toBeNull();
  expect(screen.queryByRole("button", { name: "All statuses" })).toBeNull();
  expect(queries("runs")[0]).toMatchObject({ handedOff: "true" });
});

it("names a single shared handoff tool and counts distinct people across agents", async () => {
  const agents = ["support", "billing"].map(slug => ({ slug, config: { handoffTools: ["transfer_to_team"] } }));
  index([transfer, { ...another, agent: "billing", personId: "jules", actor: "Jules" }], { agents });
  show("handedOff=true");
  const heading = await screen.findByRole("heading", { name: "2 runs handed off in the last 7 days" });
  await waitFor(() => expect(heading.nextElementSibling?.textContent).toBe("2 people were passed to your team with a call to transfer_to_team."));
  expect(heading.nextElementSibling?.querySelector("code")?.textContent).toBe("transfer_to_team");
});

it("leaves the people count out of a truncated handoff summary", async () => {
  index(rows, { truncated: true });
  show("handedOff=true");
  await screen.findByRole("dialog", { name: "2+ runs handed off in the last 7 days" });
  expect(screen.getByText("Each ended with the agent's handoff tool, which passed the person to your team.")).toBeTruthy();
});

it("explains an empty handoff list for a link from earlier today", async () => {
  index([]);
  show(`handedOff=true&since=${+new Date(2026, 11, 14)}&until=${now - 3_600_000}`);
  await screen.findByRole("dialog", { name: "No runs handed off earlier today" });
  expect(screen.getByText("A run is handed off when it ends with the agent's handoff tool, which passes the person to your team.")).toBeTruthy();
});

it.each([
  ["tool=refund", "refund", "1 run where refund failed in the last 7 days"],
  ["errorCode=TIMEOUT", "TIMEOUT", "1 run failed with TIMEOUT in the last 7 days"],
  ["model=provider/fast", "fast", "1 run used fast in the last 7 days"],
])("formats the identifier in the %s heading and keeps the back link title plain", async (filter, identifier, title) => {
  index([failed]);
  show(filter);
  const heading = await screen.findByRole("heading", { name: title });
  expect(heading.querySelector("code")?.textContent).toBe(identifier);
  expect(history.state.drawerTitle).toBe(title);
});

it("leaves a schedule unquoted and quotes a run with a person ID but no actor", async () => {
  index([{ ...transfer, actor: "" }, schedule]);
  show();
  const table = within(await screen.findByRole("table"));
  expect(table.getByRole("button", { name: `“${question}”` }).dataset.run).toBe("transfer");
  expect(table.getByRole("button", { name: "Prepare the weekly sales report." }).dataset.run).toBe("schedule");
});

it("opens a goal's sample run from its quoted title, person or unquoted schedule prompt", async () => {
  const longTitle = "🐪".repeat(120);
  index([{ ...transfer, title: longTitle }, plain, schedule]);
  const { runs } = await api.listRuns({ since, until: now });
  history.replaceState({ consoleIndex: 0 }, "", "/console/outcomes?goal=refund");
  render(<RunList runs={runs} total={runs.length} now={now} onAll={vi.fn()} />);
  const name = screen.getByRole("button", { name: `“${longTitle}…”` });
  expect(within(name).getByText(`“${longTitle}…”`, { selector: "span.truncate" })).toBeTruthy();
  const first = within(name.closest("tr")!);
  expect(first.getByText("Handed off")).toBeTruthy();
  expect(first.getByText(email + " · support")).toBeTruthy();
  expect(first.queryByRole("button", { name: email })).toBeNull();
  await userEvent.click(name);
  expect(location.search).toBe("?run=transfer");
  await userEvent.click(screen.getByRole("button", { name: email }));
  expect(location.search).toBe("?run=plain");
  await userEvent.click(screen.getByRole("button", { name: "Prepare the weekly sales report." }));
  expect(location.search).toBe("?run=schedule");
});

function person(data: typeof rows, options?: Options) {
  const queries = index(data, options);
  history.replaceState({ consoleIndex: 0 }, "", "/console/issues?person=sam");
  render(<DrawerHost />);
  return queries;
}

const stats = () => screen.getAllByRole("term").map(t => [t.textContent, t.nextElementSibling?.textContent]);

it("shows handoffs and the latest session results without reading history when every run has a title", async () => {
  const queries = person([transfer, another, { ...plain, title: "Check my order" }, failed, stopped]);
  const sessions = within(await screen.findByRole("region", { name: "Their sessions" }));
  expect(stats()).toEqual([["Sessions", "2"], ["Runs", "5"], ["Handed off", "2"], ["Failed", "1"]]);
  const handedOff = await sessions.findByText("Handed off 1 hr ago");
  expect(handedOff.querySelector('[class*="linear-gradient"]')).toBeTruthy();
  const order = within(handedOff.closest("li")!);
  expect(order.getByText("support")).toBeTruthy();
  expect(order.getByText("$0.08 in 7 days")).toBeTruthy();
  expect(order.getByText(`“${question}”`)).toBeTruthy();
  expect(order.getByText("Idle").classList.contains("text-muted-foreground")).toBe(true);
  const failure = await sessions.findByText("Failed 4 hr ago");
  expect(failure.querySelector(".bg-destructive")).toBeTruthy();
  const balance = within(failure.closest("li")!);
  expect(balance.getByText("$0.02 in 7 days")).toBeTruthy();
  expect(balance.getByText("“What is my balance?”")).toBeTruthy();
  const table = within(screen.getByRole("table"));
  const button = table.getByRole("button", { name: `“${question}”` });
  expect(button.nextElementSibling?.textContent).toBe("refund failed before the handoff");
  expect(table.queryByText(email, { exact: false })).toBeNull();
  expect(queries("runs")[0]).toMatchObject({ personId: "sam" });
  expect(queries("sessions/order/history")).toEqual([]);
  expect(queries("sessions/balance/history")).toEqual([]);
});

it("reads one history per session with null titles and uses the latest run's first message in the session row", async () => {
  const queries = person([{ ...transfer, title: null }, another, plain, failed], {
    messages: { order: [
      { runId: plain.id, text: "  Where\n  is my\torder?  " },
      { runId: another.id, text: "Ignored because this run has a title" },
      { runId: transfer.id, text: question },
      { runId: transfer.id, text: "Any news?" },
    ] },
  });
  const sessions = within(await screen.findByRole("region", { name: "Their sessions" }));
  await sessions.findByText(`“${question}”`);
  const table = within(screen.getByRole("table"));
  expect(table.getAllByRole("button").map(b => b.textContent)).toEqual([
    `“${question}”`, "“Talk to a person”", "“Where is my order?”", "“What is my balance?”",
  ]);
  expect(queries("sessions/order/history")).toHaveLength(1);
  expect(queries("sessions/balance/history")).toEqual([]);
});

it("falls back to tool failures for an unknown completion and mutes an untitled run when history is empty", async () => {
  const queries = person([transfer, { ...another, handedOff: undefined, title: undefined, sessionId: "old" }], { aliases: [] });
  const table = within(await screen.findByRole("table"));
  expect(screen.getByRole("heading", { name: "sam" }).nextElementSibling?.textContent).not.toContain("sam");
  expect(stats()).toEqual([["Sessions", "2"], ["Runs", "2"], ["Failed", "0"], ["Failed along the way", "1"]]);
  await waitFor(() => expect(queries("sessions/old/history")).toHaveLength(1));
  const untitled = table.getByRole("button", { name: "Untitled run" });
  expect(untitled.classList.contains("text-muted-foreground")).toBe(true);
  expect(untitled.className).not.toContain("underline");
  expect(queries("sessions/order/history")).toEqual([]);
});

// The stand-in exposes the recorded counts and row flags, but the SQL adapter doesn't supply them yet.
function recorded(handedOff: number) {
  index();
  const runs: RecordedRun[] = [transfer, another, plain, failed].map((run, i) => ({
    id: run.id, sessionId: run.sessionId, personId: run.personId, agent: run.agent, actor: run.actor,
    startedAt: run.startedAt, endedAt: run.endedAt, costUsd: run.costUsd, durationMs: run.durationMs,
    status: run === failed ? "failed" : "completed", handedOff: i < handedOff, failedTools: run.failedTools,
    model: "test", configHash: "abc", errorCode: null, errorCategory: null, errorSummary: null,
  }));
  return vi.spyOn(api, "findRuns").mockImplementation(async q => {
    const matching = runs.filter(r => !q.status || q.status.includes(r.status));
    return {
      runs: matching.slice(0, q.limit), total: matching.length, handedOff,
      byStatus: { completed: 3, failed: 1, cancelled: 0 }, byAgent: { support: matching.length }, truncated: false,
      coverage: {
        source: "iceberg", dataStartAt: null, freshnessLagMs: 0, queueDepth: 0, deliveryFailures: 0, deliveryDrops: 0,
        sampled: false, truncated: false, pipelineConfigured: null,
        costs: { pendingCount: 0, unresolvedCount: 0, estimatedCount: 0, unpricedCount: 0, estimatedNote: "", openrouterPricingUrl: "" },
      },
    };
  });
}

it.each([
  [1, "2 completed · 1 handed off · 1 failed", "Completed or handed off"],
  [3, "3 handed off · 1 failed", "Handed off"],
] as const)("separates %i recorded handoffs but filters all completions together", async (count, breakdown, label) => {
  const find = recorded(count);
  show("calledTool=refund");
  await screen.findByText(breakdown);
  const menu = await statuses();
  expect(menu.getAllByRole("menuitemradio")).toHaveLength(3);
  await userEvent.click(menu.getByRole("menuitemradio", { name: label + " 3" }));
  await screen.findByRole("button", { name: "Clear filters" });
  const [query] = find.mock.calls.at(-1)!;
  expect(query).toMatchObject({ calledTool: "refund", status: ["completed"] });
  expect(query).not.toHaveProperty("handedOff");
  expect(within(await screen.findByRole("table")).getAllByRole("button")).toHaveLength(3);
});

it("keeps an all-handoff recorded choice before Failed and shows its handoff marker", async () => {
  recorded(3);
  show("calledTool=refund");
  await screen.findByText("3 handed off · 1 failed");
  const menu = await statuses();
  const handoffs = menu.getByRole("menuitemradio", { name: "Handed off 3" });
  const failures = menu.getByRole("menuitemradio", { name: "Failed 1" });
  const choices = menu.getAllByRole("menuitemradio");
  expect(choices.indexOf(handoffs)).toBeLessThan(choices.indexOf(failures));
  expect(handoffs.querySelector('[class*="linear-gradient"]')).toBeTruthy();
});

it("leaves the issue name to the back link when it already names the issue", async () => {
  recorded(1);
  show("issue=" + issue, issueTitle);
  const heading = await screen.findByRole("heading", { name: "4 runs in the last 7 days" });
  expect(screen.getByRole("button", { name: issueTitle })).toBeTruthy();
  expect(heading.previousElementSibling).toBeNull();
});

it("labels the recorded handoff and its failed tool consistently with the breakdown", async () => {
  recorded(1);
  show("calledTool=refund");
  await screen.findByText("2 completed · 1 handed off · 1 failed");
  const table = within(await screen.findByRole("table"));
  const first = table.getAllByRole("button", { name: email })[0];
  expect(first.dataset.run).toBe("transfer");
  const row = within(first.closest("tr")!);
  expect(row.getByRole("cell", { name: "Handed off" })).toBeTruthy();
  const tool = row.getByText("refund", { selector: "code" });
  expect(tool.closest('[data-slot="table-meta"]')?.textContent).toBe("refund failed before the handoff·support");
});
