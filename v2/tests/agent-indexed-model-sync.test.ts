import assert from "node:assert/strict";
import { registerHooks } from "node:module";
import { DatabaseSync, type SQLInputValue } from "node:sqlite";
import { test, type TestContext } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { INDEX_MODEL_SYNC_FN, INDEX_MODEL_SYNC_JOB } from "../worker/src/agent/shared.ts";
import { ALARM_JOBS_TABLE } from "../worker/src/lib/alarm-jobs.ts";
import { mintTenantApiKey } from "../worker/src/crypto.ts";
import type { Env } from "../worker/src/types.ts";

const hooks = registerHooks({
  resolve(specifier, context, nextResolve) {
    if (specifier === "cloudflare:workflows") {
      return { shortCircuit: true, url: "data:text/javascript,export class NonRetryableError extends Error {}" };
    }
    if (specifier === "cloudflare:workers") {
      return {
        shortCircuit: true,
        url: "data:text/javascript,export class WorkflowEntrypoint {} export class DurableObject { constructor(ctx, env) { this.ctx = ctx; this.env = env } } export class WorkerEntrypoint {} export class RpcTarget {}",
      };
    }
    return nextResolve(specifier, context);
  },
});
const { default: app, AgentDO, TenantDO } = await import("../worker/src/index.ts");
hooks.deregister();

interface ObjectState {
  db: DatabaseSync;
  ctx: DurableObjectState;
  getAlarm: () => number | null;
  drain: () => Promise<void>;
  /** Create a fresh DurableObjectState backed by the same SQLite DB & alarm slot (simulating isolate eviction). */
  cloneForRestart: () => ObjectState;
}

function createObjectState(
  t: TestContext,
  shared?: { db: DatabaseSync; kv: Map<string, unknown>; alarm: { value: number | null } },
): ObjectState {
  const db = shared?.db ?? new DatabaseSync(":memory:");
  if (!shared) t.after(() => db.close());
  const kv = shared?.kv ?? new Map<string, unknown>();
  const alarm = shared?.alarm ?? { value: null as number | null };

  const sql = {
    exec(query: string, ...params: SQLInputValue[]) {
      const trimmed = query.trim();
      if (!params.length && (/^(CREATE|ALTER)/i.test(trimmed) || trimmed.includes(";"))) {
        db.exec(query);
        return { toArray: () => [], rowsWritten: 0, one: () => { throw new Error("no rows"); } };
      }
      const stmt = db.prepare(query);
      const bound = params.map((p) => (p instanceof ArrayBuffer ? new Uint8Array(p) : p));
      const rows = /\?\d+/.test(query)
        ? stmt.all(Object.fromEntries(bound.map((value, i) => [String(i + 1), value])))
        : stmt.all(...bound);
      const iterator = rows.values();
      return {
        next: () => iterator.next(),
        [Symbol.iterator]: () => iterator,
        toArray: () => rows,
        rowsWritten: Number(db.prepare("SELECT changes() AS n").get()!.n),
        one: () => {
          assert.equal(rows.length, 1);
          return rows[0];
        },
      };
    },
  };

  const storage = {
    sql,
    get: async (k: string) => kv.get(k),
    put: async (k: string, v: unknown) => kv.set(k, v),
    list: async (opts?: { prefix?: string }) =>
      new Map([...kv].filter(([k]) => !opts?.prefix || k.startsWith(opts.prefix))),
    kv: {
      get: kv.get.bind(kv),
      put: kv.set.bind(kv),
      delete: kv.delete.bind(kv),
      list: (opts?: { prefix?: string }) =>
        [...kv.entries()].filter(([k]) => !opts?.prefix || k.startsWith(opts.prefix)),
    },
    getAlarm: async () => alarm.value,
    setAlarm: async (at: number | Date) => {
      alarm.value = at instanceof Date ? at.getTime() : at;
    },
    deleteAlarm: async () => {
      alarm.value = null;
    },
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
    storage,
    getWebSockets: () => [],
    blockConcurrencyWhile<T>(fn: () => Promise<T>) {
      const p = gate.then(fn);
      gate = p.catch(() => {});
      return p;
    },
    waitUntil(p: Promise<unknown>) {
      pending.add(p);
      void p.then(() => pending.delete(p), () => pending.delete(p));
    },
  } as unknown as DurableObjectState;

  return {
    db,
    ctx,
    getAlarm: () => alarm.value,
    async drain() {
      while (pending.size) await Promise.all([...pending]);
    },
    cloneForRestart() {
      return createObjectState(t, { db, kv, alarm });
    },
  };
}

