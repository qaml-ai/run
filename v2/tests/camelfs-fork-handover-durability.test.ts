import assert from "node:assert/strict";
import { registerHooks } from "node:module";
import { test, type TestContext } from "node:test";
import { nodeSqlStorage } from "./helpers/node-sql.ts";
import type { Env } from "../worker/src/types.ts";
import {
  encodeCommitBytes,
  encodeTreeBytes,
  hashObject,
  objectKey,
  type CommitObject,
  type ObjectKind,
  type TreeEntry,
} from "../worker/src/camelfs/objects.ts";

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

const { CamelfsLineageDO } = await import("../worker/src/camelfs/lineage-do.ts");
hooks.deregister();

type SqlHandle = SqlStorage & { db: import("node:sqlite").DatabaseSync };

interface DoStateHooks {
  id?: string;
  sql: SqlHandle;
  kv: Map<string, unknown>;
  alarmAt?: number | null;
  onKvPut?: (key: string, val: unknown) => void;
  onSetAlarm?: (at: number) => void | Promise<void>;
}

function makeDoState(t: TestContext, existing?: Partial<DoStateHooks>) {
  const sql = existing?.sql ?? nodeSqlStorage();
  if (!existing?.sql) t.after(() => sql.db.close());
  Object.defineProperty(sql, "databaseSize", { value: 0, writable: true, configurable: true });
  const kv = existing?.kv ?? new Map<string, unknown>();
  let alarmAt: number | null = existing?.alarmAt ?? null;
  let onKvPut = existing?.onKvPut;
  let onSetAlarm = existing?.onSetAlarm;
  const waited: Promise<unknown>[] = [];
  const idStr = existing?.id ?? "lin_do";
  const storage = {
    sql,
    get: async (k: string) => kv.get(k),
    put: async (k: string, v: unknown) => {
      onKvPut?.(k, v);
      kv.set(k, v);
    },
    delete: async (k: string) => kv.delete(k),
    list: async ({ prefix }: { prefix?: string } = {}) =>
      new Map([...kv].filter(([k]) => !prefix || k.startsWith(prefix))),
    kv: {
      get: (k: string) => kv.get(k),
      put: (k: string, v: unknown) => {
        onKvPut?.(k, v);
        kv.set(k, v);
      },
      delete: (k: string) => kv.delete(k),
      list: () => kv,
    },
    getAlarm: async () => alarmAt,
    setAlarm: async (at: number) => {
      await onSetAlarm?.(at);
      alarmAt = at;
    },
    deleteAlarm: async () => {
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
    id: { toString: () => idStr },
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
    id: idStr,
    sql,
    kv,
    ctx,
    storage,
    waited,
    alarm: () => alarmAt,
    setAlarmValue: (v: number | null) => {
      alarmAt = v;
    },
    setHooks(h: { onKvPut?: (k: string, v: unknown) => void; onSetAlarm?: (at: number) => void | Promise<void> }) {
      onKvPut = h.onKvPut;
      onSetAlarm = h.onSetAlarm;
    },
    async drainWaitUntil() {
      while (waited.length > 0) {
        const batch = waited.splice(0);
        await Promise.allSettled(batch);
      }
    },
  };
}

function toUint8Array(value: unknown): Uint8Array {
  if (typeof value === "string") return new TextEncoder().encode(value);
  if (value instanceof Uint8Array) return new Uint8Array(value);
  if (value instanceof ArrayBuffer) return new Uint8Array(value.slice(0));
  if (ArrayBuffer.isView(value)) {
    return new Uint8Array(value.buffer.slice(value.byteOffset, value.byteOffset + value.byteLength));
  }
  return new Uint8Array(0);
}

function makeFakeR2() {
  const objects = new Map<string, { data: Uint8Array; customMetadata?: Record<string, string> }>();
  let failPuts = false;
  let blockGets = false;
  let putAttempts = 0;
  let getCount = 0;
  let beforePut: ((key: string, data: Uint8Array, attempt: number) => Promise<void> | void) | undefined;

  const bucket = {
    put: async (key: string, value: unknown, options?: { customMetadata?: Record<string, string> }) => {
      const data = toUint8Array(value);
      const attempt = ++putAttempts;
      if (failPuts) {
        throw new Error(`fake R2 put disabled for ${key}`);
      }
      if (beforePut) {
        await beforePut(key, data, attempt);
      }
      objects.set(key, { data, customMetadata: options?.customMetadata });
      return { key, size: data.byteLength } as R2Object;
    },
    get: async (key: string) => {
      getCount++;
      if (blockGets) {
        throw new Error(`fake R2 get blocked for ${key}`);
      }
      const entry = objects.get(key);
      if (!entry) return null;
      return {
        key,
        size: entry.data.byteLength,
        customMetadata: entry.customMetadata,
        arrayBuffer: async () => entry.data.buffer.slice(entry.data.byteOffset, entry.data.byteOffset + entry.data.byteLength),
      } as unknown as R2ObjectBody;
    },
    head: async (key: string) => {
      const entry = objects.get(key);
      if (!entry) return null;
      return {
        key,
        size: entry.data.byteLength,
        customMetadata: entry.customMetadata,
      } as unknown as R2Object;
    },
    delete: async (keys: string | string[]) => {
      for (const k of Array.isArray(keys) ? keys : [keys]) {
        objects.delete(k);
      }
    },
  } as unknown as R2Bucket;

  return {
    bucket,
    objects,
    get failPuts() {
      return failPuts;
    },
    set failPuts(v: boolean) {
      failPuts = v;
    },
    get blockGets() {
      return blockGets;
    },
    set blockGets(v: boolean) {
      blockGets = v;
    },
    get putAttempts() {
      return putAttempts;
    },
    set putAttempts(v: number) {
      putAttempts = v;
    },
    get getCount() {
      return getCount;
    },
    setBeforePut(fn?: (key: string, data: Uint8Array, attempt: number) => Promise<void> | void) {
      beforePut = fn;
    },
  };
}

function makeFakeGcIndex() {
  const registeredByOwner = new Map<string, Set<string>>();
  const notedLineages: Array<{ tenantId: string; lineage: string }> = [];
  const backfilled: Array<{ objectId: string; lineage: string | null; tenantId: string | null; objects: number }> = [];

  const ns = {
    idFromName: (name: string) => name,
    get: () => ({
      register: async (owner: string, items: Array<{ hash: string; bytes?: number }>) => {
        let set = registeredByOwner.get(owner);
        if (!set) {
          set = new Set<string>();
          registeredByOwner.set(owner, set);
        }
        for (const it of items) set.add(it.hash);
        return { registered: items.length };
      },
      noteLineage: async (tenantId: string, lineage: string) => {
        notedLineages.push({ tenantId, lineage });
      },
      noteBackfilled: async (objectId: string, lineage: string | null, tenantId: string | null, objects: number) => {
        backfilled.push({ objectId, lineage, tenantId, objects });
      },
    }),
  };

  return { ns, registeredByOwner, notedLineages, backfilled };
}

function makeFakeTenantDo() {
  return {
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
      getAbuseStorageReconciliation: async () => ({ revision: 1, pending: false }),
      reconcileAbuseStorage: async () => true,
      recordAbuseStorageSize: async () => {},
    }),
  };
}

