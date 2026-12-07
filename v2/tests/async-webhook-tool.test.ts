import assert from "node:assert/strict";
import { generateKeyPairSync } from "node:crypto";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type ServerResponse } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { describe, it, type TestContext } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { unstable_startWorker } from "wrangler";
import { CamelRun } from "../sdk/src/index.ts";
import {
  asyncWebhookTimeoutMs,
  CALLBACK_TOKEN_GRACE_MS,
  executeAsyncWebhookTool,
  ASYNC_WEBHOOK_TOOL_TIMEOUT_MS,
} from "../worker/src/pi/custom-tool-parks.ts";
import { WebhookToolCallback } from "../worker/src/pi/park-signals.ts";
import { signToolCallbackToken, toolCallbackUrl, verifyToolCallbackToken } from "../worker/src/tool-identity.ts";
import type { Env } from "../worker/src/types.ts";
import { FakeToolRuntime } from "./helpers/fake-tool-api.ts";

const ADMIN_SECRET = "test-admin-secret-async-webhook";
const toolKey = generateKeyPairSync("ed25519").privateKey.export({ format: "jwk" });
const otherKey = generateKeyPairSync("ed25519").privateKey.export({ format: "jwk" });
const ISSUER = "http://127.0.0.1:9/v2";
const env = (key = toolKey, kid = "k1") =>
  ({ TOOL_IDENTITY_ISSUER: ISSUER, TOOL_IDENTITY_PRIVATE_JWK: JSON.stringify({ ...key, kid }) }) as unknown as Env;
const agent = { id: "agt_1", tenantId: "tnt_1" };

describe("callback tokens", () => {
  it("are signed with the tool identity key and name the call", async () => {
    const token = await signToolCallbackToken(env(), agent, { runId: "run_1", callId: "call_1" }, Date.now() + 60_000);
    assert.deepEqual(await verifyToolCallbackToken(env(), token), { tenant: "tnt_1", agent: "agt_1", runId: "run_1", callId: "call_1" });
    assert.equal(toolCallbackUrl(env(), "call 1"), `${ISSUER}/tool-callbacks/call%201`);
  });

  it("reject a bad signature, a tampered payload, a foreign key, another audience and an expired token", async () => {
    const good = await signToolCallbackToken(env(), agent, { runId: "run_1", callId: "call_1" }, Date.now() + 60_000);
    const [h, p, s] = good.split(".");
    const forgedPayload = Buffer.from(JSON.stringify({ ...JSON.parse(Buffer.from(p!, "base64url").toString()), tcid: "call_2" })).toString("base64url");
    for (const bad of [`${h}.${p}.${s!.slice(0, -4)}AAAA`, `${h}.${forgedPayload}.${s}`, "not-a-token", ""]) {
      await assert.rejects(verifyToolCallbackToken(env(), bad), (e: { status?: number; code?: string }) => e.status === 401 && e.code === "invalid_callback_token");
    }
    const foreign = await signToolCallbackToken(env(otherKey), agent, { runId: "run_1", callId: "call_1" }, Date.now() + 60_000);
    await assert.rejects(verifyToolCallbackToken(env(), foreign), /invalid or has expired/);
    const expired = await signToolCallbackToken(env(), agent, { runId: "run_1", callId: "call_1" }, Date.now() - 5_000);
    await assert.rejects(verifyToolCallbackToken(env(), expired), /invalid or has expired/);
    // A tool identity token (another audience) is not a callback token.
    const { signToolIdentity } = await import("../worker/src/tool-identity.ts");
    const identity = await signToolIdentity(env(), { ...agent, key: "k" } as never, "urn:other");
    await assert.rejects(verifyToolCallbackToken(env(), identity), /invalid or has expired/);
  });
});

