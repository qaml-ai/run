/**
 * AgentCoreDO: one SQLite Durable Object per tenant (`idFromName(tenantId)`) holding everything the AgentCore facade
 * keeps that camelRun has no native home for:
 *  - SigV4 access keys (sealed secret + the camelRun API key they wrap),
 *  - Memory resources, short-term events and long-term memory records.
 *
 * The object name is the authenticated tenant id, so one tenant can never address another tenant's rows; nothing in
 * a request body or path can choose the object.
 */
import { DurableObject } from "cloudflare:workers";
import type { Env } from "../../types.ts";

export type Json = null | boolean | number | string | Json[] | { [k: string]: Json };
export type JsonObject = { [k: string]: Json };

/** Caps per tenant. Measured nothing yet; chosen so a full scan stays well inside one request. */
export const LIMITS = {
  memoriesPerTenant: 100,
  eventsPerSession: 20_000,
  eventsPerMemory: 500_000,
  recordsPerMemory: 100_000,
  eventPayloadBytes: 256 * 1024,
  scanRows: 20_000,
  accessKeysPerTenant: 20,
} as const;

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
}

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

export interface MetadataFilter {
  left?: { metadataKey?: string };
  operator?: string;
  right?: { metadataValue?: JsonObject };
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

function encodeToken(offset: number): string {
  return btoa(JSON.stringify({ o: offset }));
}

export function decodeToken(token: string | undefined | null): number {
  if (!token) return 0;
  try {
    const parsed = JSON.parse(atob(token)) as { o?: unknown };
    if (typeof parsed.o === "number" && Number.isSafeInteger(parsed.o) && parsed.o >= 0) return parsed.o;
  } catch {
    // fall through
  }
  throw new Error("invalid_token");
}

function page<T>(rows: T[], offset: number, max: number): { items: T[]; nextToken?: string } {
  const items = rows.slice(offset, offset + max);
  return offset + max < rows.length ? { items, nextToken: encodeToken(offset + max) } : { items };
}

function metadataValueEquals(stored: Json | undefined, wanted: JsonObject | undefined): boolean {
  if (!stored || typeof stored !== "object" || Array.isArray(stored) || !wanted) return false;
  const s = stored as JsonObject;
  if (wanted.stringValue !== undefined) return s.stringValue === wanted.stringValue;
  if (wanted.numberValue !== undefined) return s.numberValue === wanted.numberValue;
  if (wanted.dateTimeValue !== undefined) return s.dateTimeValue === wanted.dateTimeValue;
  if (Array.isArray(wanted.stringListValue)) return JSON.stringify(s.stringListValue) === JSON.stringify(wanted.stringListValue);
  return false;
}

function scalar(v: Json | undefined): number | string | null {
  if (!v || typeof v !== "object" || Array.isArray(v)) return null;
  const o = v as JsonObject;
  if (typeof o.numberValue === "number") return o.numberValue;
  if (typeof o.dateTimeValue === "number") return o.dateTimeValue;
  if (typeof o.stringValue === "string") return o.stringValue;
  return null;
}

export function matchesMetadata(metadata: JsonObject | undefined, filters: MetadataFilter[] | undefined): boolean {
  if (!filters || filters.length === 0) return true;
  for (const f of filters) {
    const key = f.left?.metadataKey;
    if (!key) return false;
    const stored = metadata?.[key];
    const op = f.operator;
    if (op === "EXISTS") { if (stored === undefined) return false; continue; }
    if (op === "NOT_EXISTS") { if (stored !== undefined) return false; continue; }
    if (stored === undefined) return false;
    const wanted = f.right?.metadataValue;
    if (op === "EQUALS_TO") { if (!metadataValueEquals(stored, wanted)) return false; continue; }
    if (op === "CONTAINS") {
      const s = stored as JsonObject;
      const w = wanted?.stringValue;
      if (typeof w !== "string") return false;
      const ok = Array.isArray(s.stringListValue) ? s.stringListValue.includes(w) : typeof s.stringValue === "string" && s.stringValue.includes(w);
      if (!ok) return false;
      continue;
    }
    const a = scalar(stored);
    const b = scalar(wanted);
    if (a === null || b === null || typeof a !== typeof b) return false;
    if ((op === "GREATER_THAN" || op === "AFTER") && !(a > b)) return false;
    if ((op === "LESS_THAN" || op === "BEFORE") && !(a < b)) return false;
    if (op === "GREATER_THAN_OR_EQUALS" && !(a >= b)) return false;
    if (op === "LESS_THAN_OR_EQUALS" && !(a <= b)) return false;
    if (!["GREATER_THAN", "AFTER", "LESS_THAN", "BEFORE", "GREATER_THAN_OR_EQUALS", "LESS_THAN_OR_EQUALS"].includes(op ?? "")) return false;
  }
  return true;
}

const STOP = new Set(["the", "a", "an", "and", "or", "of", "to", "in", "is", "are", "was", "for", "on", "with", "what", "who", "does", "do", "i", "my", "me", "you", "it", "that", "this"]);
export function tokenize(text: string): string[] {
  return (text.toLowerCase().match(/[\p{L}\p{N}]+/gu) ?? []).filter((t) => !STOP.has(t)).map((t) => (t.length > 4 && t.endsWith("s") ? t.slice(0, -1) : t));
}

/** Lexical relevance (BM25, k1=1.2 b=0.75) normalized into (0, 1]. There are no embeddings in camelRun. */
export function rankRecords(records: StoredRecord[], query: string): StoredRecord[] {
  const q = [...new Set(tokenize(query))];
  if (q.length === 0) return [];
  const docs = records.map((r) => tokenize(r.content.text));
  const avg = docs.reduce((s, d) => s + d.length, 0) / Math.max(1, docs.length);
  const df = new Map<string, number>();
  for (const d of docs) for (const t of new Set(d)) df.set(t, (df.get(t) ?? 0) + 1);
  const scored: StoredRecord[] = [];
  let max = 0;
  docs.forEach((d, i) => {
    let s = 0;
    for (const t of q) {
      const tf = d.filter((x) => x === t).length;
      if (!tf) continue;
      const n = df.get(t) ?? 0;
      const idf = Math.log(1 + (docs.length - n + 0.5) / (n + 0.5));
      s += idf * ((tf * 2.2) / (tf + 1.2 * (1 - 0.75 + (0.75 * d.length) / (avg || 1))));
    }
    if (s > 0) {
      max = Math.max(max, s);
      scored.push({ ...records[i]!, score: s });
    }
  });
  return scored
    .map((r) => ({ ...r, score: Math.round((r.score! / max) * 1e6) / 1e6 }))
    .sort((a, b) => b.score! - a.score! || b.createdAt - a.createdAt);
}

export function namespaceMatches(stored: string[], namespace?: string, namespacePath?: string): boolean {
  if (namespace === undefined && namespacePath === undefined) return true;
  return stored.some((ns) => {
    if (namespace !== undefined) {
      if (ns === namespace) return true;
      // Default AgentCore namespaces end in "/"; treat such a query as the prefix it reads as.
      if (namespace.endsWith("/") && ns.startsWith(namespace)) return true;
    }
    if (namespacePath !== undefined) {
      const p = namespacePath.endsWith("/") ? namespacePath : `${namespacePath}/`;
      if (namespacePath === "/" || ns === namespacePath || ns.startsWith(p)) return true;
    }
    return false;
  });
}

type Row = Record<string, SqlStorageValue>;

export class AgentCoreDO extends DurableObject<Env> {
  private readonly sql: SqlStorage;

  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    this.sql = ctx.storage.sql;
    this.sql.exec(`
      CREATE TABLE IF NOT EXISTS ac_access_keys (access_key_id TEXT PRIMARY KEY, name TEXT NOT NULL, api_key_id TEXT NOT NULL, sealed TEXT NOT NULL, created_at INTEGER NOT NULL, last_used_at INTEGER);
      CREATE TABLE IF NOT EXISTS ac_memories (memory_id TEXT PRIMARY KEY, json TEXT NOT NULL, created_at INTEGER NOT NULL);
      CREATE TABLE IF NOT EXISTS ac_events (
        seq INTEGER PRIMARY KEY AUTOINCREMENT,
        memory_id TEXT NOT NULL, actor_id TEXT NOT NULL, session_id TEXT NOT NULL, event_id TEXT NOT NULL,
        event_ts INTEGER NOT NULL, branch_name TEXT, branch_root TEXT, payload TEXT NOT NULL, metadata TEXT,
        created_at INTEGER NOT NULL, client_token TEXT,
        UNIQUE(memory_id, event_id)
      );
      CREATE INDEX IF NOT EXISTS ac_events_session ON ac_events(memory_id, actor_id, session_id, event_ts);
      CREATE TABLE IF NOT EXISTS ac_records (
        record_id TEXT PRIMARY KEY, memory_id TEXT NOT NULL, strategy_id TEXT NOT NULL, namespaces TEXT NOT NULL,
        text TEXT NOT NULL, metadata TEXT, created_at INTEGER NOT NULL, ts INTEGER, expires_at INTEGER
      );
      CREATE INDEX IF NOT EXISTS ac_records_memory ON ac_records(memory_id, created_at);
    `);
  }