function makeCluster(t: TestContext) {
  const r2 = makeFakeR2();
  const gc = makeFakeGcIndex();
  const tenantDo = makeFakeTenantDo();

  type Entry = {
    name: string;
    state: ReturnType<typeof makeDoState>;
    instance: InstanceType<typeof CamelfsLineageDO>;
  };
  const instances = new Map<string, Entry>();
  let importInterceptor:
    | ((
        targetName: string,
        req: Parameters<InstanceType<typeof CamelfsLineageDO>["importPendingObjects"]>[0],
        proceed: () => Promise<{ imported: number }>,
      ) => Promise<{ imported: number }>)
    | undefined;

  const env = {} as Env;

  const createEntry = (name: string, existing?: Partial<DoStateHooks>): Entry => {
    const state = makeDoState(t, { ...existing, id: name });
    const instance = new CamelfsLineageDO(state.ctx, env);
    const entry = { name, state, instance };
    instances.set(name, entry);
    return entry;
  };

  const getOrCreate = (name: string): Entry => instances.get(name) ?? createEntry(name);

  Object.assign(env, {
    CAMELFS_BUCKET: r2.bucket,
    TENANT_DO: tenantDo,
    CAMELFS_OBJECT_INDEX_DO: gc.ns,
    CAMELFS_CONTAINER_DO: {},
    CAMELFS_LINEAGE_DO: {
      idFromName: (name: string) => ({ toString: () => name }),
      get: (id: { toString(): string }) => {
        const name = id.toString();
        return new Proxy(
          {},
          {
            get(_target, prop: string) {
              return async (...args: unknown[]) => {
                const entry = getOrCreate(name);
                if (prop === "importPendingObjects" && importInterceptor) {
                  const req = args[0] as Parameters<InstanceType<typeof CamelfsLineageDO>["importPendingObjects"]>[0];
                  return importInterceptor(name, req, () => entry.instance.importPendingObjects(req));
                }
                const fn = (entry.instance as unknown as Record<string, (...a: unknown[]) => unknown>)[prop];
                return fn.apply(entry.instance, args);
              };
            },
          },
        );
      },
    },
  });

  return {
    r2,
    gc,
    env,
    get(name: string): Entry {
      return getOrCreate(name);
    },
    reopen(name: string, opts?: { preserveAlarm?: boolean }): Entry {
      const prev = instances.get(name);
      assert.ok(prev, `cannot reopen unknown lineage ${name}`);
      return createEntry(name, {
        sql: prev.state.sql,
        kv: prev.state.kv,
        alarmAt: opts?.preserveAlarm === false ? null : prev.state.alarm(),
      });
    },
    setImportInterceptor(fn?: typeof importInterceptor) {
      importInterceptor = fn;
    },
  };
}

