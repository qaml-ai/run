import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { unstable_startWorker } from "wrangler";
import { agentsView } from "./helpers/run-report.ts";
import { CamelRun } from "../sdk/src/index.ts";

/**
 * TenantDO concurrency leases: acquireSlot grants a TTL and renewSlot extends it while the run is
 * alive. Before renewSlot existed the 600 s TTL was the whole budget, so a run past ten minutes
 * stopped counting towards concurrency_limit and the /ops busy count exactly when it was expensive.
 */
test("concurrency lease is renewable past its TTL, and a lapsed lease cannot reclaim a reassigned slot", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "native-concurrency-slot-"));
  const config = join(dir, "wrangler.json");
  const admin = "fixture-slot-admin";
  writeFileSync(
    config,
    JSON.stringify({
      name: "native-concurrency-slot-test",
      main: fileURLToPath(new URL("./fixtures/concurrency-slot-worker.ts", import.meta.url)),
      compatibility_date: "2026-11-05",
      compatibility_flags: ["nodejs_compat", "enhanced_error_serialization"],
      vars: { ADMIN_SECRET: admin, VAULT_SECRET: "fixture-slot-vault-32-bytes-minimum!", DEFAULT_MODEL: "mock/default" },
      durable_objects: {
        bindings: [
          { name: "TENANT_DO", class_name: "TenantDO" },
          { name: "AGENT_DO", class_name: "AgentDO" },
        ],
      },
      migrations: [{ tag: "v1", new_sqlite_classes: ["TenantDO", "AgentDO"] }],
    }),
  );
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const worker = await unstable_startWorker({ config, dev: { persist: false, logLevel: "none" } });
  t.after(() => worker.dispose());
  const origin = "https://slot.test";
  const fetcher = worker.fetch.bind(worker) as unknown as typeof fetch;
  const owner = await CamelRun.createTenant({ baseUrl: origin, fetch: fetcher, adminKey: admin, name: "slot-owner", initialCreditsUsd: 1 });

  const slot = async <T>(action: string, body: Record<string, unknown> = {}): Promise<{ status: number; json: T }> => {
    const res = await worker.fetch(`${origin}/_slot_fixture/${owner.tenantId}/${action}`, {
      method: "POST",
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(5000),
    });
    return { status: res.status, json: (await res.json()) as T };
  };
  await t.test("each release sweeps at most 500 entries and continues past live tombstones", async () => {
    assert.deepEqual((await slot("sweep")).json, [[2, 501], [1, 501], [0, 501]]);
  });

  const busy = async () => (await slot<{ active: number; limit: number }>("busy")).json.active;

  const camel = new CamelRun({ baseUrl: origin, fetch: fetcher, apiKey: owner.apiKey });
  t.after(() => camel.close());
  const agent = await camel.agents.upsert("reported", { model: "mock/default" });
  const listed = async () => (await agentsView(origin, owner.apiKey, fetcher)).agents.find(a => a.id === agent.id)!;
  assert.equal((await slot("report", { runId: "reported", agentId: agent.id })).status, 200);
  assert.equal((await listed()).latestRun?.status, "running");
  assert.equal((await listed()).running, false);
  await slot("acquire", { runId: "reported", agentId: agent.id });
  assert.equal((await listed()).running, true);
  await slot("release", { runId: "reported" });
  assert.equal((await listed()).running, false);

  await slot("limit", { limit: 1 });

  // A short lease lapses: the run stops counting as busy.
  const acquired = await slot<{ acquired: true; active: number }>("acquire", { runId: "run-a", agentId: "agent-a", ttlMs: 400 });
  assert.equal(acquired.status, 200);
  assert.equal(await busy(), 1);
  await new Promise((r) => setTimeout(r, 600));
  assert.equal(await busy(), 0, "lease expired without renewal");

  // Renewal re-inserts the lapsed lease (the run was admitted and is still running) and extends it.
  const renewed = await slot<{ expiresAt: number }>("renew", { runId: "run-a", agentId: "agent-a", ttlMs: 60_000 });
  assert.equal(renewed.status, 200);
  assert.ok(renewed.json.expiresAt > Date.now() + 30_000);
  assert.equal(await busy(), 1);

  // The limit (1) is enforced for a second agent, but renewing the admitted run never trips it.
  const second = await slot<{ error?: { code: string } }>("acquire", { runId: "run-b", agentId: "agent-b" });
  assert.equal(second.status, 429);
  assert.equal(second.json.error?.code, "concurrency_limit_exceeded");
  const renewedAgain = await slot<{ expiresAt: number }>("renew", { runId: "run-a", agentId: "agent-a", ttlMs: 120_000 });
  assert.equal(renewedAgain.status, 200);
  assert.ok(renewedAgain.json.expiresAt > renewed.json.expiresAt);
  assert.equal(await busy(), 1);

  // Release frees the slot for the next run.
  assert.equal((await slot("release", { runId: "run-a" })).status, 200);
  assert.equal(await busy(), 0);
  assert.equal((await slot("acquire", { runId: "run-b", agentId: "agent-b" })).status, 200);
  assert.equal(await busy(), 1);

  // A lapsed lease cannot reclaim a slot that was reassigned to another run.
  assert.equal((await slot("release", { runId: "run-b" })).status, 200);
  assert.equal((await slot("acquire", { runId: "run-lapsed", agentId: "agent-lapsed", ttlMs: 400 })).status, 200);
  await new Promise((r) => setTimeout(r, 600));
  assert.equal(await busy(), 0);
  assert.equal((await slot("acquire", { runId: "run-next", agentId: "agent-next" })).status, 200);
  assert.equal(await busy(), 1);
  const reclaimed = await slot<{ error?: { code: string } }>("renew", { runId: "run-lapsed", agentId: "agent-lapsed", ttlMs: 60_000 });
  assert.equal(reclaimed.status, 429);
  assert.equal(reclaimed.json.error?.code, "concurrency_limit_exceeded");
  assert.equal(await busy(), 1);
  // Once the slot is free, the same late renewal can re-admit the run.
  assert.equal((await slot("release", { runId: "run-next" })).status, 200);
  const readmitted = await slot<{ expiresAt: number }>("renew", { runId: "run-lapsed", agentId: "agent-lapsed", ttlMs: 60_000 });
  assert.equal(readmitted.status, 200);
  assert.equal(await busy(), 1);
});

