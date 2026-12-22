import { ctxFor, json, stubFetch } from "./helpers/channel-adapter.ts";
import assert from "node:assert/strict";
import { createHmac } from "node:crypto";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it, test } from "node:test";
import { fileURLToPath } from "node:url";
import { unstable_startWorker } from "wrangler";
import {
  missingSlackScopes, parseSlackScopes, SLACK_BOT_EVENTS, SLACK_BOT_SCOPES, SLACK_MANIFEST_VERSION,
  slackAdapter, slackInternals, slackManifest, slackManifestUrl,
} from "../worker/src/channels/adapters/slack.ts";
import { telegramAdapter } from "../worker/src/channels/adapters/telegram.ts";
import type { Ctx, RawRequest } from "../worker/src/channels/contract.ts";

const TG_TOKEN = "123456:AAbbCCddEEffGGhhIIjjKKllMMnnOOppQQ";
const SLACK_TOKEN = "xoxb-1111-2222-abcdefghijkl";
const SLACK_SECRET = "0123456789abcdef0123456789abcdef";
const OAUTH_URL = "https://auth.example/authorize?state=st_1&client_id=acme&redirect_uri=https%3A%2F%2Fa.example%2Fcb";

describe("slack adapter", () => {
  const sign = (body: string, ts = String(Math.floor(Date.now() / 1000))): RawRequest => ({
    transport: "webhook", method: "POST", url: "https://x", body,
    headers: { "x-slack-request-timestamp": ts, "x-slack-signature": `v0=${createHmac("sha256", SLACK_SECRET).update(`v0:${ts}:${body}`).digest("hex")}`, "content-type": "application/json" },
  });

  it("verifies v0 signatures over the raw body with a 5-minute skew", async () => {
    const body = JSON.stringify({ type: "event_callback" });
    assert.equal(await slackAdapter.verify({} as Ctx, sign(body), SLACK_SECRET), true);
    const tampered = { ...sign(body), body: `${body} ` };
    assert.equal(await slackAdapter.verify({} as Ctx, tampered, SLACK_SECRET), false);
    assert.equal(await slackAdapter.verify({} as Ctx, sign(body, String(Math.floor(Date.now() / 1000) - 600)), SLACK_SECRET), false);
  });

  it("opens a thread on a mention, keeps thread replies as context, and parses buttons and the handshake", async () => {
    const account = { id: "UBOT" };
    const mention = slackInternals.parseEventCallback({ type: "event_callback", team_id: "T1", event: { type: "app_mention", channel: "C1", user: "U1", ts: "1700.0001", text: "<@UBOT> help" } }, account)!;
    assert.deepEqual(mention.thread, { id: "1700.0001", isNew: true });
    assert.equal(mention.text, "help");
    assert.equal(mention.sender.workspace, "T1");
    const reply = slackInternals.parseEventCallback({ type: "event_callback", event: { type: "message", channel: "C1", user: "U2", ts: "1700.0005", thread_ts: "1700.0001", text: "fyi" } }, account)!;
    assert.equal(reply.mentionsBot, false);
    assert.deepEqual(reply.thread, { id: "1700.0001", isNew: false });
    // Channel chatter comes through unaddressed: the core's trigger mode decides what it is.
    const chatter = slackInternals.parseEventCallback({ type: "event_callback", event: { type: "message", channel: "C1", user: "U2", ts: "1.2", text: "chatter" } }, account)!;
    assert.equal(chatter.mentionsBot, false);
    assert.equal(chatter.conversation.type, "channel");
    assert.deepEqual(chatter.thread, { id: "1.2", isNew: true });
    assert.equal(chatter.id, "slack:C1:1.2");
    assert.equal(slackInternals.parseEventCallback({ type: "event_callback", event: { type: "message", channel: "C1", user: "UBOT", bot_id: "B1", ts: "1.3", text: "me" } }, account), null);
    const form = `payload=${encodeURIComponent(JSON.stringify({ type: "block_actions", trigger_id: "tr1", user: { id: "U1", team_id: "T1" }, channel: { id: "C1" }, message: { ts: "1700.0009", thread_ts: "1700.0001" }, actions: [{ action_id: "camelrun_0", value: "inp:inp_h_1:y" }] }))}`;
    const parsed = await slackAdapter.parse({ account } as unknown as Ctx, { ...sign(form), headers: { "content-type": "application/x-www-form-urlencoded" } });
    assert.equal(parsed.events[0]!.kind, "action");
    assert.equal(parsed.events[0]!.action!.value, "inp:inp_h_1:y");
    const handshake = await slackAdapter.parse({ account } as unknown as Ctx, sign(JSON.stringify({ type: "url_verification", challenge: "c1" })));
    assert.deepEqual(JSON.parse(handshake.respond!.body!), { challenge: "c1" });
  });

  it("never passes on bots (its own messages included), edits, deletions or joins: no reply loops in any trigger mode", () => {
    const account = { id: "UBOT", botId: "BBOT" };
    const parse = (event: Record<string, unknown>) => slackInternals.parseEventCallback({ type: "event_callback", event: { type: "message", channel: "C1", ts: "1.5", text: "hi", ...event } }, account);
    assert.equal(parse({ user: "UBOT" }), null, "its own message");
    assert.equal(parse({ user: "UBOT", thread_ts: "1.1" }), null, "its own thread reply");
    assert.equal(parse({ user: "UOTHERBOT", bot_id: "B2" }), null, "another bot");
    assert.equal(parse({ subtype: "bot_message", bot_id: "B2", username: "x" }), null, "a bot_message without a user");
    for (const subtype of ["message_changed", "message_deleted", "channel_join"]) assert.equal(parse({ user: "U1", subtype }), null, subtype);
    assert.equal(parse({ user: "U1", subtype: "thread_broadcast", thread_ts: "1.1" })!.mentionsBot, false);
    assert.equal(parse({ user: "USLACKBOT", text: "Reminder: standup" }), null, "Slackbot reminders");
    assert.equal(parse({ user: "UWF", bot_profile: { id: "B3", name: "Workflow" } }), null, "a post with a bot_profile and no bot_id");
  });

  it("strips only its own mention: other people's stay, so the agent can tell who a message is for", () => {
    const account = { id: "UBOT" };
    const parse = (text: string) => slackInternals.parseEventCallback({ type: "event_callback", event: { type: "message", channel: "C1", user: "U1", ts: "1.6", text } }, account)!;
    assert.equal(parse("<@UALICE> can you deploy the hotfix?").text, "<@UALICE> can you deploy the hotfix?");
    assert.equal(parse("<@UALICE> can you deploy the hotfix?").mentionsBot, false);
    const both = parse("<@UBOT> ask <@UALICE|alice> about it");
    assert.equal(both.text, "ask <@UALICE|alice> about it");
    assert.equal(both.mentionsBot, true);
    assert.equal(both.runTitle, "ask about it");
    assert.equal(parse("<@UBOT|secret> hello").runTitle, null);
    assert.equal(parse("<@UBOT|camel> hi").text, "hi");
  });

  it("a DM always addresses the bot; a group DM follows the trigger mode like a channel", () => {
    const account = { id: "UBOT" };
    const parse = (event: Record<string, unknown>) => slackInternals.parseEventCallback({ type: "event_callback", event: { type: "message", user: "U1", ts: "1.7", text: "hi", ...event } }, account)!;
    const dm = parse({ channel: "D1", channel_type: "im" });
    assert.equal(dm.mentionsBot, true);
    assert.equal(dm.conversation.type, "dm");
    assert.equal(dm.thread, undefined);
    const mpim = parse({ channel: "G1", channel_type: "mpim" });
    assert.equal(mpim.mentionsBot, false);
    assert.deepEqual(mpim.thread, { id: "1.7", isNew: true });
  });

  it("declares the trigger setting, mention by default", () => {
    const trigger = slackAdapter.manifest.settings!.properties.trigger as { enum: string[]; default: string };
    assert.deepEqual([...trigger.enum], ["mention", "thread", "all"]);
    assert.equal(trigger.default, "mention");
  });

  it("posts in the thread with Block Kit buttons, streams natively, sets status, and downloads only from files.slack.com", async () => {
    const { calls, fetcher } = stubFetch(call => {
      if (call.url.startsWith("https://files.slack.com/")) return new Response("bytes", { headers: { "content-type": "image/png" } });
      return json({ ok: true, ts: "1700.0100", channel: "C1" });
    });
    const ctx = ctxFor(slackAdapter, { botToken: SLACK_TOKEN, signingSecret: SLACK_SECRET }, fetcher);
    const to = { conversation: "C1", thread: "1700.0001", meta: { senderId: "U1", workspace: "T1" } };
    await slackAdapter.send(ctx, to, { type: "card", card: { text: "Ship?", actions: [{ id: "a", label: "Approve", value: "inp:x:y", style: "primary" }] } });
    const post = JSON.parse(calls[0]!.body);
    assert.equal(post.thread_ts, "1700.0001");
    assert.equal(post.blocks.at(-1).type, "actions");
    assert.equal(post.blocks.at(-1).elements[0].value, "inp:x:y");
    assert.equal(calls[0]!.headers.get("authorization"), `Bearer ${SLACK_TOKEN}`);
    await slackAdapter.typing!(ctx, to);
    assert.ok(calls.at(-1)!.url.endsWith("/assistant.threads.setStatus"));
    const stream = await slackAdapter.stream!.start(ctx, to, "Hel");
    assert.equal(stream!.ref, "C1:1700.0100");
    await slackAdapter.stream!.append(ctx, to, stream!.ref, { delta: "lo", full: "Hello" });
    assert.equal(JSON.parse(calls.at(-1)!.body).markdown_text, "lo");
    const ended = await slackAdapter.stream!.end(ctx, to, stream!.ref, { delta: "!", full: "Hello!" });
    assert.equal(ended.sendFinal, false);
    assert.equal(await slackAdapter.stream!.start(ctx, { conversation: "D1" }, "x"), null, "no thread, no native stream");
    await assert.rejects(slackAdapter.fetchFile(ctx, "https://evil.example/f"), /Not a Slack file URL/);
    const file = await slackAdapter.fetchFile(ctx, "https://files.slack.com/files-pri/T1-F1/a.png");
    assert.equal(await file.text(), "bytes");
  });

  it("sends privately with chat.postEphemeral (a link button and Done/Cancel), or by DM when the person isn't reachable there", async () => {
    let unreachable = false;
    const { calls, fetcher } = stubFetch(call => {
      if (call.url.endsWith("/chat.postEphemeral")) return json(unreachable ? { ok: false, error: "user_not_in_channel" } : { ok: true, message_ts: "1700.0200" });
      if (call.url.endsWith("/conversations.open")) return json({ ok: true, channel: { id: "D9" } });
      return json({ ok: true, ts: "1700.0300", channel: "D9" });
    });
    const ctx = ctxFor(slackAdapter, { botToken: SLACK_TOKEN, signingSecret: SLACK_SECRET }, fetcher);
    assert.equal(slackAdapter.manifest.capabilities.privateSend, "ephemeral");
    const to = { conversation: "C1", thread: "1700.0001" };
    const card = { type: "card" as const, card: { title: "Sign-in needed", text: "Connect Acme", link: { label: "Open sign-in page", url: "https://auth.example/x?s=1" }, actions: [{ id: "done", label: "Done", value: "inp:i:y" }] } };
    const sent = await slackAdapter.sendPrivate!(ctx, to, "U1", card);
    assert.equal(sent.ref, "C1:1700.0200");
    const body = JSON.parse(calls[0]!.body);
    assert.deepEqual([body.channel, body.user, body.thread_ts], ["C1", "U1", "1700.0001"]);
    const [link, done] = body.blocks.at(-1).elements;
    assert.deepEqual([link.url, link.value, done.value], ["https://auth.example/x?s=1", undefined, "inp:i:y"]);
    assert.ok(!String(body.text).includes("auth.example"), "the notification text never carries the link");
    unreachable = true;
    const dm = await slackAdapter.sendPrivate!(ctx, to, "U1", card);
    assert.equal(dm.ref, "D9:1700.0300");
    assert.deepEqual(calls.slice(-2).map(call => call.url.split("/").pop()), ["conversations.open", "chat.postMessage"]);
    assert.equal(JSON.parse(calls.at(-2)!.body).users, "U1");
    assert.equal(JSON.parse(calls.at(-1)!.body).channel, "D9");
  });

  it("a press carries its response_url; ackAction uses it only to replace a private card (replace), only on hooks.slack.com", async () => {
    const pressed = (extra: Record<string, unknown>) => slackInternals.parseBlockActions({
      type: "block_actions", trigger_id: "t", user: { id: "U1", team_id: "T1" }, channel: { id: "C1" },
      container: { type: "message", message_ts: "1700.0200", channel_id: "C1" }, actions: [{ action_id: "camelrun_0", value: "inp:i:y" }], ...extra,
    })!;
    const ephemeral = pressed({ container: { type: "message", message_ts: "1700.0200", channel_id: "C1", is_ephemeral: true }, response_url: "https://hooks.slack.com/actions/T1/1/abc" });
    assert.equal(ephemeral.meta?.responseUrl, "https://hooks.slack.com/actions/T1/1/abc");
    const dmCard = pressed({ response_url: "https://hooks.slack.com/actions/T1/1/abc" });
    assert.equal(dmCard.meta?.responseUrl, "https://hooks.slack.com/actions/T1/1/abc", "a DM fallback card can be replaced too");
    const linkClick = slackInternals.parseBlockActions({ type: "block_actions", user: { id: "U1" }, channel: { id: "C1" }, actions: [{ action_id: "camelrun_link" }] });
    assert.equal(linkClick, null, "a link button's click is acked and ignored");
    const { calls, fetcher } = stubFetch(() => json({ ok: true }));
    const ctx = ctxFor(slackAdapter, { botToken: SLACK_TOKEN, signingSecret: SLACK_SECRET }, fetcher);
    await slackAdapter.ackAction!(ctx, ephemeral, "Got it.");
    assert.equal(calls.length, 0, "a plain acknowledgement shows nothing, as before");
    await slackAdapter.ackAction!(ctx, ephemeral, "Thanks, continuing.", { replace: true });
    assert.equal(calls.length, 1);
    assert.equal(calls[0]!.url, "https://hooks.slack.com/actions/T1/1/abc");
    assert.deepEqual(JSON.parse(calls[0]!.body), { replace_original: true, text: "Thanks, continuing." });
    assert.equal(calls[0]!.headers.get("authorization"), null, "no bot token to the hook");
    for (const responseUrl of ["https://evil.example/hook", "http://hooks.slack.com/actions/x", "https://u:p@hooks.slack.com/actions/x"]) {
      await slackAdapter.ackAction!(ctx, { ...ephemeral, meta: { responseUrl } }, "x", { replace: true });
    }
    assert.equal(calls.length, 1, "only an https hooks.slack.com URL without credentials");
    // `tell` leaves the card alone: a message only the person who pressed sees, in the thread it was pressed in.
    const inThread = pressed({ container: { type: "message", message_ts: "1700.0200", channel_id: "C1", thread_ts: "1700.0100" }, response_url: "https://hooks.slack.com/actions/T1/1/abc" });
    await slackAdapter.ackAction!(ctx, inThread, "Press Done again.", { tell: true });
    assert.equal(calls.length, 2);
    assert.match(calls[1]!.url, /\/chat\.postEphemeral$/);
    assert.deepEqual(JSON.parse(calls[1]!.body), { channel: "C1", thread_ts: "1700.0100", user: "U1", text: "Press Done again." });
  });

  it("reacts with reactions.add/remove, treats already-there as done, and surfaces missing_scope by code", async () => {
    let answer: Record<string, unknown> = { ok: true };
    const { calls, fetcher } = stubFetch(() => json(answer));
    const ctx = ctxFor(slackAdapter, { botToken: SLACK_TOKEN }, fetcher);
    const to = { conversation: "C1", thread: "1700.0001" };
    const mention = slackInternals.parseEventCallback({ type: "event_callback", event: { type: "app_mention", channel: "C1", user: "U1", ts: "1700.0001", text: "<@UBOT> hi" } }, { id: "UBOT" })!;
    assert.equal(mention.messageRef, "C1:1700.0001");
    await slackAdapter.react!(ctx, to, mention.messageRef!, "eyes", true);
    assert.ok(calls.at(-1)!.url.endsWith("/reactions.add"));
    assert.deepEqual(JSON.parse(calls.at(-1)!.body), { channel: "C1", timestamp: "1700.0001", name: "eyes" });
    answer = { ok: false, error: "already_reacted" };
    await slackAdapter.react!(ctx, to, mention.messageRef!, "eyes", true);
    answer = { ok: false, error: "no_reaction" };
    await slackAdapter.react!(ctx, to, mention.messageRef!, "eyes", false);
    assert.ok(calls.at(-1)!.url.endsWith("/reactions.remove"));
    answer = { ok: false, error: "missing_scope" };
    await assert.rejects(slackAdapter.react!(ctx, to, mention.messageRef!, "eyes", true), (err: Error & { code?: string }) => err.code === "missing_scope");
    // An edit replaces a card's buttons, and an empty status clears it.
    answer = { ok: true };
    await slackAdapter.edit!(ctx, to, "C1:1700.0009", { type: "text", markdown: "Stopped." });
    assert.deepEqual(JSON.parse(calls.at(-1)!.body), { channel: "C1", ts: "1700.0009", text: "Stopped.", blocks: [] });
    const long = `${"a".repeat(2990)} \`\`\`\ncode block\n\`\`\` [link](https://x.example)`;
    await slackAdapter.edit!(ctx, to, "C1:1700.0009", { type: "text", markdown: long });
    const edited = JSON.parse(calls.at(-1)!.body);
    assert.deepEqual(edited.blocks, [], "long text stays one text message, never sliced into sections");
    assert.ok(edited.text.length > 3000 && edited.text.includes("code block"), "the whole text, unsliced");
    // A delete of a message that is already gone is done; other errors still surface.
    answer = { ok: false, error: "message_not_found" };
    await slackAdapter.delete!(ctx, to, "C1:1700.0009");
    answer = { ok: false, error: "cant_delete_message" };
    await assert.rejects(slackAdapter.delete!(ctx, to, "C1:1700.0009"), (err: Error & { code?: string }) => err.code === "cant_delete_message");
    answer = { ok: true };
    await slackAdapter.typing!(ctx, to, "");
    assert.equal(JSON.parse(calls.at(-1)!.body).status, "");
  });

  it("a failed file upload names Slack's reason, read small and briefly, and releases the body", async () => {
    let cancelled = false;
    const { fetcher } = stubFetch(call => {
      if (call.url.endsWith("/files.getUploadURLExternal")) return json({ ok: true, upload_url: "https://files.slack.com/upload/v1/abc", file_id: "F1" });
      if (call.url.startsWith("https://files.slack.com/upload/")) {
        // Slack's reason, then a body that never ends.
        return new Response(new ReadableStream<Uint8Array>({
          start: c => c.enqueue(new TextEncoder().encode('{"error":"upload_quota_exceeded"}')),
          cancel: () => void (cancelled = true),
        }), { status: 500 });
      }
      return json({ ok: true });
    });
    const ctx = ctxFor(slackAdapter, { botToken: SLACK_TOKEN }, fetcher);
    const part = { type: "file", file: { name: "a.txt", data: new TextEncoder().encode("hi"), contentType: "text/plain" } } as never;
    const started = Date.now();
    await assert.rejects(slackAdapter.send(ctx, { conversation: "C1" } as never, part), (err: Error & { permanent?: boolean }) => {
      assert.equal(err.name, "SendError");
      assert.equal(err.message, "Slack file upload failed: HTTP 500: upload_quota_exceeded");
      assert.equal(err.permanent, false);
      return true;
    });
    assert.ok(Date.now() - started < 5_000, "a stalled error body does not hold the send");
    assert.equal(cancelled, true);
  });

  it("an inbound file is read up to the limit, never buffered whole first", async () => {
    const { readInboundFile } = await import("../worker/src/channels/channel-do-pure.ts");
    assert.deepEqual(await readInboundFile(new Response("bytes"), 10), new TextEncoder().encode("bytes"));
    await assert.rejects(readInboundFile(new Response("nope", { status: 403 }), 10), /^Error: download failed: HTTP 403$/);
    await assert.rejects(readInboundFile(new Response("x", { headers: { "content-length": "5000000" } }), 1_000_000), /^Error: over the 1 MB limit$/);
    // No declared size and a body that never ends: cancelled at the limit.
    let pulled = 0;
    let cancelled = false;
    const endless = new Response(new ReadableStream<Uint8Array>({
      pull: c => { pulled++; c.enqueue(new Uint8Array(64 * 1024)); },
      cancel: () => void (cancelled = true),
    }));
    await assert.rejects(readInboundFile(endless, 1_000_000), /^Error: over the 1 MB limit$/);
    assert.equal(cancelled, true);
    assert.ok(pulled < 40, `read ${pulled} chunks`);
  });

  it("falls back to the top-level user name and omits both types of DM name", async () => {
    const { fetcher } = stubFetch(call => {
      const form = new URLSearchParams(call.body);
      if (form.get("user") === "U1") return json({ ok: true, user: { profile: { display_name: " " }, real_name: " fallback " } });
      const id = form.get("channel");
      return json({ ok: true, channel: { name: "private", is_im: id === "D1", is_mpim: id === "G1" } });
    });
    const ctx = ctxFor(slackAdapter, { botToken: SLACK_TOKEN }, fetcher);
    const signal = AbortSignal.timeout(2_000);
    assert.equal(await slackAdapter.lookupName!(ctx, { user: "U1" }, signal), "fallback");
    for (const id of ["D1", "G1"]) assert.equal(await slackAdapter.lookupName!(ctx, { conversation: id }, signal), null);
  });

  it("builds a complete manifest with scopes, events, interactivity and request URLs without assistant_view", () => {
    assert.ok(Number.isInteger(SLACK_MANIFEST_VERSION) && SLACK_MANIFEST_VERSION >= 2);
    for (const scope of [
      "reactions:write", "assistant:write", "im:history", "im:read", "im:write",
      "mpim:history", "mpim:read", "channels:read", "groups:read", "users:read", "files:read", "files:write",
    ] as const) {
      assert.ok((SLACK_BOT_SCOPES as readonly string[]).includes(scope), `expected scope ${scope}`);
    }
    assert.ok(!(SLACK_BOT_SCOPES as readonly string[]).includes("chat:write.customize"));
    assert.ok(!(SLACK_BOT_SCOPES as readonly string[]).includes("commands"));
    for (const ev of [
      "app_mention", "message.im", "message.mpim", "message.channels", "message.groups",
      "app_uninstalled", "tokens_revoked",
    ] as const) {
      assert.ok((SLACK_BOT_EVENTS as readonly string[]).includes(ev), `expected event ${ev}`);
    }
    assert.ok(!(SLACK_BOT_EVENTS as readonly string[]).includes("assistant_thread_started"));
    assert.ok(!(SLACK_BOT_EVENTS as readonly string[]).includes("assistant_thread_context_changed"));

    const direct = slackManifest("https://run.example/v2/channels/c/inbound", "Support Agent");
    assert.equal(direct.display_information.name, "Support Agent");
    assert.equal(direct.features.bot_user.display_name, "Support Agent");
    assert.equal("assistant_view" in direct.features, false);
    assert.equal(direct.settings.interactivity.is_enabled, true);

    const blankName = slackManifest("https://run.example/v2/channels/c/inbound", "   ");
    assert.equal(blankName.display_information.name, "camelRun agent");
    assert.equal(blankName.features.bot_user.display_name, "camelRun agent");

    const url = new URL(slackManifestUrl("https://run.example/v2/channels/c/inbound", "Support"));
    const manifest = JSON.parse(url.searchParams.get("manifest_json")!);
    assert.equal(manifest.settings.event_subscriptions.request_url, "https://run.example/v2/channels/c/inbound");
    assert.equal(manifest.settings.interactivity.request_url, "https://run.example/v2/channels/c/inbound");
    assert.deepEqual(manifest.oauth_config.scopes.bot, [...SLACK_BOT_SCOPES]);
    assert.deepEqual(manifest.settings.event_subscriptions.bot_events, [...SLACK_BOT_EVENTS]);
  });

  it("parses x-oauth-scopes headers and computes missing required scopes", () => {
    assert.equal(parseSlackScopes(undefined), undefined);
    assert.equal(parseSlackScopes(null), undefined);
    assert.deepEqual(parseSlackScopes(""), []);
    assert.deepEqual(
      parseSlackScopes("chat:write, app_mentions:read  chat:write,users:read"),
      ["app_mentions:read", "chat:write", "users:read"],
    );
    assert.deepEqual(missingSlackScopes(undefined), []);
    assert.deepEqual(missingSlackScopes(SLACK_BOT_SCOPES), []);
    const partial = SLACK_BOT_SCOPES.filter(s => s !== "reactions:write" && s !== "mpim:history");
    assert.deepEqual(missingSlackScopes(partial), ["mpim:history", "reactions:write"]);
  });

  it("connects via auth.test, records granted/missing scopes from x-oauth-scopes, and rejects bad tokens", async () => {
    const fullHeader = SLACK_BOT_SCOPES.join(", ");
    const partialHeader = SLACK_BOT_SCOPES.filter(s => s !== "reactions:write").join(",");
    let scopeHeader: string | undefined = fullHeader;
    let authReply: unknown = { ok: true, user_id: "UBOT", user: "camel", team_id: "T1", team: "Acme", bot_id: "B1" };
    const { fetcher } = stubFetch(() =>
      json(authReply, scopeHeader !== undefined ? { headers: { "x-oauth-scopes": scopeHeader } } : {}),
    );
    const ctx = ctxFor(slackAdapter, { botToken: SLACK_TOKEN }, fetcher);

    const connected = await slackAdapter.connect(ctx, { url: "https://run.example/inbound", secret: SLACK_SECRET });
    assert.equal(connected.account.id, "UBOT");
    assert.equal(connected.account.username, "camel");
    assert.equal(connected.account.teamId, "T1");
    assert.equal(connected.account.team, "Acme");
    assert.equal(connected.account.manifestVersion, String(SLACK_MANIFEST_VERSION));
    assert.equal(connected.account.grantedScopes, [...SLACK_BOT_SCOPES].sort().join(","));
    assert.equal(connected.account.missingScopes, undefined);

    // Partial scopes do not block connect(); missingScopes is recorded and manifestVersion is not stamped.
    scopeHeader = partialHeader;
    const partial = await slackAdapter.connect(ctx, { url: "https://run.example/inbound", secret: SLACK_SECRET });
    assert.equal(partial.account.missingScopes, "reactions:write");
    assert.equal(partial.account.manifestVersion, undefined);

    // Partial scopes on a check with existing account.manifestVersion preserve the installed version.
    const partialExisting = await slackAdapter.connect(
      { ...ctx, account: { manifestVersion: "1" } },
      { url: "https://run.example/inbound", secret: SLACK_SECRET },
    );
    assert.equal(partialExisting.account.manifestVersion, "1");
    assert.equal(partialExisting.account.missingScopes, "reactions:write");

    // Absent header (e.g. stripped proxy or legacy stub) leaves grantedScopes/missingScopes/manifestVersion omitted.
    scopeHeader = undefined;
    const noHeader = await slackAdapter.connect(ctx, { url: "https://run.example/inbound", secret: SLACK_SECRET });
    assert.equal(noHeader.account.grantedScopes, undefined);
    assert.equal(noHeader.account.missingScopes, undefined);
    assert.equal(noHeader.account.manifestVersion, undefined);

    for (const error of ["invalid_auth", "token_revoked", "not_allowed_token_type"]) {
      authReply = { ok: false, error };
      await assert.rejects(
        slackAdapter.connect(ctx, { url: "https://run.example/inbound", secret: SLACK_SECRET }),
        (err: Error & { code?: string }) => err.code === "invalid_credentials" && err.message.includes(error),
      );
    }
    authReply = { ok: true, team_id: "T1" };
    await assert.rejects(
      slackAdapter.connect(ctx, { url: "https://run.example/inbound", secret: SLACK_SECRET }),
      (err: Error & { code?: string }) => err.code === "invalid_credentials" && err.message.includes("bot user"),
    );
  });

  it("computes setupStatus for complete, missing-scope, legacy-unknown and pending channels", () => {
    const base = { webhookUrl: "https://run.example/v2/channels/c/inbound", channelName: "Support" };
    const complete = slackAdapter.setupStatus!({
      ...base,
      status: "active",
      account: { manifestVersion: String(SLACK_MANIFEST_VERSION), grantedScopes: [...SLACK_BOT_SCOPES].sort().join(",") },
    });
    assert.equal(complete.manifestVersion, SLACK_MANIFEST_VERSION);
    assert.equal(complete.installedManifestVersion, SLACK_MANIFEST_VERSION);
    assert.deepEqual(complete.missingScopes, []);
    assert.equal(complete.permissionsUnknown, undefined);
    assert.equal(JSON.parse(complete.manifestJson!).display_information.name, "Support");

    const missing = slackAdapter.setupStatus!({
      ...base,
      status: "active",
      account: {
        manifestVersion: "1",
        grantedScopes: SLACK_BOT_SCOPES.filter(s => s !== "reactions:write").join(","),
      },
    });
    assert.equal(missing.installedManifestVersion, 1);
    assert.deepEqual(missing.missingScopes, ["reactions:write"]);
    assert.equal(missing.permissionsUnknown, undefined);

    const legacyActive = slackAdapter.setupStatus!({
      ...base,
      status: "active",
      account: { id: "UBOT", team: "Acme" },
    });
    assert.deepEqual(legacyActive.missingScopes, []);
    assert.equal(legacyActive.permissionsUnknown, true);

    const pending = slackAdapter.setupStatus!({
      ...base,
      status: "pending_credentials",
      account: {},
    });
    assert.equal(pending.permissionsUnknown, undefined);
    assert.deepEqual(pending.missingScopes, []);
  });

  it("telegram sends privately to the user's own chat, never the conversation asked in; replace edits the card", async () => {
    const { calls, fetcher } = stubFetch(() => json({ ok: true, result: { message_id: 77 } }));
    const ctx = ctxFor(telegramAdapter, { botToken: TG_TOKEN }, fetcher);
    assert.equal(telegramAdapter.manifest.capabilities.privateSend, "dm");
    const sent = await telegramAdapter.sendPrivate!(ctx, { conversation: "-100", meta: { chatType: "group" } }, "42", {
      type: "card", card: { text: "Connect", link: { label: "Open", url: OAUTH_URL }, actions: [{ id: "d", label: "Done", value: "inp:i:y" }] },
    });
    assert.equal(sent.ref, "42:77");
    const body = JSON.parse(calls[0]!.body);
    assert.equal(String(body.chat_id), "42");
    assert.deepEqual(body.reply_markup.inline_keyboard, [[{ text: "Open", url: OAUTH_URL }], [{ text: "Done", callback_data: "inp:i:y" }]], "the link verbatim, as a URL button");
    assert.ok(!body.text.includes("auth.example"), "not in the HTML text, where underscores become italics");
    await assert.rejects(telegramAdapter.sendPrivate!(ctx, { conversation: "-100" }, "bob@example", { type: "text", markdown: "x" }), /Not a Telegram user id/);
    const press = { id: "tg:1", kind: "action" as const, conversation: { id: "42", type: "dm" as const }, sender: { id: "42", isBot: false, verified: true }, mentionsBot: true, text: "", files: [], at: 0, action: { id: "cb1", value: "inp:i:y", messageRef: "42:77" } };
    await telegramAdapter.ackAction!(ctx, press, "Got it.");
    assert.equal(calls.at(-1)!.url.split("/").pop(), "answerCallbackQuery");
    await telegramAdapter.ackAction!(ctx, press, "Thanks, continuing.", { replace: true });
    const edit = JSON.parse(calls.at(-1)!.body);
    assert.equal(calls.at(-1)!.url.split("/").pop(), "editMessageText");
    assert.deepEqual([String(edit.chat_id), edit.message_id, edit.reply_markup], ["42", 77, undefined]);
    const beforeTell = calls.length;
    await telegramAdapter.ackAction!(ctx, press, "Press Done again.", { tell: true });
    assert.equal(calls.length, beforeTell + 1, "the card keeps its page and buttons");
    assert.deepEqual(JSON.parse(calls.at(-1)!.body), { callback_query_id: "cb1", text: "Press Done again.", show_alert: true });
    // A callback query too old to answer still gets its card replaced.
    const old = stubFetch(call => call.url.endsWith("/answerCallbackQuery")
      ? json({ ok: false, error_code: 400, description: "Bad Request: query is too old" }, { status: 400 })
      : json({ ok: true, result: true }));
    await telegramAdapter.ackAction!(ctxFor(telegramAdapter, { botToken: TG_TOKEN }, old.fetcher), press, "Sign-in cancelled.", { replace: true });
    assert.deepEqual(old.calls.map(call => call.url.split("/").pop()), ["answerCallbackQuery", "editMessageText"]);
  });
});

