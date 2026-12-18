import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { sealConsoleSession } from "../ingress/console.ts";
import { queryIssues } from "../worker/src/observability/issues.ts";
import ingress from "../ingress/index.ts";
import { CAMELAI_INGRESS } from "./helpers/public-hosts.ts";
import { parseMcpToolResult } from "./helpers/mcp-client.ts";
import { MCP_ACCEPT, ORIGIN, readMcp } from "./helpers/onboarding.ts";
import { agentBindings } from "./helpers/agent-bindings.ts";
import { startBasinSqlStandin } from "./helpers/basin-sql-standin.ts";
import { startAgentWorker } from "./helpers/test-worker.ts";

test("v3 OAuth issue coverage narrows errors bounds only when admissions exist, even on empty pages", async t => {
  const basin = await startBasinSqlStandin();
  t.after(() => basin.close());
  const env = { BASIN_SQL_ENDPOINT: basin.url, BASIN_SQL_WAREHOUSE: basin.warehouse, BASIN_SQL_AUTH_TOKEN: "test-token" };
  const v3 = { select: async (rows: unknown[]) => rows.map(() => true) };
  const read = async (tenant: string, category?: string) => {
    const start = basin.recordedQueries.length;
    const page = await queryIssues(env, tenant, { since: 0, category }, { v3, oauth: true });
    // One grouping query, then examples or bounds if the raw page is empty.
    assert.equal(basin.recordedQueries.length - start, 2);
    assert.ok(page.issues.every(issue => !("sampleSummary" in issue)));
    return page;
  };
  const error = {
    issue_key: "model:timeout", layer: "model", category: "timeout", tool_name: "", error_summary: "private",
  };
  const arrival = { event: "admission_event", status: "queued", run_id: "run_wait", error_summary: "private" };
  const iso = (ms: number) => new Date(ms).toISOString();
  basin.ingestErrors([
    { ...error, tenant_id: "both", record_id: "1", ts: iso(2000) },
    { ...error, tenant_id: "both", record_id: "2", ts: iso(3000) },
    { ...error, tenant_id: "errors", record_id: "3", ts: iso(4000) },
    { ...error, tenant_id: "errors", record_id: "4", ts: iso(6000) },
    { ...error, tenant_id: "older-queue", record_id: "5", ts: iso(2000) },
    { ...error, tenant_id: "older-queue", record_id: "6", ts: iso(6000) },
    { ...error, tenant_id: "disjoint", record_id: "7", ts: iso(1000) },
    { ...error, tenant_id: "disjoint", record_id: "8", ts: iso(2000) },
  ]);
  basin.ingestRuns([
    { ...arrival, tenant_id: "both", ts: iso(2500) }, { ...arrival, tenant_id: "both", ts: iso(5000) },
    { ...arrival, tenant_id: "queue", ts: iso(5000) },
    { ...arrival, tenant_id: "disjoint", ts: iso(3000) }, { ...arrival, tenant_id: "disjoint", ts: iso(4000) },
    { ...arrival, tenant_id: "older-queue", ts: iso(1000) }, { ...arrival, tenant_id: "older-queue", ts: iso(4000) },
  ]);
  for (const category of [undefined, "missing"]) {
    for (const [tenant, count, start, end] of [
      ["errors", 1, 4000, 6000],
      ["both", 2, 2500, 3000],
      ["older-queue", 2, 2000, 4000],
    ] as const) {
      const before = Date.now();
      const page = await read(tenant, category);
      assert.equal(page.count, category ? 0 : count);
      assert.equal(page.totalErrors, category ? 0 : 2);
      assert.equal(page.coverage.dataStartAt, iso(start));
      const lag = page.coverage.freshnessLagMs;
      assert.ok(lag !== null && lag >= before - end && lag <= Date.now() - end);
    }
    for (const [tenant, count] of [["queue", 1], ["disjoint", 2]] as const) {
      const page = await read(tenant, category);
      assert.equal(page.count, category ? 0 : count);
      assert.equal(page.coverage.dataStartAt, null);
      assert.equal(page.coverage.freshnessLagMs, null);
    }
  }
  assert.ok(basin.recordedQueries.every(sql => !sql.includes("error_summary")));

  basin.ingestErrors(Array.from({ length: 200 }, (_, i) => ({
    ...error, tenant_id: "errors", record_id: "extra" + i, tool_name: "tool" + i, ts: iso(4000),
  })));
  const start = basin.recordedQueries.length;
  const empty = await queryIssues(env, "errors", { since: 0 }, {
    v3: { state: "ignored", select: async rows => rows.map(() => false) },
  });
  assert.equal(empty.count, 0);
  assert.equal(basin.recordedQueries.length - start, 2);
});

