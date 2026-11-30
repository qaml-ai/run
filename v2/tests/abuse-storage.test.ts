import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { unstable_startWorker } from "wrangler";

test("mutable R2 accounting follows committed objects despite delayed responses", { timeout: 120_000 }, async t => {
  const dir = mkdtempSync(join(tmpdir(), "abuse-storage-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const config = join(dir, "wrangler.json");
  writeFileSync(config, JSON.stringify({
    name: "abuse-storage-test",
    main: fileURLToPath(new URL("./fixtures/abuse-storage-worker.ts", import.meta.url)),
    compatibility_date: "2026-11-05",
    compatibility_flags: ["nodejs_compat", "enhanced_error_serialization"],
    vars: { ADMIN_SECRET: "fixture-storage-admin", VAULT_SECRET: "fixture-storage-vault", NEW_TENANT_R2_BYTES: "1000" },
    durable_objects: { bindings: [{ name: "TENANT_DO", class_name: "TenantDO" }] },
    migrations: [{ tag: "v1", new_sqlite_classes: ["TenantDO"] }],
  }));
  const worker = await unstable_startWorker({
    config, dev: { persist: false, logLevel: "none", server: { hostname: "127.0.0.1", port: 0 }, inspector: false },
  });
  t.after(() => worker.dispose());
  for (const scenario of ["delete-put", "put-put", "stale-head"]) {
    await t.test(scenario, async () => {
      const response = await worker.fetch(`https://storage.test/${scenario}`, {
        headers: { "X-Admin-Key": "fixture-storage-admin" }, signal: AbortSignal.timeout(20_000),
      });
      assert.equal(response.status, 200, await response.clone().text());
      const result = await response.json() as {
        physicalBytes: number; accountedBytes: number; pending: boolean;
        rejection: { status: number; code: string } | null; extraObject: boolean;
      };
      assert.equal(result.physicalBytes, 900);
      assert.equal(result.accountedBytes, result.physicalBytes, "a late response must not erase newer object accounting");
      assert.equal(result.pending, false);
      assert.equal(result.rejection?.status, 429);
      assert.equal(result.rejection?.code, "new_tenant_storage_quota");
      assert.equal(result.extraObject, false, "rejected admission never reaches R2");
    });
  }
  await t.test("settled shrink and delete reclaim capacity", async () => {
    const response = await worker.fetch("https://storage.test/settled", {
      headers: { "X-Admin-Key": "fixture-storage-admin" }, signal: AbortSignal.timeout(20_000),
    });
    assert.equal(response.status, 200, await response.clone().text());
    assert.deepEqual(await response.json(), { shrunk: 100, deleted: 0, replaced: 1000 });
  });
});
