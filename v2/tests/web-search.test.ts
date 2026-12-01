import assert from "node:assert/strict";
import { createServer, type IncomingMessage, type Server } from "node:http";
import { createServer as createNetServer } from "node:net";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import { unstable_startWorker } from "wrangler";
import { CamelRun } from "../sdk/src/index.ts";
import {
  parseResults,
  searchEndpoint,
  SEARCH_PRICE_USD,
  webSearch,
  WebSearchError,
  WEB_SEARCH_NOT_CONFIGURED,
} from "../worker/src/pi/web-search.ts";

const ADMIN_SECRET = "test-admin-secret-web-search";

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
const VAULT_SECRET = "test-vault-secret-web-search-32-bytes!";

type Call = { url: string; method: string; headers: Record<string, string>; body: Record<string, unknown> | null };

/** A stub fetch: answers per provider host and records what was sent. */
function stubFetch(answers: Partial<Record<"exa" | "brave" | "parallel", (call: Call) => Response | Promise<Response>>>) {
  const calls: Call[] = [];
  const fetcher = async (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
    const url = String(input);
    const headers: Record<string, string> = {};
    new Headers(init?.headers).forEach((v, k) => (headers[k] = v));
    const call: Call = { url, method: init?.method ?? "GET", headers, body: init?.body ? (JSON.parse(String(init.body)) as Record<string, unknown>) : null };
    calls.push(call);
    if (init?.signal?.aborted) throw init.signal.reason;
    const id = url.includes("exa.ai") ? "exa" : url.includes("brave.com") ? "brave" : url.includes("parallel.ai") ? "parallel" : null;
    const answer = id ? answers[id] : undefined;
    if (!answer) return new Response("{}", { status: 404 });
    return answer(call);
  };
  return { calls, fetcher };
}

const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });

const EXA_ANSWER = {
  results: [
    { title: "Node.js 24 LTS", url: "https://nodejs.org/en/blog/release/v24.0.0", publishedDate: "2026-10-28T00:00:00.000Z", highlights: ["Node.js 24 is the active LTS line."] },
    { title: "Not a web link", url: "javascript:alert(1)", highlights: ["dropped"] },
    { title: "Releases", url: "https://nodejs.org/en/about/previous-releases", highlights: ["Release schedule."] },
  ],
};
const BRAVE_ANSWER = {
  web: { results: [{ title: "Brave &amp; result", url: "https://example.com/brave", description: "A <strong>brave</strong> snippet", page_age: "2026-11-01T10:00:00" }] },
};
const PARALLEL_ANSWER = { results: [{ title: "Parallel result", url: "https://example.com/parallel", excerpts: ["one", "two"], publish_date: "2026-09-09" }] };

