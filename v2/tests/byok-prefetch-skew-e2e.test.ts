import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { fileURLToPath } from "node:url";
import { unstable_startWorker } from "wrangler";
import { CamelRun } from "../sdk/src/index.ts";
import { prefetchedCredentialsFor } from "../worker/src/pi/models.ts";
import type { Env } from "../worker/src/types.ts";
import { oldPrefetchedCredentialsFor } from "./helpers/old-byok-prefetch.ts";

const fast = "openrouter/meta/muse-ember";
const keys = { openai: "fixture-openai", openrouter: "fixture-openrouter" };

async function start(t: TestContext, oldTenant: boolean, skew?: "old-tenant" | "old-agent" | "current" | "changed-default") {
  const requests: Array<{ path: string; authorization?: string }> = [];
  const upstream = createServer((req, res) => {
    requests.push({ path: req.url ?? "", authorization: req.headers.authorization });
    req.resume();
    res.setHeader("Content-Type", "text/event-stream");
    const chunk = {
      choices: [{ index: 0, delta: { role: "assistant", content: "ok" }, finish_reason: "stop" }],
      usage: { prompt_tokens: 10, completion_tokens: 1 },
    };
    res.end(`data: ${JSON.stringify(chunk)}\n\ndata: [DONE]\n\n`);
  });
  await new Promise<void>((resolve, reject) => {
    upstream.once("error", reject);
    upstream.listen(0, "127.0.0.1", resolve);
  });
  t.after(() => { upstream.closeAllConnections(); upstream.close(); });
  const port = (upstream.address() as { port: number }).port;
  const dir = mkdtempSync(join(tmpdir(), "byok-prefetch-skew-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const config = join(dir, "wrangler.json");
  const admin = "fixture-admin";
  writeFileSync(config, JSON.stringify({
    name: "byok-prefetch-skew",
    main: fileURLToPath(new URL("./fixtures/byok-prefetch-skew-worker.ts", import.meta.url)),
    compatibility_date: "2026-03-24",
    compatibility_flags: ["nodejs_compat", "enhanced_error_serialization"],
    vars: {
      ADMIN_SECRET: admin,
      DEFAULT_MODEL: "mock/platform",
      ...(skew && skew !== "current" ? { SETTINGS_SKEW: skew } : {}),
      VAULT_SECRET: "fixture-prefetch-vault-32-bytes-minimum",
      ...(oldTenant ? { OLD_TENANT_PREFETCH: "openai" } : {}),
    },
    durable_objects: { bindings: [{ name: "TENANT_DO", class_name: "TenantDO" }, { name: "AGENT_DO", class_name: "AgentDO" }] },
    migrations: [{ tag: "v1", new_sqlite_classes: ["TenantDO", "AgentDO"] }],
  }));
  const worker = await unstable_startWorker({
    config, dev: { persist: false, logLevel: "none", server: { hostname: "127.0.0.1", port: 0 }, inspector: false },
  });
  t.after(() => worker.dispose());
  const origin = "https://prefetch.test";
  const tenant = await CamelRun.createTenant({
    baseUrl: origin, fetch: worker.fetch.bind(worker) as unknown as typeof fetch,
    adminKey: admin, name: "prefetch", initialCreditsUsd: 5,
  });

  const response = (path: string, method = "GET", body?: unknown, accept = "application/json") => worker.fetch(origin + path, {
      method,
      headers: { authorization: `Bearer ${tenant.apiKey}`, "content-type": "application/json", accept },
      body: body === undefined ? undefined : JSON.stringify(body),
      signal: AbortSignal.timeout(10_000),
    });
  const call = async (path: string, method = "GET", body?: unknown) => {
    const res = await response(path, method, body);
    assert.ok(res.ok, `${method} ${path} returned ${res.status}`);
    return res.json();
  };
  for (const [provider, apiKey] of Object.entries(keys)) {
    if (skew && skew !== "changed-default" && provider !== "openrouter") continue;
    await call(`/v2/providers/${provider}`, "PUT", { apiKey, baseUrl: `http://127.0.0.1:${port}/${provider}/v1`, apiStyle: "openai-chat" });
  }
  const prompt = { prompt: "hi", wait: true };
  type Run = { id: string; status: string; text: string; error?: { code: string } };
  const create = async (key: string, model?: string, initialPrompt = false) =>
    await call(`/v2/agents/${key}`, "PUT", { model, builtins: [], ...(initialPrompt ? prompt : {}) }) as { id: string; model: string; effectiveModel?: string; run?: Run };
  const run = async (id: string) => await call(`/v2/agents/${id}/runs`, "POST", prompt) as Run;
  const hint = async (id: string) => await call(`/_test/hint/${id}`) as { model: string; keyScope: string | null; provider: string };
  /** The tenant's provider key lookups so far (each one an AgentDO that refused or had no prefetch). */
  const lookups = async () => await call(`/_test/lookups/${tenant.tenantId}`) as number;
  function checkRun(run: Run | undefined, expectedKey = keys.openrouter) {
    assert.equal(run?.status, "completed");
    assert.equal(run.text, "ok");
    assert.ok(requests.length > 0);
    for (const req of requests.splice(0)) {
      assert.equal(req.path, "/openrouter/v1/chat/completions");
      assert.ok(req.authorization === `Bearer ${expectedKey}`, "request used the selected provider credential");
    }
  }
  const observation = (key: string) => call(`/_test/observations/${tenant.tenantId}?key=${encodeURIComponent(key)}`);
  const settlement = async (id: string) => {
    const deadline = Date.now() + 5_000;
    do {
      const result = await observation("run:" + id);
      if (result) return result;
      await new Promise(resolve => setTimeout(resolve, 20));
    } while (Date.now() < deadline);
    assert.fail("settlement was not delivered");
  };
  return { tenantId: tenant.tenantId, create, run, hint, lookups, checkRun, call, response, observation, settlement, port };
}

test("an old TenantDO's fast alias and OpenAI record produce only OpenRouter requests with the OpenRouter key", { timeout: 30_000 }, async t => {
  const w = await start(t, true);
  const agent = await w.create("old-fast", "camelrun/fast");
  w.checkRun(await w.run(agent.id));
  assert.deepEqual(await w.hint(agent.id), { model: "camelrun/fast", keyScope: null, provider: "openai" });
  // A warm agent refuses the old hint again and looks its own key up.
  const before = await w.lookups();
  w.checkRun(await w.run(agent.id));
  assert.ok(await w.lookups() > before);
  // The same through the agent upsert's own first run (authorizeAndPrepareAgent).
  const created = await w.create("old-fast-initial", "camelrun/fast", true);
  w.checkRun(created.run);
  assert.deepEqual(await w.hint(created.id), { model: "camelrun/fast", keyScope: null, provider: "openai" });
});

test("a concrete prefetch for a different provider is refused by a default-following agent", { timeout: 30_000 }, async t => {
  const w = await start(t, false, "changed-default");
  await w.call("/v2/settings", "PATCH", { defaultModel: "openai/gpt-4o" });
  const agent = await w.create("different-default");
  const before = await w.lookups();
  const run = await w.run(agent.id);
  w.checkRun(run);
  assert.deepEqual(await w.hint(agent.id), { model: "openai/gpt-4o", keyScope: null, provider: "openai" });
  assert.ok(await w.lookups() > before, "the AgentDO looked up its own credential");
  assert.deepEqual(await w.settlement(run.id), { model: fast, byok: true });
});

test("new TenantDO sends concrete labels for initial and subsequent runs", { timeout: 30_000 }, async t => {
  const w = await start(t, false);
  await w.call("/v2/definitions/fixed", "PUT", { model: "mock/fixed" });
  const fixed = await w.call("/v2/agents/from-definition", "PUT", { definition: "fixed" }) as { model: string };
  assert.equal(fixed.model, "mock/fixed");
  assert.equal((await w.create("from-definition")).model, "mock/fixed");
  for (const [key, rawModel] of [["fast", "camelrun/fast"], ["concrete", fast]]) {
    const agent = await w.create(key, rawModel, true);
    assert.equal(agent.model, rawModel);
    w.checkRun(agent.run);
    const hint = await w.hint(agent.id);
    assert.deepEqual(hint, { model: fast, keyScope: null, provider: "openrouter" });
    // Reconstruct the fake record from the observed provider. The fixture exposes only the label, scope and provider.
    const credentials = { provider: hint.provider, apiKey: keys.openrouter };
    const prefetch = { model: hint.model, keyScope: hint.keyScope, credentials };
    assert.deepEqual(prefetchedCredentialsFor({} as Env, rawModel, null, prefetch), { openrouter: credentials });
    assert.deepEqual(oldPrefetchedCredentialsFor({}, rawModel, null, prefetch), rawModel === fast ? { openrouter: credentials } : undefined);

    // A warm agent takes the accepted prefetch: no key lookup of its own.
    const before = await w.lookups();
    w.checkRun(await w.run(agent.id));
    assert.equal(await w.lookups(), before);
    assert.deepEqual(await w.hint(agent.id), hint);
  }
});

test("new Worker and old TenantDO keep snapshot creation, settings errors and stateless profile fallback", { timeout: 30_000 }, async t => {
  const w = await start(t, false, "old-tenant");
  for (const method of ["GET", "PATCH"]) {
    const response = await w.response("/v2/settings", method, method === "PATCH" ? { defaultModel: null } : undefined);
    assert.equal(response.status, 503);
    const { error } = await response.json() as { error: { code: string; message: string } };
    assert.equal(error.code, "settings_unavailable");
    assert.equal(error.message, "Account settings aren't available on this account yet. Try again later today.");
  }
  const agent = await w.create("snapshot", undefined, true);
  assert.equal(agent.model, "mock/platform");
  assert.match(agent.run!.text, /mock\/platform/);
  assert.match((await w.run(agent.id)).text, /mock\/platform/);
  const getMe = Number(await w.observation("getMeCalls"));
  await w.call("/v2/agents/snapshot/model", "PATCH", { model: "camelrun/default", expectedModel: "mock/platform" });
  assert.equal(Number(await w.observation("getMeCalls")), getMe + 1, "PATCH reads the old tenant's missing default hint once");
  const profiles = Number(await w.observation("profileCalls"));
  const out = await w.call("/v2/runs", "POST", { input: "hello" }) as { text: string };
  assert.match(out.text, /mock\/platform/);
  assert.equal(await w.observation("profileCalls"), profiles + 1);
});

for (const skew of ["old-agent", "current"] as const) {
  test(`${skew} AgentDO stores the expected default selection on every Worker path`, { timeout: 60_000 }, async t => {
    const w = await start(t, false, skew);
    await w.call("/v2/settings", "PATCH", { defaultModel: "camelrun/fast" });
    const expected = skew === "old-agent" ? fast : "camelrun/default";
    const checkStored = async (key: string, model = expected) => {
      const state = await w.call(`/v2/agents/${key}`) as { model: string };
      assert.equal(state.model, model, key);
      const list = await w.call("/v2/agents") as { agents: Array<{ key: string; model: string }> };
      assert.equal(list.agents.find(a => a.key === key)?.model, model, key + " index");
    };
    const tool = async (name: string, args: Record<string, string>) => {
      const res = await w.response("/v2/mcp", "POST", {
        jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args },
      }, "application/json, text/event-stream");
      assert.equal(res.status, 200);
      const raw = await res.text();
      const data = res.headers.get("content-type")?.includes("text/event-stream")
        ? raw.split("\n").find(line => line.startsWith("data: "))!.slice(6) : raw;
      const { result } = JSON.parse(data);
      assert.ok(!result.isError, result.content[0].text);
      return JSON.parse(result.content[0].text);
    };

    const profiles = await w.observation("getMeCalls");
    const agent = await w.create("follows", undefined, true);
    assert.equal(agent.model, expected);
    assert.equal(agent.effectiveModel, fast);
    await checkStored("follows");
    w.checkRun(agent.run);
    assert.deepEqual(await w.settlement(agent.run!.id), { model: fast, byok: true });
    assert.equal(await w.observation("getMeCalls"), profiles, "the initial run already has the effective model");

    await w.create("rest-patch", fast);
    const patch = await w.call("/v2/agents/rest-patch/model", "PATCH", {
      model: "camelrun/default", expectedModel: fast,
    }) as { model: string; changed: boolean };
    assert.equal(patch.model, expected);
    assert.equal(patch.changed, skew === "current");
    await checkStored("rest-patch");

    assert.equal((await tool("upsert_agent", { key: "from-mcp" })).model, expected);
    await checkStored("from-mcp");
    await tool("configure_agent", { agent: "from-mcp", model: "mock/pinned" });
    await checkStored("from-mcp", "mock/pinned");
    assert.equal((await tool("configure_agent", { agent: "from-mcp", model: "camelrun/default" })).model, expected);
    await checkStored("from-mcp");

    const channel = await w.call("/v2/channels", "POST", { kind: "http" }) as { id: string };
    const inbound = () => w.call(`/v2/channels/${channel.id}/inbound`, "POST", { text: "hello" }) as Promise<{ agentKey: string; status: string }>;
    const delivery = await inbound();
    assert.equal(delivery.status, "completed");
    await checkStored(delivery.agentKey);
    await w.create(delivery.agentKey, "mock/pinned");
    await inbound();
    await checkStored(delivery.agentKey);
    const beforeDelivery = Number(await w.observation("getMeCalls"));
    await inbound();
    assert.equal(Number(await w.observation("getMeCalls")) - beforeDelivery, skew === "old-agent" ? 1 : 0);
    if (skew === "old-agent") {
      assert.deepEqual(await w.call(`/_test/old-worker/${w.tenantId}`, "POST"), {
        prepared: fast, stored: fast, followsDefault: true,
      });
    }

    await w.call("/v2/settings", "PATCH", { defaultModel: null });
    const run = await w.run(agent.id);
    if (skew === "old-agent") {
      w.checkRun(run);
      assert.deepEqual(await w.settlement(run.id), { model: fast, byok: true });
    } else {
      assert.match(run.text, /mock\/platform/);
      assert.deepEqual(await w.settlement(run.id), { model: "mock/platform", byok: false });
    }
  });
}

test("default-following agent uses its scope's own key and refuses a missing scoped key", { timeout: 30_000 }, async t => {
  const w = await start(t, false, "current");
  await w.call("/v2/settings", "PATCH", { defaultModel: fast });
  const url = "/v2/key-scopes/customer/providers/openrouter";
  await w.call(url, "PUT", { apiKey: "fixture-scope", baseUrl: `http://127.0.0.1:${w.port}/openrouter/v1`, apiStyle: "openai-chat" });
  const agent = await w.call("/v2/agents/scoped", "PUT", { keyScope: "customer", builtins: [] }) as { id: string };
  const run = await w.run(agent.id);
  w.checkRun(run, "fixture-scope");
  assert.deepEqual(await w.settlement(run.id), { model: fast, byok: true });
  await w.call(url, "DELETE");
  await w.create("scoped", "mock/pinned");
  const refused = await w.response("/v2/agents/scoped/model", "PATCH", { model: "camelrun/default", expectedModel: "mock/pinned" });
  assert.equal(refused.status, 409);
  assert.deepEqual(await refused.json(), { error: { code: "model_unavailable", unavailableReason: "no_tenant_key",
    message: `Model key set 'customer' has no openrouter key, so this agent can't follow the account default (${fast}).` } });
  await w.create("scoped", "camelrun/default");
  const failed = await w.run(agent.id);
  assert.equal(failed.status, "failed");
  assert.equal(failed.error?.code, "missing_provider_key");
});

test("a refused switch heals an index row that lost the agent's key scope, so the counts stop offering it", { timeout: 30_000 }, async t => {
  const w = await start(t, false, "current");
  await w.call("/v2/settings", "PATCH", { defaultModel: fast });
  type Settings = { agents: { followDefault: number; ownModel: number; ownModelInKeySet: number } };
  type Listed = { agents: Array<{ id: string; keyScope?: string | null }> };
  const agent = await w.call("/v2/agents/legacy-scoped", "PUT", { keyScope: "customer", model: "mock/pinned", builtins: [] }) as { id: string };
  await w.call(`/_test/forget-index-scope/${w.tenantId}?agent=${agent.id}`);
  const scopeInList = async () => ((await w.call("/v2/agents") as Listed).agents.find(entry => entry.id === agent.id))?.keyScope ?? null;
  assert.equal(await scopeInList(), null, "the index lost the scope");
  const before = (await w.call("/v2/settings") as Settings).agents;

  const refused = await w.response(`/v2/agents/${agent.id}/model`, "PATCH", { model: "camelrun/default", expectedModel: "mock/pinned" });
  assert.equal(refused.status, 409);
  assert.equal((await refused.json() as { error: { code: string } }).error.code, "model_unavailable");

  assert.equal(await scopeInList(), "customer", "the refusal healed the index");
  const after = (await w.call("/v2/settings") as Settings).agents;
  assert.deepEqual(after, { ...before, ownModelInKeySet: before.ownModelInKeySet + 1 });
});
