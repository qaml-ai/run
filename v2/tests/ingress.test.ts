import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import worker from "../ingress/index.ts";
import { CAMELAI_INGRESS } from "./helpers/public-hosts.ts";

test("dispatches native, compatibility, and Hosted MCP requests directly to V2 on both API hosts", async t => {
  const origin = t.mock.method(globalThis, "fetch", async () => new Response(null, { status: 599 }));
  const nativeResponse = new Response(JSON.stringify({ ok: true }), { status: 200 });
  const native = t.mock.fn(async (_request: Request) => nativeResponse);
  const env = { ...CAMELAI_INGRESS, V2: { fetch: native } };

  const cases: Array<[string, RequestInit?]> = [
    ["/v2"],
    ["/v2/health"],
    ["/v2/version"],
    ["/v2/agents/example/runs", { method: "POST", body: "{\"prompt\":\"test\"}" }],
    ["/v2/agents/example/ws", { headers: { upgrade: "websocket" } }],
    ["/v2/webhooks", { method: "POST", body: "{}" }],
    ["/v2/channels/ch_123/inbound", { method: "POST", body: "{}" }],
    ["/channels/webhook/ch_8e5cb819d504259d334e", { method: "POST", body: "{}" }],
    ["/v2/voice/calls", { method: "POST", body: "{}" }],
    ["/v2/voice/providers/elevenlabs/post-call", { method: "POST", body: "{}" }],
    ["/v2/voice/providers/elevenlabs/tools/ask_agent", { method: "POST", body: "{}" }],
    ["/v3"],
    ["/v3/agents"],
    ["/v3/sessions?agent=support"],
    ["/v3/sessions/example/messages", { method: "POST", body: '{"prompt":"test"}' }],
    ["/v3/mcp", { method: "POST", body: "{}" }],
    ["/.well-known/oauth-protected-resource/v3/mcp"],
    ["/anthropic/v1"],
    ["/anthropic/v1/agents"],
    ["/openai/v1"],
    ["/openai/v1/agents"],
    ["/agentcore"],
    ["/agentcore/memories/fixture/actors?maxResults=2", { method: "POST", body: "{}" }],
    ["/mcp", { method: "POST", body: "{}" }],
  ];

  const hosts = ["run.camelai.com", "agents.camelai.dev"];
  for (const host of hosts) {
    for (const [path, init] of cases) {
      const request = new Request(`https://${host}${path}`, init);
      assert.equal(await worker.fetch(request, env), nativeResponse, request.url);
      assert.equal(native.mock.calls.at(-1)?.arguments[0], request);
    }
  }
  assert.equal(native.mock.callCount(), cases.length * hosts.length);
  assert.equal(origin.mock.callCount(), 0);
});

test("legacy webhook routing is POST-only and restricted to API hosts", async t => {
  const origin = t.mock.method(globalThis, "fetch", async () => new Response(null, { status: 599 }));
  const native = t.mock.fn(async (_request: Request) => new Response(null, { status: 202 }));
  const env = { ...CAMELAI_INGRESS, V2: { fetch: native } };
  const path = "/channels/webhook/ch_8e5cb819d504259d334e";
  const response = await worker.fetch(new Request(`https://agents.camelai.dev${path}`, { method: "POST", body: "{}" }), env);
  assert.equal(response.status, 202);
  assert.equal((await worker.fetch(new Request(`https://run.camelai.com${path}`), env)).status, 404);
  assert.equal((await worker.fetch(new Request(`https://other.example${path}`, { method: "POST", body: "{}" }), env)).status, 599);
  assert.equal(native.mock.callCount(), 1);
  assert.equal(origin.mock.callCount(), 1);
});

test("returns HTTP 410 V1_OPERATION_RETIRED for retired legacy API paths on API hosts", async t => {
  const origin = t.mock.method(globalThis, "fetch", async () => new Response(null, { status: 599 }));
  const native = t.mock.fn(async (_request: Request) => new Response(null));
  const env = { ...CAMELAI_INGRESS, V2: { fetch: native } };

  for (const host of ["run.camelai.com", "agents.camelai.dev"]) {
    for (const path of ["/v1", "/v1/agents", "/v1/models", "/v1/speech", "/v1/voice/sessions/test/say", "/%76%31/agents", "/clients/old"]) {
      const response = await worker.fetch(new Request(`https://${host}${path}`), env);
      assert.equal(response.status, 410, `${host}${path}`);
      assert.equal(response.headers.get("cache-control"), "no-store");
      const { error, ...body } = await response.json() as Record<string, string>;
      assert.deepEqual(body, {
        code: "V1_OPERATION_RETIRED",
        migration_guide: "https://camelai.com/docs/camelrun/v1-to-v2",
        docs: "https://camelai.com/docs/camelrun/overview",
        api: "https://run.camelai.com/v2",
        skill: "https://run.camelai.com/SKILL.md",
      });
      assert.ok(error.includes(body.migration_guide));
    }
  }
  assert.equal(native.mock.callCount(), 0);
  assert.equal(origin.mock.callCount(), 0);
});

