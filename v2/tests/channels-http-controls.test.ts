import assert from "node:assert/strict";
import { createHmac, randomBytes, randomUUID } from "node:crypto";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { unstable_startWorker } from "wrangler";
import type { ChannelLogEvent } from "../worker/src/channels/channel-do.ts";
import type { ChannelView } from "../worker/src/tenant-do.ts";

type ErrorBody = { error: { code: string; message: string } };
const newSecret = () => randomBytes(32).toString("base64url");

test("HTTP channel controls in workerd", { timeout: 120_000 }, async t => {
  const dir = mkdtempSync(join(tmpdir(), "camelrun-channels-http-controls-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const config = join(dir, "wrangler.json");
  const admin = newSecret();
  const classes = { TENANT_DO: "TenantDO", AGENT_DO: "AgentDO", CHANNEL_DO: "ChannelDO", SIGNUP_GUARD_DO: "SignupGuardDO", VOICE_CALL_DO: "VoiceCallDO" };
  writeFileSync(config, JSON.stringify({
    name: "channels-http-controls",
    main: fileURLToPath(new URL("./fixtures/channels-http-controls-worker.ts", import.meta.url)),
    compatibility_date: "2026-03-01", compatibility_flags: ["nodejs_compat", "enhanced_error_serialization"],
    vars: { ADMIN_SECRET: admin, VAULT_SECRET: newSecret(), DEFAULT_MODEL: "mock/echo", CHANNEL_EMAIL_DOMAIN: "agents.example, mail.example" },
    send_email: [{ name: "CHANNEL_EMAIL" }],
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
  const request = async <T>(path: string, method = "GET", body?: unknown, headers = auth, status = 200): Promise<T> => {
    const response = await fetch(origin + path, {
      method, headers: { "content-type": "application/json", ...headers },
      ...(body === undefined ? {} : { body: typeof body === "string" ? body : JSON.stringify(body) }),
      signal: AbortSignal.timeout(30_000),
    });
    assert.equal(response.status, status, `${method} ${path}`);
    return response.json() as Promise<T>;
  };
  const tenant = await request<{ tenantId: string; apiKey: string }>("/v2/tenants", "POST",
    { name: "HTTP controls", initialCreditsUsd: 5 }, { "X-Admin-Key": admin }, 201);
  auth.Authorization = `Bearer ${tenant.apiKey}`;
  const create = (body: unknown) => request<ChannelView>("/v2/channels", "POST", body, auth, 201);
  const get = (id: string) => request<ChannelView>(`/v2/channels/${id}`);
  const patch = (id: string, body: unknown) => request<ChannelView>(`/v2/channels/${id}`, "PATCH", body);
  const rejectedPatch = async (id: string, body: unknown, status = 400) =>
    (await request<ErrorBody>(`/v2/channels/${id}`, "PATCH", body, auth, status)).error;
  const events = async (id: string) => (await request<{ events: ChannelLogEvent[] }>(`/v2/channels/${id}/events`)).events;
  const inbound = (path: string, sender: string | Record<string, string>, status = 202) => {
    const body = JSON.stringify({ text: "hello", threadId: randomUUID() });
    let headers: Record<string, string>;
    if (typeof sender === "string") {
      const key = sender.startsWith("whsec_") ? Buffer.from(sender.slice(6), "base64url") : sender;
      headers = { "x-camelrun-signature": createHmac("sha256", key).update(body).digest("hex") };
    } else {
      headers = sender;
    }
    return request<Partial<ErrorBody>>(path, "POST", body, headers, status);
  };

  await t.test("list and get expose signing-secret presence on HTTP and legacy rows", async () => {
    const rows = [
      [await create({ kind: "http", secret: newSecret() }), true],
      [await create({ kind: "http" }), false],
      [await create({ kind: "http", scope: "user", secret: newSecret() }), true],
      [await create({ kind: "slack-webhook", secret: newSecret() }), true],
      [await create({ kind: "email-webhook" }), false],
      [await create({ kind: "slack", scope: "thread" }), undefined],
      [await create({ kind: "email", access: { mode: "anyone", confirm: true } }), undefined],
    ] as const;
    const listed = await request<{ channels: ChannelView[]; emailDomain: string | null }>("/v2/channels");
    assert.equal(listed.emailDomain, "agents.example");
    for (const [channel, expected] of rows) {
      const entry = listed.channels.find(c => c.id === channel.id);
      assert.ok(entry);
      assert.equal(entry.hasSecret, expected);
      assert.equal((await get(channel.id)).hasSecret, expected);
    }
  });

  for (const adapter of [false, true]) {
    await t.test(`replace the ${adapter ? "adapter" : "legacy"} HTTP secret on both inbound URLs`, async () => {
      const oldSecret = newSecret();
      const replacement = adapter ? `whsec_${newSecret()}` : ` ${newSecret()} `;
      const { id } = await create({ kind: "http", ...(adapter ? { scope: "user" } : {}), secret: oldSecret });
      const paths = [`/v2/channels/${id}/inbound`, `/channels/webhook/${id}`];
      for (const path of paths) {
        await inbound(path, oldSecret);
        await inbound(path, auth);
      }
      const updated = await patch(id, { secret: replacement });
      const json = JSON.stringify(updated);
      assert.ok(!json.includes(oldSecret) && !json.includes(replacement.trim()), "PATCH exposed a signing secret");
      assert.equal(updated.hasSecret, true);
      for (const path of paths) {
        assert.equal((await inbound(path, oldSecret, 401)).error?.code, "invalid_signature");
        await inbound(path, replacement);
        await inbound(path, auth);
      }
      if (adapter) assert.ok((await events(id)).find(e => e.type === "config")?.changed?.includes("secret"));
    });
  }

  await t.test("an unsigned channel can start requiring a signature", async () => {
    const { id } = await create({ kind: "http" });
    const path = `/v2/channels/${id}/inbound`;
    await inbound(path, {});
    const secret = newSecret();
    assert.equal((await patch(id, { secret })).hasSecret, true);
    assert.equal((await inbound(path, {}, 401)).error?.code, "missing_signature");
    await inbound(path, secret);
  });

  await t.test("a refused PATCH keeps the signing secret and name", async () => {
    const oldSecret = newSecret();
    const http = await create({ kind: "http", scope: "user", secret: oldSecret, name: "original" });
    const path = `/v2/channels/${http.id}/inbound`;
    for (const secret of [null, "", "   ", 42]) {
      const error = await rejectedPatch(http.id, { name: "renamed", secret });
      assert.equal(error.code, "invalid_request");
      assert.equal(error.message, "secret must be a non-empty string. A channel's secret can't be removed: create a new channel without one");
      assert.equal((await get(http.id)).name, "original");
      await inbound(path, oldSecret);
    }
    // Reload the stored secret into the ChannelDO after a valid secret was sent with an invalid field.
    for (const invalid of [{ scope: "chat" }, { name: 42 }, { definition: {} }]) {
      assert.equal((await rejectedPatch(http.id, { secret: newSecret(), ...invalid })).code, "invalid_request");
      assert.equal((await patch(http.id, {})).name, "original");
      await inbound(path, oldSecret);
    }
    const slack = await create({ kind: "slack-webhook", secret: oldSecret, name: "original" });
    const error = await rejectedPatch(slack.id, { name: "renamed", secret: newSecret() });
    assert.equal(error.code, "invalid_request");
    assert.equal(error.message, "secret can't be changed; create a new channel");
    assert.equal((await get(slack.id)).name, "original");
    await inbound(`/v2/channels/${slack.id}/inbound`, oldSecret);
  });

  await t.test("turn an HTTP adapter off and back on", async () => {
    const secret = newSecret();
    const { id } = await create({ kind: "http", scope: "user", secret });
    const path = `/v2/channels/${id}/inbound`;
    const disabled = await patch(id, { status: "disabled" });
    assert.equal(disabled.status, "disabled");
    assert.equal(disabled.statusReason, "disabled_by_owner");
    for (const [url, sender] of [[path, secret], [path, auth], [`/channels/webhook/${id}`, secret], [path + "?stream=1", secret]] as const) {
      const { error } = await inbound(url, sender, 410);
      assert.equal(error?.code, "channel_disabled");
      assert.equal(error.message, "This channel is disabled: disabled_by_owner");
    }
    const rejected = (await events(id)).filter(e => e.type === "inbound" && e.outcome === "rejected");
    assert.equal(rejected.length, 4);
    assert.ok(rejected.every(e => e.detail === "disabled:disabled_by_owner"));
    const active = await patch(id, { status: "active" });
    assert.equal(active.status, "active");
    assert.ok(!("statusReason" in active));
    await inbound(path, secret);

    const legacy = await create({ kind: "http", secret });
    const error = await rejectedPatch(legacy.id, { status: "disabled" });
    assert.equal(error.code, "invalid_request");
    assert.equal(error.message, "status is for adapter channels; this is a legacy http channel");
    await rejectedPatch(legacy.id, { status: "disabled", secret: newSecret() });
    await inbound(`/v2/channels/${legacy.id}/inbound`, secret);
  });

  await t.test("a disabled channel refuses inbound before an old ChannelDO can accept it", async () => {
    const secret = newSecret();
    const { id } = await create({ kind: "http", scope: "user", secret });
    await request(`/__test/old-channel/${id}`, "POST");
    await patch(id, { status: "disabled" });
    assert.equal((await inbound(`/v2/channels/${id}/inbound`, secret, 410)).error?.code, "channel_disabled");
    assert.equal(await request<number>(`/__test/ingest-calls/${id}`), 0);
    assert.ok(!(await events(id)).some(e => e.type === "inbound"));
  });

  await t.test("an old TenantDO refuses the whole PATCH", async () => {
    await request(`/__test/old-tenant/${tenant.tenantId}`, "POST");
    for (const adapter of [false, true]) {
      const oldSecret = newSecret();
      const { id } = await create({ kind: "http", ...(adapter ? { scope: "user" } : {}), name: "original", secret: oldSecret });
      const replacement = newSecret();
      const error = await rejectedPatch(id, { name: "renamed", secret: replacement }, 503);
      assert.equal(error.code, "channel_secret_unavailable");
      assert.equal(error.message, "Replacing a channel's secret isn't available on this account yet. Try again later today.");
      assert.equal((await get(id)).name, "original");
      const path = `/v2/channels/${id}/inbound`;
      await inbound(path, oldSecret);
      await inbound(path, replacement, 401);
    }
  });
});