// ---- The private connect card, end to end in workerd (kept in this file so CI shards stay as they are) ----

/**
 * The private connect card: a run's URL-mode input (an MCP server's "open this page to sign in") reaches only the
 * person who asked. Slack gets chat.postEphemeral; the thread gets a neutral line; Done and Cancel answer it; a text
 * reply never does; nobody else may press. Adapters without a private send never show the URL in a group.
 * Against local fake Slack and Telegram APIs: timings are our code only.
 */

const ADMIN = "connect-card-admin";
const SECRET_URL = "https://auth.acme.example/oauth/authorize?state=st_9f8e7d6c5b4a&client_id=acme";
const URL_MARKERS = ["auth.acme.example", "st_9f8e7d6c5b4a"];

interface PlatformCall { path: string; body: any; raw: string; at: number }

test("channels: a URL-mode input becomes a private connect card", { timeout: 180_000 }, async t => {
  const calls: PlatformCall[] = [];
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
    const call: PlatformCall = { path, body, raw, at: Date.now() };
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
  const leaks = (list: PlatformCall[]) => list.filter(call => URL_MARKERS.some(marker => call.raw.includes(marker)));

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

  await t.test("slack: a Done that didn't go through keeps the card, tells only its person, and works when pressed again", async () => {
    await fixture("seed", { id: sl.id, seed: { runId: "run_b", agentId: "agent_slack", conversation: "C13", thread: "1700000033.000100", chatType: "channel", asker: "U1" } });
    await fixture("event", { id: sl.id, event: urlInput("inp_busy", "run_b", "agent_slack", sl.id) });
    await waitFor("line", () => calls.find(call => call.path === "/slack/api/chat.postMessage" && call.body.channel === "C13"));
    let before = calls.length;
    assert.equal((await press("U1", "inp:inp_busy:y", "busy1", "C13", "1700000033.000100")).status, 200);
    const told = await waitFor("told", () => calls.slice(before).find(call => call.path === "/slack/api/chat.postEphemeral"));
    assert.deepEqual(told.body, { channel: "C13", thread_ts: "1700000033.000100", user: "U1", text: "That didn't go through. Wait a minute, then press Done again." });
    await new Promise(resolve => setTimeout(resolve, 300));
    assert.deepEqual(calls.slice(before).filter(call => /\/hooks\/|postMessage|chat\.update/.test(call.path)), [], "the card isn't replaced and nothing is said in public");
    assert.equal((await fixture("state", { id: sl.id })).inputs.find((row: any) => row.input_id === "inp_busy").state, "pending");
    before = calls.length;
    assert.equal((await press("U1", "inp:inp_busy:y", "busy2", "C13", "1700000033.000100")).status, 200);
    const replaced = await waitFor("replaced", () => calls.slice(before).find(call => call.path === "/hooks/busy2"));
    assert.equal(replaced.body.text, "Thanks, continuing.");
    await waitFor("line edited", () => calls.slice(before).find(call => call.path === "/slack/api/chat.update" && /Account connected by Ada\./.test(call.body.text)));
  });

  await t.test("slack: a Done the agent can no longer take says so and how to start over", async () => {
    await fixture("seed", { id: sl.id, seed: { runId: "run_n", agentId: "agent_slack", conversation: "C14", thread: "1700000034.000100", chatType: "channel", asker: "U1" } });
    await fixture("event", { id: sl.id, event: urlInput("inp_gone", "run_n", "agent_slack", sl.id) });
    await waitFor("line", () => calls.find(call => call.path === "/slack/api/chat.postMessage" && call.body.channel === "C14"));
    const before = calls.length;
    assert.equal((await press("U1", "inp:inp_gone:y", "gone", "C14", "1700000034.000100")).status, 200);
    const replaced = await waitFor("replaced", () => calls.slice(before).find(call => call.path === "/hooks/gone"));
    assert.equal(replaced.body.text, "That didn't go through, and this sign-in is now closed. Ask again to get a new one.");
    assert.equal((await fixture("state", { id: sl.id })).inputs.find((row: any) => row.input_id === "inp_gone").state, "closed", "their next message starts over");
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
      const follow = await waitFor("follow-up", () => calls.slice(before).find(call => call.path === "/slack/api/chat.postMessage" && /couldn't be sent to them privately\. To try again, they can press Cancel here and ask again\./.test(call.body.text)));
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
    await waitFor("notice", () => calls.slice(before).find(call => call.path === "/slack/api/chat.update" && /may not have reached Ada\. If they have it, they can finish there and press Done\./.test(call.body.text)));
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
      assert.match(JSON.stringify(off.outbox), /couldn't be sent to them privately/);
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
    assert.match(notice.body.text, /the sign-in link can't be used here\. They can press Cancel to go on without it\./);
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
    // Another case's resumed run may post its Stop control ("Working on it…") in its own channel meanwhile.
    assert.deepEqual(calls.slice(before).filter(call => call.path === "/slack/api/chat.postMessage" && (call.body.channel === "D1" || /connect an account/.test(call.body.text))), []);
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
    const notice = state.outbox.map((row: any) => JSON.parse(row.body_json)).find((body: any) => body.op === "send");
    assert.equal(notice.part.markdown, "**Sign-in needed**\nAda needs to connect an account before the agent can continue, and that can't be done by email. "
      + "Please contact the team that runs this agent: they can cancel this request or help you another way. The agent won't read replies here until the request is closed.");
  });
});
