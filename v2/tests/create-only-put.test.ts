import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { fileURLToPath } from "node:url";
import { unstable_startWorker } from "wrangler";
import { CamelRun } from "../sdk/src/index.ts";

async function start(t: TestContext, oldTenant = false) {
  const dir = mkdtempSync(join(tmpdir(), "create-only-put-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const config = join(dir, "wrangler.json");
  const admin = "fixture-admin";
  writeFileSync(config, JSON.stringify({
    name: oldTenant ? "create-only-put-old-tenant" : "create-only-put",
    main: fileURLToPath(new URL("./fixtures/create-only-worker.ts", import.meta.url)),
    compatibility_date: "2026-11-05",
    compatibility_flags: ["nodejs_compat", "enhanced_error_serialization"],
    vars: {
      DURABLE_TASK_ENGINE: "cloudflare_workflows", ADMIN_SECRET: admin, VAULT_SECRET: "fixture-create-only-vault-32-bytes-minimum", DEFAULT_MODEL: "mock/echo",
      ...(oldTenant ? { OLD_TENANT: "1" } : { FAIL_INIT: "1" }),
    },
    durable_objects: {
      bindings: [{ name: "TENANT_DO", class_name: "TenantDO" }, { name: "AGENT_DO", class_name: "AgentDO" }],
      code_update_strategy: { mode: "deferred", max_delay: 86400 },
    },
    workflows: [{
      name: oldTenant ? "create-only-put-old-tenant-agent-deletion" : "create-only-put-agent-deletion",
      binding: "AGENT_DELETION_WORKFLOW", class_name: "AgentDeletionWorkflow",
    }],
    migrations: [{ tag: "v1", new_sqlite_classes: ["TenantDO", "AgentDO"] }],
  }));
  const worker = await unstable_startWorker({
    config, dev: { persist: false, logLevel: "none", server: { hostname: "127.0.0.1", port: 0 }, inspector: false },
  });
  t.after(() => worker.dispose());
  const baseUrl = "https://create-only.test";
  const tenant = await CamelRun.createTenant({
    baseUrl, fetch: worker.fetch.bind(worker) as unknown as typeof fetch, adminKey: admin, name: "create-only", initialCreditsUsd: 5,
  });

  function request(path: string, method = "GET", body?: unknown, ifNoneMatch?: string) {
    return worker.fetch(baseUrl + "/v2/" + path, {
      method,
      headers: {
        authorization: `Bearer ${tenant.apiKey}`, "content-type": "application/json",
        ...(ifNoneMatch === undefined ? {} : { "If-None-Match": ifNoneMatch }),
      },
      body: body === undefined ? undefined : JSON.stringify(body),
      signal: AbortSignal.timeout(10_000),
    });
  }
  const create = (path: string, body: unknown) => request(path, "PUT", body, "*");
  async function indexEntry(key: string) {
    const { agents } = await read<{ agents: Array<{ key: string; updatedAt: number }> }>(await request("agents"));
    return agents.find(agent => agent.key === key);
  }
  /** `DELETE` answers 202 and a Workflow deletes the agent; its key is free once the deletion has finished. */
  async function deleteAgent(path: string) {
    const res = await request(path, "DELETE");
    assert.ok(res.status === 202 || res.status === 200, `DELETE ${path}: ${res.status}`);
    const { agentId } = await res.json() as { agentId: string };
    const until = Date.now() + 20_000;
    for (;;) {
      const { status } = await read<{ status: string }>(await request(`agents/${agentId}/deletion`));
      if (status === "deleted") return;
      if (Date.now() > until) assert.fail(`deletion of ${agentId} did not finish: ${status}`);
      await new Promise(resolve => setTimeout(resolve, 100));
    }
  }
  return { request, create, indexEntry, deleteAgent };
}

type Reply = { status: number; json(): Promise<unknown> };

async function read<T = Record<string, unknown>>(res: Reply, expected = 200): Promise<T> {
  assert.equal(res.status, expected);
  return await res.json() as T;
}

async function expectError(res: Reply, status: number, code: string) {
  const { error } = await read<{ error: { code: string } }>(res, status);
  assert.equal(error.code, code);
}

test("create-only PUTs on current Durable Objects", { timeout: 60_000 }, async t => {
  const { request, create, indexEntry, deleteAgent } = await start(t);

  await t.test("an agent conflict preserves the config and index, skips its prompt and holds no slot", async () => {
    const path = "agents/original";
    const first = await read(await create(path, { instructions: "first", model: "mock/echo" }), 201);
    assert.equal(first.created, true);
    const before = await indexEntry("original");
    assert.equal(typeof before?.updatedAt, "number");

    await expectError(await create(path, { instructions: "second", prompt: "skip me" }), 412, "agent_exists");
    assert.deepEqual(await indexEntry("original"), before);
    const state = await read(await request(path));
    assert.equal(state.instructions, "first");
    assert.equal(state.lastRun, null);
    const me = await read<{ busyAgents: { active: number } }>(await request("me"));
    assert.equal(me.busyAgents.active, 0);
    const run = await read(await request(path + "/runs", "POST", { prompt: "hello", wait: true }));
    assert.equal(run.status, "completed");

    const update = await read(await request(path, "PUT", { instructions: "plain update" }));
    assert.equal(update.created, false);
    assert.equal(update.id, first.id);
    assert.equal((await read(await request(path))).instructions, "plain update");
    await expectError(await create(path, {}), 412, "agent_exists");
    await deleteAgent(path);
    assert.equal((await read(await create(path, {}), 201)).created, true);
  });

  await t.test("a create-only PUT by agent id preserves the agent config", async () => {
    const { id } = await read<{ id: string }>(await create("agents/original-by-id", { instructions: "original" }), 201);
    assert.match(id, /^agt_/);
    const path = "agents/" + id;
    const before = await read(await request(path));
    await expectError(await create(path, { instructions: "overwrite" }), 412, "agent_exists");
    assert.deepEqual(await read(await request(path)), before);
  });

  await t.test("a definition conflict preserves the redacted config and timestamp", async () => {
    const path = "definitions/original";
    const server = { name: "example", url: "https://example.com/mcp", headers: { Authorization: "fixture-value" } };
    const saved = await read(await create(path, { instructions: "first", mcpServers: [server] }));
    assert.deepEqual(saved.config, { instructions: "first", mcpServers: [{ ...server, headers: { Authorization: "***" } }] });
    assert.equal(typeof saved.updatedAt, "number");
    await expectError(await create(path, { instructions: "second" }), 412, "definition_exists");
    const current = await read(await request(path));
    assert.deepEqual(current.config, saved.config);
    assert.equal(current.updatedAt, saved.updatedAt);

    const update = await read(await request(path, "PUT", { instructions: "plain update" }));
    assert.deepEqual(update.config, { instructions: "plain update" });
    await read(await request(path, "DELETE"));
    await read(await create(path, { instructions: "recreated" }));
  });

  for (const [resource, success, conflict] of [["agents", 201, "agent_exists"], ["definitions", 200, "definition_exists"]] as const) {
    await t.test(`concurrent ${resource} PUTs preserve the winner's config`, async () => {
      const path = resource + "/race";
      const inputs = [{ instructions: "first" }, { instructions: "second" }];
      const replies = await Promise.all(inputs.map(input => create(path, input)));
      assert.deepEqual(replies.map(res => res.status).sort(), [success, 412]);
      const winner = replies.findIndex(res => res.status === success);
      await expectError(replies[1 - winner], 412, conflict);
      const stored = await read<{ instructions?: string; config?: { instructions: string } }>(await request(path));
      assert.equal(resource === "agents" ? stored.instructions : stored.config?.instructions, inputs[winner].instructions);
    });

    await t.test(`invalid If-None-Match never creates ${resource}`, async () => {
      const path = resource + "/invalid";
      for (const header of ["abc", '"abc"', 'W/"x"', "*, *"]) {
        await expectError(await request(path, "PUT", {}, header), 400, "invalid_request");
        assert.equal((await request(path)).status, 404);
      }
    });
  }

  await t.test("init failure after writing frees the key for an immediate create-only retry", async () => {
    const key = "fail-init-once";
    const path = "agents/" + key;
    const failed = await create(path, { instructions: "failed" });
    assert.ok(failed.status >= 500 && failed.status < 600);
    assert.equal((await request(path)).status, 404);
    assert.equal(await indexEntry(key), undefined);
    assert.equal((await read(await create(path, { instructions: "retried" }), 201)).created, true);
    assert.equal((await read(await request(path))).instructions, "retried");
  });

  await t.test("an invalid definition network frees the claimed key before init", async () => {
    const definition = "bad-network";
    const definitionPath = "definitions/" + definition;
    const key = "bad-network-agent";
    const path = "agents/" + key;
    await read(await request(definitionPath, "PUT", { network: { allowedHosts: ["https://example.com/path"] } }));
    await expectError(await create(path, { definition }), 400, "invalid_request");
    assert.equal((await request(path)).status, 404);
    assert.equal(await indexEntry(key), undefined);

    await read(await request(definitionPath, "PUT", { network: { allowedHosts: ["example.com"] } }));
    await read(await create(path, { definition }), 201);
  });

  await t.test("policy rejection before init writes releases the claim and preacquired slot", async () => {
    const path = "agents/browser";
    const network = { allowedHosts: ["example.com"] };
    await expectError(await create(path, { network, builtins: ["browser"], prompt: "skip me" }), 400, "invalid_request");
    assert.equal((await request(path)).status, 404);
    assert.equal(await indexEntry("browser"), undefined);
    const me = await read<{ busyAgents: { active: number } }>(await request("me"));
    assert.equal(me.busyAgents.active, 0);
    await read(await create(path, { network }), 201);
  });

  await t.test("a deletion that cannot start keeps the index, and a failed plain PUT can still be completed", async () => {
    const retained = "agents/fail-init-refuse-destroy";
    const failure = await read(await create(retained, { instructions: "retained" }), 500);
    assert.deepEqual(failure.error, { code: "internal_error", message: "Injected failure after initAgent" });
    await expectError(await create(retained, {}), 412, "agent_exists");
    assert.equal((await read(await request(retained))).instructions, "retained");

    const plain = "agents/fail-init-plain";
    assert.equal((await request(plain, "PUT", {})).status, 500);
    assert.equal((await read(await request(plain, "PUT", { instructions: "updated" }))).created, false);
    assert.equal((await read(await request(plain))).instructions, "updated");
  });
});

test("create-only PUTs fail closed on an older TenantDO and plain PUTs still upsert", { timeout: 30_000 }, async t => {
  const { request, create } = await start(t, true);
  for (const [resource, success] of [["agents", 201], ["definitions", 200]] as const) {
    const path = resource + "/skew";
    await expectError(await create(path, {}), 503, "create_only_unavailable");
    assert.equal((await request(path)).status, 404);
    await read(await request(path, "PUT", { instructions: "first" }), success);
    await read(await request(path, "PUT", { instructions: "plain update" }));
  }
});