  // ---- access keys ----

  async putAccessKey(row: AccessKeyRow): Promise<void> {
    const n = this.sql.exec<{ n: number }>(`SELECT COUNT(*) AS n FROM ac_access_keys`).one().n;
    if (n >= LIMITS.accessKeysPerTenant) throw new Error("access_key_limit");
    this.sql.exec(
      `INSERT INTO ac_access_keys (access_key_id, name, api_key_id, sealed, created_at) VALUES (?, ?, ?, ?, ?)`,
      row.accessKeyId, row.name, row.apiKeyId, row.sealed, row.createdAt,
    );
  }

  async getAccessKey(accessKeyId: string): Promise<AccessKeyRow | null> {
    const r = this.sql.exec<Row>(`SELECT * FROM ac_access_keys WHERE access_key_id = ?`, accessKeyId).toArray()[0];
    if (!r) return null;
    const now = Date.now();
    if (!r.last_used_at || now - Number(r.last_used_at) > 60_000) {
      this.sql.exec(`UPDATE ac_access_keys SET last_used_at = ? WHERE access_key_id = ?`, now, accessKeyId);
    }
    return { accessKeyId, name: String(r.name), apiKeyId: String(r.api_key_id), sealed: String(r.sealed), createdAt: Number(r.created_at), lastUsedAt: r.last_used_at === null ? null : Number(r.last_used_at) };
  }

