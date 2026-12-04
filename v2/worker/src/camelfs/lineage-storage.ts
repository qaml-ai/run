import { getTenantStub } from "../tenant-do.ts";
import { abuseMeteredBucket } from "../abuse-storage.ts";
import { ApiError } from "../types.ts";
import {
  encodeCommitBytes,
  encodeTreeBytes,
  getCommit,
  getObject,
  getTree,
  hashObject,
  objectKey,
  putObjectsParallel,
  type CommitObject,
  type ObjectKind,
  type TreeEntry,
} from "./objects.ts";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import { lineageFailure, restoreLineageFailure, type LineageRuntime } from "./lineage-do.ts";
import { LineageRowSchema, RefRowSchema, VmRowSchema, initLineageSchema, type LineageRow, type RefRow, type VmRow } from "./lineage-sql.ts";

export const HOT_BLOB_MAX_BYTES = 256 * 1024;
// A failed async outbox flush retries from the alarm after this delay.
export const OUTBOX_RETRY_MS = 5_000;

// Storage maintenance. Everything in hot_blobs, meta_objects and exec_receipts is a cache or a
// receipt reconstructible from (or no longer needed after) R2, so the DO SQLite file must never
// reach the 10 GB cap: a busy repo commits a whole tree JSON per write_file and a blob per
// changed file. Budgets are per lineage; rows still pending in r2_outbox are never pruned.
const HOT_BLOBS_BUDGET_BYTES = 1024 * 1024 * 1024;
const META_OBJECTS_BUDGET_BYTES = 512 * 1024 * 1024;
const EXEC_RECEIPTS_TTL_MS = 24 * 60 * 60_000;
const VM_ROWS_TTL_MS = 7 * 24 * 60 * 60_000;
const MAINTENANCE_INTERVAL_MS = 15 * 60_000;
// Below this file size no byte sums are computed at all (the common small lineage).
const MAINTENANCE_SUM_MIN_BYTES = 256 * 1024 * 1024;
const MAINTENANCE_MAX_DELETES_PER_RUN = 5_000;
const STORAGE_WARN_BYTES = 5 * 1024 * 1024 * 1024;
const STORAGE_ERROR_BYTES = 8 * 1024 * 1024 * 1024;
const OutboxRow = Schema.Struct({
  hash: Schema.String,
  kind: Schema.Literals(["blob", "tree", "commit"]),
  data: Schema.Unknown,
});

const LAST_MAINTENANCE_KEY = "camelfs:lastMaintenanceAt";
const REF_COLUMNS = "name, commit_hash, tree_hash, updated_at, lease_holder, lease_epoch, lease_expires_at";

// Parsed trees kept on the DO instance. Trees are content-addressed and immutable, so a cached
// parse is always correct; the bound keeps a few recent trees (the ref head and the one before it
// absorb nearly every read/ls/grep) instead of parsing the whole tree JSON per call.
const TREE_CACHE_MAX_TREES = 4;
// Bounded by serialized size, not entry count: a parsed tree costs several times its JSON, and a
// write builds a second full array, so a few huge trees would peak near the 128 MB isolate limit.
const TREE_CACHE_MAX_BYTES = 24 * 1024 * 1024;
const TREE_CACHE_MAX_TREE_BYTES = 8 * 1024 * 1024;
const TREE_ENTRY_EST_BYTES = 160;
interface CachedTree {
  entries: TreeEntry[];
  bytes: number;
}

export interface CamelFsLineageStorageStats {
  lineage: string;
  databaseSizeBytes: number;
  hotBlobs: { rows: number; bytes: number; budgetBytes: number };
  metaObjects: { rows: number; bytes: number; budgetBytes: number };
  execReceipts: { rows: number };
  vms: { rows: number; running: number };
  commitIndex: { rows: number };
  outboxPending: number;
  lastMaintenanceAt: number;
  warnBytes: number;
  errorBytes: number;
}

/**
 * A tree every mount can hold: no file or symlink has a descendant. The daemon refuses to mount anything else
 * (`invalid_tree`), so a head that broke this would stop every later boot of the ref.
 */
function assertMountableTree(entries: TreeEntry[]): void {
  const leaves = new Set(entries.filter((e) => e.type !== "dir").map((e) => e.path));
  for (const e of entries) {
    for (let i = e.path.indexOf("/"); i > 0; i = e.path.indexOf("/", i + 1)) {
      const parent = e.path.slice(0, i);
      if (leaves.has(parent)) {
        throw new ApiError(422, "invalid_tree", `"${e.path}" would be inside "${parent}", which is a file; remove or rename one of them`);
      }
    }
  }
}

