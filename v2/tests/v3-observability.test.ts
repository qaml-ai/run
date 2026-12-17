import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { observabilityQuery, observabilityView } from "../worker/src/v3/observability.ts";
import { agentBindings } from "./helpers/agent-bindings.ts";
import { createMcpClient } from "./helpers/mcp-client.ts";
import { startAgentWorker } from "./helpers/test-worker.ts";

test("admission filters match event fields, echoed scope and kind groups", () => {
  const query = new URLSearchParams("kind=session_busy,queued&origin=session&session=cart&errorCode=session_busy");
  observabilityQuery("list_admission_events", query);
  assert.deepEqual(Object.fromEntries(query), { kind: "agent_busy,queued", origin: "agent", agent: "cart", errorCode: "agent_busy" });
  const filters = { agent: "cart", kind: ["agent_busy", "queued"], origin: "agent", errorCode: "agent_busy" };
  const row = { kind: "agent_busy", agentId: "agt_cart", origin: "agent", entryKind: "agent",
    errorCode: "agent_busy", actor: "agent", userId: "customer", detail: "agent_config" };
  assert.deepEqual(observabilityView("list_admission_events", { events: [row], scope: { filters } }), {
    events: [{ kind: "session_busy", sessionId: "agt_cart", origin: "session", entryKind: "session",
      errorCode: "session_busy", actor: "agent", personId: "customer", detail: "agent_config" }],
    scope: { filters: { session: "cart", kind: ["session_busy", "queued"], origin: "session", errorCode: "session_busy" } },
  });
  const summary = { groups: [{ key: "agent_busy" }], groupBy: "kind", scope: { groupBy: "kind", filters: {} } };
  assert.deepEqual(observabilityView("summarize_admission", summary), { ...summary, groups: [{ key: "session_busy" }] });
});

