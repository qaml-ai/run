import assert from "node:assert/strict";
import { createHmac } from "node:crypto";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { unstable_startWorker } from "wrangler";

/**
 * A deployment shaped like production today: CHANNEL_DO bound, but no CHANNEL_EMAIL send_email binding and no
 * CHANNEL_EMAIL_DOMAIN (no mail domain is chosen yet). Telegram, Slack and http channels must work end to end; an email
 * channel must be refused with 503 channel_email_not_configured, never created half-working. (The platform APIs are
 * stubs on loopback, which a production runtime refuses, so this runs as a non-production runtime.)
 */

const ADMIN = "channels-no-email-admin";
const TG_TOKEN = "123456:AAbbCCddEEffGGhhIIjjKKllMMnnOOppQQ";
const SLACK_TOKEN = "xoxb-1111-2222-abcdefghijkl";
const SLACK_SECRET = "0123456789abcdef0123456789abcdef";

test("without email config, Telegram, Slack and http work and email is refused explicitly", { timeout: 120_000 }, async t => {
  const calls: { path: string; body: any }[] = [];
  let id = 100;
  const stub = createServer(async (req, res) => {
    const chunks: Buffer[] = [];
    for await (const chunk of req) chunks.push(Buffer.from(chunk));
    const raw = Buffer.concat(chunks).toString("utf8");
    const body = (req.headers["content-type"] ?? "").includes("json") && raw ? JSON.parse(raw) : {};
    const path = req.url ?? "";
    const send = (value: unknown) => { res.writeHead(200, { "content-type": "application/json" }); res.end(JSON.stringify(value)); };
    const tg = /^\/tg\/bot[^/]+\/(\w+)$/.exec(path);
    if (tg) {
      calls.push({ path: `tg:${tg[1]}`, body });
      if (tg[1] === "getMe") return send({ ok: true, result: { id: 999, is_bot: true, username: "camel_prod_bot" } });
      return send({ ok: true, result: tg[1] === "sendMessage" ? { message_id: ++id } : true });
    }
    const slack = /^\/slack\/api\/([\w.]+)$/.exec(path);
    if (slack) {
      calls.push({ path: `slack:${slack[1]}`, body });
      if (slack[1] === "auth.test") return send({ ok: true, user_id: "UBOT", team_id: "T1", team: "Acme" });
      return send({ ok: true, ts: `17000001${++id}.000100`, channel: body.channel });
    }
    res.writeHead(404);
    res.end();
  });
  await new Promise<void>(resolve => stub.listen(0, "127.0.0.1", resolve));
  t.after(() => { stub.closeAllConnections(); stub.close(); });
  const port = (stub.address() as { port: number }).port;

  const dir = mkdtempSync(join(tmpdir(), "camelrun-channels-no-email-"));
  const config = join(dir, "wrangler.json");
  writeFileSync(config, JSON.stringify({
    name: "channels-no-email",
    main: fileURLToPath(new URL("../worker/src/index.ts", import.meta.url)),
    compatibility_date: "2026-11-05",
    compatibility_flags: ["nodejs_compat", "enhanced_error_serialization"],
    vars: {
      ADMIN_SECRET: ADMIN, VAULT_SECRET: "channels-no-email-vault-secret-32b!!", DEFAULT_MODEL: "mock/echo",
      CHANNEL_TELEGRAM_API_URL: `http://127.0.0.1:${port}/tg`, CHANNEL_SLACK_API_URL: `http://127.0.0.1:${port}/slack/api`,
    },
    r2_buckets: [{ binding: "MEDIA_BUCKET", bucket_name: "media" }],
    durable_objects: { bindings: [
      { name: "TENANT_DO", class_name: "TenantDO" }, { name: "SIGNUP_GUARD_DO", class_name: "SignupGuardDO" },
      { name: "AGENT_DO", class_name: "AgentDO" }, { name: "CHANNEL_DO", class_name: "ChannelDO" },
      { name: "VOICE_CALL_DO", class_name: "VoiceCallDO" },
    ], code_update_strategy: { mode: "deferred", max_delay: 86400 } },
    migrations: [{ tag: "v1", new_sqlite_classes: ["SignupGuardDO", "TenantDO", "AgentDO", "ChannelDO", "VoiceCallDO"] }],
  }));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const worker = await unstable_startWorker({ config, dev: { persist: false, logLevel: "none", server: { hostname: "127.0.0.1", port: 0 }, inspector: false } });
  t.after(() => worker.dispose());
  const origin = (await worker.url).origin;
  const request = (path: string, method = "GET", body?: unknown, headers: Record<string, string> = {}) =>
    fetch(`${origin}${path}`, { method, headers: { "content-type": "application/json", ...headers }, ...(body === undefined ? {} : { body: typeof body === "string" ? body : JSON.stringify(body) }) });
  const json = async (response: Response, status = 200): Promise<any> => {
    assert.equal(response.status, status, await response.clone().text());
    return response.json();
  };
  const waitFor = async (what: string, probe: () => unknown) => {
    for (const until = Date.now() + 15_000; !probe();) {
      if (Date.now() > until) throw new Error(`Timed out waiting for ${what}`);
      await new Promise(resolve => setTimeout(resolve, 100));
    }
  };
  const tenant = await json(await request("/v2/tenants", "POST", { name: "No email", initialCreditsUsd: 5 }, { "X-Admin-Key": ADMIN }), 201);
  const auth = { Authorization: `Bearer ${tenant.apiKey}` };

  await t.test("email channels answer 503 channel_email_not_configured, naming what is missing", async () => {
    for (const body of [{ kind: "email", access: { allow: ["me@example.com"] } }, { kind: "email", settings: { address: "support" } }]) {
      const response = await request("/v2/channels", "POST", body, auth);
      assert.equal(response.status, 503);
      const error = ((await response.json()) as { error: { code: string; message: string } }).error;
      assert.equal(error.code, "channel_email_not_configured");
      assert.match(error.message, /CHANNEL_EMAIL_DOMAIN/);
      assert.match(error.message, /CHANNEL_EMAIL send_email binding/);
    }
    const listed = await json(await request("/v2/channels", "GET", undefined, auth));
    assert.equal(listed.emailDomain, null);
    assert.equal(listed.channels.length, 0, "nothing half-made is left behind");
  });

  await t.test("telegram works: webhook, pairing, reply", async () => {
    const tg = await json(await request("/v2/channels", "POST", { kind: "telegram", credentials: { botToken: TG_TOKEN } }, auth), 201);
    const secret = calls.find(call => call.path === "tg:setWebhook")!.body.secret_token;
    const update = (n: number, text: string) => request(`/v2/channels/${tg.id}/inbound`, "POST", {
      update_id: n, message: { message_id: n, chat: { id: 42, type: "private" }, from: { id: 42, first_name: "M" }, text },
    }, { "x-telegram-bot-api-secret-token": secret });
    assert.equal((await update(1, `/start ${tg.pairingCode}`)).status, 200);
    assert.equal((await update(2, "hello from production")).status, 200);
    await waitFor("telegram reply", () => calls.some(call => call.path === "tg:sendMessage" && String(call.body.text).includes("hello from production")));
  });

  await t.test("slack works: credentials, signed mention, threaded reply", async () => {
    const sl = await json(await request("/v2/channels", "POST", { kind: "slack", credentials: { botToken: SLACK_TOKEN, signingSecret: SLACK_SECRET }, access: { mode: "workspace" } }, auth), 201);
    assert.equal(sl.status, "active");
    const body = JSON.stringify({ type: "event_callback", team_id: "T1", event: { type: "app_mention", team: "T1", channel: "C1", user: "U1", ts: "1700000001.000100", text: "<@UBOT> hi" } });
    const ts = String(Math.floor(Date.now() / 1000));
    const signature = `v0=${createHmac("sha256", SLACK_SECRET).update(`v0:${ts}:${body}`).digest("hex")}`;
    assert.equal((await request(`/v2/channels/${sl.id}/inbound`, "POST", body, { "x-slack-request-timestamp": ts, "x-slack-signature": signature })).status, 200);
    await waitFor("slack reply", () => calls.some(call => (call.path === "slack:chat.postMessage" || call.path === "slack:chat.startStream") && call.body.thread_ts === "1700000001.000100"));
  });

  await t.test("http works: an end user's message gets its reply", async () => {
    const http = await json(await request("/v2/channels", "POST", { kind: "http", scope: "user" }, auth), 201);
    const out = await json(await request(`/v2/channels/${http.id}/inbound`, "POST", { text: "embed hello", endUser: "u1" }, auth), 202);
    assert.equal(out.status, "completed");
    assert.match(out.reply, /embed hello/);
  });
});
