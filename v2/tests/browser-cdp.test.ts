import assert from "node:assert/strict";
import { createServer } from "node:http";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import { unstable_startWorker } from "wrangler";
import { CamelRun } from "../sdk/src/index.ts";
import {
  BrowserBlockedUrlError,
  browserExtract,
  browserMarkdown,
  browserScreenshot,
  browserSnapshot,
  cdpBrowserProvider,
  cdpEndpointFromRecord,
  executeBrowserTool,
  normalizeBrowserConfig,
  type BrowserEnv,
  type BrowserUsage,
} from "../worker/src/browser.ts";
import { adaptWebSocket, cdpQuickAction, CDP_PAGE_SCRIPTS, serializeAxTree, type CdpSocketOpener } from "../worker/src/lib/cdp.ts";
import { startFakeCdp, type FakeCdp } from "./helpers/fake-cdp.ts";

/** Node's own WebSocket (no custom headers); the Worker path, with headers, is covered by the run test below. */
const nodeOpener: CdpSocketOpener = (endpoint) =>
  new Promise((resolve, reject) => {
    const ws = new WebSocket(endpoint.url);
    ws.addEventListener("open", () => resolve(adaptWebSocket(ws)), { once: true });
    ws.addEventListener("error", () => reject(new Error("connect failed")), { once: true });
  });

const env = {} as BrowserEnv; // never reaches env.BROWSER: every call below goes to the CDP provider

