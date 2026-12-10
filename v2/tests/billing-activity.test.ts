import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { fileURLToPath } from "node:url";
import { unstable_startWorker } from "wrangler";
import { decodeBillingCursor, encodeBillingCursor, readBillingView, type BillingActivityEntry } from "../worker/src/billing-activity.ts";
import type { Env } from "../worker/src/types.ts";
import type { BillingTestTenant, SeedRow } from "./fixtures/billing-activity-worker.ts";

async function start(t: TestContext) {
  const dir = mkdtempSync(join(tmpdir(), "billing-activity-"));
  const config = join(dir, "wrangler.json");
  writeFileSync(config, JSON.stringify({
    name: "billing-activity-worker", main: fileURLToPath(new URL("./fixtures/billing-activity-worker.ts", import.meta.url)),
    compatibility_date: "2026-11-05", compatibility_flags: ["nodejs_compat", "enhanced_error_serialization"],
    durable_objects: { bindings: [{ name: "TENANT_DO", class_name: "BillingTestTenant" }] },
    migrations: [{ tag: "v1", new_sqlite_classes: ["BillingTestTenant"] }],
  }));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const worker = await unstable_startWorker({ config, dev: {
    persist: false, logLevel: "none", server: { hostname: "127.0.0.1", port: 0 }, inspector: false,
  } });
  t.after(() => worker.dispose());
  return worker;
}

type Page = { monthlyCapControl?: unknown; recent: BillingActivityEntry[]; nextCursor: string | null; infraCreditUsd?: number };
type CompactPage = { balanceUsd: number; monthlyCapControl?: unknown; usage?: unknown[]; recent?: BillingActivityEntry[]; nextCursor?: string | null };
const origin = "https://billing.test";
const cursorError = { code: "invalid_cursor", message: "cursor must be the nextCursor of a previous billing page" };
const limitError = { code: "invalid_request", message: "limit must be an integer from 1 to 200" };

test("billing cursors accept only a canonical positive safe rowid", async () => {
  for (const seq of [1, 1000, Number.MAX_SAFE_INTEGER]) {
    const encoded = Buffer.from(`ledger:${seq}`).toString("base64url");
    assert.equal(encodeBillingCursor(seq), encoded);
    assert.equal(decodeBillingCursor(encoded), seq);
  }
  const invalid = ["", "nope", `${encodeBillingCursor(1)}==`, ` ${encodeBillingCursor(1)}`,
    ...["other:1", "ledger:01", "ledger:0", "ledger:-1", "ledger:10.1", "ledger:9007199254740992", "ledger:2\n"]
      .map(s => Buffer.from(s).toString("base64url"))];
  for (const cursor of invalid) assert.throws(() => decodeBillingCursor(cursor), { ...cursorError, status: 400 });
  await assert.rejects(readBillingView({} as Env, "unused", { limit: 0 }), { ...limitError, status: 400 });
});

