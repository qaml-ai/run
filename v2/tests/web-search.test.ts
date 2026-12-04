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
  normalizeSearchConfig,
  parseResults,
  resolveSearchPlan,
  scrubProviderMessage,
  searchEndpoint,
  SEARCH_PRICE_USD,
  webSearch,
  WebSearchError,
} from "../worker/src/pi/web-search.ts";

const ADMIN_SECRET = "test-admin-secret-web-search";
/** The SDK's agent config, plus the server's `keyScope` (not in the SDK's types). */
type AgentInput = Parameters<CamelRun["agents"]["upsert"]>[1];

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

/** A stand-in for the AI binding: records each websearch request and answers with `answer`. */
function fakeAi(answer: (req: Record<string, unknown>) => Response | Promise<Response>) {
  const calls: Array<Record<string, unknown>> = [];
  return { calls, AI: { websearch: async (req: Record<string, unknown>) => (calls.push(req), answer(req)) } };
}

const CF_ANSWER = {
  items: [
    { title: "Ceramic &amp; result", url: "https://example.com/ceramic", description: "A <b>long</b> page description", lastModifiedDate: "2026-11-30T04:39:48" },
    { title: "not a link", url: "ftp://example.com/x", description: "dropped" },
  ],
  metadata: { query: "q", requestId: "r", latencyMs: 4 },
};

const errCode = (code: string, message?: RegExp) => (err: unknown) => {
  assert.ok(err instanceof WebSearchError, String(err));
  assert.equal(err.code, code, err.message);
  if (message) assert.match(err.message, message);
  return true;
};

