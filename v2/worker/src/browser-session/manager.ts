/**
 * Interactive browser sessions for one agent (one per AgentDO): open, act, close, and reap.
 *
 * A session's state lives in the AgentDO's SQLite (`store.ts`): its Browser Run session id, provider and engine,
 * viewport and emulation, current tab, last snapshot (for diffs) and, for engines whose state ends with the connection,
 * its sealed cookies and localStorage. The CDP connection is kept in memory between tool calls while the object lives;
 * every call that finds it gone reconnects: Chromium resumes the same browser (its keep-alive is the idle timeout,
 * renewed by every command), Kitesurf and a tenant's CDP browser are rebuilt from the saved state, and the result says
 * which. The viewport and emulation are set again on every connection.
 *
 * Nothing here switches provider or engine, or invents a result: an action the engine cannot do is
 * `browser_engine_unsupported`, a ref the page no longer has is `browser_stale_ref`.
 */
import {
  assertSafeBrowserUrl,
  BROWSER_PRICE_USD_PER_HOUR,
  BROWSER_PRICE_USD_PER_HOUR_BEFORE_RATE_CAPTURE,
  BROWSER_LIMITS,
  decodeValidatedImage,
  fitsInlineImageBudget,
  overInlineBudgetNote,
  browserUseOverrides,
  type BrowserConfig,
  type BrowserUseOptions,
  type BrowserEngine,
  type BrowserProviderId,
  type BrowserUsage,
} from "../browser.ts";
import { openSecret, randomId, sealSecret, vaultKeys } from "../crypto.ts";
import { CDP_PAGE_SCRIPTS, CdpClosedError, CdpCommandError, CdpConnection, CdpTimeoutError, type CdpEvent } from "../lib/cdp.ts";
import { createKeyedSerializer } from "../lib/reliable.ts";
import { ApiError } from "../types.ts";
import { credentialCookieParams, credentialHeaderNames, credentialSecrets, type OriginCredential } from "./origin-credentials.ts";
import type { BrowserSessionEnv, SessionDriver } from "./drivers.ts";
import { pageCall, seedStorageScript, type PageOp } from "./page-helper.ts";
import { Redactor } from "./redact.ts";
import { BrowserSessionStore, type BrowserEmulation, type ProviderState, type SessionRow, type SessionUsageIdentity } from "./store.ts";

/** Awaits pre-launched promises sequentially so wire pipelining stays intact while preserving first-in-order error precedence. */
async function awaitInOrder(promises: ReadonlyArray<Promise<unknown>>): Promise<void> {
  for (const p of promises) p.catch(() => {});
  for (const p of promises) await p;
}

/** Names can be reused across any await. Older rows and queued bills have no instance id. */
function sameInstance(a: SessionRow, b: SessionRow): boolean {
  return a.instanceId === b.instanceId && a.createdAt === b.createdAt && a.remoteId === b.remoteId && a.runId === b.runId;
}

/** How a session came to close, as its `usage.tool_recorded` event's `closedBy` says. */
export type SessionClosedBy = "close" | "idle" | "run_end" | "agent_delete" | "max_lifetime";

/** A billed session's close: the closing run (null outside a run), the opening run and its stored event identity. */
export interface SessionBill {
  instanceId?: string;
  /** The run the session closed in, or null (the idle reaper, an ephemeral session at run end, agent delete). */
  runId: string | null;
  /** The run that opened the session: it funds the session and names its event. */
  ownerRunId: string | null;
  identity: SessionUsageIdentity | null;
  closedBy: SessionClosedBy;
  /** MONEY: the per-browser-hour rate captured when the session opened; its time is billed at this, not today's price. */
  usdPerHour: number;
  /** Open time with no action in flight (open to close, minus the time inside `browser_open` and every browser call). */
  idleMs: number;
  providerUsage?: {
    providerSessionId: string | null;
    proxyCountryCode: string | null;
    proxyUsedMb?: string;
    browserCost?: string;
  };
}

/** A close reason as the event's `closedBy`: a failed open is closed by camelRun as browser_close would be. */
export function sessionClosedBy(reason: string | null | undefined): SessionClosedBy {
  if (reason === "idle_timeout") return "idle";
  if (reason === "run_ended") return "run_end";
  if (reason === "agent_deleted") return "agent_delete";
  if (reason === "max_lifetime") return "max_lifetime";
  return "close";
}

/** MONEY: the rate a session is billed at: the one captured at open, or (opened before capture) the rate of that time. */
export function sessionUsdPerHour(row: Pick<SessionRow, "provider" | "engine" | "usdPerHour">): number {
  if (row.provider === "cdp" || row.engine === "cdp") return 0;
  if (typeof row.usdPerHour === "number" && Number.isFinite(row.usdPerHour)) return row.usdPerHour;
  return BROWSER_PRICE_USD_PER_HOUR_BEFORE_RATE_CAPTURE[row.engine];
}

/** A Chromium session on Browser Run: the one kind counted against the tenant's open-session cap. */
function countsAgainstTenantCap(row: Pick<SessionRow, "provider" | "engine">): boolean {
  return row.provider === "cloudflare" && row.engine === "chromium";
}

export const SESSION_LIMITS = Object.freeze({
  defaultMaxSessions: 3,
  maxMaxSessions: 10,
  defaultIdleMs: 5 * 60_000,
  minIdleMs: 30_000,
  /** Browser Run's keep-alive cap: a Chromium session idle this long is closed by Browser Run itself. */
  maxIdleMs: 20 * 60_000,
  /**
   * Every session closes this long after it opened, however busy (`closedBy: "max_lifetime"`); the next call on it is
   * `browser_session_expired`. It bounds what one forgotten or looping session can bill.
   */
  maxLifetimeMs: 4 * 60 * 60_000,
  /** A tenant's lease on one Chromium session outlives the session's maximum lifetime by this, then lapses by itself. */
  tenantLeaseGraceMs: 10 * 60_000,
  defaultActionTimeoutMs: 30_000,
  maxActionTimeoutMs: 120_000,
  defaultSnapshotChars: 12_000,
  minSnapshotChars: 1_000,
  maxSnapshotChars: 60_000,
  diffChars: 4_000,
  maxExtractChars: 100_000,
  defaultExtractChars: 20_000,
  consoleEntries: 300,
  networkEntries: 300,
  maxUploadBytes: 10 * 1024 * 1024,
  maxDownloadBytes: 10 * 1024 * 1024,
  maxEvaluateChars: 20_000,
  maxProfileBytes: 512 * 1024,
  maxStorageCharsPerOrigin: 256 * 1024,
  maxDataUrlChars: 256 * 1024,
  /**
   * A connection unused this long is closed, so the agent's Durable Object does not stay awake (and billed) holding a
   * socket between turns: Chromium reconnects to its Browser Run session by id (its keep-alive keeps it up), Kitesurf
   * and a cdp browser are rebuilt from the state saved after each action. Nothing pings an idle connection.
   */
  connectionIdleMs: 30_000,
  settleMs: 3_000,
  liveViewDefaultMs: 10 * 60_000,
  liveViewMaxMs: 60 * 60_000,
  /** Reconciling a closed Chromium session with Browser Run's recorded times: attempts, 30 s apart and growing. */
  pendingBillAttempts: 6,
  pendingBillRetryMs: 30_000,
});

export type BrowserSessionSettings = BrowserConfig;

function expiresAt(row: SessionRow): number {
  const max = row.createdAt + SESSION_LIMITS.maxLifetimeMs;
  return Math.min(max, row.providerState?.expiresAt ?? max);
}

export interface SessionManagerHost {
  onLimitRefusal?: (runId: string | null, detail: string, limit?: number, observed?: number) => void;
  sql: SqlStorage;
  env: BrowserSessionEnv;
  now?: () => number;
  settings(): BrowserSessionSettings;
  /** The driver for the agent's provider and an engine (a `cdp` provider reads the tenant's record). */
  driver(provider: BrowserProviderId, engine: BrowserEngine | "cdp", state?: SessionRow["providerState"], options?: BrowserUseOptions, runId?: string | null): Promise<SessionDriver>;
  /** A tenant credential record by name (`browser-credential-<name>`), or null when there is none. */
  credentialRecord(name: string): Promise<OriginCredential | null>;
  /**
   * The opening run determines funding. The closing run, if any, determines whether the charge
   * can join the owner's in-flight settlement. Both identities survive deferred billing.
   */
  onUsage(usage: BrowserUsage, ref: string, bill: SessionBill): void;
  /**
   * The opening run's event identity (actor, context, key scope), stored on the session when it opens; null when the
   * run has no actor (or there is no run), so its close sends no event.
   */
  usageIdentity?(runId: string | null): SessionUsageIdentity | null;
  isRunSettled?(runId: string): boolean;
  admitPaidBrowser?(): Promise<void>;
  /**
   * The tenant's count of open Chromium (Browser Run) sessions across its agents (TenantDO `browser_session_leases`):
   * `acquire` takes a lease for one session, or answers `ok: false` at the tenant's cap; `release` frees it on every
   * close. Absent (unit tests), there is no tenant cap.
   */
  tenantSessions?: {
    acquire(sessionId: string, ttlMs: number): Promise<{ ok: boolean; open: number; limit: number }>;
    release(sessionId: string): Promise<void>;
  };
  /** Arm the AgentDO alarm for the next reap. */
  scheduleReap(at: number): Promise<void>;
  readWorkspaceFile(path: string): Promise<{ name: string; base64: string; size: number }>;
  writeWorkspaceFile(path: string, base64: string, message: string): Promise<string>;
  /** Tests only: http://127.0.0.1 origins for credentials and the platform URL guard. */
  allowLoopback?: boolean;
  /** Tests only: the idle time after which a connection is closed (default `SESSION_LIMITS.connectionIdleMs`). */
  connectionIdleMs?: number;
}

/**
 * A closed Chromium session waiting for Browser Run's recorded start and end, to reconcile what was billed at close
 * (`billedMs`) with what Browser Run measured. A row without `billedMs` was written before billing moved to the close
 * (it waited for Browser Run to bill at all): it is billed on its measured time when it comes due. Rows written before
 * `closedBy` existed lack it.
 */
interface PendingBillInput {
  row: SessionRow;
  closedAt: number;
  runId?: string | null;
  closedBy?: SessionClosedBy;
  billedMs?: number;
  /**
   * 2026-12-02 (#1443): written when a Chromium session is marked closed, before its tenant lease and browser are
   * released and its time is billed. Set, the close is not finished: recovery (`settlePending`) releases both and bills
   * the session once. Code from before this field reads such a row as an unbilled one (no `billedMs`) and bills it.
   */
  releaseOwed?: boolean;
}

export interface ActionContext {
  runId: string | null;
  callId: string;
}

export type ReconnectMode = "new" | "resumed" | "rebuilt";

export interface ActionOutcome {
  /** One line: what happened. */
  summary: string;
  session: SessionSummary;
  /** Extra text (extracted content, console lines, JSON). */
  body?: string;
  snapshot?: { mode: "full" | "diff" | "none"; text: string; nextOffset?: number; totalLines?: number };
  image?: { mimeType: "image/png" | "image/jpeg" | "image/webp"; base64: string; width: number; height: number };
  /** Notes the model must see (reconnect rebuilt, blocked requests, dialog open). */
  notes: string[];
}

export interface SessionSummary {
  id: string;
  provider: BrowserProviderId;
  engine: SessionRow["engine"];
  url: string | null;
  title: string | null;
  tab: { index: number; count: number } | null;
  reconnect?: ReconnectMode;
  dialog?: { type: string; message: string } | null;
}

interface ConsoleEntry {
  at: number;
  level: string;
  text: string;
  url?: string;
}

interface NetEntry {
  id: string;
  at: number;
  method: string;
  url: string;
  type: string;
  status?: number;
  mimeType?: string;
  failed?: string;
  bytes?: number;
  requestHeaders?: Record<string, string>;
  responseHeaders?: Record<string, string>;
  blocked?: string;
}

interface Dialog {
  sid: string;
  type: string;
  message: string;
  defaultPrompt?: string;
}

interface Live {
  conn: CdpConnection;
  driver: SessionDriver;
  /** targetId -> CDP (flat) session id of the tabs this connection attached to. */
  tabs: Map<string, string>;
  current: string;
  mode: ReconnectMode;
  console: ConsoleEntry[];
  consoleRead: number;
  network: NetEntry[];
  netById: Map<string, NetEntry>;
  inflight: Set<string>;
  lastNetAt: number;
  navigatedAt: number;
  dialog: Dialog | null;
  dialogWaiters: Set<(d: Dialog) => void>;
  creds: OriginCredential[];
  credRunId: string | null;
  headerNames: Set<string>;
  redactor: Redactor;
  guard: boolean;
  fetchOn: boolean;
  storage: Record<string, Record<string, string>>;
  pendingSeed: Record<string, Record<string, string>>;
  seedScripts: Map<string, string>;
  blocked: string[];
  timer: ReturnType<typeof setTimeout> | null;
  lastUsedAt: number;
  connectedAt: number;
  refFloor: number;
}

interface SavedState {
  cookies: Array<Record<string, unknown>>;
  storage: Record<string, Record<string, string>>;
  url: string | null;
  /** The other open tabs' URLs (reopened on a rebuild, after the current one). */
  tabs?: string[];
}

class StaleRefError extends ApiError {
  constructor(ref: string, rebuilt = false) {
    super(
      409,
      "browser_stale_ref",
      `browser_stale_ref: ref ${ref} is no longer on the page${rebuilt ? " (the session was rebuilt after its connection was lost, so every earlier ref is gone)" : " (the page changed or navigated)"}; call browser_snapshot for current refs`,
    );
  }
}

class DialogOpenError extends Error {
  readonly dialog: Dialog;
  constructor(dialog: Dialog) {
    super(`a ${dialog.type} dialog is open`);
    this.dialog = dialog;
  }
}

const KEY_DEFS: Record<string, { code: string; keyCode: number; text?: string; key?: string }> = {
  Enter: { code: "Enter", keyCode: 13, text: "\r" },
  Tab: { code: "Tab", keyCode: 9 },
  Escape: { code: "Escape", keyCode: 27 },
  Backspace: { code: "Backspace", keyCode: 8 },
  Delete: { code: "Delete", keyCode: 46 },
  ArrowUp: { code: "ArrowUp", keyCode: 38 },
  ArrowDown: { code: "ArrowDown", keyCode: 40 },
  ArrowLeft: { code: "ArrowLeft", keyCode: 37 },
  ArrowRight: { code: "ArrowRight", keyCode: 39 },
  Home: { code: "Home", keyCode: 36 },
  End: { code: "End", keyCode: 35 },
  PageUp: { code: "PageUp", keyCode: 33 },
  PageDown: { code: "PageDown", keyCode: 34 },
  Space: { code: "Space", keyCode: 32, text: " ", key: " " },
  " ": { code: "Space", keyCode: 32, text: " ", key: " " },
  F5: { code: "F5", keyCode: 116 },
};
const MODIFIERS: Record<string, number> = { Alt: 1, Control: 2, Ctrl: 2, Meta: 4, Cmd: 4, Command: 4, Shift: 8 };

const clampInt = (v: unknown, def: number, min: number, max: number) =>
  typeof v === "number" && Number.isFinite(v) ? Math.max(min, Math.min(max, Math.round(v))) : def;
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** Line diff by multiset: lines gone from the old snapshot and lines new in this one, in page order. */
export function diffSnapshot(oldLines: string[], newLines: string[]): { added: string[]; removed: string[] } {
  const count = new Map<string, number>();
  for (const l of oldLines) count.set(l, (count.get(l) ?? 0) + 1);
  const added: string[] = [];
  for (const l of newLines) {
    const c = count.get(l) ?? 0;
    if (c > 0) count.set(l, c - 1);
    else added.push(l);
  }
  const left = new Map<string, number>();
  for (const l of newLines) left.set(l, (left.get(l) ?? 0) + 1);
  const removed: string[] = [];
  for (const l of oldLines) {
    const c = left.get(l) ?? 0;
    if (c > 0) left.set(l, c - 1);
    else removed.push(l);
  }
  return { added, removed };
}

export class BrowserSessionManager {
  readonly store: BrowserSessionStore;
  private readonly live = new Map<string, Live>();
  private readonly locks = createKeyedSerializer();
  private readonly opening = new Map<string, { runId: string | null; settled: boolean; creationId?: string }>();
  private readonly reconciling = new Set<string>();
  /** Sessions whose close is in progress in this object: recovery leaves their owed release to that close. */
  private readonly closing = new Set<string>();
  private readonly now: () => number;

  private readonly host: SessionManagerHost;

  constructor(host: SessionManagerHost) {
    this.host = host;
    this.store = new BrowserSessionStore(host.sql);
    this.now = host.now ?? Date.now;
  }

  // ---------------------------------------------------------------- lifecycle

  private settings(): BrowserSessionSettings {
    return this.host.settings();
  }

  private maxSessions(): number {
    return clampInt(this.settings().maxSessions, SESSION_LIMITS.defaultMaxSessions, 1, SESSION_LIMITS.maxMaxSessions);
  }

  evaluateAllowed(): boolean {
    const s = this.settings();
    return s.evaluate ?? s.provider === "cdp";
  }

