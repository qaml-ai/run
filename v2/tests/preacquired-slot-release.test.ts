import assert from "node:assert/strict";
import { registerHooks } from "node:module";
import { DatabaseSync, type SQLInputValue } from "node:sqlite";
import { after, describe, it, type TestContext } from "node:test";
import type { Agent } from "../worker/src/agent/context.ts";
import type { AgentConfig, Env } from "../worker/src/types.ts";

/**
 * Preacquired concurrency slot release hardening:
 *   1. Inside AgentDO, `releaseUnusedPreacquiredHint` records a durable `SLOT_RELEASE_JOB_FN`
 *      alarm job synchronously before attempting an eager release, surviving isolate eviction
 *      and transient TenantDO failures.
 *   2. On Worker error/refusal paths (`startPreparedRun`, `releasePreacquiredSlot`), slot release
 *      is awaited with a short bounded timeout and logs a structured warning on failure/timeout
 *      instead of silently dropping under `ctx.waitUntil`.
 */

const hooks = registerHooks({
  resolve(specifier, context, nextResolve) {
    if (specifier === "cloudflare:workflows") {
      return { shortCircuit: true, url: "data:text/javascript,export class NonRetryableError extends Error {}" };
    }
    if (specifier === "cloudflare:workers") {
      return {
        shortCircuit: true,
        url: `data:text/javascript,${encodeURIComponent(`
          export class WorkflowEntrypoint {}
          export class DurableObject { constructor(ctx, env) { this.ctx = ctx; this.env = env; } }
          export class WorkerEntrypoint { constructor(ctx, env) { this.ctx = ctx; this.env = env; } }
          export class RpcTarget {}
        `)}`,
      };
    }
    return nextResolve(specifier, context);
  },
});
after(() => hooks.deregister());

const { AgentDO } = await import("../worker/src/index.ts");
const { releaseUnusedPreacquiredHint } = await import("../worker/src/agent/runs.ts");
const { ensureSql } = await import("../worker/src/agent/storage.ts");
const { SLOT_RELEASE_JOB_FN } = await import("../worker/src/pi/agent-engine.ts");
const { releasePreacquiredSlot, startPreparedRun } = await import("../worker/src/agent-run-start.ts");
const { ApiError } = await import("../worker/src/types.ts");

