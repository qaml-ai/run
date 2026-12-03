/**
 * AgentCoreDO: one SQLite Durable Object per tenant (`idFromName(tenantId)`) holding everything the AgentCore facade
 * keeps that camelRun has no native home for:
 *  - SigV4 access keys (sealed secret + the camelRun API key they wrap),
 *  - Memory resources, short-term events and long-term memory records.
 *
 * The object name is the authenticated tenant id, so one tenant can never address another tenant's rows; nothing in
 * a request body or path can choose the object.
 *
 * Provisioning: the constructor creates nothing. The schema is created by the first write, and every write happens
 * after authentication. The one call made before authentication, `getAccessKey`, is a read that creates no tables
 * (and the caller only makes it for access-key ids whose vault MAC verifies, i.e. ids minted for this tenant).
 *
 * Reads are bounded in SQL: filters, ordering and keyset pagination run in SQLite, payload columns are only selected
 * when returned, and retrieval uses an FTS5 index (BM25) rather than tokenizing records in JavaScript. A page holds at
 * most 100 items, so a request materializes at most 100 rows plus a few small lookups. Nothing is dropped past a
 * window: every list paginates over all matching rows, and retrieval ranks every record that matches a query term.
 *
 * Expiry: events expire `eventExpiryDuration` days after insertion, records at `expiresAt`. Reads, quotas and
 * deduplication ignore expired rows; writes prune a bounded batch first; the object's own alarm deletes the rest in
 * bounded batches (this is not AgentDO, so it does not go through AlarmJobs).
 */
import { DurableObject } from "cloudflare:workers";
import * as Cause from "effect/Cause";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Schema from "effect/Schema";
import { DoSqlite, SqlStorageError } from "../../effect/do-sqlite.ts";
import type { Env } from "../../types.ts";
import { decodeCursor, encodeCursor, encodeOffset } from "./cursor.ts";

export { decodeCursor, decodeToken, encodeCursor, encodeOffset } from "./cursor.ts";

export type Json = null | boolean | number | string | Json[] | { [k: string]: Json };
export type JsonObject = { [k: string]: Json };

/** Caps per tenant. Measured in tests/agentcore-security.test.ts (rows read and bytes materialized per request). */
export const LIMITS = {
  memoriesPerTenant: 100,
  eventsPerSession: 20_000,
  eventsPerMemory: 500_000,
  recordsPerMemory: 100_000,
  /** Serialized payload + metadata + branch of one event, UTF-8 bytes. */
  eventPayloadBytes: 256 * 1024,
  /** Serialized text + metadata + namespace + strategy of one record, UTF-8 bytes (checked again after updates). */
  recordBytes: 48 * 1024,
  /** Serialized memory resource (description, strategies), UTF-8 bytes. */
  memoryResourceBytes: 64 * 1024,
  accessKeysPerTenant: 20,
  pageMax: 100,
} as const;

/** How often the cleanup alarm runs while the object holds data, and how much one run (or one write) deletes. */
const CLEANUP_INTERVAL_MS = 6 * 60 * 60 * 1000;
const CLEANUP_RETRY_MS = 30_000;
const CLEANUP_BATCH = 2_000;
const WRITE_PRUNE_BATCH = 500;

export interface AccessKeyRow {
  accessKeyId: string;
  name: string;
  apiKeyId: string;
  sealed: string;
  createdAt: number;
  lastUsedAt: number | null;
}

export interface MemoryResource {
  id: string;
  arn: string;
  name: string;
  description?: string;
  eventExpiryDuration: number;
  strategies: JsonObject[];
  status: "ACTIVE" | "DELETING";
  createdAt: number;
  updatedAt: number;
  importedFrom?: string;
  /** Changes on every create and update (ac_memories.etag); not part of the AWS shape and never stored in `json`. */
  etag?: string;
}

/** The fields UpdateMemory may change. Identity and provenance (id, arn, name, importedFrom, createdAt) never change. */
export interface MemoryMutable {
  description?: string;
  eventExpiryDuration: number;
  strategies: JsonObject[];
  updatedAt: number;
}

const CountRow = Schema.Struct({ n: Schema.Number });
const JsonObjectSchema = Schema.Record(Schema.String, Schema.MutableJson);
const decodeMemory = Schema.decodeUnknownSync(Schema.fromJsonString(Schema.StructWithRest(
  Schema.Struct({
    id: Schema.String, arn: Schema.String, name: Schema.String,
    description: Schema.optionalKey(Schema.String),
    eventExpiryDuration: Schema.Number,
    strategies: Schema.mutable(Schema.Array(JsonObjectSchema)),
    status: Schema.Literals(["ACTIVE", "DELETING"]),
    createdAt: Schema.Number, updatedAt: Schema.Number,
    importedFrom: Schema.optionalKey(Schema.String),
  }),
  [JsonObjectSchema],
)));
const decodePayload = Schema.decodeUnknownSync(Schema.fromJsonString(Schema.mutable(Schema.Array(Schema.MutableJson))));
const decodeMetadata = Schema.decodeUnknownSync(Schema.fromJsonString(JsonObjectSchema));

const newEtag = () => hexId(12);
const withoutEtag = (mem: MemoryResource): MemoryResource => { const { etag: _e, ...rest } = mem; return rest; };

export interface StoredEvent {
  memoryId: string;
  actorId: string;
  sessionId: string;
  eventId: string;
  eventTimestamp: number; // ms
  payload: Json[];
  branch?: { name: string; rootEventId?: string };
  metadata?: JsonObject;
}

export interface StoredRecord {
  memoryRecordId: string;
  memoryStrategyId: string;
  namespaces: string[];
  content: { text: string };
  createdAt: number; // ms
  timestamp?: number; // ms
  metadata?: JsonObject;
  expiresAt?: number;
  score?: number;
}

/** A validated filter (see memory.ts `validateFilters`): one metadata key, an operator and, unless (NOT_)EXISTS, one value member. */
export interface MetadataFilter {
  key: string;
  operator: string;
  value?: { member: "stringValue" | "numberValue" | "dateTimeValue" | "stringListValue"; value: string | number | string[] };
}

