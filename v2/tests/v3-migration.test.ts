import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { AGENT_PREFIX } from "../worker/src/v3/model.ts";
import type { LegacyTenant } from "./fixtures/v3-migration-worker.ts";
import { startAgentWorker } from "./helpers/test-worker.ts";

test("TenantDO backfills identities once without adopting older sessions or creating inline parents", async t => {
  const dir = mkdtempSync(join(tmpdir(), "v3-migration-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const worker = await startAgentWorker(dir, {
    name: "v3-migration", main: "fixtures/v3-migration-worker.ts", vars: {},
    durable_objects: { bindings: [{ name: "TEST_TENANT", class_name: "LegacyTenant" }] },
    migrations: [{ tag: "v1", new_sqlite_classes: ["LegacyTenant"] }],
  });
  t.after(() => worker.dispose());
  const res = await worker.fetch("https://migration.test/");
  assert.equal(res.status, 200, await res.clone().text());
  const result = await res.json() as Awaited<ReturnType<LegacyTenant["migrate"]>>;
  const { agents, after, sessions } = result;
  assert.deepEqual(agents.map(a => a.slug), ["other", "support"]);
  assert.ok(agents.every(a => a.id.startsWith(AGENT_PREFIX)));
  assert.notEqual(agents[0].id, agents[1].id);
  assert.equal(agents[0].id, after[0].id);
  assert.notEqual(agents[1].id, after[1].id);
  const get = (key: string) => sessions.find(s => s.key === key)!;
  assert.equal(get("bound").agent, "support");
  assert.equal(get("bound").agentId, agents[1].id);
  assert.equal(get("bound").agentRevision, null);
  for (const key of ["older", "tied"]) {
    assert.equal(get(key).agent, "support");
    assert.equal(get(key).agentId, null);
    assert.equal(get(key).agentName, null);
  }
  assert.equal(get("inline").agent, null);
  assert.equal(get("inline").agentId, null);
  assert.equal(get("swm_123").kind, "system");
  assert.equal(result.stale, null);
  assert.equal(result.staleDeleted, false);
  assert.equal(result.alias?.name, "Edited");
  assert.equal(result.original?.slug, agents[1].id);
  assert.deepEqual(Object.keys(result.original!).sort(), ["config", "createdAt", "slug", "updatedAt"]);
  assert.deepEqual(result.retained, ["bound"]);
  for (const key of ["bound-fork-a1b2c3", "custom-copy", "old-client-copy"]) {
    assert.equal(get(key).kind, "system");
    assert.equal(get(key).agentId, null);
  }
  assert.equal(get("snapshot").agent, "support");
  assert.equal(get("snapshot").agentName, "support");
  assert.equal(get("snapshot").agentId, agents[1].id);
  assert.equal(get("snapshot").agentRevision, 12);
  assert.equal(get("mismatch").agentId, null);
  assert.equal(get("missing-proof").agentId, null);
  assert.deepEqual(result.visible, ["bound", "inline", "mismatch", "missing-proof", "older", "snapshot", "tied"]);
  assert.deepEqual(result.adopted, []);
});
