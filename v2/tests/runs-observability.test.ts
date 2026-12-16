import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, describe, it, test } from "node:test";
import { fileURLToPath } from "node:url";
import type { unstable_startWorker } from "wrangler";
import type { z } from "zod";
import { admissionParams } from "../worker/src/admission-events.ts";
import { parseIssuesQuery } from "../worker/src/observability/issues.ts";
import { CamelRun } from "../sdk/src/index.ts";
import { canonicalJson, computeConfigHash } from "../worker/src/lib/config-hash.ts";
import { boundRunsReply, observabilityDescriptions, observabilityToolSchemas, usersGoalsToolSchemas, usersGoalsDescriptions } from "../worker/src/hosted-mcp-observability.ts";
import {
  decodeRunsCursor, encodeRunsCursor, parseRunsList, parseRunsSummary, parseUsersList, parseEventsList, SUMMARY_MAX_ROWS,
  type QueryRunsInput, type SummarizeRunsInput, type RunIndexItem,
} from "../worker/src/runs-observability.ts";
import { indexRunReport, listRuns, percentiles, summarize } from "../worker/src/tenant/runs-index.ts";
import { isRunReport } from "../worker/src/pi/run-report-outbox.ts";
import { nodeSqlStorage } from "./helpers/node-sql.ts";
import { startTestWorker, waitForWorkerHealth } from "./helpers/test-worker.ts";
import { createMcpClient } from "./helpers/mcp-client.ts";

type Tools = typeof import("../worker/src/pi/codemode.d.ts").tools;
type Exact<A, B> = [A, keyof A] extends [B, keyof B] ? [B, keyof B] extends [A, keyof A] ? true : false : false;
const schemas = { ...observabilityToolSchemas, ...usersGoalsToolSchemas };
const descriptions = { ...observabilityDescriptions, ...usersGoalsDescriptions };
const parity: { [K in keyof typeof schemas]: Exact<Parameters<Tools[K]>[0], z.infer<typeof schemas[K]>> } = {
  query_runs: true, summarize_runs: true, query_issues: true, query_sql: true, users_read: true, users_write: true,
  goals_read: true, goals_write: true, events_list: true, events_record: true,
};
type List = Parameters<Tools["query_runs"]>[0];
type Summary = Parameters<Tools["summarize_runs"]>[0];
const matches: [
  Exact<List, QueryRunsInput>, Exact<Summary, SummarizeRunsInput>,
  Exact<List, z.infer<typeof observabilityToolSchemas.query_runs>>,
  Exact<Summary, z.infer<typeof observabilityToolSchemas.summarize_runs>>,
] = [true, true, true, true];

test("codemode parameter names and descriptions match hosted MCP", () => {
  assert.ok(matches.every(Boolean));
  const source = readFileSync(new URL("../worker/src/pi/codemode.d.ts", import.meta.url), "utf8");
  for (const name of Object.keys(parity) as (keyof typeof schemas)[]) {
    const end = source.indexOf("function " + name + "(");
    assert.ok(end > 0);
    const docs = source.slice(source.lastIndexOf("/**", end), end);
    assert.ok(docs.includes(descriptions[name]));
    assert.deepEqual(docs.match(/Filters: (.+)\./)?.[1]?.split(", ").sort(),
      Object.keys(schemas[name].shape).sort());
  }
});

test("query lookbacks use one clock for both bounds and reject malformed durations", () => {
  const now = Date.UTC(2026, 11, 16);
  for (const since of ["24h", "-24h"]) {
    const q = parseRunsSummary({ since, until: "-15m", userFirstSeenSince: "-7d" }, now);
    assert.equal(q.since, now - 86400000);
    assert.equal(q.until, now - 900000);
    assert.equal(q.userFirstSeenSince, now - 7 * 86400000);
  }
  assert.equal(parseIssuesQuery({ since: "-7d", layer: "tool" }, now).since, now - 7 * 86400000);
  const events = parseEventsList({ since: "-24h", until: "-15m" });
  assert.equal(events.until! - events.since!, 86400000 - 900000);
  const users = parseUsersList({ firstSeenSince: "7d", firstSeenUntil: "24h" });
  assert.equal(users.firstSeenUntil! - users.firstSeenSince!, 6 * 86400000);
  assert.throws(() => admissionParams({ since: "1969-12-31" }, false));
  for (const summary of [true, false]) {
    const q = admissionParams({ since: "-15m" }, summary);
    assert.equal(q.until - q.since, 900000);
  }
  for (const since of ["+24h", "--1d", "0.5h", "1w", "99999999999999d", "2026-02-30"]) {
    assert.throws(() => parseRunsList({ since }));
    assert.throws(() => parseIssuesQuery({ since }));
    assert.throws(() => admissionParams({ since }, false));
  }
});

