import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { unstable_startWorker } from "wrangler";
import { durableTaskConfig, type DurableTaskEngine } from "./durable-task-engines.ts";

/**
 * CAMELFS_BASE=snapshot (camelfs/base-snapshot.ts, camelfs/snapshot-workflows.ts): the real registry and the real
 * CamelfsBaseWorkflow on Miniflare's Workflows engine, with the container operations faked (fixtures/
 * camelfs-base-workflow-worker.ts). Builds join one Workflow instance per generation, a canary that cannot restore the
 * snapshot rebuilds it and then its environments, a failed build is an explicit status, and boots wait or are refused.
 */

interface Status { key: string; state: string; generation: number; snapshotId?: string; error?: string; workflowId: string; lastCanary?: { ok: boolean } }
interface Control { counts: Record<string, number>; rebased: Array<{ envKey: string; snapshotId: string }> }

export function camelfsBaseSnapshotSuite(engine: DurableTaskEngine): void {
  test(`the base snapshot registry and its build Workflow (${engine})`, { timeout: 240_000 }, async (t) => {
  const tasks = durableTaskConfig(engine, [{ name: "camelfs-base-test-base", binding: "CAMELFS_BASE_WORKFLOW", class_name: "CamelfsBaseWorkflow" }]);
  const directory = mkdtempSync(join(tmpdir(), "camelfs-base-"));
  const config = join(directory, "wrangler.json");
  writeFileSync(config, JSON.stringify({
    name: `camelfs-base-test-${engine}`,
    main: fileURLToPath(new URL("../fixtures/camelfs-base-workflow-worker.ts", import.meta.url)),
    compatibility_date: "2026-11-05",
    compatibility_flags: ["nodejs_compat", "enhanced_error_serialization"],
    vars: { CAMELFS_BASE: "snapshot", CAMELFS_BASE_TEST_HOOKS: "true", CAMELFS_BACKEND: "cloudflare", VAULT_SECRET: "test-vault-secret-32-bytes-minimum!!", ADMIN_SECRET: "admin", ...tasks.vars },
    durable_objects: { bindings: [{ name: "CAMELFS_CONTAINER_DO", class_name: "CamelfsContainerDO" }, ...tasks.durableObjects] },
    migrations: [{ tag: "v1", new_sqlite_classes: ["CamelfsContainerDO", ...tasks.sqliteClasses] }],
    r2_buckets: [{ binding: "CAMELFS_BASE_BUCKET", bucket_name: "camelfs-base-test" }],
    ...(tasks.workflows.length ? { workflows: tasks.workflows } : {}),
  }));
  const worker = await unstable_startWorker({ config, dev: { persist: false, logLevel: "none" } });
  t.after(async () => {
    await worker.dispose();
    rmSync(directory, { recursive: true, force: true });
  });
  const origin = (await worker.url).origin;
  const call = async <T>(path: string, body?: unknown, expectStatus = 200): Promise<T> => {
    const res = await fetch(`${origin}${path}`, body === undefined ? {} : { method: "POST", body: JSON.stringify(body) });
    const value = await res.json();
    assert.equal(res.status, expectStatus, `${path}: ${JSON.stringify(value)}`);
    return value as T;
  };
  const until = async (what: string, ok: (s: Status) => boolean): Promise<Status> => {
    const deadline = Date.now() + 60_000;
    for (;;) {
      const s = await call<Status>("/status");
      if (s && ok(s)) return s;
      if (Date.now() > deadline) assert.fail(`timed out waiting for ${what}: ${JSON.stringify(s)}`);
      await new Promise((r) => setTimeout(r, 250));
    }
  };

  await t.test("a deploy's first requests join one build; the snapshot is recorded after a test restore", async () => {
    const { key } = await call<{ key: string }>("/key");
    assert.match(key, /^base-[0-9a-f]{32}$/);
    const asked = await Promise.all(Array.from({ length: 8 }, () => call<Status>("/ensure", {})));
    for (const s of asked) {
      assert.equal(s.generation, 1);
      assert.equal(s.workflowId, `${key}-g1`);
    }
    const ready = await until("the first build", (s) => s.state === "ready");
    assert.match(ready.snapshotId!, /^snap-/);
    const c = await call<Control>("/control");
    assert.equal(c.counts.builderStart, 1, "one build for eight requests");
    assert.equal(c.counts.builderSnapshot, 1);
    assert.equal(c.counts.probe, 1, "the new snapshot is test-restored before it is recorded");
    const resolved = await call<{ key: string; snapshotId: string }>("/resolve", { waitMs: 1_000 });
    assert.deepEqual(resolved, { key, snapshotId: ready.snapshotId });
  });

  await t.test("the canary restores a good snapshot and changes nothing", async () => {
    const before = await call<Status>("/status");
    const canary = await call<{ ok: boolean }>("/canary", {});
    assert.equal(canary.ok, true);
    const after = await call<Status>("/status");
    assert.equal(after.generation, before.generation);
    assert.equal(after.snapshotId, before.snapshotId);
    assert.equal(after.lastCanary?.ok, true);
  });

  await t.test("a snapshot that no longer restores is rebuilt by the canary, then its environments", async () => {
    const envKey = `env-${"a".repeat(32)}`;
    await call("/register-env", { tenantId: "tenant-1", envKey });
    const broken = await call<Status>("/invalidate", {});
    assert.equal(broken.state, "ready");
    assert.doesNotMatch(broken.snapshotId!, /^snap-/);
    const canary = await call<{ ok: boolean; rebuilding: boolean }>("/canary", {});
    assert.deepEqual([canary.ok, canary.rebuilding], [false, true]);
    const rebuilt = await until("the rebuild", (s) => s.generation === 2 && s.state === "ready");
    assert.match(rebuilt.snapshotId!, /^snap-/);
    const c = await call<Control>("/control");
    assert.deepEqual(c.rebased, [{ envKey, snapshotId: rebuilt.snapshotId }], "the environment is rebuilt on the new snapshot");
  });

  await t.test("a boot's failed-restore report is checked before anything is rebuilt", async () => {
    const before = await call<Status>("/status");
    await call("/restore-failed", { snapshotId: before.snapshotId });
    await new Promise((r) => setTimeout(r, 2_000));
    const after = await call<Status>("/status");
    assert.equal(after.generation, before.generation, "a snapshot that still restores is kept");
    assert.equal(after.snapshotId, before.snapshotId);
  });

  await t.test("boots wait for a build in progress, then are refused with an explicit status", async () => {
    await call("/control", { installDelayMs: 4_000 });
    const building = await call<Status>("/ensure", { force: true });
    assert.equal(building.state, "building");
    const refused = await call<{ error: { code: string; message: string } }>("/resolve", { waitMs: 500 }, 503);
    assert.equal(refused.error.code, "sandbox_base_rebuilding");
    const waited = await call<{ snapshotId: string }>("/resolve", { waitMs: 30_000 });
    const ready = await call<Status>("/status");
    assert.equal(ready.state, "ready");
    assert.equal(waited.snapshotId, ready.snapshotId);
    await call("/control", { installDelayMs: 0 });
  });

  await t.test("a failed build is recorded with its reason, refuses boots, and is not retried at once", async () => {
    await call("/control", { failArtifacts: true });
    const building = await call<Status>("/ensure", { force: true });
    const failed = await until("the failure", (s) => s.generation === building.generation && s.state === "failed");
    assert.match(failed.error!, /not published/);
    const refused = await call<{ error: { code: string } }>("/resolve", { waitMs: 1_000 }, 503);
    assert.equal(refused.error.code, "sandbox_base_failed");
    const again = await call<Status>("/ensure", {});
    assert.equal(again.generation, failed.generation, "a failed build waits for the retry interval");
    await call("/control", { failArtifacts: false });
    const forced = await call<Status>("/ensure", { force: true });
    assert.equal(forced.generation, failed.generation + 1);
    await until("the retried build", (s) => s.generation === forced.generation && s.state === "ready");
  });

  await t.test("the artifact gateway serves only the compiled bytes", async () => {
    const good = await call<{ status: number; text: string; streamError: string }>("/gateway", { variant: "good" });
    assert.deepEqual([good.status, good.text, good.streamError], [200, "daemon bytes v1", ""]);
    const tampered = await call<{ status: number; streamError: string }>("/gateway", { variant: "tampered" });
    assert.equal(tampered.status, 200);
    assert.match(tampered.streamError, /sha256/, "same size, other bytes: the stream fails at its end");
    const short = await call<{ status: number }>("/gateway", { variant: "short" });
    assert.equal(short.status, 409);
    const missing = await call<{ status: number }>("/gateway", { variant: "missing" });
    assert.equal(missing.status, 404);
  });

  await t.test("the build script checks every artifact and the image's hardening before the snapshot", async () => {
    const script = await (await fetch(`${origin}/build-script`)).text();
    assert.match(script, /sha256sum -c --quiet -/);
    assert.match(script, /file:\/opt\/camelrun-base\/repo/);
    assert.doesNotMatch(script, /deb\.debian\.org|http:\/\/(?!camelfs-base\.internal)/, "apt reads only the verified local repository");
    assert.match(script, /test "\$\(id -u node\)" = 1000/);
    assert.match(script, /test ! -e \/etc\/ld\.so\.preload/);
    assert.match(script, /camelfs-cf-containerd digest\)" = "[0-9a-f]{64}"/);
  });
});
}
