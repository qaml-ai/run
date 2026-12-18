import "./use-v2-client";
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterAll, afterEach, beforeEach, expect, it, vi } from "vitest";
import { DrawerHost } from "@/components/obs/drawer-host";
import { openDrawer } from "@/lib/drawers";

const now = +new Date(2026, 11, 14, 13);
const since = +new Date(2026, 11, 8);
const startedAt = +new Date(2026, 11, 14, 12);
const iso = (ms: number) => new Date(ms).toISOString();
const scope = { timeRange: { since, untilExclusive: now }, filters: {} };
const indexWindow = { since, until: now - 1 };
const session = "agt_cc4f7dfc20e34676";
const sample = "run_27b950ef4ee0ac76";
const person = "usr_8812";
const email = "jordan@example.com";
const issue = "tool:timeout:create_refund";
const issueTitle = "12 people hit create_refund timeouts";
const question = "Please refund order 482.";
const reply = "I sent this to the support team.";
const usage = { inputTokens: 52_000, cacheReadTokens: 31_720, outputTokens: 1200, cacheWriteTokens: 0, costUsd: .0812 };

function indexed(runId: string, failed: boolean, toolFailed = failed) {
  return {
    runId, agentId: session, agentKey: "ticket-482", agentDeleted: false, definitionSlug: "support",
    userId: person, actor: email, goals: [], status: failed ? "failed" : "completed",
    startedAt, endedAt: startedAt + 66_000, durationMs: 66_000, ...usage,
    errorCode: failed ? "timeout" : null, providerError: null, failedTools: toolFailed ? ["create_refund"] : [],
    error: failed ? { layer: "tool", category: "timeout", retryable: true, rawCode: "timeout" } : null,
    model: "anthropic/sonnet", configHash: "abc", billingMode: "platform", vmMs: 0, agentMs: 66_000,
    firstTokenMs: null, firstToolMs: null, toolCallCount: 2, toolErrorCount: toolFailed ? 1 : 0,
    filesChangedCount: 0, experimentId: null, experimentArm: null,
  };
}

const jordan = [.0812, .0788, .08, .08, .08, .08, .08, .08, .06].map((costUsd, i) => {
  const start = startedAt - i * 3_600_000;
  return { ...indexed(i ? "run_prior_" + i : sample, i === 1, i < 2), costUsd, startedAt: start, endedAt: start + 66_000 };
});
const indexRows = [
  { ...indexed("run_other", true), userId: "", actor: "", agentId: "agt_2", agentKey: "ticket-483" },
  { ...indexed("run_bill", true), userId: "p2", actor: "Kai", agentId: "agt_3", definitionSlug: "billing" },
  { ...indexed("run_paid", false), userId: "p2", actor: "Kai", agentId: "agt_3", definitionSlug: "billing" },
  { ...indexed("run_ship", false), userId: "p3", actor: "Lee", agentId: "agt_4", definitionSlug: "shipping" },
  ...jordan,
];

function summary(rows: typeof indexRows) {
  const runs = rows.length;
  const failed = rows.filter(r => r.status === "failed").length;
  const distinctUsers = new Set(rows.map(r => r.userId)).size;
  const totals = {
    ...usage, key: "all", runs, failed, completed: runs - failed, cancelled: 0, active: 0,
    costUsd: rows.reduce((sum, row) => sum + row.costUsd, 0),
    failureRate: runs ? failed / runs : 0, distinctUsers, distinctActors: distinctUsers, goalHits: 0,
    toolCalls: 0, toolErrors: rows.reduce((sum, row) => sum + row.toolErrorCount, 0),
    durationMs: { p50: null, p90: null }, firstTokenMs: { p50: null, p90: null },
  };
  return {
    groupBy: "model", scope: { ...scope, groupBy: "model" }, window: indexWindow, scannedWindow: indexWindow, scannedRows: runs,
    counts: { matchedRuns: runs, failedRuns: failed, distinctUsers, goalHits: 0, groupsReturned: 0,
      groupsTotal: new Set(rows.map(row => row.agentId)).size },
    groups: [], totals, truncated: false,
  };
}

function record(id: string, status: "completed" | "failed" | "running" = "completed", reconciles = false) {
  return {
    id, agentId: session, actor: email, status, startedAt, endedAt: status === "running" ? undefined : startedAt + 66_000,
    historyAfter: 18, idempotencyKey: null, text: status === "completed" ? reply : "", output: null, batchedInto: null, filesChanged: [],
    inputs: [], toolCalls: ["t1", "t2"].map(id => ({ id, name: "create_refund", ok: false })),
    error: null, usage: { ...usage, vmMs: 0 },
    totals: reconciles ? { reconciles, agentTimeUsd: .03, vmUsd: .003, modelTokensCostUsd: .0482, toolCostUsd: 0 } : undefined,
  };
}

const sessionDetail = {
  id: session, key: "ticket-482", definition: "support", model: "anthropic/sonnet", tenantId: "test", engine: "pi",
  keyScope: null, instructions: "", language: null, tools: [], mcpServers: [], createdAt: since, updatedAt: now,
  builtins: [], approvalRequired: [], skills: [], queue: { mode: "each", windowMs: 0 }, repoId: null, lineage: null,
  branch: "main", idleTtlSeconds: 90, spendLimitUsd: 2, configHash: "abc", history: { enabled: true },
  dreaming: { enabled: false, idleSeconds: 60 }, sandbox: { instanceType: "standard-2" },
  status: "idle", activeRunId: null, messageCount: 24, lastRun: record(sample),
};