export interface PreparedObject<Kind extends ObjectKind = ObjectKind> {
  kind: Kind;
  hash: string;
  data: Uint8Array;
}

export async function prepareObject<Kind extends ObjectKind>(kind: Kind, data: Uint8Array): Promise<PreparedObject<Kind>> {
  return { kind, hash: await hashObject(kind, data), data };
}

export async function prepareCommit(value: CommitObject) {
  const object = await prepareObject("commit", encodeCommitBytes(value));
  return { ...object, value };
}

export async function prepareTreeCommit(entries: TreeEntry[], metadata: () => Omit<CommitObject, "tree">) {
  assertMountableTree(entries);
  const tree = await prepareObject("tree", encodeTreeBytes(entries));
  const commit = await prepareCommit({ tree: tree.hash, ...metadata() });
  return { tree: { ...tree, value: entries }, commit };
}

export function storageEntries(objects: Array<{ hash: string; data?: Uint8Array; size?: number }>) {
  return objects.map(({ hash, data, size }) => ({ key: objectKey(hash), bytes: size ?? data?.byteLength ?? 0 }));
}

function toBytes(v: unknown): Uint8Array {
  if (v instanceof Uint8Array) return v;
  if (v instanceof ArrayBuffer) return new Uint8Array(v);
  if (ArrayBuffer.isView(v)) return new Uint8Array(v.buffer, v.byteOffset, v.byteLength);
  return new Uint8Array(0);
}

export class LineageStorage {
  private readonly runtime: LineageRuntime;
  private flushInFlight: Promise<number> | null = null;
  readonly treeCache = new Map<string, CachedTree>();
  private treeCacheBytes = 0;

  constructor(runtime: LineageRuntime) {
    this.runtime = runtime;
  }

  private get ctx() { return this.runtime.ctx; }
  private get env() { return this.runtime.env; }
  private get sql() { return this.runtime.sql; }

  initSchema(): void { initLineageSchema(this.ctx.storage); }

  get bucket(): R2Bucket {
    if (!this.env.CAMELFS_BUCKET) {
      throw new ApiError(503, "camelfs_not_configured", "CAMELFS_BUCKET R2 binding is not configured");
    }
    const meta = this.sql.exec<{tenant_id:string}>("SELECT tenant_id FROM lineage_meta WHERE id=1").toArray()[0];
    return meta ? abuseMeteredBucket(this.env,meta.tenant_id,this.env.CAMELFS_BUCKET) : this.env.CAMELFS_BUCKET;
  }

  private putMetaRow(kind: "tree" | "commit", hash: string, json: string): void {
    this.sql.exec(
      `INSERT OR IGNORE INTO meta_objects (hash, kind, json_body, size, created_at) VALUES (?, ?, ?, ?, ?)`,
      hash,
      kind,
      json,
      json.length,
      this.runtime.now(),
    );
  }

  cacheBlob(hash: string, data: Uint8Array, now: number): void {
    this.sql.exec(`INSERT OR IGNORE INTO hot_blobs (hash, data, size, updated_at) VALUES (?, ?, ?, ?)`,
      hash, data, data.byteLength, now);
  }

  enqueueObjects(objects: PreparedObject[], now: number): void {
    for (const { kind, hash, data } of objects) {
      this.sql.exec(
        `INSERT OR IGNORE INTO r2_outbox (hash, kind, data, created_at) VALUES (?, ?, ?, ?)`, hash, kind, data, now,
      );
    }
  }

  moveRef(ref: string, commit: string, tree: string, now: number): void {
    this.sql.exec(`UPDATE refs SET commit_hash = ?, tree_hash = ?, updated_at = ? WHERE name = ?`, commit, tree, now, ref);
  }

  cacheTree(hash: string, entries: TreeEntry[], exactBytes = false): void {
    const json = JSON.stringify(entries);
    this.putMetaRow("tree", hash, json);
    this.rememberTree(hash, entries, exactBytes ? json.length : undefined, json);
  }

  cacheCommit(hash: string, commit: CommitObject): void {
    this.putMetaRow("commit", hash, JSON.stringify(commit));
    this.indexCommits([hash]);
  }