async function setupHarness(t: TestContext) {
  const tenantState = createObjectState(t);
  const agentStates = new Map<string, ObjectState>();
  const agentInstances = new Map<string, InstanceType<typeof AgentDO>>();
  const requestWaitUntil = new Set<Promise<unknown>>();
  const execCtx = {
    waitUntil(p: Promise<unknown>) {
      requestWaitUntil.add(p);
      void p.then(() => requestWaitUntil.delete(p), () => requestWaitUntil.delete(p));
    },
    passThroughOnException() {},
  } as unknown as ExecutionContext;

  let tenantProxy: InstanceType<typeof TenantDO>;
  const env = {
    DEFAULT_MODEL: "mock/default",
    VAULT_SECRET: "test-vault-secret-32-bytes-minimum!!",
    TENANT_DO: { idFromName: (name: string) => name, get: () => tenantProxy },
    AGENT_DO: {
      idFromName: (id: string) => id,
      get: (id: string) => {
        if (!agentInstances.has(id)) {
          const state = createObjectState(t);
          agentStates.set(id, state);
          agentInstances.set(id, new AgentDO(state.ctx, env));
        }
        return agentInstances.get(id)!;
      },
    },
  } as unknown as Env;

  const tenant = new TenantDO(tenantState.ctx, env);
  tenantProxy = tenant;
  await tenant.initTenant({
    tenantId: "test",
    name: "fixture",
    initialCreditsUsd: 5,
    initialStarterCreditUsd: 1,
    initialInfraCreditUsd: 5,
    monthlyCapUsd: 0,
    keyId: "test",
    keyPrefix: "test",
    keyHash: "fixture-hash",
  });
  const apiKey = await mintTenantApiKey("test");
  await tenant.createApiKey({
    id: apiKey.id,
    name: "owner",
    prefix: apiKey.prefix,
    keyHash: apiKey.keyHash,
    scopes: ["*"],
  });

  const request = (path: string, method: string, body?: unknown) =>
    app.fetch(
      new Request(`https://test${path}`, {
        method,
        headers: {
          authorization: `Bearer ${apiKey.token}`,
          ...(body !== undefined ? { "content-type": "application/json" } : {}),
        },
        ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
      }),
      env,
      execCtx,
    );

  const readIndexRow = (agentId: string) =>
    tenantState.db
      .prepare("SELECT model, key_scope, model_revision FROM agents_index WHERE id = ?")
      .get(agentId) as { model: string; key_scope: string | null; model_revision: number } | undefined;

  const readSyncJob = (agentId: string) => {
    const state = agentStates.get(agentId)!;
    const exists = state.db
      .prepare(`SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?`)
      .get(ALARM_JOBS_TABLE);
    if (!exists) return undefined;
    return state.db
      .prepare(`SELECT id, fn, time, payload, errors, retry FROM ${ALARM_JOBS_TABLE} WHERE id = ?`)
      .get(INDEX_MODEL_SYNC_JOB) as
      | { id: string; fn: string; time: number; payload: string | null; errors: number; retry: string | null }
      | undefined;
  };

  const clonedStates: ObjectState[] = [];
  const makeDueAndRunAlarm = async (agentId: string, instance?: InstanceType<typeof AgentDO>) => {
    const state = agentStates.get(agentId)!;
    state.db.prepare(`UPDATE ${ALARM_JOBS_TABLE} SET time = 0 WHERE id = ?`).run(INDEX_MODEL_SYNC_JOB);
    let target = instance;
    if (!target) {
      const restarted = state.cloneForRestart();
      clonedStates.push(restarted);
      target = new AgentDO(restarted.ctx, env);
    }
    await target.alarm();
    return target;
  };

  return {
    env,
    tenant,
    tenantState,
    agentStates,
    agentInstances,
    setTenantStub(stub: InstanceType<typeof TenantDO>) {
      tenantProxy = stub;
    },
    request,
    readIndexRow,
    readSyncJob,
    makeDueAndRunAlarm,
    async drainAll() {
      await Promise.all([...requestWaitUntil]);
      for (const state of clonedStates) await state.drain();
      for (const state of agentStates.values()) await state.drain();
      await tenantState.drain();
    },
  };
}

