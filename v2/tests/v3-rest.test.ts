import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { AGENT_PREFIX, STATUS, UNASSIGNED, UNTITLED_AGENT, sessionStatus, v3ErrorCode } from "../worker/src/v3/model.ts";
import { project } from "../worker/src/v3/wire.ts";
import { agentBindings } from "./helpers/agent-bindings.ts";
import { until } from "./helpers/run-report.ts";
import { startAgentWorker } from "./helpers/test-worker.ts";

test("v3 resource names, lifecycle and error vocabulary", () => {
  assert.equal(AGENT_PREFIX, "agent_");
  assert.equal(UNTITLED_AGENT, "Untitled agent");
  assert.equal(UNASSIGNED, "unassigned");
  assert.deepEqual(STATUS, { active: "active", waiting: "waiting", idle: "idle", deleting: "deleting" });
  assert.equal(v3ErrorCode("definition_not_found"), "agent_not_found");
  assert.equal(v3ErrorCode("agent_not_found"), "session_not_found");
  assert.equal(v3ErrorCode("agent_busy"), "session_busy");
  assert.equal(v3ErrorCode("run_not_found"), "run_not_found");
  assert.equal(sessionStatus({ running: false, queued: true, waiting: false }), STATUS.active);
  assert.equal(sessionStatus({ running: true, queued: false, waiting: true }), STATUS.active);
  const output = { agentId: "customer", error: { code: "definition_not_found" } };
  assert.deepEqual(project({ run: { agentId: "a", output }, groupBy: "errorCode", groups: [{ key: "agent_busy" }] }),
    { run: { sessionId: "a", output }, groupBy: "errorCode", groups: [{ key: v3ErrorCode("agent_busy") }] });
});