const titles = [question, ...jordan.slice(1).map((_, i) => `Where is order ${481 - i}?`)];
function conversation(run: ReturnType<typeof record>, title: string) {
  const base = { runId: run.id, createdAt: run.startedAt, tokensEst: 5 };
  const messages = [
    { ...base, seq: 19, role: "user", content: { text: title } },
    { ...base, seq: 20, role: "user", content: { text: "It arrived damaged." } },
    { ...base, seq: 21, role: "assistant", content: { toolCalls: [
      { id: "t1", name: "create_refund", args: { order: 482 } },
      { id: "t2", name: "create_refund", args: { order: 482 } },
    ] } },
    { ...base, seq: 22, role: "tool", content: { toolCallId: "t1", text: "Refund service unavailable", isError: true } },
    { ...base, seq: 23, role: "tool", content: { toolCallId: "t2", text: "Second timeout", isError: true } },
    { ...base, seq: 24, role: "assistant", content: { text: run.text } },
  ];
  return { messages, nextAfter: 24 };
}

function calls(id: string) {
  function call(call_id: string, offset: number, duration_ms: number, fields: Record<string, unknown>) {
    const ts = iso(startedAt + offset + duration_ms);
    return {
      schema_version: 1, record_id: call_id, tenant_id: "test", run_id: id, call_id, agent_id: session,
      user_id: person, actor: email, definition_slug: "support", config_hash: "abc", ts,
      started_at: iso(startedAt + offset), ended_at: ts, duration_ms, attempt: 1, retry_of: "", parent_call_id: "",
      call_kind: "model", model: "anthropic/sonnet", provider: "anthropic", tool_name: "", ok: true,
      error_layer: "", error_category: "", error_retryable: false, error_raw_code: "", error_summary: "", stop_reason: "",
      cost_usd: 0, cost_estimate_usd: 0, cost_status: "billed", billing_mode: "platform",
      input_tokens: 0, output_tokens: 0, cache_read_tokens: 0, cache_write_tokens: 0, ...fields,
    };
  }
  const refund = {
    call_kind: "tool", tool_name: "create_refund", parent_call_id: "m3", ok: false,
    error_layer: "tool", error_category: "timeout", error_summary: "Timed out after 30s", error_raw_code: "ETIMEDOUT",
  } as const;
  return [
    call("m1", 100, 300, { model: "anthropic/haiku", cost_usd: .0009 }),
    call("m2", 400, 1800, { cost_usd: .0153 }),
    call("m3", 2600, 1600, { cost_usd: .0157, input_tokens: 2000, cache_read_tokens: 800, output_tokens: 50 }),
    call("t1", 4200, 30_000, { ...refund, error_retryable: true }),
    call("t2", 34_200, 30_000, { ...refund, retry_of: "t1", attempt: 2 }),
    call("m4", 64_200, 1400, { cost_usd: .0163 }),
  ];
}

type SqlQuery = { sql: string; limit: number };

const coverage = {
  source: "iceberg", dataStartAt: iso(since), freshnessLagMs: 0, queueDepth: 0, deliveryFailures: 0,
  deliveryDrops: 0, truncated: false, sampled: false, pipelineConfigured: { runs: true, calls: true, errors: true },
  costs: { pendingCount: 0, unresolvedCount: 0, estimatedCount: 0, unpricedCount: 0, estimatedNote: "", openrouterPricingUrl: "" },
};

function sqlPage({ sql, limit }: SqlQuery, table: string, rows: unknown[]) {
  return Response.json({
    countName: "rows", count: rows.length, limit, rows, columns: [], cut: false, truncated: false,
    scope: { tenantId: "test", tables: [table], limit, sql, oauthTotalsOnly: false }, coverage,
  });
}

function recorded(run_id: string, i = 0) {
  return {
    run_id, agent_id: session, definition_slug: "support", user_id: person, actor: email,
    status: i < 2 ? "completed" : "failed", ts: iso(startedAt + 66_000 - i * 3_600_000), duration_ms: 66_000,
    cost_usd: .0812, model: "anthropic/sonnet", config_hash: "abc", error_code: "timeout", error_summary: "Timed out",
  };
}

const issueRows = Array.from({ length: 143 }, (_, i) => recorded("issue_" + i, i));

function analytics(query: SqlQuery, id: string) {
  const { sql, limit } = query;
  if (sql.includes("FROM admission_events")) return sqlPage(query, "admission_events", []);
  if (sql.includes("FROM errors") && sql.includes("AS finished_runs")) return sqlPage(query, "errors", [{
    issue_key: issue, layer: "tool", category: "timeout", tool_name: "create_refund", summary: "Timed out after 30s",
    first_ts: iso(since), last_ts: iso(startedAt), people: 12, errors: 150, runs: 143, failed_runs: 141, finished_runs: 2,
    d0: 10, d1: 24, d2: 24, d3: 24, d4: 24, d5: 24, d6: 13,
  }]);
  if (sql.includes(" FROM runs ")) {
    const counts = sql.includes("COUNT(*)");
    if (sql.includes(`issue_key = '${issue}'`)) {
      if (counts) return sqlPage(query, "runs", [
        { status: "failed", definition_slug: "support", runs: 141 },
        { status: "completed", definition_slug: "support", runs: 2 },
      ]);
      const offset = Number(sql.match(/OFFSET (\d+)/)?.[1] ?? 0);
      return sqlPage(query, "runs", issueRows.slice(offset, offset + limit));
    }
    if (sql.includes("tool_name = 'create_refund'")) {
      return sqlPage(query, "runs", counts
        ? [{ status: "failed", definition_slug: "support", runs: 1 }]
        : [recorded(id, 2)]);
    }
    if (!sql.includes(`run_id IN ('${id}')`)) return sqlPage(query, "runs", []);
    if (counts) return sqlPage(query, "runs", [{ status: "completed", definition_slug: "support", runs: 1 }]);
    return sqlPage(query, "runs", [recorded(id)]);
  }
  if (sql.includes(" FROM calls ") && sql.includes("ok = FALSE")) {
    const rows = sql.includes("'issue_") ? issueRows : [recorded(id)];
    return sqlPage(query, "calls", rows.filter(row => sql.includes(`'${row.run_id}'`)).map(row => ({
      run_id: row.run_id, tool_name: "create_refund", error_category: "timeout", started_at: iso(Date.parse(row.ts) - 60_000),
    })));
  }
  if (sql.includes(" FROM calls ")) return sqlPage(query, "calls", calls(id));
  if (sql.includes(" FROM errors ")) return sqlPage(query, "errors", [{
    issue_key: issue, layer: "tool", category: "timeout", tool_name: "create_refund",
    error_summary: "Timed out after 30s", recovered: true, call_id: "t1", ts: iso(startedAt + 34_200),
  }]);
  throw new Error("Unexpected SQL " + sql);
}