  private getHotBlob(hash: string): Uint8Array | null {
    const [row] = this.sql.exec<{ data: SqlStorageValue }>(`SELECT data FROM hot_blobs WHERE hash = ?`, hash).toArray();
    return row ? toBytes(row.data) : null;
  }

  async getBlobFast(hash: string, bypassCache = false): Promise<Uint8Array> {
    if (!bypassCache) {
      const cached = this.getHotBlob(hash);
      if (cached) return cached;
    }
    const { data } = await getObject(this.bucket, hash, "blob");
    if (!bypassCache && data.byteLength <= HOT_BLOB_MAX_BYTES) {
      this.cacheBlob(hash, data, this.runtime.now());
    }
    return data;
  }

  /** Only hashes from this lineage's trusted trees may reach the shared object store. */
  async ownsBlob(hash: string): Promise<boolean> {
    if (!this.getLineageMeta()) return false;
    const owns = () => this.sql.exec(`SELECT 1 FROM blob_index WHERE hash = ?`, hash).toArray().length > 0;
    if (!owns()) {
      // Existing lineages predate blob_index. Backfill their current refs and live VM snapshots,
      // never a tree or hash supplied by the caller. Historical trees are indexed when read/mounted.
      const trees = this.sql.exec<{ hash: string }>(`SELECT hash FROM (
          SELECT tree_hash AS hash FROM refs
          UNION
          SELECT json_extract(json_body, '$.tree') AS hash FROM meta_objects
          WHERE kind = 'commit' AND hash IN (SELECT head_commit FROM vms WHERE state = 'running')
        )
        WHERE hash IS NOT NULL AND hash != '' AND hash NOT IN (SELECT hash FROM indexed_blob_trees)`)
        .toArray();
      for (const tree of trees) if (tree.hash) await this.runtime.hooks.getTreeFast(tree.hash);
      return owns();
    }
    return true;
  }

  /**
   * The container blob gateway's read (`CamelfsContainerDO.readBlob`): whether this lineage owns the blob, and its bytes
   * when this DO still holds them (not yet flushed to R2, or hot). A boot therefore mounts without waiting for its
   * outbox to reach R2: the flush runs in the background, and the lazy FUSE fetcher reads unflushed blobs from here.
   * No `data` means R2 has it.
   */
  async readOwnedBlob(hash: string): Promise<{ owned: boolean; data?: Uint8Array }> {
    if (!(await this.ownsBlob(hash))) return { owned: false };
    const [pending] = this.sql.exec<{ data: SqlStorageValue }>(
      `SELECT data FROM r2_outbox WHERE hash = ? AND kind = 'blob'`, hash,
    ).toArray();
    if (pending) return { owned: true, data: toBytes(pending.data) };
    const hot = this.getHotBlob(hash);
    return hot ? { owned: true, data: hot } : { owned: true };
  }

  countOutbox(): number {
    const rows = this.sql.exec<{ n: number }>(`SELECT COUNT(*) AS n FROM r2_outbox`).toArray();
    return Number(rows[0]?.n ?? 0);
  }

  async outboxStatus(opts?: { flush?: boolean }): Promise<{ pending: number; flushed: number }> {
    const flushed = opts?.flush ? await this.flushOutboxToR2() : 0;
    return { pending: this.countOutbox(), flushed };
  }

  async flushOutboxToR2(): Promise<number> {
    if (this.flushInFlight) {
      return this.flushInFlight;
    }
    const run = Effect.runPromise(this.flushOutbox().pipe(Effect.mapError(restoreLineageFailure)));
    this.flushInFlight = run;
    try {
      return await run;
    } finally {
      if (this.flushInFlight === run) {
        this.flushInFlight = null;
      }
    }
  }

  private readonly flushOutbox = Effect.fn("CamelfsLineage.flushOutbox")(function*(this: LineageStorage) {
    let totalFlushed = 0;
    for (;;) {
      const rows = this.runtime.rows(OutboxRow, `SELECT hash, kind, data FROM r2_outbox ORDER BY created_at ASC LIMIT 18`);
      if (rows.length === 0) break;
      const items = rows.map((r) => ({
        kind: r.kind,
        hash: r.hash,
        data: toBytes(r.data),
      }));
      yield* Effect.tryPromise({ try: () => putObjectsParallel(this.bucket, items, 6), catch: lineageFailure });
      this.runtime.transactionSync(() => {
        for (const it of items) {
          this.sql.exec(`DELETE FROM r2_outbox WHERE hash = ?`, it.hash);
        }
      });
      totalFlushed += items.length;
    }
    return totalFlushed;
  });

