import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { unstable_startWorker } from "wrangler";

test("legacy TenantDO serves usage days and returns upgrade errors for both agent queries", { timeout: 120_000 }, async t => {
  const dir = mkdtempSync(join(tmpdir(), "usage-by-agent-skew-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const config = join(dir, "wrangler.json");
  writeFileSync(config, JSON.stringify({
    name: "usage-by-agent-skew", main: fileURLToPath(new URL("./fixtures/usage-by-agent-skew-worker.ts", import.meta.url)),
    compatibility_date: "2026-11-05", compatibility_flags: ["nodejs_compat", "enhanced_error_serialization"],
    durable_objects: { bindings: [{ name: "TENANT_DO", class_name: "LegacyTenantDO" }] },
    migrations: [{ tag: "v1", new_sqlite_classes: ["LegacyTenantDO"] }],
  }));
  const worker = await unstable_startWorker({ config, dev: { persist: false, logLevel: "none", server: { hostname: "127.0.0.1", port: 0 }, inspector: false } });
  t.after(() => worker.dispose());
  const get = (query: string) => worker.fetch(`https://skew.test/v2/usage${query}`, {
    headers: { Authorization: "Bearer cr_live_tnt_skew.fixture" }, signal: AbortSignal.timeout(20_000),
  });
  for (const query of ["?by=agent", "?agent=agt_deleted"]) {
    const response = await get(query);
    assert.equal(response.status, 503);
    assert.deepEqual(await response.json(), { error: {
      code: "usage_by_agent_unavailable", message: "Spend by agent isn't available on this account yet. Try again later today.",
    } });
  }
  const response = await get("");
  assert.equal(response.status, 200);
  assert.deepEqual(await response.json(), { days: [{ day: "2026-12-01", model: "fixture", kind: "turn",
    cost: 1, platformCost: 1, responses: 1, input: 12, output: 3, vmMs: 0, agentMs: 5 }] });
});