  private async bestEffort(event: string, fn: () => unknown, fields?: Record<string, unknown>): Promise<void> {
    try {
      await fn();
    } catch (err) {
      console.warn(JSON.stringify({ event, ...fields, error: err instanceof Error ? err.message : String(err) }));
    }
  }

  /** Serializes the calls of one session (a model may issue parallel calls). */
  private locked<T>(id: string, fn: () => Promise<T>): Promise<T> {
    return this.locks.run(id, fn);
  }

  async open(args: {
    name?: string;
    engine?: BrowserEngine;
    url?: string;
    viewport?: { width: number; height: number };
    deviceScaleFactor?: number;
    mobile?: boolean;
    userAgent?: string;
    colorScheme?: "light" | "dark";
    profile?: string;
    profileId?: string;
    proxyCountryCode?: string | null;
    ephemeral?: boolean;
    idleTimeoutSeconds?: number;
    timeoutMs?: number;
  }, ctx: ActionContext): Promise<ActionOutcome> {
    const s = this.settings();
    // The run tracker may be gone by the time acquire returns.
    const usageIdentity = this.host.usageIdentity?.(ctx.runId) ?? null;
    const id = this.sessionIdFrom(args.name);
    const previous = this.store.get(id);
    if (previous?.status === "open") {
      throw new ApiError(409, "browser_session_exists", `browser_session_exists: a session named '${id}' is already open; use it, or browser_close it first`);
    }
    if (previous) await this.freeClosedName(previous);
    if (this.opening.has(id)) throw new ApiError(409, "browser_session_exists", "browser_session_exists: this session is already opening");
    const openIds = [...this.store.listOpenIds(), ...this.opening.keys()];
    const max = this.maxSessions();
    if (openIds.length >= max) {
      try { this.host.onLimitRefusal?.(ctx.runId, "agent_browser_limit", max, openIds.length); } catch { /* best effort */ }
      throw new ApiError(
        429,
        "browser_session_limit",
        `browser_session_limit: this agent already has ${openIds.length} open browser session${openIds.length === 1 ? "" : "s"} (its limit is ${max}: ${openIds.join(", ")}); browser_close one before opening another`,
      );
    }
    let engine: SessionRow["engine"];
    const overrides = browserUseOverrides(args.proxyCountryCode, args.profileId);
    if (s.provider !== "browser-use" && Object.keys(overrides).length) {
      throw new ApiError(400, "invalid_request", "proxyCountryCode and profileId apply only to Browser Use");
    }
    if (s.provider === "browser-use") {
      if (args.engine !== undefined && args.engine !== "chromium") {
        throw new ApiError(400, "browser_engine_unsupported", "browser_engine_unsupported: Browser Use runs Chromium only");
      }
      engine = "chromium";
    } else if (s.provider === "cdp") {
      if (args.engine !== undefined) {
        throw new ApiError(400, "browser_engine_unsupported", `browser_engine_unsupported: this agent's browser is the account's own CDP browser, so engine '${String(args.engine)}' cannot be chosen; leave engine out`);
      }
      engine = "cdp";
    } else {
      const requested = args.engine ?? s.engine;
      if (requested !== undefined && requested !== "kitesurf" && requested !== "chromium") {
        throw new ApiError(400, "invalid_browser_engine", `Invalid browser engine '${String(requested)}': expected "kitesurf" or "chromium"`);
      }
      const envDefault = this.host.env.BROWSER_DEFAULT_ENGINE?.trim().toLowerCase();
      engine = requested ?? (envDefault === "chromium" ? "chromium" : "kitesurf");
    }
    const profile = args.profile === undefined ? null : this.profileName(args.profile);
    const emulation: BrowserEmulation = {
      viewport: {
        width: clampInt(args.viewport?.width, BROWSER_LIMITS.defaultViewport.width, BROWSER_LIMITS.minViewportDim, s.provider === "browser-use" ? 6144 : BROWSER_LIMITS.maxViewportDim),
        height: clampInt(args.viewport?.height, BROWSER_LIMITS.defaultViewport.height, BROWSER_LIMITS.minViewportDim, s.provider === "browser-use" ? 3456 : BROWSER_LIMITS.maxViewportDim),
      },
      deviceScaleFactor: typeof args.deviceScaleFactor === "number" && args.deviceScaleFactor >= 1 && args.deviceScaleFactor <= 3 ? args.deviceScaleFactor : 1,
      mobile: args.mobile === true,
      ...(typeof args.userAgent === "string" && args.userAgent.trim() ? { userAgent: args.userAgent.trim().slice(0, 500) } : {}),
      ...(args.colorScheme === "dark" || args.colorScheme === "light" ? { colorScheme: args.colorScheme } : {}),
    };
    const notes: string[] = [];
    if (s.provider === "browser-use") {
      if (emulation.userAgent || emulation.mobile || emulation.colorScheme || emulation.deviceScaleFactor !== 1) {
        notes.push("Browser Use fixes the user agent, mobile mode, color scheme and scale. Only the screen size was requested.");
      }
      delete emulation.userAgent;
      delete emulation.colorScheme;
      emulation.mobile = false;
      emulation.deviceScaleFactor = 1;
    }
    const idleMs = clampInt(
      typeof args.idleTimeoutSeconds === "number" ? args.idleTimeoutSeconds * 1000 : s.idleTimeoutSeconds !== undefined ? s.idleTimeoutSeconds * 1000 : undefined,
      SESSION_LIMITS.defaultIdleMs,
      SESSION_LIMITS.minIdleMs,
      SESSION_LIMITS.maxIdleMs,
    );
    // Reserve capacity before the first asynchronous lookup so parallel opens cannot exceed maxSessions.
    const opening = { runId: ctx.runId, settled: false, creationId: s.provider === "browser-use" ? crypto.randomUUID() : undefined };
    this.opening.set(id, opening);
    let driver: SessionDriver;
    let row: SessionRow;
    let now: number;
    let prefetchedRecords: OriginCredential[];
    try {
      // Check credentials before starting a browser (reused during initial connect): a missing record is an error, not a session without it.
      prefetchedRecords = await this.recordCredentials();
      driver = await this.host.driver(s.provider, engine, undefined, { ...s, ...overrides }, ctx.runId);
      if (args.url !== undefined) this.checkUrl(args.url, driver);
      const usdPerHour = engine === "cdp" || driver.billing !== "platform" ? 0 : driver.usdPerHour ?? BROWSER_PRICE_USD_PER_HOUR[engine];
      if (usdPerHour > 0) {
        await this.host.admitPaidBrowser?.();
      }
      const { creationId } = opening;
      if (creationId && driver.state) {
        // A restart after POST must leave both the lookup key and an alarm, even without a remote id.
        const due = this.now() + SESSION_LIMITS.pendingBillRetryMs;
        this.store.putPendingCreate(creationId, driver.state, due);
        try {
          await this.host.scheduleReap(due);
        } catch (err) {
          this.store.deletePendingCreate(creationId);
          throw err;
        }
      }
      const capped = countsAgainstTenantCap({ provider: driver.provider, engine });
      if (capped) await this.acquireTenantLease(id, ctx.runId);
      let remoteId: string | null;
      // MONEY: a Chromium session's billed time starts when it is asked for, as Browser Run's own record does.
      const acquireStartedAt = this.now();
      try {
        // Browser Run's keep-alive is its cap, not the idle timeout: camelRun's reaper closes the session at its idle
        // timeout (which Live View can raise), and Browser Run's own close is only the backstop.
        remoteId = await driver.acquire(SESSION_LIMITS.maxIdleMs, emulation.viewport, creationId);
      } catch (err) {
        if (capped) await this.releaseTenantLease(id);
        if (creationId && driver.state) {
          if (err instanceof ApiError && err.code !== "browser_timeout" && err.code !== "browser_session_unavailable") {
            this.store.deletePendingCreate(creationId);
          } else {
            await this.reconcileCreate(creationId, driver.state, driver);
          }
        }
        throw err;
      }
      now = this.now();
      // From here a browser and a lease exist: a failure before the row holds them must not leave them behind.
      const abandon = async (err: unknown): Promise<never> => {
        await this.bestEffort("browser_session_release_failed", () => driver.release(remoteId), { sessionId: id });
        if (capped) await this.releaseTenantLease(id);
        throw err;
      };
      row = {
        id,
        instanceId: creationId ?? crypto.randomUUID(),
        ...(driver.state ? { providerState: driver.state } : {}),
        provider: driver.provider,
        engine,
        remoteId,
        status: "open",
        // Sessions outlive their run by default (in a chat each message is its own run); `ephemeral: true` opts into
        // closing at run end. Every session still closes after its idle timeout.
        ephemeral: args.ephemeral === true,
        runId: ctx.runId,
        profile,
        emulation,
        targetId: null,
        url: null,
        title: null,
        idleMs,
        createdAt: now,
        acquiredAt: acquireStartedAt,
        lastUsedAt: now,
        closedAt: null,
        closeReason: null,
        sealedState: null,
        snapshot: null,
        cleanup: [],
        refFloor: 0,
        usageIdentity,
        // MONEY: the price is captured at open, so a later price change never reprices this session.
        usdPerHour,
        activeMs: 0,
        connectedMs: 0,
        connectedSince: null,
      };
      try {
        if (row.ephemeral && row.runId && (opening.settled || this.host.isRunSettled?.(row.runId))) {
          row.runSettledAt = now;
        }
        this.store.insert(row);
        if (creationId) this.store.deletePendingCreate(creationId);
      } catch (err) {
        return await abandon(err);
      }
    } finally {
      this.opening.delete(id);
    }
    if (row.runSettledAt != null) {
      await this.close(row, "run_ended", { saveProfile: false });
      throw new ApiError(410, "browser_session_closed", "browser_session_closed: opening run ended");
    }
    await this.armReap();
    try {
      return await this.locked(id, async () => {
        try {
          const live = await this.ensureLive(id, ctx, driver, prefetchedRecords);
          if (profile) {
            const loaded = await this.loadProfile(live, profile);
            notes.push(loaded ? `Profile '${profile}' loaded: ${loaded.cookies} cookies, localStorage for ${loaded.origins} origin(s).` : `Profile '${profile}' is new: it will be saved when the session closes.`);
          }
          const lifetime = row.providerState ? new Date(expiresAt(row)).toISOString() : `${SESSION_LIMITS.maxLifetimeMs / 3_600_000} h after opening`;
          let summary = `Opened browser session '${id}' (${this.engineLabel(row)}, ${row.providerState ? "screen" : "viewport"} ${emulation.viewport.width}x${emulation.viewport.height}, idle timeout ${Math.round(idleMs / 1000)} s, closes at the latest ${lifetime}${row.ephemeral ? ", or when this run ends" : "; kept across runs until browser_close or a timeout"}).`;
          if (args.url) {
            const timeout = clampInt(args.timeoutMs, SESSION_LIMITS.defaultActionTimeoutMs, 1_000, SESSION_LIMITS.maxActionTimeoutMs);
            await this.navigateTo(id, live, args.url, timeout);
            summary += ` Navigated to ${args.url}.`;
          }
          return await this.finish(id, live, ctx, { summary, notes, snapshot: "full" });
        } finally {
          this.store.addActiveMs(id, this.now() - now);
        }
      });
    } catch (err) {
      // A session that failed to start does not stay open (or billed) behind the error.
      await this.bestEffort("browser_session_close_failed", () => this.close(row, "open_failed", { saveProfile: false }), { sessionId: id, reason: "open_failed" });
      throw err;
    }
  }

  /** Takes a lease on the tenant's open-Chromium count, or refuses the open at the tenant's cap. */
  private async acquireTenantLease(id: string, runId: string | null): Promise<void> {
    const tenant = this.host.tenantSessions;
    if (!tenant) return;
    let lease: { ok: boolean; open: number; limit: number };
    try {
      lease = await tenant.acquire(id, SESSION_LIMITS.maxLifetimeMs + SESSION_LIMITS.tenantLeaseGraceMs);
    } catch (err) {
      throw new ApiError(503, "browser_session_unavailable", `browser_session_unavailable: could not check the account's open Chromium sessions (${err instanceof Error ? err.message : String(err)}); try again`);
    }
    if (!lease.ok) {
      try { this.host.onLimitRefusal?.(runId, "tenant_chromium_limit", lease.limit, lease.open); } catch { /* best effort */ }
      throw new ApiError(
        429,
        "browser_session_limit",
        `browser_session_limit: this account already has ${lease.open} open Chromium browser session${lease.open === 1 ? "" : "s"} across its agents (its limit is ${lease.limit}); browser_close one (browser_sessions lists an agent's own) or wait for one to close before opening another`,
      );
    }
  }

  private async releaseTenantLease(id: string): Promise<void> {
    // The lease lapses by itself shortly after the session's maximum lifetime.
    await this.bestEffort("browser_tenant_lease_release_failed", () => this.host.tenantSessions?.release(id), { sessionId: id });
  }

  /**
   * Frees a reusable name a closed session still holds (closed rows are kept 24 hours), before a browser is asked for
   * (#1443): a close left unfinished by a restart is finished first (its lease released, its time billed), then the
   * closed row and its pending bill move to an id of their own (`<name>~<hex>`, which no name can be), so the earlier
   * session keeps its history and its bill and the new one starts clean. A close still running here is waited out.
   */
  private async freeClosedName(previous: SessionRow): Promise<void> {
    const id = previous.id;
    if (this.closing.has(id)) {
      throw new ApiError(409, "browser_session_closing", `browser_session_closing: session '${id}' is still closing; try browser_open again in a moment`);
    }
    const pending = this.store.getPendingBill(id);
    if (pending && this.releaseStillOwed(id)) await this.settlePending(id, pending.input as PendingBillInput, pending.attempts);
    if (this.releaseStillOwed(id)) {
      throw new ApiError(503, "browser_session_unavailable", `browser_session_unavailable: session '${id}' could not finish closing; try again`);
    }
    this.store.archiveClosed(id, `${id}~${randomId("", 4).slice(1)}`);
  }

  private sessionIdFrom(name: unknown): string {
    if (name === undefined || name === null || name === "") return randomId("brs", 6);
    if (typeof name !== "string" || !/^[A-Za-z0-9][A-Za-z0-9_-]{0,39}$/.test(name)) {
      throw new ApiError(400, "invalid_request", "a session `name` is 1-40 characters of letters, digits, _ and -");
    }
    return name;
  }

  private profileName(raw: unknown): string {
    if (typeof raw !== "string" || !/^[A-Za-z0-9][A-Za-z0-9_.-]{0,63}$/.test(raw)) {
      throw new ApiError(400, "invalid_request", "a `profile` name is 1-64 characters of letters, digits, _, . and -");
    }
    return raw;
  }

  private engineLabel(row: Pick<SessionRow, "provider" | "engine">): string {
    if (row.provider === "browser-use") return "Browser Use Chromium";
    return row.provider === "cdp" ? "the account's own CDP browser" : `Browser Run ${row.engine}`;
  }

  /** The session a call names, or the only open one. */
  resolveSessionId(session: unknown): string {
    if (typeof session === "string" && session) {
      const row = this.store.get(session);
      if (!row) throw new ApiError(404, "browser_session_not_found", `browser_session_not_found: no browser session '${session}'; browser_sessions lists them, browser_open starts one`);
      if (row.status !== "open" && row.closeReason === "max_lifetime") throw this.expiredError(row);
      if (row.status !== "open") {
        throw new ApiError(410, "browser_session_closed", `browser_session_closed: session '${session}' was closed (${row.closeReason ?? "closed"}); browser_open a new one${row.profile ? ` with profile '${row.profile}' to keep its login` : ""}`);
      }
      return session;
    }
    const openIds = this.store.listOpenIds();
    if (openIds.length === 1) return openIds[0]!;
    if (openIds.length === 0) {
      // The one session this agent was using reached its maximum lifetime: say so rather than "none is open".
      const last = this.store.listRecent(1)[0];
      if (last && last.closeReason === "max_lifetime" && last.lastUsedAt >= (last.closedAt ?? 0) - SESSION_LIMITS.maxIdleMs) throw this.expiredError(last);
      throw new ApiError(400, "browser_session_required", "browser_session_required: no browser session is open; call browser_open first");
    }
    throw new ApiError(400, "browser_session_required", `browser_session_required: ${openIds.length} sessions are open (${openIds.join(", ")}); pass \`session\``);
  }

  /** A session past its maximum lifetime: closed, never reopened behind the caller's back. */
  private expiredError(row: SessionRow): ApiError {
    if (row.providerState) return new ApiError(410, "browser_session_expired", `browser_session_expired: Browser Use session '${row.id}' expired. Open a new session.`);
    const hours = Math.round(SESSION_LIMITS.maxLifetimeMs / 3_600_000);
    return new ApiError(
      410,
      "browser_session_expired",
      `browser_session_expired: session '${row.id}' reached its ${hours}-hour maximum lifetime (opened ${new Date(row.createdAt).toISOString()}) and was closed; browser_open a new one${row.profile ? ` with profile '${row.profile}' to keep its login` : ""}`,
    );
  }

  /** Closes a session past its maximum lifetime and answers `browser_session_expired` (the call is not run). */
  private async assertNotExpired(id: string): Promise<void> {
    const row = this.store.get(id);
    if (!row || row.status !== "open" || expiresAt(row) > this.now()) return;
    await this.close(row, "max_lifetime");
    throw this.expiredError(row);
  }