function snapshotOutbox(sql: SqlHandle): Map<string, { kind: ObjectKind; data: Uint8Array }> {
  const rows = sql
    .exec(`SELECT hash, kind, data FROM r2_outbox`)
    .toArray() as unknown as Array<{ hash: string; kind: ObjectKind; data: Uint8Array }>;
  const map = new Map<string, { kind: ObjectKind; data: Uint8Array }>();
  for (const r of rows) {
    map.set(r.hash, { kind: r.kind, data: new Uint8Array(r.data) });
  }
  return map;
}

async function verifyAllInR2(
  r2: ReturnType<typeof makeFakeR2>,
  expected: Map<string, { kind: ObjectKind; data: Uint8Array }>,
): Promise<void> {
  assert.ok(expected.size > 0, "expected map must be non-empty");
  for (const [hash, spec] of expected) {
    const obj = r2.objects.get(objectKey(hash));
    assert.ok(obj, `missing object ${hash} (${spec.kind}) in R2`);
    assert.equal(obj.customMetadata?.kind, spec.kind, `wrong customMetadata.kind for ${hash}`);
    assert.equal(await hashObject(spec.kind, obj.data), hash, `corrupt R2 bytes for ${hash}`);
  }
}

async function fireAlarm(entry: {
  state: ReturnType<typeof makeDoState>;
  instance: InstanceType<typeof CamelfsLineageDO>;
}): Promise<void> {
  // Cloudflare's DO runtime clears the active alarm before invoking alarm().
  entry.state.setAlarmValue(null);
  await entry.instance.alarm();
}

async function drainAlarms(entry: {
  state: ReturnType<typeof makeDoState>;
  instance: InstanceType<typeof CamelfsLineageDO>;
}): Promise<number> {
  let ticks = 0;
  for (let i = 0; i < 64; i++) {
    const status = await entry.instance.outboxStatus();
    if (status.pending === 0) return ticks;
    await fireAlarm(entry);
    ticks++;
  }
  assert.fail("alarm() failed to drain r2_outbox within 64 ticks");
}

function makeBulkPuts(prefix: string, count: number) {
  return Array.from({ length: count }, (_, i) => ({
    path: `${prefix}/f-${i}.txt`,
    content: `${prefix}-body-${i}`,
  }));
}

test("finishForkImport arms alarm BEFORE kv.put(open:false) with zero premature R2 puts, and aborts cleanly if setAlarm throws", async (t) => {
  const cluster = makeCluster(t);
  cluster.r2.failPuts = true;

  const src = cluster.get("lin_order_src");
  await src.instance.createLineage({ lineage: "lin_order_src", tenantId: "tnt_1" });
  await src.instance.write({ ref: "refs/heads/main", puts: makeBulkPuts("order", 120) });
  await src.state.drainWaitUntil();

  cluster.r2.failPuts = false;
  cluster.r2.putAttempts = 0;

  for (const shallow of [false, true]) {
    const tgtName = shallow ? "lin_order_shallow" : "lin_order_plain";
    const tgt = cluster.get(tgtName);
    const events: string[] = [];
    tgt.state.setHooks({
      onSetAlarm: () => {
        events.push("setAlarm");
      },
      onKvPut: (k, v) => {
        if (k === "fork_parent") {
          const meta = v as { open?: boolean };
          events.push(meta.open === false ? "kvPut:fork_parent:closed" : "kvPut:fork_parent:open");
        }
      },
    });

    await src.instance.forkLineage({ tenantId: "tnt_1", targetLineage: tgtName, shallow });
    await tgt.state.drainWaitUntil();

    assert.equal(cluster.r2.putAttempts, 0, `${tgtName}: zero target R2 puts before/at fork return`);
    assert.equal(cluster.r2.objects.size, 0, `${tgtName}: R2 remains empty at fork return`);
    assert.ok((await tgt.instance.outboxStatus()).pending > 100, `${tgtName}: target outbox holds handed-over objects`);
    assert.ok(tgt.state.alarm() !== null, `${tgtName}: target alarm must be armed at fork return`);

    const alarmIdx = events.indexOf("setAlarm");
    const closedIdx = events.indexOf("kvPut:fork_parent:closed");
    assert.ok(alarmIdx !== -1, `${tgtName}: setAlarm must be called`);
    assert.ok(closedIdx !== -1, `${tgtName}: fork_parent must be closed`);
    assert.ok(alarmIdx < closedIdx, `${tgtName}: alarm must be armed BEFORE kv.put(open:false) (${JSON.stringify(events)})`);
  }

  // If setAlarm throws during finishForkImport, handover never closes and forkLineage deletes target.
  const srcOutboxBefore = (await src.instance.outboxStatus()).pending;
  const failTgt = cluster.get("lin_order_fail_alarm");
  let sawClosed = false;
  failTgt.state.setHooks({
    onSetAlarm: async () => {
      throw new Error("alarm storage unavailable");
    },
    onKvPut: (k, v) => {
      if (k === "fork_parent" && (v as { open?: boolean }).open === false) sawClosed = true;
    },
  });

  await assert.rejects(
    () => src.instance.forkLineage({ tenantId: "tnt_1", targetLineage: "lin_order_fail_alarm" }),
    /alarm storage unavailable/,
  );
  assert.equal(sawClosed, false, "handover must not close when armAlarmNoLaterThan fails");
  assert.equal(failTgt.state.kv.get("fork_parent"), undefined, "failed target lineage must be deleted");
  assert.equal((await src.instance.outboxStatus()).pending, srcOutboxBefore, "source outbox untouched");
});

