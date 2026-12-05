/**
 * The ops rollup (worker/src/ops-rollup.ts, docs/OPS_ROLLUP.md) in workerd: the Workflow fills D1 from real TenantDOs,
 * a rerun of a slot ends with the same figures, reports from D1 equal the live fan-out on the same fixtures, and a
 * report stays at its slot's as_of (and says so) until the next slot.
 */
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { fileURLToPath } from "node:url";
import { unstable_startWorker } from "wrangler";
import type { AdminSnapshotInfo, AdminUsage } from "../../shared/ops-types.ts";

const ADMIN_KEY = "test-admin-secret-ops-rollup";
const VAULT_SECRET = "test-vault-secret-ops-rollup-0123456789";
const v2 = fileURLToPath(new URL("..", import.meta.url));

async function startRollupWorker(t: TestContext, opts: { main?: string; tenantClass?: string } = {}) {
  const tenantClass = opts.tenantClass ?? "TenantDO";
  const dir = mkdtempSync(join(tmpdir(), "camelrun-ops-rollup-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const persist = join(dir, "state");
  const config = join(dir, "wrangler.json");
  writeFileSync(config, JSON.stringify({
    name: "ops-rollup-test",
    main: opts.main ?? join(v2, "worker/src/index.ts"),
    compatibility_date: "2026-11-05",
    compatibility_flags: ["nodejs_compat", "enhanced_error_serialization"],
    vars: {
      DURABLE_TASK_ENGINE: "cloudflare_workflows",
      ADMIN_SECRET: ADMIN_KEY,
      VAULT_SECRET,
      OPS_INTERNAL_DOMAINS: "camelai.com,qaml.ai",
      OPS_REPORT_SOURCE: "d1",
      SIGNUP_MODE: "open",
      SIGNUP_IP_LIMIT: "20",
    },
    d1_databases: [{ binding: "OPS_DB", database_name: "ops-rollup-test", database_id: "ops-rollup-test", migrations_dir: join(v2, "worker/migrations/ops") }],
    workflows: [{ binding: "OPS_ROLLUP_WORKFLOW", name: "ops-rollup-test", class_name: "OpsRollupWorkflow" }],
    durable_objects: {
      bindings: [
        { name: "TENANT_DO", class_name: tenantClass },
        { name: "AGENT_DO", class_name: "AgentDO" },
        { name: "VOICE_CALL_DO", class_name: "VoiceCallDO" },
        { name: "SIGNUP_GUARD_DO", class_name: "SignupGuardDO" },
      ],
    },
    migrations: [
      { tag: "v1", new_sqlite_classes: [tenantClass, "AgentDO"] },
      { tag: "v2", new_sqlite_classes: ["VoiceCallDO"] },
      { tag: "signup-guard", new_sqlite_classes: ["SignupGuardDO"] },
    ],
  }));

  // The D1 migrations, applied as a deploy does (here to local state the dev Worker then reads).
  const applied = spawnSync(join(v2, "node_modules/.bin/wrangler"), ["d1", "migrations", "apply", "OPS_DB", "--local", "--persist-to", persist, "-c", config], {
    cwd: v2, encoding: "utf8", env: { ...process.env, CI: "1", XDG_CONFIG_HOME: join(dir, "xdg"), WRANGLER_LOG_PATH: join(dir, "logs") },
  });
  assert.equal(applied.status, 0, `${applied.stdout}\n${applied.stderr}`);

  const worker = await unstable_startWorker({
    config,
    dev: { persist, logLevel: "none", server: { hostname: "127.0.0.1", port: 0 }, inspector: false },
  });
  t.after(() => worker.dispose());

  const req = (path: string, init: { method?: string; body?: unknown; key?: string; headers?: Record<string, string> } = {}) =>
    worker.fetch(`https://ops-rollup.test${path}`, {
      method: init.method ?? "GET",
      headers: {
        ...(init.key ? { Authorization: `Bearer ${init.key}` } : { "X-Admin-Key": ADMIN_KEY, "X-Ops-Viewer": "ops@camelai.com" }),
        ...(init.body !== undefined ? { "Content-Type": "application/json" } : {}),
        ...(init.headers ?? {}),
      },
      ...(init.body !== undefined ? { body: JSON.stringify(init.body) } : {}),
      signal: AbortSignal.timeout(30_000),
    });
  const json = async <T>(path: string, status = 200): Promise<T> => {
    const res = await req(path);
    const text = await res.text();
    assert.equal(res.status, status, `${path}: ${text}`);
    return JSON.parse(text) as T;
  };
  const waitFor = async (query: string) => {
    const until = Date.now() + 90_000;
    for (;;) {
      const state = await json<SlotState>(`/v2/admin/ops/rollup?${query}`);
      if (state.workflow?.state === "errored") assert.fail(`rollup errored: ${JSON.stringify(state.workflow.error)}`);
      if (state.workflow?.state === "complete" && state.slot?.status === "complete") return state;
      if (Date.now() > until) assert.fail(`rollup did not finish: ${JSON.stringify(state)}`);
      await new Promise((resolve) => setTimeout(resolve, 250));
    }
  };
  return { req, json, waitFor };
}

type SlotState = {
  slot: { status: string; captured: number; registered: number; failed: number; legacy: number; as_of: number } | null;
  workflow: { state: string; error: unknown } | null;
};

// `generated_at` is the request's time; `snapshot` says where the figures come from. Everything else must match.
const strip = (body: Record<string, unknown>) => {
  const { snapshot: _s, generated_at: _g, ...rest } = body;
  return rest;
};
const diff = (a: unknown, b: unknown, path = "$"): string[] => {
  if (JSON.stringify(a) === JSON.stringify(b)) return [];
  if (a && b && typeof a === "object" && typeof b === "object") {
    const keys = new Set([...Object.keys(a), ...Object.keys(b)]);
    return [...keys].flatMap((k) => diff((a as Record<string, unknown>)[k], (b as Record<string, unknown>)[k], `${path}.${k}`));
  }
  return [`${path}: ${JSON.stringify(a)} != ${JSON.stringify(b)}`];
};
const same = (a: Record<string, unknown>, b: Record<string, unknown>, what: string) =>
  assert.deepEqual(diff(strip(a), strip(b)).slice(0, 20), [], what);

test("ops rollup: the Workflow fills D1, reruns are idempotent, D1 reports equal live ones and show their age", { timeout: 240_000 }, async (t) => {
  const { req, json, waitFor } = await startRollupWorker(t);
  // No slot yet: reports say so rather than read anything else.
  const pending = await json<{ error: { code: string } | string; code?: string }>("/v2/admin/ops/growth?days=30", 503);
  assert.match(JSON.stringify(pending), /ops_rollup_pending/);

  // Fixtures: a self-serve GitHub account with an agent and two runs, a staff account and an operator tenant.
  const ann = await (await req("/v2/admin/console/oauth-login", {
    method: "POST",
    body: { provider: "github", emailVerified: true, externalId: "2001", email: "ann@example.com", login: "ann-dev", name: "Ann" },
  })).json() as { tenantId: string; apiKey: string };
  assert.ok(ann.apiKey);
  assert.equal((await req("/v2/admin/console/oauth-login", {
    method: "POST", body: { provider: "google", emailVerified: true, externalId: "staff-2", email: "alex@camelai.com", name: "Alex" },
  })).status, 200);
  const botRes = await req("/v2/tenants", { method: "POST", body: { name: "camel-bots", initialCreditsUsd: 50, kind: "operator" } });
  assert.equal(botRes.status, 201);
  const bot = await botRes.json() as { apiKey: string };
  assert.equal((await req("/v2/admin/ops/account/credits", { method: "POST", body: { tenantId: ann.tenantId, amountUsd: 25, note: "Welcome" } })).status, 200);
  const put = await req("/v2/agents/helper", { method: "PUT", key: ann.apiKey, body: { model: "mock/echo", builtins: ["web_search"], prompt: "Hello", wait: true } });
  assert.equal(put.status, 201, await put.clone().text());
  assert.equal((await req("/v2/agents/helper/runs", { method: "POST", key: ann.apiKey, body: { prompt: "Again", wait: true } })).status, 200);
  assert.equal((await req("/v2/agents/bot", { method: "PUT", key: bot.apiKey, body: { model: "mock/echo", prompt: "Hi", wait: true } })).status, 201);

  // 1. The rollup: one slot reads every registered tenant into D1.
  const started = await req("/v2/admin/ops/rollup", { method: "POST", body: { slot: "test-1" } });
  assert.equal(started.status, 202, await started.clone().text());
  const first = await started.json() as { id: string; created: boolean; asOf: number };
  assert.equal(first.id, "ops-rollup-test-1");
  assert.equal(first.created, true);
  const done = await waitFor("slot=test-1");
  assert.equal(done.slot!.registered, 3);
  assert.equal(done.slot!.captured, 3);
  assert.equal(done.slot!.failed, 0);
  assert.equal(done.slot!.legacy, 0, "every object here answers opsRollupSupport");

  // 2. Parity: the D1 report equals the live fan-out on the same fixtures.
  const reports = [
    "/v2/admin/ops/growth?days=30",
    "/v2/admin/ops/usage?days=30",
    "/v2/admin/ops/usage?days=7",
    "/v2/admin/ops/revenue?days=30",
    "/v2/admin/ops/acquisition?days=30",
    "/v2/admin/ops/mcp?days=30",
    "/v2/admin/ops/activity-trend?days=14",
    "/v2/admin/ops/product-signals?time_zone=UTC",
  ];
  const fromD1 = new Map<string, Record<string, unknown>>();
  for (const path of reports) {
    const d1 = await json<Record<string, unknown> & { snapshot: AdminSnapshotInfo }>(path);
    const live = await json<Record<string, unknown> & { snapshot: AdminSnapshotInfo }>(`${path}&source=live`);
    assert.equal(d1.snapshot.source, "d1", path);
    assert.equal(d1.snapshot.slot, "test-1", path);
    assert.equal(d1.snapshot.as_of, new Date(first.asOf).toISOString(), path);
    assert.equal(live.snapshot.source, "live", path);
    same(d1, live, `${path}: D1 and live differ`);
    fromD1.set(path, d1);
  }
  const usage = fromD1.get("/v2/admin/ops/usage?days=30") as unknown as AdminUsage;
  assert.equal(usage.tiles.self_serve_responses.current, 2);
  assert.equal(usage.tiles.agents_ran.current, 2);
  const health = await req("/v2/admin/ops/health?days=30");
  assert.equal(health.status, 200, await health.clone().text());
  assert.equal(health.headers.get("x-ops-report-source"), "d1");
  const tenants = await json<{ tenants: Array<{ tenantId: string }>; snapshot: AdminSnapshotInfo }>("/v2/admin/ops/tenants");
  const liveTenants = await json<{ tenants: Array<{ tenantId: string }> }>("/v2/admin/ops/tenants?source=live");
  assert.equal(tenants.snapshot.source, "d1");
  assert.equal(tenants.tenants.length, 3);
  assert.deepEqual(tenants.tenants, liveTenants.tenants);
  // Customer health's new-customers list: kept by the slot for the console's and the MCP tool's windows.
  for (const query of ["days=14&limit=50", "days=30&limit=100"]) {
    const d1 = await json<Record<string, unknown> & { snapshot: AdminSnapshotInfo }>(`/v2/admin/ops/customer-health?${query}`);
    assert.equal(d1.snapshot.source, "d1");
    assert.equal(d1.snapshot.slot, "test-1");
    same(d1, await json(`/v2/admin/ops/customer-health?${query}&source=live`), `customer-health ${query}`);
  }
  assert.match(JSON.stringify(await json("/v2/admin/ops/customer-health?days=3&limit=10", 400)), /ops_window_not_rolled_up/);
  // Agent and end-user counts exist for the rolled-up windows only, and another one is refused by name.
  assert.match(JSON.stringify(await json("/v2/admin/ops/usage?days=3", 400)), /ops_window_not_rolled_up/);

  // 3. Idempotent: the same slot again joins the first instance; a rerun of the slot ends with the same figures.
  const again = await (await req("/v2/admin/ops/rollup", { method: "POST", body: { slot: "test-1" } })).json() as { created: boolean };
  assert.equal(again.created, false);
  const rerun = await req("/v2/admin/ops/rollup", { method: "POST", body: { slot: "test-1", rerun: true } });
  assert.equal(rerun.status, 202, await rerun.clone().text());
  const rerunId = (await rerun.json() as { id: string; asOf: number }).id;
  assert.notEqual(rerunId, first.id);
  const rerunDone = await waitFor(`slot=test-1&instance=${rerunId}`);
  assert.equal(rerunDone.slot!.captured, 3);
  assert.equal(rerunDone.slot!.as_of, first.asOf);
  for (const path of reports) {
    const body = await json<Record<string, unknown>>(path);
    same(body, fromD1.get(path)!, `${path}: a rerun of the slot changed the figures`);
  }

  // 4. Staleness: new usage is not in the D1 figures until the next slot, and the report says how old they are.
  assert.equal((await req("/v2/agents/helper/runs", { method: "POST", key: ann.apiKey, body: { prompt: "Third", wait: true } })).status, 200);
  const stale = await json<AdminUsage & { snapshot: AdminSnapshotInfo }>("/v2/admin/ops/usage?days=30");
  const fresh = await json<AdminUsage>("/v2/admin/ops/usage?days=30&source=live");
  assert.equal(stale.tiles.self_serve_responses.current, 2, "D1 is as of the slot");
  assert.equal(fresh.tiles.self_serve_responses.current, 3);
  assert.equal(stale.snapshot.as_of, new Date(first.asOf).toISOString());
  assert.ok(stale.snapshot.age_seconds >= 0);
  assert.equal(stale.snapshot.stale_tenants, 0);
  assert.equal((await req("/v2/admin/ops/rollup", { method: "POST", body: { slot: "test-2" } })).status, 202);
  await waitFor("slot=test-2");
  const next = await json<AdminUsage & { snapshot: AdminSnapshotInfo }>("/v2/admin/ops/usage?days=30");
  assert.equal(next.snapshot.slot, "test-2");
  assert.equal(next.tiles.self_serve_responses.current, 3);
  const liveNext = await json<AdminUsage & { snapshot: AdminSnapshotInfo }>("/v2/admin/ops/usage?days=30&source=live");
  same(next as unknown as Record<string, unknown>, liveNext as unknown as Record<string, unknown>, "usage after the next slot");
});

test("ops rollup: a TenantDO on code from before the rollup RPC is read with getOpsSnapshot, with the same figures", { timeout: 240_000 }, async (t) => {
  const { req, json, waitFor } = await startRollupWorker(t, {
    main: join(v2, "tests/fixtures/ops-rollup-skew-worker.ts"),
    tenantClass: "OldTenantDO",
  });
  const ann = await (await req("/v2/admin/console/oauth-login", {
    method: "POST",
    body: { provider: "github", emailVerified: true, externalId: "3001", email: "old@example.com", login: "old-dev", name: "Old" },
  })).json() as { tenantId: string; apiKey: string };
  assert.equal((await req("/v2/admin/ops/account/credits", { method: "POST", body: { tenantId: ann.tenantId, amountUsd: 5, note: "Welcome" } })).status, 200);
  assert.equal((await req("/v2/agents/helper", { method: "PUT", key: ann.apiKey, body: { model: "mock/echo", prompt: "Hello", wait: true } })).status, 201);
  assert.equal((await req("/v2/admin/ops/rollup", { method: "POST", body: { slot: "skew-1" } })).status, 202);
  const done = await waitFor("slot=skew-1");
  assert.equal(done.slot!.captured, 1);
  assert.equal(done.slot!.legacy, 1, "the old object is counted as read the older way");
  for (const path of ["/v2/admin/ops/usage?days=30", "/v2/admin/ops/usage?days=7", "/v2/admin/ops/growth?days=30", "/v2/admin/ops/revenue?days=30"]) {
    same(await json(path), await json(`${path}&source=live`), `${path}: D1 (legacy read) and live differ`);
  }
});

test("ops rollup RCU: paused slot never blanks or mutates readers, atomic switch on finish, slow older slot does not regress, and pruning retains 2 complete + running slots", { timeout: 240_000 }, async (t) => {
  const { req, json } = await startRollupWorker(t, { main: join(v2, "tests/fixtures/ops-rollup-rcu-worker.ts") });
  const postTest = async <T>(path: string, body: unknown): Promise<T> => {
    const res = await req(path, { method: "POST", body });
    const text = await res.text();
    assert.equal(res.status, 200, `${path}: ${text}`);
    return JSON.parse(text) as T;
  };
  const runManualSlot = async (slot: string, asOf: number) => {
    const { registered } = await postTest<{ registered: number }>("/_test/rollup/copy-registry", { slot, asOf });
    const batch = await postTest<{ captured: number; legacy: number; missing: number; failed: number }>("/_test/rollup/capture-batch", { slot, asOf, batch: 0 });
    for (const [days, limit] of [[7, 100], [14, 100], [30, 100], [90, 100], [14, 50]] as const) {
      await postTest("/_test/rollup/capture-customer-health", { slot, asOf, days, limit });
    }
    await postTest("/_test/rollup/finish-slot", { slot, totals: { registered, ...batch } });
  };

  // Seed Slot A tenants: X (self-serve with 1 run) and Y (operator with 1 agent).
  const x = await (await req("/v2/admin/console/oauth-login", {
    method: "POST",
    body: { provider: "github", emailVerified: true, externalId: "4001", email: "x@example.com", login: "user-x", name: "User X" },
  })).json() as { tenantId: string; apiKey: string };
  assert.equal((await req("/v2/admin/ops/account/credits", { method: "POST", body: { tenantId: x.tenantId, amountUsd: 10, note: "Init" } })).status, 200);
  assert.equal((await req("/v2/agents/ax", { method: "PUT", key: x.apiKey, body: { model: "mock/echo", prompt: "One", wait: true } })).status, 201);

  const yRes = await req("/v2/tenants", { method: "POST", body: { name: "op-y", initialCreditsUsd: 20, kind: "operator" } });
  assert.equal(yRes.status, 201);
  const y = await yRes.json() as { tenantId: string; apiKey: string };
  assert.equal((await req("/v2/agents/ay", { method: "PUT", key: y.apiKey, body: { model: "mock/echo", prompt: "Op", wait: true } })).status, 201);

  const tB = Date.now();
  const tA = tB - 120_000;
  await runManualSlot("slot-a", tA);

  const readPaths = [
    "/v2/admin/ops/tenants",
    "/v2/admin/ops/growth?days=30",
    "/v2/admin/ops/usage?days=30",
    "/v2/admin/ops/usage?days=7",
    "/v2/admin/ops/revenue?days=30",
    "/v2/admin/ops/acquisition?days=30",
    "/v2/admin/ops/mcp?days=30",
    "/v2/admin/ops/activity-trend?days=14",
    "/v2/admin/ops/product-signals?time_zone=UTC",
    "/v2/admin/ops/customer-health?days=14&limit=50",
    "/v2/admin/ops/customer-health?days=30&limit=100",
    "/v2/admin/ops/customer-health?days=14&limit=100",
  ];
  const slotAResponses = new Map<string, Record<string, unknown>>();
  for (const path of readPaths) {
    const body = await json<Record<string, unknown> & { snapshot: AdminSnapshotInfo }>(path);
    assert.equal(body.snapshot.slot, "slot-a", path);
    slotAResponses.set(path, body);
  }
  assert.equal((slotAResponses.get("/v2/admin/ops/tenants") as { tenants: unknown[] }).tenants.length, 2);
  assert.equal((slotAResponses.get("/v2/admin/ops/usage?days=30") as unknown as AdminUsage).tiles.self_serve_responses.current, 1);

  // Mutate live state: X runs twice more, and new tenant Z joins with its own agent + run.
  assert.equal((await req("/v2/agents/ax/runs", { method: "POST", key: x.apiKey, body: { prompt: "Two", wait: true } })).status, 200);
  assert.equal((await req("/v2/agents/ax/runs", { method: "POST", key: x.apiKey, body: { prompt: "Three", wait: true } })).status, 200);
  const z = await (await req("/v2/admin/console/oauth-login", {
    method: "POST",
    body: { provider: "github", emailVerified: true, externalId: "4002", email: "z@example.com", login: "user-z", name: "User Z" },
  })).json() as { tenantId: string; apiKey: string };
  assert.equal((await req("/v2/admin/ops/account/credits", { method: "POST", body: { tenantId: z.tenantId, amountUsd: 15, note: "Init Z" } })).status, 200);
  assert.equal((await req("/v2/agents/az", { method: "PUT", key: z.apiKey, body: { model: "mock/echo", prompt: "Zed", wait: true } })).status, 201);

  // Start Slot B (copyRegistry + captureBatch + captureCustomerHealth) and PAUSE before finishSlot!
  const { registered: regB } = await postTest<{ registered: number }>("/_test/rollup/copy-registry", { slot: "slot-b", asOf: tB });
  assert.equal(regB, 3);
  const batchB = await postTest<{ captured: number; legacy: number; missing: number; failed: number }>("/_test/rollup/capture-batch", { slot: "slot-b", asOf: tB, batch: 0 });
  assert.equal(batchB.captured, 3);
  for (const [days, limit] of [[7, 100], [14, 100], [30, 100], [90, 100], [14, 50]] as const) {
    await postTest("/_test/rollup/capture-customer-health", { slot: "slot-b", asOf: tB, days, limit });
  }

  // Every reader must STILL return 100% of Slot A's exact tenants, snapshots, usage, and customer health.
  for (const path of readPaths) {
    const duringB = await json<Record<string, unknown> & { snapshot: AdminSnapshotInfo }>(path);
    assert.equal(duringB.snapshot.slot, "slot-a", `${path} stayed on slot-a while slot-b is running`);
    assert.equal(duringB.snapshot.as_of, new Date(tA).toISOString(), path);
    same(duringB, slotAResponses.get(path)!, `${path} changed mid-rollup while slot-b was paused`);
  }
  const healthDuringB = await json<{ snapshot: AdminSnapshotInfo; checks: Array<{ key: string; value: string }> }>("/v2/admin/ops/health?days=30");
  assert.equal(healthDuringB.snapshot.slot, "slot-a");
  assert.equal(healthDuringB.checks.find((c) => c.key === "tenants_registry")?.value, "2 / 2");

  // Finish Slot B: readers switch atomically to Slot B (3 tenants, 4 self-serve responses).
  await postTest("/_test/rollup/finish-slot", { slot: "slot-b", totals: { registered: regB, ...batchB } });
  const slotBUsage = await json<AdminUsage & { snapshot: AdminSnapshotInfo }>("/v2/admin/ops/usage?days=30");
  assert.equal(slotBUsage.snapshot.slot, "slot-b");
  assert.equal(slotBUsage.tiles.self_serve_responses.current, 4);
  const slotBTenants = await json<{ tenants: Array<{ tenantId: string }>; snapshot: AdminSnapshotInfo }>("/v2/admin/ops/tenants");
  assert.equal(slotBTenants.snapshot.slot, "slot-b");
  assert.equal(slotBTenants.tenants.length, 3);
  for (const path of ["/v2/admin/ops/usage?days=30", "/v2/admin/ops/growth?days=30", "/v2/admin/ops/customer-health?days=14&limit=50"]) {
    same(await json(path), await json(`${path}&source=live`), `${path} after atomic switch to slot-b`);
  }

  // Slow older slot finishing AFTER Slot B must NEVER regress latestCompleteSlot() or published data.
  const tOld = tA + 1_000;
  await runManualSlot("slot-old", tOld);
  const afterOldUsage = await json<AdminUsage & { snapshot: AdminSnapshotInfo }>("/v2/admin/ops/usage?days=30");
  assert.equal(afterOldUsage.snapshot.slot, "slot-b", "older slot finishing later must not regress latestCompleteSlot()");
  assert.equal(afterOldUsage.tiles.self_serve_responses.current, 4);
  const afterOldHealth = await json<{ snapshot: AdminSnapshotInfo; accounts: unknown[] }>("/v2/admin/ops/customer-health?days=14&limit=50");
  assert.equal(afterOldHealth.snapshot.slot, "slot-b");
  assert.equal(afterOldHealth.accounts.length, 2);

  // Start a running slot that remains in-progress, then complete two newer slots (slot-c, slot-d):
  // pruning must keep the 2 newest complete slots (slot-c, slot-d) AND preserve slot-running!
  const tRunning = tB + 30_000;
  await postTest("/_test/rollup/copy-registry", { slot: "slot-running", asOf: tRunning });
  await postTest("/_test/rollup/capture-batch", { slot: "slot-running", asOf: tRunning, batch: 0 });
  await postTest("/_test/rollup/capture-customer-health", { slot: "slot-running", asOf: tRunning, days: 14, limit: 50 });

  await runManualSlot("slot-c", tB + 60_000);
  await runManualSlot("slot-d", tB + 120_000);

  for (const table of ["ops_registry_slots", "ops_slot_snapshots", "ops_slot_usage_daily", "ops_customer_health_slots"]) {
    const { results } = await postTest<{ results: Array<{ slot: string }> }>("/_test/ops-db/query", {
      sql: `SELECT DISTINCT slot FROM ${table} ORDER BY slot`,
      params: [],
    });
    assert.deepEqual(results.map((r) => r.slot), ["slot-c", "slot-d", "slot-running"], `${table} keeps 2 newest complete + running`);
  }
});

test("ops rollup RCU: historical+slot usage coalescing preserves immutable >7d days and overrides mutable days", { timeout: 240_000 }, async (t) => {
  const { req, json } = await startRollupWorker(t, { main: join(v2, "tests/fixtures/ops-rollup-rcu-worker.ts") });
  const postTest = async <T>(path: string, body: unknown): Promise<T> => {
    const res = await req(path, { method: "POST", body });
    const text = await res.text();
    assert.equal(res.status, 200, `${path}: ${text}`);
    return JSON.parse(text) as T;
  };

  // Complete a new RCU slot and verify slot rows override overlapping historical rows
  // while non-overlapping historical days from ops_usage_daily are preserved.
  const u = await (await req("/v2/admin/console/oauth-login", {
    method: "POST",
    body: { provider: "github", emailVerified: true, externalId: "4003", email: "coalesce@example.com", login: "coalesce", name: "Coalesce" },
  })).json() as { tenantId: string; apiKey: string };
  assert.equal((await req("/v2/admin/ops/account/credits", { method: "POST", body: { tenantId: u.tenantId, amountUsd: 10, note: "Init" } })).status, 200);
  assert.equal((await req("/v2/agents/ac", { method: "PUT", key: u.apiKey, body: { model: "mock/echo", prompt: "Hi", wait: true } })).status, 201);

  const now = Date.now();
  const today = new Date(now).toISOString().slice(0, 10);
  const histDay = new Date(now - 45 * 86_400_000).toISOString().slice(0, 10);
  const { registered } = await postTest<{ registered: number }>("/_test/rollup/copy-registry", { slot: "rcu-1", asOf: now });
  const batch = await postTest<{ captured: number; legacy: number; missing: number; failed: number }>("/_test/rollup/capture-batch", { slot: "rcu-1", asOf: now, batch: 0 });
  await postTest("/_test/rollup/finish-slot", { slot: "rcu-1", totals: { registered, ...batch } });

  // Inject an immutable historical day (45d ago) and a stale today row into ops_usage_daily; ops_slot_usage_daily has today's real count (1).
  await postTest("/_test/ops-db/run", {
    sql: `INSERT INTO ops_usage_daily (tenant_id, day, model, runs_count, own_key_runs, input_tokens, output_tokens, vm_ms, agent_ms, cost_usd, captured_at)
          VALUES (?1, ?2, 'mock/echo', 7, 0, 70, 14, 200, 100, 0.7, ?3)
          ON CONFLICT (tenant_id, day, model) DO UPDATE SET runs_count = excluded.runs_count`,
    params: [u.tenantId, histDay, now],
  });
  await postTest("/_test/ops-db/run", {
    sql: `UPDATE ops_usage_daily SET runs_count = 999 WHERE tenant_id = ?1 AND day = ?2 AND model = 'mock/echo'`,
    params: [u.tenantId, today],
  });
  const coalesced = await json<AdminUsage & { snapshot: AdminSnapshotInfo }>("/v2/admin/ops/usage?days=90");
  assert.equal(coalesced.snapshot.slot, "rcu-1");
  // 7 historical + 1 coalesced today (not 999 and not 7 + 1 + 999)
  assert.equal(coalesced.tiles.self_serve_responses.current, 8);
});