  async listAccessKeys(): Promise<Array<Omit<AccessKeyRow, "sealed">>> {
    return this.sql.exec<Row>(`SELECT access_key_id, name, api_key_id, created_at, last_used_at FROM ac_access_keys ORDER BY created_at`).toArray().map((r) => ({
      accessKeyId: String(r.access_key_id), name: String(r.name), apiKeyId: String(r.api_key_id), createdAt: Number(r.created_at), lastUsedAt: r.last_used_at === null ? null : Number(r.last_used_at),
    }));
  }

  async deleteAccessKey(accessKeyId: string): Promise<{ apiKeyId: string } | null> {
    const r = this.sql.exec<Row>(`SELECT api_key_id FROM ac_access_keys WHERE access_key_id = ?`, accessKeyId).toArray()[0];
    if (!r) return null;
    this.sql.exec(`DELETE FROM ac_access_keys WHERE access_key_id = ?`, accessKeyId);
    return { apiKeyId: String(r.api_key_id) };
  }

  // ---- memory resources ----

  async createMemory(mem: MemoryResource): Promise<{ memory: MemoryResource; created: boolean }> {
    const existing = this.sql.exec<Row>(`SELECT json FROM ac_memories WHERE memory_id = ?`, mem.id).toArray()[0];
    if (existing) return { memory: JSON.parse(String(existing.json)) as MemoryResource, created: false };
    const n = this.sql.exec<{ n: number }>(`SELECT COUNT(*) AS n FROM ac_memories`).one().n;
    if (n >= LIMITS.memoriesPerTenant) throw new Error("memory_limit");
    this.sql.exec(`INSERT INTO ac_memories (memory_id, json, created_at) VALUES (?, ?, ?)`, mem.id, JSON.stringify(mem), mem.createdAt);
    return { memory: mem, created: true };
  }

  async findMemoryByName(name: string): Promise<MemoryResource | null> {
    for (const m of await this.listMemories()) if (m.name === name) return m;
    return null;
  }

  async updateMemory(mem: MemoryResource): Promise<void> {
    this.sql.exec(`UPDATE ac_memories SET json = ? WHERE memory_id = ?`, JSON.stringify(mem), mem.id);
  }

