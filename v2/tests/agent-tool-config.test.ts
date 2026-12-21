import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { type AgentHandle, CamelRun } from "../sdk/src/index.ts";
import { startAgentWorker } from "./helpers/test-worker.ts";

test("native agent tool lists and legacy storage", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "agent-tool-config-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const adminKey = "fixture-admin";
  const worker = await startAgentWorker(dir, {
    name: "agent-tool-config",
    main: "fixtures/tool-header-sealing-worker.ts",
    vars: {
      ADMIN_SECRET: adminKey, VAULT_SECRET: "fixture-agent-tool-config-32-bytes",
      DEFAULT_MODEL: "mock/echo", DURABLE_TASK_ENGINE: "cloudflare_workflows",
    },
    durable_objects: {
      bindings: [{ name: "TENANT_DO", class_name: "TenantDO" }, { name: "AGENT_DO", class_name: "AgentDO" }],
      code_update_strategy: { mode: "deferred", max_delay: 86400 },
    },
    migrations: [{ tag: "v1", new_sqlite_classes: ["TenantDO", "AgentDO"] }],
    workflows: [{ name: "tool-config-deletion", binding: "AGENT_DELETION_WORKFLOW", class_name: "AgentDeletionWorkflow" }],
  });
  t.after(() => worker.dispose());
  const baseUrl = "https://tool-config.test";
  const fetch = worker.fetch.bind(worker) as unknown as typeof globalThis.fetch;
  const tenant = await CamelRun.createTenant({ baseUrl, fetch, adminKey, name: "tool-config", initialCreditsUsd: 5 });
  const camel = new CamelRun({ baseUrl, fetch, apiKey: tenant.apiKey });
  t.after(() => camel.close());
  const request = (path: string, method = "GET", body?: unknown) => worker.fetch(baseUrl + path, {
    method,
    headers: { authorization: `Bearer ${tenant.apiKey}`, "content-type": "application/json" },
    body: body === undefined ? undefined : JSON.stringify(body),
    signal: AbortSignal.timeout(10_000),
  });
  const tools = { builtins: ["bash"] };

  for (const resource of ["agents", "definitions"]) {
    await t.test(`${resource} reject unknown runtime token formats`, async () => {
      const res = await request(`/v2/${resource}/bad-format`, "PUT", {
        mcpServers: [{ name: "docs", url: "https://example.com/mcp", auth: { type: "runtime", tokenFormat: "typo" } }],
      });
      assert.equal(res.status, 400);
      assert.equal((await res.json() as { error: { code: string } }).error.code, "invalid_tool_auth");
    });
    await t.test(`${resource} reject non-array lists on create and update`, async () => {
      const path = `/v2/${resource}/invalid`;
      for (const body of [{ tools }, { mcpServers: {} }, { tools: null }, { mcpServers: "docs" }]) {
        const res = await request(path, "PUT", body);
        assert.equal(res.status, 400);
        assert.equal((await res.json() as { error: { code: string } }).error.code, "invalid_request");
      }
      assert.equal((await request(path)).status, 404);
      assert.equal((await request(path, "PUT", { tools: [], mcpServers: [] })).status, resource === "agents" ? 201 : 200);
      assert.equal((await request(path, "PUT", { tools })).status, 400);
    });
  }

  // The fixture updates AgentDO's config_json directly and clears its in-memory cache.
  async function seedLegacyAgent(key: string, fields: Record<string, unknown>) {
    const agent = await camel.agents.upsert(key, { model: "mock/echo" });
    const agentId = agent.id;
    const raw = await request("/_test/agent-raw", "POST", { agentId });
    const { result } = await raw.json() as { result: { config_json: string } };
    const json = JSON.stringify({ ...JSON.parse(result.config_json), ...fields });
    assert.equal((await request("/_test/agent-write-raw", "POST", { agentId, json })).status, 200);
    return agent;
  }

  await t.test("an unused agent with object tools in SQLite can be deleted", async () => {
    const key = "legacy-tools";
    await seedLegacyAgent(key, { tools });
    const deletion = await camel.agents.delete(key, { wait: true, timeoutMs: 20_000 });
    assert.equal(deletion.status, "deleted", JSON.stringify(deletion));
    assert.equal((await request(`/v2/agents/${key}`)).status, 404);
  });

  await t.test("Pi can start with malformed lists in an existing agent", async () => {
    const agent = await seedLegacyAgent("legacy-run", { tools, mcpServers: {} });
    const run = await agent.run("hello");
    assert.equal(run.status, "completed", JSON.stringify(run.error));
  });

  async function checkClientTool(agent: AgentHandle, name: string) {
    const run = await agent.run(`Check [CALL:${name} {}]`);
    assert.equal(run.status, "input_required", JSON.stringify(run));
    assert.deepEqual(run.inputs[0]!.prompt, { clientTool: true, tool: name, args: {} });
    const done = await agent.answerInput(run.inputs[0]!.id, {
      answer: { content: [{ type: "text", text: "from client" }] },
    });
    assert.equal(done.status, "completed", JSON.stringify(done));
  }

  await t.test("a stored web_fetch client tool handles the call even with web builtins disabled", async () => {
    const agent = await seedLegacyAgent("native-web-fetch", {
      model: "mock/default", builtins: [],
      tools: [{ name: "web_fetch", client: true, parameters: { type: "object", properties: {} } }],
    });
    await checkClientTool(agent, "web_fetch");
  });

  await t.test("web and workflow collisions and repeated custom names keep the first custom handler", async () => {
    const names = ["web_fetch", "web_search", "web_extract", "web_screenshot", "run_workflow", "get_workflow", "stop_workflow", "lookup"];
    const schema = { description: "Custom lookup", parameters: { type: "object", properties: {} } };
    const agent = await camel.agents.upsert("custom-collisions", {
      model: "mock/default", builtins: ["web_fetch", "web_search", "web_extract", "web_screenshot", "workflows"],
      tools: [...names.map(name => ({ ...schema, name, client: true })), { ...schema, name: "lookup" }],
    });
    for (const name of names) await checkClientTool(agent, name);
  });

  await t.test("old definitions cannot propagate malformed lists to new agents", async () => {
    const slug = "legacy-definition";
    assert.equal((await request(`/v2/definitions/${slug}`, "PUT", {})).status, 200);
    const write = await request("/_test/definition-write-raw", "POST", {
      tenantId: tenant.tenantId, slug, json: JSON.stringify({ tools, mcpServers: {} }),
    });
    assert.equal(write.status, 200);
    const definition = await request(`/v2/definitions/${slug}`);
    assert.deepEqual((await definition.json() as { config: unknown }).config, { tools: [], mcpServers: [] });
    const agent = await camel.agents.upsert("from-definition", { definition: slug });
    const raw = await request("/_test/agent-raw", "POST", { agentId: agent.id });
    const { result } = await raw.json() as { result: { config_json: string } };
    const config = JSON.parse(result.config_json);
    assert.deepEqual(config.tools, []);
    assert.deepEqual(config.mcpServers, []);
  });
});
