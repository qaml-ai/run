import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { sealConsoleSession } from "../ingress/console.ts";
import ingress from "../ingress/index.ts";
import { CamelRun, defineTool, type RunResponseUsage } from "../sdk/src/index.ts";
import { agentBindings } from "./helpers/agent-bindings.ts";
import { createMcpClient } from "./helpers/mcp-client.ts";
import { CAMELAI_INGRESS } from "./helpers/public-hosts.ts";
import { startAgentWorker, waitForWorkerHealth } from "./helpers/test-worker.ts";

type Span = {
  traceId: string;
  spanId: string;
  parentSpanId?: string;
  name: string;
  startTimeUnixNano: string;
  endTimeUnixNano: string;
  attributes: { key: string; value: Record<string, string | number> }[];
  status: { code: number };
};

function attr(span: Span, key: string) {
  const pair = span.attributes.find(a => a.key === key);
  assert.ok(pair, `Missing ${key} on ${span.name}`);
  return Object.values(pair.value)[0];
}

async function eventually(condition: () => boolean | Promise<boolean>, label: string) {
  const deadline = Date.now() + 30_000;
  do {
    if (await condition()) return;
    await delay(100);
  } while (Date.now() < deadline);
  assert.fail(`Timed out waiting for ${label}`);
}

test("OTLP exports real runs, retries off the run path and isolates agent overrides", { timeout: 120_000 }, t => exerciseExport(t, false));
test("OTLP retries preserve child spans after the analytics pipeline drains the same run", { timeout: 120_000 }, t => exerciseExport(t, true));