test("mid-flush failure (put throws on batch 3) and mid-put eviction (put hung on batch 2) lose zero objects", async (t) => {
  const cluster = makeCluster(t);
  cluster.r2.failPuts = true;

  const src = cluster.get("lin_flush_src");
  await src.instance.createLineage({ lineage: "lin_flush_src", tenantId: "tnt_1" });
  await src.instance.write({ ref: "refs/heads/main", puts: makeBulkPuts("flush", 150) });
  await src.state.drainWaitUntil();
  const expected = snapshotOutbox(src.state.sql);
  assert.ok(expected.size >= 153);

  // 1. Throw mid-batch 3 (put attempt #40; batches are 18 objects -> batches 1 & 2 = 36 objects succeed first).
  cluster.r2.failPuts = false;
  await src.instance.forkLineage({ tenantId: "tnt_1", targetLineage: "lin_flush_throw" });
  const tgt = cluster.get("lin_flush_throw");
  assert.equal(cluster.r2.objects.size, 0);

  cluster.r2.putAttempts = 0;
  cluster.r2.setBeforePut((_key, _data, attempt) => {
    if (attempt === 40) throw new Error("injected R2 failure on batch 3");
  });

  const beforeFailMs = Date.now();
  assert.ok(tgt.state.alarm() !== null, "alarm must already be armed before alarm() runs");
  await fireAlarm(tgt);

  // Batches 1 and 2 (36 rows) deleted from outbox; all batch 3 rows (even puts #37..#39) stayed in r2_outbox.
  const remainingAfterFail = (await tgt.instance.outboxStatus()).pending;
  assert.equal(remainingAfterFail, expected.size - 36, "only completed batches 1-2 may be removed from outbox");
  assert.ok(
    (tgt.state.alarm() ?? 0) >= beforeFailMs + 4_500,
    `failed flush alarm must re-arm at OUTBOX_RETRY_MS (~5000ms), got ${(tgt.state.alarm() ?? 0) - beforeFailMs}`,
  );

  // Evict & reopen DO over the same sql/kv, clear the failure, and drain completely.
  cluster.r2.setBeforePut(undefined);
  const wokenTgt = cluster.reopen("lin_flush_throw");
  await wokenTgt.state.drainWaitUntil();
  await drainAlarms(wokenTgt);

  assert.equal((await wokenTgt.instance.outboxStatus()).pending, 0);
  await verifyAllInR2(cluster.r2, expected);

  // 2. Eviction while batch 2's put hangs forever (never reaches transactionSync(DELETE)): cold wake recovers all.
  cluster.r2.objects.clear();
  cluster.r2.putAttempts = 0;
  await src.instance.forkLineage({ tenantId: "tnt_1", targetLineage: "lin_flush_hang" });
  const tgtHang = cluster.get("lin_flush_hang");

  let releaseHang!: () => void;
  const hangGate = new Promise<void>((r) => {
    releaseHang = r;
  });
  let batch2Entered!: () => void;
  const onBatch2 = new Promise<void>((r) => {
    batch2Entered = r;
  });
  t.after(() => releaseHang());

  cluster.r2.setBeforePut(async (_key, _data, attempt) => {
    if (attempt >= 19) {
      batch2Entered();
      await hangGate;
    }
  });

  // Start alarm() without awaiting (it stalls in batch 2 after batch 1's 18 rows deleted).
  tgtHang.state.setAlarmValue(null);
  const stalledAlarm = tgtHang.instance.alarm().catch(() => {});
  await onBatch2;

  assert.equal(
    (await tgtHang.instance.outboxStatus()).pending,
    expected.size - 18,
    "batch 1 deleted; batch 2 rows remain in SQLite before DELETE commits",
  );

  // Cold wake DO over the same SQLite/kv with alarm lost (null): constructor must re-arm recovery alarm.
  cluster.r2.setBeforePut(undefined);
  const coldWoken = cluster.reopen("lin_flush_hang", { preserveAlarm: false });
  await coldWoken.state.drainWaitUntil();
  assert.ok(coldWoken.state.alarm() !== null, "constructor must arm recovery alarm when r2_outbox is non-empty");
  assert.equal((await coldWoken.instance.outboxStatus()).pending, expected.size - 18);

  await drainAlarms(coldWoken);
  assert.equal((await coldWoken.instance.outboxStatus()).pending, 0);
  await verifyAllInR2(cluster.r2, expected);

  releaseHang();
  await stalledAlarm;
});

