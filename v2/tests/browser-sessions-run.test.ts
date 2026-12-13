import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import { unstable_startWorker } from "wrangler";
import { CamelRun } from "../sdk/src/index.ts";
import { FakeBrowser, serveFakeBrowser } from "./helpers/fake-browser.ts";

describe("browser sessions in a run (workerd, the account's cdp browser)", () => {
  it("opens, types, submits, waits, screenshots and closes across tool calls; validates credentials input", async (t) => {
    const browser = new FakeBrowser({
      persistent: false,
      pages: {
        "https://app.test/login": {
          title: "Log in",
          elements: [
            { role: "textbox", name: "Name", ref: true, type: "text" },
            { role: "button", name: "Send", ref: true, onClick: { submit: "https://app.test/thanks" } },
          ],
        },
      },
    });
    const served = await serveFakeBrowser(browser);
    t.after(() => served.close());
    const dir = mkdtempSync(join(tmpdir(), "camelrun-browser-sessions-"));
    t.after(() => rmSync(dir, { recursive: true, force: true }));
    const name = "camelrun-browser-sessions-test";
    const admin = "browser-sessions-admin";
    const config = join(dir, "wrangler.json");
    writeFileSync(config, JSON.stringify({
      name,
      main: fileURLToPath(new URL("./fixtures/browser-billing-worker.ts", import.meta.url)),
      compatibility_date: "2026-11-05",
      compatibility_flags: ["nodejs_compat", "enhanced_error_serialization"],
      vars: { ADMIN_SECRET: admin, VAULT_SECRET: "browser-sessions-vault-secret-32-bytes", CAMELFS_URL: "http://127.0.0.1:9", DEFAULT_MODEL: "mock/default" },
      services: [{ binding: "BROWSER", service: name, entrypoint: "FakeBrowser" }],
      durable_objects: { bindings: [{ name: "TENANT_DO", class_name: "TenantDO" }, { name: "AGENT_DO", class_name: "AgentDO" }, { name: "CODEMODE_SANDBOX", class_name: "CodemodeSandbox" }] },
      migrations: [{ tag: "v1", new_sqlite_classes: ["TenantDO", "AgentDO"] }, { tag: "codemode-sandbox-v1", new_classes: ["CodemodeSandbox"] }],
    }));
    const worker = await unstable_startWorker({ config, dev: { persist: false, logLevel: "none", inspector: false } });
    t.after(() => worker.dispose());
    const baseUrl = "https://browser-sessions.test";
    const fetcher = worker.fetch.bind(worker) as unknown as typeof fetch;
    const { apiKey } = await CamelRun.createTenant({ baseUrl, fetch: fetcher, adminKey: admin, name: "browser-sessions", initialCreditsUsd: 5 });
    const camel = new CamelRun({ baseUrl, fetch: fetcher, apiKey });
    t.after(() => camel.close());
    const api = (path: string, init: RequestInit = {}) =>
      fetcher(`${baseUrl}${path}`, { ...init, headers: { authorization: `Bearer ${apiKey}`, "content-type": "application/json", ...(init.headers ?? {}) } });

    const cloud = await camel.agents.upsert("cloud", { model: "mock/default", builtins: ["browser"], browser: { provider: "browser-use", proxyCountryCode: null } });
    const missingCloud = await cloud.run('[CALL:browser_open({})]');
    assert.match(missingCloud.text, /browser_provider_not_configured/);
    assert.match((await cloud.run('[CALL:browser_markdown({"url":"https://app.test/login"})]')).text, /requires browser_open/);
    for (const path of ["/v2/providers", "/v2/key-scopes/team/providers"]) {
      const write = await api(path + "/browser-use", { method: "PUT", body: JSON.stringify({ apiKey: "write-only-test-value" }) });
      assert.equal(write.status, 200);
      assert.doesNotMatch(await write.text(), /write-only-test-value/);
      const read = await api(path);
      assert.equal(read.status, 200);
      const text = await read.text();
      assert.match(text, /browser-use/);
      assert.doesNotMatch(text, /write-only-test-value|apiKey/);
    }

    const put = await api("/v2/providers/cdp", { method: "PUT", body: JSON.stringify({ baseUrl: served.url }) });
    assert.equal(put.status, 200, await put.clone().text());
    const agent = await camel.agents.upsert("sessions", { model: "mock/default", builtins: ["browser"], browser: { provider: "cdp" } });

    const run = await agent.run(
      [
        '[CALL:browser_open({"url":"https://app.test/login","name":"s1"})]',
        '[CALL:browser_type({"ref":"e1","text":"Ada","submit":true})]',
        '[CALL:browser_wait({"text":"Thanks Ada","timeoutMs":5000})]',
        '[CALL:browser_screenshot({"session":"s1"})]',
        '[CALL:browser_sessions({})]',
        '[CALL:browser_close({})]',
      ].join(" "),
    );
    assert.equal(run.status, "completed", JSON.stringify(run.error));
    assert.match(run.text, /Opened browser session 's1' \(the account's own CDP browser/);
    assert.match(run.text, /textbox "Name" \[ref=e1\]/);
    assert.match(run.text, /Typed 3 character\(s\) into textbox "Name" and pressed Enter/);
    assert.match(run.text, /Waited until text held/);
    assert.match(run.text, /Screenshot 2x1 image\/png of the viewport/);
    assert.match(run.text, /"status": "open"/);
    assert.match(run.text, /Closed browser session 's1'/);
    // One connection served every call: the session kept its state between tool calls.
    assert.equal(browser.connections, 1);
    assert.equal(run.usage.browserUsd, undefined, "the account's own browser is not billed by camelRun");

    // The session is closed: a call on it says so.
    const after = await agent.run('[CALL:browser_snapshot({"session":"s1"})]');
    assert.match(after.text, /browser_session_closed/);

    // A session outlives its run by default: the next run (a chat's next message) finds it open. The object holds no
    // socket between runs, so the account's CDP browser (like Kitesurf) is rebuilt at the last URL, and old refs go.
    const before = browser.connections;
    const first = await agent.run('[CALL:browser_open({"url":"https://app.test/login","name":"chat"})]');
    assert.match(first.text, /kept across runs/);
    const second = await agent.run('[CALL:browser_type({"session":"chat","ref":"e1","text":"Bo"})] [CALL:browser_snapshot({"session":"chat"})] [CALL:browser_close({"session":"chat"})]');
    assert.match(second.text, /browser_stale_ref/);
    assert.match(second.text, /This session was rebuilt/);
    assert.match(second.text, /textbox "Name" \[ref=e\d+\]/);
    assert.match(second.text, /Closed browser session 'chat'/);
    assert.equal(browser.connections, before + 2);

    // Run credentials: validated up front, never echoed.
    const bad = await api(`/v2/agents/sessions/runs`, { method: "POST", body: JSON.stringify({ prompt: "x", browserCredentials: [{ origin: "https://app.test/path", headers: { "X-Key": "secret-value-1" } }] }) });
    assert.equal(bad.status, 400);
    assert.match(await bad.text(), /exact origin/);
    const ok = await api(`/v2/agents/sessions/runs`, {
      method: "POST",
      body: JSON.stringify({ prompt: '[CALL:browser_open({"url":"https://app.test/login"})] [CALL:browser_close({})]', wait: true, browserCredentials: [{ origin: "https://app.test", headers: { "X-Key": "secret-value-1" } }] }),
    });
    const okText = await ok.text();
    assert.equal(ok.status, 200, okText);
    assert.doesNotMatch(okText, /secret-value-1/);
    const stateless = await api(`/v2/runs`, { method: "POST", body: JSON.stringify({ prompt: "x", browserCredentials: [] }) });
    assert.equal(stateless.status, 400);

    // Credential records: an exact origin is required.
    const rec = await api("/v2/providers/browser-credential-app", { method: "PUT", body: JSON.stringify({ baseUrl: "https://app.test/login", headers: { "X-Key": "k" } }) });
    assert.equal(rec.status, 400);
    const recOk = await api("/v2/providers/browser-credential-app", { method: "PUT", body: JSON.stringify({ baseUrl: "https://app.test", apiKey: "sid=abc" }) });
    assert.equal(recOk.status, 200, await recOk.clone().text());
    const withCred = await camel.agents.upsert("sessions-cred", { model: "mock/default", builtins: ["browser"], browser: { provider: "cdp", credentials: ["app", "missing"] } });
    const missing = await withCred.run('[CALL:browser_open({})]');
    assert.match(missing.text, /browser_credential_not_found/);
    const badSetting = await api("/v2/agents/sessions-bad", { method: "PUT", body: JSON.stringify({ model: "mock/default", browser: { provider: "cloudflare", maxSessions: 99 } }) });
    assert.equal(badSetting.status, 400);
  });
});
