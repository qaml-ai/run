import assert from "node:assert/strict";
import { registerHooks } from "node:module";
import { DatabaseSync, type SQLInputValue, type SQLOutputValue } from "node:sqlite";
import { test, type TestContext } from "node:test";
import { mintTenantApiKey } from "../worker/src/crypto.ts";
import type { Env } from "../worker/src/types.ts";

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
const { default: app, TenantDO } = await import("../worker/src/index.ts");
hooks.deregister();

function objectState(t: TestContext) {
  const db = new DatabaseSync(":memory:");
  t.after(() => db.close());
  const statements: { sql: string; rowsWritten: number }[] = [];
  const changes = db.prepare("SELECT total_changes() AS n");
  const sql = {
    exec(query: string, ...params: SQLInputValue[]) {
      const before = Number(changes.get()!.n);
      let rows: Record<string, SQLOutputValue>[] = [];
      if (!params.length && /^(CREATE|ALTER)/i.test(query.trim())) {
        db.exec(query);
      } else {
        const stmt = db.prepare(query);
        rows = /\?\d+/.test(query)
          ? stmt.all(Object.fromEntries(params.map((value, i) => [String(i + 1), value])))
          : stmt.all(...params);
      }
      const rowsWritten = Number(changes.get()!.n) - before;
      statements.push({ sql: query, rowsWritten });
      return { rowsWritten, toArray: () => rows, one: () => { assert.equal(rows.length, 1); return rows[0]; } };
    },
  };
  const ctx = {
    storage: {
      sql,
      transactionSync<T>(fn: () => T) {
        db.exec("SAVEPOINT sync_transaction");
        try {
          return fn();
        } catch (error) {
          db.exec("ROLLBACK TO sync_transaction");
          throw error;
        } finally {
          db.exec("RELEASE sync_transaction");
        }
      },
    },
    waitUntil() {},
  } as unknown as DurableObjectState;
  return { db, ctx, statements };
}

type FixtureIdentityKind = "self_serve" | "operator_made" | null;

async function account(t: TestContext, { Tenant = TenantDO, concurrencyLimit, identityKind = "self_serve" }: {
  Tenant?: typeof TenantDO; concurrencyLimit?: number; identityKind?: FixtureIdentityKind;
} = {}) {
  const { db, ctx, statements } = objectState(t);
  const defaultModel = "mock/test";
  const env = {
    DEFAULT_MODEL: defaultModel,
    TENANT_DO: { idFromName: (name: string) => name, get: () => tenant },
  } as unknown as Env;
  const tenant = new Tenant(ctx, env);
  const key = await mintTenantApiKey("test");
  await tenant.initTenant({ tenantId: "test", name: "fixture", keyId: key.id, keyHash: key.keyHash, keyPrefix: key.prefix, concurrencyLimit });
  if (identityKind !== null) {
    await tenant.configureAbuseIdentity({ kind: identityKind, email: null, verified: false, provider: null });
  }

  const upsert = {
    credKind: "tenant" as const, tokenHash: key.keyHash, key: "first-agent", input: {}, defaultModel,
    candidateAgentId: "agent-id", candidateTokenHash: "agent-token-hash", candidateSealedToken: "sealed",
  };
  const run = { credKind: "tenant" as const, tokenHash: key.keyHash, idOrKey: upsert.key, operation: "run" as const, defaultModel };
  const createKey = async (name: string, scopes = ["*"]) => {
    const minted = await mintTenantApiKey("test");
    await tenant.createApiKey({ id: minted.id, name, prefix: minted.prefix, keyHash: minted.keyHash, scopes });
    return minted;
  };
  const request = async (method: string, path: string, body?: unknown, status = 200, token = key.token) => {
    const res = await app.fetch(new Request(`https://test/v2/${path}`, {
      method, headers: { authorization: `Bearer ${token}`, "content-type": "application/json" }, body: JSON.stringify(body),
    }), env, ctx as unknown as ExecutionContext);
    assert.equal(res.status, status);
    return await res.json() as Record<string, unknown>;
  };
  return { db, ctx, env, key, tenant, statements, upsert, run, createKey, request };
}

async function legacyAccount(t: TestContext, identityKind: FixtureIdentityKind) {
  const fixture = await account(t, { identityKind });
  const createdAt = Date.UTC(2026, 11, 1);
  fixture.db.prepare("UPDATE tenant_profile SET created_at = ?").run(createdAt);
  fixture.db.prepare("UPDATE api_keys SET created_at = ? WHERE id = ?").run(createdAt, fixture.key.id);
  return fixture;
}