test("crash between importPendingObjects and finishForkImport, and source killed mid-fork (no catch runs), lose nothing", async (t) => {
  const cluster = makeCluster(t);

  // 1. Crash between importPendingObjects and finishForkImport.
  const blobData = new TextEncoder().encode("imported-blob-body");
  const blobHash = await hashObject("blob", blobData);
  const treeEntries: TreeEntry[] = [
    { path: "imp.txt", type: "file", size: blobData.byteLength, mode: 0o644, hash: blobHash },
  ];
  const treeData = encodeTreeBytes(treeEntries);
  const treeHash = await hashObject("tree", treeData);
  const commitObj: CommitObject = {
    tree: treeHash,
    parents: [],
    author: "tester",
    message: "imported commit",
    createdAt: Date.now(),
  };
  const commitData = encodeCommitBytes(commitObj);
  const commitHash = await hashObject("commit", commitData);

  const partial = cluster.get("lin_mid_import_tgt");
  await partial.instance.createLineage({
    lineage: "lin_mid_import_tgt",
    tenantId: "tnt_1",
    initialCommit: commitHash,
    initialTree: treeHash,
    initialCommitObj: commitObj,
    initialTreeEntries: treeEntries,
    forkedFrom: "lin_mid_import_src",
  });
  await partial.instance.importPendingObjects({
    from: "lin_mid_import_src",
    tenantId: "tnt_1",
    objects: [
      { hash: blobHash, kind: "blob", data: blobData },
      { hash: treeHash, kind: "tree", data: treeData },
      { hash: commitHash, kind: "commit", data: commitData },
    ],
  });
  await partial.state.drainWaitUntil();
  assert.equal(cluster.r2.objects.size, 0, "importPendingObjects must not flush to R2 before finishForkImport");

  // Reopen target before finishForkImport (simulating eviction mid-handover).
  const reopenedPartial = cluster.reopen("lin_mid_import_tgt", { preserveAlarm: false });
  await reopenedPartial.state.drainWaitUntil();
  assert.equal((reopenedPartial.state.kv.get("fork_parent") as { open?: boolean }).open, true);
  assert.equal((await reopenedPartial.instance.read({ path: "imp.txt", bypassCache: true })).content, "imported-blob-body");
  assert.equal((await reopenedPartial.instance.outboxStatus()).pending, 3);

  // 2. Source killed mid-fork (hang page 2 of importPendingObjects so source's catch NEVER runs).
  cluster.r2.failPuts = true;
  const src = cluster.get("lin_kill_src");
  await src.instance.createLineage({ lineage: "lin_kill_src", tenantId: "tnt_1" });
  await src.instance.write({ ref: "refs/heads/main", puts: makeBulkPuts("p1", 1250) });
  await src.instance.write({ ref: "refs/heads/main", puts: makeBulkPuts("p2", 1250) });
  await src.state.drainWaitUntil();

  const srcExpected = snapshotOutbox(src.state.sql);
  assert.ok(srcExpected.size > 2000, `expected >2000 outbox rows for multi-page handover, got ${srcExpected.size}`);
  cluster.r2.failPuts = false;

  let importCalls = 0;
  let page2Entered!: () => void;
  const onPage2 = new Promise<void>((r) => {
    page2Entered = r;
  });
  let releasePage2!: () => void;
  const page2Gate = new Promise<void>((r) => {
    releasePage2 = r;
  });
  t.after(() => releasePage2());

  cluster.setImportInterceptor(async (_targetName, _req, proceed) => {
    importCalls++;
    if (importCalls === 1) return proceed();
    page2Entered();
    await page2Gate;
    return proceed();
  });

  // Start fork without awaiting; it freezes inside page 2 (so catch deleteLineage never executes).
  const killedFork = src.instance.forkLineage({ tenantId: "tnt_1", targetLineage: "lin_kill_tgt" }).catch(() => {});
  await onPage2;
  cluster.setImportInterceptor(undefined);

  const orphanedTgt = cluster.get("lin_kill_tgt");
  assert.equal((orphanedTgt.state.kv.get("fork_parent") as { open?: boolean }).open, true);
  assert.equal(cluster.r2.objects.size, 0, "orphaned target must not have touched R2");

  // Reopen killed source over its SQLite with lost alarm: all source objects remain and drain completely.
  const wokenSrc = cluster.reopen("lin_kill_src", { preserveAlarm: false });
  await wokenSrc.state.drainWaitUntil();
  assert.equal((await wokenSrc.instance.outboxStatus()).pending, srcExpected.size);
  assert.ok(wokenSrc.state.alarm() !== null, "cold-woken source must arm recovery alarm");

  await drainAlarms(wokenSrc);
  assert.equal((await wokenSrc.instance.outboxStatus()).pending, 0);
  await verifyAllInR2(cluster.r2, srcExpected);

  releasePage2();
  await killedFork;
});

