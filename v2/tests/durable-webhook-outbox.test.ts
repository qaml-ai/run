/**
 * Durable webhook outbox tests (Group A):
 * - Sync insert in `enqueueAppWebhook` before any target lookup, with alarm armed before drain.
 * - Drain-time target filtering (no-endpoint and unsubscribed rows deleted cleanly; opt-in `usage.tool_recorded`).
 * - `outlivesAgent` durable handoff on deletion (with `EVENTS_QUEUE` and via TenantDO outbox without `EVENTS_QUEUE`),
 *   awaited in `deletionCloseSessions` before returning so `deletionWipe` never drops events.
 * - Atomic `cma_webhook_budget_reached` dedupe marker with durable `app_webhook_deliveries` insert.
 * - Self-host (no `EVENTS_QUEUE`) CMA webhooks and outliving webhooks persist to TenantDO's durable outbox,
 *   arm `TENANT_WEBHOOK_OUTBOX_JOB` before returning, and retry transient failures instead of dropping.
 */
import assert from "node:assert/strict";
import { registerHooks } from "node:module";
import { after, describe, it } from "node:test";
import type { Agent } from "../worker/src/agent/context.ts";
import type { Tenant } from "../worker/src/tenant/context.ts";
import type { Env, QueueMessagePayload } from "../worker/src/types.ts";
import { nodeSqlStorage } from "./helpers/node-sql.ts";

const hooks = registerHooks({
  resolve(specifier, context, nextResolve) {
    if (specifier === "cloudflare:workflows") {
      return { shortCircuit: true, url: "data:text/javascript,export class NonRetryableError extends Error {}" };
    }
    if (specifier === "cloudflare:workers") {
      return {
        url: `data:text/javascript,${encodeURIComponent(`
          export class DurableObject { constructor(ctx, env) { this.ctx = ctx; this.env = env; } }
          export class WorkerEntrypoint { constructor(ctx, env) { this.ctx = ctx; this.env = env; } }
          export class WorkflowEntrypoint { constructor(ctx, env) { this.ctx = ctx; this.env = env; } }
          export class RpcTarget {}
        `)}`,
        shortCircuit: true,
      };
    }
    return nextResolve(specifier, context);
  },
});
after(() => hooks.deregister());

const { AlarmJobs } = await import("../worker/src/lib/alarm-jobs.ts");
const { mintStandardWebhookSecret, sealSecret } = await import("../worker/src/crypto.ts");
const delivery = await import("../worker/src/agent/delivery.ts");
const deletion = await import("../worker/src/agent/deletion.ts");
const events = await import("../worker/src/agent/events.ts");
const delegation = await import("../worker/src/agent/delegation.ts");
const engineRuns = await import("../worker/src/pi/engine-runs.ts");
const cmaStore = await import("../worker/src/compat/anthropic/webhook-store.ts");
const tenantCma = await import("../worker/src/tenant/cma-webhooks.ts");
const tenantRepoEvents = await import("../worker/src/tenant/repo-events.ts");
const tenantRuntime = await import("../worker/src/tenant/runtime.ts");
const { TENANT_WEBHOOK_OUTBOX_JOB } = await import("../worker/src/tenant/shared.ts");
const { refreshVaultCredential } = await import("../worker/src/compat/vault-oauth.ts");

const VAULT_SECRET = "test-vault-secret-durable-webhooks-32b!";
const TENANT_ID = "tnt_durable_webhooks";

function makeStorage(opts: { failInsertTable?: string } = {}) {
  const base = nodeSqlStorage();
  const db = base.db;
  let alarmAt: number | null = null;
  const alarmHistory: Array<number | null> = [];
  const kv = new Map<string, unknown>();

  const sql = {
    exec<T extends Record<string, SqlStorageValue>>(query: string, ...bindings: SqlStorageValue[]) {
      if (opts.failInsertTable && new RegExp(`INSERT\\b[\\s\\S]*\\bINTO\\s+${opts.failInsertTable}\\b`, "i").test(query)) {
        throw new Error(`injected SQL failure on ${opts.failInsertTable}`);
      }
      return base.exec<T>(query, ...bindings);
    },
  } as unknown as SqlStorage;

  const storage = {
    sql,
    kv: {
      get: (k: string) => kv.get(k),
      put: (k: string, v: unknown) => kv.set(k, v),
      delete: (k: string) => kv.delete(k),
    },
    getAlarm: async () => alarmAt,
    setAlarm: async (t: number | Date) => {
      alarmAt = typeof t === "number" ? t : t.getTime();
      alarmHistory.push(alarmAt);
    },
    deleteAlarm: async () => {
      alarmAt = null;
      alarmHistory.push(null);
    },
    transactionSync<T>(fn: () => T): T {
      db.exec("SAVEPOINT sp_test");
      try {
        const res = fn();
        db.exec("RELEASE sp_test");
        return res;
      } catch (err) {
        db.exec("ROLLBACK TO sp_test");
        db.exec("RELEASE sp_test");
        throw err;
      }
    },
  } as unknown as DurableObjectStorage;

  return { storage, sql, getAlarm: () => alarmAt, alarmHistory };
}

