import assert from "node:assert/strict";
import { createHmac } from "node:crypto";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { unstable_startWorker } from "wrangler";
import type { ChannelDO } from "./fixtures/webhook-events-and-channel-fixes-worker.ts";

const DAY = 86_400_000;
type RetentionState = Awaited<ReturnType<ChannelDO["retentionState"]>>;

async function waitFor<T>(read: () => Promise<T>, ready: (value: T) => boolean): Promise<T> {
  const until = Date.now() + 5_000;
  for (;;) {
    const value = await read();
    if (ready(value)) return value;
    if (Date.now() >= until) assert.fail("Timed out waiting for channel retention");
    await new Promise(resolve => setTimeout(resolve, 25));
  }
}

test("V2-L20 webhook events, HTTP channel status and quiet channel retention", { timeout: 45_000 }, async t => {
  const deliveries: { path: string; signed: boolean; event: string }[] = [];
  const secrets = new Map<string, string>();
  const endpoint = createServer(async (req, res) => {
    const chunks: Buffer[] = [];
    for await (const chunk of req) chunks.push(Buffer.from(chunk));
    const body = Buffer.concat(chunks).toString();
    const ts = req.headers["x-camelrun-timestamp"];
    const path = req.url!;
    const secret = secrets.get(path);
    if (!secret) { res.writeHead(404).end(); return; }
    const mac = createHmac("sha256", secret).update(`${ts}.${body}`).digest("hex");
    deliveries.push({ path, signed: req.headers["x-camelrun-signature"] === `t=${ts},v1=${mac}`, event: JSON.parse(body).type });
    res.writeHead(204).end();
  });
  await new Promise<void>((resolve, reject) => endpoint.once("error", reject).listen(0, "127.0.0.1", resolve));
  t.after(() => { endpoint.closeAllConnections(); endpoint.close(); });
  const origin = `http://127.0.0.1:${(endpoint.address() as { port: number }).port}`;

  const dir = mkdtempSync(join(tmpdir(), "camelrun-webhook-events-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const config = join(dir, "wrangler.json");
  writeFileSync(config, JSON.stringify({
    name: "webhook-events-and-channel-fixes",
    main: fileURLToPath(new URL("./fixtures/webhook-events-and-channel-fixes-worker.ts", import.meta.url)),
    compatibility_date: "2026-11-05",
    compatibility_flags: ["nodejs_compat", "enhanced_error_serialization"],
    vars: { ADMIN_SECRET: "fixture-admin", VAULT_SECRET: "fixture-vault" },
    durable_objects: { bindings: [
      { name: "TENANT_DO", class_name: "TenantDO" }, { name: "AGENT_DO", class_name: "AgentDO" },
      { name: "CHANNEL_DO", class_name: "ChannelDO" }, { name: "VOICE_CALL_DO", class_name: "VoiceCallDO" },
      { name: "SIGNUP_GUARD_DO", class_name: "SignupGuardDO" },
    ], code_update_strategy: { mode: "deferred", max_delay: 86400 } },
    migrations: [{ tag: "v1", new_sqlite_classes: ["TenantDO", "AgentDO", "ChannelDO", "VoiceCallDO", "SignupGuardDO"] }],
  }));
  const worker = await unstable_startWorker({
    config, dev: { persist: false, logLevel: "none", server: { hostname: "127.0.0.1", port: 0 }, inspector: false },
  });
  t.after(() => worker.dispose());
  const headers: Record<string, string> = { "content-type": "application/json", "X-Admin-Key": "fixture-admin" };
  const request = async (path: string, method = "GET", body?: unknown, status = 200): Promise<any> => {
    const response = await worker.fetch(`https://fixture.test${path}`, {
      method, headers, body: JSON.stringify(body), signal: AbortSignal.timeout(8_000),
    });
    assert.equal(response.status, status, `${method} ${path}`);
    return response.json();
  };
  const { tenantId, apiKey } = await request("/v2/tenants", "POST", { name: "Webhook and channel tests" }, 201);
  delete headers["X-Admin-Key"];
  headers.Authorization = `Bearer ${apiKey}`;
  const fixture = (action: string, body: unknown = {}, status = 200) => request(`/__test/${tenantId}/${action}`, "POST", body, status);
  const createChannel = () => request("/v2/channels", "POST", { kind: "http", scope: "user" }, 201);

  await t.test("validates webhook creation on HTTP and RPC, and delivers usable legacy rows", async () => {
    const url = `${origin}/invalid`;
    const invalid = { code: "invalid_request", message: 'events must be an array of event type strings, such as ["run.completed"]. Leave it out to get every event.' };
    const before = await request("/v2/webhooks");
    for (const events of ["run.completed", 5, {}, [1], [""]]) {
      assert.deepEqual((await request("/v2/webhooks", "POST", { url, events }, 400)).error, invalid);
    }
    assert.deepEqual((await fixture("create-direct", { url }, 400)).error, invalid);
    assert.deepEqual(await request("/v2/webhooks"), before);

    const cases = [
      { path: "/single", events: undefined, raw: '"fixture.event"', stored: ["fixture.event"] },
      { path: "/number", events: null, raw: "5", stored: null },
      { path: "/broken", events: [], raw: "{not json", stored: null },
      { path: "/mixed", events: ["run.completed"], raw: '["fixture.event",7,""]', stored: ["fixture.event"] },
      { path: "/all", events: ["*"], stored: ["*"] },
    ];
    const expected: Record<string, string[] | null> = {};
    for (const { path, events, raw, stored } of cases) {
      const hook = await request("/v2/webhooks", "POST", { url: origin + path, events }, 201);
      assert.deepEqual(hook.events, events?.length ? events : ["*"]);
      secrets.set(path, hook.secret);
      expected[hook.id] = stored;
      if (raw !== undefined) await fixture("set-events", { id: hook.id, json: raw });
    }
    const byId = (hooks: { id: string; events: unknown }[]) => Object.fromEntries(hooks.map(h => [h.id, h.events]));
    assert.deepEqual(byId(await fixture("targets")), Object.fromEntries(Object.entries(expected).filter(([, events]) => events !== null)));
    assert.deepEqual(byId((await request("/v2/webhooks")).webhooks), expected);
    await fixture("deliver");
    assert.deepEqual(deliveries.map(d => d.path).sort(), ["/all", "/mixed", "/single"]);
    assert.ok(deliveries.every(d => d.signed && d.event === "fixture.event"));
  });

  await t.test("refuses disabling HTTP and restores a channel disabled by an older Worker", async () => {
    const created = await createChannel();
    const path = `/v2/channels/${created.id}`;
    const ref = { id: created.id };
    assert.deepEqual((await request(path, "PATCH", { status: "disabled", name: "discarded" }, 400)).error, {
      code: "invalid_request", message: "An HTTP channel can't be turned off yet. To stop it, delete the channel or remove its URL from your server.",
    });
    const unchanged = await request(path);
    assert.equal(unchanged.status, "active");
    assert.equal(unchanged.name, created.name);
    await fixture("disable", ref);
    assert.equal((await request(path)).status, "disabled");
    assert.equal((await fixture("status", ref)).statusReason, "disabled_by_owner");
    const active = await request(path, "PATCH", { status: "active" });
    assert.equal(active.status, "active");
    assert.ok(!("statusReason" in active) && !("pairUrl" in active));
    const { summary, ...view } = await request(path);
    assert.deepEqual(view, active);
    assert.deepEqual(await fixture("status", ref), { status: "active" });
    assert.deepEqual(await request(path, "PATCH", { status: "active" }), active);
  });

  await t.test("quiet reads hide expired rows, writes prune them, and an earlier alarm stays put", async () => {
    const { id } = await createChannel();
    const path = `/v2/channels/${id}`;
    const state = (): Promise<RetentionState> => fixture("state", { id });
    await waitFor(state, row => row.alarm !== null);
    const stale = { eventDays: [15], outbox: [{ state: "failed", days: 15 }] };
    await fixture("seed", { id, seed: { ...stale, outbox: [...stale.outbox, { state: "uncertain", days: 15 }, { state: "pending", days: 15 }] } });
    assert.deepEqual(await request(path + "/events"), { events: [], undelivered: [] });
    const { summary } = await request(path);
    assert.equal(summary.failed, 0);
    assert.equal(summary.uncertain, 0);
    assert.equal(summary.pending, 1);
    assert.deepEqual(await state(), { events: ["day-15"], outbox: ["failed", "uncertain", "pending"], alarm: null });

    for (const logType of ["config", "test"]) {
      await fixture("seed", { id, seed: stale });
      const start = Date.now();
      if (logType === "config") await request(path, "PATCH", { name: "Renamed" });
      else await fixture("record-test", { id });
      const row = await waitFor(state, row => row.alarm !== null && !row.outbox.length);
      assert.deepEqual(row.events, [logType]);
      assert.ok(row.alarm! >= start + DAY && row.alarm! <= Date.now() + DAY);
    }

    const earlier = Date.now() + 60_000;
    await fixture("seed", { id, seed: { ...stale, alarm: earlier } });
    await fixture("record-test", { id });
    const row = await waitFor(state, row => !row.outbox.length);
    assert.deepEqual(row, { events: ["test"], outbox: [], alarm: earlier });
  });

  await t.test("alarms retain recent rows and stop when every expiring table is empty", async () => {
    const { id } = await createChannel();
    const state = (): Promise<RetentionState> => fixture("state", { id });
    await waitFor(state, row => row.alarm !== null);
    for (const eventDays of [[15, 13], []]) {
      await fixture("seed", { id, seed: { eventDays, outbox: [{ state: "failed", days: 13 }] } });
      const start = Date.now();
      await fixture("alarm", { id });
      const row = await state();
      assert.deepEqual(row.events, eventDays.length ? ["day-13"] : []);
      assert.deepEqual(row.outbox, ["failed"]);
      assert.ok(row.alarm! >= start + DAY && row.alarm! <= Date.now() + DAY);
      const visible = await request(`/v2/channels/${id}/events`);
      assert.deepEqual(visible.events.map((e: { type: string }) => e.type), row.events);
      assert.deepEqual(visible.undelivered.map((part: { state: string }) => part.state), row.outbox);
      assert.equal((await request(`/v2/channels/${id}`)).summary.failed, 1);
      await fixture("age", { id });
      await fixture("alarm", { id });
      assert.deepEqual(await state(), { events: [], outbox: [], alarm: null });
    }
    await fixture("record-test", { id });
    assert.deepEqual((await waitFor(state, row => row.alarm !== null)).events, ["test"]);
  });
});
