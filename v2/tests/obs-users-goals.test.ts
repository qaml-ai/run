import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, beforeEach, describe, it, test, type TestContext } from "node:test";
import { fileURLToPath } from "node:url";
import type { unstable_startWorker } from "wrangler";
import { agentBindings } from "./helpers/agent-bindings.ts";
import { CamelRun } from "../sdk/src/index.ts";
import { ROOT_CONVERSATION_ID } from "@earendil-works/pi-durable";
import { enqueueRunReport, isRunReport, RUN_REPORT_SCHEMA, type RunReport } from "../worker/src/pi/run-report-outbox.ts";
import { evaluateToolGoals } from "../worker/src/agent/goal-eval.ts";
import { ensureGoalsSchema, evaluateRunGoalsSync, recordCustomerEventSync, upsertGoal } from "../worker/src/tenant/goals.ts";
import { ensureUsersSchema, linkUserAliases, listUsers, MAX_REBIND_ROWS, observeActorSync, purgeUser,
  unlinkUserAlias } from "../worker/src/tenant/users.ts";
import { applyRunReportsSync } from "../worker/src/tenant/index-run-report.ts";
import type { Tenant } from "../worker/src/tenant/context.ts";
import { indexRunReport, listRuns, summarize } from "../worker/src/tenant/runs-index.ts";
import { parseRunsList, parseRunsSummary, type RunIndexItem } from "../worker/src/runs-observability.ts";
import { nodeSqlStorage } from "./helpers/node-sql.ts";
import { startTestWorker, waitForWorkerHealth } from "./helpers/test-worker.ts";
import { createMcpClient, pkceS256 } from "./helpers/mcp-client.ts";

const slack = "channel:slack:U123";
const customer = "cust_1";
const completed = { kind: "run_status", status: "completed" };
const history = { kind: "tool_call", tool: "history_list" };
const stores = "No history stores are attached to this agent.";
function conditions(path: string, value: string) {
  return [
    { path, op: "eq" as const, value },
    { path, op: "contains" as const, value: value.slice(1, 4) },
    { path, op: "exists" as const },
  ];
}
const conditional = { ...history, argConditions: conditions("scope", "stores"), outputConditions: conditions("text", stores) };
const purchase = { kind: "customer_event", event: "paid", windowMs: 60_000, propertyConditions: conditions("plan", "premium") };
const properties = { plan: "premium" };

function database(t: TestContext) {
  const sql = nodeSqlStorage();
  t.after(() => sql.db.close());
  const runtime = readFileSync(new URL("../worker/src/tenant/runtime.ts", import.meta.url), "utf8");
  sql.exec(runtime.match(/CREATE TABLE IF NOT EXISTS runs_index [\s\S]+?WITHOUT ROWID/)![0]);
  sql.exec(runtime.match(/CREATE TABLE IF NOT EXISTS agent_actors_daily [\s\S]+?;/)![0]);
  sql.db.exec(`
    CREATE TABLE agents_index (id TEXT PRIMARY KEY, agent_key TEXT);
    CREATE TABLE admission_events (actor TEXT);
    CREATE TABLE admission_queue (actor TEXT);
    INSERT INTO agents_index VALUES ('a','shop');
    ALTER TABLE runs_index ADD COLUMN actor TEXT NOT NULL DEFAULT '';
    ALTER TABLE runs_index ADD COLUMN user_id TEXT NOT NULL DEFAULT '';
    ALTER TABLE runs_index ADD COLUMN goal_hits_json TEXT NOT NULL DEFAULT '[]';
  `);
  ensureUsersSchema(sql);
  ensureGoalsSchema(sql);
  return sql;
}

function observe(sql: SqlStorage, actor: string, at: number, extra: Partial<RunReport> = {}) {
  const report = { runId: String(at), actor, seq: 1, at, status: "completed" as const, ...extra };
  const owner = observeActorSync(sql, actor, at, at);
  assert.ok(indexRunReport(sql, "a", report, null, null, at, actor, owner));
  return evaluateRunGoalsSync(sql, "a", "shop", report, actor, owner, at);
}

test("run_indexed sends the stored title and only session-approved handoffs once", t => {
  const sql = database(t);
  sql.db.exec(`ALTER TABLE agents_index ADD COLUMN v3_handoff_tools TEXT DEFAULT '["transfer"]';
    ALTER TABLE agents_index ADD COLUMN last_run_id TEXT;
    ALTER TABLE agents_index ADD COLUMN last_run_status TEXT;
    ALTER TABLE agents_index ADD COLUMN last_run_at INTEGER;
    ALTER TABLE agents_index ADD COLUMN last_run_error_code TEXT;
    ALTER TABLE agents_index ADD COLUMN last_run_provider_error TEXT;
    ALTER TABLE agents_index ADD COLUMN last_run_seq INTEGER DEFAULT 0;
    ALTER TABLE agents_index ADD COLUMN updated_at INTEGER;`);
  const records: Record<string, unknown>[] = [];
  const tenant = { ctx: { storage: { sql } }, env: {
    ANALYTICS_PIPELINE_ENABLED: "true",
    ANALYTICS_PIPELINE: { async send(rows: typeof records) { records.push(...rows); } },
  } } as unknown as Tenant;
  const report = { runId: "r", status: "completed" as const, at: 2, endedAt: 2, seq: 2,
    terminalHandoff: { tool: "transfer", callId: "c", at: 2 } };
  applyRunReportsSync(tenant, "ours", "a", [
    { runId: "r", status: "running", at: 1, seq: 1, title: "Help\nme@example.org \u009bA\u202eB\u2066C\u2067D\u2068E\u2069F cr_live_dummy" },
    report, report, { ...report, runId: "other", terminalHandoff: { ...report.terminalHandoff, tool: "other" } },
  ], undefined)();
  assert.deepEqual(records.map(r => [r.event, r.event_name, r.event_properties]), [
    ["run_indexed", "handoff", "Help [redacted]  A B C D E F [redacted]"], ["run_indexed", "standard", ""],
  ]);
});

