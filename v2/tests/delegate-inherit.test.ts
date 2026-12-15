import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, test, type TestContext } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { Miniflare } from "miniflare";
import { CamelRun } from "../sdk/src/index.ts";
import type { AgentDO } from "../worker/src/agent-do.ts";
import { normalizeSandboxEnvironment, sandboxEnvKey } from "../worker/src/lib/sandbox-env.ts";
import { calculateAgentTimeCostUsd } from "../worker/src/pi/models.ts";
import { createMcpClient } from "./helpers/mcp-client.ts";
import { bundleWorkers, loadDirModules } from "./helpers/miniflare-bundle.ts";

// Share only the compiled modules. Each test starts a fresh Worker and tenant.
const dir = mkdtempSync(join(tmpdir(), "delegate-inherit-"));
const worker = join(dir, "worker"), sandbox = join(dir, "sandbox");
before(() => bundleWorkers(worker, sandbox));
after(() => rmSync(dir, { recursive: true, force: true }));

async function startDelegateWorker(t: TestContext) {
  const adminKey = crypto.randomUUID();
  const text = (value: string) => ({ type: "text", value });
  const binding = (exportName: string) => ({ type: "durable-object", worker: "delegate", exportName });
  const sqlite = { type: "durable-object", storage: "sqlite" };
  const codemode = { type: "durable-object", worker: "codemode", exportName: "CodemodeSandbox" };
  const compatibilityDate = "2026-11-05";
  const mf = new Miniflare({ workers: [
    { config: {
      name: "delegate", compatibilityDate, compatibilityFlags: ["nodejs_compat", "enhanced_error_serialization"],
      manifest: { mainModule: "index.js", modules: loadDirModules(worker) },
      exports: { TenantDO: sqlite, AgentDO: sqlite, CamelfsLineageDO: sqlite, CamelfsContainerDO: sqlite },
      env: {
        ADMIN_SECRET: text(adminKey), VAULT_SECRET: text(crypto.randomUUID()),
        DEFAULT_MODEL: text("mock/default"), ALLOW_MOCK_MODELS: text("1"),
        TENANT_DO: binding("TenantDO"), AGENT_DO: binding("AgentDO"), CODEMODE_SANDBOX: codemode,
        CAMELFS_LINEAGE_DO: binding("CamelfsLineageDO"), CAMELFS_CONTAINER_DO: binding("CamelfsContainerDO"),
        MEDIA_BUCKET: { type: "r2", name: "media" }, CAMELFS_BUCKET: { type: "r2", name: "camelfs" },
        CAMELFS_BACKEND: text("cloudflare"), CAMELFS_CONTAINER_INSTANCE: text("standard-1"),
        CAMELFS_VM_SIZES: text("on"), CAMELFS_PREWARM: text("off"),
      },
    } },
    { config: {
      name: "codemode", compatibilityDate, compatibilityFlags: ["nodejs_compat"],
      manifest: { mainModule: "index.js", modules: loadDirModules(sandbox) },
      exports: { CodemodeSandbox: { type: "durable-object", storage: "legacy-kv" } },
      env: { CODEMODE_SANDBOX: codemode },
    } },
  ] } as never);
  t.after(() => mf.dispose());

  const baseUrl = (await mf.ready).origin;
  const { tenantId, apiKey } = await CamelRun.createTenant({ baseUrl, adminKey, name: "tour", initialCreditsUsd: 5 });
  const request = async (path: string, method = "GET", body?: unknown) => {
    const res = await fetch(`${baseUrl}/v2/${path}`, {
      method, headers: { authorization: `Bearer ${apiKey}`, "content-type": "application/json" }, body: JSON.stringify(body),
    });
    const json = await res.json<Record<string, any>>();
    assert.ok(res.ok, JSON.stringify(json.error));
    return json;
  };
  const api = (path: string, method?: string, body?: unknown) => request(`agents/${path}`, method, body);
  return { mf, baseUrl, tenantId, apiKey, api, request };
}