const agentPath = "agents/" + session;
const historyPath = agentPath + "/history";
const runPath = (id: string) => agentPath + "/runs/" + id;

// Keep the real client (including its known-run map). Each direct link uses a fresh ID.
function stubApi(id = sample) {
  const api = {
    run: record(id), rows: indexRows, unavailable: false, requests: [] as string[], title: question,
    countsReady: undefined as Promise<void> | undefined,
    issueRuns: 143, longRun: false, truncatedSummary: false, runQueries: [] as URLSearchParams[],
  };
  vi.stubGlobal("fetch", vi.fn(async (url: string, init: RequestInit) => {
    const { pathname, searchParams: params } = new URL(url, location.origin);
    const path = pathname.replace("/console/v2/", "");
    if (path === "analytics/sql") {
      const query: SqlQuery = JSON.parse(String(init.body));
      api.requests.push(query.sql);
      if (api.unavailable) return Response.json({ error: { code: "analytics_backend_unavailable" } }, { status: 503 });
      if (query.sql.includes("r.user_id =") && query.sql.includes("FROM runs r")) {
        const rows = api.rows.filter(r => r.userId === person && r.definitionSlug === "support");
        if (query.sql.includes("AS tool_failed")) return sqlPage(query, "runs", [
          { id: session, runs: rows.length, spend: rows.reduce((sum, row) => sum + row.costUsd, 0),
            failed: 0, tool_failed: 0, handed: 0, known: 0 },
        ]);
        return sqlPage(query, "runs", rows.map(r => ({
          run_id: r.runId, session_id: r.agentId, agent: r.definitionSlug, user_id: r.userId, actor: r.actor, status: r.status,
          ts: new Date(r.endedAt).toISOString(), duration_ms: r.durationMs, cost_usd: r.costUsd,
        })));
      }
      if (query.sql.includes("FROM admission_events")) return sqlPage(query, "admission_events", []);
      // One run that recovered from two errors in the issue counts as one affected run.
      if (api.issueRuns === 1 && query.sql.includes("FROM errors WHERE") && query.sql.includes("AS failed_runs")) {
        const row = (await analytics(query, id).json()).rows[0];
        return sqlPage(query, "errors", [{ ...row, people: 1, errors: 2, runs: 1, finished_runs: 1, failed_runs: 0 }]);
      }
      if (api.issueRuns === 1 && query.sql.includes("FROM errors WHERE")) {
        const row = (await analytics(query, id).json()).rows[0];
        return sqlPage(query, "errors", [row, { ...row, call_id: "t2" }]);
      }
      if (api.longRun && query.sql.includes("FROM calls WHERE")) {
        const all = Array.from({ length: 250 }, (_, i) => ({ ...calls(id)[0], call_id: "m" + i, cost_usd: 0.001 }));
        const page = await sqlPage(query, "calls", all.slice(0, query.limit)).json();
        return Response.json({ ...page, cut: query.limit < all.length });
      }
      return analytics(query, id);
    }
    api.requests.push(path);
    if (path === "me") return Response.json({ tenantId: "test", name: "Maya" });
    if (path === "definitions") return Response.json({
      definitions: ["support", "shipping", "billing"].map(slug => ({ slug, config: {}, createdAt: since, updatedAt: now })),
    });
    if (path === "users/" + person) return Response.json({
      userId: person, aliases: ["Jordan", email], firstSeen: since, lastSeen: startedAt, consoleUrl: null,
      runsCount: 9, failedRunsCount: 1, goalHitsCount: 0,
    });
    if (path === "users/missing") return Response.json({ error: { code: "user_not_found" } }, { status: 404 });
    if (path === "runs" || path === "runs/summary") {
      api.runQueries.push(params);
      const rows = api.rows.filter(row =>
        (!params.has("userId") || params.get("userId") === row.userId) &&
        (!params.has("definitionSlug") || params.get("definitionSlug") === row.definitionSlug) &&
        (!params.has("status") || params.get("status") === row.status));
      if (path === "runs/summary") {
        await api.countsReady;
        return Response.json(api.truncatedSummary ? { ...summary(rows.slice(0, 1)), truncated: true } : summary(rows));
      }
      const start = params.has("cursor") ? Number(params.get("cursor")!.slice(5)) : 0;
      const page = rows.slice(start, start + Number(params.get("limit") ?? 200));
      const nextCursor = start + page.length < rows.length ? "page-" + (start + page.length) : null;
      return Response.json({ runs: page, count: page.length, scope, truncated: !!nextCursor, nextCursor });
    }
    if (path === agentPath) return Response.json(sessionDetail);
    if (path === "agents/agt_2") return Response.json({ ...sessionDetail, id: "agt_2", key: "ticket-483", lastRun: null });
    if (path === "agents/agt_2/history") return Response.json({ messages: [] });
    // v2 requires a session. Keep this failure distinct from a v3 404 (which can establish "Run not found").
    if (path.startsWith("agents/undefined/runs/")) throw new TypeError("No session for v2 run read");
    if (path === runPath(id)) return Response.json(api.run);
    if (path === historyPath) {
      const page = conversation(api.run, api.title);
      if (params.get("before") === "latest") {
        const earlier = jordan.slice(1).map((run, i) => ({
          runId: run.runId, createdAt: run.startedAt, seq: 18 - i, tokensEst: 5,
          role: "user" as const, content: { text: titles[i + 1] },
        }));
        page.messages.unshift(...earlier.reverse());
      }
      return Response.json(page);
    }
    throw new Error("Unexpected request " + url);
  }));
  return api;
}

