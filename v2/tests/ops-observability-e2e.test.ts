import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { setTimeout as sleep } from "node:timers/promises";
import { CamelRun } from "../sdk/src/index.ts";
import { agentBindings } from "./helpers/agent-bindings.ts";
import { startAgentWorker, waitForWorkerHealth } from "./helpers/test-worker.ts";

test("operator searches reach real run indexes and failed tool results across tenants", { timeout: 120_000 }, async t => {
  const dir = mkdtempSync(join(tmpdir(), "camelrun-ops-observability-"));
  const adminKey = "local-ops-observability-test";
  const worker = await startAgentWorker(dir, {
    name: "camelrun-ops-observability-test",
    main: "../worker/src/index.ts",
    vars: { ADMIN_SECRET: adminKey, VAULT_SECRET: "local-ops-observability-test-vault-fixture", DEFAULT_MODEL: "mock/default" },
    ...agentBindings(),
  });
  t.after(async () => {
    await worker.dispose();
    rmSync(dir, { recursive: true, force: true });
  });
  const baseUrl = (await worker.url).origin;
  await waitForWorkerHealth(baseUrl);

  async function seed(name: string, trackGoal = false) {
    const { tenantId, apiKey } = await CamelRun.createTenant({ baseUrl, adminKey, name, initialCreditsUsd: 5 });
    const headers = { authorization: `Bearer ${apiKey}`, "content-type": "application/json" };
    // With no tools registered the mock model attempts the missing tool, then completes the run.
    const agent = await fetch(`${baseUrl}/v2/agents/helper`, {
      method: "PUT", headers, body: JSON.stringify({ model: "mock/default", history: { enabled: false } }),
    });
    assert.equal(agent.status, 201);
    const { id: agentId } = await agent.json() as { id: string };
    if (trackGoal) {
      const goal = await fetch(`${baseUrl}/v2/goals/done`, {
        method: "PUT", headers, body: JSON.stringify({ matcher: { kind: "run_status", status: "completed" } }),
      });
      assert.equal(goal.status, 201);
    }
    const result = await fetch(`${baseUrl}/v2/agents/${agentId}/runs`, {
      method: "POST", headers, body: JSON.stringify({ prompt: 'Private plan [CALL:no_such_tool {"x":1}]', wait: true, actor: "visitor" }),
    });
    assert.equal(result.status, 200);
    const { id: runId, status } = await result.json() as { id: string; status: string };
    assert.equal(status, "completed");

    // Run reports are delivered asynchronously. Wait for M1 independently of the operator reads.
    const deadline = Date.now() + 30_000;
    do {
      const page = await fetch(`${baseUrl}/v2/runs`, { headers });
      assert.equal(page.status, 200);
      const { runs } = await page.json() as { runs: { runId: string; status: string; toolErrorCount: number }[] };
      if (runs.some(r => r.runId === runId && r.status === "completed" && r.toolErrorCount === 1)) {
        return { tenantId, agentId, runId, headers };
      }
      await sleep(100);
    } while (Date.now() < deadline);
    assert.fail("Tool failure did not reach the tenant run index");
  }

  const a = await seed("team-a", true);
  const b = await seed("team-b");
  const actor = "operator@camelai.com";
  const headers = { "X-Admin-Key": adminKey, "X-Ops-Viewer": actor };
  for (const path of ["runs-search", "failed-tool-calls"]) {
    const reason = "Investigate " + path;
    const url = `${baseUrl}/v2/admin/ops/${path}?${new URLSearchParams({ reason })}`;
    const denied = await fetch(url, { headers: { ...a.headers, "X-Ops-Viewer": actor } });
    assert.equal(denied.status, 401);
    const report = await fetch(url, { headers });
    assert.equal(report.status, 200);
    assert.equal(report.headers.get("cache-control"), "no-store");
    const text = await report.text();
    assert.doesNotMatch(text, /Private plan/);
    const { rows, audit } = JSON.parse(text);
    assert.equal(audit.actor, actor);
    assert.equal(audit.reason, reason);
    assert.equal(rows.length, 2);
    for (const { tenantId, agentId, runId } of [a, b]) {
      const row = rows.find((r: { runId: string }) => r.runId === runId);
      assert.equal(row.tenantId, tenantId);
      assert.equal(row.agentId, agentId);
      assert.equal(row.model, "mock/default");
      if (path === "runs-search") assert.equal(row.toolErrorCount, 1);
      else assert.equal(row.tool, "no_such_tool");
    }
  }

  const audit = await fetch(`${baseUrl}/v2/admin/ops/runs-search?view=audit&reason=Verify`, { headers });
  assert.equal(audit.status, 200);
  const { rows } = await audit.json() as { rows: { actor: string; reason: string }[] };
  assert.deepEqual(rows.map(row => [row.actor, row.reason]), [
    [actor, "Verify"],
    [actor, "Investigate failed-tool-calls"],
    [actor, "Investigate runs-search"],
  ]);

  const link = await fetch(`${baseUrl}/v2/users/member/aliases`, {
    method: "POST", headers: a.headers, body: JSON.stringify({ aliases: ["visitor"] }),
  });
  assert.equal(link.status, 200);
  const query = new URLSearchParams({ reason: "Verify conversion", userId: "member", actor: "visitor",
    status: "completed", goal: "done", goalHit: "true" });
  const filtered = await fetch(`${baseUrl}/v2/admin/ops/runs-search?${query}`, { headers });
  assert.equal(filtered.status, 200);
  const page = await filtered.json() as { matchedRuns: number; rows: { runId: string; userId: string; goals: { goal: string }[] }[] };
  assert.equal(page.matchedRuns, 1);
  assert.equal(page.rows[0]!.runId, a.runId);
  assert.equal(page.rows[0]!.userId, "member");
  assert.deepEqual(page.rows[0]!.goals.map(g => g.goal), ["done"]);
});
