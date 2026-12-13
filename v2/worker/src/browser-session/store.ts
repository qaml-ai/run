/**
 * Browser session state in the AgentDO's SQLite: one row per session (open or recently closed), sealed named profiles,
 * the per-run credentials a caller supplied, and session bills waiting for Browser Run's recorded times. Tables are
 * created here (`CREATE TABLE IF NOT EXISTS`), so the AgentDO only hands over its `SqlStorage`.
 */

import type { BrowserProviderId } from "../browser.ts";

/** Non-secret fields only. Reconnect obtains fresh connection URLs using the opening credential source. */
export interface ProviderState {
  billing: "tenant" | "platform";
  keyScope: string | null;
  expiresAt: number;
  proxyCountryCode: string | null;
  proxyUsedMb?: string;
  browserCost?: string;
  finishedAt?: number;
}

export interface BrowserViewport {
  width: number;
  height: number;
}

export interface BrowserEmulation {
  viewport: BrowserViewport;
  deviceScaleFactor: number;
  mobile: boolean;
  userAgent?: string;
  colorScheme?: "light" | "dark";
}

export type SessionStatus = "open" | "closed";

/**
 * Who a session's `usage.tool_recorded` event is for: the opening run's actor, tool identity context and key scope,
 * stored when the session opens so the event goes out wherever (and whenever) the session closes. Null when the
 * opening run had no actor: such a session sends no event, as a run without an actor sends no model events.
 */
export interface SessionUsageIdentity {
  actor: string;
  context?: Record<string, unknown>;
  keyScope?: string;
}

export interface SessionRow {
  /** Unique per open, absent on rows and pending bills from before CE-122. */
  instanceId?: string;
  id: string;
  provider: BrowserProviderId;
  providerState?: ProviderState;
  engine: "kitesurf" | "chromium" | "cdp";
  remoteId: string | null;
  status: SessionStatus;
  ephemeral: boolean;
  runId: string | null;
  profile: string | null;
  emulation: BrowserEmulation;
  targetId: string | null;
  url: string | null;
  title: string | null;
  idleMs: number;
  createdAt: number;
  acquiredAt: number;
  lastUsedAt: number;
  closedAt: number | null;
  closeReason: string | null;
  /** Sealed `{cookies, storage, url}` for engines whose state ends with the connection (Kitesurf, a cdp browser). */
  sealedState: string | null;
  /** The last snapshot's lines, for the diff each action returns. */
  snapshot: string[] | null;
  /** Cookies (name, url) a run put in this browser that must be removed before the next use (its run ended). */
  cleanup: Array<{ name: string; url: string; runId?: string | null }>;
  /** The highest element ref number issued in this session (new documents number after it). */
  refFloor: number;
  /** The opening run's event identity (see `SessionUsageIdentity`); `runId` is the opening run. */
  usageIdentity: SessionUsageIdentity | null;
  /**
   * MONEY: the per-browser-hour rate captured when the session opened, so a price change never reprices an open
   * session. Null (or absent, in a bill queued by older code) on a session opened before rates were captured: it is
   * billed at `BROWSER_PRICE_USD_PER_HOUR_BEFORE_RATE_CAPTURE`.
   */
  usdPerHour?: number | null;
  /** Time spent inside actions (open and every browser call), for the bill's `idleMs` (open time minus this). */
  activeMs?: number;
  /** The closed connection spans' total: what a Kitesurf session is billed (its browser lives only while connected). */
  connectedMs?: number;
  /** When the current connection span started, or null while not connected. */
  connectedSince?: number | null;
  /** When the owning run settled (ephemeral sessions only): reap closes it immediately instead of waiting for `idleMs`. */
  runSettledAt?: number | null;
}

type Row = {
  instance_id: string | null;
  id: string;
  provider: string;
  engine: string;
  provider_state_json: string | null;
  remote_id: string | null;
  status: string;
  ephemeral: number;
  run_id: string | null;
  profile: string | null;
  emulation_json: string;
  target_id: string | null;
  url: string | null;
  title: string | null;
  idle_ms: number;
  created_at: number;
  acquired_at: number;
  last_used_at: number;
  closed_at: number | null;
  close_reason: string | null;
  sealed_state: string | null;
  snapshot_json: string | null;
  cleanup_json: string | null;
  ref_floor: number | null;
  usage_identity_json?: string | null;
  usd_per_hour?: number | null;
  active_ms?: number | null;
  connected_ms?: number | null;
  connected_since?: number | null;
  run_settled_at?: number | null;
};