  list(): { sessions: Array<Record<string, unknown>>; profiles: Array<Record<string, unknown>>; limit: number } {
    const now = this.now();
    return {
      sessions: this.store.listRecent().map((r) => ({
        id: r.id,
        status: r.status,
        provider: r.provider,
        engine: r.engine,
        url: r.url,
        title: r.title,
        viewport: r.emulation.viewport,
        ephemeral: r.ephemeral,
        profile: r.profile,
        connected: this.live.has(r.id) && !this.live.get(r.id)!.conn.closed,
        openForSeconds: Math.round(((r.closedAt ?? now) - r.createdAt) / 1000),
        ...(r.status === "open"
          ? {
              idleClosesInSeconds: Math.max(0, Math.round((Math.min(r.lastUsedAt + r.idleMs, expiresAt(r)) - now) / 1000)),
              expiresAt: new Date(expiresAt(r)).toISOString(),
            }
          : { closeReason: r.closeReason }),
      })),
      profiles: this.store.listProfiles().map((p) => ({ name: p.name, origins: p.origins, cookies: p.cookieCount, updatedAt: new Date(p.updatedAt).toISOString() })),
      limit: this.maxSessions(),
    };
  }

  /** Closes a session: saves its profile (when it has one and is connected), ends the browser, bills its time. */
  async close(target: string | SessionRow, reason: string, opts: { saveProfile?: boolean; runId?: string | null } = {}): Promise<{ closed: boolean; profileSaved?: boolean; note?: string }> {
    const id = typeof target === "string" ? target : target.id;
    if (this.closing.has(id)) return { closed: false };
    const row = this.store.get(id);
    if (row?.status !== "open" || (typeof target !== "string" && !sameInstance(row, target))) return { closed: false };
    this.closing.add(id);
    let profileSaved: boolean | undefined;
    let note: string | undefined;
    try {
      let live = this.live.get(id);
      if ((!live || live.conn.closed) && row.profile && opts.saveProfile !== false) {
        // A Chromium session is disconnected between calls: reconnect to its Browser Run session to read the profile.
        const driver = await this.host.driver(row.provider, row.engine, row.providerState).catch(() => null);
        if (driver?.persistent) live = await this.ensureLive(id, { runId: null, callId: "close" }, driver).catch(() => undefined);
      }
      if (row.profile && opts.saveProfile !== false) {
        if (live && !live.conn.closed) {
          try {
            await this.saveProfile(id, live, row.profile);
            profileSaved = true;
          } catch (err) {
            profileSaved = false;
            note = `profile '${row.profile}' was not saved: ${err instanceof Error ? err.message : String(err)}`;
          }
        } else if (row.sealedState) {
          // Not connected (an eviction, or the idle reaper): the last state saved with the session is the profile.
          const state = JSON.parse(await openSecret(row.sealedState, vaultKeys(this.host.env))) as SavedState;
          await this.writeProfile(row.profile, state.cookies, state.storage);
          profileSaved = true;
        } else {
          profileSaved = false;
          note = `profile '${row.profile}' was not saved: the session was not connected when it closed`;
        }
      }
      const current = this.store.get(id);
      if (current?.status !== "open" || !sameInstance(current, row)) return { closed: false };
      this.dropLive(id);
      const closedAt = this.now();
      // The connection span ends now (a dropped connection ended its own); one left open by an eviction ends as below.
      this.endOrphanSpan(id, closedAt);
      this.store.update(id, { status: "closed", closedAt, closeReason: reason, sealedState: null, snapshot: null });
      const closedBy = sessionClosedBy(reason);
      // MONEY (#1443): a Chromium session's release and bill are recorded as owed with the close, in the same write batch
      // (no await between: SQLite commits them together), so a restart during the release below leaves work that
      // recovery finishes (`settlePending`), never a closed session that is unbilled with its lease and browser up.
      const owesRelease = countsAgainstTenantCap(row) || !!row.providerState;
      const pending: PendingBillInput = {
        row: { ...(this.store.get(id) ?? row), sealedState: null, snapshot: null },
        closedAt, runId: opts.runId ?? null, closedBy, releaseOwed: true,
      };
      if (owesRelease) this.store.putPendingBill(id, pending, closedAt + SESSION_LIMITS.pendingBillRetryMs, 0);
      if (row.providerState) {
        await this.finishProviderClose(pending, 0, live?.driver);
        if (this.releaseStillOwed(id)) note = "Remote stop pending. camelRun will retry until the Browser Use timeout.";
      } else {
        if (owesRelease) await this.releaseTenantLease(id);
        await this.bestEffort(
          "browser_session_release_failed",
          async () => {
            const driver = live?.driver ?? (await this.host.driver(row.provider, row.engine, row.providerState));
            await driver.release(row.remoteId);
          },
          { sessionId: id },
        );
        // The billed time ends once the browser was told to close, as Browser Run's record of the session does. The owed
        // record is checked in the same synchronous step as the bill, which replaces it: one bill, whoever gets there.
        if (!owesRelease || this.releaseStillOwed(id)) {
          await this.bill(this.store.get(id) ?? row, closedAt, this.now(), opts.runId ?? null, closedBy);
        }
      }
    } finally {
      this.closing.delete(id);
    }
    await this.armReap();
    return { closed: true, ...(profileSaved !== undefined ? { profileSaved } : {}), ...(note ? { note } : {}) };
  }

  /**
   * Ends a connection span no live connection belongs to (the object was evicted holding one): it ended when the
   * connection would have idled out after the last call, or now if that is earlier.
   */
  private endOrphanSpan(id: string, now: number): void {
    if (this.live.has(id)) return;
    const row = this.store.get(id);
    if (!row || row.connectedSince === null || row.connectedSince === undefined) return;
    const idleOut = Math.max(row.connectedSince, row.lastUsedAt) + (this.host.connectionIdleMs ?? SESSION_LIMITS.connectionIdleMs);
    this.store.endConnectedSpan(id, Math.min(now, idleOut));
  }

  private dropLive(id: string): void {
    const live = this.live.get(id);
    if (!live) return;
    if (live.timer) clearTimeout(live.timer);
    live.conn.close();
    this.live.delete(id);
  }

  /**
   * MONEY: a session's browser time, billed once, at its close, so a session closed in its run is on that run's usage
   * and receipt. Chromium and a tenant's CDP browser ($0, the tenant's own bill) are billed on the measured time from
   * asking Browser Run for the browser to telling it to close (`releasedAt`); Kitesurf on its connected spans only (its
   * browser exists only while connected: torn down after 30 s without a call and between turns, then rebuilt), summed
   * from connect to teardown. Every bill is at the rate captured when the session opened (`sessionUsdPerHour`).
   *
   * Browser Run's own record of a Chromium session (`getSession`) is what Cloudflare charges camelRun, but it reports
   * the end only some time after the close (minutes, in production). It is not waited for: it reconciles the bill
   * afterwards (`settlePending`), logged as `browser_session_reconciled` with both times, and never charges again.
   */
  private async bill(row: SessionRow, closedAt: number, releasedAt: number, runId: string | null, closedBy: SessionClosedBy): Promise<void> {
    const openMs = Math.max(0, closedAt - row.createdAt);
    const bill: SessionBill = {
      runId,
      ownerRunId: row.runId,
      instanceId: row.instanceId,
      identity: row.usageIdentity ?? null,
      closedBy,
      usdPerHour: sessionUsdPerHour(row),
      ...(row.providerState ? { providerUsage: {
        providerSessionId: row.remoteId,
        proxyCountryCode: row.providerState.proxyCountryCode,
        proxyUsedMb: row.providerState.proxyUsedMb,
        browserCost: row.providerState.browserCost,
      } } : {}),
      idleMs: Math.max(0, openMs - Math.min(openMs, row.activeMs ?? 0)),
    };
    // A Kitesurf session opened before spans were recorded (no captured rate) keeps the wall time it was opened under.
    const spans = row.engine === "kitesurf" && typeof row.usdPerHour === "number";
    const elapsed = spans ? row.connectedMs ?? 0 : releasedAt - row.acquiredAt;
    // No session stays open past its maximum lifetime (the reaper closes it then), so no bill is longer: a late reaper
    // or a bad timestamp cannot bill more than 4 hours, and a clock that went backwards bills nothing.
    const measured = Math.min(SESSION_LIMITS.maxLifetimeMs, Math.max(0, Number.isFinite(elapsed) ? elapsed : 0));
    if (measured !== elapsed) {
      console.warn(JSON.stringify({ event: "browser_session_ms_clamped", sessionId: row.id, engine: row.engine, measuredMs: elapsed, billedMs: measured }));
    }
    this.host.onUsage(
      { provider: row.provider, billing: row.providerState?.billing ?? (row.provider === "cdp" ? "tenant" : "platform"), engine: row.engine, browserMsUsed: measured },
      `session:${row.id}`,
      bill,
    );
    if (row.provider === "cloudflare" && row.engine === "chromium" && row.remoteId) {
      this.store.putPendingBill(
        row.id,
        { row: { ...row, sealedState: null, snapshot: null }, closedAt, runId, closedBy, billedMs: measured } satisfies PendingBillInput,
        releasedAt + SESSION_LIMITS.pendingBillRetryMs,
        1,
      );
    } else if (countsAgainstTenantCap(row) || row.providerState) {
      // Nothing to reconcile: the bill (just sent, in this synchronous step) ends the close's owed record.
      this.store.deletePendingBill(row.id);
    }
  }

  /** MONEY: retain the owed close on transient failure. A provider timeout also ends billing. */
  private async finishProviderClose(input: PendingBillInput, attempts: number, liveDriver?: SessionDriver): Promise<void> {
    const { row, closedAt } = input;
    try {
      const driver = liveDriver ?? await this.host.driver(row.provider, row.engine, row.providerState);
      await driver.release(row.remoteId);
      if (driver.state) row.providerState = driver.state;
    } catch {
      if (!this.pendingMatches(row.id, input)) return;
      if (this.now() < expiresAt(row)) {
        this.store.putPendingBill(row.id, input, Math.min(expiresAt(row), this.now() + SESSION_LIMITS.pendingBillRetryMs), attempts + 1);
        return;
      }
    }
    if (!this.pendingMatches(row.id, input)) return;
    this.store.update(row.id, { providerState: row.providerState });
    // MONEY: a lost stop response must not turn retry latency into browser time.
    const end = Math.min(row.providerState?.finishedAt ?? closedAt, this.now(), expiresAt(row));
    await this.bill(row, closedAt, end, input.runId ?? null, input.closedBy ?? "close");
  }

  /**
   * A closed Chromium session's billed time against Browser Run's recorded start and end: logged once Browser Run
   * reports the end (`browser_session_reconciled`), or as `browser_session_unreconciled` after the last attempt. It
   * charges nothing: the session was billed at its close. A pending row from before billing moved to the close (no
   * `billedMs`, never billed) is billed now, on its measured time, then reconciled.
   */
  private async settlePending(key: string, input: PendingBillInput, attempts: number): Promise<void> {
    const { row, closedAt } = input;
    if (!this.pendingMatches(key, input)) return;
    if (input.releaseOwed) {
      // A close a restart interrupted (#1443). Its own close, still running in this object, finishes it instead.
      if (this.closing.has(key)) return;
      if (row.providerState) {
        this.closing.add(key);
        try {
          await this.finishProviderClose(input, attempts);
        } finally {
          this.closing.delete(key);
        }
        return;
      }
      if (countsAgainstTenantCap(row)) await this.releaseTenantLease(row.id);
      await this.bestEffort(
        "browser_session_release_failed",
        async () => (await this.host.driver(row.provider, row.engine, row.providerState)).release(row.remoteId),
        { sessionId: row.id },
      );
      // MONEY: billed to now, when the browser was told to close, but never past the keep-alive that closed it by itself.
      // The bill replaces the owed record in the same synchronous step that checks it, so recovery run twice bills once.
      if (!this.pendingMatches(key, input)) return;
      await this.bill(row, closedAt, Math.min(this.now(), closedAt + SESSION_LIMITS.maxIdleMs), input.runId ?? null, input.closedBy ?? "close");
      return;
    }
    if (input.billedMs === undefined) {
      this.store.deletePendingBill(key);
      await this.bill(row, closedAt, closedAt, input.runId ?? null, input.closedBy ?? "close");
      return;
    }
    let times: { startTime?: number; endTime?: number } | null = null;
    let error: string | undefined;
    try {
      const driver = await this.host.driver(row.provider, row.engine, row.providerState);
      times = await driver.recordedTimes(row.remoteId);
    } catch (err) {
      error = err instanceof Error ? err.message : String(err);
    }
    if (!this.pendingMatches(key, input)) return;
    if (times?.startTime && times.endTime && times.endTime >= times.startTime) {
      this.store.deletePendingBill(key);
      const recordedMs = times.endTime - times.startTime;
      console.log(JSON.stringify({
        event: "browser_session_reconciled", sessionId: row.id, engine: row.engine,
        billedMs: input.billedMs, recordedMs, deltaMs: recordedMs - input.billedMs,
      }));
      return;
    }
    if (attempts < SESSION_LIMITS.pendingBillAttempts) {
      this.store.putPendingBill(key, input, this.now() + SESSION_LIMITS.pendingBillRetryMs * (attempts + 1), attempts + 1);
      return;
    }
    this.store.deletePendingBill(key);
    console.warn(JSON.stringify({
      event: "browser_session_unreconciled", sessionId: row.id, engine: row.engine, billedMs: input.billedMs,
      reason: error ? `Browser Run's session record could not be read: ${error}` : "Browser Run did not report the session's end time",
    }));
  }

  /** MONEY: a queued alarm may outlive the session that held this reusable name. Recheck after I/O too. */
  private pendingMatches(key: string, input: PendingBillInput): boolean {
    const current = this.store.getPendingBill(key)?.input as PendingBillInput | undefined;
    return !!current && sameInstance(current.row, input.row) &&
      current.releaseOwed === input.releaseOwed && current.billedMs === input.billedMs;
  }

  /** A Chromium close's release and bill are still owed (see `PendingBillInput.releaseOwed`). */
  private releaseStillOwed(key: string): boolean {
    return (this.store.getPendingBill(key)?.input as PendingBillInput | undefined)?.releaseOwed === true;
  }

  /**
   * Synchronously records in SQLite that `runId` has settled: marks its open ephemeral sessions for immediate close
   * and deletes its per-run credentials. Returns whether any open ephemeral session needs closing.
   */
  markRunSettled(runId: string): boolean {
    for (const opening of this.opening.values()) {
      if (opening.runId === runId) opening.settled = true;
    }
    const marked = this.store.markRunSettled(runId, this.now());
    this.store.deleteRunCredentials(runId);
    return marked > 0;
  }

  /** Closes the ephemeral sessions of a run that ended, and takes its credentials out of the others. */
  async onRunSettled(runId: string): Promise<void> {
    if (this.markRunSettled(runId)) {
      await this.bestEffort("browser_reap_schedule_failed", () => this.host.scheduleReap(this.now()));
    }
    for (const row of this.store.listOpen()) {
      if (row.ephemeral && row.runId === runId) {
        await this.bestEffort("browser_session_close_failed", () => this.close(row, "run_ended"), { sessionId: row.id, runId });
        continue;
      }
      const live = this.live.get(row.id);
      if (live && live.credRunId === runId) {
        await this.bestEffort("browser_session_credentials_failed", () => this.locked(row.id, async () => {
          const current = this.store.get(row.id);
          if (current?.status === "open" && sameInstance(current, row)) await this.applyCredentials(row.id, live, null);
        }), { sessionId: row.id, runId });
      }
      // Between turns the object holds no socket: the next call reconnects (Chromium) or rebuilds (Kitesurf, cdp).
      if (this.live.has(row.id) && !this.locks.has(row.id)) {
        const current = this.store.get(row.id);
        if (current?.status === "open" && sameInstance(current, row)) this.dropLive(row.id);
      }
    }
  }

  private async reconcileCreate(id: string, state: ProviderState, driver?: SessionDriver): Promise<void> {
    if (this.reconciling.has(id)) return;
    this.reconciling.add(id);
    try {
      driver ??= await this.host.driver("browser-use", "chromium", state);
      if (await driver.reconcileCreate?.(id)) {
        this.store.deletePendingCreate(id);
        return;
      }
    } catch {
      // The create may still be in flight or its label may not be visible yet.
    } finally {
      this.reconciling.delete(id);
    }
    if (this.now() >= state.expiresAt) this.store.deletePendingCreate(id);
    else this.store.putPendingCreate(id, state, Math.min(state.expiresAt, this.now() + SESSION_LIMITS.pendingBillRetryMs));
  }

  private async reapCreates(now: number): Promise<void> {
    // Exclude live opens before the first await. They may finish while another lookup runs.
    const active = new Set([...this.opening.values()].map(o => o.creationId));
    const abandoned = this.store.duePendingCreates(now).filter(({ id, state }) => {
      if (!active.has(id)) return true;
      this.store.putPendingCreate(id, state, this.now() + SESSION_LIMITS.pendingBillRetryMs);
      return false;
    });
    for (const { id, state } of abandoned) await this.reconcileCreate(id, state);
  }