describe("executeAsyncWebhookTool", () => {
  function setup(response: { status: number; ok: boolean; text: string } | Error) {
    const events: string[] = [];
    const rt = new FakeToolRuntime(4);
    let posted: { url: string; token: string; expiresAt: number } | undefined;
    const run = () =>
      executeAsyncWebhookTool({
        name: "ci",
        api: rt.api(),
        context: BACKGROUND_CONTEXT,
        spec: {},
        marker: { mark: (i) => events.push(`mark:${i.kind}:${i.callId}`), clear: (id, answered) => events.push(`clear:${id}:${Boolean(answered)}`) },
        mintCallback: async (exp) => {
          events.push(`mint:${exp - rt.clock}`);
          return { url: "http://cb/x", token: "tok" };
        },
        post: async (cb) => {
          posted = cb;
          events.push("post");
          if (response instanceof Error) throw response;
          return response;
        },
        format: (value) => ({ output: [{ type: "text", text: JSON.stringify(value) }] }),
      });
    return { rt, run, events, posted: () => posted };
  }

  it("a 202 parks on the call's signal; the callback's result is the tool's result", async () => {
    const s = setup({ status: 202, ok: true, text: "" });
    const res = (await s.run()) as { kind: string; signals: unknown[]; until: number };
    assert.equal(res.kind, "sleep");
    assert.deepEqual(res.signals, [WebhookToolCallback.key("call_4")]);
    assert.equal(res.until, s.rt.clock + ASYNC_WEBHOOK_TOOL_TIMEOUT_MS);
    // minted and recorded before the request goes out
    assert.deepEqual(s.events, [`mint:${ASYNC_WEBHOOK_TOOL_TIMEOUT_MS + CALLBACK_TOKEN_GRACE_MS}`, "mark:webhook_tool:call_4", "post"]);
    assert.deepEqual(s.posted(), { url: "http://cb/x", token: "tok", expiresAt: s.rt.clock + ASYNC_WEBHOOK_TOOL_TIMEOUT_MS });
    s.rt.deliver(WebhookToolCallback, "call_4", { ok: true, result: { status: "passed" }, at: 1 });
    s.rt.wake = { reason: "signal" };
    const done = (await s.run()) as { output: Array<{ text: string }> };
    assert.equal(done.output[0]!.text, JSON.stringify({ status: "passed" }));
    assert.equal(s.events.filter((e) => e === "post").length, 1, "the webhook is not called again on the wake");
  });

  it("a callback that arrived before the park is kept: the call finishes without parking", async () => {
    const s = setup({ status: 202, ok: true, text: "" });
    s.rt.deliver(WebhookToolCallback, "call_4", { ok: true, result: "early", at: 1 });
    const done = (await s.run()) as { output: Array<{ text: string }> };
    assert.equal(done.output[0]!.text, '"early"');
    assert.equal(s.events.includes("post"), false);
  });

  it("a plain 200 is the result at once, exactly as a synchronous webhook tool", async () => {
    const s = setup({ status: 200, ok: true, text: '{"sync":true}' });
    const res = (await s.run()) as { kind?: string; output: Array<{ text: string }> };
    assert.equal(res.kind, undefined);
    assert.equal(res.output[0]!.text, '{"sync":true}');
    assert.deepEqual(s.events.slice(-1), ["clear:4:false"]);
  });

  it("an error status fails the call and clears the park", async () => {
    const s = setup({ status: 500, ok: false, text: "boom" });
    await assert.rejects(s.run(), /Webhook tool 'ci' returned HTTP 500: boom/);
    assert.deepEqual(s.events.slice(-1), ["clear:4:false"]);
    const t = setup(new Error("network down"));
    await assert.rejects(t.run(), /network down/);
    assert.deepEqual(t.events.slice(-1), ["clear:4:false"]);
  });

  it("a reported failure is the tool's error; a missing callback times out", async () => {
    const s = setup({ status: 202, ok: true, text: "" });
    await s.run();
    s.rt.deliver(WebhookToolCallback, "call_4", { ok: false, error: "build failed", at: 1 });
    s.rt.wake = { reason: "signal" };
    await assert.rejects(s.run(), /build failed/);

    const t = setup({ status: 202, ok: true, text: "" });
    await t.run();
    t.rt.expire(WebhookToolCallback, "call_4");
    t.rt.wake = { reason: "expired" };
    await assert.rejects(t.run(), /Timed out waiting for the callback of webhook tool 'ci' \(call_4\)/);
  });

  it("the wait defaults to an hour and is clamped from 1 second to 24 hours", () => {
    assert.equal(asyncWebhookTimeoutMs({}), 3_600_000);
    assert.equal(ASYNC_WEBHOOK_TOOL_TIMEOUT_MS, 3_600_000);
    assert.equal(asyncWebhookTimeoutMs({ callbackTimeoutMs: 5 }), 1_000);
    assert.equal(asyncWebhookTimeoutMs({ callbackTimeoutMs: 10 ** 12 }), 86_400_000);
    assert.equal(asyncWebhookTimeoutMs({ callbackTimeoutMs: 90_000 }), 90_000);
  });
});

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

interface HookCall {
  callId: string;
  runId: string;
  args: { tag: string };
  callback?: { url: string; token: string; method: string; expiresAt: number };
}

