import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type ServerResponse } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { unstable_startWorker } from "wrangler";
import { CamelRun } from "../sdk/src/index.ts";
import { buildAgentWsUrl } from "../sdk/src/tools.ts";

/**
 * A WebSocket client tool call parks on `ClientToolResult.key(callId)`: nothing in memory waits for the client, so the
 * result is delivered after the object was evicted, and a client that disconnects fails the call at once.
 */
const ADMIN_SECRET = "test-admin-secret-ws-tool-signal";

interface Peek {
  parked: Array<{ task_id: number; run_id: string; kind: string }>;
  jobs: string[];
}

function sendChunk(res: ServerResponse, model: string, delta: object, finishReason: string | null) {
  if (res.destroyed || res.writableEnded) return;
  res.write(`data: ${JSON.stringify({
    id: "chatcmpl-test", object: "chat.completion.chunk", created: Math.floor(Date.now() / 1000), model,
    choices: [{ index: 0, delta, finish_reason: finishReason }],
    ...(finishReason ? { usage: { prompt_tokens: 50, completion_tokens: 20, total_tokens: 70 } } : {}),
  })}\n\n`);
  if (finishReason) {
    res.write("data: [DONE]\n\n");
    res.end();
  }
}

async function eventually<T>(check: () => T | Promise<T>, description: string, ms = 15_000): Promise<NonNullable<T>> {
  const deadline = Date.now() + ms;
  do {
    const value = await check();
    if (value) return value as NonNullable<T>;
    await delay(40);
  } while (Date.now() < deadline);
  assert.fail(description);
}

class Client {
  readonly frames: Array<Record<string, unknown>> = [];
  readonly ws: WebSocket;
  constructor(url: string) {
    this.ws = new WebSocket(url);
    this.ws.addEventListener("message", (event) => this.frames.push(JSON.parse(String(event.data))));
  }
  async open(tools: string[] = ["client_tool"]) {
    await eventually(() => this.ws.readyState === 1, "socket did not open");
    this.ws.send(JSON.stringify({ type: "register_tools", tools }));
    await eventually(() => this.frames.some((f) => f.type === "tools_registered"), "tools were not registered");
  }
  toolCalls() {
    return this.frames.filter((f) => f.type === "tool_call") as Array<{ callId: string; name: string; args: unknown }>;
  }
}