beforeEach(() => {
  vi.spyOn(Date, "now").mockReturnValue(now);
});

afterEach(() => {
  cleanup();
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  history.replaceState(null, "", "/console/");
});

// ObsDrawer restores focus on the next frame and checks again 150 ms later.
// Let that last check finish before Vitest tears down document.
afterAll(() => new Promise<void>(resolve => requestAnimationFrame(() => setTimeout(resolve, 150))));

function start(path: string) {
  history.replaceState({ consoleIndex: 0 }, "", "/console/" + path);
  render(<DrawerHost />);
}

const range = `since=${since}&until=${now}`;
async function openList(filter = range) {
  start("issues");
  act(() => openDrawer("runs", filter));
  // The sheet moves focus on open. Wait for that before interacting with a menu.
  await waitFor(() => expect(document.activeElement?.getAttribute("data-slot")).toBe("sheet-body"), { timeout: 3000 });
}

const steps = () => within(screen.getByRole("region", { name: "Steps" }));
const runsLookups = (requests: string[]) => requests.filter(request => request.includes(" FROM runs "));
const runMeta = (button: HTMLElement) => button.closest("td")?.querySelector('[data-slot="table-meta"]')?.textContent;

it("opens an indexed run, shows its steps and spend, and links to the session, person and issue", async () => {
  const api = stubApi();
  const user = userEvent.setup();
  const copy = vi.spyOn(navigator.clipboard, "writeText").mockResolvedValue();
  await openList();
  await user.click((await screen.findAllByRole("button", { name: email }))[0]);
  expect(location.search).toBe("?run=" + sample);
  await screen.findByRole("dialog", { name: question });
  await screen.findByText("Wrote the reply");
  expect(runsLookups(api.requests)).toEqual([]);
  const heading = screen.getByRole("heading", { name: question });
  expect(heading.textContent).toBe(`“${question}”`);
  expect(heading.previousElementSibling?.textContent).toBe("Completed·create_refund failed along the way");
  const meta = heading.nextElementSibling!;
  const actor = screen.getByRole("button", { name: email });
  expect(meta.contains(actor)).toBe(true);
  expect(meta.textContent).toContain("·support·");
  expect(meta.textContent).toContain("·66s");
  expect(meta.textContent).toContain("52K input (61% cached)·1.2K output·4 model calls·$0.0812·" + sample);
  expect(screen.getByRole("link", { name: "Open session" }).getAttribute("href"))
    .toBe(`/console/sessions/${session}#${sample}`);
  await user.click(screen.getByRole("button", { name: "Copy as prompt" }));
  expect(copy).toHaveBeenCalledWith(expect.stringContaining(`run ${sample} in session ${session} for ${email}`));

  const list = steps();
  expect(list.getByText("Took")).toBeTruthy();
  expect(list.getByText("Cost")).toBeTruthy();
  const rows = list.getAllByRole("listitem");
  expect(rows[0].textContent).toContain(`Person${email}`);
  expect(rows[0].textContent).not.toContain(question);
  expect(list.getAllByText("Model call")).toHaveLength(4);
  expect(list.getByText("haiku")).toBeTruthy();
  expect(list.getAllByText("sonnet")).toHaveLength(3);
  expect(list.getByText("Called create_refund")).toBeTruthy();
  const failed = list.getByRole("button", { name: /^Tool create_refund/, expanded: true });
  expect(list.getAllByRole("button", { expanded: true })).toEqual([failed]);
  const details = within(failed.closest("li")!);
  expect(details.getAllByRole("term").map(el => el.textContent)).toEqual(["input", "code"]);
  expect(details.getAllByRole("definition").map(el => el.textContent))
    .toEqual(['{ "order": 482 }', "ETIMEDOUT · timeout · can be retried"]);
  await user.click(list.getByRole("button", { name: /^Retry create_refund/, expanded: false }));
  expect(list.getByText("ETIMEDOUT · timeout · not retryable")).toBeTruthy();
  await user.click(list.getByRole("button", { name: /^Model call sonnet Called create_refund/, expanded: false }));
  expect(list.getByText("2K input (800 cached) · 50 output")).toBeTruthy();
  expect(rows.at(-1)?.textContent).toContain(`Reply“${reply}”`);
  expect(list.queryByText("Running time")).toBeNull();
  expect(list.getByText("$0.0812").parentElement?.textContent).toContain("4 model calls $0.0482·other charges $0.0330");

  await user.click(actor);
  expect(location.search).toBe("?person=" + person);
  await screen.findByRole("dialog", { name: email });
  expect(screen.getByRole("button", { name: `“${question}”` })).toBeTruthy();
  act(() => history.back());
  const part = await screen.findByRole("button", { name: `Part of: ${issueTitle} 143 runs in the last 7 days` });
  expect(within(part).getByText("create_refund", { selector: "code" })).toBeTruthy();
  // The issue's name comes from the shared Issues list, which reads the team's issue states.
  // The named issue now opens its chart in jsdom.
  vi.spyOn(Element.prototype, "clientWidth", "get").mockReturnValue(640);
  vi.spyOn(Element.prototype, "clientHeight", "get").mockReturnValue(140);
  await user.click(part);
  expect(new URLSearchParams(location.search).get("issue")).toBe(issue);
  // This navigation also loads the issue drawer and its chart for the first time.
  await screen.findByRole("dialog", { name: issueTitle }, { timeout: 5000 });
  expect(api.requests.filter(sql => sql.includes("AS failed_runs"))).toHaveLength(1);
}, 10_000);