async function exerciseExport(t: TestContext, analytics: boolean) {
  const secret = crypto.randomUUID();
  const overrideSecret = crypto.randomUUID();
  function assertMasked(raw: string) {
    assert.ok(!raw.includes(secret) && !raw.includes(overrideSecret), "collector credentials leaked");
  }
  const received: { path: string; authorized: boolean; json: boolean; raw: string }[] = [];
  // Hold the first POST until the final run response is in hand. Then fail it, echoing
  // a credential to ensure even a hostile collector cannot put it into status.
  const analyticsCalls: { call_kind: string; run_id: string }[] = [];
  const completed = Promise.withResolvers<void>();
  const receiver = createServer(async (req, res) => {
    let raw = "";
    for await (const chunk of req.setEncoding("utf8")) raw += chunk;
    const path = req.url!;
    if (path.startsWith("/ingest/")) {
      assertMasked(raw);
      if (path === "/ingest/calls") analyticsCalls.push(...JSON.parse(raw));
      res.writeHead(200).end("ok");
      return;
    }
    received.push({
      path,
      authorized: req.headers.authorization === "Bearer " + (path.startsWith("/agent/") ? overrideSecret : secret)
        && req.headers["x-collector"] === "local",
      json: req.method === "POST" && req.headers["content-type"]?.split(";")[0] === "application/json",
      raw,
    });
    if (path === "/reject/v1/traces") {
      res.writeHead(200, { "Content-Type": "application/json" })
        .end(JSON.stringify({ partialSuccess: { rejectedSpans: "1", errorMessage: secret } }));
    } else if (received.length === 1) {
      await completed.promise;
      res.writeHead(500).end(secret);
    } else {
      res.writeHead(200, { "Content-Type": "application/json" }).end("{}");
    }
  });
  await new Promise<void>(resolve => receiver.listen(0, "127.0.0.1", resolve));
  t.after(() => {
    completed.resolve();
    receiver.closeAllConnections();
    receiver.close();
  });
  const address = receiver.address();
  assert.ok(address && typeof address !== "string");
  const endpoint = `http://127.0.0.1:${address.port}`;
  const dir = mkdtempSync(join(tmpdir(), "camelrun-otel-"));
  const ADMIN_SECRET = crypto.randomUUID();
  const worker = await startAgentWorker(dir, {
    name: "camelrun-otel-test",
    main: analytics ? "./fixtures/obs-errors-calls-worker.ts" : "./fixtures/worker-with-codemode.ts",
    vars: { ADMIN_SECRET, VAULT_SECRET: crypto.randomUUID(), DEFAULT_MODEL: "mock/default", CAMELFS_URL: "",
      ...(analytics && { ANALYTICS_PIPELINE_ENABLED: "true", OBS_INGEST_URL: endpoint }) },
    ...agentBindings({ codemode: true, lineage: true, buckets: true }),
  });
  let camel: CamelRun;
  t.after(async () => {
    await camel?.close();
    await worker.dispose();
    rmSync(dir, { recursive: true, force: true });
  });
  const baseUrl = (await worker.url).origin;
  await waitForWorkerHealth(baseUrl);
  const { apiKey, tenantId } = await CamelRun.createTenant({ baseUrl, adminKey: ADMIN_SECRET, name: "OTLP", initialCreditsUsd: 5 });
  camel = new CamelRun({ apiKey, baseUrl });
  const api = async (method: string, path = "/v2/otel", body?: unknown, status = 200, key = apiKey) => {
    const result = await fetch(baseUrl + path, {
      method, headers: { authorization: "Bearer " + key, "content-type": "application/json" },
      body: JSON.stringify(body),
    });
    const raw = await result.text();
    assertMasked(raw);
    assert.equal(result.status, status, `${method} ${path} returned ${result.status}`);
    return JSON.parse(raw) as Record<string, any>;
  };
  const { call } = createMcpClient({
    send: init => fetch(baseUrl + "/mcp", { method: "POST", ...init }),
    defaultBearer: apiKey, onRawText: assertMasked,
  });
  const mcp = async (action: string, params: Record<string, unknown> = {}) => {
    const result = await call(action + "_otel_export", params);
    assert.equal(result.isError, false, action);
    return result.json;
  };
  const headers = { Authorization: "Bearer " + secret, "X-Collector": "local" };
  const masked = { Authorization: "***", "X-Collector": "***" };
  const collector = { endpoint: endpoint + "/account", headers };
  const { token } = await api("POST", "/v2/tokens", { name: "reader", scopes: ["mcp", "agent:read"] }, 201);
  await api("PUT", "/v2/otel", collector, 403, token);
  assert.equal((await call("get_otel_export", {}, token)).isError, true);
  assert.equal((await api("GET")).configured, false);
  await api("PUT", "/v2/otel", { endpoint: "https://localhost", headers }, 400);
  await api("PUT", "/v2/otel", { ...collector, agentId: "misplaced" }, 400);
  await api("PUT", "/v2/otel?agentId=missing", collector, 404);
  assert.deepEqual((await api("PUT", "/v2/otel", collector)).headers, masked);
  await api("DELETE", "/v2/otel?agentId=", undefined, 400);
  assert.deepEqual((await api("GET")).headers, masked);
  assert.deepEqual((await mcp("get")).headers, masked);
  const CONSOLE_SESSION_SECRET = crypto.randomUUID();
  const cookie = await sealConsoleSession({ apiKey, exp: Date.now() + 60_000 }, CONSOLE_SESSION_SECRET);
  const view = await ingress.fetch(new Request("https://run.camelai.com/console/v2/otel", {
    headers: { cookie: "cr_console=" + cookie },
  }), {
    ...CAMELAI_INGRESS, CONSOLE_SESSION_SECRET,
    ASSETS: { fetch: async () => new Response(null, { status: 404 }) },
    V2: { fetch: req => fetch(baseUrl + new URL(req.url).pathname, { headers: req.headers }) },
  });
  assert.equal(view.status, 200);
  const data = await view.text();
  assertMasked(data);
  assert.deepEqual(JSON.parse(data).headers, masked);

  const lookup = defineTool({
    name: "lookup", description: "Look up a value.",
    parameters: { type: "object", properties: { fail: { type: "boolean" } } },
    async execute({ fail }) {
      await delay(80);
      if (fail) throw new Error("private-tool-error");
      return "private-tool-output";
    },
  });
  const agent = await camel.agents.upsert("otel", { model: "mock/default", builtins: [], tools: [lookup] });
  const run = await agent.run("private-prompt [CALL:lookup {}] [COST:0.015]", { actor: "customer" });
  assert.equal(run.status, "completed");
  assert.deepEqual(run.toolCalls.map(c => [c.name, c.ok]), [["lookup", true]]);
  if (analytics) {
    await api("POST", "/__obs-test/flush", { tenantId, agentIds: [agent.id] });
    await eventually(() => analyticsCalls.filter(c => c.run_id === run.id).length >= 3, "analytics delivery");
    assert.deepEqual(analyticsCalls.filter(c => c.run_id === run.id).map(c => c.call_kind).sort(), ["model", "model", "tool"]);
  }
  assert.ok(received.length < 2, "run waited for a retry");
  completed.resolve();
  await eventually(async () => {
    const { status } = await api("GET");
    return status.failed === 1 && status.lastSuccessAt > 0 && status.pending === 0;
  }, "500 followed by a successful retry");
  const status = (await mcp("get")).status;
  assert.equal(status.failed, 1);
  assert.equal(status.lastError, "HTTP 500");
  assert.equal(status.dropped, 0);
  assert.ok(status.lastSuccessAt > 0);
  assert.equal((await agent.getRun(run.id)).status, "completed");
  assert.deepEqual(received.map(m => m.path), ["/account/v1/traces", "/account/v1/traces"]);

  function spansAt(index: number): Span[] {
    const { authorized, json, raw } = received[index]!;
    assert.ok(authorized && json, "expected an authenticated JSON POST");
    assertMasked(raw);
    assert.ok(!raw.includes("private-"), "span included prompt, tool output or raw error text");
    return JSON.parse(raw).resourceSpans[0].scopeSpans[0].spans;
  }
  const spans = spansAt(0);
  assert.deepEqual(spansAt(1), spans);
  assert.equal(spans.length, 4);
  const byOperation = (name: string) => spans.filter(s => attr(s, "gen_ai.operation.name") === name);
  const [root] = byOperation("invoke_agent");
  assert.ok(root && !root.parentSpanId);
  assert.equal(root.status.code, 1);
  assert.equal(attr(root, "camelrun.run.id"), run.id);
  assert.equal(attr(root, "camelrun.agent.id"), agent.id);
  assert.equal(attr(root, "camelrun.tenant.id"), tenantId);
  assert.equal(attr(root, "camelrun.actor"), "customer");
  assert.equal(attr(root, "camelrun.cost.usd"), run.usage.costUsd);
  assert.equal(root.startTimeUnixNano, run.startedAt + "000000");
  assert.equal(root.endTimeUnixNano, run.endedAt + "000000");
  assert.match(root.traceId, /^[a-f0-9]{32}$/);
  assert.equal(new Set(spans.map(s => s.spanId)).size, spans.length);
  for (const span of spans) {
    assert.match(span.spanId, /^[a-f0-9]{16}$/);
    assert.equal(span.traceId, root.traceId);
    assert.equal(attr(span, "gen_ai.conversation.id"), agent.id);
    if (span !== root) assert.equal(span.parentSpanId, root.spanId);
    assert.ok(BigInt(span.endTimeUnixNano) >= BigInt(span.startTimeUnixNano));
  }
  const chats = byOperation("chat");
  assert.equal(chats.length, 2);
  const { responses, totals } = await agent.getRun(run.id, { include: "responses" });
  assert.ok(responses && totals?.reconciles);
  assert.equal(responses.length, chats.length);
  for (const [index, chat] of chats.entries()) {
    const receipt: RunResponseUsage = responses[index];
    assert.equal(attr(chat, "camelrun.cost.usd"), receipt.costUsd);
    assert.equal(Number(attr(chat, "gen_ai.usage.input_tokens")), receipt.inputTokens);
    assert.equal(Number(attr(chat, "gen_ai.usage.output_tokens")), receipt.outputTokens);
    assert.equal(Number(attr(chat, "gen_ai.usage.cache_read.input_tokens")), receipt.cachedInputTokens);
    assert.ok(!("trace_json" in receipt || "started" in receipt || "stopReason" in receipt));
    assert.equal(attr(chat, "gen_ai.provider.name"), "mock");
    assert.equal(attr(chat, "gen_ai.request.model"), "default");
    assert.equal(attr(chat, "gen_ai.response.model"), "default");
    assert.equal(attr(chat, "camelrun.cost.usd"), 0.015);
    assert.equal(Number(attr(chat, "gen_ai.usage.cache_read.input_tokens")), 0);
  }
  const total = (key: string) => chats.reduce((n, s) => n + Number(attr(s, key)), 0);
  assert.equal(total("gen_ai.usage.input_tokens"), run.usage.inputTokens);
  assert.equal(total("gen_ai.usage.output_tokens"), run.usage.outputTokens);
  const [tool] = byOperation("execute_tool");
  assert.equal(attr(tool, "gen_ai.tool.name"), "lookup");
  assert.equal(attr(tool, "gen_ai.tool.call.id"), run.toolCalls[0].id);
  assert.equal(tool.status.code, 1);
  assert.ok(BigInt(tool.endTimeUnixNano) > BigInt(tool.startTimeUnixNano));

  const scope = { agentId: agent.id, confirm: true };
  const override = endpoint + "/agent/v1/traces";
  const saved = await mcp("set", { ...scope, endpoint: override, headers: { ...headers, Authorization: "Bearer " + overrideSecret } });
  assert.deepEqual(saved.headers, masked);
  assert.equal((await api("GET", "/v2/otel?agentId=" + agent.id)).endpoint, override);
  assert.deepEqual((await camel.otel.get(agent.id)).headers, masked);
  assert.equal((await mcp("test", scope)).test.ok, true);
  assert.equal(spansAt(2)[0].name, "camelrun.test");
  const traceId = "4bf92f3577b34da6a3ce929d0e0e4736";
  const parentSpanId = "00f067aa0ba902b7";
  const traceparent = `00-${traceId}-${parentSpanId}-01`;
  const next = await agent.run('another prompt [CALL:lookup {"fail":true}]', { traceparent });
  assert.equal(next.status, "completed");
  assert.equal(next.toolCalls[0].ok, false);
  await eventually(() => received.length >= 4, "agent override delivery");
  const roots = new Set<string>();
  function checkContinued(index: number, conversation: string | undefined, parent = parentSpanId) {
    const [root, ...children] = spansAt(index);
    assert.equal(root.name, "invoke_agent");
    assert.equal(root.parentSpanId, parent);
    assert.equal(root.traceId, traceId);
    assert.equal(roots.has(root.spanId), false, "each new run gets a distinct root");
    roots.add(root.spanId);
    assert.ok(children.length);
    for (const span of [root, ...children]) {
      assert.equal(attr(span, "gen_ai.conversation.id"), conversation ?? attr(root, "camelrun.agent.id"));
      assert.equal(span.traceId, traceId);
      if (span !== root) assert.equal(span.parentSpanId, root.spanId);
    }
  }
  checkContinued(3, agent.id);
  const failed = spansAt(3).find(s => attr(s, "gen_ai.operation.name") === "execute_tool");
  assert.ok(failed);
  assert.equal(failed.status.code, 2);
  assert.ok(attr(failed, "error.type"));
  assert.deepEqual(received.slice(2).map(m => m.path), ["/agent/v1/traces", "/agent/v1/traces"]);

  assert.equal((await mcp("delete", scope)).configured, false);
  const fallback = await agent.run("back to the account", { traceparent: traceparent.replace(parentSpanId, "0".repeat(16)) });
  await eventually(() => received.length >= 5, "account delivery after deleting the override");
  assert.equal(received[4].path, "/account/v1/traces");
  assert.equal(attr(spansAt(4).find(s => !s.parentSpanId)!, "camelrun.run.id"), fallback.id);
  assert.notEqual(spansAt(4)[0].traceId, traceId);
  assert.notEqual(spansAt(4)[0].traceId, root.traceId);

  if (!analytics) {
    const post = async (path: string, body: unknown, parent = traceparent, method = "POST") => {
      const res = await fetch(baseUrl + path, {
        method, headers: { authorization: "Bearer " + apiKey, "content-type": "application/json", traceparent: parent },
        body: JSON.stringify(body),
      });
      const raw = await res.text();
      assertMasked(raw);
      assert.ok(res.ok, `${path} returned ${res.status}`);
      return raw ? JSON.parse(raw) : undefined;
    };
    async function checkStart<T>(start: () => Promise<T>, conversation?: string, parent?: string): Promise<T> {
      const index = received.length;
      const result = await start();
      await eventually(() => received.length > index, "trace for run start " + index);
      checkContinued(index, conversation, parent);
      return result;
    }
    const prompt = "trace me";
    const streamed = await checkStart(async () => {
      const stream = agent.stream(prompt, { traceparent });
      for await (const _ of stream) { /* consume the SSE stream to settlement */ }
      return stream.result;
    }, agent.id);
    assert.equal(streamed.status, "completed");
    await checkStart(() => post("/v2/agents/first", { prompt, builtins: [] }, traceparent, "PUT"));
    const creation = { key: "session", builtins: [], prompt, idempotencyKey: "initial" };
    const { id: session } = await checkStart(() => post("/v3/sessions", creation));
    const replay = await post("/v3/sessions", creation, traceparent.replace(parentSpanId, "e".repeat(16)));
    assert.equal(replay.created, false);
    assert.equal(replay.id, session);
    for (const path of ["runs", "messages"]) {
      await checkStart(() => post(`/v3/sessions/${session}/${path}`, { prompt }), session);
    }
    for (const v3 of [false, true]) {
      const client = createMcpClient({
        send: init => fetch(baseUrl + (v3 ? "/v3/mcp" : "/mcp"), {
          method: "POST", ...init, headers: { ...init.headers, traceparent },
        }),
        defaultBearer: apiKey, onRawText: assertMasked,
      });
      const input = v3 ? { session, prompt } : { agent: agent.id, message: prompt };
      for (const override of [undefined, "c".repeat(16)]) {
        await checkStart(async () => {
          const result = await client.call("send_message", {
            ...input, ...(override && { traceparent: traceparent.replace(parentSpanId, override) }),
          });
          assert.equal(result.isError, false);
        }, v3 ? session : agent.id, override);
      }
    }

    // Both facade fast paths and the internal HTTP request for a subsequent OpenAI turn.
    const model = "mock/default";
    const oa = await post("/openai/v1/agents", { model, name: "test" });
    const { id: sessionId } = await checkStart(() => post("/openai/v1/agents/sessions", {
      agent_id: oa.id, environment: { type: "none" }, input: prompt,
    }));
    await checkStart(() => post(`/openai/v1/agents/sessions/${sessionId}/events`, {
      events: [{ type: "agent.session.input.message", input: [{ role: "user", content: [{ type: "input_text", text: prompt }] }] }],
    }));
    const env = await post("/anthropic/v1/environments", { name: "test", config: { type: "cloud", networking: { type: "unrestricted" } } });
    const ma = await post("/anthropic/v1/agents", { name: "test", model });
    const cma = await post("/anthropic/v1/sessions", { agent: ma.id, environment_id: env.id });
    await checkStart(() => post(`/anthropic/v1/sessions/${cma.id}/events`, {
      events: [{ type: "user.message", content: [{ type: "text", text: prompt }] }],
    }));
  }
  await camel.otel.set({ endpoint: endpoint + "/reject", headers });
  const rejected = await api("POST", "/v2/otel/test");
  assert.deepEqual(rejected.test, { ok: false, error: "collector rejected spans" });
  assert.equal(rejected.status.failed, 2);
  assert.equal(rejected.status.lastSuccessAt, null);
  assert.equal((await api("DELETE")).configured, false);
}
