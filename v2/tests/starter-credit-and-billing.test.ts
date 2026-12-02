import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { registerHooks } from "node:module";
import { DatabaseSync, type SQLInputValue } from "node:sqlite";
import { test, type TestContext } from "node:test";
import { ApiError, type Env } from "../worker/src/types.ts";
import { assertPlatformFunds, isStarterCreditModel, STARTER_CREDIT_MODEL } from "../worker/src/starter-credit.ts";

// Run the production TenantDO schema, transactions and admission paths on SQLite without a listener.
const hooks = registerHooks({
  resolve(specifier, context, nextResolve) {
    if (specifier === "cloudflare:workers") {
      return { shortCircuit: true, url: "data:text/javascript,export class DurableObject { constructor(ctx, env) { this.ctx = ctx; this.env = env } } export class WorkerEntrypoint {} export class RpcTarget {}" };
    }
    return nextResolve(specifier, context);
  },
});
const { default: app, AgentDO, SignupGuardDO, TenantDO, VoiceCallDO } = await import("../worker/src/index.ts");
const { handleSpeechRequest } = await import("../worker/src/media.ts");
const { hashPassword, mintTenantApiKey, sealSecret, sha256Hex } = await import("../worker/src/crypto.ts");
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

async function setup(t: TestContext, cash = 0, cap = 0, reserve = false) {
  const { db, ctx } = objectState(t);
  const env = {
    DEFAULT_MODEL: "azure/gpt-6.1-terra",
    AZURE_OPENAI_LUNA_ENDPOINT: "https://luna.example.test",
    AZURE_OPENAI_LUNA_API_KEY: "test-luna",
    OPENAI_API_KEY: "test-only",
    ...(reserve ? { BUILDER_CUTOVER_CREDIT_TENANT_ID: "test" } : {}),
    TENANT_DO: { idFromName: (name: string) => name, get: () => tenant },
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
  assert.equal((await tenant.getBillingSummary()).starterCreditUsd, 0.75);
  await Promise.all([settle("second", 1.5), settle("third", 0.25)]);
  const billing = await tenant.getBillingSummary();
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
  const billing = await tenant.getBillingSummary();
  assert.equal(billing.balanceUsd, 1.3);
  // Platform spend: $0.20 OpenRouter + $1.50 Luna ($1 starter + $0.50 cash); infra-covered BYOK stays $0 in usage_daily.
  assert.equal(billing.monthSpendUsd, 1.7);
  assert.equal(billing.starterCreditUsd, 0);
  assert.equal(billing.recent.find(row => row.refId === "luna")?.amountUsd, -0.5);
});

