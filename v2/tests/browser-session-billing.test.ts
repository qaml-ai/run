/**
 * Browser session billing (2026-12-02): Chromium at $0.12 per browser-hour at the rate captured when a session opened,
 * a 5-minute default idle timeout, a 4-hour maximum lifetime (`closedBy: "max_lifetime"`, then
 * `browser_session_expired`), a per-tenant cap on open Chromium sessions counted in the TenantDO, and Kitesurf billed
 * on its connected spans only.
 */
import assert from "node:assert/strict";
import { registerHooks } from "node:module";
import { DatabaseSync, type SQLInputValue } from "node:sqlite";
import { describe, it, type TestContext } from "node:test";
import { BROWSER_PRICE_USD_PER_HOUR, BROWSER_TENANT_SESSION_LIMIT_DEFAULT, browserCostUsd, type BrowserUsage } from "../worker/src/browser.ts";
import type { SessionDriver } from "../worker/src/browser-session/drivers.ts";
import { BROWSER_REAP_JOB, createBrowserSessionManager } from "../worker/src/browser-session/engine.ts";
import { BrowserSessionManager, SESSION_LIMITS, type ActionContext, type BrowserSessionSettings, type SessionBill, type SessionManagerHost } from "../worker/src/browser-session/manager.ts";
import { executeSessionTool } from "../worker/src/browser-session/tools.ts";
import { AlarmJobs, BEST_EFFORT_MAX_FAILURES } from "../worker/src/lib/alarm-jobs.ts";
import type { AgentConfig, Env } from "../worker/src/types.ts";
import { FakeBrowser, type FakePage } from "./helpers/fake-browser.ts";
import { nodeSqlStorage } from "./helpers/node-sql.ts";

const hooks = registerHooks({
  resolve(specifier, context, nextResolve) {
    if (specifier === "cloudflare:workflows") {
      return { shortCircuit: true, url: "data:text/javascript,export class NonRetryableError extends Error {}" };
    }
    if (specifier === "cloudflare:workers") {
      return { shortCircuit: true, url: "data:text/javascript,export class WorkflowEntrypoint {} export class DurableObject { constructor(ctx, env) { this.ctx = ctx; this.env = env } } export class WorkerEntrypoint {} export class RpcTarget {}" };
    }
    return nextResolve(specifier, context);
  },
});
const { TenantDO } = await import("../worker/src/tenant-do.ts");
const { AgentDO } = await import("../worker/src/agent-do.ts");
hooks.deregister();

const PAGES: Record<string, FakePage> = {
  "https://app.test/home": { title: "Home", text: "Welcome", elements: [{ role: "button", name: "Go", ref: true }] },
};

const ctx: ActionContext = { runId: "run_1", callId: "call_1" };

interface Harness {
  manager: BrowserSessionManager;
  browser: FakeBrowser;
  usage: Array<{ usage: BrowserUsage; ref: string; bill: SessionBill }>;
  /** `at` fixes the clock (exact billed times); otherwise it is real time plus `skew`. */
  clock: { skew: number; at?: number };
  recorded: { times: { startTime?: number; endTime?: number } | null };
  /** Browser Run sessions acquired and not yet released (Chromium). */
  browsers: Set<string>;
  sql: SqlStorage;
}

function harness(opts: {
  engine?: "chromium" | "kitesurf";
  settings?: Partial<BrowserSessionSettings>;
  connectionIdleMs?: number;
  tenantSessions?: SessionManagerHost["tenantSessions"];
  /** The object's SQLite, shared to model a restart (a new manager on the same storage). */
  sql?: SqlStorage;
  /** Runs before a driver release (it can hang, to model a restart mid-release). */
  onRelease?: (remoteId: string | null) => Promise<void>;
  /** Custom scheduleReap hook (defaults to a no-op). */
  scheduleReap?: (at: number) => Promise<void>;
} = {}): Harness {
  const engine = opts.engine ?? "chromium";
  const browser = new FakeBrowser({ pages: structuredClone(PAGES), persistent: engine === "chromium", unsupported: engine === "kitesurf" ? ["Cloudflare.getLiveView"] : [] });
  const usage: Harness["usage"] = [];
  const settings: BrowserSessionSettings = { provider: "cloudflare", engine, ...opts.settings };
  const clock: Harness["clock"] = { skew: 0 };
  const recorded: Harness["recorded"] = { times: null };
  let remote = 0;
  const browsers = new Set<string>();
  const sql = opts.sql ?? nodeSqlStorage();
  const driver = (provider: SessionDriver["provider"], eng: string): SessionDriver => ({
    provider,
    engine: eng as SessionDriver["engine"],
    billing: "platform",
    persistent: eng === "chromium",
    liveView: eng === "chromium",
    acquire: async () => {
      if (eng !== "chromium") return null;
      const id = `remote-${++remote}`;
      browsers.add(id);
      return id;
    },
    connect: async () => browser.socket(),
    release: async (remoteId) => {
      await opts.onRelease?.(remoteId);
      if (remoteId) browsers.delete(remoteId);
    },
    recordedTimes: async () => recorded.times,
  });
  const manager = new BrowserSessionManager({
    sql,
    env: { VAULT_SECRET: "browser-session-test-vault-secret-32b", BROWSER: undefined as never },
    now: () => clock.at ?? Date.now() + clock.skew,
    settings: () => settings,
    driver: async (provider, eng) => driver(provider, eng),
    credentialRecord: async () => null,
    onUsage: (u, ref, bill) => void usage.push({ usage: u, ref, bill }),
    usageIdentity: (runId) => (runId ? { actor: `actor-of-${runId}` } : null),
    scheduleReap: opts.scheduleReap ?? (async () => {}),
    readWorkspaceFile: async () => assert.fail("no workspace reads"),
    writeWorkspaceFile: async () => assert.fail("no workspace writes"),
    ...(opts.connectionIdleMs !== undefined ? { connectionIdleMs: opts.connectionIdleMs } : {}),
    ...(opts.tenantSessions ? { tenantSessions: opts.tenantSessions } : {}),
  });
  return { manager, browser, usage, clock, recorded, browsers, sql };
}

