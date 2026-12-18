import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { agentBindings } from "./helpers/agent-bindings.ts";
import { createMcpClient } from "./helpers/mcp-client.ts";
import { until } from "./helpers/run-report.ts";
import { startAgentWorker } from "./helpers/test-worker.ts";

async function sessionClient(t: TestContext) {
  const dir = mkdtempSync(join(tmpdir(), "v3-session-reads-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const worker = await startAgentWorker(dir, {
    name: "v3-session-reads", main: "fixtures/obs-errors-calls-worker.ts",
    vars: { VAULT_SECRET: "v3-test-fixture", DEFAULT_MODEL: "mock/default", ALLOW_MOCK_MODELS: "1",
      DURABLE_TASK_ENGINE: "cloudflare_workflows" },
    ...agentBindings({ lineage: true, buckets: true, codemode: true }),
    workflows: [{ name: "session-reads-delete", binding: "AGENT_DELETION_WORKFLOW", class_name: "AgentDeletionWorkflow" }],
  });
  t.after(() => worker.dispose());
  const origin = (await worker.url).origin;
  const init = await fetch(origin + "/__obs-test/init", { method: "POST" });
  assert.equal(init.status, 200);
  const { apiKey } = await init.json() as { apiKey: string };
  const mcp = createMcpClient({ defaultBearer: apiKey, send: init => fetch(origin + "/v3/mcp", { ...init, method: "POST" }) });
  async function api(path: string, method = "GET", body?: object, status?: number) {
    const res = await fetch(origin + path, {
      method, headers: { authorization: "Bearer " + apiKey, "content-type": "application/json" },
      body: body && JSON.stringify(body),
    });
    const result = await res.json() as Record<string, any>;
    assert.ok(status === undefined ? res.ok : res.status === status, path + " " + res.status + " " + result.error?.code);
    return result;
  }
  const list = (q = "") => api("/v3/sessions?" + q);
  return { api, list, mcp };
}