describe("web_search providers (stubbed fetch)", () => {
  const allKeys = { EXA_API_KEY: "exa-k", BRAVE_SEARCH_API_KEY: "brave-k", PARALLEL_API_KEY: "parallel-k" };

  it("asks Exa first, with highlights, and returns title, url, highlight and date", async () => {
    const { calls, fetcher } = stubFetch({ exa: () => json(EXA_ANSWER) });
    const out = await webSearch(allKeys, { query: "  node lts  ", limit: 2 }, { fetcher });
    assert.equal(out.provider, "exa");
    assert.equal(out.priceUsd, 0.007);
    assert.equal(calls.length, 1);
    assert.equal(calls[0]!.url, "https://api.exa.ai/search");
    assert.equal(calls[0]!.method, "POST");
    assert.equal(calls[0]!.headers["x-api-key"], "exa-k");
    assert.deepEqual(calls[0]!.body?.contents, { highlights: { maxCharacters: 1000 } });
    assert.equal(calls[0]!.body?.numResults, 2);
    assert.equal(calls[0]!.body?.query, "node lts");
    // The javascript: link is dropped and the limit applies to what is left.
    assert.deepEqual(out.results, [
      { title: "Node.js 24 LTS", url: "https://nodejs.org/en/blog/release/v24.0.0", highlight: "Node.js 24 is the active LTS line.", published: "2026-10-28" },
      { title: "Releases", url: "https://nodejs.org/en/about/previous-releases", highlight: "Release schedule." },
    ]);
  });

  it("falls back to Brave, then Parallel, on errors and missing keys", async () => {
    const down = stubFetch({ exa: () => json({ error: "boom" }, 500), brave: () => json(BRAVE_ANSWER) });
    const viaBrave = await webSearch(allKeys, { query: "q" }, { fetcher: down.fetcher });
    assert.equal(viaBrave.provider, "brave");
    assert.equal(viaBrave.priceUsd, 0.005);
    assert.deepEqual(down.calls.map((c) => new URL(c.url).host), ["api.exa.ai", "api.search.brave.com"]);
    const braveUrl = new URL(down.calls[1]!.url);
    assert.equal(braveUrl.searchParams.get("q"), "q");
    assert.equal(braveUrl.searchParams.get("count"), "5");
    assert.equal(down.calls[1]!.headers["x-subscription-token"], "brave-k");
    assert.deepEqual(viaBrave.results, [{ title: "Brave & result", url: "https://example.com/brave", snippet: "A brave snippet", published: "2026-11-01" }]);

    // Exa answers 401 (bad key), Brave is not JSON: Parallel answers.
    const both = stubFetch({
      exa: () => json({ error: "unauthorized" }, 401),
      brave: () => new Response("<html>oops</html>", { status: 200 }),
      parallel: () => json(PARALLEL_ANSWER),
    });
    const viaParallel = await webSearch(allKeys, { query: "q", limit: 50 }, { fetcher: both.fetcher });
    assert.equal(viaParallel.provider, "parallel");
    assert.equal(viaParallel.priceUsd, 0.001);
    assert.equal(both.calls[2]!.headers["x-api-key"], "parallel-k");
    assert.equal((both.calls[2]!.body?.advanced_settings as { max_results: number }).max_results, 10, "limit is capped at 10");
    assert.deepEqual(viaParallel.results, [{ title: "Parallel result", url: "https://example.com/parallel", highlight: "one … two", published: "2026-09-09" }]);

    // Only a Brave key: Exa is never asked.
    const braveOnly = stubFetch({ brave: () => json(BRAVE_ANSWER) });
    assert.equal((await webSearch({ BRAVE_SEARCH_API_KEY: "b" }, { query: "q" }, { fetcher: braveOnly.fetcher })).provider, "brave");
    assert.equal(braveOnly.calls.length, 1);
  });

  it("fails with a clear error when no provider is configured, or when every provider fails", async () => {
    const none = stubFetch({});
    await assert.rejects(webSearch({}, { query: "q" }, { fetcher: none.fetcher }), (err: unknown) => {
      assert.ok(err instanceof WebSearchError);
      assert.equal(err.configured, false);
      assert.equal(err.message, WEB_SEARCH_NOT_CONFIGURED);
      return true;
    });
    assert.equal(none.calls.length, 0);
    await assert.rejects(webSearch({ EXA_API_KEY: "  " }, { query: "q" }, { fetcher: none.fetcher }), /not configured/);

    const allDown = stubFetch({ exa: () => json({}, 503), brave: () => json({}, 429), parallel: () => { throw new TypeError("fetch failed"); } });
    await assert.rejects(webSearch(allKeys, { query: "q" }, { fetcher: allDown.fetcher }), (err: unknown) => {
      assert.ok(err instanceof WebSearchError && err.configured);
      assert.match(err.message, /exa answered HTTP 503; brave answered HTTP 429; parallel could not be reached/);
      assert.ok(!err.message.includes("exa-k") && !err.message.includes("brave-k"), "keys never reach the model");
      return true;
    });
    await assert.rejects(webSearch(allKeys, { query: "   " }, { fetcher: allDown.fetcher }), /non-empty query/);
  });

  it("gives up on a slow provider and honours the caller's abort", async () => {
    const slow = stubFetch({ brave: () => json(BRAVE_ANSWER) });
    // Exa never answers (until its deadline aborts the request); the search moves on to Brave.
    const hung = (input: string | URL | Request, init?: RequestInit) =>
      String(input).includes("exa.ai")
        ? new Promise<Response>((_, reject) => init?.signal?.addEventListener("abort", () => reject(init.signal!.reason)))
        : slow.fetcher(input, init);
    // AbortSignal.timeout's timer does not keep Node's event loop alive (Node 22 then ends the test with the
    // provider deadline still pending); hold the loop open while the deadline runs. Workers are unaffected.
    const keepAlive = setInterval(() => {}, 50);
    let out;
    try {
      out = await webSearch(allKeys, { query: "q" }, { fetcher: hung, timeoutMs: 100 });
    } finally {
      clearInterval(keepAlive);
    }
    assert.equal(out.provider, "brave");

    const ctrl = new AbortController();
    ctrl.abort(new Error("run aborted"));
    await assert.rejects(webSearch(allKeys, { query: "q" }, { fetcher: slow.fetcher, signal: ctrl.signal }), /run aborted/);
  });

  it("only honours loopback endpoint overrides outside production", () => {
    assert.equal(searchEndpoint({ WEB_SEARCH_EXA_URL: "http://127.0.0.1:9999/exa" }, "exa"), "http://127.0.0.1:9999/exa");
    assert.equal(searchEndpoint({ WEB_SEARCH_EXA_URL: "http://127.0.0.1:9999/exa", CAMELFS_BACKEND: "cloudflare" }, "exa"), "https://api.exa.ai/search");
    assert.equal(searchEndpoint({ WEB_SEARCH_BRAVE_URL: "https://evil.example/brave" }, "brave"), "https://api.search.brave.com/res/v1/web/search");
    assert.deepEqual(parseResults("exa", { results: "nope" }), []);
    assert.deepEqual(SEARCH_PRICE_USD, { exa: 0.007, brave: 0.005, parallel: 0.001 });
  });
});