async function code(p: Promise<unknown>): Promise<string> {
  try {
    await p;
  } catch (err) {
    return (err as { code?: string }).code ?? String(err);
  }
  return "no error";
}

async function failure(p: Promise<unknown>): Promise<{ code?: string; status?: number; message: string }> {
  try {
    await p;
  } catch (err) {
    return err as { code?: string; status?: number; message: string };
  }
  return assert.fail("expected an error");
}

/** A TenantDO on node:sqlite (its real schema and lease SQL), initialised as tenant `t1`. */
async function tenantObject(t: TestContext) {
  const db = new DatabaseSync(":memory:");
  t.after(() => db.close());
  const sql = {
    exec(query: string, ...params: SQLInputValue[]) {
      if (!params.length && /^(CREATE|ALTER)/i.test(query.trim())) {
        db.exec(query);
        return { toArray: () => [], rowsWritten: 0 };
      }
      const stmt = db.prepare(query);
      const rows = /\?\d+/.test(query) ? stmt.all(Object.fromEntries(params.map((value, i) => [String(i + 1), value]))) : stmt.all(...params);
      const iterator = rows.values();
      return {
        next: () => iterator.next(), [Symbol.iterator]: () => iterator, toArray: () => rows,
        rowsWritten: Number(db.prepare("SELECT changes() AS n").get()!.n), one: () => { assert.equal(rows.length, 1); return rows[0]; },
      };
    },
  };
  const kv = new Map<string, unknown>();
  const storage = {
    sql, get: async (k: string) => kv.get(k), put: async (k: string, v: unknown) => kv.set(k, v),
    list: async ({ prefix }: { prefix: string }) => new Map([...kv].filter(([k]) => k.startsWith(prefix))),
    kv: { get: kv.get.bind(kv), put: kv.set.bind(kv), delete: kv.delete.bind(kv), list: () => kv },
    getAlarm: async () => null, setAlarm: async () => {}, deleteAlarm: async () => {},
    transaction: async <T>(fn: () => Promise<T>) => fn(),
    transactionSync<T>(callback: () => T) {
      db.exec("SAVEPOINT sync_transaction");
      try { const value = callback(); db.exec("RELEASE sync_transaction"); return value; } catch (error) {
        db.exec("ROLLBACK TO sync_transaction"); db.exec("RELEASE sync_transaction"); throw error;
      }
    },
  };
  const state = { storage, getWebSockets: () => [], blockConcurrencyWhile: <T>(fn: () => Promise<T>) => fn(), waitUntil() {} } as unknown as DurableObjectState;
  const tenant = new TenantDO(state, {} as Env);
  await tenant.initTenant({ tenantId: "t1", name: "browser-cap", keyId: "k1", keyPrefix: "k1", keyHash: "fixture-hash" });
  return { tenant, db };
}

describe("browser session billing: price and rate", () => {
  it("bills a 15-minute Chromium session exactly $0.03 at $0.12 per browser-hour, to the millisecond", async () => {
    const h = harness();
    h.clock.at = 1_000_000;
    await h.manager.open({ name: "q" }, ctx);
    h.clock.at = 1_000_000 + 15 * 60_000;
    await executeSessionTool(h.manager, "browser_close", { session: "q" }, ctx);
    assert.equal(h.usage.length, 1);
    const { usage, bill } = h.usage[0]!;
    assert.equal(usage.browserMsUsed, 900_000);
    assert.equal(bill.usdPerHour, 0.12);
    assert.equal(browserCostUsd(usage.engine, usage.browserMsUsed!, bill.usdPerHour), 0.03);
    // 1,234 ms is 1,234 ms: no minimum and no rounding up.
    assert.equal(browserCostUsd("chromium", 1_234, bill.usdPerHour), 0.00004113);
  });

  it("captures the rate when a session opens: a price change never reprices an open session, and older sessions keep $0.09", async () => {
    const h = harness({ settings: { maxSessions: 4 } });
    const original = BROWSER_PRICE_USD_PER_HOUR.chromium;
    h.clock.at = 1_000_000;
    try {
      await h.manager.open({ name: "before" }, ctx);
      assert.equal(h.manager.store.get("before")?.usdPerHour, 0.12, "the rate is on the session row");
      // A deploy changes the price while "before" is open.
      BROWSER_PRICE_USD_PER_HOUR.chromium = 0.5;
      await h.manager.open({ name: "after" }, ctx);
      // A session opened by code that did not capture a rate (it has none on its row).
      await h.manager.open({ name: "legacy" }, ctx);
      (h.manager.store as unknown as { sql: SqlStorage }).sql.exec("UPDATE browser_sessions SET usd_per_hour = NULL WHERE id = 'legacy'");
      assert.equal(h.manager.store.get("legacy")?.usdPerHour, null);
      h.clock.at = 1_000_000 + 3_600_000;
      await h.manager.closeAll("t");
    } finally {
      BROWSER_PRICE_USD_PER_HOUR.chromium = original;
    }
    const rates = Object.fromEntries(h.usage.map((u) => [u.ref, u.bill.usdPerHour]));
    assert.deepEqual(rates, { "session:before": 0.12, "session:after": 0.5, "session:legacy": 0.09 });
    const before = h.usage.find((u) => u.ref === "session:before")!;
    assert.equal(browserCostUsd("chromium", before.usage.browserMsUsed!, before.bill.usdPerHour), 0.12, "one hour at the rate it opened at");
  });
});