test("console sign-in, admin and operations other than run starts leave the first API-key run unset", async t => {
  const { key, tenant, upsert, run, createKey } = await account(t);
  await tenant.authorizeAndPrepareAgent(upsert);
  for (const name of ["console-session", "scan-login-session"]) {
    const session = await createKey(name);
    assert.deepEqual(await tenant.verifyApiKey(session.keyHash), { tenantId: "test", keyId: session.id, scopes: ["*"] });
    await tenant.authorizeAndPrepareRun({ ...run, tokenHash: session.keyHash, preacquireRunId: name });
  }
  await tenant.authorizeAndPrepareRun({ ...run, credKind: "admin", preacquireRunId: "admin-credential" });
  for (const operation of ["read", "input", "admin"] as const) {
    await tenant.authorizeAndPrepareRun({ ...run, operation, preacquireRunId: operation });
  }
  await tenant.authorizeAndPrepareRun(run);
  assert.deepEqual(await tenant.verifyApiKey(key.keyHash), { tenantId: "test", keyId: key.id, scopes: ["*"] });
  assert.equal((await tenant.getSettings()).firstApiKeyRunAt, null);
});

test("a tenant API-key run records one row, with no timestamp SQL on later runs even after eviction", async t => {
  const { tenant, ctx, env, statements, upsert, run } = await account(t);
  await tenant.authorizeAndPrepareAgent(upsert);
  const before = Date.now();
  await tenant.authorizeAndPrepareRun({ ...run, preacquireRunId: "first" });
  const first = (await tenant.getSettings()).firstApiKeyRunAt;
  assert.ok(typeof first === "number" && first >= before && first <= Date.now());

  const touchesTimestamp = (statement: { sql: string }) => statement.sql.includes("first_api_key_run_at");
  for (const [instance, runId] of [[tenant, "second"], [new TenantDO(ctx, env), "after-eviction"]] as const) {
    const offset = statements.length;
    await instance.authorizeAndPrepareRun({ ...run, preacquireRunId: runId });
    assert.deepEqual(statements.slice(offset).filter(touchesTimestamp), []);
    assert.equal((await instance.getSettings()).firstApiKeyRunAt, first);
  }
  assert.equal(statements.filter(touchesTimestamp).reduce((sum, s) => sum + s.rowsWritten, 0), 1);
});

test("a legacy self-serve account's initial default key is a console sign-in key on both run paths", async t => {
  const { tenant, upsert, run, createKey, statements } = await legacyAccount(t, "self_serve");
  await tenant.authorizeAndPrepareAgent(upsert);
  await tenant.authorizeAndPrepareRun({ ...run, preacquireRunId: "console-run" });
  assert.equal((await tenant.getSettings()).firstApiKeyRunAt, null);
  await tenant.authorizeAndPrepareAgent({ ...upsert, input: { prompt: "Hello" }, preacquireRunId: "console-put" });
  assert.equal((await tenant.getSettings()).firstApiKeyRunAt, null);
  // The identity kind is read once per object life: later console runs read nothing more for it.
  const offset = statements.length;
  await tenant.authorizeAndPrepareAgent({ ...upsert, input: { prompt: "Again" }, preacquireRunId: "console-put-2" });
  assert.deepEqual(statements.slice(offset).filter(({ sql }) => sql.includes("SELECT identity FROM abuse_state")), []);

  const key = await createKey("Quickstart");
  await tenant.authorizeAndPrepareRun({ ...run, tokenHash: key.keyHash, preacquireRunId: "from-code" });
  assert.equal(typeof (await tenant.getSettings()).firstApiKeyRunAt, "number");
});

test("a legacy operator-made account's initial default key counts", async t => {
  const { tenant, upsert, run } = await legacyAccount(t, "operator_made");
  await tenant.authorizeAndPrepareAgent(upsert);
  await tenant.authorizeAndPrepareRun({ ...run, preacquireRunId: "from-code" });
  assert.equal(typeof (await tenant.getSettings()).firstApiKeyRunAt, "number");
});

test("a prompted upsert with a legacy default key waits for a known identity before recording", async t => {
  const { tenant, upsert, statements } = await legacyAccount(t, null);
  const prompted = { ...upsert, input: { prompt: "Hello" } };
  await tenant.authorizeAndPrepareAgent({ ...prompted, preacquireRunId: "unknown" });
  assert.equal((await tenant.getSettings()).firstApiKeyRunAt, null);
  await tenant.configureAbuseIdentity({ kind: "operator_made", email: null, verified: false, provider: null });
  await tenant.authorizeAndPrepareAgent({ ...prompted, preacquireRunId: "known" });
  const first = (await tenant.getSettings()).firstApiKeyRunAt;
  assert.equal(typeof first, "number");

  const offset = statements.length;
  await tenant.authorizeAndPrepareAgent({ ...prompted, preacquireRunId: "later" });
  assert.deepEqual(statements.slice(offset).filter(({ sql }) => sql.includes("SELECT identity FROM abuse_state")), []);
  assert.equal((await tenant.getSettings()).firstApiKeyRunAt, first);
});