  async closeAll(reason: string): Promise<void> {
    for (const row of this.store.listOpen()) {
      await this.bestEffort("browser_session_close_failed", () => this.close(row, reason), { sessionId: row.id, reason });
    }
    await this.reapCreates(Number.MAX_SAFE_INTEGER);
    for (const bill of this.store.duePendingBills(Number.MAX_SAFE_INTEGER)) {
      await this.bestEffort("browser_session_settle_failed", () => this.settlePending(bill.sessionId, bill.input as PendingBillInput, SESSION_LIMITS.pendingBillAttempts), { sessionId: bill.sessionId });
    }
    if (reason === "agent_deleted" && ([...this.opening.values()].some(o => o.creationId) ||
      this.store.duePendingCreates(Number.MAX_SAFE_INTEGER).length || this.store.listOpen().some((r) => r.providerState) ||
      this.store.duePendingBills(Number.MAX_SAFE_INTEGER).some((b) => (b.input as PendingBillInput).row.providerState))) {
      throw new ApiError(503, "browser_session_unavailable", "browser_session_unavailable: Browser Use stop still pending. Retry deletion.");
    }
  }

  /** The alarm's job: close idle and expired sessions, reconcile closed ones, forget old closed rows. Answers the next due time. */
  async reap(): Promise<number | null> {
    const now = this.now();
    for (const snapshot of this.store.listOpen()) {
      const row = this.store.get(snapshot.id);
      if (row?.status !== "open") continue;
      const lastUsed = Math.max(row.lastUsedAt, this.live.get(row.id)?.lastUsedAt ?? 0);
      const reason = expiresAt(row) <= now ? "max_lifetime"
        : row.ephemeral && row.runSettledAt != null ? "run_ended"
        : lastUsed + row.idleMs <= now ? "idle_timeout" : null;
      if (reason) await this.bestEffort("browser_session_close_failed", () => this.close(snapshot, reason), { sessionId: row.id, reason });
    }
    await this.reapCreates(now);
    for (const bill of this.store.duePendingBills(now)) {
      await this.bestEffort("browser_session_settle_failed", () => this.settlePending(bill.sessionId, bill.input as PendingBillInput, bill.attempts), { sessionId: bill.sessionId });
    }
    this.store.deleteExpiredClosed(now);
    return this.store.nextDueAt(SESSION_LIMITS.maxLifetimeMs);
  }

  private async armReap(): Promise<void> {
    const at = this.store.nextDueAt(SESSION_LIMITS.maxLifetimeMs);
    if (at !== null) await this.bestEffort("browser_reap_schedule_failed", () => this.host.scheduleReap(Math.max(at, this.now() + 1_000)));
  }

  // ---------------------------------------------------------------- run credentials and profiles

  async putRunCredentials(runId: string, creds: OriginCredential[]): Promise<void> {
    if (creds.length === 0) return;
    const sealed = await sealSecret(JSON.stringify(creds), vaultKeys(this.host.env));
    this.store.putRunCredentials(runId, sealed, creds.map((c) => c.origin), this.now());
  }

  private async runCredentials(runId: string | null): Promise<OriginCredential[]> {
    if (!runId) return [];
    const rec = this.store.getRunCredentials(runId);
    if (!rec) return [];
    return JSON.parse(await openSecret(rec.sealed, vaultKeys(this.host.env))) as OriginCredential[];
  }

  private async recordCredentials(): Promise<OriginCredential[]> {
    const names = this.settings().credentials ?? [];
    const out: OriginCredential[] = [];
    for (const name of names) {
      const cred = await this.host.credentialRecord(name);
      if (!cred) {
        throw new ApiError(
          400,
          "browser_credential_not_found",
          `browser_credential_not_found: this agent's browser.credentials names '${name}', but the account has no provider record 'browser-credential-${name}' (PUT /v2/providers/browser-credential-${name} with baseUrl = the exact origin)`,
        );
      }
      out.push(cred);
    }
    return out;
  }

  deleteProfile(name: string): boolean {
    return this.store.deleteProfile(this.profileName(name));
  }

  private async loadProfile(live: Live, name: string): Promise<{ cookies: number; origins: number } | null> {
    const rec = this.store.getProfile(name);
    if (!rec) return null;
    const state = JSON.parse(await openSecret(rec.sealed, vaultKeys(this.host.env))) as { cookies: Array<Record<string, unknown>>; storage: Record<string, Record<string, string>> };
    await this.restoreState(live, { cookies: state.cookies, storage: state.storage, url: null });
    return { cookies: state.cookies.length, origins: Object.keys(state.storage).length };
  }

  private async saveProfile(id: string, live: Live, name: string): Promise<void> {
    const state = await this.captureState(id, live);
    await this.writeProfile(name, state.cookies, state.storage);
  }

  private async writeProfile(name: string, cookies: Array<Record<string, unknown>>, storage: Record<string, Record<string, string>>): Promise<void> {
    const json = JSON.stringify({ cookies, storage, savedAt: this.now() });
    if (json.length > SESSION_LIMITS.maxProfileBytes) {
      throw new ApiError(413, "browser_profile_too_large", `browser_profile_too_large: profile '${name}' would be ${json.length} bytes (limit ${SESSION_LIMITS.maxProfileBytes})`);
    }
    const sealed = await sealSecret(json, vaultKeys(this.host.env));
    this.store.putProfile(name, sealed, Object.keys(storage), cookies.length, this.now());
  }

  /** Cookies (without the credentials' own) and the localStorage of every origin the session visited. */
  private async captureState(id: string, live: Live, currentUrl?: string | null): Promise<SavedState> {
    const sid = this.sid(live);
    const [, res, t] = await Promise.all([
      this.captureStorage(live).catch(() => {}),
      this.cmd(live, "Network.getAllCookies", {}, { sid, action: "profile" }),
      // best effort: the current tab is what matters
      this.cmd(live, "Target.getTargets", {}, { action: "save state" }).catch(() => null),
    ]);
    const credCookies = new Set(live.creds.flatMap((c) => Object.keys(c.cookies).map((n) => `${n}@${new URL(c.origin).hostname}`)));
    const cookies = ((res.cookies as Array<Record<string, unknown>> | undefined) ?? [])
      .filter((c) => !credCookies.has(`${String(c.name)}@${String(c.domain).replace(/^\./, "")}`))
      .map((c) => {
        const out: Record<string, unknown> = { name: c.name, value: c.value, domain: c.domain, path: c.path, secure: c.secure, httpOnly: c.httpOnly };
        if (typeof c.sameSite === "string") out.sameSite = c.sameSite;
        if (typeof c.expires === "number" && c.expires > 0) out.expires = c.expires;
        return out;
      });
    const tabs = t
      ? ((t.targetInfos as Array<{ targetId: string; type: string; url: string }> | undefined) ?? [])
          .filter((x) => x.type === "page" && x.targetId !== live.current && /^(https?|data):/.test(x.url))
          .map((x) => x.url)
          .slice(0, 10)
      : [];
    return { cookies, storage: live.storage, url: currentUrl ?? this.store.get(id)?.url ?? null, tabs };
  }