test("delegate and codemode spawn_agent apply a saved definition, including under a roster", { timeout: 120_000 }, async t => {
  const { api, request } = await startDelegateWorker(t);
  const slug = "stepinside-child-astra";
  const config = {
    model: "openai/gpt-6.3-astra", thinkingLevel: "medium", builtins: ["files", "bash", "web_search", "web_fetch"],
    sandbox: { instanceType: "standard-2", packages: { system: ["chromium"], pip: ["playwright", "pillow"] } },
  };
  const path = `definitions/${slug}`;
  await request(path, "PUT", config);
  const stored = await request(path);
  assert.equal(stored.slug, slug);
  assert.deepEqual(stored.config, config);

  const parent = {
    model: "mock/default", thinkingLevel: "low", builtins: ["delegate", "codemode"],
    sandbox: { instanceType: "standard-1", idleTimeoutSeconds: 120 },
  };
  await api("lead", "PUT", parent);
  const parentNetwork = { allowedHosts: ["parent.example"], packageManagers: true };
  const definitionNetwork = { allowedHosts: ["child.example"], packageManagers: true };
  const launch = async (key: string, tool: "delegate" | "codemode", options: object) => {
    const args = { definition: slug, prompt: "Inspect the kitchen", ...options };
    const input = tool === "delegate" ? args : { code: `
      const child = JSON.parse(await tools.spawn_agent(${JSON.stringify(args)}));
      return await tools.wait_agent({ childId: child.id, runId: child.runId });
    ` };
    const run = await api(`${key}/runs`, "POST", { prompt: `[CALL:${tool} ${JSON.stringify(input)}]`, wait: true });
    assert.equal(run.status, "completed", JSON.stringify(run.error));
    assert.ok(run.toolCalls.some((c: { name: string; ok: boolean }) => c.name === tool && c.ok), run.text);
    const { children } = await api(`${key}/runs/${run.id}?include=children`);
    assert.equal(children.length, 1, run.text);
    assert.equal(children[0].status, "completed", run.text);
    const child = await api(children[0].agentId);
    assert.equal(child.definition, slug);
    assert.deepEqual(child.builtins, config.builtins);
    if (key === "rostered") {
      assert.ok(child.key.startsWith(`${slug}__`), child.key);
      assert.equal(child.instructions, "Inspect one room.");
    }
    const { model, thinkingLevel, sandbox, network } = child;
    return { model, thinkingLevel, sandbox, network };
  };

  // Override just the provider for offline runs. The definition supplies the environment and reasoning.
  const model = "mock/astra";
  const expected = { model, network: undefined, thinkingLevel: config.thinkingLevel, sandbox: { ...config.sandbox, idleTimeoutSeconds: 120 } };
  assert.deepEqual(await launch("lead", "delegate", { model }), expected);
  assert.deepEqual(await launch("lead", "codemode", { model }), expected);
  const overrides = { thinkingLevel: "high", sandbox: { packages: { pip: ["requests"] } } };
  assert.deepEqual(await launch("lead", "delegate", { model, ...overrides }), {
    ...expected, thinkingLevel: overrides.thinkingLevel, sandbox: { ...expected.sandbox, ...overrides.sandbox },
  });

  // A roster fixes the model, so put the offline model on the definition itself.
  await request(path, "PUT", { ...config, model, instructions: "Inspect one room.", network: definitionNetwork });
  await api("rostered", "PUT", { ...parent, network: parentNetwork, delegateRoster: { definitions: [slug] } });
  const rostered = { ...expected, network: parentNetwork };
  assert.deepEqual(await launch("rostered", "delegate", {}), rostered);
  assert.deepEqual(await launch("rostered", "codemode", {
    key: "", model: "", instructions: "", collect: [], collectTo: ".",
  }), rostered);

  // A definition can also supply a Dockerfile and the network for a parent without its own policy.
  const dockerfile = "FROM python:3.12-slim\nRUN pip install requests";
  await request(path, "PUT", { ...config, model, sandbox: { dockerfile }, network: definitionNetwork });
  assert.deepEqual(await launch("lead", "delegate", {}), {
    ...expected, network: definitionNetwork, sandbox: { ...parent.sandbox, dockerfile, packages: { pip: ["requests"] } },
  });
});

