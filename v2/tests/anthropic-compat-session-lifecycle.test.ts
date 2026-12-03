/**
 * Claude Managed Agents session archive and delete with the official SDK, as Managed Agents documents them: a running
 * session cannot be archived or deleted (interrupt it first), and archiving ends the session: its status is
 * `terminated`, and `session.status_terminated` is in its events and on an open stream.
 */
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { createServer as createNetServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import Anthropic from "@anthropic-ai/sdk";
import { unstable_startWorker } from "wrangler";
import { CamelRun } from "../sdk/src/index.ts";

const ADMIN_SECRET = "test-admin-secret-anthropic-session-lifecycle";
const VAULT_SECRET = "test-vault-secret-32-bytes-minimum!!";
const MODEL = "claude-haiku-5-5";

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

type StreamEvent = { type: string; id?: string; [k: string]: unknown };

async function readUntil(stream: AsyncIterable<StreamEvent> & { controller: AbortController }, done: (ev: StreamEvent) => boolean, timeoutMs = 30_000): Promise<StreamEvent[]> {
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

describe("Managed Agents session archive and delete", () => {
  let tempDir: string;
  let worker: Awaited<ReturnType<typeof unstable_startWorker>>;
  let workerUrl: string;
  let fakeAnthropic: Server;
  let client: Anthropic;
  let tenantKey: string;
  let agentId: string;
  let envId: string;
  /** Model requests held until the test lets them answer. */
  const held: ServerResponse[] = [];
  let hold = false;

  const ev = (name: string, data: unknown) => `event: ${name}\ndata: ${JSON.stringify(data)}\n\n`;
  const reply =
    ev("message_start", { type: "message_start", message: { id: "msg_1", type: "message", role: "assistant", content: [], model: MODEL, stop_reason: null, usage: { input_tokens: 11, output_tokens: 0 } } }) +
    ev("content_block_start", { type: "content_block_start", index: 0, content_block: { type: "text", text: "" } }) +
    ev("content_block_delta", { type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "done" } }) +
    ev("content_block_stop", { type: "content_block_stop", index: 0 }) +
    ev("message_delta", { type: "message_delta", delta: { stop_reason: "end_turn" }, usage: { output_tokens: 3 } }) +
    ev("message_stop", { type: "message_stop" });
  const releaseAll = () => {
    for (const res of held.splice(0)) res.end(reply);
  };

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
      req.resume();
      req.on("end", () => {
        res.writeHead(200, { "content-type": "text/event-stream" });
        if (hold) held.push(res);
        else res.end(reply);
      });
    });
    await new Promise<void>((resolve) => fakeAnthropic.listen(0, "127.0.0.1", resolve));
    const fakeAnthropicUrl = `http://127.0.0.1:${(fakeAnthropic.address() as { port: number }).port}`;

    tempDir = mkdtempSync(join(tmpdir(), "camelrun-anthropic-session-lifecycle-"));
    const configPath = join(tempDir, "wrangler.json");
    writeFileSync(
      configPath,
      JSON.stringify({
        name: "camelrun-anthropic-session-lifecycle-test",
        main: fileURLToPath(new URL("../worker/src/index.ts", import.meta.url)),
        compatibility_date: "2026-11-05",
        compatibility_flags: ["nodejs_compat", "enhanced_error_serialization"],
        vars: { DURABLE_TASK_ENGINE: "cloudflare_workflows", ADMIN_SECRET, VAULT_SECRET, CAMELFS_URL: "http://127.0.0.1:9", DEFAULT_MODEL: "mock/default" },
        r2_buckets: [{ binding: "MEDIA_BUCKET", bucket_name: "camelrun-media-v2" }],
        workflows: [{ name: "cma-lifecycle-agent-deletion", binding: "AGENT_DELETION_WORKFLOW", class_name: "AgentDeletionWorkflow" }],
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
    const workerPort = await getFreePort();
    worker = await unstable_startWorker({ config: configPath, dev: { persist: false, server: { hostname: "127.0.0.1", port: workerPort }, logLevel: "none" } });
    workerUrl = `http://127.0.0.1:${workerPort}`;
    const deadline = Date.now() + 15_000;
    while (Date.now() < deadline) {
      try {
        if ((await fetch(`${workerUrl}/healthz`)).ok) break;
      } catch {}
      await new Promise((r) => setTimeout(r, 50));
    }
    const tenant = await CamelRun.createTenant({ baseUrl: workerUrl, adminKey: ADMIN_SECRET, name: "anthropic-session-lifecycle", initialCreditsUsd: 5 });
    tenantKey = tenant.apiKey;
    await v2("PUT", "/v2/providers/anthropic", { apiKey: "sk-ant-lifecycle-test", baseUrl: fakeAnthropicUrl });
    client = new Anthropic({ baseURL: `${workerUrl}/anthropic`, apiKey: tenantKey, maxRetries: 0 });
    envId = (await client.beta.environments.create({ name: "lifecycle", config: { type: "cloud" } })).id;
    agentId = (await client.beta.agents.create({ name: "worker", model: MODEL, system: "Work." })).id;
  });

  after(async () => {
    releaseAll();
    await worker?.dispose();
    fakeAnthropic?.closeAllConnections();
    await new Promise<void>((resolve) => fakeAnthropic?.close(() => resolve()));
    if (tempDir) rmSync(tempDir, { recursive: true, force: true });
  });

  const refusal = async (p: Promise<unknown>): Promise<{ status: number; type: string; message: string }> => {
    try {
      await p;
    } catch (err) {
      const e = err as { status: number; error: { error: { type: string; message: string } } };
      return { status: e.status, type: e.error.error.type, message: e.error.error.message };
    }
    assert.fail("expected the request to be refused");
  };
  const waitForHeld = async () => {
    const deadline = Date.now() + 20_000;
    while (held.length === 0 && Date.now() < deadline) await new Promise((r) => setTimeout(r, 25));
    assert.ok(held.length > 0, "the model request never came");
  };

  it("a running session cannot be archived or deleted; once idle, archiving terminates it", async () => {
    const session = await client.beta.sessions.create({ agent: agentId, environment_id: envId });
    const stream = await client.beta.sessions.events.stream(session.id);
    hold = true;
    await client.beta.sessions.events.send(session.id, { events: [{ type: "user.message", content: [{ type: "text", text: "go" }] }] });
    await waitForHeld();
    assert.equal((await client.beta.sessions.retrieve(session.id)).status, "running");

    for (const [what, call] of [["archived", () => client.beta.sessions.archive(session.id)], ["deleted", () => client.beta.sessions.delete(session.id)]] as const) {
      const r = await refusal(call());
      assert.equal(r.status, 400);
      assert.equal(r.type, "invalid_request_error");
      assert.equal(r.message, `A running session cannot be ${what}: send a user.interrupt event by itself and wait for the session to become idle`);
    }
    const still = await client.beta.sessions.retrieve(session.id);
    assert.equal(still.archived_at, null);
    assert.equal(still.status, "running");

    hold = false;
    releaseAll();
    await readUntil(stream as never, (e) => e.type === "session.status_idle");

    // A stream open on the idle session gets the end at once.
    const stream2 = await client.beta.sessions.events.stream(session.id);
    const t0 = Date.now();
    const archived = await client.beta.sessions.archive(session.id);
    assert.equal(archived.status, "terminated");
    assert.ok(archived.archived_at);
    const ended = await readUntil(stream2 as never, (e) => e.type === "session.status_terminated", 15_000);
    assert.ok(Date.now() - t0 < 10_000, "the stream waited for its idle poll");
    const terminated = ended.at(-1)!;
    assert.deepEqual(terminated, { id: terminated.id, processed_at: archived.archived_at, type: "session.status_terminated" });
    assert.match(String(terminated.id), /^sevt_x/);

    // Archiving again changes nothing and logs nothing.
    const again = await client.beta.sessions.archive(session.id);
    assert.equal(again.archived_at, archived.archived_at);
    const events: StreamEvent[] = [];
    for await (const e of client.beta.sessions.events.list(session.id)) events.push(e as StreamEvent);
    assert.deepEqual(events.filter((e) => e.type === "session.status_terminated"), [terminated]);
    assert.equal(events.at(-1)!.type, "session.status_terminated");

    assert.equal((await client.beta.sessions.retrieve(session.id)).status, "terminated");
    const thread = (await client.beta.sessions.threads.list(session.id)).data[0]!;
    assert.equal(thread.status, "terminated");
    const listed = await client.beta.sessions.list({ include_archived: true, statuses: ["terminated"] } as never);
    assert.ok(listed.data.some((s) => s.id === session.id));

    // An idle (archived) session can be deleted.
    assert.deepEqual(await client.beta.sessions.delete(session.id), { id: session.id, type: "session_deleted" });
  });
});