test("source deleted immediately after fork: target cold-wakes, serves history/parent/bypassCache while R2 is held, and drains every object", async (t) => {
  const cluster = makeCluster(t);
  cluster.r2.failPuts = true;

  const src = cluster.get("lin_src_del");
  await src.instance.createLineage({ lineage: "lin_src_del", tenantId: "tnt_1" });
  const c1 = await src.instance.write({
    ref: "refs/heads/main",
    message: "commit-one",
    puts: [
      { path: "old.txt", content: "parent-only-content" },
      { path: "shared.txt", content: "v1" },
    ],
  });
  const c2 = await src.instance.write({
    ref: "refs/heads/main",
    message: "commit-two",
    puts: [{ path: "shared.txt", content: "v2" }, ...makeBulkPuts("bulk", 120)],
    deletes: ["old.txt"],
  });
  await src.state.drainWaitUntil();

  const expected = snapshotOutbox(src.state.sql);
  assert.ok(expected.size >= 127);

  cluster.r2.failPuts = false;
  cluster.r2.blockGets = true;

  const forked = await src.instance.forkLineage({ tenantId: "tnt_1", targetLineage: "lin_tgt_survives" });
  assert.equal(forked.commit, c2.commit);
  assert.equal(cluster.r2.objects.size, 0);
  assert.equal((await cluster.get("lin_tgt_survives").instance.outboxStatus()).pending, expected.size);

  // Immediately delete source lineage (drops its r2_outbox, meta_objects, hot_blobs).
  await src.instance.deleteLineage();
  assert.equal((await src.instance.outboxStatus()).pending, 0);

  // Cold-wake target over same sql/kv while R2 is completely empty & gets are blocked.
  const wokenTgt = cluster.reopen("lin_tgt_survives");
  await wokenTgt.state.drainWaitUntil();

  assert.equal((await wokenTgt.instance.read({ path: "shared.txt" })).content, "v2");
  assert.equal((await wokenTgt.instance.read({ path: "shared.txt", bypassCache: true })).content, "v2");
  assert.equal((await wokenTgt.instance.read({ path: "bulk/f-119.txt", bypassCache: true })).content, "bulk-body-119");
  assert.equal((await wokenTgt.instance.read({ at: c1.commit, path: "old.txt" })).content, "parent-only-content");
  assert.equal((await wokenTgt.instance.read({ at: c1.commit, path: "old.txt", bypassCache: true })).content, "parent-only-content");

  const hist = await wokenTgt.instance.history({ limit: 10 });
  assert.deepEqual(
    hist.commits.map((c) => c.commit).slice(0, 2),
    [c2.commit, c1.commit],
    "history must return handed-over parent commits without hitting R2",
  );

  const oldBlobHash = await hashObject("blob", new TextEncoder().encode("parent-only-content"));
  const owned = await wokenTgt.instance.readOwnedBlob(oldBlobHash);
  assert.equal(owned.owned, true);
  assert.equal(new TextDecoder().decode(owned.data), "parent-only-content");

  // Unblock R2 and drain completely via alarm ticks.
  cluster.r2.blockGets = false;
  await drainAlarms(wokenTgt);
  assert.equal((await wokenTgt.instance.outboxStatus()).pending, 0);
  await verifyAllInR2(cluster.r2, expected);
});

test("bypassCache read and grep serve unflushed blobs on a non-fork lineage, then read from R2 after flush", async (t) => {
  const cluster = makeCluster(t);
  cluster.r2.failPuts = true;

  const lin = cluster.get("lin_nonfork");
  await lin.instance.createLineage({ lineage: "lin_nonfork", tenantId: "tnt_1" });
  await lin.instance.write({
    ref: "refs/heads/main",
    puts: [{ path: "note.txt", content: "unflushed-nonfork-secret" }],
  });
  await lin.state.drainWaitUntil();
  assert.equal(cluster.r2.objects.size, 0);

  cluster.r2.failPuts = false;
  cluster.r2.blockGets = true;

  const readBefore = await lin.instance.read({ path: "note.txt", bypassCache: true });
  assert.equal(readBefore.content, "unflushed-nonfork-secret");

  const grepBefore = await lin.instance.grep({ pattern: "nonfork-secret", bypassCache: true });
  assert.equal(grepBefore.matches.length, 1);
  assert.equal(grepBefore.matches[0]!.path, "note.txt");

  // Once flushed to R2, bypassCache read falls through to R2 (does not serve hot_blobs).
  cluster.r2.blockGets = false;
  await lin.instance.outboxStatus({ flush: true });
  assert.equal((await lin.instance.outboxStatus()).pending, 0);

  const getsBefore = cluster.r2.getCount;
  const readAfter = await lin.instance.read({ path: "note.txt", bypassCache: true });
  assert.equal(readAfter.content, "unflushed-nonfork-secret");
  assert.equal(cluster.r2.getCount, getsBefore + 1, "bypassCache must hit R2 once outbox is flushed");
});

