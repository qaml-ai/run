import assert from "node:assert/strict";
import { createHmac } from "node:crypto";
import { describe, it } from "node:test";
import { slackAdapter, slackInternals, slackManifestUrl } from "../worker/src/channels/adapters/slack.ts";
import { createEgressFetch } from "../worker/src/channels/egress.ts";
import type { ChannelAdapter, Ctx, RawRequest } from "../worker/src/channels/contract.ts";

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
    assert.equal(slackInternals.parseEventCallback({ type: "event_callback", event: { type: "message", channel: "C1", user: "U2", ts: "1.2", text: "chatter" } }, account), null);
    assert.equal(slackInternals.parseEventCallback({ type: "event_callback", event: { type: "message", channel: "C1", user: "UBOT", bot_id: "B1", ts: "1.3", text: "me" } }, account), null);
    const form = `payload=${encodeURIComponent(JSON.stringify({ type: "block_actions", trigger_id: "tr1", user: { id: "U1", team_id: "T1" }, channel: { id: "C1" }, message: { ts: "1700.0009", thread_ts: "1700.0001" }, actions: [{ action_id: "camelrun_0", value: "inp:inp_h_1:y" }] }))}`;
    const parsed = await slackAdapter.parse({ account } as unknown as Ctx, { ...sign(form), headers: { "content-type": "application/x-www-form-urlencoded" } });
    assert.equal(parsed.events[0]!.kind, "action");
    assert.equal(parsed.events[0]!.action!.value, "inp:inp_h_1:y");
    const handshake = await slackAdapter.parse({ account } as unknown as Ctx, sign(JSON.stringify({ type: "url_verification", challenge: "c1" })));
    assert.deepEqual(JSON.parse(handshake.respond!.body!), { challenge: "c1" });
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

  it("builds a manifest link with the scopes, events and request URLs", () => {
    const url = new URL(slackManifestUrl("https://run.example/v2/channels/c/inbound", "Support"));
    const manifest = JSON.parse(url.searchParams.get("manifest_json")!);
    assert.equal(manifest.settings.event_subscriptions.request_url, "https://run.example/v2/channels/c/inbound");
    assert.equal(manifest.settings.interactivity.request_url, "https://run.example/v2/channels/c/inbound");
    assert.ok(manifest.oauth_config.scopes.bot.includes("assistant:write"));
    assert.ok(manifest.oauth_config.scopes.bot.includes("channels:read"));
    assert.ok(manifest.oauth_config.scopes.bot.includes("groups:read"));
    assert.ok(manifest.settings.event_subscriptions.bot_events.includes("app_mention"));
  });
});