test("PUT /v2/agents/:key with initialRun updates TenantDO.agents_index before returning even when updateAgentModel is slow", async (t) => {
  const h = await setupHarness(t);

  const created = await (await h.request("/v2/agents/slow-sync", "PUT", { model: "mock/v1" })).json() as { id: string };
  assert.equal(h.readIndexRow(created.id)?.model, "mock/v1");
  assert.equal(h.readIndexRow(created.id)?.key_scope, null);

  // Make TenantDO.updateAgentModel noticeably slower than enqueueOrRunPi({ wait: false }).
  const originalUpdate = h.tenant.updateAgentModel.bind(h.tenant);
  let updateCalls = 0;
  h.setTenantStub(new Proxy(h.tenant, {
    get(target, prop) {
      if (prop === "updateAgentModel") {
        return async (...args: Parameters<typeof originalUpdate>) => {
          updateCalls++;
          await delay(120);
          return originalUpdate(...args);
        };
      }
      const value = Reflect.get(target, prop, target);
      return typeof value === "function" ? value.bind(target) : value;
    },
  }));

  const res = await h.request("/v2/agents/slow-sync", "PUT", {
    model: "mock/v2",
    keyScope: "team-a",
    prompt: "hello",
    wait: false,
  });
  assert.equal(res.status, 200);
  const body = await res.json() as { id: string; model: string; run?: { id: string } };
  assert.equal(body.model, "mock/v2");
  assert.ok(body.run?.id);

  // Without draining waitUntil, TenantDO.agents_index and GET /v2/agents must ALREADY reflect the new model/keyScope.
  assert.equal(updateCalls, 1);
  assert.equal(h.readIndexRow(created.id)?.model, "mock/v2");
  assert.equal(h.readIndexRow(created.id)?.key_scope, "team-a");
  assert.equal(h.readSyncJob(created.id), undefined, "durable retry job should be cleared once eager sync lands");

  const list = await (await h.request("/v2/agents", "GET")).json() as { agents: Array<{ id: string; model: string; keyScope?: string | null }> };
  const listed = list.agents.find((a) => a.id === created.id);
  assert.equal(listed?.model, "mock/v2");
  assert.equal(listed?.keyScope ?? null, "team-a");

  await h.drainAll();
});

test("transient TenantDO.updateAgentModel failure on initialRun keeps the run healthy and converges via durable alarm across isolate restart", async (t) => {
  const h = await setupHarness(t);

  const created = await (await h.request("/v2/agents/retry-sync", "PUT", { model: "mock/v1" })).json() as { id: string };
  assert.equal(h.readIndexRow(created.id)?.model, "mock/v1");

  // Fail the first two updateAgentModel RPCs (eager attempt + first alarm retry), succeed on the third.
  const originalUpdate = h.tenant.updateAgentModel.bind(h.tenant);
  let remainingFailures = 2;
  let attempts = 0;
  h.setTenantStub(new Proxy(h.tenant, {
    get(target, prop) {
      if (prop === "updateAgentModel") {
        return async (...args: Parameters<typeof originalUpdate>) => {
          attempts++;
          if (remainingFailures > 0) {
            remainingFailures--;
            throw new Error("Transient TenantDO RPC outage");
          }
          return originalUpdate(...args);
        };
      }
      const value = Reflect.get(target, prop, target);
      return typeof value === "function" ? value.bind(target) : value;
    },
  }));

  const res = await h.request("/v2/agents/retry-sync", "PUT", {
    model: "mock/v2",
    keyScope: "scope-b",
    prompt: "run despite index outage",
    wait: false,
  });
  assert.equal(res.status, 200);
  const body = await res.json() as { id: string; model: string; run?: { id: string } };
  assert.equal(body.model, "mock/v2");
  assert.ok(body.run?.id, "initialRun must still start even when TenantDO.updateAgentModel fails transiently");
  assert.equal(attempts, 1);

  // TenantDO.agents_index still has the old model, so the durable retry job MUST be persisted and armed.
  assert.equal(h.readIndexRow(created.id)?.model, "mock/v1");
  const pendingJob = h.readSyncJob(created.id);
  assert.ok(pendingJob, "INDEX_MODEL_SYNC_JOB must stay persisted in camelrun_alarm_jobs");
  assert.equal(pendingJob.fn, INDEX_MODEL_SYNC_FN);
  assert.equal(pendingJob.retry, "retry");
  assert.notEqual(h.agentStates.get(created.id)!.getAlarm(), null, "DO platform alarm must be armed");

  // Simulate isolate eviction + first alarm firing (still failing transiently -> keeps job with errors = 1).
  await h.makeDueAndRunAlarm(created.id);
  assert.equal(attempts, 2);
  assert.equal(h.readIndexRow(created.id)?.model, "mock/v1");
  const afterFirstRetry = h.readSyncJob(created.id);
  assert.ok(afterFirstRetry, "job must remain for retry after alarm failure");
  assert.equal(afterFirstRetry.errors, 1);
  assert.equal(afterFirstRetry.retry, "retry");

  // Simulate another fresh isolate + alarm firing once TenantDO recovers -> converges and deletes the job.
  await h.makeDueAndRunAlarm(created.id);
  assert.equal(attempts, 3);
  assert.equal(h.readIndexRow(created.id)?.model, "mock/v2");
  assert.equal(h.readIndexRow(created.id)?.key_scope, "scope-b");
  assert.equal(h.readSyncJob(created.id), undefined, "job must be deleted after alarm sync succeeds");

  await h.drainAll();
});

