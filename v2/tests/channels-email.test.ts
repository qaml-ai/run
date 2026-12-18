import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { emailAdapter, forwardingConfirmation, parseMail, readAuthenticationResults, senderVerified, newText } from "../worker/src/channels/adapters/email.ts";
import type { Ctx, RawRequest, SendError } from "../worker/src/channels/contract.ts";

describe("email adapter", () => {
  const raw = (headers: string[], body = "Hello agent\n\nOn Mon, Someone wrote:\n> quoted") =>
    new TextEncoder().encode([...headers, "Content-Type: text/plain; charset=utf-8", "", body].join("\r\n"));

  it("reads only the first Authentication-Results, and only from mx.cloudflare.net", () => {
    const good = readAuthenticationResults([
      { key: "authentication-results", value: "mx.cloudflare.net; spf=pass smtp.mailfrom=a@example.com; dkim=pass header.d=example.com; dmarc=pass" },
    ]);
    assert.equal(senderVerified(good, "a@example.com"), true);
    const forged = readAuthenticationResults([
      { key: "authentication-results", value: "evil.example; dmarc=pass" },
      { key: "authentication-results", value: "mx.cloudflare.net; dmarc=pass" },
    ]);
    assert.equal(forged.available, false, "a later Cloudflare-looking field is never searched");
    // SPF and DKIM both passing for another domain prove nothing about the From.
    const unaligned = readAuthenticationResults([{ key: "authentication-results", value: "mx.cloudflare.net; spf=pass smtp.mailfrom=x@attacker.example; dkim=pass header.d=attacker.example; dmarc=none" }]);
    assert.equal(senderVerified(unaligned, "ceo@victim.example"), false);
    const aligned = readAuthenticationResults([{ key: "authentication-results", value: "mx.cloudflare.net; spf=pass smtp.mailfrom=bounce@mail.victim.example; dkim=pass header.d=victim.example; dmarc=none" }]);
    assert.equal(senderVerified(aligned, "ceo@victim.example"), true);
  });

  it("parses a stored message, threads by headers, strips quoted history and drops automatic mail", async () => {
    const stored = new Map<string, Uint8Array>();
    stored.set("k1", raw([
      "Authentication-Results: mx.cloudflare.net; spf=pass smtp.mailfrom=maya@example.com; dkim=pass header.d=example.com; dmarc=pass",
      "From: Maya <maya@example.com>", "To: agent@agents.example", "Subject: Help", "Message-ID: <m2@example.com>",
      "In-Reply-To: <r1@agents.example>", "References: <root@example.com> <r1@agents.example>",
    ]));
    stored.set("k2", raw(["From: bot@example.com", "Auto-Submitted: auto-replied", "Subject: Out of office", "Message-ID: <x@example.com>"]));
    const ctx = { settings: { address: "agent@agents.example" }, account: {}, log: () => {}, stored: async (key: string) => stored.get(key) ?? null } as unknown as Ctx;
    const request = (key: string): RawRequest => ({ transport: "email", method: "EMAIL", url: "mailto:agent@agents.example", headers: { "x-envelope-to": "agent@agents.example" }, body: "", storedKey: key });
    const { events } = await emailAdapter.parse(ctx, request("k1"));
    const event = events[0]!;
    assert.equal(event.id, "mail:agent@agents.example:m2@example.com");
    assert.equal(event.conversation.id, "root@example.com", "the thread is its root Message-ID");
    assert.equal(event.sender.verified, true);
    assert.equal(event.text, "Subject: Help\n\nHello agent");
    assert.equal(event.runTitle, "Help");
    stored.set("no-subject", raw(["From: maya@example.com", "Message-ID: <m3@example.com>"]));
    assert.equal((await emailAdapter.parse(ctx, request("no-subject"))).events[0]!.runTitle, "Hello agent");
    assert.equal(event.meta!.references, "root@example.com r1@agents.example m2@example.com");
    assert.deepEqual((await emailAdapter.parse(ctx, request("k2"))).events, []);
    assert.equal(await emailAdapter.verify(ctx, { ...request("k1"), transport: "webhook" }, ""), false, "an HTTP request is never an email");
    assert.equal(newText("a\n> b\nc"), "a\nc");
  });

  it("recognises a verified Gmail forwarding confirmation, logs its code and address, and runs no turn (#1420)", async () => {
    const gmail = (auth: string | null, subject = "(#123456789) Gmail Forwarding Confirmation - Receive Mail from Maya.Ross@gmail.com", body?: string) => raw([
      ...(auth ? [`Authentication-Results: mx.cloudflare.net; ${auth}`] : []),
      "From: Gmail Team <forwarding-noreply@google.com>", "To: agent@agents.example", `Subject: ${subject}`,
      "Message-ID: <fwd-1@google.com>",
    ], body ?? [
      "maya.ross@gmail.com has requested to automatically forward mail to your email address agent@agents.example.",
      "Confirmation code: 123456789",
      "To allow maya.ross@gmail.com to automatically forward mail to your address, please click the link below to confirm the request:",
      "https://mail-settings.google.com/mail/vf-%5Bexample%5D",
    ].join("\n"));
    const passing = "spf=pass smtp.mailfrom=forwarding-noreply@google.com; dkim=pass header.d=google.com; dmarc=pass header.from=google.com";
    const stored = new Map<string, Uint8Array>([
      ["ok", gmail(passing)],
      ["no-auth", gmail(null)],
      ["dmarc-fail", gmail("spf=fail smtp.mailfrom=x@attacker.example; dkim=none; dmarc=fail header.from=google.com")],
      ["body-code", gmail(passing, "Gmail Forwarding Confirmation", "Confirmation code: 987654321\nhttps://evil.example/phish")],
    ]);
    const logged: { event: string; fields?: Record<string, unknown> }[] = [];
    const ctx = { settings: { address: "agent@agents.example" }, account: {}, log: (event: string, fields?: Record<string, unknown>) => logged.push({ event, fields }), stored: async (key: string) => stored.get(key) ?? null } as unknown as Ctx;
    const request = (key: string): RawRequest => ({ transport: "email", method: "EMAIL", url: "mailto:agent@agents.example", headers: { "x-envelope-to": "agent@agents.example" }, body: "", storedKey: key });

    assert.deepEqual((await emailAdapter.parse(ctx, request("ok"))).events, [], "no turn: an agent never sees it");
    assert.deepEqual(logged.pop(), { event: "forwarding_confirmation", fields: { provider: "gmail", address: "maya.ross@gmail.com", code: "123456789" } });

    // Only the numeric code is read from the body, never a link.
    assert.deepEqual((await emailAdapter.parse(ctx, request("body-code"))).events, []);
    assert.deepEqual(logged.pop(), { event: "forwarding_confirmation", fields: { provider: "gmail", code: "987654321" } });

    // A mail that only looks like Google's takes the normal path: an unverified message, which the access check
    // then refuses on every channel that isn't open to anyone.
    for (const key of ["no-auth", "dmarc-fail"]) {
      logged.length = 0;
      const { events } = await emailAdapter.parse(ctx, request(key));
      assert.equal(events.length, 1, key);
      assert.equal(events[0]!.sender.verified, false, key);
      assert.ok(!logged.some(entry => entry.event === "forwarding_confirmation"), key);
    }
  });

  it("forwardingConfirmation: only from forwarding-noreply@google.com with DMARC passing for google.com", async () => {
    const message = await parseMail(raw(["From: forwarding-noreply@google.com", "Subject: (#111222333) Gmail Forwarding Confirmation - Receive Mail from a@gmail.com"]));
    const verdict = (value: string) => readAuthenticationResults([{ key: "authentication-results", value: `mx.cloudflare.net; ${value}` }]);
    assert.deepEqual(forwardingConfirmation(message, "forwarding-noreply@google.com", verdict("dmarc=pass header.from=google.com")), { provider: "gmail", address: "a@gmail.com", code: "111222333" });
    assert.equal(forwardingConfirmation(message, "forwarding-noreply@google.com", verdict("dmarc=pass header.from=attacker.example")), undefined);
    // SPF and DKIM alone are not enough here: DMARC must pass.
    assert.equal(forwardingConfirmation(message, "forwarding-noreply@google.com", verdict("spf=pass smtp.mailfrom=forwarding-noreply@google.com; dkim=pass header.d=google.com; dmarc=none")), undefined);
    assert.equal(forwardingConfirmation(message, "someone@google.com", verdict("dmarc=pass header.from=google.com")), undefined);
    assert.equal(forwardingConfirmation(message, "forwarding-noreply@google.com", readAuthenticationResults([{ key: "authentication-results", value: "evil.example; dmarc=pass" }])), undefined);
  });

  it("replies with In-Reply-To and References, records the Message-ID it got, and maps send errors", async () => {
    const sent: unknown[] = [];
    let fail: { code?: string } | null = null;
    const ctx = {
      settings: { address: "agent@agents.example", fromName: "Support" }, account: {}, log: () => {},
      sendEmail: async (message: unknown) => {
        if (fail) throw Object.assign(new Error("boom"), fail);
        sent.push(message);
        return { messageId: "<cf-1@agents.example>" };
      },
    } as unknown as Ctx;
    const to = { conversation: "root@example.com", meta: { replyTo: "maya@example.com", subject: "Help", lastMessageId: "m2@example.com", references: "root@example.com m2@example.com" } };
    const result = await emailAdapter.send(ctx, to, { type: "file", file: { name: "a.txt", contentType: "text/plain", data: new TextEncoder().encode("x") }, caption: "Here" });
    const message = sent[0] as { to: string; subject: string; headers: Record<string, string>; attachments: unknown[]; from: unknown };
    assert.equal(message.to, "maya@example.com");
    assert.equal(message.subject, "Re: Help");
    assert.equal(message.headers["In-Reply-To"], "<m2@example.com>");
    assert.equal(message.headers.References, "<root@example.com> <m2@example.com>");
    assert.equal(message.headers["Auto-Submitted"], "auto-replied");
    assert.equal(message.attachments.length, 1);
    assert.deepEqual(message.from, { email: "agent@agents.example", name: "Support" });
    assert.equal(result.ref, "cf-1@agents.example");
    assert.equal(result.meta!.aliases, "cf-1@agents.example");
    fail = { code: "E_RECIPIENT_SUPPRESSED" };
    await assert.rejects(emailAdapter.send(ctx, to, { type: "text", markdown: "x" }), (error: SendError) => error.permanent);
    fail = { code: "E_RATE_LIMIT_EXCEEDED" };
    await assert.rejects(emailAdapter.send(ctx, to, { type: "text", markdown: "x" }), (error: SendError) => !error.permanent && error.retryAfterMs === 60_000);
    fail = {};
    await assert.rejects(emailAdapter.send(ctx, to, { type: "text", markdown: "x" }), (error: SendError) => error.uncertain);
    assert.equal(emailAdapter.manifest.capabilities.idempotentSend, false, "Cloudflare sets the Message-ID: a re-send is a second email");
  });
});

