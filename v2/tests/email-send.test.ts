import assert from "node:assert/strict";
import { test } from "node:test";
import { emailConfigured, sendEmail, type EmailMessage } from "../worker/src/email/index.ts";
import { classifyEmailError } from "../worker/src/email/errors.ts";
import { memoryOutbox } from "../worker/src/email/outbox.ts";
import type { Env } from "../worker/src/types.ts";

const message: EmailMessage = {
  to: "recipient@example.com", subject: "test_subject", html: "<p>test_body</p>", text: "test_body", tag: "admin_test",
  headers: { "X-Case_ID": "123" }, replyTo: "reply@example.com",
};
const env = (values: Partial<Env>): Env => values as Env;

test("sendEmail forwards a structured message and returns the provider receipt", async () => {
  const calls: unknown[] = [];
  const binding = { send: async (mail: unknown) => { calls.push(mail); return { messageId: "receipt" }; } };
  const { tag: _tag, ...envelope } = message;
  for (const [sender, from] of [
    [undefined, { name: "camelRun", email: "no-reply@mail.camelai.com" }],
    ["Example Name <sender@example.com>", { name: "Example Name", email: "sender@example.com" }],
    ["sender@example.com", "sender@example.com"],
  ] as const) {
    const configured = env({ EMAIL: binding, EMAIL_FROM: sender });
    assert.equal(emailConfigured(configured), true);
    assert.deepEqual(await sendEmail(configured, message), { status: "sent", messageId: "receipt" });
    assert.deepEqual(calls.pop(), { ...envelope, from });
  }
  assert.deepEqual(await sendEmail(env({ EMAIL: { send: async () => ({}) } }), message),
    { status: "sent", messageId: "" });
});

test("fromName is sanitized for the binding and memory outbox and always uses the configured address", async t => {
  const outbox = env({ EMAIL_OUTBOX: "memory" });
  t.after(() => { memoryOutbox(outbox)!.length = 0; });
  for (const [input, expected] of [
    ["  A\r\n<d>a  \"' B\u0085 ", "Ada B"], [" <>\t", ""], ["🍐".repeat(70), "🍐".repeat(64)],
  ] as const) {
    let from: unknown;
    const configured = env({ EMAIL_FROM: "product@example.org", EMAIL: { send: async value => { from = (value as { from: unknown }).from; return {}; } } });
    const mail = { ...message, fromName: input };
    assert.equal((await sendEmail(configured, mail)).status, "sent");
    assert.deepEqual(from, expected ? { email: "product@example.org", name: expected } : "product@example.org");
    await sendEmail(outbox, mail);
    assert.equal(memoryOutbox(outbox)!.at(-1)?.fromName, expected || undefined);
  }
});

test("per-message from override uses its address for binding and outbox, preserves EMAIL_FROM for other mail, and rejects invalid from", async t => {
  const calls: unknown[] = [];
  const binding = { send: async (mail: unknown) => { calls.push(mail); return { messageId: "receipt" }; } };
  const outboxEnv = env({ EMAIL_OUTBOX: "memory" });
  const outbox = memoryOutbox(outboxEnv)!;
  outbox.length = 0;
  t.after(() => { outbox.length = 0; });

  const custom = { ...message, from: { name: "Miguel Salinas", email: "miguel@mail.camelai.com" } };
  assert.equal((await sendEmail(env({ EMAIL: binding }), custom)).status, "sent");
  assert.deepEqual((calls.pop() as { from: unknown }).from, { name: "Miguel Salinas", email: "miguel@mail.camelai.com" });

  const bare = { ...message, from: { email: "bare@mail.camelai.com" } };
  assert.equal((await sendEmail(env({ EMAIL: binding }), bare)).status, "sent");
  assert.equal((calls.pop() as { from: unknown }).from, "bare@mail.camelai.com");

  assert.equal((await sendEmail(outboxEnv, custom)).status, "sent");
  assert.equal((await sendEmail(outboxEnv, message)).status, "sent");
  assert.deepEqual(outbox.map(m => m.from), [
    { name: "Miguel Salinas", email: "miguel@mail.camelai.com" },
    { name: "camelRun", email: "no-reply@mail.camelai.com" },
  ]);

  const beforeOutbox = outbox.length;
  for (const badFrom of [
    null,
    "miguel@mail.camelai.com",
    { email: "bad" },
    { email: "a@b.com,c@d.com" },
    { email: "miguel@mail.camelai.com", name: "   " },
    { email: "miguel@mail.camelai.com", name: "Miguel\r\nSalinas" },
    { email: "miguel@mail.camelai.com", name: "Miguel <bad>" },
  ]) {
    const invalidMail = { ...message, from: badFrom as EmailMessage["from"] };
    assert.deepEqual(await sendEmail(env({ EMAIL: binding }), invalidMail),
      { status: "failed", error: "invalid_sender", retryable: false });
    assert.deepEqual(await sendEmail(outboxEnv, invalidMail),
      { status: "failed", error: "invalid_sender", retryable: false });
  }
  assert.equal(calls.length, 0);
  assert.equal(outbox.length, beforeOutbox);
});

test("configuration and sending ignore the memory outbox on production runtimes", async () => {
  for (const values of [{}, { EMAIL_OUTBOX: "off" }, { EMAIL_OUTBOX: "memory", STRIPE_MODE: "live" },
    { EMAIL_OUTBOX: "memory", CAMELFS_BACKEND: "cloudflare" }] as const) {
    assert.equal(emailConfigured(env(values)), false);
    assert.deepEqual(await sendEmail(env(values), message), { status: "not_configured" });
  }
  const production = env({ STRIPE_MODE: "live", EMAIL_OUTBOX: "memory", EMAIL: { send: async () => ({ messageId: "binding" }) } });
  assert.deepEqual(await sendEmail(production, message), { status: "sent", messageId: "binding" });
  assert.equal(memoryOutbox(production), undefined);
});