it("uses the session in the path without a run lookup or an Open session link", async () => {
  const api = stubApi("run_in_session");
  api.run = record(api.run.id, "failed", true);
  api.title = question.repeat(4);
  start(`sessions/${session}?run=${api.run.id}`);
  const title = question.repeat(3) + "Please refund…";
  await screen.findByRole("dialog", { name: title });
  await screen.findByText("The run failed after this call");
  expect(screen.getByRole("heading", { name: title }).previousElementSibling?.textContent).toBe("Failed·create_refund timed out");
  const list = steps();
  expect(list.getAllByRole("listitem")[0].textContent).toContain(`Person${email}“${api.title}”`);
  expect(list.getByText("No reply. The run failed before the agent answered.")).toBeTruthy();
  expect(list.getByText("$0.0812").parentElement?.textContent).toContain("4 model calls $0.0482·running time $0.0330");
  expect(api.requests).toContain(runPath(api.run.id));
  expect(runsLookups(api.requests)).toEqual([]);
  expect(screen.queryByRole("link", { name: "Open session" })).toBeNull();
});

it("looks up a pasted run ID in analytics before reading the run in its session", async () => {
  const api = stubApi("run_pasted");
  start("issues?run=run_pasted");
  await screen.findByRole("dialog", { name: question });
  const lookup = api.requests.findIndex(r => r.includes("FROM runs WHERE run_id IN ('run_pasted')"));
  expect(lookup).toBeGreaterThanOrEqual(0);
  expect(api.requests.indexOf(runPath("run_pasted"))).toBeGreaterThan(lookup);
  expect(screen.getByRole("link", { name: "Open session" }).getAttribute("href"))
    .toBe(`/console/sessions/${session}#run_pasted`);
});

it("counts one affected run for two recovered errors, including one-offs in the filtered Issues list", async () => {
  const api = stubApi("run_recovered_twice");
  api.issueRuns = 1;
  start(`sessions/${session}?agent=support&run=run_recovered_twice`);
  const issue = await screen.findByRole("button", { name: "Part of: 1 person hit create_refund timeouts 1 run in the last 7 days" });
  expect(issue).toBeTruthy();
  const grouped = api.requests.find(sql => sql.includes("AS failed_runs"));
  expect(grouped).toContain("COUNT(DISTINCT CASE");
  expect(grouped).toContain("definition_slug = 'support'");
  // The list's counts come from the warehouse. `issues` is read only for each group's state.
});

it("never assigns the missing 50 of 250 model calls to running time", async () => {
  const api = stubApi("run_cut_steps");
  api.longRun = true;
  api.run.usage.costUsd = 0.25;
  start(`sessions/${session}?run=run_cut_steps`);
  await screen.findByText("Step times and costs aren't available right now. These steps are from the conversation.");
  expect(screen.getByRole("heading", { name: question }).nextElementSibling?.textContent).toContain("$0.25");
  expect(steps().queryByText("Cost")).toBeNull();
  expect(document.body.textContent).not.toMatch(/200 model calls|running time|other charges/);
});

it("uses conversation steps without timings or prices when analytics is unavailable", async () => {
  const api = stubApi("run_history");
  api.unavailable = true;
  start(`sessions/${session}?run=run_history`);
  const note = await screen.findByText("Step times and costs aren't available right now. These steps are from the conversation.");
  const list = steps();
  expect(list.getByText("Called create_refund twice")).toBeTruthy();
  expect(list.getByRole("button", { name: /create_refund Refund service unavailable/ })).toBeTruthy();
  expect(list.getByText(`“${reply}”`)).toBeTruthy();
  expect(list.queryByText("Took")).toBeNull();
  expect(list.queryByText("Cost")).toBeNull();
  expect(list.queryByText("Running time")).toBeNull();
  api.unavailable = false;
  await userEvent.click(within(note).getByRole("button", { name: "Try again" }));
  await list.findByText("Took");
  expect(list.queryByRole("button", { name: "Try again" })).toBeNull();
});

it("lets a pasted link retry the lookup after an analytics outage", async () => {
  const api = stubApi("run_retry");
  api.unavailable = true;
  start("issues?run=run_retry");
  await screen.findByRole("dialog", { name: "Couldn't load this run" });
  const before = runsLookups(api.requests).length;
  expect(before).toBeGreaterThan(0);
  expect(api.requests).not.toContain(runPath("run_retry"));
  api.unavailable = false;
  await userEvent.click(screen.getByRole("button", { name: "Try again" }));
  await waitFor(() => expect(runsLookups(api.requests).length).toBeGreaterThan(before));
  await screen.findByRole("dialog", { name: question });
  expect(api.requests).toContain(runPath("run_retry"));
});

it("reports a pasted run missing when SQL returns no match", async () => {
  const api = stubApi();
  start("issues?run=missing");
  await screen.findByRole("dialog", { name: "Run not found" });
  expect(screen.getByText("missing", { selector: "code" })).toBeTruthy();
  expect(runsLookups(api.requests)).toContainEqual(expect.stringContaining("run_id IN ('missing')"));
});

