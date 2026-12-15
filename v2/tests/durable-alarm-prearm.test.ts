import { resolveRunLimits } from "../worker/src/lib/run-limits.ts";
import assert from "node:assert/strict";
import { workerHooks } from "./helpers/worker-hooks.ts";
import { test, type TestContext } from "node:test";
import { nodeSqlStorage } from "./helpers/node-sql.ts";
import type { Env } from "../worker/src/types.ts";
import type { Engine } from "../worker/src/pi/engine-context.ts";
import type { Agent } from "../worker/src/agent/context.ts";

const hooks = workerHooks();

const { CamelfsLineageDO } = await import("../worker/src/camelfs/lineage-do.ts");
const { TenantDO } = await import("../worker/src/tenant-do.ts");
const { AlarmJobs } = await import("../worker/src/lib/alarm-jobs.ts");
const { owe } = await import("../worker/src/pi/engine-billing.ts");
const { trackSubmissionSettlement } = await import("../worker/src/pi/engine-run-tracker.ts");
const { SETTLEMENT_OUTBOX_SCHEMA } = await import("../worker/src/pi/settlement-outbox.ts");
const { RUN_REPORT_SCHEMA } = await import("../worker/src/pi/run-report-outbox.ts");
const { PARENT_NOTIFY_SCHEMA, enqueueParentNotification } = await import("../worker/src/pi/parent-notify-outbox.ts");
const { queueRunReport, abortRuns } = await import("../worker/src/agent/runs.ts");
const { ensurePiEngine } = await import("../worker/src/agent/storage.ts");
const { MEMORY_SYNC_JOB } = await import("../worker/src/agent/shared.ts");
const { TENANT_COMPAT_TIMERS_JOB } = await import("../worker/src/tenant/shared.ts");
hooks.deregister();

function makeDoState(t: TestContext, existing?: { sql: SqlStorage & { db: import("node:sqlite").DatabaseSync }; kv: Map<string, unknown> }) {
  const sql = existing?.sql ?? nodeSqlStorage();
  if (!existing) t.after(() => sql.db.close());
  Object.defineProperty(sql, "databaseSize", { value: 0, writable: true, configurable: true });
  const kv = existing?.kv ?? new Map<string, unknown>();
  let alarmAt: number | null = null;
  let setAlarmCalls = 0;
  let deleteAlarmCalls = 0;
  const waited: Promise<unknown>[] = [];
  const storage = {
    sql,
    get: async (k: string) => kv.get(k),
    put: async (k: string, v: unknown) => { kv.set(k, v); },
    delete: async (k: string) => kv.delete(k),
    list: async ({ prefix }: { prefix?: string } = {}) =>
      new Map([...kv].filter(([k]) => !prefix || k.startsWith(prefix))),
    kv: {
      get: (k: string) => kv.get(k),
      put: (k: string, v: unknown) => kv.set(k, v),
      delete: (k: string) => kv.delete(k),
      list: () => kv,
    },
    getAlarm: async () => alarmAt,
    setAlarm: async (at: number) => {
      setAlarmCalls++;
      alarmAt = at;
    },
    deleteAlarm: async () => {
      deleteAlarmCalls++;
      alarmAt = null;
    },
    transactionSync<T>(fn: () => T): T {
      sql.db.exec("SAVEPOINT sync_tx");
      try {
        const res = fn();
        sql.db.exec("RELEASE sync_tx");
        return res;
      } catch (err) {
        sql.db.exec("ROLLBACK TO sync_tx");
        sql.db.exec("RELEASE sync_tx");
        throw err;
      }
    },
  };
  let gate: Promise<unknown> = Promise.resolve();
  const ctx = {
    storage,
    getWebSockets: () => [],
    blockConcurrencyWhile<T>(fn: () => Promise<T>): Promise<T> {
      const p = gate.then(fn);
      gate = p.catch(() => {});
      return p;
    },
    waitUntil(p: Promise<unknown>) {
      waited.push(p);
    },
  } as unknown as DurableObjectState;
  return {
    sql,
    kv,
    ctx,
    storage,
    waited,
    alarm: () => alarmAt,
    setAlarmValue: (v: number | null) => { alarmAt = v; },
    setAlarmCalls: () => setAlarmCalls,
    deleteAlarmCalls: () => deleteAlarmCalls,
    async drainWaitUntil() {
      while (waited.length > 0) {
        const batch = waited.splice(0);
        await Promise.allSettled(batch);
      }
    },
  };
}