  async getMemory(memoryId: string): Promise<MemoryResource | null> {
    const r = this.sql.exec<Row>(`SELECT json FROM ac_memories WHERE memory_id = ?`, memoryId).toArray()[0];
    return r ? (JSON.parse(String(r.json)) as MemoryResource) : null;
  }

  async listMemories(): Promise<MemoryResource[]> {
    return this.sql.exec<Row>(`SELECT json FROM ac_memories ORDER BY created_at, memory_id`).toArray().map((r) => JSON.parse(String(r.json)) as MemoryResource);
  }

  async deleteMemory(memoryId: string): Promise<boolean> {
    const had = this.sql.exec<Row>(`SELECT 1 FROM ac_memories WHERE memory_id = ?`, memoryId).toArray().length > 0;
    this.ctx.storage.transactionSync(() => {
      this.sql.exec(`DELETE FROM ac_events WHERE memory_id = ?`, memoryId);
      this.sql.exec(`DELETE FROM ac_records WHERE memory_id = ?`, memoryId);
      this.sql.exec(`DELETE FROM ac_memories WHERE memory_id = ?`, memoryId);
    });
    return had;
  }

  // ---- events ----

  private expiryCutoff(memoryId: string): number | null {
    const r = this.sql.exec<Row>(`SELECT json FROM ac_memories WHERE memory_id = ?`, memoryId).toArray()[0];
    if (!r) return null;
    const days = (JSON.parse(String(r.json)) as MemoryResource).eventExpiryDuration;
    return Date.now() - days * 86_400_000;
  }

  private rowToEvent(r: Row, includePayload = true): StoredEvent {
    const ev: StoredEvent = {
      memoryId: String(r.memory_id), actorId: String(r.actor_id), sessionId: String(r.session_id), eventId: String(r.event_id),
      eventTimestamp: Number(r.event_ts), payload: includePayload ? (JSON.parse(String(r.payload)) as Json[]) : [],
    };
    if (r.branch_name !== null) ev.branch = { name: String(r.branch_name), ...(r.branch_root !== null ? { rootEventId: String(r.branch_root) } : {}) };
    if (r.metadata !== null) ev.metadata = JSON.parse(String(r.metadata)) as JsonObject;
    return ev;
  }

