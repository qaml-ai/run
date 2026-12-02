import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { unstable_startWorker } from "wrangler";
import { CamelRun } from "../sdk/src/index.ts";
import { foldAgentKey, prefixRangeEnd } from "../worker/src/lib/agent-key-prefix.ts";

interface Statement { sql: string; rowsRead: number; rowsWritten: number; plan: string[] }
interface Page { agents: Array<{ id: string; key: string }>; total: number; nextCursor?: string }

test("prefix ranges cover exactly the strings that start with the prefix", () => {
  assert.equal(prefixRangeEnd("abc"), "abd");
  assert.equal(prefixRangeEnd("a\u{10ffff}"), "b");
  assert.equal(prefixRangeEnd("\u{10ffff}\u{10ffff}"), null);
  assert.equal(prefixRangeEnd("a퟿"), "a", "the surrogate range is skipped");
  assert.equal(prefixRangeEnd("a\u{1f600}"), "a\u{1f601}", "an astral character goes up as one code point");
  assert.equal(prefixRangeEnd("a\ud800"), "a￾", "a lone surrogate is U+FFFD, as in SQLite's UTF-8");
  assert.equal(foldAgentKey("Support-ÄRGER"), "support-ärger");
  assert.equal(foldAgentKey("x\udc00"), "x�");
  // UTF-8 byte order is code point order, so [prefix, end) is the prefix's strings under SQLite's binary collation.
  const utf8 = (s: string) => Buffer.from(s, "utf8");
  for (const [prefix, inside, outside] of [["ab", "ab\u{10ffff}z", "ac"], ["a퟿", "a퟿zz", "a"]] as const) {
    const end = prefixRangeEnd(prefix)!;
    assert.ok(Buffer.compare(utf8(inside), utf8(end)) < 0 && Buffer.compare(utf8(inside), utf8(prefix)) >= 0);
    assert.ok(Buffer.compare(utf8(outside), utf8(end)) >= 0);
  }
});