function randomAlnum(n: number): string {
  const alphabet = "abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789";
  const bytes = crypto.getRandomValues(new Uint8Array(n));
  let s = "";
  for (const b of bytes) s += alphabet[b % alphabet.length];
  return s;
}

function hexId(bytes: number): string {
  return [...crypto.getRandomValues(new Uint8Array(bytes))].map((b) => b.toString(16).padStart(2, "0")).join("");
}

export function newMemoryId(name: string): string {
  return `${name}-${randomAlnum(10)}`;
}

export function newRecordId(): string {
  return `mem-${hexId(18)}`; // 40 chars, matches MemoryRecordId (min 40)
}

export function newEventId(tsMs: number): string {
  return `${tsMs}#${hexId(8)}`;
}

const utf8 = new TextEncoder();
const jsonBytes = (v: unknown) => utf8.encode(JSON.stringify(v) ?? "").byteLength;

const STOP = new Set(["the", "a", "an", "and", "or", "of", "to", "in", "is", "are", "was", "for", "on", "with", "what", "who", "does", "do", "i", "my", "me", "you", "it", "that", "this"]);
export function queryTerms(text: string): string[] {
  return [...new Set((text.toLowerCase().match(/[\p{L}\p{N}]+/gu) ?? []).filter((t) => !STOP.has(t)))].slice(0, 32);
}

/**
 * The FTS token naming one memory: "m", the memory id's UTF-8 bytes in hex, "0". It is one unicode61 token, ends in a
 * digit so porter leaves it alone, and differs for every memory id.
 */
export function memoryToken(memoryId: string): string {
  return `m${[...utf8.encode(memoryId)].map((b) => b.toString(16).padStart(2, "0")).join("")}0`;
}

/**
 * An FTS5 MATCH expression scoped to one memory: its token in the `mtoken` column AND any of the query terms in
 * `text` (terms are letters and digits only, each quoted). FTS5 intersects the memory's posting list with the
 * terms', so other memories' records containing the terms are skipped in the index, not read and discarded.
 */
export function ftsQuery(memoryId: string, text: string): string | null {
  const terms = queryTerms(text);
  return terms.length ? `mtoken : "${memoryToken(memoryId)}" AND text : (${terms.map((t) => `"${t}"`).join(" OR ")})` : null;
}

type Row = Record<string, SqlStorageValue>;

/** Compile validated metadata filters to SQL over a JSON metadata column. Keys are validated (no quotes), values are bound. */
export function metadataSql(filters: MetadataFilter[] | undefined, col: string): { where: string[]; binds: SqlStorageValue[] } {
  const where: string[] = [];
  const binds: SqlStorageValue[] = [];
  for (const f of filters ?? []) {
    const key = `$."${f.key}"`;
    if (f.operator === "EXISTS") { where.push(`json_type(${col}, ?) IS NOT NULL`); binds.push(key); continue; }
    if (f.operator === "NOT_EXISTS") { where.push(`(${col} IS NULL OR json_type(${col}, ?) IS NULL)`); binds.push(key); continue; }
    const v = f.value!;
    if (f.operator === "CONTAINS") {
      where.push(`(EXISTS (SELECT 1 FROM json_each(${col}, ?) WHERE value = ?) OR instr(json_extract(${col}, ?), ?) > 0)`);
      binds.push(`${key}.stringListValue`, String(v.value), `${key}.stringValue`, String(v.value));
      continue;
    }
    const path = `${key}.${v.member}`;
    if (f.operator === "EQUALS_TO") {
      if (v.member === "stringListValue") { where.push(`json_extract(${col}, ?) = json(?)`); binds.push(path, JSON.stringify(v.value)); }
      else { where.push(`json_extract(${col}, ?) = ?`); binds.push(path, v.value as string | number); }
      continue;
    }
    const ops: Record<string, string> = { GREATER_THAN: ">", AFTER: ">", LESS_THAN: "<", BEFORE: "<", GREATER_THAN_OR_EQUALS: ">=", LESS_THAN_OR_EQUALS: "<=" };
    if (!Object.hasOwn(ops, f.operator)) throw new Error("invalid_filter");
    const op = ops[f.operator]!;
    where.push(`json_extract(${col}, ?) ${op} ?`);
    binds.push(path, v.value as string | number);
  }
  return { where, binds };
}

/** Namespace scoping in SQL, same rules as AgentCore: exact, a trailing-"/" namespace as a prefix, or a path. */
export function namespaceSql(namespace: string | undefined, namespacePath: string | undefined, col: string): { where: string; binds: SqlStorageValue[] } | null {
  if (namespace === undefined && namespacePath === undefined) return null;
  const parts: string[] = [];
  const binds: SqlStorageValue[] = [];
  if (namespace !== undefined) {
    parts.push(`${col} = ?`);
    binds.push(namespace);
    if (namespace.endsWith("/")) { parts.push(`substr(${col}, 1, ?) = ?`); binds.push(namespace.length, namespace); }
  }
  if (namespacePath !== undefined) {
    if (namespacePath === "/") parts.push("1");
    else {
      const p = namespacePath.endsWith("/") ? namespacePath : `${namespacePath}/`;
      parts.push(`${col} = ?`, `substr(${col}, 1, ?) = ?`);
      binds.push(namespacePath, p.length, p);
    }
  }
  return { where: `(${parts.join(" OR ")})`, binds };
}

const EVENT_COLS = "seq, memory_id, actor_id, session_id, event_id, event_ts, branch_name, branch_root, metadata";
const RECORD_COLS = "r.seq, r.record_id, r.strategy_id, r.namespace, r.text, r.metadata, r.created_at, r.ts, r.expires_at";

interface QueryStats { rowsRead: number; rowsReturned: number; bytes: number }

