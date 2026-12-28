import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { registerHooks } from "node:module";
import { DatabaseSync, type SQLInputValue } from "node:sqlite";
import { test, type TestContext } from "node:test";
import {
  loadQuickJSWasm,
  serveCodemodeRemote,
  type CodemodeRemoteExchange,
  type CodemodeRemoteRequest,
} from "@earendil-works/pi-codemode";
import { ApiError, type Env } from "../worker/src/types.ts";
import { assertPlatformFunds, isStarterCreditModel, STARTER_CREDIT_MODEL } from "../worker/src/starter-credit.ts";
import { MCP_ACCEPT, readMcpResponse } from "./helpers/mcp-client.ts";

// Run the production TenantDO schema, transactions and admission paths on SQLite without a listener.
const hooks = registerHooks({
  resolve(specifier, context, nextResolve) {
    if (specifier === "cloudflare:workflows") {
      return { shortCircuit: true, url: "data:text/javascript,export class NonRetryableError extends Error {}" };
    }
    if (specifier === "cloudflare:workers") {
      return { shortCircuit: true, url: "data:text/javascript,export class WorkflowEntrypoint {} export class DurableObject { constructor(ctx, env) { this.ctx = ctx; this.env = env } } export class WorkerEntrypoint {} export class RpcTarget {}" };
    }
    return nextResolve(specifier, context);
  },
});
const { default: app, AgentDO, SignupGuardDO, TenantDO, VoiceCallDO } = await import("../worker/src/index.ts");
const { handleSpeechRequest } = await import("../worker/src/media.ts");
const { hashPassword, mintTenantApiKey, sealSecret, sha256Hex } = await import("../worker/src/crypto.ts");
const { seedOpenRouterPrices, resetOpenRouterPriceCache } = await import("../worker/src/pi/openrouter-prices.ts");
const { PiHarnessHost } = await import("../worker/src/pi/harness-host.ts");
const { CamelRun } = await import("../sdk/src/index.ts");
const { ensureChannelAgent } = await import("../worker/src/channels/agents.ts");
const { deliverDueSettlements, enqueueSettlement, SETTLEMENT_OUTBOX_SCHEMA } = await import("../worker/src/pi/settlement-outbox.ts");
const { executeStatelessRun } = await import("../worker/src/stateless-run.ts");
const { runDecisionClassifier } = await import("../worker/src/decisions.ts");
hooks.deregister();

function objectState(t: TestContext, path = ":memory:") {
  const db = new DatabaseSync(path);
  t.after(() => db.close());
  const sql = {
    exec(query: string, ...params: SQLInputValue[]) {
      if (!params.length && /^(CREATE|ALTER)/i.test(query.trim())) {
        db.exec(query);
        return { toArray: () => [], rowsWritten: 0 };
      }
      // Workers binds ?1, ?2 by index. Node SQLite accepts the same slots as named parameters.
      const stmt = db.prepare(query);
      params = params.map(p => p instanceof ArrayBuffer ? new Uint8Array(p) : p);
      const rows = /\?\d+/.test(query)
        ? stmt.all(Object.fromEntries(params.map((value, i) => [String(i + 1), value])))
        : stmt.all(...params);
      const iterator = rows.values();
      return { next: () => iterator.next(), [Symbol.iterator]: () => iterator, toArray: () => rows,
        rowsWritten: Number(db.prepare("SELECT changes() AS n").get()!.n), one: () => { assert.equal(rows.length, 1); return rows[0]; } };
    },
  };
  const kv = new Map<string, unknown>();
  const storage = {
    sql, get: async (k: string) => kv.get(k), put: async (k: string, v: unknown) => kv.set(k, v),
    list: async ({ prefix }: { prefix: string }) => new Map([...kv].filter(([k]) => k.startsWith(prefix))),
    kv: { get: kv.get.bind(kv), put: kv.set.bind(kv), delete: kv.delete.bind(kv), list: () => kv },
    getAlarm: async () => null,
    setAlarm: async () => {},
    deleteAlarm: async () => {},
    transaction: async <T>(fn: () => Promise<T>) => {
      db.exec("SAVEPOINT async_transaction");
      try {
        return await fn();
      } catch (error) {
        db.exec("ROLLBACK TO async_transaction");
        throw error;
      } finally {
        db.exec("RELEASE async_transaction");
      }
    },
    transactionSync<T>(callback: () => T) {
      db.exec("SAVEPOINT sync_transaction");
      try {
        const value = callback();
        db.exec("RELEASE sync_transaction");
        return value;
      } catch (error) {
        db.exec("ROLLBACK TO sync_transaction");
        db.exec("RELEASE sync_transaction");
        throw error;
      }
    },
  };
  const pending = new Set<Promise<unknown>>();
  let gate: Promise<unknown> = Promise.resolve();
  const ctx = {
    storage, getWebSockets: () => [],
    blockConcurrencyWhile<T>(fn: () => Promise<T>) {
      const pending = gate.then(fn);
      gate = pending.catch(() => {});
      return pending;
    },
    waitUntil(p: Promise<unknown>) { pending.add(p); void p.then(() => pending.delete(p), () => pending.delete(p)); },
  } as unknown as DurableObjectState;
  return { db, ctx, async drain() { while (pending.size) await Promise.all([...pending]); } };
}

function inProcessCodemodeSandbox() {
  const remote = {
    async execute(request: CodemodeRemoteRequest, exchange: CodemodeRemoteExchange) {
      return serveCodemodeRemote(request, exchange, { wasm: await loadQuickJSWasm() });
    },
  };
  return { getByName: () => remote } as unknown as Env["CODEMODE_SANDBOX"];
}

function bindTestAgents(t: TestContext, env: Env) {
  const states = new Map<string, ReturnType<typeof objectState>>();
  const agents = new Map<string, InstanceType<typeof AgentDO>>();
  if (!env.CODEMODE_SANDBOX) {
    env.CODEMODE_SANDBOX = inProcessCodemodeSandbox();
  }
  const get = (id: string) => {
    if (!agents.has(id)) {
      const state = objectState(t);
      states.set(id, state);
      agents.set(id, new AgentDO(state.ctx, env));
    }
    return agents.get(id)!;
  };
  env.AGENT_DO = { idFromName: (id: string) => id, get } as unknown as Env["AGENT_DO"];
  return { states, get };
}

async function setup(t: TestContext, cash = 0, cap = 0, reserve = false) {
  const { db, ctx } = objectState(t);
  const env = {
    DEFAULT_MODEL: "azure/gpt-6.1-terra",
    AZURE_OPENAI_LUNA_ENDPOINT: "https://luna.example.test",
    AZURE_OPENAI_LUNA_API_KEY: "test-luna",
    OPENAI_API_KEY: "test-only",
    ...(reserve ? { BUILDER_CUTOVER_CREDIT_TENANT_ID: "test" } : {}),
    TENANT_DO: { idFromName: (name: string) => name, get: () => tenant },
    CODEMODE_SANDBOX: inProcessCodemodeSandbox(),
  } as unknown as Env;
  const tenant = new TenantDO(ctx, env);
  await tenant.initTenant({
    tenantId: "test", name: "fixture", initialCreditsUsd: cash, initialStarterCreditUsd: 1,
    initialInfraCreditUsd: 5, monthlyCapUsd: cap, keyId: "test", keyPrefix: "test", keyHash: "fixture-hash",
  });
  await tenant.configureAbuseIdentity({ kind: "self_serve", email: "user@example.test", verified: true, provider: "github" });
  const settle = (refId: string, costUsd: number, model = STARTER_CREDIT_MODEL, byok = false) => tenant.settleUsage({
    refId, costUsd, model, byok, inputTokens: 100, outputTokens: 20, vmMs: 1200, agentMs: 1500,
  });
  return { db, ctx, tenant, env, settle };
}

test("account settings validate account-wide availability and override starter credit until cleared", async t => {
  const { tenant, env, ctx, settle } = await setup(t);
  env.ALLOW_DEV_VAULT_SECRET = "1";
  seedOpenRouterPrices({});
  t.after(resetOpenRouterPriceCache);
  const key = await mintTenantApiKey("test");
  await tenant.createApiKey({ id: key.id, name: "owner", prefix: key.prefix, keyHash: key.keyHash, scopes: ["*"] });
  const headers = { authorization: `Bearer ${key.token}`, "content-type": "application/json" };
  const request = (body: unknown) => app.fetch(new Request("https://test/v2/settings", {
    method: "PATCH", headers, body: JSON.stringify(body),
  }), env, ctx as unknown as ExecutionContext);
  const sdk = new CamelRun({ apiKey: key.token, baseUrl: "https://test",
    fetch: async (input, init) => app.fetch(new Request(input, init), env, ctx as unknown as ExecutionContext) });
  t.after(() => sdk.close());
  const initial = {
    defaultModel: null, platformDefaultModel: env.DEFAULT_MODEL,
    effectiveDefaultModel: STARTER_CREDIT_MODEL, defaultModelAvailable: true,
    starterCreditModel: STARTER_CREDIT_MODEL, agents: { followDefault: 0, ownModel: 0, ownModelInKeySet: 0 },
    setup: null, firstApiKeyRunAt: null,
  };
  assert.deepEqual(await sdk.settings.get(), initial);
  const readKey = await mintTenantApiKey("test");
  await tenant.createApiKey({ id: readKey.id, name: "reader", prefix: readKey.prefix, keyHash: readKey.keyHash, scopes: ["tenant:read"] });
  const readHeaders = { authorization: `Bearer ${readKey.token}`, "content-type": "application/json" };
  for (const [method, status] of [["GET", 200], ["PATCH", 403]] as const) {
    const res = await app.fetch(new Request("https://test/v2/settings", { method, headers: readHeaders,
      ...(method === "PATCH" && { body: JSON.stringify({ defaultModel: null }) }) }), env, ctx as unknown as ExecutionContext);
    assert.equal(res.status, status);
  }
  const invalid = async (body: unknown, code: string, reason?: string) => {
    const res = await request(body);
    assert.equal(res.status, 400);
    const { error } = await res.json() as { error: { code: string; unavailableReason?: string } };
    assert.equal(error.code, code);
    assert.equal(error.unavailableReason, reason);
  };
  for (const body of [null, [], 3, { defaultModel: false }, { defaultModel: " " }, { defaultModel: "x".repeat(201) },
    { defaultModel: "camelrun/default" }]) await invalid(body, "invalid_request");
  await invalid({ defaultModel: "no-such-provider/no-model" }, "model_not_found");
  // A scoped key never makes a model available as the account default.
  await tenant.setProviderSecret("openrouter", "fixture-scoped", undefined, undefined, { scope: "a" });
  await invalid({ defaultModel: "camelrun/fast" }, "model_unavailable", "platform_key_missing");
  await tenant.setProviderSecret("openrouter", "fixture-account");
  // A bare runtime alias is not a valid account default. Every advertised alias must round-trip.
  await invalid({ defaultModel: "muse-ember" }, "model_not_found");
  const set = await sdk.settings.update({ defaultModel: " camelrun/fast " });
  assert.deepEqual(set, { ...initial, defaultModel: "camelrun/fast", effectiveDefaultModel: "openrouter/meta/muse-ember" });
  assert.deepEqual(await (await request({ unused: 1 })).json(), set);
  for (const view of [await sdk.me(), await tenant.getBillingPage({ limit: 50 })]) {
    assert.equal(view?.defaultModel, set.effectiveDefaultModel);
    assert.equal(view?.accountDefaultModel, set.defaultModel);
    assert.equal(view?.platformDefaultModel, initial.platformDefaultModel);
  }
  const profile = await tenant.getProfile();
  assert.equal(profile?.defaultModel, STARTER_CREDIT_MODEL, "old Decisions Workers read the starter model here");
  assert.equal(profile?.effectiveDefaultModel, set.effectiveDefaultModel);
  await tenant.deleteProvider("openrouter");
  assert.deepEqual(await sdk.settings.get(), { ...set, defaultModelAvailable: false, defaultModelUnavailableReason: "starter_credit_only" });
  // A platform key makes this selectable. Only the starter model can use the remaining credit.
  const cashModel = await sdk.settings.update({ defaultModel: "openai/gpt-4o" });
  assert.equal(cashModel.defaultModelUnavailableReason, "starter_credit_only");
  assert.equal(cashModel.defaultModelAvailable, false);
  assert.deepEqual(await sdk.settings.get(), cashModel);
  assert.deepEqual(await sdk.settings.update({ defaultModel: null }), initial);
  await settle("exhaust-starter", 1);
  assert.equal((await sdk.settings.get()).effectiveDefaultModel, initial.platformDefaultModel);
  const catalog = t.mock.method(tenant, "listProviders", async () => { throw new Error("catalog unavailable"); });
  assert.deepEqual(await sdk.settings.get(), {
    defaultModel: null, effectiveDefaultModel: initial.platformDefaultModel, platformDefaultModel: initial.platformDefaultModel, agents: initial.agents,
    setup: null, firstApiKeyRunAt: null,
  });
  catalog.mock.restore();
  env.CAMELFS_BACKEND = "cloudflare";
  await invalid({ defaultModel: "mock/test" }, "mock_model_disabled");
  env.ALLOW_MOCK_MODELS = "1";
  assert.equal((await sdk.settings.update({ defaultModel: "mock/test" })).defaultModelAvailable, true);
});

test("every advertised alias saves as an agent model and an account default", async t => {
  const { tenant, env, ctx } = await setup(t, 5);
  env.ALLOW_DEV_VAULT_SECRET = "1";
  bindTestAgents(t, env);
  seedOpenRouterPrices({});
  t.after(resetOpenRouterPriceCache);
  await tenant.setProviderSecret("openrouter", "fixture-account");
  const key = await mintTenantApiKey("test");
  await tenant.createApiKey({ id: key.id, name: "owner", prefix: key.prefix, keyHash: key.keyHash, scopes: ["*"] });
  const headers = { authorization: `Bearer ${key.token}` };
  const sdk = new CamelRun({ apiKey: key.token, baseUrl: "https://test",
    fetch: async (input, init) => app.fetch(new Request(input, init), env, ctx as unknown as ExecutionContext) });
  t.after(() => sdk.close());
  const response = await app.fetch(new Request("https://test/v2/models", { headers }), env, ctx as unknown as ExecutionContext);
  const models = await response.json() as Array<{ id: string; aliases?: string[] }>;
  const offered = models.flatMap(m => (m.aliases ?? []).map(alias => ({ alias, target: m.id })));
  assert.deepEqual(offered.map(m => m.alias).sort(), ["camelrun/deepseek-flash", "camelrun/fast", "camelrun/strong"]);
  for (const { alias, target } of offered) {
    const saved = await sdk.settings.update({ defaultModel: alias });
    assert.equal(saved.defaultModel, alias);
    assert.equal(saved.effectiveDefaultModel, target);
    assert.equal(saved.defaultModelAvailable, true);
    assert.deepEqual(await sdk.settings.get(), saved);
    const agent = await sdk.agents.upsert("alias-test", { builtins: [], model: alias });
    assert.equal(agent.model, alias);
  }
});

test("default-following agent uses its scope's own key and refuses a missing scoped key", async t => {
  const { env, tenant, ctx } = await setup(t, 5);
  env.ALLOW_DEV_VAULT_SECRET = "1";
  const fast = "openrouter/meta/muse-ember";
  seedOpenRouterPrices({});
  t.after(resetOpenRouterPriceCache);
  const agents = bindTestAgents(t, env);
  const key = await mintTenantApiKey("test");
  await tenant.createApiKey({ id: key.id, name: "owner", prefix: key.prefix, keyHash: key.keyHash, scopes: ["*"] });
  const headers = { authorization: `Bearer ${key.token}`, "content-type": "application/json" };
  const rawCall = (path: string, method = "GET", body?: unknown) => app.fetch(new Request("https://test" + path, {
    method, headers, ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
  }), env, ctx as unknown as ExecutionContext);
  const call = async <T>(path: string, method = "GET", body?: unknown) => {
    const res = await rawCall(path, method, body);
    assert.ok(res.ok, `${method} ${path} returned ${res.status}`);
    return res.json() as Promise<T>;
  };
  const upstreamCalls: Array<string | null> = [];
  t.mock.method(globalThis, "fetch", async (input: RequestInfo | URL, init?: RequestInit) => {
    const req = new Request(input, init);
    assert.equal(req.url, "https://fixture.test/v1/chat/completions");
    upstreamCalls.push(req.headers.get("authorization"));
    const chunk = { choices: [{ index: 0, delta: { role: "assistant", content: "ok" }, finish_reason: "stop" }],
      usage: { prompt_tokens: 10, completion_tokens: 1 } };
    return new Response(`data: ${JSON.stringify(chunk)}\n\ndata: [DONE]\n\n`, { headers: { "content-type": "text/event-stream" } });
  });
  const settle = t.mock.method(tenant, "settleUsage");
  await call("/v2/providers/openrouter", "PUT", { apiKey: "fixture-openrouter", baseUrl: "https://fixture.test/v1", apiStyle: "openai-chat" });
  await call("/v2/settings", "PATCH", { defaultModel: fast });
  const scopeUrl = "/v2/key-scopes/customer/providers/openrouter";
  await call(scopeUrl, "PUT", { apiKey: "fixture-scope", baseUrl: "https://fixture.test/v1", apiStyle: "openai-chat" });
  const agent = await call<{ id: string }>("/v2/agents/scoped", "PUT", { keyScope: "customer", builtins: [] });
  const run = await call<{ id: string; status: string; text: string }>(`/v2/agents/${agent.id}/runs`, "POST", { prompt: "hi", wait: true });
  assert.equal(run.status, "completed");
  assert.equal(run.text, "ok");
  assert.deepEqual(upstreamCalls, ["Bearer fixture-scope"]);
  for (const state of agents.states.values()) await state.drain();
  const settled = settle.mock.calls.find(c => c.arguments[0].refId === `run:${run.id}`)?.arguments[0];
  assert.equal(settled?.model, fast);
  assert.equal(settled?.byok, true);

  await call(scopeUrl, "DELETE");
  await call("/v2/agents/scoped", "PUT", { model: "mock/pinned", builtins: [] });
  const refused = await rawCall("/v2/agents/scoped/model", "PATCH", { model: "camelrun/default", expectedModel: "mock/pinned" });
  assert.equal(refused.status, 409);
  assert.deepEqual(await refused.json(), { error: { code: "model_unavailable", unavailableReason: "no_tenant_key",
    message: `Model key set 'customer' has no openrouter key, so this agent can't follow the account default (${fast}).` } });
  await call("/v2/agents/scoped", "PUT", { model: "camelrun/default", builtins: [] });
  const failed = await call<{ status: string; error?: { code: string } }>(`/v2/agents/${agent.id}/runs`, "POST", { prompt: "hi", wait: true });
  assert.equal(failed.status, "failed");
  assert.equal(failed.error?.code, "missing_provider_key");
  for (const state of agents.states.values()) await state.drain();
});

