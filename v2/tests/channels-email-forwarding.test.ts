import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { unstable_startWorker } from "wrangler";

/**
 * #1420 end to end in workerd: Gmail's forwarding confirmation, mailed to an email channel's address, lands in the
 * channel's event log with its code and address, starts no run and gets no reply. A look-alike that isn't verified
 * for google.com takes the normal path (refused by the owner-only access check).
 */

const ADMIN = "channels-email-forwarding-admin";

test("email channel: a Gmail forwarding confirmation reaches the event log, never an agent", { timeout: 120_000 }, async t => {
  const dir = mkdtempSync(join(tmpdir(), "camelrun-email-forwarding-"));
  const config = join(dir, "wrangler.json");
  writeFileSync(config, JSON.stringify({
    name: "channels-email-forwarding",
    main: fileURLToPath(new URL("../worker/src/index.ts", import.meta.url)),
    compatibility_date: "2026-11-05",
    compatibility_flags: ["nodejs_compat", "enhanced_error_serialization"],
    vars: {
      ADMIN_SECRET: ADMIN,
      VAULT_SECRET: "email-forwarding-e2e-vault-secret-32b",
      DEFAULT_MODEL: "mock/echo",
      CHANNEL_PUBLIC_URL: "https://run.example",
      CHANNEL_EMAIL_DOMAIN: "agents.example",
    },
    r2_buckets: [{ binding: "MEDIA_BUCKET", bucket_name: "media" }],
    send_email: [{ name: "CHANNEL_EMAIL" }],
    durable_objects: { bindings: [
      { name: "TENANT_DO", class_name: "TenantDO" }, { name: "SIGNUP_GUARD_DO", class_name: "SignupGuardDO" },
      { name: "AGENT_DO", class_name: "AgentDO" }, { name: "CHANNEL_DO", class_name: "ChannelDO" },
      { name: "VOICE_CALL_DO", class_name: "VoiceCallDO" },
    ], code_update_strategy: { mode: "deferred", max_delay: 86400 } },
    migrations: [{ tag: "v1", new_sqlite_classes: ["SignupGuardDO", "TenantDO", "AgentDO", "ChannelDO", "VoiceCallDO"] }],
  }));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const worker = await unstable_startWorker({
    config,
    dev: { persist: false, logLevel: "none", server: { hostname: "127.0.0.1", port: 0 }, inspector: false },
  });
  t.after(() => worker.dispose());
  const origin = (await worker.url).origin;

  const request = async (path: string, method = "GET", body?: unknown, headers: Record<string, string> = {}) =>
    fetch(`${origin}${path}`, {
      method,
      headers: { "content-type": "application/json", ...headers },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      signal: AbortSignal.timeout(30_000),
    });
  const json = async (response: Response, status = 200): Promise<any> => {
    assert.equal(response.status, status, await response.clone().text());
    return response.json();
  };
  const waitFor = async <T>(what: string, probe: () => Promise<T | undefined | false>, ms = 15_000): Promise<T> => {
    const until = Date.now() + ms;
    for (;;) {
      const value = await probe();
      if (value) return value;
      if (Date.now() > until) throw new Error(`Timed out waiting for ${what}`);
      await new Promise(resolve => setTimeout(resolve, 100));
    }
  };

  const tenant = await json(await request("/v2/tenants", "POST", { name: "Email forwarding", initialCreditsUsd: 5 }, { "X-Admin-Key": ADMIN }), 201);
  const auth = { Authorization: `Bearer ${tenant.apiKey}` };
  await json(await request("/v2/definitions/inbox", "PUT", { model: "mock/echo", instructions: "Answer." }, auth));
  // Owner-only (the console's "Only me"): Google is never the paired owner.
  const email = await json(await request("/v2/channels", "POST", { kind: "email", definition: "inbox", access: { mode: "owner" } }, auth), 201);
  assert.equal(email.access.mode, "owner");
  const events = async () => (await json(await request(`/v2/channels/${email.id}/events?limit=200`, "GET", undefined, auth))).events as any[];

  const confirmation = (id: string, auth: string | null) => [
    ...(auth ? [`Authentication-Results: mx.cloudflare.net; ${auth}`] : []),
    "From: Gmail Team <forwarding-noreply@google.com>", `To: ${email.address}`,
    "Subject: (#424242424) Gmail Forwarding Confirmation - Receive Mail from maya@gmail.com",
    `Message-ID: <${id}>`, "Content-Type: text/plain; charset=utf-8", "",
    `maya@gmail.com has requested to automatically forward mail to your email address ${email.address}.`,
    "Confirmation code: 424242424", "", "https://mail-settings.google.com/mail/vf-example", "",
  ].join("\r\n");
  const deliver = (raw: string) =>
    fetch(`${origin}/cdn-cgi/local/email?from=${encodeURIComponent("forwarding-noreply@google.com")}&to=${encodeURIComponent(email.address)}`, { method: "POST", body: raw });

  // A look-alike without Cloudflare's DMARC pass for google.com: the normal path, refused by access.
  const forged = await deliver(confirmation("forged-1@google.com", "spf=fail smtp.mailfrom=x@attacker.example; dkim=none; dmarc=fail header.from=google.com"));
  assert.ok(forged.status < 500, `local email endpoint: ${forged.status} ${await forged.clone().text()}`);
  await waitFor("forged mail refused", async () => (await events()).some(e => e.outcome === "access_denied"));
  assert.ok(!(await events()).some(e => e.outcome === "forwarding_confirmation"), "a forged confirmation is never shown as one");

  const real = await deliver(confirmation("real-1@google.com", "spf=pass smtp.mailfrom=forwarding-noreply@google.com; dkim=pass header.d=google.com; dmarc=pass header.from=google.com"));
  assert.ok(real.status < 500);
  const row = await waitFor("confirmation logged", async () => (await events()).find(e => e.outcome === "forwarding_confirmation"));
  assert.equal(row.type, "adapter");
  assert.deepEqual(JSON.parse(row.detail), { provider: "gmail", address: "maya@gmail.com", code: "424242424" });
  assert.ok(!row.detail.includes("http"), "never a link from the mail");

  // No turn, no reply: nothing past the adapter row for it, and no agent was made for the channel.
  await new Promise(resolve => setTimeout(resolve, 500));
  const log = await events();
  assert.equal(log.filter(e => e.outcome === "received").length, 1, "only the forged mail was received");
  assert.ok(!log.some(e => e.outcome === "run_started" || e.type === "outbound"), JSON.stringify(log));
  const agents = await json(await request("/v2/agents", "GET", undefined, auth));
  assert.equal(agents.agents.length, 0, JSON.stringify(agents));

  // Inbound emails with >100 References IDs stay below SQLite's bound-parameter limit and still thread by known alias.
  const sender = "maya@example.com";
  const threaded = await json(await request("/v2/channels", "POST", { kind: "email", definition: "inbox", access: { allow: [sender] } }, auth), 201);
  const deliverTo = (raw: string) =>
    fetch(`${origin}/cdn-cgi/local/email?from=${encodeURIComponent(sender)}&to=${encodeURIComponent(threaded.address)}`, { method: "POST", body: raw });
  const threadedEvents = async () => (await json(await request(`/v2/channels/${threaded.id}/events?limit=200`, "GET", undefined, auth))).events as any[];
  const deliverAndCheck = async (messageId: string, extraHeaders: string[] = []) => {
    const res = await deliverTo([
      "Authentication-Results: mx.cloudflare.net; spf=pass smtp.mailfrom=maya@example.com; dkim=pass header.d=example.com; dmarc=pass",
      `From: Maya <${sender}>`, `To: ${threaded.address}`, "Subject: Long thread", `Message-ID: <${messageId}>`,
      ...extraHeaders, "Content-Type: text/plain; charset=utf-8", "", "Hello", "",
    ].join("\r\n"));
    assert.ok(res.status < 500, await res.text());
  };
  await deliverAndCheck("root-120@example.com");
  await waitFor("initial threaded email run_started", async () => (await threadedEvents()).some(e => e.outcome === "run_started"));
  const refs120 = [...Array.from({ length: 119 }, (_, i) => `<pad-${i}@example.com>`), "<root-120@example.com>"].join(" ");
  await deliverAndCheck("reply-120@example.com", [`References: ${refs120}`]);
  const startedRows = await waitFor("120-ref reply run_started", async () => {
    const rows = (await threadedEvents()).filter(e => e.outcome === "run_started");
    return rows.length === 2 ? rows : false;
  });
  assert.deepEqual(startedRows.map(e => e.conversation), ["root-120@example.com", "root-120@example.com"]);
});