export class AgentCoreDO extends DurableObject<Env> {
  private readonly db: DoSqlite["Service"];
  private readonly clock = Effect.runSync(Clock.Clock);
  private schemaReady = false;
  private alarmArmed = false;
  private stats: QueryStats = { rowsRead: 0, rowsReturned: 0, bytes: 0 };

  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    this.db = Effect.runSync(DoSqlite.pipe(Effect.provide(DoSqlite.fromStorage(ctx.storage))));
  }

  private runSql<A, E>(effect: Effect.Effect<A, E>): A {
    const exit = Effect.runSyncExit(effect);
    if (Exit.isSuccess(exit)) return exit.value;
    const error = Cause.squash(exit.cause);
    throw error instanceof SqlStorageError ? error.cause : error;
  }

  private exec(query: string, ...binds: SqlStorageValue[]): ReadonlyArray<Row> {
    return this.runSql(this.db.exec(query, ...binds));
  }

  private count(query: string, ...binds: SqlStorageValue[]): number {
    const [row] = this.runSql(this.db.queryDecoded(CountRow, query, ...binds));
    return row!.n;
  }

  private hasSchema(): boolean {
    if (this.schemaReady) return true;
    const found = this.exec(`SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'ac_memories'`).length > 0;
    if (found) this.schemaReady = true;
    return found;
  }

  private schema(): void {
    if (this.schemaReady) return;
    this.exec(`
      CREATE TABLE IF NOT EXISTS ac_access_keys (access_key_id TEXT PRIMARY KEY, name TEXT NOT NULL, api_key_id TEXT NOT NULL, sealed TEXT NOT NULL, created_at INTEGER NOT NULL, last_used_at INTEGER);
      CREATE TABLE IF NOT EXISTS ac_memories (memory_id TEXT PRIMARY KEY, json TEXT NOT NULL, created_at INTEGER NOT NULL, etag TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS ac_events (
        seq INTEGER PRIMARY KEY AUTOINCREMENT,
        memory_id TEXT NOT NULL, actor_id TEXT NOT NULL, session_id TEXT NOT NULL, event_id TEXT NOT NULL,
        event_ts INTEGER NOT NULL, branch_name TEXT, branch_root TEXT, payload TEXT NOT NULL, metadata TEXT,
        created_at INTEGER NOT NULL, client_token TEXT,
        UNIQUE(memory_id, event_id)
      );
      CREATE INDEX IF NOT EXISTS ac_events_session ON ac_events(memory_id, actor_id, session_id, event_ts);
      CREATE INDEX IF NOT EXISTS ac_events_expiry ON ac_events(memory_id, created_at);
      CREATE INDEX IF NOT EXISTS ac_events_token ON ac_events(memory_id, client_token) WHERE client_token IS NOT NULL;
      CREATE TABLE IF NOT EXISTS ac_records (
        seq INTEGER PRIMARY KEY AUTOINCREMENT,
        record_id TEXT NOT NULL UNIQUE, memory_id TEXT NOT NULL, strategy_id TEXT NOT NULL, namespace TEXT NOT NULL,
        text TEXT NOT NULL, metadata TEXT, created_at INTEGER NOT NULL, ts INTEGER, expires_at INTEGER, mtoken TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS ac_records_memory ON ac_records(memory_id, created_at);
      CREATE INDEX IF NOT EXISTS ac_records_expiry ON ac_records(expires_at) WHERE expires_at IS NOT NULL;
      CREATE VIRTUAL TABLE IF NOT EXISTS ac_records_fts USING fts5(text, mtoken, content='ac_records', content_rowid='seq', tokenize='porter unicode61');
      CREATE TRIGGER IF NOT EXISTS ac_records_ai AFTER INSERT ON ac_records BEGIN
        INSERT INTO ac_records_fts(rowid, text, mtoken) VALUES (new.seq, new.text, new.mtoken);
      END;
      CREATE TRIGGER IF NOT EXISTS ac_records_ad AFTER DELETE ON ac_records BEGIN
        INSERT INTO ac_records_fts(ac_records_fts, rowid, text, mtoken) VALUES ('delete', old.seq, old.text, old.mtoken);
      END;
      CREATE TRIGGER IF NOT EXISTS ac_records_au AFTER UPDATE OF text, mtoken ON ac_records BEGIN
        INSERT INTO ac_records_fts(ac_records_fts, rowid, text, mtoken) VALUES ('delete', old.seq, old.text, old.mtoken);
        INSERT INTO ac_records_fts(rowid, text, mtoken) VALUES (new.seq, new.text, new.mtoken);
      END;
    `);
    this.schemaReady = true;
  }

  /** Run a read and account for the work it did (SQLite rows read, rows and bytes pulled into JavaScript). */
  private q(query: string, ...binds: SqlStorageValue[]): ReadonlyArray<Row> {
    if (this.env.AGENTCORE_QUERY_STATS !== "1") return this.exec(query, ...binds);
    // DoSqlite materializes the results and does not expose the Workerd cursor counters.
    const cursor = this.ctx.storage.sql.exec<Row>(query, ...binds);
    const rows = cursor.toArray();
    this.stats.rowsRead += cursor.rowsRead;
    this.stats.rowsReturned += rows.length;
    for (const r of rows) {
      for (const v of Object.values(r)) {
        if (typeof v === "string") this.stats.bytes += v.length;
        else if (v instanceof ArrayBuffer) this.stats.bytes += v.byteLength;
        else this.stats.bytes += 8;
      }
    }
    return rows;
  }

  /** Emit per-operation work when AGENTCORE_QUERY_STATS=1 (tests measure with it; off in deployed configs). */
  private report(op: string): void {
    if (this.env.AGENTCORE_QUERY_STATS === "1") {
      console.log(JSON.stringify({ agentcoreQuery: op, ...this.stats }));
    }
    this.stats = { rowsRead: 0, rowsReturned: 0, bytes: 0 };
  }

  private async armCleanup(): Promise<void> {
    if (this.alarmArmed) return;
    if ((await this.ctx.storage.getAlarm()) === null) await this.ctx.storage.setAlarm(this.clock.currentTimeMillisUnsafe() + CLEANUP_INTERVAL_MS);
    this.alarmArmed = true;
  }

  async alarm(): Promise<void> {
    this.alarmArmed = false;
    if (!this.hasSchema()) return;
    const more = this.pruneExpired(CLEANUP_BATCH);
    const hasData = this.exec(`SELECT EXISTS(SELECT 1 FROM ac_events) OR EXISTS(SELECT 1 FROM ac_records) AS x`)[0]?.x === 1;
    if (more || hasData) {
      await this.ctx.storage.setAlarm(this.clock.currentTimeMillisUnsafe() + (more ? CLEANUP_RETRY_MS : CLEANUP_INTERVAL_MS));
      this.alarmArmed = true;
    }
  }

  /**
   * Delete up to `budget` expired records, and up to `budget` expired events across all memories. Each kind has its
   * own budget, so an event backlog cannot starve record cleanup. Returns true if more may remain.
   */
  private pruneExpired(budget: number): boolean {
    const seqs = this.exec(`SELECT seq FROM ac_records WHERE expires_at IS NOT NULL AND expires_at <= ? LIMIT ?`, this.clock.currentTimeMillisUnsafe(), budget).map((r) => Number(r.seq));
    if (seqs.length) this.exec(`DELETE FROM ac_records WHERE seq IN (SELECT value FROM json_each(?))`, JSON.stringify(seqs));
    let more = seqs.length >= budget;
    let left = budget;
    for (const m of this.exec(`SELECT memory_id, json FROM ac_memories`)) {
      if (left <= 0) return true;
      const cutoff = this.clock.currentTimeMillisUnsafe() - decodeMemory(m.json).eventExpiryDuration * 86_400_000;
      left -= this.pruneEvents(String(m.memory_id), cutoff, left);
    }
    if (left <= 0) more = true;
    return more;
  }

  private pruneEvents(memoryId: string, cutoff: number, limit: number): number {
    const seqs = this.exec(`SELECT seq FROM ac_events WHERE memory_id = ? AND created_at < ? LIMIT ?`, memoryId, cutoff, limit).map((r) => Number(r.seq));
    if (seqs.length) this.exec(`DELETE FROM ac_events WHERE seq IN (SELECT value FROM json_each(?))`, JSON.stringify(seqs));
    return seqs.length;
  }

  // ---- access keys ----

  async putAccessKey(row: AccessKeyRow): Promise<void> {
    this.schema();
    const n = this.count(`SELECT COUNT(*) AS n FROM ac_access_keys`);
    if (n >= LIMITS.accessKeysPerTenant) throw new Error("access_key_limit");
    this.exec(
      `INSERT INTO ac_access_keys (access_key_id, name, api_key_id, sealed, created_at) VALUES (?, ?, ?, ?, ?)`,
      row.accessKeyId, row.name, row.apiKeyId, row.sealed, row.createdAt,
    );
  }

  /** Read-only: creates no schema and writes nothing (it runs before the request is authenticated). */
  async getAccessKey(accessKeyId: string): Promise<AccessKeyRow | null> {
    if (!this.hasSchema()) return null;
    const r = this.exec(`SELECT * FROM ac_access_keys WHERE access_key_id = ?`, accessKeyId)[0];
    if (!r) return null;
    return { accessKeyId, name: String(r.name), apiKeyId: String(r.api_key_id), sealed: String(r.sealed), createdAt: Number(r.created_at), lastUsedAt: r.last_used_at === null ? null : Number(r.last_used_at) };
  }

  /** Record use of an access key. Called only after its signature and wrapped API key verified. */
  async touchAccessKey(accessKeyId: string, at: number): Promise<void> {
    if (!this.hasSchema()) return;
    this.exec(`UPDATE ac_access_keys SET last_used_at = ? WHERE access_key_id = ?`, at, accessKeyId);
  }

  async listAccessKeys(): Promise<Array<Omit<AccessKeyRow, "sealed">>> {
    if (!this.hasSchema()) return [];
    return this.exec(`SELECT access_key_id, name, api_key_id, created_at, last_used_at FROM ac_access_keys ORDER BY created_at`).map((r) => ({
      accessKeyId: String(r.access_key_id), name: String(r.name), apiKeyId: String(r.api_key_id), createdAt: Number(r.created_at), lastUsedAt: r.last_used_at === null ? null : Number(r.last_used_at),
    }));
  }

  async deleteAccessKey(accessKeyId: string): Promise<{ apiKeyId: string } | null> {
    if (!this.hasSchema()) return null;
    const r = this.exec(`SELECT api_key_id FROM ac_access_keys WHERE access_key_id = ?`, accessKeyId)[0];
    if (!r) return null;
    this.exec(`DELETE FROM ac_access_keys WHERE access_key_id = ?`, accessKeyId);
    return { apiKeyId: String(r.api_key_id) };
  }

  // ---- memory resources ----

  async createMemory(mem: MemoryResource): Promise<{ memory: MemoryResource; created: boolean }> {
    this.schema();
    const existing = this.exec(`SELECT json FROM ac_memories WHERE memory_id = ?`, mem.id)[0];
    if (existing) return { memory: decodeMemory(existing.json), created: false };
    const n = this.count(`SELECT COUNT(*) AS n FROM ac_memories`);
    if (n >= LIMITS.memoriesPerTenant) throw new Error("memory_limit");
    if (jsonBytes(mem) > LIMITS.memoryResourceBytes) throw new Error("memory_resource_too_large");
    this.exec(`INSERT INTO ac_memories (memory_id, json, created_at, etag) VALUES (?, ?, ?, ?)`, mem.id, JSON.stringify(withoutEtag(mem)), mem.createdAt, newEtag());
    await this.armCleanup();
    return { memory: mem, created: true };
  }

  /**
   * Importer: create the memory if it is absent, or confirm the existing one came from the same source. Check and
   * create happen in one synchronous step of one call, so two concurrent imports of the same memory id from
   * different sources cannot both pass. Children writes then name the source too (putEvents, putRecords), so a memory
   * deleted and recreated from another source mid-import refuses the rest.
   */
  async claimImportedMemory(mem: MemoryResource & { importedFrom: string }): Promise<{ status: "created" | "same" } | { status: "conflict"; importedFrom: string | null }> {
    this.schema();
    const result = this.runSql(this.db.transactionSync(() => {
      const existing = this.exec(`SELECT json FROM ac_memories WHERE memory_id = ?`, mem.id)[0];
      if (existing) {
        const from = decodeMemory(existing.json).importedFrom ?? null;
        return from === mem.importedFrom ? { status: "same" as const } : { status: "conflict" as const, importedFrom: from };
      }
      const n = this.count(`SELECT COUNT(*) AS n FROM ac_memories`);
      if (n >= LIMITS.memoriesPerTenant) throw new Error("memory_limit");
      if (jsonBytes(mem) > LIMITS.memoryResourceBytes) throw new Error("memory_resource_too_large");
      this.exec(`INSERT INTO ac_memories (memory_id, json, created_at, etag) VALUES (?, ?, ?, ?)`, mem.id, JSON.stringify(withoutEtag(mem)), mem.createdAt, newEtag());
      return { status: "created" as const };
    }));
    if (result.status === "created") await this.armCleanup();
    return result;
  }

  /** The memory's import source, or undefined if it does not exist (null if it was not imported). */
  private memorySource(memoryId: string): string | null | undefined {
    const r = this.exec(`SELECT json FROM ac_memories WHERE memory_id = ?`, memoryId)[0];
    return r ? (decodeMemory(r.json).importedFrom ?? null) : undefined;
  }

  async findMemoryByName(name: string): Promise<MemoryResource | null> {
    for (const m of await this.listMemories()) if (m.name === name) return m;
    return null;
  }

  /**
   * UpdateMemory, applied to the current row in one synchronous step: only the mutable fields change, merged into the
   * stored resource, so identity and provenance (importedFrom) are never written back from the caller. `etag` is the
   * one the caller read; if the memory changed, or was deleted and recreated, since then, nothing is written and the
   * result says `memory_changed` (or `memory_not_found`).
   */
  async updateMemoryMutable(memoryId: string, etag: string, patch: MemoryMutable):
    Promise<{ ok: true; memory: MemoryResource } | { ok: false; reason: "memory_changed" | "memory_not_found" }> {
    this.schema();
    return this.runSql(this.db.transactionSync(() => {
      const r = this.exec(`SELECT json, etag FROM ac_memories WHERE memory_id = ?`, memoryId)[0];
      if (!r) return { ok: false as const, reason: "memory_not_found" as const };
      if (String(r.etag) !== etag) return { ok: false as const, reason: "memory_changed" as const };
      const current = decodeMemory(r.json);
      const next: MemoryResource = {
        ...current,
        eventExpiryDuration: patch.eventExpiryDuration,
        strategies: patch.strategies,
        updatedAt: patch.updatedAt,
        ...(patch.description !== undefined ? { description: patch.description } : {}),
      };
      if (jsonBytes(next) > LIMITS.memoryResourceBytes) throw new Error("memory_resource_too_large");
      const nextEtag = newEtag();
      this.exec(`UPDATE ac_memories SET json = ?, etag = ? WHERE memory_id = ?`, JSON.stringify(next), nextEtag, memoryId);
      return { ok: true as const, memory: { ...next, etag: nextEtag } };
    }));
  }

  async getMemory(memoryId: string): Promise<MemoryResource | null> {
    if (!this.hasSchema()) return null;
    const r = this.exec(`SELECT json, etag FROM ac_memories WHERE memory_id = ?`, memoryId)[0];
    return r ? { ...decodeMemory(r.json), etag: String(r.etag) } : null;
  }

  async listMemories(): Promise<MemoryResource[]> {
    if (!this.hasSchema()) return [];
    return this.exec(`SELECT json FROM ac_memories ORDER BY created_at, memory_id`).map((r) => decodeMemory(r.json));
  }

  async deleteMemory(memoryId: string): Promise<boolean> {
    if (!this.hasSchema()) return false;
    const had = this.exec(`SELECT 1 FROM ac_memories WHERE memory_id = ?`, memoryId).length > 0;
    this.runSql(this.db.transactionSync(() => {
      this.exec(`DELETE FROM ac_events WHERE memory_id = ?`, memoryId);
      this.exec(`DELETE FROM ac_records WHERE memory_id = ?`, memoryId);
      this.exec(`DELETE FROM ac_memories WHERE memory_id = ?`, memoryId);
    }));
    return had;
  }

  // ---- events ----

  private expiryCutoff(memoryId: string): number | null {
    if (!this.hasSchema()) return null;
    const r = this.exec(`SELECT json FROM ac_memories WHERE memory_id = ?`, memoryId)[0];
    if (!r) return null;
    const days = decodeMemory(r.json).eventExpiryDuration;
    return this.clock.currentTimeMillisUnsafe() - days * 86_400_000;
  }

  private rowToEvent(r: Row): StoredEvent {
    const ev: StoredEvent = {
      memoryId: String(r.memory_id), actorId: String(r.actor_id), sessionId: String(r.session_id), eventId: String(r.event_id),
      eventTimestamp: Number(r.event_ts), payload: r.payload === undefined ? [] : decodePayload(r.payload),
    };
    if (r.branch_name !== null) ev.branch = { name: String(r.branch_name), ...(r.branch_root !== null ? { rootEventId: String(r.branch_root) } : {}) };
    if (r.metadata !== null) ev.metadata = decodeMetadata(r.metadata);
    return ev;
  }

  /**
   * Insert one event. `eventId` is kept when given (imports keep AWS ids); `clientToken` makes retries idempotent.
   * Returns null when the memory does not exist. Expired rows never count toward quotas or deduplicate.
   */
  async putEvent(ev: StoredEvent & { clientToken?: string; source?: string }): Promise<{ event: StoredEvent; created: boolean } | null> {
    const cutoff = this.expiryCutoff(ev.memoryId);
    if (cutoff === null) return null;
    this.schema();
    if (ev.source !== undefined && this.memorySource(ev.memoryId) !== ev.source) throw new Error("source_conflict");
    const size = jsonBytes({ payload: ev.payload, metadata: ev.metadata ?? null, branch: ev.branch ?? null });
    if (size > LIMITS.eventPayloadBytes) throw new Error("event_too_large");
    // Expired rows: a bounded batch for this memory, plus any expired row this insert would collide with.
    this.pruneEvents(ev.memoryId, cutoff, WRITE_PRUNE_BATCH);
    this.exec(`DELETE FROM ac_events WHERE memory_id = ? AND event_id = ? AND created_at < ?`, ev.memoryId, ev.eventId, cutoff);
    if (ev.clientToken) {
      const dup = this.exec(`SELECT * FROM ac_events WHERE memory_id = ? AND client_token = ? AND created_at >= ?`, ev.memoryId, ev.clientToken, cutoff)[0];
      if (dup) return { event: this.rowToEvent(dup), created: false };
    }
    const existing = this.exec(`SELECT * FROM ac_events WHERE memory_id = ? AND event_id = ?`, ev.memoryId, ev.eventId)[0];
    if (existing) return { event: this.rowToEvent(existing), created: false };
    const perSession = this.count(`SELECT COUNT(*) AS n FROM ac_events WHERE memory_id = ? AND actor_id = ? AND session_id = ? AND +created_at >= ?`, ev.memoryId, ev.actorId, ev.sessionId, cutoff);
    if (perSession >= LIMITS.eventsPerSession) throw new Error("session_event_limit");
    const perMemory = this.count(`SELECT COUNT(*) AS n FROM ac_events WHERE memory_id = ? AND created_at >= ?`, ev.memoryId, cutoff);
    if (perMemory >= LIMITS.eventsPerMemory) throw new Error("memory_event_limit");
    const now = this.clock.currentTimeMillisUnsafe();
    this.exec(
      `INSERT INTO ac_events (memory_id, actor_id, session_id, event_id, event_ts, branch_name, branch_root, payload, metadata, created_at, client_token)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      ev.memoryId, ev.actorId, ev.sessionId, ev.eventId, ev.eventTimestamp, ev.branch?.name ?? null, ev.branch?.rootEventId ?? null,
      JSON.stringify(ev.payload), ev.metadata ? JSON.stringify(ev.metadata) : null, now, ev.clientToken ?? null,
    );
    await this.armCleanup();
    const { clientToken: _ct, source: _src, ...event } = ev;
    return { event, created: true };
  }

  /** Bulk insert for the importer (one RPC per session). Existing ids are kept, not overwritten. */
  async putEvents(events: StoredEvent[], source?: string): Promise<{ created: number; existing: number; skipped: number; conflict?: true }> {
    let created = 0, existing = 0, skipped = 0;
    for (const ev of events) {
      try {
        const r = await this.putEvent({ ...ev, ...(source !== undefined ? { source } : {}) });
        if (!r) { skipped++; continue; }
        if (r.created) created++; else existing++;
      } catch (err) {
        if (err instanceof Error && err.message === "source_conflict") return { created, existing, skipped, conflict: true };
        skipped++;
      }
    }
    return { created, existing, skipped };
  }

  async getEvent(memoryId: string, actorId: string, sessionId: string, eventId: string): Promise<StoredEvent | null> {
    const cutoff = this.expiryCutoff(memoryId);
    if (cutoff === null) return null;
    const r = this.q(
      `SELECT ${EVENT_COLS}, payload FROM ac_events WHERE memory_id = ? AND event_id = ? AND actor_id = ? AND session_id = ? AND created_at >= ?`,
      memoryId, eventId, actorId, sessionId, cutoff,
    )[0];
    this.report("GetEvent");
    return r ? this.rowToEvent(r) : null;
  }

  async deleteEvent(memoryId: string, actorId: string, sessionId: string, eventId: string): Promise<boolean> {
    if (!this.hasSchema()) return false;
    const had = this.exec(`SELECT 1 FROM ac_events WHERE memory_id = ? AND actor_id = ? AND session_id = ? AND event_id = ?`, memoryId, actorId, sessionId, eventId).length > 0;
    this.exec(`DELETE FROM ac_events WHERE memory_id = ? AND actor_id = ? AND session_id = ? AND event_id = ?`, memoryId, actorId, sessionId, eventId);
    return had;
  }

  /** Newest first, as AgentCore returns them (the Strands session manager reverses the list). */
  async listEvents(input: {
    memoryId: string; actorId: string; sessionId: string; includePayloads: boolean; maxResults: number; nextToken?: string;
    branch?: { name: string; includeParentBranches?: boolean }; metadata?: MetadataFilter[];
  }): Promise<{ events: StoredEvent[]; nextToken?: string } | null> {
    const cutoff = this.expiryCutoff(input.memoryId);
    if (cutoff === null) return null;
    const after = decodeCursor("events", input.nextToken, ["n", "n"]);
    // `+created_at` keeps SQLite on the session index (ordered by event_ts) instead of the expiry index plus a sort.
    const session = `memory_id = ? AND actor_id = ? AND session_id = ? AND +created_at >= ?`;
    const sessionBinds: SqlStorageValue[] = [input.memoryId, input.actorId, input.sessionId, cutoff];
    const where = [session];
    const binds: SqlStorageValue[] = [...sessionBinds];
    if (input.branch) {
      const name = input.branch.name;
      if (name === "main") where.push("branch_name IS NULL");
      else {
        let rootTs: number | null = null;
        if (input.branch.includeParentBranches) {
          const root = this.q(`SELECT branch_root FROM ac_events WHERE ${session} AND branch_name = ? AND branch_root IS NOT NULL ORDER BY event_ts, seq LIMIT 1`, ...sessionBinds, name)[0];
          const rootRow = root ? this.q(`SELECT event_ts FROM ac_events WHERE ${session} AND event_id = ?`, ...sessionBinds, String(root.branch_root))[0] : undefined;
          rootTs = rootRow ? Number(rootRow.event_ts) : null;
        }
        if (rootTs !== null) { where.push("(branch_name = ? OR (branch_name IS NULL AND event_ts <= ?))"); binds.push(name, rootTs); }
        else { where.push("branch_name = ?"); binds.push(name); }
      }
    }
    const md = metadataSql(input.metadata, "metadata");
    where.push(...md.where);
    binds.push(...md.binds);
    // The `<=` bound is what lets SQLite seek in the index; the OR breaks ties on seq.
    if (after) { where.push("event_ts <= ? AND (event_ts < ? OR seq < ?)"); binds.push(after[0]!, after[0]!, after[1]!); }
    const max = Math.min(input.maxResults, LIMITS.pageMax);
    const rows = this.q(
      `SELECT ${EVENT_COLS}${input.includePayloads ? ", payload" : ""} FROM ac_events WHERE ${where.join(" AND ")} ORDER BY event_ts DESC, seq DESC LIMIT ?`,
      ...binds, max + 1,
    );
    this.report("ListEvents");
    const page = rows.slice(0, max);
    const last = page[page.length - 1];
    return { events: page.map((r) => this.rowToEvent(r)), ...(rows.length > max && last ? { nextToken: encodeCursor("events", [Number(last.event_ts), Number(last.seq)]) } : {}) };
  }

  async listActors(memoryId: string, nextToken: string | undefined, max: number): Promise<{ actors: string[]; nextToken?: string } | null> {
    const cutoff = this.expiryCutoff(memoryId);
    if (cutoff === null) return null;
    const after = decodeCursor("actors", nextToken, ["s"]);
    const rows = this.q(
      `SELECT DISTINCT actor_id FROM ac_events WHERE memory_id = ? AND +created_at >= ?${after ? " AND actor_id > ?" : ""} ORDER BY actor_id LIMIT ?`,
      memoryId, cutoff, ...(after ? [after[0]!] : []), max + 1,
    ).map((r) => String(r.actor_id));
    this.report("ListActors");
    const items = rows.slice(0, max);
    return { actors: items, ...(rows.length > max ? { nextToken: encodeCursor("actors", [items[items.length - 1]!]) } : {}) };
  }

  async listSessions(memoryId: string, actorId: string, nextToken: string | undefined, max: number): Promise<{ sessions: Array<{ sessionId: string; createdAt: number }>; nextToken?: string } | null> {
    const cutoff = this.expiryCutoff(memoryId);
    if (cutoff === null) return null;
    const after = decodeCursor("sessions", nextToken, ["n", "s"]);
    const rows = this.q(
      `SELECT session_id, MIN(event_ts) AS created FROM ac_events WHERE memory_id = ? AND actor_id = ? AND +created_at >= ? GROUP BY session_id
       ${after ? "HAVING (created < ? OR (created = ? AND session_id > ?))" : ""} ORDER BY created DESC, session_id LIMIT ?`,
      memoryId, actorId, cutoff, ...(after ? [after[0]!, after[0]!, after[1]!] : []), max + 1,
    ).map((r) => ({ sessionId: String(r.session_id), createdAt: Number(r.created) }));
    this.report("ListSessions");
    const items = rows.slice(0, max);
    const last = items[items.length - 1];
    return { sessions: items, ...(rows.length > max && last ? { nextToken: encodeCursor("sessions", [last.createdAt, last.sessionId]) } : {}) };
  }

  // ---- memory records ----

  private rowToRecord(r: Row): StoredRecord {
    const rec: StoredRecord = {
      memoryRecordId: String(r.record_id), memoryStrategyId: String(r.strategy_id), namespaces: [String(r.namespace)],
      content: { text: String(r.text) }, createdAt: Number(r.created_at),
    };
    if (r.ts !== null) rec.timestamp = Number(r.ts);
    if (r.metadata !== null) rec.metadata = decodeMetadata(r.metadata);
    if (r.expires_at !== null) rec.expiresAt = Number(r.expires_at);
    return rec;
  }

  async putRecords(memoryId: string, records: Array<StoredRecord & { requestIdentifier?: string }>, mode: "create" | "update", source?: string):
    Promise<{ ok: Array<{ memoryRecordId: string; requestIdentifier?: string }>; failed: Array<{ memoryRecordId: string; requestIdentifier?: string; errorCode: number; errorMessage: string }>; conflict?: true } | null> {
    if (!(await this.getMemory(memoryId))) return null;
    this.schema();
    if (source !== undefined && this.memorySource(memoryId) !== source) return { ok: [], failed: [], conflict: true };
    const ok: Array<{ memoryRecordId: string; requestIdentifier?: string }> = [];
    const failed: Array<{ memoryRecordId: string; requestIdentifier?: string; errorCode: number; errorMessage: string }> = [];
    const now = this.clock.currentTimeMillisUnsafe();
    let count = this.count(`SELECT COUNT(*) AS n FROM ac_records WHERE memory_id = ? AND (expires_at IS NULL OR expires_at > ?)`, memoryId, now);
    for (const rec of records) {
      const existing = this.exec(`SELECT ${RECORD_COLS} FROM ac_records r WHERE r.record_id = ? AND r.memory_id = ? AND (r.expires_at IS NULL OR r.expires_at > ?)`, rec.memoryRecordId, memoryId, now)[0];
      if (mode === "update") {
        if (!existing) { failed.push({ memoryRecordId: rec.memoryRecordId, errorCode: 404, errorMessage: "Memory record not found" }); continue; }
        const prev = this.rowToRecord(existing);
        const merged = {
          strategy: rec.memoryStrategyId || prev.memoryStrategyId,
          namespace: rec.namespaces[0] ?? prev.namespaces[0]!,
          text: rec.content.text || prev.content.text,
          metadata: rec.metadata ?? prev.metadata ?? null,
        };
        if (jsonBytes(merged) > LIMITS.recordBytes) { failed.push({ memoryRecordId: rec.memoryRecordId, errorCode: 400, errorMessage: `Memory record over ${LIMITS.recordBytes} bytes` }); continue; }
        this.exec(
          `UPDATE ac_records SET strategy_id = ?, namespace = ?, text = ?, metadata = ?, ts = ? WHERE record_id = ? AND memory_id = ?`,
          merged.strategy, merged.namespace, merged.text, merged.metadata ? JSON.stringify(merged.metadata) : null,
          rec.timestamp ?? now, rec.memoryRecordId, memoryId,
        );
        ok.push({ memoryRecordId: rec.memoryRecordId });
        continue;
      }
      if (existing) { ok.push({ memoryRecordId: rec.memoryRecordId, requestIdentifier: rec.requestIdentifier }); continue; }
      const taken = this.exec(`SELECT memory_id, expires_at FROM ac_records WHERE record_id = ?`, rec.memoryRecordId)[0];
      if (taken && String(taken.memory_id) === memoryId) {
        // An expired copy of this id: replace it.
        this.exec(`DELETE FROM ac_records WHERE record_id = ?`, rec.memoryRecordId);
      } else if (taken) {
        failed.push({ memoryRecordId: rec.memoryRecordId, requestIdentifier: rec.requestIdentifier, errorCode: 409, errorMessage: "Record id belongs to another memory" });
        continue;
      }
      const namespace = rec.namespaces[0] ?? "/";
      if (jsonBytes({ strategy: rec.memoryStrategyId, namespace, text: rec.content.text, metadata: rec.metadata ?? null }) > LIMITS.recordBytes) {
        failed.push({ memoryRecordId: rec.memoryRecordId, requestIdentifier: rec.requestIdentifier, errorCode: 400, errorMessage: `Memory record over ${LIMITS.recordBytes} bytes` });
        continue;
      }
      if (count >= LIMITS.recordsPerMemory) { failed.push({ memoryRecordId: rec.memoryRecordId, requestIdentifier: rec.requestIdentifier, errorCode: 402, errorMessage: "Memory record limit reached" }); continue; }
      this.exec(
        `INSERT INTO ac_records (record_id, memory_id, strategy_id, namespace, text, metadata, created_at, ts, expires_at, mtoken) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        rec.memoryRecordId, memoryId, rec.memoryStrategyId, namespace, rec.content.text,
        rec.metadata ? JSON.stringify(rec.metadata) : null, rec.createdAt || now, rec.timestamp ?? null, rec.expiresAt ?? null, memoryToken(memoryId),
      );
      count++;
      ok.push({ memoryRecordId: rec.memoryRecordId, requestIdentifier: rec.requestIdentifier });
    }
    if (ok.length) await this.armCleanup();
    return { ok, failed };
  }

  async deleteRecords(memoryId: string, ids: string[]): Promise<{ ok: string[]; missing: string[] } | null> {
    if (!(await this.getMemory(memoryId))) return null;
    const ok: string[] = [];
    const missing: string[] = [];
    for (const id of ids) {
      const had = this.exec(`SELECT 1 FROM ac_records WHERE record_id = ? AND memory_id = ?`, id, memoryId).length > 0;
      if (had) { this.exec(`DELETE FROM ac_records WHERE record_id = ? AND memory_id = ?`, id, memoryId); ok.push(id); } else missing.push(id);
    }
    return { ok, missing };
  }

  async getRecord(memoryId: string, recordId: string): Promise<StoredRecord | null> {
    if (!this.hasSchema()) return null;
    const r = this.q(`SELECT ${RECORD_COLS} FROM ac_records r WHERE r.record_id = ? AND r.memory_id = ? AND (r.expires_at IS NULL OR r.expires_at > ?)`, recordId, memoryId, this.clock.currentTimeMillisUnsafe())[0];
    this.report("GetMemoryRecord");
    return r ? this.rowToRecord(r) : null;
  }

  private recordWhere(memoryId: string, f: { namespace?: string; namespacePath?: string; memoryStrategyId?: string; metadataFilters?: MetadataFilter[] }): { where: string[]; binds: SqlStorageValue[] } {
    const where = ["r.memory_id = ?", "(r.expires_at IS NULL OR r.expires_at > ?)"];
    const binds: SqlStorageValue[] = [memoryId, this.clock.currentTimeMillisUnsafe()];
    const ns = namespaceSql(f.namespace, f.namespacePath, "r.namespace");
    if (ns) { where.push(ns.where); binds.push(...ns.binds); }
    if (f.memoryStrategyId) { where.push("r.strategy_id = ?"); binds.push(f.memoryStrategyId); }
    const md = metadataSql(f.metadataFilters, "r.metadata");
    where.push(...md.where);
    binds.push(...md.binds);
    return { where, binds };
  }

  async listRecords(memoryId: string, f: { namespace?: string; namespacePath?: string; memoryStrategyId?: string; metadataFilters?: MetadataFilter[]; nextToken?: string; maxResults: number }):
    Promise<{ records: StoredRecord[]; nextToken?: string } | null> {
    if (!(await this.getMemory(memoryId))) return null;
    const after = decodeCursor("records", f.nextToken, ["n", "n"]);
    const { where, binds } = this.recordWhere(memoryId, f);
    if (after) { where.push("r.created_at <= ? AND (r.created_at < ? OR r.seq < ?)"); binds.push(after[0]!, after[0]!, after[1]!); }
    const max = Math.min(f.maxResults, LIMITS.pageMax);
    const rows = this.q(`SELECT ${RECORD_COLS} FROM ac_records r WHERE ${where.join(" AND ")} ORDER BY r.created_at DESC, r.seq DESC LIMIT ?`, ...binds, max + 1);
    this.report("ListMemoryRecords");
    const page = rows.slice(0, max);
    const last = page[page.length - 1];
    return { records: page.map((r) => this.rowToRecord(r)), ...(rows.length > max && last ? { nextToken: encodeCursor("records", [Number(last.created_at), Number(last.seq)]) } : {}) };
  }

  /**
   * Lexical retrieval: FTS5 (porter stemming, BM25) over every record of the memory that passes the filters; the
   * top `topK` (at most 100) come back with scores normalized so the best is 1. SQLite does the matching and the top-K
   * sort; JavaScript only sees the top-K rows. Work grows with the number of records containing a query term, not
   * with the memory's size, and no record is skipped.
   */
  async retrieveRecords(memoryId: string, f: { namespace?: string; namespacePath?: string; memoryStrategyId?: string; metadataFilters?: MetadataFilter[]; query: string; topK: number; offset: number; maxResults: number }):
    Promise<{ records: StoredRecord[]; nextToken?: string } | null> {
    if (!(await this.getMemory(memoryId))) return null;
    const match = ftsQuery(memoryId, f.query);
    if (!match) return { records: [] };
    const { where, binds } = this.recordWhere(memoryId, f);
    const topK = Math.min(f.topK, LIMITS.pageMax);
    const rows = this.q(
      `SELECT ${RECORD_COLS}, bm25(ac_records_fts, 1.0, 0.0) AS s FROM ac_records_fts JOIN ac_records r ON r.seq = ac_records_fts.rowid
       WHERE ac_records_fts MATCH ? AND ${where.join(" AND ")} ORDER BY s, r.created_at DESC LIMIT ?`,
      match, ...binds, topK,
    );
    this.report("RetrieveMemoryRecords");
    const best = rows.length ? Number(rows[0]!.s) : 0;
    const ranked = rows.map((r) => ({ ...this.rowToRecord(r), score: best < 0 ? Math.round((Number(r.s) / best) * 1e6) / 1e6 : 1 }));
    const items = ranked.slice(f.offset, f.offset + f.maxResults);
    return { records: items, ...(f.offset + f.maxResults < ranked.length ? { nextToken: encodeOffset(f.offset + f.maxResults) } : {}) };
  }
}
