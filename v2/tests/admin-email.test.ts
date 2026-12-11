import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { fileURLToPath } from "node:url";
import { unstable_startWorker } from "wrangler";
import { ADMIN_TEST_SUBJECT, ADMIN_TEST_TEXT } from "../worker/src/email/admin-test.ts";

const adminKey = "admin-email-test";
const to = "recipient@example.com";

async function start(t: TestContext, vars: Record<string, string>, binding: boolean) {
  const dir = mkdtempSync(join(tmpdir(), "camelrun-admin-email-"));
  const config = join(dir, "wrangler.test.json");
  writeFileSync(config, JSON.stringify({
    name: "admin-email-test",
    main: fileURLToPath(new URL("../worker/src/index.ts", import.meta.url)),
    compatibility_date: "2026-11-05",
    compatibility_flags: ["nodejs_compat", "enhanced_error_serialization"],
    vars: { ADMIN_SECRET: adminKey, ...vars },
    send_email: binding ? [{ name: "EMAIL", allowed_sender_addresses: ["no-reply@mail.camelai.com"] }] : [],
  }));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const worker = await unstable_startWorker({
    config, dev: { persist: false, logLevel: "none", server: { hostname: "127.0.0.1", port: 0 }, inspector: false },
  });
  t.after(() => worker.dispose());
  const origin = (await worker.url).origin;
  return (method: string, path: string, body?: unknown, admin = true) =>
    fetch(`${origin}/v2/admin/email/${path}`, {
      method, headers: { "content-type": "application/json", ...(admin && { "x-admin-key": adminKey }) },
      body: body === undefined ? undefined : JSON.stringify(body), signal: AbortSignal.timeout(30_000),
    });
}

test("admin email requires an admin key, validates to, records one message and clears the outbox", { timeout: 120_000 }, async t => {
  const request = await start(t, { EMAIL_OUTBOX: "memory" }, true);
  assert.equal((await request("POST", "test", { to }, false)).status, 401);
  assert.equal((await request("GET", "outbox", undefined, false)).status, 401);
  for (const bad of [{}, { to: 1 }, { to: "a@example.com,b@example.com" }, { to: "a@example.com\r\n" }]) {
    const res = await request("POST", "test", bad);
    assert.equal(res.status, 400);
    assert.deepEqual(await res.json(), { error: { code: "invalid_email", message: "invalid_email" } });
  }
  const res = await request("POST", "test", { to });
  assert.equal(res.status, 200);
  const { status, messageId } = await res.json() as { status: string; messageId: string };
  assert.equal(status, "sent");
  assert.match(messageId, /^memory-/);
  assert.equal((await request("DELETE", "outbox", undefined, false)).status, 401);
  const outbox = await request("GET", "outbox");
  assert.equal(outbox.status, 200);
  assert.deepEqual(await outbox.json(), { messages: [{
    from: { name: "camelRun", email: "no-reply@mail.camelai.com" },
    to, tag: "admin_test", subject: ADMIN_TEST_SUBJECT, text: ADMIN_TEST_TEXT,
    html: `<p>${ADMIN_TEST_TEXT.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;")}</p>`, messageId,
  }] });
  assert.equal((await request("DELETE", "outbox")).status, 204);
  assert.deepEqual(await (await request("GET", "outbox")).json(), { messages: [] });
});

test("admin email without a transport returns 503 and has no outbox", { timeout: 120_000 }, async t => {
  const request = await start(t, {}, false);
  const res = await request("POST", "test", { to });
  assert.equal(res.status, 503);
  assert.deepEqual(await res.json(), { error: { code: "email_not_configured", message: "email_not_configured" } });
  for (const method of ["GET", "DELETE"]) assert.equal((await request(method, "outbox")).status, 404);
});

test("admin email reports a permanent sender error and ignores a production outbox", { timeout: 120_000 }, async t => {
  const request = await start(t, { STRIPE_MODE: "live", EMAIL_OUTBOX: "memory", EMAIL_FROM: "invalid" }, true);
  assert.equal((await request("GET", "outbox")).status, 404);
  const res = await request("POST", "test", { to });
  assert.equal(res.status, 502);
  assert.deepEqual(await res.json(), { error: { code: "email_send_failed", message: "invalid_sender", retryable: false } });
});
