import assert from "node:assert/strict";
import { describe, it } from "node:test";
import type { BrowserUsage } from "../worker/src/browser.ts";
import { exactOrigin, parseRunBrowserCredentials, validateCredentialRecordUpsert, type OriginCredential } from "../worker/src/browser-session/origin-credentials.ts";
import type { SessionDriver } from "../worker/src/browser-session/drivers.ts";
import { kitesurfDriver } from "../worker/src/browser-session/drivers.ts";
import { BrowserSessionManager, SESSION_LIMITS, diffSnapshot, type ActionContext, type BrowserSessionSettings, type SessionBill } from "../worker/src/browser-session/manager.ts";
import { pageCall, pageOpOf, seedStorageScript } from "../worker/src/browser-session/page-helper.ts";
import { Redactor } from "../worker/src/browser-session/redact.ts";
import { executeSessionTool, formatOutcome } from "../worker/src/browser-session/tools.ts";
import { codemodeTimeoutOf, createCodemodeAttachOutputExtension, createCodemodeAttachmentsExtension, memoryAttachmentStore } from "../worker/src/pi/codemode-attachments.ts";
import { FakeBrowser, type FakePage } from "./helpers/fake-browser.ts";
import { FAKE_CDP_PNG_BASE64 } from "./helpers/fake-cdp.ts";
import { nodeSqlStorage } from "./helpers/node-sql.ts";

const PAGES: Record<string, FakePage> = {
  "https://app.test/login": {
    title: "Log in",
    text: "Please log in",
    console: ["login page ready token=eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0NTYifQ.abcdefghijklmnop"],
    elements: [
      { role: "textbox", name: "Name", ref: true, type: "text" },
      { role: "textbox", name: "Password", ref: true, type: "password" },
      { role: "checkbox", name: "Remember me", ref: true, type: "checkbox" },
      { role: "combobox", name: "Plan", ref: true, type: "select", options: ["free", "pro"] },
      { role: "button", name: "Log in", ref: true, onClick: { submit: "https://app.test/home" } },
      { role: "button", name: "Delete account", ref: true, onClick: { dialog: { type: "confirm", message: "Really delete?" } } },
      { role: "link", name: "Docs", ref: true, href: "https://app.test/docs", onClick: { navigate: "https://app.test/docs" } },
      { role: "button", name: "Hidden behind banner", ref: true, covered: true },
      { role: "button", name: "Upload", ref: true, type: "file" },
      { role: "link", name: "Report", ref: true, href: "https://app.test/report.csv" },
    ],
  },
  "https://app.test/docs": { title: "Docs", text: "Read the docs", elements: [{ role: "link", name: "Back to login", ref: true, onClick: { navigate: "https://app.test/login" } }] },
  "https://app.test/to-metadata": { title: "", elements: [], redirect: "http://169.254.169.254/latest/meta-data" },
  "https://app.test/redirect-off": { title: "", elements: [], redirect: "https://other.test/landing" },
  "https://other.test/landing": { title: "Other", text: "Off origin", elements: [] },
};

interface Harness {
  manager: BrowserSessionManager;
  browser: FakeBrowser;
  usage: Array<{ usage: BrowserUsage; ref: string; runId: string | null; bill: SessionBill }>;
  settings: BrowserSessionSettings;
  files: Map<string, string>;
  records: Map<string, OriginCredential>;
  /** `at` fixes the clock (exact billed times); otherwise it is real time plus `skew`. */
  clock: { skew: number; at?: number };
  releases: string[];
  reaps: number[];
  recorded: { times: { startTime?: number; endTime?: number } | null };
}

function harness(opts: { persistent?: boolean; engine?: "chromium" | "kitesurf" | "cdp"; unsupported?: string[]; settings?: Partial<BrowserSessionSettings>; connectionIdleMs?: number } = {}): Harness {
  const engine = opts.engine ?? "chromium";
  const persistent = opts.persistent ?? engine === "chromium";
  const browser = new FakeBrowser({ pages: structuredClone(PAGES), persistent, unsupported: opts.unsupported ?? (engine === "kitesurf" ? ["Cloudflare.getLiveView"] : []) });
  const usage: Harness["usage"] = [];
  const settings: BrowserSessionSettings = { provider: engine === "cdp" ? "cdp" : "cloudflare", ...(engine !== "cdp" ? { engine } : {}), ...opts.settings };
  const files = new Map<string, string>([["fixtures/cv.pdf", Buffer.from("%PDF-1.4 fake").toString("base64")]]);
  const records = new Map<string, OriginCredential>();
  const clock: Harness["clock"] = { skew: 0 };
  const releases: string[] = [];
  const reaps: number[] = [];
  const recorded: Harness["recorded"] = { times: null };
  let remote = 0;
  const driver = (provider: SessionDriver["provider"], eng: string): SessionDriver => ({
    provider,
    engine: eng as SessionDriver["engine"],
    billing: provider === "cdp" ? "tenant" : "platform",
    persistent,
    liveView: eng === "chromium",
    acquire: async () => (eng === "chromium" ? `remote-${++remote}` : null),
    connect: async () => browser.socket(),
    release: async (id) => void releases.push(String(id)),
    recordedTimes: async () => recorded.times,
  });
  const manager = new BrowserSessionManager({
    sql: nodeSqlStorage(),
    env: { VAULT_SECRET: "browser-session-test-vault-secret-32b", BROWSER: undefined as never },
    now: () => clock.at ?? Date.now() + clock.skew,
    settings: () => settings,
    driver: async (provider, eng) => driver(provider, eng),
    credentialRecord: async (name) => records.get(name) ?? null,
    onUsage: (u, ref, bill) => void usage.push({ usage: u, ref, runId: bill.runId, bill }),
    // A run named `anon_*` has no actor: its sessions keep no event identity.
    usageIdentity: (runId) => (runId && !runId.startsWith("anon_") ? { actor: `actor-of-${runId}`, context: { thread: "t1" } } : null),
    scheduleReap: async (at) => void reaps.push(at),
    readWorkspaceFile: async (path) => {
      const b64 = files.get(path);
      if (!b64) throw new Error(`no file ${path}`);
      return { name: path.split("/").pop()!, base64: b64, size: Buffer.from(b64, "base64").length };
    },
    writeWorkspaceFile: async (path, b64) => {
      files.set(path, b64);
      return path;
    },
    ...(opts.connectionIdleMs !== undefined ? { connectionIdleMs: opts.connectionIdleMs } : {}),
  });
  return { manager, browser, usage, settings, files, records, clock, releases, reaps, recorded };
}

