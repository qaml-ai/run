import assert from "node:assert/strict";
import { registerHooks } from "node:module";
import { DatabaseSync, type SQLInputValue } from "node:sqlite";
import { test, type TestContext } from "node:test";
import { ApiError, type Env } from "../worker/src/types.ts";
import { isStarterCreditModel, STARTER_CREDIT_MODEL } from "../worker/src/starter-credit.ts";

// Run the production TenantDO schema, transactions and admission paths on SQLite without a listener.
const hooks = registerHooks({
  resolve(specifier, context, nextResolve) {
    if (specifier === "cloudflare:workers") {
      return { shortCircuit: true, url: "data:text/javascript,export class DurableObject { constructor(ctx, env) { this.ctx = ctx; this.env = env } } export class WorkerEntrypoint {} export class RpcTarget {}" };
    }
    return nextResolve(specifier, context);
  },
});
const { default: app, TenantDO, VoiceCallDO } = await import("../worker/src/index.ts");
const { handleSpeechRequest } = await import("../worker/src/media.ts");
const { hashPassword, mintTenantApiKey, sealSecret, sha256Hex } = await import("../worker/src/crypto.ts");
const { executeStatelessRun } = await import("../worker/src/stateless-run.ts");
const { runDecisionClassifier } = await import("../worker/src/decisions.ts");
hooks.deregister();

async function setup(t: TestContext, cash = 0, cap = 0, reserve = false) {
  const db = new DatabaseSync(":memory:");
  t.after(() => db.close());
  const sql = {
    exec(query: string, ...params: SQLInputValue[]) {
      if (!params.length && /^(CREATE|ALTER)/i.test(query.trim())) {
        db.exec(query);
        return;
      }
      // Workers binds ?1, ?2 by index. Node SQLite accepts the same slots as named parameters.
      const stmt = db.prepare(query);
      const rows = /\?\d+/.test(query)
        ? stmt.all(Object.fromEntries(params.map((value, i) => [String(i + 1), value])))
        : stmt.all(...params);
      return { toArray: () => rows, one: () => { assert.equal(rows.length, 1); return rows[0]; } };
    },
  };
  const storage = {
    sql,
    getAlarm: async () => null,
    transactionSync<T>(callback: () => T) {
      db.exec("BEGIN");
      try {
        const value = callback();
        db.exec("COMMIT");
        return value;
      } catch (error) {
        db.exec("ROLLBACK");
        throw error;
      }
    },
  };
  const env = {
    DEFAULT_MODEL: "azure/gpt-6.1-terra",
    AZURE_OPENAI_LUNA_ENDPOINT: "https://luna.example.test",
    AZURE_OPENAI_LUNA_API_KEY: "test-luna",
    OPENAI_API_KEY: "test-only",
    ...(reserve ? { BUILDER_CUTOVER_CREDIT_TENANT_ID: "test" } : {}),
    TENANT_DO: { idFromName: (name: string) => name, get: () => tenant },
  } as unknown as Env;
  const tenant = new TenantDO({ storage } as unknown as DurableObjectState, env);
  await tenant.initTenant({
    tenantId: "test", name: "fixture", initialCreditsUsd: cash, initialStarterCreditUsd: 1,
    initialInfraCreditUsd: 5, monthlyCapUsd: cap, keyId: "test", keyPrefix: "test", keyHash: "fixture-hash",
  });
  await tenant.configureAbuseIdentity({ kind: "self_serve", email: "user@example.test", verified: true, provider: "github" });
  const settle = (refId: string, costUsd: number, model = STARTER_CREDIT_MODEL, byok = false) => tenant.settleUsage({
    refId, costUsd, model, byok, inputTokens: 100, outputTokens: 20, vmMs: 1200, agentMs: 1500,
  });
  return { db, tenant, env, settle };
}

test("Luna starter draws are atomic, idempotent and clamped for overlapping runs at zero cash", async t => {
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
  assert.equal(billing.balanceUsd, 0);
  assert.equal(billing.starterCreditUsd, 0);
  assert.equal(billing.monthSpendUsd, 1);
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

test("reserve tenants retain the worker default with starter credit and zero cash", async t => {
  const { tenant } = await setup(t, 0, 0.01, true);
  assert.equal((await tenant.getMe()).defaultModel, "azure/gpt-6.1-terra");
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
  assert.equal((await tenant.listApiKeys()).filter(key => key.name === "console-session").length, 1);
});

test("historical signup-credit backfills also leave abuse controls in force", async t => {
  const { tenant } = await setup(t);
  await tenant.addCredits({ amountUsd: 5, refId: "starter_grant:legacy", kind: "grant" });
  assert.equal((await tenant.getAbuseStatus()).anomalyEligible, true);
  await tenant.addCredits({ amountUsd: 5, refId: "stripe:purchase", kind: "topup" });
  assert.equal((await tenant.getAbuseStatus()).anomalyEligible, false);
});