  triggerAsyncOutboxFlush(): void {
    this.scheduleMaintenanceAlarm();
    this.ctx.waitUntil(
      this.flushOutboxToR2().catch(async (err) => {
        console.warn("camelfs: outbox flush failed; retrying from alarm", err instanceof Error ? err.message : String(err));
        await this.armAlarmNoLaterThan(this.runtime.now() + OUTBOX_RETRY_MS).catch(() => {});
      }),
    );
  }

  /** One alarm per DO: arm it for `at` unless an earlier one is already pending. */
  async armAlarmNoLaterThan(at: number): Promise<void> {
    const existing = await this.ctx.storage.getAlarm();
    if (existing !== null && existing <= at) return;
    await this.ctx.storage.setAlarm(at);
  }

  // ---- Storage maintenance ----

  private lastMaintenanceAt(): number {
    return Number(this.ctx.storage.kv.get(LAST_MAINTENANCE_KEY) ?? 0);
  }

  /** Budgets are constants in production; the env overrides exist so tests can exercise pruning. */
  private storageBudgets(): { hotBlobs: number; metaObjects: number; sumMin: number } {
    const num = (v: string | undefined, dflt: number): number => {
      const n = Number(v);
      return v !== undefined && v !== "" && Number.isFinite(n) && n >= 0 ? n : dflt;
    };
    return {
      hotBlobs: num(this.env.CAMELFS_LINEAGE_HOT_BLOBS_BUDGET_BYTES, HOT_BLOBS_BUDGET_BYTES),
      metaObjects: num(this.env.CAMELFS_LINEAGE_META_OBJECTS_BUDGET_BYTES, META_OBJECTS_BUDGET_BYTES),
      sumMin: num(this.env.CAMELFS_LINEAGE_MAINTENANCE_MIN_BYTES, MAINTENANCE_SUM_MIN_BYTES),
    };
  }

  /** Arms the alarm for the next maintenance slot when the file is big enough to need one. */
  private scheduleMaintenanceAlarm(): void {
    if (this.sql.databaseSize < this.storageBudgets().sumMin) return;
    const at = Math.max(this.lastMaintenanceAt() + MAINTENANCE_INTERVAL_MS, this.runtime.now() + 1000);
    this.ctx.waitUntil(
      this.armAlarmNoLaterThan(at).catch((err) => console.error("camelfs: schedule maintenance alarm", err)),
    );
  }

  async storageStats(): Promise<CamelFsLineageStorageStats> {
    const meta = this.runtime.hooks.requireLineage();
    const [vms] = this.sql.exec<{ n: number; running: number }>(
      `SELECT COUNT(*) AS n, COALESCE(SUM(state = 'running'), 0) AS running FROM vms`,
    ).toArray();
    const budgets = this.storageBudgets();
    return {
      lineage: meta.lineage,
      databaseSizeBytes: this.sql.databaseSize,
      hotBlobs: this.cacheStats("hot_blobs", budgets.hotBlobs),
      metaObjects: this.cacheStats("meta_objects", budgets.metaObjects),
      execReceipts: { rows: this.countRows("exec_receipts") },
      vms: { rows: Number(vms.n), running: Number(vms.running) },
      commitIndex: { rows: this.countRows("commit_index") },
      outboxPending: this.countOutbox(),
      lastMaintenanceAt: this.lastMaintenanceAt(),
      warnBytes: STORAGE_WARN_BYTES,
      errorBytes: STORAGE_ERROR_BYTES,
    };
  }

  private countRows(table: "exec_receipts" | "commit_index"): number {
    return Number(this.sql.exec<{ n: number }>(`SELECT COUNT(*) AS n FROM ${table}`).toArray()[0].n);
  }

  private cacheStats(table: "hot_blobs" | "meta_objects", budgetBytes: number) {
    const [row] = this.sql.exec<{ n: number; b: number }>(
      `SELECT COUNT(*) AS n, COALESCE(SUM(size), 0) AS b FROM ${table}`,
    ).toArray();
    return { rows: Number(row.n), bytes: Number(row.b), budgetBytes };
  }