  /**
   * Insert one event. `eventId` is kept when given (imports keep AWS ids); `clientToken` makes retries idempotent.
   * Returns null when the memory does not exist.
   */
  async putEvent(ev: StoredEvent & { clientToken?: string }): Promise<{ event: StoredEvent; created: boolean } | null> {
    const cutoff = this.expiryCutoff(ev.memoryId);
    if (cutoff === null) return null;
    if (ev.clientToken) {
      const dup = this.sql.exec<Row>(`SELECT * FROM ac_events WHERE memory_id = ? AND client_token = ?`, ev.memoryId, ev.clientToken).toArray()[0];
      if (dup) return { event: this.rowToEvent(dup), created: false };
    }
    const existing = this.sql.exec<Row>(`SELECT * FROM ac_events WHERE memory_id = ? AND event_id = ?`, ev.memoryId, ev.eventId).toArray()[0];
    if (existing) return { event: this.rowToEvent(existing), created: false };
    const perSession = this.sql.exec<{ n: number }>(`SELECT COUNT(*) AS n FROM ac_events WHERE memory_id = ? AND actor_id = ? AND session_id = ?`, ev.memoryId, ev.actorId, ev.sessionId).one().n;
    if (perSession >= LIMITS.eventsPerSession) throw new Error("session_event_limit");
    const perMemory = this.sql.exec<{ n: number }>(`SELECT COUNT(*) AS n FROM ac_events WHERE memory_id = ?`, ev.memoryId).one().n;
    if (perMemory >= LIMITS.eventsPerMemory) throw new Error("memory_event_limit");
    const now = Date.now();
    this.sql.exec(
      `INSERT INTO ac_events (memory_id, actor_id, session_id, event_id, event_ts, branch_name, branch_root, payload, metadata, created_at, client_token)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      ev.memoryId, ev.actorId, ev.sessionId, ev.eventId, ev.eventTimestamp, ev.branch?.name ?? null, ev.branch?.rootEventId ?? null,
      JSON.stringify(ev.payload), ev.metadata ? JSON.stringify(ev.metadata) : null, now, ev.clientToken ?? null,
    );
    // Expiry is by insertion time, so imported history is not expired by its original timestamps.
    if (Math.random() < 0.02) this.sql.exec(`DELETE FROM ac_events WHERE memory_id = ? AND created_at < ?`, ev.memoryId, cutoff);
    const { clientToken: _ct, ...event } = ev;
    return { event, created: true };
  }

  /** Bulk insert for the importer (one RPC per session). Existing ids are kept, not overwritten. */
  async putEvents(events: StoredEvent[]): Promise<{ created: number; existing: number; skipped: number }> {
    let created = 0, existing = 0, skipped = 0;
    for (const ev of events) {
      try {
        const r = await this.putEvent(ev);
        if (!r) { skipped++; continue; }
        if (r.created) created++; else existing++;
      } catch {
        skipped++;
      }
    }
    return { created, existing, skipped };
  }

  async getEvent(memoryId: string, actorId: string, sessionId: string, eventId: string): Promise<StoredEvent | null> {
    const cutoff = this.expiryCutoff(memoryId);
    if (cutoff === null) return null;
    const r = this.sql.exec<Row>(
      `SELECT * FROM ac_events WHERE memory_id = ? AND actor_id = ? AND session_id = ? AND event_id = ? AND created_at >= ?`,
      memoryId, actorId, sessionId, eventId, cutoff,
    ).toArray()[0];
    return r ? this.rowToEvent(r) : null;
  }

  async deleteEvent(memoryId: string, actorId: string, sessionId: string, eventId: string): Promise<boolean> {
    const had = this.sql.exec<Row>(`SELECT 1 FROM ac_events WHERE memory_id = ? AND actor_id = ? AND session_id = ? AND event_id = ?`, memoryId, actorId, sessionId, eventId).toArray().length > 0;
    this.sql.exec(`DELETE FROM ac_events WHERE memory_id = ? AND actor_id = ? AND session_id = ? AND event_id = ?`, memoryId, actorId, sessionId, eventId);
    return had;
  }

  /** Newest first, as AgentCore returns them (the Strands session manager reverses the list). */
  async listEvents(input: {
    memoryId: string; actorId: string; sessionId: string; includePayloads: boolean; maxResults: number; offset: number;
    branch?: { name: string; includeParentBranches?: boolean }; metadata?: MetadataFilter[];
  }): Promise<{ events: StoredEvent[]; nextToken?: string } | null> {
    const cutoff = this.expiryCutoff(input.memoryId);
    if (cutoff === null) return null;
    const rows = this.sql.exec<Row>(
      `SELECT * FROM ac_events WHERE memory_id = ? AND actor_id = ? AND session_id = ? AND created_at >= ? ORDER BY event_ts DESC, seq DESC LIMIT ?`,
      input.memoryId, input.actorId, input.sessionId, cutoff, LIMITS.scanRows,
    ).toArray().map((r) => this.rowToEvent(r, true));
    let filtered = rows;
    if (input.branch) {
      const name = input.branch.name;
      const branchRows = rows.filter((e) => (name === "main" ? !e.branch : e.branch?.name === name));
      if (input.branch.includeParentBranches && name !== "main") {
        const rootId = branchRows.find((e) => e.branch?.rootEventId)?.branch?.rootEventId;
        const root = rootId ? rows.find((e) => e.eventId === rootId) : undefined;
        const parent = root ? rows.filter((e) => !e.branch && e.eventTimestamp <= root.eventTimestamp) : [];
        filtered = [...branchRows, ...parent];
      } else {
        filtered = branchRows;
      }
    }
    filtered = filtered.filter((e) => matchesMetadata(e.metadata, input.metadata));
    const { items, nextToken } = page(filtered, input.offset, input.maxResults);
    return { events: input.includePayloads ? items : items.map((e) => ({ ...e, payload: [] })), nextToken };
  }

  async listActors(memoryId: string, offset: number, max: number): Promise<{ actors: string[]; nextToken?: string } | null> {
    const cutoff = this.expiryCutoff(memoryId);
    if (cutoff === null) return null;
    const rows = this.sql.exec<Row>(`SELECT DISTINCT actor_id FROM ac_events WHERE memory_id = ? AND created_at >= ? ORDER BY actor_id LIMIT ?`, memoryId, cutoff, LIMITS.scanRows).toArray().map((r) => String(r.actor_id));
    const { items, nextToken } = page(rows, offset, max);
    return { actors: items, nextToken };
  }

  async listSessions(memoryId: string, actorId: string, offset: number, max: number): Promise<{ sessions: Array<{ sessionId: string; createdAt: number }>; nextToken?: string } | null> {
    const cutoff = this.expiryCutoff(memoryId);
    if (cutoff === null) return null;
    const rows = this.sql.exec<Row>(
      `SELECT session_id, MIN(event_ts) AS created FROM ac_events WHERE memory_id = ? AND actor_id = ? AND created_at >= ? GROUP BY session_id ORDER BY created DESC, session_id LIMIT ?`,
      memoryId, actorId, cutoff, LIMITS.scanRows,
    ).toArray().map((r) => ({ sessionId: String(r.session_id), createdAt: Number(r.created) }));
    const { items, nextToken } = page(rows, offset, max);
    return { sessions: items, nextToken };
  }

  // ---- memory records ----

  private rowToRecord(r: Row): StoredRecord {
    const rec: StoredRecord = {
      memoryRecordId: String(r.record_id), memoryStrategyId: String(r.strategy_id), namespaces: JSON.parse(String(r.namespaces)) as string[],
      content: { text: String(r.text) }, createdAt: Number(r.created_at),
    };
    if (r.ts !== null) rec.timestamp = Number(r.ts);
    if (r.metadata !== null) rec.metadata = JSON.parse(String(r.metadata)) as JsonObject;
    if (r.expires_at !== null) rec.expiresAt = Number(r.expires_at);
    return rec;
  }

  async putRecords(memoryId: string, records: Array<StoredRecord & { requestIdentifier?: string }>, mode: "create" | "update"):
    Promise<{ ok: Array<{ memoryRecordId: string; requestIdentifier?: string }>; failed: Array<{ memoryRecordId: string; requestIdentifier?: string; errorCode: number; errorMessage: string }> } | null> {
    if (!(await this.getMemory(memoryId))) return null;
    const ok: Array<{ memoryRecordId: string; requestIdentifier?: string }> = [];
    const failed: Array<{ memoryRecordId: string; requestIdentifier?: string; errorCode: number; errorMessage: string }> = [];
    let count = this.sql.exec<{ n: number }>(`SELECT COUNT(*) AS n FROM ac_records WHERE memory_id = ?`, memoryId).one().n;
    const now = Date.now();
    for (const rec of records) {
      const existing = this.sql.exec<Row>(`SELECT * FROM ac_records WHERE record_id = ? AND memory_id = ?`, rec.memoryRecordId, memoryId).toArray()[0];
      if (mode === "update") {
        if (!existing) { failed.push({ memoryRecordId: rec.memoryRecordId, errorCode: 404, errorMessage: "Memory record not found" }); continue; }
        const prev = this.rowToRecord(existing);
        this.sql.exec(
          `UPDATE ac_records SET strategy_id = ?, namespaces = ?, text = ?, metadata = ?, ts = ? WHERE record_id = ? AND memory_id = ?`,
          rec.memoryStrategyId || prev.memoryStrategyId, JSON.stringify(rec.namespaces.length ? rec.namespaces : prev.namespaces),
          rec.content.text || prev.content.text, rec.metadata ? JSON.stringify(rec.metadata) : (existing.metadata ?? null),
          rec.timestamp ?? now, rec.memoryRecordId, memoryId,
        );
        ok.push({ memoryRecordId: rec.memoryRecordId });
        continue;
      }
      if (existing) { ok.push({ memoryRecordId: rec.memoryRecordId, requestIdentifier: rec.requestIdentifier }); continue; }
      const taken = this.sql.exec<Row>(`SELECT 1 FROM ac_records WHERE record_id = ?`, rec.memoryRecordId).toArray().length > 0;
      if (taken) { failed.push({ memoryRecordId: rec.memoryRecordId, requestIdentifier: rec.requestIdentifier, errorCode: 409, errorMessage: "Record id belongs to another memory" }); continue; }
      if (count >= LIMITS.recordsPerMemory) { failed.push({ memoryRecordId: rec.memoryRecordId, requestIdentifier: rec.requestIdentifier, errorCode: 402, errorMessage: "Memory record limit reached" }); continue; }
      this.sql.exec(
        `INSERT INTO ac_records (record_id, memory_id, strategy_id, namespaces, text, metadata, created_at, ts, expires_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        rec.memoryRecordId, memoryId, rec.memoryStrategyId, JSON.stringify(rec.namespaces), rec.content.text,
        rec.metadata ? JSON.stringify(rec.metadata) : null, rec.createdAt || now, rec.timestamp ?? null, rec.expiresAt ?? null,
      );
      count++;
      ok.push({ memoryRecordId: rec.memoryRecordId, requestIdentifier: rec.requestIdentifier });
    }
    return { ok, failed };
  }