test("a refused switch heals an index row that lost the agent's key scope, so the counts stop offering it", async t => {
  const { db, env, tenant, ctx } = await setup(t, 5);
  env.ALLOW_DEV_VAULT_SECRET = "1";
  bindTestAgents(t, env);
  seedOpenRouterPrices({});
  t.after(resetOpenRouterPriceCache);
  await tenant.setProviderSecret("openrouter", "fixture-openrouter");
  await tenant.updateSettings({ defaultModel: "openrouter/meta/muse-ember" });
  const key = await mintTenantApiKey("test");
  await tenant.createApiKey({ id: key.id, name: "owner", prefix: key.prefix, keyHash: key.keyHash, scopes: ["*"] });
  const headers = { authorization: `Bearer ${key.token}`, "content-type": "application/json" };
  const rawCall = (path: string, method = "GET", body?: unknown) => app.fetch(new Request("https://test" + path, {
    method, headers, ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
  }), env, ctx as unknown as ExecutionContext);
  const call = async <T>(path: string, method = "GET", body?: unknown) => {
    const res = await rawCall(path, method, body);
    assert.ok(res.ok, `${method} ${path} returned ${res.status}`);
    return res.json() as Promise<T>;
  };
  type Settings = { agents: { followDefault: number; ownModel: number; ownModelInKeySet: number } };
  type Listed = { agents: Array<{ id: string; keyScope?: string | null }> };
  const agent = await call<{ id: string }>("/v2/agents/legacy-scoped", "PUT", { keyScope: "customer", model: "mock/pinned", builtins: [] });
  db.prepare("UPDATE agents_index SET key_scope = NULL WHERE id = ?").run(agent.id);
  const scopeInList = async () => ((await call<Listed>("/v2/agents")).agents.find(entry => entry.id === agent.id))?.keyScope ?? null;
  assert.equal(await scopeInList(), null, "the index lost the scope");
  const before = (await call<Settings>("/v2/settings")).agents;

  const refused = await rawCall(`/v2/agents/${agent.id}/model`, "PATCH", { model: "camelrun/default", expectedModel: "mock/pinned" });
  assert.equal(refused.status, 409);
  assert.equal((await refused.json() as { error: { code: string } }).error.code, "model_unavailable");

  assert.equal(await scopeInList(), "customer", "the refusal healed the index");
  const after = (await call<Settings>("/v2/settings")).agents;
  assert.deepEqual(after, { ...before, ownModelInKeySet: before.ownModelInKeySet + 1 });
});

test("index upserts preserve the key scope for an older caller and honor an explicit clear", async t => {
  const { tenant } = await setup(t);
  const entry = { id: "child", key: "child", tokenHash: "hash", sealedToken: "sealed", model: "mock/child",
    repoId: null, branch: "main", definitionSlug: null };
  await tenant.upsertAgentIndex({ ...entry, keyScope: "first" });
  await tenant.upsertAgentIndex(entry);
  assert.equal((await tenant.resolveAgent(entry.id))?.keyScope, "first");
  await tenant.upsertAgentIndex({ ...entry, keyScope: "second" });
  assert.equal((await tenant.resolveAgent(entry.id))?.keyScope, "second");
  await tenant.upsertAgentIndex({ ...entry, keyScope: null });
  assert.equal((await tenant.resolveAgent(entry.id))?.keyScope, null);
});

test("settings count all agents and REST pages by id while updated_at changes", async t => {
  const { db, env, tenant, ctx } = await setup(t, 5);
  env.DEFAULT_MODEL = "mock/platform";
  const key = await mintTenantApiKey("test");
  await tenant.createApiKey({ id: key.id, name: "owner", prefix: key.prefix, keyHash: key.keyHash, scopes: ["*"] });
  const sdk = new CamelRun({ apiKey: key.token, baseUrl: "https://test",
    fetch: async (input, init) => app.fetch(new Request(input, init), env, ctx as unknown as ExecutionContext) });
  t.after(() => sdk.close());
  const ids = Array.from({ length: 207 }, (_, n) => `agent-${String(n).padStart(3, "0")}`);
  const insert = db.prepare(`INSERT INTO agents_index
    (id, agent_key, token_hash, sealed_token, model, key_scope, branch, definition_slug, created_at, updated_at)
    VALUES (?, ?, ?, 'sealed', ?, ?, 'main', ?, 0, ?)`);
  ids.forEach((id, n) => insert.run(id, id, id, n % 3 ? "mock/own" : "camelrun/default",
    n % 3 !== 2 ? "customer" : null, n === 206 ? "last" : null, n));
  assert.deepEqual((await sdk.settings.get()).agents, { followDefault: 69, ownModel: 138, ownModelInKeySet: 69 });
  assert.equal((await sdk.agents.list()).length, 200);
  assert.equal((await sdk.agents.list({ limit: 1 })).agents[0]?.id, ids.at(-1));
  const first = await sdk.agents.list({ limit: 300, order: "id" });
  assert.equal(first.total, 207);
  assert.equal(first.agents.length, 200);
  assert.equal(first.agents[1]?.keyScope, "customer");
  assert.ok(first.nextCursor);
  db.prepare("UPDATE agents_index SET updated_at = 999 WHERE id = ?").run(ids[0]);
  const last = await sdk.agents.list({ cursor: first.nextCursor, order: "id" });
  assert.equal(last.nextCursor, undefined);
  assert.equal(last.total, 207);
  assert.deepEqual([...first.agents, ...last.agents].map(a => a.id), ids);
  const filtered = await sdk.agents.list({ prefix: "agent-2", definitionId: "last", order: "id" });
  assert.equal(filtered.total, 1);
  assert.equal(filtered.agents[0]?.id, ids.at(-1));
});

test("idle model PATCH checks the agent's scope and only calls the tenant for authorization, keys and index sync", async t => {
  const { db, env, tenant, ctx } = await setup(t, 5);
  env.ALLOW_DEV_VAULT_SECRET = "1";
  const { get, states } = bindTestAgents(t, env);
  const key = await mintTenantApiKey("test");
  await tenant.createApiKey({ id: key.id, name: "owner", prefix: key.prefix, keyHash: key.keyHash, scopes: ["*"] });
  const request = (path: string, method: string, body: unknown) => app.fetch(new Request("https://test/v2/agents/" + path, {
    method, headers: { authorization: `Bearer ${key.token}`, "content-type": "application/json" }, body: JSON.stringify(body),
  }), env, ctx as unknown as ExecutionContext);
  const { id } = await (await request("switch", "PUT", { model: "mock/before" })).json() as { id: string };
  await get(id).startRun({ prompt: "initialize a conversation", wait: true });
  const state = states.get(id)!;
  await state.drain();
  // A hibernated harness has a persisted root. PATCH must leave it closed.
  const cold = new AgentDO(state.ctx, env);
  env.AGENT_DO = { idFromName: (id: string) => id, get: () => cold } as unknown as Env["AGENT_DO"];
  const pi = t.mock.method(PiHarnessHost.prototype, "pi");
  const methods: string[] = [];
  const counted = new Proxy(tenant, { get(target, property) {
    const value = Reflect.get(target, property, target);
    if (typeof value !== "function") return value;
    return (...args: unknown[]) => { methods.push(String(property)); return Reflect.apply(value, target, args); };
  } });
  env.TENANT_DO = { idFromName: (id: string) => id, get: () => counted } as unknown as Env["TENANT_DO"];
  const patch = (model: string, expectedModel: string, keyScope?: string | null) =>
    request("switch/model", "PATCH", { model, expectedModel, keyScope });
  const alias = "camelrun/default";
  await tenant.updateSettings({ defaultModel: "mock/after" });
  assert.equal((await patch(alias, "mock/before")).status, 200);
  assert.deepEqual(methods.splice(0), ["authorizeAndPrepareRun", "updateAgentModel"]);
  assert.equal((await patch("mock/scoped", alias, "customer")).status, 200);
  assert.deepEqual(methods.splice(0), ["authorizeAndPrepareRun", "updateAgentModel"]);
  db.prepare("UPDATE agents_index SET key_scope = NULL WHERE id = ?").run(id);
  await tenant.updateSettings({ defaultModel: "openai/gpt-4o" });
  const refused = await patch(alias, "mock/scoped");
  assert.equal(refused.status, 409);
  assert.deepEqual(await refused.json(), { error: { code: "model_unavailable", unavailableReason: "no_tenant_key",
    message: "Model key set 'customer' has no openai key, so this agent can't follow the account default (openai/gpt-4o)." } });
  // The refusal heals the index row that lost the agent's scope.
  assert.deepEqual(methods.splice(0), ["authorizeAndPrepareRun", "listProviders", "updateAgentModel"]);
  assert.equal(db.prepare("SELECT key_scope FROM agents_index WHERE id = ?").get(id)?.key_scope, "customer");
  await tenant.setProviderSecret("openai-responses", "fixture", undefined, undefined, { scope: "customer" });
  assert.equal((await patch(alias, "mock/scoped")).status, 200);
  assert.deepEqual(methods.splice(0), ["authorizeAndPrepareRun", "listProviders", "updateAgentModel"]);
  assert.equal(pi.mock.callCount(), 0);
  await tenant.updateSettings({ defaultModel: "mock/after" });
  assert.match((await cold.startRun({ prompt: "hello", wait: true })).text!, /mock\/after/);
  await state.drain();
});

test("stateless routes reuse the leased default and fall back to the profile with an old slot result", async t => {
  const { tenant, env, ctx } = await setup(t, 5, 0, true);
  env.DEFAULT_MODEL = "mock/platform";
  await tenant.updateSettings({ defaultModel: "mock/account" });
  const key = await mintTenantApiKey("test");
  await tenant.createApiKey({ id: key.id, name: "owner", prefix: key.prefix, keyHash: key.keyHash, scopes: ["*"] });
  const profile = t.mock.method(tenant, "getProfile");
  const admission = t.mock.method(tenant, "acquireOrEnqueueStatelessRun");
  const acquire = tenant.acquireSlot.bind(tenant);
  const legacy = t.mock.method(tenant, "acquireSlot");
  for (const old of [false, true]) {
    if (old) {
      admission.mock.mockImplementation(async () => {
        throw new Error('RPC receiver does not implement the method "acquireOrEnqueueStatelessRun"');
      });
      legacy.mock.mockImplementation(async (...args: Parameters<typeof acquire>) => {
        const slot = await acquire(...args);
        delete slot.defaultModel;
        return slot;
      });
    }
    for (const path of ["/v2/runs", "/v2/runs/text"]) {
      profile.mock.resetCalls();
      admission.mock.resetCalls();
      legacy.mock.resetCalls();
      const one = await app.fetch(new Request("https://test" + path, {
        method: "POST", headers: { authorization: `Bearer ${key.token}`, "idempotency-key": crypto.randomUUID(), "content-type": "application/json" },
        body: JSON.stringify({ input: "hello", timeoutMs: 5000 }),
      }), env, ctx as unknown as ExecutionContext);
      assert.equal(one.status, 200);
      assert.match((await one.json() as { text: string }).text, /mock\/account/);
      assert.equal(admission.mock.callCount(), 1);
      assert.equal(legacy.mock.callCount(), old ? 1 : 0);
      assert.equal(profile.mock.callCount(), old ? 1 : 0);
    }
  }
});

test("REST upsert and list preserve stored selections while a paused run keeps its concrete model", async t => {
  const { tenant, env } = await setup(t, 5);
  env.ALLOW_DEV_VAULT_SECRET = "1";
  const points: AnalyticsEngineDataPoint[] = [];
  env.ANALYTICS = { writeDataPoint: (point: AnalyticsEngineDataPoint) => points.push(point) } as AnalyticsEngineDataset;
  const { states } = bindTestAgents(t, env);
  const state = objectState(t);
  const key = await mintTenantApiKey("test");
  await tenant.createApiKey({ id: key.id, name: "owner", prefix: key.prefix, keyHash: key.keyHash, scopes: ["*"] });
  const client = new CamelRun({ apiKey: key.token, baseUrl: "https://test",
    fetch: async (input, init) => app.fetch(new Request(input, init), env, state.ctx as unknown as ExecutionContext) });
  t.after(() => client.close());
  await client.settings.update({ defaultModel: "mock/current" });
  await tenant.upsertDefinition("fixed", { model: "mock/fixed" });
  const fixed = await client.agents.upsert("fixed", { definition: "fixed" });
  assert.equal(fixed.model, "mock/fixed");
  const retried = await client.agents.upsert("fixed", {});
  assert.equal(retried.model, "mock/fixed", "initialModel never overwrites an existing snapshot");
  assert.equal(retried.summary.effectiveModel, "mock/fixed");
  assert.equal((await tenant.resolveAgent("fixed"))?.model, "mock/fixed");
  const agent = await client.agents.upsert("follow", { builtins: ["human"] });
  assert.equal(agent.model, "camelrun/default");
  assert.equal(agent.summary.effectiveModel, "mock/current");

  const paused = await agent.run('Pause [CALL:ask_human {"question":"Continue?"}]');
  assert.equal(paused.status, "input_required");
  const next = await agent.submit("next", { idempotencyKey: "next", supersedeInputs: false });
  assert.equal(next.status, "queued");
  await client.settings.update({ defaultModel: "mock/next" });
  const resumed = await agent.answerInput(paused.inputs[0]!.id, { answer: "yes" });
  assert.match(resumed.text, /mock\/current/);
  const second = await agent.run("next", { idempotencyKey: "next" });
  assert.equal(second.id, next.id);
  assert.match(second.text, /mock\/next/);
  await states.get(agent.id)!.drain();
  for (const [id, model] of [[paused.id, "mock/current"], [next.id, "mock/next"]]) {
    assert.equal(points.find(p => p.blobs?.[0] === "run_completed" && p.blobs[3] === id)?.blobs?.[5], model);
  }
  assert.equal(points.find(p => p.blobs?.[0] === "agent_created" && p.blobs[2] === agent.id)?.blobs?.[5], "mock/current");
  const rows = states.get(agent.id)!.db.prepare("SELECT id, billing_model FROM runs").all();
  assert.deepEqual(Object.fromEntries(rows.map(r => [r.id, r.billing_model])), { [paused.id]: "mock/current", [next.id]: "mock/next" });
  for (const entries of [await client.agents.list(), (await tenant.listAgents({ limit: 5 })).agents]) {
    assert.equal(entries.find(a => a.id === agent.id)?.effectiveModel, "mock/next");
    assert.equal(entries.find(a => a.id === fixed.id)?.effectiveModel, "mock/fixed");
  }
  await client.settings.update({ defaultModel: null });
  env.DEFAULT_MODEL = "mock/new-platform";
  assert.match((await agent.run("hi")).text, /mock\/new-platform/);
  await states.get(agent.id)!.drain();
});

test("default model uses and settles the account or scoped key, and refuses a removed key", async t => {
  const { tenant, env } = await setup(t, 5);
  env.ALLOW_DEV_VAULT_SECRET = "1";
  env.AZURE_OPENAI_SOL_ENDPOINT = "https://terra.example.test";
  env.AZURE_OPENAI_SOL_API_KEY = "fixture-platform";
  const state = objectState(t);
  const agent = new AgentDO(state.ctx, env);
  env.AGENT_DO = { idFromName: (id: string) => id, get: () => agent } as unknown as Env["AGENT_DO"];
  const model = "openrouter/meta/muse-ember";
  await tenant.setProviderSecret("openrouter", "fixture-account", "https://fixture.test/v1", undefined, { apiStyle: "openai-chat" });
  await tenant.setProviderSecret("openrouter", "fixture-scoped", "https://fixture.test/v1", undefined, { apiStyle: "openai-chat", scope: "customer" });
  seedOpenRouterPrices({});
  t.after(resetOpenRouterPriceCache);
  await tenant.updateSettings({ defaultModel: "camelrun/fast" });
  const upstream = t.mock.method(globalThis, "fetch", async (input: RequestInfo | URL, init?: RequestInit) => {
    const req = new Request(input, init);
    if (new URL(req.url).hostname === "terra.example.test") {
      assert.equal(req.headers.get("api-key") ?? req.headers.get("authorization")?.replace(/^Bearer /, ""), "fixture-platform");
      return azureResponse({ type: "message", id: "m", role: "assistant", status: "completed", content: [{ type: "output_text", text: "platform" }] });
    }
    assert.equal(req.url, "https://fixture.test/v1/chat/completions");
    assert.equal((await req.json() as { model: string }).model, "meta/muse-ember");
    const text = req.headers.get("authorization") === "Bearer fixture-scoped" ? "scoped"
      : req.headers.get("authorization") === "Bearer fixture-account" ? "account" : "unexpected credential";
    const message = { choices: [{ index: 0, delta: { role: "assistant", content: text }, finish_reason: "stop" }],
      usage: { prompt_tokens: 10, completion_tokens: 1 } };
    return new Response(`data: ${JSON.stringify(message)}\n\ndata: [DONE]\n\n`, { headers: { "content-type": "text/event-stream" } });
  });
  const getMe = t.mock.method(tenant, "getMe");
  const settle = t.mock.method(tenant, "settleUsage");
  const key = await mintTenantApiKey("test");
  await tenant.createApiKey({ id: key.id, name: "owner", prefix: key.prefix, keyHash: key.keyHash, scopes: ["*"] });
  const client = new CamelRun({ apiKey: key.token, baseUrl: "https://test",
    fetch: async (input, init) => app.fetch(new Request(input, init), env, state.ctx as unknown as ExecutionContext) });
  t.after(() => client.close());
  const handle = await client.agents.upsert("follows", { builtins: [] });
  const setScope = async (keyScope: string | null) => {
    const response = await app.fetch(new Request("https://test/v2/agents/follows/model", {
      method: "PATCH", headers: { authorization: `Bearer ${key.token}`, "content-type": "application/json" },
      body: JSON.stringify({ model: "camelrun/default", expectedModel: "camelrun/default", keyScope }),
    }), env, state.ctx as unknown as ExecutionContext);
    assert.equal(response.status, 200);
    assert.equal(getMe.mock.callCount(), 0);
  };
  for (const [keyScope, expected] of [[null, "account"], ["customer", "scoped"]] as const) {
    if (keyScope) await client.agents.upsert("follows", { queue: { mode: "batch", windowMs: 10 } });
    await setScope(keyScope);
    const lookup = t.mock.method(tenant, "getProviderSecret");
    const run = await handle.run("hello");
    assert.equal(run.text, expected);
    await state.drain();
    const charge = settle.mock.calls.find(call => call.arguments[0].refId === "run:" + run.id)?.arguments[0];
    assert.equal(charge?.model, model);
    assert.equal(charge?.byok, true);
    assert.equal(getMe.mock.callCount(), 0);
    assert.equal(lookup.mock.callCount(), 0, "a deferred scoped turn gets its current credential with the lease");
    lookup.mock.restore();
  }
  await tenant.deleteProvider("openrouter", "customer");
  const missingScope = await handle.run("hello", { throwOnError: false });
  assert.equal(typeof missingScope.error === "object" && missingScope.error?.code, "missing_provider_key");
  await tenant.deleteProvider("openrouter");
  await setScope(null);
  const missingAccount = await handle.run("hello", { throwOnError: false });
  assert.equal(typeof missingAccount.error === "object" && missingAccount.error?.code, "missing_provider_key");
  assert.equal(upstream.mock.callCount(), 2);
  await tenant.updateSettings({ defaultModel: null });
  const before = await tenant.getBillingPage({ limit: 50 });
  const platform = await handle.run("hello");
  assert.equal(platform.text, "platform");
  await state.drain();
  const charge = settle.mock.calls.find(call => call.arguments[0].refId === "run:" + platform.id)?.arguments[0];
  assert.equal(charge?.model, "azure/gpt-6.1-terra");
  assert.ok(charge && !charge.byok && charge.costUsd > 0);
  const after = await tenant.getBillingPage({ limit: 50 });
  assert.ok(Math.abs(before.balanceUsd - after.balanceUsd - charge.costUsd) < 1e-6);
  assert.equal(after.starterCreditUsd, before.starterCreditUsd);
  assert.equal(getMe.mock.callCount(), 0);
});

