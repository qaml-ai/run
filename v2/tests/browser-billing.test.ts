import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import { unstable_startWorker } from "wrangler";
import { CamelRun } from "../sdk/src/index.ts";
import { BROWSER_PRICE_USD_PER_HOUR, browserCostUsd, browserMarkdown, type BrowserEnv, type BrowserUsage } from "../worker/src/browser.ts";

describe("browser billing: prices and reported usage", () => {
  it("prices Chromium at $0.12 per browser-hour to the millisecond with no minimum, and Kitesurf at $0", () => {
    assert.deepEqual(BROWSER_PRICE_USD_PER_HOUR, { chromium: 0.12, kitesurf: 0 });
    assert.equal(browserCostUsd("chromium", 3_600_000), 0.12);
    // 15 minutes: a quarter of $0.12.
    assert.equal(browserCostUsd("chromium", 15 * 60_000), 0.03);
    assert.equal(browserCostUsd("chromium", 30_000), 0.001);
    assert.equal(browserCostUsd("chromium", 1_000), 0.00003333);
    // One millisecond is billed as one millisecond (no rounding up to a second or a minute).
    assert.equal(browserCostUsd("chromium", 1), 0.00000003);
    assert.equal(browserCostUsd("kitesurf", 3_600_000), 0);
    assert.equal(browserCostUsd("cdp", 3_600_000), 0);
    assert.equal(browserCostUsd("chromium", Number.NaN), 0);
    // A session's captured rate wins over today's price.
    assert.equal(browserCostUsd("chromium", 3_600_000, 0.09), 0.09);
  });

  it("reports each response's engine and X-Browser-Ms-Used, failed and unreported ones included", async () => {
    const seen: BrowserUsage[] = [];
    const answer = (status: number, ms?: string) =>
      new Response(JSON.stringify(status === 200 ? { success: true, result: "# ok", meta: { status: 200 } } : { success: false, errors: [{ message: "boom" }] }), {
        status,
        headers: { "content-type": "application/json", ...(ms ? { "x-browser-ms-used": ms } : {}) },
      });
    const replies = [answer(200, "1500"), answer(200), answer(500, "90")];
    const env = { BROWSER: { quickAction: async () => replies.shift()! } as unknown as BrowserRun } as BrowserEnv;
    const onUsage = (u: BrowserUsage) => seen.push(u);
    await browserMarkdown(env, { url: "https://example.com", engine: "chromium" }, { onUsage });
    await browserMarkdown(env, { url: "https://example.com" }, { onUsage });
    await assert.rejects(browserMarkdown(env, { url: "https://example.com", engine: "chromium" }, { onUsage }), /boom/);
    const platform = { provider: "cloudflare", billing: "platform" } as const;
    assert.deepEqual(seen, [
      { ...platform, engine: "chromium", browserMsUsed: 1500 },
      { ...platform, engine: "kitesurf", browserMsUsed: undefined },
      { ...platform, engine: "chromium", browserMsUsed: 90 },
    ]);
  });
});

describe("browser billing in a run", () => {
  it("charges Chromium browser time to the run, Kitesurf nothing, and never guesses unreported time", async (t) => {
    const dir = mkdtempSync(join(tmpdir(), "camelrun-browser-billing-"));
    t.after(() => rmSync(dir, { recursive: true, force: true }));
    const name = "camelrun-browser-billing-test";
    const admin = "browser-billing-admin";
    const config = join(dir, "wrangler.json");
    writeFileSync(config, JSON.stringify({
      name,
      main: fileURLToPath(new URL("./fixtures/browser-billing-worker.ts", import.meta.url)),
      compatibility_date: "2026-11-05",
      compatibility_flags: ["nodejs_compat", "enhanced_error_serialization"],
      vars: { ADMIN_SECRET: admin, VAULT_SECRET: "browser-billing-vault-secret-32-bytes", CAMELFS_URL: "http://127.0.0.1:9", DEFAULT_MODEL: "mock/default" },
      services: [{ binding: "BROWSER", service: name, entrypoint: "FakeBrowser" }],
      durable_objects: { bindings: [{ name: "TENANT_DO", class_name: "TenantDO" }, { name: "AGENT_DO", class_name: "AgentDO" }, { name: "CODEMODE_SANDBOX", class_name: "CodemodeSandbox" }] },
      migrations: [{ tag: "v1", new_sqlite_classes: ["TenantDO", "AgentDO"] }, { tag: "codemode-sandbox-v1", new_classes: ["CodemodeSandbox"] }],
    }));
    const worker = await unstable_startWorker({ config, dev: { persist: false, logLevel: "none", inspector: false } });
    t.after(() => worker.dispose());
    const baseUrl = "https://browser-billing.test";
    const fetcher = worker.fetch.bind(worker) as unknown as typeof fetch;
    const { apiKey } = await CamelRun.createTenant({ baseUrl, fetch: fetcher, adminKey: admin, name: "browser-billing", initialCreditsUsd: 5 });
    const camel = new CamelRun({ baseUrl, fetch: fetcher, apiKey });
    t.after(() => camel.close());
    const agent = await camel.agents.upsert("browser", { model: "mock/default", builtins: ["browser"] });

    // 30 s of Chromium at $0.12 an hour: $0.001.
    const chromium = await agent.run('[CALL:browser_markdown {"url":"https://example.com/a?ms=30000","engine":"chromium"}]');
    assert.equal(chromium.status, "completed", JSON.stringify(chromium.error));
    assert.match(chromium.text, /Rendered by chromium/);
    assert.equal(chromium.usage.browserCalls, 1);
    assert.equal(chromium.usage.browserMs, 30000);
    assert.equal(chromium.usage.browserUsd, 0.001);
    const { totals } = await agent.getRun(chromium.id, { include: "responses" });
    assert.equal(totals?.toolCostUsd, 0.001);
    assert.equal(totals?.reconciles, true);
    assert.ok(chromium.usage.costUsd >= 0.001, `costUsd ${chromium.usage.costUsd}`);

    const kitesurf = await agent.run('[CALL:browser_markdown {"url":"https://example.com/b?ms=40000"}]');
    assert.equal(kitesurf.status, "completed", JSON.stringify(kitesurf.error));
    assert.match(kitesurf.text, /Rendered by kitesurf/);
    assert.equal(kitesurf.usage.browserCalls, 1);
    assert.equal(kitesurf.usage.browserMs, 40000);
    assert.equal(kitesurf.usage.browserUsd, undefined);

    // An agent that names the provider but no engine gets Kitesurf too.
    const named = await camel.agents.upsert("browser-named", { model: "mock/default", builtins: ["browser"], browser: { provider: "cloudflare" } });
    const namedRun = await named.run('[CALL:browser_markdown {"url":"https://example.com/d?ms=10"}]');
    assert.match(namedRun.text, /Rendered by kitesurf/);
    const chromiumAgent = await camel.agents.upsert("browser-chromium", { model: "mock/default", builtins: ["browser"], browser: { provider: "cloudflare", engine: "chromium" } });
    assert.match((await chromiumAgent.run('[CALL:browser_markdown {"url":"https://example.com/e?ms=10"}]')).text, /Rendered by chromium/);

    const unreported = await agent.run('[CALL:browser_markdown {"url":"https://example.com/c","engine":"chromium"}]');
    assert.equal(unreported.status, "completed", JSON.stringify(unreported.error));
    assert.equal(unreported.usage.browserCalls, 1);
    assert.equal(unreported.usage.browserMs, undefined);
    assert.equal(unreported.usage.browserUsd, undefined);
  });
});
