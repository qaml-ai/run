import assert from "node:assert/strict";
import { test } from "node:test";
import worker from "../ingress/index.ts";

test("dispatches v2 API, voice, webhook, channel, and WebSocket requests directly to V2", async t => {
  const origin = t.mock.method(globalThis, "fetch", async () => new Response(null, { status: 599 }));
  const nativeResponse = new Response(JSON.stringify({ ok: true }), { status: 200 });
  const native = t.mock.fn(async (_request: Request) => nativeResponse);
  const env = { V2: { fetch: native } };

  const cases: Array<[string, RequestInit?]> = [
    ["/v2"],
    ["/v2/health"],
    ["/v2/agents/example/runs", { method: "POST", body: "{\"text\":\"test\"}" }],
    ["/v2/agents/example/ws", { headers: { upgrade: "websocket" } }],
    ["/v2/webhooks", { method: "POST", body: "{}" }],
    ["/v2/channels/ch_123/inbound", { method: "POST", body: "{}" }],
    ["/channels/webhook/ch_8e5cb819d504259d334e", { method: "POST", body: "{}" }],
    ["/v2/voice/calls", { method: "POST", body: "{}" }],
    ["/v2/voice/providers/elevenlabs/post-call", { method: "POST", body: "{}" }],
    ["/v2/voice/providers/elevenlabs/tools/ask_agent", { method: "POST", body: "{}" }],
  ];

  for (const [path, init] of cases) {
    const request = new Request("https://run.camelai.com" + path, init);
    assert.equal(await worker.fetch(request, env), nativeResponse, path);
    assert.equal(native.mock.calls.at(-1)?.arguments[0], request);
  }
  assert.equal(native.mock.callCount(), cases.length);
  assert.equal(origin.mock.callCount(), 0);
});

test("legacy webhook routing is POST-only and restricted to API hosts", async t => {
  const origin = t.mock.method(globalThis, "fetch", async () => new Response(null, { status: 599 }));
  const native = t.mock.fn(async (_request: Request) => new Response(null, { status: 202 }));
  const env = { V2: { fetch: native } };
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
  const env = { V2: { fetch: native } };

  for (const host of ["run.camelai.com", "agents.camelai.dev"]) {
    for (const path of ["/v1", "/v1/agents", "/v1/models", "/%76%31/agents", "/clients/old"]) {
      const response = await worker.fetch(new Request(`https://${host}${path}`), env);
      assert.equal(response.status, 410, `${host}${path}`);
      assert.equal(response.headers.get("cache-control"), "no-store");
      assert.equal(((await response.json()) as { code: string }).code, "V1_OPERATION_RETIRED");
    }
  }
  assert.equal(native.mock.callCount(), 0);
  assert.equal(origin.mock.callCount(), 0);
});

test("handles API-host root/docs redirects, health, and 404 without hitting dead origin", async t => {
  const origin = t.mock.method(globalThis, "fetch", async () => new Response(null, { status: 599 }));
  const native = t.mock.fn(async (_request: Request) => new Response(JSON.stringify({ ok: true }), { status: 200 }));
  const env = { V2: { fetch: native } };

  const root = await worker.fetch(new Request("https://run.camelai.com/"), env);
  assert.equal(root.status, 302);
  assert.equal(root.headers.get("location"), "https://camelai.com/run");

  const health = await worker.fetch(new Request("https://run.camelai.com/healthz"), env);
  assert.equal(health.status, 200);
  assert.equal(native.mock.callCount(), 1);

  for (const url of ["https://run.camelai.com/v20", "https://agents.camelai.dev/unknown"]) {
    const response = await worker.fetch(new Request(url), env);
    assert.equal(response.status, 404, url);
  }

  const passthrough = await worker.fetch(new Request("https://other.example/path"), env);
  assert.equal(passthrough.status, 599);
  assert.equal(origin.mock.callCount(), 1);
});