test("the memory outbox keeps the most recent 100 messages and bypasses the binding", async t => {
  t.mock.method(console, "log", () => {});
  const local = env({ EMAIL_OUTBOX: "memory", EMAIL: { send: async () => assert.fail("unexpected binding call") } });
  assert.ok(emailConfigured(env({ EMAIL_OUTBOX: "memory" })));
  const messages = memoryOutbox(local)!;
  t.after(() => { messages.length = 0; });
  for (let i = 0; i < 101; i++) {
    const result = await sendEmail(local, { ...message, text: String(i) });
    assert.equal(result.status, "sent");
    assert.equal(messages.at(-1)?.messageId, result.messageId);
  }
  assert.equal(messages.length, 100);
  assert.equal(messages[0].text, "1");
  assert.equal(messages.at(-1)?.text, "100");
  assert.equal(new Set(messages.map(m => m.messageId)).size, 100);
});

test("sendEmail rejects invalid mail before either transport runs", async () => {
  let calls = 0;
  const binding = { send: async () => { calls++; return { messageId: "receipt" }; } };
  for (const bad of ["", "sender", "<sender@example.com>", "a\r\nb <sender@example.com>", "a <b,c@example.com>"]) {
    assert.deepEqual(await sendEmail(env({ EMAIL: binding, EMAIL_FROM: bad }), message),
      { status: "failed", error: "invalid_sender", retryable: false });
  }
  const invalid: Partial<EmailMessage>[] = [
    { to: "" }, { to: "bad" }, { to: "a@example.com,b@example.com" }, { to: "a@example.com\n" },
    { replyTo: "a@example.com\r\n" }, { subject: "s\r\nBcc: x" },
    { headers: { "X-Test\nOther": "x" } }, { headers: { "X-Test": "a\rb" } }, { headers: { "X:Bad": "v" } },
  ];
  for (const fields of invalid) {
    assert.deepEqual(await sendEmail(env({ EMAIL: binding }), { ...message, ...fields }),
      { status: "failed", error: "invalid_message", retryable: false });
  }
  const local = env({ EMAIL_OUTBOX: "memory" });
  assert.equal((await sendEmail(local, { ...message, to: "" })).status, "failed");
  assert.deepEqual(memoryOutbox(local), []);
  assert.equal(calls, 0);
});

test("classifyEmailError distinguishes permanent failures from retryable failures without reflecting input", () => {
  for (const code of ["E_VALIDATION_ERROR", "E_CONTENT_TOO_LARGE", "E_HEADER_NOT_ALLOWED", "E_RECIPIENT_SUPPRESSED",
    "E_SENDER_DOMAIN_NOT_AVAILABLE", "E_SENDER_NOT_VERIFIED", "E_PERMISSION_DENIED"]) {
    assert.deepEqual(classifyEmailError({ code }), { status: "failed", error: code, retryable: false });
  }
  for (const code of ["E_RATE_LIMIT_EXCEEDED", "E_DAILY_LIMIT_EXCEEDED", "E_INTERNAL_SERVER_ERROR", "E_EMAIL_SENDING_NOT_READY"]) {
    assert.deepEqual(classifyEmailError(new Error(`${code}: ${message.to}`)), { status: "failed", error: code, retryable: true });
  }
  for (const [cause, error, retryable] of [
    [new Error("bad address"), "validation", false], [{ status: 403 }, "permission_denied", false],
    [new Error("message too large"), "message_too_large", false], [new TypeError("network error"), "network", true],
    [{ status: 503 }, "upstream_error", true], [{ code: message.to, message: message.to }, "unknown", true],
    [new TypeError("Incorrect type for field 'to'"), "validation", false],
    [new Error("send failed for user@example.invalid"), "unknown", true],
  ] as const) assert.deepEqual(classifyEmailError(cause), { status: "failed", error, retryable });
});

test("sendEmail logs only the tag, outcome, latency and error kind", async t => {
  const lines: string[] = [];
  t.mock.method(console, "log", (line: string) => lines.push(line));
  const failure = Object.assign(new Error(`${message.subject} ${message.text} ${message.to}`), { code: "E_VALIDATION_ERROR" });
  const configured = env({ EMAIL: { send: async () => { throw failure; } } });
  const result = await sendEmail(configured, message);
  assert.deepEqual(result, { status: "failed", error: "E_VALIDATION_ERROR", retryable: false });
  await sendEmail(configured, { ...message, tag: message.to });
  assert.equal(lines.length, 2);
  for (const [i, line] of lines.entries()) {
    const { latencyMs, ...fields } = JSON.parse(line);
    assert.ok(Number.isFinite(latencyMs) && latencyMs >= 0);
    assert.deepEqual(fields, { event: "email_send", tag: i === 0 ? message.tag : "unknown", result: "failed", error: "E_VALIDATION_ERROR" });
  }
});

test("sendEmail stops waiting at its deadline and honors caller cancellation", async t => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  let calls = 0;
  const configured = env({ EMAIL: { send: () => { calls++; return new Promise(() => {}); } } });
  const pending = sendEmail(configured, message);
  t.mock.timers.tick(10_000);
  assert.deepEqual(await pending, { status: "failed", error: "timeout", retryable: true });
  const controller = new AbortController();
  const aborted = sendEmail(configured, message, { signal: controller.signal });
  controller.abort();
  const expected = { status: "failed", error: "aborted", retryable: true };
  assert.deepEqual(await aborted, expected);
  assert.deepEqual(await sendEmail(configured, message, { signal: controller.signal }), expected);
  assert.equal(calls, 2);
});