const ctx: ActionContext = { runId: "run_1", callId: "call_1" };

async function code(p: Promise<unknown>): Promise<string> {
  try {
    await p;
  } catch (err) {
    return (err as { code?: string }).code ?? String(err);
  }
  return "no error";
}

/** A bill without its measured idle time (checked to be a number), for exact comparisons. */
function bare(bill: SessionBill): Omit<SessionBill, "idleMs"> {
  const { idleMs, instanceId, ...rest } = bill;
  assert.ok(instanceId);
  assert.equal(typeof idleMs, "number");
  assert.ok(idleMs >= 0);
  return rest;
}

function refOf(text: string, name: string): string {
  const line = text.split("\n").find((l) => l.includes(`"${name}"`) && l.includes("ref="));
  assert.ok(line, `no ref for ${name} in:\n${text}`);
  return /ref=(e\d+)/.exec(line)![1]!;
}

describe("browser sessions: lifecycle", () => {
  it("opens with a start URL, snapshots with refs, closes, and bills the session's measured time at its close", async () => {
    const h = harness();
    h.clock.at = 1_000_000;
    const opened = await h.manager.open({ url: "https://app.test/login", viewport: { width: 1024, height: 700 } }, ctx);
    assert.match(opened.summary, /Opened browser session/);
    assert.equal(opened.session.engine, "chromium");
    assert.equal(opened.snapshot?.mode, "full");
    assert.match(opened.snapshot!.text, /textbox "Name" \[ref=e1\]/);
    // The viewport is applied to the tab.
    const emu = h.browser.commands.filter((c) => c.method === "Emulation.setDeviceMetricsOverride");
    assert.deepEqual(emu.at(-1)?.params, { width: 1024, height: 700, deviceScaleFactor: 1, mobile: false });
    const list = h.manager.list();
    assert.equal(list.sessions.length, 1);
    assert.equal(list.sessions[0]!.status, "open");

    h.clock.at = 1_060_000;
    const closed = await executeSessionTool(h.manager, "browser_close", {}, ctx);
    assert.match((closed.content[0] as { text: string }).text, /Closed browser session/);
    assert.equal(h.releases.length, 1);
    assert.deepEqual(h.usage.map((u) => u.usage), [{ provider: "cloudflare", billing: "platform", engine: "chromium", browserMsUsed: 60_000 }]);
    assert.equal(await code(h.manager.snapshot(opened.session.id, ctx, {})), "browser_session_closed");
  });

  it("bills at close, in the closing run, without waiting for Browser Run's recorded end time", async () => {
    const h = harness();
    h.clock.at = 5_000_000;
    const o = await h.manager.open({}, ctx);
    h.clock.at = 5_002_138;
    // Browser Run has not recorded the end yet (it reports it minutes later in production).
    await h.manager.closeByTool(o.session.id, {}, "run_1");
    assert.deepEqual(h.usage.map((u) => [u.ref, u.runId, u.usage.browserMsUsed]), [[`session:${o.session.id}`, "run_1", 2_138]]);
  });

  it("never bills more than a session's 4-hour lifetime or less than nothing, whatever its timestamps say", async () => {
    const h = harness({ settings: { maxSessions: 4 } });
    h.clock.at = 20_000_000;
    await h.manager.open({ name: "ancient" }, ctx);
    await h.manager.open({ name: "future" }, ctx);
    // A bad timestamp: an acquire time at the epoch, and one after the close.
    (h.manager.store as unknown as { sql: SqlStorage }).sql.exec("UPDATE browser_sessions SET acquired_at = 1 WHERE id = 'ancient'");
    (h.manager.store as unknown as { sql: SqlStorage }).sql.exec("UPDATE browser_sessions SET acquired_at = 30000000 WHERE id = 'future'");
    h.clock.at = 20_010_000;
    const logs: string[] = [];
    const { warn } = console;
    console.warn = (line: unknown) => void logs.push(String(line));
    try {
      await h.manager.closeByTool("ancient", {}, "run_1");
      await h.manager.closeByTool("future", {}, "run_1");
    } finally {
      console.warn = warn;
    }
    assert.deepEqual(h.usage.map((u) => [u.ref, u.usage.browserMsUsed]), [["session:ancient", SESSION_LIMITS.maxLifetimeMs], ["session:future", 0]]);
    const clamped = logs.map((l) => JSON.parse(l) as Record<string, unknown>).filter((e) => e.event === "browser_session_ms_clamped");
    assert.deepEqual(clamped.map((e) => [e.sessionId, e.measuredMs, e.billedMs]), [["ancient", 20_009_999, SESSION_LIMITS.maxLifetimeMs], ["future", -9_990_000, 0]]);
  });

  it("reconciles with Browser Run's recorded time later and never charges again", async () => {
    /** Closes one session at 10 s measured, then runs the reconcile alarm until nothing is pending. */
    const reconcile = async (reportAfter: number | null) => {
      const h = harness();
      h.clock.at = 5_000_000;
      await h.manager.open({ name: "s" }, ctx);
      h.clock.at = 5_010_000;
      await h.manager.closeByTool("s", {}, "run_1");
      assert.equal(h.usage.length, 1, "billed at its close");
      const logs: string[] = [];
      const { log, warn } = console;
      console.log = (line: unknown) => void logs.push(String(line));
      console.warn = (line: unknown) => void logs.push(String(line));
      try {
        for (let i = 0; i < SESSION_LIMITS.pendingBillAttempts + 2; i++) {
          // Browser Run's record, a little longer than camelRun measured, appears after `reportAfter` attempts.
          if (reportAfter !== null && i >= reportAfter) h.recorded.times = { startTime: 1_000, endTime: 11_400 };
          h.clock.at += SESSION_LIMITS.pendingBillRetryMs * (i + 1);
          await h.manager.reap();
        }
        await h.manager.closeAll("agent_deleted");
      } finally {
        console.log = log;
        console.warn = warn;
      }
      assert.equal(h.usage.length, 1, "a late Browser Run record charges nothing more");
      assert.equal(h.usage[0]!.usage.browserMsUsed, 10_000);
      assert.deepEqual(h.manager.store.duePendingBills(Number.MAX_SAFE_INTEGER), [], "nothing is left to reconcile");
      return logs.flatMap((l) => { try { return [JSON.parse(l) as Record<string, unknown>]; } catch { return []; } })
        .filter((e) => typeof e.event === "string" && /^browser_session_(un)?reconciled$/.test(e.event));
    };
    assert.deepEqual(await reconcile(2), [{ event: "browser_session_reconciled", sessionId: "s", engine: "chromium", billedMs: 10_000, recordedMs: 10_400, deltaMs: 400 }]);
    const never = await reconcile(null);
    assert.deepEqual(never.map((e) => [e.event, e.billedMs]), [["browser_session_unreconciled", 10_000]]);
  });

  it("caps open sessions per agent with a clear error, and names sessions", async () => {
    const h = harness({ settings: { maxSessions: 2 } });
    await h.manager.open({ name: "a" }, ctx);
    await h.manager.open({ name: "b" }, ctx);
    assert.equal(await code(h.manager.open({ name: "c" }, ctx)), "browser_session_limit");
    assert.equal(await code(h.manager.open({ name: "a" }, ctx)), "browser_session_exists");
    assert.equal(await code(h.manager.snapshot(undefined, ctx, {})), "browser_session_required");
    await h.manager.closeAll("test");
  });

  it("keeps sessions across runs by default, closes opt-in ephemeral ones at run end, and reaps idle ones as the agent's own bill", async () => {
    const h = harness();
    h.clock.at = 1_000_000;
    await h.manager.open({ name: "temp", ephemeral: true }, ctx);
    await h.manager.open({ name: "kept", idleTimeoutSeconds: 60 }, ctx);
    assert.equal(h.manager.store.get("kept")?.ephemeral, false, "ephemeral defaults to false");
    h.clock.at = 1_030_000;
    await h.manager.onRunSettled("run_1");
    assert.deepEqual(h.manager.store.listOpen().map((s) => s.id), ["kept"]);
    // The next run (a chat's next message) finds the session still open.
    const next = await h.manager.snapshot("kept", { runId: "run_2", callId: "c2" }, {});
    assert.equal(next.session.id, "kept");
    h.clock.at = 1_030_000 + 61_000;
    await h.manager.reap();
    assert.deepEqual(h.manager.store.listOpen(), []);
    assert.equal(h.manager.store.get("kept")?.closeReason, "idle_timeout");
    assert.ok(h.reaps.length > 0, "the reap alarm is armed");
    // Closed outside a run (run end, idle reaper): billed with no run, as the agent's own settlement.
    assert.deepEqual(h.usage.map((u) => u.runId), [null, null]);
    assert.deepEqual(h.usage.map((u) => [u.ref, u.usage.browserMsUsed]), [["session:temp", 30_000], ["session:kept", 91_000]]);
  });

  it("bills an explicit browser_close to the run it was called in", async () => {
    const h = harness();
    h.clock.at = 1_000_000;
    await h.manager.open({}, ctx);
    h.clock.at = 1_005_000;
    await executeSessionTool(h.manager, "browser_close", {}, { runId: "run_7", callId: "c" });
    assert.deepEqual(h.usage.map((u) => [u.runId, u.usage.browserMsUsed]), [["run_7", 5_000]]);
  });

  it("keeps the opening run's event identity on the session and says how it closed, wherever it closes", async () => {
    const h = harness({ settings: { maxSessions: 4 } });
    h.recorded.times = { startTime: 1_000, endTime: 11_000 };
    await h.manager.open({ name: "later", idleTimeoutSeconds: 60 }, ctx);
    await h.manager.open({ name: "temp", ephemeral: true }, ctx);
    await h.manager.open({ name: "idle", idleTimeoutSeconds: 30 }, ctx);
    await h.manager.open({ name: "deleted", idleTimeoutSeconds: 600 }, ctx);
    assert.deepEqual(h.manager.store.get("later")?.usageIdentity, { actor: "actor-of-run_1", context: { thread: "t1" } });
    await h.manager.onRunSettled("run_1");
    // A later run uses (and closes) the session: the identity is still the opening run's.
    await h.manager.snapshot("later", { runId: "run_2", callId: "c2" }, {});
    await executeSessionTool(h.manager, "browser_close", { session: "later" }, { runId: "run_2", callId: "c3" });
    h.clock.skew = 31_000;
    await h.manager.reap();
    await h.manager.closeAll("agent_deleted");
    const bills = Object.fromEntries(h.usage.map((u) => [u.ref, bare(u.bill)]));
    const identity = { actor: "actor-of-run_1", context: { thread: "t1" } };
    const usdPerHour = 0.12;
    assert.deepEqual(bills, {
      "session:temp": { runId: null, ownerRunId: "run_1", identity, closedBy: "run_end", usdPerHour },
      "session:later": { runId: "run_2", ownerRunId: "run_1", identity, closedBy: "close", usdPerHour },
      "session:idle": { runId: null, ownerRunId: "run_1", identity, closedBy: "idle", usdPerHour },
      "session:deleted": { runId: null, ownerRunId: "run_1", identity, closedBy: "agent_delete", usdPerHour },
    });
    assert.equal(h.usage.length, 4, "each session is billed once");
  });

  it("bills an idle-reaped session at its close with the opening run's identity, once, whatever Browser Run reports later", async () => {
    const h = harness();
    h.clock.at = 1_000_000;
    await h.manager.open({ name: "w", idleTimeoutSeconds: 30 }, ctx);
    h.clock.at = 1_031_000;
    await h.manager.reap();
    assert.equal(h.usage.length, 1, "billed when the reaper closed it");
    h.recorded.times = { startTime: 1_000, endTime: 21_000 };
    h.clock.at += 60_000;
    await h.manager.reap();
    await h.manager.reap();
    await h.manager.closeAll("agent_deleted");
    assert.equal(h.usage.length, 1);
    assert.equal(h.usage[0]!.usage.browserMsUsed, 31_000);
    assert.deepEqual(bare(h.usage[0]!.bill), { runId: null, ownerRunId: "run_1", identity: { actor: "actor-of-run_1", context: { thread: "t1" } }, closedBy: "idle", usdPerHour: 0.12 });
  });

  it("keeps no event identity for a session opened by a run without an actor", async () => {
    const h = harness({ engine: "cdp" });
    await h.manager.open({ name: "anon" }, { runId: "anon_1", callId: "c" });
    assert.equal(h.manager.store.get("anon")?.usageIdentity, null);
    await h.manager.closeByTool("anon", {}, "anon_1");
    assert.deepEqual(h.usage.map((u) => bare(u.bill)), [{ runId: "anon_1", ownerRunId: "anon_1", identity: null, closedBy: "close", usdPerHour: 0 }]);
  });

  it("refuses an engine switch on a cdp browser and never picks another engine", async () => {
    const h = harness({ engine: "cdp" });
    assert.equal(await code(h.manager.open({ engine: "chromium" }, ctx)), "browser_engine_unsupported");
    const o = await h.manager.open({ url: "https://app.test/login" }, ctx);
    assert.equal(o.session.engine, "cdp");
    await h.manager.closeAll("t");
    assert.equal(h.usage[0]!.usage.billing, "tenant");
  });

  it("reports Kitesurf sessions as unavailable without the Browser Run API token (no fallback to Chromium)", () => {
    assert.throws(() => kitesurfDriver({ VAULT_SECRET: "x", BROWSER: undefined as never }), (err: { code?: string; message?: string }) => {
      assert.equal(err.code, "browser_engine_unsupported");
      assert.match(err.message ?? "", /engine: "chromium"/);
      return true;
    });
  });
});