test("a default key created later on a legacy self-serve account counts", async t => {
  const { db, tenant, upsert, run, createKey } = await legacyAccount(t, "self_serve");
  const key = await createKey("default");
  db.prepare("UPDATE api_keys SET created_at = (SELECT created_at + 1 FROM tenant_profile) WHERE id = ?").run(key.id);
  await tenant.authorizeAndPrepareAgent(upsert);
  await tenant.authorizeAndPrepareRun({ ...run, tokenHash: key.keyHash, preacquireRunId: "later-key" });
  assert.equal(typeof (await tenant.getSettings()).firstApiKeyRunAt, "number");
});

test("an agent token's admitted run records the first API-key run", async t => {
  const { tenant, upsert, run } = await account(t);
  const { agentId } = await tenant.authorizeAndPrepareAgent(upsert);
  assert.equal((await tenant.getSettings()).firstApiKeyRunAt, null);
  await tenant.authorizeAndPrepareRun({ ...run, credKind: "agent", tokenHash: upsert.candidateTokenHash, agentIdFromToken: agentId, preacquireRunId: "first" });
  assert.equal(typeof (await tenant.getSettings()).firstApiKeyRunAt, "number");
});

test("upsert records an API-key run only when a tenant API key takes a slot", async t => {
  const { tenant, upsert, createKey } = await account(t);
  const session = await createKey("console-session");
  await tenant.authorizeAndPrepareAgent(upsert);
  const prompted = { ...upsert, input: { prompt: "Hello" } };
  await tenant.authorizeAndPrepareAgent({ ...prompted, tokenHash: session.keyHash, preacquireRunId: "console" });
  await tenant.authorizeAndPrepareAgent({ ...prompted, credKind: "admin", preacquireRunId: "admin" });
  assert.equal((await tenant.getSettings()).firstApiKeyRunAt, null);
  await tenant.authorizeAndPrepareAgent({ ...prompted, preacquireRunId: "first" });
  assert.equal(typeof (await tenant.getSettings()).firstApiKeyRunAt, "number");
});

test("a concurrency refusal leaves the first API-key run unset", async t => {
  const { tenant, upsert, run } = await account(t, { concurrencyLimit: 1 });
  await tenant.authorizeAndPrepareAgent(upsert);
  await tenant.acquireSlot("held", "another-agent");
  const refusal = { status: 429, code: "concurrency_limit_exceeded" };
  await assert.rejects(tenant.authorizeAndPrepareRun({ ...run, preacquireRunId: "refused-run" }), refusal);
  await assert.rejects(tenant.authorizeAndPrepareAgent({ ...upsert, preacquireRunId: "refused-upsert" }), refusal);
  assert.equal((await tenant.getSettings()).firstApiKeyRunAt, null);
});

test("a prompted upsert records only after the slot transaction commits", async t => {
  const { ctx, statements, tenant, upsert } = await account(t);
  const prompted = { ...upsert, input: { prompt: "Hello" }, preacquireRunId: "first" };
  const transactionSync = ctx.storage.transactionSync.bind(ctx.storage);
  t.mock.method(ctx.storage, "transactionSync", (fn: () => unknown) => transactionSync(() => {
    fn();
    throw new Error("roll back after taking the slot");
  }), { times: 1 });

  const offset = statements.length;
  await assert.rejects(tenant.authorizeAndPrepareAgent(prompted), /roll back after taking the slot/);
  assert.deepEqual(statements.slice(offset).filter(({ sql }) => sql.includes("first_api_key_run_at")), []);
  assert.equal((await tenant.getSettings()).firstApiKeyRunAt, null);
  await tenant.authorizeAndPrepareAgent(prompted);
  assert.equal(typeof (await tenant.getSettings()).firstApiKeyRunAt, "number");
});

test("a daily run quota refusal leaves the first API-key run unset", async t => {
  const { tenant, env, upsert, run, createKey } = await account(t);
  env.NEW_TENANT_RUNS_PER_DAY = "1";
  await tenant.authorizeAndPrepareAgent(upsert);
  const session = await createKey("console-session");
  await tenant.authorizeAndPrepareRun({ ...run, tokenHash: session.keyHash, preacquireRunId: "console" });
  await assert.rejects(tenant.authorizeAndPrepareRun({ ...run, preacquireRunId: "over-quota" }), {
    status: 429, code: "new_tenant_run_quota",
  });
  assert.equal((await tenant.getSettings()).firstApiKeyRunAt, null);
});

