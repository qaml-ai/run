import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { unstable_startWorker } from "wrangler";

/**
 * #1388: a channel answers as an agent you already have. Telegram end to end in workerd against a stub Bot API: the
 * channel names `agent`, every conversation goes to that one agent, its config is never re-applied, it gets the
 * channel binding, the rules (owner-only or confirmed named senders, not with a definition, not http, one channel per
 * agent) refuse explicitly,
 * `agent: null` goes back to a definition, and deleting the agent turns the channel off with a reason.
 */

const ADMIN = "channel-existing-agent-admin";
const TG_TOKEN = "123456:AAbbCCddEEffGGhhIIjjKKllMMnnOOppQQ";

interface PlatformCall { path: string; body: any }

test("channels: answer as an existing agent", { timeout: 180_000 }, async t => {
  const calls: PlatformCall[] = [];
  let messageId = 100;
  const readBody = async (req: IncomingMessage) => {
    const chunks: Buffer[] = [];
    for await (const chunk of req) chunks.push(Buffer.from(chunk));
    return Buffer.concat(chunks);
  };
  const send = (res: ServerResponse, status: number, body: unknown) => {
    res.writeHead(status, { "content-type": "application/json" });
    res.end(JSON.stringify(body));
  };
  const stub = createServer(async (req, res) => {
    const raw = await readBody(req);
    const path = req.url ?? "";
    const type = req.headers["content-type"] ?? "";
    let body: any = {};
    if (type.includes("json")) body = raw.length ? JSON.parse(raw.toString("utf8")) : {};
    else if (type.includes("x-www-form-urlencoded")) body = Object.fromEntries(new URLSearchParams(raw.toString("utf8")));
    const tg = /^\/tg\/bot([^/]+)\/(\w+)$/.exec(path);
    if (!tg) return send(res, 404, { error: "unknown stub path", path });
    const [, token, method] = tg;
    if (decodeURIComponent(token!) !== TG_TOKEN) return send(res, 401, { ok: false, error_code: 401, description: "Unauthorized" });
    calls.push({ path: `tg:${method}`, body });
    switch (method) {
      case "getMe": return send(res, 200, { ok: true, result: { id: 999, is_bot: true, username: "camel_test_bot", first_name: "Camel" } });
      case "sendMessage": return send(res, 200, { ok: true, result: { message_id: ++messageId } });
      default: return send(res, 200, { ok: true, result: true });
    }
  });
  await new Promise<void>(resolve => stub.listen(0, "127.0.0.1", resolve));
  t.after(() => { stub.closeAllConnections(); stub.close(); });
  const port = (stub.address() as { port: number }).port;

  const dir = mkdtempSync(join(tmpdir(), "camelrun-channel-existing-agent-"));
  const config = join(dir, "wrangler.json");
  writeFileSync(config, JSON.stringify({
    name: "channel-existing-agent",
    main: fileURLToPath(new URL("../worker/src/index.ts", import.meta.url)),
    compatibility_date: "2026-11-05",
    compatibility_flags: ["nodejs_compat", "enhanced_error_serialization"],
    vars: {
      ADMIN_SECRET: ADMIN,
      VAULT_SECRET: "channel-existing-agent-vault-32-bytes",
      DEFAULT_MODEL: "mock/echo",
      CHANNEL_TELEGRAM_API_URL: `http://127.0.0.1:${port}/tg`,
      CHANNEL_PUBLIC_URL: "https://run.example",
      // Agent deletion runs on the durable_object engine here (no Workflows bound).
      DURABLE_TASK_ENGINE: "durable_object",
    },
    r2_buckets: [{ binding: "MEDIA_BUCKET", bucket_name: "media" }],
    durable_objects: { bindings: [
      { name: "TENANT_DO", class_name: "TenantDO" }, { name: "SIGNUP_GUARD_DO", class_name: "SignupGuardDO" },
      { name: "AGENT_DO", class_name: "AgentDO" }, { name: "CHANNEL_DO", class_name: "ChannelDO" },
      { name: "VOICE_CALL_DO", class_name: "VoiceCallDO" }, { name: "DURABLE_TASK_DO", class_name: "DurableTaskDO" },
    ], code_update_strategy: { mode: "deferred", max_delay: 86400 } },
    migrations: [{ tag: "v1", new_sqlite_classes: ["SignupGuardDO", "TenantDO", "AgentDO", "ChannelDO", "VoiceCallDO", "DurableTaskDO"] }],
  }));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const worker = await unstable_startWorker({
    config,
    dev: { persist: false, logLevel: "none", server: { hostname: "127.0.0.1", port: 0 }, inspector: false },
  });
  t.after(() => worker.dispose());
  const origin = (await worker.url).origin;

  const request = async (path: string, method = "GET", body?: unknown, headers: Record<string, string> = {}) =>
    fetch(`${origin}${path}`, {
      method,
      headers: { "content-type": "application/json", ...headers },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      signal: AbortSignal.timeout(30_000),
    });
  const json = async (response: Response, status = 200): Promise<any> => {
    assert.equal(response.status, status, await response.clone().text());
    return response.json();
  };
  const refused = async (response: Response, status: number, code: string) => {
    const body = await json(response, status);
    assert.equal(body.error?.code ?? body.code, code, JSON.stringify(body));
  };
  const waitFor = async <T>(what: string, probe: () => T | undefined | false | Promise<T | undefined | false>, ms = 15_000): Promise<T> => {
    const until = Date.now() + ms;
    for (;;) {
      const value = await probe();
      if (value) return value;
      if (Date.now() > until) throw new Error(`Timed out waiting for ${what}`);
      await new Promise(resolve => setTimeout(resolve, 100));
    }
  };
  const sentTexts = (chat: number) => calls.filter(call => call.path === "tg:sendMessage" && String(call.body.chat_id) === String(chat)).map(call => String(call.body.text));

  const tenant = await json(await request("/v2/tenants", "POST", { name: "Existing agent", initialCreditsUsd: 5 }, { "X-Admin-Key": ADMIN }), 201);
  const auth = { Authorization: `Bearer ${tenant.apiKey}` };
  await json(await request("/v2/definitions/asker", "PUT", { model: "mock/echo", instructions: "Channel definition." }, auth));
  const triage = await json(await request("/v2/agents/support-triage", "PUT", { model: "mock/echo", instructions: "You are support-triage." }, auth), 201);
  const triageId: string = triage.id;
  assert.match(triageId, /^agt_/);
  const agentView = async (key: string) => json(await request(`/v2/agents/${key}`, "GET", undefined, auth));
  const runsOf = async (key: string) => (await json(await request(`/v2/agents/${key}/runs`, "GET", undefined, auth))).runs as any[];

  let updateId = 1000;
  const tgUpdate = async (channelId: string, secret: string, chatId: number, fromId: number, text: string) =>
    request(`/v2/channels/${channelId}/inbound`, "POST", {
      update_id: ++updateId,
      message: { message_id: ++messageId, date: Math.floor(Date.now() / 1000), chat: { id: chatId, type: chatId > 0 ? "private" : "supergroup" }, from: { id: fromId, first_name: `User${fromId}` }, text },
    }, { "x-telegram-bot-api-secret-token": secret });

  await t.test("the rules refuse explicitly", async () => {
    const tgBody = { kind: "telegram", credentials: { botToken: TG_TOKEN } };
    await refused(await request("/v2/channels", "POST", { ...tgBody, agent: "support-triage", access: { mode: "anyone", confirm: true } }, auth), 400, "agent_needs_owner_only");
    await refused(await request("/v2/channels", "POST", { ...tgBody, agent: "support-triage", access: { mode: "allowlist", allow: ["7"] } }, auth), 400, "confirmation_required");
    await refused(await request("/v2/channels", "POST", { ...tgBody, agent: "support-triage", definition: "asker" }, auth), 400, "invalid_request");
    await refused(await request("/v2/channels", "POST", { kind: "http", scope: "user", agent: "support-triage" }, auth), 400, "invalid_request");
    await refused(await request("/v2/channels", "POST", { ...tgBody, agent: "no-such-agent" }, auth), 404, "agent_not_found");
    assert.equal((await json(await request("/v2/channels", "GET", undefined, auth))).channels.length, 0, "a refused create leaves no channel");
  });

  let tg: any;
  let secret = "";
  await t.test("a Telegram channel answers as support-triage, which keeps its own config", async () => {
    tg = await json(await request("/v2/channels", "POST", { kind: "telegram", credentials: { botToken: TG_TOKEN }, agent: "support-triage" }, auth), 201);
    assert.equal(tg.agent, triageId);
    assert.equal(tg.definition, null);
    assert.equal(tg.access.mode, "owner");
    secret = calls.filter(call => call.path === "tg:setWebhook").at(-1)!.body.secret_token;
    const bound = await agentView("support-triage");
    assert.deepEqual((bound.config ?? bound).channel, { id: tg.id, kind: "telegram" }, "the agent got its channel binding");
    assert.equal((bound.config ?? bound).instructions, "You are support-triage.");

    // Owner-only until paired, as every channel.
    assert.equal((await tgUpdate(tg.id, secret, 77, 77, "stranger")).status, 200);
    assert.equal((await tgUpdate(tg.id, secret, 42, 42, `/start ${tg.pairingCode}`)).status, 200);
    await waitFor("paired", () => sentTexts(42).find(text => text.includes("Paired")));

    assert.equal((await tgUpdate(tg.id, secret, 42, 42, "hello from my phone")).status, 200);
    await waitFor("reply from the existing agent", () => sentTexts(42).find(text => text.includes("hello from my phone")));
    // The owner's group chat is another conversation: the same agent answers there too.
    assert.equal((await tgUpdate(tg.id, secret, -500, 42, "@camel_test_bot hello from the group")).status, 200);
    await waitFor("group reply from the same agent", () => sentTexts(-500).find(text => text.includes("hello from the group")), 20_000);
    assert.equal((await runsOf("support-triage")).length, 2);
    const agents = (await json(await request("/v2/agents", "GET", undefined, auth))).agents as any[];
    assert.deepEqual(agents.map(agent => agent.key).sort(), ["support-triage"], "no channel agent was made");
    const after = await agentView("support-triage");
    assert.equal((after.config ?? after).instructions, "You are support-triage.", "the channel never re-applied a config");
    assert.equal(sentTexts(77).length, 0);
  });

  await t.test("an API run on the agent doesn't post into the channel", async () => {
    const before = calls.filter(call => call.path === "tg:sendMessage").length;
    const run = await json(await request("/v2/agents/support-triage/runs", "POST", { prompt: "an API question", wait: true }, auth));
    assert.equal(run.status, "completed");
    await new Promise(resolve => setTimeout(resolve, 1000));
    assert.equal(calls.filter(call => call.path === "tg:sendMessage").length, before);
  });

  await t.test("one channel per agent, and an answering channel stays owner-only", async () => {
    const webhooks = calls.filter(call => call.path === "tg:setWebhook").length;
    await refused(await request("/v2/channels", "POST", { kind: "telegram", credentials: { botToken: TG_TOKEN }, agent: "support-triage" }, auth), 409, "agent_on_another_channel");
    assert.equal(calls.filter(call => call.path === "tg:setWebhook").length, webhooks, "refused before the bot's webhook was moved");
    await refused(await request(`/v2/channels/${tg.id}`, "PATCH", { access: { mode: "anyone", confirm: true } }, auth), 400, "agent_needs_owner_only");
    await refused(await request(`/v2/channels/${tg.id}`, "PATCH", { definition: "asker" }, auth), 400, "invalid_request");
  });

  await t.test("agent: null goes back to a definition and lets the agent go", async () => {
    const back = await json(await request(`/v2/channels/${tg.id}`, "PATCH", { agent: null, definition: "asker" }, auth));
    assert.equal(back.agent, undefined);
    assert.equal(back.definition, "asker");
    const freed = await agentView("support-triage");
    assert.equal((freed.config ?? freed).channel, undefined, "the binding was taken back");
    assert.equal((await tgUpdate(tg.id, secret, 42, 42, "now the definition")).status, 200);
    await waitFor("a channel agent answers", async () => ((await json(await request("/v2/agents", "GET", undefined, auth))).agents as any[]).some(agent => agent.key.startsWith("ch_")));
    // And back to the agent.
    const again = await json(await request(`/v2/channels/${tg.id}`, "PATCH", { agent: triageId }, auth));
    assert.equal(again.agent, triageId);
    assert.equal(again.definition, null);
  });

  await t.test("deleting the agent turns the channel off and says why; nothing stands in", async () => {
    const accepted = await request("/v2/agents/support-triage", "DELETE", undefined, auth);
    assert.equal(accepted.status, 202);
    const deletion = (await accepted.json()) as { statusUrl: string };
    // Off as the deletion begins, before it finishes.
    const view = await json(await request(`/v2/channels/${tg.id}`, "GET", undefined, auth));
    assert.equal(view.status, "disabled");
    assert.equal(view.statusReason, "agent_deleted");
    await waitFor("the deletion finishes", async () => (await json(await request(deletion.statusUrl, "GET", undefined, auth))).status === "deleted");
    const before = ((await json(await request("/v2/agents", "GET", undefined, auth))).agents as any[]).length;
    // The ChannelDO's own copy may still say active: its next message finds the agent gone and turns it off too.
    await tgUpdate(tg.id, secret, 42, 42, "anyone there?");
    await new Promise(resolve => setTimeout(resolve, 1500));
    assert.equal(((await json(await request("/v2/agents", "GET", undefined, auth))).agents as any[]).length, before, "no stand-in agent");
    await refused(await request(`/v2/channels/${tg.id}/test`, "POST", { text: "hi" }, auth), 409, "agent_deleted");
  });
});