test("eviction mid-initAgent before updateAgentModel resolves still converges via armed alarm on fresh isolate", async (t) => {
  const h = await setupHarness(t);

  const created = await (await h.request("/v2/agents/evict-sync", "PUT", { model: "mock/v1" })).json() as { id: string };
  assert.equal(h.readIndexRow(created.id)?.model, "mock/v1");

  const originalUpdate = h.tenant.updateAgentModel.bind(h.tenant);
  let blockFirst = true;
  let updateStarted!: () => void;
  const startedPromise = new Promise<void>((resolve) => { updateStarted = resolve; });
  let releaseBlocked!: () => void;
  const releasePromise = new Promise<void>((resolve) => { releaseBlocked = resolve; });

  h.setTenantStub(new Proxy(h.tenant, {
    get(target, prop) {
      if (prop === "updateAgentModel") {
        return async (...args: Parameters<typeof originalUpdate>) => {
          if (blockFirst) {
            blockFirst = false;
            updateStarted();
            // Simulate an isolate dying while this RPC is still in flight.
            await releasePromise;
            throw new Error("isolate evicted");
          }
          return originalUpdate(...args);
        };
      }
      const value = Reflect.get(target, prop, target);
      return typeof value === "function" ? value.bind(target) : value;
    },
  }));

  // Start PUT with initialRun; it hangs on the blocked updateAgentModel RPC.
  const inflightPut = h.request("/v2/agents/evict-sync", "PUT", {
    model: "mock/evicted-v2",
    keyScope: "evict-scope",
    prompt: "hello before eviction",
    wait: false,
  });
  await startedPromise;

  // Before updateAgentModel finishes, the config, alarm job, and platform alarm are ALREADY durable.
  const jobBeforeEviction = h.readSyncJob(created.id);
  assert.ok(jobBeforeEviction, "INDEX_MODEL_SYNC_JOB must be committed before updateAgentModel finishes");
  assert.notEqual(h.agentStates.get(created.id)!.getAlarm(), null, "platform alarm must be armed before updateAgentModel finishes");
  assert.equal(h.readIndexRow(created.id)?.model, "mock/v1");

  // A brand-new isolate wakes on the alarm (without waiting for the evicted isolate) and heals the index.
  await h.makeDueAndRunAlarm(created.id);
  assert.equal(h.readIndexRow(created.id)?.model, "mock/evicted-v2");
  assert.equal(h.readIndexRow(created.id)?.key_scope, "evict-scope");
  assert.equal(h.readSyncJob(created.id), undefined);

  // Cleanly unblock the abandoned call so Node exits cleanly.
  releaseBlocked();
  await inflightPut;
  await h.drainAll();
});