  /**
   * Prunes what is safe to drop and reports the file size. hot_blobs and meta_objects are caches
   * over R2 (rows still in r2_outbox are the only copy and are kept; a current ref's tree and
   * commit and a running VM's head commit are kept for speed); exec_receipts only need to outlive
   * a retry; stopped/lost VM rows are history. Bounded per run; the alarm comes back for the rest.
   */
  async runStorageMaintenance(opts?: { force?: boolean }): Promise<{
    ran: boolean;
    deleted: { hotBlobs: number; metaObjects: number; execReceipts: number; vms: number };
    databaseSizeBytes: number;
  }> {
    const now = this.runtime.now();
    const deleted = { hotBlobs: 0, metaObjects: 0, execReceipts: 0, vms: 0 };
    if (!opts?.force && now - this.lastMaintenanceAt() < MAINTENANCE_INTERVAL_MS) {
      return { ran: false, deleted, databaseSizeBytes: this.sql.databaseSize };
    }
    this.ctx.storage.kv.put(LAST_MAINTENANCE_KEY, now);

    deleted.execReceipts = this.sql.exec(
      `DELETE FROM exec_receipts WHERE created_at < ?`,
      now - EXEC_RECEIPTS_TTL_MS,
    ).rowsWritten;
    this.sql.exec(`DELETE FROM exec_receipt_outputs WHERE created_at < ?`, now - EXEC_RECEIPTS_TTL_MS);
    // A VM that stopped or was lost has no daemon to tell.
    this.sql.exec(`DELETE FROM pending_acks WHERE vm_id NOT IN (SELECT vm_id FROM vms WHERE state = 'running')`);
    deleted.vms = this.sql.exec(
      `DELETE FROM vms WHERE state != 'running' AND last_active_at < ?`,
      now - VM_ROWS_TTL_MS,
    ).rowsWritten;

    const budgets = this.storageBudgets();
    let budgetLeft = MAINTENANCE_MAX_DELETES_PER_RUN;
    if (this.sql.databaseSize >= budgets.sumMin) {
      deleted.hotBlobs = this.pruneCache("hot_blobs", budgets.hotBlobs, budgetLeft,
        `SELECT hash, size FROM hot_blobs
         WHERE hash NOT IN (SELECT hash FROM r2_outbox)
         ORDER BY updated_at ASC, rowid ASC LIMIT ?`);
      budgetLeft -= deleted.hotBlobs;
      deleted.metaObjects = this.pruneCache("meta_objects", budgets.metaObjects, budgetLeft,
        `SELECT hash, size, LENGTH(json_body) AS len FROM meta_objects
         WHERE hash NOT IN (SELECT hash FROM r2_outbox)
           AND hash NOT IN (SELECT tree_hash FROM refs)
           AND hash NOT IN (SELECT commit_hash FROM refs)
           AND hash NOT IN (SELECT head_commit FROM vms WHERE state = 'running')
         ORDER BY created_at ASC, rowid ASC LIMIT ?`);
      budgetLeft -= deleted.metaObjects;
    }

    const size = this.sql.databaseSize;
    const total = deleted.hotBlobs + deleted.metaObjects + deleted.execReceipts + deleted.vms;
    const report = {
      event: "camelfs_lineage_storage",
      lineage: this.getLineageMeta()?.lineage ?? null,
      databaseSizeBytes: size,
      deleted,
      pruneBudgetExhausted: budgetLeft === 0,
    };
    if (size >= STORAGE_ERROR_BYTES) {
      console.error(JSON.stringify({ ...report, level: "error", note: "lineage SQLite near the 10 GB cap" }));
    } else if (size >= STORAGE_WARN_BYTES) {
      console.warn(JSON.stringify({ ...report, level: "warn" }));
    } else if (total > 0) {
      console.log(JSON.stringify(report));
    }
    if (budgetLeft === 0) this.scheduleMaintenanceAlarm();
    return { ran: true, deleted, databaseSizeBytes: size };
  }

  private pruneCache(
    table: "hot_blobs" | "meta_objects", budgetBytes: number, limit: number, selectVictims: string,
  ): number {
    const bytes = this.sql.exec<{ b: number }>(`SELECT COALESCE(SUM(size), 0) AS b FROM ${table}`).toArray()[0].b;
    let excess = Number(bytes) - budgetBytes;
    let deleted = 0;
    while (excess > 0 && deleted < limit) {
      const victims = this.sql.exec<{ hash: string; size: number; len?: number }>(
        selectVictims, Math.min(500, limit - deleted),
      ).toArray();
      if (victims.length === 0) break;
      this.runtime.transactionSync(() => {
        for (const v of victims) {
          if (excess <= 0) break;
          this.sql.exec(`DELETE FROM ${table} WHERE hash = ?`, v.hash);
          // Legacy rows carry size 0; count their real length so the loop terminates.
          excess -= Number(v.size) || Number(v.len ?? 0);
          deleted++;
        }
      });
    }
    return deleted;
  }