test("CamelfsLineageDO pre-arms alarm before fast-path R2 flush so mid-flush eviction still wakes", async (t) => {
  const state = makeDoState(t);
  let r2PutStarted!: () => void;
  const r2PutEntered = new Promise<void>((resolve) => { r2PutStarted = resolve; });
  let alarmWhenPutStarted: number | null = null;
  let releasePut!: () => void;
  const putGate = new Promise<void>((resolve) => { releasePut = resolve; });
  const putKeys: string[] = [];

  const env = {
    CAMELFS_LINEAGE_DO: {},
    CAMELFS_CONTAINER_DO: {},
    TENANT_DO: {
      idFromName: (id: string) => id,
      get: () => ({
        admitAbuseStorage: async () => {},
        beginAbuseStorageWrites: async (objs: unknown[]) => objs.map((_, i) => `tok_${i}`),
        finishAbuseStorageWrites: async () => {},
        cancelAbuseStorageWrites: async () => {},
        beginAbuseStorageWrite: async () => "tok",
        finishAbuseStorageWrite: async () => {},
        cancelAbuseStorageWrite: async () => {},
        failAbuseStorageWrite: async () => {},
        recordAbuseStorageSize: async () => {},
      }),
    },
    CAMELFS_BUCKET: {
      put: async (key: string) => {
        alarmWhenPutStarted = state.alarm();
        putKeys.push(key);
        r2PutStarted();
        await putGate;
      },
    },
  } as unknown as Env;

  const lineage = new CamelfsLineageDO(state.ctx, env);
  const res = await lineage.createLineage({ lineage: "lin_prearm", tenantId: "tnt_1" });
  assert.ok(res.commit);

  // Wait until the background R2 put starts; at that moment the alarm must already be armed.
  await r2PutEntered;
  assert.ok(
    alarmWhenPutStarted !== null,
    "CamelfsLineageDO must pre-arm its alarm BEFORE starting R2 puts in triggerAsyncOutboxFlush",
  );
  assert.ok(putKeys.length > 0);
  // Release the R2 put so the test cleans up cleanly, and verify the drained safety-net alarm is cleared.
  releasePut();
  await state.drainWaitUntil();
  assert.equal(state.alarm(), null, "safety-net outbox alarm must be cleared once fast-path flush drains r2_outbox");
});

test("CamelfsLineageDO constructor arms recovery alarm on cold wake when r2_outbox is non-empty", async (t) => {
  const first = makeDoState(t);
  const uploaded: string[] = [];
  const env = {
    CAMELFS_LINEAGE_DO: {},
    CAMELFS_CONTAINER_DO: {},
    TENANT_DO: {
      idFromName: (id: string) => id,
      get: () => ({
        admitAbuseStorage: async () => {},
        beginAbuseStorageWrite: async () => "tok",
        finishAbuseStorageWrite: async () => {},
        cancelAbuseStorageWrite: async () => {},
        failAbuseStorageWrite: async () => {},
        recordAbuseStorageSize: async () => {},
      }),
    },
    CAMELFS_BUCKET: {
      put: async (key: string) => { uploaded.push(key); },
    },
  } as unknown as Env;

  // Initialize schema and seed an orphaned r2_outbox row with no platform alarm set (simulating prior eviction).
  const initial = new CamelfsLineageDO(first.ctx, env);
  assert.equal(first.alarm(), null);
  first.sql.exec(
    `INSERT INTO lineage_meta (id, lineage, tenant_id, default_ref, created_at) VALUES (1, 'lin_cold', 'tnt_1', 'refs/heads/main', 1)`,
  );
  first.sql.exec(
    `INSERT INTO r2_outbox (hash, kind, data, created_at) VALUES (?, 'blob', ?, ?)`,
    "a".repeat(64),
    new Uint8Array([1, 2, 3]),
    Date.now(),
  );
  assert.equal(first.alarm(), null, "before cold wake, no alarm is armed");
  void initial;

  // Cold wake: new DO instance over the same SQLite database, still with alarm === null.
  const second = makeDoState(t, { sql: first.sql, kv: first.kv });
  const woken = new CamelfsLineageDO(second.ctx, env);
  await second.drainWaitUntil();
  assert.ok(
    second.alarm() !== null,
    "CamelfsLineageDO constructor must arm recovery alarm on cold wake when r2_outbox has pending rows",
  );

  // Firing alarm() drains the orphaned row to R2.
  await woken.alarm();
  assert.equal(uploaded.length, 1);
  const remaining = Number(second.sql.exec<{ n: number }>(`SELECT COUNT(*) AS n FROM r2_outbox`).one().n);
  assert.equal(remaining, 0);
});

