import assert from "node:assert/strict";
import { registerHooks } from "node:module";
import { DatabaseSync, type SQLInputValue } from "node:sqlite";
import { after, describe, it, type TestContext } from "node:test";
import type { Env } from "../worker/src/types.ts";

/**
 * Discarded hedged VM boots (`CamelfsLineageDO.bootOrReuseVm`) are never inserted into `vms`, so
 * without a durable outbox (`pending_vm_destroys`), an isolate eviction mid-`waitUntil` or a
 * transient `destroyContainer` failure would leave an orphaned Cloudflare Container alive until its
 * idle timeout.
 */

const hooks = registerHooks({
  resolve(specifier, context, nextResolve) {
    if (specifier === "cloudflare:workers") {
      return {
        shortCircuit: true,
        url: `data:text/javascript,${encodeURIComponent(`
          export class DurableObject { constructor(ctx, env) { this.ctx = ctx; this.env = env; } }
          export class WorkerEntrypoint { constructor(ctx, env) { this.ctx = ctx; this.env = env; } }
          export class RpcTarget {}
        `)}`,
      };
    }
    if (specifier === "cloudflare:workflows") {
      return { shortCircuit: true, url: "data:text/javascript,export class NonRetryableError extends Error {}" };
    }
    return nextResolve(specifier, context);
  },
});
after(() => hooks.deregister());

const { CamelfsLineageDO } = await import("../worker/src/camelfs/lineage-do.ts");
const { ApiError } = await import("../worker/src/types.ts");
const { effectiveVmSize } = await import("../worker/src/lib/vm-size.ts");