test("billing includes every recent model and sums only the current UTC month", async t => {
  const { db, tenant } = await setup(t);
  t.mock.method(Date, "now", () => Date.UTC(2026, 2, 1));
  const insert = db.prepare("INSERT INTO usage_daily(day,model,cost_usd) VALUES(?,?,?)");
  for (let i = 0; i < 97; i++) insert.run("2026-03-01", `model/${i}`, 0.125);
  insert.run("2026-02-28", "previous month", 3);
  insert.run("2026-01-01", "outside the 31-day window", 100);
  const billing = await tenant.getBillingSummary();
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
  // $10 of infra, with $5 in infra credit and only $2 in cash.
  const byok = { ...input, refId: "byok", model: "own/key", costUsd: 10, byok: true };
  await tenant.settleUsage(byok);
  await tenant.settleUsage(byok);
  await tenant.settleUsage({ ...input, refId: "free", model: "image:free", costUsd: 0, skipLedger: true });
  const { agents, otherAgents, unattributed, attributedSince } = await tenant.getUsageByAgent(1, 1);
  assert.equal(attributedSince, today);
  assert.equal(otherAgents, null);
  assert.deepEqual(unattributed, { cost: 0.45, responses: 3, input: 0, output: 0, vmMs: 0, agentMs: 0 });
  assert.equal(agents.length, 1);
  assert.equal(agents[0].cost, 2.75);
  assert.deepEqual(agents[0].models.map(m => [m.model, m.kind, m.cost]), [
    ["own/key", "turn", 2], [STARTER_CREDIT_MODEL, "turn", 0.75], ["image:free", "image", 0],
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
  const summary = await rest.json();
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
  const billing = await callTool("get_billing", {});
  assert.equal(billing.infraCreditUsd, 5);
  assert.equal(billing.starterCreditUsd, 0.75);
  assert.equal(billing.starterCreditModel, STARTER_CREDIT_MODEL);
  assert.equal(billing.monthSpendUsd, 0.25);
  assert.equal(billing.defaultModel, STARTER_CREDIT_MODEL);
  assert.deepEqual(billing, summary);

  const state = objectState(t);
  const agent = new AgentDO(state.ctx, env);
  env.AGENT_DO = { idFromName: (id: string) => id, get: () => agent } as unknown as Env["AGENT_DO"];
  const initial = env.DEFAULT_MODEL!;
  await tenant.upsertAgentIndex({ id: "agent", key: "agent", model: initial, tokenHash: "test", sealedToken: "test", repoId: null, branch: "main", definitionSlug: null });
  await agent.initAgent({ tenantId: "test", id: "agent", key: "agent", model: initial });
  const configure = await app.fetch(new Request("https://test/v2/agents/agent/model", {
    method: "PATCH", headers, body: JSON.stringify({ model: "camelrun/default", expectedModel: initial }),
  }), env, ctx);
  assert.equal(configure.status, 200);
  assert.equal((await configure.json() as { model: string }).model, STARTER_CREDIT_MODEL);
  await callTool("configure_agent", { agent: "agent", model: initial });
  assert.equal((await callTool("configure_agent", { agent: "agent", model: "camelrun/default" })).model, STARTER_CREDIT_MODEL);
  // An older stored alias also has to pass admission and select the same model on the wire.
  await agent.initAgent({ tenantId: "test", id: "agent", key: "agent", model: "camelrun/default" });
  t.mock.method(globalThis, "fetch", (input: RequestInfo | URL, init?: RequestInit) => {
    assert.equal(new URL(new Request(input, init).url).hostname, "luna.example.test");
    return azureResponse({ type: "message", id: "m", role: "assistant", status: "completed", content: [{ type: "output_text", text: "done" }] });
  });
  const run = await agent.startRun({ prompt: "hello", wait: true });
  assert.equal(run.status, "completed", JSON.stringify(run.error));
  await state.drain();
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
    const model = "mock/default";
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
    await run();
    const changes = (db: DatabaseSync) => Number(db.prepare("SELECT total_changes() AS n").get()!.n);
    const agentBefore = changes(state.db);
    const tenantBefore = changes(db);
    const id = await run();
    t.diagnostic(`reports=${reporting} agentRows=${changes(state.db) - agentBefore} tenantRows=${changes(db) - tenantBefore}`);
    assert.equal(db.prepare("SELECT count(*) AS n FROM credit_ledger WHERE ref_id = ?").get("run:" + id)!.n, 1);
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
    assert.equal((await decide(model)).model, STARTER_CREDIT_MODEL);
  }
  assert.equal(calls, 4);
  const billing = await tenant.getBillingSummary();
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
    const billing = await tenant.getBillingSummary();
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
  env.AI = { websearch: async () => { searches++; return Response.json({ results: [] }); } } as unknown as Ai;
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
  const before = await tenant.getBillingSummary();
  await manager.reap();
  await state.drain();
  const after = await tenant.getBillingSummary();
  // Opened before rates were captured (no usd_per_hour on the row): billed at the $0.09 they opened under.
  assert.equal(after.starterCreditUsd, before.starterCreditUsd - 0.09);
  assert.equal(after.balanceUsd, before.balanceUsd - 0.09);

  // A session that captured $0.12 at open is billed at it: one hour, $0.12.
  state.db.prepare(`INSERT INTO browser_sessions
    (id, provider, engine, remote_id, status, run_id, emulation_json, idle_ms, created_at, acquired_at, last_used_at, usd_per_hour)
    VALUES ('luna-new', 'cloudflare', 'chromium', 'luna-new', 'open', 'luna', '{}', 1000, ?1, ?1, ?1, 0.12)`).run(openedAt);
  await manager.reap();
  await state.drain();
  const later = await tenant.getBillingSummary();
  assert.equal(Number((after.starterCreditUsd - later.starterCreditUsd).toFixed(8)), 0.12);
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