test("TenantDO calls alarmJobs.start() on cold wake to re-arm orphaned camelrun_alarm_jobs rows", async (t) => {
  const first = makeDoState(t);
  const env = {} as Env;
  const tenant1 = new TenantDO(first.ctx, env);
  await tenant1.initTenant({
    tenantId: "tnt_orphan",
    name: "orphan-test",
    keyId: "k1",
    keyPrefix: "k1",
    keyHash: "hash1",
  });
  await first.drainWaitUntil();

  // Simulate eviction after pushSync: write a pending job directly into camelrun_alarm_jobs while alarm is null.
  const jobs1 = new AlarmJobs(first.storage as unknown as DurableObjectStorage);
  const dueAt = Date.now() + 5_000;
  jobs1.pushSync({ id: TENANT_COMPAT_TIMERS_JOB, fn: TENANT_COMPAT_TIMERS_JOB, time: dueAt, retry: "retry" });
  assert.equal(first.alarm(), null, "platform alarm was lost before setAlarm completed");

  // Cold wake: construct a fresh TenantDO over the same SQLite database and invoke a read RPC.
  const second = makeDoState(t, { sql: first.sql, kv: first.kv });
  const tenant2 = new TenantDO(second.ctx, env);
  const profile = await tenant2.getProfile();
  assert.equal(profile?.id, "tnt_orphan");
  await second.drainWaitUntil();

  assert.equal(
    second.alarm(),
    dueAt,
    "TenantDO.ensureSql must call alarmJobs.start() on cold wake so orphaned jobs are re-armed",
  );
});

test("postponed jobs reuse an earlier wake across a restart and never run early", async (t) => {
  const state = makeDoState(t);
  let now = 10;
  const open = () => new AlarmJobs(state.ctx.storage, { now: () => now });
  const jobs = open();
  const job = { id: "delayed", fn: "f", time: 100 };
  await jobs.push(job);
  await jobs.push({ ...job, time: 200 });
  const restarted = open();
  await restarted.start();
  await restarted.rearm();
  assert.equal(restarted.dueAt(job.id), 200);
  assert.equal(state.alarm(), 100);
  assert.equal(state.setAlarmCalls(), 1);

  now = 100;
  state.setAlarmValue(null);
  restarted.noteAlarmFired();
  assert.deepEqual(await restarted.runDue(async () => assert.fail("early dispatch")), []);
  assert.equal(state.alarm(), 200);
  await restarted.push({ ...job, time: 150 });
  assert.equal(state.alarm(), 150);
  assert.equal(state.setAlarmCalls(), 3);
});

test("rearming during a dispatch preserves its deadman until the job finishes", async (t) => {
  const state = makeDoState(t);
  const jobs = new AlarmJobs(state.ctx.storage, { now: () => 100, deadmanMs: 10 });
  jobs.pushSync({ id: "due", fn: "f", time: 100 });
  jobs.noteAlarmFired();
  await jobs.runDue(async () => {
    await jobs.rearm();
    assert.equal(state.alarm(), 110);
    await jobs.push({ id: "later", fn: "f", time: 500 });
    assert.equal(state.alarm(), 110);
  });
  assert.equal(state.alarm(), 500);
  assert.equal(state.setAlarmCalls(), 2);
  assert.equal(state.deleteAlarmCalls(), 0);
});