function makeAgent(opts: {
  agentKey?: string;
  destroying?: boolean;
  env?: Partial<Env>;
  failInsertTable?: string;
  onScheduleAlarm?: () => Promise<void>;
} = {}) {
  const { storage, sql, getAlarm, alarmHistory } = makeStorage({ failInsertTable: opts.failInsertTable });
  sql.exec(`
    CREATE TABLE app_webhook_deliveries (
      id TEXT PRIMARY KEY,
      message_json TEXT NOT NULL,
      next_attempt_at INTEGER NOT NULL,
      attempts INTEGER NOT NULL DEFAULT 0,
      required INTEGER NOT NULL DEFAULT 1
    );
    CREATE TABLE runtime_kv (k TEXT PRIMARY KEY, v TEXT NOT NULL);
    CREATE TABLE runs (
      id TEXT PRIMARY KEY,
      status TEXT NOT NULL DEFAULT 'failed',
      session_budget_usd REAL
    );
    CREATE TABLE children (
      id TEXT PRIMARY KEY,
      child_agent_id TEXT NOT NULL,
      child_agent_key TEXT NOT NULL,
      parent_run_id TEXT,
      status TEXT NOT NULL DEFAULT 'active',
      result_json TEXT
    );
    CREATE TABLE agent_deletion (
      id INTEGER PRIMARY KEY CHECK (id = 1),
      tenant_id TEXT NOT NULL,
      agent_id TEXT NOT NULL,
      agent_key TEXT,
      instance_id TEXT NOT NULL,
      state TEXT NOT NULL,
      requested_at INTEGER NOT NULL,
      wiped_at INTEGER,
      completed_at INTEGER,
      keep_repo INTEGER
    );
  `);
  const waitUntilPromises: Array<Promise<unknown>> = [];
  const ctx = {
    storage,
    waitUntil(p: Promise<unknown>) {
      waitUntilPromises.push(p);
    },
  } as unknown as DurableObjectState;

  let alarmCalls = 0;
  const cfg = { id: "agt_1", tenantId: TENANT_ID, key: opts.agentKey ?? "agent-1", model: "mock/default" };
  const agent = {
    ctx,
    env: { VAULT_SECRET, ...opts.env } as Env,
    sqlReady: true,
    destroying: opts.destroying ?? false,
    storageGeneration: 0,
    outlivingWebhookWork: new Set<Promise<void>>(),
    alarmJobs: new AlarmJobs(storage),
    ensureSql() {},
    readConfigOrNull: () => cfg,
    requireConfig: () => cfg,
    scheduleNextAlarm: async () => {
      alarmCalls++;
      if (opts.onScheduleAlarm) await opts.onScheduleAlarm();
    },
  } as unknown as Agent;

  const flushWaitUntil = async () => {
    while (waitUntilPromises.length > 0) {
      const batch = waitUntilPromises.splice(0, waitUntilPromises.length);
      await Promise.allSettled(batch);
    }
  };

  return { agent, sql, storage, getAlarm, alarmHistory, getAlarmCalls: () => alarmCalls, flushWaitUntil };
}

function makeTenant(opts: { env?: Partial<Env>; withProfile?: boolean } = {}) {
  const { storage, sql, getAlarm, alarmHistory } = makeStorage();
  const waitUntilPromises: Array<Promise<unknown>> = [];
  let waitUntilSnapshot: { rows: number; attempts: number | null; alarm: number | null } | null = null;
  const ctx = {
    storage,
    waitUntil(p: Promise<unknown>) {
      if (!waitUntilSnapshot) {
        const rows = sql.exec<{ attempts: number }>("SELECT attempts FROM tenant_webhook_deliveries").toArray();
        waitUntilSnapshot = { rows: rows.length, attempts: rows[0]?.attempts ?? null, alarm: getAlarm() };
      }
      waitUntilPromises.push(p);
    },
  } as unknown as DurableObjectState;

  const tenant = {
    ctx,
    env: { VAULT_SECRET, ...opts.env } as Env,
    schemaReady: false,
    alarmJobs: new AlarmJobs(storage),
    runningJobs: new Map<string, number | null>(),
    firstApiKeyRunKnown: false,
    ensureSql() {
      tenantRuntime.ensureSql(tenant);
    },
    emitCmaWebhooks(evs: Parameters<typeof tenantCma.emitCmaWebhooks>[1]) {
      return tenantCma.emitCmaWebhooks(tenant, evs);
    },
    enqueueWebhookDelivery(msg: Extract<QueueMessagePayload, { kind: "webhook" }>, required: boolean | "server_errors" = "server_errors") {
      return tenantCma.enqueueWebhookDelivery(tenant, msg, required);
    },
    getCmaWebhookTarget(id: string) {
      return tenantCma.getCmaWebhookTarget(tenant, id);
    },
    recordCmaWebhookDelivery(res: Parameters<typeof tenantCma.recordCmaWebhookDelivery>[1], disableReason?: string) {
      return tenantCma.recordCmaWebhookDelivery(tenant, res, disableReason);
    },
    listEnabledWebhookTargets: async () => [],
    recordWebhookDeliveries: async () => {},
  } as unknown as Tenant;

  tenantRuntime.ensureSql(tenant);
  // ensureSql() arms orphaned alarm jobs via waitUntil on cold wake; capture snapshots for the operation under test.
  waitUntilSnapshot = null;
  if (opts.withProfile !== false) {
    sql.exec(
      `INSERT INTO tenant_profile (id, tenant_id, name, created_at) VALUES (1, ?1, 'Test Tenant', ?2)`,
      TENANT_ID,
      Date.now(),
    );
  }

  // Wire self-RPC via env.TENANT_DO unless caller supplied a custom binding.
  if (!opts.env?.TENANT_DO) {
    (tenant.env as unknown as Record<string, unknown>).TENANT_DO = {
      idFromName: (name: string) => name,
      get: () => tenant,
    };
  }

  const flushWaitUntil = async () => {
    while (waitUntilPromises.length > 0) {
      const batch = waitUntilPromises.splice(0, waitUntilPromises.length);
      await Promise.allSettled(batch);
    }
  };

  return { tenant, sql, storage, getAlarm, alarmHistory, getWaitUntilSnapshot: () => waitUntilSnapshot, flushWaitUntil };
}

it("coalesces channel progress from the replacement preview, including empty resets", async () => {
  const previews: string[] = [];
  const channel = { onRunProgress: async ({ text }: { text: string }) => { previews.push(text); } };
  const { agent, sql, flushWaitUntil } = makeAgent({
    env: { CHANNEL_DO: { idFromName: (n: string) => n, get: () => channel } as unknown as Env["CHANNEL_DO"] },
  });
  sql.exec("ALTER TABLE runs ADD COLUMN batched_into TEXT");
  sql.exec("CREATE TABLE channel_run_watches (run_id TEXT, channel_id TEXT, tenant_id TEXT)");
  sql.exec("INSERT INTO channel_run_watches VALUES ('r', 'c', 't')");
  agent.mayHaveChannelWatches = true;
  agent.channelProgress = new Map();
  delivery.noteChannelProgress(agent, "r", "text_delta", { delta: "old draft" });
  delivery.noteChannelProgress(agent, "r", "text_reset", { text: "" });
  assert.equal(agent.channelProgress.get("r")?.text, "");
  delivery.noteChannelProgress(agent, "r", "text_reset", { text: "new " });
  delivery.noteChannelProgress(agent, "r", "text_delta", { delta: "answer" });
  await flushWaitUntil();
  assert.deepEqual(previews, ["new answer"]);
});

