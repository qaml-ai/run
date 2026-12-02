/**
 * The self-host BrowserShim's session scoping (`self-host/cdp-scope.ts`), under Node: camelRun's real session manager
 * (`BrowserSessionManager` and the session tools) drives a shared browser through `ScopedCdpProxy`, and stays inside
 * its own browser context. The workerd path (the Durable Object, the service binding) is in self-host.test.ts.
 */
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import type { SessionDriver } from "../worker/src/browser-session/drivers.ts";
import { BrowserSessionManager, type ActionContext } from "../worker/src/browser-session/manager.ts";
import { executeSessionTool } from "../worker/src/browser-session/tools.ts";
import type { CdpSocket } from "../worker/src/lib/cdp.ts";
import { cdpCommand, ScopedCdpProxy } from "../self-host/cdp-scope.ts";
import { DEFAULT_CONTEXT, FakeBrowser } from "./helpers/fake-browser.ts";
import { nodeSqlStorage } from "./helpers/node-sql.ts";

const PAGES = {
  "https://app.test/login": {
    title: "Log in",
    elements: [
      { role: "textbox", name: "Name", ref: true, type: "text" as const },
      { role: "button", name: "Send", ref: true, onClick: { submit: "https://app.test/thanks" } },
    ],
  },
  "https://secret.test/inbox": { title: "Someone else's inbox", text: "private", elements: [] },
  "https://other-session.test/": { title: "Another session", text: "private", elements: [] },
};

/** A connection to `browser` through the proxy, scoped to `context`, as the session Durable Object makes one. */
function scopedSocket(browser: FakeBrowser, context: string): CdpSocket {
  const upstream = browser.socket();
  let onMessage: (d: string) => void = () => {};
  let onClose: (r: string) => void = () => {};
  const proxy = new ScopedCdpProxy(context, (d) => upstream.send(d), (d) => queueMicrotask(() => onMessage(d)));
  upstream.onMessage((d) => proxy.fromUpstream(d));
  upstream.onClose((r) => onClose(r));
  return {
    send: (d) => proxy.fromClient(d),
    close: () => upstream.close(),
    onMessage: (cb) => void (onMessage = cb),
    onClose: (cb) => void (onClose = cb),
  };
}

/** Sends one raw command on `socket` and answers the reply. */
function raw(socket: CdpSocket, id: number, method: string, params: Record<string, unknown> = {}, sessionId?: string): Promise<{ result?: Record<string, unknown>; error?: { code: number; message: string } }> {
  return new Promise((resolve) => {
    socket.onMessage((d) => {
      const m = JSON.parse(d) as { id?: number };
      if (m.id === id) resolve(m as never);
    });
    socket.send(JSON.stringify({ id, method, params, ...(sessionId ? { sessionId } : {}) }));
  });
}

const ctx: ActionContext = { runId: "run_1", callId: "call_1" };
const text = (r: { content: Array<{ type: string; text?: string }> }) => r.content.map((c) => c.text ?? "").join("\n");