test("config hash ignores identity, resealing and rotation while preserving configuration and header names", () => {
  const config = (value: string) => ({
    id: value, tenantId: value, key: value, createdAt: value, updatedAt: value, headersSealedBy: value,
    engine: value, parentAgentId: value, repoId: value, lineage: value, branch: value, agentToken: value, sealedToken: value,
    model: "mock/default", instructions: "help", tools: [{ name: "check", headers: { Authorization: value } }],
    mcpServers: [{ headers: { auth: value } }], verify: { env: { NAME: value } },
    egressSecrets: [{ kind: "github", id: "binding", hosts: ["example.org"], placeholder: value, token: value }],
    githubRepos: [{ url: "https://example.org/project", token: value, sealedToken: value }],
  });
  const original = config("one");
  const hash = computeConfigHash(original);
  assert.match(hash, /^[a-f0-9]{16}$/);
  assert.equal(hash, computeConfigHash(Object.fromEntries(Object.entries(config("two")).reverse())));
  assert.equal(canonicalJson([{ b: 1, a: 2 }]), '[{"a":2,"b":1}]');
  for (const change of [{ model: "mock/echo" }, { instructions: "edit" }, { tools: [] },
    { mcpServers: [{ headers: { other: "one" } }] }, { verify: { env: { OTHER: "one" } } },
    { egressSecrets: [{ ...original.egressSecrets[0], id: "different" }] }]) {
    assert.notEqual(hash, computeConfigHash({ ...original, ...change }));
  }
});

test("nearest-rank quantiles, cursor validation and windows", () => {
  assert.deepEqual(percentiles([]), { p50: null, p90: null });
  assert.deepEqual(percentiles([100, 3, 2, 4, 5, 6, 7, 8, 9, 0]), { p50: 5, p90: 9 });
  const cursor = { startedAt: 5, runId: "tie" };
  assert.deepEqual(decodeRunsCursor(encodeRunsCursor(cursor)), cursor);
  assert.equal(parseRunsSummary({}, 40 * 86400000).since, 10 * 86400000);
  for (const query of [{ cursor: "bad" }, { limit: 201 }, { status: "failed,nope" }, { since: "2026-02-30" },
    { tenantId: "other" }, { until: 1, since: 2 }]) assert.throws(() => parseRunsList(query));
  for (const query of [{ groupBy: "bad" }, { days: 0 }, { days: 366 }, { since: 1, days: 1 }]) {
    assert.throws(() => parseRunsSummary(query));
  }
});