test("TenantDO.alarm() running ensureSql inside a job does not delete the active deadman alarm", async (t) => {
  const first = makeDoState(t);
  const env = {} as Env;
  const tenant1 = new TenantDO(first.ctx, env);
  await tenant1.initTenant({
    tenantId: "tnt_deadman",
    name: "deadman-test",
    keyId: "k1",
    keyPrefix: "k1",
    keyHash: "hash1",
  });
  await first.drainWaitUntil();

  // Push a due compat_timers job, then cold-wake directly via alarm().
  const jobs1 = new AlarmJobs(first.storage as unknown as DurableObjectStorage);
  jobs1.pushSync({ id: TENANT_COMPAT_TIMERS_JOB, fn: TENANT_COMPAT_TIMERS_JOB, time: Date.now() - 10, retry: "retry" });

  const second = makeDoState(t, { sql: first.sql, kv: first.kv });
  const tenant2 = new TenantDO(second.ctx, env);
  await tenant2.alarm();
  await second.drainWaitUntil();
  // Deadman was set once by runDue, then cleared cleanly at the end of runDue after job completed (never deleted twice).
  assert.equal(second.setAlarmCalls(), 1);
  assert.equal(second.deleteAlarmCalls(), 1);
});

test("owe() pre-arms scheduleNextAlarm before flushSettlement so eviction mid-RPC leaves alarm armed", async (t) => {
  const state = makeDoState(t);
  state.sql.exec(SETTLEMENT_OUTBOX_SCHEMA);
  const order: string[] = [];
  let releaseRpc!: () => void;
  const rpcGate = new Promise<void>((resolve) => { releaseRpc = resolve; });
  let rpcEntered!: () => void;
  const rpcStarted = new Promise<void>((resolve) => { rpcEntered = resolve; });

  const engine = {
    activeBillingWork: new Set<Promise<unknown>>(),
    host: {
      ctx: state.ctx,
      env: {
        TENANT_DO: {
          idFromName: (id: string) => id,
          get: () => ({
            settleUsage: async () => {
              order.push("settleUsage");
              rpcEntered();
              await rpcGate;
            },
          }),
        },
      } as unknown as Env,
      isDestroying: () => false,
      readConfigOrNull: () => ({ tenantId: "tnt_owe" }),
      scheduleNextAlarm: async () => {
        order.push("scheduleNextAlarm");
      },
    },
  } as unknown as Engine;

  const work = owe(engine, {
    refId: "browser:sess_1",
    tenantId: "tnt_owe",
    kind: "browser",
    input: {
      model: "browser/chromium",
      inputTokens: 0,
      outputTokens: 0,
      cacheReadTokens: 0,
      vmMs: 0,
      costUsd: 0.03,
      note: "Browser session",
    },
  });

  await rpcStarted;
  // Even before TenantDO.settleUsage returns (simulating eviction mid-RPC), scheduleNextAlarm must have already run.
  assert.deepEqual(order, ["scheduleNextAlarm", "settleUsage"]);

  releaseRpc();
  await work;
  assert.deepEqual(order, ["scheduleNextAlarm", "settleUsage", "scheduleNextAlarm"]);

  // Verify scheduleNextAlarm failure is logged rather than silently swallowed.
  const errors: unknown[][] = [];
  t.mock.method(console, "error", (...args: unknown[]) => { errors.push(args); });
  (engine.host as { scheduleNextAlarm: () => Promise<void> }).scheduleNextAlarm = async () => {
    throw new Error("alarm storage down");
  };
  await owe(engine, {
    refId: "browser:sess_2",
    tenantId: "tnt_owe",
    kind: "browser",
    input: {
      model: "browser/chromium",
      inputTokens: 0,
      outputTokens: 0,
      cacheReadTokens: 0,
      vmMs: 0,
      costUsd: 0.01,
      note: "Browser session 2",
    },
  });
  assert.ok(errors.some((args) => args.some((a) => String(a).includes("alarm storage down"))));
});