test("parallel codemode spawns share the parent's environment and report separate and combined costs", { timeout: 120_000 }, async t => {
  const { mf, baseUrl, tenantId, apiKey, api } = await startDelegateWorker(t);
  const model = "mock/astra";
  const parent = await api("tour", "PUT", {
    model, thinkingLevel: "medium", builtins: ["files", "bash", "delegate", "codemode"],
    sandbox: { instanceType: "standard-2", idleTimeoutSeconds: 180, prewarm: "always" },
  });
  const { repoId } = await api("tour/repo", "PUT");
  // workerd cannot build Cloudflare container snapshots. Seed only the package spec via the real AgentDO,
  // and check the snapshot lookup key both children would boot with, without claiming to launch Chromium.
  const ns = await mf.getDurableObjectNamespace("AGENT_DO");
  const agent = ns.get(ns.idFromName(parent.id)) as unknown as AgentDO;
  const packages = { system: ["chromium"], pip: ["playwright", "pillow"] };
  await agent.initAgent({ id: parent.id, tenantId, key: "tour", sandbox: normalizeSandboxEnvironment({ packages }) });
  const host = await api("tour");
  const { prewarm, ...inherited } = host.sandbox;
  assert.equal(prewarm, "always");
  assert.deepEqual(inherited, { packages, instanceType: "standard-2", idleTimeoutSeconds: 180 });
  const envKey = await sandboxEnvKey({ packages }, host.network);

  const turn = async (code: string) => {
    const run = await api("tour/runs", "POST", { prompt: `[COST:0.01] [CALL:codemode ${JSON.stringify({ code })}]`, wait: true });
    assert.equal(run.status, "completed", JSON.stringify(run.error));
    assert.ok(run.toolCalls.some((c: { name: string; ok: boolean }) => c.name === "codemode" && c.ok), run.text);
    // The parent's two model calls and its own runtime are the only costs settled on this run.
    assert.equal(run.usage.costUsd, Number((2 * 0.01 + calculateAgentTimeCostUsd(run.usage.agentMs ?? 0)).toFixed(8)));
    return run;
  };
  const run = await turn(`return await Promise.all([
    tools.spawn_agent({ key: "upper", prompt: "[COST:0.23] Inspect upper" }),
    tools.spawn_agent({ key: "kitchen", prompt: "[COST:0.18] Inspect kitchen" })
  ]);`);

  // Neither child was waited on. Read their final spend even after the parent finished.
  const read = (id = run.id) => api(`tour/runs/${id}?include=children`);
  let result = await read();
  const deadline = Date.now() + 20_000;
  while (result.children.some((c: { status: string }) => ["queued", "running"].includes(c.status)) && Date.now() < deadline) {
    await delay(50);
    result = await read();
  }
  assert.deepEqual(result.children.map((c: { agentKey: string }) => c.agentKey).sort(), ["kitchen", "upper"], run.text);
  assert.equal(result.usage.costUsd, run.usage.costUsd);
  let total = run.usage.costUsd;
  for (const child of result.children) {
    const { agentKey, agentId, runId, status, costUsd } = child;
    assert.equal(status, "completed");
    const config = await api(agentId);
    assert.equal(config.key, agentKey);
    assert.equal(config.repoId, repoId);
    assert.equal(config.branch, `refs/heads/sub/${agentKey}`);
    assert.equal(config.model, model);
    assert.equal(config.thinkingLevel, "medium");
    assert.deepEqual(config.sandbox, inherited);
    assert.deepEqual(config.sandbox.packages, packages);
    assert.equal(await sandboxEnvKey({ packages: config.sandbox.packages }, config.network), envKey);
    const own = await api(`${agentId}/runs/${runId}`);
    assert.match(own.text, /\[mock\/astra\]/);
    assert.equal(costUsd, own.usage.costUsd);
    assert.ok(costUsd >= (agentKey === "kitchen" ? 0.18 : 0.23));
    total += costUsd;
    t.diagnostic(JSON.stringify({ agentKey, model: config.model, thinkingLevel: config.thinkingLevel, sandbox: config.sandbox, envKey, costUsd }));
  }
  assert.equal(result.treeCostUsd, Number(total.toFixed(8)));
  const mcp = createMcpClient({ defaultBearer: apiKey, send: init => fetch(baseUrl + "/mcp", { method: "POST", ...init }) });
  const reply = await mcp.call("get_run", { agent: "tour", runId: run.id, include: "children" });
  assert.equal(reply.isError, false, reply.text);
  assert.deepEqual(reply.json.children, result.children);
  assert.equal(reply.json.treeCostUsd, result.treeCostUsd);
  const page = await mcp.call("get_run", { agent: "tour", runId: run.id, include: "children", childOffset: 1 });
  assert.deepEqual(page.json.children, result.children.slice(1));
  assert.equal(page.json.treeCostUsd, result.treeCostUsd);
  t.diagnostic(JSON.stringify({ rest: result.children.length, mcp: reply.json.children.length, parentCostUsd: run.usage.costUsd, treeCostUsd: result.treeCostUsd }));

  // The child handle is reused. Only send_message launches work for this second parent run.
  const next = await turn(`
    await tools.wait_agent({ childId: "upper" });
    return await tools.send_message({ childId: "kitchen", prompt: "[COST:0.05] Check again", wait: true });
  `);
  const follow = await read(next.id);
  assert.equal(follow.children.length, 1, next.text);
  const [child] = follow.children;
  assert.equal(child.agentKey, "kitchen");
  assert.equal(child.status, "completed");
  assert.ok(child.costUsd >= 0.05);
  assert.equal(follow.treeCostUsd, Number((next.usage.costUsd + child.costUsd).toFixed(8)));

  // Waiting on an unrelated API run must not assign it to either launch or to the waiting run.
  const direct = await api("kitchen/runs", "POST", { prompt: "[COST:0.07] Independent", wait: true });
  const waited = await turn(`return await tools.wait_agent({ childId: "kitchen", runId: "${direct.id}" });`);
  assert.ok(waited.text.includes(direct.id), waited.text);
  const waiting = await read(waited.id);
  assert.deepEqual(waiting.children, []);
  assert.equal(waiting.treeCostUsd, waited.usage.costUsd);
  assert.deepEqual((await read(next.id)).children, follow.children);
  const original = await read();
  assert.deepEqual(original.children, result.children);
  assert.equal(original.treeCostUsd, result.treeCostUsd);
});
