import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { unstable_startWorker } from "wrangler";
import { computeNextScheduleDue } from "../worker/src/schedules.ts";
import type { ScheduleRecord } from "../worker/src/types.ts";

test("channel storage migrates old rows, isolates atomic delivery claims and protects legacy routes", async t => {
  const dir = mkdtempSync(join(tmpdir(), "camelrun-channel-storage-"));
  const config = join(dir, "wrangler.json");
  writeFileSync(config, JSON.stringify({
    name: "channel-storage-test",
    main: fileURLToPath(new URL("./fixtures/channel-storage-worker.ts", import.meta.url)),
    compatibility_date: "2026-11-05",
    compatibility_flags: ["nodejs_compat", "enhanced_error_serialization"],
    vars: { VAULT_SECRET: "channel-storage-test-vault" },
    durable_objects: { bindings: [
      { name: "TEST_TENANT", class_name: "ChannelStorageTenant" },
      { name: "TENANT_DO", class_name: "ChannelStorageTenant" },
      { name: "AGENT_DO", class_name: "ScheduleStorageAgent" },
    ], code_update_strategy: { mode: "deferred", max_delay: 86400 } },
    migrations: [{ tag: "v1", new_sqlite_classes: ["ChannelStorageTenant", "ScheduleStorageAgent"] }],
  }));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const worker = await unstable_startWorker({
    config,
    dev: { persist: false, logLevel: "none", server: { hostname: "127.0.0.1", port: 0 }, inspector: false },
  });
  t.after(() => worker.dispose());
  const send = async <T>(action: string, tenant: string, body: unknown = {}, status = 200): Promise<T> => {
    const response = await worker.fetch(`https://channel-storage.test/${action}/${tenant}`, {
      method: "POST", body: JSON.stringify(body), signal: AbortSignal.timeout(10_000),
    });
    assert.equal(response.status, status, `${action} ${tenant}`);
    return response.json() as Promise<T>;
  };
  const first = "ch_00000000000000000001";
  const second = "ch_00000000000000000002";
  await send("seed", "tenant-a", { id: first });
  await send("init", "tenant-a");
  assert.deepEqual(await send("list", "tenant-a"), [{
    id: first, kind: "http", name: "legacy", definition: null, outboundUrl: null, hasSecret: false, createdAt: 1,
  }]);
  const settings = {
    signatureType: "hmac-sha256", signatureHeader: "x-trucam-signature", signatureEncoding: "base64",
    promptPrefix: "Summarize radar", conversationKey: "default", sender: "radar", idHeader: "webhook-id",
  };
  const created = await send<{ webhookSettings: unknown }>("create", "tenant-a", { id: second, webhookSettings: settings, secret: "test-secret" });
  assert.deepEqual(created.webhookSettings, settings);
  assert.deepEqual((await send<{ webhookSettings: unknown }>("get", "tenant-a", { id: second })).webhookSettings, settings);
  assert.equal((await send<unknown[]>("list", "tenant-a")).length, 2);
  for (const invalid of ["ch_123", "ch_ABCDEF00000000000000", "tnt_stolen"]) {
    assert.equal((await send<{ code: string }>("create", "tenant-a", { id: invalid }, 400)).code, "invalid_request");
  }
  for (const webhookSettings of [{ signatureType: "md5" }, { signatureHeader: "bad header" }, { promptPrefix: 1 }, []]) {
    await send("create", "tenant-a", { webhookSettings }, 400);
  }
  await send("create", "tenant-a", { webhookSettings: { signatureType: "token" } }, 400);

  const races = await Promise.all(Array.from({ length: 8 }, () => send<boolean>("claim", "tenant-a", { id: first, key: "same-event" })));
  assert.equal(races.filter(Boolean).length, 1);
  assert.equal(await send("claim", "tenant-a", { id: second, key: "same-event" }), true);
  await send("init", "tenant-b");
  assert.equal(await send("claim", "tenant-b", { id: first, key: "same-event" }), true);
  await send("release", "tenant-a", { id: first, key: "same-event" });
  assert.equal(await send("claim", "tenant-a", { id: first, key: "same-event" }), true);
  await send("expire", "tenant-a");
  assert.equal(await send("claim", "tenant-a", { id: first, key: "same-event" }), true);
  await send("delete", "tenant-a", { id: first });
  assert.equal(await send("claim", "tenant-a", { id: first, key: "same-event" }), true);

  const registry = "__console_accounts__";
  assert.equal(await send("resolve", registry, { id: first }), null);

  await t.test("recreating a channel waits for the old route deletion to finish", async () => {
    const id = "ch_00000000000000000003";
    await send("routed-create", "tenant-a", { id });
    await send("pause-delete", "tenant-a");
    const deleting = send("routed-delete", "tenant-a", { id });
    await send("wait-delete", "tenant-a");
    const recreating = send<{ id: string }>("routed-create", "tenant-a", { id });
    try {
      assert.equal(await send("get", "tenant-a", { id }), null);
    } finally {
      await send("resume-delete", "tenant-a");
    }
    assert.equal(await deleting, true);
    assert.equal((await recreating).id, id);
    assert.equal(await send("resolve", registry, { id }), "tenant-a");
    assert.equal((await send<{ id: string }>("get", "tenant-a", { id })).id, id);
    await send("routed-delete", "tenant-a", { id });
    assert.equal(await send("resolve", registry, { id }), null);
    // Invalid queued work does not poison the next channel mutation.
    await send("routed-create", "tenant-a", { id: "invalid" }, 400);
    assert.equal((await send<{ id: string }>("routed-create", "tenant-a", { id })).id, id);
  });
  const registration = await Promise.all(["tenant-a", "tenant-a"].map(tenantId => send<{ created: boolean }>("register", registry, { id: first, tenantId })));
  assert.equal(registration.filter(result => result.created).length, 1);
  await send("register", registry, { id: first, tenantId: "tenant-b" }, 409);
  assert.equal(await send("resolve", registry, { id: first }), "tenant-a");
  assert.equal(await send("unregister", registry, { id: first, tenantId: "tenant-b" }), false);
  assert.equal(await send("unregister", registry, { id: first, tenantId: "tenant-a" }), true);
  assert.equal(await send("resolve", registry, { id: first }), null);

  await t.test("channel writes reject retired models, and each delivery resolves old preferences", async () => {
    const model = "openai/gpt-5-mini";
    const agentConfig = { model };
    const routed = "ch_00000000000000000004";
    assert.deepEqual(await send("routed-create", "tenant-a", { id: routed, agentConfig }, 400), { code: "model_retired" });
    assert.equal(await send("resolve", registry, { id: routed }), null);
    assert.deepEqual(await send("create", "tenant-a", { agentConfig }, 400), { code: "model_retired" });
    const { id } = await send<{ id: string }>("create", "tenant-a");
    assert.deepEqual(await send("channel-update", "tenant-a", { id, agentConfig }, 400), { code: "model_retired" });
    await send("pin-channel-model", "tenant-a", { id, model });
    for (let i = 0; i < 2; i++) {
      const { agentId } = await send<{ agentId: string }>("channel-deliver", "tenant-a", { id });
      const config = await send<{ model: string }>("channel-config", "tenant-a", { agentId });
      assert.equal(config.model, "openai/gpt-6.1-terra");
    }
    const stored = await send<{ agentConfigJson: string }>("get", "tenant-a", { id });
    assert.equal(JSON.parse(stored.agentConfigJson).model, model);
  });

  await t.test("channel deliveries keep a lazily provisioned workspace and honor an explicit repo", async () => {
    await send("seed-repo", "tenant-a", { id: "auto-workspace" });
    await send("seed-repo", "tenant-a", { id: "selected-workspace" });
    const channel = await send<{ id: string }>("create", "tenant-a");
    const firstRun = await send<{ agentId: string; agentKey: string }>("channel-deliver", "tenant-a", { id: channel.id });
    await send("channel-workspace", "tenant-a", {
      agentId: firstRun.agentId, key: firstRun.agentKey, repoId: "auto-workspace", branch: "refs/heads/working",
    });
    const secondRun = await send<{ agentId: string }>("channel-deliver", "tenant-a", { id: channel.id });
    assert.equal(secondRun.agentId, firstRun.agentId);
    const retained = await send<{ repoId: string; lineage: string; branch: string }>("channel-config", "tenant-a", { agentId: firstRun.agentId });
    assert.equal(retained.repoId, "auto-workspace");
    assert.equal(retained.lineage, "lineage-auto-workspace");
    assert.equal(retained.branch, "refs/heads/working");

    const selected = await send<{ id: string }>("create", "tenant-a", { agentConfig: { repoId: "selected-workspace", branch: "refs/heads/selected" } });
    const selectedRun = await send<{ agentId: string; agentKey: string }>("channel-deliver", "tenant-a", { id: selected.id });
    await send("channel-workspace", "tenant-a", {
      agentId: selectedRun.agentId, key: selectedRun.agentKey, repoId: "auto-workspace", branch: "refs/heads/working",
    });
    await send("channel-deliver", "tenant-a", { id: selected.id });
    const restored = await send<{ repoId: string; lineage: string; branch: string }>("channel-config", "tenant-a", { agentId: selectedRun.agentId });
    assert.equal(restored.repoId, "selected-workspace");
    assert.equal(restored.lineage, "lineage-selected-workspace");
    assert.equal(restored.branch, "refs/heads/selected");
  });

  // Existing schedule rows survive the guarded time_zone migration with UTC defaults.
  await send("schedule-seed", "schedule-agent");
  await send("schedule-init", "schedule-agent");
  const legacy = await send<{ schedules: ScheduleRecord[] }>("schedule-list", "schedule-agent");
  assert.deepEqual(legacy.schedules, [{
    id: "legacy", intervalSeconds: null, cronExpr: "0 8 * * *", prompt: "Legacy UTC",
    nextDueAt: 2000000000000, enabled: false,
  }]);
  const schedule = { id: "chicago", cron: "0 8 * * 1-5", timeZone: "America/Chicago", prompt: "Chicago morning" };
  const chicago = await send<ScheduleRecord>("schedule-create", "schedule-agent", schedule);
  assert.equal(chicago.timeZone, "America/Chicago");
  const fired = await send<{
    from: number; until: number; fired: string[]; schedules: ScheduleRecord[];
  }>("schedule-alarm", "schedule-agent", { id: "chicago" });
  assert.deepEqual(fired.fired, ["Chicago morning"]);
  const nextDue = fired.schedules.find(row => row.id === "chicago")!;
  assert.equal(nextDue.timeZone, "America/Chicago");
  assert.ok(nextDue.nextDueAt >= computeNextScheduleDue(null, schedule.cron, fired.from, schedule.timeZone));
  assert.ok(nextDue.nextDueAt <= computeNextScheduleDue(null, schedule.cron, fired.until, schedule.timeZone));
  const updated = await send<ScheduleRecord>("schedule-create", "schedule-agent", { ...schedule, timeZone: "UTC" });
  assert.equal(updated.timeZone, "UTC");
  const utc = await send<ScheduleRecord>("schedule-create", "schedule-agent", {
    id: "chicago", cron: schedule.cron, prompt: schedule.prompt,
  });
  assert.equal(utc.timeZone, undefined);
  await send("schedule-create", "schedule-agent", { ...schedule, timeZone: "Not/A_Zone" }, 400);

  // Invalid and impossible cron expressions are rejected at creation with HTTP 400.
  for (const badCron of ["@daily", "*/0 * * * *", "0 9 * * MON-FRI", "0 0 31 2 *"]) {
    await send("schedule-create", "schedule-agent", { id: "bad", cron: badCron, prompt: "Invalid" }, 400);
  }

  // Pre-existing invalid/impossible legacy schedule rows are disabled at alarm time instead of firing every minute.
  await send("schedule-seed-invalid", "schedule-agent", { id: "legacy-invalid", cronExpr: "0 0 31 2 *" });
  const afterInvalidAlarm = await send<{ fired: string[]; schedules: ScheduleRecord[] }>(
    "schedule-alarm",
    "schedule-agent",
    { id: "legacy-invalid" },
  );
  assert.deepEqual(afterInvalidAlarm.fired, ["Chicago morning"], "invalid legacy schedule must not fire a run");
  const disabledLegacy = afterInvalidAlarm.schedules.find((row) => row.id === "legacy-invalid");
  assert.ok(disabledLegacy);
  assert.equal(disabledLegacy.enabled, false, "invalid legacy schedule must be disabled at runtime");
});