test("a starter account can use its explicit default with BYOK and spend starter credit on Luna after clearing it", async t => {
  const { tenant, env } = await setup(t);
  env.ALLOW_DEV_VAULT_SECRET = "1";
  const accountModel = "openai/gpt-4o";
  await tenant.updateSettings({ defaultModel: accountModel });
  const state = objectState(t);
  const agent = new AgentDO(state.ctx, env);
  await agent.initAgent({ tenantId: "test", id: "starter", key: "starter", initialModel: accountModel, followsDefault: true });
  const upstream = t.mock.method(globalThis, "fetch", async (input: RequestInfo | URL, init?: RequestInit) => {
    const req = new Request(input, init);
    const host = new URL(req.url).hostname;
    if (host === "account.example.test") assert.equal(req.headers.get("authorization"), "Bearer fixture-account");
    else assert.equal(host, "luna.example.test");
    return azureResponse({ type: "message", id: "m", role: "assistant", status: "completed", content: [{ type: "output_text", text: host }] });
  });
  const run = () => agent.startRun({ prompt: "hello", wait: true });
  await assert.rejects(run, (error: unknown) => error instanceof ApiError && error.code === "insufficient_credits"
    && error.message.includes(`Starter credit covers ${STARTER_CREDIT_MODEL} on our keys`));
  assert.equal(upstream.mock.callCount(), 0);

  const settle = t.mock.method(tenant, "settleUsage");
  await tenant.setProviderSecret("openai", "fixture-account", "https://account.example.test/v1", undefined, { apiStyle: "openai-responses" });
  const account = await run();
  assert.equal(account.text, "account.example.test", JSON.stringify(account.error));
  await state.drain();
  const byok = settle.mock.calls.find(call => call.arguments[0].refId === "run:" + account.id)?.arguments[0];
  assert.equal(byok?.model, accountModel);
  assert.equal(byok?.byok, true);
  assert.equal((await tenant.getMe()).starterCreditUsd, 1);

  await tenant.updateSettings({ defaultModel: null });
  const starter = await run();
  assert.equal(starter.text, "luna.example.test", JSON.stringify(starter.error));
  await state.drain();
  const charge = settle.mock.calls.find(call => call.arguments[0].refId === "run:" + starter.id)?.arguments[0];
  assert.equal(charge?.model, STARTER_CREDIT_MODEL);
  assert.ok(charge && !charge.byok && charge.costUsd > 0);
  const me = await tenant.getMe();
  assert.ok(me.starterCreditUsd < 1);
  assert.equal(me.balanceUsd, 0);
});

test("a queued default-following turn refreshes its model and key after its lease expires at the concurrency limit", async t => {
  const { tenant, env, db } = await setup(t, 5);
  env.ALLOW_DEV_VAULT_SECRET = "1";
  await tenant.updateTenantLimits({ concurrencyLimit: 1 });
  await tenant.setProviderSecret("openrouter", "fixture-old");
  await tenant.setProviderSecret("openai", "fixture-current", "https://current.example.test/v1", undefined, { apiStyle: "openai-responses" });
  await tenant.updateSettings({ defaultModel: "camelrun/fast" });
  const state = objectState(t);
  const agent = new AgentDO(state.ctx, env);
  const first = await tenant.acquireSlot("queued", "agent", undefined, { keyScope: null });
  assert.equal(first.prefetchedProvider?.credentials?.provider, "openrouter");
  await agent.initAgent({ tenantId: "test", id: "agent", key: "agent", model: first.defaultModel, followsDefault: true,
    queue: { mode: "batch", windowMs: 10 } });

  const upstream = t.mock.method(globalThis, "fetch", async (input: RequestInfo | URL, init?: RequestInit) => {
    const req = new Request(input, init);
    assert.equal(new URL(req.url).hostname, "current.example.test");
    assert.equal(req.headers.get("authorization"), "Bearer fixture-current");
    return azureResponse({ type: "message", id: "m", role: "assistant", status: "completed", content: [{ type: "output_text", text: "ok" }] });
  });
  const prompt = { prompt: "hello", idempotencyKey: "queued" };
  const pending = await agent.startRun({ ...prompt, wait: false }, {
    runId: "queued", preacquiredSlot: true, defaultModel: first.defaultModel, prefetchedProvider: first.prefetchedProvider,
  });
  assert.equal(pending.status, "queued");
  db.exec("UPDATE active_leases SET expires_at = 0 WHERE run_id = 'queued'");
  await tenant.acquireSlot("other", "other-agent");
  await tenant.updateSettings({ defaultModel: "openai/gpt-4o" });

  const getMe = t.mock.method(tenant, "getMe");
  const lookup = t.mock.method(tenant, "getProviderSecret");
  const refresh = t.mock.method(tenant, "acquireSlot");
  const completed = await agent.startRun({ ...prompt, wait: true });
  assert.equal(completed.status, "completed", JSON.stringify(completed.error));
  await state.drain();
  assert.equal(refresh.mock.callCount(), 1);
  const failedRefresh = refresh.mock.calls[0]?.result;
  assert.ok(failedRefresh);
  await assert.rejects(failedRefresh, (err: unknown) => err instanceof ApiError && err.code === "concurrency_limit_exceeded");
  assert.ok(getMe.mock.callCount() > 0);
  assert.ok(lookup.mock.calls.some(call => call.arguments[0] === "openai"));
  assert.equal(upstream.mock.callCount(), 1);
  assert.equal(completed.usage.byok, true);
  assert.deepEqual(db.prepare("SELECT run_id FROM active_leases").all().map(r => r.run_id), ["other"]);
});

test("forked and delegated children inherit their parent's default", async t => {
  const { env, tenant } = await setup(t, 5);
  env.ALLOW_DEV_VAULT_SECRET = "1";
  const concrete = "mock/account";
  await tenant.updateSettings({ defaultModel: concrete });
  const { states, get } = bindTestAgents(t, env);
  const parent = get("parent");
  await parent.initAgent({ tenantId: "test", id: "parent", key: "parent", model: concrete, followsDefault: true, keyScope: "parent-keys", builtins: ["delegate"] });
  await parent.forkAgent({ key: "fork", forkRepo: false });
  const run = await parent.startRun({ prompt: 'Start a child [CALL:spawn_agent {"prompt":"hello","key":"delegated"}]', wait: true });
  assert.equal(run.status, "completed", JSON.stringify(run.error));
  for (const state of states.values()) await state.drain();
  for (const key of ["fork", "delegated"]) {
    const indexed = await tenant.resolveAgent(key);
    assert.ok(indexed, key);
    assert.equal(indexed.model, "camelrun/default", key);
    assert.equal(indexed.keyScope, "parent-keys", key);
    const state = await get(indexed.id).getState();
    assert.equal(state.model, concrete, key);
    assert.equal(Boolean(state.followsDefault), true, key);
  }
});

test("legacy outbox aliases prefer the run snapshot and keep their repair through a retry", async t => {
  const { tenant, env } = await setup(t, 5);
  const { ctx } = objectState(t);
  const sql = ctx.storage.sql;
  sql.exec(SETTLEMENT_OUTBOX_SCHEMA);
  sql.exec("CREATE TABLE runs (id TEXT, billing_model TEXT, usage_json TEXT)");
  sql.exec("INSERT INTO runs VALUES ('first', 'mock/original', '{}')");
  await tenant.updateSettings({ defaultModel: "mock/current" });
  const models = new Map<string, string>();
  let fail = true;
  t.mock.method(tenant, "settleUsage", async (input: { refId: string; model: string }) => {
    models.set(input.refId, input.model);
    if (fail) throw new Error("fixture retry");
    return { settled: true };
  });
  for (const refId of ["run:first", "run:legacy"]) {
    enqueueSettlement(sql, { tenantId: "test", refId, kind: "run",
      input: { model: "camelrun/default", inputTokens: 1, outputTokens: 1, vmMs: 0, costUsd: 0.001 } }, 0);
  }
  await deliverDueSettlements(env, sql, Date.now(), () => false);
  await tenant.updateSettings({ defaultModel: "mock/next" });
  fail = false;
  models.clear();
  await deliverDueSettlements(env, sql, Date.now() + 60_000, () => false);
  assert.deepEqual(Object.fromEntries(models), { "run:first": "mock/original", "run:legacy": "mock/current" });
  assert.equal(sql.exec("SELECT 1 FROM settlements").toArray().length, 0);
});

test("Luna starter draws are atomic, idempotent and only waive spillover on the final draw at zero cash", async t => {
  const { db, tenant, settle } = await setup(t);
  assert.equal((await tenant.getMe()).defaultModel, STARTER_CREDIT_MODEL);
  assert.equal((await tenant.getAbuseStatus()).anomalyEligible, true);
  assert.ok(isStarterCreditModel(" azure/gpt-6-luna "));
  for (const name of [undefined, null, "gpt-6-luna", "openrouter/openai/gpt-6-luna", "byok/gpt-6-luna"]) {
    assert.equal(isStarterCreditModel(name), false);
  }

  await settle("first", 0.25);
  await settle("first", 0.25);
  assert.equal((await tenant.getBillingPage({ limit: 50 })).starterCreditUsd, 0.75);
  await Promise.all([settle("second", 1.5), settle("third", 0.25)]);
  const billing = await tenant.getBillingPage({ limit: 50 });
  assert.equal(billing.balanceUsd, -0.25);
  assert.equal(billing.starterCreditUsd, 0);
  assert.equal(billing.monthSpendUsd, 2);
  assert.equal(billing.defaultModel, "azure/gpt-6.1-terra");
  assert.equal(billing.usage[0].runsCount, 3);
  assert.equal(billing.usage[0].vmMs, 3600);
  assert.equal(billing.usage[0].agentMs, 4500);
  assert.equal(db.prepare("SELECT SUM(amount_usd) AS drawn FROM starter_credit_refs WHERE kind='usage'").get()?.drawn, 1);
});

test("BYOK draws infra credit, OpenRouter draws cash, and platform Luna spills only its uncovered cost to cash", async t => {
  const { tenant, settle } = await setup(t, 2);
  await settle("byok", 0.2, STARTER_CREDIT_MODEL, true);
  await settle("router", 0.2, "openrouter/openai/gpt-6-luna");
  assert.equal((await tenant.getInfraCredit())?.remainingUsd, 4.8);
  assert.equal((await tenant.getMe()).starterCreditUsd, 1);
  await settle("luna", 1.5);
  await settle("luna", 1.5);
  const billing = await tenant.getBillingPage({ limit: 50 });
  assert.equal(billing.balanceUsd, 1.3);
  // Platform spend: $0.20 OpenRouter + $1.50 Luna ($1 starter + $0.50 cash); infra-covered BYOK stays $0 in usage_daily.
  assert.equal(billing.monthSpendUsd, 1.7);
  assert.equal(billing.starterCreditUsd, 0);
  assert.equal(billing.recent.find(row => row.refId === "luna")?.amountUsd, -0.5);
});

test("BYOK on any provider draws starter credit after infra credit, then cash, never below zero", async t => {
  const { db, tenant, settle } = await setup(t);
  // Infra credit spent: starter credit funds BYOK agent time and VM for any model on the tenant's own key.
  await tenant.grantInfraCredit({ amountUsd: -5, refId: "spend-infra", note: null });
  assert.equal((await tenant.getInfraCredit())?.remainingUsd, 0);
  await settle("or", 0.25, "openrouter/anthropic/claude-haiku-5.5", true);
  await settle("or", 0.25, "openrouter/anthropic/claude-haiku-5.5", true);
  await settle("ant", 0.5, "anthropic/claude-sonnet-5-5", true);
  let billing = await tenant.getBillingPage({ limit: 50 });
  assert.equal(billing.starterCreditUsd, 0.25);
  assert.equal(billing.balanceUsd, 0);
  assert.equal(billing.monthSpendUsd, 0.75, "starter-covered BYOK infra is metered as spend");
  // Exhausting the starter credit clamps at zero cash: BYOK never drives the balance negative.
  await settle("bedrock", 1, "bedrock/anthropic.claude-sonnet-5-5", true);
  billing = await tenant.getBillingPage({ limit: 50 });
  assert.equal(billing.starterCreditUsd, 0);
  assert.equal(billing.balanceUsd, 0);
  assert.equal(db.prepare("SELECT SUM(amount_usd) AS drawn FROM starter_credit_refs WHERE kind='usage'").get()?.drawn, 1);
});

test("billing includes every recent model and sums only the current UTC month", async t => {
  const { db, tenant } = await setup(t);
  t.mock.method(Date, "now", () => Date.UTC(2026, 2, 1));
  const insert = db.prepare("INSERT INTO usage_daily(day,model,cost_usd) VALUES(?,?,?)");
  for (let i = 0; i < 97; i++) insert.run("2026-03-01", `model/${i}`, 0.125);
  insert.run("2026-02-28", "previous month", 3);
  insert.run("2026-01-01", "outside the 31-day window", 100);
  const billing = await tenant.getBillingPage({ limit: 50 });
  assert.equal(billing.usage.length, 98);
  assert.ok(billing.usage.some(row => row.day === "2026-02-28"));
  assert.equal(billing.monthSpendUsd, 97 * 0.125);
});

test("agent spend keeps starter and BYOK cash semantics and leaves pre-split usage unattributed", async t => {
  const { db, ctx, env } = await setup(t, 2);
  const epoch = Date.UTC(2026, 11, 1, 12);
  t.mock.method(Date, "now", () => epoch);
  const today = "2026-12-01";
  db.exec("DROP TABLE usage_agent_daily; DELETE FROM tenant_kv WHERE k = 'usage_by_agent_since'");
  db.prepare("INSERT INTO usage_daily(day,model,runs_count,cost_usd) VALUES(?,?,3,0.45)").run(today, "legacy");
  const tenant = new TenantDO(ctx, env);
  const migrated = await tenant.getUsageByAgent(1, 1);
  assert.deepEqual(migrated.agents, []);
  assert.equal(migrated.unattributed.cost, 0.45);
  assert.equal(db.prepare("SELECT v FROM tenant_kv WHERE k = 'usage_by_agent_since'").get()?.v, String(epoch));
  const agentId = "agt_billing";
  const input = { agentId, inputTokens: 13, outputTokens: 3, cacheReadTokens: 2, vmMs: 5, agentMs: 7 };
  await tenant.settleUsage({ ...input, refId: "starter", model: STARTER_CREDIT_MODEL, costUsd: 0.75 });
  // $10 of infra, with $5 in infra credit, the $0.25 of starter credit Luna left, and only $2 in cash.
  const byok = { ...input, refId: "byok", model: "own/key", costUsd: 10, byok: true };
  await tenant.settleUsage(byok);
  await tenant.settleUsage(byok);
  await tenant.settleUsage({ ...input, refId: "free", model: "image:free", costUsd: 0, skipLedger: true });
  const { agents, otherAgents, unattributed, attributedSince } = await tenant.getUsageByAgent(1, 1);
  assert.equal(attributedSince, today);
  assert.equal(otherAgents, null);
  assert.deepEqual(unattributed, { cost: 0.45, responses: 3, input: 0, output: 0, vmMs: 0, agentMs: 0 });
  assert.equal(agents.length, 1);
  assert.equal(agents[0].cost, 3);
  assert.deepEqual(agents[0].models.map(m => [m.model, m.kind, m.cost]), [
    ["own/key", "turn", 2.25], [STARTER_CREDIT_MODEL, "turn", 0.75], ["image:free", "image", 0],
  ]);
  assert.deepEqual(await tenant.getAgentUsageDays(agentId, 1), (await tenant.getUsageDays(1)).filter(row => row.model !== "legacy"));
});

test("agent spend uses UTC day windows, deterministic ranks and key lookups across 100 IDs", async t => {
  const { db, ctx, tenant } = await setup(t);
  t.mock.method(Date, "now", () => Date.UTC(2026, 11, 1));
  const addAgent = db.prepare(`INSERT INTO agents_index(id,agent_key,token_hash,sealed_token,model,created_at,updated_at)
    VALUES(?,?,?,'fixture','fixture/model',0,0)`);
  const addUsage = db.prepare(`INSERT INTO usage_agent_daily(day,agent_id,model,cost_usd,runs_count) VALUES(?,?,'fixture/model',?,?)`);
  for (let i = 100; i >= 0; i--) {
    const id = `agt_${String(i).padStart(3, "0")}`;
    addAgent.run(id, `key-${i}`, id);
    addUsage.run("2026-12-01", id, 1, i === 1 ? 2 : 1);
  }
  addUsage.run("2026-11-30", "agt_100", 2, 3);
  addUsage.run("2025-12-01", "agt_old", 8, 1);
  db.exec(`INSERT INTO usage_daily(day,model,cost_usd,runs_count)
    SELECT day,model,SUM(cost_usd),SUM(runs_count) FROM usage_agent_daily GROUP BY day,model`);
  const today = await tenant.getUsageByAgent(0, 0);
  assert.deepEqual(today.agents.map(a => a.agentKey), ["key-1"]);
  assert.deepEqual(today.otherAgents, { count: 100, cost: 100, responses: 100, input: 0, output: 0, vmMs: 0, agentMs: 0 });
  const exec = ctx.storage.sql.exec.bind(ctx.storage.sql);
  t.mock.method(ctx.storage.sql, "exec", (query: string, ...params: unknown[]) => {
    assert.ok(params.length <= 100, "a DO SQLite statement accepts at most 100 bound parameters");
    return exec(query, ...params);
  });
  const full = await tenant.getUsageByAgent(500, 1000);
  assert.equal(full.agents.length, 101);
  assert.deepEqual(full.agents.map(a => a.agentKey), ["key-100", "key-1", "key-0",
    ...Array.from({ length: 98 }, (_, i) => `key-${i + 2}`)]);
  assert.equal(full.agents[0].cost, 3);
  assert.equal(full.agents[0].models[0].responses, 4);
  assert.deepEqual((await tenant.getAgentUsageDays("key-100", 1)).map(d => d.cost), [1]);
  assert.deepEqual((await tenant.getAgentUsageDays("agt_100", 2)).map(d => d.cost), [1, 2]);
  assert.deepEqual(await tenant.getAgentUsageDays("agt_old", 500), []);
  db.exec("DELETE FROM tenant_kv WHERE k = 'usage_by_agent_since'");
  assert.equal((await tenant.getUsageByAgent(1, 1)).attributedSince, null);
});