/** Closed rows are kept this long (for `browser_sessions` and late billing), then deleted. */
export const CLOSED_SESSION_RETENTION_MS = 24 * 60 * 60_000;

export class BrowserSessionStore {
  private ready = false;
  private readonly sql: SqlStorage;
  constructor(sql: SqlStorage) {
    this.sql = sql;
  }

  private ensure(): void {
    if (this.ready) return;
    this.sql.exec(`
      CREATE TABLE IF NOT EXISTS browser_sessions (
        id TEXT PRIMARY KEY,
        instance_id TEXT,
        provider TEXT NOT NULL,
        engine TEXT NOT NULL,
        remote_id TEXT,
        status TEXT NOT NULL,
        ephemeral INTEGER NOT NULL DEFAULT 1,
        run_id TEXT,
        profile TEXT,
        emulation_json TEXT NOT NULL,
        target_id TEXT,
        url TEXT,
        title TEXT,
        idle_ms INTEGER NOT NULL,
        created_at INTEGER NOT NULL,
        acquired_at INTEGER NOT NULL,
        last_used_at INTEGER NOT NULL,
        closed_at INTEGER,
        close_reason TEXT,
        sealed_state TEXT,
        snapshot_json TEXT,
        cleanup_json TEXT,
        ref_floor INTEGER NOT NULL DEFAULT 0,
        usage_identity_json TEXT,
        usd_per_hour REAL,
        active_ms INTEGER NOT NULL DEFAULT 0,
        connected_ms INTEGER NOT NULL DEFAULT 0,
        connected_since INTEGER,
        run_settled_at INTEGER
      );
      CREATE INDEX IF NOT EXISTS browser_sessions_status ON browser_sessions (status, last_used_at);
      CREATE TABLE IF NOT EXISTS browser_profiles (
        name TEXT PRIMARY KEY,
        sealed TEXT NOT NULL,
        origins_json TEXT NOT NULL,
        cookie_count INTEGER NOT NULL,
        updated_at INTEGER NOT NULL
      );
      CREATE TABLE IF NOT EXISTS browser_run_credentials (
        run_id TEXT PRIMARY KEY,
        sealed TEXT NOT NULL,
        origins_json TEXT NOT NULL,
        created_at INTEGER NOT NULL
      );
      CREATE TABLE IF NOT EXISTS browser_pending_creates (
        creation_id TEXT PRIMARY KEY,
        state_json TEXT NOT NULL,
        due_at INTEGER NOT NULL
      );
      CREATE TABLE IF NOT EXISTS browser_pending_bills (
        session_id TEXT PRIMARY KEY,
        input_json TEXT NOT NULL,
        attempts INTEGER NOT NULL DEFAULT 0,
        due_at INTEGER NOT NULL
      );
    `);
    const columns = this.sql.exec<{ name: string }>("PRAGMA table_info(browser_sessions)").toArray();
    if (!columns.some((c) => c.name === "usage_identity_json")) {
      this.sql.exec("ALTER TABLE browser_sessions ADD COLUMN usage_identity_json TEXT");
    }
    // 2026-12-02 (browser billing): the rate captured at open (null on sessions opened before), the time inside
    // actions, and the connected spans a Kitesurf session is billed on.
    if (!columns.some((c) => c.name === "usd_per_hour")) this.sql.exec("ALTER TABLE browser_sessions ADD COLUMN usd_per_hour REAL");
    if (!columns.some((c) => c.name === "active_ms")) this.sql.exec("ALTER TABLE browser_sessions ADD COLUMN active_ms INTEGER NOT NULL DEFAULT 0");
    if (!columns.some((c) => c.name === "connected_ms")) this.sql.exec("ALTER TABLE browser_sessions ADD COLUMN connected_ms INTEGER NOT NULL DEFAULT 0");
    if (!columns.some((c) => c.name === "connected_since")) this.sql.exec("ALTER TABLE browser_sessions ADD COLUMN connected_since INTEGER");
    if (!columns.some((c) => c.name === "run_settled_at")) this.sql.exec("ALTER TABLE browser_sessions ADD COLUMN run_settled_at INTEGER");
    if (!columns.some((c) => c.name === "provider_state_json")) this.sql.exec("ALTER TABLE browser_sessions ADD COLUMN provider_state_json TEXT");
    if (!columns.some(c => c.name === "instance_id")) this.sql.exec("ALTER TABLE browser_sessions ADD COLUMN instance_id TEXT");
    this.ready = true;
  }