test("WebSocket tool results ride a signal: delivered after eviction, failed on disconnect", { timeout: 120_000 }, async (t: TestContext) => {
  const directory = mkdtempSync(join(tmpdir(), "camelrun-ws-tool-signal-"));
  const config = join(directory, "wrangler.json");
  const modelRequests: Record<string, number> = {};
  const toolTexts = new Map<string, string>();
  const provider = createServer(async (req, res) => {
    const chunks: Buffer[] = [];
    for await (const chunk of req) chunks.push(chunk as Buffer);
    const body = JSON.parse(Buffer.concat(chunks).toString("utf8"));
    res.writeHead(200, { "Content-Type": "text/event-stream" });
    const messages = body.messages as Array<{ role: string; content?: unknown }>;
    const lastUserIndex = messages.findLastIndex((m) => m.role === "user");
    const userText = JSON.stringify(messages[lastUserIndex]?.content ?? "");
    const tag = /WSCALL (\w+)/.exec(userText)?.[1] ?? "none";
    modelRequests[tag] = (modelRequests[tag] ?? 0) + 1;
    const tool = messages.slice(lastUserIndex + 1).findLast((m) => m.role === "tool");
    if (!tool) {
      sendChunk(res, body.model, { role: "assistant", tool_calls: [{
        index: 0, id: `call_${tag}`, type: "function", function: { name: "client_tool", arguments: JSON.stringify({ tag }) },
      }] }, "tool_calls");
      return;
    }
    const text = typeof tool.content === "string" ? tool.content : JSON.stringify(tool.content);
    toolTexts.set(tag, text);
    sendChunk(res, body.model, { role: "assistant", content: "" }, null);
    sendChunk(res, body.model, { content: `done:${text.includes("PAYLOAD") ? "PAYLOAD" : text.slice(0, 60)}` }, "stop");
  });
  await new Promise<void>((resolve) => provider.listen(0, "127.0.0.1", resolve));
  const address = provider.address();
  assert.ok(address && typeof address === "object");
  const providerUrl = `http://127.0.0.1:${address.port}`;
  t.after(() => {
    provider.closeAllConnections();
    provider.close();
    rmSync(directory, { recursive: true, force: true });
  });
  writeFileSync(config, JSON.stringify({
    name: "camelrun-ws-tool-signal-test",
    main: fileURLToPath(new URL("./fixtures/pi-signal-waits-worker.ts", import.meta.url)),
    compatibility_date: "2026-11-05",
    compatibility_flags: ["nodejs_compat", "enhanced_error_serialization"],
    vars: { ADMIN_SECRET, VAULT_SECRET: "test-vault-secret-32-bytes-minimum!!", DEFAULT_MODEL: "mock/default" },
    durable_objects: { bindings: [
      { name: "TENANT_DO", class_name: "TenantDO" },
      { name: "AGENT_DO", class_name: "AgentDO" },
      { name: "VOICE_CALL_DO", class_name: "VoiceCallDO" },
      { name: "CODEMODE_SANDBOX", class_name: "CodemodeSandbox" },
    ] },
    migrations: [
      { tag: "v1", new_sqlite_classes: ["TenantDO", "AgentDO", "VoiceCallDO"] },
      { tag: "codemode-sandbox-v1", new_classes: ["CodemodeSandbox"] },
    ],
  }));
  const worker = await unstable_startWorker({ config, dev: { persist: false, logLevel: "none" } });
  t.after(() => worker.dispose());
  const baseUrl = (await worker.url).origin;
  const { apiKey } = await CamelRun.createTenant({ baseUrl, adminKey: ADMIN_SECRET, name: "WS tool signal", initialCreditsUsd: 5 });
  const camel = new CamelRun({ baseUrl, apiKey });
  t.after(() => camel.close());
  await camel.providers.set("openrouter", { apiKey: "fixture-provider-key", baseUrl: `${providerUrl}/v1` });
  const agent = await camel.agents.upsert("ws-agent", {
    model: "openrouter/openai/gpt-4o-mini",
    builtins: [],
    tools: [{
      name: "client_tool",
      description: "Runs in the client",
      parameters: { type: "object", properties: { tag: { type: "string" } } },
    }],
  });
  const wsUrl = buildAgentWsUrl(baseUrl, agent.id, apiKey);
  const peek = async () => (await (await fetch(`${baseUrl}/test-sw/${agent.id}/peek`)).json()) as Peek;
  const reset = async () => { await fetch(`${baseUrl}/test-sw/${agent.id}/reset`); };

  await t.test("the result sent after the object was evicted is delivered to the parked call", async () => {
    const client = new Client(wsUrl);
    t.after(() => client.ws.close());
    await client.open();
    const queued = await agent.submit("WSCALL evict");
    await eventually(() => client.toolCalls().length === 1, "the client never got the tool call");
    const call = client.toolCalls()[0]!;
    assert.equal(call.name, "client_tool");
    const parked = await eventually(async () => {
      const p = await peek();
      return p.parked.length === 1 ? p : undefined;
    }, "the tool call did not park");
    assert.equal(parked.parked[0]!.kind, "ws_tool");
    assert.ok(!parked.jobs.includes("pi:active"), `pi still holds an active alarm: ${parked.jobs}`);

    // The object is evicted (its in-memory state, and the connection with it); the client reconnects and answers.
    await reset();
    await eventually(() => client.ws.readyState === 3, "the reset did not close the socket");
    assert.equal((await peek()).parked.length, 1, "the park survives eviction");
    // MONEY: a run parked on a client's tool result costs nothing, so the wait is not billed as agent time.
    await delay(2_500);
    const second = new Client(wsUrl);
    t.after(() => second.ws.close());
    await second.open();
    second.ws.send(JSON.stringify({ type: "tool_result", callId: call.callId, result: { value: "PAYLOAD" } }));
    await eventually(async () => (await agent.getRun(queued.id)).status === "completed", "the run did not complete after the result");
    const billed = (await agent.getRun(queued.id)).usage.agentMs ?? 0;
    assert.ok(billed > 0 && billed < 2_000, `the parked WebSocket wait was billed: agentMs ${billed}`);
    assert.equal((await agent.getRun(queued.id)).text, "done:PAYLOAD");
    assert.match(toolTexts.get("evict")!, /PAYLOAD/);
    assert.equal(modelRequests.evict, 2);
    assert.equal((await peek()).parked.length, 0);
    // The same result sent again has nothing to answer.
    second.ws.send(JSON.stringify({ type: "tool_result", callId: call.callId, result: "again" }));
  });

  await t.test("a result from a socket that never registered the tool does not answer the call", async () => {
    const owner = new Client(wsUrl);
    t.after(() => owner.ws.close());
    await owner.open();
    const queued = await agent.submit("WSCALL stranger");
    await eventually(() => owner.toolCalls().length === 1, "the client never got the tool call");
    const stranger = new Client(wsUrl);
    t.after(() => stranger.ws.close());
    await stranger.open([]);
    stranger.ws.send(JSON.stringify({ type: "tool_result", callId: owner.toolCalls()[0]!.callId, result: "FORGED" }));
    await delay(400);
    assert.equal((await agent.getRun(queued.id)).status, "running");
    owner.ws.send(JSON.stringify({ type: "tool_result", callId: owner.toolCalls()[0]!.callId, result: "PAYLOAD" }));
    await eventually(async () => (await agent.getRun(queued.id)).status === "completed", "the owner's result did not complete the run");
    assert.equal((await agent.getRun(queued.id)).text, "done:PAYLOAD");
  });

  await t.test("a client that disconnects fails its parked call at once (as the in-memory map did)", async () => {
    const client = new Client(wsUrl);
    await client.open();
    const queued = await agent.submit("WSCALL gone");
    await eventually(() => client.toolCalls().length === 1, "the client never got the tool call");
    await eventually(async () => (await peek()).parked.length === 1, "the call did not park");
    client.ws.close(1000, "bye");
    await eventually(async () => (await agent.getRun(queued.id)).status === "completed", "the run did not continue after the disconnect");
    assert.match(toolTexts.get("gone")!, /Tool WebSocket closed \(1000\)/);
    assert.equal((await peek()).parked.length, 0);
  });
});