describe("Durable App webhooks (AgentDO outbox)", () => {
  it("reserves fresh deliveries on insert and only sends committed events after arming", async () => {
    const armed = Promise.withResolvers<void>();
    let lookups = 0;
    const tenant = { listEnabledWebhookTargets: async () => {
      if (++lookups === 1) throw new Error("transient target lookup failure");
      return [];
    } };
    const { agent, sql, storage, flushWaitUntil } = makeAgent({
      env: { TENANT_DO: { idFromName: (n: string) => n, get: () => tenant } as unknown as Env["TENANT_DO"] },
      onScheduleAlarm: () => armed.promise,
    });
    const enqueue = () => delivery.enqueueAppWebhook(agent, TENANT_ID, "run.completed", {}, false);
    const row = () => sql.exec<{ attempts: number; next_attempt_at: number }>(
      "SELECT attempts, next_attempt_at FROM app_webhook_deliveries",
    ).one();
    assert.throws(() => storage.transactionSync(() => { enqueue(); throw new Error("rollback"); }), /rollback/);
    const now = Date.now();
    storage.transactionSync(enqueue);
    const claim = row();
    assert.equal(claim.attempts, 0);
    const { createdAt } = JSON.parse(sql.exec<{ message_json: string }>("SELECT message_json FROM app_webhook_deliveries").one().message_json);
    assert.equal(claim.next_attempt_at, createdAt + 15_000);
    assert.equal(await delivery.deliverDueAppWebhooks(agent, claim.next_attempt_at - 1, () => false), 0);
    assert.equal(lookups, 0);
    armed.resolve();
    await flushWaitUntil();
    assert.equal(lookups, 1);
    const retry = row();
    assert.equal(retry.attempts, 1);
    assert.ok(retry.next_attempt_at >= now + 1_000 && retry.next_attempt_at < claim.next_attempt_at);
    assert.equal(await delivery.deliverDueAppWebhooks(agent, retry.next_attempt_at, () => false), 1);
    assert.equal(lookups, 2);
    assert.equal(sql.exec("SELECT id FROM app_webhook_deliveries").toArray().length, 0);
  });

  it("lets the alarm reclaim expired first deliveries and ignores stale acknowledgements", async () => {
    const started = Promise.withResolvers<void>();
    const finish = Promise.withResolvers<void>();
    let lookups = 0;
    const tenant = { listEnabledWebhookTargets: async () => {
      if (++lookups === 2) throw new Error("retry failed");
      started.resolve();
      await finish.promise;
      return [];
    } };
    const { agent, sql, flushWaitUntil } = makeAgent({
      env: { TENANT_DO: { idFromName: (n: string) => n, get: () => tenant } as unknown as Env["TENANT_DO"] },
    });
    delivery.enqueueAppWebhook(agent, TENANT_ID, "run.completed", {}, false);
    await started.promise;
    const due = sql.exec<{ next_attempt_at: number }>("SELECT next_attempt_at FROM app_webhook_deliveries").one().next_attempt_at;
    assert.equal(await delivery.deliverDueAppWebhooks(agent, due, () => false), 1);
    finish.resolve();
    await flushWaitUntil();
    assert.equal(lookups, 2);
    assert.equal(sql.exec("SELECT attempts FROM app_webhook_deliveries").one().attempts, 1);
  });

  it("(a) inserts app_webhook_deliveries synchronously even if listEnabledWebhookTargets hangs or throws, and arms alarm before drain", async () => {
    const order: string[] = [];
    let releaseLookup!: () => void;
    const hangingLookup = new Promise<never>(() => {
      releaseLookup = () => {};
    });
    const fakeTenant = {
      listEnabledWebhookTargets: () => {
        order.push("lookup");
        return hangingLookup;
      },
    };
    const { agent, sql, getAlarmCalls } = makeAgent({
      env: {
        TENANT_DO: { idFromName: (n: string) => n, get: () => fakeTenant } as unknown as Env["TENANT_DO"],
      },
      onScheduleAlarm: async () => {
        order.push("alarm");
      },
    });

    // Must insert synchronously before returning (no waitUntil target lookup before insert).
    delivery.enqueueAppWebhook(agent, TENANT_ID, "run.completed", { runId: "run_sync" }, false, false, "evt_sync_1");
    const rows = sql.exec<{ id: string; message_json: string; required: number }>(
      "SELECT id, message_json, required FROM app_webhook_deliveries",
    ).toArray();
    assert.equal(rows.length, 1, "row must exist synchronously before any microtask/waitUntil");
    assert.equal(rows[0]!.id, "evt_sync_1");
    assert.equal(rows[0]!.required, 0);
    assert.equal(getAlarmCalls(), 1, "scheduleNextAlarm must be started immediately");

    // Let microtasks run: alarm must be armed BEFORE drain calls listEnabledWebhookTargets.
    await new Promise((r) => setTimeout(r, 10));
    assert.deepEqual(order.slice(0, 2), ["alarm", "lookup"]);
    releaseLookup();

    // Also verify enqueueOutboundDelivery awaits scheduleNextAlarm BEFORE returning.
    let alarmFinished = false;
    let releaseAlarm!: () => void;
    const alarmGate = new Promise<void>((resolve) => {
      releaseAlarm = () => {
        alarmFinished = true;
        resolve();
      };
    });
    const fx2 = makeAgent({
      env: {
        TENANT_DO: { idFromName: (n: string) => n, get: () => ({ listEnabledWebhookTargets: async () => [] }) } as unknown as Env["TENANT_DO"],
      },
      onScheduleAlarm: () => alarmGate,
    });
    const outPromise = delivery.enqueueOutboundDelivery(fx2.agent, {
      kind: "webhook",
      tenantId: TENANT_ID,
      eventType: "run.completed",
      eventId: "evt_out_1",
      createdAt: Date.now(),
      payload: { runId: "run_2" },
    });
    await new Promise((r) => setTimeout(r, 10));
    assert.equal(alarmFinished, false, "enqueueOutboundDelivery must wait for scheduleNextAlarm before resolving");
    releaseAlarm();
    const res = await outPromise;
    assert.equal(res.id, "evt_out_1");
    assert.equal(alarmFinished, true);
  });

  it("(b) filters at drain time: deletes unsubscribed/no-endpoint rows cleanly without sending; delivers opt-in usage.tool_recorded only when subscribed", async (t) => {
    const sentUrls: Array<{ url: string; event: string }> = [];
    t.mock.method(globalThis, "fetch", async (input: RequestInfo, init?: RequestInit) => {
      const headers = new Headers(init?.headers);
      sentUrls.push({ url: String(input), event: headers.get("x-camelrun-event") ?? "" });
      return new Response("ok", { status: 200 });
    });

    const sealedSecret = await sealSecret("whsec_test_drain_filter", VAULT_SECRET);
    let targets: Array<{ id: string; url: string; events: string[]; sealedSecret: string }> = [];
    const fakeTenant = {
      listEnabledWebhookTargets: async () => targets,
      recordWebhookDeliveries: async () => {},
    };
    const { agent, sql } = makeAgent({
      env: {
        TENANT_DO: { idFromName: (n: string) => n, get: () => fakeTenant } as unknown as Env["TENANT_DO"],
      },
    });

    // 1. No endpoints configured: row is inserted, then drained cleanly without sending or retrying.
    delivery.enqueueAppWebhook(agent, TENANT_ID, "run.completed", { runId: "r1" }, false, false, "evt_no_hook");
    assert.equal(sql.exec<{ n: number }>("SELECT count(*) AS n FROM app_webhook_deliveries").one().n, 1);
    await delivery.deliverDueAppWebhooks(agent, Date.now() + 1_000, () => false);
    assert.equal(sql.exec<{ n: number }>("SELECT count(*) AS n FROM app_webhook_deliveries").one().n, 0, "row must be deleted when no endpoint exists");
    assert.equal(sentUrls.length, 0);

    // 2. Wildcard `*` endpoint does NOT receive opt-in `usage.tool_recorded`, and row is deleted cleanly.
    targets = [{ id: "wh_star", url: "https://hooks.example.com/star", events: ["*"], sealedSecret }];
    delivery.enqueueAppWebhook(agent, TENANT_ID, "usage.tool_recorded", { kind: "search", costUsd: 0.01 }, "server_errors", false, "evt_optin_skip");
    await delivery.deliverDueAppWebhooks(agent, Date.now() + 1_000, () => false);
    assert.equal(sql.exec<{ n: number }>("SELECT count(*) AS n FROM app_webhook_deliveries").one().n, 0, "unsubscribed opt-in row must be deleted cleanly");
    assert.equal(sentUrls.length, 0, "wildcard endpoint must not receive opt-in usage.tool_recorded");

    // 3. Explicit `usage.tool_recorded` endpoint receives it.
    targets = [
      { id: "wh_star", url: "https://hooks.example.com/star", events: ["*"], sealedSecret },
      { id: "wh_tool", url: "https://hooks.example.com/tool", events: ["usage.tool_recorded"], sealedSecret },
    ];
    delivery.enqueueAppWebhook(agent, TENANT_ID, "usage.tool_recorded", { kind: "search", costUsd: 0.02 }, "server_errors", false, "evt_optin_hit");
    await delivery.deliverDueAppWebhooks(agent, Date.now() + 1_000, () => false);
    assert.equal(sql.exec<{ n: number }>("SELECT count(*) AS n FROM app_webhook_deliveries").one().n, 0);
    assert.deepEqual(sentUrls, [{ url: "https://hooks.example.com/tool", event: "usage.tool_recorded" }]);
  });

  it("(c) outlivesAgent persists durably before deletionCloseSessions returns, with EVENTS_QUEUE and via TenantDO outbox without EVENTS_QUEUE", async (t) => {
    // Part 1: With EVENTS_QUEUE bound, deletionCloseSessions waits for EVENTS_QUEUE.send before returning,
    // and propagates failure instead of letting deletionWipe proceed.
    const queued: unknown[] = [];
    let releaseSend!: () => void;
    let sendCompleted = false;
    const fxQueue = makeAgent({
      destroying: true,
      env: {
        EVENTS_QUEUE: {
          send: async (msg: unknown) => {
            await new Promise<void>((resolve) => {
              releaseSend = resolve;
            });
            queued.push(msg);
            sendCompleted = true;
          },
        } as unknown as Env["EVENTS_QUEUE"],
      },
    });
    fxQueue.sql.exec(
      `INSERT INTO agent_deletion (id, tenant_id, agent_id, agent_key, instance_id, state, requested_at)
         VALUES (1, ?1, 'agt_1', 'agent-1', 'del_1', 'deleting', ?2)`,
      TENANT_ID,
      Date.now(),
    );
    (fxQueue.agent as unknown as Record<string, unknown>).abortRuns = async () => ({ cancelledRunIds: [] });
    (fxQueue.agent as unknown as Record<string, unknown>).ensurePiEngine = () => ({
      browserSessions: () => ({
        closeAll: async () => {
          delivery.enqueueAppWebhook(
            fxQueue.agent,
            TENANT_ID,
            "usage.tool_recorded",
            { kind: "browser", closedBy: "agent_delete", costUsd: 0.05 },
            "server_errors",
            false,
            "evt_outlive_q",
            true,
          );
        },
      }),
    });

    const closePromise = deletion.deletionCloseSessions(fxQueue.agent);
    await new Promise((r) => setTimeout(r, 15));
    assert.equal(sendCompleted, false, "deletionCloseSessions must wait until EVENTS_QUEUE.send completes");
    releaseSend();
    await closePromise;
    assert.equal(sendCompleted, true);
    assert.equal(queued.length, 1);
    assert.equal((queued[0] as { eventId: string }).eventId, "evt_outlive_q");

    // Failure case: if EVENTS_QUEUE.send rejects on every retry, deletionCloseSessions MUST reject.
    t.mock.method(console, "error", () => {});
    const fxFail = makeAgent({
      destroying: true,
      env: {
        EVENTS_QUEUE: {
          send: async () => {
            throw new Error("queue unavailable");
          },
        } as unknown as Env["EVENTS_QUEUE"],
      },
    });
    fxFail.sql.exec(
      `INSERT INTO agent_deletion (id, tenant_id, agent_id, agent_key, instance_id, state, requested_at)
         VALUES (1, ?1, 'agt_1', 'agent-1', 'del_2', 'deleting', ?2)`,
      TENANT_ID,
      Date.now(),
    );
    (fxFail.agent as unknown as Record<string, unknown>).abortRuns = async () => ({ cancelledRunIds: [] });
    (fxFail.agent as unknown as Record<string, unknown>).ensurePiEngine = () => ({
      browserSessions: () => ({
        closeAll: async () => {
          delivery.enqueueAppWebhook(
            fxFail.agent,
            TENANT_ID,
            "usage.tool_recorded",
            { kind: "browser", closedBy: "agent_delete", costUsd: 0.05 },
            "server_errors",
            false,
            "evt_outlive_fail",
            true,
          );
        },
      }),
    });
    await assert.rejects(deletion.deletionCloseSessions(fxFail.agent), /outliving webhook persist/);

    // Part 2: Without EVENTS_QUEUE (self-host), outlivesAgent persists to TenantDO outbox + arms TenantDO alarm
    // and retries transient 500s on the next alarm!
    let fetchCalls = 0;
    t.mock.method(globalThis, "fetch", async () => {
      fetchCalls++;
      return fetchCalls === 1 ? new Response("transient error", { status: 500 }) : new Response("ok", { status: 200 });
    });
    const sealedSecret = await sealSecret("whsec_selfhost_outlive", VAULT_SECRET);
    const tenantFx = makeTenant();
    (tenantFx.tenant as unknown as Record<string, unknown>).listEnabledWebhookTargets = async () => [
      { id: "wh_tool", url: "https://hooks.example.com/tool", events: ["usage.tool_recorded"], sealedSecret },
    ];
    const agentFx = makeAgent({
      destroying: true,
      env: {
        TENANT_DO: { idFromName: (n: string) => n, get: () => tenantFx.tenant } as unknown as Env["TENANT_DO"],
      },
    });
    agentFx.sql.exec(
      `INSERT INTO agent_deletion (id, tenant_id, agent_id, agent_key, instance_id, state, requested_at)
         VALUES (1, ?1, 'agt_1', 'agent-1', 'del_3', 'deleting', ?2)`,
      TENANT_ID,
      Date.now(),
    );
    (agentFx.agent as unknown as Record<string, unknown>).abortRuns = async () => ({ cancelledRunIds: [] });
    (agentFx.agent as unknown as Record<string, unknown>).ensurePiEngine = () => ({
      browserSessions: () => ({
        closeAll: async () => {
          delivery.enqueueAppWebhook(
            agentFx.agent,
            TENANT_ID,
            "usage.tool_recorded",
            { kind: "browser", closedBy: "agent_delete", costUsd: 0.07 },
            "server_errors",
            false,
            "evt_outlive_selfhost",
            true,
          );
        },
      }),
    });

    await deletion.deletionCloseSessions(agentFx.agent);
    // Before draining waitUntil, the row must already be durably persisted in TenantDO SQLite and alarm armed.
    const persisted = tenantFx.sql.exec<{ id: string; required: number }>(
      "SELECT id, required FROM tenant_webhook_deliveries WHERE id = 'evt_outlive_selfhost'",
    ).toArray();
    assert.equal(persisted.length, 1, "outliving event must be persisted to TenantDO outbox before deletionCloseSessions returns");
    assert.equal(persisted[0]!.required, 2, "server_errors policy must be preserved");
    assert.notEqual(tenantFx.getAlarm(), null, "TenantDO alarm must be armed before returning");

    // Fast-path drain hits 500 on attempt 1: row stays in TenantDO outbox with attempts=1 and future next_attempt_at.
    t.mock.method(console, "warn", () => {});
    await tenantFx.flushWaitUntil();
    assert.equal(fetchCalls, 1);
    const afterFirst = tenantFx.sql.exec<{ attempts: number; next_attempt_at: number }>(
      "SELECT attempts, next_attempt_at FROM tenant_webhook_deliveries WHERE id = 'evt_outlive_selfhost'",
    ).toArray();
    assert.equal(afterFirst.length, 1, "transient 500 must be retried, not dropped");
    assert.equal(afterFirst[0]!.attempts, 1);

    // Alarm fires at rescheduled time: attempt 2 returns 200 and deletes the row.
    const nextDue = await tenantCma.drainTenantWebhookOutbox(tenantFx.tenant, afterFirst[0]!.next_attempt_at + 1);
    assert.equal(fetchCalls, 2);
    assert.equal(nextDue, null);
    assert.equal(tenantFx.sql.exec<{ n: number }>("SELECT count(*) AS n FROM tenant_webhook_deliveries").one().n, 0);
  });
});