test("terminal outbox preserves typed evidence and evaluates only successful calls and the last verdict", async t => {
  const sql = database(t);
  sql.exec(RUN_REPORT_SCHEMA);
  sql.db.exec(`
    CREATE TABLE config(id INTEGER PRIMARY KEY, config_json TEXT);
    INSERT INTO config VALUES(1,'{"model":"mock/default"}');
    CREATE TABLE runs(id TEXT PRIMARY KEY, actor TEXT, started_at INTEGER, ended_at INTEGER, outcome_json TEXT,
      tool_calls_json TEXT, usage_json TEXT, files_changed_json TEXT, batched_into TEXT, error_json TEXT,
      billing_model TEXT, config_hash TEXT, baseline_entry_id INTEGER);
    CREATE TABLE codemode_nested_calls(call_id TEXT, name TEXT, args_json TEXT, output_text TEXT, is_error INTEGER);
    INSERT INTO codemode_nested_calls VALUES ('c','history_list','{"scope":"stores"}','${stores}',0);
  `);
  sql.exec("INSERT INTO runs VALUES ('r',?,1,2,?,?,'{}','[]',NULL,NULL,NULL,'hash',0)", slack,
    JSON.stringify({ id: "review", evaluations: [{ result: "needs_revision" }, { result: "satisfied" }] }),
    JSON.stringify([{ id: "c", name: "history_list", ok: true }, { name: "other", ok: false }]));
  assert.ok(enqueueRunReport(sql, "r", 2, "run_completed", 2, null));
  const report = JSON.parse(sql.exec<{ meta_json: string }>("SELECT meta_json FROM run_reports").one().meta_json);
  assert.ok(Array.isArray(report.succeededTools));
  assert.deepEqual(report.failedTools, ["other"]);
  assert.deepEqual([report.actor, report.outcomeId, report.outcomeResult, report.succeededTools, report.model],
    [slack, "review", "satisfied", ["history_list"], "mock/default"]);
  const terminal = { ...report, runId: "r", status: "completed", seq: 2, at: 2 };
  assert.ok(isRunReport(terminal));
  for (const [slug, matcher] of Object.entries({ done: completed, tool: history, evidence: conditional,
    graded: { kind: "rubric_outcome" }, review: { kind: "rubric_outcome", outcomeId: "review" } })) {
    upsertGoal(sql, slug, { matcher });
  }
  const { newHits, pendingToolGoals } = observe(sql, slack, 2, terminal);
  const combined = listRuns(sql, parseRunsList({ actor: slack, tool: "other", goal: "tool" }));
  assert.deepEqual(combined.runs.map(r => [r.runId, r.userId, r.failedTools]), [["r", slack, ["other"]]]);
  assert.deepEqual(newHits.map(h => [h.goalSlug, h.source]),
    [["done", "runtime"], ["graded", "model"], ["review", "model"], ["tool", "runtime"]]);
  const agent = { ensureSql() {}, ctx: { storage: { sql } } } as unknown as Parameters<typeof evaluateToolGoals>[0];
  const evaluate = () => evaluateToolGoals(agent, "r", pendingToolGoals[0]!.specs);
  assert.deepEqual(await evaluate(), { matchedSlugs: ["evidence"] });
  sql.exec("UPDATE codemode_nested_calls SET output_text = 'other'");
  assert.deepEqual(await evaluate(), { matchedSlugs: [] });
  sql.exec("UPDATE codemode_nested_calls SET output_text = ?, args_json = '{}'", stores);
  assert.deepEqual(await evaluate(), { matchedSlugs: [] });
  for (const outcomeResult of ["failed", "needs_revision"]) {
    const hits = observe(sql, slack, 4, { runId: outcomeResult, outcomeId: "review", outcomeResult });
    assert.deepEqual(hits.newHits.map(h => h.goalSlug), ["done"]);
  }
  assert.deepEqual(observe(sql, slack, 3, { outcomeId: "other", outcomeResult: "satisfied" }).newHits.map(h => h.goalSlug),
    ["done", "graded"]);
});

test("evaluateToolGoals inspects direct Pi assistant and pi.tool-result transcript entries without codemode", async t => {
  const sql = nodeSqlStorage();
  t.after(() => sql.db.close());
  sql.db.exec(`
    CREATE TABLE runs(id TEXT PRIMARY KEY, tool_calls_json TEXT, baseline_entry_id INTEGER);
    CREATE TABLE pi_entries(id INTEGER PRIMARY KEY, conversation_id INTEGER, kind TEXT, record TEXT);
    CREATE TABLE pi_entry_meta(entry_id INTEGER, run_id TEXT);
    INSERT INTO runs VALUES ('prev','[]',NULL);
  `);
  const directCall = { type: "toolCall", id: "call_1", name: "memory_read", arguments: { path: "/orders/o1.md" } };
  const resultPayload = { found: true, path: "/orders/o1.md", content: "order-paid-42" };
  sql.exec("INSERT INTO runs(id, tool_calls_json, baseline_entry_id) VALUES ('r2', ?, NULL)",
    JSON.stringify([{ id: "call_1", name: "memory_read", ok: true }]));
  // Include an earlier unrelated run's camelrun.user entry to verify baseline null scanning continues to r2.
  sql.exec("INSERT INTO pi_entries VALUES (1, ?, 'camelrun.user', ?)", ROOT_CONVERSATION_ID,
    JSON.stringify({ kind: "camelrun.user", data: { runId: "prev" } }));
  sql.exec("INSERT INTO pi_entries VALUES (2, ?, 'camelrun.user', ?)", ROOT_CONVERSATION_ID,
    JSON.stringify({ kind: "camelrun.user", data: { runId: "r2" } }));
  sql.exec("INSERT INTO pi_entries VALUES (3, ?, 'pi.assistant', ?)", ROOT_CONVERSATION_ID,
    JSON.stringify({ kind: "pi.assistant", model: [{ role: "assistant", content: [directCall] }] }));
  sql.exec("INSERT INTO pi_entries VALUES (4, ?, 'pi.tool-result', ?)", ROOT_CONVERSATION_ID,
    JSON.stringify({
      kind: "pi.tool-result",
      model: [{ role: "toolResult", toolCallId: "call_1", content: [{ type: "text", text: JSON.stringify(resultPayload) }] }],
    }));
  sql.exec("INSERT INTO pi_entry_meta VALUES (2, 'r2'), (3, 'r2'), (4, 'r2')");
  const agent = { ensureSql() {}, ctx: { storage: { sql } } } as unknown as Parameters<typeof evaluateToolGoals>[0];
  const res = await evaluateToolGoals(agent, "r2", [
    { slug: "hit", matcher: {
      kind: "tool_call", tool: "memory_read",
      argConditions: conditions("path", "/orders/o1.md"),
      outputConditions: conditions("content", "order-paid-42"),
    } },
    { slug: "wrong-out", matcher: {
      kind: "tool_call", tool: "memory_read",
      outputConditions: [{ path: "content", op: "eq", value: "other" }],
    } },
  ]);
  assert.deepEqual(res, { matchedSlugs: ["hit"] });
});

