import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { unstable_startWorker } from "wrangler";
import type { ChannelDO } from "./fixtures/webhook-events-and-channel-fixes-worker.ts";
import { until } from "./helpers/run-report.ts";

const DAY = 86_400_000;
const ORIGINAL_TOKEN = "123456:AAbbCCddEEffGGhhIIjjKKllMMnnOOppQQ";

async function disabledChannel(t: TestContext, { revokeFirstSend = false, onSend }: {
  revokeFirstSend?: boolean;
  onSend?: (path: string) => Promise<void>;
} = {}) {
  const calls: { method: string; text?: string }[] = [];
  const platform = createServer(async (req, res) => {
    const method = req.url!.split("/").pop()!;
    const chunks: Buffer[] = [];
    for await (const chunk of req) chunks.push(Buffer.from(chunk));
    const body = JSON.parse(Buffer.concat(chunks).toString() || "{}");
    calls.push({ method, text: body.text });
    if (method === "sendMessage" && onSend) await onSend(req.url!);
    if (method === "sendMessage" && revokeFirstSend) {
      revokeFirstSend = false;
      res.writeHead(401, { "content-type": "application/json" }).end(JSON.stringify({ ok: false, error_code: 401, description: "Unauthorized" }));
      return;
    }
    const result = method === "getMe" ? { id: 123, is_bot: true, username: "fixture_bot" }
      : method === "sendMessage" ? { message_id: calls.length } : true;
    res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ ok: true, result }));
  });
  await new Promise<void>(resolve => platform.listen(0, "127.0.0.1", resolve));
  t.after(() => { platform.closeAllConnections(); platform.close(); });
  const port = (platform.address() as { port: number }).port;

  const dir = mkdtempSync(join(tmpdir(), "camelrun-disabled-outbox-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const config = join(dir, "wrangler.json");
  writeFileSync(config, JSON.stringify({
    name: "channel-disabled-outbox",
    main: fileURLToPath(new URL("./fixtures/webhook-events-and-channel-fixes-worker.ts", import.meta.url)),
    compatibility_date: "2026-11-05",
    compatibility_flags: ["nodejs_compat", "enhanced_error_serialization"],
    vars: { ADMIN_SECRET: "fixture-admin", VAULT_SECRET: "fixture-vault", CHANNEL_TELEGRAM_API_URL: `http://127.0.0.1:${port}` },
    durable_objects: { bindings: [
      { name: "TENANT_DO", class_name: "TenantDO" }, { name: "CHANNEL_DO", class_name: "ChannelDO" },
    ], code_update_strategy: { mode: "deferred", max_delay: 86400 } },
    migrations: [{ tag: "v1", new_sqlite_classes: ["TenantDO", "ChannelDO"] }],
  }));
  const worker = await unstable_startWorker({
    config, dev: { persist: false, logLevel: "none", server: { hostname: "127.0.0.1", port: 0 }, inspector: false },
  });
  t.after(() => worker.dispose());
  const headers: Record<string, string> = { "content-type": "application/json", "X-Admin-Key": "fixture-admin" };
  const request = async (path: string, method = "GET", body?: unknown) => {
    const response = await worker.fetch(`https://fixture.test${path}`, { method, headers, body: JSON.stringify(body) });
    assert.ok(response.ok, `${method} ${path} returned ${response.status}`);
    return response.json() as Promise<any>;
  };
  const { tenantId, apiKey } = await request("/v2/tenants", "POST", { name: "Disabled outbox" });
  delete headers["X-Admin-Key"];
  headers.Authorization = `Bearer ${apiKey}`;
  const { id } = await request("/v2/channels", "POST", {
    kind: "telegram", credentials: { botToken: ORIGINAL_TOKEN },
  });
  const path = `/v2/channels/${id}`;
  const disable = () => request(path, "PATCH", { status: "disabled" });
  assert.equal((await disable()).status, "disabled");
  calls.length = 0;
  const fixture = (action: string, input = {}) => request(`/__test/${tenantId}/${action}`, "POST", { id, ...input });
  const state = (): ReturnType<ChannelDO["outboxState"]> => fixture("outbox");
  return {
    calls, fixture, state, disable,
    activate: (credentials?: { botToken: string }) => request(path, "PATCH", { status: "active", credentials }),
    summary: async () => (await request(path)).summary,
  };
}

test("a disabled channel holds a due retry and a completed run without repeating its alarm", { timeout: 30_000 }, async t => {
  const { calls, fixture, state, summary } = await disabledChannel(t);
  const nextAt = Date.now() - 5_000;
  await fixture("finish-run", { nextAt });
  const before = await state();
  assert.deepEqual(before.rows[0], { state: "pending", attempts: 2, next_at: nextAt });
  assert.equal(before.rows[1].state, "pending");
  assert.equal(before.rows[1].attempts, 0);

  const start = Date.now();
  await fixture("alarm");
  await delay(1_200);
  const after = await state();
  const runs = after.alarmRuns - before.alarmRuns;
  assert.equal(runs, 1, `disabled channel ran ${runs} alarms in 1.2s`);
  assert.ok(after.alarm === null || (after.alarm >= start + DAY && after.alarm <= Date.now() + DAY),
    `expected a quiet channel, next alarm in ${Number(after.alarm) - Date.now()}ms`);
  assert.deepEqual(after.rows, before.rows);
  assert.equal((await summary()).pending, 2);
  assert.equal(calls.length, 0);
});

test("an active PATCH wakes the alarm and sends held Telegram replies in order", { timeout: 30_000 }, async t => {
  const { calls, fixture, state, activate } = await disabledChannel(t);
  await fixture("finish-run", { nextAt: Date.now() - 5_000 });
  assert.equal((await state()).alarmRuns, 0);
  assert.equal(calls.length, 0);
  assert.equal((await activate()).status, "active");
  const sent = await until(state, s => s.rows.length === 2 && s.rows.every(row => row.state === "sent"), "held replies");
  assert.ok(sent.alarmRuns > 0);
  assert.deepEqual(sent.rows.map(row => row.attempts), [3, 1]);
  assert.deepEqual(calls.filter(c => c.method === "sendMessage").map(c => c.text), ["Held retry", "Finished while disabled"]);
});

test("configure arms a future retry and preserves an earlier alarm", { timeout: 30_000 }, async t => {
  const { fixture, state, activate } = await disabledChannel(t);
  for (const alarm of [undefined, Date.now() + 2 * DAY, Date.now() + 60_000]) {
    await fixture("seed", { seed: { eventDays: [], outbox: [{ state: "pending", days: 0 }], alarm } });
    const { rows } = await state();
    await activate();
    assert.equal((await state()).alarm, Math.min(alarm ?? Infinity, rows[0].next_at));
  }
});

test("Telegram revocation holds the next reply until an active PATCH", { timeout: 30_000 }, async t => {
  const { calls, fixture, state, activate } = await disabledChannel(t, { revokeFirstSend: true });
  await fixture("finish-run", { nextAt: Date.now() - 5_000 });
  const before = await state();
  await activate();
  const revoked = await until(state, s => s.rows[0].state === "failed", "revoked send");
  assert.deepEqual(await fixture("status"), { status: "disabled", statusReason: "credential_revoked" });
  assert.deepEqual(revoked.rows[1], before.rows[1]);
  const sends = () => calls.filter(c => c.method === "sendMessage").map(c => c.text);
  await delay(1_200);
  const held = await state();
  assert.equal(held.alarmRuns, revoked.alarmRuns);
  assert.ok(held.alarm === null || held.alarm > Date.now() + DAY / 2);
  assert.deepEqual(held.rows[1], { state: "pending", attempts: 0, next_at: before.rows[1].next_at });
  assert.deepEqual(sends(), ["Held retry"]);

  assert.equal((await activate()).status, "active");
  const resumed = await until(state, s => s.rows[1].state === "sent", "reply after reactivation");
  assert.equal(resumed.rows[0].state, "failed");
  assert.equal(resumed.rows[1].attempts, 1);
  assert.deepEqual(sends(), ["Held retry", "Finished while disabled"]);
});

test("a reply uses the replacement token when credentials change during the preceding send", { timeout: 30_000 }, async t => {
  const replacementToken = "123456:fixture_replacement_token";
  const firstSend = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  const paths: string[] = [];
  const { fixture, state, disable, activate } = await disabledChannel(t, {
    async onSend(path) {
      paths.push(path);
      if (paths.length === 1) {
        firstSend.resolve();
        await release.promise;
      }
    },
  });
  await fixture("finish-run", { nextAt: Date.now() - 5_000 });
  try {
    await activate();
    await firstSend.promise;
    assert.equal((await disable()).status, "disabled");
    assert.equal((await activate({ botToken: replacementToken })).status, "active");
  } finally {
    release.resolve();
  }
  await until(state, s => s.rows.every(row => row.state === "sent"), "both replies");
  assert.equal(paths.length, 2);
  assert.ok(paths[0] === `/bot${ORIGINAL_TOKEN}/sendMessage`, "first send should use the original token");
  assert.ok(paths[1] === `/bot${replacementToken}/sendMessage`, "second send should use the replacement token");
});

test("a due follower leaves the alarm at the head retry deadline", { timeout: 30_000 }, async t => {
  const { calls, fixture, state, activate } = await disabledChannel(t);
  const nextAt = Date.now() + 60_000;
  await fixture("finish-run", { nextAt });
  const before = await state();
  const [head, follower] = before.rows;
  assert.equal(head.next_at, nextAt);
  assert.ok(follower.next_at <= Date.now());
  assert.equal((await activate()).status, "active");
  assert.equal((await state()).alarm, head.next_at);
  await fixture("alarm");
  const after = await state();
  assert.equal(after.alarm, head.next_at);
  assert.deepEqual(after.rows, before.rows);
  assert.equal(calls.filter(c => c.method === "sendMessage").length, 0);
});

test("turning a channel off drops inbound waiting out a retry, and turning it back on never runs it", { timeout: 30_000 }, async t => {
  const { calls, fixture, disable, activate } = await disabledChannel(t);
  assert.equal((await activate()).status, "active");
  const nextAt = Date.now() + 60_000;
  await fixture("retrying-inbox", { nextAt });
  const inbox = () => fixture("inbox") as Promise<{ rows: { state: string; attempts: number }[]; dropped: number; alarm: number | null }>;
  const before = await inbox();
  assert.deepEqual(before.rows, [{ state: "pending", attempts: 2 }]);
  assert.equal(before.alarm, nextAt);

  assert.equal((await disable()).status, "disabled");
  const off = await inbox();
  assert.deepEqual(off.rows, [{ state: "done", attempts: 2 }], "dropped though its retry was not yet due");
  assert.equal(off.dropped, 1);
  assert.ok(off.alarm === null || off.alarm > Date.now() + DAY / 2, `no wake-up for the dropped retry (alarm in ${Number(off.alarm) - Date.now()}ms)`);

  assert.equal((await activate()).status, "active");
  await fixture("alarm");
  await delay(500);
  assert.deepEqual((await inbox()).rows, [{ state: "done", attempts: 2 }]);
  assert.equal(calls.filter(c => c.method === "sendMessage").length, 0, "no stale reply after re-enable");
});