  indexCommits(hashes: string[]): void {
    for (const h of hashes) {
      if (h) this.sql.exec(`INSERT OR IGNORE INTO commit_index (hash) VALUES (?)`, h);
    }
  }

  isIndexedCommit(hash: string): boolean {
    return (
      this.sql.exec(`SELECT 1 FROM commit_index WHERE hash = ? LIMIT 1`, hash).toArray().length > 0 ||
      this.sql.exec(`SELECT 1 FROM meta_objects WHERE hash = ? AND kind = 'commit' LIMIT 1`, hash).toArray().length > 0
    );
  }

  private getMetaJson(hash: string, kind: "tree" | "commit"): string | undefined {
    return this.sql.exec<{ json_body: string }>(
      `SELECT json_body FROM meta_objects WHERE hash = ? AND kind = ?`, hash, kind,
    ).toArray()[0]?.json_body;
  }

  async getCommitFast(hash: string): Promise<CommitObject> {
    const cached = this.getMetaJson(hash, "commit");
    if (cached !== undefined) return JSON.parse(cached) as CommitObject;
    const c = await getCommit(this.bucket, hash);
    this.putMetaRow("commit", hash, JSON.stringify(c));
    return c;
  }

  private rememberTree(hash: string, entries: TreeEntry[], jsonBytes?: number, json?: string): void {
    if (this.sql.exec(`SELECT 1 FROM indexed_blob_trees WHERE hash = ?`, hash).toArray().length === 0) {
      // Synchronous writes share the caller's storage transaction. Keep ownership after pruning.
      this.sql.exec(`INSERT OR IGNORE INTO blob_index (hash)
        SELECT json_extract(value, '$.hash') FROM json_each(?)
        WHERE json_extract(value, '$.type') IN ('file', 'symlink')
          AND length(json_extract(value, '$.hash')) = 64`, json ?? JSON.stringify(entries));
      this.sql.exec(`INSERT OR IGNORE INTO indexed_blob_trees (hash) VALUES (?)`, hash);
    }
    const bytes = jsonBytes ?? entries.length * TREE_ENTRY_EST_BYTES;
    const prev = this.treeCache.get(hash);
    if (prev) {
      this.treeCache.delete(hash);
      this.treeCacheBytes -= prev.bytes;
    }
    if (bytes > TREE_CACHE_MAX_TREE_BYTES) return; // too big to hold: parse per call
    while (
      this.treeCache.size > 0 &&
      (this.treeCache.size >= TREE_CACHE_MAX_TREES || this.treeCacheBytes + bytes > TREE_CACHE_MAX_BYTES)
    ) {
      const [oldestHash, oldest] = this.treeCache.entries().next().value as [string, CachedTree];
      this.treeCache.delete(oldestHash);
      this.treeCacheBytes -= oldest.bytes;
    }
    this.treeCache.set(hash, { entries, bytes });
    this.treeCacheBytes += bytes;
  }

  /** The tree's entries, parsed once per instance: memory, then SQLite JSON, then R2. Read-only. */
  async getTreeFast(hash: string): Promise<TreeEntry[]> {
    if (!hash) return [];
    const inMemory = this.treeCache.get(hash);
    if (inMemory) {
      this.rememberTree(hash, inMemory.entries, inMemory.bytes); // refresh LRU position
      return inMemory.entries;
    }
    const cached = this.getMetaJson(hash, "tree");
    if (cached !== undefined) {
      const entries = JSON.parse(cached) as TreeEntry[];
      this.rememberTree(hash, entries, cached.length);
      return entries;
    }
    const entries = await getTree(this.bucket, hash);
    this.cacheTree(hash, entries, true);
    return entries;
  }

