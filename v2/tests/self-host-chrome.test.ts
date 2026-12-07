/**
 * The self-host BrowserShim's sessions against a real headless Chrome (skipped unless CHROME_BIN names one): what the
 * fake browser in self-host.test.ts cannot vouch for, that Chrome keeps a browser context (and its tabs and form
 * state) across connections, reports each target's context, and serves `/json/version`.
 *
 *   npx @puppeteer/browsers install chrome-headless-shell@stable   # prints the binary's path
 *   CHROME_BIN=<that path> node --experimental-strip-types --test tests/self-host-chrome.test.ts
 */
import assert from "node:assert/strict";
import { type ChildProcess, spawn } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it, type TestContext } from "node:test";
import { fileURLToPath } from "node:url";
import { unstable_startWorker } from "wrangler";
import { CamelRun } from "../sdk/src/index.ts";
import { cleanup, withTimeout } from "../worker/src/lib/reliable.ts";

const CHROME = process.env.CHROME_BIN;

/** How long any one step (Chrome's launch, a CDP command, an API call or run, a teardown step) may take before the test fails naming it. */
const STEP_MS = 30_000;

/** `p`, or a named DeadlineError once `ms` pass: a stuck step fails the test instead of hanging it. */
function within<T>(p: Promise<T>, what: string, ms = STEP_MS): Promise<T> {
  return withTimeout(p, ms, what);
}

/**
 * Teardown that always finishes (lib/reliable.ts `cleanup`): steps run newest first (Chrome is dead before its profile
 * is removed), every step runs even when an earlier one fails or stalls, and their errors are reported together. One
 * `t.after` per resource would not do: node:test runs those oldest first and stops at the first that throws, which
 * left Chrome and workerd running and the test file's process alive until CI cancelled the shard.
 */
function teardown(t: TestContext): (what: string, step: () => unknown) => void {
  const stack = cleanup({ timeoutMs: STEP_MS, label: "teardown" });
  t.after(() => stack.run());
  return (what, step) => stack.defer(step, what);
}

/** Kills Chrome's whole process group (the google-chrome wrapper's `cat`s and Chrome's helpers too) and waits for it. */
async function killChrome(chrome: ChildProcess): Promise<void> {
  if (chrome.exitCode === null && chrome.signalCode === null) {
    const exited = new Promise((resolve) => chrome.once("exit", resolve));
    try {
      process.kill(-chrome.pid!, "SIGKILL");
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== "ESRCH") throw err;
    }
    await exited;
  }
  chrome.stderr?.destroy();
}

/** One CDP command on a fresh browser connection; fails rather than waits if the connection closes or stalls. */
async function cdp(wsUrl: string, method: string, params: Record<string, unknown> = {}): Promise<Record<string, unknown>> {
  const ws = new WebSocket(wsUrl);
  try {
    return await within(
      new Promise((resolve, reject) => {
        ws.addEventListener("error", () => reject(new Error(`CDP ${method}: WebSocket error`)));
        ws.addEventListener("close", (ev: CloseEvent) => reject(new Error(`CDP ${method}: connection closed (${ev.code})`)));
        ws.addEventListener("message", (ev: MessageEvent) => {
          const m = JSON.parse(String(ev.data)) as { id?: number; result?: Record<string, unknown>; error?: { message: string } };
          if (m.id !== 1) return;
          if (m.error) reject(new Error(m.error.message));
          else resolve(m.result ?? {});
        });
        ws.addEventListener("open", () => ws.send(JSON.stringify({ id: 1, method, params })));
      }),
      `CDP ${method}`,
    );
  } finally {
    ws.close();
  }
}

