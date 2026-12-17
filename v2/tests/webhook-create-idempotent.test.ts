// POST /v2/webhooks is idempotent on tenant + URL + event set, and a tenant has at most MAX_WEBHOOKS_PER_TENANT
// endpoints (docs/operations/unreleased/webhook-create-idempotent.md).
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { unstable_startWorker } from "wrangler";
import { MAX_WEBHOOKS_PER_TENANT } from "../worker/src/webhooks.ts";
import { createMcpClient } from "./helpers/mcp-client.ts";

test("POST /v2/webhooks: retries return the same endpoint, and a tenant's endpoints are capped", { timeout: 60_000 }, async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "camelrun-webhook-create-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const config = join(dir, "wrangler.json");
  writeFileSync(config, JSON.stringify({
    name: "webhook-create-idempotent",
    main: fileURLToPath(new URL("./fixtures/webhook-create-idempotent-worker.ts", import.meta.url)),
    compatibility_date: "2026-11-05",
    compatibility_flags: ["nodejs_compat", "enhanced_error_serialization"],
    vars: { WEBHOOK_V3_SENDERS_READY: "true", ADMIN_SECRET: "fixture-admin", VAULT_SECRET: "fixture-vault" },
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
      assert.equal(res.status, status, `${method} ${path}: ${res.body?.error?.code ?? res.status}`);
      return res.body;
    };
    const fixture = (action: string, body: unknown = {}, status = 200) => request(`/__test/${tenantId}/${action}`, "POST", body, status);
    const create = (body: unknown) => call(auth, "/v2/webhooks", "POST", body);
    const list = async () => (await request("/v2/webhooks")).webhooks as { id: string; url: string; enabled: boolean }[];
    const mcp = createMcpClient({
      defaultBearer: made.body.apiKey,
      send: init => worker.fetch("https://fixture.test/v3/mcp", { method: "POST", ...init }),
    });
    return { request, fixture, create, list, mcp };
  };

  await t.test("v3 defaults new subscriptions to v3 and reports the schema of each stored endpoint", async () => {
    const { request, create } = await newTenant("Webhook v3 REST");
    const path = "/v3/webhooks";
    const input = { url: "https://hooks.example.com/orders", events: ["run.completed"] };
    const legacy = await create(input);
    assert.equal(legacy.status, 201);
    const modern = await request(path, "POST", input, 201);
    assert.notEqual(modern.id, legacy.body.id);
    assert.equal(modern.schemaVersion, "v3");
    assert.ok(modern.secret?.startsWith("whsec_"));
    const retry = await request(path, "POST", input);
    assert.equal(retry.id, modern.id);
    assert.ok(!("secret" in retry));
    const explicit = await request(path, "POST", { ...input, schemaVersion: "v2" });
    assert.equal(explicit.id, legacy.body.id);
    assert.equal(explicit.schemaVersion, "v2");
    await request(path, "POST", { ...input, schemaVersion: "unknown" }, 400);
    await request(path + "/" + modern.id, "PATCH", { schemaVersion: "v2", enabled: false }, 400);
    const page = await request(path);
    assert.ok(page.scope && page.coverage);
    assert.equal(page.nextCursor, null);
    const hooks = page.webhooks as { id: string; schemaVersion: string; enabled: boolean }[];
    assert.deepEqual(Object.fromEntries(hooks.map(h => [h.id, h.schemaVersion])), {
      [legacy.body.id]: "v2", [modern.id]: "v3",
    });
    assert.ok(hooks.every(h => h.enabled && !("secret" in h)));
    const old = (await request("/v2/webhooks")).webhooks.find((h: { id: string }) => h.id === legacy.body.id);
    assert.ok(!("schemaVersion" in old));
    assert.equal((await request(path + "/" + modern.id, "PATCH", { enabled: false })).schemaVersion, "v3");
    assert.equal((await request(path + "/" + modern.id, "DELETE")).deleted, true);
    // Exercise test delivery routing without sending a webhook.
    await request(path + "/wh_missing/test", "POST", {}, 404);
  });

  await t.test("v3 MCP requires confirmation for destinations, subscriptions and deletion and omits signing secrets", async () => {
    const { mcp, list } = await newTenant("Webhook v3 MCP");
    const input = { url: "https://hooks.example.com/mcp", events: ["run.completed"] };
    assert.ok((await mcp.call("create_webhook", input)).isError);
    assert.ok((await mcp.call("create_webhook", { ...input, secret: "forbidden", confirm: true })).isError);
    assert.equal((await list()).length, 0);
    const made = await mcp.call("create_webhook", { ...input, confirm: true });
    assert.equal(made.isError, false, made.json.error?.code);
    assert.ok(!("secret" in made.json) && !made.text.includes("whsec_"));
    assert.equal(made.json.schemaVersion, "v3");
    const { id } = made.json;
    const url = input.url + "/new";
    const events = ["run.failed"];
    for (const patch of [{ url }, { events }, { schemaVersion: "v2", enabled: false, confirm: true }]) {
      assert.ok((await mcp.call("update_webhook", { id, ...patch })).isError);
    }
    const updated = await mcp.call("update_webhook", { id, url, events, confirm: true });
    assert.equal(updated.isError, false, updated.json.error?.code);
    assert.equal(updated.json.schemaVersion, "v3");
    assert.equal((await mcp.call("update_webhook", { id, enabled: false })).json.enabled, false);
    assert.ok((await mcp.call("delete_webhook", { id })).isError);
    const page = await mcp.call("list_webhooks", {});
    assert.ok(page.json.scope && page.json.coverage);
    assert.equal(page.json.nextCursor, null);
    assert.equal(page.json.webhooks[0].url, url);
    assert.deepEqual(page.json.webhooks[0].events, events);
    assert.equal((await mcp.call("delete_webhook", { id, confirm: true })).json.deleted, true);
    assert.equal((await list()).length, 0);
    assert.equal((await mcp.call("test_webhook", { id: "wh_missing" })).json.error?.code, "not_found");
  });

  await t.test("the same URL and filters can receive both schemas", async () => {
    const { create, request, fixture } = await newTenant("Webhook schemas");
    const body = { url: "https://hooks.example.com/schema", events: ["run.completed"] };
    const old = await create(body);
    assert.equal(old.status, 201);
    assert.equal("schemaVersion" in old.body, false);
    assert.equal((await create({ ...body, schemaVersion: "v2" })).body.id, old.body.id);
    assert.equal(await fixture("legacy-targets"), 1);
    const modern = { ...body, schemaVersion: "v3" };
    const next = await create(modern);
    assert.equal(next.status, 201);
    assert.notEqual(next.body.id, old.body.id);
    assert.equal(next.body.schemaVersion, "v3");
    const { error } = await fixture("legacy-targets", {}, 503);
    assert.equal(error.code, "updating");
    assert.equal(error.legacyCode, "do_update_pending");
    assert.equal(error.retryable, true);
    assert.equal((await create(modern)).body.id, next.body.id);
    assert.equal((await create({ ...body, schemaVersion: "other" })).status, 400);
    await request(`/v2/webhooks/${next.body.id}`, "PATCH", { schemaVersion: "v2", enabled: false }, 400);
    const patched = await request(`/v2/webhooks/${next.body.id}`, "PATCH", { enabled: false });
    assert.equal(patched.schemaVersion, "v3");
    assert.equal(await fixture("legacy-targets"), 1);
    const { webhooks } = await request("/v2/webhooks");
    assert.deepEqual(webhooks.map((w: any) => w.schemaVersion ?? "v2").sort(), ["v2", "v3"]);
  });

  await t.test("a retried create returns the same endpoint without its secret; a different URL or event set is new", async () => {
    const { create, list } = await newTenant("Webhook retries");
    const url = "https://hooks.example.com/zap/1";
    const first = await create({ url, events: ["run.completed"] });
    assert.equal(first.status, 201);
    assert.match(first.body.secret, /^whsec_/);
    assert.equal("created" in first.body, false);

    const retry = await create({ url, events: ["run.completed"] });
    assert.equal(retry.status, 200);
    const { secret: _secret, ...withoutSecret } = first.body;
    assert.deepEqual(retry.body, withoutSecret, "the same endpoint; the secret is never shown again");
    assert.equal("secret" in retry.body, false);
    assert.equal((await list()).length, 1);

    // The same set spelled differently, and the same URL spelled differently, are the same endpoint.
    const two = await create({ url, events: ["run.failed", "run.completed"] });
    assert.equal(two.status, 201);
    const twoAgain = await create({ url: "https://HOOKS.example.com:443/zap/1", events: ["run.completed", "run.failed", "run.completed"] });
    assert.equal(twoAgain.status, 200);
    assert.equal(twoAgain.body.id, two.body.id);
    assert.equal("secret" in twoAgain.body, false);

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

    // URL spellings: a fragment (never sent), a trailing dot on the host and an empty path are the same endpoint; a
    // query is not.
    const base = await create({ url: "https://edge.example.com", events: ["run.completed"] });
    assert.equal(base.status, 201);
    for (const same of ["https://edge.example.com/", "https://edge.example.com/#frag", "https://edge.example.com./", "https://edge.example.com/a/../"]) {
      const again = await create({ url: same, events: ["run.completed"] });
      assert.equal(again.status, 200, same);
      assert.equal(again.body.id, base.body.id, same);
    }
    assert.equal((await create({ url: "https://edge.example.com/?v=2", events: ["run.completed"] })).status, 201);
    assert.equal((await list()).length, 7);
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
    // Without a secret, the same endpoint and no secret: the stored one goes only to a caller that knows it.
    const none = await create({ url, events: ["run.completed"] });
    assert.equal(none.status, 200);
    assert.equal(none.body.id, first.body.id);
    assert.equal("secret" in none.body, false);
    const blank = await create({ url, events: ["run.completed"], secret: "  " });
    assert.equal(blank.status, 200);
    assert.equal("secret" in blank.body, false);
    for (const secret of [123, true, { value: "x" }]) {
      const bad = await create({ url, events: ["run.completed"], secret });
      assert.equal(bad.status, 400, JSON.stringify(secret));
      assert.equal(bad.body.error.code, "invalid_request");
    }
    assert.equal((await list()).length, 1);

    // Concurrent creates of a new endpoint with different secrets: one wins, the others are refused, one row.
    const raced = await Promise.all(["s-a", "s-b", "s-c"].map((secret) => create({ url: `${url}/race`, events: ["run.completed"], secret })));
    assert.deepEqual(raced.map((r) => r.status).sort(), [201, 409, 409]);
    for (const r of raced.filter((r) => r.status === 409)) assert.equal(r.body.error.code, "webhook_exists");
    assert.equal((await list()).length, 2);
  });

  await t.test("tenants are isolated: the same URL and events in two accounts are two endpoints", async () => {
    const a = await newTenant("Webhook tenant A");
    const b = await newTenant("Webhook tenant B");
    const body = { url: "https://hooks.example.com/shared", events: ["run.completed"] };
    const inA = await a.create(body);
    const inB = await b.create(body);
    assert.equal(inA.status, 201);
    assert.equal(inB.status, 201);
    assert.notEqual(inA.body.id, inB.body.id);
    assert.notEqual(inA.body.secret, inB.body.secret);
    // A wrong secret in B does not learn anything about A, and a right one is B's own.
    assert.equal((await b.create({ ...body, secret: inA.body.secret })).body.error.code, "webhook_exists");
    assert.equal((await b.create({ ...body, secret: inB.body.secret })).status, 200);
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
    // The create's answer has the secret; the others, matched to it, have none.
    assert.deepEqual(http.map((r) => typeof r.body.secret).sort(), ["string", "undefined", "undefined", "undefined", "undefined", "undefined"]);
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
    // A conflicting secret at the cap is about that endpoint (webhook_exists), not the cap.
    const wrong = await create({ url: "https://hooks.example.com/cap/1", events: ["run.completed"], secret: "not-it" });
    assert.equal(wrong.status, 409);
    assert.equal(wrong.body.error.code, "webhook_exists");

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
    assert.equal("secret" in oldRetry.body, false);
    assert.equal((await over.create({ ...dup, secret: "whsec_raw" })).body.secret, "whsec_raw");
    const patched = await over.request(`/v2/webhooks/${old[5].id}`, "PATCH", { events: ["run.failed"] });
    assert.deepEqual(patched.events, ["run.failed"]);
    assert.equal((await over.list()).length, 16);
  });
});