describe("web_search providers (stubbed)", () => {
  const allKeys = { EXA_API_KEY: "exa-k", BRAVE_SEARCH_API_KEY: "brave-k", PARALLEL_API_KEY: "parallel-k" };

  it("searches Cloudflare Web Search through the AI binding, naming the provider every time", async () => {
    for (const [id, name, price] of [["cloudflare-ceramic", "ceramic", 0.00025], ["cloudflare-exa", "exa", 0.007], ["cloudflare-linkup", "linkup", 0.005]] as const) {
      const ai = fakeAi(() => Response.json(CF_ANSWER));
      const out = await webSearch({ AI: ai.AI, CF_AI_GATEWAY_ID: "gw-1" }, { query: " q ", limit: 3 }, { provider: id });
      assert.deepEqual(ai.calls, [{ gatewayId: "gw-1", query: "q", provider: name, limit: 3 }], "provider is explicit and byokAlias is never sent");
      assert.equal(out.provider, id);
      assert.equal(out.billing, "platform");
      assert.equal(out.priceUsd, price);
      assert.deepEqual(out.results, [{ title: "Ceramic & result", url: "https://example.com/ceramic", snippet: "A long page description", published: "2026-11-30" }]);
      assert.equal(out.fallbackFrom, undefined);
    }
  });

  it("defaults to cloudflare-ceramic, else WEB_SEARCH_DEFAULT_PROVIDER, else the agent's own", () => {
    assert.deepEqual(resolveSearchPlan({}), { provider: "cloudflare-ceramic" });
    assert.deepEqual(resolveSearchPlan({ WEB_SEARCH_DEFAULT_PROVIDER: "brave" }), { provider: "brave" });
    assert.deepEqual(resolveSearchPlan({ WEB_SEARCH_DEFAULT_PROVIDER: "brave" }, { provider: "exa", fallback: ["parallel"] }), { provider: "exa", fallback: ["parallel"] });
    assert.deepEqual(resolveSearchPlan({}, { fallback: ["brave"] }), { provider: "cloudflare-ceramic", fallback: ["brave"] });
    assert.throws(() => resolveSearchPlan({ WEB_SEARCH_DEFAULT_PROVIDER: "google" }), errCode("search_not_configured", /google/));
  });

  it("says Cloudflare search is not configured without the AI binding, and never picks another provider", async () => {
    const { calls, fetcher } = stubFetch({ exa: () => json(EXA_ANSWER) });
    await assert.rejects(webSearch({ ...allKeys, CF_AI_GATEWAY_ID: "gw" }, { query: "q" }, { provider: "cloudflare-ceramic" }, { fetcher }), errCode("search_not_configured", /AI binding/));
    assert.equal(calls.length, 0, "the platform's Exa key is not used in Ceramic's place");
  });

  it("runs through the account's default AI Gateway unless CF_AI_GATEWAY_ID names another", async () => {
    const ai = fakeAi(() => Response.json(CF_ANSWER));
    await webSearch({ AI: ai.AI }, { query: "q" }, { provider: "cloudflare-ceramic" });
    await webSearch({ AI: ai.AI, CF_AI_GATEWAY_ID: "  " }, { query: "q" }, { provider: "cloudflare-ceramic" });
    await webSearch({ AI: ai.AI, CF_AI_GATEWAY_ID: "mine" }, { query: "q" }, { provider: "cloudflare-ceramic" });
    assert.deepEqual(ai.calls.map((c) => c.gatewayId), ["default", "default", "mine"]);
  });

  it("names the provider and a scrubbed error when Cloudflare fails; a stand-in's coded error keeps its code", async () => {
    const down = fakeAi(() => new Response(JSON.stringify({ errors: [{ message: "quota for 'secret query text' hit, token abcdefghijklmnopqrstuvwxyz0123456789" }] }), { status: 429 }));
    await assert.rejects(
      webSearch({ AI: down.AI, CF_AI_GATEWAY_ID: "gw" }, { query: "secret query text" }, { provider: "cloudflare-ceramic" }),
      (err: unknown) => {
        errCode("search_provider_failed", /^search_provider_failed: cloudflare-ceramic answered HTTP 429 \(quota for '<redacted>' hit, token <redacted>\)$/)(err);
        return true;
      },
    );
    const shim = fakeAi(() => {
      throw new Error("search_provider_not_configured: ceramic is not mapped to a provider on this self-hosted deployment");
    });
    await assert.rejects(webSearch({ AI: shim.AI, CF_AI_GATEWAY_ID: "gw" }, { query: "q" }, { provider: "cloudflare-ceramic" }), errCode("search_provider_not_configured", /not mapped/));
    const answered = fakeAi(() => Response.json({ ...CF_ANSWER, metadata: { ...CF_ANSWER.metadata, answeredBy: "brave" } }));
    assert.equal((await webSearch({ AI: answered.AI, CF_AI_GATEWAY_ID: "gw" }, { query: "q" }, { provider: "cloudflare-ceramic" })).answeredBy, "brave");
    assert.equal(scrubProviderMessage("bad key exa-k for q", "q", ["exa-k"]), "bad key <redacted> for q");
  });

  it("asks a direct provider on the platform key: Exa with highlights, Brave, Parallel", async () => {
    const { calls, fetcher } = stubFetch({ exa: () => json(EXA_ANSWER), brave: () => json(BRAVE_ANSWER), parallel: () => json(PARALLEL_ANSWER) });
    const out = await webSearch(allKeys, { query: "  node lts  ", limit: 2 }, { provider: "exa" }, { fetcher });
    assert.equal(out.provider, "exa");
    assert.equal(out.priceUsd, 0.007);
    assert.equal(calls[0]!.url, "https://api.exa.ai/search");
    assert.equal(calls[0]!.headers["x-api-key"], "exa-k");
    assert.deepEqual(calls[0]!.body?.contents, { highlights: { maxCharacters: 1000 } });
    assert.equal(calls[0]!.body?.numResults, 2);
    assert.deepEqual(out.results, [
      { title: "Node.js 24 LTS", url: "https://nodejs.org/en/blog/release/v24.0.0", highlight: "Node.js 24 is the active LTS line.", published: "2026-10-28" },
      { title: "Releases", url: "https://nodejs.org/en/about/previous-releases", highlight: "Release schedule." },
    ]);
    const brave = await webSearch(allKeys, { query: "q" }, { provider: "brave" }, { fetcher });
    assert.equal(brave.priceUsd, 0.005);
    assert.equal(new URL(calls[1]!.url).searchParams.get("count"), "5");
    assert.equal(calls[1]!.headers["x-subscription-token"], "brave-k");
    assert.deepEqual(brave.results, [{ title: "Brave & result", url: "https://example.com/brave", snippet: "A brave snippet", published: "2026-11-01" }]);
    const parallel = await webSearch(allKeys, { query: "q", limit: 50 }, { provider: "parallel" }, { fetcher });
    assert.equal(parallel.priceUsd, 0.001);
    assert.equal((calls[2]!.body?.advanced_settings as { max_results: number }).max_results, 10, "limit is capped at 10");
    assert.deepEqual(parallel.results, [{ title: "Parallel result", url: "https://example.com/parallel", highlight: "one … two", published: "2026-09-09" }]);
  });

  it("a provider's error body is read small and briefly: a stalled one does not hold the search, a huge one is capped", async () => {
    let cancelled = false;
    const stalled = stubFetch({
      exa: () => new Response(new ReadableStream<Uint8Array>({
        start: c => c.enqueue(new TextEncoder().encode('{"error":"rate limited')),
        cancel: () => void (cancelled = true),
      }), { status: 429 }),
    });
    const started = Date.now();
    await assert.rejects(
      webSearch(allKeys, { query: "q" }, { provider: "exa" }, { fetcher: stalled.fetcher, timeoutMs: 20_000 }),
      errCode("search_provider_failed", /^search_provider_failed: exa answered HTTP 429/),
    );
    assert.ok(Date.now() - started < 10_000, "the stalled error body is given up on after 2 s, not the 20 s deadline");
    assert.equal(cancelled, true);
    const huge = stubFetch({ exa: () => json({ error: `boom ${"x".repeat(5_000_000)}` }, 500) });
    await assert.rejects(webSearch(allKeys, { query: "q" }, { provider: "exa" }, { fetcher: huge.fetcher }), (err: Error) => {
      assert.match(err.message, /^search_provider_failed: exa answered HTTP 500/);
      assert.ok(err.message.length < 10_000, `message is ${err.message.length} chars`);
      return true;
    });
  });

  it("has no implicit chain: a failing provider is an error even when others have keys", async () => {
    const down = stubFetch({ exa: () => json({ error: "boom" }, 500), brave: () => json(BRAVE_ANSWER) });
    await assert.rejects(webSearch(allKeys, { query: "q" }, { provider: "exa" }, { fetcher: down.fetcher }), errCode("search_provider_failed", /^search_provider_failed: exa answered HTTP 500 \(boom\)$/));
    assert.deepEqual(down.calls.map((c) => new URL(c.url).host), ["api.exa.ai"], "Brave is never asked");
    await assert.rejects(webSearch({ BRAVE_SEARCH_API_KEY: "b" }, { query: "q" }, { provider: "exa" }, { fetcher: down.fetcher }), errCode("search_provider_not_configured", /EXA_API_KEY/));
    await assert.rejects(webSearch({ EXA_API_KEY: "  " }, { query: "q" }, { provider: "exa" }, { fetcher: down.fetcher }), errCode("search_provider_not_configured"));
    assert.equal(down.calls.length, 1);
    await assert.rejects(webSearch(allKeys, { query: "   " }, { provider: "exa" }, { fetcher: down.fetcher }), /non-empty query/);
  });

  it("falls back only to listed providers, in order, and reports what failed first", async () => {
    const both = stubFetch({ exa: () => json({ error: "unauthorized" }, 401), brave: () => new Response("<html>oops</html>"), parallel: () => json(PARALLEL_ANSWER) });
    const out = await webSearch(allKeys, { query: "q" }, { provider: "exa", fallback: ["brave", "parallel"] }, { fetcher: both.fetcher });
    assert.equal(out.provider, "parallel");
    assert.equal(out.priceUsd, 0.001);
    assert.deepEqual(out.fallbackFrom, [
      { provider: "exa", code: "search_provider_failed", message: "exa answered HTTP 401 (unauthorized)" },
      { provider: "brave", code: "search_provider_failed", message: "brave answered with something other than JSON (or more than 2097152 bytes)" },
    ]);
    // Cloudflare fails, and the listed Brave answers.
    const ai = fakeAi(() => new Response("{}", { status: 503 }));
    const braveUp = stubFetch({ brave: () => json(BRAVE_ANSWER) });
    const fromCf = await webSearch({ ...allKeys, AI: ai.AI }, { query: "q" }, { provider: "cloudflare-ceramic", fallback: ["brave"] }, { fetcher: braveUp.fetcher });
    assert.equal(fromCf.provider, "brave");
    assert.equal(fromCf.fallbackFrom?.[0]?.provider, "cloudflare-ceramic");
    assert.equal(fromCf.fallbackFrom?.[0]?.code, "search_provider_failed");

    const allDown = stubFetch({ exa: () => json({}, 503), brave: () => json({}, 429), parallel: () => { throw new TypeError("fetch failed"); } });
    await assert.rejects(
      webSearch(allKeys, { query: "q" }, { provider: "exa", fallback: ["brave", "parallel"] }, { fetcher: allDown.fetcher }),
      (err: unknown) => {
        errCode("search_provider_failed", /every listed provider failed: exa \(search_provider_failed\): exa answered HTTP 503; brave \(search_provider_failed\): brave answered HTTP 429; parallel \(search_provider_failed\): parallel could not be reached/)(err);
        assert.ok(!(err as Error).message.includes("exa-k") && !(err as Error).message.includes("brave-k"), "keys never reach the model");
        return true;
      },
    );
  });

  it("gives up on a slow provider and honours the caller's abort", async () => {
    const hung = (_input: string | URL | Request, init?: RequestInit) =>
      new Promise<Response>((_, reject) => init?.signal?.addEventListener("abort", () => reject(init.signal!.reason)));
    const slowAi = { websearch: () => new Promise<Response>(() => {}) };
    // AbortSignal.timeout's timer does not keep Node's event loop alive (Node 22 then ends the test with the
    // provider deadline still pending); hold the loop open while the deadline runs. Workers are unaffected.
    const keepAlive = setInterval(() => {}, 50);
    try {
      await assert.rejects(webSearch(allKeys, { query: "q" }, { provider: "exa" }, { fetcher: hung, timeoutMs: 100 }), errCode("search_provider_failed", /did not answer within 100 ms/));
      await assert.rejects(webSearch({ AI: slowAi, CF_AI_GATEWAY_ID: "gw" }, { query: "q" }, { provider: "cloudflare-ceramic" }, { timeoutMs: 100 }), errCode("search_provider_failed", /did not answer within 100 ms/));
    } finally {
      clearInterval(keepAlive);
    }
    const ctrl = new AbortController();
    ctrl.abort(new Error("run aborted"));
    await assert.rejects(webSearch(allKeys, { query: "q" }, { provider: "exa" }, { fetcher: hung, signal: ctrl.signal }), /run aborted/);
  });

  it("validates the search setting and only honours loopback endpoint overrides outside production", () => {
    assert.deepEqual(normalizeSearchConfig({ provider: "brave", fallback: ["exa"] }), { provider: "brave", fallback: ["exa"] });
    assert.deepEqual(normalizeSearchConfig({ fallback: [] }), {});
    assert.equal(normalizeSearchConfig(null), null);
    assert.throws(() => normalizeSearchConfig({ provider: "google" }), /search.provider/);
    assert.throws(() => normalizeSearchConfig({ provider: "exa", fallback: ["exa"] }), /must not repeat/);
    assert.throws(() => normalizeSearchConfig({ providers: ["exa"] }), /not a setting/);
    assert.equal(searchEndpoint({ WEB_SEARCH_EXA_URL: "http://127.0.0.1:9999/exa" }, "exa"), "http://127.0.0.1:9999/exa");
    assert.equal(searchEndpoint({ WEB_SEARCH_EXA_URL: "http://127.0.0.1:9999/exa", CAMELFS_BACKEND: "cloudflare" }, "exa"), "https://api.exa.ai/search");
    assert.equal(searchEndpoint({ WEB_SEARCH_BRAVE_URL: "https://evil.example/brave" }, "brave"), "https://api.search.brave.com/res/v1/web/search");
    assert.deepEqual(parseResults("exa", { results: "nope" }), []);
    assert.deepEqual(SEARCH_PRICE_USD, { "cloudflare-ceramic": 0.00025, "cloudflare-exa": 0.007, "cloudflare-linkup": 0.005, exa: 0.007, brave: 0.005, parallel: 0.001 });
  });
});

