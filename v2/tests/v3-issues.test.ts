import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { sealConsoleSession } from "../ingress/console.ts";
import ingress from "../ingress/index.ts";
import { CAMELAI_INGRESS } from "./helpers/public-hosts.ts";
import { ORIGIN } from "./helpers/onboarding.ts";
import { agentBindings } from "./helpers/agent-bindings.ts";
import { startBasinSqlStandin } from "./helpers/basin-sql-standin.ts";
import { startAgentWorker } from "./helpers/test-worker.ts";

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

  const membership = async (action: string) => (await fetch(origin + "/__v3-test", {
    method: "POST", body: JSON.stringify({ tenantId: a.tenantId, action }),
  })).json() as Promise<{ apiKey: string | null }>;
  const { apiKey } = await membership("add-member");
  assert.ok(apiKey);
  const secret = "v3-console-test";
  const cookie = "cr_console=" + await sealConsoleSession({
    apiKey, tenantId: a.tenantId, accountId: "acct_member", email: "member@example.org", exp: Date.now() + 60_000,
  }, secret);
  const patch = (state: string) => ingress.fetch(new Request(ORIGIN + "/console/v3/" + path, {
    method: "PATCH", body: JSON.stringify({ state }),
    headers: { cookie, origin: ORIGIN, "x-agent-runtime-console": "1", "content-type": "application/json" },
  }), {
    ...CAMELAI_INGRESS, CONSOLE_SESSION_SECRET: secret, ASSETS: { fetch: async () => new Response(null) },
    V2: { async fetch(req: Request) {
      assert.ok(!req.headers.has("cookie"));
      return fetch(origin + new URL(req.url).pathname, { method: req.method, headers: req.headers, body: await req.text() });
    } },
  });
  const states = ["resolved", "open", "ignored"];
  for (const state of states) {
    const res = await patch(state);
    assert.equal(res.status, 200);
    const updated = await res.json<{ state: string; actor: string }>();
    assert.equal(updated.state, state);
    assert.equal(updated.actor, "acct_member");
  }
  await membership("remove-member");
  assert.equal((await patch("open")).status, 401);
  const { history } = await api(path);
  assert.deepEqual(history.slice(5), states.map((state, i) => ({
    state, actor: "acct_member", version: i + 6, at: history[i + 5].at,
  })));
});