  async deleteRecords(memoryId: string, ids: string[]): Promise<{ ok: string[]; missing: string[] } | null> {
    if (!(await this.getMemory(memoryId))) return null;
    const ok: string[] = [];
    const missing: string[] = [];
    for (const id of ids) {
      const had = this.sql.exec<Row>(`SELECT 1 FROM ac_records WHERE record_id = ? AND memory_id = ?`, id, memoryId).toArray().length > 0;
      if (had) { this.sql.exec(`DELETE FROM ac_records WHERE record_id = ? AND memory_id = ?`, id, memoryId); ok.push(id); } else missing.push(id);
    }
    return { ok, missing };
  }

  async getRecord(memoryId: string, recordId: string): Promise<StoredRecord | null> {
    const r = this.sql.exec<Row>(`SELECT * FROM ac_records WHERE record_id = ? AND memory_id = ? AND (expires_at IS NULL OR expires_at > ?)`, recordId, memoryId, Date.now()).toArray()[0];
    return r ? this.rowToRecord(r) : null;
  }

  private candidateRecords(memoryId: string, f: { namespace?: string; namespacePath?: string; memoryStrategyId?: string; metadataFilters?: MetadataFilter[] }): StoredRecord[] {
    return this.sql.exec<Row>(
      `SELECT * FROM ac_records WHERE memory_id = ? AND (expires_at IS NULL OR expires_at > ?) ORDER BY created_at DESC LIMIT ?`,
      memoryId, Date.now(), LIMITS.scanRows,
    ).toArray().map((r) => this.rowToRecord(r)).filter((r) =>
      namespaceMatches(r.namespaces, f.namespace, f.namespacePath) &&
      (!f.memoryStrategyId || r.memoryStrategyId === f.memoryStrategyId) &&
      matchesMetadata(r.metadata, f.metadataFilters));
  }