test("v3 session search, counts and last run agree with the tenant directory", { timeout: 90_000 }, async t => {
  const { api, list, mcp } = await sessionClient(t);
  await api("/v3/agents", "POST", { slug: "support", model: "mock/default", builtins: ["human"] });
  const open = (key: string) => api("/v3/sessions", "POST", { key, agent: "support" });
  const a = await open("case_11");
  const b = await open("Case_12");
  await open("caseX10");
  const channel = await api("/v2/channels", "POST", { kind: "http" });
  const channelPrefix = "ch_" + channel.id.replace(".", "_") + "_";
  const fromChannel = await open(channelPrefix + "customer");
  const empty = await list("channel=" + channel.id);
  assert.equal(empty.sessions[0].id, fromChannel.id);
  assert.equal(empty.sessions[0].lastRun, null);
  assert.equal(empty.complete, true);

  const failure = await api("/v3/sessions/case_11/runs", "POST", {
    actor: "channel:email:one@example.org", prompt: "[FAIL:deliberate failure]", wait: true,
  });
  assert.equal(failure.status, "failed");
  const waiting = await api("/v3/sessions/Case_12/runs", "POST", {
    actor: "web:two", prompt: 'Choose [CALL:ask_human {"question":"A or B?"}]', wait: true,
  });
  assert.equal(waiting.status, "input_required");
  await until(() => list(), p => p.counts.waitingForAnswer === 1 && p.counts.lastRunFailed === 1, "both run reports");
  await api("/v2/users/customer/aliases", "POST", { aliases: ["channel:email:one@example.org", "web:two"] });
  const runs = await api("/v3/runs?personId=customer&personFirstSeenSince=0");
  assert.equal(runs.scope.filters.personId, "customer");
  assert.equal(runs.scope.filters.personFirstSeenSince, 0);
  assert.equal(runs.runs[0].personId, "customer");
  assert.equal(runs.runs[0].userId, "customer");
  const summary = await mcp.call("summarize_runs", { groupBy: "personId", personId: "customer" });
  assert.equal(summary.json.groupBy, "personId");
  assert.equal(summary.json.scope.groupBy, "personId");
  assert.equal(summary.json.totals.distinctPeople, 1);
  assert.equal(summary.json.counts.distinctPeople, 1);
  assert.equal(summary.json.groups[0].key, "customer");
  assert.equal(summary.json.nextCursor, null);
  await api("/v3/runs?personId=customer&userId=other", "GET", undefined, 400);
  const opts = "order=id&agent=support&prefix=CASE_&personId=customer";
  const page = await list(opts + "&limit=1");
  assert.equal(page.total, 2);
  assert.equal(page.complete, false);
  assert.deepEqual(page.counts, { total: 2, waitingForAnswer: 1, lastRunFailed: 1 });
  assert.deepEqual(page.failures24h, { runs: 1, sessions: 1 });
  assert.equal(page.scope.filters.personId, "customer");
  assert.equal(page.coverage.truncated, true);
  const tail = await list(opts + "&limit=1&cursor=" + page.nextCursor);
  assert.equal(tail.nextCursor, null);
  assert.equal(tail.coverage.truncated, false);
  assert.deepEqual([page.sessions[0].id, tail.sessions[0].id], [a.id, b.id].sort());
  const v2 = await api("/v2/agents");
  const rows = (await list(opts)).sessions;
  for (const session of rows) {
    const old = v2.agents.find((r: { id: string }) => r.id === session.id);
    for (const field of ["effectiveModel", "keyScope", "repoId", "branch", "failedRuns24h"]) {
      assert.ok(field in session);
      assert.equal(session[field], old[field]);
    }
    assert.equal(session.isRunning, old.running);
    assert.equal(session.waitingForAnswer, old.needsInput);
    assert.deepEqual(session.lastRun, old.latestRun);
    assert.ok(!("latestRun" in session || "running" in session || "needsInput" in session || "live" in session));
  }
  const failed = (await list("prefix=" + a.id.toUpperCase())).sessions[0];
  assert.equal(failed.lastRun.id, failure.id);
  assert.ok(failed.lastRun.error.code);
  assert.equal(failed.failedRuns24h, 1);
  assert.equal((await list("person=web:two&state=waiting")).sessions[0].id, b.id);
  assert.equal((await list("person=one@example.org")).total, 2);
  const mcpPage = await mcp.call("list_sessions", { email: "ONE@example.org", order: "id", prefix: "Case_" });
  assert.equal(mcpPage.isError, false);
  assert.deepEqual(mcpPage.json.sessions, rows);
  assert.equal(mcpPage.json.nextCursor, null);
  assert.equal((await list("channel=http")).sessions[0].id, fromChannel.id);
  assert.equal((await list("channel=http&personId=customer")).total, 0);
  assert.equal((await list("channel=unknown")).total, 0);
  await open(channelPrefix + "shared");
  await open(channelPrefix + "uh_" + "a".repeat(64));
  await open(channelPrefix + "console-test_1234567890");
  const channelPage = await list("channel=http&prefix=ch_&limit=3");
  assert.equal(channelPage.total, 4);
  assert.equal(channelPage.counts.total, 3);
  assert.ok(channelPage.nextCursor);
  const oldCounts = (await api("/v2/agents")).counts;
  assert.deepEqual((await list()).counts, {
    total: oldCounts.total, waitingForAnswer: oldCounts.needsInput, lastRunFailed: oldCounts.latestFailed,
  });
  for (const q of ["order=bad", "channel=", "personId=customer&email=a@b", "person=", "email=bad"]) {
    await api("/v3/sessions?" + q, "GET", undefined, 400);
  }
  await api("/v3/sessions?modelDiffers=yes", "GET", undefined, 400);
  const parent = await api("/v3/agents", "POST", { slug: "models", model: "mock/default" });
  const create = (key: string, model?: string) => api("/v3/sessions", "POST", { key, agent: parent.id, model });
  await create("snapshot");
  await create("equal", "mock/default");
  await create("account", "camelrun/default");
  const differing = "agent=models&modelDiffers=true";
  assert.equal((await list(differing)).total, 0);
  await create("other1", "mock/other");
  await create("other2", "mock/other");
  const first = await list(differing + "&order=id&limit=1");
  assert.equal(first.scope.filters.modelDiffers, true);
  assert.equal(first.counts.total, 2);
  assert.equal(first.sessions.length, 1);
  const second = await list(differing + "&order=id&limit=1&cursor=" + first.nextCursor);
  assert.deepEqual([first.sessions[0].key, second.sessions[0].key].sort(), ["other1", "other2"]);
  assert.equal(second.nextCursor, null);
  assert.equal((await list("agent=models&modelDiffers=false")).total, 5);
  const filtered = await mcp.call("list_sessions", { agent: parent.id, modelDiffers: true, order: "id" });
  assert.equal(filtered.json.counts.total, 2);
  assert.deepEqual(filtered.json.sessions, [...first.sessions, ...second.sessions]);
  assert.equal((await list(differing + "&prefix=other1")).total, 1);
  await api("/v3/agents/models", "PATCH", { model: "mock/other" });
  assert.deepEqual((await list(differing)).sessions.map((s: { key: string }) => s.key).sort(), ["account", "equal", "snapshot"]);
  await api("/v3/sessions/equal", "DELETE");
  await until(() => list(differing), p => p.counts.total === 2, "session removed from index");
  await api("/v3/sessions/snapshot/model", "PATCH", { expectedModel: "mock/default", model: "mock/other" });
  assert.equal((await list(differing)).counts.total, 1);
  await api("/v3/agents/models", "DELETE");
  await api("/v3/agents", "POST", { slug: "models", model: "mock/new" });
  assert.equal((await list("agent=" + parent.id + "&modelDiffers=1")).total, 0);
  await api("/v3/agents/models", "PUT", { builtins: [] });
  await api("/v3/sessions", "POST", { key: "implicit", agent: "models" });
  await api("/v3/sessions", "POST", { key: "explicit", agent: "models", model: "mock/default" });
  assert.equal((await list(differing)).total, 0);
  await api("/v3/agents/models", "PATCH", { model: "\t\n\u00a0" });
  await api("/v3/sessions", "POST", { key: "wrapped", agent: "models", model: "\tmock/default\n" });
  assert.equal((await list(differing)).total, 0);
  assert.equal((await list("prefix=wrapped&modelDiffers=true")).total, 0);
  await api("/v3/agents/models", "PATCH", { model: "\tcamelrun/fast\n" });
  await api("/v3/sessions", "POST", { key: "alias1", agent: "models", model: "openrouter/meta/muse-ember" });
  await api("/v3/sessions", "POST", { key: "alias2", agent: "models", model: "\uFEFFcamelrun/fast\r" });
  for (const query of [differing, "modelDiffers=true"]) {
    assert.equal((await list(query + "&prefix=alias")).total, 0);
    assert.equal((await list(query + "&prefix=wrapped")).total, 1);
  }
  const beyond = await list(differing + "&cursor=3");
  assert.equal(beyond.total, 3);
  assert.deepEqual(beyond.sessions, []);
  assert.equal(beyond.nextCursor, null);
  await api("/v3/agents/support", "PATCH", { model: "mock/new" });
  const changed = await list("channel=http&modelDiffers=1");
  assert.equal(changed.total, 4);
  assert.equal(changed.counts.total, 3);

  const reset = (body: object, status = 200) => api("/v3/sessions/reset-models", "POST", body, status);
  for (const body of [{}, { ids: [] }, { ids: [1] }, { ids: [" "] }, { ids: [a.id], agent: "support" },
    { ids: [a.id], modelDiffers: true }, { modelDiffers: false }, { modelDiffers: true, dryRun: "true" },
    { modelDiffers: true, extra: true }, { modelDiffers: true, agent: "" }]) await reset(body, 400);
  await api("/v3/sessions/reset-models?agent=models", "POST", { modelDiffers: true }, 400);
  const preview = await reset({ modelDiffers: true, agent: "models", dryRun: true });
  assert.equal(preview.wouldSwitch, 3);
  assert.equal(preview.switched, 0);
  assert.equal((await list(differing)).total, 3);
  const bulk = await mcp.call("reset_session_models", { modelDiffers: true, agent: "models" });
  assert.equal(bulk.json.switched, 3);
  assert.equal((await list(differing)).total, 0);
  assert.equal((await reset({ modelDiffers: true, agent: "models" })).requested, 0);
  const deleted = first.sessions[0].id;
  const ids = [a.id, b.id, a.id, deleted, "unknown"];
  const mixed = await reset({ ids });
  assert.equal(mixed.requested, 4);
  assert.equal(mixed.matched, 2);
  assert.equal(mixed.switched, 1);
  assert.equal(mixed.skipped, 3);
  assert.deepEqual(Object.fromEntries(mixed.skips.map((x: any) => [x.id, x.reason])), {
    [deleted]: "agent_not_found", [b.id]: "session_busy", unknown: "session_not_found",
  });
  assert.equal((await reset({ ids: [a.id] })).skips[0].reason, "already_default");
  const missing = Array.from({ length: 201 }, (_, i) => "unknown-" + i);
  const chunk = await reset({ ids: missing });
  assert.equal(chunk.skipped, 200);
  assert.ok(chunk.nextCursor);
  assert.equal((await reset({ ids: missing, cursor: chunk.nextCursor })).requested, 1);
  await api("/v3/agents/models", "PATCH", { model: "camelrun/default" });
  const all = await reset({ modelDiffers: true });
  assert.ok(all.switched >= 5);
  assert.deepEqual((await list("modelDiffers=true")).sessions.map((s: any) => s.id), [b.id]);

  await api("/v2/users/customer", "DELETE");
  assert.equal((await list("email=one@example.org")).total, 0);
  assert.equal((await list("personId=customer")).total, 0);
});