test("actor observations tolerate out-of-order delivery, reassign both bounds, and purge all linked tables", t => {
  const sql = database(t);
  upsertGoal(sql, "done", { matcher: completed });
  for (const [actor, at] of [[slack, 90], [slack, 10], [customer, 40], ["other", 50]] as const) {
    observe(sql, actor, at);
    sql.exec("INSERT OR IGNORE INTO agent_actors_daily VALUES ('day','a',?)", actor);
    recordCustomerEventSync(sql, { actor, name: "visit", timestamp: at });
  }
  assert.deepEqual(listRuns(sql, parseRunsList({})).runs.map(r => [r.actor, r.userId]),
    [[slack, slack], ["other", "other"], [customer, customer], [slack, slack]]);
  const bounds = () => listUsers(sql).users.map(u => [u.userId, u.firstSeen, u.lastSeen]);
  assert.deepEqual(bounds(), [[slack, 10, 90], ["other", 50, 50], [customer, 40, 40]]);
  linkUserAliases(sql, customer, [slack]);
  assert.deepEqual(bounds(), [[customer, 10, 90], ["other", 50, 50]]);
  linkUserAliases(sql, "other", [slack]);
  assert.deepEqual(bounds(), [["other", 10, 90], [customer, 40, 40]]);
  unlinkUserAlias(sql, "other", slack);
  linkUserAliases(sql, customer, [slack]);
  assert.deepEqual(sql.exec("SELECT first_seen,last_seen FROM obs_actors WHERE actor=?", slack).toArray().map(Object.values), [[10, 90]]);
  assert.deepEqual(purgeUser(sql, slack), { purged: true, userId: customer, deletedRuns: 3, deletedEvents: 3,
    aliasesPurged: 1, deletedDailyActors: 2, deletedGoalHits: 3 });
  for (const table of ["runs_index", "obs_events", "obs_run_goal_hits", "agent_actors_daily", "obs_actors", "obs_users"]) {
    assert.deepEqual(sql.exec(`SELECT ${table === "obs_users" ? "user_id" : "actor"} FROM ${table}`).toArray().map(Object.values),
      [["other"]], table);
  }
  assert.deepEqual(sql.exec("SELECT * FROM obs_user_aliases").toArray(), []);
});

test("bounded rebinding leaves stale rows but every live query follows the current owner in both directions", t => {
  const sql = database(t);
  assert.equal(MAX_REBIND_ROWS, 5000);
  upsertGoal(sql, "done", { matcher: completed });
  observe(sql, slack, 1);
  sql.db.exec(`WITH RECURSIVE ids(n) AS (VALUES(2) UNION ALL SELECT n+1 FROM ids WHERE n < 5002)
    INSERT INTO runs_index(run_id,agent_id,status,started_at,updated_at,actor,user_id)
    SELECT 'r'||n,'a','completed',n,n,'${slack}','${slack}' FROM ids`);
  function check(owner: string, n: number) {
    const summary = summarize(sql, parseRunsSummary({ since: 0, groupBy: "userId", goal: "done" }));
    assert.deepEqual(summary.groups.map(g => [g.key, g.runs, g.conversion?.convertedUsers]), [[owner, n, 1]]);
    const users = listUsers(sql, { goal: "done", goalHit: true }).users;
    assert.deepEqual(users.map(u => [u.userId, u.firstConvertedAt]), [[owner, 1]]);
    let cursor: string | null = null;
    const ids = new Set<string>();
    do {
      const page = listRuns(sql, parseRunsList({ userId: owner, limit: 200, cursor: cursor ?? undefined }));
      for (const r of page.runs) {
        assert.equal(r.userId, owner);
        ids.add(r.runId);
      }
      cursor = page.nextCursor;
    } while (cursor);
    assert.equal(ids.size, n);
  }
  const link = linkUserAliases(sql, customer, [slack]);
  assert.deepEqual([link.rebindTruncated, link.reboundRows], [true, MAX_REBIND_ROWS]);
  check(customer, 5002);
  // Additional activity makes unlink exceed the bound too, including a stale conversion.
  observe(sql, slack, 5003);
  const unlink = unlinkUserAlias(sql, customer, slack);
  assert.deepEqual([unlink.rebindTruncated, unlink.reboundRows], [true, MAX_REBIND_ROWS]);
  check(slack, 5003);
  // Purging customer after an overflowed unlink must leave slack's stale-user_id rows untouched.
  assert.equal(purgeUser(sql, customer).deletedRuns, 0);
  check(slack, 5003);
});

test("event windows include the boundary and early explicit events catch up exactly once", t => {
  const sql = database(t);
  upsertGoal(sql, "sale", { matcher: purchase, agent: "shop" });
  const event = { name: "paid", actor: customer, properties, timestamp: 60010 };
  recordCustomerEventSync(sql, { ...event, runId: "early" });
  const early = observe(sql, customer, 5, { runId: "early" });
  assert.deepEqual(early.newHits.map(h => [h.runId, h.source]), [["early", "customer"]]);
  assert.equal(observe(sql, customer, 5, { runId: "early" }).newHits.length, 0);
  linkUserAliases(sql, customer, [slack]);
  observe(sql, slack, 10);
  for (const change of [{ timestamp: 60011 }, { agent: "other" }, { properties: { plan: "free" } }]) {
    assert.deepEqual(recordCustomerEventSync(sql, { ...event, ...change }).goalHits, []);
  }
  assert.deepEqual(recordCustomerEventSync(sql, event).goalHits.map(h => h.runId), ["10"]);
});