test("older in-flight sync completion does not cancel a newer model update's pending retry job", async (t) => {
  const h = await setupHarness(t);

  const created = await (await h.request("/v2/agents/race-sync", "PUT", { model: "mock/v1" })).json() as { id: string };
  const agent = h.agentInstances.get(created.id)!;

  const originalUpdate = h.tenant.updateAgentModel.bind(h.tenant);
  let callIndex = 0;
  let firstStarted!: () => void;
  const firstStartedPromise = new Promise<void>((resolve) => { firstStarted = resolve; });
  let releaseFirst!: () => void;
  const firstGate = new Promise<void>((resolve) => { releaseFirst = resolve; });

  h.setTenantStub(new Proxy(h.tenant, {
    get(target, prop) {
      if (prop === "updateAgentModel") {
        return async (...args: Parameters<typeof originalUpdate>) => {
          callIndex++;
          if (callIndex === 1) {
            firstStarted();
            await firstGate;
            return originalUpdate(...args);
          }
          if (callIndex === 2) {
            throw new Error("Transient failure for newer v3 update");
          }
          return originalUpdate(...args);
        };
      }
      const value = Reflect.get(target, prop, target);
      return typeof value === "function" ? value.bind(target) : value;
    },
  }));

  // Update 1 (v2) starts and pauses mid-updateAgentModel.
  const firstUpdate = agent.initAgent(
    { id: created.id, tenantId: "test", key: "race-sync", model: "mock/v2" },
    { input: { prompt: "first", wait: false } },
  );
  await firstStartedPromise;

  // Update 2 (v3) arrives while Update 1 is in flight and its eager updateAgentModel fails transiently.
  const secondUpdate = await agent.initAgent(
    { id: created.id, tenantId: "test", key: "race-sync", model: "mock/v3" },
    { input: { prompt: "second", wait: false } },
  );
  assert.equal(secondUpdate.config.model, "mock/v3");
  const jobForV3 = h.readSyncJob(created.id);
  assert.ok(jobForV3, "v3 retry job must be present after eager sync failure");

  // Now let Update 1 (v2) finish its updateAgentModel RPC. It MUST NOT cancel v3's retry job!
  releaseFirst();
  await firstUpdate;
  assert.ok(h.readSyncJob(created.id), "older v2 completion must not cancel newer v3 retry job");

  // Alarm runs on a fresh isolate and converges TenantDO.agents_index to mock/v3.
  await h.makeDueAndRunAlarm(created.id);
  assert.equal(h.readIndexRow(created.id)?.model, "mock/v3");
  assert.equal(h.readSyncJob(created.id), undefined);

  await h.drainAll();
});

test("PUT /v2/agents/:key without initialRun still propagates TenantDO failure and heals agents_index via alarm", async (t) => {
  const h = await setupHarness(t);

  const created = await (await h.request("/v2/agents/no-run-sync", "PUT", { model: "mock/v1" })).json() as { id: string };
  assert.equal(h.readIndexRow(created.id)?.model, "mock/v1");

  const originalUpdate = h.tenant.updateAgentModel.bind(h.tenant);
  let failOnce = true;
  h.setTenantStub(new Proxy(h.tenant, {
    get(target, prop) {
      if (prop === "updateAgentModel") {
        return async (...args: Parameters<typeof originalUpdate>) => {
          if (failOnce) {
            failOnce = false;
            throw new Error("Transient TenantDO error");
          }
          return originalUpdate(...args);
        };
      }
      const value = Reflect.get(target, prop, target);
      return typeof value === "function" ? value.bind(target) : value;
    },
  }));

  const res = await h.request("/v2/agents/no-run-sync", "PUT", { model: "mock/v2", keyScope: "scope-c" });
  assert.equal(res.status, 500);
  assert.equal(h.readIndexRow(created.id)?.model, "mock/v1");
  assert.ok(h.readSyncJob(created.id), "durable retry job must stay armed when !initialRun updateAgentModel throws");

  await h.makeDueAndRunAlarm(created.id);
  assert.equal(h.readIndexRow(created.id)?.model, "mock/v2");
  assert.equal(h.readIndexRow(created.id)?.key_scope, "scope-c");
  assert.equal(h.readSyncJob(created.id), undefined);

  await h.drainAll();
});
