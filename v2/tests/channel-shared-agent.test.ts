import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { unstable_startWorker } from "wrangler";

/**
 * A channel answering as an existing agent may let named senders in (`access.mode` `allowlist`, optional `approvers`),
 * but only with `access.sharedAgent: true`, which confirms they share the agent's memory, files and tools. Telegram end
 * to end in workerd against a stub Bot API: an allowlisted sender reaches the agent, anyone else is refused, a missing
 * confirmation is a 400 (also when an owner-only channel opens up or a shared channel moves to another agent), open
 * access stays refused, and unpairing the owner still works.
 */

const ADMIN = "channel-shared-agent-admin";
const TG_TOKEN = "123456:AAbbCCddEEffGGhhIIjjKKllMMnnOOppQQ";
const TG_TOKEN_2 = "654321:ZZyyXXwwVVuuTTssRRqqPPooNNmmLLkkJJ";

interface PlatformCall { path: string; body: any }

test("channels: named senders share an existing agent", { timeout: 180_000 }, async t => {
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
    if (decodeURIComponent(token!) !== TG_TOKEN && decodeURIComponent(token!) !== TG_TOKEN_2) return send(res, 401, { ok: false, error_code: 401, description: "Unauthorized" });
    calls.push({ path: `tg:${method}`, body: { ...body, token: decodeURIComponent(token!) } });
    switch (method) {
      case "getMe": return send(res, 200, { ok: true, result: { id: 999, is_bot: true, username: "camel_test_bot", first_name: "Camel" } });
      case "sendMessage": return send(res, 200, { ok: true, result: { message_id: ++messageId } });
      default: return send(res, 200, { ok: true, result: true });
    }
  });
  await new Promise<void>(resolve => stub.listen(0, "127.0.0.1", resolve));
  t.after(() => { stub.closeAllConnections(); stub.close(); });
  const port = (stub.address() as { port: number }).port;

  const dir = mkdtempSync(join(tmpdir(), "camelrun-channel-shared-agent-"));
  const config = join(dir, "wrangler.json");
  writeFileSync(config, JSON.stringify({
    name: "channel-shared-agent",
    main: fileURLToPath(new URL("../worker/src/index.ts", import.meta.url)),
    compatibility_date: "2026-11-05",
    compatibility_flags: ["nodejs_compat", "enhanced_error_serialization"],
    vars: {
      ADMIN_SECRET: ADMIN,
      VAULT_SECRET: "channel-shared-agent-vault-32-bytes!!",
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

  const tenant = await json(await request("/v2/tenants", "POST", { name: "Shared agent", initialCreditsUsd: 5 }, { "X-Admin-Key": ADMIN }), 201);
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

  const other = await json(await request("/v2/agents/billing-desk", "PUT", { model: "mock/echo", instructions: "You are billing-desk." }, auth), 201);
  await json(await request("/v2/agents/ops-desk", "PUT", { model: "mock/echo", instructions: "You are ops-desk." }, auth), 201);
  const secretFor = (token: string) => calls.filter(call => call.path === "tg:setWebhook" && call.body.token === token).at(-1)!.body.secret_token as string;
  const tgBody = { kind: "telegram", credentials: { botToken: TG_TOKEN }, agent: "support-triage" };

  await t.test("named senders need access.sharedAgent: true; open access stays refused", async () => {
    await refused(await request("/v2/channels", "POST", { ...tgBody, access: { mode: "allowlist", allow: ["7"] } }, auth), 400, "confirmation_required");
    await refused(await request("/v2/channels", "POST", { ...tgBody, access: { mode: "owner", approvers: ["9"] } }, auth), 400, "confirmation_required");
    await refused(await request("/v2/channels", "POST", { ...tgBody, access: { mode: "anyone", confirm: true, sharedAgent: true } }, auth), 400, "agent_needs_owner_only");
    await refused(await request("/v2/channels", "POST", { ...tgBody, access: { mode: "allowlist", allow: ["7"], sharedAgent: "yes" } }, auth), 400, "invalid_request");
    await refused(await request("/v2/channels", "POST", { kind: "telegram", credentials: { botToken: TG_TOKEN }, definition: "asker", access: { mode: "allowlist", allow: ["7"], sharedAgent: true } }, auth), 400, "invalid_request");
    assert.equal((await json(await request("/v2/channels", "GET", undefined, auth))).channels.length, 0, "a refused create leaves no channel");
    assert.equal(calls.filter(call => call.path === "tg:setWebhook").length, 0, "refused before the bot's webhook was set");
  });

  let tg: any;
  let secret = "";
  await t.test("an allowlisted sender reaches the agent; anyone else is refused", async () => {
    tg = await json(await request("/v2/channels", "POST", { ...tgBody, access: { mode: "allowlist", allow: ["7"], approvers: ["9"], sharedAgent: true } }, auth), 201);
    assert.equal(tg.agent, triageId);
    assert.deepEqual({ mode: tg.access.mode, allow: tg.access.allow, approvers: tg.access.approvers }, { mode: "allowlist", allow: ["7"], approvers: ["9"] });
    assert.equal(tg.access.sharedAgent, undefined, "the confirmation is not stored");
    assert.ok(tg.pairingCode, "an allowlist channel still pairs an owner");
    secret = secretFor(TG_TOKEN);
    const bound = await agentView("support-triage");
    assert.deepEqual((bound.config ?? bound).channel, { id: tg.id, kind: "telegram" }, "the agent got its channel binding");

    assert.equal((await tgUpdate(tg.id, secret, 7, 7, "hello from seven")).status, 200);
    await waitFor("reply to the allowlisted sender", () => sentTexts(7).find(text => text.includes("hello from seven")));
    assert.equal((await tgUpdate(tg.id, secret, 8, 8, "hello from eight")).status, 200);
    assert.equal((await tgUpdate(tg.id, secret, 42, 42, `/start ${tg.pairingCode}`)).status, 200);
    await waitFor("paired", () => sentTexts(42).find(text => text.includes("Paired")));
    assert.equal((await tgUpdate(tg.id, secret, 42, 42, "hello from the owner")).status, 200);
    await waitFor("reply to the owner", () => sentTexts(42).find(text => text.includes("hello from the owner")));
    await new Promise(resolve => setTimeout(resolve, 1000));
    assert.equal(sentTexts(8).length, 0, "a sender not on the list gets nothing");
    const runs = await runsOf("support-triage");
    assert.equal(runs.length, 2, "only the allowlisted sender and the owner reached the agent");
    assert.ok(runs.every((run: any) => !String(run.prompt ?? "").includes("hello from eight")));
    const agents = (await json(await request("/v2/agents", "GET", undefined, auth))).agents as any[];
    assert.deepEqual(agents.map(agent => agent.key).sort(), ["billing-desk", "ops-desk", "support-triage"], "no channel agent was made");
  });

  await t.test("a channel already shared takes more senders without confirming again, never open access", async () => {
    const more = await json(await request(`/v2/channels/${tg.id}`, "PATCH", { access: { allow: ["7", "8"] } }, auth));
    assert.deepEqual(more.access.allow, ["7", "8"]);
    await refused(await request(`/v2/channels/${tg.id}`, "PATCH", { access: { mode: "anyone", confirm: true, sharedAgent: true } }, auth), 400, "agent_needs_owner_only");
  });

  await t.test("unpairing the owner still works on a shared channel", async () => {
    const unpaired = await json(await request(`/v2/channels/${tg.id}`, "PATCH", { access: { owner: null } }, auth));
    assert.equal(unpaired.access.owner, undefined);
    assert.equal(unpaired.access.mode, "allowlist");
    const view = await json(await request(`/v2/channels/${tg.id}`, "GET", undefined, auth));
    assert.equal(view.summary.paired, false);
    assert.equal(view.access.owner, undefined);
    // 42 was only the owner: not on the list, so no longer let in.
    const before = (await runsOf("support-triage")).length;
    assert.equal((await tgUpdate(tg.id, secret, 42, 42, "still the owner?")).status, 200);
    assert.equal((await tgUpdate(tg.id, secret, 8, 8, "eight is listed now")).status, 200);
    await waitFor("reply to the newly listed sender", () => sentTexts(8).find(text => text.includes("eight is listed now")));
    await new Promise(resolve => setTimeout(resolve, 1000));
    assert.equal((await runsOf("support-triage")).length, before + 1);
    assert.equal(sentTexts(42).filter(text => text.includes("still the owner?")).length, 0);
  });

  await t.test("moving a shared channel to another agent asks again", async () => {
    await refused(await request(`/v2/channels/${tg.id}`, "PATCH", { agent: "billing-desk" }, auth), 400, "confirmation_required");
    assert.equal((await json(await request(`/v2/channels/${tg.id}`, "GET", undefined, auth))).agent, triageId);
    const moved = await json(await request(`/v2/channels/${tg.id}`, "PATCH", { agent: "billing-desk", access: { sharedAgent: true } }, auth));
    assert.equal(moved.agent, other.id);
    // agent: null goes back to a definition; sharedAgent alongside it is refused (there is no agent to share).
    await refused(await request(`/v2/channels/${tg.id}`, "PATCH", { agent: null, definition: "asker", access: { sharedAgent: true } }, auth), 400, "invalid_request");
  });

  await t.test("an owner-only channel opens to named senders only with the confirmation", async () => {
    const owned = await json(await request("/v2/channels", "POST", { kind: "telegram", credentials: { botToken: TG_TOKEN_2 }, agent: "ops-desk" }, auth), 201);
    assert.equal(owned.access.mode, "owner");
    await refused(await request(`/v2/channels/${owned.id}`, "PATCH", { access: { mode: "allowlist", allow: ["11"] } }, auth), 400, "confirmation_required");
    const opened = await json(await request(`/v2/channels/${owned.id}`, "PATCH", { access: { mode: "allowlist", allow: ["11"], sharedAgent: true } }, auth));
    assert.equal(opened.access.mode, "allowlist");
    assert.equal((await tgUpdate(owned.id, secretFor(TG_TOKEN_2), 11, 11, "hello from eleven")).status, 200);
    await waitFor("reply on the second bot", () => sentTexts(11).find(text => text.includes("hello from eleven")));
    // Back to owner-only needs nothing.
    const closed = await json(await request(`/v2/channels/${owned.id}`, "PATCH", { access: { mode: "owner", allow: [] } }, auth));
    assert.equal(closed.access.mode, "owner");
  });
});