  private fromRow(r: Row): SessionRow {
    return {
      id: r.id,
      instanceId: r.instance_id ?? undefined,
      provider: r.provider as SessionRow["provider"],
      engine: r.engine as SessionRow["engine"],
      remoteId: r.remote_id,
      ...(r.provider_state_json ? { providerState: JSON.parse(r.provider_state_json) as ProviderState } : {}),
      status: r.status as SessionStatus,
      ephemeral: r.ephemeral === 1,
      runId: r.run_id,
      profile: r.profile,
      emulation: JSON.parse(r.emulation_json) as BrowserEmulation,
      targetId: r.target_id,
      url: r.url,
      title: r.title,
      idleMs: r.idle_ms,
      createdAt: r.created_at,
      acquiredAt: r.acquired_at,
      lastUsedAt: r.last_used_at,
      closedAt: r.closed_at,
      closeReason: r.close_reason,
      sealedState: r.sealed_state,
      snapshot: r.snapshot_json ? (JSON.parse(r.snapshot_json) as string[]) : null,
      cleanup: r.cleanup_json ? (JSON.parse(r.cleanup_json) as SessionRow["cleanup"]) : [],
      refFloor: r.ref_floor ?? 0,
      usageIdentity: r.usage_identity_json ? (JSON.parse(r.usage_identity_json) as SessionUsageIdentity) : null,
      usdPerHour: typeof r.usd_per_hour === "number" ? r.usd_per_hour : null,
      activeMs: Number(r.active_ms ?? 0),
      connectedMs: Number(r.connected_ms ?? 0),
      connectedSince: typeof r.connected_since === "number" ? r.connected_since : null,
      runSettledAt: typeof r.run_settled_at === "number" ? r.run_settled_at : null,
    };
  }

  insert(s: SessionRow): void {
    this.ensure();
    this.sql.exec(
      `INSERT INTO browser_sessions (id, provider, engine, remote_id, status, ephemeral, run_id, profile, emulation_json, target_id, url, title,
        idle_ms, created_at, acquired_at, last_used_at, closed_at, close_reason, sealed_state, snapshot_json, cleanup_json, ref_floor, usage_identity_json,
        usd_per_hour, active_ms, connected_ms, connected_since, run_settled_at, provider_state_json, instance_id)
       VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12, ?13, ?14, ?15, ?16, ?17, ?18, ?19, ?20, ?21, ?22, ?23, ?24, ?25, ?26, ?27, ?28, ?29, ?30)`,
      s.id, s.provider, s.engine, s.remoteId, s.status, s.ephemeral ? 1 : 0, s.runId, s.profile, JSON.stringify(s.emulation),
      s.targetId, s.url, s.title, s.idleMs, s.createdAt, s.acquiredAt, s.lastUsedAt, s.closedAt, s.closeReason, s.sealedState,
      s.snapshot ? JSON.stringify(s.snapshot) : null, s.cleanup.length ? JSON.stringify(s.cleanup) : null, s.refFloor,
      s.usageIdentity ? JSON.stringify(s.usageIdentity) : null,
      s.usdPerHour ?? null, s.activeMs ?? 0, s.connectedMs ?? 0, s.connectedSince ?? null, s.runSettledAt ?? null,
      s.providerState ? JSON.stringify(s.providerState) : null, s.instanceId ?? null,
    );
  }

