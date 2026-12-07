/**
 * `usage.tool_recorded`, an opt-in webhook event type: one event per answered web search and per browser call, on the
 * model events' outbox (signed, retried on server errors) with a stable id, so a retried delivery is the same event.
 * Only endpoints that name it get it: not `usage.recorded` subscribers, not `*`. Model events are unchanged.
 */
import assert from "node:assert/strict";
import { createServer, type IncomingHttpHeaders, type Server } from "node:http";
import { createServer as createNetServer } from "node:net";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import { unstable_startWorker } from "wrangler";
import { CamelRun } from "../sdk/src/index.ts";
import { startFakeCdp, type FakeCdp } from "./helpers/fake-cdp.ts";
import { FakeBrowser as FakeSessionBrowser, serveFakeBrowser } from "./helpers/fake-browser.ts";

const ADMIN_SECRET = "test-admin-secret-usage-tool-events";
const VAULT_SECRET = "test-vault-secret-usage-tool-events-32b";
const CONTEXT = { org: "org-1", workspace: "ws-1", thread: "thread-1" };

type Delivery = { path: string; headers: IncomingHttpHeaders; body: string; event: { id: string; type: string; data: Record<string, unknown> } };
const TOOL_EVENT = "usage.tool_recorded";

async function getFreePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const srv = createNetServer();
    srv.on("error", reject);
    srv.listen(0, "127.0.0.1", () => {
      const addr = srv.address();
      const port = typeof addr === "object" && addr ? addr.port : 0;
      srv.close((err) => (err ? reject(err) : resolve(port)));
    });
  });
}