describe("browser session billing: timeouts", () => {
  it("defaults the idle timeout to 5 minutes (30 s to 20 min), and Live View raises it within the cap", async () => {
    assert.equal(SESSION_LIMITS.defaultIdleMs, 5 * 60_000);
    const h = harness({ settings: { maxSessions: 4 } });
    const opened = await h.manager.open({ name: "d" }, ctx);
    assert.match(opened.summary, /idle timeout 300 s/);
    assert.equal(h.manager.store.get("d")?.idleMs, 300_000);
    const listed = h.manager.list().sessions.find((s) => s.id === "d")!;
    assert.ok(Math.abs((listed.idleClosesInSeconds as number) - 300) <= 1, String(listed.idleClosesInSeconds));
    await h.manager.open({ name: "lo", idleTimeoutSeconds: 5 }, ctx);
    await h.manager.open({ name: "hi", idleTimeoutSeconds: 99_999 }, ctx);
    assert.equal(h.manager.store.get("lo")?.idleMs, 30_000);
    assert.equal(h.manager.store.get("hi")?.idleMs, 20 * 60_000);
    // Live View for 10 minutes keeps the session up while a person works in it.
    const lv = await h.manager.liveView("d", ctx, { expiresInSeconds: 600 });
    assert.match(lv.summary, /idle timeout is now 10 min/);
    assert.equal(h.manager.store.get("d")?.idleMs, 600_000);
    // Untouched for 5 minutes: idle-closed.
    h.clock.skew = 5 * 60_000 + 1_000;
    await h.manager.reap();
    assert.equal(h.manager.store.get("lo")?.status, "closed");
    assert.equal(h.manager.store.get("d")?.status, "open", "Live View raised its idle timeout to 10 min");
    await h.manager.closeAll("t");
  });

  it("closes a session 4 hours after it opened with closedBy max_lifetime, and answers browser_session_expired after", async () => {
    assert.equal(SESSION_LIMITS.maxLifetimeMs, 4 * 60 * 60_000);
    const h = harness({ settings: { maxSessions: 4 } });
    h.recorded.times = { startTime: 1_000, endTime: 2_000 };
    await h.manager.open({ name: "busy", idleTimeoutSeconds: 1200 }, ctx);
    await h.manager.open({ name: "reaped", idleTimeoutSeconds: 1200 }, ctx);
    const created = h.manager.store.get("busy")!.createdAt;
    const listed = h.manager.list().sessions.find((s) => s.id === "busy")!;
    assert.equal(listed.expiresAt, new Date(created + SESSION_LIMITS.maxLifetimeMs).toISOString());

    // Kept busy (each call within its idle timeout) for 4 hours: the next action closes it rather than running.
    for (let at = 15 * 60_000; at < SESSION_LIMITS.maxLifetimeMs; at += 15 * 60_000) {
      h.clock.skew = at;
      await h.manager.snapshot("busy", ctx, {});
      await h.manager.snapshot("reaped", ctx, {});
    }
    h.clock.skew = SESSION_LIMITS.maxLifetimeMs + 1;
    const sent = h.browser.commands.length;
    const err = await failure(h.manager.snapshot("busy", ctx, {}));
    assert.equal(err.code, "browser_session_expired");
    assert.equal(err.status, 410);
    assert.match(err.message, /4-hour maximum lifetime/);
    assert.equal(h.browser.commands.length, sent, "the expired session's call sent nothing to the browser");
    assert.equal(h.manager.store.get("busy")?.closeReason, "max_lifetime");
    // And every call after it: never a silent reopen.
    assert.equal(await code(h.manager.snapshot("busy", ctx, {})), "browser_session_expired");
    assert.equal(await code(executeSessionTool(h.manager, "browser_close", { session: "busy" }, ctx)), "browser_session_expired");

    // The reaper closes the other one the same way.
    await h.manager.reap();
    assert.equal(h.manager.store.get("reaped")?.closeReason, "max_lifetime");
    assert.equal(await code(h.manager.click(undefined, ctx, { ref: "e1" })), "browser_session_expired", "with no session named, the expired one is still named");
    const bills = Object.fromEntries(h.usage.map((u) => [u.ref, u.bill.closedBy]));
    assert.deepEqual(bills, { "session:busy": "max_lifetime", "session:reaped": "max_lifetime" });
  });

  it("reports idleMs: open time with no action in flight", async () => {
    const h = harness();
    await h.manager.open({ name: "i", idleTimeoutSeconds: 1200 }, ctx);
    h.clock.skew = 10 * 60_000;
    await h.manager.snapshot("i", ctx, {});
    h.clock.skew = 12 * 60_000;
    h.recorded.times = { startTime: 1_000, endTime: 1_000 + 12 * 60_000 };
    await h.manager.closeByTool("i", {});
    const { bill } = h.usage[0]!;
    assert.equal(bill.closedBy, "close");
    // 12 minutes open (plus the test's own few real milliseconds), of which only the open and one snapshot were busy
    // (well under a minute in this fake).
    assert.ok(bill.idleMs > 11 * 60_000 && bill.idleMs <= 12 * 60_000 + 5_000, String(bill.idleMs));
  });
});