it("polls the live run, session and history every five seconds, then stops on completion", async () => {
  // jsdom uses an interval for animation frames. Keep both on the same clock.
  vi.useFakeTimers({ toFake: ["setInterval", "clearInterval", "requestAnimationFrame", "cancelAnimationFrame"] });
  const api = stubApi("run_live");
  api.run = record("run_live", "running");
  start(`sessions/${session}?run=run_live`);
  await screen.findByRole("dialog", { name: question });
  const tick = async (ms: number) => act(async () => { await vi.advanceTimersByTimeAsync(ms); });
  const reads = (path: string) => api.requests.filter(r => r === path).length;
  const run = runPath("run_live");
  // The shared Home issue groups may be cold. The live run itself needs no SQL until it ends.
  const sql = () => api.requests.filter(r => r.startsWith("SELECT"));
  const initialSql = sql();
  for (const query of initialSql) expect(query).toMatch(/AS finished_runs|FROM admission_events/);
  await tick(4999);
  // Enabling polling can cause one immediate read after the initial status is known.
  const initial = reads(run);
  expect(initial).toBeGreaterThanOrEqual(1);
  expect(initial).toBeLessThanOrEqual(2);
  expect(reads(agentPath)).toBe(initial);
  expect(reads(historyPath)).toBe(1);
  for (let i = 1; i <= 3; i++) {
    await tick(i === 1 ? 1 : 5000);
    expect(reads(run)).toBe(initial + i);
    expect(reads(agentPath)).toBe(initial + i);
    expect(reads(historyPath)).toBe(1 + i);
  }
  expect(sql()).toEqual(initialSql);
  api.run = record("run_live");
  await tick(5000);
  expect(steps().getByText("Wrote the reply")).toBeTruthy();
  expect(steps().getByText("Took")).toBeTruthy();
  const finished = api.requests.length;
  await tick(15_000);
  expect(api.requests).toHaveLength(finished);
});

it("names the issue above the title, gives reasons only for recovered runs and shows 25 more by day", async () => {
  const api = stubApi();
  await openList(`${range}&issue=${encodeURIComponent(issue)}`);
  const title = "143 runs in the last 7 days";
  await screen.findByRole("dialog", { name: title });
  const heading = screen.getByRole("heading", { name: title });
  await waitFor(() => expect(heading.previousElementSibling?.textContent).toBe(`Issue · ${issueTitle} · first seen Dec 8`));
  expect(heading.previousElementSibling?.querySelector("code")?.textContent).toBe("create_refund");
  expect(api.requests).not.toContain("issues");
  expect(screen.getByText("141 failed · 2 completed")).toBeTruthy();
  await screen.findByText("Showing 25 of 143");
  const table = within(screen.getByRole("table"));
  const buttons = table.getAllByRole("button", { name: email });
  expect(buttons).toHaveLength(25);
  for (const button of buttons) expect(button.closest("tr")?.dataset.lines).toBe("2");
  expect(table.getAllByRole("columnheader", { name: /Today|Dec/ }).map(th => th.textContent)).toEqual(["Today", "Dec 13"]);
  expect(table.getAllByText("Completed")).toHaveLength(2);
  expect(table.getAllByText("Failed")).toHaveLength(23);
  expect(table.queryByRole("columnheader", { name: "Agent" })).toBeNull();
  expect(table.getAllByText("create_refund", { selector: "code" })).toHaveLength(2);
  expect(buttons.slice(0, 2).map(runMeta)).toEqual(Array(2).fill("create_refund failed along the way·support"));
  expect(buttons.slice(2).map(runMeta)).toEqual(Array(23).fill("support"));
  await userEvent.click(screen.getByRole("button", { name: "Show 25 more" }));
  await screen.findByText("Showing 50 of 143");
  expect(within(screen.getByRole("table")).getAllByRole("button").map(button => button.dataset.run))
    .toEqual(issueRows.slice(0, 50).map(row => row.run_id));
});

it("shows the same reason for a failed run in the index, the called-tool list and its drawer", async () => {
  const api = stubApi("run_prior_1");
  api.run = record(api.run.id, "failed");
  api.rows = [jordan[1]];
  await openList();
  const reason = "create_refund timed out";
  async function failedRow() {
    const button = await screen.findByRole("button", { name: email });
    expect(button.dataset.run).toBe(api.run.id);
    expect(runMeta(button)).toBe(reason + "·support");
    expect(within(button.closest("tr")!).getByText("create_refund", { selector: "code" }).classList.contains("font-mono")).toBe(true);
    return button;
  }
  await failedRow();
  act(() => openDrawer("runs", `${range}&calledTool=create_refund`));
  const title = "1 run called create_refund in the last 7 days";
  const list = await screen.findByRole("heading", { name: title });
  expect(list.querySelector("code")?.textContent).toBe("create_refund");
  await userEvent.click(await failedRow());
  const heading = await screen.findByRole("heading", { name: question });
  expect(screen.getByRole("button", { name: title })).toBeTruthy();
  expect(heading.previousElementSibling?.textContent).toBe("Failed·" + reason);
  expect(heading.previousElementSibling?.querySelector("code")?.textContent).toBe("create_refund");
});