test("an async webhook tool answers 202, parks, and a signed callback finishes the call", { timeout: 120_000 }, async (t: TestContext) => {
  const directory = mkdtempSync(join(tmpdir(), "camelrun-async-webhook-"));
  const config = join(directory, "wrangler.json");
  const hookCalls: HookCall[] = [];
  const toolTexts = new Map<string, string>();
  const modelRequests: Record<string, number> = {};
  const provider = createServer(async (req, res) => {
    const chunks: Buffer[] = [];
    for await (const chunk of req) chunks.push(chunk as Buffer);
    const body = JSON.parse(Buffer.concat(chunks).toString("utf8") || "{}");
    if (req.url === "/hook-async") {
      hookCalls.push(body);
      res.writeHead(202, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ accepted: true }));
      return;
    }
    if (req.url === "/hook-sync") {
      hookCalls.push(body);
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ sync: body.args.tag }));
      return;
    }
    if (req.url === "/hook-plain-202") {
      hookCalls.push(body);
      res.writeHead(202, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ queued: body.args.tag, hasCallback: body.callback !== undefined }));
      return;
    }
    res.writeHead(200, { "Content-Type": "text/event-stream" });
    const messages = body.messages as Array<{ role: string; content?: unknown }>;
    const lastUserIndex = messages.findLastIndex((m) => m.role === "user");
    const userText = JSON.stringify(messages[lastUserIndex]?.content ?? "");
    const match = /(ASYNC|SYNC|PLAIN|SLOW) (\w+)/.exec(userText);
    const tag = match?.[2] ?? "none";
    modelRequests[tag] = (modelRequests[tag] ?? 0) + 1;
    const tool = messages.slice(lastUserIndex + 1).findLast((m) => m.role === "tool");
    if (!tool) {
      if (match?.[1] === "PLAIN") {
        // plain_tool is a sync webhook (codemode-only).
        sendChunk(res, body.model, { role: "assistant", tool_calls: [{
          index: 0, id: `call_${tag}`, type: "function", function: { name: "codemode", arguments: JSON.stringify({ code: `return await tools.plain_tool(${JSON.stringify({ tag })});` }) },
        }] }, "tool_calls");
        return;
      }
      const name = match?.[1] === "SYNC" ? "sync_tool" : match?.[1] === "SLOW" ? "slow_tool" : "async_tool";
      sendChunk(res, body.model, { role: "assistant", tool_calls: [{
        index: 0, id: `call_${tag}`, type: "function", function: { name, arguments: JSON.stringify({ tag }) },
      }] }, "tool_calls");
      return;
    }
    toolTexts.set(tag, typeof tool.content === "string" ? tool.content : JSON.stringify(tool.content));
    sendChunk(res, body.model, { role: "assistant", content: "" }, null);
    sendChunk(res, body.model, { content: `seen:${tag}` }, "stop");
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
    name: "camelrun-async-webhook-test",
    main: fileURLToPath(new URL("./fixtures/pi-signal-waits-worker.ts", import.meta.url)),
    compatibility_date: "2026-11-05",
    compatibility_flags: ["nodejs_compat", "enhanced_error_serialization"],
    vars: {
      ADMIN_SECRET,
      VAULT_SECRET: "test-vault-secret-32-bytes-minimum!!",
      DEFAULT_MODEL: "mock/default",
      TOOL_IDENTITY_ISSUER: ISSUER,
      TOOL_IDENTITY_PRIVATE_JWK: JSON.stringify({ ...toolKey, kid: "k1" }),
    },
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
  const { apiKey } = await CamelRun.createTenant({ baseUrl, adminKey: ADMIN_SECRET, name: "Async webhook", initialCreditsUsd: 5 });
  const camel = new CamelRun({ baseUrl, apiKey });
  t.after(() => camel.close());
  await camel.providers.set("openrouter", { apiKey: "fixture-provider-key", baseUrl: `${providerUrl}/v1` });
  const parameters = { type: "object", properties: { tag: { type: "string" } } };
  const agent = await camel.agents.upsert("hook-agent", {
    model: "openrouter/openai/gpt-4o-mini",
    builtins: [],
    tools: [
      { name: "async_tool", description: "Slow job", parameters, url: `${providerUrl}/hook-async`, async: true },
      { name: "slow_tool", description: "Never answers", parameters, url: `${providerUrl}/hook-async`, async: true, callbackTimeoutMs: 1_000 },
      { name: "sync_tool", description: "Quick job", parameters, url: `${providerUrl}/hook-sync`, async: true },
      { name: "plain_tool", description: "A plain webhook tool that answers 202", parameters, url: `${providerUrl}/hook-plain-202` },
    ],
  });
  const peek = async () => (await (await fetch(`${baseUrl}/test-sw/${agent.id}/peek`)).json()) as { parked: unknown[]; jobs: string[] };
  const callbackUrl = (callId: string) => `${baseUrl}/v2/tool-callbacks/${encodeURIComponent(callId)}`;
  const post = (callId: string, token: string | undefined, body: unknown) =>
    fetch(callbackUrl(callId), {
      method: "POST",
      headers: { "Content-Type": "application/json", ...(token ? { Authorization: `Bearer ${token}` } : {}) },
      body: typeof body === "string" ? body : JSON.stringify(body),
    });

  await t.test("202, eviction, then the callback: the parked call completes with the posted result; a duplicate is idempotent", async () => {
    const queued = await agent.submit("ASYNC one");
    const call = await eventually(() => hookCalls.find((c) => c.args.tag === "one" && c.callback), "the webhook was not called with a callback");
    assert.equal(call.callback!.method, "POST");
    assert.ok(call.callback!.url.startsWith(`${ISSUER}/tool-callbacks/`), call.callback!.url);
    assert.ok(call.callback!.expiresAt > Date.now());
    const parked = await eventually(async () => ((await peek()).parked.length === 1 ? await peek() : undefined), "the call did not park");
    assert.ok(!parked.jobs.includes("pi:active"), `pi still holds an active alarm: ${parked.jobs}`);
    await fetch(`${baseUrl}/test-sw/${agent.id}/reset`); // evicted while the job runs

    assert.equal((await post(call.callId, undefined, { result: 1 })).status, 401, "no token");
    const [h, p, s] = call.callback!.token.split(".");
    assert.equal((await post(call.callId, `${h}.${p}.${s!.slice(0, -4)}AAAA`, { result: 1 })).status, 401, "bad signature");
    assert.equal((await post("call_other", call.callback!.token, { result: 1 })).status, 403, "a token is for one call");
    assert.equal((await post(call.callId, call.callback!.token, "not json")).status, 400);
    assert.equal((await post(call.callId, call.callback!.token, { nothing: true })).status, 400);
    assert.equal((await agent.getRun(queued.id)).status, "running", "none of the refused callbacks finished the call");

    const accepted = await post(call.callId, call.callback!.token, { result: { build: "green" } });
    const acceptedBody = await accepted.clone().text();
    assert.equal(accepted.status, 200, `${acceptedBody} ${JSON.stringify(await peek())} ${JSON.stringify(await agent.getRun(queued.id))}`);
    assert.deepEqual(await accepted.json(), { status: "accepted" });
    const again = await post(call.callId, call.callback!.token, { result: { build: "RED" } });
    assert.equal(again.status, 200);
    assert.deepEqual(await again.json(), { status: "duplicate" });
    await eventually(async () => (await agent.getRun(queued.id)).status === "completed", "the run did not complete after the callback");
    assert.match(toolTexts.get("one")!, /green/);
    assert.ok(!toolTexts.get("one")!.includes("RED"));
    assert.equal(hookCalls.filter((c) => c.args.tag === "one").length, 1, "the webhook was called once");
    assert.equal((await peek()).parked.length, 0);
    // The call is over and took its result: a retried callback is still a duplicate (a sender may not have seen our 200).
    const late = await post(call.callId, call.callback!.token, { result: 2 });
    assert.equal(late.status, 200);
    assert.deepEqual(await late.json(), { status: "duplicate" });
  });

  await t.test("a failure reported through the callback is the tool's error", async () => {
    const queued = await agent.submit("ASYNC two");
    const call = await eventually(() => hookCalls.find((c) => c.args.tag === "two" && c.callback), "no webhook call");
    assert.equal((await post(call.callId, call.callback!.token, { error: "build failed: exit 2" })).status, 200);
    await eventually(async () => (await agent.getRun(queued.id)).status === "completed", "the run did not complete");
    assert.match(toolTexts.get("two")!, /build failed: exit 2/);
  });

  await t.test("a callback that never comes times out", async () => {
    const queued = await agent.submit("SLOW three");
    const call = await eventually(() => hookCalls.find((c) => c.args.tag === "three" && c.callback), "no webhook call");
    await eventually(async () => (await agent.getRun(queued.id)).status === "completed", "the call did not time out", 30_000);
    assert.match(toolTexts.get("three")!, /Timed out waiting for the callback of webhook tool 'slow_tool'/);
    // Too late: the call no longer waits (410), not a duplicate.
    assert.equal((await post(call.callId, call.callback!.token, { result: "too late" })).status, 410);
  });

  await t.test("a plain 200 from an async tool, and a 202 from a tool without async, behave as before", async () => {
    const sync = await agent.submit("SYNC four");
    await eventually(async () => (await agent.getRun(sync.id)).status === "completed", "the sync run did not complete");
    assert.match(toolTexts.get("four")!, /"sync":\s*"four"/);
    const plain = await agent.submit("PLAIN five");
    await eventually(async () => (await agent.getRun(plain.id)).status === "completed", "the plain run did not complete");
    assert.match(toolTexts.get("five")!, /queued/);
    assert.match(toolTexts.get("five")!, /"hasCallback":\s*false/, "no callback is offered to a tool that did not opt in");
    assert.equal((await peek()).parked.length, 0);
  });
});