test("renewSlot caps the TTL and a renew after release does not resurrect the lease", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "native-concurrency-slot-cap-"));
  const config = join(dir, "wrangler.json");
  const admin = "fixture-slot-admin";
  writeFileSync(
    config,
    JSON.stringify({
      name: "native-concurrency-slot-cap-test",
      main: fileURLToPath(new URL("./fixtures/concurrency-slot-worker.ts", import.meta.url)),
      compatibility_date: "2026-11-05",
      compatibility_flags: ["nodejs_compat", "enhanced_error_serialization"],
      vars: { ADMIN_SECRET: admin, VAULT_SECRET: "fixture-slot-vault-32-bytes-minimum!", DEFAULT_MODEL: "mock/default" },
      durable_objects: {
        bindings: [
          { name: "TENANT_DO", class_name: "TenantDO" },
          { name: "AGENT_DO", class_name: "AgentDO" },
        ],
      },
      migrations: [{ tag: "v1", new_sqlite_classes: ["TenantDO", "AgentDO"] }],
    }),
  );
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const worker = await unstable_startWorker({ config, dev: { persist: false, logLevel: "none" } });
  t.after(() => worker.dispose());
  const origin = "https://slot.test";
  const fetcher = worker.fetch.bind(worker) as unknown as typeof fetch;
  const owner = await CamelRun.createTenant({ baseUrl: origin, fetch: fetcher, adminKey: admin, name: "slot-cap-owner", initialCreditsUsd: 1 });
  const slot = async <T>(action: string, body: Record<string, unknown> = {}): Promise<{ status: number; json: T }> => {
    const res = await worker.fetch(`${origin}/_slot_fixture/${owner.tenantId}/${action}`, {
      method: "POST",
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(5000),
    });
    return { status: res.status, json: (await res.json()) as T };
  };
  const busy = async () => (await slot<{ active: number }>("busy")).json.active;

  // A model-controlled timeout cannot pin a lease for months: renewal is capped at 30 minutes.
  await slot("acquire", { runId: "run-cap", agentId: "agent-cap" });
  const huge = await slot<{ expiresAt: number }>("renew", { runId: "run-cap", agentId: "agent-cap", ttlMs: 10_000_000_000 });
  assert.ok(huge.json.expiresAt <= Date.now() + 30 * 60_000 + 1000, "TTL capped at 30 min");
  assert.ok(huge.json.expiresAt > Date.now() + 29 * 60_000);

  // A late renew (a waitUntil RPC that lands after the awaited release) must not resurrect the lease.
  assert.equal(await busy(), 1);
  await slot("release", { runId: "run-cap" });
  assert.equal(await busy(), 0);
  await slot("renew", { runId: "run-cap", agentId: "agent-cap", ttlMs: 60_000 });
  assert.equal(await busy(), 0, "renew after release left no lease");
});