test("v2 and v3 share a tenant, durable sessions and run data", { timeout: 90_000 }, async t => {
  const dir = mkdtempSync(join(tmpdir(), "v3-rest-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const worker = await startAgentWorker(dir, {
    name: "v3-rest",
    main: "fixtures/obs-errors-calls-worker.ts",
    vars: {
      VAULT_SECRET: "v3-test-fixture", DEFAULT_MODEL: "mock/default", ALLOW_MOCK_MODELS: "1",
      DURABLE_TASK_ENGINE: "cloudflare_workflows",
    },
    ...agentBindings({ lineage: true, buckets: true, codemode: true }),
    workflows: [{ name: "v3-rest-delete", binding: "AGENT_DELETION_WORKFLOW", class_name: "AgentDeletionWorkflow" }],
  });
  t.after(() => worker.dispose());
  const origin = (await worker.url).origin;

  function client(token: string) {
    async function request(path: string, method = "GET", body?: unknown, headers?: Record<string, string>) {
      return fetch(origin + path, {
        method, headers: { authorization: `Bearer ${token}`, "content-type": "application/json", ...headers },
        body: body === undefined ? undefined : JSON.stringify(body),
        signal: AbortSignal.timeout(20_000),
      });
    }
    async function api(...args: Parameters<typeof request>) {
      const res = await request(...args);
      const data = await res.json() as Record<string, any>;
      assert.ok(res.ok, `${args[1] ?? "GET"} ${args[0]}: ${res.status} ${data.error?.code}`);
      return data;
    }
    async function rejects(status: number, code: string, ...args: Parameters<typeof request>) {
      const res = await request(...args);
      assert.equal(res.status, status, `${args[1] ?? "GET"} ${args[0]}`);
      assert.equal((await res.json() as { error: { code: string } }).error.code, code);
    }
    return { api, rejects };
  }
  async function tenant() {
    const init = await fetch(origin + "/__obs-test/init", { method: "POST" });
    assert.equal(init.status, 200);
    return client((await init.json() as { apiKey: string }).apiKey);
  }

  await t.test("slug and opaque ID name the same agent, and edits affect only future sessions", async () => {
    const { api, rejects } = await tenant();
    const first = await api("/v3/agents", "POST", {
      slug: "support", name: "Support", instructions: "one", model: "mock/default",
    });
    assert.ok(first.id.startsWith(AGENT_PREFIX));
    assert.equal(first.slug, "support");
    assert.equal(first.name, "Support");
    await rejects(412, v3ErrorCode("definition_exists"), "/v3/agents", "POST", { slug: first.slug });
    await rejects(400, "invalid_request", "/v3/agents/support", "PATCH", { slug: "changed" });
    assert.equal((await api("/v3/agents/support")).id, first.id);
    assert.equal((await api(`/v3/agents/${first.id}`)).config.instructions, "one");
    const session = await api("/v3/sessions", "POST", { key: "customer", agent: first.id });
    assert.match(session.id, /^agt_/);
    assert.equal(session.agent.id, first.id);
    assert.equal(session.agentRevision, first.updatedAt);
    assert.equal(session.status, STATUS.idle);
    assert.equal("agentToken" in session, false);
    const beforeRename = await api("/v2/definitions/support");
    const renamed = await api(`/v3/agents/${first.id}`, "PATCH", { name: "Help desk" });
    assert.deepEqual(await api("/v2/definitions/support"), beforeRename);
    assert.equal(renamed.updatedAt, first.updatedAt);
    assert.equal(renamed.slug, first.slug);
    assert.equal(renamed.id, first.id);
    assert.equal(renamed.name, "Help desk");
    assert.equal(renamed.config.instructions, "one");
    const replaced = await api("/v3/agents/support", "PUT", { instructions: "two", name: "Help desk" });
    assert.equal(replaced.id, first.id);
    assert.equal(replaced.config.model, undefined);
    const original = await api("/v3/sessions/customer");
    assert.equal(original.agent.id, first.id);
    assert.equal(original.agentRevision, first.updatedAt);
    assert.equal(original.instructions, "one");
    assert.equal("definition" in original, false);
    const next = await api("/v3/sessions", "POST", { key: "second", agent: first.slug });
    assert.equal((await api(`/v3/sessions/${next.id}`)).instructions, "two");
    for (const ref of [first.id, first.slug]) {
      assert.deepEqual((await api(`/v3/sessions?agent=${ref}`)).sessions.map((s: { id: string }) => s.id).sort(),
        [session.id, next.id].sort());
    }

    const v2 = await api("/v2/definitions/support");
    assert.deepEqual(Object.keys(v2).sort(), ["config", "createdAt", "slug", "updatedAt"]);
    assert.deepEqual(v2.config, { instructions: "two" });
    assert.equal((await api("/v2/agents/customer")).definition, first.slug);
    await api(`/v3/agents/${first.id}`, "DELETE");
    await rejects(404, v3ErrorCode("definition_not_found"), `/v3/agents/${first.id}`);
    await rejects(404, v3ErrorCode("definition_not_found"), "/v3/sessions", "POST", { agent: first.slug });
    const fresh = await api("/v3/agents", "POST", { slug: first.slug, name: "New support" });
    assert.notEqual(fresh.id, first.id);
    assert.deepEqual((await api("/v3/sessions?agent=support")).sessions, []);
    assert.equal((await api(`/v3/sessions?agent=${first.id}`)).sessions.length, 2);
    assert.equal((await api("/v3/sessions/customer")).agent.id, first.id);
    const fork = await api("/v2/agents/customer/fork", "POST", { key: "fork-after-replacement", forkRepo: false });
    const child = await api(`/v3/sessions/${fork.id}`);
    assert.equal(child.kind, "system");
    assert.notEqual(child.agent?.id, fresh.id);
    await rejects(404, v3ErrorCode("agent_not_found"), "/v3/sessions/absent");
    await rejects(404, "agent_not_found", "/v2/agents/absent");
    await rejects(404, "definition_not_found", "/v2/agents/missing", "PUT", { definition: "absent" });
  });

  await t.test("v2-created definitions acquire an ID stable across writes and distinct after v2 deletion", async () => {
    const { api } = await tenant();
    const path = "/v2/definitions/legacy";
    const server = { name: "help", url: "https://help.example/mcp", headers: { Authorization: "fixture" } };
    await api(path, "PUT", { instructions: "one", mcpServers: [server] });
    await api("/v2/agents/old", "PUT", { definition: "legacy" });
    const before = await api(path);
    const first = await api("/v3/agents/legacy");
    assert.ok(first.id.startsWith(AGENT_PREFIX));
    assert.equal(first.config.mcpServers[0].headers.Authorization, "***");
    assert.deepEqual(await api(path), before);
    await api(path, "PUT", { instructions: "two" });
    assert.equal((await api("/v3/agents")).agents[0].id, first.id);
    await api(path, "DELETE");
    await api(path, "PUT", { instructions: "three" });
    assert.notEqual((await api("/v3/agents/legacy")).id, first.id);
    assert.equal((await api("/v3/sessions/old")).agent.id, first.id);
    assert.deepEqual((await api("/v3/sessions?agent=legacy")).sessions, []);
  });

  await t.test("inline retries reuse one private agent and do not create a v2 definition", async () => {
    const { api, rejects } = await tenant();
    await rejects(404, "repo_not_found", "/v3/sessions", "POST", { repoId: "missing" });
    assert.deepEqual((await api("/v3/agents")).agents, []);
    const create = () => api("/v3/sessions", "POST", { instructions: "private" }, { "Idempotency-Key": "request-7" });
    const first = await create();
    assert.equal(first.agent.name, UNTITLED_AGENT);
    const retry = await create();
    assert.equal(retry.id, first.id);
    assert.equal(retry.agent.id, first.agent.id);
    assert.equal("sessionToken" in retry, false);
    assert.equal("requestHash" in retry, false);
    await rejects(409, "idempotency_conflict", "/v3/sessions", "POST", { instructions: "different" }, { "Idempotency-Key": "request-7" });
    assert.equal((await api("/v3/sessions")).sessions.length, 1);
    const { agents } = await api("/v3/agents");
    assert.equal(agents.length, 1);
    assert.equal(agents[0].id, first.agent.id);
    assert.equal(agents[0].config.instructions, "private");
    const path = `/v3/agents/${first.agent.id}`;
    await api(path, "PATCH", { name: "Now named" });
    assert.equal((await api(path)).name, "Now named");
    const hidden = `/v2/definitions/${first.agent.slug}`;
    await rejects(404, "not_found", hidden);
    await rejects(412, "definition_exists", hidden, "PUT", { instructions: "replace" });
    await rejects(404, "not_found", hidden, "DELETE");
    assert.equal((await api(path)).config.instructions, "private");
    const keyed = () => api("/v3/sessions", "POST", { key: "keyed", instructions: "private" });
    const [second, concurrent] = await Promise.all([keyed(), keyed()]);
    assert.notEqual(second.agent.id, first.agent.id);
    assert.equal(concurrent.id, second.id);
    assert.equal(concurrent.agent.id, second.agent.id);
    assert.equal((await api("/v3/agents")).agents.length, 2);
    assert.deepEqual((await api("/v2/definitions")).definitions, []);
  });

  await t.test("legacy inline sessions are unassigned and forks are opt-in", async () => {
    const { api } = await tenant();
    const inline = await api("/v2/agents/inline", "PUT", { model: "mock/default", builtins: [] });
    const fork = await api("/v2/agents/inline/fork", "POST", { key: "customer-copy", forkRepo: false });
    const { sessions } = await api(`/v3/sessions?agent=${UNASSIGNED}`);
    assert.equal(sessions.length, 1);
    assert.equal(sessions[0].id, inline.id);
    assert.equal(sessions[0].agent, null);
    assert.equal((await api("/v3/sessions")).sessions.length, 1);
    const all = await api("/v3/sessions?includeSystem=true");
    assert.equal(all.sessions.find((s: { id: string }) => s.id === fork.id).kind, "system");
    assert.deepEqual((await api("/v3/agents")).agents, []);
    assert.equal((await api("/v2/agents")).agents.length, 2);
  });

  await t.test("session tokens and legacy scopes retain their boundaries across versions", async () => {
    const { api } = await tenant();
    const agent = await api("/v3/agents", "POST", { slug: "shared", model: "mock/default", builtins: [] });
    const a = await api("/v3/sessions", "POST", { agent: agent.id, key: "a" });
    const b = await api("/v3/sessions", "POST", { agent: agent.id, key: "b" });
    assert.ok(a.sessionToken?.startsWith("agt_tok_"));
    const scoped = client(a.sessionToken);
    assert.equal((await scoped.api("/v2/agents/a")).id, a.id);
    assert.equal((await scoped.api("/v3/sessions/a")).id, a.id);
    await scoped.rejects(403, "forbidden", "/v3/sessions/b");
    await scoped.rejects(403, "forbidden", `/v3/sessions/${b.id}/messages`, "POST", { prompt: "forbidden" });
    await scoped.rejects(403, "forbidden", "/v3/sessions/a", "DELETE");
    await scoped.rejects(403, "forbidden", "/v3/sessions", "POST", { agent: agent.id });
    const own = await scoped.api("/v3/sessions/a/runs", "POST", { prompt: "allowed", wait: true });
    assert.equal(own.sessionId, a.id);
    const sibling = client(b.sessionToken);
    await scoped.rejects(403, "forbidden", "/v3/sessions");
    await sibling.rejects(403, "forbidden", `/v3/sessions/a/runs/${own.id}/calls`);
    await sibling.rejects(404, "run_not_found", `/v3/runs/${own.id}/calls`);
    assert.equal((await scoped.api(`/v3/runs/${own.id}`)).sessionId, a.id);
    const other = await tenant();
    await other.rejects(404, v3ErrorCode("definition_not_found"), `/v3/agents/${agent.id}`);
    await other.rejects(404, v3ErrorCode("agent_not_found"), `/v3/sessions/${a.id}`);
    const wildcard = client((await api("/v2/tokens", "POST", { scopes: ["agent:*"] })).token);
    assert.equal((await wildcard.api("/v3/sessions/b")).id, b.id);
    for (const { rejects } of [scoped, wildcard]) {
      await rejects(403, "forbidden", "/v3/agents", "POST", { slug: "extra" });
      await rejects(403, "forbidden", `/v3/agents/${agent.id}`, "PATCH", { name: "new" });
      await rejects(403, "forbidden", "/v3/agents/shared", "PUT", { instructions: "new" });
      await rejects(403, "forbidden", "/v3/agents/shared", "DELETE");
      await rejects(403, "forbidden", "/v3/sessions", "POST", { key: "implicit" });
    }
    assert.equal((await api("/v3/agents")).agents.length, 1);
  });

  await t.test("a parked workflow stays active on a timer and waits on a person", async () => {
    const { api } = await tenant();
    const s = await api("/v3/sessions", "POST", { key: "work", builtins: ["human"] });
    const path = `/v3/sessions/${s.id}`;
    const workflows = "/v2/agents/work/workflows";
    for (const [code, kind, status] of [
      ["await wf.sleep(60_000);", "timer", STATUS.active],
      ['return await wf.tool("ask_human", { question: "Proceed?" });', "human", STATUS.waiting],
    ] as const) {
      const { workflowId } = await api(workflows, "POST", { code, wait: false });
      const workflow = `${workflows}/${workflowId}`;
      const parked = await until(() => api(workflow), w => w.status === "parked", `${kind} wait`);
      assert.equal(parked.waiting[0].kind, kind);
      assert.equal((await api(path)).status, status);
      assert.equal((await api(`/v3/sessions?status=${status}`)).sessions[0].id, s.id);
      const { workflowWaits } = await api(path + "/inputs");
      assert.equal(workflowWaits.length, kind === "human" ? 1 : 0);
      await api(workflow + "/cancel", "POST");
      await until(() => api(path), state => state.status === STATUS.idle, "workflow cancellation");
    }
  });

  await t.test("status follows open work, including a queued run behind a human input", async () => {
    const { api } = await tenant();
    const s = await api("/v3/sessions", "POST", { key: "chat", builtins: ["human"], model: "mock/default" });
    const path = `/v3/sessions/${s.id}`;
    async function check(status: string) {
      assert.equal((await api(path)).status, status);
      const { sessions } = await api(`/v3/sessions?status=${status}`);
      assert.equal(sessions.length, 1);
      assert.equal(sessions[0].id, s.id);
      assert.equal(sessions[0].status, status);
    }
    await check(STATUS.idle);
    const active = await api(path + "/runs", "POST", { prompt: "[DELAY:10000] wait", wait: false });
    await check(STATUS.active);
    assert.deepEqual((await api(`/v3/sessions?status=${STATUS.idle}`)).sessions, []);
    await api(path + `/runs/${active.id}/cancel`, "POST");
    await until(() => api(path), state => state.status === STATUS.idle, "cancelled run to release session");
    const waiting = await api(path + "/messages", "POST", { prompt: 'Choose [CALL:ask_human {"question":"A or B?"}]', wait: true });
    assert.equal(waiting.status, "input_required");
    assert.equal(waiting.sessionId, s.id);
    assert.equal("agentId" in waiting, false);
    const queued = await api(path + "/runs", "POST", { prompt: "follow up", supersedeInputs: false, wait: false });
    assert.equal(queued.status, "queued");
    await check(STATUS.waiting);
    const input = (await api(path + "/inputs")).runs[0].inputs[0];
    const answered = await api(path + `/inputs/${input.id}`, "POST", { answer: "A", wait: true });
    assert.equal(answered.status, "completed");
    const run = path + `/runs/${waiting.id}`;
    const flat = `/v3/runs/${waiting.id}`;
    await until(() => api(path + `/runs/${queued.id}`), r => r.status === "completed", "queue to drain");
    await check(STATUS.idle);
    assert.equal((await api(run)).sessionId, s.id);
    await until(() => api("/v3/runs"), page => page.runs.some((r: { runId: string, sessionId: string }) =>
      r.runId === waiting.id && r.sessionId === s.id), "session run in tenant index");
    assert.equal((await api(flat)).sessionId, s.id);
    const summary = await api(`/v3/runs/summary?session=${s.id}&groupBy=session`);
    assert.equal(summary.groupBy, "session");
    assert.equal(summary.scope.filters.session, s.id);
    assert.equal(summary.groups[0].sessionKey, "chat");
    const { calls } = await api(run + "/calls");
    assert.ok(calls.some((c: { kind: string }) => c.kind === "model"));
    assert.ok(calls.some((c: { kind: string }) => c.kind === "tool"));
    assert.deepEqual((await api(flat + "/calls")).calls, calls);
    assert.equal((await api(`/v2/agents/chat/runs/${waiting.id}`)).agentId, s.id);
    const deletion = await api(path, "DELETE");
    assert.equal(deletion.sessionId, s.id);
    assert.equal(deletion.statusUrl, path + "/deletion");
    assert.equal((await api(deletion.statusUrl)).sessionId, s.id);
  });
});
