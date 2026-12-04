/**
 * Per-tool web options (`AgentConfig.webTools`, `lib/web-tool-policy.ts`): Claude Managed Agents' `allowed_domains`,
 * `blocked_domains`, `user_location` and `max_content_tokens` on web_search and web_fetch, and OpenAI's
 * `web_search.allowed_domains` and `location`. The matching rules, web_fetch on every hop, web_search filtering and the
 * providers' native options, the version-skew handshake, and both facades driven by their official SDKs.
 */
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createServer as createNetServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import Anthropic from "@anthropic-ai/sdk";
import OpenAI from "openai";
import { unstable_startWorker } from "wrangler";
import { CamelRun } from "../sdk/src/index.ts";
import {
  combineWebTools,
  domainEntryProblem,
  domainRefusal,
  intersectAllowed,
  normalizeWebTools,
  webToolsKey,
} from "../worker/src/lib/web-tool-policy.ts";
import { assertAgentPolicyStored, assertAgentPolicySupported } from "../worker/src/lib/agent-policy.ts";
import { executeWebFetch } from "../worker/src/pi/tool-guards.ts";
import { webSearch } from "../worker/src/pi/web-search.ts";
import { ApiError } from "../worker/src/types.ts";

const ADMIN_SECRET = "test-admin-secret-web-tool-options";
const VAULT_SECRET = "test-vault-secret-web-tool-options-32b!";