describe("self-host BrowserShim sessions on a real Chrome", { skip: CHROME ? false : "set CHROME_BIN to a headless Chrome" }, () => {
  it("keeps a session's context and page state across runs, hides other contexts, and disposes it on close", async (t) => {
    const cleanup = teardown(t);
    const profile = mkdtempSync(join(tmpdir(), "camelrun-chrome-"));
    cleanup("remove Chrome's profile", () => rmSync(profile, { recursive: true, force: true, maxRetries: 5 }));
    // Its own process group, so teardown can kill everything it started by PID.
    const chrome = spawn(CHROME!, ["--headless", "--no-sandbox", "--disable-gpu", "--remote-debugging-port=0", `--user-data-dir=${profile}`, "about:blank"], { stdio: ["ignore", "ignore", "pipe"], detached: true });
    cleanup("kill Chrome", () => killChrome(chrome));
    // Chrome's stderr goes into the error if Chrome never prints its endpoint. In CI (2026-12-03/04) this test took 3 to
    // 31 s when it passed and failed three times waiting here, with nothing to say what Chrome was doing.
    let err = "";
    const browserWs = await within(
      new Promise<string>((resolve, reject) => {
        chrome.stderr!.on("data", (d: Buffer) => {
          err += d.toString();
          const m = /DevTools listening on (ws:\/\/\S+)/.exec(err);
          if (m) resolve(m[1]!);
        });
        chrome.on("error", reject);
        chrome.on("exit", (code, signal) => reject(new Error(`chrome exited ${code ?? signal}: ${err}`)));
      }),
      "Chrome's DevTools endpoint",
    ).catch((error: unknown) => {
      throw new Error(`${error instanceof Error ? error.message : String(error)}; Chrome's stderr: ${err.slice(-4000) || "(nothing)"}`, { cause: error });
    });
    const port = new URL(browserWs).port;
    // Another tenant's tab, in the default context.
    const foreign = await cdp(browserWs, "Target.createTarget", { url: "data:text/html,<title>Someone else's inbox</title>private" });

    const dir = mkdtempSync(join(tmpdir(), "camelrun-self-host-chrome-"));
    cleanup("remove the Worker's config", () => rmSync(dir, { recursive: true, force: true, maxRetries: 5 }));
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
          { name: "CODEMODE_SANDBOX", class_name: "CodemodeSandbox" },
        ],
      },
      migrations: [
        { tag: "v1", new_sqlite_classes: ["TenantDO", "AgentDO", "BrowserShimSessionDO"] },
        { tag: "codemode-sandbox-v1", new_classes: ["CodemodeSandbox"] },
      ],
    }));
    const worker = await within(unstable_startWorker({ config, dev: { persist: false, logLevel: "none", inspector: false } }), "start the Worker");
    cleanup("dispose the Worker", () => worker.dispose());
    const baseUrl = "https://self-host.test";
    const fetcher = worker.fetch.bind(worker) as unknown as typeof fetch;
    const { apiKey } = await within(CamelRun.createTenant({ baseUrl, fetch: fetcher, adminKey: admin, name: "self-host", initialCreditsUsd: 5 }), "create the tenant");
    const camel = new CamelRun({ baseUrl, fetch: fetcher, apiKey });
    cleanup("close the client", () => camel.close());

    const page = "data:text/html,<title>Log in</title><label>Name <input aria-label=\\\"Name\\\"></label><button>Send</button>";
    const agent = await within(camel.agents.upsert("chrome-sessions", { model: "mock/default", builtins: ["browser"] }), "upsert the agent");
    const run = await within(
      agent.run(
        [
          `[CALL:browser_open({"url":"${page}","name":"s1","engine":"chromium"})]`,
          '[CALL:browser_type({"ref":"e1","text":"Ada"})]',
          '[CALL:browser_tabs({"action":"list"})]',
          '[CALL:browser_live_view({})]',
        ].join(" "),
      ),
      "the first run",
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
    const again = await within(agent.run('[CALL:browser_snapshot({"session":"s1"})] [CALL:browser_close({"session":"s1"})]'), "the second run");
    assert.equal(again.status, "completed", JSON.stringify(again.error));
    assert.doesNotMatch(again.text, /This session was rebuilt/, again.text);
    assert.match(again.text, /textbox "Name"[^\n]*: "Ada"/, again.text);
    assert.match(again.text, /Closed browser session 's1'/);

    assert.deepEqual((await cdp(browserWs, "Target.getBrowserContexts")).browserContextIds, [], "closing disposes the context");
    const targets = (await cdp(browserWs, "Target.getTargets")).targetInfos as Array<{ targetId: string }>;
    assert.ok(targets.some((x) => x.targetId === foreign.targetId), "the default context's tab is untouched");
  });
});
