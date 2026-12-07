/**
 * The Managed Agents facade's hot paths (session create, event send, stream open) read what they need in one TenantDO
 * call and keep no cache: these tests pin that every change takes effect on the next request, that authorization
 * still runs on every path with the same errors, and that the spare agent object behind fast session creation is
 * invisible.
 */
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type IncomingMessage, type Server } from "node:http";
import { createServer as createNetServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import Anthropic from "@anthropic-ai/sdk";
import { unstable_startWorker } from "wrangler";
import { CamelRun } from "../sdk/src/index.ts";

const ADMIN_SECRET = "test-admin-secret-anthropic-latency";
const VAULT_SECRET = "test-vault-secret-32-bytes-minimum!!";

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

type StreamEvent = { type: string; id?: string; stop_reason?: { type: string; event_ids?: string[] }; [k: string]: unknown };

async function readUntilIdle(
  stream: AsyncIterable<StreamEvent> & { controller: AbortController },
  done: (ev: StreamEvent) => boolean = () => true,
  timeoutMs = 20_000,
): Promise<StreamEvent[]> {
  const events: StreamEvent[] = [];
  const timer = setTimeout(() => stream.controller.abort(), timeoutMs);
  try {
    for await (const ev of stream) {
      events.push(ev);
      if (ev.type === "session.status_idle" && done(ev)) break;
    }
  } finally {
    clearTimeout(timer);
  }
  const last = events.at(-1);
  assert.ok(last?.type === "session.status_idle" && done(last), `stream ended without the expected idle: ${JSON.stringify(events.map((e) => e.type))}`);
  return events;
}

/**
 * Stream equals history: the persisted events a stream sent (previews and pings aside) are, in the same order and with
 * the same ids and types, a contiguous run of the event list; with `whole`, the whole list.
 */
function assertStreamIsHistory(streamed: StreamEvent[], listed: StreamEvent[], whole = false): void {
  const key = (e: StreamEvent) => `${e.type} ${String(e.id)}`;
  const sent = streamed.filter((e) => e.type !== "event_start" && e.type !== "event_delta" && e.type !== "ping").map(key);
  const all = listed.map(key);
  if (whole) return assert.deepEqual(sent, all, "the stream sent exactly the event list");
  const at = all.indexOf(sent[0]!);
  assert.ok(at >= 0, `the list has the stream's first event ${sent[0]}`);
  assert.deepEqual(all.slice(at, at + sent.length), sent, "the stream is a contiguous run of the event list, in its order");
}

describe("Managed Agents facade hot paths: one TenantDO call, no stale reads", () => {
  let tempDir: string;
  let worker: Awaited<ReturnType<typeof unstable_startWorker>>;
  let workerUrl: string;
  let fakeAnthropic: Server;
  let fakeAnthropicUrl: string;
  const messagesCalls: Array<{ apiKey: string | undefined }> = [];
  let tenantKey: string;
  let client: Anthropic;

  const raw = (key: string | null, method: string, path: string, body?: unknown) =>
    fetch(`${workerUrl}/anthropic${path}`, {
      method,
      headers: { ...(key ? { "x-api-key": key } : {}), ...(body !== undefined ? { "content-type": "application/json" } : {}) },
      ...(body !== undefined ? { body: typeof body === "string" ? body : JSON.stringify(body) } : {}),
    });
  const v2 = async (key: string, method: string, path: string, body?: unknown) => {
    const res = await fetch(`${workerUrl}${path}`, {
      method,
      headers: { authorization: `Bearer ${key}`, ...(body !== undefined ? { "content-type": "application/json" } : {}) },
      ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
    });
    const text = await res.text();
    assert.ok(res.ok, `${method} ${path} → ${res.status} ${text}`);
    return text ? JSON.parse(text) : null;
  };
  const mintKey = async (scopes: string[]) =>
    (await v2(tenantKey, "POST", "/v2/tokens", { name: scopes.join("+"), scopes })) as { id: string; token: string };
  const message = (text: string) => ({ events: [{ type: "user.message", content: [{ type: "text", text }] }] });

  before(async () => {
    fakeAnthropic = createServer((req: IncomingMessage, res) => {
      const chunks: Buffer[] = [];
      req.on("data", (c) => chunks.push(c as Buffer));
      req.on("end", () => {
        messagesCalls.push({ apiKey: req.headers["x-api-key"] as string | undefined });
        const ev = (name: string, data: unknown) => `event: ${name}\ndata: ${JSON.stringify(data)}\n\n`;
        res.writeHead(200, { "content-type": "text/event-stream" });
        res.end(
          ev("message_start", { type: "message_start", message: { id: "msg_1", type: "message", role: "assistant", content: [], model: "claude-haiku-5-5", stop_reason: null, usage: { input_tokens: 5, output_tokens: 0 } } }) +
            ev("content_block_start", { type: "content_block_start", index: 0, content_block: { type: "text", text: "" } }) +
            ev("content_block_delta", { type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "from the tenant key" } }) +
            ev("content_block_stop", { type: "content_block_stop", index: 0 }) +
            ev("message_delta", { type: "message_delta", delta: { stop_reason: "end_turn" }, usage: { output_tokens: 4 } }) +
            ev("message_stop", { type: "message_stop" }),
        );
      });
    });
    await new Promise<void>((resolve) => fakeAnthropic.listen(0, "127.0.0.1", resolve));
    fakeAnthropicUrl = `http://127.0.0.1:${(fakeAnthropic.address() as { port: number }).port}`;

    tempDir = mkdtempSync(join(tmpdir(), "camelrun-anthropic-latency-"));
    const configPath = join(tempDir, "wrangler.json");
    writeFileSync(
      configPath,
      JSON.stringify({
        name: "camelrun-anthropic-latency-test",
        main: fileURLToPath(new URL("./fixtures/worker-with-codemode.ts", import.meta.url)),
        compatibility_date: "2026-11-05",
        compatibility_flags: ["nodejs_compat", "enhanced_error_serialization"],
        vars: { DURABLE_TASK_ENGINE: "cloudflare_workflows", ADMIN_SECRET, VAULT_SECRET, CAMELFS_URL: "http://127.0.0.1:9", DEFAULT_MODEL: "mock/default" },
        durable_objects: {
          bindings: [
            { name: "TENANT_DO", class_name: "TenantDO" },
            { name: "AGENT_DO", class_name: "AgentDO" },
            { name: "VOICE_CALL_DO", class_name: "VoiceCallDO" },
            { name: "CODEMODE_SANDBOX", class_name: "CodemodeSandbox" },
          ],
        },
        workflows: [{ name: "cma-latency-agent-deletion", binding: "AGENT_DELETION_WORKFLOW", class_name: "AgentDeletionWorkflow" }],
        migrations: [
          { tag: "v1", new_sqlite_classes: ["TenantDO", "AgentDO"] },
          { tag: "v2", new_sqlite_classes: ["VoiceCallDO"] },
          { tag: "codemode-sandbox-v1", new_classes: ["CodemodeSandbox"] },
        ],
      }),
    );
    const workerPort = await getFreePort();
    worker = await unstable_startWorker({
      config: configPath,
      dev: { persist: false, server: { hostname: "127.0.0.1", port: workerPort }, logLevel: "none" },
    });
    workerUrl = `http://127.0.0.1:${workerPort}`;
    const deadline = Date.now() + 15_000;
    while (Date.now() < deadline) {
      try {
        if ((await fetch(`${workerUrl}/healthz`)).ok) break;
      } catch {}
      await new Promise((r) => setTimeout(r, 50));
    }
    const tenant = await CamelRun.createTenant({ baseUrl: workerUrl, adminKey: ADMIN_SECRET, name: "anthropic-latency", initialCreditsUsd: 5 });
    tenantKey = tenant.apiKey;
    client = new Anthropic({ baseURL: `${workerUrl}/anthropic`, apiKey: tenantKey, maxRetries: 0 });
  });

  after(async () => {
    await worker?.dispose();
    await new Promise<void>((resolve) => fakeAnthropic?.close(() => resolve()));
    if (tempDir) rmSync(tempDir, { recursive: true, force: true });
  });

  it("reports each Durable Object step in Server-Timing, and spare agent objects stay invisible", async () => {
    const env = await client.beta.environments.create({ name: "timing", config: { type: "cloud" } });
    const agent = await client.beta.agents.create({ name: "echo", model: "mock/echo" });
    const ids: string[] = [];
    for (let i = 0; i < 3; i++) {
      const res = await raw(tenantKey, "POST", "/v1/sessions", { agent: agent.id, environment_id: env.id });
      assert.equal(res.status, 200, await res.clone().text());
      assert.match(res.headers.get("server-timing") ?? "", /^authorize;dur=\d+, prepare;dur=\d+, init;dur=\d+$/);
      ids.push(((await res.json()) as { id: string }).id);
    }
    // Three sessions, three keyed agents with their own objects (the first a fresh id, the later ones spares);
    // the spare left for the next session is not an agent.
    const agents = ((await v2(tenantKey, "GET", "/v2/agents")) as { agents: Array<{ id: string; key: string }> }).agents;
    const mine = agents.filter((a) => ids.some((id) => a.key === `cma_${id}`));
    assert.equal(mine.length, 3);
    assert.equal(new Set(mine.map((a) => a.id)).size, 3);
    assert.equal(agents.filter((a) => a.key.startsWith("cma_")).length, 3, JSON.stringify(agents));
    for (const id of ids) {
      const stream = await client.beta.sessions.events.stream(id);
      const send = await raw(tenantKey, "POST", `/v1/sessions/${id}/events`, message(`hello ${id}`));
      assert.equal(send.status, 200, await send.clone().text());
      assert.match(send.headers.get("server-timing") ?? "", /^authorize;dur=\d+, run;dur=\d+$/);
      const turn = await readUntilIdle(stream as never);
      const reply = turn.find((e) => e.type === "agent.message") as { content: Array<{ text: string }> } | undefined;
      assert.match(reply?.content[0]?.text ?? "", new RegExp(`hello ${id}`), JSON.stringify(turn));
    }
    const opened = await raw(tenantKey, "GET", `/v1/sessions/${ids[0]}/events/stream?event_deltas[]=agent.message`);
    assert.match(opened.headers.get("server-timing") ?? "", /^authorize;dur=\d+, open;dur=\d+$/);
    await opened.body?.cancel();
    const got = await raw(tenantKey, "GET", `/v1/sessions/${ids[0]}`);
    assert.match(got.headers.get("server-timing") ?? "", /^authorize;dur=\d+, state;dur=\d+$/);
  });

  it("checks the key and scopes on every hot path, before the body, with the same errors", async () => {
    const env = await client.beta.environments.create({ name: "auth", config: { type: "cloud" } });
    const agent = await client.beta.agents.create({ name: "echo", model: "mock/echo" });
    const session = await client.beta.sessions.create({ agent: agent.id, environment_id: env.id });
    const paths: Array<[string, string, unknown?]> = [
      ["POST", "/v1/sessions", { agent: agent.id, environment_id: env.id }],
      ["GET", `/v1/sessions/${session.id}`],
      ["POST", `/v1/sessions/${session.id}/events`, message("hi")],
      ["GET", `/v1/sessions/${session.id}/events/stream`],
    ];
    for (const [method, path, body] of paths) {
      assert.equal((await raw(null, method, path, body)).status, 401, `${method} ${path} without a key`);
      const bad = await raw("cr_live_not-a-real-key", method, path, body);
      assert.equal(bad.status, 401, `${method} ${path} with a bad key`);
      assert.equal((await raw("agt_tok_whatever", method, path, body)).status, 403);
    }
    // An invalid key is refused before an invalid body is looked at.
    const badBoth = await raw("cr_live_not-a-real-key", "POST", "/v1/sessions", "{not json");
    assert.equal(badBoth.status, 401);
    const badPath = await raw("cr_live_not-a-real-key", "POST", "/v1/sessions/%20bad/events", message("hi"));
    assert.equal(badPath.status, 401);

    const readOnly = await mintKey(["agent:read"]);
    const create = await raw(readOnly.token, "POST", "/v1/sessions", { agent: agent.id, environment_id: env.id });
    assert.equal(create.status, 403);
    assert.equal(((await create.json()) as { error: { message: string } }).error.message, "This API key lacks the agent:admin scope");
    const send = await raw(readOnly.token, "POST", `/v1/sessions/${session.id}/events`, message("hi"));
    assert.equal(send.status, 403);
    assert.equal(((await send.json()) as { error: { message: string } }).error.message, "This API key lacks the agent:run scope");
    assert.equal((await raw(readOnly.token, "GET", `/v1/sessions/${session.id}`)).status, 200);

    // A run-only key: sends a message (agent:run), but a tool result also needs agent:read and agent:input, as the
    // internal GET inputs and POST inputs/:id it replaces required.
    const runOnly = await mintKey(["agent:run"]);
    assert.equal((await raw(runOnly.token, "POST", `/v1/sessions/${session.id}/events`, message("hi"))).status, 200);
    const result = await raw(runOnly.token, "POST", `/v1/sessions/${session.id}/events`, {
      events: [{ type: "user.custom_tool_result", custom_tool_use_id: "sevt_tcall_1", content: [] }],
    });
    assert.equal(result.status, 403);
    assert.match(((await result.json()) as { error: { message: string } }).error.message, /agent:read/);

    // Another tenant's key sees nothing of this session.
    const other = await CamelRun.createTenant({ baseUrl: workerUrl, adminKey: ADMIN_SECRET, name: "anthropic-latency-other", initialCreditsUsd: 5 });
    assert.equal((await raw(other.apiKey, "GET", `/v1/sessions/${session.id}`)).status, 404);
    assert.equal((await raw(other.apiKey, "POST", `/v1/sessions/${session.id}/events`, message("hi"))).status, 404);
    assert.equal((await raw(other.apiKey, "GET", `/v1/sessions/${session.id}/events/stream`)).status, 404);
    assert.equal((await raw(other.apiKey, "POST", "/v1/sessions", { agent: agent.id, environment_id: env.id })).status, 404);
  });

  it("a revoked key, an archived or deleted session, and a changed agent or environment take effect on the next request", async () => {
    const env = await client.beta.environments.create({ name: "fresh", config: { type: "cloud" } });
    const agent = await client.beta.agents.create({ name: "echo", model: "mock/echo", system: "first" });
    const key = await mintKey(["*"]);
    const session = await client.beta.sessions.create({ agent: agent.id, environment_id: env.id });
    assert.equal((await raw(key.token, "POST", `/v1/sessions/${session.id}/events`, message("one"))).status, 200);
    await v2(tenantKey, "DELETE", `/v2/tokens/${key.id}`);
    for (const [method, path, body] of [
      ["POST", `/v1/sessions/${session.id}/events`, message("two")],
      ["GET", `/v1/sessions/${session.id}/events/stream`, undefined],
      ["POST", "/v1/sessions", { agent: agent.id, environment_id: env.id }],
    ] as Array<[string, string, unknown]>) {
      assert.equal((await raw(key.token, method, path, body)).status, 401, `${method} ${path} after revocation`);
    }

    // An agent update: a new session runs the new version; the existing one keeps the version it was made with, as
    // in Managed Agents.
    await client.beta.agents.update(agent.id, { version: agent.version, system: "second" });
    const next = await client.beta.sessions.create({ agent: agent.id, environment_id: env.id });
    const instructionsOf = async (id: string) => ((await v2(tenantKey, "GET", `/v2/agents/cma_${id}`)) as { instructions: string }).instructions;
    assert.equal(await instructionsOf(next.id), "second");
    assert.equal(await instructionsOf(session.id), "first");
    const pinned = await client.beta.sessions.create({ agent: { type: "agent", id: agent.id, version: 1 }, environment_id: env.id });
    assert.equal(await instructionsOf(pinned.id), "first");
    const missing = await raw(tenantKey, "POST", "/v1/sessions", { agent: { type: "agent", id: agent.id, version: 9 }, environment_id: env.id });
    assert.equal(missing.status, 404);

    // An environment update: archived, it takes no new sessions.
    await client.beta.environments.archive(env.id);
    const refused = await raw(tenantKey, "POST", "/v1/sessions", { agent: agent.id, environment_id: env.id });
    assert.equal(refused.status, 400);
    assert.match(await refused.text(), /is archived/);

    // An archived session takes no events; a deleted one is gone, and its run never took a slot.
    await client.beta.sessions.archive(next.id);
    const archived = await raw(tenantKey, "POST", `/v1/sessions/${next.id}/events`, message("x"));
    assert.equal(archived.status, 400);
    await client.beta.sessions.delete(session.id);
    const gone = await raw(tenantKey, "POST", `/v1/sessions/${session.id}/events`, message("x"));
    assert.equal(gone.status, 404);
    assert.equal(((await gone.json()) as { error: { type: string } }).error.type, "not_found_error");
    // Refused sends (an archived session, a bad prompt: refused after their run was prepared) leave the session usable.
    for (let i = 0; i < 3; i++) assert.equal((await raw(tenantKey, "POST", `/v1/sessions/${next.id}/events`, message("x"))).status, 400);
    for (let i = 0; i < 3; i++) {
      const bad = await raw(tenantKey, "POST", `/v1/sessions/${pinned.id}/events`, { events: [{ type: "user.message", content: "not blocks" }] });
      assert.equal(bad.status, 400);
    }
    const stream = await client.beta.sessions.events.stream(pinned.id);
    assert.equal((await raw(tenantKey, "POST", `/v1/sessions/${pinned.id}/events`, message("still runs"))).status, 200);
    await readUntilIdle(stream as never);
  });

  it("a changed provider key is used by the next send, and a session budget still limits each run", async () => {
    const own = await CamelRun.createTenant({ baseUrl: workerUrl, adminKey: ADMIN_SECRET, name: "anthropic-latency-byok", initialCreditsUsd: 5 });
    const putKey = (apiKey: string) => v2(own.apiKey, "PUT", "/v2/providers/anthropic", { apiKey, baseUrl: `${fakeAnthropicUrl}/byok` });
    await putKey("sk-ant-first-key");
    const ownClient = new Anthropic({ baseURL: `${workerUrl}/anthropic`, apiKey: own.apiKey, maxRetries: 0 });
    const env = await ownClient.beta.environments.create({ name: "byok", config: { type: "cloud" } });
    const agent = await ownClient.beta.agents.create({ name: "direct", model: "claude-haiku-5-5" });
    const session = await ownClient.beta.sessions.create({
      agent: agent.id,
      environment_id: env.id,
      budget: { type: "limit", max_list_cost: { amount: "25", currency: "USD" } } as never,
    } as never);
    for (const expected of ["sk-ant-first-key", "sk-ant-second-key"]) {
      if (expected === "sk-ant-second-key") await putKey(expected);
      const stream = await ownClient.beta.sessions.events.stream(session.id);
      const send = await raw(own.apiKey, "POST", `/v1/sessions/${session.id}/events`, message("hi"));
      assert.equal(send.status, 200, await send.clone().text());
      const turn = await readUntilIdle(stream as never);
      assert.ok(turn.some((e) => e.type === "agent.message"), JSON.stringify(turn.map((e) => e.type)));
      assert.equal(messagesCalls.at(-1)?.apiKey, expected);
    }
    // The budget is applied by the agent in the call that starts the run: a spent budget fails the run.
    const broke = await ownClient.beta.sessions.create({
      agent: agent.id,
      environment_id: env.id,
      budget: { type: "limit", max_list_cost: { amount: "0", currency: "USD" } } as never,
    } as never);
    const calls = messagesCalls.length;
    const stream = await ownClient.beta.sessions.events.stream(broke.id);
    assert.equal((await raw(own.apiKey, "POST", `/v1/sessions/${broke.id}/events`, message("hi"))).status, 200);
    const turn = await readUntilIdle(stream as never);
    const error = turn.find((e) => e.type === "session.error");
    assert.match(JSON.stringify(error), /spend limit/i, JSON.stringify(turn));
    assert.equal(messagesCalls.length, calls, "no model call on a spent budget");
  });

  it("answers a custom tool result in one agent call, with the old checks and messages", async () => {
    const env = await client.beta.environments.create({ name: "tools", config: { type: "cloud" } });
    const agent = await client.beta.agents.create({
      name: "tooling",
      model: "mock/echo",
      tools: [{ type: "custom", name: "lookup_order", description: "Look up", input_schema: { type: "object", properties: {} } }],
    });
    const session = await client.beta.sessions.create({ agent: agent.id, environment_id: env.id });
    const unknown = await raw(tenantKey, "POST", `/v1/sessions/${session.id}/events`, {
      events: [{ type: "user.custom_tool_result", custom_tool_use_id: "sevt_tY2FsbF9ub25l", content: [] }],
    });
    assert.equal(unknown.status, 400);
    assert.match(await unknown.text(), /is not waiting for a result/);
    const stream = await client.beta.sessions.events.stream(session.id);
    await raw(tenantKey, "POST", `/v1/sessions/${session.id}/events`, message('check [CALL:lookup_order {"id":"42"}]'));
    const turn = await readUntilIdle(stream as never, (e) => e.stop_reason?.type === "requires_action");
    const use = turn.find((e) => e.type === "agent.custom_tool_use");
    assert.ok(use?.id, JSON.stringify(turn.map((e) => e.type)));
    // A confirmation for a custom tool use is refused after the lookup, with the old message.
    const confirm = await raw(tenantKey, "POST", `/v1/sessions/${session.id}/events`, {
      events: [{ type: "user.tool_confirmation", tool_use_id: use.id, result: "allow" }],
    });
    assert.equal(confirm.status, 400);
    assert.match(await confirm.text(), /does not need confirmation/);
    const tooBig = await raw(tenantKey, "POST", `/v1/sessions/${session.id}/events`, {
      events: [{ type: "user.custom_tool_result", custom_tool_use_id: use.id, content: [{ type: "text", text: "x".repeat(1_100_000) }] }],
    });
    assert.equal(tooBig.status, 413);
    const stream2 = await client.beta.sessions.events.stream(session.id);
    const res = await raw(tenantKey, "POST", `/v1/sessions/${session.id}/events`, {
      events: [{ type: "user.custom_tool_result", custom_tool_use_id: use.id, content: [{ type: "text", text: "shipped" }] }],
    });
    assert.equal(res.status, 200, await res.clone().text());
    assert.match(res.headers.get("server-timing") ?? "", /^authorize;dur=\d+, input;dur=\d+$/);
    const end = await readUntilIdle(stream2 as never, (e) => e.stop_reason?.type === "end_turn");
    assert.ok(end.some((e) => e.type === "agent.message"));
    const listed: StreamEvent[] = [];
    for await (const e of client.beta.sessions.events.list(session.id)) listed.push(e as StreamEvent);
    assertStreamIsHistory([...turn, ...end], listed, true);
  });
});