it("names the filter while counts load, then shows no failed runs without a prompt", async () => {
  const api = stubApi();
  api.rows = api.rows.filter(row => row.status === "completed");
  const counts = Promise.withResolvers<void>();
  api.countsReady = counts.promise;
  await openList("status=failed");
  expect(screen.getByRole("dialog", { name: "Failed runs in the last 7 days" })).toBeTruthy();
  await act(async () => counts.resolve());
  await screen.findByRole("dialog", { name: "No failed runs in the last 7 days" });
  expect(screen.queryByRole("button", { name: "Copy as prompt" })).toBeNull();
  expect(screen.queryByRole("table")).toBeNull();
  expect(screen.getByText(/Nothing matched in the last 7 days/)).toBeTruthy();
});

it("omits the breakdown and status menu for a failed-only list and counts failed runs per agent", async () => {
  stubApi();
  await openList("status=failed");
  const title = await screen.findByRole("heading", { name: "3 failed runs in the last 7 days" });
  expect(title.nextElementSibling?.contains(screen.getByRole("button", { name: "Copy as prompt" }))).toBe(true);
  expect(screen.queryByRole("button", { name: "All statuses" })).toBeNull();
  expect(await screen.findByRole("button", { name: "ticket-483" })).toBeTruthy();
  expect(within(screen.getByRole("table")).getAllByRole("button").map(runMeta)).toEqual([
    "create_refund timed out·support", "create_refund timed out·billing", "create_refund timed out·support",
  ]);
  await userEvent.click(screen.getByRole("button", { name: "All agents" }));
  await screen.findByRole("menuitemradio", { name: "All agents 3", checked: true });
  expect(screen.getByRole("menuitemradio", { name: "billing 1" })).toBeTruthy();
  expect(screen.getByRole("menuitemradio", { name: "support 2" })).toBeTruthy();
  expect(screen.queryByRole("menuitemradio", { name: /shipping/ })).toBeNull();
  await userEvent.click(screen.getByRole("menuitemradio", { name: "support 2" }));
  const clear = await screen.findByRole("button", { name: "Clear filters" });
  expect(clear.parentElement?.textContent).toMatch(/^2 runs\s*·\s*Clear filters$/);
  expect(within(screen.getByRole("table")).getAllByRole("button")).toHaveLength(2);
});

it("hides the status menu when only one status is available", async () => {
  const api = stubApi();
  api.rows = api.rows.filter(row => row.status === "completed");
  await openList();
  await screen.findByText("All 10 completed");
  expect(screen.queryByRole("button", { name: "All statuses" })).toBeNull();
  expect(screen.getByRole("button", { name: "All agents" })).toBeTruthy();
});

it("restores the status, rows, scroll position and opened row's focus on Back from a run", async () => {
  const api = stubApi("run_prior_1");
  api.run = record("run_prior_1", "failed");
  const user = userEvent.setup();
  await openList();
  await user.click(await screen.findByRole("button", { name: "All statuses" }));
  await user.click(await screen.findByRole("menuitemradio", { name: "Failed 3" }));
  async function filtered() {
    const clear = await screen.findByRole("button", { name: "Clear filters" });
    expect(clear.parentElement?.textContent).toMatch(/^3 runs\s*·\s*Clear filters$/);
    expect(history.state.runsUi.status).toBe("failed");
    expect(screen.getByRole("button", { name: "Failed" })).toBeTruthy();
    const table = within(screen.getByRole("table"));
    expect(table.getAllByRole("button").map(button => button.textContent)).toEqual(["ticket-483", "Kai", email]);
    expect(table.queryByText("Completed")).toBeNull();
    return table.getByRole("button", { name: email });
  }
  const row = await filtered();
  row.closest<HTMLElement>("[data-slot=sheet-body]")!.scrollTop = 183;
  await user.click(row);
  await screen.findByRole("dialog", { name: question });
  expect(location.search).toBe("?run=run_prior_1");
  act(() => history.back());
  const restored = await filtered();
  expect(history.state.drawerPlace).toEqual({ run: "run_prior_1", scroll: 183 });
  await waitFor(() => expect(document.activeElement).toBe(restored));
  expect(restored.closest("[data-slot=sheet-body]")?.scrollTop).toBe(183);
});

it("keeps the end-time filter when the issue list and failed runs are both unavailable", async () => {
  const api = stubApi();
  api.unavailable = true;
  const start = +new Date(2026, 11, 12);
  await openList(`issue=${issue}&since=${start}&until=${now}`);
  await screen.findByText("This list isn't available right now");
  expect(screen.getByRole("button", { name: "Try again" })).toBeTruthy();
  expect(screen.queryByRole("table")).toBeNull();
  await userEvent.click(screen.getByRole("button", { name: "See failed runs in this range" }));
  const filter = new URLSearchParams(new URLSearchParams(location.search).get("runs")!);
  expect(Object.fromEntries(filter)).toEqual({ status: "failed", since: String(start), until: String(now), ended: "true" });
  await screen.findByText("Couldn't load these runs");
  expect(api.runQueries).toHaveLength(0);
  expect(screen.queryByRole("table")).toBeNull();
});

it("clears an empty filter when the matching runs disappear after the menu opens", async () => {
  const api = stubApi();
  const user = userEvent.setup();
  await openList();
  await user.click(await screen.findByRole("button", { name: "All statuses" }));
  const failed = await screen.findByRole("menuitemradio", { name: "Failed 3" });
  api.rows = api.rows.filter(row => row.status === "completed");
  await user.click(failed);
  await screen.findByText("No runs match these filters.");
  expect(screen.queryByRole("table")).toBeNull();
  const clear = screen.getByRole("button", { name: "Clear filters" });
  expect(clear.parentElement?.textContent).toMatch(/^0 runs\s*·\s*Clear filters$/);
  await user.click(clear);
  const table = within(await screen.findByRole("table"));
  expect(table.getAllByText("Completed")).toHaveLength(10);
  expect(screen.getByRole("button", { name: "All statuses" })).toBeTruthy();
  expect(history.state.runsUi).toEqual({ shown: 25 });
});