describe("web_search in a run: billed per search at the provider's price", () => {
  let tempDir: string;
  let worker: Awaited<ReturnType<typeof unstable_startWorker>>;
  let workerUrl: string;
  let fake: Server;
  let fakeUrl: string;
  const seen: Array<{ path: string; key: string | undefined; query: string }> = [];
  const seenHeaders: Array<Record<string, string | string[] | undefined>> = [];

  before(async () => {
    fake = createServer((req: IncomingMessage, res) => {
      const chunks: Buffer[] = [];
      req.on("data", (c) => chunks.push(c as Buffer));
      req.on("end", () => {
        const url = new URL(req.url ?? "/", "http://fake");
        const raw = Buffer.concat(chunks).toString("utf8");
        const body = raw ? (JSON.parse(raw) as Record<string, unknown>) : {};
        seenHeaders.push(req.headers);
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
        if (url.pathname === "/tenant-brave") {
          seen.push({ path: "/tenant-brave", key: req.headers["x-subscription-token"] as string | undefined, query: url.searchParams.get("q") ?? "" });
          return send(200, { web: { results: [{ title: "Tenant Brave title", url: "https://example.com/tenant-brave", description: "from the tenant's host" }] } });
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
        main: fileURLToPath(new URL("./fixtures/web-search-worker.ts", import.meta.url)),
        compatibility_date: "2026-11-05",
        compatibility_flags: ["nodejs_compat", "enhanced_error_serialization"],
        vars: {
          ADMIN_SECRET,
          VAULT_SECRET,
          CAMELFS_URL: "http://127.0.0.1:9",
          DEFAULT_MODEL: "mock/default",
          CF_AI_GATEWAY_ID: "gw-test",
          EXA_API_KEY: "exa-platform-key",
          BRAVE_SEARCH_API_KEY: "brave-platform-key",
          WEB_SEARCH_EXA_URL: `${fakeUrl}/exa`,
          WEB_SEARCH_BRAVE_URL: `${fakeUrl}/brave`,
        },
        services: [{ binding: "AI", service: "camelrun-web-search-test", entrypoint: "FakeAi" }],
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

  it("searches Cloudflare Ceramic by default, and a named provider only when the agent says so", async () => {
    const baseUrl = workerUrl;
    const { apiKey } = await CamelRun.createTenant({ baseUrl, adminKey: ADMIN_SECRET, name: "web-search", initialCreditsUsd: 5 });
    const camel = new CamelRun({ baseUrl, apiKey });
    const agent = await camel.agents.upsert("searcher", { model: "mock/default", builtins: ["web_search"] });

    const run = await agent.run('find it [CALL:web_search {"query":"node lts","limit":3}]');
    assert.equal(run.status, "completed", JSON.stringify(run.error));
    assert.match(run.text, /Cloudflare ceramic result/);
    assert.match(run.text, /via ceramic on gateway gw-test, limit 3/);
    assert.match(run.text, /"provider":"cloudflare-ceramic"/);
    assert.doesNotMatch(run.text, /byok/);
    assert.equal(run.usage.webSearches, 1);
    assert.equal(run.usage.webSearchUsd, 0.00025);
    const { hit } = await waitForLedger(apiKey, (e) => e.refId === `run:${run.id}`);
    assert.ok(hit.amountUsd <= -0.00025, `ledger ${hit.amountUsd}`);

    // Cloudflare fails: the tool fails, naming the provider, without echoing the query; nothing else is asked.
    const before = seen.length;
    const down = await agent.run('again [CALL:web_search {"query":"cf-down private words"}]');
    assert.match(down.text, /search_provider_failed: cloudflare-ceramic answered HTTP 502/);
    assert.doesNotMatch(down.text, /cf-down private words.*upstream/);
    assert.equal(down.usage.webSearches, undefined);
    assert.equal(seen.length, before, "no direct provider was asked");

    const exa = await camel.agents.upsert("exa-searcher", { model: "mock/default", builtins: ["web_search"], search: { provider: "exa" } });
    const viaExa = await exa.run('find it [CALL:web_search {"query":"node lts","limit":3}]');
    assert.match(viaExa.text, /Exa result title/);
    assert.equal(viaExa.usage.webSearchUsd, 0.007);
    assert.deepEqual(seen.at(-1), { path: "/exa", key: "exa-platform-key", query: "node lts" });

    const failing = await exa.run('again [CALL:web_search {"query":"exa-down please"}]');
    assert.match(failing.text, /search_provider_failed: exa answered HTTP 500/);
    assert.equal(seen.at(-1)!.path, "/exa", "Brave is not asked without a fallback");

    const withFallback = await camel.agents.upsert("fallback-searcher", { model: "mock/default", builtins: ["web_search"], search: { provider: "exa", fallback: ["brave"] } });
    const fellBack = await withFallback.run('again [CALL:web_search {"query":"exa-down please"}]');
    assert.equal(fellBack.status, "completed");
    assert.match(fellBack.text, /Brave result title/);
    assert.match(fellBack.text, /"provider":"brave"/);
    assert.match(fellBack.text, /"fallbackFrom":\[\{"provider":"exa","code":"search_provider_failed"/);
    assert.equal(fellBack.usage.webSearchUsd, 0.005);
    assert.deepEqual(seen.slice(-2).map((s) => s.path), ["/exa", "/brave"]);
    assert.equal(seen.at(-1)!.key, "brave-platform-key");

    const bad = await fetch(`${baseUrl}/v2/agents/bad-search`, {
      method: "PUT",
      headers: { authorization: `Bearer ${apiKey}`, "content-type": "application/json" },
      body: JSON.stringify({ model: "mock/default", search: { provider: "google" } }),
    });
    assert.equal(bad.status, 400);
    await camel.close();
  });

  // OpenAI's network.blocked_domains (camelRun `network.blockedHosts`): results on a blocked host are left out; the
  // search still runs (a denylist's empty allowedHosts is not "no host").
  it("leaves out results on a denylist's blocked hosts, and keeps the rest", async () => {
    const baseUrl = workerUrl;
    const { apiKey } = await CamelRun.createTenant({ baseUrl, adminKey: ADMIN_SECRET, name: "web-search-denylist", initialCreditsUsd: 5 });
    const camel = new CamelRun({ baseUrl, apiKey });
    const blocked = await camel.agents.upsert("deny-searcher", { model: "mock/default", builtins: ["web_search"], search: { provider: "exa" }, network: { blockedHosts: ["Example.com"] } } as AgentInput);
    const hidden = await blocked.run('find it [CALL:web_search {"query":"denylist hidden"}]');
    assert.equal(hidden.status, "completed", JSON.stringify(hidden.error));
    assert.equal(seen.at(-1)!.query, "denylist hidden", "the search ran");
    assert.doesNotMatch(hidden.text, /Exa result title/);
    assert.match(hidden.text, /"results":\[\]/);
    const other = await camel.agents.upsert("deny-other-searcher", { model: "mock/default", builtins: ["web_search"], search: { provider: "exa" }, network: { blockedHosts: ["www.example.com"] } } as AgentInput);
    const kept = await other.run('find it [CALL:web_search {"query":"denylist kept"}]');
    assert.match(kept.text, /Exa result title/, "an exact host blocks only itself, not its parent");
    await camel.close();
  });

  it("uses the tenant's own Exa, Brave or Parallel key at $0, and a key scope never borrows the platform's", async () => {
    const baseUrl = workerUrl;
    const { apiKey } = await CamelRun.createTenant({ baseUrl, adminKey: ADMIN_SECRET, name: "web-search-tenant-keys", initialCreditsUsd: 5 });
    const camel = new CamelRun({ baseUrl, apiKey });
    const put = async (path: string, body: unknown) => {
      const res = await fetch(`${baseUrl}${path}`, { method: "PUT", headers: { authorization: `Bearer ${apiKey}`, "content-type": "application/json" }, body: JSON.stringify(body) });
      assert.equal(res.status, 200, await res.clone().text());
    };

    // The tenant's own Exa key, on the platform host: used, and the search costs nothing.
    await put("/v2/providers/exa", { apiKey: "tenant-exa-key" });
    const exa = await camel.agents.upsert("own-exa", { model: "mock/default", builtins: ["web_search"], search: { provider: "exa" } });
    const own = await exa.run('[CALL:web_search {"query":"own key"}]');
    assert.equal(own.status, "completed", JSON.stringify(own.error));
    assert.match(own.text, /Exa result title/);
    assert.match(own.text, /"key":"account"/);
    assert.deepEqual(seen.at(-1), { path: "/exa", key: "tenant-exa-key", query: "own key" });
    assert.equal(own.usage.webSearches, 1);
    assert.equal(own.usage.webSearchUsd, undefined);

    // A headers-only record on the tenant's own host: only its headers go there, never the platform's Brave key.
    await put("/v2/providers/brave", { baseUrl: `${fakeUrl}/tenant-brave`, headers: { "x-tenant-auth": "tenant-header" } });
    const brave = await camel.agents.upsert("own-brave", { model: "mock/default", builtins: ["web_search"], search: { provider: "brave" } });
    const hdr = await brave.run('[CALL:web_search {"query":"own host"}]');
    assert.match(hdr.text, /Tenant Brave title/);
    assert.equal(seen.at(-1)!.path, "/tenant-brave");
    assert.equal(seenHeaders.at(-1)!["x-tenant-auth"], "tenant-header");
    assert.equal(seenHeaders.at(-1)!["x-subscription-token"], undefined, "no platform key reaches a tenant host");
    assert.equal(hdr.usage.webSearchUsd, undefined);

    // A key scope without its own Exa record fails; the platform key is not used and Exa is not asked.
    const scoped = await camel.agents.upsert("scoped-exa", { model: "mock/default", builtins: ["web_search"], keyScope: "team-a", search: { provider: "exa" } } as AgentInput);
    const before = seen.length;
    const missing = await scoped.run('[CALL:web_search {"query":"scoped"}]');
    assert.match(missing.text, /search_provider_key_missing: key scope 'team-a' has no exa key/);
    assert.equal(seen.length, before);
    await put("/v2/key-scopes/team-a/providers/exa", { apiKey: "team-a-exa-key" });
    const scopedOwn = await scoped.run('[CALL:web_search {"query":"scoped"}]');
    assert.match(scopedOwn.text, /Exa result title/);
    assert.equal(seen.at(-1)!.key, "team-a-exa-key");

    // No record and no scope: the platform's key, at the platform price.
    const platform = await camel.agents.upsert("platform-parallel", { model: "mock/default", builtins: ["web_search"], search: { provider: "exa" }, keyScope: null } as AgentInput);
    await fetch(`${baseUrl}/v2/providers/exa`, { method: "DELETE", headers: { authorization: `Bearer ${apiKey}` } });
    const plat = await platform.run('[CALL:web_search {"query":"platform"}]');
    assert.equal(seen.at(-1)!.key, "exa-platform-key");
    assert.equal(plat.usage.webSearchUsd, 0.007);

    const bad = await fetch(`${baseUrl}/v2/providers/parallel`, {
      method: "PUT",
      headers: { authorization: `Bearer ${apiKey}`, "content-type": "application/json" },
      body: JSON.stringify({ apiKey: "k", baseUrl: "http://example.com/search" }),
    });
    assert.equal(bad.status, 400);
    await camel.close();
  });

  it("still charges the search when the run's model is on the tenant's own key (BYOK)", async () => {
    const baseUrl = workerUrl;
    const { apiKey } = await CamelRun.createTenant({ baseUrl, adminKey: ADMIN_SECRET, name: "web-search-byok", initialCreditsUsd: 5 });
    const camel = new CamelRun({ baseUrl, apiKey });
    await camel.providers.set("anthropic", { apiKey: "sk-ant-tenant-own", baseUrl: `${fakeUrl}/anthropic` });
    const agent = await camel.agents.upsert("byok-searcher", { model: "anthropic/claude-sonnet-5-5", builtins: ["web_search"], search: { provider: "exa" } });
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
