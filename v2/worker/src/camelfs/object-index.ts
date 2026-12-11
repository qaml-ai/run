/**
 * camelFS object index and tenant purge (docs/operations/camelfs-object-gc.md).
 *
 * Every camelFS object lives once in R2 under its content hash (`objects/<aa>/<hash>`, plus `chunks/v1/<aa>/<hash>`
 * for a large blob), shared by every lineage and tenant that holds the same bytes. Deleting a tenant's lineages only
 * clears their Durable Object SQLite, so this index records which tenants (owners) hold each object:
 *
 * - A lineage registers (hash, its tenant) here BEFORE the object reaches R2 or is deduplicated against R2: the
 *   outbox flush (in the background) and a checkpoint's large files (alongside the abuse admission it already waits
 *   for). After `register` returns, this index never deletes that object while the tenant is alive.
 * - Purging a tenant removes it as an owner; an object left with no owner is condemned and becomes eligible after a
 *   grace period. A sweep deletes an eligible object only while it still has no owner, under this shard's single
 *   thread: it marks the object `deleting` before its first await, and a `register` that arrives meanwhile waits for
 *   the deletion to finish and then records its owner, so the writer's own put (which always follows) stores the
 *   bytes again. A writer either registered before the mark (the sweep skips the object) or after the deletion.
 * - Objects written before this index existed have no owners. A backfill walks every live lineage and registers what
 *   it holds; until an operator marks it complete, no sweep deletes anything (fail closed).
 * - Real deletion needs an explicit approval per purged tenant (or per orphan run). Without it, a sweep is a dry run.
 *
 * One class, several instances by name: 16 shards by the first hex digit of the hash, and one control instance (the
 * backfill state, purge jobs and their alarm, the tenant -> lineage registry).
 */
import { DurableObject } from "cloudflare:workers";
import { ApiError, type Env } from "../types.ts";
import { vaultKeyStatus } from "../crypto.ts";
import { logEvent, mapWithConcurrency } from "../lib/reliable.ts";
import { getTenantStub } from "../tenant-rpc.ts";
import { chunkIndexKey, objectKey } from "./objects.ts";

export const GC_SHARD_COUNT = 16;
export const GC_CONTROL_NAME = "camelfs-gc/control";
/** Default time between a tenant's purge and the deletion of its objects. Longer than any write, commit or flush. */
export const GC_DEFAULT_GRACE_MS = 24 * 60 * 60_000;
export const GC_MIN_GRACE_MS = 60_000;
/** Hashes per register / unregister / sweep page: each sweep entry is two R2 requests. */
export const GC_REGISTER_MAX = 2000;
const UNREGISTER_PAGE = 1000;
const GC_SQL_CHUNK = 500;
const SWEEP_PAGE_MAX = 200;
const SWEEP_CONCURRENCY = 6;
const PURGE_LINEAGES_PER_STEP = 20;
const PURGE_RETRY_MS = 30_000;

const HASH_RE = /^[0-9a-f]{64}$/;

function forEachChunk<T>(items: readonly T[], fn: (chunk: readonly T[]) => void): void {
  for (let i = 0; i < items.length; i += GC_SQL_CHUNK) {
    fn(items.slice(i, i + GC_SQL_CHUNK));
  }
}

export type GcOwner = string;
export interface GcItem { hash: string; bytes?: number }

export function gcShardName(hash: string): string {
  return `camelfs-gc/shard/${hash[0]}`;
}

export function gcShardNames(): string[] {
  return Array.from({ length: GC_SHARD_COUNT }, (_, i) => `camelfs-gc/shard/${i.toString(16)}`);
}

type IndexNs = DurableObjectNamespace<CamelfsObjectIndexDO>;

export function gcIndexNamespace(env: Pick<Env, "CAMELFS_OBJECT_INDEX_DO">): IndexNs | null {
  return (env.CAMELFS_OBJECT_INDEX_DO as IndexNs | undefined) ?? null;
}

function stub(ns: IndexNs, name: string) {
  return ns.get(ns.idFromName(name));
}

export function gcControl(env: Pick<Env, "CAMELFS_OBJECT_INDEX_DO">) {
  const ns = gcIndexNamespace(env);
  if (!ns) throw new ApiError(503, "camelfs_gc_not_configured", "CAMELFS_OBJECT_INDEX_DO is not bound on this Worker");
  return stub(ns, GC_CONTROL_NAME);
}

export function gcShard(env: Pick<Env, "CAMELFS_OBJECT_INDEX_DO">, name: string) {
  const ns = gcIndexNamespace(env);
  if (!ns) throw new ApiError(503, "camelfs_gc_not_configured", "CAMELFS_OBJECT_INDEX_DO is not bound on this Worker");
  if (!gcShardNames().includes(name)) throw new ApiError(400, "invalid_request", `no index shard ${name}`);
  return stub(ns, name);
}

function checkOwner(owner: string): void {
  if (typeof owner !== "string" || !owner.trim() || owner.length > 200) {
    throw new ApiError(400, "invalid_request", "an object owner is a non-empty tenant id");
  }
}

/**
 * Records `owner` for every item, one call per shard touched, in parallel. Returns once every shard has recorded them;
 * only then may the caller put or deduplicate the objects in R2. Without the binding (self-host, tests that do not
 * bind it) there is no index, nothing is ever swept, and this is a no-op.
 */
export async function registerObjects(env: Pick<Env, "CAMELFS_OBJECT_INDEX_DO">, owner: GcOwner, items: GcItem[]): Promise<void> {
  const ns = gcIndexNamespace(env);
  if (!ns || items.length === 0) return;
  checkOwner(owner);
  const byShard = new Map<string, Map<string, number | undefined>>();
  for (const it of items) {
    if (!HASH_RE.test(it.hash)) throw new ApiError(400, "invalid_request", `not an object hash: ${String(it.hash).slice(0, 80)}`);
    const name = gcShardName(it.hash);
    let m = byShard.get(name);
    if (!m) byShard.set(name, (m = new Map()));
    const prev = m.get(it.hash);
    m.set(it.hash, it.bytes ?? prev);
  }
  await Promise.all([...byShard].map(async ([name, m]) => {
    const list = [...m].map(([hash, bytes]) => (bytes === undefined ? { hash } : { hash, bytes }));
    for (let i = 0; i < list.length; i += GC_REGISTER_MAX) {
      await stub(ns, name).register(owner, list.slice(i, i + GC_REGISTER_MAX));
    }
  }));
}