  get(id: string): SessionRow | null {
    this.ensure();
    const r = this.sql.exec<Row>(`SELECT * FROM browser_sessions WHERE id = ?1`, id).toArray()[0];
    return r ? this.fromRow(r) : null;
  }

  listOpen(): SessionRow[] {
    this.ensure();
    return this.sql.exec<Row>(`SELECT * FROM browser_sessions WHERE status = 'open' ORDER BY created_at`).toArray().map((r) => this.fromRow(r));
  }

  hasOpen(): boolean {
    this.ensure();
    return this.sql.exec<{ present: number }>(`SELECT EXISTS(SELECT 1 FROM browser_sessions WHERE status = 'open') AS present`).one().present === 1;
  }

  listOpenIds(): string[] {
    this.ensure();
    return this.sql.exec<{ id: string }>(`SELECT id FROM browser_sessions WHERE status = 'open' ORDER BY created_at`).toArray().map((r) => r.id);
  }

  listRecent(limit = 20): SessionRow[] {
    this.ensure();
    return this.sql
      .exec<Row>(`SELECT * FROM browser_sessions ORDER BY (status = 'open') DESC, last_used_at DESC LIMIT ?1`, limit)
      .toArray()
      .map((r) => this.fromRow(r));
  }

  /** Updates the given fields of a session. */
  update(id: string, patch: Partial<Omit<SessionRow, "id" | "instanceId">>): void {
    this.ensure();
    const cols: string[] = [];
    const vals: unknown[] = [];
    const set = (col: string, v: unknown) => {
      vals.push(v);
      cols.push(`${col} = ?${vals.length}`);
    };
    if (patch.providerState !== undefined) set("provider_state_json", JSON.stringify(patch.providerState));
    if (patch.remoteId !== undefined) set("remote_id", patch.remoteId);
    if (patch.status !== undefined) set("status", patch.status);
    if (patch.runId !== undefined) set("run_id", patch.runId);
    if (patch.emulation !== undefined) set("emulation_json", JSON.stringify(patch.emulation));
    if (patch.targetId !== undefined) set("target_id", patch.targetId);
    if (patch.url !== undefined) set("url", patch.url);
    if (patch.title !== undefined) set("title", patch.title);
    if (patch.lastUsedAt !== undefined) set("last_used_at", patch.lastUsedAt);
    if (patch.acquiredAt !== undefined) set("acquired_at", patch.acquiredAt);
    if (patch.closedAt !== undefined) set("closed_at", patch.closedAt);
    if (patch.closeReason !== undefined) set("close_reason", patch.closeReason);
    if (patch.sealedState !== undefined) set("sealed_state", patch.sealedState);
    if (patch.snapshot !== undefined) set("snapshot_json", patch.snapshot ? JSON.stringify(patch.snapshot) : null);
    if (patch.cleanup !== undefined) set("cleanup_json", patch.cleanup.length ? JSON.stringify(patch.cleanup) : null);
    if (patch.refFloor !== undefined) set("ref_floor", patch.refFloor);
    if (patch.idleMs !== undefined) set("idle_ms", patch.idleMs);
    if (cols.length === 0) return;
    vals.push(id);
    this.sql.exec(`UPDATE browser_sessions SET ${cols.join(", ")} WHERE id = ?${vals.length}`, ...vals);
  }

  /** Adds time spent inside an action (for the bill's `idleMs`). */
  addActiveMs(id: string, ms: number): void {
    this.ensure();
    if (!(ms > 0)) return;
    this.sql.exec(`UPDATE browser_sessions SET active_ms = active_ms + ?1 WHERE id = ?2`, Math.round(ms), id);
  }

  /** Starts a connection span at `at` (a no-op while one is open). */
  startConnectedSpan(id: string, at: number): void {
    this.ensure();
    this.sql.exec(`UPDATE browser_sessions SET connected_since = ?1 WHERE id = ?2 AND connected_since IS NULL`, at, id);
  }