test("agent spend ranks thousands of agents in SQLite, keeps only the top ones, and its parts add up to the days", async t => {
  const { db, tenant } = await setup(t);
  t.mock.method(Date, "now", () => Date.UTC(2026, 11, 1));
  const addUsage = db.prepare(`INSERT INTO usage_agent_daily(day,agent_id,model,cost_usd,runs_count) VALUES(?,?,?,?,1)`);
  // 3,000 agents with two models each: more than the busiest account's ~1,200 agent and model pairs a day.
  for (let i = 0; i < 3000; i++) {
    for (const model of ["a/x", "b/y"]) addUsage.run("2026-12-01", `agt_${String(i).padStart(4, "0")}`, model, ((i * 37) % 1000) / 1000);
  }
  db.exec(`INSERT INTO usage_daily(day,model,cost_usd,runs_count)
    SELECT day,model,SUM(cost_usd) + 1,SUM(runs_count) + 2 FROM usage_agent_daily GROUP BY day,model`);
  const split = await tenant.getUsageByAgent(1, 5);
  assert.equal(split.agents.length, 5);
  // The three agents at 0.999 a model (ids 27, 1027, 2027), then the next highest, each with both models.
  assert.deepEqual(split.agents.map(agent => agent.agentId).slice(0, 3), ["agt_0027", "agt_1027", "agt_2027"]);
  assert.ok(split.agents.every((agent, at) => agent.models.length === 2 && (at === 0 || agent.cost <= split.agents[at - 1].cost)));
  assert.equal(split.otherAgents?.count, 2995);
  assert.deepEqual(split.unattributed, { cost: 2, responses: 4, input: 0, output: 0, vmMs: 0, agentMs: 0 });
  const daysTotal = split.days.reduce((sum, day) => sum + day.cost, 0);
  const parts = split.agents.reduce((sum, agent) => sum + agent.cost, split.otherAgents!.cost + split.unattributed.cost);
  assert.equal(parts.toFixed(6), daysTotal.toFixed(6));
});

test("Hosted MCP and REST agree on billing and resolve the configured default for starter-only agents", async t => {
  const { tenant, env, settle } = await setup(t);
  await settle("luna", 0.25);
  const key = await mintTenantApiKey("test");
  await tenant.createApiKey({ id: key.id, name: "billing", prefix: key.prefix, keyHash: key.keyHash, scopes: ["*"] });
  const headers = { Authorization: `Bearer ${key.token}`, "Content-Type": "application/json", Accept: "application/json, text/event-stream" };
  const ctx = objectState(t).ctx as unknown as ExecutionContext;
  const rest = await app.fetch(new Request("https://test/v2/billing", { headers }), env, ctx);
  assert.equal(rest.status, 200);
  const { monthlyCapControl, ...summary } = await rest.json() as Record<string, unknown>;
  assert.ok(monthlyCapControl);
  const callTool = async (name: string, args: Record<string, unknown>) => {
    const mcp = await app.fetch(new Request("https://test/v2/mcp", {
      method: "POST", headers, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args } }),
    }), env, ctx);
    assert.equal(mcp.status, 200);
    const raw = await mcp.text();
    const reply = JSON.parse(mcp.headers.get("content-type")?.includes("text/event-stream")
      ? raw.split("\n").find(line => line.startsWith("data: "))!.slice(6) : raw);
    assert.ok(!reply.result.isError, reply.result.content[0].text);
    return JSON.parse(reply.result.content[0].text);
  };
  const compact = await callTool("get_billing", {});
  assert.equal(compact.infraCreditUsd, 5);
  assert.equal(compact.starterCreditUsd, 0.75);
  assert.equal(compact.starterCreditModel, STARTER_CREDIT_MODEL);
  assert.equal(compact.monthSpendUsd, 0.25);
  assert.equal(compact.defaultModel, STARTER_CREDIT_MODEL);
  assert.equal(compact.usage, undefined);
  assert.equal(compact.recent, undefined);

  const restCompact = await app.fetch(new Request("https://test/v2/billing?detail=false", { headers }), env, ctx);
  assert.equal(restCompact.status, 200);
  const { monthlyCapControl: _mc, ...compactSummary } = await restCompact.json() as Record<string, unknown>;
  assert.deepEqual(compact, compactSummary);

  const billing = await callTool("get_billing", { detail: true });
  assert.deepEqual(billing, summary);

  env.ALLOW_DEV_VAULT_SECRET = "1";
  const platform = env.DEFAULT_MODEL!;
  const channel = { id: "ch", tenantId: "test", name: "test", kind: "http", definition: null, bindChannel: false, agentConfigJson: "{}" };
  t.mock.method(globalThis, "fetch", (input: RequestInfo | URL, init?: RequestInit) => {
    assert.equal(new URL(new Request(input, init).url).hostname, "luna.example.test");
    return azureResponse({ type: "message", id: "m", role: "assistant", status: "completed", content: [{ type: "output_text", text: "done" }] });
  });

  const { states, get } = bindTestAgents(t, env);
  const expected = "camelrun/default";
  const stored = async (key: string, model = expected) => {
    const entry = await tenant.resolveAgent(key);
    assert.equal(entry?.model, model, key + " index");
    const state = await get(entry!.id).getState();
    assert.equal(state.model, model === "camelrun/default" ? STARTER_CREDIT_MODEL : model, key + " config");
    assert.equal(Boolean(state.followsDefault), model === "camelrun/default", key);
  };

  const mcpKey = "mcp-current";
  assert.equal((await callTool("upsert_agent", { key: mcpKey })).model, expected);
  await stored(mcpKey);
  await callTool("configure_agent", { agent: mcpKey, model: platform });
  await stored(mcpKey, platform);
  await callTool("configure_agent", { agent: mcpKey, model: "camelrun/default" });
  await stored(mcpKey);

  const restKey = "rest-current";
  const url = "https://test/v2/agents/" + restKey;
  const created = await app.fetch(new Request(url, { method: "PUT", headers, body: "{}" }), env, ctx);
  assert.equal(created.status, 201);
  await stored(restKey);
  const patch = async (model: string, expectedModel: string) => {
    const res = await app.fetch(new Request(url + "/model", { method: "PATCH", headers,
      body: JSON.stringify({ model, expectedModel }) }), env, ctx);
    assert.equal(res.status, 200);
    return (await res.json() as { model: string }).model;
  };
  assert.equal(await patch(platform, expected), platform);
  assert.equal(await patch("camelrun/default", platform), expected);
  await stored(restKey);

  const channelKey = "channel-current";
  await ensureChannelAgent(env, channel, channelKey);
  await stored(channelKey);
  const getMe = t.mock.method(tenant, "getMe");
  await ensureChannelAgent(env, channel, channelKey);
  assert.equal(getMe.mock.callCount(), 0);
  getMe.mock.restore();
  const agent = get((await tenant.resolveAgent(restKey))!.id);
  const run = await agent.startRun({ prompt: "hello", wait: true });
  assert.equal(run.status, "completed", JSON.stringify(run.error));
  for (const state of states.values()) await state.drain();
});

test("a warmed REST run updates the directory without a second usage charge", async t => {
  // SQLite total_changes counts logical rows. The workerd budgets also count index writes.
  class BeforeReports extends AgentDO {
    protected override queueRunReport() {}
  }
  for (const reporting of [false, true]) {
    const { tenant, db, env } = await setup(t, 1);
    const state = objectState(t);
    const agent = reporting ? new AgentDO(state.ctx, env) : new BeforeReports(state.ctx, env);
    env.AGENT_DO = { idFromName: (id: string) => id, get: () => agent } as unknown as Env["AGENT_DO"];
    const key = await mintTenantApiKey("test");
    await tenant.createApiKey({ id: key.id, name: "test", prefix: key.prefix, keyHash: key.keyHash, scopes: ["*"] });
    env.DEFAULT_MODEL = "mock/default";
    const model = "camelrun/default";
    await tenant.upsertAgentIndex({ id: "agent", key: "agent", model, tokenHash: "test", sealedToken: "test", repoId: null, branch: "main", definitionSlug: null });
    await agent.initAgent({ tenantId: "test", id: "agent", key: "agent", model, builtins: [] });
    const run = async () => {
      const response = await app.fetch(new Request("https://test/v2/agents/agent/runs", {
        method: "POST", headers: { Authorization: `Bearer ${key.token}`, "Content-Type": "application/json" },
        body: JSON.stringify({ prompt: "[COST:0.001] hello", wait: true }),
      }), env, state.ctx as unknown as ExecutionContext);
      assert.equal(response.status, 200);
      const result = await response.json() as { id: string; status: string };
      assert.equal(result.status, "completed");
      await state.drain();
      return result.id;
    };
    const getMe = t.mock.method(tenant, "getMe");
    await run();
    const changes = (db: DatabaseSync) => Number(db.prepare("SELECT total_changes() AS n").get()!.n);
    const agentBefore = changes(state.db);
    const tenantBefore = changes(db);
    const id = await run();
    t.diagnostic(`reports=${reporting} agentRows=${changes(state.db) - agentBefore} tenantRows=${changes(db) - tenantBefore}`);
    assert.equal(db.prepare("SELECT count(*) AS n FROM credit_ledger WHERE ref_id = ?").get("run:" + id)!.n, 1);
    assert.equal(getMe.mock.callCount(), 0, "initial and warm HTTP runs use the concrete hint");
    const view = await tenant.listAgentsView();
    assert.equal(view.agents[0]!.latestRun?.id ?? null, reporting ? id : null);
    assert.deepEqual(view.failures24h, { runs: 0, agents: 0 });
  }
});

test("platform runs and decisions refuse a reached cap and admit default Luna when the cap is disabled", async t => {
  const { tenant, env, settle } = await setup(t, 0, 0.25);
  const terra = "azure/gpt-6.1-terra";
  const run = (model?: string) => executeStatelessRun(env, "test", { model, input: "hello" });
  const decide = (model?: string) => runDecisionClassifier(env, "test", { model, input: "hello", choices: ["yes", "no"] });
  for (const invoke of [run, decide]) {
    await assert.rejects(() => invoke(terra), (err: unknown) => err instanceof ApiError && err.status === 402 &&
      err.code === "insufficient_credits" && err.message.includes(STARTER_CREDIT_MODEL));
  }
  await settle("threshold", 0.25);
  for (const invoke of [run, decide]) {
    await assert.rejects(() => invoke(), (err: unknown) => err instanceof ApiError && err.status === 402 && err.code === "monthly_cap_exceeded");
  }
  assert.equal((await run("mock/echo")).status, "completed");
  await tenant.updateTenantLimits({ monthlyCapUsd: 0 });
  let calls = 0;
  t.mock.method(globalThis, "fetch", async (input: RequestInfo | URL, init?: RequestInit) => {
    const request = new Request(input, init);
    assert.equal(new URL(request.url).hostname, "luna.example.test");
    assert.equal(new URL(request.url).pathname, "/openai/v1/responses");
    const body = await request.json() as { model: string };
    assert.equal(body.model, "gpt-6-luna");
    calls++;
    const item = { type: "message", id: "m", role: "assistant", status: "completed", content: [{ type: "output_text", text: '{"scores":{"yes":1,"no":0}}' }] };
    const events = [
      { type: "response.output_item.added", output_index: 0, item: { ...item, content: [] } },
      { type: "response.output_text.delta", output_index: 0, content_index: 0, delta: item.content[0].text },
      { type: "response.output_item.done", output_index: 0, item },
      { type: "response.completed", response: { id: "r", status: "completed", usage: { input_tokens: 100, output_tokens: 20, total_tokens: 120 } } },
    ];
    return new Response(events.map(event => `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`).join(""), { headers: { "Content-Type": "text/event-stream" } });
  });
  for (const model of [undefined, "camelrun/default"]) {
    assert.equal((await run(model)).status, "completed");
    await tenant.updateSettings({ defaultModel: "mock/other" });
    assert.equal((await decide(model)).model, STARTER_CREDIT_MODEL);
    await tenant.updateSettings({ defaultModel: null });
  }
  assert.equal(calls, 4);
  const billing = await tenant.getBillingPage({ limit: 50 });
  assert.equal(billing.balanceUsd, 0);
  assert.ok(billing.starterCreditUsd < 0.75);
});

test("reserve tenants retain the worker default at zero cash; their monthly cap alerts unless an operator made it hard", async t => {
  const { tenant, env, settle } = await setup(t, 0, 0.01, true);
  assert.equal((await tenant.getMe()).defaultModel, "azure/gpt-6.1-terra");
  await settle("at-cap", 0.01);
  // Internal billing (funding-guard.ts): a configured first-party tenant is never refused for funding by default.
  assert.equal(assertPlatformFunds(await tenant.getProfile(), "azure/gpt-6.1-terra", true), Infinity);
  await tenant.updateTenantLimits({ hardMonthlyCap: true, audit: { actor: "test", reason: "fixture" } });
  await assert.rejects(() => executeStatelessRun(env, "test", { input: "hello" }),
    (err: unknown) => err instanceof ApiError && err.code === "monthly_cap_exceeded");
});

test("media and voice require cash and refuse even funded tenants at their monthly cap", async t => {
  const { tenant, env, settle } = await setup(t, 0, 0.25);
  env.MEDIA_OPENAI_BASE_URL = "http://127.0.0.1:9/v1";
  const voice = new VoiceCallDO({ storage: { get: async () => undefined } } as unknown as DurableObjectState, env);
  const requests = [
    () => handleSpeechRequest(env, "test", new Request("https://test/v2/speech", {
      method: "POST", body: JSON.stringify({ input: "hello" }),
    })),
    () => voice.createCall({
      id: "voice_test", tenant: "test", v2AgentId: "agt_test", origin: "https://test",
      options: { agent: "agt_test", provider: "openai", model: "gpt-realtime-2.1", subject: "test", sdp: "v=0" },
    }),
  ];
  for (const request of requests) {
    await assert.rejects(request, (err: unknown) => err instanceof ApiError && err.status === 402 && err.code === "insufficient_credits");
  }
  await tenant.addCredits({ amountUsd: 2, refId: "topup" });
  await settle("at-cap", 0.25);
  for (const request of requests) {
    await assert.rejects(request, (err: unknown) => err instanceof ApiError && err.status === 402 && err.code === "monthly_cap_exceeded");
  }
});

test("a password sign-in replaces a console key deleted directly in TenantDO", async t => {
  const { tenant, env } = await setup(t);
  env.ADMIN_SECRET = "test-admin-key";
  env.VAULT_SECRET = "test-vault-key";
  env.AUTH_RATE_LIMIT_ENABLED = "false";
  const owner = new TenantDO(objectState(t).ctx, env);
  t.mock.method(env.TENANT_DO, "get", (id: string) => id === "__console_session_key__:test" ? owner : tenant);
  t.mock.method(tenant, "ensureConsoleSessionKey", () => assert.fail("The deferred tenant cannot serve a new RPC"));
  const email = "recovery@example.test";
  const password = "test-only-password";
  const { hash, salt } = await hashPassword(password);
  const old = await mintTenantApiKey("test");
  await tenant.createApiKey({ id: old.id, name: "console-session", prefix: old.prefix, keyHash: old.keyHash, scopes: ["*"] });
  await tenant.saveConsoleAccount({
    tenantId: "test", identityKeys: [`email:${email}`], email, passwordHash: hash, passwordSalt: salt,
    sealedConsoleKey: await sealSecret(old.token, env.VAULT_SECRET),
  });
  assert.equal(await tenant.deleteApiKey(old.id), true);
  await tenant.createApiKey({ id: "stale", name: "console-session", prefix: "test", keyHash: "unused-fixture", scopes: ["*"] });
  const signIn = async () => {
    const response = await app.fetch(new Request("https://test/v2/admin/console/password-login", {
      method: "POST", headers: { "X-Admin-Key": env.ADMIN_SECRET! }, body: JSON.stringify({ email, password }),
    }), env, {} as ExecutionContext);
    assert.equal(response.status, 200);
    return (await response.json() as { apiKey: string }).apiKey;
  };
  const [first, second] = await Promise.all([signIn(), signIn()]);
  assert.ok(first === second && first !== old.token);
  assert.ok(await tenant.verifyApiKey(await sha256Hex(first)));
  assert.ok(first === await signIn());
  // A deferred directory ignores replacement writes and keeps returning the dead credential.
  const revoked = await sealSecret(old.token, env.VAULT_SECRET);
  const lookup = tenant.lookupConsoleAccount.bind(tenant);
  t.mock.method(tenant, "lookupConsoleAccount", async (...args: Parameters<typeof lookup>) => {
    const account = await lookup(...args);
    return account && { ...account, sealedConsoleKey: revoked };
  });
  const staleLogins = await Promise.all([signIn(), signIn(), signIn()]);
  assert.ok(staleLogins.every(key => key === first));
  assert.equal((await tenant.listApiKeys()).filter(key => key.name === "console-session").length, 1);
});

test("historical signup-credit backfills also leave abuse controls in force", async t => {
  const { tenant } = await setup(t);
  await tenant.addCredits({ amountUsd: 5, refId: "starter_grant:legacy", kind: "grant" });
  assert.equal((await tenant.getAbuseStatus()).anomalyEligible, true);
  await tenant.addCredits({ amountUsd: 5, refId: "stripe:purchase", kind: "topup" });
  assert.equal((await tenant.getAbuseStatus()).anomalyEligible, false);
});

function azureResponse(item: Record<string, unknown>, inputTokens = 100) {
  const events = [
    { type: "response.output_item.added", output_index: 0, item: { ...item, arguments: "", content: [] } },
    { type: "response.output_item.done", output_index: 0, item },
    { type: "response.completed", response: { id: "r", status: "completed", usage: { input_tokens: inputTokens, output_tokens: 20 } } },
  ];
  return new Response(events.map(ev => `event: ${ev.type}\ndata: ${JSON.stringify(ev)}\n\n`).join(""), { headers: { "content-type": "text/event-stream" } });
}