describe("browser sessions: actions", () => {
  it("types, fills, checks, selects, submits with Enter, waits, and returns diffs and full snapshots", async () => {
    const h = harness();
    const o = await h.manager.open({ url: "https://app.test/login" }, ctx);
    const snap = o.snapshot!.text;
    const typed = await h.manager.type(undefined, ctx, { ref: refOf(snap, "Name"), text: "Ada" });
    assert.match(typed.summary, /Typed 3 character/);
    assert.equal(typed.snapshot?.mode, "diff");
    assert.match(typed.snapshot!.text, /\+ - textbox "Name" \[ref=e1\]: "Ada"/);
    const filled = await h.manager.fill(undefined, ctx, { fields: [{ ref: refOf(snap, "Password"), value: "hunter2" }, { ref: refOf(snap, "Remember me"), value: true }] });
    assert.match(filled.summary, /Filled 2 field/);
    assert.match(filled.snapshot!.text, /"••••"/);
    assert.doesNotMatch(JSON.stringify(filled), /hunter2/);
    const sel = await h.manager.select(undefined, ctx, { ref: refOf(snap, "Plan"), values: ["pro"] });
    assert.match(sel.summary, /Selected \["pro"\]/);
    assert.equal(await code(h.manager.select(undefined, ctx, { ref: refOf(snap, "Plan"), values: ["gold"] })), "browser_option_not_found");
    const pressed = await h.manager.press(undefined, ctx, { key: "Enter", ref: refOf(snap, "Name") });
    assert.equal(pressed.snapshot?.mode, "full", "a navigation returns the new page's full snapshot");
    assert.match(pressed.session.url ?? "", /home\?name=Ada/);
    const waited = await h.manager.wait(undefined, ctx, { text: "Thanks Ada", timeoutMs: 2_000 });
    assert.match(waited.summary, /Waited until text held/);
    assert.equal(await code(h.manager.wait(undefined, ctx, { text: "never there", timeoutMs: 600 })), "browser_wait_timeout");
    await h.manager.closeAll("t");
  });

  it("answers a stale ref with browser_stale_ref, never another element", async () => {
    const h = harness();
    const o = await h.manager.open({ url: "https://app.test/login" }, ctx);
    const docs = refOf(o.snapshot!.text, "Docs");
    const name = refOf(o.snapshot!.text, "Name");
    const nav = await h.manager.click(undefined, ctx, { ref: docs });
    assert.match(nav.session.url ?? "", /docs/);
    // The docs page numbers its refs after the login page's, so the old ref cannot name its link.
    const back = refOf(nav.snapshot!.text, "Back to login");
    assert.notEqual(back, name);
    const err = await h.manager.click(undefined, ctx, { ref: name }).catch((e: Error & { code?: string }) => e);
    assert.equal((err as { code?: string }).code, "browser_stale_ref");
    assert.match((err as Error).message, /browser_snapshot/);
    await h.manager.closeAll("t");
  });

  it("refuses to click a covered element unless forced", async () => {
    const h = harness();
    const o = await h.manager.open({ url: "https://app.test/login" }, ctx);
    const ref = refOf(o.snapshot!.text, "Hidden behind banner");
    assert.equal(await code(h.manager.click(undefined, ctx, { ref })), "browser_element_obscured");
    const forced = await h.manager.click(undefined, ctx, { ref, force: true });
    assert.match(forced.summary, /Clicked/);
    await h.manager.closeAll("t");
  });

  it("reports an open dialog and answers it with browser_dialog", async () => {
    const h = harness();
    const o = await h.manager.open({ url: "https://app.test/login" }, ctx);
    const clicked = await h.manager.click(undefined, ctx, { ref: refOf(o.snapshot!.text, "Delete account") });
    assert.equal(clicked.session.dialog?.type, "confirm");
    assert.ok(clicked.notes.some((n) => /confirm dialog is open: "Really delete\?"/.test(n)));
    const answered = await h.manager.dialog(undefined, ctx, { accept: false });
    assert.match(answered.summary, /Dismissed the confirm dialog/);
    assert.equal(await code(h.manager.dialog(undefined, ctx, { accept: true })), "browser_no_dialog");
    await h.manager.closeAll("t");
  });

  it("navigates back, forward and reload; opens, selects and closes tabs", async () => {
    const h = harness();
    await h.manager.open({ url: "https://app.test/login" }, ctx);
    await h.manager.navigate(undefined, ctx, { url: "https://app.test/docs" });
    const back = await h.manager.history(undefined, ctx, { direction: "back" });
    assert.match(back.session.url ?? "", /login/);
    const fwd = await h.manager.history(undefined, ctx, { direction: "forward" });
    assert.match(fwd.session.url ?? "", /docs/);
    await h.manager.history(undefined, ctx, { direction: "reload" });
    const newTab = await h.manager.tabs(undefined, ctx, { action: "new", url: "https://app.test/login" });
    assert.deepEqual(newTab.session.tab, { index: 2, count: 2 });
    const list = await h.manager.tabs(undefined, ctx, { action: "list" });
    assert.match(list.body ?? "", /2\. \(current\) "Log in"/);
    const sel = await h.manager.tabs(undefined, ctx, { action: "select", index: 1 });
    assert.match(sel.session.url ?? "", /docs/);
    const closed = await h.manager.tabs(undefined, ctx, { action: "close", index: 2 });
    assert.match(closed.summary, /Closed tab 2/);
    // Every attached tab got the session's viewport.
    const sids = new Set(h.browser.commands.filter((c) => c.method === "Target.attachToTarget").length > 0 ? h.browser.commands.filter((c) => c.method === "Emulation.setDeviceMetricsOverride").map((c) => c.sessionId) : []);
    assert.ok(sids.size >= 2);
    await h.manager.closeAll("t");
  });

  it("extracts text, markdown and html; screenshots as an image; console and network redacted", async () => {
    const h = harness();
    const o = await h.manager.open({ url: "https://app.test/login" }, ctx);
    const md = await h.manager.extract(undefined, ctx, { format: "markdown" });
    assert.match(md.body ?? "", /^# Log in/);
    const el = await h.manager.extract(undefined, ctx, { format: "markdown", ref: refOf(o.snapshot!.text, "Docs") });
    assert.equal(el.body, "**Docs**");
    const text = await h.manager.extract(undefined, ctx, { format: "text", maxChars: 200, offset: 0 });
    assert.match(text.body ?? "", /Please log in/);
    const shot = await h.manager.screenshot(undefined, ctx, { path: "shots/login.png" });
    assert.equal(shot.image?.mimeType, "image/png");
    assert.equal(shot.image?.base64, FAKE_CDP_PNG_BASE64);
    assert.equal(h.files.get("shots/login.png"), FAKE_CDP_PNG_BASE64);
    const formatted = formatOutcome(shot);
    assert.equal(formatted.content[1]?.type, "image");
    assert.match((formatted.content[0] as { text: string }).text, /engine chromium/);
    const consoleOut = await h.manager.console(undefined, ctx, {});
    assert.match(consoleOut.body ?? "", /login page ready token=\*\*\*/);
    assert.doesNotMatch(consoleOut.body ?? "", /eyJhbGci/);
    const net = await h.manager.network(undefined, ctx, { includeHeaders: true });
    assert.match(net.body ?? "", /GET https:\/\/app\.test\/login Document -> 200/);
    assert.match(net.body ?? "", /"Authorization":"\*\*\*"/);
    assert.doesNotMatch(net.body ?? "", /page-secret-token/);
    await h.manager.closeAll("t");
  });

  it("uploads workspace files, downloads into the workspace, and scrolls", async () => {
    const h = harness();
    const o = await h.manager.open({ url: "https://app.test/login" }, ctx);
    const up = await h.manager.upload(undefined, ctx, { ref: refOf(o.snapshot!.text, "Upload"), paths: ["fixtures/cv.pdf"] });
    assert.match(up.summary, /Attached cv\.pdf \(13 bytes\)/);
    assert.equal(await code(h.manager.upload(undefined, ctx, { ref: refOf(o.snapshot!.text, "Name"), paths: ["fixtures/cv.pdf"] })), "browser_element_not_file_input");
    const down = await h.manager.download(undefined, ctx, { ref: refOf(o.snapshot!.text, "Report"), path: "downloads/report.csv" });
    assert.match(down.summary, /Downloaded 6 bytes \(text\/csv, report\.csv\) to downloads\/report\.csv/);
    assert.ok(h.files.has("downloads/report.csv"));
    const sc = await h.manager.scroll(undefined, ctx, { direction: "down", amount: 400 });
    assert.match(sc.summary, /Scrolled down from y=0 to y=400/);
    await h.manager.closeAll("t");
  });

  it("gates browser_evaluate: off on the platform browser unless enabled", async () => {
    const h = harness();
    await h.manager.open({ url: "https://app.test/login" }, ctx);
    assert.equal(await code(h.manager.evaluate(undefined, ctx, { expression: "1+1" })), "browser_evaluate_disabled");
    h.settings.evaluate = true;
    const ev = await h.manager.evaluate(undefined, ctx, { expression: "document.title" });
    assert.match(ev.body ?? "", /evaluated: document\.title secret-in-page \*\*\*/);
    await h.manager.closeAll("t");
    const cdp = harness({ engine: "cdp" });
    assert.equal(cdp.manager.evaluateAllowed(), true, "the account's own browser allows evaluate by default");
  });
});

describe("browser sessions: reconnect, engines, profiles, credentials, SSRF", () => {
  it("resumes a persistent (Chromium) browser after a lost connection and sets the viewport again", async () => {
    const h = harness();
    const o = await h.manager.open({ url: "https://app.test/login", viewport: { width: 900, height: 600 } }, ctx);
    await h.manager.type(undefined, ctx, { ref: refOf(o.snapshot!.text, "Name"), text: "Grace" });
    const before = h.browser.connections;
    h.browser.dropConnection();
    await new Promise((r) => setTimeout(r, 10));
    const snap = await h.manager.snapshot(undefined, ctx, {});
    assert.equal(h.browser.connections, before + 1);
    assert.ok(snap.notes.some((n) => /resumed/.test(n)));
    assert.match(snap.body ?? "", /"Grace"/, "page state survived the reconnect");
    const conn = h.browser.connections;
    const vp = h.browser.commands.filter((c) => c.conn === conn && c.method === "Emulation.setDeviceMetricsOverride");
    assert.deepEqual(vp[0]?.params, { width: 900, height: 600, deviceScaleFactor: 1, mobile: false });
    await h.manager.closeAll("t");
  });

  it("rebuilds a Kitesurf session from its saved cookies and URL, and says the old refs are gone", async () => {
    const h = harness({ engine: "kitesurf" });
    const o = await h.manager.open({ url: "https://app.test/login" }, ctx);
    assert.equal(o.session.engine, "kitesurf");
    h.browser.cookies.push({ name: "sid", value: "abc", domain: "app.test", path: "/", secure: true, httpOnly: true });
    const name = refOf(o.snapshot!.text, "Name");
    await h.manager.type(undefined, ctx, { ref: name, text: "x" });
    h.browser.dropConnection();
    await new Promise((r) => setTimeout(r, 10));
    const after = await h.manager.snapshot(undefined, ctx, {});
    assert.ok(after.notes.some((n) => /rebuilt/.test(n) && /Kitesurf/.test(n)), after.notes.join("\n"));
    assert.match(after.session.url ?? "", /app\.test\/login/);
    assert.ok(h.browser.cookies.some((c) => c.name === "sid" && c.value === "abc"), "cookies restored into the new browser");
    assert.equal(await code(h.manager.liveView(undefined, ctx, {})), "browser_engine_unsupported");
    await h.manager.closeAll("t");
  });

  it("closes an idle Kitesurf socket (no pings) and rebuilds the session, tabs included, on the next call", async () => {
    const h = harness({ engine: "kitesurf", connectionIdleMs: 150 });
    const o = await h.manager.open({ url: "https://app.test/login" }, ctx);
    await h.manager.tabs(undefined, ctx, { action: "new", url: "https://app.test/docs" });
    await h.manager.tabs(undefined, ctx, { action: "select", index: 1 });
    h.browser.cookies.push({ name: "sid", value: "k1", domain: "app.test", path: "/", secure: true, httpOnly: true });
    await h.manager.type(undefined, ctx, { ref: refOf(o.snapshot!.text, "Name"), text: "unsaved" });
    const sent = h.browser.commands.length;
    await new Promise((r) => setTimeout(r, 400));
    assert.equal(h.browser.openConnections, 0, "the idle socket was closed");
    assert.equal(h.browser.commands.slice(sent).some((c) => c.method === "Browser.getVersion"), false, "nothing pinged while idle");
    assert.equal(h.manager.store.listOpen().length, 1, "the session stays logically open");
    const next = await h.manager.snapshot(undefined, ctx, {});
    assert.ok(next.notes.some((n) => /rebuilt/.test(n) && /engine: "chromium"/.test(n)), next.notes.join("\n"));
    assert.match(next.session.url ?? "", /app\.test\/login/);
    assert.doesNotMatch(next.body ?? "", /unsaved/, "in-page state is not carried over");
    assert.ok(h.browser.cookies.some((c) => c.name === "sid" && c.value === "k1"));
    assert.equal(h.browser.tabs.size, 2, "the other tab was reopened");
    assert.ok([...h.browser.tabs.values()].some((t) => t.doc.url === "https://app.test/docs"));
    assert.equal(await code(h.manager.type(undefined, ctx, { ref: refOf(o.snapshot!.text, "Name"), text: "x" })), "browser_stale_ref");
    await h.manager.closeAll("t");
  });

  it("holds no socket between runs: Chromium reconnects to the same Browser Run session by id and resumes", async () => {
    const h = harness();
    const o = await h.manager.open({ url: "https://app.test/login", viewport: { width: 800, height: 600 } }, ctx);
    await h.manager.type(undefined, ctx, { ref: refOf(o.snapshot!.text, "Name"), text: "kept" });
    await h.manager.onRunSettled("run_1");
    assert.equal(h.browser.openConnections, 0, "no socket held between runs");
    assert.equal(h.manager.store.listOpen().length, 1);
    const next = await h.manager.snapshot(undefined, { runId: "run_2", callId: "c" }, {});
    assert.ok(next.notes.some((n) => /resumed/.test(n)));
    assert.match(next.body ?? "", /"kept"/, "page state survived");
    const conn = h.browser.connections;
    assert.deepEqual(h.browser.commands.find((c) => c.conn === conn && c.method === "Emulation.setDeviceMetricsOverride")?.params, { width: 800, height: 600, deviceScaleFactor: 1, mobile: false });
    // A profile is still saved at close although the connection had gone idle.
    await h.manager.onRunSettled("run_2");
    await h.manager.closeAll("t");
  });

  it("saves a disconnected Chromium session's profile by reconnecting at close", async () => {
    const h = harness();
    await h.manager.open({ url: "https://app.test/login", profile: "chrome" }, ctx);
    h.browser.cookies.push({ name: "s", value: "1", domain: "app.test", path: "/", secure: true, httpOnly: true });
    await h.manager.onRunSettled("run_1");
    assert.equal(h.browser.openConnections, 0);
    h.clock.skew = 11 * 60_000;
    await h.manager.reap();
    assert.equal(h.manager.list().profiles[0]?.cookies, 1);
  });

  it("names the action and suggests Chromium when Kitesurf lacks a CDP method", async () => {
    const h = harness({ engine: "kitesurf", unsupported: ["Page.captureScreenshot", "Cloudflare.getLiveView"] });
    await h.manager.open({ url: "https://app.test/login" }, ctx);
    const err = await h.manager.screenshot(undefined, ctx, {}).catch((e: Error & { code?: string }) => e);
    assert.equal((err as { code?: string }).code, "browser_engine_unsupported");
    assert.match((err as Error).message, /screenshot needs CDP Page\.captureScreenshot, which Kitesurf does not support; open a session with engine: "chromium"/);
    await h.manager.closeAll("t");
  });

  it("returns a Live View link on Chromium, with a handoff when given instructions", async () => {
    const h = harness();
    await h.manager.open({ url: "https://app.test/login" }, ctx);
    const lv = await h.manager.liveView(undefined, ctx, { instructions: "Solve the CAPTCHA" });
    assert.match(lv.summary, /https:\/\/live\.browser\.run\/ui\/view/);
    assert.match(lv.summary, /handoff \(h1\)/);
    assert.match(lv.summary, /ask_human/);
    await h.manager.closeAll("t");
  });

  it("saves a named profile at close and loads it into a new session", async () => {
    const h = harness();
    await h.manager.open({ url: "https://app.test/login", profile: "app" }, ctx);
    h.browser.cookies.push({ name: "session", value: "logged-in", domain: "app.test", path: "/", secure: true, httpOnly: true });
    const tab = [...h.browser.tabs.values()][0]!;
    tab.doc.storage.token = "local-token";
    await h.manager.snapshot(undefined, ctx, {});
    const closed = await h.manager.closeByTool(undefined, {});
    assert.match(closed, /Profile 'app' saved/);
    const prof = h.manager.list().profiles;
    assert.equal(prof[0]?.name, "app");
    assert.equal(prof[0]?.cookies, 1);
    h.browser.cookies = [];
    const again = await h.manager.open({ profile: "app", url: "https://app.test/docs" }, ctx);
    assert.ok(again.notes.some((n) => /Profile 'app' loaded: 1 cookies/.test(n)));
    assert.ok(h.browser.cookies.some((c) => c.name === "session" && c.value === "logged-in"));
    const after = [...h.browser.tabs.values()].at(-1)!;
    assert.equal(after.doc.storage.token, "local-token", "localStorage seeded on the origin's next document");
    await h.manager.closeAll("t");
  });

  it("puts credential headers on exact-origin requests only, strips them off-origin, and keeps cookies out of profiles", async () => {
    const h = harness({ settings: { credentials: ["app"] } });
    h.records.set("app", { source: "record:app", origin: "https://app.test", headers: { "X-Api-Key": "rec-secret-1" }, cookies: { auth: "cookie-secret-1" } });
    await h.manager.putRunCredentials("run_1", [{ source: "run", origin: "https://app.test", headers: { Authorization: "Bearer run-token-xyz" }, cookies: { rt: "run-cookie-1" } }]);
    await h.manager.open({ url: "https://app.test/login", profile: "p" }, ctx);
    const onOrigin = h.browser.continued.find((c) => c.url === "https://app.test/login");
    assert.equal(onOrigin?.headers?.["X-Api-Key"], "rec-secret-1");
    assert.equal(onOrigin?.headers?.Authorization, "Bearer run-token-xyz");
    const authCookie = h.browser.cookies.find((c) => c.name === "auth");
    assert.equal(authCookie?.httpOnly, true);
    assert.equal(authCookie?.domain, "app.test");
    // A redirect off the origin: the next hop's request loses the credential headers.
    await h.manager.navigate(undefined, ctx, { url: "https://app.test/redirect-off" });
    const off = h.browser.continued.find((c) => c.url === "https://other.test/landing");
    assert.ok(off, "the off-origin hop was intercepted");
    assert.equal(off!.headers?.["X-Api-Key"], undefined);
    assert.equal(off!.headers?.Authorization, undefined);
    assert.equal(off!.headers?.["x-carried"], "yes", "other headers pass through");
    // The model never sees the values.
    const net = await h.manager.network(undefined, ctx, { includeHeaders: true });
    assert.doesNotMatch(JSON.stringify(net), /rec-secret-1|run-token-xyz|cookie-secret-1/);
    // Run end: the run's cookie leaves the browser; the record's stays; the profile holds neither.
    await h.manager.onRunSettled("run_1");
    assert.equal(h.browser.cookies.some((c) => c.name === "rt"), false);
    assert.equal(h.manager.store.getRunCredentials("run_1"), null);
    await h.manager.closeAll("t");
    assert.equal(h.manager.list().profiles[0]?.cookies, 0);
  });

  it("fails clearly when a named credential record does not exist", async () => {
    const h = harness({ settings: { credentials: ["missing"] } });
    assert.equal(await code(h.manager.open({}, ctx)), "browser_credential_not_found");
    assert.equal(h.manager.store.listOpen().length, 0);
  });

  it("blocks private, link-local and metadata hosts on the platform browser, including after a redirect", async () => {
    const h = harness();
    await h.manager.open({}, ctx);
    assert.equal(await code(h.manager.navigate(undefined, ctx, { url: "http://169.254.169.254/latest" })), "browser_url_blocked");
    assert.equal(await code(h.manager.navigate(undefined, ctx, { url: "http://10.0.0.1/" })), "browser_url_blocked");
    assert.equal(await code(h.manager.navigate(undefined, ctx, { url: "file:///etc/passwd" })), "browser_url_blocked");
    assert.equal(await code(h.manager.navigate(undefined, ctx, { url: "https://app.test/to-metadata" })), "browser_url_blocked");
    assert.deepEqual(h.browser.failed, ["http://169.254.169.254/latest/meta-data"]);
    const ok = await h.manager.navigate(undefined, ctx, { url: "data:text/html,<h1>hi</h1>" });
    assert.match(ok.summary, /Navigated/);
    await h.manager.closeAll("t");
    // A tenant's own browser follows its own network: no guard, no interception.
    const cdp = harness({ engine: "cdp" });
    await cdp.manager.open({}, ctx);
    const res = await cdp.manager.navigate(undefined, ctx, { url: "http://10.0.0.1/" });
    assert.match(res.summary, /Navigated/);
    assert.equal(cdp.browser.commands.some((c) => c.method === "Fetch.enable"), false);
    await cdp.manager.closeAll("t");
  });
});

describe("browser sessions: pieces", () => {
  it("diffs snapshots by line", () => {
    assert.deepEqual(diffSnapshot(["a", "b", "c"], ["a", "c", "d"]), { added: ["d"], removed: ["b"] });
    assert.deepEqual(diffSnapshot(["x", "x"], ["x"]), { added: [], removed: ["x"] });
  });

  it("compiles every page script and marks its op", () => {
    for (const op of ["snapshot", "point", "fill", "download", "storage"] as const) {
      const src = pageCall(op, { ref: "e1" }, 7);
      assert.doesNotThrow(() => new Function(`return ${src}`));
      assert.equal(pageOpOf(src), op);
    }
    assert.doesNotThrow(() => new Function(`return ${seedStorageScript({ "https://a.test": { k: "v" } })}`));
  });

  it("validates run credentials and credential records to exact origins", () => {
    assert.equal(exactOrigin("https://app.test", "x"), "https://app.test");
    assert.throws(() => exactOrigin("https://app.test/path", "x"), /exact origin/);
    assert.throws(() => exactOrigin("http://app.test", "x"), /https/);
    const creds = parseRunBrowserCredentials([{ origin: "https://app.test", headers: { Authorization: "Bearer t" }, cookies: { a: "1" } }]);
    assert.deepEqual(creds, [{ source: "run", origin: "https://app.test", headers: { Authorization: "Bearer t" }, cookies: { a: "1" } }]);
    assert.throws(() => parseRunBrowserCredentials([{ origin: "https://app.test" }]), /needs `headers` or `cookies`/);
    assert.throws(() => parseRunBrowserCredentials([{ origin: "https://app.test", headers: { Cookie: "a=1" } }]), /cannot be set/);
    assert.throws(() => parseRunBrowserCredentials([{ origin: "https://a.test", cookies: { a: "1" } }, { origin: "https://a.test", cookies: { b: "1" } }]), /twice/);
    assert.throws(() => parseRunBrowserCredentials([{ origin: "https://a.test", cookies: { a: "1" }, ttl: 3 }]), /not a field/);
    assert.doesNotThrow(() => validateCredentialRecordUpsert("browser-credential-app", { baseUrl: "https://app.test", apiKey: "a=1; b=2", headers: { "X-Key": "k" } }));
    assert.throws(() => validateCredentialRecordUpsert("browser-credential-app", { baseUrl: "https://app.test/x" }), /exact origin/);
    assert.throws(() => validateCredentialRecordUpsert("browser-credential-Bad Name", { baseUrl: "https://app.test" }), /name/);
  });

  it("redacts credential values, secret headers and token shapes", () => {
    const r = new Redactor(["my-secret-value"]);
    assert.equal(r.text("x my-secret-value y"), "x *** y");
    assert.equal(r.text("Authorization: Bearer abcdefghijklmnop"), "Authorization: Bearer ***");
    assert.equal(r.url("https://a.test/?token=abc&x=1"), "https://a.test/?token=***&x=1");
    assert.deepEqual(r.headers({ Cookie: "a=b", Accept: "text/html" }), { Cookie: "***", Accept: "text/html" });
  });
});

describe("codemode: images from tools reach the model", () => {
  type Hooks = { beforeTool: (call: unknown) => unknown; afterTool: (call: unknown, result: unknown) => Promise<unknown> };
  const hooksOf = () => {
    const ext = createCodemodeAttachmentsExtension({ tenantId: "t1", store: memoryAttachmentStore() }) as unknown as { hooks: Array<{ handlers: Hooks }> };
    return ext.hooks[0]!.handlers;
  };

  it("attaches a nested browser_screenshot's image to the codemode result, once", async () => {
    const hooks = hooksOf();
    const img = { type: "image", mimeType: "image/png", data: FAKE_CDP_PNG_BASE64 };
    await hooks.afterTool({ id: "inner1", name: "browser_screenshot", arguments: {}, parent: { taskId: 1, callId: "cm1" } }, { output: [{ type: "text", text: "shot" }, img] });
    await hooks.afterTool({ id: "inner2", name: "browser_screenshot", arguments: {}, parent: { taskId: 1, callId: "cm1" } }, { output: [img] });
    const out = (await hooks.afterTool({ id: "cm1", name: "codemode", arguments: {} }, { output: [{ type: "text", text: "Script completed" }] })) as { output: Array<{ type: string; text?: string }> };
    assert.equal(out.output.filter((b) => b.type === "image").length, 1, "the same image twice is attached once");
    assert.ok(out.output.some((b) => b.text === "[Image 1: from tools.browser_screenshot]"));
    // A codemode call without nested images is unchanged.
    assert.equal(await hooks.afterTool({ id: "cm2", name: "codemode", arguments: {} }, { output: [] }), undefined);
  });

  it("does not attach an image the script already showed", async () => {
    const hooks = hooksOf();
    const img = { type: "image", mimeType: "image/png", data: FAKE_CDP_PNG_BASE64 };
    await hooks.afterTool({ id: "i", name: "browser_screenshot", arguments: {}, parent: { taskId: 1, callId: "cm" } }, { output: [img] });
    assert.equal(await hooks.afterTool({ id: "cm", name: "codemode", arguments: {} }, { output: [{ type: "text", text: "ok" }, img] }), undefined);
  });

  it("bounds the codemode timeout_ms option at 15 minutes", () => {
    const hooks = hooksOf();
    assert.equal(codemodeTimeoutOf('// @options: {"timeout_ms": 300000}\nawait 1'), 300000);
    assert.equal(hooks.beforeTool({ id: "c", name: "codemode", arguments: { code: '// @options: {"timeout_ms": 600000}\n1' } }), undefined);
    const blocked = hooks.beforeTool({ id: "c", name: "codemode", arguments: { code: '// @options: {"timeout_ms": 3600000}\n1' } }) as { block?: string };
    assert.match(blocked.block ?? "", /codemode_timeout_too_long/);
  });

  it("fits nested images before storage and attaches them in post-storage extension when attachOnTopLevel is false", async () => {
    const store = memoryAttachmentStore();
    const fittedData = Buffer.from("fitted-img").toString("base64");
    const calls: number[] = [];
    const ext = createCodemodeAttachmentsExtension({
      tenantId: "t1",
      store,
      attachOnTopLevel: false,
      imageProcessor: {
        async prepare(bytes) {
          calls.push(bytes.length);
          // Drop 1-byte "corrupt" inputs; fit larger inputs to `fittedData`.
          return bytes.length === 1 ? undefined : { data: fittedData, mimeType: "image/jpeg" };
        },
      },
    }) as unknown as { hooks: Array<{ handlers: Hooks }> };
    const attachExt = createCodemodeAttachOutputExtension({ store }) as unknown as {
      hooks: Array<{ handlers: { afterTool: Hooks["afterTool"] } }>;
    };
    const hooks = ext.hooks[0]!.handlers;
    const attachHooks = attachExt.hooks[0]!.handlers;

    const validImg = { type: "image", mimeType: "image/png", data: FAKE_CDP_PNG_BASE64 };
    const corruptImg = { type: "image", mimeType: "image/png", data: Buffer.from([1]).toString("base64") };
    await hooks.afterTool(
      { id: "inner-bad", name: "browser_screenshot", arguments: {}, parent: { taskId: 1, callId: "cm-split" } },
      { output: [corruptImg] },
    );
    await hooks.afterTool(
      { id: "inner-good", name: "browser_screenshot", arguments: {}, parent: { taskId: 1, callId: "cm-split" } },
      { output: [validImg] },
    );
    assert.equal(calls.length, 2);

    // Pre-storage hook leaves codemode output untouched when attachOnTopLevel is false.
    assert.equal(
      await hooks.afterTool({ id: "cm-split", name: "codemode", arguments: {} }, { output: [{ type: "text", text: "Script completed" }] }),
      undefined,
    );

    // Post-storage hook attaches only the fitted valid image.
    const out = (await attachHooks.afterTool(
      { id: "cm-split", name: "codemode", arguments: {} },
      { output: [{ type: "text", text: "Script completed" }] },
    )) as { output: Array<{ type: string; data?: string; mimeType?: string }> };
    const imgs = out.output.filter((b) => b.type === "image");
    assert.deepEqual(imgs, [{ type: "image", mimeType: "image/jpeg", data: fittedData }]);
  });
});
