import "./use-v2-client";
import { createRequire } from "node:module";
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterAll, afterEach, beforeEach, expect, it, onTestFinished, vi } from "vitest";
import { CreditRow } from "@/components/billing-banner";
import { Money } from "@/components/money";
import { TableHead } from "@/components/ui/table";
import { consumePreview } from "@/lib/preview";
import { App } from "@/main";
import { waitForDrawerFocus } from "./drawer-fixtures";

vi.mock("react-dom/client", () => ({ createRoot: () => ({ render: vi.fn() }) }));

const me = {
  accountId: "maya", tenantId: "shop", tenant: "shop", name: "Maya", email: "maya@example.com",
  team: { id: "shop", name: "North Store", role: "admin" }, tier: "pro", busyAgents: { active: 2, limit: 25 },
};
const previewKey = "camelrun.preview:maya";
const billing = {
  balanceUsd: 42, monthlyCapUsd: 100, monthSpendUsd: 12, busyAgents: { busy: 2, limit: 25 }, usage: [], recent: [],
};
const dec = (day: number, hour = 0) => +new Date(2026, 11, day, hour);
const now = dec(17, 12);
const loaded = { timeout: 5000 };

beforeEach(() => {
  vi.setSystemTime(now);
  localStorage.setItem("camelrun:setup:shop", "skipped");
});

afterEach(() => {
  cleanup();
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  localStorage.clear();
  sessionStorage.clear();
  history.replaceState(null, "", "/console/");
  consumePreview(me);
});
afterAll(waitForDrawerFocus);

it.each([false, true])("keeps both table head faces and marks the document for preview=%s", preview => {
  localStorage.setItem(previewKey, preview ? "new-console" : "off");
  document.documentElement.toggleAttribute("data-preview", !preview);
  consumePreview(me);
  expect(document.documentElement.hasAttribute("data-preview")).toBe(preview);
  render(<table><thead><tr><TableHead>Failed runs</TableHead></tr></thead></table>);
  const head = screen.getByRole("columnheader", { name: "Failed runs" });
  expect(head.style.fontFamily).toMatch(/^"?Silkscreen"?, monospace$/);
  expect([...head.classList]).toEqual(expect.arrayContaining([
    "uppercase", "preview:!font-sans", "preview:text-xs/4", "preview:font-medium",
    "preview:normal-case", "preview:tracking-normal",
  ]));
});

it.each(["on", "off"])("updates the document when saving preview=%s fails", async value => {
  const saved = value === "on" ? "off" : "new-console";
  localStorage.setItem(previewKey, saved);
  consumePreview(me);
  expect(document.documentElement.hasAttribute("data-preview")).toBe(value === "off");
  vi.spyOn(Storage.prototype, "setItem").mockImplementation(() => { throw new Error("Storage blocked"); });
  history.replaceState(null, "", "/console/usage?preview=" + value);
  const ready = vi.fn();
  consumePreview(me, ready);
  await waitFor(() => expect(ready).toHaveBeenCalledOnce());
  expect(document.documentElement.hasAttribute("data-preview")).toBe(value === "on");
  expect(localStorage.getItem(previewKey)).toBe(saved);
});

it("uses the same tabular money face for inline amounts and the sidebar credit", () => {
  render(<><Money usd={3.5} /><CreditRow billing={billing} /></>);
  const credit = screen.getByRole("link", { name: "Credit $42.00" });
  for (const amount of [screen.getByText("$3.50"), within(credit).getByText("$42.00")]) {
    expect([...amount.classList]).toEqual(expect.arrayContaining(["font-mono", "preview:font-sans", "tabular-nums"]));
  }
});

function start(path: string, preview = true, query?: (sql: string) => object[]) {
  const responses: Record<string, unknown> = {
    me, billing, "me/v1-migration": { notice: null },
    agents: { agents: [], failures24h: { agents: 0, runs: 0 } },
    definitions: { definitions: [{ slug: "shop-agent", config: {} }] },
    models: [], runs: { scope: { filters: {} }, runs: [], count: 0 },
  };
  vi.stubGlobal("fetch", vi.fn(async (url: string, init?: RequestInit) => {
    const route = new URL(url, location.origin).pathname.replace("/console/v2/", "");
    if (route in responses) return Response.json(responses[route]);
    if (route === "analytics/sql") {
      const { sql } = JSON.parse(String(init?.body));
      return Response.json({
        rows: query?.(sql) ?? [], scope: { tables: ["runs", "calls", "errors"] },
        coverage: { source: "iceberg", truncated: false }, truncated: false, cut: false,
      });
    }
    throw new Error("Unexpected request " + url);
  }));
  localStorage.setItem(previewKey, preview ? "new-console" : "off");
  history.replaceState({ consoleIndex: 0 }, "", "/console/" + path);
  render(<App />);
}