  async listRecords(memoryId: string, f: { namespace?: string; namespacePath?: string; memoryStrategyId?: string; metadataFilters?: MetadataFilter[]; offset: number; maxResults: number }):
    Promise<{ records: StoredRecord[]; nextToken?: string } | null> {
    if (!(await this.getMemory(memoryId))) return null;
    const { items, nextToken } = page(this.candidateRecords(memoryId, f), f.offset, f.maxResults);
    return { records: items, nextToken };
  }

  async retrieveRecords(memoryId: string, f: { namespace?: string; namespacePath?: string; memoryStrategyId?: string; metadataFilters?: MetadataFilter[]; query: string; topK: number; offset: number; maxResults: number }):
    Promise<{ records: StoredRecord[]; nextToken?: string } | null> {
    if (!(await this.getMemory(memoryId))) return null;
    const ranked = rankRecords(this.candidateRecords(memoryId, f), f.query).slice(0, f.topK);
    const { items, nextToken } = page(ranked, f.offset, f.maxResults);
    return { records: items, nextToken };
  }

  /** Counts for the import report and `GET /_camelrun/memories/:id/stats`. */
  async memoryStats(memoryId: string): Promise<{ events: number; records: number; actors: number; sessions: number }> {
    const e = this.sql.exec<Row>(`SELECT COUNT(*) AS n, COUNT(DISTINCT actor_id) AS a, COUNT(DISTINCT actor_id || '\u0000' || session_id) AS s FROM ac_events WHERE memory_id = ?`, memoryId).one();
    const r = this.sql.exec<{ n: number }>(`SELECT COUNT(*) AS n FROM ac_records WHERE memory_id = ?`, memoryId).one();
    return { events: Number(e.n), records: r.n, actors: Number(e.a), sessions: Number(e.s) };
  }
}