function makeSqlStorage(db: DatabaseSync) {
  return {
    databaseSize: 0,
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
}

interface LineageHarness {
  db: DatabaseSync;
  kv: Map<string, unknown>;
  getAlarm: () => number | null;
  setAlarm: (at: number | null) => void;
  makeCtx: (opts?: { dropWaitUntil?: boolean }) => {
    ctx: DurableObjectState;
    flushWaitUntil: () => Promise<void>;
  };
}

function createLineageStorage(t: TestContext): LineageHarness {
  const db = new DatabaseSync(":memory:");
  t.after(() => db.close());
  const kv = new Map<string, unknown>();
  let alarmAt: number | null = null;
  const sql = makeSqlStorage(db);

  const makeCtx = (opts?: { dropWaitUntil?: boolean }) => {
    const pending = new Set<Promise<unknown>>();
    const storage = {
      sql,
      kv: {
        get: kv.get.bind(kv),
        put: kv.set.bind(kv),
        delete: kv.delete.bind(kv),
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
      waitUntil(p: Promise<unknown>) {
        if (opts?.dropWaitUntil) {
          // Simulate isolate eviction before background waitUntil work settles.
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

  return {
    db,
    kv,
    getAlarm: () => alarmAt,
    setAlarm: (at) => { alarmAt = at; },
    makeCtx,
  };
}

function makeFakeEnv(opts: {
  prestart: (vmId: string) => Promise<unknown>;
  destroy: (vmId: string) => Promise<void>;
  proxy?: (vmId: string, path: string) => Promise<{ status: number; text: string }>;
}): Env {
  const bucket = {
    put: async () => {},
    get: async () => null,
    head: async () => null,
  };
  return {
    CAMELFS_BUCKET: bucket,
    CAMELFS_LINEAGE_DO: {},
    TENANT_DO: {
      idFromName: (name: string) => name,
      get: () => ({
        assertAbuseAdmission: async () => {},
        admitAbuseVm: async () => ({ activeIdleTimeoutS: 0 }),
        finishAbuseVm: async () => {},
        admitAbuseStorage: async () => {},
        beginAbuseStorageWrite: async () => "",
        admitAbuseStorageWrite: async () => ({ reservationId: null }),
        commitAbuseStorageWrite: async () => {},
        cancelAbuseStorageWrites: async () => {},
      }),
    },
    CAMELFS_CONTAINER_DO: {
      idFromName: (vmId: string) => vmId,
      get: (vmId: string) => ({
        prestart: () => opts.prestart(vmId),
        destroyContainer: () => opts.destroy(vmId),
        proxy: (path: string) =>
          opts.proxy
            ? opts.proxy(vmId, path)
            : Promise.resolve({ status: 200, text: path === "/mount" ? JSON.stringify({ access: { rootUsers: true } }) : "{}" }),
      }),
    },
  } as unknown as Env;
}

describe("CamelfsLineageDO pending_vm_destroys durable retry", () => {
  it("records discarded hedged VM in pending_vm_destroys, survives eviction, retries on alarm with backoff, and deletes on success", async (t) => {
    const store = createLineageStorage(t);
    const prestartCalls: string[] = [];
    const destroyCalls: string[] = [];
    let destroyBehavior: "hang" | "fail" | "ok" = "hang";

    const env = makeFakeEnv({
      prestart: async (vmId) => {
        prestartCalls.push(vmId);
        if (prestartCalls.length === 1) {
          // Immediate stall causes startHedged to discard attempt 1 and retry with attempt 2.
          throw new ApiError(504, "container_port_timeout", "port 8080 not ready");
        }
        return {
          coldStarted: true,
          bootMs: 12,
          execReadyMs: 0,
          enteredAt: Date.now(),
          initMs: 1,
          egressKey: "",
          sizeKey: effectiveVmSize(null, {} as Env),
        };
      },
      destroy: async (vmId) => {
        destroyCalls.push(vmId);
        if (destroyBehavior === "hang") {
          return new Promise<void>(() => {});
        }
        if (destroyBehavior === "fail") {
          throw new Error("transient container RPC failure");
        }
      },
    });

    const isolate1 = store.makeCtx({ dropWaitUntil: true });
    const lineage1 = new CamelfsLineageDO(isolate1.ctx, env);
    await lineage1.createLineage({ lineage: "lin_hedge_durable", tenantId: "ten_1" });

    const booted = await lineage1.bootOrReuseVm({ lineage: "lin_hedge_durable", holder: "agt_1" });
    assert.equal(prestartCalls.length, 2, "startHedged should retry once after stalled first attempt");
    const discardedVmId = prestartCalls[0]!;
    const winnerVmId = prestartCalls[1]!;
    assert.equal(booted.vmId, winnerVmId);

    // Discarded VM is never inserted into `vms`, but IS durably recorded in `pending_vm_destroys` with an armed alarm.
    const vmRows = store.db.prepare("SELECT vm_id FROM vms WHERE vm_id = ?").all(discardedVmId);
    assert.equal(vmRows.length, 0);
    const pendingBefore = store.db
      .prepare("SELECT vm_id, attempts, created_at, next_attempt_at FROM pending_vm_destroys")
      .all() as Array<{ vm_id: string; attempts: number; created_at: number; next_attempt_at: number }>;
    assert.equal(pendingBefore.length, 1);
    assert.equal(pendingBefore[0]!.vm_id, discardedVmId);
    assert.equal(pendingBefore[0]!.attempts, 0);
    assert.ok(store.getAlarm() !== null && store.getAlarm()! <= pendingBefore[0]!.next_attempt_at, "alarm must be armed before waitUntil eviction");

    // Simulate DO eviction: construct a brand-new CamelfsLineageDO over the exact same SQLite DB.
    const isolate2 = store.makeCtx();
    const lineage2 = new CamelfsLineageDO(isolate2.ctx, env);

    // Make the pending destroy due and fail transiently on the first alarm retry.
    store.db.prepare("DELETE FROM vms").run();
    store.db.prepare("UPDATE pending_vm_destroys SET next_attempt_at = ? WHERE vm_id = ?").run(Date.now() - 10, discardedVmId);
    destroyBehavior = "fail";
    store.setAlarm(null);
    const beforeRetryCalls = destroyCalls.length;
    await lineage2.alarm();

    assert.equal(store.db.prepare("SELECT hash FROM r2_outbox").all().length, 0, "r2_outbox should be empty");
    assert.equal(destroyCalls.length, beforeRetryCalls + 1, "alarm must retry destroying discarded VM");
    assert.equal(destroyCalls.at(-1), discardedVmId);
    const pendingAfterFail = store.db
      .prepare("SELECT vm_id, attempts, next_attempt_at FROM pending_vm_destroys")
      .all() as Array<{ vm_id: string; attempts: number; next_attempt_at: number }>;
    assert.equal(pendingAfterFail.length, 1);
    assert.equal(pendingAfterFail[0]!.attempts, 1, "transient failure increments attempt count");
    assert.ok(pendingAfterFail[0]!.next_attempt_at > Date.now(), "transient failure schedules backoff");
    assert.ok(store.getAlarm() !== null && store.getAlarm()! <= pendingAfterFail[0]!.next_attempt_at, "alarm must be re-armed for pending_vm_destroys retry");

    // Next alarm succeeds and deletes the pending_vm_destroys row.
    store.db.prepare("UPDATE pending_vm_destroys SET next_attempt_at = ? WHERE vm_id = ?").run(Date.now() - 10, discardedVmId);
    destroyBehavior = "ok";
    await lineage2.alarm();

    assert.equal(destroyCalls.at(-1), discardedVmId);
    const pendingAfterSuccess = store.db.prepare("SELECT vm_id FROM pending_vm_destroys").all();
    assert.equal(pendingAfterSuccess.length, 0, "successful alarm destroy must delete pending_vm_destroys row");
  });

  it("deletes pending_vm_destroys row when destroyContainer reports 404/410 gone", async (t) => {
    const store = createLineageStorage(t);
    const env = makeFakeEnv({
      prestart: async () => ({}),
      destroy: async () => {
        throw new ApiError(404, "not_found", "container already gone");
      },
    });
    const isolate = store.makeCtx();
    const lineage = new CamelfsLineageDO(isolate.ctx, env);
    await lineage.createLineage({ lineage: "lin_gone", tenantId: "ten_1" });

    const now = Date.now();
    store.db
      .prepare("INSERT INTO pending_vm_destroys (vm_id, created_at, attempts, next_attempt_at) VALUES (?, ?, 0, ?)")
      .run("vm_already_gone", now, now - 1);

    await lineage.alarm();
    const remaining = store.db.prepare("SELECT vm_id FROM pending_vm_destroys").all();
    assert.equal(remaining.length, 0, "404 gone must clear pending_vm_destroys without retrying");
  });

  it("abandons pending_vm_destroys row past max attempts/age with structured log and removes it", async (t) => {
    const store = createLineageStorage(t);
    const env = makeFakeEnv({
      prestart: async () => ({}),
      destroy: async () => {
        throw new Error("persistent destroy error");
      },
    });
    const isolate = store.makeCtx();
    const lineage = new CamelfsLineageDO(isolate.ctx, env);
    await lineage.createLineage({ lineage: "lin_abandon", tenantId: "ten_1" });

    const now = Date.now();
    // Seed a row already past container idle TTL so the next failed attempt abandons it.
    store.db
      .prepare("INSERT INTO pending_vm_destroys (vm_id, created_at, attempts, next_attempt_at) VALUES (?, ?, 3, ?)")
      .run("vm_old_orphan", now - 15 * 60_000, now - 1);

    const warns: string[] = [];
    const origWarn = console.warn;
    console.warn = (...args: unknown[]) => {
      warns.push(args.map((a) => String(a)).join(" "));
    };
    try {
      await lineage.alarm();
    } finally {
      console.warn = origWarn;
    }

    const remaining = store.db.prepare("SELECT vm_id FROM pending_vm_destroys").all();
    assert.equal(remaining.length, 0, "abandoned row must be removed from pending_vm_destroys");
    const parsed = warns
      .map((line) => {
        try { return JSON.parse(line) as { event?: string; vmId?: string; attempts?: number }; }
        catch { return null; }
      })
      .find((obj) => obj?.event === "camelfs_pending_vm_destroy_abandoned");
    assert.ok(parsed, `expected camelfs_pending_vm_destroy_abandoned structured log, got: ${JSON.stringify(warns)}`);
    assert.equal(parsed.vmId, "vm_old_orphan");
    assert.equal(parsed.attempts, 4);
  });
});