describe("web_search in a run: billed per search at the provider's price", () => {
  let tempDir: string;
  let worker: Awaited<ReturnType<typeof unstable_startWorker>>;
  let workerUrl: string;
  let fake: Server;
  let fakeUrl: string;
  const seen: Array<{ path: string; key: string | undefined; query: string }> = [];

  before(async () => {
    fake = createServer((req: IncomingMessage, res) => {
      const chunks: Buffer[] = [];
      req.on("data", (c) => chunks.push(c as Buffer));
      req.on("end", () => {
        const url = new URL(req.url ?? "/", "http://fake");
        const raw = Buffer.concat(chunks).toString("utf8");
        const body = raw ? (JSON.parse(raw) as Record<string, unknown>) : {};
        const send = (status: number, payload: unknown, type = "application/json") => {
          res.writeHead(status, { "content-type": type });
          res.end(typeof payload === "string" ? payload : JSON.stringify(payload));
        };
        if (url.pathname === "/exa") {
          const query = String(body.query ?? "");
          seen.push({ path: "/exa", key: req.headers["x-api-key"] as string | undefined, query });
          if (query.includes("exa-down")) return send(500, { error: "down" });
          return send(200, { results: [{ title: "Exa result title", url: "https://example.com/exa", highlights: ["from exa"] }] });
        }
        if (url.pathname === "/brave") {
          seen.push({ path: "/brave", key: req.headers["x-subscription-token"] as string | undefined, query: url.searchParams.get("q") ?? "" });
          return send(200, { web: { results: [{ title: "Brave result title", url: "https://example.com/brave", description: "from brave" }] } });
        }
        // A tenant's own Anthropic key (BYOK): first call asks for web_search, second answers.
        if (url.pathname.endsWith("/v1/messages")) {
          const messages = Array.isArray(body.messages) ? (body.messages as Array<{ role?: string; content?: unknown }>) : [];
          const answered = messages.some((m) => Array.isArray(m.content) && (m.content as Array<{ type?: string }>).some((b) => b.type === "tool_result"));
          const ev = (name: string, data: unknown) => `event: ${name}\ndata: ${JSON.stringify(data)}\n\n`;
          const start = ev("message_start", { type: "message_start", message: { id: "msg_1", type: "message", role: "assistant", content: [], model: String(body.model ?? ""), stop_reason: null, usage: { input_tokens: 10, output_tokens: 0 } } });
          if (!answered) {
            return send(200, start +
              ev("content_block_start", { type: "content_block_start", index: 0, content_block: { type: "tool_use", id: "toolu_ws_1", name: "web_search", input: {} } }) +
              ev("content_block_delta", { type: "content_block_delta", index: 0, delta: { type: "input_json_delta", partial_json: JSON.stringify({ query: "byok search" }) } }) +
              ev("content_block_stop", { type: "content_block_stop", index: 0 }) +
              ev("message_delta", { type: "message_delta", delta: { stop_reason: "tool_use" }, usage: { output_tokens: 5 } }) +
              ev("message_stop", { type: "message_stop" }), "text/event-stream");
          }
          return send(200, start +
            ev("content_block_start", { type: "content_block_start", index: 0, content_block: { type: "text", text: "" } }) +
            ev("content_block_delta", { type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "searched" } }) +
            ev("content_block_stop", { type: "content_block_stop", index: 0 }) +
            ev("message_delta", { type: "message_delta", delta: { stop_reason: "end_turn" }, usage: { output_tokens: 5 } }) +
            ev("message_stop", { type: "message_stop" }), "text/event-stream");
        }
        return send(404, { error: url.pathname });
      });
    });
    await new Promise<void>((resolve) => fake.listen(0, "127.0.0.1", resolve));
    fakeUrl = `http://127.0.0.1:${(fake.address() as { port: number }).port}`;

    tempDir = mkdtempSync(join(tmpdir(), "camelrun-web-search-"));
    const configPath = join(tempDir, "wrangler.json");
    writeFileSync(
      configPath,
      JSON.stringify({
        name: "camelrun-web-search-test",
        main: fileURLToPath(new URL("../worker/src/index.ts", import.meta.url)),
        compatibility_date: "2026-03-24",
        compatibility_flags: ["nodejs_compat", "enhanced_error_serialization"],
        vars: {
          ADMIN_SECRET,
          VAULT_SECRET,
          CAMELFS_URL: "http://127.0.0.1:9",
          DEFAULT_MODEL: "mock/default",
          EXA_API_KEY: "exa-platform-key",
          BRAVE_SEARCH_API_KEY: "brave-platform-key",
          WEB_SEARCH_EXA_URL: `${fakeUrl}/exa`,
          WEB_SEARCH_BRAVE_URL: `${fakeUrl}/brave`,
        },
        durable_objects: {
          bindings: [
            { name: "TENANT_DO", class_name: "TenantDO" },
            { name: "AGENT_DO", class_name: "AgentDO" },
            { name: "VOICE_CALL_DO", class_name: "VoiceCallDO" },
          ],
        },
        migrations: [
          { tag: "v1", new_sqlite_classes: ["TenantDO", "AgentDO"] },
          { tag: "v2", new_sqlite_classes: ["VoiceCallDO"] },
        ],
      }),
    );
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
  });

  after(async () => {
    await worker?.dispose();
    fake?.closeAllConnections();
    await new Promise<void>((resolve) => fake?.close(() => resolve()));
    if (tempDir) rmSync(tempDir, { recursive: true, force: true });
  });


  async function waitForLedger(apiKey: string, match: (e: { refId: string; amountUsd: number; note: string | null }) => boolean) {
    const deadline = Date.now() + 10_000;
    for (;;) {
      const res = await fetch(`${workerUrl}/v2/billing`, { headers: { authorization: `Bearer ${apiKey}` } });
      const billing = (await res.json()) as { balanceUsd: number; recent: Array<{ refId: string; amountUsd: number; note: string | null }> };
      const hit = billing.recent.find(match);
      if (hit) return { hit, billing };
      if (Date.now() > deadline) throw new Error(`no matching ledger entry: ${JSON.stringify(billing.recent)}`);
      await new Promise((r) => setTimeout(r, 100));
    }
  }

  it("charges a platform-billed run the answering provider's price, with Exa first and Brave as fallback", async () => {
    const baseUrl = workerUrl;
    const { apiKey } = await CamelRun.createTenant({ baseUrl, adminKey: ADMIN_SECRET, name: "web-search", initialCreditsUsd: 5 });
    const camel = new CamelRun({ baseUrl, apiKey });
    const agent = await camel.agents.upsert("searcher", { model: "mock/default", builtins: ["web_search"] });

    const run = await agent.run('find it [CALL:web_search {"query":"node lts","limit":3}]');
    assert.equal(run.status, "completed", JSON.stringify(run.error));
    assert.match(run.text, /Exa result title/);
    assert.equal(run.usage.webSearches, 1);
    assert.equal(run.usage.webSearchUsd, 0.007);
    assert.ok(run.usage.costUsd >= 0.007 && run.usage.costUsd < 0.0075, `costUsd ${run.usage.costUsd}`);
    assert.deepEqual(seen.at(-1), { path: "/exa", key: "exa-platform-key", query: "node lts" });
    const { hit } = await waitForLedger(apiKey, (e) => e.refId === `run:${run.id}`);
    assert.ok(hit.amountUsd <= -0.007, `ledger ${hit.amountUsd}`);

    const fallback = await agent.run('again [CALL:web_search {"query":"exa-down please"}]');
    assert.equal(fallback.status, "completed");
    assert.match(fallback.text, /Brave result title/);
    assert.equal(fallback.usage.webSearches, 1);
    assert.equal(fallback.usage.webSearchUsd, 0.005);
    assert.deepEqual(seen.slice(-2).map((s) => s.path), ["/exa", "/brave"]);
    assert.equal(seen.at(-1)!.key, "brave-platform-key");
    await camel.close();
  });

  it("still charges the search when the run's model is on the tenant's own key (BYOK)", async () => {
    const baseUrl = workerUrl;
    const { apiKey } = await CamelRun.createTenant({ baseUrl, adminKey: ADMIN_SECRET, name: "web-search-byok", initialCreditsUsd: 5 });
    const camel = new CamelRun({ baseUrl, apiKey });
    await camel.providers.set("anthropic", { apiKey: "sk-ant-tenant-own", baseUrl: `${fakeUrl}/anthropic` });
    const agent = await camel.agents.upsert("byok-searcher", { model: "anthropic/claude-sonnet-4-5", builtins: ["web_search"] });
    const run = await agent.run("search for me");
    assert.equal(run.status, "completed", JSON.stringify(run.error));
    assert.equal(run.usage.byok, true);
    assert.equal(run.usage.webSearches, 1);
    assert.equal(run.usage.webSearchUsd, 0.007);
    // A BYOK run's own settlement bills only VM and agent time, so the search is its own ledger entry.
    const { hit } = await waitForLedger(apiKey, (e) => e.refId.startsWith("search:"));
    assert.equal(hit.amountUsd, -0.007);
    assert.match(hit.note ?? "", /Web search \(exa\)/);
    await camel.close();
  });
});
