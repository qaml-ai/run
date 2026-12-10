import assert from "node:assert/strict";
import { createHmac } from "node:crypto";
import { describe, it } from "node:test";
import {
  missingSlackScopes, parseSlackScopes, SLACK_BOT_EVENTS, SLACK_BOT_SCOPES, SLACK_MANIFEST_VERSION,
  slackAdapter, slackInternals, slackManifest, slackManifestUrl,
} from "../worker/src/channels/adapters/slack.ts";
import { telegramAdapter } from "../worker/src/channels/adapters/telegram.ts";
import { createEgressFetch } from "../worker/src/channels/egress.ts";
import type { ChannelAdapter, Ctx, RawRequest } from "../worker/src/channels/contract.ts";

const TG_TOKEN = "123456:AAbbCCddEEffGGhhIIjjKKllMMnnOOppQQ";
const SLACK_TOKEN = "xoxb-1111-2222-abcdefghijkl";
const SLACK_SECRET = "0123456789abcdef0123456789abcdef";
const OAUTH_URL = "https://auth.example/authorize?state=st_1&client_id=acme&redirect_uri=https%3A%2F%2Fa.example%2Fcb";

type Call = { url: string; method: string; headers: Headers; body: string };

/** A stub platform: records every request (after the egress gateway substituted secrets) and answers from `reply`. */
function stubFetch(reply: (call: Call) => Response | Promise<Response>) {
  const calls: Call[] = [];
  const fetcher = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const request = new Request(input, init);
    const call = { url: request.url, method: request.method, headers: request.headers, body: request.body ? await request.text() : "" };
    calls.push(call);
    return reply(call);
  }) as typeof fetch;
  return { calls, fetcher };
}

function ctxFor(adapter: ChannelAdapter, secrets: Record<string, string>, fetcher: typeof fetch, extra: Partial<Ctx> = {}): Ctx {
  return {
    channelId: "ch_t.1",
    settings: {},
    account: {},
    secret: name => `{{secret.${name}}}`,
    fetch: createEgressFetch({ manifest: adapter.manifest, secrets, fetcher }),
    log: () => {},
    ...extra,
  };
}

const json = (body: unknown, init: ResponseInit = {}) =>
  new Response(JSON.stringify(body), { ...init, headers: { "content-type": "application/json", ...(init.headers ?? {}) } });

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
    // A callback query too old to answer still gets its card replaced.
    const old = stubFetch(call => call.url.endsWith("/answerCallbackQuery")
      ? json({ ok: false, error_code: 400, description: "Bad Request: query is too old" }, { status: 400 })
      : json({ ok: true, result: true }));
    await telegramAdapter.ackAction!(ctxFor(telegramAdapter, { botToken: TG_TOKEN }, old.fetcher), press, "Sign-in cancelled.", { replace: true });
    assert.deepEqual(old.calls.map(call => call.url.split("/").pop()), ["answerCallbackQuery", "editMessageText"]);
  });
});