test("serves the v2 onboarding documents from the console assets on both API hosts", async (t) => {
  const docs = [
    { path: "/SKILL.md", type: "text/markdown" },
    { path: "/llms.txt", type: "text/plain" },
    { path: "/llms-full.txt", type: "text/plain" },
  ];
  const sources = new Map(docs.map(({ path }) => [path, readFileSync(new URL(`../../docs${path}`, import.meta.url), "utf8")]));
  // npm run build:console copies docs/SKILL.md, docs/llms.txt and docs/llms-full.txt into console/dist (console/vite.config.ts).
  const assetRequests: string[] = [];
  const ASSETS = {
    async fetch(request: Request) {
      const { pathname } = new URL(request.url);
      assetRequests.push(`${request.method} ${pathname}`);
      const body = sources.get(pathname);
      if (body === undefined) return new Response("not found", { status: 404 });
      return new Response(request.method === "HEAD" ? null : body, { headers: { "Content-Type": "application/octet-stream", ETag: "\"x\"" } });
    },
  };

  const origin = t.mock.method(globalThis, "fetch", async () => new Response(null, { status: 599 }));
  const native = t.mock.fn(async (_request: Request) => new Response(null));
  const env = { ...CAMELAI_INGRESS, V2: { fetch: native }, ASSETS };
  for (const host of ["run.camelai.com", "agents.camelai.dev"]) {
    for (const { path, type } of docs) {
      for (const method of ["GET", "HEAD"]) {
        const response = await worker.fetch(new Request(`https://${host}${path}`, { method }), env);
        assert.equal(response.status, 200);
        assert.equal(response.headers.get("content-type"), `${type}; charset=utf-8`);
        assert.equal(response.headers.get("cache-control"), "public, max-age=300");
        assert.equal(await response.text(), method === "GET" ? sources.get(path) : "");
      }
      assert.equal((await worker.fetch(new Request(`https://${host}${path}`, { method: "POST" }), env)).status, 404);
    }
  }
  assert.equal(assetRequests.length, 12);
  assert.ok(assetRequests.every((r) => /^(GET|HEAD) \/(SKILL\.md|llms\.txt|llms-full\.txt)$/.test(r)), assetRequests.join(", "));
  const llmsTxt = sources.get("/llms.txt")!;
  assert.match(llmsTxt, /azure\/gpt-6-luna/);
  assert.match(llmsTxt, /\$1.*starter credit/i);
  const overviewIdx = llmsTxt.indexOf("## Overview and Quickstart");
  const camelCodeIdx = llmsTxt.indexOf("camelCode");
  assert.ok(overviewIdx >= 0 && camelCodeIdx > overviewIdx, "llms.txt must lead with camelRun v2 before camelCode");

  // A console build without the documents (or no ASSETS binding) is a broken deploy: say so, never a blank 200.
  for (const broken of [{ ...env, ASSETS: { fetch: async () => new Response("not found", { status: 404 }) } }, { ...CAMELAI_INGRESS, V2: { fetch: native } }]) {
    const response = await worker.fetch(new Request("https://run.camelai.com/SKILL.md"), broken);
    assert.equal(response.status, 503);
    assert.equal(response.headers.get("cache-control"), "no-store");
    assert.equal((await response.json() as { error: { code: string } }).error.code, "onboarding_document_unavailable");
  }
  assert.equal(native.mock.callCount(), 0);
  assert.equal(origin.mock.callCount(), 0);
});

test("handles API-host root/docs redirects, health, and 404 without hitting dead origin", async t => {
  const origin = t.mock.method(globalThis, "fetch", async () => new Response(null, { status: 599 }));
  const native = t.mock.fn(async (_request: Request) => new Response(JSON.stringify({ ok: true }), { status: 200 }));
  const env = { ...CAMELAI_INGRESS, V2: { fetch: native } };

  const root = await worker.fetch(new Request("https://run.camelai.com/"), env);
  assert.equal(root.status, 302);
  assert.equal(root.headers.get("location"), "https://camelai.com/run");

  const health = await worker.fetch(new Request("https://run.camelai.com/healthz"), env);
  assert.equal(health.status, 200);
  assert.equal(native.mock.callCount(), 1);

  for (const url of [
    "https://run.camelai.com/v20",
    "https://run.camelai.com/v30",
    "https://agents.camelai.dev/unknown",
    "https://agents.camelai.dev/anthropic/v10",
    "https://agents.camelai.dev/openai/v10",
    "https://agents.camelai.dev/agentcore-example",
  ]) {
    const response = await worker.fetch(new Request(url), env);
    assert.equal(response.status, 404, url);
  }

  const passthrough = await worker.fetch(new Request("https://other.example/path"), env);
  assert.equal(passthrough.status, 599);
  assert.equal(origin.mock.callCount(), 1);
});