describe("web tool domain lists: Managed Agents' rules", () => {
  it("accepts plain host names and refuses what Managed Agents refuses", () => {
    for (const ok of ["example.com", "docs.example.com", "Example.COM", "example.com/", "my_host.example.com", "xn--bcher-kva.example", "a-b.example.co.uk"]) {
      assert.equal(domainEntryProblem(ok, false), null, ok);
    }
    assert.equal(domainEntryProblem("example.com/blog", true), null, "a web_search entry may carry a path");
    const refused: Array<[string, RegExp, boolean?]> = [
      ["https://example.com", /scheme/],
      ["example.com:443", /port/],
      ["*.example.com", /wildcard/],
      ["example.com/*", /path is not allowed on a web_fetch domain/],
      ["127.1", /IP addresses are not supported; provide a plain hostname like "example.com"/],
      ["10.0.0.1", /IP addresses/],
      ["[::1]", /IP addresses/],
      ["::1", /IP addresses/],
      ["com", /single-label/],
      ["co.uk", /registry suffix/],
      ["gov.uk", /registry suffix/],
      ["intranet", /single-label/],
      ["bücher.example", /non-ASCII/],
      ["user:pw@example.com", /credentials/],
      ["exa mple.com", /whitespace/],
      ["-bad.example.com", /hyphen/],
      ["bad-.example.com", /hyphen/],
      ["localhost", /local and reserved/],
      ["printer.local", /local and reserved/],
      ["db.internal", /local and reserved/],
      ["x.invalid", /local and reserved/],
      ["", /1 to 255/],
      ["a".repeat(256), /1 to 255/],
      ["example.com/a?b", /path cannot contain/, true],
      ["example.com/a#b", /path cannot contain/, true],
      ["example.com/a!b", /path cannot contain/, true],
    ];
    for (const [d, re, withPath] of refused) assert.match(String(domainEntryProblem(d, withPath ?? false)), re, d);
  });

  it("matches a host and its subdomains, case-insensitively; a path on its own segment", () => {
    const allow = { allowedDomains: ["example.com"] };
    assert.equal(domainRefusal(allow, "https://example.com/x"), null);
    assert.equal(domainRefusal(allow, "https://DOCS.Example.com/x"), null);
    assert.equal(domainRefusal(allow, "https://a.b.example.com./"), null, "a trailing dot is the same host");
    assert.match(String(domainRefusal(allow, "https://example.com.evil.net/")), /not in this tool's allowed_domains/);
    assert.match(String(domainRefusal(allow, "https://evilexample.com/")), /not in this tool's allowed_domains/);
    const docs = { allowedDomains: ["docs.example.com"] };
    assert.notEqual(domainRefusal(docs, "https://example.com/"), null, "a subdomain does not cover its parent");
    assert.notEqual(domainRefusal(docs, "https://api.example.com/"), null, "nor its siblings");
    const www = { allowedDomains: ["www.example.com"] };
    assert.notEqual(domainRefusal(www, "https://example.com/"), null, "www. is a subdomain like any other");
    const blog = { allowedDomains: ["example.com/blog"] };
    assert.equal(domainRefusal(blog, "https://example.com/blog"), null);
    assert.equal(domainRefusal(blog, "https://www.example.com/blog/post"), null);
    assert.notEqual(domainRefusal(blog, "https://example.com/blogroll"), null);
    assert.notEqual(domainRefusal(blog, "https://example.com/"), null);
    const blocked = { blockedDomains: ["ads.example.com"] };
    assert.match(String(domainRefusal(blocked, "https://x.ads.example.com/")), /blocked_domains \(ads\.example\.com\)/);
    assert.equal(domainRefusal(blocked, "https://example.com/"), null);
    assert.match(String(domainRefusal({ allowedDomains: [] }, "https://example.com/")), /no domain is permitted/);
    assert.equal(domainRefusal(undefined, "https://anything.example/"), null);
  });

  it("combines a delegated child's lists with its parent's: allowlists intersect, blocklists add up", () => {
    assert.deepEqual(intersectAllowed(["example.com", "other.org"], ["docs.example.com", "third.net"]), ["docs.example.com"]);
    assert.deepEqual(intersectAllowed(["example.com/blog"], ["docs.example.com"]), ["docs.example.com/blog"]);
    assert.deepEqual(intersectAllowed(["example.com"], ["other.org"]), [], "nothing in common permits no domain");
    assert.deepEqual(intersectAllowed(undefined, ["a.example.com"]), ["a.example.com"]);
    assert.equal(intersectAllowed(undefined, undefined), undefined);
    const parent = { search: { allowedDomains: ["example.com"], userLocation: { country: "US" } }, fetch: { blockedDomains: ["ads.example.com"], maxContentTokens: 500 } };
    const child = { search: { allowedDomains: ["docs.example.com", "other.org"] }, fetch: { blockedDomains: ["tracker.net"], maxContentTokens: 100 } };
    assert.deepEqual(combineWebTools(parent, child), {
      search: { allowedDomains: ["docs.example.com"], userLocation: { country: "US" } },
      fetch: { blockedDomains: ["ads.example.com", "tracker.net"], maxContentTokens: 100 },
    });
    // A child with a blocklist keeps the parent's allowlist.
    assert.deepEqual(combineWebTools({ fetch: { allowedDomains: ["example.com"] } }, { fetch: { blockedDomains: ["x.example.com"] } }), {
      fetch: { allowedDomains: ["example.com"], blockedDomains: ["x.example.com"] },
    });
    assert.equal(combineWebTools(undefined, undefined), undefined);
  });

  it("validates the native `webTools` field", () => {
    assert.deepEqual(
      normalizeWebTools({ search: { allowedDomains: ["Example.com/", "example.com"], userLocation: { country: "DE", timezone: "Europe/Berlin" } }, fetch: { maxContentTokens: 10 } }),
      { search: { allowedDomains: ["example.com"], userLocation: { country: "DE", timezone: "Europe/Berlin" } }, fetch: { maxContentTokens: 10 } },
    );
    assert.equal(normalizeWebTools(null), null);
    assert.equal(normalizeWebTools({}), null);
    for (const bad of [
      { search: { allowedDomains: ["10.0.0.1"] } },
      { fetch: { allowedDomains: ["example.com/path"] } },
      { fetch: { maxContentTokens: 0 } },
      { fetch: { maxContentTokens: 1.5 } },
      { search: { userLocation: { country: "us" } } },
      { search: { userLocation: { timezone: "Mars/Olympus" } } },
      { search: { maxContentTokens: 5 } },
      { browse: {} },
      "example.com",
    ]) {
      assert.throws(() => normalizeWebTools(bad), (e: unknown) => e instanceof ApiError && e.status === 400, JSON.stringify(bad));
    }
  });

  it("refuses an agent's object on code from before web tool options (deferred updates), before and after the write", async () => {
    const policy = { webTools: { fetch: { allowedDomains: ["example.com"] } } };
    const old = { sandboxPolicySupport: async () => ({ version: 6 }) };
    await assert.rejects(assertAgentPolicySupported(old, policy), (e: unknown) => e instanceof ApiError && e.status === 503 && e.code === "web_tools_unconfirmed");
    const rpcLike = { sandboxPolicySupport: async () => ({ version: 6 }), webToolsSupport: () => Promise.reject(new TypeError("no such method")) };
    await assert.rejects(assertAgentPolicySupported(rpcLike, policy), (e: unknown) => e instanceof ApiError && e.code === "web_tools_unconfirmed");
    const current = { sandboxPolicySupport: async () => ({ version: 6 }), webToolsSupport: async () => ({ version: 1 }) };
    await assertAgentPolicySupported(current, policy);
    await assertAgentPolicySupported(old, { webTools: null }); // clearing asks nothing of the object
    assert.throws(() => assertAgentPolicyStored(policy, {}), (e: unknown) => e instanceof ApiError && e.code === "web_tools_unconfirmed");
    assert.throws(() => assertAgentPolicyStored(policy, { webTools: { fetch: { allowedDomains: ["other.org"] } } }), /did not store/);
    assertAgentPolicyStored(policy, { webTools: policy.webTools });
    assert.notEqual(webToolsKey({ search: { userLocation: { country: "US" } } }), webToolsKey({ search: { userLocation: { country: "CA" } } }));
  });
});

describe("web_fetch under a tool's lists", () => {
  const calls: string[] = [];
  const fetcher = (async (input: RequestInfo | URL) => {
    const url = String(input instanceof Request ? input.url : input);
    calls.push(url);
    if (url === "https://docs.example.com/hop") return new Response(null, { status: 302, headers: { location: "https://ads.example.com/x" } });
    return new Response("x".repeat(10_000), { status: 200, headers: { "content-type": "text/plain" } });
  }) as typeof fetch;

  it("checks every hop against allowed and blocked domains, and refuses before any request", async () => {
    calls.length = 0;
    assert.equal((await executeWebFetch({ url: "https://docs.example.com/a" }, { fetcher: fetcher as never, webTools: { allowedDomains: ["example.com"] } })).status, 200);
    await assert.rejects(
      executeWebFetch({ url: "https://other.org/" }, { fetcher: fetcher as never, webTools: { allowedDomains: ["example.com"] } }),
      (e: unknown) => e instanceof ApiError && e.code === "url_not_allowed" && /^url_not_allowed: other\.org is not in this tool's allowed_domains/.test(e.message),
    );
    await assert.rejects(
      executeWebFetch({ url: "https://docs.example.com/hop" }, { fetcher: fetcher as never, webTools: { blockedDomains: ["ads.example.com"] } }),
      (e: unknown) => e instanceof ApiError && e.code === "url_not_allowed" && /blocked_domains/.test(e.message),
      "a redirect into a blocked domain is refused",
    );
    await assert.rejects(
      executeWebFetch({ url: "https://example.com/" }, { fetcher: fetcher as never, webTools: { allowedDomains: [] } }),
      /no domain is permitted/,
    );
    assert.deepEqual(calls, ["https://docs.example.com/a", "https://docs.example.com/hop"], "refused URLs are never requested");
  });

  it("applies both the network policy and the tool's lists", async () => {
    await assert.rejects(
      executeWebFetch({ url: "https://docs.example.com/a" }, { fetcher: fetcher as never, network: { allowedHosts: ["other.org"] }, webTools: { allowedDomains: ["example.com"] } }),
      /network\.allowedHosts/,
    );
  });

  it("caps what a call returns at max_content_tokens (4 characters a token), whatever the model asks", async () => {
    const out = await executeWebFetch({ url: "https://example.com/", maxChars: 50_000 }, { fetcher: fetcher as never, webTools: { maxContentTokens: 100 } });
    assert.equal(out.body.length, 400);
    const small = await executeWebFetch({ url: "https://example.com/", maxChars: 40 }, { fetcher: fetcher as never, webTools: { maxContentTokens: 100 } });
    assert.equal(small.body.length, 40);
  });
});

describe("web_search with domain lists and a location", () => {
  type Seen = { url: string; body: Record<string, unknown> | null };
  const seen: Seen[] = [];
  const hits = ["https://docs.example.com/a", "https://ads.example.com/b", "https://other.org/c", "https://example.com/blog/d"];
  const fetcher = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input instanceof Request ? input.url : input);
    seen.push({ url, body: init?.body ? (JSON.parse(String(init.body)) as Record<string, unknown>) : null });
    if (url.includes("brave")) return Response.json({ web: { results: hits.map((u) => ({ title: u, url: u, description: "d" })) } });
    return Response.json({ results: hits.map((u) => ({ title: u, url: u, highlights: ["h"], excerpts: ["e"] })) });
  }) as typeof fetch;
  const env = {
    EXA_API_KEY: "k",
    BRAVE_SEARCH_API_KEY: "k",
    PARALLEL_API_KEY: "k",
    WEB_SEARCH_EXA_URL: "http://127.0.0.1:9/exa",
    WEB_SEARCH_BRAVE_URL: "http://127.0.0.1:9/brave",
    WEB_SEARCH_PARALLEL_URL: "http://127.0.0.1:9/parallel",
  };
  const rules = { allowedDomains: ["example.com"] };
  const restrict = { include: rules.allowedDomains, keep: (u: string) => domainRefusal(rules, u) === null, location: { country: "DE", city: "Berlin" } };

  it("sends the lists and the country to Exa, and still filters what it answers", async () => {
    seen.length = 0;
    const out = await webSearch(env, { query: "q", limit: 5 }, { provider: "exa" }, { fetcher: fetcher as never, restrict });
    assert.deepEqual(out.results.map((r) => r.url), ["https://docs.example.com/a", "https://ads.example.com/b", "https://example.com/blog/d"]);
    assert.deepEqual(seen[0]!.body!.includeDomains, ["example.com"]);
    assert.equal(seen[0]!.body!.userLocation, "DE");
    assert.equal(seen[0]!.body!.numResults, 5, "a provider that filters natively is asked for the requested count");
    assert.deepEqual(out.userLocation, { applied: ["country"], notApplied: ["city"], note: "exa does not localize by city; those fields were not used" });
  });

  it("sends Parallel a source policy and a lowercase country, Brave a country", async () => {
    seen.length = 0;
    await webSearch(env, { query: "q" }, { provider: "parallel" }, { fetcher: fetcher as never, restrict: { exclude: ["ads.example.com"], keep: () => true, location: { country: "DE" } } });
    const adv = seen[0]!.body!.advanced_settings as Record<string, unknown>;
    assert.deepEqual(adv.source_policy, { exclude_domains: ["ads.example.com"] });
    assert.equal(adv.location, "de");
    seen.length = 0;
    const brave = await webSearch(env, { query: "q", limit: 2 }, { provider: "brave" }, { fetcher: fetcher as never, restrict });
    const u = new URL(seen[0]!.url);
    assert.equal(u.searchParams.get("country"), "DE");
    assert.equal(u.searchParams.get("count"), "10", "a provider without domain filters is asked for the most results");
    assert.deepEqual(brave.results.map((r) => r.url), ["https://docs.example.com/a", "https://ads.example.com/b"], "filtered, then cut to the count");
  });

  it("says which location fields a provider did not use, never dropping them silently", async () => {
    const ai = { websearch: async () => Response.json({ items: [{ title: "t", url: "https://example.com/", description: "d" }] }) };
    const out = await webSearch({ AI: ai }, { query: "q" }, { provider: "cloudflare-ceramic" }, { restrict: { location: { country: "US", timezone: "America/New_York" } } });
    assert.deepEqual(out.userLocation, {
      applied: [],
      notApplied: ["country", "timezone"],
      note: "cloudflare-ceramic does not localize by country, timezone; those fields were not used",
    });
  });
});