test("TenantDO pages billing activity and the real billing routes agree", { timeout: 120_000 }, async t => {
  const worker = await start(t);
  const fixture = async <T>(tenant: string, action: string, body: object = {}, status = 200): Promise<T> => {
    const res = await worker.fetch(`${origin}/fixture/${tenant}/${action}`, { method: "POST", body: JSON.stringify(body) });
    assert.equal(res.status, status);
    return res.json() as Promise<T>;
  };
  const tenant = "tnt_history";
  const count = 3000;
  const page = (limit: number, cursor?: string) => fixture<Page>(tenant, "page", { limit, cursor });
  await fixture(tenant, "init");
  assert.deepEqual((await page(1)).recent, []);
  const seeded = await fixture<number>(tenant, "ledger", { count });
  assert.equal(seeded, count);

  await t.test("walks the whole ledger once, including timestamp ties and an exact final page", async () => {
    const expected = Array.from({ length: count }, (_, i) => `row-${count - i}`);
    for (const limit of [50, 200]) {
      let cursor: string | undefined;
      for (let offset = 0; offset < count; offset += limit) {
        const current = await page(limit, cursor);
        assert.deepEqual(current.recent.map(row => row.id), expected.slice(offset, offset + limit));
        const last = count - offset - limit + 1;
        assert.equal(current.nextCursor, last === 1 ? null : encodeBillingCursor(last));
        cursor = current.nextCursor ?? undefined;
      }
    }
    const one = await page(1);
    assert.deepEqual(one.recent.map(row => row.id), [expected[0]]);
    assert.equal(one.nextCursor, encodeBillingCursor(count));
    assert.equal(await fixture(tenant, "voice-tables"), false);
  });

  await t.test("measures ledger rows read and all rows written", async t => {
    const before = count / 2;
    const stats = await fixture<Awaited<ReturnType<BillingTestTenant["measurePages"]>>>(tenant, "measure", { before, cursor: encodeBillingCursor(before) });
    t.diagnostic(`${seeded} ledger rows, limit 50. Rows read: rowid first ${stats.first.ledgerReads}, middle ${stats.middle.ledgerReads}; (created_at, rowid) ${stats.keyset.ledgerReads}; per-kind UNION ALL ${stats.union.ledgerReads}. Page writes: ${stats.first.writes} first, ${stats.middle.writes} middle.`);
    assert.ok(stats.first.ledgerReads <= 51);
    assert.ok(stats.middle.ledgerReads <= 51);
    assert.equal(stats.first.writes, 0);
    assert.equal(stats.middle.writes, 0);
    assert.deepEqual(stats.keysetIds.slice(0, 50), stats.middleIds);
    assert.deepEqual(stats.unionIds, stats.keysetIds);
  });

  await t.test("a held cursor stays behind later settlements", async () => {
    const first = await page(3);
    for (const refId of ["new-1", "new-2", "new-3"]) await fixture(tenant, "settle", { refId });
    const second = await page(3, first.nextCursor!);
    assert.deepEqual([...first.recent, ...second.recent].map(row => row.refId),
      Array.from({ length: 6 }, (_, i) => `row-${count - i}`));
    assert.deepEqual((await page(3)).recent.map(row => row.refId), ["new-3", "new-2", "new-1"]);
  });

  await t.test("the DO rejects bad limits and cursors directly", async () => {
    for (const limit of [0, 201, 1.5]) {
      assert.deepEqual(await fixture(tenant, "page", { limit }, 400), { error: limitError });
    }
    assert.deepEqual(await fixture(tenant, "page", { limit: 1, cursor: "" }, 400), { error: cursorError });
  });

  await t.test("looks up current keys, including voice calls, in batches", async () => {
    const tenant = "tnt_attribution";
    await fixture(tenant, "init");
    await fixture(tenant, "rows", { rows: [{ id: "missing-call", note: "voice:missing" }] });
    const [missing] = (await fixture<Page>(tenant, "page", { limit: 1 })).recent;
    assert.equal(missing.id, "missing-call");
    assert.ok(!("agentId" in missing) && !("agentKey" in missing));
    assert.equal(await fixture(tenant, "voice-tables"), true);
    const agents = Array.from({ length: 150 }, (_, i) => `agt_${i.toString(16)}`);
    const calls = agents.map((agentId, i) => ({ id: `call-${i}`, agentId }));
    const notes = [
      "Agent old (agt_0)", "Agent old (agt_0) generation gen-01", "Agent old (agt_0) unpriced response",
      "Workflow VM old (agt_0)", "Web search (brave) old (agt_0)", "Browser (cdp, 10 ms) old (agt_0)",
      "Browser (cdp, 10 ms, session closed by idle, 900 ms idle) old (agt_0)", "Compaction old (agt_0)", "Dream old (agt_0)",
    ];
    const unowned = ["POST /v2/runs", "POST /v2/decisions", "POST /v2/images (edit)", "Pending cost settled by ops: reason",
      "Pending cost settled by ops: investigated (agt_0)", null, "voice:call-0:reconcile_refund", "voice:unknown"];
    const rows: SeedRow[] = [
      ...calls.map(call => ({ id: call.id, note: `voice:${call.id}` })),
      ...notes.map((note, i) => ({ id: `agent-${i}`, note })),
      ...unowned.map((note, i) => ({ id: `unowned-${i}`, note })),
      ...["grant", "topup", "purchase", "refund"].map(kind => ({ id: kind, kind, note: notes[0] })),
      { id: "deleted", note: "Agent gone (agt_ffff)" },
    ];
    await fixture(tenant, "rows", { rows, agents, calls });
    const result = await fixture<Page>(tenant, "page", { limit: 200 });
    assert.equal(result.nextCursor, null);
    const entries = new Map(result.recent.map(row => [row.id, row]));
    assert.equal(entries.size, rows.length + 1);
    const expectedAgents = new Map(calls.map(call => [call.id, call.agentId]));
    notes.forEach((_, i) => expectedAgents.set(`agent-${i}`, agents[0]));
    expectedAgents.set("deleted", "agt_ffff");
    for (const { id, note, kind = "usage" } of rows) {
      const agentId = expectedAgents.get(id);
      const entry = entries.get(id)!;
      assert.deepEqual(entry, { id, refId: id, amountUsd: -1, kind, note, createdAt: entry.createdAt,
        ...(agentId ? { agentId, agentKey: id === "deleted" ? null : `key-${agentId}` } : {}) });
    }
  });

  await t.test("REST and Hosted MCP page to the end with the same agent and credit fields", async () => {
    const tenant = "tnt_route";
    const token = await fixture<string>(tenant, "init");
    const headers = { Authorization: `Bearer ${token}`, Accept: "application/json, text/event-stream", "Content-Type": "application/json" };
    const rows = Array.from({ length: 5 }, (_, i) => ({ id: `entry-${i}`, note: "Agent old (agt_b)" }));
    await fixture(tenant, "rows", { rows, agents: ["agt_b"] });
    const readBoth = async (limit: number, cursor?: string) => {
      const query = new URLSearchParams({ limit: String(limit) });
      if (cursor) query.set("cursor", cursor);
      const rest = await worker.fetch(`${origin}/v2/billing?${query}`, { headers });
      assert.equal(rest.status, 200);
      const page = await rest.json() as Page;
      const mcp = await worker.fetch(`${origin}/v2/mcp`, { headers, method: "POST", body: JSON.stringify({
        jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "get_billing", arguments: { detail: true, limit, cursor } },
      }) });
      assert.equal(mcp.status, 200);
      const raw = await mcp.text();
      const reply = JSON.parse(mcp.headers.get("content-type")?.includes("text/event-stream")
        ? raw.split("\n").find(line => line.startsWith("data: "))!.slice(6) : raw);
      assert.ok(!reply.result.isError, reply.result.content[0].text);
      const { monthlyCapControl, ...ledgerPage } = page;
      assert.ok(monthlyCapControl);
      assert.deepEqual(JSON.parse(reply.result.content[0].text), ledgerPage);
      return page;
    };
    let cursor: string | undefined;
    for (const expected of [["entry-4", "entry-3"], ["entry-2", "entry-1"], ["entry-0"]]) {
      const page = await readBoth(2, cursor);
      assert.deepEqual(page.recent.map(row => [row.id, row.agentId, row.agentKey]), expected.map(id => [id, "agt_b", "key-agt_b"]));
      assert.equal(page.infraCreditUsd, 2);
      if (expected.length === 2) assert.equal(typeof page.nextCursor, "string");
      else assert.equal(page.nextCursor, null);
      cursor = page.nextCursor ?? undefined;
    }

    // A legal page can exceed Hosted MCP's default 100,000-character text limit.
    const note = `Agent ${"a".repeat(400)} (agt_b)`;
    await fixture(tenant, "rows", { rows: Array.from({ length: 200 }, (_, i) => ({ id: `long-${i}`, note })) });
    const large = await readBoth(200);
    assert.equal(large.recent.length, 200);
    assert.equal(typeof large.nextCursor, "string");

    // Seed 90 daily usage rows: default MCP get_billing stays compact (< 1.5 KB, omitting usage and recent)
    // and matches GET /v2/billing?detail=false.
    const day = new Date().toISOString().slice(0, 10);
    await fixture(tenant, "usage", {
      usageRows: Array.from({ length: 90 }, (_, i) => ({ day, model: `provider/model-${String(i).padStart(2, "0")}`, costUsd: 0.01 })),
    });
    const callMcp = async (args: Record<string, unknown>) => {
      const res = await worker.fetch(`${origin}/v2/mcp`, {
        headers,
        method: "POST",
        body: JSON.stringify({ jsonrpc: "2.0", id: 2, method: "tools/call", params: { name: "get_billing", arguments: args } }),
      });
      assert.equal(res.status, 200);
      const raw = await res.text();
      return JSON.parse(res.headers.get("content-type")?.includes("text/event-stream")
        ? raw.split("\n").find(line => line.startsWith("data: "))!.slice(6) : raw).result;
    };
    const compactMcp = await callMcp({});
    assert.ok(!compactMcp.isError, compactMcp.content[0].text);
    const compactText = compactMcp.content[0].text as string;
    assert.ok(compactText.length < 1_500, `default get_billing was ${compactText.length} chars`);
    const compactJson = JSON.parse(compactText) as CompactPage;
    assert.equal(compactJson.usage, undefined);
    assert.equal(compactJson.recent, undefined);
    assert.equal(compactJson.nextCursor, undefined);
    const restCompact = await worker.fetch(`${origin}/v2/billing?detail=false`, { headers });
    assert.equal(restCompact.status, 200);
    const { monthlyCapControl: _mc, ...restCompactSummary } = await restCompact.json() as CompactPage;
    assert.deepEqual(compactJson, restCompactSummary);

    const limitedJson = JSON.parse((await callMcp({ limit: 2 })).content[0].text) as CompactPage;
    assert.equal(limitedJson.usage, undefined);
    assert.equal(limitedJson.recent?.length, 2);
    assert.equal(typeof limitedJson.nextCursor, "string");
    const { monthlyCapControl: _mc2, ...restLimitedSummary } = await (await worker.fetch(`${origin}/v2/billing?detail=false&limit=2`, { headers })).json() as CompactPage;
    assert.deepEqual(limitedJson, restLimitedSummary);
    assert.equal((await worker.fetch(`${origin}/v2/billing?detail=maybe`, { headers })).status, 400);
  });
});