describe("usage.tool_recorded for web searches and browser calls", () => {
  let tempDir: string;
  let worker: Awaited<ReturnType<typeof unstable_startWorker>>;
  let workerUrl: string;
  let fake: Server;
  let fakeUrl: string;
  let cdp: FakeCdp;
  let camel: CamelRun;
  let apiKey: string;
  const deliveries: Delivery[] = [];
  /** Event ids answered 500 once already: every tool usage event's first delivery fails, so each is retried. */
  const failedOnce = new Set<string>();

  before(async () => {
    fake = createServer((req, res) => {
      const chunks: Buffer[] = [];
      req.on("data", (c) => chunks.push(c as Buffer));
      req.on("end", () => {
        const url = new URL(req.url ?? "/", "http://fake");
        const raw = Buffer.concat(chunks).toString("utf8");
        const send = (status: number, payload: unknown) => {
          res.writeHead(status, { "content-type": "application/json" });
          res.end(JSON.stringify(payload));
        };
        if (url.pathname.startsWith("/hook")) {
          const event = JSON.parse(raw) as Delivery["event"];
          deliveries.push({ path: url.pathname, headers: req.headers, body: raw, event });
          // A receiver that refuses the new type: its 4xx is final.
          if (url.pathname === "/hook-refuse") return send(400, { error: "unknown event type" });
          if (url.pathname === "/hook-tool" && !failedOnce.has(event.id)) {
            failedOnce.add(event.id);
            return send(500, { error: "try again" });
          }
          return send(200, { ok: true });
        }
        const body = raw ? (JSON.parse(raw) as Record<string, unknown>) : {};
        if (url.pathname === "/exa") {
          if (String(body.query ?? "").includes("exa-down")) return send(500, { error: "down" });
          return send(200, { results: [{ title: "Exa result", url: "https://example.com/exa", highlights: ["exa"] }] });
        }
        if (url.pathname === "/brave") {
          return send(200, { web: { results: [{ title: "Brave result", url: "https://example.com/brave", description: "brave" }] } });
        }
        return send(404, { error: url.pathname });
      });
    });
    await new Promise<void>((resolve) => fake.listen(0, "127.0.0.1", resolve));
    fakeUrl = `http://127.0.0.1:${(fake.address() as { port: number }).port}`;
    cdp = await startFakeCdp();

    tempDir = mkdtempSync(join(tmpdir(), "camelrun-usage-tool-events-"));
    const name = "camelrun-usage-tool-events-test";
    const configPath = join(tempDir, "wrangler.json");
    writeFileSync(configPath, JSON.stringify({
      name,
      main: fileURLToPath(new URL("./fixtures/usage-tool-events-worker.ts", import.meta.url)),
      compatibility_date: "2026-11-05",
      compatibility_flags: ["nodejs_compat", "enhanced_error_serialization"],
      vars: {
        DURABLE_TASK_ENGINE: "cloudflare_workflows",
        ADMIN_SECRET,
        VAULT_SECRET,
        CAMELFS_URL: "http://127.0.0.1:9",
        DEFAULT_MODEL: "mock/default",
        EXA_API_KEY: "exa-platform-key",
        BRAVE_SEARCH_API_KEY: "brave-platform-key",
        WEB_SEARCH_EXA_URL: `${fakeUrl}/exa`,
        WEB_SEARCH_BRAVE_URL: `${fakeUrl}/brave`,
      },
      services: [
        { binding: "AI", service: name, entrypoint: "FakeAi" },
        { binding: "BROWSER", service: name, entrypoint: "FakeBrowser" },
      ],
      durable_objects: {
        bindings: [
          { name: "TENANT_DO", class_name: "TenantDO" },
          { name: "AGENT_DO", class_name: "AgentDO" },
          { name: "VOICE_CALL_DO", class_name: "VoiceCallDO" },
          { name: "CODEMODE_SANDBOX", class_name: "CodemodeSandbox" },
        ],
      },
      workflows: [{ name: "usage-events-agent-deletion", binding: "AGENT_DELETION_WORKFLOW", class_name: "AgentDeletionWorkflow" }],
      migrations: [
        { tag: "v1", new_sqlite_classes: ["TenantDO", "AgentDO"] },
        { tag: "v2", new_sqlite_classes: ["VoiceCallDO"] },
        { tag: "codemode-sandbox-v1", new_classes: ["CodemodeSandbox"] },
      ],
    }));
    const port = await getFreePort();
    worker = await unstable_startWorker({
      config: configPath,
      dev: { persist: false, server: { hostname: "127.0.0.1", port }, logLevel: "none", inspector: false },
    });
    workerUrl = `http://127.0.0.1:${port}`;
    const deadline = Date.now() + 15_000;
    while (Date.now() < deadline) {
      try {
        if ((await fetch(`${workerUrl}/healthz`)).ok) break;
      } catch {}
      await new Promise((r) => setTimeout(r, 50));
    }
    ({ apiKey } = await CamelRun.createTenant({ baseUrl: workerUrl, adminKey: ADMIN_SECRET, name: "usage-tool-events", initialCreditsUsd: 5 }));
    camel = new CamelRun({ baseUrl: workerUrl, apiKey });
    // Three endpoints: one names the new type, one only usage.recorded, one every event (`*`, the default).
    await camel.webhooks.create({ url: `${fakeUrl}/hook-tool`, events: [TOOL_EVENT] });
    await camel.webhooks.create({ url: `${fakeUrl}/hook-usage`, events: ["usage.recorded"] });
    await camel.webhooks.create({ url: `${fakeUrl}/hook-all` });
  });

  after(async () => {
    await camel?.close();
    await worker?.dispose();
    await cdp?.close();
    fake?.closeAllConnections();
    await new Promise<void>((resolve) => fake?.close(() => resolve()));
    if (tempDir) rmSync(tempDir, { recursive: true, force: true });
  });

  /**
   * The run's events of `kind` delivered to `path`, once `count` distinct ones arrived; a tool event's first delivery to
   * /hook-tool fails, so each is waited for until it was redelivered.
   */
  async function eventsOf(runId: string, kind: string, count: number, path = kind === "response" ? "/hook-usage" : "/hook-tool", timeoutMs = 20_000): Promise<Delivery[]> {
    const deadline = Date.now() + timeoutMs;
    for (;;) {
      const mine = deliveries.filter((d) => d.path === path && d.event.data.runId === runId && d.event.data.kind === kind);
      const ids = new Set(mine.map((d) => d.event.id));
      const retried = path !== "/hook-tool" || [...ids].every((id) => mine.filter((d) => d.event.id === id).length >= 2);
      if (ids.size >= count && retried) return mine;
      if (Date.now() > deadline) throw new Error(`expected ${count} ${kind} events for ${runId}: ${JSON.stringify(deliveries.map((d) => d.event))}`);
      await new Promise((r) => setTimeout(r, 100));
    }
  }

  /** One event per call: every delivery of an id is the same signed body, and the delivery header names the id. */
  function single(mine: Delivery[]): Delivery["event"] {
    const ids = new Set(mine.map((d) => d.event.id));
    assert.equal(ids.size, 1, `one event, got ${[...ids].join(", ")}`);
    for (const d of mine) {
      assert.equal(d.body, mine[0]!.body, "a retry redelivers the same event");
      assert.equal(d.event.type, TOOL_EVENT);
      assert.equal(d.headers["x-camelrun-event"], TOOL_EVENT);
      assert.equal(d.headers["x-camelrun-delivery"], d.event.id);
      assert.match(String(d.headers["x-camelrun-signature"]), /v1=[0-9a-f]{64}/);
    }
    return mine[0]!.event;
  }

  it("sends one search event per answered search: platform, fallback and the tenant's own key (BYOK)", async () => {
    await camel.settings.update({ defaultModel: "mock/account" });
    const agent = await camel.agents.upsert("searcher", {
      builtins: ["web_search"],
      toolIdentity: { subject: "owner", context: CONTEXT },
    });
    const run = await agent.run('[CALL:web_search {"query":"node lts"}]', { actor: "user-1" });
    assert.equal(run.status, "completed", JSON.stringify(run.error));
    assert.equal(run.usage.webSearches, 1);
    const event = single(await eventsOf(run.id, "search", 1));
    const callId = event.data.callId;
    assert.equal(typeof callId, "string");
    assert.equal(event.id, `evt_usage_search_${encodeURIComponent(callId as string)}_${run.id}`, "a stable id per call");
    assert.deepEqual(event.data, {
      agentId: agent.id,
      runId: run.id,
      actor: "user-1",
      context: CONTEXT,
      kind: "search",
      model: "web_search:cloudflare-ceramic",
      provider: "cloudflare-ceramic",
      searches: 1,
      billingMode: "platform",
      costUsd: 0.00025,
      callId,
      cost: { usd: 0.00025, source: "catalog" },
    });

    // Model responses keep their event, unchanged in shape.
    const responses = await eventsOf(run.id, "response", 1);
    for (const { event: model } of responses) {
      assert.deepEqual(Object.keys(model.data).sort(), ["actor", "agentId", "cacheRead", "context", "cost", "input", "kind", "model", "output", "runId"]);
      assert.equal(model.data.model, "mock/account");
      assert.equal(model.data.actor, "user-1");
      assert.equal(model.data.runId, run.id);
      assert.equal((model.data.cost as { source: string }).source, "catalog");
      assert.match(model.id, /^evt_/);
      assert.doesNotMatch(model.id, /^evt_usage_/);
      assert.equal(model.type, "usage.recorded");
    }
    // `*` gets the model events as before; neither it nor the usage.recorded endpoint gets the tool event.
    await eventsOf(run.id, "response", 1, "/hook-all");
    assert.deepEqual(deliveries.filter((d) => d.path !== "/hook-tool" && d.event.type === TOOL_EVENT), []);
    assert.ok(deliveries.filter((d) => d.path === "/hook-tool").every((d) => d.event.type === TOOL_EVENT), "the opt-in endpoint gets only its type");

    // A fallback answered: the event names it and what failed first.
    const withFallback = await camel.agents.upsert("fallback-searcher", {
      model: "mock/default",
      builtins: ["web_search"],
      search: { provider: "exa", fallback: ["brave"] },
      toolIdentity: { subject: "owner", context: CONTEXT },
    });
    const fellBack = await withFallback.run('[CALL:web_search {"query":"exa-down please"}]', { actor: "user-2" });
    assert.equal(fellBack.status, "completed", JSON.stringify(fellBack.error));
    const fb = single(await eventsOf(fellBack.id, "search", 1));
    assert.equal(fb.data.provider, "brave");
    assert.deepEqual(fb.data.fallbackFrom, [{ provider: "exa", code: "search_provider_failed" }]);
    assert.equal(fb.data.billingMode, "platform");
    assert.equal(fb.data.costUsd, 0.005);
    assert.equal(fb.data.actor, "user-2");

    // The tenant's own Exa key: still an event, at $0 to camelRun.
    const put = await fetch(`${workerUrl}/v2/providers/exa`, {
      method: "PUT",
      headers: { authorization: `Bearer ${apiKey}`, "content-type": "application/json" },
      body: JSON.stringify({ apiKey: "tenant-exa-key" }),
    });
    assert.equal(put.status, 200, await put.clone().text());
    const own = await camel.agents.upsert("own-exa", {
      model: "mock/default",
      builtins: ["web_search"],
      search: { provider: "exa" },
      toolIdentity: { subject: "owner", context: CONTEXT },
    });
    const ownRun = await own.run('[CALL:web_search {"query":"own key"}]', { actor: "user-3" });
    assert.equal(ownRun.status, "completed", JSON.stringify(ownRun.error));
    const byok = single(await eventsOf(ownRun.id, "search", 1));
    assert.equal(byok.data.provider, "exa");
    assert.equal(byok.data.billingMode, "byok");
    assert.equal(byok.data.costUsd, 0);
    assert.deepEqual(byok.data.cost, { usd: 0, source: "catalog" });
    assert.equal(byok.data.fallbackFrom, undefined);

    // A failed search (nothing answered) is no usage and no event.
    const down = await agent.run('[CALL:web_search {"query":"cf-down"}]', { actor: "user-1" });
    await eventsOf(down.id, "response", 1);
    await new Promise((r) => setTimeout(r, 1_500));
    assert.equal(deliveries.filter((d) => d.event.data.runId === down.id && d.event.data.kind === "search").length, 0);
  });

  it("takes a receiver's 4xx on the new type as final: delivered once, not retried", async () => {
    const { apiKey: otherKey } = await CamelRun.createTenant({ baseUrl: workerUrl, adminKey: ADMIN_SECRET, name: "usage-tool-events-refuse", initialCreditsUsd: 5 });
    const other = new CamelRun({ baseUrl: workerUrl, apiKey: otherKey });
    try {
      await other.webhooks.create({ url: `${fakeUrl}/hook-refuse`, events: [TOOL_EVENT] });
      const agent = await other.agents.upsert("refused", { model: "mock/default", builtins: ["web_search"], toolIdentity: { subject: "owner", context: CONTEXT } });
      const run = await agent.run('[CALL:web_search {"query":"refused"}]', { actor: "user-5" });
      assert.equal(run.status, "completed", JSON.stringify(run.error));
      await eventsOf(run.id, "search", 1, "/hook-refuse");
      // A retry would come after 1 s, then 2 s.
      await new Promise((r) => setTimeout(r, 4_000));
      assert.equal(deliveries.filter((d) => d.path === "/hook-refuse" && d.event.data.runId === run.id).length, 1);
    } finally {
      await other.close();
    }
  });

  it("sends one browser event per browser call: Chromium priced, Kitesurf $0, unreported time null, a tenant's CDP browser BYOK", async () => {
    const agent = await camel.agents.upsert("browser", {
      model: "mock/default",
      builtins: ["browser"],
      toolIdentity: { subject: "owner", context: CONTEXT },
    });
    // 40 s of Chromium at $0.12 an hour: $0.00133333.
    const chromium = await agent.run('[CALL:browser_markdown {"url":"https://example.com/a?ms=40000","engine":"chromium"}]', { actor: "user-1" });
    assert.equal(chromium.status, "completed", JSON.stringify(chromium.error));
    const ev = single(await eventsOf(chromium.id, "browser", 1));
    const callId = ev.data.callId as string;
    assert.equal(ev.id, `evt_usage_browser_${encodeURIComponent(callId)}_0_${chromium.id}`);
    assert.deepEqual(ev.data, {
      agentId: agent.id,
      runId: chromium.id,
      actor: "user-1",
      context: CONTEXT,
      kind: "browser",
      model: "browser:chromium",
      provider: "cloudflare",
      engine: "chromium",
      browserMs: 40000,
      billingMode: "platform",
      costUsd: 0.00133333,
      callId,
      cost: { usd: 0.00133333, source: "catalog" },
    });

    const kitesurf = await agent.run('[CALL:browser_markdown {"url":"https://example.com/b?ms=40000"}]', { actor: "user-1" });
    const ks = single(await eventsOf(kitesurf.id, "browser", 1));
    assert.equal(ks.data.engine, "kitesurf");
    assert.equal(ks.data.browserMs, 40000);
    assert.equal(ks.data.costUsd, 0);

    const unreported = await agent.run('[CALL:browser_markdown {"url":"https://example.com/c","engine":"chromium"}]', { actor: "user-1" });
    const un = single(await eventsOf(unreported.id, "browser", 1));
    assert.equal(un.data.browserMs, null);
    assert.equal(un.data.costUsd, 0);

    // The tenant's own CDP browser: the tenant's cost, reported at $0.
    const put = await fetch(`${workerUrl}/v2/providers/cdp`, {
      method: "PUT",
      headers: { authorization: `Bearer ${apiKey}`, "content-type": "application/json" },
      body: JSON.stringify({ baseUrl: cdp.url }),
    });
    assert.equal(put.status, 200, await put.clone().text());
    const own = await camel.agents.upsert("cdp-browser", {
      model: "mock/default",
      builtins: ["browser"],
      browser: { provider: "cdp" },
      toolIdentity: { subject: "owner", context: CONTEXT },
    });
    const ownRun = await own.run('[CALL:browser_markdown {"url":"https://example.com/y"}]', { actor: "user-4" });
    assert.equal(ownRun.status, "completed", JSON.stringify(ownRun.error));
    assert.match(ownRun.text, /From the fake CDP browser/);
    const byok = single(await eventsOf(ownRun.id, "browser", 1));
    assert.equal(byok.data.provider, "cdp");
    assert.equal(byok.data.engine, "cdp");
    assert.equal(byok.data.billingMode, "byok");
    assert.equal(byok.data.costUsd, 0);
    assert.equal(byok.data.actor, "user-4");
  });

  it("sends one browser event for an interactive session's time when it is closed in a run; the stateless tools keep theirs", async () => {
    const sessionBrowser = new FakeSessionBrowser({
      persistent: false,
      pages: { "https://app.test/home": { title: "Home", elements: [{ role: "button", name: "Go", ref: true }] } },
    });
    const served = await serveFakeBrowser(sessionBrowser);
    const { apiKey: otherKey } = await CamelRun.createTenant({ baseUrl: workerUrl, adminKey: ADMIN_SECRET, name: "usage-tool-events-sessions", initialCreditsUsd: 5 });
    const other = new CamelRun({ baseUrl: workerUrl, apiKey: otherKey });
    try {
      await other.webhooks.create({ url: `${fakeUrl}/hook-tool`, events: [TOOL_EVENT] });
      const put = await fetch(`${workerUrl}/v2/providers/cdp`, {
        method: "PUT",
        headers: { authorization: `Bearer ${otherKey}`, "content-type": "application/json" },
        body: JSON.stringify({ baseUrl: served.url }),
      });
      assert.equal(put.status, 200, await put.clone().text());
      const agent = await other.agents.upsert("session-browser", {
        model: "mock/default",
        builtins: ["browser"],
        browser: { provider: "cdp" },
        toolIdentity: { subject: "owner", context: CONTEXT },
      });
      const run = await agent.run(
        '[CALL:browser_open({"url":"https://app.test/home","name":"s1"})] [CALL:browser_snapshot({"session":"s1"})] [CALL:browser_close({"session":"s1"})]',
        { actor: "user-6" },
      );
      assert.equal(run.status, "completed", JSON.stringify(run.error));
      assert.match(run.text, /Closed browser session 's1'/);
      const ev = single(await eventsOf(run.id, "browser", 1));
      const callId = ev.data.callId as string;
      assert.match(callId, /^session:/, "a session's time is named by its session, not a tool call");
      assert.equal(ev.id, `evt_usage_browser_${encodeURIComponent(callId)}_0_${run.id}`);
      assert.equal(ev.data.actor, "user-6");
      assert.equal(ev.data.provider, "cdp");
      assert.equal(ev.data.engine, "cdp");
      assert.equal(ev.data.model, "browser:cdp");
      assert.equal(typeof ev.data.browserMs, "number");
      assert.equal(ev.data.billingMode, "byok");
      assert.equal(ev.data.costUsd, 0);
      assert.equal(ev.data.closedBy, "close");
      assert.equal(typeof ev.data.idleMs, "number", "a session's event says how long it sat idle");
      assert.ok((ev.data.idleMs as number) >= 0 && (ev.data.idleMs as number) <= (ev.data.browserMs as number));
      assert.equal(ev.data.closedInRunId, undefined, "closed in the run that opened it");
      // The session tools themselves bill nothing per call: the close is the run's only browser event.
      await new Promise((r) => setTimeout(r, 1_000));
      assert.equal(new Set(deliveries.filter((d) => d.event.data.runId === run.id && d.event.data.kind === "browser").map((d) => d.event.id)).size, 1);

      // With sessions on, the stateless form (url, no session) is still one Quick Action and one event per response.
      const cfAgent = await other.agents.upsert("session-stateless", { model: "mock/default", builtins: ["browser"], toolIdentity: { subject: "owner", context: CONTEXT } });
      const stateless = await cfAgent.run('[CALL:browser_markdown {"url":"https://example.com/s?ms=40000","engine":"chromium"}]', { actor: "user-6" });
      assert.equal(stateless.status, "completed", JSON.stringify(stateless.error));
      const st = single(await eventsOf(stateless.id, "browser", 1));
      assert.doesNotMatch(st.data.callId as string, /^session:/);
      assert.equal(st.data.browserMs, 40000);
      assert.equal(st.data.costUsd, 0.00133333);
    } finally {
      await other.close();
      await served.close();
    }
  });

  it("sends one event for a session closed outside the run that opened it, on the opening run's identity", async () => {
    const sessionBrowser = new FakeSessionBrowser({
      persistent: false,
      pages: { "https://app.test/home": { title: "Home", elements: [{ role: "button", name: "Go", ref: true }] } },
    });
    const served = await serveFakeBrowser(sessionBrowser);
    const { apiKey: otherKey } = await CamelRun.createTenant({ baseUrl: workerUrl, adminKey: ADMIN_SECRET, name: "usage-tool-events-late-sessions", initialCreditsUsd: 5 });
    const other = new CamelRun({ baseUrl: workerUrl, apiKey: otherKey });
    try {
      await other.webhooks.create({ url: `${fakeUrl}/hook-tool`, events: [TOOL_EVENT] });
      const put = await fetch(`${workerUrl}/v2/providers/cdp`, {
        method: "PUT",
        headers: { authorization: `Bearer ${otherKey}`, "content-type": "application/json" },
        body: JSON.stringify({ baseUrl: served.url }),
      });
      assert.equal(put.status, 200, await put.clone().text());
      const spec = { model: "mock/default", builtins: ["browser"], browser: { provider: "cdp" as const }, toolIdentity: { subject: "owner", context: CONTEXT } };
      const agent = await other.agents.upsert("late-sessions", spec);
      const sessionEvents = (name: string) => deliveries.filter((d) => d.event.type === TOOL_EVENT && d.event.data.callId === `session:${name}`);

      // The opening run (actor user-7) keeps three sessions open past its end: one is ephemeral, one idles out.
      const opener = await agent.run(
        '[CALL:browser_open({"url":"https://app.test/home","name":"later"})] [CALL:browser_open({"url":"https://app.test/home","name":"idler","idleTimeoutSeconds":30})] [CALL:browser_open({"url":"https://app.test/home","name":"eph","ephemeral":true})]',
        { actor: "user-7" },
      );
      assert.equal(opener.status, "completed", JSON.stringify(opener.error));
      const identity = { agentId: agent.id, runId: opener.id, actor: "user-7", context: CONTEXT, kind: "browser", model: "browser:cdp", provider: "cdp", engine: "cdp", billingMode: "byok", costUsd: 0 };
      const expectEvent = (ev: Delivery["event"], name: string, extra: Record<string, unknown>) => {
        assert.equal(ev.id, `evt_usage_browser_${encodeURIComponent(`session:${name}`)}_0_${opener.id}`, "the id a close in the opening run has");
        assert.equal(typeof ev.data.browserMs, "number");
        assert.equal(typeof ev.data.idleMs, "number");
        const { browserMs: _ms, idleMs: _idle, ...rest } = ev.data;
        assert.deepEqual(rest, { ...identity, callId: `session:${name}`, cost: { usd: 0, source: "catalog" }, ...extra });
      };

      // The ephemeral session closes at its run's end.
      const eph = (await eventsOf(opener.id, "browser", 1)).filter((d) => d.event.data.callId === "session:eph");
      expectEvent(single(eph), "eph", { closedBy: "run_end" });

      // A later run with another actor closes a session: the event is the opening run's, naming the closing run.
      const closer = await agent.run('[CALL:browser_close({"session":"later"})]', { actor: "user-8" });
      assert.equal(closer.status, "completed", JSON.stringify(closer.error));
      assert.match(closer.text, /Closed browser session 'later'/);
      await eventsOf(opener.id, "browser", 2);
      expectEvent(single(sessionEvents("later")), "later", { closedBy: "close", closedInRunId: closer.id });
      assert.equal(deliveries.filter((d) => d.event.type === TOOL_EVENT && d.event.data.runId === closer.id).length, 0, "no event under the closing run's id");

      // A session opened by a run without an actor sends no event, even when a run with one closes it.
      const anon = await agent.run('[CALL:browser_open({"url":"https://app.test/home","name":"anon"})]');
      assert.equal(anon.status, "completed", JSON.stringify(anon.error));
      const anonCloser = await agent.run('[CALL:browser_close({"session":"anon"})]', { actor: "user-9" });
      assert.match(anonCloser.text, /Closed browser session 'anon'/);

      // The idle reaper closes the 30 s session.
      await eventsOf(opener.id, "browser", 3, "/hook-tool", 75_000);
      expectEvent(single(sessionEvents("idler")), "idler", { closedBy: "idle" });

      // Agent delete closes what is still open: one event, sent although the agent's outbox goes with it. (Without the
      // events queue it is delivered once, directly, so its first delivery is not made to fail here.)
      const doomed = await other.agents.upsert("late-sessions-deleted", spec);
      const doomedRun = await doomed.run('[CALL:browser_open({"url":"https://app.test/home","name":"gone"})]', { actor: "user-10" });
      assert.equal(doomedRun.status, "completed", JSON.stringify(doomedRun.error));
      failedOnce.add(`evt_usage_browser_${encodeURIComponent("session:gone")}_0_${doomedRun.id}`);
      await doomed.delete();
      const deadline = Date.now() + 20_000;
      while (sessionEvents("gone").length === 0 && Date.now() < deadline) await new Promise((r) => setTimeout(r, 100));
      const gone = single(sessionEvents("gone"));
      assert.equal(gone.id, `evt_usage_browser_${encodeURIComponent("session:gone")}_0_${doomedRun.id}`);
      assert.equal(gone.data.runId, doomedRun.id);
      assert.equal(gone.data.actor, "user-10");
      assert.equal(gone.data.closedBy, "agent_delete");
      assert.equal(gone.data.closedInRunId, undefined);

      // No duplicates: each session is one event id, delivered once more only for the receiver's 500.
      await new Promise((r) => setTimeout(r, 2_500));
      for (const name of ["eph", "later", "idler"]) {
        const mine = sessionEvents(name);
        assert.equal(new Set(mine.map((d) => d.event.id)).size, 1, name);
        assert.equal(mine.length, 2, `${name}: one failed delivery and its retry`);
      }
      assert.equal(sessionEvents("gone").length, 1);
      assert.equal(sessionEvents("anon").length, 0, "no event for a session opened without an actor");
    } finally {
      await other.close();
      await served.close();
    }
  });

  it("sends no tool usage event for a run without an actor, as for model responses", async () => {
    const agent = await camel.agents.upsert("anonymous", { model: "mock/default", builtins: ["web_search", "browser"] });
    const run = await agent.run('[CALL:web_search {"query":"anon"}]');
    assert.equal(run.status, "completed", JSON.stringify(run.error));
    assert.equal(run.usage.webSearches, 1);
    await new Promise((r) => setTimeout(r, 1_500));
    // The `*` endpoint gets the run's lifecycle events; no usage event of either type comes for it.
    assert.equal(deliveries.filter((d) => d.event.data.runId === run.id && d.event.type.startsWith("usage.")).length, 0);

    // Across every run above: tool events reached only the endpoints that named the type.
    const toolEvents = deliveries.filter((d) => d.event.type === TOOL_EVENT);
    assert.ok(toolEvents.length >= 8, `tool events ${toolEvents.length}`);
    assert.deepEqual([...new Set(toolEvents.map((d) => d.path))].sort(), ["/hook-refuse", "/hook-tool"]);
    assert.ok(deliveries.some((d) => d.path === "/hook-all" && d.event.type === "usage.recorded"));
  });
});