test("an unscoped agent keeps its run-level Azure credential after a pending input and object wake", async t => {
  const { tenant, env } = await setup(t);
  env.VAULT_SECRET = "scoped-azure-test-vault";
  await tenant.setProviderSecret("azure", "scoped-fixture", "https://scoped.example.test", undefined, { scope: "project", apiStyle: "openai-responses" });
  const state = objectState(t);
  const agent = new AgentDO(state.ctx, env);
  await agent.initAgent({ tenantId: "test", id: "agent", key: "agent", model: STARTER_CREDIT_MODEL, builtins: ["human"] });
  let calls = 0;
  t.mock.method(globalThis, "fetch", async (input: RequestInfo | URL, init?: RequestInit) => {
    const req = new Request(input, init);
    assert.equal(new URL(req.url).hostname, "scoped.example.test");
    assert.equal(req.headers.get("authorization"), "Bearer scoped-fixture");
    const item = ++calls === 1
      ? { type: "function_call", id: "fc_1", call_id: "ask1", name: "ask_human", arguments: '{"question":"Continue?"}' }
      : { type: "message", id: "m", role: "assistant", status: "completed", content: [{ type: "output_text", text: "done" }] };
    return azureResponse(item);
  });
  const parked = await agent.startRun({ prompt: "Ask me", keyScope: "project", wait: true });
  assert.equal(parked.status, "input_required", JSON.stringify(parked.error));
  assert.equal(state.db.prepare("SELECT billing_key_scope FROM runs WHERE id=?").get(parked.id)?.billing_key_scope, "project");
  // Reopen only the persisted rows in a fresh AgentDO, with no live tracker or model registry.
  await new Promise(resolve => setImmediate(resolve));
  const dir = mkdtempSync(join(tmpdir(), "agent-wake-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const copy = join(dir, "wake.sqlite");
  state.db.prepare("VACUUM INTO ?").run(copy);
  const restored = objectState(t, copy);
  const woken = new AgentDO(restored.ctx, env);
  await tenant.deleteProvider("azure", "project");
  await assert.rejects(() => woken.respondToInput(parked.inputs[0]!.id, { answer: "yes", wait: true }),
    (err: unknown) => err instanceof ApiError && err.code === "missing_provider_key");
  assert.equal(calls, 1);
  assert.equal(restored.db.prepare("SELECT status FROM inputs WHERE id=?").get(parked.inputs[0]!.id)?.status, "pending");
  await tenant.setProviderSecret("azure", "scoped-fixture", "https://scoped.example.test", undefined, { scope: "project", apiStyle: "openai-responses" });
  const resumed = await woken.respondToInput(parked.inputs[0]!.id, { answer: "yes", wait: true });
  assert.equal(resumed.status, "completed", JSON.stringify(resumed.error));
  assert.equal(resumed.usage.byok, true);
  assert.equal(calls, 2);
  await restored.drain();
});

test("a cent of monthly headroom bounds a live call and an agent run and refuses an oversized decision batch", async t => {
  const { env, settle } = await setup(t, 50, 1);
  await settle("prior", 0.99);
  let modelCalls = 0;
  env.AZURE_OPENAI_SOL_ENDPOINT = "https://terra.example.test";
  env.AZURE_OPENAI_SOL_API_KEY = "terra-fixture";
  t.mock.method(globalThis, "fetch", async (input: RequestInfo | URL, init?: RequestInit) => {
    const req = new Request(input, init);
    if (req.headers.get("upgrade") === "websocket") {
      return { status: 101, webSocket: { accept() {}, addEventListener() {} } };
    }
    if (new URL(req.url).pathname.endsWith("/realtime/calls")) {
      return new Response("sdp", { headers: { location: "/realtime/calls/rtc_1" } });
    }
    assert.equal(new URL(req.url).hostname, "terra.example.test");
    modelCalls++;
    return azureResponse({ type: "message", id: "m", role: "assistant", status: "completed", content: [{ type: "output_text", text: "done" }] }, 50000);
  });
  const voice = new VoiceCallDO(objectState(t).ctx, env);
  const { call } = await voice.createCall({
    id: "voice_cap", tenant: "test", v2AgentId: "agent", origin: "https://test",
    options: { agent: "agent", provider: "openai", model: "gpt-realtime-2.1", sdp: "v=0", spendLimitUsd: 10 },
  });
  assert.ok(Math.abs(call.spendLimitUsd! - 0.01) < 1e-8);
  await assert.rejects(() => runDecisionClassifier(env, "test", {
    model: env.DEFAULT_MODEL,
    items: Array.from({ length: 10 }, () => ({ state: "x".repeat(30000), questions: { spam: { type: "noul", instructions: "Spam?" } } })),
  }), (err: unknown) => err instanceof ApiError && err.code === "spend_limit");
  assert.equal(modelCalls, 0);
  const state = objectState(t);
  const agent = new AgentDO(state.ctx, env);
  await agent.initAgent({ tenantId: "test", id: "agent", key: "agent", model: "camelrun/default" });
  const run = await agent.startRun({ prompt: "Hello", spendLimitUsd: 10, wait: true });
  assert.ok(Math.abs(Number(state.db.prepare("SELECT spend_limit_usd FROM runs WHERE id=?").get(run.id)?.spend_limit_usd) - 0.01) < 1e-8);
  assert.equal(modelCalls, 1);
  assert.equal(run.error?.code, "spend_limit_exceeded");
  await state.drain();
});

test("post-grant Luna debt and usage totals are independent of which subsequent charge settles first", async t => {
  for (const costs of [[0.1, 0.3], [0.3, 0.1]]) {
    const { tenant, settle } = await setup(t);
    await settle("last-draw", 1.2);
    assert.equal((await tenant.getMe()).balanceUsd, 0);
    await settle("a", costs[0]!);
    await settle("b", costs[1]!);
    const billing = await tenant.getBillingPage({ limit: 50 });
    assert.equal(billing.balanceUsd, -0.4);
    assert.equal(billing.monthSpendUsd, 1.6);
  }
});

test("a legacy cash starter grant prevents a second grant during v1 import", async t => {
  const { db, tenant } = await setup(t);
  db.exec("DELETE FROM starter_credit");
  await tenant.addCredits({ refId: "starter_grant:old", amountUsd: 1, kind: "grant" });
  const result = await tenant.applyV1MigrationCredits({ v1Tenant: "v1", paidUsd: 2, grantUsd: 3, grantCapUsd: 5 });
  assert.equal(result.grantSkipped, "v2_starter_credit");
  assert.equal(result.grantUsd, 0);
  assert.equal(result.balanceUsd, 3);
});

test("one normalized email funds only one of the password and OAuth tenants", async t => {
  const tenants = new Map<string, InstanceType<typeof TenantDO>>();
  const guards = new Map<string, InstanceType<typeof SignupGuardDO>>();
  const env = {
    ADMIN_SECRET: "test-admin", VAULT_SECRET: "test-vault", AUTH_RATE_LIMIT_ENABLED: "false",
    TENANT_DO: { idFromName: (name: string) => name, get(id: string) {
      if (!tenants.has(id)) tenants.set(id, new TenantDO(objectState(t).ctx, env));
      return tenants.get(id);
    } },
    SIGNUP_GUARD_DO: { getByName(id: string) {
      if (!guards.has(id)) guards.set(id, new SignupGuardDO(objectState(t).ctx, env));
      return guards.get(id);
    } },
  } as unknown as Env;
  const signup = async (path: string, body: object) => {
    const response = await app.fetch(new Request("https://test/v2/admin/console/" + path, {
      method: "POST", headers: { "X-Admin-Key": env.ADMIN_SECRET! }, body: JSON.stringify(body),
    }), env, {} as ExecutionContext);
    assert.ok(response.ok, "Signup returned " + response.status);
    return (await response.json() as { tenantId: string }).tenantId;
  };
  const password = (email: string) => signup("password-signup", { email, password: "fixture-password" });
  const oauth = (email: string, provider: string) => signup("oauth-login", { provider, email, emailVerified: true, externalId: email, login: email });
  const first = await password(" Owner@Example.test ");
  const second = await oauth("owner@example.test", "google");
  assert.notEqual(first, second);
  assert.equal((await tenants.get(first)!.getMe()).starterCreditUsd, 1);
  assert.equal((await tenants.get(second)!.getMe()).starterCreditUsd, 0);
  const directory = tenants.get("__console_accounts__")!;
  await directory.saveConsoleAccount({ tenantId: "historical", identityKeys: ["legacy:account"], email: " Legacy@Example.Test " });
  const historical = await oauth("legacy@example.test", "google");
  assert.equal((await tenants.get(historical)!.getMe()).starterCreditUsd, 0);
  const github = await oauth("github@example.test", "github");
  assert.equal((await tenants.get(github)!.getMe()).starterCreditUsd, 1);
  const concurrent = await Promise.allSettled([password("race@example.test"), oauth("race@example.test", "google")]);
  assert.ok(concurrent.some(result => result.status === "fulfilled"));
  const newTenants = [...tenants.entries()].filter(([id]) => ![first, second, github, historical, "__console_accounts__"].includes(id));
  const balances = await Promise.all(newTenants.map(([, tenant]) => tenant.getProfile()));
  assert.equal(balances.reduce((sum, profile) => sum + (profile?.starterCreditUsd ?? 0), 0), 1);
});

test("paid tools use their owning run's funding and direct tools require cash", async t => {
  const { env, tenant, settle } = await setup(t);
  const state = objectState(t);
  const agent = new AgentDO(state.ctx, env);
  await agent.initAgent({ tenantId: "test", id: "agent", key: "agent", model: STARTER_CREDIT_MODEL, builtins: ["browser", "web_search"] });
  const engineOf = (obj: InstanceType<typeof AgentDO>) =>
    (obj as unknown as { ensurePiEngine(): import("../worker/src/pi/agent-engine.ts").PiAgentEngine }).ensurePiEngine();
  const insertRun = state.db.prepare("INSERT INTO runs (id, status, prompt, usage_json, started_at, billing_model) VALUES (?, 'input_required', '', ?, 1, ?)");
  const usage = { inputTokens: 0, outputTokens: 0, costUsd: 0, vmMs: 0, agentMs: 0 };
  insertRun.run("byok", JSON.stringify({ ...usage, byok: true }), STARTER_CREDIT_MODEL);
  let searches = 0;
  let browserCalls = 0;
  env.AI = { websearch: async () => { searches++; return Response.json({ items: [] }); } } as unknown as Ai;
  env.BROWSER = {
    quickAction: async () => {
      browserCalls++;
      return Response.json({ success: true, result: "ok" }, { headers: { "x-browser-ms-used": "1000" } });
    },
    acquire: () => assert.fail("unfunded Chromium session reached its provider"),
    connectSession: () => assert.fail("unexpected reconnect"),
    closeSession: async () => {},
    getSession: async () => ({ startTime: 1000, endTime: 3601000 }),
  } as unknown as BrowserRun;
  let engine = engineOf(agent);
  const search = (inRun: boolean) => engine.executeRegisteredTool("web_search", { query: "test" }, "search", inRun);
  const browse = (inRun: boolean, engineName: string) =>
    engine.executeRegisteredTool("browser_markdown", { url: "https://example.test", engine: engineName }, "browser", inRun);
  const paidTools = (inRun: boolean) => [
    () => search(inRun), () => browse(inRun, "chromium"),
    () => engine.executeRegisteredTool("browser_open", { engine: "chromium" }, "open", inRun),
  ];
  for (const call of paidTools(true)) await assert.rejects(call, (err: unknown) => err instanceof ApiError && err.status === 402);
  assert.equal(searches + browserCalls, 0);
  await browse(true, "kitesurf");
  state.db.exec("UPDATE runs SET status = 'completed'");
  insertRun.run("luna", JSON.stringify(usage), STARTER_CREDIT_MODEL);
  const woken = new AgentDO(state.ctx, env);
  await woken.getState();
  engine = engineOf(woken);
  for (const call of paidTools(false)) await assert.rejects(call, (err: unknown) => err instanceof ApiError && err.status === 402);
  await search(true);
  await browse(true, "chromium");
  assert.equal(searches, 1);
  assert.equal(browserCalls, 2);
  await tenant.addCredits({ amountUsd: 2, refId: "cash" });
  await tenant.updateTenantLimits({ monthlyCapUsd: 0.25 });
  await settle("cap", 0.25);
  for (const call of [...paidTools(true), ...paidTools(false)]) {
    await assert.rejects(call, (err: unknown) => err instanceof ApiError && err.code === "monthly_cap_exceeded");
  }
  await browse(false, "kitesurf");
  assert.equal(searches, 1);
  assert.equal(browserCalls, 3);

  env.VAULT_SECRET = "search-test-vault";
  await tenant.setProviderSecret("brave", "tenant-search-key");
  await woken.initAgent({ tenantId: "test", id: "agent", key: "agent", search: { provider: "cloudflare-ceramic", fallback: ["brave"] } });
  const tenantSearch = t.mock.method(globalThis, "fetch", async (input: RequestInfo | URL, init?: RequestInit) => {
    const request = new Request(input, init);
    assert.equal(new URL(request.url).hostname, "api.search.brave.com");
    assert.equal(request.headers.get("x-subscription-token"), "tenant-search-key");
    return Response.json({ web: { results: [] } });
  });
  await search(true);
  await search(false);
  assert.equal(searches, 1);
  assert.equal(tenantSearch.mock.callCount(), 2);

  // Reap persisted sessions after their owners have settled. Each was open one hour (camelRun's measured time, from
  // asking Browser Run for it to the reaper's close; the clock is fixed so the hour is exact).
  state.db.exec("UPDATE runs SET status = 'completed'");
  const reapAt = Date.now();
  const openedAt = reapAt - 3_600_000;
  t.mock.timers.enable({ apis: ["Date"], now: reapAt });
  const reaper = new AgentDO(state.ctx, env);
  await reaper.getState();
  const manager = engineOf(reaper).browserSessions();
  manager.store.listOpen();
  for (const run of ["luna", "byok"]) {
    state.db.prepare(`INSERT INTO browser_sessions
      (id, provider, engine, remote_id, status, run_id, emulation_json, idle_ms, created_at, acquired_at, last_used_at)
      VALUES (?, 'cloudflare', 'chromium', ?, 'open', ?, '{}', 1000, ?4, ?4, ?4)`).run(run, run, run, openedAt);
  }
  const before = await tenant.getBillingPage({ limit: 50 });
  await manager.reap();
  await state.drain();
  const after = await tenant.getBillingPage({ limit: 50 });
  // Opened before rates were captured (no usd_per_hour on the row): billed at the $0.09 they opened under.
  assert.equal(after.starterCreditUsd, before.starterCreditUsd - 0.09);
  assert.equal(after.balanceUsd, before.balanceUsd - 0.09);

  // A session that captured $0.12 at open is billed at it: one hour, $0.12.
  state.db.prepare(`INSERT INTO browser_sessions
    (id, provider, engine, remote_id, status, run_id, emulation_json, idle_ms, created_at, acquired_at, last_used_at, usd_per_hour)
    VALUES ('luna-new', 'cloudflare', 'chromium', 'luna-new', 'open', 'luna', '{}', 1000, ?1, ?1, ?1, 0.12)`).run(openedAt);
  await manager.reap();
  await state.drain();
  const later = await tenant.getBillingPage({ limit: 50 });
  assert.equal(Number((after.starterCreditUsd - later.starterCreditUsd).toFixed(8)), 0.12);
});

test("in-run compaction survives a wake and reconciles with the whole run on every page", async t => {
  const { env } = await setup(t, 5);
  const state = objectState(t);
  const agent = new AgentDO(state.ctx, env);
  await agent.initAgent({ tenantId: "test", id: "agent", key: "agent", model: STARTER_CREDIT_MODEL });
  state.db.exec(`INSERT INTO runs (id, status, prompt, started_at, records_responses) VALUES
    ('old', 'completed', '', 1, NULL), ('active', 'input_required', '', 2, 1)`);
  const old = await agent.getRun("old", false, 0);
  assert.equal(old.responses, null);
  assert.equal(old.totals, null);
  const engine = (agent as unknown as { ensurePiEngine(): { handleBillingUsage(ev: import("../worker/src/pi/extensions.ts").BillingUsageEvent): Promise<void> } }).ensurePiEngine();
  for (let i = 0; i < 51; i++) {
    await engine.handleBillingUsage({
      conversationId: 1, taskId: i, provider: "azure", model: "gpt-6-luna", kind: i === 50 ? "compaction" : "response",
      inputTokens: 100, cacheReadTokens: 40, cacheWriteTokens: 10, outputTokens: 20, reasoningTokens: 7,
      stopReason: "stop", costUsd: 0.0001,
    });
  }
  const woken = new AgentDO(state.ctx, env);
  const first = await woken.getRun("active", false, 0);
  assert.equal(first.responses?.length, 50);
  assert.equal(first.nextResponseOffset, 50);
  assert.equal(first.totals?.reconciles, true);
  assert.equal(first.totals?.modelTokensCostUsd, 0.0051);
  assert.equal(first.totals?.reasoningTokens, 357);
  assert.equal(first.totals?.uncachedInputTokens, 2550);
  const last = await woken.getRun("active", false, first.nextResponseOffset);
  assert.equal(last.nextResponseOffset, undefined);
  assert.deepEqual(last.totals, first.totals);
  assert.deepEqual(last.responses, [{
    index: 50, kind: "compaction", provider: "azure", model: "gpt-6-luna", byok: false,
    inputTokens: 100, cachedInputTokens: 40, cacheWriteTokens: 10, uncachedInputTokens: 50,
    outputTokens: 20, reasoningTokens: 7, costUsd: 0.0001,
  }]);
});

test("a standalone compaction's paid responses each settle once, replays included (#1440)", async t => {
  const { env, tenant } = await setup(t, 5);
  const state = objectState(t);
  const agent = new AgentDO(state.ctx, env);
  await agent.initAgent({ tenantId: "test", id: "agent", key: "agent", model: STARTER_CREDIT_MODEL });
  const engine = (agent as unknown as { ensurePiEngine(): { handleBillingUsage(ev: import("../worker/src/pi/extensions.ts").BillingUsageEvent): Promise<void> } }).ensurePiEngine();
  const [provider, ...rest] = STARTER_CREDIT_MODEL.split("/");
  // Three chunks of one compaction task: a prefix attempt and two bounded chunks, say.
  const chunk = (responseIndex: number, costUsd: number, extra: Partial<import("../worker/src/pi/extensions.ts").BillingUsageEvent> = {}) => ({
    conversationId: 1, taskId: 7, provider: provider!, model: rest.join("/"), inputTokens: 1_000 * (responseIndex + 1),
    outputTokens: 10 * (responseIndex + 1), cacheReadTokens: 0, costUsd, stopReason: "stop", kind: "compaction" as const,
    standaloneCompaction: { isByok: false }, responseIndex, ...extra,
  });
  const settled: string[] = [];
  const settleUsage = tenant.settleUsage.bind(tenant);
  t.mock.method(tenant, "settleUsage", async (input: Parameters<typeof settleUsage>[0]) => {
    settled.push(input.refId);
    return settleUsage(input);
  });
  const pending = t.mock.method(tenant, "owePendingCost", async () => ({ ok: true }));
  const before = await tenant.getBillingPage({ limit: 50 });
  const events = [chunk(0, 0.01), chunk(1, 0.02), chunk(2, 0.04)];
  for (const ev of events) await engine.handleBillingUsage(ev);
  await state.drain();
  // Delivery and the hook replayed: nothing more is charged or counted.
  for (const ev of events) await engine.handleBillingUsage(ev);
  await state.drain();
  const after = await tenant.getBillingPage({ limit: 50 });
  assert.equal(Number((after.monthSpendUsd - before.monthSpendUsd).toFixed(8)), 0.07);
  const usage = (await tenant.getUsageDays(1)).filter((row) => row.model === STARTER_CREDIT_MODEL);
  assert.equal(usage.reduce((n, row) => n + row.input, 0), 6_000);
  assert.equal(usage.reduce((n, row) => n + row.output, 0), 60);
  assert.equal(Number(usage.reduce((n, row) => n + row.cost, 0).toFixed(8)), 0.07);
  assert.deepEqual([...new Set(settled)].sort(), ["compaction:agent:7", "compaction:agent:7:1", "compaction:agent:7:2"], "the first keeps the id a task's only response always had");

  // Costs OpenRouter reports later: each response is owed on its own.
  for (const i of [0, 1, 2]) await engine.handleBillingUsage(chunk(i, 0, { taskId: 8, costPending: { generationId: `gen-${i}` } }));
  await state.drain();
  assert.deepEqual(pending.mock.calls.map((call) => [call.arguments[0]!.refId, call.arguments[0]!.generationId]).sort(), [
    ["cost:agent:compaction:8", "gen-0"], ["cost:agent:compaction:8:1", "gen-1"], ["cost:agent:compaction:8:2", "gen-2"],
  ]);
});

test("standalone compaction settles the Terra request and its original key after a model PATCH", async t => {
  for (const byok of [false, true]) {
    await t.test(byok ? "scoped Terra" : "platform Terra", async t => {
      const { env, tenant } = await setup(t, 5);
      const terra = "azure/gpt-6.1-terra";
      env.VAULT_SECRET = "compaction-test-vault";
      env.AZURE_OPENAI_SOL_ENDPOINT = "https://terra.example.test";
      env.AZURE_OPENAI_SOL_API_KEY = "terra-fixture";
      if (byok) await tenant.setProviderSecret("azure", "terra-byok", "https://tenant.example.test", undefined, { scope: "team", apiStyle: "openai-responses" });
      const requestStarted = Promise.withResolvers<void>();
      const finishRequest = Promise.withResolvers<void>();
      let compacting = false;
      t.mock.method(globalThis, "fetch", async (input: RequestInfo | URL, init?: RequestInit) => {
        const req = new Request(input, init);
        assert.equal(new URL(req.url).hostname, byok ? "tenant.example.test" : "terra.example.test");
        if (compacting) {
          requestStarted.resolve();
          await finishRequest.promise;
        }
        return azureResponse({ type: "message", id: "m", role: "assistant", status: "completed", content: [{ type: "output_text", text: "Summary of the conversation." }] });
      });
      const state = objectState(t);
      const agent = new AgentDO(state.ctx, env);
      await agent.initAgent({ tenantId: "test", id: "agent", key: "agent", model: terra, ...(byok ? { keyScope: "team" } : {}) });
      for (const prompt of ["Hello", "Continue"]) {
        const run = await agent.startRun({ prompt, wait: true });
        assert.equal(run.status, "completed", JSON.stringify(run.error));
        await state.drain();
      }
      const charges = t.mock.method(tenant, "settleUsage");
      compacting = true;
      const pending = agent.compactHistory({ keepLast: 0 });
      await requestStarted.promise;
      try {
        await agent.updateModelIfIdle(STARTER_CREDIT_MODEL, terra, null);
      } finally {
        finishRequest.resolve();
      }
      await pending;
      await state.drain();
      const charge = charges.mock.calls.map(call => call.arguments[0]).find(input => input.refId.startsWith("compaction:"));
      assert.ok(charge);
      assert.equal(charge.model, terra);
      assert.equal(charge.byok === true, byok);
      assert.equal(charge.costUsd > 0, !byok);
      assert.equal((await tenant.getMe()).starterCreditUsd, 1);
    });
  }
});

// ---- #1441: the payer, usage and identity of each model call ----

/** Azure's answer when its content filter stops a response it already billed. */
function azureFiltered(inputTokens = 100, outputTokens = 5) {
  const events = [
    { type: "response.created", response: { id: "r", status: "in_progress" } },
    { type: "response.incomplete", response: { id: "r", status: "incomplete", incomplete_details: { reason: "content_filter" }, usage: { input_tokens: inputTokens, output_tokens: outputTokens } } },
  ];
  return new Response(events.map(ev => `event: ${ev.type}\ndata: ${JSON.stringify(ev)}\n\n`).join(""), { headers: { "content-type": "text/event-stream" } });
}

/** An Azure answer whose text streams as deltas (what `streamPiModel` callers read). */
function azureText(text: string, inputTokens: number, outputTokens = 20) {
  const message = { type: "message", id: "m", role: "assistant", status: "completed", content: [{ type: "output_text", text, annotations: [] }] };
  const events = [
    { type: "response.output_item.added", output_index: 0, item: { ...message, status: "in_progress", content: [] } },
    { type: "response.content_part.added", item_id: "m", output_index: 0, content_index: 0, part: { type: "output_text", text: "", annotations: [] } },
    { type: "response.output_text.delta", item_id: "m", output_index: 0, content_index: 0, delta: text },
    { type: "response.output_item.done", output_index: 0, item: message },
    { type: "response.completed", response: { id: "r", status: "completed", usage: { input_tokens: inputTokens, output_tokens: outputTokens } } },
  ];
  return new Response(events.map(ev => `event: ${ev.type}\ndata: ${JSON.stringify(ev)}\n\n`).join(""), { headers: { "content-type": "text/event-stream" } });
}

test("Azure blank failures after a completed refusal and a successful codemode round leave the cached prefix intact", async t => {
  const { env } = await setup(t, 5);
  const state = objectState(t);
  const agent = new AgentDO(state.ctx, env);
  await agent.initAgent({ tenantId: "test", id: "agent", key: "agent", model: STARTER_CREDIT_MODEL, builtins: ["codemode"] });
  const requests: Array<{ input: unknown[]; prompt_cache_key?: string }> = [];
  t.mock.method(globalThis, "fetch", async (input: RequestInfo | URL, init?: RequestInit) => {
    requests.push(await new Request(input, init).json() as typeof requests[number]);
    switch (requests.length) {
      case 1: return azureText("Não posso ajudar. Posso oferecer uma prévia.", 16633, 109);
      case 3: return azureResponse({
        type: "custom_tool_call", id: "ctc_lookup", call_id: "call_lookup", name: "codemode",
        input: 'return ["create_bot", "list_bots"].join(" + ")',
      }, 16756);
      case 6: return azureText("OK", 25);
    }
    const failure = { type: "response.failed", response: {
      id: `resp_blank${requests.length}`, status: "failed", error: null, output: [{ type: "reasoning" }],
      content_filters: [{ source_type: "prompt", blocked: false, content_filter_results: Object.fromEntries(
        ["hate", "sexual", "violence", "self_harm"].map(name => [name, { filtered: false, severity: "safe" }]),
      ) }],
    } };
    return new Response(`event: response.failed\ndata: ${JSON.stringify(failure)}\n\n`, { headers: { "content-type": "text/event-stream" } });
  });
  assert.equal((await agent.startRun({ prompt: "Original request", wait: true })).status, "completed");
  for (const prompt of ["Isso", "Então cria um bot de vendas automaticas", "Cria o bot de vendas"]) {
    const failed = await agent.startRun({ prompt, wait: true });
    assert.equal(failed.error?.code, "model_error");
    assert.equal(failed.error.providerError, undefined);
    assert.match(failed.error.message, /^Unknown error .*status failed, 1 output items.*source=prompt, blocked=false/);
  }
  await state.drain();
  const reopened = new AgentDO(state.ctx, env);
  assert.equal((await reopened.startRun({ prompt: "New question", wait: true })).status, "completed");
  assert.equal(requests.length, 6);
  const bodies = requests.map(r => JSON.stringify(r.input));
  assert.match(bodies[1]!, /Isso/);
  assert.match(bodies[2]!, /Então cria/);
  assert.match(bodies[3]!, /Então cria.*call_lookup.*create_bot \+ list_bots/);
  assert.doesNotMatch(bodies[2]! + bodies[3]!, /Isso/);
  assert.match(bodies[4]!, /Cria o bot/);
  assert.match(bodies[5]!, /New question/);
  assert.doesNotMatch(bodies[4]! + bodies[5]!, /Isso|Então cria|call_lookup|create_bot|list_bots/);
  assert.doesNotMatch(bodies[5]!, /Cria o bot/);
  const prefix = requests[1]!.input.slice(0, -1);
  assert.match(JSON.stringify(prefix), /Original request.*Não posso ajudar/);
  assert.ok(requests[1]!.prompt_cache_key);
  for (const request of requests.slice(2)) {
    assert.deepEqual(request.input.slice(0, prefix.length), prefix);
    assert.equal(request.prompt_cache_key, requests[1]!.prompt_cache_key);
  }
  assert.match(JSON.stringify((await reopened.getHistory()).messages), /Isso.*Então cria.*create_bot \+ list_bots.*Cria o bot/);
  await state.drain();
});

for (const legacy of [false, true]) {
  test(`Azure rejected input stays in history but leaves model context (${legacy ? "opaque failure after reopen" : "explicit block"})`, async t => {
    const { env } = await setup(t, 5);
    const state = objectState(t);
    const agent = new AgentDO(state.ctx, env);
    await agent.initAgent({ tenantId: "test", id: "agent", key: "agent", model: STARTER_CREDIT_MODEL });
    const requests: string[] = [];
    t.mock.method(globalThis, "fetch", async (input: RequestInfo | URL, init?: RequestInit) => {
      const body = await new Request(input, init).text();
      requests.push(body);
      if (!body.includes("REJECT-ME")) return azureText("safe answer", 25);
      const events = [
        { type: "response.created", response: { id: "resp_block", status: "in_progress" } },
        { type: "response.output_item.added", output_index: 0, item: { id: "m", type: "message", role: "assistant", content: [] } },
        { type: "response.content_part.added", item_id: "m", output_index: 0, content_index: 0, part: { type: "output_text", text: "", annotations: [] } },
        { type: "response.output_text.delta", item_id: "m", output_index: 0, content_index: 0, delta: "partial reply" },
        { type: "response.failed", response: {
          id: "resp_block", status: "failed", error: null, output: [{ type: "message" }],
          ...legacy ? {} : { content_filters: [{ source_type: "completion", blocked: true }], usage: { input_tokens: 27, output_tokens: 3 } },
        } },
      ];
      return new Response(events.map(ev => `event: ${ev.type}\ndata: ${JSON.stringify(ev)}\n\n`).join(""),
        { headers: { "content-type": "text/event-stream" } });
    });
    assert.equal((await agent.startRun({ prompt: "remember me", wait: true })).status, "completed");
    const failed = await agent.startRun({ prompt: "REJECT-ME", wait: true });
    assert.equal(failed.error?.code, "model_error");
    if (legacy) {
      assert.match(failed.error.message, /Unknown error .*response resp_block, status failed, 1 output items/);
      assert.equal(failed.error.providerError, undefined);
    } else {
      assert.equal(failed.error.providerError, "content_filter");
      assert.deepEqual([failed.usage.inputTokens, failed.usage.outputTokens], [27, 3]);
    }
    await state.drain();
    const next = legacy ? new AgentDO(state.ctx, env) : agent;
    const result = await next.startRun({ prompt: "benign follow-up", wait: true });
    assert.equal(requests.length, 3);
    assert.doesNotMatch(requests[2]!, /REJECT-ME|partial reply/);
    assert.match(requests[2]!, /remember me.*safe answer.*benign follow-up/);
    assert.equal(result.status, "completed");
    assert.equal((await next.getRun(failed.id)).status, "failed");
    const history = JSON.stringify((await next.getHistory()).messages);
    assert.match(history, /REJECT-ME.*partial reply/);
    await state.drain();
  });
}

test("a resumed run keeps the payer it started with; the next run uses a key added meanwhile (#1441)", async t => {
  for (const c of [
    { name: "openai", model: "openai/gpt-5.5", platformHost: "api.openai.com", provider: "openai" },
    // The tenant's key is saved under an alias the openai provider also reads.
    { name: "openai alias", model: "openai/gpt-5.5", platformHost: "api.openai.com", provider: "openai-responses" },
  ]) {
    await t.test(c.name, async t => {
      const { tenant, env } = await setup(t, 5);
      env.VAULT_SECRET = "payer-resume-vault";
      const state = objectState(t);
      const agent = new AgentDO(state.ctx, env);
      await agent.initAgent({ tenantId: "test", id: "agent", key: "agent", model: c.model, builtins: ["human"] });
      const hosts: string[] = [];
      let calls = 0;
      t.mock.method(globalThis, "fetch", async (input: RequestInfo | URL, init?: RequestInit) => {
        const req = new Request(input, init);
        hosts.push(new URL(req.url).hostname);
        const item = ++calls === 1
          ? { type: "function_call", id: "fc_1", call_id: "ask1", name: "ask_human", arguments: '{"question":"Continue?"}' }
          : { type: "message", id: "m", role: "assistant", status: "completed", content: [{ type: "output_text", text: "done" }] };
        return azureResponse(item);
      });
      const parked = await agent.startRun({ prompt: "Ask me", wait: true });
      assert.equal(parked.status, "input_required", JSON.stringify(parked.error));
      assert.notEqual(parked.usage.byok, true);
      // While it waits, the tenant adds its own key.
      await tenant.setProviderSecret(c.provider, "tenant-fixture", "https://tenant.example.test", undefined, { apiStyle: "openai-responses" });
      const before = await tenant.getBillingPage({ limit: 50 });
      const resumed = await agent.respondToInput(parked.inputs[0]!.id, { answer: "yes", wait: true });
      assert.equal(resumed.status, "completed", JSON.stringify(resumed.error));
      await state.drain();
      assert.deepEqual(hosts, [c.platformHost, c.platformHost], "the resumed call went to the platform's endpoint");
      assert.notEqual(resumed.usage.byok, true);
      const after = await tenant.getBillingPage({ limit: 50 });
      assert.ok(after.monthSpendUsd > before.monthSpendUsd, "and was debited to platform credit");

      calls = 1;
      const next = await agent.startRun({ prompt: "Again", wait: true });
      assert.equal(next.status, "completed", JSON.stringify(next.error));
      assert.equal(hosts.at(-1), "tenant.example.test", "the next run uses the tenant's key");
      assert.equal(next.usage.byok, true);
      await state.drain();
    });
  }
});

test("a spend check after recovery reads a settled generation and an outbox replay cannot charge again", async t => {
  const { env, tenant } = await setup(t, 5);
  const { refreshGenerationSpend, generationSpendUsd } = await import("../worker/src/pi/models.ts");
  const debt = { refId: "cost:replayed", model: "openrouter/openrouter/auto", generationId: "gen-replayed" };
  const snapshot = { estimates: { [debt.refId]: 0.06 }, confirmedUsd: 0 };
  env.OPENROUTER_API_KEY = "fixture";
  let lookups = 0;
  t.mock.method(globalThis, "fetch", async () => {
    lookups++;
    return Response.json({ data: { total_cost: 0.037 } });
  });
  const before = (await tenant.getBillingPage({ limit: 50 })).monthSpendUsd;
  for (let i = 0; i < 2; i++) {
    await tenant.owePendingCost(debt);
    const recovered = structuredClone(snapshot);
    await refreshGenerationSpend(env, "test", recovered);
    await refreshGenerationSpend(env, "test", recovered);
    assert.equal(generationSpendUsd(recovered), 0.037);
    assert.deepEqual(await tenant.listPendingCosts(), []);
  }
  assert.equal(lookups, 1);
  const after = (await tenant.getBillingPage({ limit: 50 })).monthSpendUsd;
  assert.equal(Number((after - before).toFixed(8)), 0.037);
});

test("a platform-funded run on a model with an unresolved cost fails before any provider call (#1441)", async t => {
  const { tenant, env } = await setup(t, 5);
  seedOpenRouterPrices({});
  t.after(resetOpenRouterPriceCache);
  env.OPENROUTER_API_KEY = "sk-or-platform";
  env.VAULT_SECRET = "unresolved-cost-vault";
  const router = "openrouter/openrouter/auto";
  // An earlier call with no generation id: unresolved at once.
  await tenant.owePendingCost({ refId: "cost:earlier", model: router, generationId: null });
  let calls = 0;
  t.mock.method(globalThis, "fetch", async () => {
    calls++;
    // Not retryable: the tenant-key run fails at once, after reaching the provider.
    return Response.json({ error: { message: "bad request", type: "invalid_request_error" } }, { status: 400 });
  });
  const state = objectState(t);
  const agent = new AgentDO(state.ctx, env);
  await agent.initAgent({ tenantId: "test", id: "agent", key: "agent", model: router });
  const immediate = await agent.startRun({ prompt: "Hello", wait: true });
  assert.equal(immediate.error?.code, "model_cost_unresolved", JSON.stringify(immediate));
  // Queued behind another run: refused when it starts.
  const first = await agent.startRun({ prompt: "one", wait: false });
  const queued = await agent.startRun({ prompt: "two", wait: true });
  assert.equal(queued.error?.code, "model_cost_unresolved", JSON.stringify(queued));
  assert.equal((await agent.getRun(first.id)).error?.code, "model_cost_unresolved");
  assert.equal(calls, 0, "no provider call");
  // With the tenant's own key the run is not paid by camelRun: it goes ahead.
  await tenant.setProviderSecret("openrouter", "tenant-or-key");
  const byok = await agent.startRun({ prompt: "Hello", wait: true });
  assert.notEqual(byok.error?.code, "model_cost_unresolved", JSON.stringify(byok));
  assert.ok(calls > 0, "the tenant-key run reached the provider");
  await state.drain();
});

test("usage the provider reports on a filtered response is billed: stateless runs and both decision forms (#1441)", async t => {
  const { tenant, env } = await setup(t, 5);
  t.mock.method(globalThis, "fetch", async () => azureFiltered(100, 5));
  const settled: Array<{ refId: string; inputTokens: number; outputTokens: number; costUsd: number; byok?: boolean }> = [];
  const settleUsage = tenant.settleUsage.bind(tenant);
  t.mock.method(tenant, "settleUsage", async (input: Parameters<typeof settleUsage>[0]) => {
    settled.push(input);
    return settleUsage(input);
  });
  const model = STARTER_CREDIT_MODEL;
  await assert.rejects(() => executeStatelessRun(env, "test", { model, input: "hello" }));
  await assert.rejects(() => runDecisionClassifier(env, "test", { model, input: "hello", choices: ["yes", "no"] }));
  await assert.rejects(() => runDecisionClassifier(env, "test", { model, state: "hello", questions: { spam: { type: "noul", instructions: "Spam?" } } } as never));
  assert.deepEqual(settled.map((s) => s.refId.split(":")[0]), ["srun", "dec", "dec"]);
  for (const s of settled) {
    assert.equal(s.inputTokens, 100, JSON.stringify(s));
    assert.equal(s.outputTokens, 5, JSON.stringify(s));
    assert.ok(s.costUsd > 0, "platform credit pays the platform's call");
  }

  // On the tenant's key the provider is paid by the tenant: no platform model charge.
  env.VAULT_SECRET = "filtered-usage-vault";
  await tenant.setProviderSecret("openai", "tenant-fixture", "https://tenant.example.test", undefined, { apiStyle: "openai-responses" });
  settled.length = 0;
  await assert.rejects(() => executeStatelessRun(env, "test", { model: "openai/gpt-5.5", input: "hello" }));
  assert.equal(settled.length, 1);
  assert.equal(settled[0]!.costUsd, 0);
  assert.equal(settled[0]!.byok, true);
  assert.equal(settled[0]!.inputTokens, 100);
});

test("a decision batch counts each metered response, one with invalid output included (#1441)", async t => {
  const { tenant, env } = await setup(t, 50);
  let n = 0;
  t.mock.method(globalThis, "fetch", async () => {
    const text = ++n === 37 ? "not json" : JSON.stringify({ answers: { spam: { noul: 0.25 } } });
    return azureText(text, 50);
  });
  const settleUsage = tenant.settleUsage.bind(tenant);
  const settled: Array<Parameters<typeof settleUsage>[0]> = [];
  t.mock.method(tenant, "settleUsage", async (input: Parameters<typeof settleUsage>[0]) => {
    settled.push(input);
    return settleUsage(input);
  });
  const out = await runDecisionClassifier(env, "test", {
    model: STARTER_CREDIT_MODEL,
    items: Array.from({ length: 100 }, (_, i) => ({ state: `item ${i}`, questions: { spam: { type: "noul", instructions: "Spam?" } } })),
  } as never) as unknown as { results: Array<{ error?: unknown }> };
  assert.equal(out.results.filter((r) => r.error).length, 1, JSON.stringify(out.results.slice(0, 2)));
  assert.equal(n, 100);
  assert.equal(settled.length, 1);
  assert.equal(settled[0]!.responseCount, 100);
  assert.equal(settled[0]!.inputTokens, 5_000);
  assert.equal(settled[0]!.outputTokens, 2_000);
  const usage = (await tenant.getUsageDays(1)).filter((row) => row.model === STARTER_CREDIT_MODEL);
  assert.equal(usage.reduce((sum, row) => sum + row.responses, 0), 100);
  assert.equal(Number(usage.reduce((sum, row) => sum + row.cost, 0).toFixed(8)), Number(settled[0]!.costUsd.toFixed(8)));
});

test("built-in platform default is azure/gpt-6-luna so default runs use starter credit without payment upfront while explicit models stay unchanged", async t => {
  const makeTenant = async (cash: number) => {
    const { ctx, drain } = objectState(t);
    const env = {
      AZURE_OPENAI_LUNA_ENDPOINT: "https://luna.example.test",
      AZURE_OPENAI_LUNA_API_KEY: "test-luna",
      ALLOW_DEV_VAULT_SECRET: "1",
      TENANT_DO: { idFromName: (name: string) => name, get: () => tenant },
    } as unknown as Env;
    const tenant = new TenantDO(ctx, env);
    await tenant.initTenant({
      tenantId: "test", name: "fixture", initialCreditsUsd: cash, initialStarterCreditUsd: 1,
      initialInfraCreditUsd: 5, monthlyCapUsd: 0, keyId: "test", keyPrefix: "test", keyHash: "fixture-hash",
    });
    await tenant.configureAbuseIdentity({ kind: "self_serve", email: "user@example.test", verified: true, provider: "github" });
    const agents = bindTestAgents(t, env);
    const key = await mintTenantApiKey("test");
    await tenant.createApiKey({ id: key.id, name: "owner", prefix: key.prefix, keyHash: key.keyHash, scopes: ["*"] });
    return { ctx, drain, env, tenant, agents, key };
  };

  // Both a $0 starter-credit tenant and a paid tenant default to azure/gpt-6-luna when DEFAULT_MODEL is unset.
  for (const cash of [0, 5]) {
    const { env, ctx, key } = await makeTenant(cash);
    const headers = { authorization: `Bearer ${key.token}` };
    const me = await (await app.fetch(new Request("https://test/v2/me", { headers }), env, ctx as unknown as ExecutionContext)).json() as Record<string, unknown>;
    assert.equal(me.defaultModel, "azure/gpt-6-luna");
    assert.equal(me.platformDefaultModel, "azure/gpt-6-luna");
    const settings = await (await app.fetch(new Request("https://test/v2/settings", { headers }), env, ctx as unknown as ExecutionContext)).json() as Record<string, unknown>;
    assert.equal(settings.defaultModel, null);
    assert.equal(settings.platformDefaultModel, "azure/gpt-6-luna");
    assert.equal(settings.effectiveDefaultModel, "azure/gpt-6-luna");
  }

  const { env, ctx, drain, agents, key } = await makeTenant(0);
  const headers = { authorization: `Bearer ${key.token}`, "content-type": "application/json" };
  const lunaModelsSeen: string[] = [];
  t.mock.method(globalThis, "fetch", async (input: RequestInfo | URL, init?: RequestInit) => {
    const req = new Request(input, init);
    assert.equal(new URL(req.url).hostname, "luna.example.test");
    assert.equal(new URL(req.url).pathname, "/openai/v1/responses");
    const body = JSON.parse(await req.text()) as { model: string };
    lunaModelsSeen.push(body.model);
    return azureText("hi from luna", 100, 20);
  });

  // Agent created without model follows camelrun/default -> azure/gpt-6-luna and runs on starter credit with $0 cash.
  const upsertDefault = await app.fetch(new Request("https://test/v2/agents/starter-default", {
    method: "PUT", headers, body: JSON.stringify({ instructions: "Help fast." }),
  }), env, ctx as unknown as ExecutionContext);
  assert.equal(upsertDefault.status, 201);
  const createdDefault = await upsertDefault.json() as { model: string };
  assert.equal(createdDefault.model, "camelrun/default");

  const runDefault = await app.fetch(new Request("https://test/v2/agents/starter-default/runs", {
    method: "POST", headers, body: JSON.stringify({ prompt: "hello", wait: true }),
  }), env, ctx as unknown as ExecutionContext);
  assert.equal(runDefault.status, 200);
  const runResult = await runDefault.json() as { status: string; text: string };
  assert.equal(runResult.status, "completed");
  assert.equal(runResult.text, "hi from luna");
  for (const s of agents.states.values()) await s.drain();

  const statelessDefault = await app.fetch(new Request("https://test/v2/runs", {
    method: "POST", headers, body: JSON.stringify({ input: "hello" }),
  }), env, ctx as unknown as ExecutionContext);
  assert.equal(statelessDefault.status, 200);
  assert.deepEqual(lunaModelsSeen, ["gpt-6-luna", "gpt-6-luna"]);
  await drain();

  const meAfter = await (await app.fetch(new Request("https://test/v2/me", {
    headers: { authorization: `Bearer ${key.token}` },
  }), env, ctx as unknown as ExecutionContext)).json() as { starterCreditUsd: number; balanceUsd: number };
  assert.equal(meAfter.balanceUsd, 0);
  assert.ok(meAfter.starterCreditUsd < 1);

  // Explicit model requests for Terra still reject without cash and still preserve explicit configs.
  const statelessTerra = await app.fetch(new Request("https://test/v2/runs", {
    method: "POST", headers, body: JSON.stringify({ model: "azure/gpt-6.1-terra", input: "hello" }),
  }), env, ctx as unknown as ExecutionContext);
  assert.equal(statelessTerra.status, 402);
  const errBody = await statelessTerra.json() as { error: { code: string; message: string } };
  assert.equal(errBody.error.code, "insufficient_credits");
  assert.match(errBody.error.message, /azure\/gpt-6-luna/);

  const upsertExplicit = await app.fetch(new Request("https://test/v2/agents/explicit-terra", {
    method: "PUT", headers, body: JSON.stringify({ model: "azure/gpt-6.1-terra", instructions: "Keep Terra." }),
  }), env, ctx as unknown as ExecutionContext);
  assert.equal(upsertExplicit.status, 201);
  assert.equal((await upsertExplicit.json() as { model: string }).model, "azure/gpt-6.1-terra");
});

test("starter-credit accounts resolve omitted models and camelrun/default to azure/gpt-6-luna across native, MCP and compat while funded accounts keep DEFAULT_MODEL", async t => {
  const makeAccount = async (cash: number) => {
    const { ctx, drain } = objectState(t);
    const env = {
      DEFAULT_MODEL: "azure/gpt-6.1-terra",
      AZURE_OPENAI_LUNA_ENDPOINT: "https://luna.example.test",
      AZURE_OPENAI_LUNA_API_KEY: "test-luna",
      AZURE_OPENAI_SOL_ENDPOINT: "https://terra.example.test",
      AZURE_OPENAI_SOL_API_KEY: "test-terra",
      ANTHROPIC_API_KEY: "test-anthropic",
      OPENAI_API_KEY: "test-openai",
      ALLOW_DEV_VAULT_SECRET: "1",
      TENANT_DO: { idFromName: (name: string) => name, get: () => tenant },
    } as unknown as Env;
    const tenant = new TenantDO(ctx, env);
    await tenant.initTenant({
      tenantId: "test", name: "fixture", initialCreditsUsd: cash, initialStarterCreditUsd: 1,
      initialInfraCreditUsd: 5, monthlyCapUsd: 0, keyId: "test", keyPrefix: "test", keyHash: "fixture-hash",
    });
    await tenant.configureAbuseIdentity({ kind: "self_serve", email: "user@example.test", verified: true, provider: "github" });
    const agents = bindTestAgents(t, env);
    const key = await mintTenantApiKey("test");
    await tenant.createApiKey({ id: key.id, name: "owner", prefix: key.prefix, keyHash: key.keyHash, scopes: ["*"] });
    const flush = async () => {
      for (let i = 0; i < 4; i++) {
        await drain();
        for (const s of agents.states.values()) await s.drain();
      }
    };
    return { ctx, flush, env, key };
  };

  const modelsSeen: string[] = [];
  t.mock.method(globalThis, "fetch", async (input: RequestInfo | URL, init?: RequestInit) => {
    const req = new Request(input, init);
    const host = new URL(req.url).hostname;
    assert.ok(host === "luna.example.test" || host === "terra.example.test", `unexpected host: ${host}`);
    const body = JSON.parse(await req.text()) as { model: string };
    modelsSeen.push(body.model);
    return azureText(`ok from ${body.model}`, 100, 20);
  });

  // 1. Starter-only account ($0 cash, $1 starter credit) with DEFAULT_MODEL="azure/gpt-6.1-terra"
  {
    const starter = await makeAccount(0);
    const headers = { authorization: `Bearer ${starter.key.token}`, "content-type": "application/json" };
    const call = (path: string, method: string, body?: unknown, extraHeaders?: Record<string, string>) =>
      app.fetch(new Request(`https://test${path}`, {
        method,
        headers: { ...headers, ...extraHeaders },
        ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
      }), starter.env, starter.ctx as unknown as ExecutionContext);

    // PUT /v2/agents/:key (omitted, "", and "camelrun/default") + POST /v2/agents/:key/runs
    for (const [slug, body] of [
      ["omitted", { instructions: "Help." }],
      ["empty", { model: "", instructions: "Help." }],
      ["alias", { model: "camelrun/default", instructions: "Help." }],
    ] as const) {
      const put = await call(`/v2/agents/${slug}`, "PUT", body);
      assert.equal(put.status, 201, await put.clone().text());
      const created = await put.json() as { model: string; effectiveModel: string };
      assert.equal(created.model, "camelrun/default");
      assert.equal(created.effectiveModel, STARTER_CREDIT_MODEL);
      const run = await call(`/v2/agents/${slug}/runs`, "POST", { prompt: "hi", wait: true });
      assert.equal(run.status, 200, await run.clone().text());
      assert.equal((await run.json() as { status: string }).status, "completed");
    }

    // POST /v2/runs (omitted, "", and "camelrun/default")
    for (const body of [{ input: "hi" }, { model: "", input: "hi" }, { model: "camelrun/default", input: "hi" }]) {
      const res = await call("/v2/runs", "POST", body);
      assert.equal(res.status, 200, await res.clone().text());
    }

    // Hosted MCP start_agent (omitted model)
    const mcpRes = await call("/v2/mcp", "POST", {
      jsonrpc: "2.0",
      id: 1,
      method: "tools/call",
      params: { name: "start_agent", arguments: { key: "mcp-starter", message: "hello" } },
    }, { accept: MCP_ACCEPT });
    assert.equal(mcpRes.status, 200, await mcpRes.clone().text());
    const mcpParsed = await readMcpResponse(mcpRes);
    assert.equal(mcpParsed.resultMsg?.result?.isError, undefined, JSON.stringify(mcpParsed));

    // Anthropic compat: environment + agent(model: "camelrun/default") + session + event
    const cmaHeaders = {
      "x-api-key": starter.key.token,
      "anthropic-beta": "managed-agents-2026-04-01",
      "content-type": "application/json",
    };
    const envRes = await app.fetch(new Request("https://test/anthropic/v1/environments", {
      method: "POST", headers: cmaHeaders, body: JSON.stringify({ name: "cma-env", config: { type: "cloud" } }),
    }), starter.env, starter.ctx as unknown as ExecutionContext);
    assert.equal(envRes.status, 200, await envRes.clone().text());
    const envDoc = await envRes.json() as { id: string };

    const cmaAgentRes = await app.fetch(new Request("https://test/anthropic/v1/agents", {
      method: "POST", headers: cmaHeaders, body: JSON.stringify({ name: "cma-default", model: "camelrun/default", system: "Help." }),
    }), starter.env, starter.ctx as unknown as ExecutionContext);
    assert.equal(cmaAgentRes.status, 200, await cmaAgentRes.clone().text());
    const cmaAgent = await cmaAgentRes.json() as { id: string };

    const cmaSessionRes = await app.fetch(new Request("https://test/anthropic/v1/sessions", {
      method: "POST", headers: cmaHeaders, body: JSON.stringify({ agent: cmaAgent.id, environment_id: envDoc.id }),
    }), starter.env, starter.ctx as unknown as ExecutionContext);
    assert.equal(cmaSessionRes.status, 200, await cmaSessionRes.clone().text());
    const cmaSession = await cmaSessionRes.json() as { id: string };

    const cmaSendRes = await app.fetch(new Request(`https://test/anthropic/v1/sessions/${cmaSession.id}/events`, {
      method: "POST", headers: cmaHeaders, body: JSON.stringify({ events: [{ type: "user.message", content: [{ type: "text", text: "hi" }] }] }),
    }), starter.env, starter.ctx as unknown as ExecutionContext);
    assert.equal(cmaSendRes.status, 200, await cmaSendRes.clone().text());

    // OpenAI compat: session with inline agent(model: "camelrun/default")
    const oaiRes = await call("/openai/v1/agents/sessions", "POST", {
      agent: { model: "camelrun/default", instructions: "Help." },
      environment: { type: "none" },
      input: "hi",
    });
    assert.equal(oaiRes.status, 200, await oaiRes.clone().text());

    // OpenAI readInputImages resolves camelrun/default through tenant default (not unknown DEFAULT_MODEL)
    starter.env.DEFAULT_MODEL = "custom/unknown-no-catalog";
    const oaiImgRes = await call("/openai/v1/agents/sessions", "POST", {
      agent: { model: "camelrun/default", instructions: "Help." },
      environment: { type: "none" },
      input: [{ type: "message", role: "user", content: [{ type: "input_image", image_url: "data:image/png;base64,AAAA" }] }],
    });
    assert.equal(oaiImgRes.status, 400);
    const oaiImgErr = await oaiImgRes.json() as { error: { message: string } };
    assert.doesNotMatch(oaiImgErr.error.message, /not in camelRun's catalog/);
    assert.match(oaiImgErr.error.message, /truncated|PNG|valid image/i);
    starter.env.DEFAULT_MODEL = "azure/gpt-6.1-terra";

    await starter.flush();
    // 3 keyed runs + 3 stateless runs + 1 MCP start_agent + 1 CMA turn + 1 OpenAI turn = 9 calls, ALL gpt-6-luna.
    assert.equal(modelsSeen.length, 9, modelsSeen.join(", "));
    assert.ok(modelsSeen.every((m) => m === "gpt-6-luna"), modelsSeen.join(", "));
  }

  // 2. Funded account ($5 cash) under the same DEFAULT_MODEL="azure/gpt-6.1-terra" keeps DEFAULT_MODEL unchanged.
  {
    modelsSeen.length = 0;
    const funded = await makeAccount(5);
    const headers = { authorization: `Bearer ${funded.key.token}`, "content-type": "application/json" };
    const call = (path: string, method = "GET", body?: unknown) =>
      app.fetch(new Request(`https://test${path}`, {
        method,
        headers,
        ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
      }), funded.env, funded.ctx as unknown as ExecutionContext);

    const me = await (await call("/v2/me")).json() as { defaultModel: string };
    assert.equal(me.defaultModel, "azure/gpt-6.1-terra");

    const put = await call("/v2/agents/funded-default", "PUT", { instructions: "Help." });
    assert.equal(put.status, 201);
    assert.equal((await put.json() as { effectiveModel: string }).effectiveModel, "azure/gpt-6.1-terra");

    const stateless = await call("/v2/runs", "POST", { input: "hi" });
    assert.equal(stateless.status, 200, await stateless.clone().text());
    await funded.flush();
    assert.deepEqual(modelsSeen, ["gpt-6.1-terra"]);
  }
});

test("starter-credit 402 insufficient_credits message names remaining credit and azure/gpt-6-luna across native, compat and MCP", async t => {
  const { ctx } = objectState(t);
  const env = {
    DEFAULT_MODEL: "azure/gpt-6.1-terra",
    AZURE_OPENAI_LUNA_ENDPOINT: "https://luna.example.test",
    AZURE_OPENAI_LUNA_API_KEY: "test-luna",
    ANTHROPIC_API_KEY: "test-anthropic",
    OPENAI_API_KEY: "test-openai",
    ALLOW_DEV_VAULT_SECRET: "1",
    TENANT_DO: { idFromName: (name: string) => name, get: () => tenant },
  } as unknown as Env;
  const tenant = new TenantDO(ctx, env);
  await tenant.initTenant({
    tenantId: "test", name: "fixture", initialCreditsUsd: 0, initialStarterCreditUsd: 0.97,
    initialInfraCreditUsd: 5, monthlyCapUsd: 0, keyId: "test", keyPrefix: "test", keyHash: "fixture-hash",
  });
  await tenant.configureAbuseIdentity({ kind: "self_serve", email: "user@example.test", verified: true, provider: "github" });
  bindTestAgents(t, env);
  const key = await mintTenantApiKey("test");
  await tenant.createApiKey({ id: key.id, name: "owner", prefix: key.prefix, keyHash: key.keyHash, scopes: ["*"] });
  const headers = { authorization: `Bearer ${key.token}`, "content-type": "application/json" };
  const call = (path: string, body: unknown, extraHeaders?: Record<string, string>) =>
    app.fetch(new Request(`https://test${path}`, {
      method: "POST",
      headers: { ...headers, ...extraHeaders },
      body: JSON.stringify(body),
    }), env, ctx as unknown as ExecutionContext);

  // Native POST /v2/runs
  const stateless = await call("/v2/runs", { model: "anthropic/claude-sonnet-5-5", input: "hi" });
  assert.equal(stateless.status, 402);
  const statelessErr = (await stateless.json() as { error: { code: string; message: string; starterCreditModel?: string } }).error;
  assert.equal(statelessErr.code, "insufficient_credits");
  assert.equal(statelessErr.starterCreditModel, "azure/gpt-6-luna");
  assert.ok(statelessErr.message.includes('Your $0.97 free starter credit only covers model "azure/gpt-6-luna" (requested "anthropic/claude-sonnet-5-5")'), statelessErr.message);
  assert.ok(statelessErr.message.includes('Pass model: "azure/gpt-6-luna" to run for free now.'), statelessErr.message);
  assert.ok(statelessErr.message.includes("https://run.camelai.com/console/settings/billing"), statelessErr.message);

  // Native PUT /v2/agents/:key + POST /v2/agents/:key/runs
  const putPaid = await app.fetch(new Request("https://test/v2/agents/terra-agent", {
    method: "PUT", headers, body: JSON.stringify({ model: "azure/gpt-6.1-terra", instructions: "Help." }),
  }), env, ctx as unknown as ExecutionContext);
  assert.equal(putPaid.status, 201);
  const agentRun = await call("/v2/agents/terra-agent/runs", { prompt: "hi", wait: true });
  assert.equal(agentRun.status, 402);
  const agentErr = (await agentRun.json() as { error: { code: string; message: string; starterCreditModel?: string } }).error;
  assert.equal(agentErr.code, "insufficient_credits");
  assert.equal(agentErr.starterCreditModel, "azure/gpt-6-luna");
  assert.ok(agentErr.message.includes('Your $0.97 free starter credit only covers model "azure/gpt-6-luna" (requested "azure/gpt-6.1-terra")'), agentErr.message);

  // Anthropic compat: POST /v1/agents succeeds (allows BYOK setup); POST /v1/sessions returns actionable 402
  const cmaHeaders = {
    "x-api-key": key.token,
    "anthropic-beta": "managed-agents-2026-04-01",
    "content-type": "application/json",
  };
  const envRes = await app.fetch(new Request("https://test/anthropic/v1/environments", {
    method: "POST", headers: cmaHeaders, body: JSON.stringify({ name: "cma-env", config: { type: "cloud" } }),
  }), env, ctx as unknown as ExecutionContext);
  assert.equal(envRes.status, 200);
  const envDoc = await envRes.json() as { id: string };

  const cmaAgentRes = await app.fetch(new Request("https://test/anthropic/v1/agents", {
    method: "POST", headers: cmaHeaders, body: JSON.stringify({ name: "claude", model: "claude-sonnet-5-5" }),
  }), env, ctx as unknown as ExecutionContext);
  assert.equal(cmaAgentRes.status, 200);
  const cmaAgent = await cmaAgentRes.json() as { id: string };

  const cmaSession = await app.fetch(new Request("https://test/anthropic/v1/sessions", {
    method: "POST", headers: cmaHeaders, body: JSON.stringify({ agent: cmaAgent.id, environment_id: envDoc.id }),
  }), env, ctx as unknown as ExecutionContext);
  assert.equal(cmaSession.status, 402);
  const cmaErrBody = await cmaSession.json() as { type: string; error: { type: string; message: string; starter_credit_model?: string } };
  assert.equal(cmaErrBody.type, "error");
  assert.equal(cmaErrBody.error.type, "billing_error");
  assert.equal(cmaErrBody.error.starter_credit_model, "azure/gpt-6-luna");
  assert.ok(cmaErrBody.error.message.startsWith("insufficient_credits: Your $0.97 free starter credit only covers model \"azure/gpt-6-luna\" (requested \"anthropic/claude-sonnet-5-5\")"), cmaErrBody.error.message);
  assert.ok(cmaErrBody.error.message.includes('Pass model: "azure/gpt-6-luna" to run for free now.'), cmaErrBody.error.message);
  assert.ok(cmaErrBody.error.message.includes("https://run.camelai.com/console/settings/billing"), cmaErrBody.error.message);

  // OpenAI compat: POST /v1/agents/sessions returns actionable 402
  const oaiSession = await call("/openai/v1/agents/sessions", {
    agent: { model: "gpt-5.5", instructions: "Help." },
    environment: { type: "none" },
  });
  assert.equal(oaiSession.status, 402);
  const oaiErrBody = await oaiSession.json() as { error: { code: string; message: string; starter_credit_model?: string } };
  assert.equal(oaiErrBody.error.code, "insufficient_credits");
  assert.equal(oaiErrBody.error.starter_credit_model, "azure/gpt-6-luna");
  assert.ok(oaiErrBody.error.message.includes('Your $0.97 free starter credit only covers model "azure/gpt-6-luna" (requested "openai/gpt-5.5")'), oaiErrBody.error.message);
  assert.ok(oaiErrBody.error.message.includes("https://run.camelai.com/console/settings/billing"), oaiErrBody.error.message);

  // Hosted MCP start_agent with paid model
  const mcpRes = await call("/v2/mcp", {
    jsonrpc: "2.0",
    id: 2,
    method: "tools/call",
    params: { name: "start_agent", arguments: { key: "mcp-paid", model: "azure/gpt-6.1-terra", message: "hi" } },
  }, { accept: MCP_ACCEPT });
  assert.equal(mcpRes.status, 200);
  const mcpParsed = await readMcpResponse(mcpRes);
  const mcpErrText = String(mcpParsed.resultMsg?.result?.content?.[0]?.text ?? "");
  assert.equal(mcpParsed.resultMsg?.result?.isError, true, JSON.stringify(mcpParsed));
  assert.match(mcpErrText, /^402 \(insufficient_credits\): Your \$0\.97 free starter credit/);
  assert.ok(mcpErrText.includes('requested "azure/gpt-6.1-terra"'), mcpErrText);
  assert.ok(mcpErrText.includes("Nothing was started"), mcpErrText);
});

test("Hosted MCP delegate_task defaults to azure/gpt-6-luna on starter-credit accounts and keeps azure/gpt-6.2-sol on funded accounts", async t => {
  const makeAccount = async (cash: number) => {
    const { ctx, drain } = objectState(t);
    const env = {
      DEFAULT_MODEL: "azure/gpt-6.1-terra",
      AZURE_OPENAI_LUNA_ENDPOINT: "https://luna.example.test",
      AZURE_OPENAI_LUNA_API_KEY: "test-luna",
      AZURE_OPENAI_SOL_ENDPOINT: "https://terra.example.test",
      AZURE_OPENAI_SOL_API_KEY: "test-terra",
      CAMELFS_PREWARM: "off",
      ALLOW_DEV_VAULT_SECRET: "1",
      TENANT_DO: { idFromName: (name: string) => name, get: () => tenant },
    } as unknown as Env;
    const tenant = new TenantDO(ctx, env);
    await tenant.initTenant({
      tenantId: "test", name: "fixture", initialCreditsUsd: cash, initialStarterCreditUsd: 1,
      initialInfraCreditUsd: 5, monthlyCapUsd: 0, keyId: "test", keyPrefix: "test", keyHash: "fixture-hash",
    });
    await tenant.configureAbuseIdentity({ kind: "self_serve", email: "user@example.test", verified: true, provider: "github" });
    const agents = bindTestAgents(t, env);
    const key = await mintTenantApiKey("test");
    await tenant.createApiKey({ id: key.id, name: "owner", prefix: key.prefix, keyHash: key.keyHash, scopes: ["*"] });
    const flush = async () => {
      for (let i = 0; i < 4; i++) {
        await drain();
        for (const s of agents.states.values()) await s.drain();
      }
    };
    return { ctx, flush, env, key };
  };

  const modelsSeen: Array<{ host: string; model: string }> = [];
  t.mock.method(globalThis, "fetch", async (input: RequestInfo | URL, init?: RequestInit) => {
    const req = new Request(input, init);
    const url = new URL(req.url);
    if (url.hostname === "github.com" && url.pathname === "/acme/public.git/info/refs") {
      return new Response("", { status: 200 });
    }
    assert.ok(url.hostname === "luna.example.test" || url.hostname === "terra.example.test", `unexpected fetch: ${req.url}`);
    const body = JSON.parse(await req.text()) as { model: string };
    modelsSeen.push({ host: url.hostname, model: body.model });
    return azureText(JSON.stringify({
      branch: "camelrun/fix-1234",
      head: "a".repeat(40),
      base: "b".repeat(40),
      summary: "Fixed.",
      testsPassed: true,
    }), 100, 20);
  });

  const callDelegate = async (acc: Awaited<ReturnType<typeof makeAccount>>, task: string) => {
    const res = await app.fetch(new Request("https://test/v2/mcp", {
      method: "POST",
      headers: { authorization: `Bearer ${acc.key.token}`, "content-type": "application/json", accept: MCP_ACCEPT },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 1,
        method: "tools/call",
        params: { name: "delegate_task", arguments: { repo: "acme/public", task, mode: "patch" } },
      }),
    }), acc.env, acc.ctx as unknown as ExecutionContext);
    assert.equal(res.status, 200, await res.clone().text());
    const parsed = await readMcpResponse(res);
    assert.equal(parsed.resultMsg?.result?.isError, undefined, JSON.stringify(parsed));
    const view = JSON.parse(String(parsed.resultMsg?.result?.content?.[0]?.text ?? "{}")) as Record<string, unknown>;
    const agentRes = await app.fetch(new Request("https://test/v2/agents/patch-acme--public", {
      headers: { authorization: `Bearer ${acc.key.token}` },
    }), acc.env, acc.ctx as unknown as ExecutionContext);
    assert.equal(agentRes.status, 200);
    const agent = await agentRes.json() as { model: string };
    await acc.flush();
    return { view, agentModel: agent.model };
  };

  // 1. Starter-credit-only account omits model -> resolves to azure/gpt-6-luna
  {
    modelsSeen.length = 0;
    const starter = await makeAccount(0);
    const out = await callDelegate(starter, "Fix issue #1");
    assert.equal(out.view.model, "azure/gpt-6-luna");
    assert.equal(out.agentModel, "azure/gpt-6-luna");
    assert.deepEqual(modelsSeen, [{ host: "luna.example.test", model: "gpt-6-luna" }]);
  }

  // 2. Funded account omits model -> keeps preset model azure/gpt-6.2-sol
  {
    modelsSeen.length = 0;
    const funded = await makeAccount(5);
    const out = await callDelegate(funded, "Fix issue #2");
    assert.equal(out.view.model, "azure/gpt-6.2-sol");
    assert.equal(out.agentModel, "azure/gpt-6.2-sol");
    assert.deepEqual(modelsSeen, [{ host: "terra.example.test", model: "gpt-6.2-sol" }]);
  }
});

test("admitPaidTool uses starterCreditRefusal when starter credit is left and avoids repeating luna", async t => {
  const engineOf = (obj: InstanceType<typeof AgentDO>) =>
    (obj as unknown as { ensurePiEngine(): import("../worker/src/pi/agent-engine.ts").PiAgentEngine }).ensurePiEngine();

  // Case 1: Active azure/gpt-6-luna run has exhausted $0.50 remaining starter credit.
  {
    const { env, settle } = await setup(t, 0);
    await settle("use-half-starter", 0.5);
    const state = objectState(t);
    const agent = new AgentDO(state.ctx, env);
    await agent.initAgent({ tenantId: "test", id: "agent", key: "agent", model: STARTER_CREDIT_MODEL, builtins: ["web_search"] });
    const usage = { inputTokens: 0, outputTokens: 0, costUsd: 0.5, vmMs: 0, agentMs: 0 };
    state.db.prepare("INSERT INTO runs (id, status, prompt, usage_json, started_at, billing_model) VALUES (?, 'input_required', '', ?, 1, ?)")
      .run("luna-exhausted", JSON.stringify(usage), STARTER_CREDIT_MODEL);
    env.AI = { websearch: async () => assert.fail("unfunded search reached provider") } as unknown as Ai;
    const woken = new AgentDO(state.ctx, env);
    await woken.getState();
    await assert.rejects(
      () => engineOf(woken).executeRegisteredTool("web_search", { query: "test" }, "search", true),
      (err: unknown) => err instanceof ApiError
        && err.status === 402
        && err.code === "insufficient_credits"
        && err.starterCreditModel === STARTER_CREDIT_MODEL
        && err.message.includes(`Your $0.50 free starter credit only covers model "${STARTER_CREDIT_MODEL}".`)
        && !err.message.includes(`requested "${STARTER_CREDIT_MODEL}"`)
        && err.message.includes("https://run.camelai.com/console/settings/billing"),
    );
  }

  // Case 2: Active non-Luna run with $0.0001 cash and $0.50 starter credit cannot cover $0.00025 web_search.
  {
    const { env, tenant, settle } = await setup(t, 0.0001);
    await settle("use-half-starter", 0.5);
    const state = objectState(t);
    const agent = new AgentDO(state.ctx, env);
    await agent.initAgent({ tenantId: "test", id: "agent", key: "agent", model: "azure/gpt-6.1-terra", builtins: ["web_search"] });
    const usage = { inputTokens: 0, outputTokens: 0, costUsd: 0, vmMs: 0, agentMs: 0 };
    state.db.prepare("INSERT INTO runs (id, status, prompt, usage_json, started_at, billing_model) VALUES (?, 'input_required', '', ?, 1, ?)")
      .run("terra-tiny-cash", JSON.stringify(usage), "azure/gpt-6.1-terra");
    env.AI = { websearch: async () => assert.fail("unfunded search reached provider") } as unknown as Ai;
    const woken = new AgentDO(state.ctx, env);
    await woken.getState();
    assert.equal((await tenant.getMe()).starterCreditUsd, 0.5);
    await assert.rejects(
      () => engineOf(woken).executeRegisteredTool("web_search", { query: "test" }, "search", true),
      (err: unknown) => err instanceof ApiError
        && err.status === 402
        && err.code === "insufficient_credits"
        && err.starterCreditModel === STARTER_CREDIT_MODEL
        && err.message.includes(`Your $0.50 free starter credit only covers model "${STARTER_CREDIT_MODEL}" (requested "azure/gpt-6.1-terra")`)
        && err.message.includes("https://run.camelai.com/console/settings/billing"),
    );
  }
});

test("assertVmComputeCredits counts starter credit for BYOK and returns starterCreditRefusal for non-BYOK when starter credit remains", async t => {
  const { env, tenant, settle } = await setup(t, 0);
  env.ALLOW_DEV_VAULT_SECRET = "1";
  await tenant.grantInfraCredit({ amountUsd: -5, refId: "drain-infra", note: null });
  await settle("use-quarter-starter", 0.25);
  await tenant.setProviderSecret("openai", "sk-byok");
  assert.equal((await tenant.getInfraCredit())?.remainingUsd, 0);
  assert.equal((await tenant.getMe()).starterCreditUsd, 0.75);

  const state = objectState(t);
  const agent = new AgentDO(state.ctx, env);
  await agent.initAgent({ tenantId: "test", id: "agent", key: "agent", model: "openai/gpt-4o", builtins: ["bash"] });
  const engine = (agent as unknown as {
    ensurePiEngine(): {
      assertVmComputeCredits(cfg: import("../worker/src/types.ts").AgentConfig): Promise<{ isByok: boolean; model: string }>;
    };
  }).ensurePiEngine();

  const byokCfg = { id: "agent", key: "agent", tenantId: "test", model: "openai/gpt-4o" } as import("../worker/src/types.ts").AgentConfig;
  const mockCfg = { id: "agent", key: "agent", tenantId: "test", model: "mock/test" } as import("../worker/src/types.ts").AgentConfig;

  // 1. BYOK with $0 cash, $0 infra, $0.75 starter credit is admitted.
  assert.deepEqual(await engine.assertVmComputeCredits(byokCfg), { isByok: true, model: "openai/gpt-4o" });

  // 2. Non-BYOK mock/test with $0 cash and $0.75 starter credit uses starterCreditRefusal.
  await assert.rejects(
    () => engine.assertVmComputeCredits(mockCfg),
    (err: unknown) => err instanceof ApiError
      && err.status === 402
      && err.code === "insufficient_credits"
      && err.starterCreditModel === STARTER_CREDIT_MODEL
      && err.message.includes(`Your $0.75 free starter credit only covers model "${STARTER_CREDIT_MODEL}" (requested "mock/test")`),
  );

  // 3. Exhaust remaining starter credit -> BYOK VM is refused with exhausted message.
  await settle("drain-starter", 0.75);
  assert.equal((await tenant.getMe()).starterCreditUsd, 0);
  await assert.rejects(
    () => engine.assertVmComputeCredits(byokCfg),
    (err: unknown) => err instanceof ApiError
      && err.status === 402
      && err.code === "insufficient_credits"
      && err.message === "Tenant balance is exhausted. Top up credits or add infra credit before running VM compute.",
  );
});