test("settings expose fresh setup state and persist full-access patches", async t => {
  const { request, createKey, db } = await account(t);
  const fresh = await request("GET", "settings");
  assert.equal(fresh.setup, null);
  assert.equal(fresh.firstApiKeyRunAt, null);
  await request("PATCH", "settings", { defaultModel: "mock/custom" });
  for (const setup of ["skipped", "done", null]) {
    const saved = await request("PATCH", "settings", { setup });
    assert.equal(saved.setup, setup);
    assert.equal(saved.defaultModel, "mock/custom");
    assert.equal((await request("GET", "settings")).setup, setup);
  }
  const both = await request("PATCH", "settings", { defaultModel: null, setup: "done" });
  assert.equal(both.defaultModel, null);
  assert.equal(both.setup, "done");
  assert.deepEqual(await request("GET", "settings"), both);
  for (const setup of ["other", 1, "", "Skipped"]) {
    const res = await request("PATCH", "settings", { setup }, 400);
    assert.deepEqual(res.error, { code: "invalid_request", message: 'setup must be "skipped", "done" or null' });
  }
  const reader = await createKey("reader", ["tenant:read"]);
  await request("PATCH", "settings", { setup: null }, 403, reader.token);
  assert.equal((await request("GET", "settings")).setup, "done");
  db.exec("UPDATE tenant_profile SET setup_state = 'unknown'");
  assert.equal((await request("GET", "settings")).setup, null);
});

test("a new Worker reports unavailable setup on an old TenantDO and still saves defaultModel", async t => {
  class OldTenantDO extends TenantDO {
    override async getSettings() {
      const result = await super.getSettings();
      Reflect.deleteProperty(result, "setup");
      Reflect.deleteProperty(result, "firstApiKeyRunAt");
      return result;
    }
    override async patchSettings(): Promise<never> {
      throw new Error('RPC receiver does not implement the method "patchSettings"');
    }
    override async updateSettings(patch: { defaultModel?: string | null }) {
      // The old implementation accepted only defaultModel and had no patchSettings RPC.
      if (patch.defaultModel !== undefined) {
        this.ctx.storage.sql.exec("UPDATE tenant_profile SET default_model = ?1 WHERE id = 1", patch.defaultModel);
      }
      return this.getSettings();
    }
  }
  const { request, db } = await account(t, { Tenant: OldTenantDO });
  const settings = await request("GET", "settings");
  assert.equal("setup" in settings, false);
  assert.equal("firstApiKeyRunAt" in settings, false);
  await request("PATCH", "settings", { defaultModel: "mock/original" });
  for (const patch of [{ setup: "skipped" }, { defaultModel: null, setup: null }]) {
    const res = await request("PATCH", "settings", patch, 503);
    assert.deepEqual(res.error, { code: "settings_unavailable", message: "Saving setup isn't available on this account yet. Try again later today." });
  }
  assert.equal(db.prepare("SELECT setup_state FROM tenant_profile WHERE id = 1").get()!.setup_state, null);
  assert.equal((await request("GET", "settings")).defaultModel, "mock/original");
  assert.equal((await request("PATCH", "settings", { defaultModel: null })).defaultModel, null);
});

test("an old Worker's empty settings patch echoes the setup stored by the new TenantDO", async t => {
  const { tenant } = await account(t);
  await tenant.patchSettings({ setup: "skipped", defaultModel: "mock/custom" });
  const ignored = await tenant.updateSettings({}); // Old Worker drops setup: "done".
  assert.equal(ignored.setup, "skipped");
  assert.equal(ignored.defaultModel, "mock/custom");
  const cleared = await tenant.updateSettings({ defaultModel: null });
  assert.equal(cleared.setup, "skipped");
  assert.equal(cleared.defaultModel, null);
});

test("token creation reserves the console's sign-in key names after trimming", async t => {
  const { request } = await account(t);
  for (const name of ["console-session", " scan-login-session "]) {
    const res = await request("POST", "tokens", { name }, 400);
    assert.deepEqual(res.error, { code: "invalid_request", message: "`name` can't be 'console-session' or 'scan-login-session': those name the console's own sign-in keys" });
  }
  assert.equal((await request("POST", "tokens", { name: "Quickstart" }, 201)).name, "Quickstart");
});
