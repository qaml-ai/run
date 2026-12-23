import assert from "node:assert/strict";
import { createHmac } from "node:crypto";
import { after, before, describe, it } from "node:test";
import { CamelRun, CamelRunError, verifyWebhook, type AgentEvent, type SandboxInstanceType } from "../src/index.ts";
import { startStub, type StubServer } from "./stub-server.mjs";

function sign(body: string, secret: string, t = Math.floor(Date.now() / 1000)) {
  return `t=${t},v1=${createHmac("sha256", secret).update(`${t}.${body}`).digest("hex")}`;
}

describe("@camelai/run against the v2 API stub", () => {
  let stub: StubServer;
  let client: CamelRun;
  before(async () => {
    stub = await startStub();
    client = new CamelRun({ baseUrl: stub.url, apiKey: stub.key });
  });
  after(async () => { client.close(); await stub.close(); });

  it("upserts an agent by key, twice to the same agent", async () => {
    const first = await client.agents.upsert("smoke", { instructions: "Be concise." });
    assert.equal(first.key, "smoke");
    assert.equal(first.created, true);
    const again = await client.agents.upsert("smoke", { instructions: "Be brief." });
    assert.equal(again.id, first.id);
    assert.equal(again.created, false);
  });

  it("sends named, custom and default sandbox sizes on agents and definitions", async () => {
    const sizes: (SandboxInstanceType | null)[] = ["standard-4", { vcpu: 8, memoryMib: 24576, diskMb: 40000 }, null];
    for (const instanceType of sizes) {
      const config = { sandbox: { instanceType } };
      await client.agents.upsert("sandbox", config);
      assert.deepEqual(stub.requests.at(-1)?.body?.sandbox, config.sandbox);
      const definition = await client.definitions.upsert("sandbox", config);
      assert.deepEqual(definition.config.sandbox?.instanceType, instanceType);
      assert.deepEqual(stub.requests.at(-1)?.body?.sandbox, config.sandbox);
    }
  });

  for (const [resource, code] of [["agents", "agent_exists"], ["definitions", "definition_exists"]] as const) {
    it(`sends If-None-Match only for create-only ${resource} upserts and surfaces a conflict`, async () => {
      const api = client[resource];
      await api.upsert("conditional", {}, { createOnly: true });
      await assert.rejects(api.upsert("conditional", {}, { createOnly: true }),
        (err: unknown) => err instanceof CamelRunError && err.status === 412 && err.code === code);
      await api.upsert("conditional", {});
      const requests = stub.requests.filter(r => r.path === `/v2/${resource}/conditional`);
      assert.deepEqual(requests.map(r => r.ifNoneMatch), ["*", "*", undefined]);
    });
  }

  it("runs and waits through queued and running", async () => {
    const agent = await client.agents.get("smoke");
    const run = await agent.run("hello");
    assert.equal(run.status, "completed");
    assert.equal(run.text, "echo: hello");
    assert.ok(stub.requests.filter((r) => r.method === "GET" && r.path.includes("/runs/")).length >= 2);
  });

  it("sends traceparent only on creation, including the initial prompt and stream submission", async () => {
    const traceparent = "00-4bf92f3577b34da6a3ce929d0e0e4736-00f067aa0ba902b7-01";
    const start = stub.requests.length;
    const agent = await client.agents.upsert("traced", { prompt: "start" }, { createOnly: true, traceparent });
    await agent.run("wait", { traceparent });
    await agent.submit("queue", { traceparent });
    await agent.steer("steer", { traceparent });
    const stream = agent.stream("stream", { traceparent });
    for await (const _ of stream) { /* drain */ }
    assert.equal((await stream.result).status, "completed");
    const calls = stub.requests.slice(start);
    assert.equal(calls[0]?.ifNoneMatch, "*");
    assert.deepEqual(calls.filter(r => r.traceparent === traceparent).map(r => r.body?.prompt),
      ["start", "wait", "queue", "steer", "stream"]);
    assert.ok(calls.every(r => !r.body?.traceparent && (r.method !== "GET" || r.traceparent === undefined)));
    await agent.submit("bad header", { traceparent: traceparent.slice(0, -1) + "\n" });
    assert.equal(stub.requests.at(-1)?.traceparent, undefined);
  });

  it("streams a run's events to the terminal event and resolves its record", async () => {
    const agent = await client.agents.get("smoke");
    const stream = agent.stream("stream me");
    const events: AgentEvent[] = [];
    for await (const event of stream) events.push(event);
    const types = events.map((e) => e.type);
    assert.deepEqual(types, ["run_queued", "run_started", "text_delta", "text_delta", "run_completed"]);
    const text = events.filter((e) => e.type === "text_delta").map((e) => (e.data as { delta: string }).delta).join("");
    assert.equal(text, "echo: stream me");
    const record = await stream.result;
    assert.equal(record.status, "completed");
    assert.equal(record.text, "echo: stream me");
    assert.ok(events.every((e) => e.runId === record.id));
  });

  it("reconnects from the last event when the stream closes cleanly mid-run (#1449)", async () => {
    const agent = await client.agents.get("smoke");
    const from = stub.requests.length;
    const stream = agent.stream("[drop] keep going");
    let settled = false;
    stream.result.then(() => { settled = true; }, () => { settled = true; });
    const events: AgentEvent[] = [];
    for await (const event of stream) {
      events.push(event);
      // The first connection closed after "partial"; the result must still be pending on the second one.
      if (event.type === "text_delta" && (event.data as { delta: string }).delta === " more") assert.equal(settled, false);
    }
    assert.deepEqual(events.map((e) => e.type), ["run_queued", "run_started", "text_delta", "text_delta", "run_failed"]);
    const record = await stream.result;
    assert.equal(record.status, "failed");
    const requests = stub.requests.slice(from);
    assert.equal(requests.filter((r) => r.method === "POST" && r.path.endsWith("/runs")).length, 1);
    const connections = requests.filter((r) => r.path.endsWith("/events"));
    const lastBeforeDrop = events[2]!.seq;
    assert.deepEqual(connections.map((r) => new URLSearchParams(r.search).get("after")), ["0", String(lastBeforeDrop)]);
    assert.ok(connections.every((r) => new URLSearchParams(r.search).get("runId") === record.id));
  });

  it("exposes the replacement preview before yielding a reset, including an empty checkpoint", async () => {
    const agent = await client.agents.upsert("reset-agent", {});
    const stream = agent.stream("[reset]");
    const previews = [];
    for await (const event of stream) {
      if (event.type === "text_delta" || event.type === "text_reset") previews.push([event.type, stream.text]);
    }
    assert.deepEqual(previews, [
      ["text_delta", "partial"], ["text_reset", ""], ["text_delta", "kept draft"],
      ["text_reset", "kept "], ["text_delta", "kept reply"],
    ]);
    assert.equal(stream.text, (await stream.result).text);
  });

  it("reads history in order", async () => {
    const agent = await client.agents.get("smoke");
    const history = await agent.history({ limit: 10 });
    assert.deepEqual(history.map((m) => m.role), ["user", "assistant", "user", "assistant"]);
    assert.equal(history[3]!.seq, 4);
  });

  it("runs statelessly and decides", async () => {
    const run = await client.runs.create({ input: "once" });
    assert.equal(run.text, "echo: once");
    const decision = await client.decisions.decide({ input: "refund please", choices: ["billing", "technical"] });
    assert.equal(decision.choice, "billing");
    assert.equal(decision.model, "cloudflare/clef-2");
  });

  it("lists models, available only unless asked", async () => {
    const available = await client.models.list();
    assert.ok(available.every((m) => m.available));
    const all = await client.models.list({ includeUnavailable: true });
    assert.ok(all.length > available.length);
  });

  it("creates, lists and deletes API keys", async () => {
    const created = await client.tokens.create({ name: "ci" });
    assert.ok(created.apiKey?.startsWith("cr_live_"));
    assert.ok((await client.tokens.list()).some((t) => t.id === created.id));
    assert.deepEqual(await client.tokens.delete(created.id), { deleted: true });
  });

  it("edits, pauses, tests and lists a webhook, and reports unknown ids", async () => {
    const { id, createdAt } = await client.webhooks.create({ url: "https://hooks.example.com/old" });
    const patch = { url: "https://hooks.example.com/new", events: ["run.completed"], enabled: false };
    const updated = await client.webhooks.update(id, patch);
    assert.deepEqual(updated, { id, createdAt, ...patch });
    assert.deepEqual(await client.webhooks.test(id), { delivery: {
      at: 1_700_000_000_000, eventId: "evt_test", eventType: "webhook.test", ok: true,
      status: 200, error: null, attempt: 1, durationMs: 3,
    } });
    assert.deepEqual((await client.webhooks.list()).find(hook => hook.id === id), updated);

    const missing = (err: unknown) => err instanceof CamelRunError && err.status === 404 && err.code === "not_found";
    await assert.rejects(client.webhooks.update("missing/id", patch), missing);
    await assert.rejects(client.webhooks.test("missing/id"), missing);
    assert.deepEqual(stub.requests.slice(-2).map(req => req.path), [
      "/v2/webhooks/missing%2Fid", "/v2/webhooks/missing%2Fid/test",
    ]);
  });

  it("maps the error envelope to CamelRunError", async () => {
    await assert.rejects(client.agents.get("missing"), (err: unknown) => err instanceof CamelRunError && err.code === "agent_not_found" && err.status === 404);
    const bad = new CamelRun({ baseUrl: stub.url, apiKey: "cr_live_wrong" });
    await assert.rejects(bad.me(), (err: unknown) => err instanceof CamelRunError && err.status === 401);
  });

  it("deletes an agent: 202 deleting, then waits for deleted", async () => {
    await client.agents.upsert("doomed", {});
    const accepted = await client.agents.delete("doomed");
    assert.equal(accepted.status, "deleting");
    assert.match(accepted.statusUrl, /^\/v2\/agents\/agt_[^/]+\/deletion$/);
    const done = await client.agents.delete("smoke", { wait: true, timeoutMs: 10_000 });
    assert.equal(done.status, "deleted");
    assert.equal((await client.agents.deletion(done.agentId)).status, "deleted");
    await assert.rejects(client.agents.get("smoke"), CamelRunError);
  });
});