test("queueRunReport pre-arms scheduleNextAlarm before flushRunReports so eviction mid-flush leaves alarm armed", async (t) => {
  const state = makeDoState(t);
  state.sql.exec(`CREATE TABLE config (id INTEGER PRIMARY KEY, config_json TEXT);
    CREATE TABLE runs (id TEXT PRIMARY KEY, batched_into TEXT, error_json TEXT, started_at INTEGER,
      ended_at INTEGER, config_hash TEXT, billing_model TEXT, usage_json TEXT, tool_calls_json TEXT, files_changed_json TEXT)`);
  state.sql.exec(RUN_REPORT_SCHEMA);
  state.sql.exec("INSERT INTO runs (id, batched_into, error_json) VALUES ('run_1', NULL, NULL)");

  const order: string[] = [];
  let flushEntered!: () => void;
  const flushStarted = new Promise<void>((resolve) => { flushEntered = resolve; });
  let releaseFlush!: () => void;
  const flushGate = new Promise<void>((resolve) => { releaseFlush = resolve; });

  const agent = {
    ctx: state.ctx,
    destroying: false,
    sqlReady: true,
    firstRunReportSeq: null,
    piEngine: null,
    scheduleNextAlarm: async () => {
      order.push("scheduleNextAlarm");
    },
    flushRunReports: async () => {
      order.push("flushRunReports");
      flushEntered();
      await flushGate;
    },
  } as unknown as Agent;

  queueRunReport(agent, "run_1", 1, "run_failed", Date.now(), { code: "model_error" });
  await flushStarted;
  assert.deepEqual(order, ["scheduleNextAlarm", "flushRunReports"]);
  releaseFlush();
  await state.drainWaitUntil();
});

test("abortRuns awaits scheduleNextAlarm for both parentNotificationsExist and keepQueued before returning", async (t) => {
  for (const scenario of ["parent-only", "keep-queued"] as const) {
    const state = makeDoState(t);
    state.sql.exec(PARENT_NOTIFY_SCHEMA);
    state.sql.exec("CREATE TABLE runs (id TEXT PRIMARY KEY, status TEXT, batched_into TEXT)");
    const alarmJobs = new AlarmJobs(state.storage as unknown as DurableObjectStorage);

    if (scenario === "parent-only") {
      enqueueParentNotification(state.sql, {
        runId: "run_child",
        parentTaskId: 1,
        parentAgentId: "agt_parent",
        tenantId: "tnt_1",
      });
    }

    let scheduleResolved = false;
    let releaseSchedule!: () => void;
    const scheduleGate = new Promise<void>((resolve) => { releaseSchedule = resolve; });
    let scheduleCalls = 0;

    const agent = {
      ctx: state.ctx,
      env: {} as Env,
      destroying: false,
      sqlReady: true,
      mayHaveParentNotifications: scenario === "parent-only",
      parentNotifyDrain: null,
      storageGeneration: 1,
      preRunHints: new Map<string, unknown>(),
      alarmJobs,
      ensureSql: () => {},
      ensurePiEngine: () => ({
        abortRuns: async () => ({ aborted: true as const, cancelledRunIds: [] }),
      }),
      scheduleNextAlarm: async () => {
        scheduleCalls++;
        await scheduleGate;
        scheduleResolved = true;
      },
      drainRunQueue: async () => {},
    } as unknown as Agent;

    const pendingAbort = abortRuns(agent, scenario === "keep-queued" ? { keepQueued: true } : {});
    // Give microtasks a chance to advance to scheduleNextAlarm.
    await Promise.resolve();
    await Promise.resolve();
    assert.equal(scheduleCalls, 1, `${scenario}: scheduleNextAlarm must be called`);
    assert.equal(scheduleResolved, false, `${scenario}: abortRuns must await scheduleNextAlarm before returning`);

    releaseSchedule();
    const res = await pendingAbort;
    assert.equal(res.aborted, true);
    assert.equal(scheduleResolved, true);
  }
});

