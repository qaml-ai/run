import assert from "node:assert/strict";
import { createServer, type IncomingMessage, type Server } from "node:http";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import { unstable_startWorker } from "wrangler";
import { CamelRun } from "../sdk/src/index.ts";
import { FakeBrowser, serveFakeBrowser } from "./helpers/fake-browser.ts";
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

/** A stub Workers AI REST API (`POST {base}/run` with `{model, input}`): answers each System One question. */
async function startFakeWorkersAi(): Promise<{ base: string; requests: Array<{ path: string; auth?: string; body: { model: string; input: { questions: Record<string, { type: string; criteria?: Record<string, string> }> } } }>; close(): Promise<void> }> {
  const requests: Array<{ path: string; auth?: string; body: never }> = [];
  const server: Server = createServer((req: IncomingMessage, res) => {
    let raw = "";
    req.on("data", (c) => (raw += c));
    req.on("end", () => {
      const body = JSON.parse(raw) as { model: string; input: { questions: Record<string, { type: string; criteria?: Record<string, string> }> } };
      requests.push({ path: req.url ?? "", ...(req.headers.authorization ? { auth: req.headers.authorization } : {}), body: body as never });
      const answers: Record<string, unknown> = {};
      for (const [id, q] of Object.entries(body.input.questions ?? {})) {
        const labels = Object.keys(q.criteria ?? {});
        answers[id] = q.type === "choice"
          ? { type: "choice", choice: labels[0], confidence: 0.9, probabilities: Object.fromEntries(labels.map((l, i) => [l, i === 0 ? 0.9 : 0.1 / Math.max(1, labels.length - 1)])) }
          : { type: "noul", noul: 0.8 };
      }
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ success: true, errors: [], result: { model: body.model, answers, usage: { input_tokens: 120, output_tokens: 0 } } }));
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  return {
    base: `http://127.0.0.1:${(server.address() as { port: number }).port}/client/v4/accounts/acct-test/ai`,
    requests: requests as never,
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
      compatibility_date: "2026-11-05",
      compatibility_flags: ["nodejs_compat", "enhanced_error_serialization"],
      vars: {
        ADMIN_SECRET: admin,
        VAULT_SECRET: "self-host-vault-secret-32-bytes-xxxx",
        CAMELFS_URL: "http://127.0.0.1:9",
        DEFAULT_MODEL: "mock/default",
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
      durable_objects: { bindings: [{ name: "TENANT_DO", class_name: "TenantDO" }, { name: "AGENT_DO", class_name: "AgentDO" }, { name: "CODEMODE_SANDBOX", class_name: "CodemodeSandbox" }] },
      migrations: [{ tag: "v1", new_sqlite_classes: ["TenantDO", "AgentDO"] }, { tag: "codemode-sandbox-v1", new_classes: ["CodemodeSandbox"] }],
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

    // Workers AI models (AI.run) with no Workers AI REST configured: ai_run_not_configured, never another model.
    const decided = await camel.decisions.decide({ input: "I was charged twice", choices: ["billing", "technical"], model: "cloudflare/clef-flash" }).then(
      () => "resolved",
      (e: Error) => e.message,
    );
    assert.match(decided, /ai_run_not_configured: @cf\/cloudflare\/clef-flash runs on Workers AI/);

    // No session Durable Object bound: browser_open on Chromium says so.
    const noSessions = await agent.run('[CALL:browser_open({"url":"https://example.com/","engine":"chromium"})]');
    assert.match(noSessions.text, /browser_sessions_not_configured/);
  });

  it("runs Workers AI models over the REST API, and Chromium sessions as browser contexts on the operator's Chrome", async (t) => {
    const ai = await startFakeWorkersAi();
    t.after(() => ai.close());
    const browser = new FakeBrowser({
      persistent: true,
      pages: {
        "https://app.test/login": {
          title: "Log in",
          elements: [
            { role: "textbox", name: "Name", ref: true, type: "text" },
            { role: "button", name: "Send", ref: true, onClick: { submit: "https://app.test/thanks" } },
          ],
        },
        "https://secret.test/inbox": { title: "Someone else's inbox", text: "private", elements: [] },
      },
    });
    // Chrome reports the address it bound; the shim keeps the host it was configured with.
    const served = await serveFakeBrowser(browser, { reportedHost: "chrome-reported.invalid:9222" });
    t.after(() => served.close());
    const foreign = browser.newTab("https://secret.test/inbox");
    const dir = mkdtempSync(join(tmpdir(), "camelrun-self-host-"));
    t.after(() => rmSync(dir, { recursive: true, force: true }));
    const name = "camelrun-self-host-sessions-test";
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
        DEFAULT_MODEL: "azure/gpt-6-luna",
        SELF_HOST_WORKERS_AI_URL: ai.base,
        SELF_HOST_WORKERS_AI_API_TOKEN: "operator-workers-ai-token",
        BROWSER_CDP_URL: served.jsonVersionUrl,
        BROWSER_DEFAULT_ENGINE: "chromium",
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
    const worker = await unstable_startWorker({ config, dev: { persist: false, logLevel: "none", inspector: false } });
    t.after(() => worker.dispose());
    const baseUrl = "https://self-host.test";
    const fetcher = worker.fetch.bind(worker) as unknown as typeof fetch;
    const { apiKey } = await CamelRun.createTenant({ baseUrl, fetch: fetcher, adminKey: admin, name: "self-host", initialCreditsUsd: 5 });
    const camel = new CamelRun({ baseUrl, fetch: fetcher, apiKey });
    t.after(() => camel.close());

    // POST /v2/decisions with no model: the exact id and System One input, on the REST API.
    const decision = await camel.decisions.decide({ input: "I was charged twice", choices: ["billing", "technical"] });
    assert.equal(decision.choice, "billing");
    assert.equal(ai.requests.length, 1);
    assert.equal(ai.requests[0]!.path, "/client/v4/accounts/acct-test/ai/run");
    assert.equal(ai.requests[0]!.auth, "Bearer operator-workers-ai-token");
    assert.equal(ai.requests[0]!.body.model, "@cf/cloudflare/clef-2", "the exact Workers AI id, never rewritten");
    const [question] = Object.values(ai.requests[0]!.body.input.questions);
    assert.equal(question!.type, "choice");
    assert.deepEqual(Object.keys(question!.criteria ?? {}).sort(), ["billing", "technical"]);

    const classifier = await camel.agents.upsert("classifier", { model: "mock/default", builtins: ["codemode", "workflows"] });
    const code = 'return (await camelrun.decide({ input: "refund", choices: ["billing", "technical"] })).choice';
    const classified = await classifier.run(`[CALL:codemode(${JSON.stringify({ code })})]`);
    assert.match(classified.text, /billing/);
    assert.equal(ai.requests[1]?.body.model, "@cf/cloudflare/clef-2");
    const workflow = await classifier.runWorkflow(code, { idempotencyKey: "decision" });
    assert.equal(workflow.result, "billing", JSON.stringify(workflow));
    assert.equal(workflow.costUsd, 0.0000288);
    assert.equal(workflow.perModel?.["cloudflare/clef-2"]?.steps, 1);
    assert.equal(ai.requests[2]?.body.model, "@cf/cloudflare/clef-2");
    await classifier.runWorkflow(code, { idempotencyKey: "decision" });
    assert.equal(ai.requests.length, 3, "replay does not pay for another decision");

    const restricted = await camel.agents.upsert("restricted", {
      model: "mock/default", builtins: ["codemode", "workflows"], builtinTools: [],
    });
    await assert.rejects(restricted.runWorkflow(code), /decide is not a workflow method/);
    assert.equal(ai.requests.length, 3);

    const agent = await camel.agents.upsert("self-hosted-sessions", { model: "mock/default", builtins: ["browser"] });
    const run = await agent.run(
      [
        '[CALL:browser_open({"url":"https://app.test/login","name":"s1","engine":"chromium"})]',
        '[CALL:browser_type({"ref":"e1","text":"Ada","submit":true})]',
        '[CALL:browser_tabs({"action":"list"})]',
        '[CALL:browser_live_view({})]',
      ].join(" "),
    );
    assert.equal(run.status, "completed", JSON.stringify(run.error));
    assert.match(run.text, /Opened browser session 's1'/);
    assert.match(run.text, /textbox "Name" \[ref=e1\]/);
    assert.match(run.text, /Typed 3 character\(s\) into textbox "Name" and pressed Enter/);
    assert.doesNotMatch(run.text, /secret\.test|Someone else's inbox/, "another context's tab is not visible");
    assert.match(run.text, /browser_engine_unsupported: live view needs CDP Cloudflare\.getLiveView/);
    // The session is a browser context of its own; its tabs open in it; the browser URL came from /json/version on
    // the configured host.
    assert.equal(browser.contexts.size, 1);
    const [context] = [...browser.contexts];
    assert.ok([...browser.tabs.values()].some((tab) => tab.browserContextId === context && tab.doc.url.startsWith("https://app.test/")));
    assert.ok(served.paths.every((p) => p === "/devtools/browser/fake-1234"), served.paths.join(","));
    assert.equal(browser.commands.some((c) => c.method.startsWith("Cloudflare.")), false);

    // The next run reconnects to the same context: the page state survived (Chromium sessions are persistent).
    const again = await agent.run('[CALL:browser_snapshot({"session":"s1"})] [CALL:browser_close({"session":"s1"})]');
    assert.equal(again.status, "completed", JSON.stringify(again.error));
    assert.doesNotMatch(again.text, /This session was rebuilt/);
    assert.match(again.text, /Closed browser session 's1'/);
    assert.deepEqual(browser.disposedContexts, [context], "closing the session disposes its context");
    assert.ok(browser.tabs.has(foreign.targetId), "the default context's tab is untouched");

    // A Chromium Quick Action runs in a context of its own, disposed afterwards.
    const disposed = browser.disposedContexts.length;
    const quick = await agent.run('[CALL:browser_markdown {"url":"https://app.test/login","engine":"chromium"}]');
    assert.equal(quick.status, "completed", JSON.stringify(quick.error));
    assert.equal(browser.disposedContexts.length, disposed + 1);
    const qaContext = browser.disposedContexts.at(-1);
    assert.ok(browser.commands.some((c) => c.method === "Target.createTarget" && c.params.browserContextId === qaContext));
    assert.equal(browser.contexts.size, 0);
  });
});