describe("browser session billing: Kitesurf connected spans", () => {
  it("bills only the connected spans across a teardown and a rebuild, not the wall time between", async () => {
    const h = harness({ engine: "kitesurf", connectionIdleMs: 100 });
    const started = Date.now();
    await h.manager.open({ name: "k", url: "https://app.test/home", idleTimeoutSeconds: 1200 }, ctx);
    // The idle connection is torn down (the Kitesurf browser with it).
    await new Promise((r) => setTimeout(r, 300));
    assert.equal(h.browser.openConnections, 0);
    const torn = h.manager.store.get("k")!;
    assert.equal(torn.connectedSince, null, "the span ended at teardown");
    const firstSpan = torn.connectedMs!;
    assert.ok(firstSpan > 0 && firstSpan < 5_000, String(firstSpan));
    // Ten minutes pass with no browser (between turns), then the next call rebuilds it.
    h.clock.skew = 10 * 60_000;
    const next = await h.manager.snapshot("k", ctx, {});
    assert.ok(next.notes.some((n) => /rebuilt/.test(n)));
    await h.manager.closeAll("t");
    const elapsedReal = Date.now() - started;
    const { usage, bill } = h.usage[0]!;
    assert.equal(usage.engine, "kitesurf");
    const billed = usage.browserMsUsed!;
    assert.ok(billed > firstSpan, "the rebuilt span is billed too");
    assert.ok(billed <= elapsedReal + 50, `billed ${billed} ms, only connected time (${elapsedReal} ms of real time passed)`);
    assert.ok(bill.idleMs >= 10 * 60_000 - 1_000, "the 10 minutes between were idle, not billed");
    assert.equal(h.manager.store.get("k")!.connectedMs, billed);
    assert.equal(bill.usdPerHour, 0, "Kitesurf is $0 while Cloudflare has not priced it");
  });
});

describe("browser session billing: the tenant's open Chromium cap", () => {
  it("counts Chromium sessions across agents in the TenantDO and frees the count on close, idle reap and agent delete", async (t) => {
    const { tenant, db } = await tenantObject(t);
    assert.equal(BROWSER_TENANT_SESSION_LIMIT_DEFAULT, 20);
    assert.equal((await tenant.getProfile())?.browserSessionLimit, 20);
    await tenant.updateTenantLimits({ browserSessionLimit: 3, audit: { actor: "test" } });
    assert.equal((await tenant.getProfile())?.browserSessionLimit, 3);
    const leasesFor = (agentId: string) => ({
      acquire: (sessionId: string, ttlMs: number) => tenant.acquireBrowserSessionLease(agentId, sessionId, ttlMs),
      release: (sessionId: string) => tenant.releaseBrowserSessionLease(agentId, sessionId),
    });
    const a = harness({ settings: { maxSessions: 5 }, tenantSessions: leasesFor("agent-a") });
    const b = harness({ settings: { maxSessions: 5 }, tenantSessions: leasesFor("agent-b") });
    const open = async () => (await tenant.openBrowserSessions()).open;

    await a.manager.open({ name: "a1" }, ctx);
    await a.manager.open({ name: "a2" }, ctx);
    await b.manager.open({ name: "b1", idleTimeoutSeconds: 30 }, ctx);
    assert.equal(await open(), 3);
    const refused = await failure(b.manager.open({ name: "b2" }, ctx));
    assert.equal(refused.code, "browser_session_limit");
    assert.equal(refused.status, 429, "the status of the per-agent limit");
    assert.match(refused.message, /this account already has 3 open Chromium browser sessions across its agents \(its limit is 3\)/);
    assert.equal(await code(a.manager.open({ name: "a3" }, ctx)), "browser_session_limit");
    assert.equal(b.manager.store.get("b2"), null, "nothing was started past the cap");
    // Kitesurf is not counted.
    await b.manager.open({ name: "bk", engine: "kitesurf" }, ctx);
    assert.equal(await open(), 3);

    // browser_close frees one.
    await executeSessionTool(a.manager, "browser_close", { session: "a1" }, ctx);
    assert.equal(await open(), 2);
    await b.manager.open({ name: "b2", idleTimeoutSeconds: 1200 }, ctx);
    assert.equal(await open(), 3);

    // The idle reaper frees one.
    b.clock.skew = 31_000;
    await b.manager.reap();
    assert.equal(b.manager.store.get("b1")?.closeReason, "idle_timeout");
    assert.equal(await open(), 2);

    // Agent delete frees all of the agent's: its sessions close, and the TenantDO drops any lease left behind.
    db.prepare("INSERT INTO browser_session_leases (agent_id, session_id, opened_at, expires_at) VALUES ('agent-a', 'lost', 0, ?)").run(Date.now() + 60_000);
    assert.equal(await open(), 3);
    await a.manager.closeAll("agent_deleted");
    assert.equal(await open(), 2, "a2 released by its close");
    await tenant.deleteAgentIndex("agent-a");
    assert.equal(await open(), 1, "only b2 is left");

    // A lease whose release never came lapses after the session's maximum lifetime.
    db.prepare("INSERT INTO browser_session_leases (agent_id, session_id, opened_at, expires_at) VALUES ('agent-c', 'stale', 0, ?)").run(Date.now() - 1);
    assert.equal(await open(), 1);
    // Back to the default.
    await tenant.updateTenantLimits({ browserSessionLimit: null, audit: { actor: "test" } });
    assert.equal((await tenant.getProfile())?.browserSessionLimit, 20);
    await b.manager.closeAll("t");
    assert.equal(await open(), 0);
  });
});

