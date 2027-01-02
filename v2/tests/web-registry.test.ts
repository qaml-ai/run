import assert from "node:assert/strict";
import { test } from "node:test";
import { CamelRun } from "../sdk/src/index.ts";
import { accountSettingsPatch } from "../worker/src/types.ts";
import { webAccess } from "../worker/src/pi/web/availability.ts";
import { EGRESS_DEADLINES } from "../worker/src/lib/egress.ts";
import { webExtract, webScreenshot } from "../worker/src/pi/web/pages.ts";
import { executeWebFetch } from "../worker/src/pi/tool-guards.ts";
import { webSearch } from "../worker/src/pi/web/search.ts";
import { AgentCoreWorld, createTenant } from "./helpers/agentcore-harness.ts";

const credential = async () => ({ token: "fixture", oauth: false });
const url = "https://example.org/page";
const schema = { type: "object", properties: { title: { type: "string" } } };
const png = "iVBORw0KGgoAAAANSUhEUgAAAAIAAAABCAIAAAB7QOjdAAAACXBIWXMAAAPoAAAD6AG1e1JrAAAAD0lEQVQImWP4z8Dwn4EBAAj+Af/KOtJRAAAAAElFTkSuQmCC";

test("web settings reject malformed lists, allow narrowing and preserve empty child grants", () => {
  for (const webProviders of [[], { order: [] }, { order: ["other"] }, { order: ["context", "context"] }, { enabled: 1 }, { unknown: true }]) {
    assert.throws(() => accountSettingsPatch({ webProviders }), /webProviders/);
  }
  const state = { context: true, firecrawl: true };
  const cfg = { builtins: [], builtinTools: ["web_screenshot"] };
  assert.deepEqual(webAccess(cfg, state, false).tools, ["web_screenshot"]);
  assert.deepEqual(webAccess({ ...cfg, parentAgentId: "leader" }, state, false).tools, []);
  assert.deepEqual(webAccess({ ...cfg, webProviders: { enabled: true } }, { ...state, settings: { enabled: false } }, false).tools, []);
  assert.deepEqual(webAccess({ builtins: [] }, { context: false, firecrawl: false }, false).tools, []);
});

test("only definite rejections advance the paid chain, even on legacy search", async () => {
  for (const status of [401, 402, 403, 429]) {
    const calls: string[] = [];
    const page = await executeWebFetch({ url }, { credential, fetcher: async input => {
      calls.push(new URL(String(input)).hostname);
      return calls.length === 1 ? new Response(null, { status }) : Response.json({ data: { markdown: "abc", metadata: { creditsUsed: 3 } } });
    } });
    assert.deepEqual(calls, ["api.context.dev", "api.firecrawl.dev"]);
    assert.equal(page.provider, "firecrawl");
    assert.deepEqual(page.usage, { credits: 3 });
    assert.equal(page.pages[0]?.body, "abc");
  }
  const lookups: string[] = [];
  await assert.rejects(webSearch({}, { query: "q" }, { provider: "exa" }, {
    web: { credential: async provider => { lookups.push(provider); throw new Error("unavailable"); } },
  }), /credential lookup failed/);
  assert.deepEqual(lookups, ["context"]);
  const refused = Object.assign(new Error("connection refused"), { code: "ECONNREFUSED" });
  const fallback = await executeWebFetch({ url }, { credential, fetcher: async input => {
    if (String(input).includes("context.dev")) throw refused;
    return Response.json({ data: { markdown: "accepted" } });
  } });
  assert.equal(fallback.provider, "firecrawl");
  for (const response of [
    () => new Response(new ReadableStream({ start(controller) { controller.error(refused); } })),
    ...[400, 408, 500, 502, 503].map(status => () => new Response(null, { status })),
    () => new Response("x".repeat(5000), { status: 401 }),
    () => new Response("short", { status: 403, headers: { "content-length": "100" } }),
    () => Response.json({ creditsUsed: 1 }, { status: 429 }),
    () => Response.json({}), () => Response.json({ creditsUsed: 1 }, { status: 503 }),
    () => new Response(null, { status: 504 }), () => new Response("malformed"), () => { throw new Error("timeout"); }]) {
    const calls: string[] = [];
    const page = await executeWebFetch({ url }, { credential, fetcher: async input => {
      calls.push(String(input));
      return String(input) === url ? new Response("direct") : response();
    } });
    assert.equal(page.provider, "direct");
    assert.deepEqual(calls, ["https://api.context.dev/v1/web/scrape", url]);
  }
  let calls = 0;
  await assert.rejects(webSearch({ EXA_API_KEY: "test", BRAVE_SEARCH_API_KEY: "test" }, { query: "q" },
    { provider: "exa", fallback: ["brave"] }, { fetcher: async () => { calls++; return new Response(null, { status: 503 }); } }), /503/);
  assert.equal(calls, 1);
  calls = 0;
  await assert.rejects(webSearch({ EXA_API_KEY: "test", BRAVE_SEARCH_API_KEY: "test" }, { query: "q" },
    { provider: "exa", fallback: ["brave"] }, { fetcher: async () => { calls++; return new Response("malformed"); } }), /other than JSON/);
  assert.equal(calls, 1);
  calls = 0;
  await assert.rejects(webSearch({}, { query: "q" }, { provider: "exa" }, { web: { credential }, timeoutMs: 20,
    fetcher: async () => { calls++; return new Promise(resolve => setTimeout(() => resolve(Response.json({})), 80)); } }), /Paid fallback stopped/);
  assert.equal(calls, 1);
});