test("the reserved unassigned filter never resolves a legacy definition slug", async t => {
  const { api, list } = await sessionClient(t);
  await api("/v2/definitions/unassigned", "PUT", { model: "mock/default" });
  const { id, agentId } = await api("/v3/sessions", "POST", { agent: "unassigned", model: "mock/other" });
  const reset = (agent: string) => api("/v3/sessions/reset-models", "POST", { modelDiffers: true, agent });
  assert.equal((await list("agent=unassigned&modelDiffers=true")).total, 0);
  assert.equal((await reset("unassigned")).requested, 0);
  assert.equal((await api("/v3/sessions/" + id)).model, "mock/other");
  assert.equal((await reset(agentId)).switched, 1);
  assert.equal((await api("/v3/sessions/" + id)).model, "mock/default");
});

test("model reset walks a shrinking filter past a busy first-page session", { timeout: 120_000 }, async t => {
  const { api, list } = await sessionClient(t);
  const { id: agent } = await api("/v3/agents", "POST", { slug: "paged", builtins: ["human"] });
  const ids: string[] = [];
  for (let batch = 0; batch < 34; batch++) {
    const sessions = await Promise.all(Array.from({ length: 6 }, () =>
      api("/v3/sessions", "POST", { agent, model: "mock/other" })));
    ids.push(...sessions.map(s => s.id));
  }
  ids.sort();
  const busy = ids[0]!;
  const run = await api("/v3/sessions/" + busy + "/runs", "POST", {
    prompt: 'Choose [CALL:ask_human {"question":"A or B?"}]', wait: true,
  });
  assert.equal(run.status, "input_required");
  const filter = "agent=" + agent + "&modelDiffers=true&order=id&limit=200";
  const matches = async () => (await list(filter)).sessions.map((s: { id: string }) => s.id);
  const reset = (cursor?: string) => api("/v3/sessions/reset-models", "POST", { agent, modelDiffers: true, cursor });
  assert.equal((await list(filter)).total, ids.length);
  const first = await reset();
  assert.deepEqual(first.skips, [{ id: busy, reason: "session_busy" }]);
  assert.equal(first.switched, 199);
  assert.equal(first.nextCursor, ids[199]);
  assert.deepEqual(await matches(), [busy, ...ids.slice(200)]);
  const last = await reset(first.nextCursor);
  assert.equal(last.switched, 4);
  assert.equal(last.requested, 4);
  assert.equal(last.nextCursor, null);
  assert.deepEqual(await matches(), [busy]);
  assert.equal((await reset()).switched, 0);
});