describe("browser session billing: reopen and an interrupted close (#1443)", () => {
  it("reopens a closed name within 24 hours: a new session with one browser and one lease, the old one kept under its own id", async (t) => {
    const { tenant } = await tenantObject(t);
    const leases = {
      acquire: (sessionId: string, ttlMs: number) => tenant.acquireBrowserSessionLease("agent-r", sessionId, ttlMs),
      release: (sessionId: string) => tenant.releaseBrowserSessionLease("agent-r", sessionId),
    };
    const h = harness({ tenantSessions: leases });
    h.clock.at = 1_000_000;
    await h.manager.open({ name: "r" }, ctx);
    h.clock.at += 10 * 60_000;
    await executeSessionTool(h.manager, "browser_close", { session: "r" }, ctx);
    assert.equal(h.browsers.size, 0);
    assert.equal((await tenant.openBrowserSessions()).open, 0);

    h.clock.at += 60_000;
    await h.manager.open({ name: "r" }, ctx);
    const rows = h.manager.list().sessions;
    const archived = rows.find((r) => r.id !== "r")!;
    assert.match(String(archived.id), /^r~[0-9a-f]{8}$/, "the earlier session keeps its own id");
    assert.equal(archived.status, "closed");
    assert.equal(h.manager.store.get("r")?.status, "open");
    assert.equal(h.browsers.size, 1, "one live browser");
    assert.equal((await tenant.openBrowserSessions()).open, 1, "one lease");
    // Its pending reconciliation moved with it.
    assert.ok(h.manager.store.getPendingBill(String(archived.id)));

    h.clock.at += 5 * 60_000;
    await h.manager.closeAll("t");
    assert.equal(h.usage.length, 2, "each session billed once");
    assert.deepEqual(h.usage.map((u) => u.usage.browserMsUsed), [10 * 60_000, 5 * 60_000]);
    assert.equal(h.browsers.size, 0);
    assert.equal((await tenant.openBrowserSessions()).open, 0);
  });

  it("releases the browser and the lease when the open fails after Browser Run gave a browser", async (t) => {
    const { tenant } = await tenantObject(t);
    const h = harness({
      tenantSessions: {
        acquire: (sessionId, ttlMs) => tenant.acquireBrowserSessionLease("agent-f", sessionId, ttlMs),
        release: (sessionId) => tenant.releaseBrowserSessionLease("agent-f", sessionId),
      },
    });
    const store = h.manager.store as unknown as { insert: (row: unknown) => void };
    const insert = store.insert.bind(store);
    store.insert = () => {
      store.insert = insert;
      throw new Error("injected: insert failed");
    };
    assert.equal(await code(h.manager.open({ name: "f" }, ctx)), "Error: injected: insert failed");
    assert.equal(h.browsers.size, 0, "the browser was released");
    assert.equal((await tenant.openBrowserSessions()).open, 0, "the lease was released");
    await h.manager.open({ name: "f" }, ctx);
    assert.equal(h.browsers.size, 1);
    await h.manager.closeAll("t");
  });

  it("finishes a close a restart interrupted: the lease is released and a 4-hour session is billed $0.48 once", async (t) => {
    const { tenant } = await tenantObject(t);
    const leases = {
      acquire: (sessionId: string, ttlMs: number) => tenant.acquireBrowserSessionLease("agent-c", sessionId, ttlMs),
      release: (sessionId: string) => tenant.releaseBrowserSessionLease("agent-c", sessionId),
    };
    const sql = nodeSqlStorage();
    // Before the restart: the release never comes back (the object is evicted while waiting on it).
    const before = harness({
      sql,
      tenantSessions: { acquire: leases.acquire, release: () => new Promise<void>(() => {}) },
    });
    before.clock.at = 1_000_000;
    await before.manager.open({ name: "c", idleTimeoutSeconds: 1200 }, ctx);
    for (let at = 15 * 60_000; at < SESSION_LIMITS.maxLifetimeMs; at += 15 * 60_000) {
      before.clock.at = 1_000_000 + at;
      await before.manager.snapshot("c", ctx, {});
    }
    before.clock.at = 1_000_000 + SESSION_LIMITS.maxLifetimeMs;
    void before.manager.reap();
    await new Promise((r) => setTimeout(r, 20));
    assert.equal(before.manager.store.get("c")?.status, "closed");
    assert.equal(before.usage.length, 0, "the restart came before the bill");
    assert.equal((await tenant.openBrowserSessions()).open, 1, "the lease is still held");

    // After the restart: a new manager on the same storage, its alarm due.
    const after = harness({ sql, tenantSessions: leases });
    after.clock.at = 1_000_000 + SESSION_LIMITS.maxLifetimeMs + SESSION_LIMITS.pendingBillRetryMs;
    await after.manager.reap();
    await after.manager.reap();
    assert.equal((await tenant.openBrowserSessions()).open, 0, "the lease is gone");
    assert.equal(after.usage.length, 1, "billed once across two recoveries");
    const { usage, bill } = after.usage[0]!;
    assert.equal(usage.browserMsUsed, SESSION_LIMITS.maxLifetimeMs);
    assert.equal(bill.closedBy, "max_lifetime");
    assert.equal(browserCostUsd("chromium", usage.browserMsUsed!, bill.usdPerHour), 0.48);
    // What is left is the reconciliation, which charges nothing.
    const pending = after.manager.store.getPendingBill("c")!;
    assert.equal((pending.input as { releaseOwed?: boolean }).releaseOwed, undefined);
    assert.equal((pending.input as { billedMs?: number }).billedMs, SESSION_LIMITS.maxLifetimeMs);
  });

  it("bills a close that finishes in this object once, even when the alarm runs recovery during its release", async () => {
    let unblock!: () => void;
    const gate = new Promise<void>((r) => (unblock = r));
    const h = harness({ onRelease: () => gate });
    h.clock.at = 1_000_000;
    await h.manager.open({ name: "g" }, ctx);
    h.clock.at += 60 * 60_000;
    const closing = h.manager.close("g", "close");
    await new Promise((r) => setTimeout(r, 10));
    h.clock.at += SESSION_LIMITS.pendingBillRetryMs + 1;
    await h.manager.reap();
    assert.equal(h.usage.length, 0, "recovery leaves an in-progress close alone");
    unblock();
    await closing;
    await h.manager.reap();
    assert.equal(h.usage.length, 1);
    assert.equal(h.usage[0]!.usage.browserMsUsed, 60 * 60_000 + SESSION_LIMITS.pendingBillRetryMs + 1);
  });
});

