/**
 * Claude Managed Agents `system.message` events with the official SDK: accepted on models that take them, refused as
 * Managed Agents refuses them (model, pending tool call, initial_events, content), carried into the session agent's
 * system prompt in order, and shown among the session's events. The model is a fake Anthropic API reached through the
 * tenant's own Anthropic key, so every provider request body is asserted as sent.
 */
import { agentBindings } from "./helpers/agent-bindings.ts";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { createServer, type IncomingMessage, type Server } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, describe, it } from "node:test";
import Anthropic from "@anthropic-ai/sdk";
import { unstable_startWorker } from "wrangler";
import { CamelRun } from "../sdk/src/index.ts";
import { importedSystemMessages } from "../worker/src/compat/anthropic/importer.ts";
import { startAgentWorker, waitForWorkerHealth } from "./helpers/test-worker.ts";

const ADMIN_SECRET = "test-admin-secret-anthropic-system-message";
const VAULT_SECRET = "test-vault-secret-32-bytes-minimum!!";
const MODEL = "claude-haiku-5-5";
const SYSTEM = "You are a terse assistant.";

type StreamEvent = { type: string; id?: string; stop_reason?: { type: string; event_ids?: string[] }; [k: string]: unknown };
type ProviderBody = { model: string; system?: unknown; messages: Array<{ role: string; content: unknown }>; tools?: Array<{ name: string }>; [k: string]: unknown };

function textOf(content: unknown): string {
  if (typeof content === "string") return content;
  if (Array.isArray(content)) return content.map((b) => (b && typeof b === "object" && (b as { type?: string }).type === "text" ? (b as { text: string }).text : "")).join("");
  return "";
}

/** Text with each run of whitespace as one space (the system prompt's blocks and line breaks are pi's to lay out). */
const flat = (text: string) => text.replace(/\s+/g, " ").trim();

async function readUntil(
  stream: AsyncIterable<StreamEvent> & { controller: AbortController },
  done: (ev: StreamEvent) => boolean,
  timeoutMs = 30_000,
): Promise<StreamEvent[]> {
  const events: StreamEvent[] = [];
  const timer = setTimeout(() => stream.controller.abort(), timeoutMs);
  try {
    for await (const ev of stream) {
      events.push(ev);
      if (done(ev)) break;
    }
  } catch (err) {
    if (!stream.controller.signal.aborted) throw err;
  } finally {
    clearTimeout(timer);
  }
  assert.ok(events.length > 0 && done(events.at(-1)!), `stream ended early: ${JSON.stringify(events.map((e) => e.type))}`);
  return events;
}
const idle = (ev: StreamEvent) => ev.type === "session.status_idle";