function makeAgentStorage(t: TestContext) {
  const db = new DatabaseSync(":memory:");
  t.after(() => db.close());
  const kv = new Map<string, unknown>();
  let alarmAt: number | null = null;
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

  const makeCtx = (opts?: { dropWaitUntil?: boolean }) => {
    const pending = new Set<Promise<unknown>>();
    let gate: Promise<unknown> = Promise.resolve();
    const storage = {
      sql,
      get: async (k: string) => kv.get(k),
      put: async (k: string, v: unknown) => kv.set(k, v),
      list: async (o?: { prefix?: string }) =>
        new Map([...kv].filter(([k]) => !o?.prefix || k.startsWith(o.prefix))),
      kv: {
        get: kv.get.bind(kv),
        put: kv.set.bind(kv),
        delete: kv.delete.bind(kv),
        list: (o?: { prefix?: string }) =>
          [...kv.entries()].filter(([k]) => !o?.prefix || k.startsWith(o.prefix)),
      },
      getAlarm: async () => alarmAt,
      setAlarm: async (at: number) => { alarmAt = at; },
      deleteAlarm: async () => { alarmAt = null; },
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
    const ctx = {
      storage,
      getWebSockets: () => [],
      blockConcurrencyWhile<T>(fn: () => Promise<T>) {
        const p = gate.then(fn);
        gate = p.catch(() => {});
        return p;
      },
      waitUntil(p: Promise<unknown>) {
        if (opts?.dropWaitUntil) {
          void p.catch(() => {});
          return;
        }
        pending.add(p);
        void p.then(() => pending.delete(p), () => pending.delete(p));
      },
    } as unknown as DurableObjectState;
    return {
      ctx,
      flushWaitUntil: async () => {
        while (pending.size > 0) {
          await Promise.allSettled([...pending]);
        }
      },
    };
  };

  return { db, getAlarm: () => alarmAt, makeCtx };
}

function seedAgentConfig(agent: Agent, tenantId: string, agentId: string): void {
  ensureSql(agent);
  const cfg: AgentConfig = {
    id: agentId,
    tenantId,
    key: `key_${agentId}`,
    model: "mock/default",
    instructions: "",
    tools: [],
    mcpServers: [],
    builtins: [],
    queue: { mode: "each", windowMs: 0 },
    repoId: null,
    lineage: null,
    branch: "main",
    spendLimitUsd: 0,
    idleTtlSeconds: 0,
    dreaming: { enabled: false, idleSeconds: 3600 },
    engine: "pi",
    createdAt: Date.now(),
    updatedAt: Date.now(),
  };
  agent.ctx.storage.sql.exec(
    `INSERT OR REPLACE INTO config (id, config_json, updated_at) VALUES (1, ?1, ?2)`,
    JSON.stringify(cfg),
    Date.now(),
  );
}

describe("preacquired slot release hardening", () => {
  it("AgentDO releaseUnusedPreacquiredHint schedules SLOT_RELEASE_JOB_FN durably and retries via alarm after transient failure and eviction", async (t) => {
    const store = makeAgentStorage(t);
    const released: string[] = [];
    let failTenant = true;
    const env = {
      TENANT_DO: {
        idFromName: (name: string) => name,
        get: () => ({
          releaseSlot: async (runId: string) => {
            if (failTenant) throw new Error("tenant temporarily unreachable");
            released.push(runId);
            return { released: true };
          },
        }),
      },
    } as unknown as Env;

    const isolate1 = store.makeCtx();
    const agent1 = new AgentDO(isolate1.ctx, env) as unknown as Agent;
    seedAgentConfig(agent1, "ten_slot", "agt_slot");

    const runId = "run_preacq_durable";
    const jobId = `${SLOT_RELEASE_JOB_FN}:${runId}`;
    releaseUnusedPreacquiredHint(agent1, "ten_slot", { runId, preacquiredSlot: true });

    // Row is committed synchronously BEFORE waitUntil settles.
    const rowsBefore = store.db
      .prepare("SELECT id, fn, payload, retry FROM camelrun_alarm_jobs WHERE id = ?")
      .all(jobId) as Array<{ id: string; fn: string; payload: string; retry: string }>;
    assert.equal(rowsBefore.length, 1, "SLOT_RELEASE_JOB_FN must be persisted synchronously");
    assert.equal(rowsBefore[0]!.fn, SLOT_RELEASE_JOB_FN);
    assert.equal(rowsBefore[0]!.retry, "retry");
    assert.deepEqual(JSON.parse(rowsBefore[0]!.payload), { runId });

    // Eager release fails transiently -> job stays persisted and alarm remains armed.
    await isolate1.flushWaitUntil();
    assert.deepEqual(released, []);
    assert.ok(store.getAlarm() !== null, "alarm must remain armed after transient releaseSlot failure");
    const rowsAfterFail = store.db
      .prepare("SELECT id FROM camelrun_alarm_jobs WHERE id = ?")
      .all(jobId);
    assert.equal(rowsAfterFail.length, 1);

    // Simulate DO eviction: brand-new AgentDO over the same SQLite DB; TenantDO recovers.
    failTenant = false;
    store.db.prepare("UPDATE camelrun_alarm_jobs SET time = ? WHERE id = ?").run(Date.now() - 10, jobId);
    const isolate2 = store.makeCtx();
    const agent2 = new AgentDO(isolate2.ctx, env);
    await agent2.alarm();

    assert.deepEqual(released, [runId], "alarm() on fresh isolate must execute SLOT_RELEASE_JOB_FN");
    const rowsAfterAlarm = store.db
      .prepare("SELECT id FROM camelrun_alarm_jobs WHERE id = ?")
      .all(jobId);
    assert.equal(rowsAfterAlarm.length, 0, "completed SLOT_RELEASE_JOB_FN must be removed");
  });

  it("AgentDO releaseUnusedPreacquiredHint cancels SLOT_RELEASE_JOB_FN immediately when eager release succeeds", async (t) => {
    const store = makeAgentStorage(t);
    const released: string[] = [];
    const env = {
      TENANT_DO: {
        idFromName: (name: string) => name,
        get: () => ({
          releaseSlot: async (runId: string) => {
            released.push(runId);
            return { released: true };
          },
        }),
      },
    } as unknown as Env;

    const isolate = store.makeCtx();
    const agent = new AgentDO(isolate.ctx, env) as unknown as Agent;
    seedAgentConfig(agent, "ten_happy", "agt_happy");

    const runId = "run_preacq_happy";
    releaseUnusedPreacquiredHint(agent, "ten_happy", { runId, preacquiredSlot: true });
    await isolate.flushWaitUntil();

    assert.deepEqual(released, [runId]);
    const rows = store.db
      .prepare("SELECT id FROM camelrun_alarm_jobs WHERE id = ?")
      .all(`${SLOT_RELEASE_JOB_FN}:${runId}`);
    assert.equal(rows.length, 0, "eager success must cancel the fallback alarm job");
  });

  it("startPreparedRun awaits slot release on error even when waitUntil is dropped", async () => {
    let releaseCompleted = false;
    let waitUntilCalled = 0;
    const env = {
      TENANT_DO: {
        idFromName: (name: string) => name,
        get: () => ({
          releaseSlot: async (runId: string) => {
            assert.equal(runId, "run_err_1");
            await new Promise((r) => setTimeout(r, 25));
            releaseCompleted = true;
            return { released: true };
          },
        }),
      },
      AGENT_DO: {
        idFromName: (name: string) => name,
        get: () => ({}),
      },
    } as unknown as Env;

    const dropCtx = {
      waitUntil(_p: Promise<unknown>) {
        waitUntilCalled++;
      },
    };

    await assert.rejects(
      startPreparedRun(
        env,
        dropCtx,
        "ten_err",
        { agentId: "agt_err", slotAcquired: true },
        "run_err_1",
        async () => {
          throw new ApiError(400, "invalid_attachments", "bad attachment");
        },
      ),
      (err: { code?: string }) => err.code === "invalid_attachments",
    );

    assert.equal(releaseCompleted, true, "slot release must be awaited before startPreparedRun rejects");
    assert.equal(waitUntilCalled, 0, "error-path slot release must not rely on waitUntil");
  });

  it("startPreparedRun logs structured preacquired_slot_release_failed on TenantDO error without masking original error", async () => {
    const warns: string[] = [];
    const origWarn = console.warn;
    console.warn = (...args: unknown[]) => {
      warns.push(args.map((a) => String(a)).join(" "));
    };

    const env = {
      TENANT_DO: {
        idFromName: (name: string) => name,
        get: () => ({
          releaseSlot: async () => {
            throw new Error("tenant rpc unavailable");
          },
        }),
      },
      AGENT_DO: {
        idFromName: (name: string) => name,
        get: () => ({}),
      },
    } as unknown as Env;

    try {
      await assert.rejects(
        startPreparedRun(
          env,
          { waitUntil() {} },
          "ten_log",
          { agentId: "agt_log", slotAcquired: true },
          "run_err_log",
          async () => {
            throw new ApiError(400, "invalid_spend_limit", "bad spend limit");
          },
        ),
        (err: { code?: string }) => err.code === "invalid_spend_limit",
      );
    } finally {
      console.warn = origWarn;
    }

    const parsed = warns
      .map((line) => {
        try { return JSON.parse(line) as { event?: string; runId?: string; tenantId?: string; reason?: string; error?: { message?: string } }; }
        catch { return null; }
      })
      .find((obj) => obj?.event === "preacquired_slot_release_failed");
    assert.ok(parsed, `expected preacquired_slot_release_failed log, got: ${JSON.stringify(warns)}`);
    assert.equal(parsed.runId, "run_err_log");
    assert.equal(parsed.tenantId, "ten_log");
    assert.equal(parsed.reason, "start_run_failed");
    assert.match(parsed.error?.message ?? "", /tenant rpc unavailable/);
  });

  it("releasePreacquiredSlot bounds a hanging TenantDO call and logs DeadlineError", async () => {
    const warns: string[] = [];
    const origWarn = console.warn;
    console.warn = (...args: unknown[]) => {
      warns.push(args.map((a) => String(a)).join(" "));
    };

    const t0 = Date.now();
    let ok: boolean;
    try {
      ok = await releasePreacquiredSlot(
        { releaseSlot: () => new Promise<never>(() => {}) },
        "run_hung",
        { tenantId: "ten_hung", reason: "upsert_agent_failed" },
        50,
      );
    } finally {
      console.warn = origWarn;
    }

    const elapsed = Date.now() - t0;
    assert.equal(ok, false);
    assert.ok(elapsed < 1_000, `releasePreacquiredSlot took ${elapsed} ms past its 50 ms bound`);
    const parsed = warns
      .map((line) => {
        try { return JSON.parse(line) as { event?: string; runId?: string; reason?: string; error?: { name?: string } }; }
        catch { return null; }
      })
      .find((obj) => obj?.event === "preacquired_slot_release_failed");
    assert.ok(parsed, `expected preacquired_slot_release_failed log on timeout, got: ${JSON.stringify(warns)}`);
    assert.equal(parsed.runId, "run_hung");
    assert.equal(parsed.reason, "upsert_agent_failed");
    assert.equal(parsed.error?.name, "DeadlineError");
  });
});
