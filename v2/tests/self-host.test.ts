import assert from "node:assert/strict";
import { createServer, type IncomingMessage, type Server } from "node:http";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import { unstable_startWorker } from "wrangler";
import { CamelRun } from "../sdk/src/index.ts";
import { startFakeCdp } from "./helpers/fake-cdp.ts";

/** A stub Exa: answers every search, recording the key it was sent. */
async function startFakeExa(): Promise<{ url: string; keys: Array<string | undefined>; close(): Promise<void> }> {
  const keys: Array<string | undefined> = [];
  const server: Server = createServer((req: IncomingMessage, res) => {
    req.resume();
    req.on("end", () => {
      keys.push(req.headers["x-api-key"] as string | undefined);
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ results: [{ title: "Self-hosted Exa title", url: "https://example.com/exa", highlights: ["answered by the operator's Exa"], publishedDate: "2026-11-02" }] }));
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  return {
    url: `http://127.0.0.1:${(server.address() as { port: number }).port}/exa`,
    keys,
    close: async () => {
      server.closeAllConnections();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    },
  };
}

describe("self-host: the Worker with the AI and BROWSER shims bound (self-host/index.ts)", () => {
  it("searches through the AI shim's mapped provider and browses through the BROWSER shim's CDP endpoints", async (t) => {
    const exa = await startFakeExa();
    t.after(() => exa.close());
    const kitesurf = await startFakeCdp({ requireHeader: ["x-kitesurf", "local"] });
    t.after(() => kitesurf.close());
    const dir = mkdtempSync(join(tmpdir(), "camelrun-self-host-"));
    t.after(() => rmSync(dir, { recursive: true, force: true }));
    const name = "camelrun-self-host-test";
    const admin = "self-host-admin";
    const config = join(dir, "wrangler.json");
    writeFileSync(config, JSON.stringify({
      name,
      main: fileURLToPath(new URL("../self-host/index.ts", import.meta.url)),
      compatibility_date: "2026-03-24",
      compatibility_flags: ["nodejs_compat", "enhanced_error_serialization"],
      vars: {
        ADMIN_SECRET: admin,
        VAULT_SECRET: "self-host-vault-secret-32-bytes-xxxx",
        CAMELFS_URL: "http://127.0.0.1:9",
        DEFAULT_MODEL: "mock/default",
        CF_AI_GATEWAY_ID: "self-host",
        SELF_HOST_SEARCH_PROVIDERS: JSON.stringify({ ceramic: "exa" }),
        EXA_API_KEY: "operator-exa-key",
        WEB_SEARCH_EXA_URL: exa.url,
        BROWSER_KITESURF_CDP_URL: kitesurf.url,
        BROWSER_KITESURF_CDP_HEADERS: JSON.stringify({ "x-kitesurf": "local" }),
      },
      services: [
        { binding: "AI", service: name, entrypoint: "AiShim" },
        { binding: "BROWSER", service: name, entrypoint: "BrowserShim" },
      ],
      durable_objects: { bindings: [{ name: "TENANT_DO", class_name: "TenantDO" }, { name: "AGENT_DO", class_name: "AgentDO" }] },
      migrations: [{ tag: "v1", new_sqlite_classes: ["TenantDO", "AgentDO"] }],
    }));
    const worker = await unstable_startWorker({ config, dev: { persist: false, logLevel: "none", inspector: false } });
    t.after(() => worker.dispose());
    const baseUrl = "https://self-host.test";
    const fetcher = worker.fetch.bind(worker) as unknown as typeof fetch;
    const { apiKey } = await CamelRun.createTenant({ baseUrl, fetch: fetcher, adminKey: admin, name: "self-host", initialCreditsUsd: 5 });
    const camel = new CamelRun({ baseUrl, fetch: fetcher, apiKey });
    t.after(() => camel.close());

    const agent = await camel.agents.upsert("self-hosted", { model: "mock/default", builtins: ["web_search", "browser"] });

    // The default provider, cloudflare-ceramic, is answered by the operator's mapped Exa, and says so.
    const searched = await agent.run('[CALL:web_search {"query":"self host"}]');
    assert.equal(searched.status, "completed", JSON.stringify(searched.error));
    assert.match(searched.text, /Self-hosted Exa title/);
    assert.match(searched.text, /"provider":"cloudflare-ceramic"/);
    assert.match(searched.text, /"answeredBy":"exa"/);
    assert.deepEqual(exa.keys, ["operator-exa-key"]);

    // A provider the operator did not map is an error, not another provider.
    const linkup = await camel.agents.upsert("linkup", { model: "mock/default", builtins: ["web_search"], search: { provider: "cloudflare-linkup" } });
    const unmapped = await linkup.run('[CALL:web_search {"query":"self host"}]');
    assert.match(unmapped.text, /search_provider_not_configured: Cloudflare Web Search provider 'linkup' is not mapped/);
    assert.equal(exa.keys.length, 1);

    // The default engine, Kitesurf, runs on the operator's Kitesurf CDP endpoint (with its headers).
    const browsed = await agent.run('[CALL:browser_markdown {"url":"https://example.com/k"}]');
    assert.equal(browsed.status, "completed", JSON.stringify(browsed.error));
    assert.match(browsed.text, /From the fake CDP browser at https:\/\/example\.com\/k/);
    assert.equal(kitesurf.upgrades.at(-1)?.["x-kitesurf"], "local");
    assert.equal(browsed.usage.browserCalls, 1);

    // Chromium has no endpoint here: browser_not_configured, and Kitesurf is not used in its place.
    const upgrades = kitesurf.upgrades.length;
    const chromium = await agent.run('[CALL:browser_markdown {"url":"https://example.com/c","engine":"chromium"}]');
    assert.match(chromium.text, /browser_not_configured/);
    assert.match(chromium.text, /BROWSER_CDP_URL/);
    assert.equal(kitesurf.upgrades.length, upgrades);
  });
});