export interface GcSweepResult {
  mode: "dry-run" | "delete";
  owner: string;
  /** Eligible objects this page saw (dry run) or deleted (delete). */
  objects: number;
  bytes: number;
  /** Objects whose size was not known (no head in a dry run past the head budget). */
  unknownBytes: number;
  sample: string[];
  /** Condemned objects of this owner still inside their grace period. */
  pending: number;
  done: boolean;
  after?: string;
}

export interface GcShardStats {
  objects: number;
  ownerRows: number;
  condemned: number;
  deleting: number;
  deadOwners: number;
  deleted: number;
  deletedBytes: number;
}

export interface GcBackfillState {
  state: "none" | "running" | "complete";
  startedAt?: number;
  completedAt?: number;
  listed?: number;
  backfilled?: number;
  note?: string;
}

export interface GcPurgeRow {
  owner: string;
  kind: "tenant" | "orphans";
  requested_at: number;
  grace_ms: number;
  approved: number;
  state: "lineages" | "unregister" | "waiting" | "sweeping" | "done";
  step_json: string;
  eligible_at: number;
  report_json: string;
  error: string | null;
  updated_at: number;
  requested_by: string;
}

interface PurgeStep {
  repoCursor?: string | null;
  reposDone?: boolean;
  shard?: number;
  after?: string;
}

interface PurgeReport {
  lineagesDeleted: number;
  lineagesMissing: number;
  ownerRowsRemoved: number;
  condemned: number;
  swept: { mode: "dry-run" | "delete"; objects: number; bytes: number; unknownBytes: number; sample: string[] };
}

export type GcPurgeView = Omit<GcPurgeRow, "step_json" | "report_json"> & { step: PurgeStep; report: PurgeReport };

function purgeView(row: GcPurgeRow): GcPurgeView {
  const { step_json, report_json, ...rest } = row;
  return { ...rest, step: JSON.parse(step_json) as PurgeStep, report: { ...emptyReport(), ...(JSON.parse(report_json) as Partial<PurgeReport>) } };
}

const emptyReport = (): PurgeReport => ({
  lineagesDeleted: 0, lineagesMissing: 0, ownerRowsRemoved: 0, condemned: 0,
  swept: { mode: "dry-run", objects: 0, bytes: 0, unknownBytes: 0, sample: [] },
});

export class CamelfsObjectIndexDO extends DurableObject<Env> {
  /** Vault key fingerprints as the camelfs script sees them (`POST /v2/admin/vault-reseal`, op status). */
  vaultKeyStatus() { return vaultKeyStatus(this.env); }

