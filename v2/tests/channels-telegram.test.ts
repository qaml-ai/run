import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { telegramAdapter, telegramInternals } from "../worker/src/channels/adapters/telegram.ts";
import { createEgressFetch } from "../worker/src/channels/egress.ts";
import { SendError, type ChannelAdapter, type Ctx, type RawRequest } from "../worker/src/channels/contract.ts";
import { pairingCodeIn } from "../worker/src/channels/channel-do-pure.ts";

const TG_TOKEN = "123456:AAbbCCddEEffGGhhIIjjKKllMMnnOOppQQ";
const SLACK_TOKEN = "xoxb-1111-2222-abcdefghijkl";
const SLACK_SECRET = "0123456789abcdef0123456789abcdef";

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

describe("telegram adapter", () => {
  const account = { id: "999", username: "camel_test_bot" };
  it("parses messages, photos, commands, mentions and button presses", () => {
    const dm = telegramInternals.parseUpdate({
      update_id: 7,
      message: { message_id: 3, date: 1, chat: { id: 42, type: "private" }, from: { id: 42, username: "maya", first_name: "Maya" }, text: "/start abc123XYZ", photo: [{ file_id: "small" }, { file_id: "big", file_size: 10 }] },
    }, account)!;
    assert.equal(dm.id, "tg:7");
    assert.equal(dm.kind, "command");
    assert.deepEqual(dm.command, { name: "start", arg: "abc123XYZ" });
    assert.equal(dm.mentionsBot, true);
    assert.deepEqual(dm.files.map(f => f.ref), ["big"]);
    assert.equal(pairingCodeIn(dm), "abc123XYZ");
    const group = telegramInternals.parseUpdate({
      update_id: 8,
      message: { message_id: 4, chat: { id: -5, type: "supergroup", title: "Ops" }, from: { id: 42 }, text: "hey all", is_topic_message: true, message_thread_id: 11 },
    }, account)!;
    assert.equal(group.mentionsBot, false);
    assert.deepEqual(group.thread, { id: "11", isNew: false });
    const mention = telegramInternals.parseUpdate({ update_id: 9, message: { message_id: 5, chat: { id: -5, type: "group" }, from: { id: 42 }, text: "@camel_test_bot status?" } }, account)!;
    assert.equal(mention.mentionsBot, true);
    assert.equal(mention.text, "status?");
    const press = telegramInternals.parseUpdate({ update_id: 10, callback_query: { id: "cb1", data: "inp:inp_h_1:y", from: { id: 42 }, message: { message_id: 6, chat: { id: 42, type: "private" } } } }, account)!;
    assert.equal(press.kind, "action");
    assert.deepEqual(press.action, { id: "cb1", value: "inp:inp_h_1:y", messageRef: "42:6" });
  });

  it("verifies secret_token in constant time and registers its webhook on connect", async () => {
    const req = (token: string): RawRequest => ({ transport: "webhook", method: "POST", url: "https://x", headers: { "x-telegram-bot-api-secret-token": token }, body: "{}" });
    assert.equal(await telegramAdapter.verify({} as Ctx, req("s3cret"), "s3cret"), true);
    assert.equal(await telegramAdapter.verify({} as Ctx, req("nope"), "s3cret"), false);
    assert.equal(await telegramAdapter.verify({} as Ctx, req(""), ""), false);
    const { calls, fetcher } = stubFetch(call => call.url.endsWith("/getMe")
      ? json({ ok: true, result: { id: 999, is_bot: true, username: "camel_test_bot" } })
      : json({ ok: true, result: true }));
    const out = await telegramAdapter.connect(ctxFor(telegramAdapter, { botToken: TG_TOKEN }, fetcher), { url: "https://run.example/v2/channels/c/inbound", secret: "s3cret" });
    assert.deepEqual(out.account, { id: "999", username: "camel_test_bot" });
    const setWebhook = JSON.parse(calls[1]!.body);
    assert.equal(setWebhook.secret_token, "s3cret");
    assert.deepEqual(setWebhook.allowed_updates, ["message", "callback_query"]);
  });

  it("maps 429 retry_after, 401 and a dropped connection to the core's send errors", async () => {
    const answers: Array<() => Response | Promise<Response>> = [
      () => json({ ok: false, error_code: 429, description: "Too Many Requests", parameters: { retry_after: 3 } }, { status: 429 }),
      () => json({ ok: false, error_code: 401, description: "Unauthorized" }, { status: 401 }),
      () => { throw new TypeError("connection reset"); },
      () => json({ ok: false, error_code: 403, description: "Forbidden: bot was blocked by the user" }, { status: 403 }),
    ];
    const { fetcher } = stubFetch(() => answers.shift()!());
    const ctx = ctxFor(telegramAdapter, { botToken: TG_TOKEN }, fetcher);
    const to = { conversation: "42" };
    await assert.rejects(telegramAdapter.send(ctx, to, { type: "text", markdown: "hi" }), (error: SendError) => error.retryAfterMs === 3000 && !error.permanent);
    await assert.rejects(telegramAdapter.send(ctx, to, { type: "text", markdown: "hi" }), (error: SendError) => error.code === "credential_revoked");
    await assert.rejects(telegramAdapter.send(ctx, to, { type: "text", markdown: "hi" }), (error: SendError) => error.uncertain && !error.permanent);
    await assert.rejects(telegramAdapter.send(ctx, to, { type: "text", markdown: "hi" }), (error: SendError) => error.permanent);
  });

  it("sends HTML with inline buttons, streams drafts only in DMs, and downloads only from its file host", async () => {
    const { calls, fetcher } = stubFetch(call => {
      if (call.url.endsWith("/getFile")) return json({ ok: true, result: { file_path: "photos/a.jpg", file_size: 3 } });
      if (call.url.includes("/file/bot")) return new Response(new Uint8Array([1, 2, 3]));
      return json({ ok: true, result: { message_id: 77 } });
    });
    const ctx = ctxFor(telegramAdapter, { botToken: TG_TOKEN }, fetcher);
    const sent = await telegramAdapter.send(ctx, { conversation: "42" }, {
      type: "card", card: { title: "Question", text: "Ship it?", actions: [{ id: "a", label: "yes", value: "inp:i:o0" }] },
    });
    assert.equal(sent.ref, "42:77");
    const body = JSON.parse(calls[0]!.body);
    assert.equal(body.parse_mode, "HTML");
    assert.deepEqual(body.reply_markup.inline_keyboard, [[{ text: "yes", callback_data: "inp:i:o0" }]]);
    assert.equal(await telegramAdapter.stream!.start(ctx, { conversation: "-5", meta: { chatType: "group" } }, "x"), null);
    const draft = await telegramAdapter.stream!.start(ctx, { conversation: "42", meta: { chatType: "dm" } }, "Hel");
    assert.ok(draft && Number(draft.ref) > 0);
    assert.ok(calls.at(-1)!.url.endsWith("/sendMessageDraft"));
    const ended = await telegramAdapter.stream!.end(ctx, { conversation: "42" }, draft!.ref, { delta: "lo", full: "Hello" });
    assert.equal(ended.sendFinal, true, "a draft is not a message: the core sends the reply");
    const file = await telegramAdapter.fetchFile(ctx, "big");
    assert.deepEqual(new Uint8Array(await file.arrayBuffer()), new Uint8Array([1, 2, 3]));
    assert.equal(new URL(calls.at(-1)!.url).host, "api.telegram.org");
    assert.equal(telegramAdapter.pairLink!(account, "abc"), "https://t.me/camel_test_bot?start=abc");
  });
});