it("sends traceparent in a header when answering a background tool", async () => {
  const traceparent = "00-4bf92f3577b34da6a3ce929d0e0e4736-00f067aa0ba902b7-01";
  const client = new CamelRun({ apiKey: "fixture", fetch: async (url, init) => {
    if (init?.method === "GET") return Response.json({ id: "agt_1", key: "help" });
    assert.ok(url.endsWith("/v2/agents/agt_1/inputs/inp_1"));
    assert.equal(init?.headers?.traceparent, traceparent);
    assert.deepEqual(JSON.parse(String(init?.body)), { answer: "done" });
    return Response.json({ id: "run_1" });
  } });
  const agent = await client.agents.get("help");
  assert.equal((await agent.answerInput("inp_1", { answer: "done" }, { traceparent })).id, "run_1");
});

it("sends traceparent alongside channel idempotency headers", async () => {
  const traceparent = "00-4bf92f3577b34da6a3ce929d0e0e4736-00f067aa0ba902b7-00";
  const client = new CamelRun({ apiKey: "fixture", fetch: async (url, init) => {
    assert.equal(init?.headers?.traceparent, traceparent);
    assert.deepEqual(JSON.parse(String(init?.body)), { text: "hello" });
    if (!url.endsWith("/test")) assert.equal(init?.headers?.["Idempotency-Key"], "retry");
    return url.includes("stream=1") ? new Response("") : Response.json({});
  } });
  const http = client.channels.http("example");
  const message = { text: "hello", idempotencyKey: "retry", traceparent };
  await http.send(message);
  for await (const _ of http.stream(message)) { /* drain */ }
  await client.channels.test("example", message.text, { traceparent });
});