  /** Ends the open connection span at `at` (never before it started) and adds it to `connected_ms`. */
  endConnectedSpan(id: string, at: number): void {
    this.ensure();
    this.sql.exec(
      `UPDATE browser_sessions SET connected_ms = connected_ms + MAX(0, ?1 - connected_since), connected_since = NULL
       WHERE id = ?2 AND connected_since IS NOT NULL`,
      at, id,
    );
  }

  /** Marks open ephemeral sessions of `runId` for immediate reap; returns how many open sessions matched. */
  markRunSettled(runId: string, now: number): number {
    this.ensure();
    return this.sql.exec(
      `UPDATE browser_sessions SET run_settled_at = COALESCE(run_settled_at, ?1)
       WHERE status = 'open' AND ephemeral = 1 AND run_id = ?2`,
      now,
      runId,
    ).rowsWritten;
  }

  /**
   * The earliest time an open session is due to close (owning run settled, idle timeout, or maximum lifetime
   * `maxLifetimeMs` after it opened), a pending bill is due, or a closed row expires.
   */
  nextDueAt(maxLifetimeMs = Number.MAX_SAFE_INTEGER): number | null {
    this.ensure();
    const row = this.sql
      .exec<{ idle: number | null; bill: number | null; creation: number | null; expire: number | null }>(
        `SELECT
           (SELECT MIN(
              MIN(COALESCE(run_settled_at, last_used_at + idle_ms), last_used_at + idle_ms, created_at + ?1,
                  COALESCE(json_extract(provider_state_json, '$.expiresAt'), created_at + ?1))
            ) FROM browser_sessions WHERE status = 'open') AS idle,
           (SELECT MIN(due_at) FROM browser_pending_creates) AS creation,
           (SELECT MIN(due_at) FROM browser_pending_bills) AS bill,
           (SELECT MIN(closed_at) FROM browser_sessions WHERE status = 'closed') AS expire`,
        maxLifetimeMs,
      )
      .one();
    const all = [row.idle, row.bill, row.creation, row.expire === null ? null : row.expire + CLOSED_SESSION_RETENTION_MS].filter((v): v is number => typeof v === "number");
    return all.length ? Math.min(...all) : null;
  }

  deleteExpiredClosed(now: number): void {
    this.ensure();
    this.sql.exec(`DELETE FROM browser_sessions WHERE status = 'closed' AND closed_at < ?1`, now - CLOSED_SESSION_RETENTION_MS);
  }

  // ---- profiles ----

  getProfile(name: string): { sealed: string; origins: string[]; cookieCount: number; updatedAt: number } | null {
    this.ensure();
    const r = this.sql
      .exec<{ sealed: string; origins_json: string; cookie_count: number; updated_at: number }>(`SELECT sealed, origins_json, cookie_count, updated_at FROM browser_profiles WHERE name = ?1`, name)
      .toArray()[0];
    return r ? { sealed: r.sealed, origins: JSON.parse(r.origins_json) as string[], cookieCount: r.cookie_count, updatedAt: r.updated_at } : null;
  }

  putProfile(name: string, sealed: string, origins: string[], cookieCount: number, now: number): void {
    this.ensure();
    this.sql.exec(
      `INSERT INTO browser_profiles (name, sealed, origins_json, cookie_count, updated_at) VALUES (?1, ?2, ?3, ?4, ?5)
       ON CONFLICT(name) DO UPDATE SET sealed = excluded.sealed, origins_json = excluded.origins_json, cookie_count = excluded.cookie_count, updated_at = excluded.updated_at`,
      name, sealed, JSON.stringify(origins), cookieCount, now,
    );
  }

  listProfiles(): Array<{ name: string; origins: string[]; cookieCount: number; updatedAt: number }> {
    this.ensure();
    return this.sql
      .exec<{ name: string; origins_json: string; cookie_count: number; updated_at: number }>(`SELECT name, origins_json, cookie_count, updated_at FROM browser_profiles ORDER BY name`)
      .toArray()
      .map((r) => ({ name: r.name, origins: JSON.parse(r.origins_json) as string[], cookieCount: r.cookie_count, updatedAt: r.updated_at }));
  }

  deleteProfile(name: string): boolean {
    this.ensure();
    return this.sql.exec(`DELETE FROM browser_profiles WHERE name = ?1`, name).rowsWritten > 0;
  }

