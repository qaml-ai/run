// POST /v2/webhooks is idempotent on tenant + URL + event set, and a tenant has at most MAX_WEBHOOKS_PER_TENANT
// endpoints (docs/operations/unreleased/webhook-create-idempotent.md).
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { unstable_startWorker } from "wrangler";
import { MAX_WEBHOOKS_PER_TENANT, WEBHOOK_CREATE_REPLAY_MS } from "../worker/src/webhooks.ts";

test("POST /v2/webhooks: retries return the same endpoint, and a tenant's endpoints are capped", { timeout: 60_000 }, async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "camelrun-webhook-create-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const config = join(dir, "wrangler.json");
  writeFileSync(config, JSON.stringify({
    name: "webhook-create-idempotent",
    main: fileURLToPath(new URL("./fixtures/webhook-create-idempotent-worker.ts", import.meta.url)),
    compatibility_date: "2026-11-05",
    compatibility_flags: ["nodejs_compat", "enhanced_error_serialization"],
    vars: { ADMIN_SECRET: "fixture-admin", VAULT_SECRET: "fixture-vault" },
    durable_objects: { bindings: [
      { name: "TENANT_DO", class_name: "TenantDO" }, { name: "AGENT_DO", class_name: "AgentDO" },
      { name: "CHANNEL_DO", class_name: "ChannelDO" }, { name: "VOICE_CALL_DO", class_name: "VoiceCallDO" },
      { name: "SIGNUP_GUARD_DO", class_name: "SignupGuardDO" },
    ] },
    migrations: [{ tag: "v1", new_sqlite_classes: ["TenantDO", "AgentDO", "ChannelDO", "VoiceCallDO", "SignupGuardDO"] }],
  }));
  const worker = await unstable_startWorker({
    config, dev: { persist: false, logLevel: "none", server: { hostname: "127.0.0.1", port: 0 }, inspector: false },
  });
  t.after(() => worker.dispose());

  const call = async (headers: Record<string, string>, path: string, method = "GET", body?: unknown) => {
    const response = await worker.fetch(`https://fixture.test${path}`, {
      method, headers: { "content-type": "application/json", ...headers },
      body: body === undefined ? undefined : JSON.stringify(body), signal: AbortSignal.timeout(10_000),
    });
    return { status: response.status, body: await response.json() as any };
  };
  const newTenant = async (name: string) => {
    const made = await call({ "X-Admin-Key": "fixture-admin" }, "/v2/tenants", "POST", { name });
    assert.equal(made.status, 201);
    const auth = { Authorization: `Bearer ${made.body.apiKey}` };
    const tenantId: string = made.body.tenantId;
    const request = async (path: string, method = "GET", body?: unknown, status = 200) => {
      const res = await call(auth, path, method, body);
      assert.equal(res.status, status, `${method} ${path}: ${JSON.stringify(res.body)}`);
      return res.body;
    };
    const fixture = (action: string, body: unknown = {}) => request(`/__test/${tenantId}/${action}`, "POST", body);
    const create = (body: unknown) => call(auth, "/v2/webhooks", "POST", body);
    const list = async () => (await request("/v2/webhooks")).webhooks as { id: string; url: string; enabled: boolean }[];
    return { request, fixture, create, list };
  };

  await t.test("a retried create returns the same endpoint and secret; a different URL or event set is new", async () => {
    const { request, fixture, create, list } = await newTenant("Webhook retries");
    const url = "https://hooks.example.com/zap/1";
    const first = await create({ url, events: ["run.completed"] });
    assert.equal(first.status, 201);
    assert.match(first.body.secret, /^whsec_/);
    assert.equal("created" in first.body, false);

    const retry = await create({ url, events: ["run.completed"] });
    assert.equal(retry.status, 200);
    assert.deepEqual(retry.body, first.body, "the same endpoint, its secret not rotated");
    assert.equal((await list()).length, 1);

    // The same set spelled differently, and the same URL spelled differently, are the same endpoint.
    const two = await create({ url, events: ["run.failed", "run.completed"] });
    assert.equal(two.status, 201);
    const twoAgain = await create({ url: "https://HOOKS.example.com:443/zap/1", events: ["run.completed", "run.failed", "run.completed"] });
    assert.equal(twoAgain.status, 200);
    assert.equal(twoAgain.body.id, two.body.id);
    assert.equal(twoAgain.body.secret, two.body.secret);

    // Every event: omitted, null, [] and ["*"] are one set.
    const all = await create({ url });
    assert.equal(all.status, 201);
    for (const events of [null, [], ["*"]]) {
      const again = await create({ url, events });
      assert.equal(again.status, 200, JSON.stringify(events));
      assert.equal(again.body.id, all.body.id);
    }

    // A different URL (even only its path) or event set is a new endpoint with its own secret.
    const otherUrl = await create({ url: `${url}/`, events: ["run.completed"] });
    assert.equal(otherUrl.status, 201);
    const otherEvents = await create({ url, events: ["run.failed"] });
    assert.equal(otherEvents.status, 201);
    assert.equal(new Set([first, two, all, otherUrl, otherEvents].map((r) => r.body.id)).size, 5);
    assert.equal(new Set([first, two, all, otherUrl, otherEvents].map((r) => r.body.secret)).size, 5);
    assert.equal((await list()).length, 5);

    // The secret comes back only within the replay window; later the retry still finds the endpoint, without it.
    await fixture("age", { id: first.body.id, ms: WEBHOOK_CREATE_REPLAY_MS + 60_000 });
    const late = await create({ url, events: ["run.completed"] });
    assert.equal(late.status, 200);
    assert.equal(late.body.id, first.body.id);
    assert.equal("secret" in late.body, false);
    assert.equal((await list()).length, 5);
  });

  await t.test("a sent secret must match the stored one, and is never rotated", async () => {
    const { create, list } = await newTenant("Webhook secrets");
    const url = "https://hooks.example.com/own-secret";
    const first = await create({ url, events: ["run.completed"], secret: "my-secret-1" });
    assert.equal(first.status, 201);
    assert.equal(first.body.secret, "my-secret-1");
    const same = await create({ url, events: ["run.completed"], secret: " my-secret-1 " });
    assert.equal(same.status, 200);
    assert.equal(same.body.id, first.body.id);
    assert.equal(same.body.secret, "my-secret-1");
    const other = await create({ url, events: ["run.completed"], secret: "my-secret-2" });
    assert.equal(other.status, 409);
    assert.equal(other.body.error.code, "webhook_exists");
    assert.match(other.body.error.message, new RegExp(first.body.id));
    assert.doesNotMatch(JSON.stringify(other.body), /my-secret/);
    const none = await create({ url, events: ["run.completed"] });
    assert.equal(none.status, 200);
    assert.equal(none.body.secret, "my-secret-1", "the stored secret, not a new one");
    assert.equal((await list()).length, 1);
  });

  await t.test("deleted and paused endpoints do not block creating the same URL again", async () => {
    const { request, create, list } = await newTenant("Webhook re-create");
    const url = "https://hooks.example.com/again";
    const first = await create({ url, events: ["run.completed"] });
    await request(`/v2/webhooks/${first.body.id}`, "DELETE");
    const second = await create({ url, events: ["run.completed"] });
    assert.equal(second.status, 201);
    assert.notEqual(second.body.id, first.body.id);
    assert.notEqual(second.body.secret, first.body.secret);

    await request(`/v2/webhooks/${second.body.id}`, "PATCH", { enabled: false });
    const third = await create({ url, events: ["run.completed"] });
    assert.equal(third.status, 201);
    assert.notEqual(third.body.id, second.body.id);
    assert.deepEqual((await list()).map((h) => [h.id, h.enabled]).sort(), [[second.body.id, false], [third.body.id, true]].sort());
  });

  await t.test("concurrent identical creates make one endpoint", async () => {
    const { fixture, create, list } = await newTenant("Webhook concurrency");
    const url = "https://hooks.example.com/race";
    const http = await Promise.all(Array.from({ length: 6 }, () => create({ url, events: ["run.completed"] })));
    assert.deepEqual(http.map((r) => r.status).sort(), [200, 200, 200, 200, 200, 201]);
    assert.equal(new Set(http.map((r) => r.body.id)).size, 1);
    assert.equal(new Set(http.map((r) => r.body.secret)).size, 1);
    assert.equal((await list()).length, 1);

    // Straight to the Durable Object, all in flight at once.
    const rpc = await fixture("concurrent-create", { creates: Array.from({ length: 8 }, () => ({ url: `${url}/rpc`, events: ["run.failed"] })) });
    assert.ok(rpc.every((r: { ok: boolean }) => r.ok));
    assert.deepEqual(rpc.map((r: any) => r.hook.created).sort(), [false, false, false, false, false, false, false, true]);
    assert.equal(new Set(rpc.map((r: any) => r.hook.id)).size, 1);
    assert.equal(await fixture("count"), 2);
  });

  await t.test(`a tenant has at most ${MAX_WEBHOOKS_PER_TENANT} endpoints; retries and tenants already above it keep working`, async () => {
    const { request, fixture, create, list } = await newTenant("Webhook cap");
    const ids: string[] = [];
    for (let i = 0; i < MAX_WEBHOOKS_PER_TENANT - 2; i++) {
      const made = await create({ url: `https://hooks.example.com/cap/${i}`, events: ["run.completed"] });
      assert.equal(made.status, 201);
      ids.push(made.body.id);
    }
    // A paused endpoint counts (otherwise pausing, adding and resuming would get past the cap).
    await request(`/v2/webhooks/${ids[0]}`, "PATCH", { enabled: false });

    // Two different creates race for the last two places, then two more for none: exactly the cap is reached.
    const race = await fixture("concurrent-create", { creates: Array.from({ length: 4 }, (_, i) => ({ url: `https://hooks.example.com/race/${i}` })) });
    assert.equal(race.filter((r: { ok: boolean }) => r.ok).length, 2);
    for (const r of race.filter((r: { ok: boolean }) => !r.ok)) assert.match(r.error, /at most 12 webhooks/);
    assert.equal(await fixture("count"), MAX_WEBHOOKS_PER_TENANT);

    const refused = await create({ url: "https://hooks.example.com/cap/one-more", events: ["run.completed"] });
    assert.equal(refused.status, 409);
    assert.equal(refused.body.error.code, "webhook_limit_reached");
    assert.match(refused.body.error.message, /at most 12 webhooks/);
    assert.equal((await list()).length, MAX_WEBHOOKS_PER_TENANT);

    // A retry of an existing endpoint is not a new one: it still answers at the cap.
    const retry = await create({ url: "https://hooks.example.com/cap/1", events: ["run.completed"] });
    assert.equal(retry.status, 200);
    assert.equal(retry.body.id, ids[1]);

    // Deleting one makes room for one.
    await request(`/v2/webhooks/${ids[0]}`, "DELETE");
    assert.equal((await create({ url: "https://hooks.example.com/cap/one-more", events: ["run.completed"] })).status, 201);
    assert.equal((await create({ url: "https://hooks.example.com/cap/two-more", events: ["run.completed"] })).status, 409);

    // A tenant above the cap (rows from before it, duplicates included) keeps them: list, change, retry; only new is refused.
    const over = await newTenant("Webhook over cap");
    const dup = { url: "https://hooks.example.com/old/dup", events: ["run.completed"] };
    await over.fixture("insert-raw", { rows: [dup, dup, ...Array.from({ length: 14 }, (_, i) => ({ url: `https://hooks.example.com/old/${i}`, events: ["*"] }))] });
    const old = await over.list();
    assert.equal(old.length, 16);
    const newest = old.find((h) => h.url === dup.url)!;  // listed newest first
    assert.equal((await over.create({ url: "https://hooks.example.com/old/new" })).status, 409);
    const oldRetry = await over.create(dup);
    assert.equal(oldRetry.status, 200);
    assert.equal(oldRetry.body.id, newest.id, "with old duplicates, the newest one");
    assert.equal(oldRetry.body.secret, "whsec_raw");
    const patched = await over.request(`/v2/webhooks/${old[5].id}`, "PATCH", { events: ["run.failed"] });
    assert.deepEqual(patched.events, ["run.failed"]);
    assert.equal((await over.list()).length, 16);
  });
});