  private async captureStorage(live: Live): Promise<void> {
    const r = (await this.page(live, "storage", { maxChars: SESSION_LIMITS.maxStorageCharsPerOrigin }, 5_000)) as { origin?: string; items?: Record<string, string>; error?: string };
    if (r && typeof r.origin === "string" && /^https?:\/\//.test(r.origin) && r.items) live.storage[r.origin] = r.items;
  }

  private async restoreState(live: Live, state: SavedState): Promise<void> {
    const sid = this.sid(live);
    if (state.cookies.length) await this.cmd(live, "Network.setCookies", { cookies: state.cookies }, { sid, action: "profile" });
    for (const [origin, items] of Object.entries(state.storage)) {
      live.storage[origin] = { ...items };
      live.pendingSeed[origin] = items;
    }
    await this.syncSeedScripts(live);
  }

  /** One init script per tab seeds the pending origins' localStorage (set-if-absent); removed once each is seeded. */
  private async syncSeedScripts(live: Live): Promise<void> {
    for (const [targetId, sid] of live.tabs) {
      const old = live.seedScripts.get(targetId);
      if (old) await live.conn.send("Page.removeScriptToEvaluateOnNewDocument", { identifier: old }, { sessionId: sid }).catch(() => {});
      live.seedScripts.delete(targetId);
      if (Object.keys(live.pendingSeed).length === 0) continue;
      const r = await this.cmd(live, "Page.addScriptToEvaluateOnNewDocument", { source: seedStorageScript(live.pendingSeed) }, { sid, action: "profile" });
      if (typeof r.identifier === "string") live.seedScripts.set(targetId, r.identifier);
    }
  }

  // ---------------------------------------------------------------- connection

  private sid(live: Live): string {
    const sid = live.tabs.get(live.current);
    if (!sid) throw new ApiError(500, "browser_session_lost", "browser_session_lost: the current tab is not attached");
    return sid;
  }

  /** The live connection of a session, connecting (and resuming or rebuilding) when there is none. */
  private async ensureLive(id: string, ctx: ActionContext, knownDriver?: SessionDriver, prefetchedRecords?: OriginCredential[]): Promise<Live> {
    const existing = this.live.get(id);
    if (existing && !existing.conn.closed) {
      if (existing.credRunId !== ctx.runId) await this.applyCredentials(id, existing, ctx.runId, prefetchedRecords);
      return existing;
    }
    if (existing) this.dropLive(id);
    const row = this.store.get(id);
    if (!row || row.status !== "open") throw new ApiError(410, "browser_session_closed", `browser_session_closed: session '${id}' is closed`);
    const driver = knownDriver ?? (await this.host.driver(row.provider, row.engine, row.providerState));
    this.endOrphanSpan(id, this.now());
    const socket = await driver.connect(row.remoteId).catch(async (err) => {
      if (row.providerState && err instanceof ApiError && err.code === "browser_session_lost" && !knownDriver) {
        await this.close(row, "provider_stopped", { saveProfile: false });
      }
      throw err;
    });
    const conn = new CdpConnection(socket);
    const current = this.store.get(id);
    if (current?.status !== "open" || !sameInstance(current, row)) {
      conn.close();
      throw new ApiError(410, "browser_session_closed", `browser_session_closed: session '${id}' is closed`);
    }
    // A connection span, from connect to teardown: what a Kitesurf session is billed on.
    this.store.startConnectedSpan(id, this.now());
    conn.onClose(() => {
      const current = this.store.get(id);
      if (current && sameInstance(current, row)) this.store.endConnectedSpan(id, this.now());
    });
    const live: Live = {
      conn,
      driver,
      tabs: new Map(),
      current: "",
      mode: row.targetId === null ? "new" : "resumed",
      console: [],
      consoleRead: 0,
      network: [],
      netById: new Map(),
      inflight: new Set(),
      lastNetAt: 0,
      navigatedAt: 0,
      dialog: null,
      dialogWaiters: new Set(),
      creds: [],
      credRunId: null,
      headerNames: new Set(),
      redactor: new Redactor(driver.secrets ?? []),
      guard: driver.provider !== "cdp",
      fetchOn: false,
      storage: {},
      pendingSeed: {},
      seedScripts: new Map(),
      blocked: [],
      timer: null,
      lastUsedAt: this.now(),
      connectedAt: this.now(),
      refFloor: row.refFloor,
    };
    conn.on((ev) => this.onEvent(live, ev));
    this.live.set(id, live);
    try {
      const targets = await this.cmd(live, "Target.getTargets", {}, { action: "connect" });
      const pages = ((targets.targetInfos as Array<{ targetId: string; type: string }> | undefined) ?? []).filter((t) => t.type === "page");
      let targetId: string;
      if (row.targetId && pages.some((p) => p.targetId === row.targetId)) {
        targetId = row.targetId;
      } else if (pages.length > 0) {
        // A fresh session's first page, or (the session's tab gone) the new browser's own page for the rebuild.
        targetId = pages[0]!.targetId;
        if (row.targetId !== null) live.mode = "rebuilt";
      } else {
        const created = await this.cmd(live, "Target.createTarget", { url: "about:blank" }, { action: "connect" });
        targetId = String(created.targetId ?? "");
        if (row.targetId !== null) live.mode = "rebuilt";
      }
      await this.attach(live, targetId, row.emulation);
      live.current = targetId;
      this.store.update(id, { targetId });
      if (row.cleanup.length) await this.cleanupCookies(id, live, row.cleanup, ctx.runId);
      await this.applyCredentials(id, live, ctx.runId, prefetchedRecords);
      if (live.mode === "rebuilt") {
        if (row.sealedState) {
          const state = JSON.parse(await openSecret(row.sealedState, vaultKeys(this.host.env))) as SavedState;
          await this.restoreState(live, state);
          if (state.url && /^(https?|data):/.test(state.url)) await this.navigateTo(id, live, state.url, SESSION_LIMITS.defaultActionTimeoutMs);
          const current = live.current;
          for (const url of state.tabs ?? []) {
            try {
              const created = await this.cmd(live, "Target.createTarget", { url: "about:blank" }, { action: "rebuild tabs" });
              const targetId = String(created.targetId ?? "");
              await this.attach(live, targetId, row.emulation);
              live.current = targetId;
              await this.navigateTo(id, live, url, SESSION_LIMITS.defaultActionTimeoutMs);
            } catch {
              // a tab that cannot be reopened stays closed; the current tab is what the call acts on
            }
          }
          live.current = current;
        } else if (row.url && /^(https?|data):/.test(row.url)) {
          await this.navigateTo(id, live, row.url, SESSION_LIMITS.defaultActionTimeoutMs);
        }
        this.store.update(id, { snapshot: null });
      }
      this.startTimer(id, live);
      return live;
    } catch (err) {
      if (this.live.get(id) === live) this.dropLive(id);
      throw err;
    }
  }

  /** Attaches to a tab and sets it up: domains, emulation (viewport and the rest, every time), request interception. */
  private async attach(live: Live, targetId: string, emulation: BrowserEmulation): Promise<string> {
    const attached = await this.cmd(live, "Target.attachToTarget", { targetId, flatten: true }, { action: "connect" });
    const sid = String(attached.sessionId ?? "");
    live.tabs.set(targetId, sid);
    const opt = { sid, action: "connect" };
    await awaitInOrder([
      this.cmd(live, "Page.enable", {}, opt),
      this.cmd(live, "Runtime.enable", {}, opt),
      this.cmd(live, "Network.enable", {}, opt),
      live.conn.send("Log.enable", {}, { sessionId: sid }).catch(() => {}),
      this.applyEmulation(live, sid, emulation),
      this.setInterception(live, sid),
      ...(Object.keys(live.pendingSeed).length
        ? [
            this.cmd(live, "Page.addScriptToEvaluateOnNewDocument", { source: seedStorageScript(live.pendingSeed) }, { sid, action: "profile" }).then((r) => {
              if (typeof r.identifier === "string") live.seedScripts.set(targetId, r.identifier);
            }),
          ]
        : []),
    ]);
    return sid;
  }

  private async applyEmulation(live: Live, sid: string, e: BrowserEmulation): Promise<void> {
    if (live.driver.provider === "browser-use") return;
    await awaitInOrder([
      this.cmd(live, "Emulation.setDeviceMetricsOverride", { width: e.viewport.width, height: e.viewport.height, deviceScaleFactor: e.deviceScaleFactor, mobile: e.mobile }, { sid, action: "viewport" }),
      ...(e.userAgent ? [this.cmd(live, "Emulation.setUserAgentOverride", { userAgent: e.userAgent }, { sid, action: "userAgent" })] : []),
      ...(e.colorScheme ? [this.cmd(live, "Emulation.setEmulatedMedia", { features: [{ name: "prefers-color-scheme", value: e.colorScheme }] }, { sid, action: "colorScheme" })] : []),
    ]);
  }

  /**
   * Request interception (CDP `Fetch`): on camelRun's own browser, documents, XHR and fetch to private, loopback,
   * link-local or metadata hosts are refused (the same guard as web_fetch's URLs); with header credentials, every
   * request is seen so headers go to their exact origin only and come off any other request.
   */
  private async setInterception(live: Live, sid: string): Promise<void> {
    const patterns: Array<Record<string, unknown>> = [];
    if (live.headerNames.size > 0) patterns.push({ urlPattern: "*", requestStage: "Request" });
    else if (live.guard) {
      for (const resourceType of ["Document", "XHR", "Fetch", "EventSource"]) patterns.push({ urlPattern: "*", resourceType, requestStage: "Request" });
    }
    if (patterns.length === 0) {
      if (live.fetchOn) await live.conn.send("Fetch.disable", {}, { sessionId: sid }).catch(() => {});
      return;
    }
    await this.cmd(live, "Fetch.enable", { patterns }, { sid, action: live.headerNames.size ? "credentials" : "url guard" });
    live.fetchOn = true;
  }

  /** Puts the agent's credential records and the run's tokens into the browser (and takes an ended run's out). */
  private async applyCredentials(id: string, live: Live, runId: string | null, prefetchedRecords?: OriginCredential[]): Promise<void> {
    const runP = this.runCredentials(runId);
    runP.catch(() => {});
    const records = prefetchedRecords ?? (await this.recordCredentials());
    const run = await runP;
    const previousRun = live.creds.filter((c) => c.source === "run");
    if (previousRun.length && live.credRunId !== runId) {
      const stale = previousRun.flatMap((c) => Object.keys(c.cookies).map((name) => ({ name, url: c.origin })));
      if (stale.length) await this.cleanupCookies(id, live, stale.map((s) => ({ ...s })), runId);
    }
    live.creds = [...records, ...run];
    live.credRunId = runId;
    live.headerNames = credentialHeaderNames(live.creds);
    live.redactor = new Redactor([...credentialSecrets(live.creds), ...(live.driver.secrets ?? [])]);
    const sid = this.sid(live);
    const cookies = live.creds.flatMap(credentialCookieParams);
    if (cookies.length) await this.cmd(live, "Network.setCookies", { cookies }, { sid, action: "credentials" });
    if (run.length) {
      const row = this.store.get(id);
      const pending = run.flatMap((c) => Object.keys(c.cookies).map((name) => ({ name, url: c.origin, runId })));
      if (row && pending.length) this.store.update(id, { cleanup: [...row.cleanup, ...pending] as SessionRow["cleanup"] });
    }
    await awaitInOrder([...live.tabs.values()].map((tabSid) => this.setInterception(live, tabSid)));
  }

  private async cleanupCookies(id: string, live: Live, entries: SessionRow["cleanup"], currentRun: string | null): Promise<void> {
    const sid = this.sid(live);
    const keep: SessionRow["cleanup"] = [];
    for (const e of entries) {
      if ((e as { runId?: string | null }).runId === currentRun && currentRun !== null) {
        keep.push(e);
        continue;
      }
      await this.cmd(live, "Network.deleteCookies", { name: e.name, url: e.url }, { sid, action: "credentials" });
    }
    this.store.update(id, { cleanup: keep });
  }

  /** Closes the connection after `connectionIdleMs` without a browser call (re-armed by every call). */
  private startTimer(id: string, live: Live): void {
    if (live.timer) clearTimeout(live.timer);
    live.timer = setTimeout(() => {
      live.timer = null;
      if (this.live.get(id) !== live || live.conn.closed) return;
      if (this.locks.has(id)) {
        this.startTimer(id, live);
        return;
      }
      this.dropLive(id);
    }, this.host.connectionIdleMs ?? SESSION_LIMITS.connectionIdleMs);
    // Node (tests) would wait on the timer; Workers ignore this.
    (live.timer as unknown as { unref?: () => void }).unref?.();
  }


  private onEvent(live: Live, ev: CdpEvent): void {
    const p = ev.params;
    switch (ev.method) {
      case "Runtime.consoleAPICalled": {
        const args = (p.args as Array<{ type?: string; value?: unknown; description?: string }> | undefined) ?? [];
        const text = args.map((a) => (a.value !== undefined ? (typeof a.value === "string" ? a.value : JSON.stringify(a.value)) : (a.description ?? a.type ?? ""))).join(" ");
        this.pushConsole(live, { at: this.now(), level: String(p.type ?? "log"), text });
        return;
      }
      case "Runtime.exceptionThrown": {
        const d = (p.exceptionDetails ?? {}) as { text?: string; exception?: { description?: string }; url?: string };
        this.pushConsole(live, { at: this.now(), level: "error", text: `Uncaught ${d.exception?.description ?? d.text ?? "exception"}`, ...(d.url ? { url: d.url } : {}) });
        return;
      }
      case "Log.entryAdded": {
        const e = (p.entry ?? {}) as { level?: string; text?: string; url?: string };
        this.pushConsole(live, { at: this.now(), level: e.level ?? "info", text: e.text ?? "", ...(e.url ? { url: e.url } : {}) });
        return;
      }
      case "Network.requestWillBeSent": {
        const req = (p.request ?? {}) as { url?: string; method?: string; headers?: Record<string, unknown> };
        const rid = String(p.requestId ?? "");
        const entry: NetEntry = { id: rid, at: this.now(), method: req.method ?? "GET", url: req.url ?? "", type: String(p.type ?? "Other"), requestHeaders: req.headers as Record<string, string> };
        live.netById.set(rid, entry);
        live.network.push(entry);
        if (live.network.length > SESSION_LIMITS.networkEntries) {
          const gone = live.network.shift()!;
          live.netById.delete(gone.id);
        }
        live.inflight.add(rid);
        live.lastNetAt = this.now();
        if (p.type === "Document" && p.frameId === p.loaderId) live.navigatedAt = this.now();
        return;
      }
      case "Network.responseReceived": {
        const res = (p.response ?? {}) as { status?: number; mimeType?: string; headers?: Record<string, unknown> };
        const e = live.netById.get(String(p.requestId ?? ""));
        if (e) {
          e.status = res.status;
          e.mimeType = res.mimeType;
          e.responseHeaders = res.headers as Record<string, string>;
        }
        live.lastNetAt = this.now();
        return;
      }
      case "Network.loadingFinished":
      case "Network.loadingFailed": {
        const rid = String(p.requestId ?? "");
        const e = live.netById.get(rid);
        if (e && ev.method === "Network.loadingFailed") e.failed = String(p.errorText ?? p.blockedReason ?? "failed");
        if (e && typeof p.encodedDataLength === "number") e.bytes = p.encodedDataLength;
        live.inflight.delete(rid);
        live.lastNetAt = this.now();
        return;
      }
      case "Page.frameNavigated": {
        const frame = (p.frame ?? {}) as { parentId?: string };
        if (!frame.parentId) live.navigatedAt = this.now();
        return;
      }
      case "Page.javascriptDialogOpening": {
        const d: Dialog = { sid: ev.sessionId ?? "", type: String(p.type ?? "alert"), message: String(p.message ?? ""), ...(typeof p.defaultPrompt === "string" ? { defaultPrompt: p.defaultPrompt } : {}) };
        live.dialog = d;
        for (const w of [...live.dialogWaiters]) w(d);
        return;
      }
      case "Page.javascriptDialogClosed":
        live.dialog = null;
        return;
      case "Fetch.requestPaused":
        void this.onRequestPaused(live, ev);
        return;
      case "Target.detachedFromTarget": {
        const sid = String(p.sessionId ?? "");
        for (const [t, s] of live.tabs) if (s === sid) live.tabs.delete(t);
        return;
      }
    }
  }

  private pushConsole(live: Live, e: ConsoleEntry): void {
    live.console.push({ ...e, text: e.text.slice(0, 2_000) });
    if (live.console.length > SESSION_LIMITS.consoleEntries) {
      live.console.shift();
      live.consoleRead = Math.max(0, live.consoleRead - 1);
    }
  }

  private async onRequestPaused(live: Live, ev: CdpEvent): Promise<void> {
    const p = ev.params;
    const requestId = String(p.requestId ?? "");
    const req = (p.request ?? {}) as { url?: string; headers?: Record<string, string> };
    const url = req.url ?? "";
    const sessionId = ev.sessionId;
    try {
      if (live.guard && /^(https?|wss?):/i.test(url)) {
        try {
          const http = url.replace(/^ws(s?):/i, "http$1:");
          this.assertPlatformUrl(http);
        } catch {
          live.blocked.push(url);
          const e = live.netById.get(String(p.networkId ?? ""));
          if (e) e.blocked = "private_or_metadata_host";
          await live.conn.send("Fetch.failRequest", { requestId, errorReason: "BlockedByClient" }, { sessionId });
          return;
        }
      }
      if (live.headerNames.size > 0) {
        let origin = "";
        try {
          origin = new URL(url).origin;
        } catch {
          origin = "";
        }
        const cred = live.creds.filter((c) => c.origin === origin && Object.keys(c.headers).length);
        const headers: Array<[string, string]> = Object.entries(req.headers ?? {})
          .map(([k, v]): [string, string] => [k, String(v)])
          .filter(([k]) => !live.headerNames.has(k.toLowerCase()));
        for (const c of cred) for (const [k, v] of Object.entries(c.headers)) headers.push([k, String(v)]);
        await live.conn.send("Fetch.continueRequest", { requestId, headers: headers.map(([name, value]) => ({ name, value: String(value) })) }, { sessionId });
        return;
      }
      await live.conn.send("Fetch.continueRequest", { requestId }, { sessionId });
    } catch {
      // The request went away (navigation, tab closed).
    }
  }

  private assertPlatformUrl(url: string): void {
    if (this.host.allowLoopback) {
      try {
        const u = new URL(url);
        if (u.hostname === "127.0.0.1") return;
      } catch {
        // checked below
      }
    }
    assertSafeBrowserUrl(url);
  }

  /** What a navigation may go to: http(s) (public hosts on camelRun's browser), `about:blank`, or a `data:` page. */
  private checkUrl(url: unknown, driver: Pick<SessionDriver, "provider">): string {
    if (typeof url !== "string" || !url.trim()) throw new ApiError(400, "invalid_request", "`url` must be a non-empty string");
    const u = url.trim();
    if (u === "about:blank") return u;
    if (/^data:/i.test(u)) {
      if (u.length > SESSION_LIMITS.maxDataUrlChars) throw new ApiError(400, "browser_url_blocked", `a data: URL may be at most ${SESSION_LIMITS.maxDataUrlChars} characters`);
      if (!/^data:(text\/html|text\/plain|image\/[a-z+.-]+|application\/json)[;,]/i.test(u)) throw new ApiError(400, "browser_url_blocked", "only data:text/html, text/plain, application/json and image data: URLs can be opened");
      return u;
    }
    if (driver.provider !== "cdp") {
      this.assertPlatformUrl(u);
    } else if (!/^https?:\/\//i.test(u)) {
      throw new ApiError(400, "browser_url_blocked", "Only http://, https://, data: and about:blank URLs can be opened");
    }
    return u;
  }

  // ---------------------------------------------------------------- page primitives

  /**
   * Sends one CDP command; a method the engine lacks becomes `browser_engine_unsupported` naming the action, and a
   * lost connection `browser_session_lost`.
   */
  private async cmd(live: Live, method: string, params: Record<string, unknown>, o: { sid?: string; action: string; timeoutMs?: number }): Promise<Record<string, unknown>> {
    try {
      return await live.conn.send(method, params, { ...(o.sid ? { sessionId: o.sid } : {}), timeoutMs: o.timeoutMs ?? 30_000 });
    } catch (err) {
      throw this.translate(live, err, o.action);
    }
  }

  /**
   * An input event (`Input.*`): Chromium answers it only after the page's handler returns, and a handler that opens
   * alert/confirm/prompt does not return until the dialog is answered; a dialog opening while it waits means the
   * event was delivered.
   */
  private async input(live: Live, method: string, params: Record<string, unknown>, o: { sid?: string; action: string }): Promise<void> {
    if (live.dialog) throw new DialogOpenError(live.dialog);
    let waiter: ((d: Dialog) => void) | undefined;
    const opened = new Promise<"dialog">((resolve) => {
      waiter = () => resolve("dialog");
      live.dialogWaiters.add(waiter);
    });
    try {
      const sent = this.cmd(live, method, params, o);
      sent.catch(() => {});
      await Promise.race([sent, opened]);
    } finally {
      if (waiter) live.dialogWaiters.delete(waiter);
    }
  }

  private translate(live: Live, err: unknown, action: string): Error {
    if (err instanceof ApiError) return err;
    if (err instanceof CdpCommandError && err.unsupported) {
      const engine = live.driver.engine;
      return new ApiError(
        400,
        "browser_engine_unsupported",
        engine === "kitesurf"
          ? `browser_engine_unsupported: ${action} needs CDP ${err.method}, which Kitesurf does not support; open a session with engine: "chromium" for this`
          : `browser_engine_unsupported: ${action} needs CDP ${err.method}, which this ${engine === "cdp" ? "CDP browser" : engine} does not support`,
      );
    }
    if (err instanceof CdpClosedError) return new ApiError(502, "browser_session_lost", `browser_session_lost: ${live.redactor.text(err.message)} during ${action}; the next call reconnects`);
    if (err instanceof CdpTimeoutError) return new ApiError(504, "browser_timeout", `browser_timeout: ${action}: ${err.message}`);
    if (err instanceof CdpCommandError) return new ApiError(502, "browser_cdp_failed", `browser_cdp_failed: ${action}: ${live.redactor.text(err.message)}`);
    return err instanceof Error ? err : new Error(String(err));
  }

  /** Runs a helper op in the current tab; a dialog that opens meanwhile ends the wait with DialogOpenError. */
  private async page(live: Live, op: PageOp, args: Record<string, unknown>, timeoutMs: number, opts: { byValue?: boolean } = {}): Promise<unknown> {
    if (live.dialog) throw new DialogOpenError(live.dialog);
    const sid = this.sid(live);
    for (let attempt = 0; ; attempt++) {
      let waiter: ((d: Dialog) => void) | undefined;
      const dialog = new Promise<never>((_, reject) => {
        waiter = (d) => reject(new DialogOpenError(d));
        live.dialogWaiters.add(waiter);
      });
      try {
        const r = await Promise.race([
          live.conn.send("Runtime.evaluate", { expression: pageCall(op, args, live.refFloor), returnByValue: opts.byValue !== false, awaitPromise: true }, { sessionId: sid, timeoutMs }),
          dialog,
        ]);
        if (r.exceptionDetails) {
          const d = r.exceptionDetails as { text?: string; exception?: { description?: string } };
          const text = d.exception?.description ?? d.text ?? "exception";
          if (attempt < 2 && /context was destroyed|Cannot find context|navigat/i.test(text)) {
            await sleep(300);
            continue;
          }
          throw new ApiError(502, "browser_page_script_failed", `browser_page_script_failed: ${op} failed in the page: ${text.slice(0, 300)}`);
        }
        if (opts.byValue === false) return r.result;
        return (r.result as { value?: unknown } | undefined)?.value;
      } catch (err) {
        if (err instanceof DialogOpenError) throw err;
        if (err instanceof CdpCommandError && attempt < 2 && /context was destroyed|Cannot find context|Execution context/i.test(err.message)) {
          await sleep(300);
          continue;
        }
        throw this.translate(live, err, op);
      } finally {
        if (waiter) live.dialogWaiters.delete(waiter);
        dialog.catch(() => {});
      }
    }
  }

  private async pageRef<T>(live: Live, row: SessionRow, op: PageOp, args: Record<string, unknown>, timeoutMs: number): Promise<T> {
    const r = (await this.page(live, op, args, timeoutMs)) as T & { error?: string; ref?: string };
    if (r && typeof r === "object" && r.error === "stale_ref") throw new StaleRefError(String(r.ref ?? args.ref), live.mode === "rebuilt" && row.snapshot === null);
    return r;
  }

  private refArg(raw: unknown, what = "ref"): string {
    if (typeof raw !== "string" || !/^e\d{1,7}$/.test(raw.trim())) {
      throw new ApiError(400, "invalid_request", `\`${what}\` must be an element ref from browser_snapshot, like "e12"`);
    }
    return raw.trim();
  }

  private async navigateTo(id: string, live: Live, rawUrl: string, timeoutMs: number): Promise<void> {
    const url = this.checkUrl(rawUrl, live.driver);
    const sid = this.sid(live);
    const loaded = live.conn.waitFor((e) => e.sessionId === sid && e.method === "Page.loadEventFired", timeoutMs, `navigation to ${url.slice(0, 80)}`);
    loaded.catch(() => {});
    const blockedBefore = live.blocked.length;
    const nav = await this.cmd(live, "Page.navigate", { url }, { sid, action: "navigate", timeoutMs });
    if (typeof nav.errorText === "string" && nav.errorText) {
      const blocked = live.blocked.slice(blockedBefore);
      if (blocked.length) {
        throw new ApiError(400, "browser_url_blocked", `browser_url_blocked: the navigation to ${live.redactor.url(url).slice(0, 200)} went to ${live.redactor.url(blocked[0]!).slice(0, 200)}, a private, loopback, link-local or metadata address`);
      }
      throw new ApiError(502, "browser_navigation_failed", `browser_navigation_failed: ${url.slice(0, 200)}: ${nav.errorText}`);
    }
    live.navigatedAt = this.now();
    try {
      await loaded;
    } catch (err) {
      if (err instanceof CdpTimeoutError) throw new ApiError(504, "browser_timeout", `browser_timeout: the page did not finish loading within ${timeoutMs} ms (it may still be usable: browser_snapshot)`);
      throw this.translate(live, err, "navigate");
    }
    this.store.update(id, { snapshot: null });
  }

  /** Lets the page settle after an action: a navigation it started loads, and the network goes quiet (bounded). */
  private async settle(live: Live, since: number, budgetMs: number): Promise<void> {
    const until = this.now() + budgetMs;
    await sleep(120);
    while (this.now() < until) {
      if (live.dialog) return;
      const quiet = live.inflight.size === 0 && this.now() - live.lastNetAt >= 300;
      if (quiet) {
        if (live.navigatedAt < since) return;
        try {
          const st = (await this.page(live, "state", {}, 3_000)) as { ready?: string };
          if (st?.ready === "complete" || st?.ready === "interactive") return;
        } catch (err) {
          if (err instanceof DialogOpenError) return;
        }
      }
      await sleep(150);
    }
  }

  // ---------------------------------------------------------------- the action wrapper and its result

  /** Runs `fn` on a session's page (connecting first), then settles, snapshots and diffs; the result of every action. */
  async act(
    sessionArg: unknown,
    ctx: ActionContext,
    action: string,
    fn: (live: Live, row: SessionRow, id: string) => Promise<{ summary: string; body?: string; image?: ActionOutcome["image"]; snapshot?: "full" | "diff" | "none"; notes?: string[]; settle?: boolean }>,
  ): Promise<ActionOutcome> {
    const id = this.resolveSessionId(sessionArg);
    return this.locked(id, async () => {
      await this.assertNotExpired(id);
      const started = this.now();
      try {
        return await this.actLocked(id, ctx, action, fn, started);
      } finally {
        if (this.store.get(id)?.status === "open") this.store.addActiveMs(id, this.now() - started);
      }
    });
  }

  private async actLocked(
    id: string,
    ctx: ActionContext,
    action: string,
    fn: (live: Live, row: SessionRow, id: string) => Promise<{ summary: string; body?: string; image?: ActionOutcome["image"]; snapshot?: "full" | "diff" | "none"; notes?: string[]; settle?: boolean }>,
    started: number,
  ): Promise<ActionOutcome> {
    const live = await this.ensureLive(id, ctx);
    const row = this.store.get(id)!;
    live.blocked = [];
    let out: Awaited<ReturnType<typeof fn>>;
    try {
      out = await fn(live, row, id);
    } catch (err) {
      if (err instanceof DialogOpenError) {
        out = { summary: `${action} is waiting on ${/^[aeiou]/i.test(err.dialog.type) ? "an" : "a"} ${err.dialog.type} dialog: ${JSON.stringify(err.dialog.message.slice(0, 300))}. Answer it with browser_dialog (accept or dismiss).`, snapshot: "none" };
      } else {
        live.lastUsedAt = this.now();
        this.store.update(id, { lastUsedAt: live.lastUsedAt });
        throw err;
      }
    }
    if (out.settle !== false && !live.dialog) await this.settle(live, started, SESSION_LIMITS.settleMs);
    return this.finish(id, live, ctx, { ...out, notes: out.notes ?? [] }, started);
  }

  private async finish(
    id: string,
    live: Live,
    _ctx: ActionContext,
    out: { summary: string; body?: string; image?: ActionOutcome["image"]; snapshot?: "full" | "diff" | "none"; notes: string[] },
    started = this.now(),
  ): Promise<ActionOutcome> {
    const row = this.store.get(id)!;
    // A signed live link is the result of browser_live_view. Keep its signature but mask any CDP credentials.
    const redact = (text: string) => live.driver.secrets ? live.redactor.knownSecrets(text) : text;
    const notes = [...out.notes];
    if (live.mode === "rebuilt" && row.providerState) {
      notes.push("Browser Use resumed, but the previous tab is gone. Take a new snapshot before using refs.");
    } else if (live.mode === "rebuilt") {
      notes.push(
        `This session was rebuilt: ${live.driver.engine === "kitesurf" ? "a Kitesurf session lasts only while connected, and the connection closes between turns or after 30 s without a browser call, so" : "its browser connection had closed, so"} a new page was opened at the last URL with the saved cookies, localStorage, viewport and tabs. Anything only in the old page (unsaved form input, in-memory JavaScript state) is gone and every earlier ref is stale: use the refs in this result. A session that must keep in-page state needs engine: "chromium".`,
      );
    } else if (live.mode === "resumed" && live.connectedAt >= started) {
      notes.push(row.providerState ? "Reconnected to the same Browser Use browser (resumed)." : "Reconnected to the same browser (resumed): tabs, cookies and page state are as they were; viewport and emulation were set again.");
    }
    live.mode = "resumed";
    if (live.blocked.length) notes.push(`Blocked ${live.blocked.length} request(s) to private, loopback or metadata hosts: ${[...new Set(live.blocked)].slice(0, 3).map((u) => live.redactor.url(u).slice(0, 100)).join(", ")}`);
    let state: { url?: string; title?: string } = {};
    let snapshot: ActionOutcome["snapshot"] | undefined;
    if (!live.dialog) {
      try {
        state = ((await this.page(live, "state", {}, 5_000)) as { url?: string; title?: string }) ?? {};
      } catch (err) {
        if (!(err instanceof DialogOpenError)) notes.push(`Could not read the page state: ${err instanceof Error ? err.message.slice(0, 200) : String(err)}`);
      }
      if (live.guard && state.url && /^https?:/i.test(state.url)) {
        try {
          this.assertPlatformUrl(state.url);
        } catch {
          await this.cmd(live, "Page.navigate", { url: "about:blank" }, { sid: this.sid(live), action: "url guard" }).catch(() => {});
          this.store.update(id, { url: "about:blank", snapshot: null });
          throw new ApiError(400, "browser_url_blocked", `browser_url_blocked: the page went to a private, loopback, link-local or metadata address (${live.redactor.url(state.url).slice(0, 120)}); it was closed`);
        }
      }
      if (out.snapshot !== "none") {
        try {
          snapshot = await this.snapshotFor(id, live, row, out.snapshot === "full" ? "full" : "diff", 0, SESSION_LIMITS.defaultSnapshotChars, state.url ?? null);
        } catch (err) {
          if (err instanceof DialogOpenError) {
            // reported below
          } else {
            notes.push(`Could not snapshot the page: ${err instanceof Error ? err.message.slice(0, 200) : String(err)}`);
          }
        }
      }
    }
    if (live.dialog) notes.push(`${/^[aeiou]/i.test(live.dialog.type) ? "An" : "A"} ${live.dialog.type} dialog is open: ${JSON.stringify(live.dialog.message.slice(0, 300))}. The page waits until browser_dialog accepts or dismisses it.`);
    // Persist what the next connection needs.
    const now = this.now();
    live.lastUsedAt = now;
    const patch: Partial<SessionRow> = { lastUsedAt: now };
    if (state.url !== undefined) patch.url = redact(state.url);
    if (state.title !== undefined) patch.title = redact(state.title);
    if (!live.dialog && (row.profile || !live.driver.persistent)) {
      try {
        if (!live.driver.persistent) {
          const saved = await this.captureState(id, live, state.url ?? null);
          patch.sealedState = await sealSecret(JSON.stringify(saved), vaultKeys(this.host.env));
        } else {
          await this.captureStorage(live);
        }
      } catch {
        // best effort: the session still works; a rebuild would start without the latest state
      }
    }
    this.store.update(id, patch);
    await this.armReap();
    this.startTimer(id, live);
    const tabs = [...live.tabs.keys()];
    return {
      summary: redact(out.summary),
      session: {
        id,
        provider: row.provider,
        engine: row.engine,
        url: patch.url ?? row.url,
        title: patch.title ?? row.title,
        tab: tabs.length ? { index: Math.max(0, tabs.indexOf(live.current)) + 1, count: tabs.length } : null,
        ...(live.dialog ? { dialog: { type: live.dialog.type, message: redact(live.dialog.message.slice(0, 300)) } } : {}),
      },
      ...(out.body !== undefined ? { body: redact(out.body) } : {}),
      ...(snapshot ? { snapshot } : {}),
      ...(out.image ? { image: out.image } : {}),
      notes: notes.map(redact),
    };
  }

  private async snapshotFor(id: string, live: Live, row: SessionRow, mode: "full" | "diff", offset: number, maxChars: number, url: string | null, ref?: string): Promise<NonNullable<ActionOutcome["snapshot"]>> {
    const r = await this.pageRef<{ lines: string[]; url: string; truncatedNodes?: boolean; n?: number }>(live, row, "snapshot", ref ? { ref } : {}, 15_000);
    const lines = live.driver.secrets ? (r.lines ?? []).map((line) => live.redactor.text(line)) : r.lines ?? [];
    const patch: Partial<Omit<SessionRow, "id">> = {};
    if (typeof r.n === "number" && r.n > live.refFloor) {
      live.refFloor = r.n;
      patch.refFloor = r.n;
    }
    const prev = row.snapshot;
    if (!ref) patch.snapshot = lines.length > 6000 ? lines.slice(0, 6000) : lines;
    if (patch.refFloor !== undefined || patch.snapshot !== undefined) {
      this.store.update(id, patch);
    }
    const navigated = url !== null && row.url !== null && url !== row.url;
    if (mode === "diff" && prev && !navigated) {
      const { added, removed } = diffSnapshot(prev, lines);
      if (added.length === 0 && removed.length === 0) return { mode: "diff", text: "(no change in the page's snapshot)", totalLines: lines.length };
      if (added.length + removed.length <= Math.max(40, lines.length / 2)) {
        let text = "";
        let shown = 0;
        for (const l of [...removed.map((x) => `- ${x.trimStart()}`), ...added.map((x) => `+ ${x.trimStart()}`)]) {
          if (text.length + l.length > SESSION_LIMITS.diffChars) break;
          text += `${l}\n`;
          shown++;
        }
        const more = added.length + removed.length - shown;
        if (more > 0) text += `… ${more} more changed line(s); browser_snapshot shows the whole page\n`;
        return { mode: "diff", text: text.trimEnd(), totalLines: lines.length };
      }
    }
    let text = "";
    let i = offset;
    for (; i < lines.length; i++) {
      if (text.length + lines[i]!.length + 1 > maxChars && i > offset) break;
      text += `${lines[i]}\n`;
    }
    if (r.truncatedNodes) text += "… (the page has more elements than one snapshot walks)\n";
    return { mode: "full", text: text.trimEnd() || "(empty page)", totalLines: lines.length, ...(i < lines.length ? { nextOffset: i } : {}) };
  }

  // ---------------------------------------------------------------- actions

  snapshot(session: unknown, ctx: ActionContext, args: { offset?: number; maxChars?: number; ref?: string }): Promise<ActionOutcome> {
    return this.act(session, ctx, "snapshot", async (live, row, id) => {
      const maxChars = clampInt(args.maxChars, SESSION_LIMITS.defaultSnapshotChars, SESSION_LIMITS.minSnapshotChars, SESSION_LIMITS.maxSnapshotChars);
      const offset = clampInt(args.offset, 0, 0, 1_000_000);
      const ref = args.ref !== undefined ? this.refArg(args.ref) : undefined;
      const snap = await this.snapshotFor(id, live, row, "full", offset, maxChars, null, ref);
      const more = snap.nextOffset !== undefined ? ` Showing lines ${offset + 1}-${snap.nextOffset} of ${snap.totalLines}; call browser_snapshot with offset ${snap.nextOffset} for the rest.` : "";
      return { summary: `Snapshot of the page${ref ? ` under ${ref}` : ""} (${snap.totalLines} lines).${more}`, body: snap.text, snapshot: "none", settle: false };
    });
  }

  navigate(session: unknown, ctx: ActionContext, args: { url: string; timeoutMs?: number }): Promise<ActionOutcome> {
    return this.act(session, ctx, "navigate", async (live, _row, id) => {
      const timeout = clampInt(args.timeoutMs, SESSION_LIMITS.defaultActionTimeoutMs, 1_000, SESSION_LIMITS.maxActionTimeoutMs);
      await this.navigateTo(id, live, args.url, timeout);
      return { summary: `Navigated to ${live.redactor.url(args.url).slice(0, 300)}.`, snapshot: "full" };
    });
  }

  history(session: unknown, ctx: ActionContext, args: { direction: "back" | "forward" | "reload"; timeoutMs?: number }): Promise<ActionOutcome> {
    return this.act(session, ctx, args.direction, async (live, _row, id) => {
      const sid = this.sid(live);
      const timeout = clampInt(args.timeoutMs, SESSION_LIMITS.defaultActionTimeoutMs, 1_000, SESSION_LIMITS.maxActionTimeoutMs);
      // A page restored from the back/forward cache fires no load event: its main-frame navigation is the signal.
      const loaded = live.conn.waitFor(
        (e) => e.sessionId === sid && (e.method === "Page.loadEventFired" || (e.method === "Page.frameNavigated" && !(e.params.frame as { parentId?: string } | undefined)?.parentId)),
        timeout,
        args.direction,
      );
      loaded.catch(() => {});
      if (args.direction === "reload") {
        await this.cmd(live, "Page.reload", {}, { sid, action: "reload" });
      } else {
        const h = await this.cmd(live, "Page.getNavigationHistory", {}, { sid, action: args.direction });
        const idx = Number(h.currentIndex ?? 0) + (args.direction === "back" ? -1 : 1);
        const entries = (h.entries as Array<{ id: number; url: string }> | undefined) ?? [];
        const target = entries[idx];
        if (!target) return { summary: `There is no page to go ${args.direction} to.`, snapshot: "none", settle: false };
        this.checkUrl(target.url, live.driver);
        await this.cmd(live, "Page.navigateToHistoryEntry", { entryId: target.id }, { sid, action: args.direction });
      }
      await loaded.catch(() => {});
      this.store.update(id, { snapshot: null });
      return { summary: args.direction === "reload" ? "Reloaded the page." : `Went ${args.direction}.`, snapshot: "full" };
    });
  }

  click(session: unknown, ctx: ActionContext, args: { ref: string; button?: "left" | "right" | "middle"; doubleClick?: boolean; modifiers?: string[]; force?: boolean }): Promise<ActionOutcome> {
    return this.act(session, ctx, "click", async (live, row) => {
      const ref = this.refArg(args.ref);
      const pt = await this.pointer(live, row, ref, args.force === true, "click");
      const button = args.button === "right" || args.button === "middle" ? args.button : "left";
      const modifiers = this.modifierMask(args.modifiers);
      const sid = this.sid(live);
      const clicks = args.doubleClick ? 2 : 1;
      await this.input(live, "Input.dispatchMouseEvent", { type: "mouseMoved", x: pt.x, y: pt.y, modifiers }, { sid, action: "click" });
      for (let c = 1; c <= clicks; c++) {
        await this.input(live, "Input.dispatchMouseEvent", { type: "mousePressed", x: pt.x, y: pt.y, button, clickCount: c, modifiers }, { sid, action: "click" });
        await this.input(live, "Input.dispatchMouseEvent", { type: "mouseReleased", x: pt.x, y: pt.y, button, clickCount: c, modifiers }, { sid, action: "click" });
      }
      return { summary: `${args.doubleClick ? "Double-clicked" : "Clicked"} ${pt.what}.` };
    });
  }

  hover(session: unknown, ctx: ActionContext, args: { ref: string }): Promise<ActionOutcome> {
    return this.act(session, ctx, "hover", async (live, row) => {
      const pt = await this.pointer(live, row, this.refArg(args.ref), true, "hover");
      await this.input(live, "Input.dispatchMouseEvent", { type: "mouseMoved", x: pt.x, y: pt.y }, { sid: this.sid(live), action: "hover" });
      return { summary: `Hovered over ${pt.what}.` };
    });
  }

  drag(session: unknown, ctx: ActionContext, args: { from: string; to: string }): Promise<ActionOutcome> {
    return this.act(session, ctx, "drag", async (live, row) => {
      const a = await this.pointer(live, row, this.refArg(args.from, "from"), true, "drag");
      const b = await this.pointer(live, row, this.refArg(args.to, "to"), true, "drag");
      const sid = this.sid(live);
      const o = { sid, action: "drag" };
      await this.input(live, "Input.dispatchMouseEvent", { type: "mouseMoved", x: a.x, y: a.y }, o);
      await this.input(live, "Input.dispatchMouseEvent", { type: "mousePressed", x: a.x, y: a.y, button: "left", clickCount: 1 }, o);
      for (let i = 1; i <= 5; i++) {
        await this.input(live, "Input.dispatchMouseEvent", { type: "mouseMoved", x: a.x + ((b.x - a.x) * i) / 5, y: a.y + ((b.y - a.y) * i) / 5, button: "left", buttons: 1 }, o);
      }
      await this.input(live, "Input.dispatchMouseEvent", { type: "mouseReleased", x: b.x, y: b.y, button: "left", clickCount: 1 }, o);
      return { summary: `Dragged ${a.what} onto ${b.what} (mouse events; pages that use the HTML5 drag-and-drop API may need Chromium).` };
    });
  }

  private async pointer(live: Live, row: SessionRow, ref: string, force: boolean, action: string): Promise<{ x: number; y: number; what: string }> {
    const pt = await this.pageRef<{ x?: number; y?: number; what?: string; covered?: string | null; disabled?: boolean; error?: string }>(live, row, "point", { ref }, 10_000);
    if (pt.error === "not_visible") throw new ApiError(409, "browser_element_not_visible", `browser_element_not_visible: ${pt.what ?? ref} has no visible box to ${action}`);
    if (!force && pt.covered) {
      throw new ApiError(409, "browser_element_obscured", `browser_element_obscured: ${pt.what} is covered by ${pt.covered} at its center; close what covers it, scroll, or pass force: true`);
    }
    if (!force && pt.disabled) throw new ApiError(409, "browser_element_disabled", `browser_element_disabled: ${pt.what} is disabled`);
    return { x: Number(pt.x), y: Number(pt.y), what: String(pt.what ?? ref) };
  }

  private modifierMask(mods: unknown): number {
    if (!Array.isArray(mods)) return 0;
    let mask = 0;
    for (const m of mods) {
      const bit = MODIFIERS[String(m)];
      if (bit === undefined) throw new ApiError(400, "invalid_request", `unknown modifier '${String(m)}' (Alt, Control, Meta, Shift)`);
      mask |= bit;
    }
    return mask;
  }

  type(session: unknown, ctx: ActionContext, args: { ref: string; text: string; submit?: boolean; slowly?: boolean; clear?: boolean }): Promise<ActionOutcome> {
    return this.act(session, ctx, "type", async (live, row) => {
      const ref = this.refArg(args.ref);
      if (typeof args.text !== "string") throw new ApiError(400, "invalid_request", "`text` must be a string");
      const f = await this.pageRef<{ what: string; editable: boolean; focused: boolean; readOnly: boolean; disabled: boolean }>(live, row, "focus", { ref, selectAll: args.clear === true }, 10_000);
      if (!f.editable) throw new ApiError(409, "browser_element_not_editable", `browser_element_not_editable: ${f.what} does not take text (type into a textbox; use browser_select for a select)`);
      if (f.disabled || f.readOnly) throw new ApiError(409, "browser_element_disabled", `browser_element_disabled: ${f.what} is ${f.disabled ? "disabled" : "read-only"}`);
      const sid = this.sid(live);
      if (args.clear === true) await this.key(live, sid, "Delete", 0);
      if (args.slowly) {
        for (const ch of args.text) await this.key(live, sid, ch, 0);
      } else if (args.text) {
        await this.input(live, "Input.insertText", { text: args.text }, { sid, action: "type" });
      }
      if (args.submit) await this.key(live, sid, "Enter", 0);
      return { summary: `Typed ${args.text.length} character(s) into ${f.what}${args.submit ? " and pressed Enter" : ""}.` };
    });
  }

  fill(session: unknown, ctx: ActionContext, args: { fields: Array<{ ref: string; value: string | boolean }> }): Promise<ActionOutcome> {
    return this.act(session, ctx, "fill", async (live, row) => {
      if (!Array.isArray(args.fields) || args.fields.length === 0 || args.fields.length > 50) throw new ApiError(400, "invalid_request", "`fields` must list 1-50 { ref, value } entries");
      const done: string[] = [];
      for (const field of args.fields) {
        const ref = this.refArg(field?.ref);
        if (typeof field.value === "boolean") {
          const cur = await this.pageRef<{ what: string; checked: boolean }>(live, row, "check", { ref }, 10_000);
          if (cur.checked !== field.value) {
            const pt = await this.pointer(live, row, ref, false, "check");
            const sid = this.sid(live);
            await this.input(live, "Input.dispatchMouseEvent", { type: "mousePressed", x: pt.x, y: pt.y, button: "left", clickCount: 1 }, { sid, action: "fill" });
            await this.input(live, "Input.dispatchMouseEvent", { type: "mouseReleased", x: pt.x, y: pt.y, button: "left", clickCount: 1 }, { sid, action: "fill" });
          }
          done.push(`${cur.what} ${field.value ? "checked" : "unchecked"}`);
          continue;
        }
        if (typeof field.value !== "string") throw new ApiError(400, "invalid_request", "each field's `value` is a string (or a boolean for a checkbox)");
        const r = await this.pageRef<{ what: string }>(live, row, "fill", { ref, value: field.value }, 10_000);
        done.push(r.what);
      }
      return { summary: `Filled ${done.length} field(s): ${done.join("; ").slice(0, 600)}.` };
    });
  }

  select(session: unknown, ctx: ActionContext, args: { ref: string; values: string[] }): Promise<ActionOutcome> {
    return this.act(session, ctx, "select", async (live, row) => {
      const ref = this.refArg(args.ref);
      const values = Array.isArray(args.values) ? args.values.map(String) : typeof args.values === "string" ? [args.values] : [];
      if (values.length === 0) throw new ApiError(400, "invalid_request", "`values` must list the option values or labels to select");
      const r = await this.pageRef<{ what: string; selected?: string[]; error?: string; options?: string[] }>(live, row, "select", { ref, values }, 10_000);
      if (r.error === "not_select") throw new ApiError(409, "browser_element_not_select", `browser_element_not_select: ${r.what} is not a <select> (click it, then click the option)`);
      if (r.error === "no_option") throw new ApiError(409, "browser_option_not_found", `browser_option_not_found: ${r.what} has no option ${JSON.stringify(values)}; options: ${JSON.stringify(r.options ?? [])}`);
      return { summary: `Selected ${JSON.stringify(r.selected)} in ${r.what}.` };
    });
  }

  press(session: unknown, ctx: ActionContext, args: { key: string; ref?: string }): Promise<ActionOutcome> {
    return this.act(session, ctx, "press", async (live, row) => {
      if (typeof args.key !== "string" || !args.key) throw new ApiError(400, "invalid_request", "`key` is a key name like Enter, Tab, Escape, ArrowDown, or a combination like Control+a");
      if (args.ref !== undefined) await this.pageRef(live, row, "focus", { ref: this.refArg(args.ref) }, 10_000);
      const parts = args.key.split("+").filter(Boolean);
      const main = parts.pop() ?? "";
      const mods = this.modifierMask(parts);
      const sid = this.sid(live);
      for (const m of parts) await this.input(live, "Input.dispatchKeyEvent", { type: "keyDown", key: m === "Ctrl" ? "Control" : m, modifiers: mods }, { sid, action: "press" });
      await this.key(live, sid, main, mods);
      for (const m of parts.reverse()) await this.input(live, "Input.dispatchKeyEvent", { type: "keyUp", key: m === "Ctrl" ? "Control" : m }, { sid, action: "press" });
      return { summary: `Pressed ${args.key}.` };
    });
  }

  private async key(live: Live, sid: string, name: string, modifiers: number): Promise<void> {
    const def = KEY_DEFS[name];
    let params: Record<string, unknown>;
    if (def) {
      params = { key: def.key ?? name, code: def.code, windowsVirtualKeyCode: def.keyCode, nativeVirtualKeyCode: def.keyCode, ...(def.text && !(modifiers & 2) ? { text: def.text } : {}) };
    } else if ([...name].length === 1) {
      const upper = name.toUpperCase();
      const code = /[A-Z]/.test(upper) ? `Key${upper}` : /[0-9]/.test(name) ? `Digit${name}` : "";
      params = { key: name, ...(code ? { code } : {}), windowsVirtualKeyCode: upper.charCodeAt(0), ...(modifiers & (2 | 4) ? {} : { text: name }) };
    } else {
      throw new ApiError(400, "invalid_request", `unknown key '${name}' (Enter, Tab, Escape, Backspace, Delete, Arrow keys, Home, End, PageUp, PageDown, Space, or one character)`);
    }
    await this.input(live, "Input.dispatchKeyEvent", { type: "keyDown", modifiers, ...params }, { sid, action: "press" });
    await this.input(live, "Input.dispatchKeyEvent", { type: "keyUp", modifiers, ...params, text: undefined }, { sid, action: "press" });
  }

  scroll(session: unknown, ctx: ActionContext, args: { ref?: string; toRef?: string; direction?: "up" | "down" | "left" | "right"; amount?: number }): Promise<ActionOutcome> {
    return this.act(session, ctx, "scroll", async (live, row) => {
      const amount = clampInt(args.amount, Math.round(row.emulation.viewport.height * 0.8), 1, 100_000);
      const dir = args.direction ?? "down";
      const dx = dir === "left" ? -amount : dir === "right" ? amount : 0;
      const dy = dir === "up" ? -amount : dir === "down" ? amount : 0;
      const r = await this.pageRef<{ before: { x: number; y: number }; after: { x: number; y: number }; max: { x: number; y: number } }>(
        live, row, "scroll", { ...(args.ref ? { ref: this.refArg(args.ref) } : {}), ...(args.toRef ? { toRef: this.refArg(args.toRef, "toRef") } : {}), dx, dy }, 10_000,
      );
      return { summary: args.toRef ? `Scrolled ${args.toRef} into view.` : `Scrolled ${dir} from y=${Math.round(r.before.y)} to y=${Math.round(r.after.y)} (max ${Math.round(r.max.y)}).` };
    });
  }

  upload(session: unknown, ctx: ActionContext, args: { ref: string; paths: string[] }): Promise<ActionOutcome> {
    return this.act(session, ctx, "upload", async (live, row) => {
      const ref = this.refArg(args.ref);
      if (!Array.isArray(args.paths) || args.paths.length === 0 || args.paths.length > 20) throw new ApiError(400, "invalid_request", "`paths` must list 1-20 workspace files");
      let total = 0;
      const files: Array<{ name: string; base64: string; type: string }> = [];
      for (const p of args.paths) {
        const f = await this.host.readWorkspaceFile(String(p));
        total += f.size;
        if (total > SESSION_LIMITS.maxUploadBytes) throw new ApiError(413, "browser_upload_too_large", `browser_upload_too_large: the files exceed ${SESSION_LIMITS.maxUploadBytes} bytes in all`);
        files.push({ name: f.name, base64: f.base64, type: mimeOf(f.name) });
      }
      const r = await this.pageRef<{ what: string; files?: string[]; error?: string; name?: string; expected?: number; got?: number }>(live, row, "upload", { ref, files }, 30_000);
      if (r.error === "bad_size") {
        throw new ApiError(
          400,
          "browser_engine_unsupported",
          `browser_engine_unsupported: upload of ${r.name} (${r.expected} bytes, binary) is not possible on ${live.driver.engine === "kitesurf" ? 'Kitesurf, whose File objects cannot hold binary data; open a session with engine: "chromium"' : "this browser: its File object came out " + String(r.got) + " bytes"}`,
        );
      }
      if (r.error === "not_file_input") throw new ApiError(409, "browser_element_not_file_input", `browser_element_not_file_input: ${r.what} is not an <input type=file>`);
      return { summary: `Attached ${r.files?.join(", ")} to ${r.what}.` };
    });
  }

  wait(session: unknown, ctx: ActionContext, args: { text?: string; textGone?: string; selector?: string; url?: string; networkIdle?: boolean; time?: number; timeoutMs?: number }): Promise<ActionOutcome> {
    return this.act(session, ctx, "wait", async (live) => {
      const timeout = clampInt(args.timeoutMs, SESSION_LIMITS.defaultActionTimeoutMs, 500, SESSION_LIMITS.maxActionTimeoutMs);
      if (typeof args.time === "number") {
        const ms = clampInt(args.time * 1000, 1000, 0, 30_000);
        await sleep(ms);
        if (args.text === undefined && args.textGone === undefined && args.selector === undefined && args.url === undefined && !args.networkIdle) return { summary: `Waited ${ms / 1000} s.` };
      }
      const conds = (["text", "textGone", "selector", "url"] as const).filter((k) => args[k] !== undefined);
      if (conds.length === 0 && !args.networkIdle) throw new ApiError(400, "invalid_request", "browser_wait needs text, textGone, selector, url, networkIdle or time");
      const until = this.now() + timeout;
      const urlMatch = (u: string) => {
        const pat = String(args.url);
        if (!pat.includes("*")) return u.includes(pat);
        const re = new RegExp(`^${pat.split("*").map((s) => s.replace(/[.+?^${}()|[\]\\]/g, "\\$&")).join(".*")}$`);
        return re.test(u);
      };
      let last: Record<string, unknown> = {};
      while (this.now() < until) {
        const r = (await this.page(live, "wait", { ...(args.text !== undefined ? { text: String(args.text) } : {}), ...(args.textGone !== undefined ? { textGone: String(args.textGone) } : {}), ...(args.selector !== undefined ? { selector: String(args.selector) } : {}) }, 5_000)) as Record<string, unknown>;
        if (r?.error === "bad_selector") throw new ApiError(400, "invalid_request", `invalid CSS selector: ${String(r.message)}`);
        last = r ?? {};
        const ok =
          (args.text === undefined || r.text === true) &&
          (args.textGone === undefined || r.textGone === true) &&
          (args.selector === undefined || r.selector === true) &&
          (args.url === undefined || urlMatch(String(r.url ?? ""))) &&
          (!args.networkIdle || (live.inflight.size === 0 && this.now() - live.lastNetAt >= 500));
        if (ok) return { summary: `Waited until ${[...conds, ...(args.networkIdle ? ["networkIdle"] : [])].join(", ")} held.` };
        await sleep(250);
      }
      const unmet = [
        args.text !== undefined && last.text !== true ? `text ${JSON.stringify(args.text)} did not appear` : "",
        args.textGone !== undefined && last.textGone !== true ? `text ${JSON.stringify(args.textGone)} is still there` : "",
        args.selector !== undefined && last.selector !== true ? `no visible element matches ${JSON.stringify(args.selector)}` : "",
        args.url !== undefined && !urlMatch(String(last.url ?? "")) ? `the URL is ${String(last.url)}` : "",
        args.networkIdle && live.inflight.size > 0 ? `${live.inflight.size} request(s) still in flight` : "",
      ].filter(Boolean);
      throw new ApiError(504, "browser_wait_timeout", `browser_wait_timeout: after ${timeout} ms, ${unmet.join("; ")}`);
    });
  }

  tabs(session: unknown, ctx: ActionContext, args: { action: "list" | "new" | "select" | "close"; index?: number; url?: string }): Promise<ActionOutcome> {
    return this.act(session, ctx, `tabs ${args.action}`, async (live, row, id) => {
      const list = async () => {
        const t = await this.cmd(live, "Target.getTargets", {}, { action: "tabs" });
        return ((t.targetInfos as Array<{ targetId: string; type: string; url: string; title: string }> | undefined) ?? []).filter((x) => x.type === "page");
      };
      const fmt = (pages: Array<{ targetId: string; url: string; title: string }>) =>
        pages.map((p, i) => `${i + 1}. ${p.targetId === live.current ? "(current) " : ""}${JSON.stringify(p.title.slice(0, 80))} ${live.redactor.url(p.url).slice(0, 200)}`).join("\n");
      if (args.action === "list") {
        const pages = await list();
        return { summary: `${pages.length} tab(s).`, body: fmt(pages), snapshot: "none", settle: false };
      }
      if (args.action === "new") {
        const url = args.url ? this.checkUrl(args.url, live.driver) : "about:blank";
        const created = await this.cmd(live, "Target.createTarget", { url: "about:blank" }, { action: "tabs new" });
        const targetId = String(created.targetId ?? "");
        await this.attach(live, targetId, row.emulation);
        live.current = targetId;
        this.store.update(id, { targetId, snapshot: null });
        if (url !== "about:blank") await this.navigateTo(id, live, url, SESSION_LIMITS.defaultActionTimeoutMs);
        return { summary: `Opened a new tab${url !== "about:blank" ? ` at ${live.redactor.url(url).slice(0, 200)}` : ""}; it is the current tab.`, snapshot: "full" };
      }
      const pages = await list();
      const index = clampInt(args.index, 0, 0, 1000);
      if (index < 1 || index > pages.length) throw new ApiError(400, "invalid_request", `\`index\` must be 1-${pages.length} (browser_tabs list)`);
      const page = pages[index - 1]!;
      if (args.action === "select") {
        if (!live.tabs.has(page.targetId)) await this.attach(live, page.targetId, row.emulation);
        await this.cmd(live, "Target.activateTarget", { targetId: page.targetId }, { action: "tabs select" }).catch(() => ({}));
        live.current = page.targetId;
        this.store.update(id, { targetId: page.targetId, snapshot: null });
        return { summary: `Switched to tab ${index}.`, snapshot: "full" };
      }
      await this.cmd(live, "Target.closeTarget", { targetId: page.targetId }, { action: "tabs close" });
      live.tabs.delete(page.targetId);
      if (page.targetId === live.current) {
        const rest = pages.filter((p) => p.targetId !== page.targetId);
        let next = rest[0]?.targetId;
        if (!next) {
          const created = await this.cmd(live, "Target.createTarget", { url: "about:blank" }, { action: "tabs close" });
          next = String(created.targetId ?? "");
        }
        if (!live.tabs.has(next)) await this.attach(live, next, row.emulation);
        live.current = next;
        this.store.update(id, { targetId: next, snapshot: null });
      }
      return { summary: `Closed tab ${index}.`, snapshot: page.targetId === row.targetId ? "full" : "none" };
    });
  }

  dialog(session: unknown, ctx: ActionContext, args: { accept: boolean; promptText?: string }): Promise<ActionOutcome> {
    return this.act(session, ctx, "dialog", async (live) => {
      const d = live.dialog;
      if (!d) throw new ApiError(409, "browser_no_dialog", "browser_no_dialog: no dialog is open on this session");
      await this.cmd(live, "Page.handleJavaScriptDialog", { accept: args.accept === true, ...(typeof args.promptText === "string" ? { promptText: args.promptText } : {}) }, { sid: d.sid || this.sid(live), action: "dialog" });
      live.dialog = null;
      return { summary: `${args.accept ? "Accepted" : "Dismissed"} the ${d.type} dialog ${JSON.stringify(d.message.slice(0, 200))}.` };
    });
  }

  extract(session: unknown, ctx: ActionContext, args: { ref?: string; format?: "text" | "markdown" | "html"; offset?: number; maxChars?: number }): Promise<ActionOutcome> {
    return this.act(session, ctx, "extract", async (live, row) => {
      const format = args.format === "markdown" || args.format === "html" ? args.format : "text";
      const ref = args.ref !== undefined ? this.refArg(args.ref) : undefined;
      const maxChars = clampInt(args.maxChars, SESSION_LIMITS.defaultExtractChars, 200, SESSION_LIMITS.maxExtractChars);
      const offset = clampInt(args.offset, 0, 0, 100_000_000);
      let text: string;
      if (format === "markdown") {
        text = String((await this.markdown(live, row, ref)) ?? "");
      } else if (format === "html") {
        text = (await this.pageRef<{ html: string }>(live, row, "html", ref ? { ref } : {}, 15_000)).html ?? "";
      } else {
        text = (await this.pageRef<{ text: string }>(live, row, "text", ref ? { ref } : {}, 15_000)).text ?? "";
      }
      const slice = text.slice(offset, offset + maxChars);
      const more = offset + maxChars < text.length;
      return {
        summary: `Extracted ${format} of ${ref ?? "the page"}: characters ${offset}-${offset + slice.length} of ${text.length}${more ? `; call again with offset ${offset + maxChars} for more` : ""}.`,
        body: slice,
        snapshot: "none",
        settle: false,
      };
    });
  }

  private async markdown(live: Live, row: SessionRow, ref?: string): Promise<string> {
    const base = CDP_PAGE_SCRIPTS.markdown();
    const scoped = ref
      ? `(() => { const h = window.__camelrunBrowser; const w = h && h.refs.get(${JSON.stringify(ref)}); const __root = w && w.deref(); if (!__root || !__root.isConnected) return { error: "stale_ref" }; return ${base.replace('walk(document.body || document.documentElement, "")', 'walk(__root, "")')}; })()`
      : base;
    const sid = this.sid(live);
    const r = await this.cmd(live, "Runtime.evaluate", { expression: `/*camelrun:markdown*/${scoped}`, returnByValue: true, awaitPromise: true }, { sid, action: "extract", timeoutMs: 20_000 });
    const v = (r.result as { value?: unknown } | undefined)?.value;
    if (v && typeof v === "object" && (v as { error?: string }).error === "stale_ref") throw new StaleRefError(ref ?? "", live.mode === "rebuilt" && row.snapshot === null);
    return typeof v === "string" ? v : "";
  }

  screenshot(session: unknown, ctx: ActionContext, args: { ref?: string; fullPage?: boolean; format?: "png" | "jpeg" | "webp"; quality?: number; path?: string }): Promise<ActionOutcome> {
    return this.act(session, ctx, "screenshot", async (live, row) => {
      const format = args.format === "jpeg" || args.format === "webp" ? args.format : "png";
      const params: Record<string, unknown> = { format };
      if (format !== "png") params.quality = clampInt(args.quality, 80, 1, 100);
      if (args.ref !== undefined) {
        const r = await this.pageRef<{ x: number; y: number; width: number; height: number }>(live, row, "rect", { ref: this.refArg(args.ref) }, 10_000);
        if (!(r.width > 0 && r.height > 0)) throw new ApiError(409, "browser_element_not_visible", `browser_element_not_visible: ${args.ref} has no visible box`);
        params.clip = { x: r.x, y: r.y, width: Math.min(r.width, 8000), height: Math.min(r.height, 8000), scale: 1 };
        params.captureBeyondViewport = true;
      } else if (args.fullPage) {
        const m = await this.cmd(live, "Page.getLayoutMetrics", {}, { sid: this.sid(live), action: "screenshot" });
        const size = (m.cssContentSize ?? m.contentSize) as { width?: number; height?: number } | undefined;
        if (size?.width && size.height) params.clip = { x: 0, y: 0, width: Math.min(size.width, 8000), height: Math.min(size.height, 8000), scale: 1 };
        params.captureBeyondViewport = true;
      }
      const shot = await this.cmd(live, "Page.captureScreenshot", params, { sid: this.sid(live), action: "screenshot", timeoutMs: 30_000 });
      const image = decodeValidatedImage(
        typeof shot.data === "string" ? shot.data : "",
        "browser_invalid_image: the browser",
        (bytes) => `browser_image_too_large: the screenshot is ${bytes} bytes (limit ${BROWSER_LIMITS.maxScreenshotBytes}); use a smaller viewport, jpeg, or an element ref`,
      );
      let saved: string | undefined;
      if (typeof args.path === "string" && args.path.trim()) saved = await this.host.writeWorkspaceFile(args.path.trim(), image.base64, `browser screenshot ${row.url ?? ""}`.slice(0, 120));
      const inline = fitsInlineImageBudget(image.base64);
      const notes = inline ? [] : [overInlineBudgetNote(image.size, saved)];
      return {
        summary: `Screenshot ${image.width}x${image.height} ${image.contentType}${args.ref ? ` of ${args.ref}` : args.fullPage ? " of the full page" : " of the viewport"}${saved ? `, saved to ${saved}` : ""}.`,
        ...(inline ? { image: { mimeType: image.contentType, base64: image.base64, width: image.width, height: image.height } } : {}),
        snapshot: "none",
        settle: false,
        notes,
      };
    });
  }

  console(session: unknown, ctx: ActionContext, args: { level?: string; all?: boolean; limit?: number }): Promise<ActionOutcome> {
    return this.act(session, ctx, "console", async (live) => {
      const limit = clampInt(args.limit, 50, 1, SESSION_LIMITS.consoleEntries);
      const from = args.all ? 0 : live.consoleRead;
      let entries = live.console.slice(from);
      if (args.level) entries = entries.filter((e) => e.level === args.level || (args.level === "error" && /error|assert/.test(e.level)));
      live.consoleRead = live.console.length;
      const shown = entries.slice(-limit);
      const body = shown.map((e) => `[${new Date(e.at).toISOString().slice(11, 23)}] ${e.level}: ${live.redactor.text(e.text)}${e.url ? ` (${live.redactor.url(e.url).slice(0, 120)})` : ""}`).join("\n");
      return {
        summary: `${shown.length} console message(s)${args.all ? "" : " since the last browser_console"}${entries.length > shown.length ? ` (${entries.length - shown.length} older not shown)` : ""}; recorded since this connection opened at ${new Date(live.connectedAt).toISOString()}.`,
        body: body || "(none)",
        snapshot: "none",
        settle: false,
      };
    });
  }

  network(session: unknown, ctx: ActionContext, args: { filter?: string; type?: string; failedOnly?: boolean; includeHeaders?: boolean; limit?: number }): Promise<ActionOutcome> {
    return this.act(session, ctx, "network", async (live) => {
      const limit = clampInt(args.limit, 50, 1, SESSION_LIMITS.networkEntries);
      let entries = live.network.slice();
      if (args.filter) entries = entries.filter((e) => e.url.includes(String(args.filter)));
      if (args.type) entries = entries.filter((e) => e.type.toLowerCase() === String(args.type).toLowerCase());
      if (args.failedOnly) entries = entries.filter((e) => e.failed || e.blocked || (e.status ?? 0) >= 400);
      const shown = entries.slice(-limit);
      const body = shown
        .map((e) => {
          let line = `${e.method} ${live.redactor.url(e.url).slice(0, 300)} ${e.type} -> ${e.blocked ? `blocked (${e.blocked})` : e.failed ? `failed (${e.failed})` : (e.status ?? "pending")}${e.mimeType ? ` ${e.mimeType}` : ""}${e.bytes !== undefined ? ` ${e.bytes} B` : ""}`;
          if (args.includeHeaders) line += `\n  request: ${JSON.stringify(live.redactor.headers(e.requestHeaders))}\n  response: ${JSON.stringify(live.redactor.headers(e.responseHeaders))}`;
          return line;
        })
        .join("\n");
      return { summary: `${shown.length} request(s)${entries.length > shown.length ? ` of ${entries.length} matching` : ""}; recorded since this connection opened. Secrets are redacted.`, body: body || "(none)", snapshot: "none", settle: false };
    });
  }

  download(session: unknown, ctx: ActionContext, args: { ref?: string; url?: string; path: string }): Promise<ActionOutcome> {
    return this.act(session, ctx, "download", async (live, row) => {
      if (typeof args.path !== "string" || !args.path.trim()) throw new ApiError(400, "invalid_request", "`path` is the workspace path to save the file to");
      if (!args.ref && !args.url) throw new ApiError(400, "invalid_request", "browser_download needs `ref` (a link) or `url`");
      const base = { ...(args.ref ? { ref: this.refArg(args.ref) } : {}), ...(args.url ? { url: String(args.url) } : {}) };
      const resolved = await this.pageRef<{ url?: string; error?: string }>(live, row, "download", { ...base, resolveOnly: true }, 10_000);
      if (!resolved.url) throw new ApiError(400, "invalid_request", "the element has no href or src to download");
      if (live.guard) this.assertPlatformUrl(resolved.url);
      else if (!/^https?:/i.test(resolved.url)) throw new ApiError(400, "browser_url_blocked", "only http(s) files can be downloaded");
      const r = await this.pageRef<{ error?: string; status?: number; size?: number; base64?: string; contentType?: string; filename?: string; message?: string; finalUrl?: string }>(
        live, row, "download", { url: resolved.url, maxBytes: SESSION_LIMITS.maxDownloadBytes }, 60_000,
      );
      if (r.error === "too_large") throw new ApiError(413, "browser_download_too_large", `browser_download_too_large: the file is ${r.size} bytes (limit ${SESSION_LIMITS.maxDownloadBytes})`);
      if (r.error === "http") throw new ApiError(502, "browser_download_failed", `browser_download_failed: HTTP ${r.status}`);
      if (r.error) throw new ApiError(502, "browser_download_failed", `browser_download_failed: the page could not fetch the file (${r.message ?? r.error}); a file on another origin must allow it (CORS)`);
      if (live.guard && r.finalUrl) this.assertPlatformUrl(r.finalUrl);
      const saved = await this.host.writeWorkspaceFile(args.path.trim(), r.base64 ?? "", `browser download ${live.redactor.url(resolved.url).slice(0, 80)}`);
      return { summary: `Downloaded ${r.size} bytes (${r.contentType || "unknown type"}${r.filename ? `, ${r.filename}` : ""}) to ${saved}.`, snapshot: "none", settle: false };
    });
  }

  async evaluate(session: unknown, ctx: ActionContext, args: { expression?: string; function?: string; ref?: string }): Promise<ActionOutcome> {
    if (!this.evaluateAllowed()) {
      throw new ApiError(
        403,
        "browser_evaluate_disabled",
        "browser_evaluate_disabled: running JavaScript in the page is off for this agent (set browser.evaluate: true on the agent to allow it); use the snapshot, click, type and extract tools",
      );
    }
    return this.act(session, ctx, "evaluate", async (live, row) => {
      const sid = this.sid(live);
      let result: Record<string, unknown>;
      if (args.ref !== undefined) {
        const fn = String(args.function ?? "");
        if (!fn.trim()) throw new ApiError(400, "invalid_request", "with `ref`, pass `function`: a function declaration taking the element, like \"(el) => el.textContent\"");
        const el = (await this.page(live, "element", { ref: this.refArg(args.ref) }, 10_000, { byValue: false })) as { objectId?: string; subtype?: string };
        if (!el?.objectId || el.subtype !== "node") throw new StaleRefError(String(args.ref), live.mode === "rebuilt" && row.snapshot === null);
        result = await this.cmd(live, "Runtime.callFunctionOn", { functionDeclaration: fn, objectId: el.objectId, arguments: [{ objectId: el.objectId }], returnByValue: true, awaitPromise: true, userGesture: true }, { sid, action: "evaluate", timeoutMs: 30_000 });
      } else if (args.function !== undefined) {
        result = await this.cmd(live, "Runtime.evaluate", { expression: `(${String(args.function)})()`, returnByValue: true, awaitPromise: true, userGesture: true }, { sid, action: "evaluate", timeoutMs: 30_000 });
      } else {
        if (typeof args.expression !== "string" || !args.expression.trim()) throw new ApiError(400, "invalid_request", "`expression` is the JavaScript to evaluate");
        result = await this.cmd(live, "Runtime.evaluate", { expression: args.expression, returnByValue: true, awaitPromise: true, userGesture: true }, { sid, action: "evaluate", timeoutMs: 30_000 });
      }
      if (result.exceptionDetails) {
        const d = result.exceptionDetails as { text?: string; exception?: { description?: string } };
        throw new ApiError(400, "browser_evaluate_failed", `browser_evaluate_failed: ${live.redactor.text((d.exception?.description ?? d.text ?? "exception").slice(0, 1000))}`);
      }
      const v = (result.result as { value?: unknown; type?: string; description?: string } | undefined) ?? {};
      const text = v.value === undefined ? String(v.description ?? v.type ?? "undefined") : typeof v.value === "string" ? v.value : JSON.stringify(v.value);
      const red = live.redactor.text(text);
      return { summary: `Evaluated (${red.length} characters of result${red.length > SESSION_LIMITS.maxEvaluateChars ? `, cut to ${SESSION_LIMITS.maxEvaluateChars}` : ""}).`, body: red.slice(0, SESSION_LIMITS.maxEvaluateChars) };
    });
  }

  liveView(session: unknown, ctx: ActionContext, args: { mode?: "tab" | "full" | "devtools"; expiresInSeconds?: number; instructions?: string; handoffTimeoutSeconds?: number }): Promise<ActionOutcome> {
    return this.act(session, ctx, "live view", async (live, row) => {
      if (row.providerState) {
        if (!live.driver.liveUrl || args.instructions || args.mode || args.expiresInSeconds || args.handoffTimeoutSeconds) {
          throw new ApiError(400, "browser_engine_unsupported", "browser_engine_unsupported: Browser Use requires a live link and supports no mode, expiry or handoff options");
        }
        return { summary: `Browser Use Live View: ${live.driver.liveUrl} Share only with the intended person. The session idle timeout still applies.`, snapshot: "none", settle: false };
      }
      if (!live.driver.liveView) {
        throw new ApiError(
          400,
          "browser_engine_unsupported",
          row.engine === "kitesurf"
            ? 'browser_engine_unsupported: Live View is not available on Kitesurf; open a session with engine: "chromium" for a human to watch or take over'
            : "browser_engine_unsupported: Live View is a Browser Run feature; this agent's browser is the account's own CDP browser (use its vendor's live view)",
        );
      }
      const mode = args.mode === "full" || args.mode === "devtools" ? args.mode : "tab";
      const expiresInMs = clampInt(typeof args.expiresInSeconds === "number" ? args.expiresInSeconds * 1000 : undefined, SESSION_LIMITS.liveViewDefaultMs, 60_000, SESSION_LIMITS.liveViewMaxMs);
      const sid = this.sid(live);
      const lv = await this.cmd(live, "Cloudflare.getLiveView", { mode, expiresInMs }, { sid, action: "live view" });
      const url = typeof lv.devtoolsFrontendUrl === "string" ? lv.devtoolsFrontendUrl : "";
      if (!url) throw new ApiError(502, "browser_cdp_failed", "browser_cdp_failed: Browser Run returned no Live View URL");
      let handoff = "";
      if (typeof args.instructions === "string" && args.instructions.trim()) {
        if (mode !== "tab") throw new ApiError(400, "invalid_request", "a handoff (instructions) needs mode: \"tab\"");
        const timeout = clampInt(typeof args.handoffTimeoutSeconds === "number" ? args.handoffTimeoutSeconds * 1000 : undefined, 15 * 60_000, 60_000, 30 * 60_000);
        const h = await this.cmd(live, "Cloudflare.handoff", { instructions: args.instructions.trim().slice(0, 1000), timeout }, { sid, action: "live view handoff" });
        handoff = ` A handoff (${String(h.handoffId ?? "")}) asks the person to: ${args.instructions.trim().slice(0, 200)}; they mark it Done or Failed in the Live View.`;
      }
      // The session must outlive the human's turn: extend its idle timeout to the link's lifetime (within the cap).
      const idleMs = Math.min(SESSION_LIMITS.maxIdleMs, Math.max(row.idleMs, expiresInMs));
      if (idleMs > row.idleMs) this.store.update(row.id, { idleMs });
      const raised = idleMs > row.idleMs ? ` The session's idle timeout is now ${Math.round(idleMs / 60_000)} min${expiresInMs > idleMs ? ` (the most a session can have; Browser Run closes a session idle longer than ${SESSION_LIMITS.maxIdleMs / 60_000} min)` : ""}.` : "";
      return {
        summary: `Live View (${mode}) for session '${row.id}', valid to connect for ${Math.round(expiresInMs / 60_000)} min: ${url}${handoff}${raised} This link lets anyone who has it watch${mode === "tab" ? " and control" : ""} the browser: share it only with the person who should, for example with ask_human ("open this link, log in, then reply done"). Snapshot again after they finish.`,
        snapshot: "none",
        settle: false,
        notes: [],
      };
    });
  }

  /** Explicit close by the agent. */
  async closeByTool(session: unknown, args: { saveProfile?: boolean }, runId: string | null = null): Promise<string> {
    const id = this.resolveSessionId(session);
    const row = this.store.get(id)!;
    const r = await this.locked(id, async () => {
      await this.assertNotExpired(id);
      return this.close(id, "closed_by_agent", { saveProfile: args.saveProfile, runId });
    });
    const secs = Math.round((this.now() - row.createdAt) / 1000);
    return `Closed browser session '${id}' (${this.engineLabel(row)}, open ${secs} s).${r.profileSaved ? ` Profile '${row.profile}' saved.` : ""}${r.note ? ` Note: ${r.note}.` : ""}`;
  }
}

function mimeOf(name: string): string {
  const ext = name.toLowerCase().split(".").pop() ?? "";
  const map: Record<string, string> = {
    png: "image/png", jpg: "image/jpeg", jpeg: "image/jpeg", gif: "image/gif", webp: "image/webp", svg: "image/svg+xml",
    pdf: "application/pdf", txt: "text/plain", csv: "text/csv", json: "application/json", html: "text/html", zip: "application/zip",
    doc: "application/msword", docx: "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
    xls: "application/vnd.ms-excel", xlsx: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet", mp4: "video/mp4", mp3: "audio/mpeg",
  };
  return map[ext] ?? "application/octet-stream";
}