it.each(["account", "billing"])("places Search above Back to console and opens Quick find on Settings › %s", async page => {
  const user = userEvent.setup();
  start("settings/" + page);
  const sidebar = within(await screen.findByRole("complementary", undefined, loaded));
  const search = await sidebar.findByRole("button", { name: /^Search/ }, loaded);
  const back = sidebar.getByRole("link", { name: "Back to console" });
  expect(search.compareDocumentPosition(back) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  await user.keyboard("{Meta>}k{/Meta}");
  const dialog = within(await screen.findByRole("dialog", { name: "Quick find" }));
  expect(dialog.getByRole("combobox")).toBeTruthy();
});

it.each(["Account", "Billing"])("leaves Search out of %s settings outside the preview", async title => {
  start("settings/" + title.toLowerCase(), false);
  await screen.findByRole("heading", { name: title, level: 1 }, loaded);
  const sidebar = within(screen.getByRole("complementary"));
  expect(sidebar.getByRole("link", { name: "Back to console" })).toBeTruthy();
  expect(sidebar.queryByRole("button", { name: /^Search/ })).toBeNull();
});

it.each([true, false])("identifies the signed-in person and team in Profile for preview=%s", async preview => {
  start("settings/account", preview);
  const profile = within(await screen.findByRole("region", { name: "Profile" }, loaded));
  const labels = profile.getAllByRole("term").map(term => term.textContent);
  expect(labels.slice(0, 2)).toEqual(preview ? ["Email", "Team"] : ["Name", "Email"]);
  expect(labels).not.toContain(preview ? "Name" : "Team");
  expect(profile.getByText("Email").nextElementSibling?.textContent).toContain(me.email);
  expect(profile.getByText(preview ? "Team" : "Name").nextElementSibling?.textContent).toBe(preview ? me.team.name : me.name);
});

const issueKey = "tool:timeout:create_refund";
const issueTitle = "3 people hit create_refund timeouts";
const model = "provider/family/fast-chat";

// Let the Issues list, Usage and Spend each run their own queries on the same events.
function startHome(path: string) {
  vi.spyOn(Element.prototype, "clientWidth", "get").mockReturnValue(640);
  vi.spyOn(Element.prototype, "clientHeight", "get").mockReturnValue(176);
  const { DatabaseSync } = createRequire(import.meta.url)("node:sqlite");
  const db = new DatabaseSync(":memory:");
  onTestFinished(() => db.close());
  db.exec(`
    CREATE TABLE runs (run_id, agent_id, definition_slug, user_id, ts, status, cost_usd, duration_ms, config_hash, model,
      actor, error_code, error_summary);
    CREATE TABLE calls (run_id, agent_id, definition_slug, ts, call_kind, model, tool_name, ok, cost_usd, cost_status,
      duration_ms, error_category, started_at);
    CREATE TABLE errors (run_id, agent_id, definition_slug, user_id, ts, run_status, layer, tool_name, category,
      issue_key, error_summary, actor, model);
    CREATE TABLE admission_events (run_id, user_id, ts, status);
  `);
  const run = db.prepare("INSERT INTO runs VALUES (?, 'session', 'shop-agent', ?, ?, ?, 2, 3500, '', ?, '', NULL, NULL)");
  const call = db.prepare("INSERT INTO calls VALUES (?, 'session', 'shop-agent', ?, ?, ?, ?, ?, 0.5, 'billed', 750, ?, ?)");
  const error = db.prepare("INSERT INTO errors VALUES (?, 'session', 'shop-agent', ?, ?, ?, 'tool', ?, ?, ?, ?, '', '')");
  const at = new Date(dec(16, 11)).toISOString();
  function record(id: string, person: string, tool: string, category: string, status: string, callAt = at) {
    run.run(id, person, at, status, model);
    call.run(id, at, "model", model, "", 1, "", at);
    call.run(id, callAt, "tool", "", tool, category ? 0 : 1, category, callAt);
    if (category) error.run(id, person, callAt, status, tool, category, "tool:" + category + ":" + tool, tool + " failed after 30s");
  }
  // Access errors affect more people and runs. Timeouts fail more runs.
  for (const id of ["a", "b", "c", "d", "e"]) record(id, id, "create_refund", "auth", id === "a" ? "failed" : "completed");
  record("f", "Jo", "create_refund", "timeout", "failed");
  record("g", "Jo", "create_refund", "timeout", "failed");
  record("h", "Sam", "create_refund", "timeout", "failed");
  // The Issues title counts this third person even though their run recovered.
  record("i", "Ana", "create_refund", "timeout", "completed");
  // The tenth run called the tool successfully and belongs in the runs drawer too.
  record("j", "Max", "create_refund", "", "completed");
  record("k", "Lee", "lookup", "not_found", "failed");
  // These runs ended in range, but their last errors predate the Issues window.
  for (const id of ["l", "m"]) record(id, id, "send_email", "rate_limit", "failed", new Date(dec(10, 23)).toISOString());
  start(path, true, sql => db.prepare(sql).all());
}

const drawer = (key: string) => new URLSearchParams(location.search).get(key);
const runFilters = () => Object.fromEntries(new URLSearchParams(drawer("runs") ?? ""));
const windowFilters = { since: String(dec(11)), until: String(now) };

it("uses the issue title and detail on failed spend, falls back to the recorded cause and opens the issue by key", async () => {
  startHome("spend");
  const section = within(await screen.findByRole("region", { name: "Spend on failed runs" }, loaded));
  const cause = await section.findByRole("button", { name: issueTitle }, loaded);
  const row = cause.closest("tr")!;
  expect(row.querySelector('[data-slot="table-meta"]')?.textContent).toBe("Tool error · create_refund failed after 30s");
  expect(section.getByRole("button", { name: "send_email rate limit" })).toBeTruthy();
  fireEvent.click(row);
  expect(drawer("issue")).toBe(issueKey);
  expect(await screen.findByRole("dialog", { name: issueTitle }, loaded)).toBeTruthy();
});

it("links the tool's most failed issue by title, ignoring one-offs and opening only the issue on link click", async () => {
  startHome("usage?view=tools");
  const tools = within(await screen.findByRole("region", { name: "By tool" }, loaded));
  const row = (await tools.findByRole("button", { name: "create_refund" }, loaded)).closest("tr")!;
  const issue = await within(row).findByRole("button", { name: "Issue: " + issueTitle });
  const oneOff = tools.getByRole("button", { name: "lookup" }).closest("tr")!;
  expect(within(oneOff).queryByRole("button", { name: /^Issue:/ })).toBeNull();
  fireEvent.click(issue);
  expect(drawer("issue")).toBe(issueKey);
  expect(drawer("runs")).toBeNull();
});

it.each([
  { query: "", filters: windowFilters },
  { query: "&agent=shop-agent&day=2026-12-16", filters: { agent: "shop-agent", since: String(dec(16)), until: String(dec(17)) } },
])("opens all calls from a Usage tool row with the selected range $query", async ({ query, filters }) => {
  startHome("usage?view=tools" + query);
  const tools = within(await screen.findByRole("region", { name: "By tool" }, loaded));
  const tool = await tools.findByRole("button", { name: "create_refund" }, loaded);
  fireEvent.click(tool.closest("tr")!);
  expect(runFilters()).toEqual({ ...filters, calledTool: "create_refund" });
  expect(await screen.findByRole("dialog", { name: /^10 runs called create_refund/ }, loaded)).toBeTruthy();
});

it.each([
  { by: "model", label: "fast-chat", filter: { model } },
  { by: "tool", label: "create_refund", filter: { calledTool: "create_refund" } },
])("opens the full $by filter from a Where it went row", async ({ by, label, filter }) => {
  startHome("spend?by=" + by + "&agent=shop-agent");
  const breakdown = within(await screen.findByRole("region", { name: "Where it went" }, loaded));
  const target = await breakdown.findByRole("button", { name: label }, loaded);
  fireEvent.click(target.closest("tr")!);
  expect(runFilters()).toEqual({ ...windowFilters, agent: "shop-agent", ended: "true", ...filter });
});
