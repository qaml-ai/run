/**
 * The self-host BrowserShim's sessions against a real headless Chrome (skipped unless CHROME_BIN names one): what the
 * fake browser in self-host.test.ts cannot vouch for, that Chrome keeps a browser context (and its tabs and form
 * state) across connections, reports each target's context, and serves `/json/version`.
 *
 *   npx @puppeteer/browsers install chrome-headless-shell@stable   # prints the binary's path
 *   CHROME_BIN=<that path> node --experimental-strip-types --test tests/self-host-chrome.test.ts
 */
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import { unstable_startWorker } from "wrangler";
import { CamelRun } from "../sdk/src/index.ts";

const CHROME = process.env.CHROME_BIN;

/** One CDP command on a fresh browser connection. */
async function cdp(wsUrl: string, method: string, params: Record<string, unknown> = {}): Promise<Record<string, unknown>> {
  const ws = new WebSocket(wsUrl);
  await new Promise((resolve, reject) => {
    ws.addEventListener("open", resolve);
    ws.addEventListener("error", reject);
  });
  try {
    return await new Promise((resolve, reject) => {
      ws.addEventListener("message", (ev: MessageEvent) => {
        const m = JSON.parse(String(ev.data)) as { id?: number; result?: Record<string, unknown>; error?: { message: string } };
        if (m.id !== 1) return;
        if (m.error) reject(new Error(m.error.message));
        else resolve(m.result ?? {});
      });
      ws.send(JSON.stringify({ id: 1, method, params }));
    });
  } finally {
    ws.close();
  }
}

describe("self-host BrowserShim sessions on a real Chrome", { skip: CHROME ? false : "set CHROME_BIN to a headless Chrome" }, () => {
  it("keeps a session's context and page state across runs, hides other contexts, and disposes it on close", async (t) => {
    const profile = mkdtempSync(join(tmpdir(), "camelrun-chrome-"));
    t.after(() => rmSync(profile, { recursive: true, force: true }));
    const chrome = spawn(CHROME!, ["--headless", "--no-sandbox", "--disable-gpu", "--remote-debugging-port=0", `--user-data-dir=${profile}`, "about:blank"], { stdio: ["ignore", "ignore", "pipe"] });
    t.after(() => chrome.kill("SIGKILL"));
    const browserWs = await new Promise<string>((resolve, reject) => {
      let err = "";
      chrome.stderr.on("data", (d: Buffer) => {
        err += d.toString();
        const m = /DevTools listening on (ws:\/\/\S+)/.exec(err);
        if (m) resolve(m[1]!);
      });
      chrome.on("exit", (code) => reject(new Error(`chrome exited ${code}: ${err}`)));
    });
    const port = new URL(browserWs).port;
    // Another tenant's tab, in the default context.
    const foreign = await cdp(browserWs, "Target.createTarget", { url: "data:text/html,<title>Someone else's inbox</title>private" });

    const dir = mkdtempSync(join(tmpdir(), "camelrun-self-host-chrome-"));
    t.after(() => rmSync(dir, { recursive: true, force: true }));
    const name = "camelrun-self-host-chrome-test";
    const admin = "self-host-admin";
    const config = join(dir, "wrangler.json");
    writeFileSync(config, JSON.stringify({
      name,
      main: fileURLToPath(new URL("../self-host/index.ts", import.meta.url)),
      compatibility_date: "2026-11-05",
      compatibility_flags: ["nodejs_compat", "enhanced_error_serialization"],
      vars: {
        ADMIN_SECRET: admin,
        VAULT_SECRET: "self-host-vault-secret-32-bytes-xxxx",
        CAMELFS_URL: "http://127.0.0.1:9",
        DEFAULT_MODEL: "mock/default",
        BROWSER_CDP_URL: `http://127.0.0.1:${port}/json/version`,
      },
      services: [
        { binding: "AI", service: name, entrypoint: "AiShim" },
        { binding: "BROWSER", service: name, entrypoint: "BrowserShim" },
      ],
      durable_objects: {
        bindings: [
          { name: "TENANT_DO", class_name: "TenantDO" },
          { name: "AGENT_DO", class_name: "AgentDO" },
          { name: "BROWSER_SHIM_SESSIONS", class_name: "BrowserShimSessionDO" },
        ],
      },
      migrations: [{ tag: "v1", new_sqlite_classes: ["TenantDO", "AgentDO", "BrowserShimSessionDO"] }],
    }));
    const worker = await unstable_startWorker({ config, dev: { persist: false, logLevel: "none", inspector: false } });
    t.after(() => worker.dispose());
    const baseUrl = "https://self-host.test";
    const fetcher = worker.fetch.bind(worker) as unknown as typeof fetch;
    const { apiKey } = await CamelRun.createTenant({ baseUrl, fetch: fetcher, adminKey: admin, name: "self-host", initialCreditsUsd: 5 });
    const camel = new CamelRun({ baseUrl, fetch: fetcher, apiKey });
    t.after(() => camel.close());

    const page = "data:text/html,<title>Log in</title><label>Name <input aria-label=\\\"Name\\\"></label><button>Send</button>";
    const agent = await camel.agents.upsert("chrome-sessions", { model: "mock/default", builtins: ["browser"] });
    const run = await agent.run(
      [
        `[CALL:browser_open({"url":"${page}","name":"s1","engine":"chromium"})]`,
        '[CALL:browser_type({"ref":"e1","text":"Ada"})]',
        '[CALL:browser_tabs({"action":"list"})]',
        '[CALL:browser_live_view({})]',
      ].join(" "),
    );
    assert.equal(run.status, "completed", JSON.stringify(run.error));
    assert.match(run.text, /Opened browser session 's1'/, run.text);
    assert.match(run.text, /textbox "Name" \[ref=e1\]/, run.text);
    assert.match(run.text, /Typed 3 character\(s\) into textbox "Name"/, run.text);
    assert.doesNotMatch(run.text, /Someone else's inbox/, "another context's tab is not visible");
    assert.match(run.text, /browser_engine_unsupported: live view needs CDP Cloudflare\.getLiveView/);

    const contexts = (await cdp(browserWs, "Target.getBrowserContexts")).browserContextIds as string[];
    assert.equal(contexts.length, 1, "the session is one browser context");

    // The next run reconnects: Chrome kept the context, its tab and the typed value.
    const again = await agent.run('[CALL:browser_snapshot({"session":"s1"})] [CALL:browser_close({"session":"s1"})]');
    assert.equal(again.status, "completed", JSON.stringify(again.error));
    assert.doesNotMatch(again.text, /This session was rebuilt/, again.text);
    assert.match(again.text, /textbox "Name"[^\n]*: "Ada"/, again.text);
    assert.match(again.text, /Closed browser session 's1'/);

    assert.deepEqual((await cdp(browserWs, "Target.getBrowserContexts")).browserContextIds, [], "closing disposes the context");
    const targets = (await cdp(browserWs, "Target.getTargets")).targetInfos as Array<{ targetId: string }>;
    assert.ok(targets.some((x) => x.targetId === foreign.targetId), "the default context's tab is untouched");
  });
});