  /** One resumable operator inventory step; cursors advance only after TenantDO records the page. */
  async inventoryAbuseStorage(cursor?:{phase:"discover"|"objects";after?:string}):Promise<{
    done:boolean; cursor:{phase:"discover"|"objects";after?:string}; objects:Array<{key:string;bytes:number}>; skipped?:number;
  }> {
    this.runtime.hooks.requireLineage();
    this.sql.exec("CREATE TABLE IF NOT EXISTS abuse_inventory_commits(hash TEXT PRIMARY KEY, done INTEGER NOT NULL DEFAULT 0)");
    if(!cursor || cursor.phase==="discover") {
      this.sql.exec("INSERT OR IGNORE INTO abuse_inventory_commits(hash) SELECT hash FROM commit_index");
      this.sql.exec("INSERT OR IGNORE INTO abuse_inventory_commits(hash) SELECT commit_hash FROM refs");
      const page=this.sql.exec<{hash:string}>("SELECT hash FROM abuse_inventory_commits WHERE done=0 ORDER BY hash LIMIT 32").toArray();
      for(const {hash} of page) {
        const commit=await this.getCommitFast(hash);
        await this.runtime.hooks.getTreeFast(commit.tree);
        this.runtime.transactionSync(()=>{
          for(const parent of commit.parents) this.sql.exec("INSERT OR IGNORE INTO abuse_inventory_commits(hash) VALUES(?)",parent);
          this.sql.exec("UPDATE abuse_inventory_commits SET done=1 WHERE hash=?",hash);
        });
      }
      const pending=this.sql.exec("SELECT 1 FROM abuse_inventory_commits WHERE done=0 LIMIT 1").toArray().length>0;
      return {done:false,cursor:{phase:pending?"discover":"objects"},objects:[]};
    }
    const hashes=this.sql.exec<{hash:string}>(`SELECT hash FROM (
      SELECT hash FROM abuse_inventory_commits UNION SELECT hash FROM indexed_blob_trees
      UNION SELECT hash FROM blob_index UNION SELECT hash FROM r2_outbox
    ) WHERE hash>? ORDER BY hash LIMIT 64`,cursor.after??"").toArray();
    const objects:Array<{key:string;bytes:number}>=[];
    let skipped=0;
    for(const {hash} of hashes) {
      const key=objectKey(hash);
      const head=await this.env.CAMELFS_BUCKET!.head(key);
      if(head) objects.push({key,bytes:head.size});
      else {
        const pending=this.sql.exec<{bytes:number}>("SELECT LENGTH(data) bytes FROM r2_outbox WHERE hash=?",hash).toArray()[0];
        if(pending) objects.push({key,bytes:pending.bytes});
        else skipped++;
      }
    }
    return {done:hashes.length<64,cursor:{phase:"objects",after:hashes.at(-1)?.hash??cursor.after},objects,skipped};
  }

  async admitObjects(objects: Array<{hash:string;data?:Uint8Array;size?:number}>, preserve=false):Promise<void> {
    const meta = this.runtime.hooks.requireLineage();
    const entries = storageEntries(objects);
    const tenant = getTenantStub(this.env, meta.tenant_id);
    if (preserve) await tenant.preserveAbuseStorage(entries);
    else await tenant.admitAbuseStorage(entries);
  }

  getLineageMeta(): LineageRow | null {
    return this.runtime.rows(LineageRowSchema,
      `SELECT lineage, tenant_id, default_ref, created_at FROM lineage_meta WHERE id = 1`)[0] ?? null;
  }

  requireLineage(): LineageRow {
    const meta = this.getLineageMeta();
    if (!meta) {
      throw new ApiError(404, "not_found", "lineage not found");
    }
    return meta;
  }

  getRefRow(name: string): RefRow | null {
    return this.runtime.rows(RefRowSchema,
      `SELECT ${REF_COLUMNS} FROM refs WHERE name = ?`, name)[0] ?? null;
  }

  listRefRows(): readonly RefRow[] {
    return this.runtime.rows(RefRowSchema, `SELECT ${REF_COLUMNS} FROM refs ORDER BY name ASC`);
  }

  getRunningVmByRef(refName: string): VmRow | null {
    return this.runtime.rows(VmRowSchema, `SELECT * FROM vms WHERE ref = ? AND state = 'running' LIMIT 1`, refName)[0] ?? null;
  }

  getVmRow(vmId: string): VmRow | null {
    return this.runtime.rows(VmRowSchema, `SELECT * FROM vms WHERE vm_id = ?`, vmId)[0] ?? null;
  }

  clearTreeCache(): void {
    this.treeCache.clear();
    this.treeCacheBytes = 0;
  }
}
