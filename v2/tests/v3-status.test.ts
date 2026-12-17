import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { STATUS } from "../worker/src/v3/model.ts";
import { liveSessionStatus } from "../worker/src/v3/status-rpc.ts";
import { startAgentWorker } from "./helpers/test-worker.ts";

test("a mixed page probes only possible live work, even with pre-v3 AgentDOs", async t => {
  const dir = mkdtempSync(join(tmpdir(), "v3-status-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const worker = await startAgentWorker(dir, {
    name: "v3-status", main: "fixtures/v3-status-worker.ts", vars: { VAULT_SECRET: "status-test" },
    durable_objects: { bindings: [
      { name: "TENANT_DO", class_name: "TenantDO" }, { name: "AGENT_DO", class_name: "LegacyAgent" },
    ] },
    migrations: [{ tag: "v1", new_sqlite_classes: ["TenantDO", "LegacyAgent"] }],
  });
  t.after(() => worker.dispose());
  const res = await worker.fetch("https://status.test/v3/sessions?limit=200");
  assert.equal(res.status, 200);
  const { probes, data } = await res.json() as { probes: string[]; data: { sessions: { id: string; state: string }[] } };
  assert.equal(data.sessions.length, 200);
  assert.deepEqual(probes, ["admitted", "approval", "deleting", "human", "queued", "stale", "timer"]);
  for (const session of data.sessions) {
    const expected = ["admitted", "timer"].includes(session.id) ? STATUS.active
      : session.id === "queued" ? STATUS.queued
      : ["human", "approval"].includes(session.id) ? STATUS.waiting
      : session.id === "deleting" ? STATUS.deleting : STATUS.idle;
    assert.equal(session.state, expected, session.id);
    assert.equal("live" in session, false);
  }
  const detail = await worker.fetch("https://status.test/v3/sessions/deleting");
  assert.equal(detail.status, 200);
  assert.equal((await detail.json() as { data: { state: string } }).data.state, STATUS.deleting);
});

test("a real RPC failure is not treated as deferred code", async () => {
  const failure = new Error("SQL read failed");
  const stub = { async getSessionStatus() { throw failure; } } as unknown as Parameters<typeof liveSessionStatus>[0];
  await assert.rejects(liveSessionStatus(stub), failure);
});