it("never echoes OTLP credentials from a proxy in errors or delivery status", async () => {
  const marker = crypto.randomUUID();
  const input = { endpoint: "https://collector.example.com", headers: { Authorization: marker } };
  const client = new CamelRun({ apiKey: "fixture", fetch: async (url, init) => {
    if (url.endsWith("/test")) return Response.json({
      ...input, configured: true, agentId: null, sealed_headers: marker, test: { ok: false, error: marker },
      status: { pending: 0, failed: 1, dropped: 0, lastError: marker, lastSuccessAt: null },
    });
    if (init?.method === "DELETE") return new Response(marker);
    const code = init?.method === "GET" ? "agent_not_found" : marker;
    return Response.json({ error: { code, message: marker } }, { status: init?.method === "GET" ? 404 : 400 });
  } });
  for (const [action, status, code] of [
    [() => client.otel.get("missing"), 404, "agent_not_found"],
    [() => client.otel.set(input), 400, "http_400"],
    [() => client.otel.delete(), undefined, "otel_request_failed"],
  ] as const) {
    const error = await action().then(() => undefined, (e: unknown) => e);
    assert.ok(error instanceof CamelRunError);
    assert.ok(!(String(error) + JSON.stringify(error)).includes(marker), "credential leaked in OTLP error");
    assert.equal(error.status, status);
    assert.equal(error.code, code);
  }
  const view = await client.otel.test();
  assert.ok(!JSON.stringify(view).includes(marker), "credential leaked in OTLP status");
  assert.deepEqual(view.headers, { Authorization: "***" });
  assert.equal(view.test?.error, "export failed");
});