test("search prefers Context, sends domain lists, filters and records credits", async () => {
  const result = await webSearch({}, { query: "q" }, { provider: "cloudflare-ceramic" }, {
    web: { credential }, restrict: { include: ["example.org"], keep: raw => raw === url },
    fetcher: async (input, init) => {
      assert.equal(input, "https://api.context.dev/v1/web/search");
      assert.deepEqual(JSON.parse(String(init?.body)).includeDomains, ["example.org"]);
      return Response.json({ results: [{ title: "ok", url }, { url: "https://example.net" }, { url: "http://localhost/" }], key_metadata: { credits_consumed: 2 } });
    },
  });
  assert.equal(result.priceUsd, 0);
  assert.equal(result.usage?.credits, 2);
  assert.deepEqual(result.results, [{ title: "ok", url }]);
});

test("schema extraction and screenshots use each backend's wire format and reject unsafe URLs", async () => {
  for (const provider of ["context", "firecrawl"] as const) {
    const context = provider === "context";
    const data = { title: "Example" };
    const result = await webExtract({ url, schema, prompt: "Title" }, { order: [provider], credential, fetcher: async (_, init) => {
      const body = JSON.parse(String(init?.body));
      assert.deepEqual(context ? body.jsonParams.schema : body.formats[0].schema, schema);
      return Response.json(context ? { json: { data } } : { data: { json: data } });
    } });
    assert.deepEqual(result.data, data);
    assert.deepEqual(result.sources, [url]);
    const shot = await webScreenshot({ url, includeImages: true }, { order: [provider], credential, fetcher: async (input, init) => {
      if (String(input) === "https://cdn.example.org/image") {
        assert.equal(new Headers(init?.headers).has("Authorization"), false);
        return new Response(Buffer.from(png, "base64"));
      }
      return Response.json(context ? { screenshot: { data: "data:image/png;base64," + png }, images: { data: [{ url }] } }
        : { data: { screenshot: "https://cdn.example.org/image", images: [url] } });
    } });
    assert.equal(shot.image.base64, png);
    assert.deepEqual(shot.urls, [url]);
  }
  await assert.rejects(webExtract({ schema }, { credential }), /disabled/);
  await assert.rejects(webExtract({ schema, url }, { credential, webTools: { allowedDomains: ["example.org"] } }), /redirect checks/);
  await assert.rejects(webScreenshot({ url }, { credential, fetcher: async input => String(input).includes("api.context.dev")
    ? Response.json({ screenshot: { data: "https://cdn.example.org/image" } }) : Response.redirect("http://127.0.0.1/") }));
  await assert.rejects(webExtract({ schema, url }, { credential, fetcher: async () => Response.json({ json: { data: { link: "http://localhost/" } } }) }));
});

test("includeImages keeps decoded raster data URLs and skips a bad image without failing the screenshot", async () => {
  const svg = "data:image/svg+xml;base64,PHN2ZyB4bWxucz0iaHR0cDovL3d3dy53My5vcmcvMjAwMC9zdmciLz4=";
  const inline = "data:image/png;base64," + png;
  const shot = await webScreenshot({ url, includeImages: true }, { credential, fetcher: async () => Response.json({
    screenshot: { data: inline },
    images: { data: [
      { url: svg },
      { url: inline },
      { url: "https://cdn.example.org/ok.png" },
      { url: "http://localhost/secret.png" },
      { url: "data:image/png;base64,not-an-image" },
      { url: "data:image/png;base64," + "A".repeat(Math.ceil(5 * 1024 * 1024 * 4 / 3) + 16) },
    ] },
  }) });
  assert.equal(shot.image.base64, png);
  assert.deepEqual(shot.urls, [inline, "https://cdn.example.org/ok.png"]);
});

