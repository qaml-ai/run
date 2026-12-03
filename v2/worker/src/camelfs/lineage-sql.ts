import * as Schema from "effect/Schema";

export const LineageRowSchema = Schema.Struct({
  lineage: Schema.String,
  tenant_id: Schema.String,
  default_ref: Schema.String,
  created_at: Schema.Number,
});
export type LineageRow = typeof LineageRowSchema.Type;

export const RefRowSchema = Schema.Struct({
  name: Schema.String,
  commit_hash: Schema.String,
  tree_hash: Schema.String,
  updated_at: Schema.Number,
  lease_holder: Schema.NullOr(Schema.String),
  lease_epoch: Schema.Number,
  lease_expires_at: Schema.Number,
});
export type RefRow = typeof RefRowSchema.Type;

export const VmRowSchema = Schema.Struct({
  vm_id: Schema.String,
  ref: Schema.String,
  holder: Schema.String,
  lease_epoch: Schema.Number,
  state: Schema.Literals(["running", "stopped", "lost"]),
  head_commit: Schema.String,
  vcpus: Schema.Number,
  memory_mib: Schema.Number,
  idle_timeout_s: Schema.Number,
  created_at: Schema.Number,
  last_active_at: Schema.Number,
  lease_expires_at: Schema.Number,
  total_duration_ms: Schema.Number,
  billed_ms: Schema.Number,
  sync_failures: Schema.Number,
  /** Once requested, every reaper/recovery path must preserve the suspended VM's dirty data. */
  abuse_stop_requested: Schema.mutableKey(Schema.Number),
  /** Until when a dispatched command keeps this VM busy (0 = idle); durable, unlike activeExecs. */
  busy_until: Schema.Number,
  /** `vmEgressKey` of the policy and vault variables the VM was booted under ("" unrestricted, none). */
  network_key: Schema.String,
  env_key: Schema.optionalKey(Schema.String),
  /** The instance type the VM's container started at, always named ("": a VM booted before sizes). */
  size_key: Schema.optionalKey(Schema.String),
  /** `workspaceAccessKey` of the read-only policy the VM was mounted under ("" writable). */
  access_key: Schema.String,
});
export type VmRow = typeof VmRowSchema.Type;

export const VmReapRowSchema = VmRowSchema.mapFields(({
  vm_id, last_active_at, idle_timeout_s, lease_expires_at, busy_until, abuse_stop_requested, sync_failures,
}) => ({ vm_id, last_active_at, idle_timeout_s, lease_expires_at, busy_until, abuse_stop_requested, sync_failures }));

const META_SIZE_BACKFILL_KEY = "camelfs:metaSizeBackfilled";
const META_SIZE_BACKFILL_BATCH = 500;

