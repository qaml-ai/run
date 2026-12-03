import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { cleanup, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import type { AdminAccountDetail, AdminAcquisition, AdminCustomerHealth, AdminCustomerHealthReport, AdminGrowth, AdminHealth, AdminMcp, AdminRevenue, AdminUsage } from "../../shared/ops-types";
import { TooltipProvider } from "../web/components/ui/tooltip";
import { resetOps } from "../web/lib/ops";
import { OpsPage } from "../web/pages/ops/ops-page";
import { AccountDialog } from "../web/pages/ops/account-dialog";
import { SignupInvites } from "../web/pages/ops/signup-invites";

const NOW = "2026-10-16T15:00:00Z";
const range = (days: number) => ({ days, start_date: "2026-10-10", end_date: "2026-10-16", previous_start_date: "2026-10-03", incomplete_date: "2026-10-16", time_zone: "UTC" as const });
const DATES = ["2026-10-14", "2026-10-15", "2026-10-16"];
const USD = 1_000_000;

const growth = (days: number): AdminGrowth => ({
  schema_version: 1, range: range(days), generated_at: NOW, accounts: 159,
  tiles: { signups: { current: 59, previous: 50 }, activated: { current: 33, previous: 30 }, weekly_active: { current: 31, previous: 28 }, weekly_returning: { current: 25, previous: 20 } },
  daily: DATES.map((date, index) => ({ date, signups: index + 2, github: index + 1, google: 1, email: 0, active_new: 1, active_returning: 4, accounts: 150 + index })),
  sign_in: { github: 6, google: 3, email: 0 },
  funnel: { signed_up: 59, made_agent: 40, ran_model: 33, came_back: 22 }, previous_funnel: { signed_up: 50, made_agent: 30, ran_model: 30, came_back: 20 },
  median_days_to_first_run: 1, cohorts: [{ week: "2026-10-05", size: 10, active: [6, 3] }, { week: "2026-10-12", size: 4, active: [2] }],
});
const acquisition = (days: number): AdminAcquisition => ({
  schema_version: 1, range: range(days), generated_at: NOW, sources: [{ source: "Not captured", kind: "not_captured", signups: 9, made_agent: 4, activated: 3, active_two_days: 2, paying: 1, median_days_to_first_run: 0 }],
  total: { source: "All", kind: "direct", signups: 9, made_agent: 4, activated: 3, active_two_days: 2, paying: 1, median_days_to_first_run: 0 },
  daily: DATES.map((date, index) => ({ date, counts: [index + 2] })),
  recorded_since: null,
});
const usage = (days: number): AdminUsage => ({
  schema_version: 1, range: range(days), generated_at: NOW,
  tiles: {
    active_accounts: { current: 12, previous: 9 }, all_active_accounts: { current: 15, previous: 11 }, responses: { current: 900, previous: 700 }, self_serve_responses: { current: 300, previous: 200 },
    agents_ran: { current: 20, previous: 0 }, self_serve_agents_ran: { current: 8, previous: 0 }, end_users: { current: 40, previous: 0 }, self_serve_end_users: { current: 5, previous: 0 }, live_agents: 30, self_serve_live_agents: 14,
  },
  daily: DATES.map(date => ({ date, self_serve: 100, operator: 200, other: 0 })),
  attempts_since: "2026-10-13T09:00:00Z",
  models: [{ model: "anthropic/claude-sonnet-4-5", responses: 300, accounts: 5, cost: 3, self_serve_responses: 300, self_serve_accounts: 5 }],
  configured_models: [{ model: "anthropic/claude-sonnet-4-5", agents: 14, accounts: 9, self_serve_agents: 14, self_serve_accounts: 9 }],
  features: [{ key: "web_search", label: "Web search", agents: 7, self_serve_agents: 7 }],
  integrations: [{ key: "slack", label: "Slack", accounts: 2, self_serve_accounts: 2 }],
  mcp_clients: [{ client: "Claude", accounts: 1 }],
  accounts: [
    { tenant: "camelbot", name: "camelbot", kind: "operator", sign_in: null, signed_up_at: null, staff: false, deleted: false, agents: 5, responses: 600, cost: 6, platform_cost: 6, active_days: 3, last_active: "2026-10-16", models: ["openrouter/openai/gpt-5"], balance: null, purchased: 0 },
    { tenant: "ann", name: "ann", kind: "self_serve", sign_in: "github", signed_up_at: "2026-10-01T10:00:00Z", staff: false, deleted: false, agents: 1, responses: 300, cost: 3, platform_cost: 3, active_days: 3, last_active: "2026-10-15", models: ["anthropic/claude-sonnet-4-5"], balance: 4.4 * USD, purchased: 0 },
  ],
  agents: [],
});
const ann: AdminAccountDetail = {
  schema_version: 1, range: range(30), generated_at: NOW,
  account: { tenant: "ann", name: "ann", kind: "self_serve", sign_in: "github", signed_up_at: "2026-10-01T10:00:00Z", staff: false, deleted: false, billing: "prepaid", balance: 4.4 * USD, purchased: 0, granted: 5 * USD },
  usage: { responses: 300, cost: 3, platform_cost: 3, active_days: 3, models: [{ model: "anthropic/claude-sonnet-4-5", responses: 300, cost: 3 }] },
  daily: DATES.map(date => ({ date, responses: 100 })),
  agents: [{
    agent: "ann-bot", name: "Research helper", type: "general", model: "anthropic/claude-sonnet-4-5", definition: null, builtins: ["web_search"], mcp_servers: ["mcp.example.test"],
    openapi: 0, app_tools: 0, code_mode: true, schedules: 1, channel: null, responses: 300, end_users: 1, last_at: "2026-10-16T10:00:00Z",
    system_prompt: `You are Ann's research helper. ${"Read carefully. ".repeat(200)}`.slice(0, 1500), system_prompt_length: 3231,
  }],
  live_agents: 1, channels: [], counts: { api_keys: 1, definitions: 0, repos: 2, volumes: 2, schedules: 1 }, provider_keys: [], mcp_clients: ["Claude"],
};
const revenue = (days: number): AdminRevenue => ({
  schema_version: 1, range: range(days), generated_at: NOW,
  tiles: { revenue: { current: 0, previous: 0 }, refunds: { current: 0, previous: 0 }, buyers: { current: 0, previous: 0 }, first_purchases: { current: 0, previous: 0 }, paying_accounts: 0, auto_topup: 0, outstanding_purchased: 0, outstanding_free: 4.4 * USD },
  daily: DATES.map(date => ({ date, purchases: 0, amount: 0, refunds: 0 })),
  monthly: [{ month: "2026-10", amount: 0, refunds: 0, buyers: 0 }],
  spend: { paying_charged: 5681 * USD, paying_provider_cost: 5681, free_charged: 0.6 * USD, free_provider_cost: 0.5 },
  free_credit: {
    accounts: 1, given: 5 * USD, used: 0.6 * USD, buckets: { untouched: 0, tried: 1, using: 0, nearly_out: 0, used_up: 0 }, used_any: 1, bought: 0, without: 0,
    decisions: { eligible: 1, ineligible: 0, disabled: 0, legacy: 0, card_unlocked: 0 }, provider_cost: 0.5, rows: [],
  },
});
const health = (days: number): AdminHealth => ({
  schema_version: 1, range: range(days), generated_at: NOW,
  spend: {
    window: { current: 6181.85, previous: 0 }, month_to_date: 6181.85, month_projection: 13410.26, last_month: 0,
    daily: DATES.map(date => ({ date, models: 100, compaction: 0, voice: 25, images: 0, web: 0, tool_search: 0, compute: 0 })),
    by_payer: { paying: 0, free: 0.5, operator: 6181.35, unbilled: 0, staff: 0 },
    by_provider: [{ provider: "azure", cost: 5869.72, responses: 21191 }, { provider: "openai", cost: 209.5, responses: 10321 }],
    top_accounts: [{ tenant: "camelbot", name: "camel-bots", kind: "operator", sign_in: null, signed_up_at: null, payer: "operator", cost: 5840.78, responses: 30408 }],
    own_key_responses: 0, platform_responses: 31777,
  },
  checks: [{ key: "camelfsd", label: "camelfsd storage", status: "ok", value: "11 ms", detail: "fs-v2.camelai.dev responded HTTP 200." }],
  nodes: [],
});

const bob: AdminCustomerHealth = {
  account: { tenant: "tnt_bob", name: "bob", kind: "self_serve", sign_in: "github", signed_up_at: "2026-10-14T10:00:00Z", staff: false },
  window_days: 7, first_run_at: "2026-10-14T11:00:00Z", last_run_at: "2026-10-14T12:00:00Z",
  runs: { total: 3, completed: 1, failed: 2, cancelled: 0, open: 0, completion_rate: 0.3333, failure_rate: 0.6667, cancelled_rate: 0 },
  failed_by_code: [{ code: "missing_provider_key", runs: 2 }],
  tools: [{ name: "bash", calls: 4, failed: 3 }, { name: "web_search", calls: 1, failed: 0 }], tool_calls: 5, tool_failures: 3,
  ended_after_tool_failure: { runs: 1, failed: 1 }, consecutive_failures: 2,
  first_runs: [{ status: "failed", error_code: "missing_provider_key", at: "2026-10-14T11:00:00Z" }, { status: "failed", error_code: "missing_provider_key", at: "2026-10-14T11:30:00Z" }, { status: "completed", error_code: null, at: "2026-10-14T12:00:00Z" }],
  active_days: 1, activity: null, spend: 120_000, sandbox_boot: { boots: 2, reused: 0, p50_ms: 1800, p95_ms: 3200 },
  models: [{ model: "azure/gpt-6-luna", runs: 3, failed: 2, spend: 120_000 }],
  first_api_run: { at: "2026-10-14T11:00:00Z", credential: "api_key" },
  agents: { listed: 2, with_runs: 1, read: 1, ever_succeeded: 1, truncated: false },
  attention: { score: 20, reasons: ["first_runs_failed", "consecutive_failures", "failed_runs"] },
};
const customers = (mode: "account" | "new_customers"): AdminCustomerHealthReport => ({
  schema_version: 1, generated_at: NOW, mode, window_days: 7, sandbox_boot: { available: true }, accounts: [bob],
  ...(mode === "new_customers" ? { excluded: { staff: 1, operator: 2, unreadable: 0, over_limit: 0 } } : {}),
});

let requests: string[] = [];
let sourceReport: AdminAcquisition | undefined;
beforeEach(() => {
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(new Date(NOW));
  requests = [];
  sourceReport = undefined;
  vi.stubGlobal("fetch", vi.fn(async (url: string) => {
    requests.push(url);
    const { pathname, searchParams } = new URL(url, "http://ops.test");
    const days = Number(searchParams.get("days") ?? 30);
    if (pathname === "/api/me") return Response.json({ viewer: "ops@example.test" });
    if (pathname === "/api/growth") return Response.json(growth(days));
    if (pathname === "/api/acquisition") return Response.json(sourceReport ?? acquisition(days));
    if (pathname === "/api/mcp") return Response.json({
      schema_version: 1, range: range(days), generated_at: NOW,
      daily: [{ date: "2026-10-16", kind: "chatgpt", signups: 3, token_active_accounts: 2 }],
      weekly: [{ week: "2026-10-12", kind: "chatgpt", token_active_accounts: 2 }],
      funnel: [{ kind: "chatgpt", label: "ChatGPT plugin", authorized: 3, made_agent: 2, ran_turn: 1, came_back: 0 }],
      limitations: ["Latest token issuance or refresh only; not MCP request activity."],
    } satisfies AdminMcp);
    if (pathname === "/api/usage") return Response.json(usage(days));
    if (pathname === "/api/revenue") return Response.json(revenue(days));
    if (pathname === "/api/health") return Response.json(health(days));
    if (pathname === "/api/account" && searchParams.get("tenant") === "ann") return Response.json(ann);
    if (pathname === "/api/customer-health") return Response.json(customers(searchParams.get("tenantId") ? "account" : "new_customers"));
    return Response.json({ error: "Not found" }, { status: 404 });
  }));
});
afterEach(() => {
  cleanup();
  resetOps();
  vi.unstubAllGlobals();
  vi.useRealTimers();
  history.replaceState(null, "", "/");
});

const page = (search = "") => {
  history.replaceState(null, "", `/ops/${search}`);
  return render(<TooltipProvider><OpsPage /></TooltipProvider>);
};

test("the tab and the range are read from the address and kept in it", async () => {
  const user = userEvent.setup();
  page("?tab=revenue&days=7");
  expect(screen.getByRole("tab", { name: "Revenue" }).getAttribute("aria-selected")).toBe("true");
  expect(screen.getByRole("button", { name: "7 days" }).getAttribute("aria-pressed")).toBe("true");
  await screen.findByText(/No purchases in the last 7 days yet/);
  expect(requests).toContain("/api/revenue?days=7");

  await user.click(screen.getByRole("tab", { name: "Growth" }));
  await user.click(screen.getByRole("button", { name: "90 days" }));
  await waitFor(() => expect(new URLSearchParams(location.search).get("days")).toBe("90"));
  expect(new URLSearchParams(location.search).get("tab")).toBe("growth");
  expect(location.pathname).toBe("/ops/");
  await waitFor(() => expect(requests).toContain("/api/growth?days=90"));
  expect(document.title).toBe("camelRun ops");
});

test("growth shows its headline figures, the takeaway, and why sources are missing", async () => {
  page();
  await screen.findByText(/159 self-serve accounts\. 59 signed up in the last 30 days; 31 did work this week\./);
  expect(screen.getByText("Signed in as")).toBeTruthy();
  const signups = screen.getByText("Sign-ups", { selector: "dt" }).closest("div")!;
  expect(within(signups).getByText("59")).toBeTruthy();
  expect(within(signups).getByText("+18%")).toBeTruthy();
  expect(within(screen.getByText("Activated", { selector: "dt" }).closest("div")!).getByText("56% of them ran a model")).toBeTruthy();
  // No account has a source yet: the card says how many have one and why the rest are Not captured, never a zero.
  expect(await screen.findByText("0 of 9 sign-ups in 30 days have a source · kept for accounts made from now on")).toBeTruthy();
  expect((await screen.findAllByText(/Not captured means the account was made before sources were kept/)).length).toBeGreaterThan(0);
  expect(new URLSearchParams(location.search).get("tab")).toBe("growth");
  expect(new URLSearchParams(location.search).get("days")).toBe("30");
});

test("a chart's numbers can be read as a table", async () => {
  const user = userEvent.setup();
  page();
  const card = (await screen.findByRole("heading", { name: "Sign-ups, by where they came from" })).closest("div.bg-card") as HTMLElement;
  await user.click(within(card).getAllByRole("button", { name: "Table view" })[0]);
  const table = within(card).getByRole("table");
  const rows = within(table).getAllByRole("row");
  expect(rows[0].textContent).toBe("Day (UTC)Sign-upsNot captured");
  // Newest first, today marked as still going.
  expect(rows[1].textContent).toBe("Oct 16 · today, so far44");
  expect(rows[3].textContent).toBe("Oct 1422");
});

test("an account opens from Top accounts and shows its agents' setup and the start of their prompts", async () => {
  const user = userEvent.setup();
  page("?tab=usage");
  // Usage includes camelBot & operator accounts by default; toggling the switch off filters to self-serve only.
  const top = (await screen.findByRole("heading", { name: /^Top accounts/ })).closest("div.bg-card") as HTMLElement;
  await within(top).findByText("ann");
  expect(within(top).getByText("camelbot")).toBeTruthy();
  const activeTile = screen.getByText("Active accounts", { selector: "dt" }).closest("div")!;
  expect(within(activeTile).getByText("15")).toBeTruthy();
  // Per-agent figures began within the range: no change against a period that was not recorded.
  const ran = screen.getByText("Agents that ran", { selector: "dt" }).closest("div")!;
  expect(within(ran).getByText(/Nothing to compare with yet/)).toBeTruthy();
  expect(within(ran).getByText(/Counted from Oct 13, 2026/)).toBeTruthy();

  await user.click(within(top).getByText("ann"));
  const dialog = await screen.findByRole("dialog");
  await within(dialog).findByText("Research helper");
  expect(requests).toContain("/api/account?tenant=ann&days=30");
  expect(within(dialog).getByText(/Signed up Oct 1, 2026 with GitHub/)).toBeTruthy();
  await user.click(within(dialog).getByText("Research helper"));
  expect(within(dialog).getByText(/the first 1,500 of 3,231 characters/)).toBeTruthy();
  expect(within(dialog).getByText(/^You are Ann's research helper\./).tagName).toBe("PRE");
  expect(within(dialog).getByText(/MCP: mcp\.example\.test/)).toBeTruthy();

  await user.click(within(dialog).getByRole("button", { name: "Close" }));
  await user.click(screen.getByRole("switch"));
  expect(within(top).queryByText("camelbot")).toBeNull();
  expect(within(activeTile).getByText("12")).toBeTruthy();
});

test("revenue and health tabs format micros vs USD accurately and show serverless Durable Objects note", async () => {
  const user = userEvent.setup();
  page("?tab=revenue&days=7");
  const margins = (await screen.findByRole("heading", { name: "Paying and free-credit accounts" })).closest("div.bg-card") as HTMLElement;
  expect(within(margins).getAllByText("$5,681").length).toBeGreaterThanOrEqual(2);
  expect(within(margins).getByText("$0.60")).toBeTruthy();
  expect(within(margins).getByText("$0.50")).toBeTruthy();

  await user.click(screen.getByRole("tab", { name: "Health" }));
  expect(await screen.findByText("camelfsd storage")).toBeTruthy();
  expect(screen.getAllByText("$6,182").length).toBeGreaterThanOrEqual(2);
  expect(screen.getByText(/Agents run serverlessly on Cloudflare Durable Objects/)).toBeTruthy();
});

test("MCP plugins shows attribution and token activity with the shared range and refresh", async () => {
  const user = userEvent.setup();
  page("?tab=mcp&days=7");
  expect(await screen.findByText("ChatGPT plugin")).toBeTruthy();
  expect(screen.getByText("Latest token issuance or refresh only; not MCP request activity.")).toBeTruthy();
  expect(requests).toContain("/api/mcp?days=7");
  await user.click(screen.getByRole("button", { name: "30 days" }));
  await waitFor(() => expect(requests).toContain("/api/mcp?days=30"));
  const before = requests.filter(path => path === "/api/mcp?days=30").length;
  await waitFor(() => expect((screen.getByRole("button", { name: "Refresh" }) as HTMLButtonElement).disabled).toBe(false));
  await user.click(screen.getByRole("button", { name: "Refresh" }));
  await waitFor(() => expect(requests.filter(path => path === "/api/mcp?days=30").length).toBe(before + 1));
});


test("sources show conversion rates and daily stacks retain every source in table view", async () => {
  const user = userEvent.setup();
  sourceReport = acquisition(30);
  sourceReport.recorded_since = "2026-10-01T10:00:00Z";
  sourceReport.sources = ([["newsletter", "ref"], ["blog", "ref"], ["docs.example.test", "referrer"], ["blog/ai-agent-memory", "ref"], ["blog/deploy-ai-agents", "ref"], ["home", "ref"], ["ChatGPT plugin", "plugin"], ["Not captured", "not_captured"]] as const).map(([source, kind], index) => ({
    source, kind, signups: index + 1, made_agent: 1, activated: 1, active_two_days: 0, paying: 0, median_days_to_first_run: 0,
  }));
  sourceReport.total.signups = 36;
  sourceReport.daily = [{ date: "2026-10-16", counts: [1, 2, 3, 4, 5, 6, 7, 8] }];
  page();
  const table = await screen.findByRole("table", { name: "Sign-ups of the last 30 days by source" });
  expect(within(table).getByText("Active 2+ days")).toBeTruthy();
  expect(within(table).getAllByRole("row")).toHaveLength(10);
  const blog = within(table).getByText("ref=blog").closest("tr")!;
  expect(within(table).getByText("docs.example.test")).toBeTruthy();
  expect(blog.textContent).toContain("1 (50%)");
  const chart = screen.getByRole("heading", { name: "Sign-ups, by where they came from" }).closest("div.bg-card") as HTMLElement;
  expect(within(chart).getByText("Other")).toBeTruthy();
  expect(within(chart).getByText("ChatGPT plugin")).toBeTruthy();
  within(chart).getByRole("group", { name: /Sign-ups by source:/ }).focus();
  await user.keyboard("{End}");
  const readout = within(chart).getByRole("presentation");
  const readoutRows = Array.from(readout.children).slice(1);
  expect(readoutRows[0].textContent).toBe("36in all");
  expect(readoutRows.slice(-3).map(element => element.textContent)).toEqual([
    "6ref=home", "5ref=blog/deploy-ai-agents", "4ref=blog/ai-agent-memory",
  ]);
  expect(readoutRows.slice(-3).every(element => element.classList.contains("text-muted-foreground/70"))).toBe(true);
  expect(chart.textContent).not.toContain("Other:");
  expect(screen.getByText("28 of 36 sign-ups in 30 days have a source · kept for accounts made since Oct 1, 2026")).toBeTruthy();
  await user.click(within(chart).getByRole("button", { name: "Table view" }));
  const daily = within(chart).getByRole("table");
  expect(within(daily).getByText("ref=home")).toBeTruthy();
  expect(within(daily).getByText("36")).toBeTruthy();
});

test("AccountDialog operator controls adjust credits and update limits with CSRF header", async () => {
  const user = userEvent.setup();
  const mutations: Array<{ path: string; method: string; csrf: string | null; body: unknown }> = [];
  const resJson = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
  const effect = {
    requiresConfirmation: true, blocksNow: true, blocksInDays: 0, after: { monthlyCapUsd: 5, capEnforced: true, billing: "prepaid" },
    monthSpendUsd: 120, trailingDailyUsd: 40,
    message: "A $5.00 monthly cap is at or below this tenant's month-to-date spend of $120.00: every platform-billed run would be refused.",
  };
  vi.stubGlobal("fetch", vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
    const path = new URL(url, "https://ops.example.test").pathname + new URL(url, "https://ops.example.test").search;
    const method = init?.method ?? "GET";
    if (method !== "GET") {
      const headers = new Headers(init?.headers);
      const body = init?.body ? JSON.parse(String(init.body)) : undefined;
      mutations.push({ path, method, csrf: headers.get("X-Agent-Runtime-Console"), body });
      if (path === "/api/account/credits") return resJson({ ok: true, tenantId: "ann", balanceUsd: 29.4 });
      if (path === "/api/account" && body?.dryRun) return resJson({ ok: true, dryRun: true, effect });
      if (path === "/api/account") return resJson({ ok: true });
    }
    requests.push(path);
    const days = Number(new URL(url, "https://ops.example.test").searchParams.get("days") ?? 30);
    if (path === "/api/me") return resJson({ viewer: "alex@example.test" });
    if (path.startsWith("/api/growth")) return resJson(growth(days));
    if (path.startsWith("/api/acquisition")) return resJson(sourceReport);
    if (path.startsWith("/api/usage")) return resJson(usage(days));
    if (path.startsWith("/api/account")) return resJson({ ...ann, account: { ...ann.account, tier: "pro", monthly_cap_usd: 1000, billing_mode: "prepaid", funding: {
      tenantId: "ann", billingMode: "prepaid", effectiveBilling: "prepaid", operator: false, balanceUsd: 29.4, balanceDays: 0.7,
      monthlyCapUsd: 1000, capEnforced: true, monthSpendUsd: 120, todaySpendUsd: 10, trailingDailyUsd: 40,
      capHeadroomUsd: 880, capHeadroomDays: 22, capUsedFraction: 0.12, status: "ok", reasons: [],
    } }, audit: [{ at: NOW, actor: "alex@example.test", action: "update_limits", field: "monthly_cap_usd", old_value: "1000", new_value: "2000", reason: "pilot" }] });
    return resJson({ error: "not_found" }, 404);
  }));

  page("?tab=usage");
  const top = (await screen.findByRole("heading", { name: /^Top accounts/ })).closest("div.bg-card") as HTMLElement;
  await user.click(await within(top).findByText("ann"));
  const dialog = await screen.findByRole("dialog");

  await user.type(await within(dialog).findByLabelText("Credit adjustment (USD)"), "25");
  await user.type(within(dialog).getByLabelText("Credit adjustment note"), "Support grant");
  await user.click(within(dialog).getByRole("button", { name: "Adjust credits" }));

  await waitFor(() => expect(mutations).toHaveLength(1));
  expect(mutations[0]).toEqual({
    path: "/api/account/credits",
    method: "POST",
    csrf: "1",
    body: { tenantId: "ann", amountUsd: 25, note: "Support grant" },
  });
  expect(await within(dialog).findByText(/Updated balance to \$29\.40/)).toBeTruthy();
  // Month-to-date spend and the audit trail sit next to the cap.
  expect(within(dialog).getByText(/\$120\.00 · \$40\.00\/day over 7 days/)).toBeTruthy();
  expect(within(dialog).getByText("Operator changes and transcript reads")).toBeTruthy();

  // Editing the tier sends the tier only: the cap is never rewritten by another field's save.
  const tierInput = within(dialog).getByLabelText("Tenant tier");
  await user.clear(tierInput);
  await user.type(tierInput, "enterprise");
  await user.click(within(dialog).getByRole("button", { name: "Save changes" }));
  await waitFor(() => expect(mutations).toHaveLength(2));
  expect(mutations[1]).toEqual({ path: "/api/account", method: "PATCH", csrf: "1", body: { tenantId: "ann", tier: "enterprise" } });

  // A cap below month-to-date spend: dry run first, then an explicit confirmation with a reason.
  await user.clear(tierInput);
  await user.type(tierInput, "pro");
  const capInput = within(dialog).getByLabelText("Tenant-wide monthly spend cap (USD)");
  await user.clear(capInput);
  await user.type(capInput, "5");
  await user.click(within(dialog).getByRole("button", { name: "Save changes" }));
  await waitFor(() => expect(mutations).toHaveLength(3));
  expect(mutations[2].body).toEqual({ tenantId: "ann", monthlyCapUsd: 5, dryRun: true });
  expect(await within(dialog).findByText(/at or below this tenant's month-to-date spend/)).toBeTruthy();
  const apply = within(dialog).getByRole("button", { name: "Apply anyway" });
  expect((apply as HTMLButtonElement).disabled).toBe(true);
  await user.click(within(dialog).getByLabelText(/I understand what this refuses/));
  await user.type(within(dialog).getByLabelText("Reason for the change"), "emergency stop");
  await user.click(apply);
  await waitFor(() => expect(mutations).toHaveLength(4));
  expect(mutations[3].body).toEqual({ tenantId: "ann", monthlyCapUsd: 5, reason: "emergency stop", confirm: true });
});

test("account abuse controls show verification and usage and submit audited restoration and quota changes", async () => {
  const user = userEvent.setup();
  const mutations: Array<{ path: string; csrf: string | null; body: unknown }> = [];
  const detail: AdminAccountDetail = { ...ann, account: { ...ann.account, abuse: {
    verified: true, provider: "github", eligible: true, exemption: null, suspended: true,
    reason: "Sustained egress", suspendedAt: Date.parse(NOW),
    usage: { day: "2026-10-16", runs: 12, vmMinutes: 10, r2Bytes: 2048 },
    quotas: { runsPerDay: 200, vmMinutesPerDay: 60, r2Bytes: 1073741824 }, overrides: null, alerts: [],
  } } };
  vi.stubGlobal("fetch", vi.fn(async (path: string, init?: RequestInit) => {
    if (init?.method === "POST") {
      mutations.push({ path, csrf: new Headers(init.headers).get("X-Agent-Runtime-Console"), body: JSON.parse(String(init.body)) });
      return Response.json({ ok: true });
    }
    return Response.json(detail);
  }));
  render(<TooltipProvider><AccountDialog tenant="ann" days={30} refresh={0} onClose={() => {}} /></TooltipProvider>);
  expect(await screen.findByText("Verified (github)")).toBeTruthy();
  expect(screen.getByText("Suspended: Sustained egress")).toBeTruthy();
  expect(screen.getByText("12 / 200 runs · 10 / 60 VM minutes")).toBeTruthy();
  await user.type(screen.getByLabelText("Reason for restoring access"), "Reviewed the workload");
  await user.click(screen.getByRole("button", { name: "Unsuspend" }));
  await waitFor(() => expect(mutations).toHaveLength(1));
  expect(mutations[0]).toEqual({ path: "/api/account/unsuspend", csrf: "1", body: { tenantId: "ann", reason: "Reviewed the workload" } });
  await user.type(screen.getByLabelText("Raise Runs per day"), "500");
  await user.click(screen.getByRole("button", { name: "Raise quota" }));
  await waitFor(() => expect(mutations).toHaveLength(2));
  expect(mutations[1]).toEqual({ path: "/api/account/abuse-quota", csrf: "1", body: { tenantId: "ann", runsPerDay: 500 } });
  await user.type(screen.getByLabelText("Reason for resetting usage"), "Correct metering");
  await user.click(screen.getByRole("button", { name: "Reset usage" }));
  await waitFor(() => expect(mutations).toHaveLength(3));
  expect(mutations[2]).toEqual({ path: "/api/account/reset-usage", csrf: "1", body: { tenantId: "ann", reason: "Correct metering" } });
  await user.type(screen.getByLabelText("VM to force retire"), "vm_fixture");
  await user.type(screen.getByLabelText("Reason for retiring VM"), "Recovery exhausted");
  const retire = screen.getByRole("button", { name: "Force retire VM" });
  expect(retire.hasAttribute("disabled")).toBe(true);
  await user.click(screen.getByRole("checkbox", { name: /uncheckpointed VM data/ }));
  await user.click(retire);
  await waitFor(() => expect(mutations).toHaveLength(4));
  expect(mutations[3]).toEqual({ path: "/api/account/force-retire", csrf: "1", body: { tenantId: "ann", vmId: "vm_fixture", reason: "Recovery exhausted", confirm: true } });
});

test("partial VM recovery remains visible and can be retried after access is restored",async()=>{
  const user=userEvent.setup();
  let attempts=0;
  const detail:AdminAccountDetail={...ann,account:{...ann.account,abuse:{
    verified:true,provider:"github",eligible:true,exemption:null,suspended:false,reason:null,suspendedAt:null,
    usage:{day:"2026-10-16",runs:0,vmMinutes:0,r2Bytes:2048},
    quotas:{runsPerDay:200,vmMinutesPerDay:60,r2Bytes:1073741824},overrides:null,alerts:[],
    recoveryRequiredVms:[{vmId:"failed-vm",lineage:"lineage",reason:"Resume endpoint unavailable"}],
  }}};
  vi.stubGlobal("fetch",vi.fn(async(_path:string,init?:RequestInit)=>{
    if(init?.method==="POST") {
      attempts++;
      return Response.json({ok:true,vmRecovery:[
        {vmId:"failed-vm",lineage:"lineage",resumed:attempts>1,...(attempts===1?{error:{code:"resume_unavailable",message:"Retry this VM"}}:{})},
        {vmId:"healthy-vm",lineage:"lineage",resumed:true},
      ]});
    }
    return Response.json(detail);
  }));
  render(<TooltipProvider><AccountDialog tenant="ann" days={30} refresh={0} onClose={()=>{}} /></TooltipProvider>);
  await user.type(await screen.findByLabelText("Reason for restoring access"),"Retry retained VM");
  await user.click(screen.getByRole("button",{name:"Resume retained VMs"}));
  expect(await screen.findByText("Access restored. 1 VM still needs recovery.")).toBeTruthy();
  const results=screen.getByRole("list",{name:"VM recovery results"});
  expect(within(results).getByText("failed-vm: Retry this VM")).toBeTruthy();
  expect(within(results).getByText("healthy-vm: Resumed")).toBeTruthy();
  await user.type(screen.getByLabelText("Reason for restoring access"),"Endpoint recovered");
  await user.click(screen.getByRole("button",{name:"Resume retained VMs"}));
  expect(await screen.findByText("Access restored.")).toBeTruthy();
  expect(within(screen.getByRole("list",{name:"VM recovery results"})).getByText("failed-vm: Resumed")).toBeTruthy();
});

test("operators can mint and revoke invites; secret code is only displayed after mint", async () => {
  const user = userEvent.setup();
  const mutations: Array<{ path: string; body: unknown; csrf: string | null }> = [];
  const invite = { id: "inv_test", note: "Pilot", expiresAt: Date.parse(NOW) + 86400000, remainingUses: 1, revoked: false };
  vi.stubGlobal("fetch", vi.fn(async (path: string, init?: RequestInit) => {
    if (init?.method === "POST") {
      mutations.push({ path, body: JSON.parse(String(init.body)), csrf: new Headers(init.headers).get("X-Agent-Runtime-Console") });
      return Response.json(path.endsWith("/revoke") ? { ok: true } : { invite: { ...invite, code: "invite_test_secret" } });
    }
    return Response.json({ invites: [invite] });
  }));
  render(<SignupInvites />);
  await user.click(screen.getByRole("button", { name: "Signup invites" }));
  expect(await screen.findByText("Pilot")).toBeTruthy();
  expect(screen.queryByText("invite_test_secret")).toBeNull();
  await user.type(screen.getByLabelText("Note"), "Pilot");
  await user.click(screen.getByRole("button", { name: "Mint invite" }));
  expect(await screen.findByText("invite_test_secret")).toBeTruthy();
  expect(mutations[0]).toEqual({ path: "/api/invites", csrf: "1", body: { expiresInHours: 24, uses: 1, note: "Pilot" } });
  await user.click(screen.getByRole("button", { name: "Revoke" }));
  await waitFor(() => expect(mutations).toHaveLength(2));
  expect(mutations[1]).toEqual({ path: "/api/invites/revoke", csrf: "1", body: { id: "inv_test" } });
});

test("AccountDialog sets the browser session cap: only that field, a dry run, and a confirmation when it refuses work", async () => {
  const user = userEvent.setup();
  const mutations: Array<{ method: string; body: Record<string, unknown> }> = [];
  const browserEffect = (after: number) => ({
    requiresConfirmation: after === 0, open: 3, before: 20, after,
    message: after === 0 ? "A browser session cap of 0 refuses every browser_open on this tenant (all its agents and users) with 429 browser_session_limit." : `A cap of ${after} open browser sessions.`,
  });
  vi.stubGlobal("fetch", vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
    const { pathname } = new URL(url, "https://ops.example.test");
    if (init?.method && init.method !== "GET") {
      const body = JSON.parse(String(init.body)) as Record<string, unknown>;
      mutations.push({ method: init.method, body });
      if (body.dryRun) return Response.json({ ok: true, dryRun: true, effect: null, browserEffect: browserEffect(Number(body.browserSessionLimit)) });
      return Response.json({ ok: true });
    }
    if (pathname === "/api/account") return Response.json({ ...ann, account: { ...ann.account, tier: "pro", browser_session_limit: 20, browser_sessions_open: 3 } });
    return Response.json({ error: "not_found" }, { status: 404 });
  }));
  render(<TooltipProvider><AccountDialog tenant="ann" days={30} refresh={0} onClose={() => {}} /></TooltipProvider>);
  const dialog = await screen.findByRole("dialog");
  expect(await within(dialog).findByText("3 sessions open now")).toBeTruthy();
  expect(within(dialog).getByText("2 repos")).toBeTruthy();

  const input = within(dialog).getByLabelText("Browser session cap");
  await user.clear(input);
  await user.type(input, "25");
  await user.click(within(dialog).getByRole("button", { name: "Save changes" }));
  await waitFor(() => expect(mutations).toHaveLength(2));
  expect(mutations[0]!.body).toEqual({ tenantId: "ann", browserSessionLimit: 25, dryRun: true });
  expect(mutations[1]!.body).toEqual({ tenantId: "ann", browserSessionLimit: 25 });

  await user.clear(input);
  await user.type(input, "0");
  await user.click(within(dialog).getByRole("button", { name: "Save changes" }));
  expect(await within(dialog).findByText(/cap of 0 refuses every browser_open/)).toBeTruthy();
  expect(mutations).toHaveLength(3);
  const apply = within(dialog).getByRole("button", { name: "Apply anyway" });
  expect((apply as HTMLButtonElement).disabled).toBe(true);
  await user.click(within(dialog).getByLabelText(/I understand what this refuses/));
  await user.type(within(dialog).getByLabelText("Reason for the change"), "runaway browser use");
  await user.click(apply);
  await waitFor(() => expect(mutations).toHaveLength(4));
  expect(mutations[3]!.body).toEqual({ tenantId: "ann", browserSessionLimit: 0, reason: "runaway browser use", confirm: true });
});

test("the customers tab lists new accounts by attention and opens one account's runs, failures and tools", async () => {
  const user = userEvent.setup();
  page("?tab=customers&days=7");
  const table = await screen.findByRole("table");
  const row = within(table).getByText("bob").closest("tr")!;
  expect(within(row).getByText("First runs failed · Failed in a row · Failed runs")).toBeTruthy();
  expect(within(row).getByText("33%")).toBeTruthy();
  expect(within(row).getByText("3 / 5")).toBeTruthy();
  expect(requests).toContain("/api/customer-health?days=7&limit=100");
  expect(screen.getByText(/1 team and 2 operator accounts left out/)).toBeTruthy();
  await user.click(row);
  await waitFor(() => expect(requests).toContain("/api/customer-health?tenantId=tnt_bob&days=7"));
  expect(await screen.findByText("Tool calls (failed / all)")).toBeTruthy();
  expect(screen.getByText("3 / 4")).toBeTruthy();
  expect(screen.getByText(/2 VM boots · p50 1\.8 s · p95 3\.2 s/)).toBeTruthy();
  expect(screen.getByText("Agents that ever succeeded")).toBeTruthy();
  expect(screen.getByText("1 / 2")).toBeTruthy();
  expect(screen.getByText(/azure\/gpt-6-luna \(3\)/)).toBeTruthy();
});