describe("cdp browser provider (stub DevTools endpoint)", () => {
  let cdp: FakeCdp;
  before(async () => {
    cdp = await startFakeCdp();
  });
  after(async () => cdp.close());
  const provider = () => cdpBrowserProvider({ url: cdp.url }, { openSocket: nodeOpener });

  it("runs markdown over CDP: target, navigate, wait for load, evaluate, close", async () => {
    const usage: BrowserUsage[] = [];
    const md = await browserMarkdown(env, { url: "https://example.com/page", waitUntil: "networkidle0" }, { provider: provider(), onUsage: (u) => usage.push(u) });
    assert.equal(md.provider, "cdp");
    assert.equal(md.engine, "cdp");
    assert.equal(md.title, "Fake page");
    assert.equal(md.finalUrl, "https://example.com/page");
    assert.match(md.markdown, /From the fake CDP browser at https:\/\/example\.com\/page/);
    assert.equal(typeof md.browserMsUsed, "number");
    assert.equal(usage.length, 1);
    assert.equal(usage[0]!.billing, "tenant");
    assert.equal(usage[0]!.engine, "cdp");
    const methods = cdp.commands.map((c) => c.method);
    assert.deepEqual(methods.slice(0, 5), ["Target.createTarget", "Target.attachToTarget", "Page.enable", "Page.setLifecycleEventsEnabled", "Page.navigate"]);
    assert.equal(methods.at(-1), "Target.closeTarget");
  });

  it("captures screenshots and snapshots, and extracts links, scrape, content and the accessibility tree", async () => {
    const shot = await browserScreenshot(env, { url: "https://example.com", fullPage: true }, { provider: provider() });
    assert.equal(shot.contentType, "image/png");
    assert.equal(shot.width, 2);
    const snap = await browserSnapshot(env, { url: "https://example.com", formats: ["markdown", "screenshot", "accessibilityTree"] }, { provider: provider() });
    assert.match(snap.markdown ?? "", /# Hello/);
    assert.equal(snap.screenshot?.width, 2);
    assert.deepEqual(snap.accessibilityTree, { role: "RootWebArea", name: "Fake page", children: [{ role: "link", name: "More" }, { role: "heading", name: "Hello" }] });
    const links = await browserExtract(env, { url: "https://example.com", mode: "links" }, { provider: provider() });
    assert.deepEqual(links.data, ["https://example.com/a", "https://example.org/b"]);
    const scrape = await browserExtract(env, { url: "https://example.com", selectors: ["h1"] }, { provider: provider() });
    assert.equal((scrape.data as Array<{ selector: string }>)[0]!.selector, "h1");
    const content = await browserExtract(env, { url: "https://example.com", mode: "content" }, { provider: provider() });
    assert.match(String(content.data), /<h1>Hello<\/h1>/);
    const el = await browserScreenshot(env, { url: "https://example.com", selector: "h1" }, { provider: provider() });
    assert.equal(el.size > 0, true);
  });

  it("answers with specific errors, never with Browser Run in its place", async () => {
    await assert.rejects(browserMarkdown(env, { url: "https://example.com/fail-nav" }, { provider: provider() }), (err: unknown) => {
      assert.equal((err as { code?: string }).code, "browser_navigation_failed");
      return true;
    });
    await assert.rejects(browserMarkdown(env, { url: "https://example.com/to-metadata" }, { provider: provider() }), BrowserBlockedUrlError);
    await assert.rejects(browserExtract(env, { url: "https://example.com", mode: "accessibilityTree", root: "main" }, { provider: provider() }), (err: unknown) => {
      assert.equal((err as { code?: string }).code, "browser_cdp_unsupported");
      return true;
    });
    await assert.rejects(executeBrowserTool(env, "browser_markdown", { url: "https://example.com", engine: "chromium" }, { provider: provider() }), (err: unknown) => {
      assert.equal((err as { code?: string }).code, "browser_engine_unsupported");
      return true;
    });
    const dead = cdpBrowserProvider({ url: "ws://127.0.0.1:9/devtools/browser" }, { openSocket: nodeOpener });
    await assert.rejects(browserMarkdown(env, { url: "https://example.com" }, { provider: dead }), /connect failed/);
  });

  it("builds a tenant record's endpoint: {apiKey} in the URL or Bearer, sealed headers, public hosts only", () => {
    const prod = { CAMELFS_BACKEND: "cloudflare" } as BrowserEnv;
    assert.deepEqual(cdpEndpointFromRecord({ provider: "cdp", apiKey: "k/1", baseUrl: "wss://connect.steel.dev?apiKey={apiKey}" }, prod), { url: "wss://connect.steel.dev?apiKey=k%2F1" });
    assert.deepEqual(cdpEndpointFromRecord({ provider: "cdp", apiKey: "tok", baseUrl: "wss://cdp.example.com/devtools/browser", headers: { "x-a": "b" } }, prod), {
      url: "wss://cdp.example.com/devtools/browser",
      headers: { "x-a": "b", Authorization: "Bearer tok" },
    });
    assert.throws(() => cdpEndpointFromRecord({ provider: "cdp", apiKey: "", baseUrl: "ws://10.0.0.5:9222/devtools/browser" }, prod), BrowserBlockedUrlError);
    assert.throws(() => cdpEndpointFromRecord({ provider: "cdp", apiKey: "", baseUrl: "ws://127.0.0.1:9222/x" }, prod), BrowserBlockedUrlError);
    assert.equal(cdpEndpointFromRecord({ provider: "cdp", apiKey: "", baseUrl: "ws://127.0.0.1:9222/x" }, {} as BrowserEnv).url, "ws://127.0.0.1:9222/x");
    assert.throws(() => cdpEndpointFromRecord({ provider: "cdp", apiKey: "", baseUrl: null }, prod), /browser_provider_not_configured/);
    assert.throws(() => cdpEndpointFromRecord({ provider: "cdp", apiKey: "", baseUrl: "ftp://x.example" }, prod), /must be ws/);
  });

  it("validates the browser setting", () => {
    assert.deepEqual(normalizeBrowserConfig({ provider: "cloudflare", engine: "chromium" }), { provider: "cloudflare", engine: "chromium" });
    assert.deepEqual(normalizeBrowserConfig({ provider: "cdp" }), { provider: "cdp" });
    assert.equal(normalizeBrowserConfig(null), null);
    assert.throws(() => normalizeBrowserConfig({ provider: "browserbase" }), /browser.provider/);
    assert.throws(() => normalizeBrowserConfig({ provider: "cdp", engine: "kitesurf" }), /Cloudflare Browser Run only/);
    assert.throws(() => normalizeBrowserConfig({ provider: "cloudflare", engine: "firefox" }), /browser.engine/);
    assert.throws(() => normalizeBrowserConfig({ provider: "cloudflare", fallback: "cdp" }), /not a setting/);
  });

  it("serializes the AX tree and its page scripts compile", () => {
    assert.equal(serializeAxTree([], true), null);
    for (const script of [CDP_PAGE_SCRIPTS.markdown(), CDP_PAGE_SCRIPTS.links(true, false), CDP_PAGE_SCRIPTS.scrape(["a", "b'c"]), CDP_PAGE_SCRIPTS.rect("#x")]) {
      assert.doesNotThrow(() => new Function(`return ${script}`), script.slice(0, 60));
    }
  });
});

/** Opt-in: a real Chrome (CDP_TEST_CHROME_WS=ws://.../devtools/browser/...) renders a local page through cdpQuickAction. */
describe("cdp quick actions against a real Chrome", { skip: !process.env.CDP_TEST_CHROME_WS }, () => {
  it("markdown, links and a screenshot of a real page", async () => {
    const page = createServer((_req, res) => {
      res.writeHead(200, { "content-type": "text/html" });
      res.end(`<html><head><title>Real page</title></head><body><h1>Title</h1><p>Some <b>bold</b> and <a href="/next">a link</a>.</p><ul><li>one</li><li>two</li></ul><table><tr><th>a</th><th>b</th></tr><tr><td>1</td><td>2</td></tr></table></body></html>`);
    });
    await new Promise<void>((resolve) => page.listen(0, "127.0.0.1", resolve));
    const url = `http://127.0.0.1:${(page.address() as { port: number }).port}/`;
    try {
      const endpoint = { url: process.env.CDP_TEST_CHROME_WS! };
      const md = (await (await cdpQuickAction(endpoint, "markdown", { url }, { openSocket: nodeOpener })).json()) as { success: boolean; result: string; meta: { title: string } };
      assert.equal(md.success, true, JSON.stringify(md));
      assert.equal(md.meta.title, "Real page");
      assert.match(md.result, /^# Title/m);
      assert.match(md.result, /Some \*\*bold\*\* and \[a link\]\(http:\/\/127\.0\.0\.1:\d+\/next\)\./);
      assert.match(md.result, /^- one\n\n- two$/m);
      assert.match(md.result, /\| a \| b \|\n\| --- \| --- \|\n\| 1 \| 2 \|/);
      const links = (await (await cdpQuickAction(endpoint, "links", { url }, { openSocket: nodeOpener })).json()) as { result: string[] };
      assert.deepEqual(links.result, [`${url}next`]);
      const shot = await cdpQuickAction(endpoint, "screenshot", { url, screenshotOptions: { type: "png" } }, { openSocket: nodeOpener });
      assert.equal(shot.headers.get("content-type"), "image/png");
      assert.ok((await shot.arrayBuffer()).byteLength > 100);
      const ax = (await (await cdpQuickAction(endpoint, "accessibilityTree", { url }, { openSocket: nodeOpener })).json()) as { result: { accessibilityTree: { role: string } } };
      assert.equal(ax.result.accessibilityTree.role, "RootWebArea");
      // isolatedContext (the self-host shim's Chromium): the same action in a context of its own, disposed after.
      const isolated = (await (await cdpQuickAction(endpoint, "markdown", { url }, { openSocket: nodeOpener, isolatedContext: true })).json()) as { success: boolean; result: string };
      assert.equal(isolated.success, true, JSON.stringify(isolated));
      assert.match(isolated.result, /^# Title/m);
      const sock = await nodeOpener(endpoint);
      const contexts = await new Promise<string[]>((resolve) => {
        sock.onMessage((d) => resolve((JSON.parse(d) as { result: { browserContextIds: string[] } }).result.browserContextIds));
        sock.send(JSON.stringify({ id: 1, method: "Target.getBrowserContexts", params: {} }));
      });
      sock.close();
      assert.deepEqual(contexts, [], "the action's context was disposed");
    } finally {
      page.closeAllConnections();
      await new Promise<void>((resolve) => page.close(() => resolve()));
    }
  });
});

describe("cdp browser in a run: the tenant's own browser, never ours", () => {
  it("uses the tenant's cdp record with its headers, bills $0, and fails clearly without one", async (t) => {
    const cdp = await startFakeCdp({ requireHeader: ["x-cdp-token", "tenant-secret"] });
    t.after(() => cdp.close());
    const dir = mkdtempSync(join(tmpdir(), "camelrun-browser-cdp-"));
    t.after(() => rmSync(dir, { recursive: true, force: true }));
    const name = "camelrun-browser-cdp-test";
    const admin = "browser-cdp-admin";
    const config = join(dir, "wrangler.json");
    writeFileSync(config, JSON.stringify({
      name,
      main: fileURLToPath(new URL("./fixtures/browser-billing-worker.ts", import.meta.url)),
      compatibility_date: "2026-11-05",
      compatibility_flags: ["nodejs_compat", "enhanced_error_serialization"],
      vars: { ADMIN_SECRET: admin, VAULT_SECRET: "browser-cdp-vault-secret-32-bytes-xx", CAMELFS_URL: "http://127.0.0.1:9", DEFAULT_MODEL: "mock/default" },
      services: [{ binding: "BROWSER", service: name, entrypoint: "FakeBrowser" }],
      durable_objects: { bindings: [{ name: "TENANT_DO", class_name: "TenantDO" }, { name: "AGENT_DO", class_name: "AgentDO" }, { name: "CODEMODE_SANDBOX", class_name: "CodemodeSandbox" }] },
      migrations: [{ tag: "v1", new_sqlite_classes: ["TenantDO", "AgentDO"] }, { tag: "codemode-sandbox-v1", new_classes: ["CodemodeSandbox"] }],
    }));
    const worker = await unstable_startWorker({ config, dev: { persist: false, logLevel: "none", inspector: false } });
    t.after(() => worker.dispose());
    const baseUrl = "https://browser-cdp.test";
    const fetcher = worker.fetch.bind(worker) as unknown as typeof fetch;
    const { apiKey } = await CamelRun.createTenant({ baseUrl, fetch: fetcher, adminKey: admin, name: "browser-cdp", initialCreditsUsd: 5 });
    const camel = new CamelRun({ baseUrl, fetch: fetcher, apiKey });
    t.after(() => camel.close());

    // No cdp record yet: the call fails and Browser Run (FakeBrowser, "Rendered by ...") is never used.
    const agent = await camel.agents.upsert("cdp-browser", { model: "mock/default", builtins: ["browser"], browser: { provider: "cdp" } });
    const missing = await agent.run('[CALL:browser_markdown {"url":"https://example.com/x?ms=1000"}]');
    assert.doesNotMatch(missing.text, /Rendered by/);
    assert.match(missing.text, /browser_provider_not_configured/);

    const put = await fetcher(`${baseUrl}/v2/providers/cdp`, {
      method: "PUT",
      headers: { authorization: `Bearer ${apiKey}`, "content-type": "application/json" },
      body: JSON.stringify({ baseUrl: cdp.url, headers: { "x-cdp-token": "tenant-secret" } }),
    });
    assert.equal(put.status, 200, await put.clone().text());
    const run = await agent.run('[CALL:browser_markdown {"url":"https://example.com/y?ms=1000"}]');
    assert.equal(run.status, "completed", JSON.stringify(run.error));
    assert.match(run.text, /From the fake CDP browser at https:\/\/example\.com\/y/);
    assert.doesNotMatch(run.text, /Rendered by/);
    assert.equal(run.usage.browserCalls, 1);
    assert.equal(run.usage.browserUsd, undefined);
    assert.equal(cdp.upgrades.at(-1)?.["x-cdp-token"], "tenant-secret");

    const bad = await fetcher(`${baseUrl}/v2/agents/cdp-bad`, {
      method: "PUT",
      headers: { authorization: `Bearer ${apiKey}`, "content-type": "application/json" },
      body: JSON.stringify({ model: "mock/default", browser: { provider: "cdp", engine: "chromium" } }),
    });
    assert.equal(bad.status, 400);
  });
});