  // ---- per-run credentials ----

  putRunCredentials(runId: string, sealed: string, origins: string[], now: number): void {
    this.ensure();
    this.sql.exec(
      `INSERT OR REPLACE INTO browser_run_credentials (run_id, sealed, origins_json, created_at) VALUES (?1, ?2, ?3, ?4)`,
      runId, sealed, JSON.stringify(origins), now,
    );
  }

  getRunCredentials(runId: string): { sealed: string; origins: string[] } | null {
    this.ensure();
    const r = this.sql
      .exec<{ sealed: string; origins_json: string }>(`SELECT sealed, origins_json FROM browser_run_credentials WHERE run_id = ?1`, runId)
      .toArray()[0];
    return r ? { sealed: r.sealed, origins: JSON.parse(r.origins_json) as string[] } : null;
  }

  deleteRunCredentials(runId: string): void {
    this.ensure();
    this.sql.exec(`DELETE FROM browser_run_credentials WHERE run_id = ?1`, runId);
  }

  putPendingCreate(id: string, state: ProviderState, dueAt: number): void {
    this.ensure();
    this.sql.exec("INSERT OR REPLACE INTO browser_pending_creates VALUES (?1, ?2, ?3)", id, JSON.stringify(state), dueAt);
  }

  duePendingCreates(now: number): Array<{ id: string; state: ProviderState }> {
    this.ensure();
    return this.sql.exec<{ creation_id: string; state_json: string }>(
      "SELECT creation_id, state_json FROM browser_pending_creates WHERE due_at <= ?1", now,
    ).toArray().map(r => ({ id: r.creation_id, state: JSON.parse(r.state_json) }));
  }

  deletePendingCreate(id: string): void {
    this.ensure();
    this.sql.exec("DELETE FROM browser_pending_creates WHERE creation_id = ?1", id);
  }

  // ---- pending bills ----

  putPendingBill(sessionId: string, input: unknown, dueAt: number, attempts: number): void {
    this.ensure();
    this.sql.exec(
      `INSERT OR REPLACE INTO browser_pending_bills (session_id, input_json, attempts, due_at) VALUES (?1, ?2, ?3, ?4)`,
      sessionId, JSON.stringify(input), attempts, dueAt,
    );
  }

  getPendingBill(sessionId: string): { input: unknown; attempts: number } | null {
    this.ensure();
    const r = this.sql
      .exec<{ input_json: string; attempts: number }>(`SELECT input_json, attempts FROM browser_pending_bills WHERE session_id = ?1`, sessionId)
      .toArray()[0];
    return r ? { input: JSON.parse(r.input_json), attempts: r.attempts } : null;
  }

  /**
   * Moves a closed session's row and pending bill to `archivedId` (#1443), so its name can open a new session while the
   * closed one keeps its history and bill for the rest of its retention. The bill's stored row moves with it, so its
   * reconciliation (and code from before this change) settles it under the new key. Two writes, once per reopen.
   */
  archiveClosed(id: string, archivedId: string): void {
    this.ensure();
    this.sql.exec(`UPDATE browser_sessions SET id = ?1 WHERE id = ?2 AND status = 'closed'`, archivedId, id);
    this.sql.exec(
      `UPDATE browser_pending_bills SET session_id = ?1, input_json = json_set(input_json, '$.row.id', ?1) WHERE session_id = ?2`,
      archivedId, id,
    );
  }

  duePendingBills(now: number): Array<{ sessionId: string; input: unknown; attempts: number }> {
    this.ensure();
    return this.sql
      .exec<{ session_id: string; input_json: string; attempts: number }>(`SELECT session_id, input_json, attempts FROM browser_pending_bills WHERE due_at <= ?1`, now)
      .toArray()
      .map((r) => ({ sessionId: r.session_id, input: JSON.parse(r.input_json), attempts: r.attempts }));
  }

  deletePendingBill(sessionId: string): void {
    this.ensure();
    this.sql.exec(`DELETE FROM browser_pending_bills WHERE session_id = ?1`, sessionId);
  }
}