async function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const srv = createNetServer();
    srv.on("error", reject);
    srv.listen(0, "127.0.0.1", () => {
      const addr = srv.address();
      srv.close(() => resolve(typeof addr === "object" && addr ? addr.port : 0));
    });
  });
}

type StreamEvent = { type: string; [k: string]: unknown };

async function readUntilIdle(stream: AsyncIterable<StreamEvent> & { controller: AbortController }, timeoutMs = 20_000): Promise<StreamEvent[]> {
  const events: StreamEvent[] = [];
  const timer = setTimeout(() => stream.controller.abort(), timeoutMs);
  try {
    for await (const ev of stream) {
      events.push(ev);
      if (ev.type === "session.status_idle" && (ev.stop_reason as { type?: string } | undefined)?.type === "end_turn") break;
    }
  } finally {
    clearTimeout(timer);
  }
  return events;
}

describe("the facades, driven by the official SDKs", () => {
  let tempDir: string;
  let worker: Awaited<ReturnType<typeof unstable_startWorker>>;
  let workerUrl: string;
  let apiKey: string;
  let anthropic: Anthropic;
  let openai: OpenAI;
  const v2 = async (path: string) => {
    const res = await fetch(`${workerUrl}${path}`, { headers: { authorization: `Bearer ${apiKey}` } });
    return (await res.json()) as Record<string, unknown>;
  };

  before(async () => {
    tempDir = mkdtempSync(join(tmpdir(), "camelrun-web-tool-options-"));
    const configPath = join(tempDir, "wrangler.json");
    writeFileSync(
      configPath,
      JSON.stringify({
        name: "camelrun-web-tool-options-test",
        main: fileURLToPath(new URL("./fixtures/web-tool-options-worker.ts", import.meta.url)),
        compatibility_date: "2026-11-05",
        compatibility_flags: ["nodejs_compat", "enhanced_error_serialization"],
        vars: { ADMIN_SECRET, VAULT_SECRET, CAMELFS_URL: "", CAMELFS_VM_PREWARM: "off", DEFAULT_MODEL: "mock/default", CF_AI_GATEWAY_ID: "gw-test" },
        services: [{ binding: "AI", service: "camelrun-web-tool-options-test", entrypoint: "FakeAi" }],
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
    const port = await freePort();
    worker = await unstable_startWorker({ config: configPath, dev: { persist: false, server: { hostname: "127.0.0.1", port }, logLevel: "none", inspector: false } });
    workerUrl = `http://127.0.0.1:${port}`;
    const deadline = Date.now() + 15_000;
    while (Date.now() < deadline) {
      try {
        if ((await fetch(`${workerUrl}/healthz`)).ok) break;
      } catch {}
      await new Promise((r) => setTimeout(r, 50));
    }
    apiKey = (await CamelRun.createTenant({ baseUrl: workerUrl, adminKey: ADMIN_SECRET, name: "web-tool-options", initialCreditsUsd: 5 })).apiKey;
    anthropic = new Anthropic({ baseURL: `${workerUrl}/anthropic`, apiKey, maxRetries: 0 });
    openai = new OpenAI({ baseURL: `${workerUrl}/openai/v1`, apiKey, maxRetries: 0 });
  });

  after(async () => {
    await worker?.dispose();
    if (tempDir) rmSync(tempDir, { recursive: true, force: true });
  });

  const toolset = (configs: unknown[]) => [{ type: "agent_toolset_20260401" as const, default_config: { enabled: false }, configs } as never];

  it("Managed Agents: stores and echoes the options, and refuses what Managed Agents refuses", async () => {
    const agent = await anthropic.beta.agents.create({
      name: "Research Agent",
      model: "mock/echo",
      tools: toolset([
        { name: "web_search", enabled: true, allowed_domains: ["docs.example.com", "example.com/blog"], user_location: { type: "approximate", country: "US", timezone: "America/Los_Angeles" } },
        { name: "web_fetch", enabled: true, blocked_domains: ["ads.example.com"], max_content_tokens: 50_000 },
      ]),
    });
    const configs = (agent.tools[0] as unknown as { configs: Array<Record<string, unknown>> }).configs;
    const search = configs.find((c) => c.name === "web_search")!;
    const fetchCfg = configs.find((c) => c.name === "web_fetch")!;
    assert.deepEqual(search.allowed_domains, ["docs.example.com", "example.com/blog"]);
    assert.deepEqual(search.user_location, { type: "approximate", country: "US", timezone: "America/Los_Angeles" });
    assert.deepEqual(fetchCfg.blocked_domains, ["ads.example.com"]);
    assert.equal(fetchCfg.max_content_tokens, 50_000);
    // configs read back as sent: only the two web tools (bash and the rest take default_config, unlisted).
    assert.deepEqual(configs.map((c) => c.name), ["web_search", "web_fetch"]);
    assert.deepEqual((await anthropic.beta.agents.retrieve(agent.id)).tools, agent.tools);

    const refused: Array<[unknown[], RegExp]> = [
      [[{ name: "web_search", allowed_domains: ["a.com"], blocked_domains: ["b.com"] }], /Only one of allowed_domains or blocked_domains may be set\./],
      [[{ name: "web_fetch", allowed_domains: [] }], /allowed_domains: Empty list of domains is ambiguous\. Provide at least one domain or null\./],
      [[{ name: "web_fetch", blocked_domains: ["example.com", "127.1"] }], /blocked_domains\.1: IP addresses are not supported; provide a plain hostname like "example\.com"/],
      [[{ name: "web_fetch", allowed_domains: ["example.com/docs"] }], /allowed_domains\.0: a path is not allowed on a web_fetch domain/],
      [[{ name: "web_search", allowed_domains: ["*.example.com"] }], /wildcard/],
      [[{ name: "web_search", allowed_domains: ["example.com", "example.com/"] }], /duplicate/],
      [[{ name: "web_search", allowed_domains: Array.from({ length: 65 }, (_, i) => `h${i}.example.com`) }], /at most 64/],
      [[{ name: "web_search", user_location: { type: "approximate", timezone: "Nowhere/Land" } }], /timezone/],
      [[{ name: "web_search", user_location: { type: "approximate", country: "usa" } }], /country/],
      [[{ name: "web_search", user_location: { type: "exact", country: "US" } }], /approximate/],
      [[{ name: "web_fetch", max_content_tokens: 0 }], /positive integer/],
    ];
    for (const [configs, re] of refused) {
      await assert.rejects(
        anthropic.beta.agents.create({ name: "x", model: "mock/echo", tools: toolset(configs) }),
        (err: unknown) => err instanceof Anthropic.BadRequestError && re.test(String((err.error as { error?: { message?: string } }).error?.message)),
        JSON.stringify(configs),
      );
    }
  });

  it("Managed Agents: a session's web tools apply the lists; web_fetch refuses with url_not_allowed", async () => {
    const env = await anthropic.beta.environments.create({ name: "open" });
    const agent = await anthropic.beta.agents.create({
      name: "Searcher",
      model: "mock/echo",
      tools: toolset([
        { name: "web_search", enabled: true, allowed_domains: ["example.com"], user_location: { type: "approximate", country: "US", city: "Austin" } },
        { name: "web_fetch", enabled: true, blocked_domains: ["ads.example.com"], max_content_tokens: 1000 },
      ]),
    });
    const session = await anthropic.beta.sessions.create({ agent: agent.id, environment_id: env.id });
    const state = await v2(`/v2/agents/cma_${session.id}`);
    assert.deepEqual(state.webTools, {
      search: { allowedDomains: ["example.com"], userLocation: { country: "US", city: "Austin" } },
      fetch: { blockedDomains: ["ads.example.com"], maxContentTokens: 1000 },
    });
    const turn = async (text: string) => {
      const stream = await anthropic.beta.sessions.events.stream(session.id);
      await anthropic.beta.sessions.events.send(session.id, { events: [{ type: "user.message", content: [{ type: "text", text }] }] });
      const events = await readUntilIdle(stream as never);
      const r = events.find((e) => e.type === "agent.tool_result") as { is_error?: boolean; content?: Array<{ text?: string }> } | undefined;
      assert.ok(r, JSON.stringify(events.map((e) => e.type)));
      return { isError: r.is_error === true, text: (r.content ?? []).map((c) => c.text ?? "").join("") };
    };
    const searched = await turn('[CALL:web_search {"query":"docs","limit":5}]');
    assert.equal(searched.isError, false, searched.text);
    const urls = (JSON.parse(searched.text) as { results: Array<{ url: string }> }).results.map((r) => r.url);
    assert.deepEqual(urls, ["https://docs.example.com/guide", "https://example.com/blog/post", "https://example.com/blogroll", "https://ads.example.com/banner"]);
    assert.match(searched.text, /limit 10/, "Cloudflare search is asked for the most results, then filtered");
    assert.match(searched.text, /"notApplied":\["city","country"\]|"notApplied":\["country","city"\]/);
    const fetched = await turn('[CALL:web_fetch {"url":"https://ads.example.com/banner"}]');
    assert.equal(fetched.isError, true);
    assert.match(fetched.text, /url_not_allowed/);

    // Updating the session's tools replaces the lists; the agent's object confirms them.
    await anthropic.beta.sessions.update(session.id, { agent: { tools: toolset([{ name: "web_fetch", enabled: true }]) } } as never);
    assert.equal((await v2(`/v2/agents/cma_${session.id}`)).webTools, undefined);
  });

  it("Managed Agents: under limited networking, allowed_domains must be within allowed_hosts", async () => {
    const env = await anthropic.beta.environments.create({
      name: "limited",
      config: { type: "cloud", networking: { type: "limited", allowed_hosts: ["*.example.com", "arxiv.org"] } },
    } as never);
    const outside = await anthropic.beta.agents.create({ name: "o", model: "mock/echo", tools: toolset([{ name: "web_fetch", enabled: true, allowed_domains: ["example.com"] }]) });
    await assert.rejects(
      anthropic.beta.sessions.create({ agent: outside.id, environment_id: env.id }),
      (err: unknown) => err instanceof Anthropic.BadRequestError && /'example\.com' is not within the environment's networking\.allowed_hosts/.test(err.message),
    );
    const inside = await anthropic.beta.agents.create({ name: "i", model: "mock/echo", tools: toolset([{ name: "web_search", enabled: true, allowed_domains: ["docs.example.com", "arxiv.org"] }]) });
    const ok = await anthropic.beta.sessions.create({ agent: inside.id, environment_id: env.id });
    assert.ok(ok.id);
    // A disabled tool's list is not checked.
    const disabled = await anthropic.beta.agents.create({ name: "d", model: "mock/echo", tools: toolset([{ name: "web_fetch", enabled: false, allowed_domains: ["example.com"] }]) });
    assert.ok((await anthropic.beta.sessions.create({ agent: disabled.id, environment_id: env.id })).id);
  });

  it("OpenAI: web_search.allowed_domains (subdomains included) and location apply to the search and the pages it opens", async () => {
    const agent = await openai.beta.agents.create({
      model: "mock/default",
      tools: [{ type: "web_search", allowed_domains: ["https://Example.com/", "other.org"], location: { country: "us", city: "Austin" } }],
    });
    const tool = agent.tools[0] as unknown as { allowed_domains: string[] | null; location: Record<string, unknown> };
    assert.deepEqual(tool.allowed_domains, ["example.com", "other.org"]);
    assert.deepEqual(tool.location, { city: "Austin", country: "us", region: null, timezone: null });
    for (const bad of [["example.com/path"], ["*.example.com"], ["10.0.0.1"], Array.from({ length: 101 }, (_, i) => `h${i}.example.com`)]) {
      await assert.rejects(
        openai.beta.agents.create({ model: "mock/default", tools: [{ type: "web_search", allowed_domains: bad }] }),
        (err: unknown) => err instanceof OpenAI.BadRequestError && /allowed_domains/.test(String((err.error as { param?: string }).param)),
        JSON.stringify(bad).slice(0, 80),
      );
    }
    const session = await openai.beta.agents.sessions.create({ agent_id: agent.id, environment: { type: "none" } });
    const state = await v2(`/v2/agents/oai_${session.id}`);
    assert.deepEqual(state.webTools, {
      search: { allowedDomains: ["example.com", "other.org"], userLocation: { city: "Austin", country: "US" } },
      fetch: { allowedDomains: ["example.com", "other.org"] },
    });
    const unrestricted = await openai.beta.agents.create({ model: "mock/default", tools: [{ type: "web_search", allowed_domains: [] }] });
    assert.equal((unrestricted.tools[0] as unknown as { allowed_domains: unknown }).allowed_domains, null, "[] is unrestricted");
  });
});