describe("browser session durability: reap retry policy and run-settled close", () => {
  function alarmStorage(sql: SqlStorage, clock: { now: number }) {
    let alarmAt: number | null = null;
    const storage = {
      sql,
      getAlarm: async () => alarmAt,
      setAlarm: async (at: number | Date) => {
        alarmAt = at instanceof Date ? at.getTime() : at;
      },
      deleteAlarm: async () => {
        alarmAt = null;
      },
    } as unknown as DurableObjectStorage;
    return {
      storage,
      get alarmAt() { return alarmAt; },
      alarmJobs(hooks: { onDrop?: (id: string, failures: number) => void; onRepeatedFailure?: (id: string, failures: number) => void } = {}) {
        return new AlarmJobs(storage, {
          now: () => clock.now,
          onError: () => {},
          onDrop: (job, failures) => hooks.onDrop?.(job.id, failures),
          onRepeatedFailure: (job, failures) => hooks.onRepeatedFailure?.(job.id, failures),
        });
      },
    };
  }

  it("schedules BROWSER_REAP_JOB with retry: 'retry', upgrades legacy best-effort rows, and never drops it after 5 failures", async () => {
    const sql = nodeSqlStorage();
    const clock = { now: Date.now() };
    const drops: Array<{ id: string; failures: number }> = [];
    const repeated: Array<{ id: string; failures: number }> = [];
    const backing = alarmStorage(sql, clock);
    const alarmJobs = backing.alarmJobs({
      onDrop: (id, failures) => drops.push({ id, failures }),
      onRepeatedFailure: (id, failures) => repeated.push({ id, failures }),
    });

    // Simulate a legacy row created before BROWSER_REAP_JOB was promoted from best-effort to retry.
    await alarmJobs.push({ id: BROWSER_REAP_JOB, fn: BROWSER_REAP_JOB, time: clock.now + 60_000, retry: "best-effort" });
    assert.equal(alarmJobs.get(BROWSER_REAP_JOB)?.retry, "best-effort");

    const manager = createBrowserSessionManager({
      env: { VAULT_SECRET: "browser-session-test-vault-secret-32b" } as Env,
      sql,
      alarmJobs,
      getConfig: () => ({ id: "agent-1", tenantId: "t1", key: "k", model: "mock/default", createdAt: 0, updatedAt: 0, browser: { provider: "cdp" } } as unknown as AgentConfig),
      keyScope: () => null,
      cdpEndpoint: async () => ({ url: "ws://127.0.0.1:1" }),
      admitPaidBrowser: async () => {},
      onUsage: () => {},
      usageIdentity: () => null,
      ensureRepo: async () => assert.fail("no repo"),
      onFilesChanged: () => {},
      onRepoCommit: () => {},
    });

    // Insert an open ephemeral session so onRunSettled schedules an immediate reap through engine.ts's scheduleReap.
    manager.store.insert({
      id: "ephem-1",
      provider: "cdp",
      engine: "cdp",
      remoteId: null,
      status: "open",
      ephemeral: true,
      runId: "run_1",
      profile: null,
      emulation: { viewport: { width: 1280, height: 720 }, deviceScaleFactor: 1, mobile: false },
      targetId: null,
      url: null,
      title: null,
      idleMs: 300_000,
      createdAt: clock.now,
      acquiredAt: clock.now,
      lastUsedAt: clock.now,
      closedAt: null,
      closeReason: null,
      sealedState: null,
      snapshot: null,
      cleanup: [],
      refFloor: 0,
      usageIdentity: null,
      usdPerHour: 0,
      activeMs: 0,
      connectedMs: 0,
      connectedSince: null,
    });

    // Trigger scheduleReap via onRunSettled (even after close finishes, armReap schedules BROWSER_REAP_JOB).
    await manager.onRunSettled("run_1");
    const job = alarmJobs.get(BROWSER_REAP_JOB);
    assert.ok(job, "BROWSER_REAP_JOB is scheduled");
    assert.equal(job.retry, "retry", "BROWSER_REAP_JOB must be promoted to retry: 'retry'");

    // Push due now and fail more than BEST_EFFORT_MAX_FAILURES consecutive times: the job must stay and retry.
    await alarmJobs.push({ id: BROWSER_REAP_JOB, fn: BROWSER_REAP_JOB, time: clock.now, retry: job.retry });
    let attempts = 0;
    for (let i = 0; i < BEST_EFFORT_MAX_FAILURES + 2; i++) {
      const due = alarmJobs.dueAt(BROWSER_REAP_JOB)!;
      assert.ok(typeof due === "number", `job still present before attempt ${i + 1}`);
      clock.now = Math.max(clock.now, due);
      alarmJobs.noteAlarmFired();
      await alarmJobs.runDue(async () => {
        attempts++;
        throw new Error(`transient reap failure ${attempts}`);
      });
    }
    assert.equal(attempts, BEST_EFFORT_MAX_FAILURES + 2);
    assert.deepEqual(drops, [], "BROWSER_REAP_JOB must never be dropped on repeated failures");
    assert.deepEqual(repeated, [{ id: BROWSER_REAP_JOB, failures: 5 }]);
    assert.equal(alarmJobs.get(BROWSER_REAP_JOB)?.retry, "retry", "job remains scheduled for retry");
    assert.ok(backing.alarmAt !== null && backing.alarmAt > clock.now, "platform alarm remains armed");

    // Once the transient failure clears, the next attempt runs and succeeds.
    clock.now = alarmJobs.dueAt(BROWSER_REAP_JOB)!;
    alarmJobs.noteAlarmFired();
    let recovered = false;
    await alarmJobs.runDue(async () => {
      recovered = true;
    });
    assert.equal(recovered, true);
  });

  it("AgentDO onRunSettled synchronously persists settled intent, deletes run credentials, and arms immediate BROWSER_REAP_JOB even if waitUntil is dropped", async (t) => {
    const { tenant } = await tenantObject(t);
    const sql = nodeSqlStorage();
    const clock = { now: Date.now() };
    const backing = alarmStorage(sql, clock);
    const kv = new Map<string, unknown>();
    const storage = Object.assign(backing.storage, {
      get: async (k: string) => kv.get(k),
      put: async (k: string, v: unknown) => kv.set(k, v),
      delete: async (k: string) => kv.delete(k),
      list: async () => kv,
      transactionSync<T>(fn: () => T) { return fn(); },
    }) as unknown as DurableObjectStorage;

    // Drop every waitUntil callback to simulate immediate DO eviction right after onRunSettled returns.
    const waitUntils: Promise<unknown>[] = [];
    const state = {
      storage,
      getWebSockets: () => [],
      blockConcurrencyWhile: <T>(fn: () => Promise<T>) => fn(),
      waitUntil: (p: Promise<unknown>) => {
        waitUntils.push(p);
      },
    } as unknown as DurableObjectState;

    const agent = new AgentDO(state, { VAULT_SECRET: "browser-session-test-vault-secret-32b" } as Env);
    const internals = agent as unknown as {
      ensureSql(): void;
      writeConfig(cfg: Record<string, unknown>): void;
      ensurePiEngine(): { host: { onRunSettled?: (runId: string) => void }; browserSessions(): BrowserSessionManager };
      alarmJobs: AlarmJobs;
    };
    internals.ensureSql();
    internals.writeConfig({ id: "agent-e", tenantId: "t1", key: "e", model: "mock/default", createdAt: 0, updatedAt: 0, browser: { provider: "cloudflare", engine: "chromium" } });

    const leases = {
      acquire: (sessionId: string, ttlMs: number) => tenant.acquireBrowserSessionLease("agent-e", sessionId, ttlMs),
      release: (sessionId: string) => tenant.releaseBrowserSessionLease("agent-e", sessionId),
    };
    const opened = harness({ sql, tenantSessions: leases, connectionIdleMs: 50 });
    opened.clock.at = clock.now;
    await opened.manager.putRunCredentials("run_1", [{ source: "run", origin: "https://app.test", headers: { Authorization: "Bearer secret" }, cookies: {} }]);
    await opened.manager.open({ name: "ephem", ephemeral: true, idleTimeoutSeconds: 600 }, { runId: "run_1", callId: "c1" });
    await opened.manager.open({ name: "kept", ephemeral: false, idleTimeoutSeconds: 600 }, { runId: "run_1", callId: "c2" });
    assert.equal((await tenant.openBrowserSessions()).open, 2);
    // Drop the old isolate's in-memory socket timers so they don't keep the test event loop alive.
    opened.browser.dropConnection();

    // Pause fast-path onRunSettled inside waitUntil so only the synchronous work in storage.ts runs before "eviction".
    const engine = internals.ensurePiEngine();
    const mgr = engine.browserSessions();
    mgr.onRunSettled = () => new Promise<void>(() => {});

    // Fire AgentDO's real onRunSettled callback (v2/worker/src/agent/storage.ts).
    engine.host.onRunSettled?.("run_1");

    // Synchronously (before waitUntil completes), SQLite already holds the durable intent and the reap job.
    assert.ok(mgr.store.get("ephem")?.runSettledAt !== null && mgr.store.get("ephem")?.runSettledAt !== undefined, "ephemeral session marked settled synchronously");
    assert.equal(mgr.store.get("kept")?.runSettledAt, null, "non-ephemeral session is untouched");
    assert.equal(mgr.store.getRunCredentials("run_1"), null, "run credentials deleted synchronously");
    const reapJob = internals.alarmJobs.get(BROWSER_REAP_JOB);
    assert.ok(reapJob, "BROWSER_REAP_JOB persisted synchronously");
    assert.equal(reapJob.retry, "retry");
    assert.ok(reapJob.time <= Date.now() + 1_000, `expected immediate reap time, got ${reapJob.time}`);
    // Let rearm's storage.setAlarm settle, then verify platform alarm was armed immediately (not waiting 600s idleMs).
    await new Promise((r) => setTimeout(r, 10));
    assert.ok(backing.alarmAt !== null && backing.alarmAt <= Date.now() + 5_000, `expected immediate platform alarm, got ${backing.alarmAt}`);

    // Simulate DO restart: a brand-new manager on the same SQLite runs reap() 5 seconds later (595s BEFORE idleMs!).
    const afterRestart = harness({ sql, tenantSessions: leases });
    afterRestart.clock.at = clock.now + 5_000;
    const nextDue = await afterRestart.manager.reap();

    assert.equal(afterRestart.manager.store.get("ephem")?.status, "closed");
    assert.equal(afterRestart.manager.store.get("ephem")?.closeReason, "run_ended");
    assert.equal(afterRestart.manager.store.get("kept")?.status, "open", "persistent session stays open");
    assert.equal((await tenant.openBrowserSessions()).open, 1, "ephemeral Chromium tenant lease freed immediately");
    assert.equal(afterRestart.usage.length, 1, "ephemeral session billed once at reap");
    assert.equal(afterRestart.usage[0]!.bill.closedBy, "run_end");
    assert.equal(afterRestart.usage[0]!.usage.browserMsUsed, 5_000, "billed only 5s, not 600s idle timeout");
    assert.ok(nextDue !== null && nextDue > clock.now + 5_000, "next due advances to reconciliation / persistent idle");
    assert.ok(waitUntils.length > 0);
    await afterRestart.manager.closeAll("t");
  });

  it("reap retries closing a settled ephemeral session when close fails transiently, and never double-bills concurrent close + reap", async () => {
    const sql = nodeSqlStorage();
    const reaps: number[] = [];
    const h = harness({ sql, scheduleReap: async (at) => void reaps.push(at) });
    h.clock.at = 1_000_000;
    await h.manager.open({ name: "retry-me", ephemeral: true, idleTimeoutSeconds: 600 }, ctx);
    await h.manager.putRunCredentials("run_1", [{ source: "run", origin: "https://app.test", headers: { Authorization: "Bearer x" }, cookies: {} }]);

    // Mark settled (as onRunSettled does synchronously) without running fast-path close.
    h.clock.at = 1_005_000;
    assert.equal(h.manager.markRunSettled("run_1"), true);
    assert.equal(h.manager.store.getRunCredentials("run_1"), null);
    assert.equal(h.manager.store.nextDueAt(SESSION_LIMITS.maxLifetimeMs), 1_005_000, "nextDueAt reflects immediate settled close");

    // Inject a transient close failure during the first reap: the session stays open and nextDueAt stays due for retry.
    const origClose = h.manager.close.bind(h.manager);
    let failOnce = true;
    h.manager.close = async (id, reason, opts) => {
      if (failOnce) {
        failOnce = false;
        throw new Error("injected transient close failure");
      }
      return origClose(id, reason, opts);
    };
    const retryDue = await h.manager.reap();
    assert.equal(h.manager.store.get("retry-me")?.status, "open");
    assert.equal(retryDue, 1_005_000, "reap keeps session due for immediate retry after close failure");

    // Next reap succeeds, closes with run_ended, and bills once.
    h.clock.at = 1_006_000;
    await h.manager.reap();
    assert.equal(h.manager.store.get("retry-me")?.status, "closed");
    assert.equal(h.manager.store.get("retry-me")?.closeReason, "run_ended");
    assert.equal(h.usage.length, 1);
    assert.equal(h.usage[0]!.usage.browserMsUsed, 6_000);

    // Concurrent onRunSettled fast path + reap() on an ephemeral session with a profile closes and bills ONCE.
    let releaseProfileGate!: () => void;
    const profileGate = new Promise<void>((r) => (releaseProfileGate = r));
    const h2 = harness();
    h2.clock.at = 2_000_000;
    await h2.manager.open({ name: "race", ephemeral: true, profile: "p", idleTimeoutSeconds: 600 }, ctx);
    h2.clock.at = 2_004_000;
    const origWrite = (h2.manager as unknown as { writeProfile: (...a: unknown[]) => Promise<void> }).writeProfile.bind(h2.manager);
    (h2.manager as unknown as { writeProfile: (...a: unknown[]) => Promise<void> }).writeProfile = async (...a: unknown[]) => {
      await profileGate;
      return origWrite(...a);
    };
    const fastPath = h2.manager.onRunSettled("run_1");
    await new Promise((r) => setTimeout(r, 10));
    // Alarm fires reap() while fast-path close is still awaiting profile save.
    const reapWhileClosing = h2.manager.reap();
    await new Promise((r) => setTimeout(r, 10));
    releaseProfileGate();
    await Promise.all([fastPath, reapWhileClosing]);
    assert.equal(h2.manager.store.get("race")?.status, "closed");
    assert.equal(h2.usage.length, 1, "concurrent fast-path close and reap bill the session once");
    assert.equal(h2.usage[0]!.bill.closedBy, "run_end");
  });
});