test("screenshot scrapes wait past the 10s markdown budget and a timeout still stops paid fallback", async () => {
  assert.equal(EGRESS_DEADLINES.webFetchMs / 3, 10_000);
  assert.ok(EGRESS_DEADLINES.webScreenshotMs >= 60_000);
  const originalTimeout = AbortSignal.timeout.bind(AbortSignal);
  const seen: number[] = [];
  AbortSignal.timeout = (ms: number) => { seen.push(ms); return originalTimeout(ms); };
  let delayed;
  try {
    delayed = await webScreenshot({ url }, { credential, fetcher: async (input, init) => {
      if (String(input).includes("firecrawl")) throw new Error("paid fallback");
      await new Promise((resolve, reject) => {
        const timer = setTimeout(resolve, 30);
        init?.signal?.addEventListener("abort", () => { clearTimeout(timer); reject(init.signal?.reason); }, { once: true });
      });
      return Response.json({ screenshot: { data: "data:image/png;base64," + png } });
    } });
  } finally {
    AbortSignal.timeout = originalTimeout;
  }
  assert.equal(delayed.image.base64, png);
  assert.ok(seen.includes(EGRESS_DEADLINES.webScreenshotMs), seen.join(","));
  assert.equal(seen.includes(10_000), false);
  const calls: string[] = [];
  await assert.rejects(webScreenshot({ url }, { credential, timeoutMs: 20, fetcher: async input => {
    calls.push(new URL(String(input)).hostname);
    return new Promise(resolve => setTimeout(() => resolve(Response.json({
      screenshot: { data: "data:image/png;base64," + png },
    })), 80));
  } }), /Paid fallback stopped/);
  assert.deepEqual(calls, ["api.context.dev"]);
});

test("existing native agents pick up keys and pinned search wins", async t => {
  const world = new AgentCoreWorld();
  t.after(() => world.dispose());
  const hosts: string[] = [];
  const events: Record<string, unknown>[] = [];
  const h = await world.start({}, async req => {
    if (new URL(req.url).hostname === "events.example.org") {
      events.push((await req.json() as { data: Record<string, unknown> }).data);
      return new Response(null, { status: 204 });
    }
    hosts.push(new URL(req.url).hostname);
    return Response.json({ results: [{ title: "Example", url }], key_metadata: { credits_consumed: 1 } });
  });
  const { apiKey } = await createTenant(h, "Web");
  const camel = new CamelRun({ baseUrl: h.origin, apiKey });
  await camel.webhooks.create({ url: "https://events.example.org/hook", events: ["usage.tool_recorded"] });
  const agent = await camel.agents.upsert("auto", { builtins: [], model: "mock/default", toolIdentity: { subject: "owner" } });
  for (const id of ["context", "exa"]) {
    assert.equal((await h.fetch("/v2/providers/" + id, { method: "PUT", bearer: apiKey, body: JSON.stringify({ apiKey: "fixture" }) })).status, 200);
  }
  const first = await agent.run('[CALL:web_search {"query":"one"}]', { actor: "reader" });
  assert.match(first.text, /"provider":"context"/);
  assert.equal(first.usage.webSearches, 1);
  assert.match(first.text, /"credits":1/);
  const pinned = await camel.agents.upsert("auto", { search: { provider: "exa" } });
  assert.match((await pinned.run('[CALL:web_search {"query":"two"}]')).text, /"provider":"exa"/);
  assert.deepEqual(hosts, ["api.context.dev", "api.exa.ai"]);
  for (let i = 0; !events.length && i < 50; i++) await new Promise(resolve => setTimeout(resolve, 100));
  assert.equal(events[0]?.billingMode, "byok");
  assert.equal(events[0]?.credits, 1);
  assert.equal(events[0]?.costUsd, 0);
  const updated = await camel.settings.update({ webProviders: { enabled: false } });
  assert.equal(updated.webProviders?.enabled, false);
  await pinned.run('[CALL:web_search {"query":"blocked"}]');
  assert.equal(hosts.length, 2);
});
