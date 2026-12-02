import assert from "node:assert/strict";
import { createHmac, randomBytes } from "node:crypto";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { unstable_startWorker } from "wrangler";
import type { ChannelLogEvent } from "../worker/src/channels/channel-do.ts";

async function waitFor<T>(label: string, probe: () => Promise<T | undefined | null>): Promise<T> {
  const until = Date.now() + 15_000;
  do {
    const value = await probe();
    if (value != null) return value;
    await new Promise(resolve => setTimeout(resolve, 100));
  } while (Date.now() < until);
  throw new Error(`Timed out waiting for ${label}`);
}

test("channel event log in workerd", { timeout: 120_000 }, async t => {
  let tgSecret = "";
  let messageId = 100;
  const lookups: string[] = [];
  const stub = createServer(async (req, res) => {
    const method = req.url?.split("/").pop();
    const chunks: Buffer[] = [];
    for await (const chunk of req) chunks.push(Buffer.from(chunk));
    const raw = Buffer.concat(chunks).toString();
    const reply = (body: unknown) => {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify(body));
    };
    if (req.url?.startsWith("/tg/")) {
      if (method === "setWebhook") tgSecret = JSON.parse(raw).secret_token;
      const result = method === "getMe" ? { id: 999, is_bot: true, username: "fixture_bot" } : { message_id: ++messageId };
      return reply({ ok: true, result });
    }
    if (method === "auth.test") return reply({ ok: true, user_id: "UBOT", team_id: "T1" });
    if (method === "users.info" || method === "conversations.info") {
      if (!req.headers["content-type"]?.startsWith("application/x-www-form-urlencoded")) return reply({ ok: false, error: "bad_form" });
      const form = new URLSearchParams(raw);
      if (method === "users.info") {
        const user = form.get("user");
        lookups.push(`u:${user}`);
        if (user === "USLOW") await new Promise(resolve => setTimeout(resolve, 4_000));
        return reply({ ok: true, user: { profile: { display_name: user === "U2" ? " " : " display ", real_name: "profile fallback" } } });
      }
      const channel = form.get("channel");
      lookups.push(`c:${channel}`);
      return reply(channel === "C2" ? { ok: false, error: "missing_scope" } : { ok: true, channel: { name: "support" } });
    }
    reply({ ok: true, ts: `1700000000.${++messageId}` });
  });
  await new Promise<void>((resolve, reject) => stub.once("error", reject).listen(0, "127.0.0.1", resolve));
  t.after(() => { stub.closeAllConnections(); stub.close(); });
  const port = (stub.address() as { port: number }).port;
  const dir = mkdtempSync(join(tmpdir(), "channel-event-log-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const config = join(dir, "wrangler.json");
  const admin = randomBytes(24).toString("hex");
  const classes = { TENANT_DO: "TenantDO", SIGNUP_GUARD_DO: "SignupGuardDO", AGENT_DO: "AgentDO", CHANNEL_DO: "ChannelDO", VOICE_CALL_DO: "VoiceCallDO" };
  writeFileSync(config, JSON.stringify({
    name: "channel-event-log", main: fileURLToPath(new URL("./fixtures/channel-event-log-worker.ts", import.meta.url)),
    compatibility_date: "2026-03-01", compatibility_flags: ["nodejs_compat", "enhanced_error_serialization"],
    vars: {
      ADMIN_SECRET: admin, VAULT_SECRET: randomBytes(32).toString("hex"), DEFAULT_MODEL: "mock/echo",
      CHANNEL_TELEGRAM_API_URL: `http://127.0.0.1:${port}/tg`, CHANNEL_SLACK_API_URL: `http://127.0.0.1:${port}/slack`,
      CHANNEL_PUBLIC_URL: "https://run.example",
    },
    durable_objects: { bindings: Object.entries(classes).map(([name, class_name]) => ({ name, class_name })),
      code_update_strategy: { mode: "deferred", max_delay: 86400 } },
    migrations: [{ tag: "v1", new_sqlite_classes: Object.values(classes) }],
  }));
  const worker = await unstable_startWorker({
    config, dev: { persist: false, logLevel: "none", server: { hostname: "127.0.0.1", port: 0 }, inspector: false },
  });
  t.after(() => worker.dispose());
  const origin = (await worker.url).origin;
  const auth: Record<string, string> = {};
  const request = async (path: string, method = "GET", body?: unknown, headers = auth, status = 200): Promise<any> => {
    const response = await fetch(origin + path, {
      method, headers: { "content-type": "application/json", ...headers },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }), signal: AbortSignal.timeout(30_000),
    });
    assert.equal(response.status, status, `${method} ${path.split("?")[0]}`);
    return response.json();
  };
  const tenant = await request("/v2/tenants", "POST", { name: "Event log", initialCreditsUsd: 5 }, { "X-Admin-Key": admin }, 201);
  auth.Authorization = `Bearer ${tenant.apiKey}`;
  const create = (body: unknown) => request("/v2/channels", "POST", body, auth, 201);
  const events = async (id: string): Promise<ChannelLogEvent[]> => (await request(`/v2/channels/${id}/events?limit=500`)).events;
  const row = (id: string, eventId: string, outcome: string) => waitFor(outcome,
    async () => (await events(id)).find(e => e.eventId === eventId && e.outcome === outcome));

  await t.test("Telegram DMs, forum messages and buttons carry the sender and place", async () => {
    const tg = await create({ kind: "telegram", credentials: { botToken: `123456:${randomBytes(20).toString("hex")}` } });
    const path = `/v2/channels/${tg.id}`;
    let updateId = 0;
    const update = async (data: object, id = ++updateId) => {
      await request(path + "/inbound", "POST", { update_id: id, ...data }, { "x-telegram-bot-api-secret-token": tgSecret });
      return `tg:${id}`;
    };
    const from = { id: 42, username: "user", first_name: "First", last_name: "Last" };
    const dm = { message_id: 1, chat: { id: 42, type: "private" }, from, text: "hello" };
    const pairId = await update({ message: { ...dm, text: `/start ${tg.pairingCode}` } });
    assert.deepEqual((await row(tg.id, pairId, "paired")).sender, { id: "42", name: "@user" });
    assert.equal((await request(path)).summary.ownerName, "@user");
    await request(`/__test/${tg.id}/configure-without-owner?tenant=${tenant.tenantId}`, "POST");
    assert.deepEqual((await events(tg.id)).find(e => e.type === "config")?.changed, []);
    await request(path, "PATCH", { name: "Log" });
    assert.equal((await request(path)).summary.ownerName, "@user");
    for (const username of ["user", undefined]) {
      const id = await update({ message: { ...dm, from: { ...from, username } } });
      for (const outcome of ["received", "run_started"]) {
        const event = await row(tg.id, id, outcome);
        assert.deepEqual(event.sender, { id: "42", name: username ? "@user" : "First Last" });
        assert.ok(!("place" in event) && !("thread" in event));
      }
    }
    const topic = { ...dm, chat: { id: -42, type: "supergroup", title: "Forum" }, is_topic_message: true, message_thread_id: 7, text: "@fixture_bot hello" };
    const message = await update({ message: topic });
    await update({ message: topic }, updateId);
    const button = await update({ callback_query: { id: "press", from, message: topic, data: "unknown" } });
    for (const event of [await row(tg.id, message, "run_started"), await row(tg.id, message, "received"),
      await row(tg.id, message, "duplicate"), await row(tg.id, button, "received"), await row(tg.id, button, "ignored")]) {
      assert.deepEqual(event.sender, { id: "42", name: "@user" });
      assert.equal(event.place, "Forum");
      assert.equal(event.thread, "7");
    }
    await request(path, "PATCH", { access: { owner: "43" } });
    const { summary } = await request(path);
    assert.equal(summary.owner, "43");
    assert.ok(!("ownerName" in summary));
  });

  await t.test("Slack resolves names after ingest and caches successes, missing scope and timeouts", async () => {
    const signingSecret = randomBytes(16).toString("hex");
    const sl = await create({
      kind: "slack", access: { mode: "workspace" }, credentials: { botToken: `xoxb-${randomBytes(16).toString("hex")}`, signingSecret },
    });
    let seq = 1700000000;
    const deliver = async (channel: string, user: string, dm = false) => {
      const ts = `${++seq}.000001`;
      const data = { type: "event_callback", team_id: "T1", event: {
        type: dm ? "message" : "app_mention", channel_type: dm ? "im" : "channel", channel, user, ts, text: "hello",
      } };
      const timestamp = String(Math.floor(Date.now() / 1000));
      const signature = createHmac("sha256", signingSecret).update(`v0:${timestamp}:${JSON.stringify(data)}`).digest("hex");
      await request(`/v2/channels/${sl.id}/inbound`, "POST", data, { "x-slack-request-timestamp": timestamp, "x-slack-signature": `v0=${signature}` });
      const eventId = `slack:${channel}:${ts}`;
      return { ts, started: await row(sl.id, eventId, "run_started"), received: await row(sl.id, eventId, "received") };
    };
    const first = await deliver("C1", "U1");
    assert.deepEqual(first.received.sender, { id: "U1" });
    assert.ok(!("place" in first.received));
    assert.equal(first.received.thread, first.ts);
    assert.equal(first.started.thread, first.ts);
    assert.deepEqual(first.started.sender, { id: "U1", name: "display" });
    assert.equal(first.started.place, "support");
    const cached = await deliver("C1", "U1");
    assert.deepEqual(cached.received.sender, first.started.sender);
    assert.equal(cached.received.place, "support");
    const dm = await deliver("D1", "U2", true);
    assert.deepEqual(dm.started.sender, { id: "U2", name: "profile fallback" });
    assert.ok(!("place" in dm.received) && !("place" in dm.started));
    for (let i = 0; i < 2; i++) {
      const missing = await deliver("C2", "U1");
      assert.ok(!("place" in missing.received) && !("place" in missing.started));
      assert.deepEqual(missing.started.sender, first.started.sender);
    }
    // A reply in a thread the bot isn't in is dropped without looking anyone up.
    const quietTs = `${++seq}.000001`;
    const quiet = { type: "event_callback", team_id: "T1", event: {
      type: "message", channel_type: "channel", channel: "C3", user: "UQUIET", ts: quietTs, thread_ts: "1600000000.000001", text: "chatter",
    } };
    const quietAt = String(Math.floor(Date.now() / 1000));
    const quietSignature = createHmac("sha256", signingSecret).update(`v0:${quietAt}:${JSON.stringify(quiet)}`).digest("hex");
    await request(`/v2/channels/${sl.id}/inbound`, "POST", quiet, { "x-slack-request-timestamp": quietAt, "x-slack-signature": `v0=${quietSignature}` });
    const dropped = await row(sl.id, `slack:C3:${quietTs}`, "dropped");
    assert.equal(dropped.detail, "not_addressed");
    assert.deepEqual(dropped.sender, { id: "UQUIET" });
    assert.ok(!("place" in dropped));
    await request(`/__test/${sl.id}/seed-names`, "POST");
    for (let i = 0; i < 2; i++) {
      const slow = await deliver("C1", "USLOW");
      assert.deepEqual(slow.received.sender, { id: "USLOW" });
      assert.deepEqual(slow.started.sender, { id: "USLOW" });
      assert.equal(slow.started.place, "support");
    }
    assert.deepEqual(lookups.sort(), ["c:C1", "c:C2", "u:U1", "u:U2", "u:USLOW"]);
  });

  await t.test("config rows list changed fields and disabled HTTP refusals are recorded", async () => {
    const http = await create({ kind: "http", scope: "user" });
    const path = `/v2/channels/${http.id}`;
    const latestConfig = () => waitFor("config", async () => (await events(http.id)).find(e => e.type === "config"));
    assert.ok(!("changed" in await latestConfig()));
    await request(path, "PATCH", { name: "Updated", limits: { perSenderPerDay: 9 } });
    const edited = await latestConfig();
    assert.deepEqual(edited.changed, ["name", "limits"]);
    assert.equal(edited.detail, "status=active");
    await request(path, "PATCH", { status: "disabled" });
    assert.deepEqual((await latestConfig()).changed, ["status"]);
    await request(path, "PATCH", {});
    assert.deepEqual((await latestConfig()).changed, []);

    const fixture = `/__test/${http.id}`;
    const result = await request(fixture + "/ingest-http?tenant=" + tenant.tenantId, "POST", {}, auth, 410);
    assert.equal(result.code, "channel_disabled");
    assert.deepEqual(await request(fixture + "/reject", "POST", { detail: "disabled:x" }), { ok: true });
    const rejected = (await events(http.id)).filter(e => e.type === "inbound" && e.outcome === "rejected");
    assert.deepEqual(rejected.map(e => e.detail), ["disabled:x", "disabled:disabled_by_owner"]);
    assert.ok(rejected.every(e => !("sender" in e) && !("place" in e) && !("thread" in e)));
  });

  await t.test("a log write arms cleanup on a quiet object with an old schema", async () => {
    const path = "/__test/legacy-write";
    await request(path + "/seed-event?at=" + (Date.now() - 15 * 86_400_000), "POST");
    const initial = await request(path + "/storage");
    assert.deepEqual(initial, { events: 1, names: 0, alarm: null });
    await request(path + "/record-test", "POST");
    await waitFor("write to arm cleanup", async () => (await request(path + "/storage")).alarm);
    assert.equal((await request(path + "/storage")).events, 2);
    const visible = (await request(path + "/events")).events;
    assert.deepEqual(visible.map((e: ChannelLogEvent) => e.type), ["test"]);
    await request(path + "/alarm", "POST");
    const cleaned = await request(path + "/storage");
    assert.equal(cleaned.events, 1);
    assert.ok(cleaned.alarm > Date.now());
    assert.deepEqual((await request(path + "/events")).events, visible);
  });

  await t.test("reading a legacy log starts cleanup and preserves its row shape", async () => {
    const path = "/__test/legacy-read";
    const at = Date.now();
    await request(path + "/seed-event?at=" + at, "POST");
    assert.equal((await request(path + "/storage")).alarm, null);
    assert.deepEqual((await request(path + "/events")).events, [{
      id: 1, at, type: "fixture", eventId: null, conversation: null, outcome: "seeded", detail: null,
    }]);
    await waitFor("read to arm cleanup", async () => (await request(path + "/storage")).alarm);
  });

  await t.test("names alone keep a daily alarm and expire after one day", async () => {
    const path = "/__test/only-names";
    await request(path + "/seed-names", "POST");
    assert.deepEqual(await request(path + "/storage"), { events: 0, names: 2, alarm: null });
    await request(path + "/alarm", "POST");
    const cleaned = await request(path + "/storage");
    assert.equal(cleaned.events, 0);
    assert.equal(cleaned.names, 1);
    assert.ok(cleaned.alarm > Date.now());
  });
});
