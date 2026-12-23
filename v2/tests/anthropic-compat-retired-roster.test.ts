import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import Anthropic from "@anthropic-ai/sdk";
import { CamelRun } from "../sdk/src/index.ts";
import { startAgentWorker, waitForWorkerHealth } from "./helpers/test-worker.ts";

test("Managed Agents refreshes retired roster pins when tools or vault bindings change", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "camelrun-retired-roster-"));
  const adminKey = "fixture-retired-roster-admin";
  const worker = await startAgentWorker(dir, {
    name: "camelrun-retired-roster-test",
    main: "./fixtures/retired-models-worker.ts",
    vars: { ADMIN_SECRET: adminKey, VAULT_SECRET: "fixture-retired-roster-vault-32bytes!", CAMELFS_URL: "http://127.0.0.1:9", DEFAULT_MODEL: "mock/default" },
    durable_objects: { bindings: [{ name: "TENANT_DO", class_name: "TenantDO" }, { name: "AGENT_DO", class_name: "RetiredModelAgent" }] },
    migrations: [{ tag: "v1", new_sqlite_classes: ["TenantDO", "RetiredModelAgent"] }],
  });
  t.after(async () => {
    await worker.dispose();
    rmSync(dir, { recursive: true, force: true });
  });
  const baseUrl = (await worker.url).origin;
  await waitForWorkerHealth(baseUrl);
  const { apiKey, tenantId } = await CamelRun.createTenant({ baseUrl, adminKey, name: "roster", initialCreditsUsd: 5 });
  const client = new Anthropic({ baseURL: `${baseUrl}/anthropic`, apiKey, maxRetries: 0 });
  const vault = await client.beta.vaults.create({ display_name: "roster" });
  const url = "https://example.com/mcp";
  const credential = await client.beta.vaults.credentials.create(vault.id, { auth: { type: "static_bearer", mcp_server_url: url, token: "fixture-roster" } });
  const lead = await client.beta.agents.create({
    name: "Lead",
    model: "mock/default",
    multiagent: {
      type: "multiagent_20261001",
      subagents: { type: "enabled", predefined_agents: [{ type: "self" }], inline_agents: { type: "disabled" } },
      workflows: { type: "disabled" },
    },
  } as never);
  const env = await client.beta.environments.create({ name: "roster", config: { type: "cloud" } });
  const session = await client.beta.sessions.create({ agent: lead.id, environment_id: env.id, vault_ids: [vault.id] });
  const slug = `cma_${session.id}_self`;
  const pin = async (model: string) => {
    const res = await fetch(`${baseUrl}/_test/pin-definition-model`, { method: "POST", body: JSON.stringify({ tenantId, slug, model }) });
    assert.equal(res.status, 200, await res.text());
  };
  const definition = async () => {
    const res = await fetch(`${baseUrl}/v2/definitions/${slug}`, { headers: { authorization: `Bearer ${apiKey}` } });
    assert.equal(res.status, 200);
    return (await res.json() as { config: { model: string; mcpServers: Array<{ headers?: Record<string, string> }> } }).config;
  };

  await pin("anthropic/claude-sonnet-4-5-20250929");
  await client.beta.sessions.update(session.id, {
    agent: {
      mcp_servers: [{ type: "url", name: "crm", url }],
      tools: [{ type: "mcp_toolset", mcp_server_name: "crm", default_config: { permission_policy: { type: "always_allow" } } }],
    },
  });
  const edited = await definition();
  assert.equal(edited.model, "anthropic/claude-sonnet-5-5");
  assert.equal(edited.mcpServers[0]!.headers?.Authorization, "***");

  // A system message triggers credential sync without starting a model turn or contacting the MCP server.
  await pin("anthropic/claude-3-5-haiku-latest");
  await client.beta.vaults.credentials.delete(credential.id, { vault_id: vault.id });
  await client.beta.sessions.events.send(session.id, { events: [{ type: "system.message", content: [{ type: "text", text: "Use plain text." }] }] } as never);
  const synced = await definition();
  assert.equal(synced.model, "anthropic/claude-haiku-5-5");
  assert.equal(synced.mcpServers[0]!.headers, undefined);
});