it("shows the person's email, spend, session and first message for each of their nine runs", async () => {
  stubApi();
  start("issues?person=" + person);
  await screen.findByRole("dialog", { name: email });
  const sessions = within(await screen.findByRole("region", { name: "Their session" }));
  const meta = screen.getByRole("heading", { name: email }).nextElementSibling!;
  expect(meta.textContent).toContain("First seen Dec 8·$0.70 in the last 7 days·usr_8812");
  expect(screen.getAllByRole("term").map(term => [term.textContent, term.nextElementSibling?.textContent]))
    .toEqual([["Sessions", "1"], ["Runs", "9"], ["Failed", "1"], ["Failed along the way", "1"]]);
  expect(sessions.getByText("support")).toBeTruthy();
  expect(sessions.queryByText(/\$/)).toBeNull();
  expect(sessions.getByRole("link", { name: "Open session" }).getAttribute("href")).toBe("/console/sessions/" + session);
  const runs = within(screen.getByRole("region", { name: "Their runs in the last 7 days" }));
  await runs.findByRole("button", { name: `“${question}”` });
  const buttons = runs.getAllByRole("button");
  expect(buttons.map(button => button.textContent)).toEqual(titles.map(title => `“${title}”`));
  expect(buttons.slice(0, 2).map(runMeta)).toEqual(["create_refund failed along the way", "create_refund timed out"]);
  expect(sessions.getByText(`“${question}”`)).toBeTruthy();
  expect(sessions.getByText("Last run 1 hr ago")).toBeTruthy();
  expect(runs.queryByRole("columnheader", { name: "Agent" })).toBeNull();
});

it("breaks spend down by session when a person has more than one", async () => {
  const api = stubApi();
  api.rows = jordan.map((row, i) => i === 8 ? { ...row, agentId: "agt_2", agentKey: "ticket-483" } : row);
  start("issues?person=" + person);
  const sessions = within(await screen.findByRole("region", { name: "Their sessions" }));
  const cards = sessions.getAllByRole("listitem");
  expect(cards).toHaveLength(2);
  expect(cards[0].textContent).toContain("$0.64 in 7 days");
  expect(cards[1].textContent).toContain("$0.06 in 7 days");
});

it("keeps the Usage agent filter on the person's summary and runs", async () => {
  const api = stubApi();
  api.rows = [
    { ...indexed(sample, false), costUsd: 2 },
    { ...indexed("another", true), definitionSlug: "billing", agentId: "agt_2", costUsd: 70 },
  ];
  start("usage?agent=support&person=" + person);
  await screen.findByRole("region", { name: "Their session" });
  const meta = screen.getByRole("heading", { name: email }).nextElementSibling!;
  expect(meta.textContent).toContain("$2.00 in the last 7 days");
  expect(api.runQueries).toHaveLength(0);
  const queries = api.requests.filter(sql => sql.includes("FROM runs r"));
  expect(queries).toHaveLength(2);
  for (const sql of queries) {
    expect(sql).toContain("r.definition_slug = 'support'");
    expect(sql).toContain(`r.user_id = '${person}'`);
    expect(sql).toContain("r.ts >=");
  }
  expect(document.querySelectorAll("[data-run]")).toHaveLength(1);
});

it("counts all 201 runs before Show more follows the cursor to the oldest failed run", async () => {
  const api = stubApi();
  api.rows = Array.from({ length: 201 }, (_, i) => ({ ...indexed("row_" + i, i === 200, false), costUsd: 1 }));
  start("issues?agent=support&person=" + person);
  await screen.findByRole("region", { name: "Their session" });
  expect(screen.getByRole("heading", { name: email }).nextElementSibling!.textContent).toContain("$201.00");
  expect(screen.getAllByRole("term").map(term => term.nextElementSibling?.textContent)).toEqual(["1", "201", "1", "0"]);
  expect(api.runQueries).toHaveLength(2);
  expect(document.querySelectorAll("[data-run]")).toHaveLength(25);
  for (let i = 0; i < 7; i++) fireEvent.click(screen.getByText("Show 25 more"));
  expect(document.querySelectorAll("[data-run]")).toHaveLength(200);
  fireEvent.click(screen.getByText("Show 1 more"));
  await waitFor(() => expect(document.querySelectorAll("[data-run]")).toHaveLength(201));
  expect(document.querySelector('[data-run="row_200"]')).toBeTruthy();
  expect(api.runQueries).toHaveLength(3);
  expect(Object.fromEntries(api.runQueries[2])).toMatchObject({ cursor: "page-200", definitionSlug: "support", userId: person });
  expect(screen.queryByText(/Show .* more/)).toBeNull();
});

it("recounts a truncated summary from complete pages and counts retries on one run once", async () => {
  const api = stubApi();
  api.truncatedSummary = true;
  api.rows = Array.from({ length: 201 }, (_, i) => ({
    ...indexed("row_" + i, i === 1, i === 1 || i === 200), costUsd: 1, toolErrorCount: i === 200 ? 2 : 0,
  }));
  start("issues?person=" + person);
  await screen.findByRole("region", { name: "Their session" });
  expect(screen.getByRole("heading", { name: email }).nextElementSibling!.textContent).toContain("$201.00");
  expect(screen.getAllByRole("term").map(term => term.nextElementSibling?.textContent)).toEqual(["1", "201", "1", "1"]);
});

it("reports a person missing on a 404", async () => {
  stubApi();
  start("issues?person=missing");
  const drawer = await screen.findByRole("dialog", { name: "Person not found" });
  expect(within(drawer).getByText("missing", { selector: "code" })).toBeTruthy();
});