test("v3 console reads reuse the tenant index and preserve customer data across REST and MCP", { timeout: 90_000 }, async t => {
  const dir = mkdtempSync(join(tmpdir(), "v3-observability-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const worker = await startAgentWorker(dir, {
    name: "v3-observability", main: "fixtures/obs-errors-calls-worker.ts",
    vars: { VAULT_SECRET: "v3-test-fixture", DEFAULT_MODEL: "mock/default", ALLOW_MOCK_MODELS: "1" },
    ...agentBindings({ lineage: true, buckets: true, codemode: true }),
  });
  t.after(() => worker.dispose());
  const base = (await worker.url).origin;
  const init = await fetch(base + "/__obs-test/init", { method: "POST" });
  assert.equal(init.status, 200);
  const { apiKey, tenantId } = await init.json() as { apiKey: string; tenantId: string };
  const mcp = createMcpClient({ defaultBearer: apiKey, send: init => fetch(base + "/v3/mcp", { ...init, method: "POST" }) });
  function metadata(data: Record<string, any>) {
    assert.ok(data.scope && data.coverage);
    assert.ok(data.nextCursor === null || typeof data.nextCursor === "string");
    return data;
  }
  async function tool(name: string, args: Record<string, unknown>) {
    const result = await mcp.call(name, args);
    assert.equal(result.isError, false, name + " " + result.json.error?.code);
    return metadata(result.json);
  }
  async function api(path: string, method = "GET", body?: object, status = 200, token = apiKey) {
    const res = await fetch(base + path, {
      method, headers: { authorization: "Bearer " + token, "content-type": "application/json" },
      body: body && JSON.stringify(body),
    });
    const data = await res.json() as Record<string, any>;
    assert.equal(res.status, status, path + " " + data.error?.code);
    return path.startsWith("/v3/") && method === "GET" && res.ok ? metadata(data) : data;
  }

  const session = await api("/v3/sessions", "POST", { key: "cart", builtins: [] }, 201);
  assert.ok(session.sessionToken);
  const properties = { userId: "literal", agent: "original", actor: { agentId: "client" }, kind: "agent_busy" };
  const actor = "shopper+1@example.org";
  for (const [who, timestamp] of [[actor, 10], ["other", 15], [actor, 20]]) {
    await api("/v2/events", "POST", { actor: who, agent: "cart", name: "purchase", timestamp, properties }, 201);
  }
  await api("/v2/users/shopper/aliases", "POST", { aliases: [actor] });
  const matcher = { kind: "tool_call", tool: "agent", argConditions: [{ path: "agentId", op: "eq", value: "agent" }] };
  await api("/v2/goals/sale", "PUT", { agent: "cart", matcher }, 201);

  await t.test("people filters, alias detail and cursor", async () => {
    const page = await api("/v3/people?limit=1");
    assert.ok(page.nextCursor);
    assert.equal(page.people[0].id, "shopper");
    assert.deepEqual(page.people[0].aliases, [actor]);
    assert.ok(!("users" in page) && !("userId" in page.people[0]));
    const tail = await tool("list_people", { cursor: page.nextCursor, limit: 1 });
    assert.equal(tail.people[0].id, "other");
    assert.equal(tail.nextCursor, null);
    const first = await api("/v3/people?seen=first&since=10&until=10&goal=sale&goalHit=false");
    assert.equal(first.people[0].id, "shopper");
    assert.equal(first.people[0].converted, false);
    assert.deepEqual(first.scope.timeRange, { since: 10, untilExclusive: 11 });
    assert.equal(first.scope.filters.firstSeenUntil, 10);
    assert.equal((await api("/v3/people?until=10")).count, 0);
    assert.equal((await api("/v3/people?firstSeenSince=10&lastSeenSince=20")).count, 1);
    const detail = await api("/v3/people/" + encodeURIComponent(actor));
    assert.equal(detail.id, "shopper");
    assert.equal(detail.resolvedFromAlias, actor);
    assert.equal(detail.runsCount, 0);
    assert.equal((await tool("get_person", { personId: actor })).id, detail.id);
    await api("/v3/people?seen=unknown", "GET", undefined, 400);
    await api("/v3/people?since=1&lastSeenSince=2", "GET", undefined, 400);
  });

  await t.test("session-scoped goals and customer events preserve matcher and properties", async () => {
    const goal = await api("/v3/goals/sale");
    assert.equal(goal.session, "cart");
    assert.deepEqual(goal.matcher, matcher);
    assert.equal((await api("/v3/goals?session=elsewhere")).goals.length, 0);
    assert.equal((await tool("list_goals", { session: "cart", enabled: true })).goals[0].session, "cart");
    assert.deepEqual((await tool("get_goal", { slug: "sale" })).matcher, matcher);
    const page = await api("/v3/events?personId=shopper&session=cart&limit=1");
    assert.deepEqual(page.scope.filters, { personId: "shopper", session: "cart" });
    assert.ok(page.nextCursor);
    const event = page.events[0];
    assert.equal(event.personId, "shopper");
    assert.equal(event.session, "cart");
    assert.equal(event.actor, actor);
    assert.deepEqual(event.properties, properties);
    assert.equal(event.timestamp, 20);
    const next = await tool("list_customer_events", { personId: "shopper", session: "cart", cursor: page.nextCursor });
    assert.equal(next.events[0].timestamp, 10);
    assert.equal(next.nextCursor, null);
    const v2 = await api("/v2/events?userId=shopper");
    assert.equal(v2.events[0].agent, "cart");
    assert.equal(v2.events[0].userId, "shopper");
    assert.ok(!("session" in v2.events[0]));
    await api("/v3/events?session=cart&agent=other", "GET", undefined, 400);
  });

  await t.test("admission metadata keeps half-open scope and the native coverage", async () => {
    const page = await api("/v3/admission-events?origin=session&session=cart&kind=session_busy,queued&until=20");
    assert.deepEqual(page.scope.filters, { session: "cart", origin: "session", kind: ["session_busy", "queued"] });
    assert.equal(page.scope.until, new Date(21).toISOString());
    assert.equal(page.coverage.source, "admission_events");
    assert.equal(page.nextCursor, null);
    const summary = await api("/v3/admission-events/summary?groupBy=session");
    assert.equal(summary.groupBy, "session");
    assert.equal(summary.scope.groupBy, "session");
    assert.equal(summary.nextCursor, null);
    assert.equal((await tool("list_admission_events", { errorCode: "session_busy" })).scope.filters.errorCode, "session_busy");
    assert.equal((await tool("summarize_admission", { groupBy: "session", days: 1 })).scope.tenantId, tenantId);
  });

  await t.test("slot history has matching REST and MCP reads, coverage and bounds", async () => {
    const path = "/v3/slots/history";
    const empty = await api(path + "?since=10&until=20");
    assert.equal(empty.coverage.sampled, false);
    assert.equal(empty.coverage.truncated, true);
    assert.deepEqual(empty.scope.timeRange, { since: 10, untilExclusive: 21 });
    assert.deepEqual(empty.buckets, []);
    const since = empty.coverage.availableSince;
    const args = { since, until: since, bucketMs: 1, agent: session.agentId, groupBy: "agent" };
    const page = await tool("get_slot_history", args);
    const rest = await api(path + "?" + new URLSearchParams(Object.entries(args).map(([k, v]) => [k, String(v)])));
    assert.deepEqual(page.scope, rest.scope);
    assert.deepEqual(page.buckets, rest.buckets);
    assert.equal(page.buckets[0].agentId, session.agentId);
    assert.equal(page.buckets[0].running, 0);
    assert.equal(page.coverage.truncated, false);
    assert.equal(page.nextCursor, null);
    const day = await api(path + "?since=24h&bucketMs=300000");
    assert.equal(day.scope.timeRange.untilExclusive - day.scope.timeRange.since, 86_400_000);
    for (const invalid of ["since=tomorrow", "since=100&until=90", "bucketMs=0", "bucketMs=1.5", "since=0&until=288&bucketMs=1",
      "groupBy=session", "cursor=unknown"]) {
      await api(path + "?" + invalid, "GET", undefined, 400);
    }
  });

  await t.test("slot history keeps agent filters distinct from tenant totals over REST and MCP", async () => {
    const path = "/v3/slots/history?";
    const retired = await api("/v3/agents", "POST", { slug: "retired" }, 201);
    await api("/v3/agents/retired", "DELETE");
    const byId = await api(path + "agent=" + retired.id);
    assert.equal(byId.scope.groupBy, "agent");
    assert.equal(byId.buckets[0].agentId, retired.id);
    for (const [query, status, code, message] of [
      [`agent=${session.agentId}&groupBy=tenant`, 400, "invalid_request", "Invalid slot history groupBy"],
      ["agent=", 400, "invalid_request", "Invalid slot history agent"],
      ["agent=retired", 404, "agent_not_found", "Agent not found"],
    ] as const) {
      const { error } = await api(path + query, "GET", undefined, status);
      assert.deepEqual([error.code, error.message], [code, message]);
      const result = await mcp.call("get_slot_history", Object.fromEntries(new URLSearchParams(query)));
      assert.equal(result.isError, true);
      assert.deepEqual([result.json.error.code, result.json.error.message], [code, message]);
    }
  });

  for (const path of ["slots/history", "people", "people/shopper", "goals", "goals/sale", "events", "admission-events", "admission-events/summary"]) {
    await api("/v3/" + path, "GET", undefined, 403, session.sessionToken);
  }
});