test("GC backfill on a fork target before R2 flush walks handed-over history without skipping commits", async (t) => {
  const cluster = makeCluster(t);
  cluster.r2.failPuts = true;

  const src = cluster.get("lin_gc_src");
  const initRes = await src.instance.createLineage({ lineage: "lin_gc_src", tenantId: "tnt_gc" });
  const c1 = await src.instance.write({
    ref: "refs/heads/main",
    puts: [{ path: "a.txt", content: "alpha" }],
  });
  const c2 = await src.instance.write({
    ref: "refs/heads/main",
    puts: [{ path: "b.txt", content: "beta" }, ...makeBulkPuts("gc", 120)],
  });
  await src.state.drainWaitUntil();

  cluster.r2.failPuts = false;
  cluster.r2.blockGets = true;
  await src.instance.forkLineage({ tenantId: "tnt_gc", targetLineage: "lin_gc_tgt" });

  const tgt = cluster.get("lin_gc_tgt");
  assert.equal(cluster.r2.objects.size, 0);

  let stepRes: Awaited<ReturnType<typeof tgt.instance.gcBackfillStep>>;
  do {
    stepRes = await tgt.instance.gcBackfillStep();
  } while (!stepRes.done);

  assert.equal(stepRes.skipped, 0, "GC backfill must not skip handed-over commits or trees before flush");
  const owners = cluster.gc.registeredByOwner.get("tnt_gc");
  assert.ok(owners, "tnt_gc must have registered backfill objects");
  assert.ok(owners.has(initRes.commit), "initial commit registered");
  assert.ok(owners.has(c1.commit), "parent commit c1 registered");
  assert.ok(owners.has(c1.tree), "parent tree c1 registered");
  assert.ok(owners.has(c2.commit), "head commit c2 registered");
  assert.ok(owners.has(c2.tree), "head tree c2 registered");
  assert.ok(owners.has(await hashObject("blob", new TextEncoder().encode("alpha"))), "parent blob registered");
  assert.ok(owners.has(await hashObject("blob", new TextEncoder().encode("beta"))), "head blob registered");
});

test("default-tenant fork into tenant with >100 unflushed objects succeeds for plain and shallow forks while tenant guards hold", async (t) => {
  const cluster = makeCluster(t);
  cluster.r2.failPuts = true;

  const src = cluster.get("lin_def_src");
  await src.instance.createLineage({ lineage: "lin_def_src", tenantId: "default" });
  const c1 = await src.instance.write({
    ref: "refs/heads/main",
    puts: [{ path: "template.txt", content: "from-default-parent" }],
  });
  await src.instance.write({
    ref: "refs/heads/main",
    puts: [{ path: "app.txt", content: "from-default-head" }, ...makeBulkPuts("tpl", 120)],
  });
  await src.state.drainWaitUntil();
  const expected = snapshotOutbox(src.state.sql);
  assert.ok(expected.size > 100);

  cluster.r2.failPuts = false;
  cluster.r2.blockGets = true;

  // Plain default -> tnt_a fork with >100 unflushed objects
  await src.instance.forkLineage({ tenantId: "tnt_a", targetLineage: "lin_def_plain" });
  const plainTgt = cluster.get("lin_def_plain");
  assert.equal(cluster.r2.objects.size, 0);
  assert.equal((await plainTgt.instance.outboxStatus()).pending, expected.size);
  assert.equal((await plainTgt.instance.read({ at: c1.commit, path: "template.txt" })).content, "from-default-parent");
  assert.equal((await plainTgt.instance.read({ path: "app.txt", bypassCache: true })).content, "from-default-head");
  assert.ok((await plainTgt.instance.history({ limit: 10 })).commits.some((c) => c.commit === c1.commit));

  // Shallow default -> tnt_a fork with >100 unflushed objects + idempotent retry
  const sh1 = await src.instance.forkLineageShallow({ tenantId: "tnt_a", targetLineage: "lin_def_shallow" });
  const sh2 = await src.instance.forkLineageShallow({ tenantId: "tnt_a", targetLineage: "lin_def_shallow" });
  assert.deepEqual(sh2, sh1);
  const shallowTgt = cluster.get("lin_def_shallow");
  assert.equal((await shallowTgt.instance.read({ path: "app.txt" })).content, "from-default-head");
  assert.equal((await shallowTgt.instance.history({ limit: 10 })).commits.length, 1);
  assert.ok((await shallowTgt.instance.outboxStatus()).pending > 100);

  // Tenant guard negative checks on open handovers:
  const intruderBlob = new TextEncoder().encode("intruder");
  const intruderHash = await hashObject("blob", intruderBlob);
  const intruderObj = { hash: intruderHash, kind: "blob" as const, data: intruderBlob };

  // (a) default -> tnt_a target accepts ONLY req.tenantId === "default", refuses "tnt_a" and "tnt_b".
  const defOpen = cluster.get("lin_def_guard");
  await defOpen.instance.createLineage({
    lineage: "lin_def_guard",
    tenantId: "tnt_a",
    forkedFrom: "lin_def_src",
    forkedFromTenantId: "default",
  });
  for (const badTenant of ["tnt_a", "tnt_b"]) {
    await assert.rejects(
      () => defOpen.instance.importPendingObjects({ from: "lin_def_src", tenantId: badTenant, objects: [intruderObj] }),
      (err: { code?: string; status?: number }) => err.status === 403 && err.code === "fork_import_refused",
    );
  }

  // (b) tnt_a -> tnt_a target refuses req.tenantId === "default" and "tnt_b".
  const sameOpen = cluster.get("lin_same_guard");
  await sameOpen.instance.createLineage({
    lineage: "lin_same_guard",
    tenantId: "tnt_a",
    forkedFrom: "lin_a_src",
  });
  for (const badTenant of ["default", "tnt_b"]) {
    await assert.rejects(
      () => sameOpen.instance.importPendingObjects({ from: "lin_a_src", tenantId: badTenant, objects: [intruderObj] }),
      (err: { code?: string; status?: number }) => err.status === 403 && err.code === "fork_import_refused",
    );
  }

  // Cross-tenant non-default createLineage handover is refused.
  await assert.rejects(
    () =>
      cluster.get("lin_cross_refused").instance.createLineage({
        lineage: "lin_cross_refused",
        tenantId: "tnt_a",
        forkedFrom: "lin_b_src",
        forkedFromTenantId: "tnt_b",
      }),
    (err: { code?: string; status?: number }) => err.status === 403 && err.code === "fork_cross_tenant_refused",
  );

  // Drain plain default -> tnt_a fork to R2 and verify GC ownership under tnt_a.
  cluster.r2.blockGets = false;
  await drainAlarms(plainTgt);
  assert.equal((await plainTgt.instance.outboxStatus()).pending, 0);
  await verifyAllInR2(cluster.r2, expected);
  assert.ok(cluster.gc.registeredByOwner.get("tnt_a")?.has(c1.commit));
});

