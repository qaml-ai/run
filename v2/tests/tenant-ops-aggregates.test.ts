import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { unstable_startWorker } from "wrangler";
import type { TenantOpsSnapshot } from "../worker/src/tenant-do.ts";

interface ReadState {
  ledger: Array<{ ref_id: string; amount_usd: number; kind: string; note: string | null; created_at: number }>;
  balance: number;
  aggregates: {
    totals: Array<{ kind: string; total_usd: number; row_count: number }>;
    agentDaily: Array<{ day: string; note: string; responses: number }>;
    pendingBackfill: boolean;
  };
}

interface UsageState {
  daily: Array<Record<string, string | number>>;
  agents: Array<Record<string, string | number> & { agent_id: string }>;
  since: string;
}

test("TenantDO ops aggregates: running totals via trigger, one-time backfill, daily-row pruning", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "camelrun-tenant-ops-agg-"));
  const config = join(dir, "wrangler.json");
  writeFileSync(
    config,
    JSON.stringify({
      name: "tenant-ops-aggregates-test",
      main: fileURLToPath(new URL("./fixtures/tenant-ops-aggregates-worker.ts", import.meta.url)),
      compatibility_date: "2026-11-05",
      compatibility_flags: ["nodejs_compat", "enhanced_error_serialization"],
      durable_objects: { bindings: [{ name: "TEST_TENANT", class_name: "OpsAggregatesTestTenant" }] },
      migrations: [{ tag: "v1", new_sqlite_classes: ["OpsAggregatesTestTenant"] }],
    }),
  );
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const worker = await unstable_startWorker({ config, dev: { persist: false, logLevel: "none" } });
  t.after(() => worker.dispose());

  const tenant = "agg-tenant";
  const send = async <T>(mode: string, body: Record<string, unknown> = {}, status = 200): Promise<T> => {
    const res = await worker.fetch(`https://tenant-ops.test/${mode}/${tenant}`, {
      method: "POST",
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(10_000),
    });
    assert.equal(res.status, status, await res.clone().text());
    return res.json() as Promise<T>;
  };

  await send("init", { amount: 100 });
  const { since } = await send<UsageState>("usage");
  assert.match(since, /^\d{13}$/);
  assert.equal(await send<number>("schema-wake"), 0, "reopening the current schema writes no rows");

  // Rows from before the trigger existed: an old agent (120 days),
  // a recent agent, and a purchase that must survive pruning.
  await send("legacy", {
    rows: [
      { ref: "old:1", amountUsd: -1, kind: "usage", note: "Agent alpha (agt_a)", ageDays: 120 },
      { ref: "old:2", amountUsd: -1, kind: "usage", note: "Agent alpha (agt_a)", ageDays: 120 },
      { ref: "old:3", amountUsd: -1, kind: "usage", note: "Agent alpha (agt_a)", ageDays: 119 },
      { ref: "stripe:old-topup", amountUsd: 10, kind: "topup", note: "stripe", ageDays: 100 },
      { ref: "ops:adjustment", amountUsd: 7, kind: "topup", note: "manual", ageDays: 99 },
      { ref: "migration:credit", amountUsd: 3, kind: "purchase", note: "migration", ageDays: 98 },
      { ref: "recent:1", amountUsd: -2, kind: "usage", note: "Agent beta (agt_b)", ageDays: 2 },
      { ref: "recent:2", amountUsd: -2, kind: "usage", note: "Agent beta (agt_b)", ageDays: 1 },
    ],
  });

  // Live charges go through settleUsage and the trigger (before any backfill ran).
  await send("settle", { ref: "live:1", amount: 0.5, note: "Agent gamma (agt_c)", agentId: "agt_c", actor: "u1" });
  await send("settle", { ref: "live:2", amount: 0.5, note: "Agent gamma (agt_c)", agentId: "agt_c", actor: "u2" });
  const usage = await send<UsageState>("usage");
  assert.equal(usage.since, since, "the second schema initialization preserves the original start");
  assert.equal(usage.daily.length, 1);
  assert.deepEqual(usage.agents, [{ ...usage.daily[0], agent_id: "agt_c" }]);
  assert.equal(usage.agents[0].runs_count, 2);
  assert.equal(usage.agents[0].cost_usd, 1);
  await send("settle", { ref: "live:1", amount: 0.5, note: "Agent gamma (agt_c)", agentId: "agt_c", actor: "u1" }); // replay
  assert.deepEqual(await send("usage"), usage, "the refId replay changes neither daily table");

  const beforeOps = await send<ReadState>("read");
  assert.equal(beforeOps.aggregates.pendingBackfill, true, "legacy rows are folded in lazily, by the first ops load");
  assert.deepEqual(
    beforeOps.aggregates.totals.map((r) => [r.kind, r.row_count]),
    [["usage", 2]],
    "the trigger counted only the two live charges so far",
  );
  const balanceBefore = beforeOps.balance;
  assert.equal(balanceBefore, 99, "two live charges of $0.50, replay deduplicated");

  const ops = await send<TenantOpsSnapshot>("ops", { lookbackDays: 400 });
  assert.equal(ops.ledgerSummary.usageUsd, 8, "3 + 4 legacy + 1 live usage");
  assert.equal(ops.ledgerSummary.purchasedUsd, 10);
  assert.equal(ops.ledgerSummary.grantedUsd, 110, "initial credits and non-Stripe adjustments");
  assert.equal(ops.ledgerSummary.stripePurchasesOnly, true);
  assert.equal(ops.agentsRanCurrent, 3);
  assert.deepEqual(
    (ops.topAgentUsage ?? []).map((u) => [u.agentId, u.responses, u.activeDays]).sort(),
    [
      ["agt_a", 3, 2],
      ["agt_b", 2, 2],
      ["agt_c", 2, 1],
    ],
  );
  assert.equal(ops.topAgentUsage?.find((u) => u.agentId === "agt_c")?.endUsers, 2);

  // Daily pruning leaves the ledger and balance intact.
  const afterOps = await send<ReadState>("read");
  assert.equal(afterOps.aggregates.pendingBackfill, false);
  assert.deepEqual(
    afterOps.ledger.map((r) => r.ref_id).sort(),
    ["initial_grant", "live:1", "live:2", "old:1", "old:2", "old:3", "stripe:old-topup", "ops:adjustment", "migration:credit", "recent:1", "recent:2"].sort(),
  );
  assert.equal(afterOps.balance, balanceBefore, "an ops load never touches the balance");
  assert.deepEqual(
    afterOps.aggregates.totals.filter((r) => r.kind === "usage").map((r) => [r.total_usd, r.row_count]),
    [[-8, 7]],
    "totals come from the aggregates, not a rescan",
  );

  await t.test("cold snapshots write nothing after backfill or repair of inflated totals", async () => {
    assert.equal(await send<number>("ops-wake"), 0);
    assert.deepEqual(await send("read"), afterOps);

    await send("inflate");
    const inflated = await send<ReadState>("read");
    assert.equal(inflated.aggregates.totals.find(r => r.kind === "usage")?.total_usd, -16);
    assert.equal(inflated.aggregates.agentDaily.reduce((n, r) => n + r.responses, 0), 14);
    assert.ok(await send<number>("ops-wake") > 0);
    assert.deepEqual(await send("read"), afterOps);
    assert.equal(await send<number>("ops-wake"), 0);
    assert.deepEqual(await send("read"), afterOps);
  });

  const ops2 = await send<TenantOpsSnapshot>("ops", { lookbackDays: 400 });
  assert.equal(ops2.ledgerSummary.usageUsd, 8);
  assert.equal(ops2.agentsRanCurrent, 3);
  assert.deepEqual(
    (ops2.topAgentUsage ?? []).map((u) => [u.agentId, u.responses]).sort(),
    [["agt_a", 3], ["agt_b", 2], ["agt_c", 2]],
  );
  // A 30-day window excludes the 120-day-old agent and counts the other two.
  const ops30 = await send<TenantOpsSnapshot>("ops", { lookbackDays: 30 });
  assert.equal(ops30.agentsRanCurrent, 2);
  assert.deepEqual((ops30.topAgentUsage ?? []).map((u) => u.agentId).sort(), ["agt_b", "agt_c"]);

  // Further live charges keep flowing into the aggregates after the backfill.
  await send("settle", { ref: "live:3", amount: 1, note: "Agent gamma (agt_c)", agentId: "agt_c", actor: "u1" });
  const ops3 = await send<TenantOpsSnapshot>("ops", { lookbackDays: 30 });
  assert.equal(ops3.ledgerSummary.usageUsd, 9);
  assert.equal(ops3.topAgentUsage?.find((u) => u.agentId === "agt_c")?.responses, 3);

  await t.test("only nonempty agent IDs are attributed, including free skipLedger events", async () => {
    const before = await send<UsageState>("usage");
    await send("settle", { ref: "stateless", amount: 1 });
    await send("settle", { ref: "empty-id", amount: 1, agentId: "" });
    const unowned = await send<UsageState>("usage");
    assert.deepEqual(unowned.agents, before.agents);
    assert.equal(Number(unowned.daily[0].runs_count), Number(before.daily[0].runs_count) + 2);
    await send("settle", { ref: "free", agentId: "agt_c", model: "image:free", skipLedger: true });
    const free = await send<UsageState>("usage");
    const row = free.daily.find(row => row.model === "image:free");
    assert.ok(row);
    assert.equal(row.cost_usd, 0);
    assert.equal(row.runs_count, 1);
    assert.deepEqual(free.agents.filter(row => row.model === "image:free"), [{ ...row, agent_id: "agt_c" }]);
    assert.ok(!(await send<ReadState>("read")).ledger.some(row => row.ref_id === "free"));
  });

  await t.test("ops pruning keeps the 400th UTC day and removes older agent usage", async () => {
    await send("prune-retention");
    const after = await send<UsageState>("usage");
    assert.deepEqual(after.agents.filter(row => row.agent_id === "agt_old").map(row => row.model), ["age-400"]);
  });
});