test("onRunSettled writes MEMORY_SYNC_JOB via pushSync and logs rearm failures instead of swallowing", async (t) => {
  const state = makeDoState(t);
  state.sql.exec(`
    CREATE TABLE runs (id TEXT PRIMARY KEY, status TEXT, batched_into TEXT);
    CREATE TABLE runtime_kv (k TEXT PRIMARY KEY, v TEXT NOT NULL);
  `);
  state.sql.exec(
    `INSERT INTO runtime_kv (k, v) VALUES ('memory_mounts', ?)`,
    JSON.stringify([{ storeId: "ms_1", access: "read_write" }]),
  );

  // Force setAlarm to reject to verify errors are logged, not swallowed.
  state.storage.setAlarm = async () => {
    throw new Error("rearm boom");
  };
  const alarmJobs = new AlarmJobs(state.storage as unknown as DurableObjectStorage);
  const errors: unknown[][] = [];
  t.mock.method(console, "error", (...args: unknown[]) => { errors.push(args); });

  let capturedOnRunSettled: ((runId: string) => void) | undefined;
  const fakeEngine = {
    harness: { noteRunSettled: () => {} },
    browserSessions: () => ({ onRunSettled: async () => {} }),
  };

  const agent = {
    ctx: state.ctx,
    env: {} as Env,
    destroying: false,
    sqlReady: true,
    mayHaveParkedWaits: false,
    mayHaveParentNotifications: false,
    alarmJobs,
    piEngine: null,
    activeRunId: null,
    ensurePiEngine: () => fakeEngine,
    drainRunQueue: async () => {},
    readConfigOrNull: () => null,
    requireConfig: () => ({ id: "agt_1", tenantId: "tnt_1", key: "k", model: "mock/default" }),
    scheduleNextAlarm: async () => {},
    flushRunReports: async () => {},
    recordAndBroadcastEvent: () => 1,
    broadcastEphemeralEvent: () => {},
    recordTerminalRunAnalytics: () => {},
    enqueueAppWebhook: () => {},
    enqueueOutboundDelivery: async () => {},
    executeWorkflowInternal: async () => ({}),
  } as unknown as Agent;

  // Call ensurePiEngine to capture the real onRunSettled wired in agent/storage.ts.
  const engine = ensurePiEngine(agent);
  capturedOnRunSettled = (engine as unknown as { host: { onRunSettled?: (runId: string) => void } }).host.onRunSettled;
  assert.ok(capturedOnRunSettled, "onRunSettled must be wired on PiAgentEngine host");

  // Swap piEngine to stubbed harness/browserSessions for isolated invocation.
  agent.piEngine = fakeEngine as never;
  capturedOnRunSettled("run_mem");

  // Job must be durably written synchronously in SQLite even before waitUntil drains.
  assert.ok(alarmJobs.get(MEMORY_SYNC_JOB), "MEMORY_SYNC_JOB must be written synchronously via pushSync");

  await state.drainWaitUntil();
  assert.ok(
    errors.some((args) => args.some((a) => String(a).includes("rearm boom"))),
    `expected memory sync rearm error to be logged, got: ${JSON.stringify(errors)}`,
  );
});