test("GET /v2/agents?prefix= ignores the key's case through an index (V2-L27)", { timeout: 90_000 }, async t => {
  const dir = mkdtempSync(join(tmpdir(), "agent-prefix-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const config = join(dir, "wrangler.json");
  writeFileSync(config, JSON.stringify({
    name: "agent-prefix-test",
    main: fileURLToPath(new URL("./fixtures/agent-prefix-worker.ts", import.meta.url)),
    compatibility_date: "2026-11-05", compatibility_flags: ["nodejs_compat", "enhanced_error_serialization"],
    vars: { ADMIN_SECRET: "fixture", VAULT_SECRET: "agent-prefix-fixture", DEFAULT_MODEL: "mock/default" },
    durable_objects: { bindings: [{ name: "TENANT_DO", class_name: "TenantDO" }, { name: "AGENT_DO", class_name: "AgentDO" }] },
    migrations: [{ tag: "v1", new_sqlite_classes: ["TenantDO", "AgentDO"] }],
  }));
  const worker = await unstable_startWorker({ config, dev: {
    persist: false, logLevel: "none", server: { hostname: "127.0.0.1", port: 0 }, inspector: false,
  } });
  t.after(() => worker.dispose());
  const url = "https://prefix.test";
  const fetcher = worker.fetch.bind(worker) as unknown as typeof fetch;
  const owner = await CamelRun.createTenant({ baseUrl: url, adminKey: "fixture", fetch: fetcher, name: "Prefix fixture", initialCreditsUsd: 1 });
  const camel = new CamelRun({ baseUrl: url, apiKey: owner.apiKey, fetch: fetcher });
  t.after(() => camel.close());
  async function call<T>(action: string, body: unknown = {}): Promise<T> {
    const response = await worker.fetch(`${url}/_prefix/${owner.tenantId}/${action}`, { method: "POST", body: JSON.stringify(body) });
    assert.ok(response.ok, `${action}: ${response.status}`);
    return response.status === 204 ? undefined as T : await response.json() as T;
  }
  const keys = ["support-billing", "Support-Triage", "SUPPORT_escalations", "supportive", "sup", "a%b", "a_b", "aXb", "Ärger-bot"];
  const created = new Map<string, string>();
  for (const key of keys) created.set(key, (await camel.agents.upsert(key, { model: "mock/default", builtins: [] })).id);
  const search = async (prefix: string) => {
    const page = await camel.agents.list({ prefix, limit: 50 });
    assert.equal(page.total, page.agents.length);
    return page.agents.map(a => a.key).sort();
  };

  assert.deepEqual(await search("Support"), ["SUPPORT_escalations", "Support-Triage", "support-billing", "supportive"]);
  assert.deepEqual(await search("support-"), ["Support-Triage", "support-billing"]);
  assert.deepEqual(await search("SUPPORT_"), ["SUPPORT_escalations"], "_ is a plain character");
  assert.deepEqual(await search("a_"), ["a_b"], "_ is no wildcard");
  assert.deepEqual(await search("a%"), ["a%b"], "% is no wildcard");
  assert.deepEqual(await search("är"), ["Ärger-bot"], "Unicode keys fold too");
  assert.deepEqual(await search("nothing"), []);
  // The id still matches, as given or in upper case.
  const id = created.get("sup")!;
  assert.deepEqual(await search(id), ["sup"]);
  assert.deepEqual(await search(id.toUpperCase()), ["sup"]);

  // Searching a large directory reads the matches through idx_agents_key_lc, not every row.
  await call("seed", { n: 2_000 });
  const metered = await call<{ result: Page; statements: Statement[] }>("list", { options: { prefix: "Support", limit: 50 } });
  assert.equal(metered.result.total, 4);
  const searches = metered.statements.filter(s => /FROM agents_index WHERE/.test(s.sql));
  assert.equal(searches.length, 2, "the count and the page");
  for (const s of searches) {
    assert.ok(s.plan.some(d => /USING (?:COVERING )?INDEX idx_agents_key_lc/.test(d)), `${s.sql}\n${s.plan.join("\n")}`);
    assert.ok(!s.plan.some(d => /^SCAN agents_index\b/.test(d)), `no scan: ${s.plan.join("\n")}`);
    assert.ok(s.rowsRead <= 20, `rows read ${s.rowsRead}: ${s.sql}`);
  }
  console.log(`AGENT_PREFIX rows=${2_000 + keys.length} searchRead=${searches.reduce((n, s) => n + s.rowsRead, 0)}`);
  assert.equal((await call<{ result: Page }>("list", { options: { prefix: "bulk-19", limit: 5 } })).result.total, 111);

  // Both inserts (here the API's) store the folded key.
  assert.ok((await call<Array<{ agent_key: string; agent_key_lc: string | null }>>("folded-keys"))
    .every(row => row.agent_key_lc === foldAgentKey(row.agent_key)));

  // A rollback: older code inserts without the folded key. The next start on new code fills just those rows.
  await call("insert-unfolded", { id: "agt_rolledback", key: "Rolled-Back" });
  assert.deepEqual(await search("rolled"), [], "not yet folded");
  const restart = await call<{ statements: Statement[] }>("restart");
  const backfill = restart.statements.filter(s => /agent_key_lc/.test(s.sql));
  const refolded = backfill.reduce((n, s) => n + s.rowsWritten, 0);
  console.log(`AGENT_PREFIX rollback refold written=${refolded}`);
  assert.ok(refolded >= 1 && refolded <= 3, `one row and its index entry: ${refolded}`);
  assert.deepEqual(await search("ROLLED"), ["Rolled-Back"]);
  const quiet = await call<{ statements: Statement[] }>("restart");
  const quietBackfill = quiet.statements.find(s => /WHERE agent_key_lc IS NULL/.test(s.sql))!;
  assert.equal(quietBackfill.rowsRead, 0, "a start with every key folded reads no agent rows");
  assert.ok(quietBackfill.plan.some(d => /idx_agents_key_lc/.test(d)), quietBackfill.plan.join("\n"));

  // An account from before V2-L27: the first start adds the column and index and folds every key, once.
  await call("drop-folded-key");
  await call("insert-unfolded", { id: "agt_legacy", key: "Legacy-Agent" });
  const upgrade = await call<{ statements: Statement[] }>("restart");
  const total = 2_000 + keys.length + 2;
  const written = upgrade.statements.filter(s => /agent_key_lc/.test(s.sql)).reduce((n, s) => n + s.rowsWritten, 0);
  console.log(`AGENT_PREFIX upgrade rows=${total} written=${written}`);
  assert.ok(written >= total && written <= 4 * total, `upgrade rows written: ${written}`);
  assert.ok((await call<Array<{ agent_key: string; agent_key_lc: string | null }>>("folded-keys"))
    .every(row => row.agent_key_lc === foldAgentKey(row.agent_key)));
  assert.deepEqual(await search("legacy-"), ["Legacy-Agent"]);
  assert.deepEqual(await search("Support"), ["SUPPORT_escalations", "Support-Triage", "support-billing", "supportive"]);
});
