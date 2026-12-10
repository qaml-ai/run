import assert from "node:assert/strict";
import { createHmac } from "node:crypto";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { unstable_startWorker } from "wrangler";
import { SLACK_BOT_SCOPES } from "../worker/src/channels/adapters/slack.ts";

/**
 * The private connect card: a run's URL-mode input (an MCP server's "open this page to sign in") reaches only the
 * person who asked. Slack gets chat.postEphemeral; the thread gets a neutral line; Done and Cancel answer it; a text
 * reply never does; nobody else may press. Adapters without a private send never show the URL in a group.
 * Against local fake Slack and Telegram APIs: timings are our code only.
 */

const ADMIN = "connect-card-admin";
const TG_TOKEN = "123456:AAbbCCddEEffGGhhIIjjKKllMMnnOOppQQ";
const SLACK_TOKEN = "xoxb-1111-2222-abcdefghijkl";
const SLACK_SECRET = "0123456789abcdef0123456789abcdef";
const SECRET_URL = "https://auth.acme.example/oauth/authorize?state=st_9f8e7d6c5b4a&client_id=acme";
const URL_MARKERS = ["auth.acme.example", "st_9f8e7d6c5b4a"];

interface Call { path: string; body: any; raw: string; at: number }

test("channels: a URL-mode input becomes a private connect card", { timeout: 180_000 }, async t => {
  const calls: Call[] = [];
  let ts = 1700000100;
  let unreachable = false;
  let ephemeralRateLimited = false;
  const send = (res: ServerResponse, body: unknown, headers: Record<string, string> = {}) => {
    res.writeHead(200, { "content-type": "application/json", ...headers });
    res.end(JSON.stringify(body));
  };
  const readBody = async (req: IncomingMessage) => {
    const chunks: Buffer[] = [];
    for await (const chunk of req) chunks.push(Buffer.from(chunk));
    return Buffer.concat(chunks).toString("utf8");
  };
  const stub = createServer(async (req, res) => {
    const raw = await readBody(req);
    const path = req.url ?? "";
    const body = raw && (req.headers["content-type"] ?? "").includes("json") ? JSON.parse(raw) : Object.fromEntries(new URLSearchParams(raw));
    const call: Call = { path, body, raw, at: Date.now() };
    calls.push(call);
    if (path.startsWith("/hooks/")) return send(res, { ok: true });
    const tg = /^\/tg\/bot[^/]+\/(\w+)$/.exec(path);
    if (tg) {
      if (tg[1] === "getMe") return send(res, { ok: true, result: { id: 999, is_bot: true, username: "camel_bot", first_name: "Camel" } });
      if (tg[1] === "sendMessage") return send(res, { ok: true, result: { message_id: ++ts } });
      return send(res, { ok: true, result: true });
    }
    const slack = /^\/slack\/api\/([\w.]+)$/.exec(path);
    if (slack) {
      switch (slack[1]) {
        case "auth.test": return send(res, { ok: true, user_id: "UBOT", user: "camel", team_id: "T1", team: "Acme", bot_id: "B1" }, { "x-oauth-scopes": SLACK_BOT_SCOPES.join(",") });
        case "chat.postMessage": return send(res, { ok: true, ts: `${++ts}.000100`, channel: body.channel });
        case "chat.postEphemeral":
          // A transient error (no retry-after, so no bucket is blocked for the other cases): the part waits to retry.
          if (ephemeralRateLimited) return send(res, { ok: false, error: "internal_error" });
          return send(res, unreachable ? { ok: false, error: "user_not_in_channel" } : { ok: true, message_ts: `${++ts}.000200` });
        case "conversations.open": return send(res, unreachable ? { ok: false, error: "cannot_dm_bot" } : { ok: true, channel: { id: "D7" } });
        default: return send(res, { ok: true });
      }
    }
    res.writeHead(404).end();
  });
  await new Promise<void>(resolve => stub.listen(0, "127.0.0.1", resolve));
  t.after(() => { stub.closeAllConnections(); stub.close(); });
  const port = (stub.address() as { port: number }).port;

  const dir = mkdtempSync(join(tmpdir(), "camelrun-connect-card-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const config = join(dir, "wrangler.json");
  writeFileSync(config, JSON.stringify({
    name: "channels-connect-card",
    main: fileURLToPath(new URL("./fixtures/channels-connect-card-worker.ts", import.meta.url)),
    compatibility_date: "2026-11-05",
    compatibility_flags: ["nodejs_compat", "enhanced_error_serialization"],
    vars: {
      ADMIN_SECRET: ADMIN,
      VAULT_SECRET: "connect-card-vault-secret-32-bytes!!",
      DEFAULT_MODEL: "mock/echo",
      CHANNEL_TELEGRAM_API_URL: `http://127.0.0.1:${port}/tg`,
      CHANNEL_SLACK_API_URL: `http://127.0.0.1:${port}/slack/api`,
      CHANNEL_PUBLIC_URL: "https://run.example",
      CHANNEL_EMAIL_DOMAIN: "agents.example",
    },
    send_email: [{ name: "CHANNEL_EMAIL" }],
    durable_objects: { bindings: [
      { name: "TENANT_DO", class_name: "TenantDO" }, { name: "SIGNUP_GUARD_DO", class_name: "SignupGuardDO" },
      { name: "AGENT_DO", class_name: "AgentDO" }, { name: "CHANNEL_DO", class_name: "ChannelDO" },
      { name: "VOICE_CALL_DO", class_name: "VoiceCallDO" },
    ], code_update_strategy: { mode: "deferred", max_delay: 86400 } },
    migrations: [{ tag: "v1", new_sqlite_classes: ["SignupGuardDO", "TenantDO", "AgentDO", "ChannelDO", "VoiceCallDO"] }],
  }));
  const worker = await unstable_startWorker({
    config, dev: { persist: false, logLevel: "none", server: { hostname: "127.0.0.1", port: 0 }, inspector: false },
  });
  t.after(() => worker.dispose());

  const headers: Record<string, string> = { "content-type": "application/json", "X-Admin-Key": ADMIN };
  const request = (path: string, method = "GET", body?: unknown, extra: Record<string, string> = {}) =>
    worker.fetch(`https://run.example${path}`, { method, headers: { ...headers, ...extra }, ...(body === undefined ? {} : { body: typeof body === "string" ? body : JSON.stringify(body) }) });
  const json = async (response: { ok: boolean; status: number; text(): Promise<string> }) => {
    const text = await response.text();
    assert.ok(response.ok, `HTTP ${response.status}: ${text}`);
    return JSON.parse(text || "null");
  };
  const { tenantId, apiKey } = await json(await request("/v2/tenants", "POST", { name: "Connect card" }));
  delete headers["X-Admin-Key"];
  headers.Authorization = `Bearer ${apiKey}`;
  const fixture = async (action: string, body: unknown) => json(await request(`/__test/${action}`, "POST", body));
  const waitFor = async <T>(what: string, probe: () => T | undefined | false, ms = 10_000): Promise<T> => {
    const until = Date.now() + ms;
    for (;;) {
      const value = probe();
      if (value) return value;
      if (Date.now() > until) throw new Error(`timed out waiting for ${what}`);
      await new Promise(resolve => setTimeout(resolve, 10));
    }
  };
  const waitForAsync = async <T>(what: string, probe: () => Promise<T | undefined | false>, ms = 10_000): Promise<T> => {
    const until = Date.now() + ms;
    for (;;) {
      const value = await probe();
      if (value) return value;
      if (Date.now() > until) throw new Error(`timed out waiting for ${what}`);
      await new Promise(resolve => setTimeout(resolve, 20));
    }
  };
  const leaks = (list: Call[]) => list.filter(call => URL_MARKERS.some(marker => call.raw.includes(marker)));

  const sl = await json(await request("/v2/channels", "POST", {
    kind: "slack", name: "Support", credentials: { botToken: SLACK_TOKEN, signingSecret: SLACK_SECRET }, access: { mode: "workspace" },
  }));
  assert.equal(sl.status, "active");

  const urlInput = (id: string, runId: string, agentId: string, channelId: string) => ({
    channelId, tenantId, agentId, runId, type: "input_required" as const,
    input: {
      id, kind: "question" as const,
      prompt: { tool: "acme__list_files", question: "Connect your Acme account to continue.", elicitation: { mode: "url", url: SECRET_URL, message: "Connect your Acme account to continue.", elicitationId: "el_1" } },
    },
  });
  const slackSign = (body: string, contentType: string) => {
    const now = String(Math.floor(Date.now() / 1000));
    return { "content-type": contentType, "x-slack-request-timestamp": now, "x-slack-signature": `v0=${createHmac("sha256", SLACK_SECRET).update(`v0:${now}:${body}`).digest("hex")}` };
  };
  const inbound = (channelId: string, body: string, contentType: string) =>
    worker.fetch(`https://run.example/v2/channels/${channelId}/inbound`, { method: "POST", body, headers: slackSign(body, contentType) });
  let trigger = 0;
  // Each input is asked in a channel of its own (C1…C5), so Slack's one-a-second channel bucket doesn't skew the timing.
  const press = (user: string, value: string, hook: string, channel: string, thread: string | undefined, ephemeral = true, messageTs = "1700009999.000200") => {
    const payload = {
      type: "block_actions", trigger_id: `trig_${++trigger}`, user: { id: user, team_id: "T1" }, team: { id: "T1" },
      channel: { id: channel, name: "general" },
      container: { type: "message", message_ts: messageTs, channel_id: channel, ...(ephemeral ? { is_ephemeral: true } : {}), ...(thread ? { thread_ts: thread } : {}) },
      response_url: `http://127.0.0.1:${port}/hooks/${hook}`,
      actions: [{ action_id: "camelrun_0", value, action_ts: String(Date.now() / 1000) }],
    };
    return inbound(sl.id, `payload=${encodeURIComponent(JSON.stringify(payload))}`, "application/x-www-form-urlencoded");
  };
  const agentCalls = async (agentId: string) => fixture("agent", { agentId }) as Promise<{ responses: any[]; runs: any[] }>;

  const timings: number[] = [];
  await t.test("slack: the page goes only to the asker, by chat.postEphemeral; the thread gets a neutral line", async () => {
    for (let i = 1; i <= 5; i++) {
      const thread = `170000001${i}.000100`;
      await fixture("seed", { id: sl.id, seed: { runId: `run_t${i}`, agentId: "agent_slack", conversation: `C${i}`, thread, chatType: "channel", asker: "U1" } });
      const before = calls.length;
      const sentAt = Date.now();
      await fixture("event", { id: sl.id, event: urlInput(`inp_t${i}`, `run_t${i}`, "agent_slack", sl.id) });
      const ephemeral = await waitFor("chat.postEphemeral", () => calls.slice(before).find(call => call.path === "/slack/api/chat.postEphemeral"));
      timings.push(ephemeral.at - sentAt);
      assert.equal(ephemeral.body.user, "U1", "only the asker");
      assert.equal(ephemeral.body.channel, `C${i}`);
      assert.equal(ephemeral.body.thread_ts, thread, "in the thread it was asked in");
      const buttons = ephemeral.body.blocks.at(-1).elements;
      assert.equal(buttons[0].url, SECRET_URL, "a link button to the page");
      assert.equal(buttons[0].value, undefined, "the link button posts nothing back");
      assert.deepEqual(buttons.slice(1).map((b: any) => [b.text.text, b.value]), [["Done", `inp:inp_t${i}:y`], ["Cancel", `inp:inp_t${i}:n`]]);
      const line = await waitFor("public line", () => calls.slice(before).find(call => call.path === "/slack/api/chat.postMessage"));
      assert.equal(line.body.thread_ts, thread);
      assert.match(line.body.text, /Ada needs to connect an account to continue; check your private message\./);
    }
    const sorted = [...timings].sort((a, b) => a - b);
    console.log(`[connect card, local fake Slack, our code only] input_required → chat.postEphemeral: p50 ${sorted[2]} ms, max ${sorted[4]} ms (${timings.join(", ")})`);
    assert.deepEqual(leaks(calls.filter(call => call.path !== "/slack/api/chat.postEphemeral")), [], "the URL is in no other request");
    const state = await fixture("state", { id: sl.id });
    assert.equal(state.inputs.filter((row: any) => row.kind === "url" && row.state === "pending").length, 5);
    const stored = JSON.stringify([state.outbox, state.events]);
    assert.ok(!URL_MARKERS.some(marker => stored.includes(marker)), "nor in the outbox (blanked once sent) or the event log");
  });

  await t.test("slack: a text reply never settles it, nor ends it: the asker's message waits for it (no supersede)", async () => {
    const body = JSON.stringify({
      type: "event_callback", team_id: "T1", event_id: "Ev1",
      event: { type: "app_mention", channel: "C1", user: "U1", ts: "1700000020.000100", thread_ts: "1700000011.000100", text: "<@UBOT> done" },
    });
    assert.equal((await inbound(sl.id, body, "application/json")).status, 200);
    await waitFor("the reply as a new turn", () => calls.find(call => call.path === "/slack/api/assistant.threads.setStatus" && call.body.thread_ts === "1700000011.000100"), 15_000);
    const state = await fixture("state", { id: sl.id });
    assert.equal(state.inputs.find((row: any) => row.input_id === "inp_t1").state, "pending", "still open on the channel");
    assert.deepEqual((await agentCalls("agent_slack")).responses, [], "nothing answered it");
    // The real agent would supersede (cancel) the sign-in on a new message unless told not to.
    const agentId = state.threads.find((row: any) => row.target_key === "C1|1700000011.000100").agent_id;
    const { runs } = await agentCalls(agentId);
    assert.equal(runs.at(-1).supersedeInputs, false, "the message steers into the parked run instead of cancelling the sign-in");
  });

  await t.test("slack: nobody but the asker may press Done or Cancel", async () => {
    const before = calls.length;
    assert.equal((await press("U2", "inp:inp_t2:y", "deny", "C2", "1700000012.000100")).status, 200);
    const denied = await waitForAsync("refusal logged", async () => (await fixture("state", { id: sl.id })).events.find((e: any) => e.type === "action" && e.outcome === "denied" && e.detail === "not_asker"));
    assert.ok(denied);
    assert.equal(calls.slice(before).filter(call => call.path === "/hooks/deny").length, 0, "the asker's card is not replaced by someone else's press");
    const state = await fixture("state", { id: sl.id });
    assert.equal(state.inputs.find((row: any) => row.input_id === "inp_t2").state, "pending");
    assert.deepEqual((await agentCalls("agent_slack")).responses, []);
  });

  await t.test("slack: Done accepts and Cancel declines, like hosted MCP; the card is replaced after the answer, the line edited", async () => {
    let before = calls.length;
    assert.equal((await press("U1", "inp:inp_t2:y", "done", "C2", "1700000012.000100")).status, 200);
    const replaced = await waitFor("ephemeral replaced", () => calls.slice(before).find(call => call.path === "/hooks/done"));
    assert.deepEqual(replaced.body, { replace_original: true, text: "Thanks, continuing." });
    const edited = await waitFor("public line edited", () => calls.slice(before).find(call => call.path === "/slack/api/chat.update"));
    assert.match(edited.body.text, /Account connected by Ada\./);
    before = calls.length;
    assert.equal((await press("U1", "inp:inp_t3:n", "cancel", "C3", "1700000013.000100")).status, 200);
    await waitFor("cancel acknowledged", () => calls.slice(before).find(call => call.path === "/hooks/cancel" && call.body.text === "Sign-in cancelled."));
    await waitFor("cancel line", () => calls.slice(before).find(call => call.path === "/slack/api/chat.update" && /Sign-in cancelled by Ada\./.test(call.body.text)));
    const { responses } = await agentCalls("agent_slack");
    assert.deepEqual(responses.map(r => [r.inputId, r.body.approved, r.body.answer, r.trustedResponder, r.onBehalfOf]), [
      ["inp_t2", true, undefined, true, "channel:slack:U1"],
      ["inp_t3", false, undefined, true, "channel:slack:U1"],
    ]);
    before = calls.length;
    assert.equal((await press("U1", "inp:inp_t2:y", "again", "C2", "1700000012.000100")).status, 200);
    const again = await waitFor("closed", () => calls.slice(before).find(call => call.path === "/hooks/again"));
    assert.equal(again.body.text, "This request is no longer open.");
    assert.deepEqual(leaks(calls.filter(call => call.path !== "/slack/api/chat.postEphemeral")), []);
  });

  await t.test("slack: Done on an input that expired meanwhile says so on the card, not 'Thanks', and nothing in public", async () => {
    await fixture("seed", { id: sl.id, seed: { runId: "run_x", agentId: "agent_slack", conversation: "C6", thread: "1700000016.000100", chatType: "channel", asker: "U1" } });
    await fixture("event", { id: sl.id, event: urlInput("inp_expired", "run_x", "agent_slack", sl.id) });
    await waitFor("line", () => calls.find(call => call.path === "/slack/api/chat.postMessage" && call.body.channel === "C6"));
    const before = calls.length;
    assert.equal((await press("U1", "inp:inp_expired:y", "late", "C6", "1700000016.000100")).status, 200);
    const replaced = await waitFor("card replaced", () => calls.slice(before).find(call => call.path === "/hooks/late"));
    assert.equal(replaced.body.text, "This request is no longer open.");
    await new Promise(resolve => setTimeout(resolve, 300));
    assert.equal(calls.slice(before).filter(call => call.path === "/slack/api/chat.postMessage").length, 0, "no public 'no longer open'");
  });

  await t.test("slack: a press on the DM fallback card (not ephemeral) also replaces it", async () => {
    const before = calls.length;
    await fixture("seed", { id: sl.id, seed: { runId: "run_f", agentId: "agent_slack", conversation: "C7", thread: "1700000017.000100", chatType: "channel", asker: "U1" } });
    await fixture("event", { id: sl.id, event: urlInput("inp_f", "run_f", "agent_slack", sl.id) });
    await waitFor("card", () => calls.slice(before).find(call => call.path === "/slack/api/chat.postEphemeral" && call.body.channel === "C7"));
    assert.equal((await press("U1", "inp:inp_f:y", "dmcard", "D7", undefined, false)).status, 200);
    const replaced = await waitFor("dm card replaced", () => calls.slice(before).find(call => call.path === "/hooks/dmcard"));
    assert.deepEqual(replaced.body, { replace_original: true, text: "Thanks, continuing." });
  });

  await t.test("slack: not reachable privately at all, the thread hears so (with Cancel), still without the page", async () => {
    unreachable = true;
    try {
      await fixture("seed", { id: sl.id, seed: { runId: "run_u", agentId: "agent_slack", conversation: "C8", thread: "1700000018.000100", chatType: "channel", asker: "U1" } });
      const before = calls.length;
      await fixture("event", { id: sl.id, event: urlInput("inp_u", "run_u", "agent_slack", sl.id) });
      const follow = await waitFor("follow-up", () => calls.slice(before).find(call => call.path === "/slack/api/chat.postMessage" && /couldn't be sent privately/.test(call.body.text)));
      assert.deepEqual(follow.body.blocks.at(-1).elements.map((b: any) => b.value), ["inp:inp_u:n"]);
      await new Promise(resolve => setTimeout(resolve, 300));
      const publicPosts = calls.slice(before).filter(call => call.path === "/slack/api/chat.postMessage" && call.body.channel === "C8");
      assert.equal(publicPosts.length, 1, `one public notice, not "check your private message" and then another: ${publicPosts.map(c => c.body.text).join(" | ")}`);
      // Answering it edits that one notice.
      const pressAt = calls.length;
      assert.equal((await press("U1", "inp:inp_u:n", "unreach", "C8", "1700000018.000100", false)).status, 200);
      await waitFor("notice edited", () => calls.slice(pressAt).find(call => call.path === "/slack/api/chat.update" && /Sign-in cancelled by Ada/.test(call.body.text)));
      assert.ok(calls.slice(before).some(call => call.path === "/slack/api/conversations.open" && call.body.users === "U1"), "a DM was tried");
      assert.deepEqual(leaks(calls.slice(before).filter(call => call.path !== "/slack/api/chat.postEphemeral" && call.path !== "/slack/api/conversations.open")), []);
      const state = await fixture("state", { id: sl.id });
      assert.ok(!URL_MARKERS.some(marker => JSON.stringify(state.outbox).includes(marker)), "the failed private part is blanked too");
    } finally {
      unreachable = false;
    }
  });

  await t.test("slack: a private part interrupted mid-send is blanked and the thread told it may not have arrived", async () => {
    await fixture("seed", { id: sl.id, seed: { runId: "run_i", agentId: "agent_slack", conversation: "C9", thread: "1700000019.000100", chatType: "channel", asker: "U1" } });
    await fixture("event", { id: sl.id, event: urlInput("inp_i", "run_i", "agent_slack", sl.id) });
    await waitFor("line", () => calls.find(call => call.path === "/slack/api/chat.postMessage" && call.body.channel === "C9"));
    const before = calls.length;
    await fixture("interrupted", { id: sl.id, seed: { targetKey: "C9|1700000019.000100", inputId: "inp_i", url: SECRET_URL } });
    // The thread's line already went out: it is edited into the notice, not followed by a second message.
    await waitFor("notice", () => calls.slice(before).find(call => call.path === "/slack/api/chat.update" && /may not have been sent privately/.test(call.body.text)));
    await new Promise(resolve => setTimeout(resolve, 300));
    assert.equal(calls.slice(before).filter(call => call.path === "/slack/api/chat.postMessage" && call.body.channel === "C9").length, 0);
    const state = await fixture("state", { id: sl.id });
    assert.ok(state.outbox.some((row: any) => row.state === "uncertain"));
    assert.ok(!URL_MARKERS.some(marker => JSON.stringify(state.outbox).includes(marker)), "blanked");
  });

  await t.test("slack: a sign-in closed while its card waited (a turned-off channel) is never sent later", async () => {
    await fixture("seed", { id: sl.id, seed: { runId: "run_s", agentId: "agent_slack", conversation: "C10", thread: "1700000030.000100", chatType: "channel", asker: "U1" } });
    await json(await request(`/v2/channels/${sl.id}`, "PATCH", { status: "disabled" }));
    await fixture("event", { id: sl.id, event: urlInput("inp_s", "run_s", "agent_slack", sl.id) });
    const off = await fixture("state", { id: sl.id });
    assert.ok(!URL_MARKERS.some(marker => JSON.stringify(off.outbox).includes(marker)), "a turned-off channel queues no page");
    await fixture("event", { id: sl.id, event: { channelId: sl.id, tenantId, agentId: "agent_slack", runId: "run_s", type: "cancelled" } });
    const before = calls.length;
    await json(await request(`/v2/channels/${sl.id}`, "PATCH", { status: "active" }));
    await fixture("event", { id: sl.id, event: { channelId: sl.id, tenantId, agentId: "agent_slack", runId: "run_t5", type: "completed", text: "nudge" } });
    await waitFor("drained", () => calls.slice(before).find(call => call.path === "/slack/api/chat.postMessage" && call.body.channel === "C5"));
    await new Promise(resolve => setTimeout(resolve, 300));
    assert.equal(calls.slice(before).filter(call => call.body?.channel === "C10" && /postEphemeral|postMessage/.test(call.path)).length, 0, "no stale card or line");
    const state = await fixture("state", { id: sl.id });
    assert.ok(!URL_MARKERS.some(marker => JSON.stringify(state.outbox).includes(marker)));
  });

  await t.test("slack: a page still queued when the channel is turned off is dropped; the queued line becomes the notice", async () => {
    ephemeralRateLimited = true;
    try {
      await fixture("seed", { id: sl.id, seed: { runId: "run_q", agentId: "agent_slack", conversation: "C11", thread: "1700000031.000100", chatType: "channel", asker: "U1" } });
      await fixture("event", { id: sl.id, event: urlInput("inp_q", "run_q", "agent_slack", sl.id) });
      await waitFor("first try failed", () => calls.find(call => call.path === "/slack/api/chat.postEphemeral" && call.body.channel === "C11"));
      const queued = await fixture("state", { id: sl.id });
      assert.ok(URL_MARKERS.some(marker => JSON.stringify(queued.outbox).includes(marker)), "waiting to retry");
      await json(await request(`/v2/channels/${sl.id}`, "PATCH", { status: "disabled" }));
      const off = await fixture("state", { id: sl.id });
      assert.ok(!URL_MARKERS.some(marker => JSON.stringify(off.outbox).includes(marker)), "dropped once the channel is off");
      assert.match(JSON.stringify(off.outbox), /couldn't be sent privately/);
      assert.ok(!/check your private message/.test(JSON.stringify(off.outbox.filter((row: any) => row.state === "pending"))), "no line pointing at a page that won't come");
    } finally {
      ephemeralRateLimited = false;
      await json(await request(`/v2/channels/${sl.id}`, "PATCH", { status: "active" }));
    }
  });

  await t.test("slack: Cancel on the link-free notice (invalid URL) edits it once, nothing replaces it too", async () => {
    await fixture("seed", { id: sl.id, seed: { runId: "run_v", agentId: "agent_slack", conversation: "C12", thread: "1700000032.000100", chatType: "channel", asker: "U1" } });
    const bad = urlInput("inp_v", "run_v", "agent_slack", sl.id);
    (bad.input.prompt.elicitation as { url: string }).url = "http://auth.acme.example/plain";
    await fixture("event", { id: sl.id, event: bad });
    const notice = await waitFor("notice", () => calls.find(call => call.path === "/slack/api/chat.postMessage" && call.body.channel === "C12"));
    assert.ok(!URL_MARKERS.some(marker => notice.raw.includes(marker)));
    const tsOf = (await waitForAsync("ref", async () => (await fixture("state", { id: sl.id })).inputs.find((row: any) => row.input_id === "inp_v")?.message_ref)).split(":")[1];
    const before = calls.length;
    assert.equal((await press("U1", "inp:inp_v:n", "notice", "C12", "1700000032.000100", false, tsOf)).status, 200);
    await waitFor("edited", () => calls.slice(before).find(call => call.path === "/slack/api/chat.update" && /Sign-in cancelled by Ada/.test(call.body.text)));
    await new Promise(resolve => setTimeout(resolve, 300));
    assert.equal(calls.slice(before).filter(call => call.path === "/hooks/notice").length, 0, "not replaced as well");
  });

  await t.test("slack: in a DM the card is the private part alone, no neutral line", async () => {
    await fixture("seed", { id: sl.id, seed: { runId: "run_dm", agentId: "agent_slack", conversation: "D1", thread: null, chatType: "dm", asker: "U1" } });
    const before = calls.length;
    await fixture("event", { id: sl.id, event: urlInput("inp_dm", "run_dm", "agent_slack", sl.id) });
    const card = await waitFor("dm card", () => calls.slice(before).find(call => call.path === "/slack/api/chat.postEphemeral" && call.body.channel === "D1"));
    assert.equal(card.body.user, "U1");
    assert.equal(card.body.blocks.at(-1).elements[0].url, SECRET_URL);
    assert.ok(!URL_MARKERS.some(marker => String(card.body.text).includes(marker)), "not in the notification text");
    await new Promise(resolve => setTimeout(resolve, 300));
    assert.equal(calls.slice(before).filter(call => call.path === "/slack/api/chat.postMessage").length, 0);
  });

  await t.test("telegram: the page goes to the asker's private chat, never the group", async () => {
    const tg = await json(await request("/v2/channels", "POST", { kind: "telegram", credentials: { botToken: TG_TOKEN }, access: { mode: "anyone", confirm: true } }));
    const before = calls.length;
    await fixture("seed", { id: tg.id, seed: { runId: "run_g", agentId: "agent_tg", conversation: "-100", thread: null, chatType: "group", asker: "42" } });
    await fixture("event", { id: tg.id, event: urlInput("inp_g", "run_g", "agent_tg", tg.id) });
    const sends = () => calls.slice(before).filter(call => call.path.endsWith("/sendMessage"));
    await waitFor("both", () => sends().length >= 2 && sends());
    const [card, line] = sends();
    assert.equal(String(card!.body.chat_id), "42", "the asker's own chat");
    // A URL button, verbatim (the HTML text would turn `st_…&client_id` into italics), and not in the text.
    assert.equal(card!.body.reply_markup.inline_keyboard[0][0].url, SECRET_URL);
    assert.ok(!URL_MARKERS.some(marker => String(card!.body.text).includes(marker)), "not in the message text (push previews)");
    assert.deepEqual(card!.body.reply_markup.inline_keyboard.slice(1).flat().map((b: any) => b.callback_data), ["inp:inp_g:y", "inp:inp_g:n"]);
    assert.equal(String(line!.body.chat_id), "-100");
    assert.match(line!.body.text, /check your private message/);
    assert.deepEqual(leaks(calls.slice(before).filter(call => String(call.body.chat_id) === "-100")), [], "no URL in the group");
    const state = await fixture("state", { id: tg.id });
    assert.ok(!URL_MARKERS.some(marker => JSON.stringify([state.events, state.outbox]).includes(marker)), "never logged or kept");
  });

  await t.test("email (no private send): a thread someone else replied on last never gets the page", async () => {
    const em = await json(await request("/v2/channels", "POST", { kind: "email", access: { allow: ["alice@acme.example", "bob@acme.example"] } }));
    // Alice asked; Bob replied on the same email thread since, so a reply would go to Bob.
    await fixture("seed", { id: em.id, seed: { runId: "run_e", agentId: "agent_em", conversation: "<m1@acme.example>", thread: null, chatType: "dm", asker: "alice@acme.example", meta: { replyTo: "bob@acme.example" } } });
    await fixture("event", { id: em.id, event: urlInput("inp_e", "run_e", "agent_em", em.id) });
    const state = await fixture("state", { id: em.id });
    const outbox = JSON.stringify(state.outbox);
    assert.ok(!URL_MARKERS.some(marker => outbox.includes(marker)), "no email part carries the page");
    assert.match(outbox, /can't be shown here: finish it in the camelRun console/);
  });
});