describe("Durable CMA webhooks (AgentDO + TenantDO outbox)", () => {
  it("(d) does NOT set cma_webhook_budget_reached if outbox insert fails, and commits both atomically on success", () => {
    // 1. Failing insert into app_webhook_deliveries must leave cma_webhook_budget_reached UNSET.
    const failFx = makeAgent({ agentKey: "cma_sesn_01ABC", failInsertTable: "app_webhook_deliveries" });
    failFx.sql.exec("INSERT INTO runs (id, status, session_budget_usd) VALUES ('run_b1', 'failed', 1.5)");
    assert.throws(
      () => events.raiseCmaSessionWebhooks(failFx.agent, "run_b1", "run_failed", { error: { code: "spend_limit_exceeded" } }),
      /injected SQL failure/,
    );
    const markerAfterFail = failFx.sql.exec<{ v: string }>(
      "SELECT v FROM runtime_kv WHERE k = 'cma_webhook_budget_reached'",
    ).toArray();
    assert.equal(markerAfterFail.length, 0, "cma_webhook_budget_reached must NOT be written when outbox insert fails");

    // 2. Successful insert commits BOTH the durable outbox row AND the dedupe marker synchronously.
    const okFx = makeAgent({ agentKey: "cma_sesn_01ABC" });
    okFx.sql.exec("INSERT INTO runs (id, status, session_budget_usd) VALUES ('run_b1', 'failed', 1.5)");
    events.raiseCmaSessionWebhooks(okFx.agent, "run_b1", "run_failed", { error: { code: "spend_limit_exceeded" } });
    const rows = okFx.sql.exec<{ message_json: string }>("SELECT message_json FROM app_webhook_deliveries").toArray();
    assert.equal(rows.length, 1);
    const parsed = JSON.parse(rows[0]!.message_json) as { kind: string; tenantId: string; events: Array<{ type: string; key?: string }> };
    assert.equal(parsed.kind, "cma_webhook_emit");
    assert.deepEqual(parsed.events.map((e) => e.type), ["session.budget_reached", "session.status_idled"]);
    assert.ok(parsed.events.every((e) => typeof e.key === "string" && e.key.length > 0), "events must carry stable retry keys");
    const marker = okFx.sql.exec<{ v: string }>("SELECT v FROM runtime_kv WHERE k = 'cma_webhook_budget_reached'").one();
    assert.equal(marker.v, "1.5");

    // 3. A second failure at the same budget deduplicates session.budget_reached and only queues session.status_idled.
    events.raiseCmaSessionWebhooks(okFx.agent, "run_b1", "run_failed", { error: { code: "spend_limit_exceeded" } });
    const rows2 = okFx.sql.exec<{ message_json: string }>("SELECT message_json FROM app_webhook_deliveries ORDER BY rowid ASC").toArray();
    assert.equal(rows2.length, 2);
    const second = JSON.parse(rows2[1]!.message_json) as { events: Array<{ type: string }> };
    assert.deepEqual(second.events.map((e) => e.type), ["session.status_idled"]);
  });

  it("queues AgentDO thread lifecycle CMA webhooks (session.thread_created, session.thread_idled) durably onto app_webhook_deliveries", async () => {
    const fx = makeAgent({ agentKey: "cma_sesn_01THREAD" });
    fx.sql.exec(
      "INSERT INTO children (id, child_agent_id, child_agent_key) VALUES ('sub_abc123', 'agt_child', 'child-key')",
    );

    // session.thread_created via raiseCmaThreadCreated
    engineRuns.raiseCmaThreadCreated(
      {
        host: {
          readConfigOrNull: () => fx.agent.readConfigOrNull(),
          enqueueCmaWebhooks: (tenantId: string, evs: Parameters<typeof delivery.enqueueCmaWebhooks>[2]) =>
            delivery.enqueueCmaWebhooks(fx.agent, tenantId, evs),
        },
      } as unknown as Parameters<typeof engineRuns.raiseCmaThreadCreated>[0],
      "sub_abc123",
    );

    // session.thread_idled via deliverChildRunSettled (must await alarm arm before returning)
    let alarmAwaited = false;
    (fx.agent as unknown as Record<string, unknown>).scheduleNextAlarm = async () => {
      await new Promise((r) => setTimeout(r, 10));
      alarmAwaited = true;
    };
    (fx.agent as unknown as Record<string, unknown>).ensurePiEngine = () => ({
      deliverSignal: async () => "delivered",
    });
    const outcome = await delegation.deliverChildRunSettled(fx.agent, {
      tenantId: TENANT_ID,
      parentTaskId: 1,
      runId: "run_child_1",
      childAgentId: "agt_child",
      status: "completed",
    });
    assert.equal(outcome, "delivered");
    assert.equal(alarmAwaited, true, "deliverChildRunSettled must await alarm arm before returning");

    const queued = fx.sql
      .exec<{ message_json: string }>("SELECT message_json FROM app_webhook_deliveries ORDER BY rowid ASC")
      .toArray()
      .map((r) => JSON.parse(r.message_json) as { kind: string; events: Array<{ type: string; extra?: { session_thread_id?: string } }> });
    assert.equal(queued.length, 2);
    assert.equal(queued[0]!.events[0]!.type, "session.thread_created");
    assert.equal(queued[0]!.events[0]!.extra?.session_thread_id, "sthr_abc123");
    assert.equal(queued[1]!.events[0]!.type, "session.thread_idled");
    assert.equal(queued[1]!.events[0]!.extra?.session_thread_id, "sthr_abc123");
  });

  it("(e) retries self-host (no EVENTS_QUEUE) CMA webhooks from TenantDO outbox on transient failure instead of dropping in waitUntil", async (t) => {
    const sentWebhookIds: string[] = [];
    let attempt = 0;
    t.mock.method(globalThis, "fetch", async (_input: RequestInfo, init?: RequestInit) => {
      attempt++;
      const headers = new Headers(init?.headers);
      sentWebhookIds.push(headers.get("webhook-id") ?? "");
      if (attempt === 1) return new Response("upstream down", { status: 503 });
      return new Response(null, { status: 204 });
    });
    t.mock.method(console, "warn", () => {});

    const fx = makeTenant();
    await fx.flushWaitUntil();
    const created = await cmaStore.createCmaWebhookEndpoint(fx.sql, VAULT_SECRET, {
      url: "https://hooks.example.com/cma",
      enabledEvents: ["agent.created", "vault_credential.refresh_failed"],
    });

    // Emit without EVENTS_QUEUE: must write to tenant_webhook_deliveries AND arm TENANT_WEBHOOK_OUTBOX_JOB BEFORE returning!
    const count = await tenantCma.emitCmaWebhooks(fx.tenant, [
      { type: "agent.created", id: "agent_selfhost_1", key: "stable-key-1" },
    ]);
    assert.equal(count, 1);

    const rowsBeforeDrain = fx.sql.exec<{ id: string; attempts: number }>(
      "SELECT id, attempts FROM tenant_webhook_deliveries",
    ).toArray();
    assert.equal(rowsBeforeDrain.length, 1, "CMA webhook must be persisted in TenantDO outbox before emitCmaWebhooks returns");
    const snap = fx.getWaitUntilSnapshot();
    assert.equal(snap?.rows, 1, "row must be persisted BEFORE waitUntil is called");
    assert.notEqual(snap?.alarm, null, "TenantDO alarm must be armed BEFORE waitUntil is called");
    assert.ok(fx.tenant.alarmJobs.get(TENANT_WEBHOOK_OUTBOX_JOB), "TENANT_WEBHOOK_OUTBOX_JOB must be scheduled");
    assert.notEqual(fx.getAlarm(), null, "TenantDO alarm must be armed before returning");

    // Fast-path drain runs attempt 1 -> HTTP 503 -> MUST reschedule, NOT drop!
    await fx.flushWaitUntil();
    assert.equal(attempt, 1);
    const rowsAfter503 = fx.sql.exec<{ id: string; attempts: number; next_attempt_at: number }>(
      "SELECT id, attempts, next_attempt_at FROM tenant_webhook_deliveries",
    ).toArray();
    assert.equal(rowsAfter503.length, 1, "failed CMA webhook must stay in TenantDO outbox for retry");
    assert.equal(rowsAfter503[0]!.attempts, 1);
    assert.ok(rowsAfter503[0]!.next_attempt_at > Date.now() - 100, "next_attempt_at must be backed off");
    assert.ok(fx.tenant.alarmJobs.get(TENANT_WEBHOOK_OUTBOX_JOB), "retry alarm job must stay armed");

    // Simulate DO alarm firing after backoff (even after an isolate restart): attempt 2 returns 204 and deletes row.
    const nextAt = await tenantCma.drainTenantWebhookOutbox(fx.tenant, rowsAfter503[0]!.next_attempt_at + 1);
    assert.equal(attempt, 2);
    assert.equal(nextAt, null);
    assert.equal(fx.sql.exec<{ n: number }>("SELECT count(*) AS n FROM tenant_webhook_deliveries").one().n, 0);
    assert.equal(sentWebhookIds[0], sentWebhookIds[1], "retries must keep the same Standard Webhooks webhook-id");

    // Delivery attempt 2 should be recorded as succeeded on the endpoint.
    const ep = cmaStore.getCmaWebhookEndpoint(fx.sql, created.endpoint.id);
    assert.equal(ep?.lastDelivery?.ok, true);
    assert.equal(ep?.lastDelivery?.attempt, 2);
    assert.equal(ep?.consecutiveFailures, 0);
  });

  it("awaits durable persistence for vault_credential.refresh_failed before refreshVaultCredential returns", async () => {
    const fx = makeTenant();
    await fx.flushWaitUntil();
    await cmaStore.createCmaWebhookEndpoint(fx.sql, VAULT_SECRET, {
      url: "https://hooks.example.com/cma-oauth",
      enabledEvents: ["vault_credential.refresh_failed"],
    });
    const secret = mintStandardWebhookSecret();
    const { sealSecretBound } = await import("../worker/src/crypto.ts");
    const { credentialAad } = await import("../worker/src/compat/vault-oauth.ts");
    const aad = credentialAad(TENANT_ID, "cma", "vcrd_1");
    const sealed = await sealSecretBound("tok_old", VAULT_SECRET, aad);
    const sealedRefresh = await sealSecretBound(secret, VAULT_SECRET, `${aad}:refresh`);

    const doc: Record<string, unknown> = {
      credential: {
        id: "vcrd_1",
        vault_id: "vlt_1",
        auth_type: "mcp_oauth",
        url_key: "https://mcp.example.com",
        mcp_server_url: "https://mcp.example.com",
        updated_at: 100,
        archived_at: null,
        sealed,
        oauth: {
          expires_at: 1,
          sealed_refresh: sealedRefresh,
          reauth_required_at: null,
          refresh: {
            token_endpoint: "https://auth.example.com/token",
            client_id: "cid",
            token_endpoint_auth: "client_secret_post",
          },
        },
      },
    };

    const res = await refreshVaultCredential(
      {
        env: fx.tenant.env,
        get: () => doc,
        cas: (_ns, _id, _expected, nextCred) => {
          doc.credential = nextCred;
          return true;
        },
        fetcher: (async () => new Response(JSON.stringify({ error: "invalid_grant" }), { status: 400 })) as unknown as Parameters<typeof refreshVaultCredential>[0]["fetcher"],
        onRefreshRefused: async (cred) => {
          await tenantCma.emitCmaWebhooks(fx.tenant, [
            { type: "vault_credential.refresh_failed", id: cred.id, extra: { vault_id: cred.vault_id } },
          ]);
        },
      },
      { facade: "cma", tenantId: TENANT_ID, credentialId: "vcrd_1", reason: "expiring" },
    );

    assert.equal(res.ok, false);
    assert.equal(res.code, "mcp_oauth_reauth_required");
    // Before returning, the event must ALREADY be durably persisted in TenantDO outbox with its alarm armed!
    const rows = fx.sql.exec<{ id: string }>("SELECT id FROM tenant_webhook_deliveries").toArray();
    assert.equal(rows.length, 1, "vault_credential.refresh_failed must be persisted before refreshVaultCredential returns");
    assert.notEqual(fx.getAlarm(), null, "TenantDO alarm must be armed before returning");
  });

  it("repairs lost TenantDO webhook outbox setAlarm on deduped repo-event retry (F2)", async (t) => {
    const deliveredIds: string[] = [];
    t.mock.method(globalThis, "fetch", async (input: RequestInfo, init?: RequestInit) => {
      if (String(input).includes("/repo")) deliveredIds.push(new Headers(init?.headers).get("x-camelrun-delivery") ?? "");
      return new Response(null, { status: 204 });
    });

    const fx = makeTenant();
    await fx.flushWaitUntil();
    const { createWebhook, listEnabledWebhookTargets } = await import("../worker/src/tenant/channels.ts");
    await createWebhook(fx.tenant, { url: "https://hooks.example.com/repo", events: ["repo.checkpoint"] });
    (fx.tenant as unknown as Record<string, unknown>).listEnabledWebhookTargets = () => listEnabledWebhookTargets(fx.tenant);
    (fx.tenant as unknown as Record<string, unknown>).recordWebhookDeliveries = async () => {};

    // F2: inject setAlarm failure after pushSync writes the job row, then verify deduped retry repairs the alarm.
    const origSetAlarm = fx.storage.setAlarm.bind(fx.storage);
    let failSetAlarm = true;
    fx.storage.setAlarm = async (at: number | Date) => {
      if (failSetAlarm) { failSetAlarm = false; throw new Error("injected setAlarm failure"); }
      return origSetAlarm(at);
    };

    const evt = {
      eventId: "evt_repo_chk_lin1_1_aaaaaaaaaaaa",
      eventType: "repo.checkpoint" as const,
      tenantId: TENANT_ID,
      lineage: "lin_1",
      createdAt: Date.now(),
      data: { lineage: "lin_1", tenantId: TENANT_ID, ref: "refs/heads/main", commit: "a".repeat(64), parentCommit: null, commitCount: 1, seq: 1, source: "api" as const, coalesced: false },
    };

    await assert.rejects(
      tenantRepoEvents.emitRepoEvents(fx.tenant, [evt], () => false, () => ({ id: TENANT_ID }), tenantCma.kickTenantWebhookOutbox),
      /injected setAlarm failure/,
    );
    assert.equal(fx.getAlarm(), null);
    assert.ok(fx.tenant.alarmJobs.get(TENANT_WEBHOOK_OUTBOX_JOB));

    const retryRes = await tenantRepoEvents.emitRepoEvents(
      fx.tenant, [evt], () => false, () => ({ id: TENANT_ID }), tenantCma.kickTenantWebhookOutbox,
    );
    assert.equal(retryRes.accepted, 1);
    assert.equal(retryRes.enqueued, 0);
    assert.notEqual(fx.getAlarm(), null);

    await fx.flushWaitUntil();
    assert.deepEqual(deliveredIds, [evt.eventId]);
    assert.equal(fx.sql.exec<{ n: number }>("SELECT count(*) AS n FROM tenant_webhook_deliveries").one().n, 0);
  });
});