it("requests only the supplied billing page options and preserves the activity fields", async () => {
  const requests: string[] = [];
  const entry = { id: "row", refId: "run", amountUsd: -1, kind: "usage", note: "Agent bot (agt_1)",
    createdAt: 1, agentId: "agt_1", agentKey: "bot" };
  const client = new CamelRun({
    baseUrl: "https://sdk.test", apiKey: "fixture",
    fetch: async (url, init) => {
      requests.push(`${init?.method} ${url}`);
      return Response.json({ balanceUsd: 1, monthlyCapUsd: null, usage: [], recent: [entry], nextCursor: "opaque" });
    },
  });
  const first = await client.billing.get();
  assert.deepEqual(first.recent, [entry]);
  await client.billing.get({ limit: 2 });
  await client.billing.get({ cursor: first.nextCursor! });
  await client.billing.get({ limit: 2, cursor: "opaque+/=" });
  await client.billing.get({ cursor: null });
  assert.deepEqual(requests, [
    "GET https://sdk.test/v2/billing",
    "GET https://sdk.test/v2/billing?limit=2",
    "GET https://sdk.test/v2/billing?cursor=opaque",
    "GET https://sdk.test/v2/billing?limit=2&cursor=opaque%2B%2F%3D",
    "GET https://sdk.test/v2/billing",
  ]);
});

describe("constructor defaults", () => {
  it("reads CAMELRUN_API_KEY and CAMELRUN_URL, and refuses to start without a key", () => {
    const saved = { key: process.env.CAMELRUN_API_KEY, url: process.env.CAMELRUN_URL };
    try {
      delete process.env.CAMELRUN_API_KEY;
      delete process.env.CAMELRUN_URL;
      assert.throws(() => new CamelRun(), (err: unknown) => err instanceof CamelRunError && err.code === "missing_api_key");
      process.env.CAMELRUN_API_KEY = "cr_live_env";
      const fromEnv = new CamelRun();
      assert.equal(fromEnv.apiKey, "cr_live_env");
      assert.equal(fromEnv.baseUrl, "https://run.camelai.com");
      process.env.CAMELRUN_URL = "http://localhost:8787/";
      assert.equal(new CamelRun().baseUrl, "http://localhost:8787");
    } finally {
      if (saved.key === undefined) delete process.env.CAMELRUN_API_KEY; else process.env.CAMELRUN_API_KEY = saved.key;
      if (saved.url === undefined) delete process.env.CAMELRUN_URL; else process.env.CAMELRUN_URL = saved.url;
    }
  });
});

describe("verifyWebhook", () => {
  const secret = "whsec_test";
  const body = JSON.stringify({ id: "evt_1", type: "run_completed", tenantId: "tnt_1", createdAt: 1, data: { runId: "run_1" } });

  it("accepts a valid signature and returns the envelope", async () => {
    const event = await verifyWebhook({ payload: body, signature: sign(body, secret), secret });
    assert.equal(event.type, "run_completed");
    assert.deepEqual(event.data, { runId: "run_1" });
    const bytes = await verifyWebhook({ payload: new TextEncoder().encode(body), signature: sign(body, secret), secret });
    assert.equal(bytes.id, "evt_1");
  });

  it("accepts the header the Worker sends (crypto.ts signWebhookPayload shape)", async () => {
    const t = 1_800_000_000;
    const event = await verifyWebhook({ payload: body, signature: sign(body, secret, t), secret, now: t + 10 });
    assert.equal(event.tenantId, "tnt_1");
  });

  for (const [name, signature, opts] of [
    ["a missing header", undefined, {}],
    ["a malformed header", "v1=abc", {}],
    ["a wrong secret", sign(body, "whsec_other"), {}],
    ["a tampered body", sign(body.replace("run_1", "run_2"), secret), {}],
    ["a stale timestamp", sign(body, secret, 1_000), {}],
    ["a non-hex signature", `t=${Math.floor(Date.now() / 1000)},v1=zz`, {}],
  ] as const) {
    it(`rejects ${name}`, async () => {
      await assert.rejects(verifyWebhook({ payload: body, signature, secret, ...opts }), (err: unknown) => err instanceof CamelRunError && err.code === "webhook_signature_invalid");
    });
  }

  it("is on the client as webhooks.verify", async () => {
    const client = new CamelRun({ apiKey: "cr_live_x", baseUrl: "http://127.0.0.1:1" });
    const event = await client.webhooks.verify({ payload: body, signature: sign(body, secret), secret });
    assert.equal(event.id, "evt_1");
  });
});