export function initLineageSchema(storage: DurableObjectStorage): void {
  storage.sql.exec(`
    CREATE TABLE IF NOT EXISTS lineage_meta (
      id INTEGER PRIMARY KEY CHECK (id = 1),
      lineage TEXT NOT NULL,
      tenant_id TEXT NOT NULL,
      default_ref TEXT NOT NULL,
      created_at INTEGER NOT NULL
    );

    CREATE TABLE IF NOT EXISTS refs (
      name TEXT PRIMARY KEY,
      commit_hash TEXT NOT NULL,
      tree_hash TEXT NOT NULL,
      updated_at INTEGER NOT NULL,
      lease_holder TEXT,
      lease_epoch INTEGER NOT NULL DEFAULT 0,
      lease_expires_at INTEGER NOT NULL DEFAULT 0
    );

    CREATE TABLE IF NOT EXISTS vms (
      vm_id TEXT PRIMARY KEY,
      ref TEXT NOT NULL,
      holder TEXT NOT NULL,
      lease_epoch INTEGER NOT NULL,
      state TEXT NOT NULL,
      head_commit TEXT NOT NULL,
      vcpus INTEGER NOT NULL,
      memory_mib INTEGER NOT NULL,
      idle_timeout_s INTEGER NOT NULL,
      created_at INTEGER NOT NULL,
      last_active_at INTEGER NOT NULL,
      lease_expires_at INTEGER NOT NULL,
      total_duration_ms INTEGER NOT NULL DEFAULT 0,
      billed_ms INTEGER NOT NULL DEFAULT 0
    );

    CREATE TABLE IF NOT EXISTS exec_receipts (
      vm_id TEXT NOT NULL,
      exec_id TEXT NOT NULL,
      response_json TEXT NOT NULL,
      created_at INTEGER NOT NULL,
      PRIMARY KEY (vm_id, exec_id)
    );

    -- A receipt's stdout and stderr, in pieces that keep every row under SQLite's 2 MB row limit (two full streams
    -- in one JSON row did not fit). Pruned with their receipt.
    CREATE TABLE IF NOT EXISTS exec_receipt_outputs (
      vm_id TEXT NOT NULL,
      exec_id TEXT NOT NULL,
      stream TEXT NOT NULL,
      part INTEGER NOT NULL,
      text TEXT NOT NULL,
      created_at INTEGER NOT NULL,
      PRIMARY KEY (vm_id, exec_id, stream, part)
    );

    -- Delta ids of a commit the daemon has not been told about yet. Written with the commit; the ack is retried
    -- before the VM's next command or collect, so the daemon's baseline never lags a published head.
    CREATE TABLE IF NOT EXISTS pending_acks (
      vm_id TEXT NOT NULL,
      delta_id TEXT NOT NULL,
      created_at INTEGER NOT NULL,
      PRIMARY KEY (vm_id, delta_id)
    );

    CREATE TABLE IF NOT EXISTS meta_objects (
      hash TEXT PRIMARY KEY,
      kind TEXT NOT NULL,
      json_body TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS hot_blobs (
      hash TEXT PRIMARY KEY,
      data BLOB NOT NULL,
      size INTEGER NOT NULL,
      updated_at INTEGER NOT NULL
    );

    CREATE TABLE IF NOT EXISTS r2_outbox (
      hash TEXT PRIMARY KEY,
      kind TEXT NOT NULL,
      data BLOB NOT NULL,
      created_at INTEGER NOT NULL
    );

    -- Every commit hash that belongs to this lineage (64-byte rows, never pruned). Membership
    -- checks for "read at commit X" are a point lookup instead of a BFS over the whole history.
    CREATE TABLE IF NOT EXISTS commit_index (
      hash TEXT PRIMARY KEY
    );

    -- V2-L1: durable ownership, independent of the prunable blob/tree caches.
    CREATE TABLE IF NOT EXISTS blob_index (hash TEXT PRIMARY KEY);
    CREATE TABLE IF NOT EXISTS indexed_blob_trees (hash TEXT PRIMARY KEY);

    -- The read-only workspace policy each holder (an agent id) writes under: workspaceAccessKey, never "".
    CREATE TABLE IF NOT EXISTS holder_access (
      holder TEXT PRIMARY KEY,
      access_key TEXT NOT NULL,
      updated_at INTEGER NOT NULL
    );
  `);
  const columns = (table: "meta_objects" | "vms") =>
    new Set(storage.sql.exec<{ name: string }>(`PRAGMA table_info(${table})`).toArray().map((column) => column.name));
  const metaColumns = columns("meta_objects");
  if (!metaColumns.has("size")) {
    storage.sql.exec(`ALTER TABLE meta_objects ADD COLUMN size INTEGER NOT NULL DEFAULT 0`);
  }
  if (!metaColumns.has("created_at")) {
    storage.sql.exec(`ALTER TABLE meta_objects ADD COLUMN created_at INTEGER NOT NULL DEFAULT 0`);
  }
  // Rows from before the size column exist with size 0, which makes SUM(size) (the prune's input)
  // undercount a big existing lineage. Backfill once per lineage, in bounded batches.
  if (!storage.kv.get(META_SIZE_BACKFILL_KEY)) {
    for (;;) {
      const wrote = storage.sql.exec(
        `UPDATE meta_objects SET size = LENGTH(json_body)
         WHERE hash IN (SELECT hash FROM meta_objects WHERE size = 0 LIMIT ${META_SIZE_BACKFILL_BATCH})`,
      ).rowsWritten;
      if (wrote < META_SIZE_BACKFILL_BATCH) break;
    }
    storage.kv.put(META_SIZE_BACKFILL_KEY, 1);
  }
  storage.sql.exec(`
    CREATE INDEX IF NOT EXISTS idx_meta_objects_created ON meta_objects (created_at);
    CREATE INDEX IF NOT EXISTS idx_hot_blobs_updated ON hot_blobs (updated_at);
    CREATE INDEX IF NOT EXISTS idx_exec_receipts_created ON exec_receipts (created_at);
    CREATE INDEX IF NOT EXISTS idx_exec_receipt_outputs_created ON exec_receipt_outputs (created_at);
  `);
  const vmColumns = columns("vms");
  const vmMigrations = {
    sync_failures: "INTEGER NOT NULL DEFAULT 0",
    busy_until: "INTEGER NOT NULL DEFAULT 0",
    abuse_stop_requested: "INTEGER NOT NULL DEFAULT 0",
    network_key: "TEXT NOT NULL DEFAULT ''",
    access_key: "TEXT NOT NULL DEFAULT ''",
    env_key: "TEXT NOT NULL DEFAULT ''",
    size_key: "TEXT NOT NULL DEFAULT ''",
  };
  for (const [name, definition] of Object.entries(vmMigrations)) {
    if (!vmColumns.has(name)) storage.sql.exec(`ALTER TABLE vms ADD COLUMN ${name} ${definition}`);
  }
}