describe("Managed Agents system.message events", () => {
  let tempDir: string;
  let worker: Awaited<ReturnType<typeof unstable_startWorker>>;
  let workerUrl: string;
  let fakeAnthropic: Server;
  let client: Anthropic;
  let tenantKey: string;
  let agentId: string;
  let envId: string;
  const bodies: ProviderBody[] = [];
  /** The next model request answers with a call to the custom tool `lookup`. */
  let callToolNext = false;

  const ev = (name: string, data: unknown) => `event: ${name}\ndata: ${JSON.stringify(data)}\n\n`;
  const start = () => ev("message_start", { type: "message_start", message: { id: "msg_1", type: "message", role: "assistant", content: [], model: MODEL, stop_reason: null, usage: { input_tokens: 11, output_tokens: 0 } } });
  const textReply = (text: string) =>
    start() +
    ev("content_block_start", { type: "content_block_start", index: 0, content_block: { type: "text", text: "" } }) +
    ev("content_block_delta", { type: "content_block_delta", index: 0, delta: { type: "text_delta", text } }) +
    ev("content_block_stop", { type: "content_block_stop", index: 0 }) +
    ev("message_delta", { type: "message_delta", delta: { stop_reason: "end_turn" }, usage: { output_tokens: 3 } }) +
    ev("message_stop", { type: "message_stop" });
  const toolReply = (name: string) =>
    start() +
    ev("content_block_start", { type: "content_block_start", index: 0, content_block: { type: "tool_use", id: "toolu_sys_1", name, input: {} } }) +
    ev("content_block_delta", { type: "content_block_delta", index: 0, delta: { type: "input_json_delta", partial_json: "{\"q\":\"x\"}" } }) +
    ev("content_block_stop", { type: "content_block_stop", index: 0 }) +
    ev("message_delta", { type: "message_delta", delta: { stop_reason: "tool_use" }, usage: { output_tokens: 3 } }) +
    ev("message_stop", { type: "message_stop" });

  const v2 = async (method: string, path: string, body?: unknown) => {
    const res = await fetch(`${workerUrl}${path}`, {
      method,
      headers: { authorization: `Bearer ${tenantKey}`, ...(body !== undefined ? { "content-type": "application/json" } : {}) },
      ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
    });
    const text = await res.text();
    assert.ok(res.ok, `${method} ${path} → ${res.status} ${text}`);
    return text ? JSON.parse(text) : null;
  };

  before(async () => {
    fakeAnthropic = createServer((req: IncomingMessage, res) => {
      const chunks: Buffer[] = [];
      req.on("data", (c) => chunks.push(c as Buffer));
      req.on("end", () => {
        const body = JSON.parse(Buffer.concat(chunks).toString("utf8")) as ProviderBody;
        bodies.push(body);
        res.writeHead(200, { "content-type": "text/event-stream" });
        if (callToolNext) {
          callToolNext = false;
          res.end(toolReply("lookup"));
        } else res.end(textReply("ok"));
      });
    });
    await new Promise<void>((resolve) => fakeAnthropic.listen(0, "127.0.0.1", resolve));
    const fakeAnthropicUrl = `http://127.0.0.1:${(fakeAnthropic.address() as { port: number }).port}`;

    tempDir = mkdtempSync(join(tmpdir(), "camelrun-anthropic-system-message-"));
    worker = await startAgentWorker(tempDir, {
      name: "camelrun-anthropic-system-message-test",
      main: "../worker/src/index.ts",
      vars: { ADMIN_SECRET, VAULT_SECRET, CAMELFS_URL: "http://127.0.0.1:9", DEFAULT_MODEL: "mock/default" },
      r2_buckets: [{ binding: "MEDIA_BUCKET", bucket_name: "camelrun-media-v2" }],
      ...agentBindings(),
    });
    workerUrl = (await worker.url).origin;
    await waitForWorkerHealth(workerUrl);
    const tenant = await CamelRun.createTenant({ baseUrl: workerUrl, adminKey: ADMIN_SECRET, name: "anthropic-system-message", initialCreditsUsd: 5 });
    tenantKey = tenant.apiKey;
    await v2("PUT", "/v2/providers/anthropic", { apiKey: "sk-ant-system-message-test", baseUrl: fakeAnthropicUrl });
    client = new Anthropic({ baseURL: `${workerUrl}/anthropic`, apiKey: tenantKey, maxRetries: 0 });
    envId = (await client.beta.environments.create({ name: "system-message", config: { type: "cloud" } })).id;
    agentId = (
      await client.beta.agents.create({
        name: "terse",
        model: MODEL,
        system: SYSTEM,
        tools: [{ type: "custom", name: "lookup", description: "Look something up", input_schema: { type: "object", properties: { q: { type: "string" } } } }],
      })
    ).id;
  });

  after(async () => {
    await worker?.dispose();
    fakeAnthropic?.closeAllConnections();
    await new Promise<void>((resolve) => fakeAnthropic?.close(() => resolve()));
    if (tempDir) rmSync(tempDir, { recursive: true, force: true });
  });

  /** Waits for a model request past `count` and then for the session to be idle again (a new stream may replay the last idle). */
  const idleAfter = async (sessionId: string, count: number) => {
    const deadline = Date.now() + 30_000;
    while (Date.now() < deadline) {
      if (bodies.length > count && (await client.beta.sessions.retrieve(sessionId)).status === "idle") return;
      await new Promise((r) => setTimeout(r, 50));
    }
    assert.fail(`no new model request and idle session (requests: ${bodies.length})`);
  };
  const listAll = async (sessionId: string) => {
    const out: StreamEvent[] = [];
    for await (const e of client.beta.sessions.events.list(sessionId)) out.push(e as StreamEvent);
    return out;
  };
  const refusal = async (p: Promise<unknown>): Promise<{ status: number; type: string; message: string }> => {
    try {
      await p;
    } catch (err) {
      const e = err as { status: number; error: { error: { type: string; message: string } } };
      return { status: e.status, type: e.error.error.type, message: e.error.error.message };
    }
    assert.fail("expected the request to be refused");
  };

  it("applies to the turn it comes with and later turns, in order, at the end of the system prompt", async () => {
    bodies.length = 0;
    const session = await client.beta.sessions.create({ agent: agentId, environment_id: envId });
    const stream = await client.beta.sessions.events.stream(session.id);
    const sent = await client.beta.sessions.events.send(session.id, {
      events: [
        { type: "system.message", content: [{ type: "text", text: "The user's timezone is America/New_York." }, { type: "text", text: "Answer in French." }] },
        { type: "user.message", content: [{ type: "text", text: "What time is it?" }] },
      ],
    } as never);
    const echo = sent.data![0]! as unknown as StreamEvent;
    assert.match(String(echo.id), /^sevt_y/);
    assert.deepEqual(echo, {
      id: echo.id,
      content: [{ type: "text", text: "The user's timezone is America/New_York." }, { type: "text", text: "Answer in French." }],
      processed_at: echo.processed_at,
      type: "system.message",
    });
    const first = (await readUntil(stream as never, idle)).filter((e) => e.type !== "ping" && e.type !== "event_start" && e.type !== "event_delta");
    assert.deepEqual(first.map((e) => e.type).slice(0, 4), ["system.message", "session.status_running", "session.thread_status_running", "user.message"]);
    assert.deepEqual(first[0], echo);

    assert.equal(bodies.length, 1);
    const system1 = textOf(bodies[0]!.system);
    assert.ok(system1.includes(SYSTEM), system1);
    assert.ok(flat(system1).endsWith("The user's timezone is America/New_York. Answer in French."), system1);
    assert.ok(system1.indexOf(SYSTEM) < system1.indexOf("America/New_York"));
    // The system message is not a user turn.
    assert.ok(!JSON.stringify(bodies[0]!.messages).includes("America/New_York"));

    // A second one goes after the first; both apply to the next turn.
    const sentBefore = bodies.length;
    await client.beta.sessions.events.send(session.id, {
      events: [
        { type: "system.message", content: [{ type: "text", text: "Use 24-hour time." }] },
        { type: "user.message", content: [{ type: "text", text: "And now?" }] },
      ],
    } as never);
    await idleAfter(session.id, sentBefore);
    // Mid-conversation, the change reaches the model as a system turn after the turn's user message, restating the
    // instructions; the cached top-level system prompt is left as it was.
    const second = bodies.at(-1)!;
    assert.equal(textOf(second.system), system1);
    const lastUser = second.messages.map((m) => m.role).lastIndexOf("user");
    const update = second.messages.slice(lastUser + 1).filter((m) => m.role === "system").map((m) => textOf(m.content)).join("");
    assert.ok(flat(update).endsWith("Answer in French. Use 24-hour time."), JSON.stringify(second.messages));

    // agent.system is unchanged, as at Anthropic.
    const read = await client.beta.sessions.retrieve(session.id);
    assert.equal(read.agent.system, SYSTEM);

    const listed = await listAll(session.id);
    const types = listed.map((e) => e.type);
    assert.equal(types.filter((t) => t === "system.message").length, 2);
    // Each one is before the turn it came with.
    const firstRunning = types.indexOf("session.status_running");
    assert.equal(types.indexOf("system.message"), firstRunning - 1);
    const secondSystem = types.lastIndexOf("system.message");
    assert.equal(types[secondSystem + 1], "session.status_running");
    assert.deepEqual(listed[types.indexOf("system.message")], echo);
  });

  it("an open stream gets a system message sent on its own at once", async () => {
    const session = await client.beta.sessions.create({ agent: agentId, environment_id: envId });
    const stream = await client.beta.sessions.events.stream(session.id);
    const t0 = Date.now();
    const sent = await client.beta.sessions.events.send(session.id, { events: [{ type: "system.message", content: [{ type: "text", text: "Be brief." }] }] } as never);
    const got = await readUntil(stream as never, (e) => e.type === "system.message", 15_000);
    assert.deepEqual(got.at(-1), sent.data![0]);
    assert.ok(Date.now() - t0 < 10_000, "the stream waited for its idle poll");
  });

  it("is refused on a Claude model without mid-conversation system messages", async () => {
    const old = await client.beta.agents.create({ name: "old", model: "claude-sonnet-4-6", system: SYSTEM });
    const session = await client.beta.sessions.create({ agent: old.id, environment_id: envId });
    const r = await refusal(client.beta.sessions.events.send(session.id, { events: [{ type: "system.message", content: [{ type: "text", text: "x" }] }] } as never));
    assert.equal(r.status, 400);
    assert.equal(r.type, "invalid_request_error");
    assert.match(r.message, /^model_does_not_support_mid_conversation_system: claude-sonnet-4-6/);
    assert.ok(!(await listAll(session.id)).some((e) => e.type === "system.message"));
  });

  it("checks its content", async () => {
    const session = await client.beta.sessions.create({ agent: agentId, environment_id: envId });
    const send = (content: unknown, extra: Record<string, unknown> = {}) =>
      refusal(client.beta.sessions.events.send(session.id, { events: [{ type: "system.message", content, ...extra }] } as never));
    assert.match((await send([])).message, /non-empty array/);
    assert.match((await send([{ type: "image", source: { type: "url", url: "https://example.com/a.png" } }])).message, /content\.0\.type/);
    assert.match((await send(Array.from({ length: 1001 }, () => ({ type: "text", text: "a" })))).message, /at most 1000 items/);
    assert.match((await send([{ type: "text", text: "a" }], { foo: 1 })).message, /unknown field "foo"/);
    assert.match((await send([{ type: "text", text: "a".repeat(100_001) }])).message, /at most 100000 characters/);
  });

  it("continues a turn and answers a new message before an async custom tool returns", async () => {
    bodies.length = 0;
    const session = await client.beta.sessions.create({ agent: agentId, environment_id: envId, async_tools: { type: "enabled" } } as never);
    const send = (text: string) => client.beta.sessions.events.send(session.id, {
      events: [{ type: "user.message", content: [{ type: "text", text }] }],
    });
    const stream = await client.beta.sessions.events.stream(session.id);
    callToolNext = true;
    await send("Look it up");
    const turn = await readUntil(stream as never, idle);
    const use = turn.find((e) => e.type === "agent.custom_tool_use")!;
    assert.deepEqual(turn.at(-1)?.stop_reason, { type: "requires_action", event_ids: [use.id] });
    assert.equal(bodies.length, 2);
    assert.match(JSON.stringify(bodies[1]!.messages), /running/);
    assert.ok(turn.some((e) => e.type === "agent.message"));
    assert.ok(!turn.some((e) => e.type === "user.custom_tool_result"));
    await send("While we wait, say hello");
    await idleAfter(session.id, 2);
    assert.match(JSON.stringify(bodies[2]!.messages), /say hello/);
    const answer = () => client.beta.sessions.events.send(session.id, {
      events: [{ type: "user.custom_tool_result", custom_tool_use_id: use.id!, content: [{ type: "text", text: "order shipped" }] }],
    });
    await answer();
    await idleAfter(session.id, 3);
    const messages = JSON.stringify(bodies[3]!.messages.filter((m) => m.role === "user").at(-1));
    assert.match(messages, /toolu_sys_1/);
    assert.match(messages, /order shipped/);
    assert.equal((await refusal(answer())).status, 400);
    const events = await listAll(session.id);
    assert.equal(events.filter((e) => e.type === "user.message").length, 2);
    assert.equal(events.filter((e) => e.type === "agent.message").length, 3);
    const results = events.filter((e) => e.type === "user.custom_tool_result");
    assert.equal(results.length, 1);
    assert.equal(results[0]!.custom_tool_use_id, use.id);
    assert.deepEqual(results[0]!.content, [{ type: "text", text: "order shipped" }]);
    assert.equal(events.at(-1)?.stop_reason?.type, "end_turn");
  });

  it("while a tool call waits, must follow the tool result in the same request", async () => {
    bodies.length = 0;
    const session = await client.beta.sessions.create({ agent: agentId, environment_id: envId });
    const stream = await client.beta.sessions.events.stream(session.id);
    callToolNext = true;
    await client.beta.sessions.events.send(session.id, { events: [{ type: "user.message", content: [{ type: "text", text: "Look it up" }] }] });
    const paused = await readUntil(stream as never, (e) => idle(e) && e.stop_reason?.type === "requires_action");
    assert.equal(bodies.length, 1, "synchronous mode waits for the client");
    const toolUse = paused.find((e) => e.type === "agent.custom_tool_use")!;
    assert.ok(toolUse, `${JSON.stringify(paused.map((e) => e.type))} tools: ${JSON.stringify(bodies.at(-1)?.tools?.map((t) => t.name))}`);

    const alone = await refusal(client.beta.sessions.events.send(session.id, { events: [{ type: "system.message", content: [{ type: "text", text: "late" }] }] } as never));
    assert.equal(alone.status, 400);
    assert.match(alone.message, /after the tool result or confirmation in the same request/);
    const withMessage = await refusal(client.beta.sessions.events.send(session.id, {
      events: [{ type: "system.message", content: [{ type: "text", text: "late" }] }, { type: "user.message", content: [{ type: "text", text: "hi" }] }],
    } as never));
    assert.match(withMessage.message, /after the tool result or confirmation/);

    const sentBefore = bodies.length;
    await client.beta.sessions.events.send(session.id, {
      events: [
        { type: "user.custom_tool_result", custom_tool_use_id: toolUse.id!, content: [{ type: "text", text: "42" }] },
        { type: "system.message", content: [{ type: "text", text: "The answer is final." }] },
      ],
    } as never);
    await idleAfter(session.id, sentBefore);
    const resumed = bodies.at(-1)!;
    assert.ok(JSON.stringify(resumed.messages).includes("42"));
    const systemTurns = resumed.messages.filter((m) => m.role === "system").map((m) => flat(textOf(m.content)));
    assert.ok(systemTurns.some((t) => t.endsWith("The answer is final.")), JSON.stringify(resumed.messages));
    assert.ok(!flat(textOf(resumed.system)).includes("The answer is final."));
  });

  it("is not accepted in initial_events, and no session is made", async () => {
    const before = (await client.beta.sessions.list()).data.length;
    const r = await refusal(client.beta.sessions.create({
      agent: agentId,
      environment_id: envId,
      initial_events: [
        { type: "system.message", content: [{ type: "text", text: "x" }] },
        { type: "user.message", content: [{ type: "text", text: "hi" }] },
      ],
    } as never));
    assert.equal(r.status, 400);
    assert.match(r.message, /^initial_events\.0: 'system\.message' events are not accepted in initial_events/);
    const interrupt = await refusal(client.beta.sessions.create({ agent: agentId, environment_id: envId, initial_events: [{ type: "user.interrupt" }] } as never));
    assert.match(interrupt.message, /'user\.interrupt' events are not accepted/);
    assert.equal((await client.beta.sessions.list()).data.length, before);
  });

  it("an import keeps a session's system messages, in order, and refuses more than camelRun keeps", () => {
    const events = [
      { id: "sevt_a1", type: "user.message", processed_at: "2026-11-01T00:00:00Z", content: [{ type: "text", text: "hi" }] },
      { id: "sevt_a2", type: "system.message", processed_at: "2026-11-01T00:00:01Z", content: [{ type: "text", text: "one" }, { type: "text", text: "two" }] },
      { id: "bad id!", type: "system.message", processed_at: "2026-11-01T00:00:02Z", content: [{ type: "text", text: "three" }] },
    ];
    assert.deepEqual(importedSystemMessages(events), [
      { id: "sevt_a2", processed_at: "2026-11-01T00:00:01Z", content: [{ type: "text", text: "one" }, { type: "text", text: "two" }] },
      { id: "sevt_y1", processed_at: "2026-11-01T00:00:02Z", content: [{ type: "text", text: "three" }] },
    ]);
    assert.throws(() => importedSystemMessages([{ type: "system.message", content: [{ type: "text", text: "a".repeat(100_001) }] }]), /at most 100000 characters/);
  });
});