describe("deferred webhook sender rollout", () => {
  it("keeps legacy target lookups delivering v2 until v3 creation and resumption are enabled", async t => {
    const { TenantDO } = await import("../worker/src/tenant-do.ts");
    const { createWebhook, updateWebhook } = await import("../worker/src/tenant/channels.ts");
    const { tenant } = makeTenant();
    const legacyLookup = () => TenantDO.prototype.listEnabledWebhookTargets.call(tenant as unknown as InstanceType<typeof TenantDO>);
    const url = "https://hooks.example.com/run";
    const old = await createWebhook(tenant, { url, events: ["run.completed"] });
    const modern = { url, events: ["session.dream_completed"], schemaVersion: "v3" };
    await assert.rejects(createWebhook(tenant, modern), { status: 503, code: "do_update_pending" });
    tenant.env.WEBHOOK_V3_SENDERS_READY = "true";
    const next = await createWebhook(tenant, modern);
    await updateWebhook(tenant, next.id, { enabled: false });
    delete tenant.env.WEBHOOK_V3_SENDERS_READY;
    await assert.rejects(updateWebhook(tenant, next.id, { enabled: true }), { status: 503, code: "do_update_pending" });
    assert.deepEqual((await legacyLookup()).map(h => h.id), [old.id]);

    // A legacy sender supplies no capability argument. Even the last allowed attempt must reach v2.
    const { agent, sql } = makeAgent({ env: { TENANT_DO: {
      idFromName: (n: string) => n, get: () => ({ listEnabledWebhookTargets: legacyLookup, recordWebhookDeliveries: async () => {} }),
    } as unknown as Env["TENANT_DO"] } });
    const sent = t.mock.method(globalThis, "fetch", async () => new Response(null, { status: 204 }));
    const event = { kind: "webhook", tenantId: TENANT_ID, eventType: "run.completed", eventId: "evt_old", createdAt: 1, payload: {} };
    sql.exec("INSERT INTO app_webhook_deliveries VALUES (?, ?, 0, ?, 0)", event.eventId, JSON.stringify(event), delivery.APP_WEBHOOK_MAX_ATTEMPTS - 1);
    await delivery.deliverDueAppWebhooks(agent, Date.now(), () => false);
    assert.equal(sent.mock.callCount(), 1);
    assert.equal(new Headers(sent.mock.calls[0]!.arguments[1]?.headers).get("x-camelrun-delivery"), event.eventId);
    assert.equal(sql.exec("SELECT * FROM app_webhook_deliveries").toArray().length, 0);
    tenant.env.WEBHOOK_V3_SENDERS_READY = "true";
    assert.equal((await updateWebhook(tenant, next.id, { enabled: true }))?.enabled, true);
  });

  for (const owner of ["agent", "tenant"] as const) {
    it(`${owner} outbox retains non-required deliveries beyond the retry cap during an update`, async t => {
      const start = Date.now();
      t.mock.timers.enable({ apis: ["Date"], now: start });
      const { apiError } = await import("../worker/src/lib/error-codes.ts");
      const { createWebhook, listEnabledWebhookTargets } = await import("../worker/src/tenant/channels.ts");
      const fx = makeTenant({ env: { WEBHOOK_V3_SENDERS_READY: "true" } });
      const url = "https://hooks.example.com/run";
      await createWebhook(fx.tenant, { url });
      await createWebhook(fx.tenant, { url, schemaVersion: "v3" });
      let pending = true;
      Object.assign(fx.tenant, { listEnabledWebhookTargets: async () => {
        if (pending) throw apiError("do_update_pending", "Updating");
        return listEnabledWebhookTargets(fx.tenant);
      } });
      const sent = t.mock.method(globalThis, "fetch", async () => new Response(null, { status: 204 }));
      const app = makeAgent({ env: fx.tenant.env });
      const event = { kind: "webhook" as const, tenantId: TENANT_ID, eventType: "run.completed", eventId: "evt_retry",
        createdAt: 1, payload: { agentId: "agt_1" } };
      const table = owner === "agent" ? "app_webhook_deliveries" : "tenant_webhook_deliveries";
      const sql = owner === "agent" ? app.sql : fx.sql;
      const cap = owner === "agent" ? delivery.APP_WEBHOOK_MAX_ATTEMPTS : tenantCma.TENANT_WEBHOOK_MAX_ATTEMPTS;
      const drain = (now: number) => owner === "agent"
        ? delivery.deliverDueAppWebhooks(app.agent, now, () => false)
        : tenantCma.drainTenantWebhookOutbox(fx.tenant, now);
      if (owner === "agent") {
        delivery.enqueueAppWebhook(app.agent, TENANT_ID, event.eventType, event.payload, false, false, event.eventId);
        await app.flushWaitUntil();
      } else {
        await tenantCma.enqueueWebhookDelivery(fx.tenant, event, false);
        await fx.flushWaitUntil();
      }
      const row = () => sql.exec<{ attempts: number; next_attempt_at: number }>(`SELECT attempts, next_attempt_at FROM ${table}`).one();
      assert.equal(row().attempts, 0);
      assert.ok(row().next_attempt_at > Date.now());
      sql.exec(`UPDATE ${table} SET attempts = ?`, cap - 1);
      let polls = 0;
      while (Date.now() < start + 24 * 60 * 60 * 1000) {
        const due = row().next_attempt_at;
        assert.ok(due > Date.now());
        t.mock.timers.setTime(due);
        await drain(due);
        assert.equal(row().attempts, cap - 1);
        polls++;
      }
      assert.ok(polls > cap);
      assert.equal(sent.mock.callCount(), 0);
      pending = false;
      t.mock.timers.setTime(row().next_attempt_at);
      await drain(Date.now());
      assert.equal(sql.exec(`SELECT * FROM ${table}`).toArray().length, 0);
      const data = sent.mock.calls.map(({ arguments: [, init] }) => {
        assert.equal(new Headers(init?.headers).get("x-camelrun-delivery"), event.eventId);
        return JSON.parse(String(init?.body)).data;
      });
      assert.deepEqual(data.sort((a, b) => Number(!!a.sessionId) - Number(!!b.sessionId)), [{ agentId: "agt_1" }, { sessionId: "agt_1" }]);

      // A receiver's HTTP 503 still consumes the last attempt.
      sent.mock.mockImplementation(async () => new Response(null, { status: 503 }));
      const dropped = t.mock.method(console, "error", () => {});
      const columns = owner === "agent" ? "" : ", created_at";
      const values = owner === "agent" ? "" : ", 1";
      sql.exec(`INSERT INTO ${table} (id, message_json, next_attempt_at, attempts, required${columns})
        VALUES (?, ?, 0, ?, 0${values})`, event.eventId, JSON.stringify(event), cap - 1);
      await drain(Date.now());
      assert.equal(sent.mock.callCount(), 4);
      assert.equal(sql.exec(`SELECT * FROM ${table}`).toArray().length, 0);
      assert.match(JSON.stringify(dropped.mock.calls.map(c => c.arguments)), /dropped after retries/);
    });
  }
});