  private readonly sql: SqlStorage;
  /** Deletions in flight on this shard, by hash: a register of the same hash waits for its one. */
  private readonly deleting = new Map<string, Promise<void>>();
  private readonly testHooks = new Map<string, number>();
  /** Tests only: added to the clock, so a grace period can pass without waiting for it. */
  private clockOffsetMs = 0;

  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    this.sql = ctx.storage.sql;
    this.sql.exec(`
      CREATE TABLE IF NOT EXISTS gc_objects (hash TEXT PRIMARY KEY, bytes INTEGER NOT NULL DEFAULT -1, first_at INTEGER NOT NULL);
      CREATE TABLE IF NOT EXISTS gc_owners (hash TEXT NOT NULL, owner TEXT NOT NULL, at INTEGER NOT NULL, PRIMARY KEY (hash, owner)) WITHOUT ROWID;
      CREATE INDEX IF NOT EXISTS gc_owners_by_owner ON gc_owners (owner, hash);
      CREATE TABLE IF NOT EXISTS gc_condemned (
        hash TEXT PRIMARY KEY, owner TEXT NOT NULL, condemned_at INTEGER NOT NULL, eligible_at INTEGER NOT NULL,
        deleting_since INTEGER NOT NULL DEFAULT 0
      );
      CREATE INDEX IF NOT EXISTS gc_condemned_by_owner ON gc_condemned (owner, hash);
      CREATE TABLE IF NOT EXISTS gc_dead_owners (owner TEXT PRIMARY KEY, died_at INTEGER NOT NULL);
      CREATE TABLE IF NOT EXISTS gc_deleted (hash TEXT PRIMARY KEY, owner TEXT NOT NULL, bytes INTEGER NOT NULL, deleted_at INTEGER NOT NULL);
      -- control instance only
      CREATE TABLE IF NOT EXISTS gc_purges (
        owner TEXT PRIMARY KEY, kind TEXT NOT NULL, requested_at INTEGER NOT NULL, grace_ms INTEGER NOT NULL,
        approved INTEGER NOT NULL DEFAULT 0, state TEXT NOT NULL, step_json TEXT NOT NULL DEFAULT '{}',
        eligible_at INTEGER NOT NULL DEFAULT 0, report_json TEXT NOT NULL DEFAULT '{}', error TEXT,
        updated_at INTEGER NOT NULL, requested_by TEXT NOT NULL DEFAULT ''
      );
      CREATE TABLE IF NOT EXISTS gc_lineages (tenant TEXT NOT NULL, lineage TEXT NOT NULL, at INTEGER NOT NULL, PRIMARY KEY (tenant, lineage)) WITHOUT ROWID;
      CREATE TABLE IF NOT EXISTS gc_backfilled (object_id TEXT PRIMARY KEY, lineage TEXT, tenant TEXT, objects INTEGER NOT NULL, at INTEGER NOT NULL);
    `);
  }

  private get bucket(): R2Bucket {
    if (!this.env.CAMELFS_BUCKET) throw new ApiError(503, "camelfs_not_configured", "CAMELFS_BUCKET R2 binding is not configured");
    return this.env.CAMELFS_BUCKET;
  }

  // ---------------------------------------------------------------- shard

  private isDead(owner: string): boolean {
    return this.sql.exec(`SELECT 1 FROM gc_dead_owners WHERE owner = ?`, owner).toArray().length > 0;
  }

  /**
   * Records `owner` for each object. Waits first for any deletion of one of them that is in flight (the caller then
   * stores the bytes again), so it never returns while one of them may still be deleted. Refuses a purged owner.
   */
  async register(owner: string, items: GcItem[]): Promise<{ registered: number; revived: number }> {
    checkOwner(owner);
    if (!Array.isArray(items) || items.length > GC_REGISTER_MAX) {
      throw new ApiError(400, "invalid_request", `register takes up to ${GC_REGISTER_MAX} objects`);
    }
    const byHash = new Map<string, number>();
    for (const it of items) {
      if (!HASH_RE.test(it?.hash)) throw new ApiError(400, "invalid_request", "not an object hash");
      const bytes = Number.isSafeInteger(it.bytes) && (it.bytes as number) >= 0 ? (it.bytes as number) : -1;
      const prev = byHash.get(it.hash);
      if (prev === undefined || (prev < 0 && bytes >= 0)) byHash.set(it.hash, bytes);
    }
    const entries = [...byHash];
    for (;;) {
      if (this.isDead(owner)) {
        throw new ApiError(409, "camelfs_gc_owner_deleted", `tenant ${owner} was purged: its objects are being deleted and it may not store new ones`);
      }
      const busy: string[] = [];
      forEachChunk(entries, (chunk) => {
        for (const r of this.sql.exec<{ hash: string }>(
          `SELECT hash FROM gc_condemned WHERE deleting_since > 0 AND hash IN (SELECT value FROM json_each(?1))`,
          JSON.stringify(chunk.map(([h]) => h)),
        )) {
          busy.push(r.hash);
        }
      });
      if (busy.length === 0) break;
      await Promise.all(busy.map((h) => this.finishDeletion(h)));
    }
    // No await from the last check to here: a sweep cannot mark one of these between them.
    const now = this.now();
    let revived = 0;
    this.ctx.storage.transactionSync(() => {
      forEachChunk(entries, (chunk) => {
        const rowsJson = JSON.stringify(chunk.map(([h, b]) => ({ h, b })));
        const hashesJson = JSON.stringify(chunk.map(([h]) => h));
        this.sql.exec(
          `INSERT INTO gc_objects (hash, bytes, first_at)
             SELECT json_extract(value, '$.h'), json_extract(value, '$.b'), ?1 FROM json_each(?2)
             WHERE true
             ON CONFLICT(hash) DO UPDATE SET bytes = CASE
               WHEN gc_objects.bytes < 0 AND excluded.bytes >= 0 THEN excluded.bytes
               ELSE gc_objects.bytes
             END`,
          now, rowsJson,
        );
        this.sql.exec(
          `INSERT OR IGNORE INTO gc_owners (hash, owner, at)
             SELECT value, ?1, ?2 FROM json_each(?3)`,
          owner, now, hashesJson,
        );
        revived += this.sql.exec(
          `DELETE FROM gc_condemned WHERE hash IN (SELECT value FROM json_each(?1)) RETURNING hash`,
          hashesJson,
        ).toArray().length;
      });
    });
    return { registered: items.length, revived };
  }

  /** The deletion of `hash` that was started (marked): joins the one in flight, or redoes one an eviction cut short. */
  private finishDeletion(hash: string): Promise<void> {
    const inFlight = this.deleting.get(hash);
    if (inFlight) return inFlight;
    return this.runDeletion(hash);
  }

  private runDeletion(hash: string): Promise<void> {
    const existing = this.deleting.get(hash);
    if (existing) return existing;
    const work = (async () => {
      const row = this.sql.exec<{ owner: string }>(`SELECT owner FROM gc_condemned WHERE hash = ? AND deleting_since > 0`, hash).toArray()[0];
      if (!row) return;
      const head = await this.bucket.head(objectKey(hash));
      await this.testHold(`before_r2_delete:${hash}`);
      await this.testHold("before_r2_delete");
      await this.bucket.delete([objectKey(hash), chunkIndexKey(hash)]);
      const now = this.now();
      this.ctx.storage.transactionSync(() => {
        this.sql.exec(`DELETE FROM gc_condemned WHERE hash = ?`, hash);
        this.sql.exec(`DELETE FROM gc_objects WHERE hash = ? AND NOT EXISTS (SELECT 1 FROM gc_owners WHERE hash = ?)`, hash, hash);
        this.sql.exec(
          `INSERT OR REPLACE INTO gc_deleted (hash, owner, bytes, deleted_at) VALUES (?, ?, ?, ?)`,
          hash, row.owner, head?.size ?? 0, now,
        );
      });
      logEvent("camelfs_gc_object_deleted", { hash, owner: row.owner, bytes: head?.size ?? 0, existed: Boolean(head) });
    })();
    this.deleting.set(hash, work);
    const clear = () => { if (this.deleting.get(hash) === work) this.deleting.delete(hash); };
    work.then(clear, clear);
    return work;
  }

  /**
   * Removes `owner` from up to one page of objects and condemns those left with no owner (eligible after `graceMs`).
   * The owner is recorded as purged first, so it can never register again. Idempotent; call until `done`.
   */
  async unregisterOwner(owner: string, graceMs: number): Promise<{ done: boolean; removed: number; condemned: number }> {
    checkOwner(owner);
    if (!Number.isSafeInteger(graceMs) || graceMs < GC_MIN_GRACE_MS) {
      throw new ApiError(400, "invalid_request", `a grace period is at least ${GC_MIN_GRACE_MS} ms`);
    }
    const now = this.now();
    this.sql.exec(`INSERT OR IGNORE INTO gc_dead_owners (owner, died_at) VALUES (?, ?)`, owner, now);
    const page = this.sql
      .exec<{ hash: string }>(`SELECT hash FROM gc_owners WHERE owner = ? ORDER BY hash LIMIT ?`, owner, UNREGISTER_PAGE)
      .toArray();
    let condemned = 0;
    this.ctx.storage.transactionSync(() => {
      forEachChunk(page, (chunk) => {
        const hashesJson = JSON.stringify(chunk.map((r) => r.hash));
        this.sql.exec(
          `DELETE FROM gc_owners WHERE owner = ?1 AND hash IN (SELECT value FROM json_each(?2))`,
          owner, hashesJson,
        );
        condemned += this.sql.exec(
          `INSERT OR IGNORE INTO gc_condemned (hash, owner, condemned_at, eligible_at, deleting_since)
             SELECT value, ?1, ?2, ?3, 0 FROM json_each(?4)
             WHERE NOT EXISTS (SELECT 1 FROM gc_owners WHERE hash = value)
             RETURNING hash`,
          owner, now, now + graceMs, hashesJson,
        ).toArray().length;
      });
    });
    return { done: page.length < UNREGISTER_PAGE, removed: page.length, condemned };
  }

  /**
   * Condemns objects found in R2 that no live lineage registered (after a complete backfill): each one that has no
   * owner here gets a condemned row under `run` (an `orphans:<id>` owner), eligible after `graceMs`. One that has an
   * owner, or is already condemned, is left alone. A writer that registers one later revives it, as for a tenant's.
   */
  async condemnOrphans(run: string, items: GcItem[], graceMs: number): Promise<{ condemned: number; owned: number }> {
    if (!run.startsWith("orphans:")) throw new ApiError(400, "invalid_request", "an orphan run is named orphans:<id>");
    if (!Number.isSafeInteger(graceMs) || graceMs < GC_MIN_GRACE_MS) {
      throw new ApiError(400, "invalid_request", `a grace period is at least ${GC_MIN_GRACE_MS} ms`);
    }
    if (items.length > GC_REGISTER_MAX) throw new ApiError(400, "invalid_request", `up to ${GC_REGISTER_MAX} objects per call`);
    const now = this.now();
    let condemned = 0;
    let owned = 0;
    const valid = items.filter((it) => HASH_RE.test(it.hash));
    this.ctx.storage.transactionSync(() => {
      const uniqueHashes = [...new Set(valid.map((it) => it.hash))];
      const ownedSet = new Set<string>();
      forEachChunk(uniqueHashes, (chunk) => {
        for (const r of this.sql.exec<{ hash: string }>(
          `SELECT DISTINCT hash FROM gc_owners WHERE hash IN (SELECT value FROM json_each(?1))`,
          JSON.stringify(chunk),
        )) {
          ownedSet.add(r.hash);
        }
      });
      const orphanMap = new Map<string, number>();
      for (const it of valid) {
        if (ownedSet.has(it.hash)) {
          owned++;
          continue;
        }
        if (!orphanMap.has(it.hash)) {
          orphanMap.set(it.hash, Number.isSafeInteger(it.bytes) && (it.bytes as number) >= 0 ? (it.bytes as number) : -1);
        }
      }
      forEachChunk([...orphanMap], (chunk) => {
        const rowsJson = JSON.stringify(chunk.map(([h, b]) => ({ h, b })));
        const hashesJson = JSON.stringify(chunk.map(([h]) => h));
        this.sql.exec(
          `INSERT OR IGNORE INTO gc_objects (hash, bytes, first_at)
             SELECT json_extract(value, '$.h'), json_extract(value, '$.b'), ?1 FROM json_each(?2)`,
          now, rowsJson,
        );
        condemned += this.sql.exec(
          `INSERT OR IGNORE INTO gc_condemned (hash, owner, condemned_at, eligible_at, deleting_since)
             SELECT value, ?1, ?2, ?3, 0 FROM json_each(?4)
             RETURNING hash`,
          run, now, now + graceMs, hashesJson,
        ).toArray().length;
      });
    });
    return { condemned, owned };
  }

  /**
   * One page of `owner`'s eligible condemned objects (past their grace, still without an owner), from `after`.
   * `dry-run` reports them; `delete` deletes them, and only when the control instance approves this owner now.
   */
  async sweep(req: { owner: string; mode: "dry-run" | "delete"; after?: string; limit?: number; headBudget?: number }): Promise<GcSweepResult> {
    checkOwner(req.owner);
    if (req.mode !== "dry-run" && req.mode !== "delete") throw new ApiError(400, "invalid_request", "mode is dry-run or delete");
    const limit = Math.min(SWEEP_PAGE_MAX, Math.max(1, Math.floor(req.limit ?? SWEEP_PAGE_MAX)));
    if (req.mode === "delete") {
      const verdict = await gcControl(this.env).authorizeDelete(req.owner);
      if (!verdict.ok) throw new ApiError(409, "camelfs_gc_refused", verdict.reason);
    }
    const now = this.now();
    const pending = this.sql.exec<{ n: number }>(
      `SELECT COUNT(*) AS n FROM gc_condemned WHERE owner = ? AND eligible_at > ?`, req.owner, now,
    ).one().n;
    const rows = this.sql.exec<{ hash: string; bytes: number | null }>(
      `SELECT c.hash, o.bytes FROM gc_condemned c LEFT JOIN gc_objects o ON o.hash = c.hash
       WHERE c.owner = ? AND c.eligible_at <= ? AND c.deleting_since = 0 AND c.hash > ?
         AND NOT EXISTS (SELECT 1 FROM gc_owners w WHERE w.hash = c.hash)
       ORDER BY c.hash LIMIT ?`,
      req.owner, now, req.after ?? "", limit,
    ).toArray();
    const out: GcSweepResult = {
      mode: req.mode, owner: req.owner, objects: 0, bytes: 0, unknownBytes: 0, sample: [], pending,
      done: rows.length < limit, ...(rows.length ? { after: rows[rows.length - 1]!.hash } : {}),
    };
    if (req.mode === "dry-run") {
      let heads = Math.max(0, Math.min(SWEEP_PAGE_MAX, req.headBudget ?? 50));
      const needHead: string[] = [];
      for (const r of rows) {
        out.objects++;
        if (out.sample.length < 10) out.sample.push(r.hash);
        if ((r.bytes ?? -1) < 0 && heads > 0) {
          heads--;
          needHead.push(r.hash);
        }
      }
      const headSizes = new Map<string, number>();
      if (needHead.length > 0) {
        const fetched = await mapWithConcurrency(needHead, SWEEP_CONCURRENCY, async (hash) => ({
          hash,
          head: await this.bucket.head(objectKey(hash)),
        }));
        const toUpdate: Array<[string, number]> = [];
        for (const { hash, head } of fetched) {
          const size = head?.size ?? 0;
          headSizes.set(hash, size);
          if (head) toUpdate.push([hash, size]);
        }
        if (toUpdate.length > 0) {
          this.ctx.storage.transactionSync(() => {
            for (const [hash, size] of toUpdate) {
              this.sql.exec(`UPDATE gc_objects SET bytes = ? WHERE hash = ?`, size, hash);
            }
          });
        }
      }
      for (const r of rows) {
        const bytes = r.bytes ?? -1;
        const resolved = bytes >= 0 ? bytes : headSizes.get(r.hash) ?? -1;
        if (resolved < 0) out.unknownBytes++;
        else out.bytes += resolved;
      }
      return out;
    }
    // Deletions an eviction or an R2 error cut short (marked, not in flight) are finished first.
    const stale = this.sql.exec<{ hash: string }>(
      `SELECT hash FROM gc_condemned WHERE owner = ? AND deleting_since > 0 ORDER BY hash LIMIT ?`, req.owner, limit,
    ).toArray().filter((r) => !this.deleting.has(r.hash));
    await mapWithConcurrency(stale, SWEEP_CONCURRENCY, (r) => this.runDeletion(r.hash));
    let next = 0;
    const worker = async () => {
      while (next < rows.length) {
        const r = rows[next++]!;
        // Re-checked and marked with no await between: a register from here on waits for this deletion.
        const stillOrphan = this.sql.exec(
          `SELECT 1 FROM gc_condemned c WHERE c.hash = ? AND c.owner = ? AND c.deleting_since = 0 AND c.eligible_at <= ?
             AND NOT EXISTS (SELECT 1 FROM gc_owners w WHERE w.hash = c.hash)`,
          r.hash, req.owner, this.now(),
        ).toArray().length > 0;
        if (!stillOrphan) continue;
        this.sql.exec(`UPDATE gc_condemned SET deleting_since = ? WHERE hash = ?`, this.now(), r.hash);
        await this.runDeletion(r.hash);
        const del = this.sql.exec<{ bytes: number }>(`SELECT bytes FROM gc_deleted WHERE hash = ?`, r.hash).toArray()[0];
        out.objects++;
        out.bytes += del?.bytes ?? 0;
        if (out.sample.length < 10) out.sample.push(r.hash);
      }
    };
    await Promise.all(Array.from({ length: Math.min(SWEEP_CONCURRENCY, rows.length) }, worker));
    return out;
  }

  /** The objects `owner` alone holds, one page from `after`: what a purge of it would condemn (a preview; changes nothing). */
  async previewOwner(owner: string, after?: string, limit = 1000): Promise<{ objects: number; bytes: number; unknownBytes: number; sample: string[]; after?: string; done: boolean }> {
    checkOwner(owner);
    const n = Math.min(5000, Math.max(1, Math.floor(limit)));
    const rows = this.sql.exec<{ hash: string; bytes: number | null }>(
      `SELECT w.hash, o.bytes FROM gc_owners w LEFT JOIN gc_objects o ON o.hash = w.hash
       WHERE w.owner = ? AND w.hash > ? AND NOT EXISTS (SELECT 1 FROM gc_owners x WHERE x.hash = w.hash AND x.owner != ?)
       ORDER BY w.hash LIMIT ?`,
      owner, after ?? "", owner, n,
    ).toArray();
    let bytes = 0;
    let unknownBytes = 0;
    for (const r of rows) {
      if ((r.bytes ?? -1) < 0) unknownBytes++;
      else bytes += r.bytes!;
    }
    return {
      objects: rows.length, bytes, unknownBytes, sample: rows.slice(0, 10).map((r) => r.hash),
      ...(rows.length ? { after: rows[rows.length - 1]!.hash } : {}), done: rows.length < n,
    };
  }

  /** Owners of each hash (verification and the orphan analysis). */
  async ownersOf(hashes: string[]): Promise<Record<string, { owners: string[]; condemned: boolean; deleting: boolean; deleted: boolean }>> {
    const out: Record<string, { owners: string[]; condemned: boolean; deleting: boolean; deleted: boolean }> = {};
    const valid = [...new Set(hashes.slice(0, 1000).filter((h) => HASH_RE.test(h)))];
    for (const h of valid) {
      out[h] = { owners: [], condemned: false, deleting: false, deleted: false };
    }
    forEachChunk(valid, (chunk) => {
      const chunkJson = JSON.stringify(chunk);
      for (const r of this.sql.exec<{ hash: string; owner: string }>(
        `SELECT hash, owner FROM gc_owners WHERE hash IN (SELECT value FROM json_each(?1)) ORDER BY hash, owner`,
        chunkJson,
      )) {
        out[r.hash]!.owners.push(r.owner);
      }
      for (const r of this.sql.exec<{ hash: string; d: number }>(
        `SELECT hash, deleting_since AS d FROM gc_condemned WHERE hash IN (SELECT value FROM json_each(?1))`,
        chunkJson,
      )) {
        const entry = out[r.hash]!;
        entry.condemned = true;
        if (Number(r.d) > 0) entry.deleting = true;
      }
      for (const r of this.sql.exec<{ hash: string }>(
        `SELECT hash FROM gc_deleted WHERE hash IN (SELECT value FROM json_each(?1))`,
        chunkJson,
      )) {
        out[r.hash]!.deleted = true;
      }
    });
    return out;
  }

  /** Hashes with at least one owner, a page from `after` (the orphan analysis diffs R2's listing against these). */
  async ownedHashes(after?: string, limit = 5000): Promise<{ hashes: string[]; done: boolean }> {
    const n = Math.min(10_000, Math.max(1, Math.floor(limit)));
    const hashes = this.sql.exec<{ hash: string }>(
      `SELECT DISTINCT hash FROM gc_owners WHERE hash > ? ORDER BY hash LIMIT ?`, after ?? "", n,
    ).toArray().map((r) => r.hash);
    return { hashes, done: hashes.length < n };
  }

  async shardStats(): Promise<GcShardStats> {
    const one = (q: string) => Number(this.sql.exec<{ n: number }>(q).one().n ?? 0);
    return {
      objects: one(`SELECT COUNT(*) AS n FROM gc_objects`),
      ownerRows: one(`SELECT COUNT(*) AS n FROM gc_owners`),
      condemned: one(`SELECT COUNT(*) AS n FROM gc_condemned`),
      deleting: one(`SELECT COUNT(*) AS n FROM gc_condemned WHERE deleting_since > 0`),
      deadOwners: one(`SELECT COUNT(*) AS n FROM gc_dead_owners`),
      deleted: one(`SELECT COUNT(*) AS n FROM gc_deleted`),
      deletedBytes: one(`SELECT COALESCE(SUM(bytes), 0) AS n FROM gc_deleted`),
    };
  }

  // ---------------------------------------------------------------- control

  private backfillState(): GcBackfillState {
    return this.ctx.storage.kv.get<GcBackfillState>("gc_backfill") ?? { state: "none" };
  }

  /** Records a lineage of `tenant` (its first flush, or its backfill), so a purge finds lineages no repository names. */
  async noteLineage(tenant: string, lineage: string): Promise<void> {
    checkOwner(tenant);
    if (!lineage || lineage.length > 200) throw new ApiError(400, "invalid_request", "a lineage name is required");
    this.sql.exec(`INSERT OR IGNORE INTO gc_lineages (tenant, lineage, at) VALUES (?, ?, ?)`, tenant, lineage, this.now());
  }

  /** A lineage Durable Object (by id) finished its backfill. */
  async noteBackfilled(objectId: string, lineage: string | null, tenant: string | null, objects: number): Promise<void> {
    this.sql.exec(
      `INSERT OR REPLACE INTO gc_backfilled (object_id, lineage, tenant, objects, at) VALUES (?, ?, ?, ?, ?)`,
      objectId, lineage, tenant, objects, this.now(),
    );
    if (tenant && lineage) await this.noteLineage(tenant, lineage);
  }

  /**
   * Forgets a backfill (running or complete): no sweep deletes until a new one completes. Run it after anything that
   * may have let lineages write without registering, e.g. a rollback of the camelfs script to a version before the
   * object index.
   */
  async resetBackfill(note?: string): Promise<GcBackfillState> {
    const next: GcBackfillState = { state: "none", ...(note ? { note } : {}) };
    this.ctx.storage.kv.put("gc_backfill", next);
    logEvent("camelfs_gc_backfill_reset", { note: note ?? "" });
    return next;
  }

  async startBackfill(note?: string): Promise<GcBackfillState> {
    const cur = this.backfillState();
    if (cur.state === "complete") return cur;
    const next: GcBackfillState = { state: "running", startedAt: cur.startedAt ?? this.now(), ...(note ? { note } : {}) };
    this.ctx.storage.kv.put("gc_backfill", next);
    return next;
  }

  /**
   * Marks the backfill complete: the operator's driver listed `listedIds` lineage Durable Objects (every one with
   * storage, from the Cloudflare API) after the deploy, and each of them answered its backfill as done here.
   */
  async completeBackfill(listedIds: string[]): Promise<GcBackfillState> {
    const cur = this.backfillState();
    if (cur.state !== "running") throw new ApiError(409, "camelfs_gc_refused", `the backfill is ${cur.state}, not running`);
    if (!Array.isArray(listedIds) || listedIds.length === 0) throw new ApiError(400, "invalid_request", "listedIds is the list of lineage object ids");
    const uniqueIds = [...new Set(listedIds)];
    const seenAt = new Map<string, number>();
    forEachChunk(uniqueIds, (chunk) => {
      for (const row of this.sql.exec<{ object_id: string; at: number }>(
        `SELECT object_id, at FROM gc_backfilled WHERE object_id IN (SELECT value FROM json_each(?1))`,
        JSON.stringify(chunk),
      )) {
        seenAt.set(row.object_id, row.at);
      }
    });
    const minAt = cur.startedAt ?? 0;
    const missing = uniqueIds.filter((id) => {
      const at = seenAt.get(id);
      return at === undefined || at < minAt;
    });
    if (missing.length) {
      throw new ApiError(409, "camelfs_gc_refused", `${missing.length} listed lineages have no backfill since the backfill started (first: ${missing.slice(0, 5).join(", ")})`);
    }
    const next: GcBackfillState = { ...cur, state: "complete", completedAt: this.now(), listed: new Set(listedIds).size, backfilled: this.sql.exec<{ n: number }>(`SELECT COUNT(*) AS n FROM gc_backfilled`).one().n };
    this.ctx.storage.kv.put("gc_backfill", next);
    logEvent("camelfs_gc_backfill_complete", { listed: next.listed, backfilled: next.backfilled });
    return next;
  }

  /** Whether a shard may delete `owner`'s condemned objects now: a complete backfill and an approved purge. */
  async authorizeDelete(owner: string): Promise<{ ok: boolean; reason: string }> {
    const backfill = this.backfillState();
    if (backfill.state !== "complete") return { ok: false, reason: `the object backfill is ${backfill.state}: no object may be deleted until it completes` };
    const purge = this.sql.exec<{ approved: number; state: string }>(`SELECT approved, state FROM gc_purges WHERE owner = ?`, owner).toArray()[0];
    if (!purge) return { ok: false, reason: `no purge of ${owner}` };
    if (!purge.approved) return { ok: false, reason: `the purge of ${owner} is not approved for deletion (dry run only)` };
    return { ok: true, reason: "approved" };
  }

  /**
   * Starts (or answers) the purge of `owner`. A tenant purge deletes its lineages, removes it as an owner everywhere,
   * waits out the grace period and sweeps: a dry run unless `approve` (an explicit real sweep). An orphan run
   * (`orphans:<id>`) has its objects condemned by the operator's listing (condemnOrphans) and skips to the wait.
   */
  async startPurge(req: { owner: string; kind: "tenant" | "orphans"; graceMs?: number; approve?: boolean; by?: string }): Promise<GcPurgeView> {
    checkOwner(req.owner);
    if (req.kind === "orphans" ? !req.owner.startsWith("orphans:") : req.owner.startsWith("orphans:")) {
      throw new ApiError(400, "invalid_request", "an orphan run is named orphans:<id>, and a tenant is not");
    }
    const graceMs = req.graceMs ?? GC_DEFAULT_GRACE_MS;
    if (!Number.isSafeInteger(graceMs) || graceMs < GC_MIN_GRACE_MS) {
      throw new ApiError(400, "invalid_request", `a grace period is at least ${GC_MIN_GRACE_MS} ms`);
    }
    if (req.kind === "tenant" && !this.purgeRow(req.owner)) {
      // A purge deletes the tenant's lineages first: before they were backfilled, its objects from before the index
      // would never be registered, never condemned, and stay in R2.
      const backfill = this.backfillState();
      if (backfill.state !== "complete") {
        throw new ApiError(409, "camelfs_gc_refused", `the object backfill is ${backfill.state}: a tenant purge waits for it to complete`);
      }
    }
    if (req.kind === "tenant") {
      // Only an account an operator suspended by hand: a purge never starts on a live account by a typo.
      const status = await getTenantStub(this.env, req.owner).getAbuseStatus();
      if (!status.suspended || status.suspensionKind !== "manual") {
        throw new ApiError(409, "camelfs_gc_refused", `tenant ${req.owner} is not manually suspended; suspend it before purging its files`);
      }
    }
    const existing = this.purgeRow(req.owner);
    if (existing) {
      if (req.approve && !existing.approved) return this.approvePurge(req.owner, req.by);
      return purgeView(existing);
    }
    const now = this.now();
    this.sql.exec(
      `INSERT INTO gc_purges (owner, kind, requested_at, grace_ms, approved, state, step_json, eligible_at, report_json, updated_at, requested_by)
       VALUES (?, ?, ?, ?, ?, ?, '{}', ?, ?, ?, ?)`,
      req.owner, req.kind, now, graceMs, req.approve ? 1 : 0, req.kind === "orphans" ? "waiting" : "lineages",
      req.kind === "orphans" ? now + graceMs : 0, JSON.stringify(emptyReport()), now, req.by ?? "",
    );
    logEvent("camelfs_gc_purge_started", { owner: req.owner, kind: req.kind, graceMs, approved: Boolean(req.approve), by: req.by ?? "" });
    await this.armAlarm(now);
    return purgeView(this.purgeRow(req.owner)!);
  }

  /** Approves real deletion for a purge (the explicit flag); its next sweep deletes. A done dry run sweeps again. */
  async approvePurge(owner: string, by?: string): Promise<GcPurgeView> {
    const row = this.purgeRow(owner);
    if (!row) throw new ApiError(404, "not_found", `no purge of ${owner}`);
    const now = this.now();
    const step: PurgeStep = row.state === "done" ? {} : (JSON.parse(row.step_json) as PurgeStep);
    const report = { ...emptyReport(), ...(JSON.parse(row.report_json) as Partial<PurgeReport>) };
    // A finished purge sweeps again from the first shard, counting afresh.
    if (row.state === "done") report.swept = { mode: "delete", objects: 0, bytes: 0, unknownBytes: 0, sample: [] };
    this.sql.exec(
      `UPDATE gc_purges SET approved = 1, state = CASE WHEN state = 'done' THEN 'sweeping' ELSE state END, step_json = ?, report_json = ?, updated_at = ? WHERE owner = ?`,
      JSON.stringify(step), JSON.stringify(report), now, owner,
    );
    logEvent("camelfs_gc_purge_approved", { owner, by: by ?? "" });
    await this.armAlarm(now);
    return purgeView(this.purgeRow(owner)!);
  }

  private purgeRow(owner: string): GcPurgeRow | null {
    return (this.sql.exec(`SELECT * FROM gc_purges WHERE owner = ?`, owner).toArray()[0] as unknown as GcPurgeRow | undefined) ?? null;
  }

  async status(): Promise<{ backfill: GcBackfillState; purges: GcPurgeView[]; backfilledLineages: number; knownLineages: number }> {
    const purges = (this.sql.exec(`SELECT * FROM gc_purges ORDER BY requested_at DESC LIMIT 100`).toArray() as unknown as GcPurgeRow[]).map(purgeView);
    return {
      backfill: this.backfillState(),
      purges,
      backfilledLineages: this.sql.exec<{ n: number }>(`SELECT COUNT(*) AS n FROM gc_backfilled`).one().n,
      knownLineages: this.sql.exec<{ n: number }>(`SELECT COUNT(*) AS n FROM gc_lineages`).one().n,
    };
  }

  private async armAlarm(at: number): Promise<void> {
    const real = Date.now() + Math.max(0, at - this.now());
    const cur = await this.ctx.storage.getAlarm();
    if (cur === null || cur > real) await this.ctx.storage.setAlarm(real);
  }

  async alarm(): Promise<void> {
    const now = this.now();
    const active = this.sql.exec<{ owner: string }>(`SELECT owner FROM gc_purges WHERE state != 'done' ORDER BY requested_at`).toArray();
    let next: number | null = null;
    for (const { owner } of active) {
      let at: number | null;
      try {
        at = await this.advancePurge(owner);
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        this.sql.exec(`UPDATE gc_purges SET error = ?, updated_at = ? WHERE owner = ?`, message.slice(0, 500), this.now(), owner);
        logEvent("camelfs_gc_purge_step_failed", { owner, error: message }, { level: "warn" });
        // A refused sweep (backfill not complete) waits longer than a transient failure.
        at = this.now() + ((err as { code?: string })?.code === "camelfs_gc_refused" ? 10 * PURGE_RETRY_MS * 2 : PURGE_RETRY_MS);
      }
      if (at !== null) next = next === null ? at : Math.min(next, at);
    }
    // `next` is on this instance's clock (a test may move it); the alarm runs on the platform's.
    if (next !== null) await this.ctx.storage.setAlarm(Date.now() + Math.max(next - now, 1_000));
  }

  /** Runs `step` once (or `n` times) for tests and operators who do not want to wait for the alarm. */
  async runPurgeSteps(owner: string, n = 1): Promise<GcPurgeView | null> {
    for (let i = 0; i < n; i++) {
      const row = this.purgeRow(owner);
      if (!row || row.state === "done") break;
      const at = await this.advancePurge(owner);
      if (at !== null && at > this.now()) break;
    }
    const row = this.purgeRow(owner);
    return row ? purgeView(row) : null;
  }

  private readonly purgeSteps = new Map<string, Promise<number | null>>();

  /** One bounded step of a purge, one at a time per owner (the alarm and an operator may both ask). */
  private advancePurge(owner: string): Promise<number | null> {
    const running = this.purgeSteps.get(owner);
    if (running) return running;
    const step = this.advancePurgeOnce(owner);
    this.purgeSteps.set(owner, step);
    const clear = () => { if (this.purgeSteps.get(owner) === step) this.purgeSteps.delete(owner); };
    step.then(clear, clear);
    return step;
  }

  /** One bounded step of a purge. Returns when the next step is due, or null when the purge is done. */
  private async advancePurgeOnce(owner: string): Promise<number | null> {
    const row = this.purgeRow(owner);
    if (!row || row.state === "done") return null;
    const step = JSON.parse(row.step_json) as PurgeStep;
    const report = { ...emptyReport(), ...(JSON.parse(row.report_json) as Partial<PurgeReport>) };
    const save = (state: GcPurgeRow["state"], s: PurgeStep, extra: { eligible_at?: number } = {}) => {
      this.sql.exec(
        `UPDATE gc_purges SET state = ?, step_json = ?, report_json = ?, error = NULL, updated_at = ?, eligible_at = COALESCE(?, eligible_at) WHERE owner = ?`,
        state, JSON.stringify(s), JSON.stringify(report), this.now(), extra.eligible_at ?? null, owner,
      );
    };
    const now = this.now();
    if (row.state === "lineages") {
      const lineages = this.env.CAMELFS_LINEAGE_DO;
      if (!lineages) throw new ApiError(503, "camelfs_not_configured", "CAMELFS_LINEAGE_DO is not configured");
      // 1. Lineages the tenant's repositories name, a page per step.
      if (!step.reposDone) {
        const tenant = getTenantStub(this.env, owner);
        let page: { repos: Array<{ lineage: string }>; nextCursor?: string };
        try {
          page = await tenant.listRepos({ limit: 200, ...(step.repoCursor ? { cursor: step.repoCursor } : {}) });
        } catch (err) {
          if ((err as { status?: number })?.status !== 404) throw err;
          page = { repos: [] }; // no tenant profile: no repositories
        }
        if (page.repos.length > 0) {
          this.ctx.storage.transactionSync(() => {
            forEachChunk(page.repos, (chunk) => {
              this.sql.exec(
                `INSERT OR IGNORE INTO gc_lineages (tenant, lineage, at) SELECT ?1, value, ?2 FROM json_each(?3)`,
                owner, now, JSON.stringify(chunk.map((r) => r.lineage)),
              );
            });
          });
        }
        save("lineages", { ...step, repoCursor: page.nextCursor ?? null, reposDone: !page.nextCursor });
        return this.now();
      }
      // 2. Every lineage known for the tenant (repositories, first flushes, backfill), a few per step.
      const batch = this.sql.exec<{ lineage: string }>(
        `SELECT lineage FROM gc_lineages WHERE tenant = ? AND lineage > ? ORDER BY lineage LIMIT ?`,
        owner, step.after ?? "", PURGE_LINEAGES_PER_STEP,
      ).toArray();
      const results = await mapWithConcurrency(batch, SWEEP_CONCURRENCY, async ({ lineage }) => ({
        lineage,
        res: await lineages.get(lineages.idFromName(lineage)).deleteLineageForPurge(owner),
      }));
      for (const { lineage, res } of results) {
        if (res.deleted) report.lineagesDeleted++;
        else report.lineagesMissing++;
        if (res.reason === "other_tenant") logEvent("camelfs_gc_purge_foreign_lineage", { owner, lineage }, { level: "warn" });
      }
      if (batch.length < PURGE_LINEAGES_PER_STEP) {
        save("unregister", { shard: 0 });
      } else {
        save("lineages", { ...step, after: batch[batch.length - 1]!.lineage });
      }
      return this.now();
    }
    if (row.state === "unregister") {
      const shard = step.shard ?? 0;
      if (shard >= GC_SHARD_COUNT) {
        save("waiting", {}, { eligible_at: this.now() + row.grace_ms });
        return this.now() + row.grace_ms;
      }
      const res = await gcShard(this.env, gcShardNames()[shard]!).unregisterOwner(owner, row.grace_ms);
      report.ownerRowsRemoved += res.removed;
      report.condemned += res.condemned;
      save("unregister", { shard: res.done ? shard + 1 : shard });
      return this.now();
    }
    if (row.state === "waiting") {
      if (now < row.eligible_at) return row.eligible_at;
      report.swept = { mode: row.approved ? "delete" : "dry-run", objects: 0, bytes: 0, unknownBytes: 0, sample: [] };
      save("sweeping", { shard: 0 });
      return this.now();
    }
    // sweeping
    const shard = step.shard ?? 0;
    if (shard >= GC_SHARD_COUNT) {
      save("done", {});
      logEvent("camelfs_gc_purge_done", { owner, ...report.swept });
      return null;
    }
    const mode = row.approved ? "delete" : "dry-run";
    if (report.swept.mode !== mode) report.swept = { mode, objects: 0, bytes: 0, unknownBytes: 0, sample: [] };
    const res = await gcShard(this.env, gcShardNames()[shard]!).sweep({ owner, mode, ...(step.after ? { after: step.after } : {}) });
    report.swept.objects += res.objects;
    report.swept.bytes += res.bytes;
    report.swept.unknownBytes += res.unknownBytes;
    for (const h of res.sample) if (report.swept.sample.length < 20) report.swept.sample.push(h);
    save("sweeping", res.done ? { shard: shard + 1 } : { shard, ...(res.after ? { after: res.after } : {}) });
    return this.now();
  }

  // ---------------------------------------------------------------- tests

  private now(): number {
    return Date.now() + this.clockOffsetMs;
  }

  /** Tests only (CAMELFS_TEST_HOOKS=true): move this instance's clock forward by `ms`. */
  async setTestClockOffset(ms: number): Promise<void> {
    if (this.env.CAMELFS_TEST_HOOKS !== "true") throw new ApiError(404, "not_found", "test hooks are off");
    this.clockOffsetMs = ms;
  }

  /** Tests only (CAMELFS_TEST_HOOKS=true): hold the next deletion (of `hash`, or any) `ms` before its R2 delete. */
  async setTestHook(at: "before_r2_delete", ms = 0, hash?: string): Promise<void> {
    if (this.env.CAMELFS_TEST_HOOKS !== "true") throw new ApiError(404, "not_found", "test hooks are off");
    this.testHooks.set(hash ? `${at}:${hash}` : at, ms);
  }

  /** Tests only: mark `hash` as being deleted without deleting it, as an eviction mid-deletion leaves it. */
  async testMarkDeleting(hash: string): Promise<boolean> {
    if (this.env.CAMELFS_TEST_HOOKS !== "true") throw new ApiError(404, "not_found", "test hooks are off");
    return this.sql.exec(`UPDATE gc_condemned SET deleting_since = ? WHERE hash = ?`, this.now(), hash).rowsWritten > 0;
  }

  private async testHold(at: string): Promise<void> {
    const ms = this.testHooks.get(at);
    if (ms === undefined) return;
    this.testHooks.delete(at);
    await new Promise((r) => setTimeout(r, ms));
  }
}