test("older senders and stale deliveries preserve metrics, tied cursors and bounded scans", t => {
  const sql = nodeSqlStorage();
  t.after(() => sql.db.close());
  const runtime = readFileSync(new URL("../worker/src/tenant/runtime.ts", import.meta.url), "utf8");
  sql.exec("CREATE TABLE agents_index (id TEXT PRIMARY KEY, agent_key TEXT)");
  sql.exec(runtime.match(/CREATE TABLE IF NOT EXISTS runs_index [\s\S]+?WITHOUT ROWID/)![0]);
  sql.exec(runtime.match(/CREATE INDEX IF NOT EXISTS idx_runs_index_started [^"]+/)![0]);
  sql.exec("INSERT INTO agents_index VALUES ('a','old')");
  const report = { runId: "b", seq: 2, status: "completed" as const, at: 20 };
  assert.ok(isRunReport(report));
  assert.ok(!isRunReport({ ...report, costUsd: "bad" }));
  indexRunReport(sql, "a", { ...report, startedAt: 10, endedAt: 20, durationMs: 10, costUsd: 1 }, null, null, 20);
  indexRunReport(sql, "a", report, null, null, 21);
  indexRunReport(sql, "a", { ...report, status: "running", seq: 1, costUsd: 0 }, null, null, 22);
  indexRunReport(sql, "a", { ...report, runId: "a", startedAt: 10 }, null, null, 23);
  sql.exec("UPDATE agents_index SET agent_key = 'new'");
  const page = listRuns(sql, parseRunsList({ limit: 1, agent: "old" }));
  const row = page.runs[0]!;
  assert.deepEqual([row.agentKey, row.runId, row.status, row.endedAt, row.durationMs, row.costUsd], ["new", "b", "completed", 20, 10, 1]);
  assert.deepEqual(listRuns(sql, parseRunsList({ cursor: page.nextCursor!, agent: "new" })).runs.map(r => r.runId), ["a"]);
  const runs = Array.from({ length: 200 }, (_, i) => ({ ...row, runId: String(i), model: "λ".repeat(200) }));
  const bounded = boundRunsReply({ runs, nextCursor: null });
  assert.ok(Buffer.byteLength(JSON.stringify(bounded, null, 2)) <= 40_000);
  assert.equal(decodeRunsCursor(bounded.nextCursor!).runId, bounded.runs.at(-1)!.runId);
  sql.db.exec(`WITH RECURSIVE ids(n) AS (VALUES(1) UNION ALL SELECT n+1 FROM ids WHERE n < ${SUMMARY_MAX_ROWS})
    INSERT INTO runs_index(run_id, agent_id, status, started_at, updated_at)
    SELECT 'r' || n, 'a', 'running', 30 + (n % 10), 40 FROM ids`);
  const summary = summarize(sql, parseRunsSummary({ since: 0, until: 50, status: "completed" }));
  assert.equal(summary.truncated, true);
  assert.equal(summary.scannedRows, SUMMARY_MAX_ROWS);
  assert.deepEqual(summary.scannedWindow, { since: 30, until: 50 });
  assert.equal(summary.totals.runs, 0);
  const fullWindow = summarize(sql, parseRunsSummary({ since: 30, until: 40 }));
  assert.equal(fullWindow.truncated, false);
  assert.equal(fullWindow.scannedRows, SUMMARY_MAX_ROWS);
  assert.deepEqual(fullWindow.scannedWindow, { since: 30, until: 40 });
  const groups = Array.from({ length: 200 }, (_, i) => ({ ...summary.totals, key: String(i) }));
  const limited = boundRunsReply({ ...summary, truncated: false, groups });
  assert.ok(limited.truncated && limited.groups.length > 0 && limited.groups.length < groups.length);
  assert.equal(limited.counts.groupsReturned, limited.groups.length);
  assert.ok(Buffer.byteLength(JSON.stringify(limited, null, 2)) <= 40_000);
});


const ADMIN_SECRET = "local-observability-admin";
const VAULT_SECRET = "local-test-vault-for-observability-fixture";
describe("Tenant run observability", () => {
  let tempDir = "";
  let worker: Awaited<ReturnType<typeof unstable_startWorker>> | undefined;
  let base = "";
  let key = "";
  let otherKey = "";
  async function api(method: string, path: string, body?: unknown, auth = key) {
    const res = await fetch(`${base}${path}`, {
      method,
      headers: { authorization: `Bearer ${auth}`, ...(body !== undefined ? { "content-type": "application/json" } : {}) },
      ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
    });
    const text = await res.text();
    return { status: res.status, json: (text ? JSON.parse(text) : {}) as Record<string, any> };
  }

  const { call } = createMcpClient({
    send: (init) => fetch(`${base}/mcp`, { method: "POST", ...init }),
    defaultBearer: () => key,
  });

  before(async () => {
    tempDir = mkdtempSync(join(tmpdir(), "camelrun-runs-index-"));
    const configPath = join(tempDir, "wrangler.json");
    writeFileSync(configPath, JSON.stringify({
      name: "camelrun-runs-index-test",
      main: fileURLToPath(new URL("./fixtures/runs-observability-worker.ts", import.meta.url)),
      compatibility_date: "2026-11-05",
      compatibility_flags: ["nodejs_compat", "enhanced_error_serialization"],
      vars: { DURABLE_TASK_ENGINE: "cloudflare_workflows", ADMIN_SECRET, VAULT_SECRET, CAMELFS_URL: "", DEFAULT_MODEL: "mock/default" },
      r2_buckets: [
        { binding: "MEDIA_BUCKET", bucket_name: "camelrun-media-v2" },
        { binding: "CAMELFS_BUCKET", bucket_name: "camelrun-camelfs-v2" },
      ],
      durable_objects: {
        bindings: [
          { name: "TENANT_DO", class_name: "TenantDO" },
          { name: "AGENT_DO", class_name: "AgentDO" },
          { name: "VOICE_CALL_DO", class_name: "VoiceCallDO" },
          { name: "CAMELFS_LINEAGE_DO", class_name: "CamelfsLineageDO" },
          { name: "CODEMODE_SANDBOX", class_name: "CodemodeSandbox" },
        ],
      },
      workflows: [{ name: "runs-index-agent-deletion", binding: "AGENT_DELETION_WORKFLOW", class_name: "AgentDeletionWorkflow" }],
      migrations: [
        { tag: "v1", new_sqlite_classes: ["TenantDO", "AgentDO"] },
        { tag: "v2", new_sqlite_classes: ["VoiceCallDO", "CamelfsLineageDO"] },
        { tag: "codemode-sandbox-v1", new_classes: ["CodemodeSandbox"] },
      ],
    }));
    worker = await startTestWorker({ config: configPath, dev: { persist: false, logLevel: "none", inspector: false } });
    base = (await worker.url).origin;
    await waitForWorkerHealth(base);
    key = (await CamelRun.createTenant({ baseUrl: base, adminKey: ADMIN_SECRET, name: "runs-index-a", initialCreditsUsd: 25 })).apiKey;
    otherKey = (await CamelRun.createTenant({ baseUrl: base, adminKey: ADMIN_SECRET, name: "runs-index-b", initialCreditsUsd: 25 })).apiKey;
  });

  after(async () => {
    await worker?.dispose();
    if (tempDir) rmSync(tempDir, { recursive: true, force: true });
  });

  async function read(path: string, auth = key) {
    const res = await api("GET", path, undefined, auth);
    assert.equal(res.status, 200);
    return res.json;
  }

  async function eventually(path: string, ready: (runs: RunIndexItem[]) => boolean) {
    const deadline = Date.now() + 30_000;
    do {
      const { runs } = await read(path);
      if (ready(runs)) return runs as RunIndexItem[];
      await new Promise(resolve => setTimeout(resolve, 100));
    } while (Date.now() < deadline);
    throw new Error("Run index did not converge");
  }

  it("tracks lifecycle events, scopes, deletion and historical config across REST and MCP", { timeout: 120_000 }, async () => {
    const agent = "/v2/agents/observed";
    const list = "/v2/runs";
    assert.equal((await api("PUT", "/v2/definitions/observer", { model: "mock/default", instructions: "Help." })).status, 200);
    const created = await api("PUT", agent, { definition: "observer" });
    assert.equal(created.status, 201);
    const id = created.json.id;
    const state = await read("/v2/agents/" + id);
    assert.match(state.configHash, /^[0-9a-f]{16}$/);
    assert.equal(state.stamps.agent_created, state.configHash);
    const completed = (await api("POST", agent + "/runs", {
      wait: true, prompt: "private-prompt [CALL:history_list({})] [COST:0.01]", actor: "private-actor",
    })).json;
    assert.equal(completed.status, "completed");
    assert.equal(completed.configHash, state.configHash);
    assert.equal((await api("PUT", agent, { instructions: "Changed." })).status, 200);
    const edited = await read(agent);
    assert.notEqual(edited.configHash, state.configHash);
    const listedAgent = (await read("/v2/agents")).agents.find((a: { id: string }) => a.id === id);
    assert.ok(listedAgent);
    assert.equal("configHash" in listedAgent, false);
    assert.equal(edited.stamps[completed.id], state.configHash);
    assert.deepEqual(edited.hashes, [{ id: completed.id, config_hash: state.configHash }]);
    assert.equal((await read(agent + "/runs/" + completed.id)).configHash, state.configHash);
    const failed = (await api("POST", agent + "/runs", { prompt: "[CALL:history_list({})] private-failure", maxSteps: 1, wait: true })).json;
    assert.equal(failed.status, "failed");
    const pending = (await api("POST", agent + "/runs", { prompt: "[DELAY:5000] wait", wait: false })).json;
    await eventually(list, runs => runs.some(r => r.runId === pending.id && r.status === "running"));
    await api("POST", agent + "/runs/" + pending.id + "/cancel", {});
    const runs = await eventually(list, rows => rows.length === 3 && rows.every(r => r.endedAt !== null));
    assert.deepEqual(runs.map(r => r.status).sort(), ["cancelled", "completed", "failed"]);
    assert.doesNotMatch(JSON.stringify(runs), /private-prompt|private-failure|history_list/);
    const done = runs.find(r => r.runId === completed.id)!;
    assert.equal(done.actor, "private-actor");
    assert.equal(done.userId, "private-actor");
    assert.ok(done.inputTokens > 0 && done.outputTokens > 0 && done.costUsd > 0);
    assert.ok(done.durationMs !== null && done.firstTokenMs !== null && done.toolCallCount > 0);
    assert.equal(done.configHash, state.configHash);
    assert.equal(done.definitionSlug, "observer");
    assert.equal(done.model, "mock/default");
    const exact = await read(list + "?since=" + done.startedAt + "&until=" + done.startedAt + "&status=completed");
    assert.equal(exact.count, 1);
    assert.equal(exact.scope.since, new Date(done.startedAt).toISOString());
    assert.equal(exact.scope.until, new Date(done.startedAt + 1).toISOString());
    assert.deepEqual(exact.scope.filters, { status: ["completed"] });
    assert.equal(exact.coverage.dataStartAt, exact.scope.since);
    assert.equal((await read(list, otherKey)).coverage.dataStartAt, null);
    const partial = await read(list + "/summary?groupBy=configHash&limit=1");
    assert.equal(partial.groups.length, 1);
    assert.equal(partial.totals.runs, 3);
    assert.equal(partial.truncated, false);
    assert.equal(partial.cut, true);
    assert.equal(partial.coverage.truncated, true);
    assert.equal(partial.scope.until, new Date(partial.window.until + 1).toISOString());
    assert.equal(runs.find(r => r.runId === failed.id)?.configHash, edited.configHash);
    for (const [param, expected] of [
      ["agent=observed", 3], ["agent=" + id, 3], ["model=mock%2Fdefault", 3], ["definitionSlug=observer", 3],
      ["status=completed,failed", 2], ["configHash=" + done.configHash, 1], ["errorCode=" + failed.error.code, 1],
      ["until=" + (done.startedAt - 1), 0], ["since=" + new Date(done.startedAt).toISOString(), 3],
      ["model=unknown", 0], ["definitionSlug=unknown", 0],
    ] as const) assert.equal((await read(list + "?" + param)).runs.length, expected, param);
    const seen = [];
    let cursor = "";
    do {
      const page = await read(list + "?limit=1" + (cursor ? "&cursor=" + cursor : ""));
      seen.push(page.runs[0].runId);
      cursor = page.nextCursor;
      assert.equal(page.coverage.truncated, Boolean(cursor));
      assert.equal(page.cut, Boolean(cursor));
      assert.ok(seen.length <= 3);
    } while (cursor);
    assert.deepEqual(seen, runs.map(r => r.runId));
    for (const groupBy of ["model", "agent", "configHash", "errorCode", "day"]) {
      const summary = await read(list + "/summary?groupBy=" + groupBy);
      assert.equal(summary.groupBy, groupBy);
      assert.equal(summary.truncated, false);
      assert.equal(summary.scannedRows, 3);
      assert.deepEqual(summary.scannedWindow, summary.window);
      assert.equal(summary.totals.runs, 3);
      assert.equal(summary.totals.failureRate, 1 / 3);
      assert.equal(summary.groups.reduce((n: number, g: { runs: number }) => n + g.runs, 0), 3);
      for (const metric of ["durationMs", "firstTokenMs"] as const) {
        assert.deepEqual(summary.totals[metric], percentiles(runs.flatMap(r => r[metric] ?? [])));
      }
      if (groupBy === "agent") assert.equal(summary.groups[0].agentDeleted, false);
      if (groupBy === "configHash") assert.equal(summary.groups.length, 2);
    }
    for (const path of ["?cursor=!", "?status=bogus", "?tenantId=other", "/summary?days=366", "/summary?groupBy=no"]) {
      assert.equal((await api("GET", list + path)).status, 400);
    }
    const token = async (name: string, scopes: string[]) => {
      const res = await api("POST", "/v2/tokens", { name, scopes });
      assert.equal(res.status, 201);
      return String(res.json.token);
    };
    const allowed = await token("read-index", ["mcp", "agent:read"]);
    const denied = await token("no-index", ["mcp"]);
    const agentToken = String(created.json.agentToken);
    assert.ok(agentToken);
    for (const name of ["query_runs", "summarize_runs"]) {
      const path = name === "query_runs" ? list : list + "/summary";
      const count = (v: Record<string, any>) => name === "query_runs" ? v.runs.length : v.totals.runs;
      assert.equal((await api("GET", path, undefined, denied)).status, 403);
      assert.equal((await api("GET", path, undefined, agentToken)).status, 403);
      assert.equal(count(await read(path + "?agent=" + id, otherKey)), 0);
      assert.ok((await call(name, {}, denied)).isError);
      const result = await call(name, { status: "completed" }, allowed);
      assert.equal(result.isError, false);
      assert.equal(count(result.json), 1);
      assert.equal(count((await call(name, { agent: id }, otherKey)).json), 0);
    }
    const deletion = await api("DELETE", "/v2/agents/" + id);
    assert.ok([200, 202].includes(deletion.status));
    await eventually(list + "?agent=observed", rows => rows.length === 3 && rows.every(r => r.agentDeleted));
    const deleted = await read(list + "/summary?groupBy=agent&agent=" + id);
    assert.equal(deleted.groups[0].agentDeleted, true);
    assert.equal(deleted.groups[0].consoleUrl, null);
    assert.equal(deleted.groups[0].agentKey, "observed");
    // Reusing the deleted agent key must isolate live queries from deleted-agent runs.
    const recreated = await api("PUT", agent, { definition: "observer" });
    assert.equal(recreated.status, 201);
    const id2 = recreated.json.id;
    assert.notEqual(id2, id);
    const run2 = (await api("POST", agent + "/runs", { prompt: "reused-key run", wait: true })).json;
    assert.equal(run2.status, "completed");
    await eventually(list, rows => rows.some(r => r.runId === run2.id && r.status === "completed"));
    const byKey = await read(list + "?agent=observed");
    assert.deepEqual(byKey.runs.map((r: RunIndexItem) => r.runId), [run2.id]);
    assert.equal(byKey.runs[0].agentDeleted, false);
    const byOldId = await read(list + "?agent=" + id);
    assert.equal(byOldId.runs.length, 3);
    assert.ok(byOldId.runs.every((r: RunIndexItem) => r.agentDeleted && r.agentId === id));
    assert.ok(byOldId.runs.every((r: RunIndexItem) => r.consoleUrl === null));
    const byAgentSummary = await read(list + "/summary?groupBy=agent");
    assert.equal(byAgentSummary.groups.length, 2);
  });

  it("opts into tenant telemetry and narrows codemode access with builtinTools", async () => {
    const path = "/v2/agents/monitor";
    const source = "/v2/agents/monitored";
    for (const auth of [key, otherKey]) {
      assert.equal((await api("PUT", source, { model: "mock/default" }, auth)).status, 201);
      const run = await api("POST", source + "/runs", { wait: true, prompt: "hello" }, auth);
      assert.equal(run.json.status, "completed");
    }
    const [own] = await eventually("/v2/runs?agent=monitored&since=-24h", rows => rows.length === 1);
    const page = await call("query_runs", { agent: "monitored", since: "24h" });
    assert.equal(page.json.runs[0].runId, own!.runId);
    async function script(code: string) {
      const prompt = `[CALL:codemode ${JSON.stringify({ code })}]`;
      const run = await api("POST", path + "/runs", { wait: true, prompt });
      assert.equal(run.json.status, "completed");
      const history = await read(path + "/history?limit=50");
      const tool = history.messages.findLast((m: { role: string }) => ["tool", "toolResult"].includes(m.role));
      assert.ok(tool && !tool.content.isError, tool?.content.text);
      return String(tool.content.text);
    }
    await api("PUT", path, { model: "mock/default", builtins: ["codemode"] });
    assert.match(await script('return "query_runs" in tools'), /false/);
    await api("PUT", path, { builtins: ["telemetry"] });
    const result = await script(`
      const page = await tools.query_runs({ agent: "monitored", since: "-24h" });
      const events = await tools.query_admission_events({ since: "-15m" });
      return [page.runs.map(r => r.runId).join(","), events.count, typeof tools.query_issues, "query_sql" in tools].join("|");
    `);
    assert.ok(result.includes(own!.runId + "|"));
    assert.match(result, /\d+\|function\|false/);
    assert.equal(result.includes(","), false);
    const direct = await api("POST", path + "/runs", {
      wait: true, prompt: '[CALL:query_runs({"agent":"monitored","since":"-7d"})]',
    });
    assert.equal(direct.json.status, "completed");
    const history = await read(path + "/history?limit=50");
    const last = history.messages.findLast((m: { role: string }) => ["tool", "toolResult"].includes(m.role));
    assert.ok(last.content.text.includes(own!.runId));
    await api("PUT", path, { builtinTools: ["query_issues"] });
    assert.match(await script('return ("query_runs" in tools) + "/" + typeof tools.query_issues'), /false\/function/);
  });
});