describe("self-host BrowserShim sessions: ScopedCdpProxy", () => {
  it("runs camelRun's session manager inside one browser context of a shared browser", async () => {
    const browser = new FakeBrowser({ pages: structuredClone(PAGES), persistent: true });
    const open = async () => browser.socket();
    // Two sessions' contexts, and a tab of someone else in the default context and in the other session.
    const mine = String((await cdpCommand({ url: "ws://fake" }, "Target.createBrowserContext", { disposeOnDetach: false }, open)).browserContextId);
    const other = String((await cdpCommand({ url: "ws://fake" }, "Target.createBrowserContext", { disposeOnDetach: false }, open)).browserContextId);
    const foreign = browser.newTab("https://secret.test/inbox", DEFAULT_CONTEXT);
    browser.newTab("https://other-session.test/", other);

    const driver: SessionDriver = {
      provider: "cloudflare",
      engine: "chromium",
      billing: "platform",
      persistent: true,
      liveView: true,
      acquire: async () => "shim-session-1",
      connect: async () => scopedSocket(browser, mine),
      release: async () => {},
      recordedTimes: async () => null,
    };
    const manager = new BrowserSessionManager({
      sql: nodeSqlStorage(),
      env: { VAULT_SECRET: "self-host-scope-test-vault-secret-32b", BROWSER: undefined as never },
      settings: () => ({ provider: "cloudflare", engine: "chromium" }),
      driver: async () => driver,
      credentialRecord: async () => null,
      onUsage: () => {},
      usageIdentity: () => null,
      scheduleReap: async () => {},
      readWorkspaceFile: async () => {
        throw new Error("no files");
      },
      writeWorkspaceFile: async (p) => p,
    });

    const opened = text(await executeSessionTool(manager, "browser_open", { url: "https://app.test/login", engine: "chromium", name: "s1" }, ctx));
    assert.match(opened, /textbox "Name" \[ref=e1\]/);
    const typed = text(await executeSessionTool(manager, "browser_type", { session: "s1", ref: "e1", text: "Ada", submit: true }, ctx));
    assert.match(typed, /Typed 3 character\(s\)/);
    const tabs = text(await executeSessionTool(manager, "browser_tabs", { session: "s1", action: "new", url: "https://app.test/login" }, ctx));
    // Only this session's tabs are visible: nothing of the default context's or the other session's.
    assert.doesNotMatch(tabs, /secret\.test|other-session\.test|inbox|Another session/);
    for (const c of browser.commands.filter((c) => c.method === "Target.createTarget" && c.conn > 2)) {
      assert.equal(c.params.browserContextId, mine, "every tab the session opens is in its context");
    }
    const live = await executeSessionTool(manager, "browser_live_view", { session: "s1" }, ctx).then(text, (e: Error & { code?: string }) => `${e.code}: ${e.message}`);
    assert.match(live, /browser_engine_unsupported: live view needs CDP Cloudflare\.getLiveView/);
    assert.equal(browser.commands.some((c) => c.method.startsWith("Cloudflare.")), false, "Browser Run methods never reach the browser");

    // A raw connection cannot reach outside its context, whatever it sends.
    const sock = scopedSocket(browser, mine);
    const targets = await raw(sock, 1, "Target.getTargets");
    const infos = targets.result!.targetInfos as Array<{ browserContextId: string; url: string }>;
    assert.ok(infos.length >= 2);
    assert.ok(infos.every((t) => t.browserContextId === mine));
    assert.deepEqual((await raw(sock, 2, "Target.attachToTarget", { targetId: foreign.targetId, flatten: true })).error?.message, "No target with given id found");
    assert.deepEqual((await raw(sock, 3, "Target.closeTarget", { targetId: foreign.targetId })).error?.message, "No target with given id found");
    assert.ok(browser.tabs.has(foreign.targetId), "the other context's tab is untouched");
    assert.match((await raw(sock, 4, "Target.createBrowserContext")).error!.message, /browser_cdp_unsupported/);
    assert.match((await raw(sock, 5, "Target.disposeBrowserContext", { browserContextId: other })).error!.message, /browser_cdp_unsupported/);
    assert.match((await raw(sock, 6, "Storage.getCookies", { browserContextId: other })).error!.message, /browser_cdp_unsupported/);
    // A CDP session another connection attached is not this connection's.
    const outside = browser.socket();
    const stolen = await raw(outside, 1, "Target.attachToTarget", { targetId: foreign.targetId, flatten: true });
    const stolenSid = String(stolen.result!.sessionId);
    assert.equal((await raw(sock, 7, "Runtime.evaluate", { expression: "document.cookie" }, stolenSid)).error?.message, "Session with given id not found.");
    // Its own target works, attached in flattened mode.
    const own = infos[0]!;
    const attached = await raw(sock, 8, "Target.attachToTarget", { targetId: (own as unknown as { targetId: string }).targetId, flatten: false });
    assert.equal(typeof attached.result?.sessionId, "string");
    assert.equal(browser.commands.filter((c) => c.method === "Target.attachToTarget").at(-1)?.params.flatten, true);
    sock.close();
    outside.close();

    const closed = text(await executeSessionTool(manager, "browser_close", { session: "s1" }, ctx));
    assert.match(closed, /Closed browser session 's1'/);
  });

  it("passes on only the target events of its own context", () => {
    const out: string[] = [];
    const proxy = new ScopedCdpProxy("CTX-A", () => {}, (d) => out.push(d));
    const ev = (method: string, params: Record<string, unknown>, sessionId?: string) => JSON.stringify({ method, params, ...(sessionId ? { sessionId } : {}) });
    proxy.fromUpstream(ev("Target.targetCreated", { targetInfo: { targetId: "T1", browserContextId: "CTX-B" } }));
    proxy.fromUpstream(ev("Target.targetCreated", { targetInfo: { targetId: "T2", browserContextId: "CTX-A" } }));
    proxy.fromUpstream(ev("Target.targetDestroyed", { targetId: "T1" }));
    proxy.fromUpstream(ev("Page.loadEventFired", {}, "S-unknown"));
    proxy.fromUpstream(ev("Target.attachedToTarget", { sessionId: "S2", targetInfo: { targetId: "T2", browserContextId: "CTX-A" } }));
    proxy.fromUpstream(ev("Page.loadEventFired", {}, "S2"));
    proxy.fromUpstream(ev("Target.attachedToTarget", { sessionId: "S3", targetInfo: { targetId: "T3", browserContextId: "CTX-B" } }));
    proxy.fromUpstream(ev("Page.loadEventFired", {}, "S3"));
    assert.deepEqual(
      out.map((d) => {
        const m = JSON.parse(d) as { method: string; sessionId?: string };
        return `${m.method}${m.sessionId ? `@${m.sessionId}` : ""}`;
      }),
      ["Target.targetCreated", "Target.attachedToTarget", "Page.loadEventFired@S2"],
    );
  });
});