test("tenant issue history, filtered counts, regression and permissions", async t => {
  const basin = await startBasinSqlStandin();
  t.after(() => basin.close());
  const dir = mkdtempSync(join(tmpdir(), "v3-issues-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const worker = await startAgentWorker(dir, {
    name: "v3-issues", main: "fixtures/v3-rest-worker.ts",
    vars: {
      VAULT_SECRET: "v3-test-fixture", DEFAULT_MODEL: "mock/default", ALLOW_MOCK_MODELS: "1",
      DURABLE_TASK_ENGINE: "cloudflare_workflows", BASIN_SQL_ENDPOINT: basin.url,
      BASIN_SQL_WAREHOUSE: basin.warehouse, BASIN_SQL_AUTH_TOKEN: "test-token",
    },
    ...agentBindings({ lineage: true, buckets: true, codemode: true }),
  });
  t.after(() => worker.dispose());
  const origin = (await worker.url).origin;
  const init = async () => (await fetch(origin + "/__obs-test/init", { method: "POST" })).json() as Promise<{ apiKey: string; tenantId: string }>;
  const a = await init(), b = await init();
  async function api(path: string, body?: object, status = 200, key = a.apiKey) {
    const res = await fetch(origin + "/v3/" + path, {
      method: body ? path.startsWith("issues") ? "PATCH" : "POST" : "GET",
      headers: { authorization: "Bearer " + key, "content-type": "application/json" }, body: JSON.stringify(body),
    });
    const data = await res.json() as Record<string, any>;
    assert.equal(res.status, status, path + " " + data.error?.code);
    return data;
  }
  const agent = await api("agents", { slug: "support", model: "mock/default", instructions: "test" }, 201);
  const session = await api("sessions", { key: "case", agent: agent.id }, 201);
  assert.ok(session.sessionToken);
  const event = {
    tenant_id: a.tenantId, issue_key: "model:rate_limit", layer: "model", category: "rate_limit", tool_name: "",
    agent_id: session.id, definition_slug: agent.slug, run_id: "run_example", call_id: "call_example",
    raw_code: "429", recovered: false, ts: new Date(Date.now() - 10000).toISOString(),
  };
  basin.ingestErrors([{ ...event, record_id: "1" }, { ...event, record_id: "2", tenant_id: b.tenantId },
    { ...event, record_id: "3", agent_id: "agt_other", definition_slug: "other" }]);
  const issue = (await api("issues?agent=support&state=open")).issues[0];
  assert.equal(issue.key, event.issue_key);
  assert.equal(issue.count, 1);
  assert.equal(issue.exampleRuns[0].sessionId, session.id);
  assert.equal(issue.exampleRuns[0].stepId, event.call_id);
  assert.equal((await api("issues?agent=" + agent.id)).issues[0].id, issue.id);
  assert.equal((await api("issues?agent=missing")).count, 0);
  const path = "issues/" + issue.id;
  const detail = await api(path);
  assert.equal(detail.count, 2);
  assert.equal(detail.scope.filters.id, issue.id);
  assert.equal(detail.coverage.source, "iceberg");
  assert.equal(detail.coverage.dataStartAt, event.ts);
  assert.equal(detail.coverage.note, "camelrun.errors stream binding is not configured yet in this environment.");
  assert.equal(detail.nextCursor, null);
  await api(path, { state: "regressed" }, 400);
  await api(path, { state: "resolved" }, 403, session.sessionToken);
  await api(path, undefined, 404, b.apiKey);
  await api(path, { state: "ignored" }, 404, b.apiKey);
  assert.notEqual((await api("issues", undefined, 200, b.apiKey)).issues[0].id, issue.id);
  const resolved = await api(path, { state: "resolved" });
  assert.ok(resolved.actor && resolved.actor !== "system" && resolved.actor !== a.apiKey);
  assert.equal((await api(path, { state: "resolved" })).version, 2);
  basin.ingestErrors([{ ...event, record_id: "4", ts: new Date(resolved.at).toISOString() }]);
  assert.equal((await api("issues?state=resolved")).count, 1);
  basin.ingestErrors([{ ...event, record_id: "5", ts: new Date().toISOString(), definition_slug: "other" }]);
  assert.equal((await api("issues?agent=support&state=regressed")).count, 1);
  assert.equal((await api("issues?state=resolved")).count, 0);
  const ignored = await api(path, { state: "ignored" });
  assert.deepEqual(ignored.history.map((h: { state: string }) => h.state), ["open", "resolved", "regressed", "ignored"]);
  basin.ingestErrors([{ ...event, record_id: "6", ts: new Date().toISOString() }]);
  assert.equal((await api(path)).state, "ignored");
  // The first raw group is ignored. Filtering must happen before limit and offset.
  basin.ingestErrors(["a", "b"].map(tool => ({ ...event, record_id: tool, tool_name: tool })));
  const first = await api("issues?state=open&limit=1");
  const second = await api("issues?state=open&limit=1&offset=1");
  assert.equal(first.scope.filters.state, "open");
  assert.equal(first.coverage.source, "iceberg");
  assert.equal(first.nextCursor, "1");
  assert.equal(second.nextCursor, null);
  const resumed = await api("issues?state=open&limit=1&cursor=" + first.nextCursor);
  assert.equal(resumed.issues[0].id, second.issues[0].id);
  await api("issues?cursor=1&offset=0", undefined, 400);
  assert.equal(first.truncated, true);
  assert.equal(second.truncated, false);
  assert.notEqual(first.issues[0].id, second.issues[0].id);
  assert.equal((await api("issues/" + second.issues[0].id)).toolName, "b");
  assert.equal((await api(path, { state: "open" })).version, 5);

  const arrival = {
    tenant_id: a.tenantId, event: "admission_event", status: "queued", ts: new Date(Date.parse(event.ts) - 1000).toISOString(),
    run_id: "run_queue", agent_id: session.id, actor: "customer", user_id: "person",
  };
  basin.ingestRuns([arrival, { ...arrival, run_id: "" }, { ...arrival, tenant_id: b.tenantId }, { ...arrival, status: "dequeued" },
    { ...arrival, event: "run_completed", definition_slug: agent.slug }]);
  const queued = await api("issues?state=open&category=queued");
  assert.equal(queued.totalErrors, 0);
  assert.equal(queued.coverage.note, detail.coverage.note);
  // Outcomes ranks the first page for a named tool. A wait cannot take a place on that page.
  const toolPage = await api("issues?tool=a&limit=50");
  assert.equal(toolPage.count, 1);
  assert.equal(toolPage.issues[0].toolName, "a");
  const queue = queued.issues[0];
  assert.equal((await api("issues?agent=" + agent.id + "&category=queued")).issues[0].id, queue.id);
  assert.match(queue.id, /^iss_[0-9a-f-]{36}$/);
  assert.equal(queue.key, "admission:queued");
  assert.equal(queue.state, "open");
  assert.equal(queue.count, 1);
  assert.equal(queue.exampleRuns[0].sessionId, session.id);
  assert.equal(queue.exampleRuns[0].runStatus, "queued");
  assert.equal((await api("issues?agent=support&personId=person")).issues[0].id, queue.id);
  assert.equal((await api("issues?agent=other&category=queued")).count, 0);
  const queuePath = "issues/" + queue.id;
  assert.deepEqual((await api(queuePath)).history, [
    { state: "open", actor: "system", at: Date.parse(arrival.ts), version: 1 },
  ]);
  await api(queuePath, undefined, 404, b.apiKey);
  await api(queuePath, { state: "ignored" }, 403, session.sessionToken);
  const fixed = await api(queuePath, { state: "resolved" });
  assert.equal(fixed.actor, resolved.actor);
  basin.ingestRuns([{ ...arrival, status: "dequeued", ts: new Date(fixed.at + 1).toISOString() }]);
  assert.equal((await api(queuePath)).state, "resolved");
  assert.equal((await api("issues?state=resolved")).issues[0].id, queue.id);
  const beforeEmpty = basin.recordedQueries.length;
  const empty = await api("issues?category=queued&state=open");
  assert.equal(basin.recordedQueries.length - beforeEmpty, 1);
  assert.equal(empty.count, 0);
  assert.equal(empty.coverage.dataStartAt, event.ts);
  basin.ingestRuns([{ ...arrival, ts: new Date().toISOString(), agent_id: "agt_other" }]);
  const regression = (await api("issues?state=regressed&session=" + session.id)).issues[0];
  assert.equal(regression.id, queue.id);
  assert.equal(regression.actor, "system");
  assert.equal((await api(queuePath, { state: "ignored" })).version, 4);
  basin.ingestRuns([{ ...arrival, ts: new Date().toISOString() }]);
  assert.equal((await api("issues?state=ignored")).issues[0].id, queue.id);
  assert.equal((await api(queuePath, { state: "open" })).version, 5);
  assert.equal((await api("issues?state=open&limit=1&cursor=1")).issues[0].id, queue.id);

  async function tool(name: string, args: object) {
    const reply = await fetch(origin + "/v3/mcp", {
      method: "POST", headers: { authorization: "Bearer " + a.apiKey, "content-type": "application/json", accept: MCP_ACCEPT },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args } }),
    });
    const result = parseMcpToolResult(await readMcp(reply));
    assert.equal(result.isError, false, result.json.error?.code);
    return result.json;
  }
  assert.equal((await tool("list_issues", { category: "queued", state: "open" })).issues[0].id, queue.id);
  assert.equal((await tool("update_issue", { id: queue.id, state: "ignored" })).state, "ignored");
  assert.equal((await tool("get_issue", { id: queue.id })).history[5].actor, fixed.actor);

  const membership = async (action: string) => (await fetch(origin + "/__v3-test", {
    method: "POST", body: JSON.stringify({ tenantId: a.tenantId, action }),
  })).json() as Promise<{ apiKey: string | null }>;
  const { apiKey } = await membership("add-member");
  assert.ok(apiKey);
  const secret = "v3-console-test";
  const cookie = "cr_console=" + await sealConsoleSession({
    apiKey, tenantId: a.tenantId, accountId: "acct_member", email: "member@example.org", exp: Date.now() + 60_000,
  }, secret);
  const headers = { cookie, origin: ORIGIN, "x-agent-runtime-console": "1", "content-type": "application/json" };
  const consoleRequest = (target: string, state?: string, h: Record<string, string> = headers) =>
    ingress.fetch(new Request(ORIGIN + "/console/v3/" + target, {
      method: state ? "PATCH" : "GET", body: state ? JSON.stringify({ state }) : undefined, headers: h,
    }), {
      ...CAMELAI_INGRESS, CONSOLE_SESSION_SECRET: secret, ASSETS: { fetch: async () => new Response(null) },
      V2: { async fetch(req: Request) {
        assert.ok(!req.headers.has("cookie"));
        const url = new URL(req.url);
        return fetch(origin + url.pathname + url.search, {
          method: req.method, headers: req.headers, body: req.body ? await req.text() : undefined,
        });
      } },
    });
  assert.equal((await consoleRequest(queuePath, "open", { ...headers, cookie: "" })).status, 401);
  assert.equal((await consoleRequest(queuePath, "open", { cookie, origin: ORIGIN })).status, 403);
  assert.equal((await consoleRequest(queuePath, "open", { ...headers, origin: "https://other.example" })).status, 403);
  const listed = await (await consoleRequest("issues?state=ignored")).json<{ issues: { id: string; state: string }[] }>();
  assert.equal(listed.issues[0].id, queue.id);
  assert.equal(listed.issues[0].state, "ignored");
  const states = ["resolved", "open", "ignored"];
  for (const [target, version] of [[path, 5], [queuePath, 6]] as const) {
    for (const state of states) {
      const res = await consoleRequest(target, state);
      assert.equal(res.status, 200);
      const updated = await res.json<{ state: string; actor: string }>();
      assert.equal(updated.state, state);
      assert.equal(updated.actor, "acct_member");
    }
    const detail = await (await consoleRequest(target)).json<{ id: string; state: string; history: { at: number }[] }>();
    assert.equal("issues/" + detail.id, target);
    assert.equal(detail.state, "ignored");
    assert.deepEqual(detail.history.slice(version), states.map((state, i) => ({
      state, actor: "acct_member", version: version + i + 1, at: detail.history[version + i].at,
    })));
  }
  await membership("remove-member");
  for (const target of [path, queuePath]) assert.equal((await consoleRequest(target, "open")).status, 401);
});