const ADMIN_SECRET = randomBytes(32).toString("hex");
const VAULT_SECRET = randomBytes(32).toString("hex");
type Json = Record<string, any>;
describe("users, goals and events in workerd", { timeout: 240_000 }, () => {
  let tempDir = "";
  let worker: Awaited<ReturnType<typeof unstable_startWorker>> | undefined;
  let base = "";
  let key = "";
  let tenantId = "";
  async function api(method: string, path: string, body?: unknown, auth = key) {
    const res = await fetch(`${base}${path}`, {
      method,
      headers: { authorization: `Bearer ${auth}`, ...(body !== undefined ? { "content-type": "application/json" } : {}) },
      ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
    });
    const text = await res.text();
    return { status: res.status, json: (text ? JSON.parse(text) : {}) as Record<string, any> };
  }

  const { call, rpc } = createMcpClient({
    send: (init) => fetch(`${base}/mcp`, { method: "POST", ...init }),
    defaultBearer: () => key,
  });

  before(async () => {
    tempDir = mkdtempSync(join(tmpdir(), "camelrun-runs-index-"));
    const config = join(tempDir, "wrangler.json");
    writeFileSync(config, JSON.stringify({
      name: "camelrun-obs-users-goals-test",
      main: fileURLToPath(new URL("./fixtures/runs-observability-worker.ts", import.meta.url)),
      compatibility_date: "2026-11-05",
      compatibility_flags: ["nodejs_compat", "enhanced_error_serialization"],
      vars: { DURABLE_TASK_ENGINE: "cloudflare_workflows", ADMIN_SECRET, VAULT_SECRET, CAMELFS_URL: "", DEFAULT_MODEL: "mock/default" },
      ...agentBindings({ lineage: true, buckets: true, codemode: true }),
    }));
    worker = await startTestWorker({ config, dev: { persist: false, logLevel: "none", inspector: false } });
    base = (await worker.url).origin;
    await waitForWorkerHealth(base);
  });

  function tenant() {
    return CamelRun.createTenant({ baseUrl: base, adminKey: ADMIN_SECRET, name: "obs-" + crypto.randomUUID(), initialCreditsUsd: 25 });
  }

  beforeEach(async () => {
    ({ apiKey: key, tenantId } = await tenant());
  });

  after(async () => {
    await worker?.dispose();
    if (tempDir) rmSync(tempDir, { recursive: true, force: true });
  });

  async function read(path: string, auth = key) {
    const res = await api("GET", path, undefined, auth);
    assert.equal(res.status, 200);
    return res.json;
  }

  async function eventually(path: string, ready: (runs: RunIndexItem[]) => boolean) {
    const deadline = Date.now() + 30_000;
    do {
      const { runs } = await read(path);
      if (ready(runs)) return runs as RunIndexItem[];
      await new Promise(resolve => setTimeout(resolve, 100));
    } while (Date.now() < deadline);
    throw new Error("Run index did not converge");
  }

  async function mintOAuthToken(): Promise<string> {
    const redirectUri = "https://claude.ai/api/mcp/auth_callback";
    const regRes = await fetch(`${base}/oauth/register`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        client_name: "Test MCP Client",
        redirect_uris: [redirectUri],
        grant_types: ["authorization_code", "refresh_token"],
        response_types: ["code"],
        token_endpoint_auth_method: "none",
      }),
    });
    assert.equal(regRes.status, 201);
    const client = (await regRes.json()) as { client_id: string };

    const codeVerifier = randomBytes(48).toString("base64url");
    const authParams = new URLSearchParams({
      client_id: client.client_id,
      redirect_uri: redirectUri,
      response_type: "code",
      code_challenge: pkceS256(codeVerifier),
      code_challenge_method: "S256",
      state: "st-mem-1",
      scope: "agents mcp",
    });

    const sessionHeader = JSON.stringify({
      tenantId: tenantId,
      email: "mcp-oauth@example.com",
      login: "mcp-oauth",
      name: "MCP OAuth",
      provider: "github",
    });
    const consentRes = await fetch(`${base}/oauth/authorize?${authParams.toString()}`, {
      headers: {
        "x-admin-key": ADMIN_SECRET,
        "x-oauth-session": sessionHeader,
      },
      redirect: "manual",
    });
    assert.equal(consentRes.status, 200);
    const html = await consentRes.text();
    const csrfToken = /name="csrf_token"\s+value="([^"]+)"/.exec(html)?.[1];
    assert.ok(csrfToken, "expected csrf_token");
    const csrfCookie = /cr_oauth_csrf=([^;]+)/.exec(consentRes.headers.get("set-cookie") ?? "")?.[1];
    assert.ok(csrfCookie, "expected csrf cookie");

    const approveBody = new URLSearchParams(authParams);
    approveBody.set("decision", "allow");
    approveBody.set("csrf_token", csrfToken);
    const approveRes = await fetch(`${base}/oauth/authorize`, {
      method: "POST",
      headers: {
        "content-type": "application/x-www-form-urlencoded",
        origin: base,
        cookie: `cr_oauth_csrf=${csrfCookie}`,
        "x-admin-key": ADMIN_SECRET,
        "x-oauth-session": sessionHeader,
      },
      body: approveBody.toString(),
      redirect: "manual",
    });
    assert.equal(approveRes.status, 302);
    const code = new URL(approveRes.headers.get("location")!).searchParams.get("code");
    assert.ok(code, "expected auth code");

    const tokenRes = await fetch(`${base}/oauth/token`, {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({
        grant_type: "authorization_code",
        client_id: client.client_id,
        code,
        redirect_uri: redirectUri,
        code_verifier: codeVerifier,
      }).toString(),
    });
    assert.equal(tokenRes.status, 200);
    const tokJson = (await tokenRes.json()) as { access_token: string };
    assert.ok(tokJson.access_token.startsWith("aro_"));
    return tokJson.access_token;
  }

  async function request(method: string, path: string, status: number, body?: unknown, auth = key) {
    const res = await api(method, path, body, auth);
    assert.equal(res.status, status, method + " " + path + " " + (res.json.error?.code ?? ""));
    return res.json;
  }

  async function tool(name: string, args: Json, auth = key) {
    const result = await call(name, args, auth);
    assert.equal(result.isError, false, name);
    assert.ok(Buffer.byteLength(result.text) <= 40_000);
    return result.json;
  }

  const agentPath = "/v2/agents/shop";
  const agent = (name = "shop") => request("PUT", "/v2/agents/" + name, 201, { model: "mock/default" });
  const goal = (slug: string, matcher: Json, agent?: string) =>
    request("PUT", "/v2/goals/" + slug, 201, { matcher, agent });
  const link = (user: string, ...aliases: string[]) => request("POST", "/v2/users/" + user + "/aliases", 200, { aliases });
  const event = (body: Json) => request("POST", "/v2/events", 201, body);
  const user = (id: string) => read("/v2/users/" + id);
  async function run(actor: string, body: Json = {}, name = "shop") {
    const res = await api("POST", "/v2/agents/" + name + "/runs", { prompt: "hello", wait: true, actor, ...body });
    assert.equal(res.status, 200);
    assert.equal(res.json.status, body.maxSteps ? "failed" : "completed", res.json.error?.code);
    const rows = await eventually("/v2/runs", rs => rs.some(r => r.runId === res.json.id && r.status === res.json.status));
    return rows.find(r => r.runId === res.json.id)!;
  }

  function query(path: string, args: Json) {
    return read(path + "?" + new URLSearchParams(args));
  }

  it("moves observed aliases, rejects cycles and chains, and restores standalone bounds on unlink", async () => {
    for (const [actor, timestamp] of [[slack, 1], [slack, 9], [customer, 4], ["other", 5]]) {
      await event({ name: "visit", actor, timestamp });
    }
    const bounds = async (id: string, first: number, last: number) => {
      const u = await user(id);
      assert.deepEqual([u.firstSeen, u.lastSeen], [first, last]);
    };
    await link(customer, slack, "web");
    assert.deepEqual((await user(customer)).aliases, [slack, "web"]);
    assert.deepEqual((await read("/v2/users")).users.map((u: Json) => u.userId), [customer, "other"]);
    assert.equal((await user(slack)).resolvedFromAlias, slack);
    assert.equal((await user(slack)).userId, customer);
    await bounds(customer, 1, 9);
    await request("POST", "/v2/users/web/aliases", 400, { aliases: ["web"] });
    for (const [owner, alias] of [["web", customer], ["web", "another"], ["other", customer]]) {
      const res = await request("POST", "/v2/users/" + owner + "/aliases", 409, { aliases: [alias] });
      assert.equal(res.error.code, "conflict");
    }
    await link("other", slack);
    await bounds(customer, 4, 4);
    await bounds("other", 1, 9);
    await request("DELETE", "/v2/users/other/aliases/" + slack, 200);
    await bounds("other", 5, 5);
    await bounds(slack, 1, 9);
    assert.equal((await user(slack)).userId, slack);
    assert.equal((await tool("users_read", { action: "get", userId: "web" })).userId, customer);
    await tool("users_write", { action: "unlink", userId: customer, alias: "web" });
    assert.deepEqual((await user(customer)).aliases, []);
  });

  it("enforces declarative matchers, CRUD and the 50 distinct goal limit", async () => {
    const invalid = [
      ...["code", "script", "expr", "fn", "regex"].flatMap(k => [{ [k]: "x" }, { ...completed, [k]: "x" }]),
      ...["__proto__.x", "constructor.y", "a.prototype"].map(path => ({ ...history, argConditions: [{ path, op: "exists" }] })),
      { ...purchase, propertyConditions: Array(6).fill({ path: "plan", op: "exists" }) },
      { ...history, argConditions: Array(5).fill({ path: "x", op: "eq", value: "界".repeat(150) }) },
      ...[59999, 2592000001, 60000.5, "60000"].map(windowMs => ({ ...purchase, windowMs })),
    ];
    for (const matcher of invalid) {
      assert.equal((await request("PUT", "/v2/goals/bad", 400, { matcher })).error.code, "invalid_goal");
    }
    assert.equal((await request("PUT", "/v2/goals/Bad!", 400, { matcher: completed })).error.code, "invalid_goal");
    const set = await tool("goals_write", { action: "set", slug: "done", matcher: completed });
    assert.deepEqual(await read("/v2/goals/done"), set.goal);
    assert.deepEqual(await tool("goals_read", { action: "get", slug: "done" }), set.goal);
    assert.deepEqual(await tool("goals_read", { action: "list" }), { goals: [set.goal] });
    assert.equal((await tool("goals_write", { action: "delete", slug: "done" })).deleted, true);
    await request("GET", "/v2/goals/done", 404);
    for (let i = 0; i < 50; i++) await goal("g" + i, completed);
    assert.equal((await read("/v2/goals")).goals.length, 50);
    assert.equal((await request("PUT", "/v2/goals/g50", 409, { matcher: completed })).error.code, "goal_limit_reached");
    assert.equal((await request("PUT", "/v2/goals/g0", 200, { matcher: history })).goal.matcher.tool, "history_list");
    assert.equal((await request("DELETE", "/v2/goals/g0", 200)).deleted, true);
    await goal("g50", completed);
  });

  it("evaluates real tool arguments and output off-path and grades a mock run", async () => {
    await agent();
    // The mock provider invokes history through codemode. Match the top-level call
    // and its real output, which includes a variable wall-clock duration.
    const code = 'return "converted";';
    const script = { kind: "tool_call", tool: "codemode" };
    await goal("tool", script);
    await goal("evidence", { ...script, argConditions: conditions("code", code),
      outputConditions: [{ path: "text", op: "contains", value: "converted" }, { path: "text", op: "exists" }] });
    await goal("wrong-output", { ...script, outputConditions: [{ path: "text", op: "eq", value: "wrong" }] });
    await goal("review", { kind: "rubric_outcome", outcomeId: "check" });
    const execute = (code: string) => run(slack, { prompt: `[CALL:codemode(${JSON.stringify({ code })})]` });
    const matching = await execute(code);
    const other = await execute('return "different";');
    const wrongId = await run(customer, { outcome: {
      id: "other", description: "Say hello", rubric: '[JSON:{"result":"satisfied","explanation":"Greeting present"}]',
    } });
    assert.deepEqual(wrongId.goals, []);
    const graded = await run(customer, { outcome: {
      id: "check", description: "Say hello", rubric: '[JSON:{"result":"satisfied","explanation":"Greeting present"}]',
    } });
    assert.deepEqual(graded.goals.map(g => [g.goal, g.source]), [["review", "model"]]);
    assert.deepEqual(other.goals.map(g => [g.goal, g.source]), [["tool", "runtime"]]);
    const rows = await eventually("/v2/runs?goal=evidence", rs => rs.length > 0);
    assert.deepEqual(rows.map(r => r.runId), [matching.runId]);
    assert.deepEqual(rows[0]!.goals.map(g => [g.goal, g.source]), [["evidence", "runtime"], ["tool", "runtime"]]);

    // Also test a direct, non-codemode Pi tool call (memory_read) whose arguments and output live only in pi_entries.
    const store = await request("POST", "/v2/memory-stores", 201, { name: "orders" });
    const storeId = store.store.id as string;
    await request("POST", `/v2/memory-stores/${storeId}/memories`, 201, { path: "/orders/o1.md", content: "order-paid-42" });
    await request("POST", `/v2/memory-stores/${storeId}/memories`, 201, { path: "/orders/o2.md", content: "order-pending-99" });
    await request("PUT", "/v2/agents/direct-tool", 201, {
      model: "mock/default",
      memoryStores: [{ storeId, access: "read_only" }],
    });
    const directRead = { kind: "tool_call", tool: "memory_read" };
    await goal("direct-match", {
      ...directRead,
      argConditions: conditions("path", "/orders/o1.md"),
      outputConditions: conditions("content", "order-paid-42"),
    }, "direct-tool");
    await goal("direct-o2", {
      ...directRead,
      argConditions: [{ path: "path", op: "eq", value: "/orders/o2.md" }],
      outputConditions: [{ path: "content", op: "eq", value: "order-pending-99" }],
    }, "direct-tool");
    await goal("direct-wrong", {
      ...directRead,
      outputConditions: [{ path: "content", op: "eq", value: "wrong-output" }],
    }, "direct-tool");
    const directMiss = await run(customer, { prompt: '[CALL:memory_read({"path":"/orders/o2.md"})]' }, "direct-tool");
    const directHit = await run(customer, { prompt: '[CALL:memory_read({"path":"/orders/o1.md"})]' }, "direct-tool");
    const [o1Row] = await eventually("/v2/runs?goal=direct-match", rs => rs.length === 1);
    const [o2Row] = await eventually("/v2/runs?goal=direct-o2", rs => rs.length === 1);
    assert.equal(o1Row!.runId, directHit.runId);
    assert.equal(o2Row!.runId, directMiss.runId);
    assert.deepEqual(o1Row!.goals, [{ goal: "direct-match", source: "runtime", at: o1Row!.goals[0]!.at }]);
    assert.deepEqual(o2Row!.goals, [{ goal: "direct-o2", source: "runtime", at: o2Row!.goals[0]!.at }]);
    assert.deepEqual((await read("/v2/runs?goal=direct-wrong")).runs, []);
  });

  it("filters runs and computes scoped conversions by agent, configuration, UTC day, actor and owner", async () => {
    const shop = await agent();
    await agent("outside");
    await goal("done", completed, "shop");
    await link(customer, slack);
    await event({ actor: "old", name: "joined", timestamp: 1 });
    const hit = await run(slack, { prompt: "hello [COST:0.01]" });
    const fail = await run(customer, { prompt: '[CALL:history_list({"scope":"stores"})]', maxSteps: 1 });
    assert.ok(fail.toolErrorCount > 0);
    const miss = await run("old", { prompt: "[CALL:history_list({})]", maxSteps: 1 });
    const outside = await run("visitor", {}, "outside");
    const rows = [hit, fail, miss, outside];
    const owner = await user(customer);
    assert.deepEqual([hit.actor, hit.userId, fail.actor, fail.userId, miss.userId], [slack, customer, customer, customer, "old"]);
    assert.equal(new URL(hit.consoleUrl!).pathname, "/console/agents/" + shop.id + "/runs");
    assert.ok(hit.costUsd > 0);
    const until = outside.startedAt;
    const since = hit.startedAt;
    const timeRange = { since, untilExclusive: until + 1 };
    const runScope = { tenantId, timeRange, halfOpen: true, since: new Date(since).toISOString(),
      until: new Date(until + 1).toISOString() };
    const ids = (runs: RunIndexItem[]) => runs.map(r => r.runId).sort();
    for (const [filters, expected] of [
      [{ actor: slack }, [hit]], [{ userId: customer }, [hit, fail]], [{ goal: "done" }, [hit]],
      [{ goal: "done", goalHit: true }, [hit]], [{ goal: "done", goalHit: false }, [fail, miss, outside]],
      [{ userFirstSeenSince: owner.firstSeen }, [hit, fail, outside]], [{ userFirstSeenUntil: 1 }, [miss]],
    ] as [Json, RunIndexItem[]][]) {
      const args = { since, until, ...filters };
      for (const page of [await query("/v2/runs", args), await tool("query_runs", args)]) {
        assert.deepEqual(ids(page.runs), ids(expected));
        assert.deepEqual(page.scope, { ...runScope, filters });
        assert.deepEqual([page.count, page.truncated], [expected.length, false]);
        for (const r of page.runs) assert.equal(new URL(r.consoleUrl).pathname, "/console/agents/" + r.agentId + "/runs");
      }
    }
    assert.deepEqual(ids((await read("/v2/runs?user=" + customer)).runs), ids([hit, fail]));
    const limited = await tool("query_runs", { limit: 1 });
    assert.deepEqual([limited.count, limited.truncated, !!limited.nextCursor], [1, true, true]);

    function checkStats(g: Json, included: RunIndexItem[]) {
      const eligible = included.filter(r => r.agentId === shop.id);
      const converted = Number(included.includes(hit));
      const users = new Set(eligible.map(r => r.userId)).size;
      assert.deepEqual(g.conversion, { goal: "done", eligibleRuns: eligible.length, convertedRuns: converted,
        runConversionRate: converted / (eligible.length || 1), eligibleUsers: users, convertedUsers: converted,
        userConversionRate: converted / (users || 1), hitsBySource: { runtime: converted, customer: 0, model: 0, unknown: 0 } });
      assert.equal(g.runs, included.length);
      assert.equal(g.failed, included.filter(r => r.status === "failed").length);
      assert.equal(g.distinctActors, new Set(included.map(r => r.actor)).size);
      assert.equal(g.distinctUsers, new Set(included.map(r => r.userId)).size);
      assert.equal(g.toolErrors, included.reduce((sum, r) => sum + r.toolErrorCount, 0));
      assert.ok(Math.abs(g.costUsd - included.reduce((sum, r) => sum + r.costUsd, 0)) < 1e-9);
    }
    for (const groupBy of ["agent", "configHash", "day", "actor", "userId"] as const) {
      const args = { groupBy, goal: "done", since, until };
      const groupKey = (r: RunIndexItem) => groupBy === "day" ? new Date(r.startedAt).toISOString().slice(0, 10) :
        groupBy === "agent" ? r.agentId : r[groupBy];
      const keys = new Set(rows.map(groupKey));
      for (const result of [await query("/v2/runs/summary", args), await tool("summarize_runs", args)]) {
        assert.deepEqual(result.scope, { ...runScope, filters: { goal: "done" }, groupBy });
        assert.deepEqual(result.counts, { matchedRuns: 4, failedRuns: 2, distinctUsers: 3, goalHits: 1,
          groupsReturned: keys.size, groupsTotal: keys.size });
        checkStats(result.totals, rows);
        assert.deepEqual(new Set(result.groups.map((g: Json) => g.key)), keys);
        for (const g of result.groups) {
          checkStats(g, rows.filter(r => groupKey(r) === g.key));
          if (groupBy === "userId") {
            const u = await user(g.key);
            assert.deepEqual([g.firstSeen, g.lastSeen, g.aliasCount], [u.firstSeen, u.lastSeen, u.aliases.length]);
          }
        }
      }
    }
    const cohort = await query("/v2/runs/summary", { userFirstSeenSince: owner.firstSeen, goal: "done" });
    checkStats(cohort.totals, [hit, fail, outside]);
    const users = await query("/v2/users", { firstSeenSince: owner.firstSeen, goal: "done" });
    assert.deepEqual(users.users.map((u: Json) => [u.userId, u.converted, u.firstConvertedAt]),
      [["visitor", false, null], [customer, true, hit.goals[0]!.at]]);
  });

  it("catches an explicit event on the terminal report when attribution was unavailable at ingestion", async () => {
    await agent();
    const pending = await api("POST", agentPath + "/runs", { actor: slack, prompt: "[DELAY:4000] hello", wait: false });
    const runId = pending.json.id;
    assert.ok(runId);
    const e = await event({ actor: slack, name: "paid", properties, runId });
    assert.deepEqual(e.goalHits, []);
    await goal("sale", purchase);
    assert.equal((await read(agentPath + "/runs/" + runId)).status, "running");
    const [row] = await eventually("/v2/runs", rs => rs.some(r => r.runId === runId && r.status === "completed"));
    assert.deepEqual(row!.goals, [{ goal: "sale", source: "customer", at: e.event.timestamp }]);
  });

  it("deduplicates events, attributes across aliases and emits v7 records through both DOs", async () => {
    await agent();
    await goal("done", completed);
    await goal("sale", purchase, "shop");
    await link(customer, slack);
    const first = await run(slack);
    const second = await run(customer);
    const at = second.endedAt!;
    const input = { name: "paid", actor: slack, agent: "shop", timestamp: at + 1, properties };
    for (const change of [{ timestamp: at + 60001 }, { agent: "another" }, { properties: { plan: "basic" } }]) {
      assert.deepEqual((await event({ ...input, ...change })).goalHits, []);
    }
    const cross = await tool("events_record", input);
    assert.deepEqual(cross.goalHits.map((h: Json) => [h.runId, h.source]), [[second.runId, "customer"]]);
    const explicit = { ...input, actor: customer, runId: first.runId, dedupeId: "order-1",
      timestamp: at + 2, properties: { ...properties, password: "redaction-marker" } };
    const recorded = await event(explicit);
    assert.equal(recorded.deduplicated, false);
    assert.deepEqual(recorded.goalHits.map((h: Json) => h.runId), [first.runId]);
    const repeat = await request("POST", "/v2/events", 200, explicit);
    assert.deepEqual(repeat, { ...recorded, deduplicated: true });
    await event({ name: "other", actor: "visitor", timestamp: at });
    const all = (await read("/v2/events")).events as Json[];
    assert.equal(all.length, 6);
    assert.equal(all.filter(e => e.userId === customer).length, 5);
    assert.equal(all.filter(e => e.dedupeId === explicit.dedupeId).length, 1);
    assert.equal((await user(customer)).goalHitsCount, 4);
    for (const [field, value] of Object.entries({ name: "paid", actor: slack, userId: customer, agent: "shop",
      runId: first.runId, since: at + 2, until: at + 1 })) {
      const expected = all.filter(e => field === "since" ? e.timestamp >= value : field === "until" ?
        e.timestamp <= value : e[field] === value);
      const args = { [field]: value };
      assert.deepEqual((await query("/v2/events", args)).events, expected);
      assert.deepEqual((await tool("events_list", args)).events, expected);
    }
    const seen = [];
    let args: Json = { limit: 2 };
    for (let i = 0; i < 3; i++) {
      const page = await tool("events_list", args);
      assert.deepEqual(page, await query("/v2/events", args));
      seen.push(...page.events);
      assert.equal(page.truncated, i < 2);
      args = { ...args, cursor: page.nextCursor };
    }
    assert.deepEqual(seen, all);
    const records: Json[] = [...(await read(agentPath)).records, ...(await user(customer)).records];
    const one = (name: string, predicate: (r: Json) => boolean) => {
      const found = records.filter(r => r.event === name && predicate(r));
      assert.equal(found.length, 1, name);
      assert.equal(found[0]!.schema_version, 7);
      return found[0]!;
    };
    const original = (r: Json) => r.run_id === first.runId;
    assert.equal(one("run_completed", original).actor, slack);
    const indexed = one("run_indexed", original);
    assert.deepEqual([indexed.actor, indexed.user_id, JSON.parse(indexed.goal_hits)], [slack, customer, first.goals]);
    assert.equal(one("goal_hit", r => original(r) && r.goal_slug === "sale").goal_source, "customer");
    assert.equal(one("goal_hit", r => original(r) && r.goal_slug === "done").goal_source, "runtime");
    const paid = one("customer_event", r => r.event_id === recorded.event.id);
    assert.equal(paid.event_name, "paid");
    assert.doesNotMatch(paid.event_properties, /redaction-marker/);
    assert.equal(JSON.parse(paid.event_properties).plan, "premium");
  });

  for (const viaAlias of [true, false]) {
    it("purges linked activity and preserves unrelated users via " + (viaAlias ? "REST alias" : "MCP canonical ID"), async () => {
      await agent();
      await goal("done", completed);
      await tool("users_write", { action: "link", userId: customer, aliases: [slack, "web"] });
      for (const actor of [customer, slack, "web", "other"]) {
        await run(actor, { prompt: "[COST:0.01] purchase" });
        await event({ actor, name: "visit" });
      }
      const args = { action: "purge", userId: customer };
      assert.equal((await call("users_write", args)).isError, true);
      assert.equal((await user(customer)).runsCount, 3);
      const purge = () => viaAlias ? request("DELETE", "/v2/users/" + slack, 200) :
        tool("users_write", { ...args, confirm: true });
      assert.deepEqual(await purge(), { purged: true, userId: customer, aliasesPurged: 2, deletedRuns: 3,
        deletedEvents: 3, deletedGoalHits: 3, deletedDailyActors: 3 });
      for (const id of [slack, customer, "web"]) await request("GET", "/v2/users/" + id, 404);
      assert.deepEqual(await purge(), { purged: true, userId: viaAlias ? slack : customer, aliasesPurged: 0,
        deletedRuns: 0, deletedEvents: 0, deletedGoalHits: 0, deletedDailyActors: 0 });
      for (const name of ["users", "events", "runs"]) {
        assert.deepEqual((await read("/v2/" + name))[name].map((r: Json) => r.userId), ["other"]);
      }
      assert.equal((await user("other")).goalHitsCount, 1);
    });
  }

  it("isolates identical names and foreign run references across two tenants", async () => {
    await agent();
    await link(customer, slack);
    await goal("sale", purchase);
    const r = await run(slack);
    const body = { actor: customer, name: "paid", runId: r.runId, properties };
    await event(body);
    const b = (await tenant()).apiKey;
    for (const name of ["users", "goals", "events", "runs"]) {
      assert.deepEqual((await read("/v2/" + name, b))[name], []);
    }
    assert.equal((await read("/v2/runs/summary", b)).counts.matchedRuns, 0);
    const path = "/v2/users/" + customer;
    const slug = "/v2/goals/sale";
    for (const p of [path, "/v2/users/" + slack, slug]) await request("GET", p, 404, undefined, b);
    for (const p of [path + "/aliases/" + slack, slug]) await request("DELETE", p, 404, undefined, b);
    assert.equal((await request("DELETE", path, 200, undefined, b)).deletedRuns, 0);
    await request("POST", path + "/aliases", 200, { aliases: ["web"] }, b);
    await request("PUT", slug, 201, { matcher: purchase, name: "B" }, b);
    // A run ID can arrive before indexing. B's pending event must never attach to A's run.
    const foreign = await request("POST", "/v2/events", 201, body, b);
    assert.deepEqual(foreign.goalHits, []);
    assert.equal((await read("/v2/events?runId=" + r.runId, b)).count, 1);
    assert.equal((await read("/v2/events?runId=" + r.runId)).count, 1);
    assert.notEqual((await read("/v2/events")).events[0].id, foreign.event.id);
    await request("DELETE", slug, 200, undefined, b);
    await request("DELETE", path, 200, undefined, b);
    assert.equal((await read(slug)).name, "sale");
    assert.deepEqual((await user(customer)).aliases, [slack]);
    assert.equal((await user(customer)).goalHitsCount, 1);
    assert.equal((await read("/v2/runs")).runs[0].runId, r.runId);
  });

  it("enforces agent token, scoped key and OAuth permissions across HTTP and hosted MCP", async () => {
    const created = await agent();
    const actor = "mcp-end-user-1";
    const start = { key: "started", message: "hello", actor, wait: true };
    const send = { agent: "shop", message: "hello", actor, wait: true };
    await tool("start_agent", start);
    await tool("send_message", send);
    const runs = await eventually("/v2/runs", rs => rs.length === 2 && rs.every(r => r.status === "completed"));
    assert.deepEqual(runs.map(r => r.agentKey).sort(), ["shop", "started"]);
    for (const r of runs) assert.deepEqual([r.actor, r.userId], [actor, actor]);
    await goal("done", completed);
    await link(customer, slack);
    const token = (await request("POST", "/v2/tokens", 201, { name: "obs", scopes: ["mcp", "agent:read"] })).token;
    const agt = created.agentToken;
    assert.ok(agt.startsWith("agt_tok_"));
    const oauth = await mintOAuthToken();
    const path = "/v2/users/" + customer;
    const reads = ["/v2/users", path, "/v2/goals", "/v2/goals/done", "/v2/events", "/v2/runs", "/v2/runs/summary"];
    for (const p of reads) {
      await request("GET", p, 200, undefined, token);
      await request("GET", p, 403, undefined, agt);
      if (p.startsWith("/v2/users")) await request("GET", p, 403, undefined, oauth);
    }
    const visit = { name: "visit", actor };
    for (const auth of [token, agt, oauth]) {
      await request("POST", path + "/aliases", 403, { aliases: ["new"] }, auth);
      await request("DELETE", path + "/aliases/" + slack, 403, undefined, auth);
      await request("DELETE", path, 403, undefined, auth);
      await request("PUT", "/v2/goals/done", 403, { matcher: history }, auth);
      await request("DELETE", "/v2/goals/done", 403, undefined, auth);
      await request("POST", "/v2/events", 403, visit, auth);
    }
    await request("POST", agentPath + "/runs", 403, { prompt: "blocked", actor }, agt);
    for (const name of ["users_read", "goals_read", "events_list", "query_runs", "summarize_runs"]) {
      await tool(name, name.endsWith("_read") ? { action: "list" } : {}, token);
    }
    for (const [name, args] of Object.entries({
      users_write: { action: "purge", userId: customer, confirm: true },
      goals_write: { action: "delete", slug: "done" }, events_record: visit,
    })) {
      const denied = await call(name, args, token);
      assert.equal(denied.isError, true);
      assert.match(denied.text, /forbidden|scope|permission|403/i);
    }
    const names = new Set((await rpc("tools/list", {}, oauth)).result.tools.map((t: Json) => t.name));
    for (const name of ["users_read", "users_write", "goals_write", "events_record"]) assert.ok(!names.has(name));
    for (const [name, args] of Object.entries({ start_agent: { ...start, key: "blocked" }, send_message: send })) {
      assert.ok(names.has(name));
      const denied = await call(name, args, oauth);
      assert.equal(denied.isError, true);
      assert.match(denied.text, /tenant credential|forbidden|403/i);
    }
    await request("GET", "/v2/agents/blocked", 404);
    assert.equal((await read(agentPath + "/runs")).runs.length, 1);
    assert.equal((await read("/v2/runs")).count, 2);
    assert.equal((await read("/v2/events")).count, 0);
    assert.deepEqual((await user(customer)).aliases, [slack]);
    assert.deepEqual((await read("/v2/goals/done")).matcher, completed);
  });
});
