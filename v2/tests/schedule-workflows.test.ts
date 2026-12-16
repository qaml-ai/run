import assert from "node:assert/strict";
import { createServer } from "node:http";
import { test } from "node:test";
import type { WorkflowRecord } from "../worker/src/workflows.ts";
import { createMcpClient } from "./helpers/mcp-client.ts";
import { startWorkflowWorker, workflowConfig, workflowPoll } from "./helpers/workflow-fixture.ts";

test("schedule workflows through REST and hosted MCP", async (t) => {
  const until = workflowPoll(15_000, 50);
  const { api, apiKey, baseUrl, tenantId, upsertAgent } = await startWorkflowWorker(t, createServer(), {
    ...workflowConfig("camelrun-schedule-"), until, name: "camelrun-schedule", tenant: "Schedules",
    initialCreditsUsd: 5, lineage: true,
    vars: {
      ADMIN_SECRET: crypto.randomUUID(), VAULT_SECRET: crypto.randomUUID(),
      CAMELFS_BACKEND: "cloudflare", CAMELFS_VM_PREWARM: "off",
    },
  });
  const { call } = createMcpClient({
    defaultBearer: apiKey, send: init => fetch(baseUrl + "/mcp", { method: "POST", ...init }),
  });
  const agent = "scheduled";
  const path = `/v2/agents/${agent}/schedules`;
  const { repoId } = (await api("POST", "/v2/repos", { name: "scripts" })).json;
  assert.ok(repoId);
  const { id } = await upsertAgent(agent, { builtins: ["files"], repoId });
  const workflow = { code: "return input.count + 1", input: { count: 41 }, budgetUsd: 1 };
  const fire = async (agentId: string, count: number) => {
    // Make schedules due after the edits and revocations. The real DO alarm does the dispatch.
    assert.equal((await api("POST", `/test-wf/${agentId}/backdate-schedules`)).status, 204);
    const base = `/v2/agents/${agentId}`;
    const records = await until(
      async () => (await api<{ workflows: WorkflowRecord[] }>("GET", `${base}/workflows`)).json.workflows,
      rows => rows.length >= count && rows.every(row => row.status !== "running"),
      "scheduled workflows to settle",
    );
    assert.equal(records.length, count);
    for (const row of records) assert.equal(row.status, "completed", row.error?.code);
    assert.deepEqual((await api("GET", `${base}/runs`)).json.runs, [], "no prompt or completion turn");
    return records.map(row => row.result);
  };

  await t.test("rejects ambiguous targets, invalid budgets, oversized input and missing scopes", async () => {
    for (const target of [
      {}, { prompt: "also wake", workflow }, { workflow: { ...workflow, codeRef: "task.js" } },
      { workflow: { code: "return (", budgetUsd: 1 } }, { workflow: { budgetUsd: 1 } }, { workflow: { ...workflow, budgetUsd: 0 } },
    ]) {
      assert.equal((await api("POST", path, { intervalSeconds: 60, ...target })).status, 400);
    }
    assert.equal((await api("POST", path, {
      intervalSeconds: 60, workflow: { ...workflow, input: "é".repeat(32768) },
    })).status, 413);
    const key = await api("POST", "/v2/tokens", { scopes: ["agent:admin", "mcp"] });
    assert.equal(key.status, 201);
    const body = { intervalSeconds: 60, workflow };
    assert.equal((await api("POST", path, body, key.json.token)).status, 403);
    assert.equal((await call("add_schedule", { agent, ...body }, key.json.token)).isError, true);
    assert.deepEqual((await api("GET", path)).json.schedules, []);
  });

  await t.test("snapshots repo code at creation and skips one-shots whose creator lost access", async () => {
    const codeRef = "jobs/task.js";
    const write = async (content: string) => {
      const res = await api("POST", `/v2/repos/${repoId}/write`, { puts: [{ path: codeRef, content }] });
      assert.equal(res.status, 200);
    };
    await write("return input === false ? 'original' : 'wrong input'");
    const runAt = Date.now() + 3_600_000;
    const body = { runAt, workflow: { codeRef, input: false, budgetUsd: 2 } };
    const key = await api("POST", "/v2/tokens", { scopes: ["agent:admin", "agent:run"] });
    assert.equal(key.status, 201);
    assert.equal((await api("POST", path, body, key.json.token)).status, 403, "repo:read required");
    assert.equal((await api("POST", path, { runAt, workflow }, key.json.token)).status, 201);
    assert.equal((await api("DELETE", `/v2/tokens/${key.json.id}`)).status, 200);
    const created = await api("POST", path, body);
    assert.equal(created.status, 201);
    assert.equal(created.json.nextDueAt, runAt);
    assert.deepEqual(created.json.workflow, { codeRef, budgetUsd: 2 });
    await write("return 'changed'");
    assert.deepEqual(await fire(id, 1), ["original"]);
    const { schedules } = (await api("GET", path)).json;
    assert.equal(schedules.length, 2);
    assert.ok(schedules.every((s: { enabled: boolean }) => !s.enabled));
    const [{ workflowId }] = (await api("GET", `/v2/agents/${agent}/workflows`)).json.workflows;
    assert.deepEqual(schedules.find((s: { id: string }) => s.id === created.json.id), {
      ...created.json, nextDueAt: 1, enabled: false, lastWorkflowId: workflowId, lastTaskId: `workflow:${agent}:${workflowId}`,
    });
  });

  await t.test("a transient permission check failure preserves the one-shot until a retry", async () => {
    const host = await upsertAgent("retry", { builtins: [] });
    const schedules = `/v2/agents/${host.key}/schedules`;
    const runAt = Date.now() + 3_600_000;
    const saved = await call("add_schedule", { agent: host.key, at: new Date(runAt).toISOString(), workflow });
    assert.equal(saved.isError, false);
    assert.equal(saved.json.nextDueAt, runAt);
    assert.equal((await api("POST", `/test-wf-tenant/${tenantId}/fail-next-inspection`)).status, 204);
    assert.equal((await api("POST", `/test-wf/${host.id}/backdate-schedules`)).status, 204);
    await until(
      async () => (await api("GET", schedules)).json.schedules[0],
      s => s.enabled && s.nextDueAt > Date.now() && s.nextDueAt < runAt,
      "one-shot rescheduled after inspection failure",
    );
    assert.deepEqual((await api("GET", `/v2/agents/${host.key}/workflows`)).json.workflows, []);
    assert.deepEqual(await fire(host.id, 1), [42]);
    assert.equal((await api("GET", schedules)).json.schedules[0].enabled, false);
  });

  await t.test("hosted MCP saves an interval workflow, each tick runs it directly, and a prompt can replace it", async () => {
    const host = await upsertAgent("repeat", { builtins: [] });
    const args = { agent: host.key, id: "recurring", intervalSeconds: 3600 };
    assert.equal((await call("add_schedule", { ...args, workflow: { ...workflow, budgetUsd: 51 } })).isError, true);
    const saved = await call("add_schedule", { ...args, workflow });
    assert.equal(saved.isError, false);
    assert.deepEqual(saved.json.workflow, { budgetUsd: 1 });
    const listed = await call("list_schedules", { agent: host.key });
    assert.equal(listed.isError, false);
    const [schedule] = listed.json.schedules;
    assert.deepEqual(schedule.workflow, { budgetUsd: 1 });
    assert.equal(schedule.prompt, "");
    assert.deepEqual(await fire(host.id, 1), [42]);
    assert.deepEqual(await fire(host.id, 2), [42, 42]);
    const [latest, prior] = (await api("GET", `/v2/agents/${host.key}/workflows`)).json.workflows;
    const [rest] = (await api("GET", `/v2/agents/${host.key}/schedules`)).json.schedules;
    const [mcp] = (await call("list_schedules", { agent: host.key })).json.schedules;
    for (const row of [rest, mcp]) {
      assert.equal(row.lastWorkflowId, latest.workflowId);
      assert.notEqual(row.lastWorkflowId, prior.workflowId);
      assert.equal(row.lastTaskId, `workflow:${host.key}:${latest.workflowId}`);
    }
    const replaced = await call("add_schedule", { ...args, text: "check the inbox" });
    assert.equal(replaced.isError, false);
    const [current] = (await api("GET", `/v2/agents/${host.key}/schedules`)).json.schedules;
    assert.equal(current.prompt, "check the inbox");
    assert.equal(current.workflow, undefined);
    assert.equal(current.lastTaskId, undefined);
  });
});