test("outbox fallbacks in getCommitFast, getTreeFast, and gcBackfillStep serve uncached ancestor objects before R2 flush", async (t) => {
  const cluster = makeCluster(t);
  cluster.r2.failPuts = true;

  const src = cluster.get("lin_outbox_fallback_src");
  const initRes = await src.instance.createLineage({ lineage: "lin_outbox_fallback_src", tenantId: "tnt_fb" });
  const c1 = await src.instance.write({
    ref: "refs/heads/main",
    puts: [{ path: "old.txt", content: "ancestor-body" }],
  });
  const c2 = await src.instance.write({
    ref: "refs/heads/main",
    puts: [{ path: "head.txt", content: "head-body" }, ...makeBulkPuts("fb", 120)],
    deletes: ["old.txt"],
  });
  await src.state.drainWaitUntil();

  cluster.r2.failPuts = false;
  cluster.r2.blockGets = true;
  await src.instance.forkLineage({ tenantId: "tnt_fb", targetLineage: "lin_outbox_fallback_tgt" });

  // Simulate a pre-fix forked DO where ancestor commits/trees exist only in r2_outbox (missing from meta_objects).
  const tgt = cluster.get("lin_outbox_fallback_tgt");
  tgt.state.sql.exec(
    `DELETE FROM meta_objects WHERE hash IN (?, ?, ?, ?)`,
    initRes.commit,
    initRes.tree,
    c1.commit,
    c1.tree,
  );
  tgt.state.sql.exec(`DELETE FROM commit_index WHERE hash != ?`, c2.commit);

  const hist = await tgt.instance.history({ limit: 10 });
  assert.deepEqual(hist.commits.map((c) => c.commit), [c2.commit, c1.commit, initRes.commit]);
  const lsC1 = await tgt.instance.ls({ at: c1.commit, recursive: true });
  assert.deepEqual(lsC1.entries.map((e) => e.path), ["old.txt"]);
  assert.equal((await tgt.instance.read({ at: c1.commit, path: "old.txt", bypassCache: true })).content, "ancestor-body");

  // Re-clear meta_objects for c1/init so gcBackfillStep exercises its own r2_outbox fallback too.
  tgt.state.sql.exec(
    `DELETE FROM meta_objects WHERE hash IN (?, ?, ?, ?)`,
    initRes.commit,
    initRes.tree,
    c1.commit,
    c1.tree,
  );
  let stepRes: Awaited<ReturnType<typeof tgt.instance.gcBackfillStep>>;
  do {
    stepRes = await tgt.instance.gcBackfillStep();
  } while (!stepRes.done);
  assert.equal(stepRes.skipped, 0);
  const owners = cluster.gc.registeredByOwner.get("tnt_fb");
  assert.ok(owners?.has(c1.commit));
  assert.ok(owners?.has(c1.tree));
  assert.ok(owners?.has(await hashObject("blob", new TextEncoder().encode("ancestor-body"))));
});