test("watchActiveRun pre-arms scheduleNextAlarm before flushSettlement when PI_ACTIVE_JOB is gone", async (t) => {
  const state = makeDoState(t);
  state.sql.exec(SETTLEMENT_OUTBOX_SCHEMA);
  state.sql.exec(RUN_REPORT_SCHEMA);
  const alarmJobs = new AlarmJobs(state.storage as unknown as DurableObjectStorage);
  const order: string[] = [];

  let rpcEntered!: () => void;
  const rpcStarted = new Promise<void>((resolve) => { rpcEntered = resolve; });
  let releaseRpc!: () => void;
  const rpcGate = new Promise<void>((resolve) => { releaseRpc = resolve; });

  const engine = {
    activeTracker: null,
    harness: {
      isActive: () => false,
      isOpen: () => false,
      waitWhileActive: async () => ({ parked: false as const, result: { status: "done" as const, text: "done" } }),
    },
    historyEnabled: () => false,
    recordRunRepoCommit: async () => {},
    finishTrackedRun: (tracker: { runId: string }) => {
      order.push("finishTrackedRun");
      // Seed the settlement row just as finishTrackedRun does inside transactionSync.
      state.sql.exec(
        `INSERT INTO settlements (ref_id, tenant_id, kind, input_json, created_at, next_attempt_at, attempts)
         VALUES (?1, 'tnt_1', 'run', ?2, ?3, ?3, 0)`,
        `run:${tracker.runId}`,
        JSON.stringify({ model: "mock/default", inputTokens: 10, outputTokens: 5, cacheReadTokens: 0, vmMs: 0, costUsd: 0.01, note: "n" }),
        Date.now(),
      );
    },
    host: {
      ctx: state.ctx,
      env: {
        TENANT_DO: {
          idFromName: (id: string) => id,
          get: () => ({
            settleUsage: async () => {
              order.push("settleUsage");
              rpcEntered();
              await rpcGate;
            },
          }),
        },
      } as unknown as Env,
      alarmJobs,
      isDestroying: () => false,
      getConfig: () => ({ id: "agt_1", tenantId: "tnt_1", key: "k", model: "mock/default" }),
      readConfigOrNull: () => ({ id: "agt_1", tenantId: "tnt_1", key: "k", model: "mock/default" }),
      getActiveRunId: () => "run_watch",
      setActiveRunId: () => {},
      scheduleNextAlarm: async () => {
        order.push("scheduleNextAlarm");
      },
      onRunSettled: () => {
        order.push("onRunSettled");
        // Simulate MEMORY_SYNC_JOB pushSync during onRunSettled.
        alarmJobs.pushSync({ id: MEMORY_SYNC_JOB, fn: MEMORY_SYNC_JOB, time: Date.now() + 50, retry: "retry" });
      },
      notifyRunWaiters: () => {
        order.push("notifyRunWaiters");
      },
    },
  } as unknown as Engine;

  const tracker = {
    runId: "run_watch",
    startedAt: Date.now(),
    agentSegStartedAt: null,
    settled: false,
    settling: false,
    pausedForInput: false,
    aborted: false,
    slotAcquired: false,
    baselineEntryId: null,
    watchHandle: null,
    watchPromise: null,
    watchProcessing: null,
    accumulatedText: "done",
    outputSchema: null,
    outputSchemaRetries: undefined,
    spendLimitUsd: null,
    runLimits: resolveRunLimits({}),
    limitError: null,
    spendLimitError: null,
    delegatedCostUsd: 0,
    billingModel: "mock/default",
    usage: { inputTokens: 10, outputTokens: 5, costUsd: 0.01, vmMs: 0 },
    toolCalls: [],
    filesChanged: new Set<string>(),
  };

  const work = trackSubmissionSettlement(engine, tracker as never, false);
  await rpcStarted;
  // Before TenantDO.settleUsage completes (eviction window), camelrun:periodic must be persisted and armed.
  assert.deepEqual(order, ["finishTrackedRun", "settleUsage"]);
  assert.ok(alarmJobs.get("camelrun:periodic"), "camelrun:periodic must be persisted before settleUsage");
  assert.ok(state.alarm() !== null, "platform alarm must be armed before settleUsage");

  releaseRpc();
  await work;
  assert.deepEqual(order, [
    "finishTrackedRun",
    "settleUsage",
    "onRunSettled",
    "scheduleNextAlarm",
    "notifyRunWaiters",
  ]);
  // And the MEMORY_SYNC_JOB pushed during onRunSettled must already have armed the platform alarm before notifyRunWaiters!
  assert.ok(state.alarm() !== null, "MEMORY_SYNC_JOB alarm must be armed before notifyRunWaiters returns");
});
