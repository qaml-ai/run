import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import type { z } from "zod";
import { CamelRun } from "../sdk/src/index.ts";
import {
  boundIssuesReply, OBSERVABILITY_MCP_DOC, OBSERVABILITY_MCP_INSTRUCTIONS, observabilityDescriptions, observabilityToolSchemas,
} from "../worker/src/hosted-mcp-observability.ts";
import { OPENROUTER_PRICING_URL } from "../worker/src/observability/coverage.ts";
import { buildErrorRecord, buildCallRecord } from "../worker/src/observability/records.ts";
import { guardAndRewriteSql, SQL_MAX_LIMIT } from "../worker/src/observability/sql-guard.ts";
import { executeAnalyticsSql, prepareAnalyticsSql, type SqlQueryInput, type SqlQueryResponse } from "../worker/src/observability/sql-query.ts";
import { SQL_TABLE_SPECS } from "../worker/src/observability/sql-tables.ts";
import { createMcpClient, parseMcpToolResult, parseSseJsonMessages, pkceS256 } from "./helpers/mcp-client.ts";
import { startBasinSqlStandin } from "./helpers/basin-sql-standin.ts";
import { startTestWorker, waitForWorkerHealth } from "./helpers/test-worker.ts";

type Tools = typeof import("../worker/src/pi/codemode.d.ts").tools;
type Exact<A, B> = [A, keyof A] extends [B, keyof B] ? [B, keyof B] extends [A, keyof A] ? true : false : false;
const _sqlParity: Exact<z.input<typeof observabilityToolSchemas.query_sql>, SqlQueryInput> = true;
const _sqlCodemodeArg: Exact<Parameters<Tools["query_sql"]>[0], SqlQueryInput> = true;
const sqlResult: Exact<Awaited<ReturnType<Tools["query_sql"]>>, SqlQueryResponse> = true;

test("codemode JSDoc descriptions and Filter lists match query_issues and query_sql", () => {
  assert.ok(_sqlParity && _sqlCodemodeArg && sqlResult);
  const source = readFileSync(new URL("../worker/src/pi/codemode.d.ts", import.meta.url), "utf8");
  const example = OBSERVABILITY_MCP_DOC.match(/query_sql\(\{sql: "([^"]+)"/)?.[1];
  assert.ok(example && source.includes(example));
  assert.deepEqual(guardAndRewriteSql(example, { tenantId: "example", oauth: true }).referencedTables, ["calls"]);
  for (const name of ["query_runs", "summarize_runs", "query_issues", "query_sql"] as const) {
    assert.ok(OBSERVABILITY_MCP_INSTRUCTIONS.includes(name));
    const end = source.indexOf("function " + name + "(");
    assert.ok(end > 0, name);
    const docs = source.slice(source.lastIndexOf("/**", end), end);
    assert.ok(docs.includes(observabilityDescriptions[name]), `${name} description mismatch`);
    assert.deepEqual(
      docs.match(/Filters: (.+)\./)?.[1]?.split(", ").sort(),
      Object.keys(observabilityToolSchemas[name].shape).sort(),
    );
  }
});

test("SQL reference lists the exposed columns and its examples pass the OAuth guard", () => {
  const doc = readFileSync(new URL("../docs/ANALYTICS_SQL.md", import.meta.url), "utf8");
  for (const spec of Object.values(SQL_TABLE_SPECS)) {
    const row = doc.split("\n").find(line => line.startsWith("| `" + spec.logicalName + "` |"));
    assert.deepEqual(row?.split("|")[3]?.match(/\w+/g), spec.columns, spec.logicalName);
  }
  const examples = [...doc.matchAll(/```(sql|json)\n([\s\S]*?)\n```/g)];
  assert.ok(examples.length > 0);
  for (const [, language, example] of examples) {
    const input = language === "json" ? JSON.parse(example) : { sql: example };
    const { sql, limit, schemaVersion } = observabilityToolSchemas.query_sql.parse(input);
    guardAndRewriteSql(sql, { tenantId: "example", oauth: true, maxLimit: limit, schemaVersion });
  }
});

test("guardAndRewriteSql allows safe queries, wraps tenant subqueries, and expands wildcards", () => {
  const agg = guardAndRewriteSql(
    `SELECT DATE_TRUNC('hour', ts) AS bucket, model, COUNT(*) AS calls,
            COUNT(DISTINCT user_id) AS users, SUM(cost_usd) AS spend,
            AVG(duration_ms) AS avg_ms, MIN(duration_ms) AS min_ms, MAX(duration_ms) AS max_ms,
            APPROX_DISTINCT(run_id) AS approx_runs,
            CASE WHEN ok = TRUE THEN 'ok' ELSE 'err' END AS outcome,
            COALESCE(CAST(attempt AS INTEGER), 1) AS att
       FROM calls
      WHERE ts >= '2026-01-01T00:00:00Z' AND ts < '2026-02-01T00:00:00Z' AND tool_name IN ('read', 'write')
      GROUP BY 1, 2, 10, 11
      HAVING COUNT(*) >= 1
      ORDER BY spend DESC NULLS LAST
      LIMIT 50 OFFSET 10;`,
    { tenantId: "tnt'abc" },
  );
  assert.equal(agg.limit, 50);
  assert.equal(agg.probeLimit, 51);
  assert.equal(agg.hasAggregate, true);
  assert.deepEqual(agg.referencedTables, ["calls"]);
  assert.deepEqual(agg.unavailableTables, []);
  assert.match(agg.sql, /\(SELECT .+ FROM camelrun\.calls WHERE tenant_id = 'tnt''abc'\) AS calls/);
  assert.match(agg.sql, /LIMIT 51 OFFSET 10$/);

  const star = guardAndRewriteSql(`SELECT c.* FROM calls AS c`, { tenantId: "tnt_1" });
  assert.equal(star.sql.startsWith("SELECT "), true);
  assert.ok(!star.sql.includes(".*"), "wildcard must expand explicitly");
  assert.ok(!/\bSELECT \*/.test(star.sql), "bare wildcard must not remain");
  for (const col of SQL_TABLE_SPECS.calls.columns) {
    assert.ok(star.sql.includes(`c.${col}`), `expected expanded column c.${col}`);
  }

  const cteJoin = guardAndRewriteSql(
    `WITH failed AS (SELECT run_id, tool_name FROM errors WHERE recovered = FALSE)
     SELECT r.run_id, f.tool_name
       FROM runs AS r
       LEFT OUTER JOIN failed AS f ON r.run_id = f.run_id
      WHERE EXISTS (SELECT 1 FROM calls AS c WHERE c.run_id = r.run_id AND c.ok = FALSE)
      ORDER BY r.ts DESC`,
    { tenantId: "tnt_1" },
  );
  assert.deepEqual(cteJoin.referencedTables.sort(), ["calls", "errors", "runs"]);
  assert.match(cteJoin.sql, /FROM camelrun\.errors WHERE tenant_id = 'tnt_1'/);
  assert.match(cteJoin.sql, /FROM camelrun\.runs WHERE tenant_id = 'tnt_1'/);
  assert.match(cteJoin.sql, /FROM camelrun\.calls WHERE tenant_id = 'tnt_1'/);
  assert.match(cteJoin.sql, /LIMIT 101$/);

  const scalarSub = guardAndRewriteSql(
    `SELECT run_id, (SELECT COUNT(*) FROM calls AS c WHERE c.run_id = r.run_id) AS n
       FROM runs AS r
      WHERE r.run_id IN (SELECT e.run_id FROM errors AS e)
        AND r.model LIKE 'mock/%'
        AND r.duration_ms BETWEEN 1 AND 5000
        AND r.error_code IS NULL`,
    { tenantId: "tnt_1", defaultLimit: 5000, maxLimit: 25 },
  );
  assert.equal(scalarSub.limit, 25);
  assert.equal(scalarSub.probeLimit, 26);
});

test("SQL errors name the fix using only visible names and no literal values", () => {
  const join = "FROM runs r JOIN calls c ON r.run_id = c.run_id";
  for (const [sql, message] of [
    [`SELECT run_id ${join}`, /run_id.*ambiguous.*r\.run_id or c\.run_id/],
    ["SELECT cost_usd FROM runs r JOIN calls c ON r.run_id = c.run_id", /cost_usd.*ambiguous.*r\.cost_usd or c\.cost_usd/],
    [`SELECT * ${join} ORDER BY ts`, /ts.*ambiguous.*r\.ts or c\.ts/],
    [`SELECT r.run_id, c.run_id ${join}`, /Duplicate.*run_id.*AS/],
    [`SELECT x.* ${join}`, /Unknown source 'x'.*r, c/],
    [`SELECT c.status ${join}`, /Unknown column 'c\.status'.*call_id.*ok/],
    [`WITH x AS (SELECT * ${join}) SELECT x.run_id FROM x`, /x\.run_id.*AS.*inner SELECT/],
    ["SELECT bad FROM runs", /Unknown column 'bad'.*runs.*status.*goal_hits/],
    ["SELECT * FROM logs", /Unknown table 'logs'.*runs, calls, errors.*events/],
    ["SELECT * FROM runs, calls", /JOIN.*ON/],
    ["SELECT * FROM runs LIMIT 0", /1 to 1000.*LIMIT/],
    ["SELECT median(ts) FROM runs", /median.*AVG/],
    ["SELECT * FROM runs WHERE 'a private value' = 'x' 'another private value'", /before the text literal/],
    ["DELETE FROM runs", /DELETE.*read-only SELECT/],
  ] as const) {
    assert.throws(() => guardAndRewriteSql(sql, { tenantId: "ours", oauth: true }), (err: any) => {
      assert.equal(err.code, "sql_query_rejected");
      assert.match(err.message, message);
      assert.doesNotMatch(err.message, /camelrun\.|error_summary|extra|private value/);
      if (sql === "SELECT bad FROM runs") assert.match(err.message, /cost_usd/);
      return true;
    }, sql);
  }
});

test("guardAndRewriteSql rejects adversarial injection, comments, multi-statements, DDL, set-ops, introspection, and depth > 4", () => {
  const rejectedQueries = [
    "",
    "   ",
    "SELECT 1 FROM runs\0",
    "SELECT * FROM runs -- comment",
    "SELECT /* hidden */ run_id FROM runs",
    "SELECT * FROM runs # hash comment",
    "SELECT 1 FROM runs; SELECT 1 FROM calls",
    "SELECT 1 FROM runs; DROP TABLE runs",
    "SELECT * FROM runs WHERE model = $$hello$$",
    "SELECT * FROM runs WHERE model = 'abc\\' OR 1=1--'",
    "SELECT * FROM `runs`",
    "SELECT * FROM [runs]",
    'SELECT * FROM "camelrun.runs"',
    'SELECT * FROM ""',
    'SELECT "select" FROM runs',
    "INSERT INTO runs (run_id) VALUES ('x')",
    "UPDATE runs SET cost_usd = 0 WHERE run_id = 'x'",
    "DELETE FROM runs WHERE run_id = 'x'",
    "DROP TABLE runs",
    "ALTER TABLE runs ADD COLUMN x TEXT",
    "CREATE TABLE evil (id TEXT)",
    "PRAGMA table_info(runs)",
    "ATTACH DATABASE ':memory:' AS other",
    "EXPLAIN SELECT run_id FROM runs",
    "VACUUM",
    "SELECT run_id FROM runs UNION SELECT run_id FROM calls",
    "SELECT run_id FROM runs UNION ALL SELECT run_id FROM errors",
    "SELECT run_id FROM runs INTERSECT SELECT run_id FROM calls",
    "SELECT run_id FROM runs EXCEPT SELECT run_id FROM errors",
    "WITH RECURSIVE r(n) AS (SELECT 1 FROM runs UNION ALL SELECT n + 1 FROM r) SELECT n FROM r",
    "SELECT * FROM camelrun.runs",
    "SELECT * FROM main.runs",
    "SELECT * FROM sqlite_master",
    "SELECT * FROM sqlite_temp_master",
    "SELECT * FROM sqlite_schema",
    "SELECT * FROM information_schema.tables",
    "SELECT * FROM pg_catalog.pg_tables",
    "SELECT * FROM pragma_table_list()",
    "SELECT * FROM generate_series(1, 5)",
    "SELECT sqlite_version() FROM runs",
    "SELECT readfile('/etc/passwd') FROM runs",
    "SELECT load_extension('x') FROM runs",
    "SELECT randomblob(10) FROM runs",
    "SELECT DATE_TRUNC('decade', ts) FROM runs",
    "SELECT * FROM runs LIMIT 0",
    `SELECT * FROM runs LIMIT ${SQL_MAX_LIMIT + 1}`,
    "SELECT * FROM runs, calls",
    "SELECT r.run_id FROM runs r, camelrun.calls c WHERE r.run_id = c.run_id",
    "SELECT * FROM runs JOIN other.calls ON true",
    "SELECT a.run_id FROM runs a JOIN calls a ON true",
    "SELECT run_id FROM runs a JOIN runs b ON true",
    "SELECT * FROM runs WHERE EXISTS (SELECT 1 FROM information_schema.tables)",
    "SELECT 1 FROM runs WHERE 1 IN (SELECT 1 FROM read_csv('file'))",
    "SELECT (SELECT tenant_id FROM camelrun.runs) FROM runs",
    "SELECT * FROM runs r WHERE EXISTS (SELECT 1 FROM errors r WHERE r.status = 'failed')",
    "SELECT * FROM (SELECT x.run_id FROM calls) x",
    "WITH runs AS (SELECT * FROM calls) SELECT * FROM runs",
    'WITH "CaLLs" AS (SELECT * FROM errors) SELECT * FROM calls',
    "WITH x AS (SELECT * FROM y), y AS (SELECT * FROM calls) SELECT * FROM x",
    "WITH x AS (SELECT * FROM x) SELECT * FROM x",
    "WITH x AS (SELECT * FROM calls), x AS (SELECT * FROM runs) SELECT * FROM x",
    "WITH x AS (WITH y AS (SELECT * FROM calls) SELECT * FROM y) SELECT * FROM x",
    "WITH x AS (DELETE FROM calls) SELECT * FROM x",
    'SELECT * FROM "camelrun"."runs"',
    'SELECT * FROM "runs; DELETE FROM runs"',
    "SELECT * FROM rυns",
    "SELECT * FROM runs\u200bUNION SELECT * FROM calls",
    "SELECT * FROM runs\u00a0UNION SELECT * FROM calls",
    "SELECT * FROM runs\u2028--hidden",
    "SELECT * FROM runs；DELETE FROM runs",
    "SELECT * FROM runs;;",
    "SELECT * FROM runs WHERE model = 'a\\b'",
    "SELECT * FROM runs WHERE EXISTS (SELECT 1 FROM calls UNION SELECT 1 FROM errors)",
    "SELECT run_id FROM runs ORDER BY 0",
    "SELECT run_id FROM runs ORDER BY (+2)",
    "SELECT run_id FROM runs GROUP BY -1",
    "SELECT run_id FROM runs GROUP BY 1, 2",
    "SELECT model FROM runs ORDER BY ROW_NUMBER() OVER (ORDER BY cost_usd)",
    "SELECT model FROM runs ORDER BY model; COPY runs TO 'x'",
    "SELECT stripe_event_id FROM runs",
    "SELECT *, * FROM calls",
    "SELECT " + "ts,".repeat(1000) + "ts FROM calls AS " + "a".repeat(4000),
    // Nesting depth > 4:
    `SELECT run_id FROM runs WHERE run_id IN (SELECT run_id FROM calls WHERE run_id IN (SELECT run_id FROM calls WHERE run_id IN (SELECT run_id FROM calls WHERE run_id IN (SELECT run_id FROM errors WHERE run_id IN (SELECT run_id FROM runs)))))`,
    // Event families enforce the same SQL grammar:
    "SELECT sqlite_version() FROM outcomes",
    "DROP TABLE events",
  ];
  for (const sql of rejectedQueries) {
    assert.throws(
      () => guardAndRewriteSql(sql, { tenantId: "tnt_a" }),
      (err: any) => err?.code === "sql_query_rejected",
      `Expected rejection for: ${sql}`,
    );
  }
});

test("guardAndRewriteSql allows OAuth spend expressions while keeping free-form diagnostics private", () => {
  // Permitted: ungrouped time-window SUM(cost_usd), nested ROUND(COALESCE(SUM(cost_usd), 0), 4), and SELECT * with costs
  const allowed1 = guardAndRewriteSql(
    `SELECT COUNT(*) AS run_count, SUM(cost_usd) AS total_spend
       FROM runs
      WHERE ts >= '2026-01-01T00:00:00Z' AND ts < '2026-02-01T00:00:00Z'`,
    { tenantId: "tnt_oauth", oauth: true },
  );
  assert.match(allowed1.sql, /SUM\(runs\.cost_usd\) AS total_spend/);

  const allowed2 = guardAndRewriteSql(
    `SELECT ROUND(COALESCE(SUM(cost_usd), 0), 4) AS total_spend FROM calls WHERE started_at >= '2026-01-01T00:00:00Z'`,
    { tenantId: "tnt_oauth", oauth: true },
  );
  assert.match(allowed2.sql, /ROUND\(COALESCE\(SUM\(calls\.cost_usd\), 0\), 4\) AS total_spend/);

  const allowedStar = guardAndRewriteSql(`SELECT * FROM calls LIMIT 10`, { tenantId: "tnt_oauth", oauth: true });
  assert.ok(allowedStar.sql.includes("cost_usd"));
  assert.ok(allowedStar.sql.includes("cost_estimate_usd"));
  assert.ok(allowedStar.sql.includes("cost_status"));

  assert.doesNotMatch(allowedStar.sql, /error_summary/);

  for (const sql of [
    "SELECT cost_usd FROM runs",
    "SELECT cost_estimate_usd FROM calls",
    "SELECT SUM(cost_status) FROM calls",
    "SELECT AVG(cost_usd) FROM runs",
    "SELECT MIN(cost_usd) FROM calls",
    "SELECT MAX(cost_usd) FROM calls",
    "SELECT SUM(cost_usd) + 1 FROM runs",
    "SELECT model, SUM(cost_usd) AS spend FROM runs GROUP BY model",
    "SELECT ts, SUM(cost_usd) FROM runs",
    "SELECT SUM(cost_usd) FROM runs WHERE run_id = 'run_1'",
    "SELECT SUM(cost_usd) FROM runs WHERE agent_id = 'agt_1'",
    "SELECT SUM(cost_usd) FROM calls WHERE actor = 'alice'",
    "SELECT SUM(cost_usd) FROM calls WHERE user_id = 'usr_alice'",
    "SELECT run_id FROM runs WHERE cost_usd > 0",
    "SELECT run_id FROM runs ORDER BY cost_usd DESC",
    "SELECT SUM(cost_usd) AS spend FROM runs ORDER BY spend DESC",
    "SELECT SUM(cost_usd) FROM runs GROUP BY tenant_id",
    "WITH x AS (SELECT cost_usd AS c, run_id FROM runs) SELECT c FROM x",
    "SELECT SUM(cost_usd) FROM (SELECT cost_usd FROM runs) x",
    "SELECT SUM(r.cost_usd) FROM runs AS r JOIN calls AS c ON r.run_id = c.run_id",
    "SELECT SUM(cost_usd) FROM runs WHERE EXISTS (SELECT 1 FROM calls)",
    'SELECT "COST_USD" AS model FROM "Runs"',
    "SELECT cost_usd + 0 AS total FROM calls",
    "SELECT SUM(cost_usd + 0) FROM runs",
    "SELECT CASE WHEN cost_usd > 0 THEN model END FROM calls",
    "SELECT SUM(CASE WHEN agent_id = 'a' THEN cost_usd ELSE 0 END) FROM calls",
    "SELECT CAST(cost_usd AS TEXT) FROM runs",
    "SELECT model || cost_usd FROM calls",
    "SELECT COALESCE(SUM(cost_usd), cost_usd) FROM runs",
    "SELECT SUM(cost_estimate_usd) FROM calls",
    "SELECT model FROM runs GROUP BY model HAVING SUM(cost_usd) > 0",
    "SELECT SUM(cost_usd) AS model FROM runs ORDER BY 1",
    "SELECT SUM(cost_usd) AS model FROM runs ORDER BY LOWER(model)",
    "SELECT ts AS amount FROM calls ORDER BY CASE WHEN cost_usd > 0 THEN ts END",
    "SELECT actor FROM calls WHERE EXISTS (SELECT 1 FROM runs r WHERE r.cost_usd > 0)",
    "SELECT (SELECT SUM(cost_usd) FROM runs r WHERE r.run_id = c.run_id) FROM calls c",
    "SELECT run_id FROM calls c WHERE run_id IN (SELECT run_id FROM runs WHERE c.cost_usd > 0)",
    "SELECT r.run_id FROM runs r JOIN calls c ON c.cost_usd > 0",
    "SELECT SUM(cost_usd) FROM calls WHERE ts = '2026-01-01T00:00:00Z'",
    "SELECT SUM(cost_usd) FROM calls WHERE ts >= '2026-01-01T00:00:00.001Z'",
    "SELECT SUM(cost_usd) FROM calls WHERE ts >= '2026-01-01T00:00:00Z' OR TRUE",
    "SELECT SUM(cost_usd) FROM calls WHERE ts >= '2026-01-01T00:00:00Z' AND ended_at < '2026-01-02T00:00:00Z'",
  ]) {
    const result = guardAndRewriteSql(sql, { tenantId: "tnt_oauth", oauth: true });
    assert.match(result.sql, /tenant_id = 'tnt_oauth'/, sql);
    assert.match(result.sql, /\.cost_/, sql);
    assert.doesNotMatch(result.sql, /error_summary|extra/, sql);
  }
  // Nested ORDER BY expressions can only bind source columns, for either credential.
  for (const oauth of [true, false]) {
    assert.throws(() => guardAndRewriteSql("SELECT ts AS amount FROM calls ORDER BY CASE WHEN cost_usd > 0 THEN amount END",
      { tenantId: "tnt_oauth", oauth }), { code: "sql_query_rejected" });
  }
  const forbiddenOAuthQueries = [
    "SELECT error_summary FROM errors",
    "SELECT extra FROM runs",
    "SELECT error_summary FROM runs r JOIN calls c ON r.run_id = c.run_id",
    "SELECT c.error_summary FROM runs r JOIN calls c ON r.run_id = c.run_id",
    "SELECT * FROM runs r JOIN calls c ON r.run_id = c.run_id WHERE r.extra IS NOT NULL",
  ];
  for (const sql of forbiddenOAuthQueries) {
    assert.throws(
      () => guardAndRewriteSql(sql, { tenantId: "tnt_oauth", oauth: true }),
      (err: any) => err?.code === "forbidden",
      `Expected OAuth 403 forbidden for: ${sql}`,
    );
  }
});

const dailyHandoffs = { sql: "SELECT DATE_TRUNC('day', ts) AS day, COUNT(*) AS handoffs FROM runs WHERE handoff GROUP BY 1 ORDER BY 1" };

test("a confirmed handoff wins across snapshots and unrecognized markers stay unknown", async t => {
  const authToken = crypto.randomUUID();
  const basin = await startBasinSqlStandin({ authToken });
  t.after(() => basin.close());
  const env = { BASIN_SQL_ENDPOINT: basin.url, BASIN_SQL_WAREHOUSE: basin.warehouse, BASIN_SQL_AUTH_TOKEN: authToken };
  const markers = [["handoff", "standard"], ["", "handoff"], ["", "standard"], ["unknown"], [null]];
  basin.ingestRuns(markers.flatMap((names, i) => {
    const run = { tenant_id: "ours", agent_id: "agt_1", run_id: String(i), ts: "2026-12-18T12:00:00.000Z" };
    return [{ ...run, event: "run_completed" }, ...names.map(event_name => ({ ...run, event: "run_indexed", event_name }))];
  }));
  const result = await executeAnalyticsSql(env, "ours", { sql: "SELECT handoff FROM runs ORDER BY run_id" },
    { defaultSchemaVersion: "v3" });
  // SQLite returns 1 and 0 for boolean expressions.
  assert.deepEqual(result.rows.map(row => row.handoff), [1, 1, 0, null, null]);
});

test("v3 counts handoffs beyond the console index walk and leaves old snapshots unknown", async t => {
  const authToken = crypto.randomUUID();
  const basin = await startBasinSqlStandin({ authToken });
  t.after(() => basin.close());
  const env = { BASIN_SQL_ENDPOINT: basin.url, BASIN_SQL_WAREHOUSE: basin.warehouse, BASIN_SQL_AUTH_TOKEN: authToken };
  const run = { tenant_id: "ours", agent_id: "agt_1", ts: "2026-12-18T12:00:00.000Z" };
  basin.ingestRuns(Array.from({ length: 2004 }, (_, i) => {
    const row = { ...run, run_id: String(i) };
    return [{ ...row, event: "run_completed" }, { ...row, event: "run_indexed",
      event_name: i < 2001 ? "handoff" : i === 2001 ? "standard" : "", event_properties: "" }];
  }).flat());
  const opts = { defaultSchemaVersion: "v3", oauth: true } as const;
  const result = await executeAnalyticsSql(env, "ours", dailyHandoffs, opts);
  assert.deepEqual(result.rows, [{ day: "2026-12-18T00:00:00.000Z", handoffs: 2001 }]);
  const unknown = await executeAnalyticsSql(env, "ours", {
    sql: "SELECT COUNT(*) AS n FROM runs WHERE title IS NULL AND handoff IS NULL",
  }, opts);
  assert.deepEqual(unknown.rows, [{ n: 2 }]);
});

test("v3 projects tenant columns without exposing internal identities or OAuth diagnostics", async t => {
  const authToken = crypto.randomUUID();
  const basin = await startBasinSqlStandin({ authToken });
  t.after(() => basin.close());
  const env = { BASIN_SQL_ENDPOINT: basin.url, BASIN_SQL_WAREHOUSE: basin.warehouse, BASIN_SQL_AUTH_TOKEN: authToken };
  const opts = { defaultSchemaVersion: "v3", oauth: true } as const;
  for (const spec of Object.values(SQL_TABLE_SPECS)) {
    const query = { sql: "SELECT * FROM " + spec.logicalName };
    const v3 = await executeAnalyticsSql(env, "ours", query, opts);
    const renamed: Record<string, string> = { agent_id: "session_id", definition_slug: "agent", agent_ms: "session_ms" };
    assert.deepEqual(v3.columns.map(c => c.name), spec.columns.filter(c => !spec.restricted.includes(c)).map(c => renamed[c] ?? c));
    const v2 = await executeAnalyticsSql(env, "ours", { ...query, schemaVersion: "v2" }, opts);
    assert.ok(v2.columns.some(c => c.name === "agent_id"));
  }
  basin.ingestErrors(["anthropic", "funding:api", "agt_real"].map(agent_id => ({
    tenant_id: "ours", agent_id, ts: new Date(0).toISOString(),
  })));
  basin.ingestRuns([{ event: "customer_event", tenant_id: "ours", agent_id: "support", ts: new Date(0).toISOString() }]);
  const events = await executeAnalyticsSql(env, "ours", { sql: "SELECT session_id FROM events" }, opts);
  assert.deepEqual(events.rows, [{ session_id: null }]);
  const result = await executeAnalyticsSql(env, "ours", { sql: "SELECT session_id FROM errors" }, opts);
  assert.deepEqual(result.rows.map(r => r.session_id).sort(), ["agt_real", null, null]);
  for (const row of result.rows.filter(r => !r.session_id)) assert.equal(row.consoleUrl, undefined);
  for (const [sql, code] of [["SELECT agent_id FROM calls", "sql_query_rejected"], ["SELECT extra FROM runs", "forbidden"]]) {
    await assert.rejects(executeAnalyticsSql(env, "ours", { sql }, opts), { code });
  }
  await assert.rejects(executeAnalyticsSql(env, "ours", { sql: "SELECT * FROM runs", schemaVersion: null }), { code: "invalid_request" });
});

test("v3 errors hide pipeline labels even when a real session and Agent share the same values", async t => {
  const authToken = crypto.randomUUID();
  const basin = await startBasinSqlStandin({ authToken });
  t.after(() => basin.close());
  const env = { BASIN_SQL_ENDPOINT: basin.url, BASIN_SQL_WAREHOUSE: basin.warehouse, BASIN_SQL_AUTH_TOKEN: authToken };
  const row = { tenant_id: "ours", agent_id: "agt_real", definition_slug: "live", ts: new Date(0).toISOString() };
  basin.ingestErrors([
    { ...row, record_id: "1", raw_code: "analytics_pipeline_failed" },
    { ...row, record_id: "3", raw_code: "timeout" },
    { ...row, record_id: "2", raw_code: "analytics_pipeline_failed", agent_id: "openai", run_id: "POST", definition_slug: "client" },
  ]);
  const v3 = await executeAnalyticsSql(env, "ours", {
    sql: "SELECT session_id, agent, run_id FROM errors ORDER BY record_id", schemaVersion: "v3",
  }, { oauth: true });
  assert.deepEqual(v3.rows.map(r => [r.session_id, r.agent]), [["agt_real", null], [null, null], ["agt_real", "live"]]);
  assert.match(String(v3.rows[1].consoleUrl), /\/console\/agents$/);
  const v2 = await executeAnalyticsSql(env, "ours", { sql: "SELECT definition_slug FROM errors ORDER BY record_id" });
  assert.deepEqual(v2.rows, [{ definition_slug: "live" }, { definition_slug: "client" }, { definition_slug: "live" }]);

  basin.ingestRuns(["agt_", "support"].map(agent_id => ({ ...row, event: "admission_event", agent_id })));
  const admissions = await executeAnalyticsSql(env, "ours", { sql: "SELECT session_id FROM admission_events", schemaVersion: "v3" });
  assert.deepEqual(admissions.rows, [{ session_id: null }, { session_id: null }]);
});

test("SQL validation mentions schemaVersion for opted-in requests and keeps legacy and ops errors", () => {
  const input = { sql: "SELECT * FROM runs", extra: true };
  const legacy = { message: "Only sql and limit are supported" };
  assert.throws(() => prepareAnalyticsSql(input, "ours", false, "v2"), legacy);
  assert.throws(() => prepareAnalyticsSql({ sql: input.sql, schemaVersion: "v3" }, "ours"), legacy);
  assert.throws(() => prepareAnalyticsSql({ ...input, schemaVersion: "v3" }, "ours", false, "v2"), /schemaVersion/);
});

test("nested and joined queries bind every physical table to the tenant, including shadowed names", async t => {
  const authToken = crypto.randomUUID();
  const basin = await startBasinSqlStandin({ authToken });
  t.after(() => basin.close());
  const env = { BASIN_SQL_ENDPOINT: basin.url, BASIN_SQL_WAREHOUSE: basin.warehouse, BASIN_SQL_AUTH_TOKEN: authToken };
  const ts = new Date(1000).toISOString();
  const own = { tenant_id: "ours", ts, run_id: "same", agent_id: "a" };
  const other = { ...own, tenant_id: "other", ts: new Date(0).toISOString() };
  basin.ingestRuns([own, other].map(row => ({ ...row, event: "run_completed" })));
  basin.ingestRuns([{ ...own, event: "credential_injection", ts: other.ts }]);
  basin.ingestCalls([own, other].map(row => buildCallRecord({ ...row, call_id: "c", call_kind: "model", cost_status: "pending" })));
  basin.ingestErrors([own, other].map(row => buildErrorRecord({ ...row, call_id: "c", source: "call", source_id: "c" })));
  const join = "FROM runs r LEFT JOIN calls c ON r.run_id = c.run_id";
  const expected = [SQL_TABLE_SPECS.runs, SQL_TABLE_SPECS.calls].flatMap((spec, i) =>
    spec.columns.filter(n => !spec.restricted.includes(n)).map(n => (i ? "c." : "r.") + n));
  for (const sql of [`SELECT * ${join}`, `SELECT r.*, c.* ${join}`, `WITH x AS (SELECT * ${join}) SELECT * FROM x`]) {
    const result = await executeAnalyticsSql(env, "ours", { sql }, { oauth: true });
    assert.deepEqual(result.columns.map(col => col.name), expected);
    assert.equal(result.count, 1);
    assert.deepEqual(Object.keys(result.rows[0]), expected);
    assert.equal(result.rows[0]["r.tenant_id"], "ours");
    assert.equal(result.rows[0]["c.tenant_id"], "ours");
    assert.equal(result.rows[0]["r.event"], "run_completed");
    assert.equal(result.rows[0]["c.call_id"], "c");
    assert.equal(result.rows[0]["c.cost_status"], "pending");
    assert.doesNotMatch(JSON.stringify(result.columns), /error_summary|extra/);
  }
  const self = await executeAnalyticsSql(env, "ours", {
    sql: "WITH t AS (SELECT run_id FROM runs) SELECT * FROM t a LEFT JOIN t b ON a.run_id <> b.run_id",
  });
  assert.deepEqual(self.rows, [{ "a.run_id": "same", "b.run_id": null }]);
  await assert.rejects(executeAnalyticsSql(env, "ours", { sql: "SELECT LOWER(model, 'private') FROM runs" }),
    { code: "sql_query_rejected", message: /Check the number and types of arguments/ });
  for (const sql of [
    `SELECT "R"."tenant_id" AS tenant_id FROM "RUNS" AS "R" WHERE "R".tenant_id = 'other' OR TRUE`,
    "SELECT r.tenant_id FROM runs r JOIN runs b ON r.run_id = b.run_id",
    "SELECT errors.tenant_id FROM calls errors LEFT JOIN errors runs ON errors.run_id = runs.run_id",
    "WITH x AS (SELECT * FROM calls), y AS (SELECT tenant_id FROM x) SELECT * FROM y",
    "SELECT r.tenant_id FROM runs r WHERE NOT EXISTS (SELECT 1 FROM calls c WHERE c.run_id = r.run_id AND c.tenant_id <> r.tenant_id)",
    "SELECT tenant_id FROM runs r WHERE r.run_id NOT IN (SELECT run_id FROM calls c WHERE c.tenant_id <> r.tenant_id)",
    "SELECT tenant_id FROM runs r WHERE (SELECT COUNT(*) FROM calls c WHERE c.run_id = r.run_id) = 1",
    "SELECT (SELECT c.tenant_id FROM calls c WHERE c.run_id = r.run_id) AS tenant_id FROM runs r",
    "SELECT tenant_id FROM (SELECT tenant_id, run_id FROM calls) sub GROUP BY 1 ORDER BY 1",
    "SELECT tenant_id FROM errors WHERE 'it''s; -- fine' <> ''",
  ]) {
    const response = await executeAnalyticsSql(env, "ours", { sql }, { oauth: true });
    assert.deepEqual(response.rows, [{ tenant_id: "ours" }], sql);
    assert.equal(response.coverage.dataStartAt, ts);
    assert.equal(response.scope.sql, sql);
    assert.equal("metrics" in response, false);
  }
  const grouped = await executeAnalyticsSql(env, "ours", {
    sql: "SELECT tenant_id, run_id, COUNT(*) AS n FROM calls GROUP BY 1, 2 HAVING COUNT(*) > 0 ORDER BY n DESC",
  });
  assert.equal(grouped.rows.length, 1);
  assert.equal(grouped.rows[0].n, 1);
  assert.equal(grouped.coverage.costs.pendingCount, 1);
  await assert.rejects(executeAnalyticsSql(env, "ours", { sql: "SELECT * FROM runs" }, { maxBytes: 20 }),
    { code: "sql_query_rejected" });
  for (const sql of basin.recordedQueries) {
    const physical = sql.match(/camelrun\.\w+/g);
    assert.ok(physical?.length);
    assert.equal(sql.match(/\(SELECT [a-z_, ]+ FROM camelrun\.\w+ WHERE tenant_id = 'ours'/g)?.length, physical.length, sql);
  }
  const { sql } = guardAndRewriteSql("WITH x AS (SELECT * FROM calls) SELECT * FROM x", { tenantId: "ours", oauth: true });
  assert.match(sql, /calls\.cost_usd/);
  assert.doesNotMatch(sql, /error_summary/);
  assert.throws(() => guardAndRewriteSql("SELECT SUM(cost_usd) OVER (PARTITION BY model) FROM runs", { tenantId: "ours", oauth: true }));
  assert.throws(() => guardAndRewriteSql("SELECT * FROM calls", { tenantId: "bad\\tenant" }));
});

async function mintOAuthToken(origin: string, adminSecret: string, tenantId: string): Promise<string> {
  const redirectUri = "http://127.0.0.1:9999/callback";
  const regRes = await fetch(`${origin}/oauth/register`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ client_name: "Obs OAuth Test", redirect_uris: [redirectUri] }),
  });
  assert.equal(regRes.status, 201);
  const { client_id: clientId } = (await regRes.json()) as { client_id: string };

  const verifier = "oec-test-pkce-verifier-with-plenty-of-entropy-1234567890";
  const challenge = pkceS256(verifier);
  const authParams = new URLSearchParams({
    client_id: clientId,
    redirect_uri: redirectUri,
    response_type: "code",
    code_challenge: challenge,
    code_challenge_method: "S256",
    state: "obs-state",
    scope: "agents mcp",
    resource: `${origin}/mcp`,
  });
  const oauthHeaders = {
    "x-admin-key": adminSecret,
    "x-oauth-session": JSON.stringify({ tenantId, provider: "google", email: "alice@example.com" }),
  };
  const consentRes = await fetch(`${origin}/oauth/authorize?${authParams}`, { headers: oauthHeaders });
  assert.equal(consentRes.status, 200);
  const html = await consentRes.text();
  const csrfToken = /name="csrf_token"\s+value="([^"]+)"/.exec(html)?.[1];
  const csrfCookie = /cr_oauth_csrf=([^;]+)/.exec(consentRes.headers.get("set-cookie") ?? "")?.[1];
  assert.ok(csrfToken && csrfCookie, "expected CSRF token and cookie on /oauth/authorize");

  const approveRes = await fetch(`${origin}/oauth/authorize`, {
    method: "POST",
    redirect: "manual",
    headers: {
      ...oauthHeaders,
      origin,
      cookie: `cr_oauth_csrf=${csrfCookie}`,
      "content-type": "application/x-www-form-urlencoded",
    },
    body: `${authParams.toString()}&decision=allow&csrf_token=${encodeURIComponent(csrfToken)}`,
  });
  assert.equal(approveRes.status, 302);
  const code = new URL(approveRes.headers.get("location")!).searchParams.get("code");
  assert.ok(code, "expected authorization code redirect");

  const tokRes = await fetch(`${origin}/oauth/token`, {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({
      grant_type: "authorization_code",
      client_id: clientId,
      code,
      redirect_uri: redirectUri,
      code_verifier: verifier,
      resource: `${origin}/mcp`,
    }).toString(),
  });
  assert.equal(tokRes.status, 200);
  const tokJson = (await tokRes.json()) as { access_token: string };
  assert.match(tokJson.access_token, /^aro_/);
  return tokJson.access_token;
}

test("E2E Worker -> SQL tenant isolation, v7 event coverage, byte/row caps, and OAuth spend breakdowns", { timeout: 120_000 }, async () => {
  const standin = await startBasinSqlStandin({ authToken: "basin-secret", warehouse: "testacc_camelrun-v2-analytics" });
  const tempDir = mkdtempSync(join(tmpdir(), "camelrun-oec-sql-e2e-"));
  const adminSecret = "oec-sql-admin-secret";
  writeFileSync(join(tempDir, "wrangler.json"), JSON.stringify({
    name: "obs-sql-coverage-test",
    main: fileURLToPath(new URL("./fixtures/obs-errors-calls-worker.ts", import.meta.url)),
    compatibility_date: "2026-11-05",
    compatibility_flags: ["nodejs_compat", "enhanced_error_serialization"],
    vars: {
      ADMIN_SECRET: adminSecret,
      ALLOW_MOCK_MODELS: "1",
      DEFAULT_MODEL: "mock/default",
      DURABLE_TASK_ENGINE: "cloudflare_workflows",
      CAMELFS_URL: "",
      VAULT_SECRET: "vault-secret-for-test",
      PUBLIC_HOSTNAMES: "agents.example.test",
      BASIN_SQL_ENDPOINT: standin.url,
      BASIN_SQL_WAREHOUSE: standin.warehouse,
      BASIN_SQL_AUTH_TOKEN: "basin-secret",
    },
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
    workflows: [{ name: "oec-sql-agent-deletion", binding: "AGENT_DELETION_WORKFLOW", class_name: "AgentDeletionWorkflow" }],
    migrations: [
      { tag: "v1", new_sqlite_classes: ["TenantDO", "AgentDO"] },
      { tag: "v2", new_sqlite_classes: ["VoiceCallDO", "CamelfsLineageDO"] },
      { tag: "codemode-sandbox-v1", new_classes: ["CodemodeSandbox"] },
    ],
  }));

  const worker = await startTestWorker({ config: join(tempDir, "wrangler.json"), dev: { persist: false, inspector: false, logLevel: "none" } });
  try {
    const origin = (await worker.url).origin;
    await waitForWorkerHealth(origin);

    const tenantA = await CamelRun.createTenant({ baseUrl: origin, adminKey: adminSecret, name: "sql-tenant-a", initialCreditsUsd: 25 });
    const tenantB = await CamelRun.createTenant({ baseUrl: origin, adminKey: adminSecret, name: "sql-tenant-b", initialCreditsUsd: 25 });
    const req = async (method: string, path: string, body?: unknown, token = tenantA.apiKey) => {
      const res = await fetch(`${origin}${path}`, {
        method,
        headers: {
          authorization: `Bearer ${token}`,
          ...(body !== undefined ? { "content-type": "application/json" } : {}),
        },
        ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
      });
      const text = await res.text();
      return { status: res.status, json: (text ? JSON.parse(text) : {}) as Record<string, any>, rawBytes: Buffer.byteLength(text) };
    };

    const agentRes = await req("PUT", "/v2/agents/sql-agent", { model: "mock/default", instructions: "hello" });
    assert.ok(agentRes.status === 200 || agentRes.status === 201);
    const agentId = agentRes.json.id as string;
    const runRes = await req("POST", `/v2/agents/${agentId}/runs`, { prompt: "[COST:0.25] ok", actor: "alice", wait: true });
    assert.equal(runRes.status, 200);
    assert.equal(runRes.json.status, "completed");
    const runId = runRes.json.id as string;

    // Wait briefly for runs_index report to flush.
    for (let i = 0; i < 40; i++) {
      const list = await req("GET", "/v2/runs");
      if ((list.json.runs as Array<any>)?.some((r) => r.runId === runId && r.status === "completed")) break;
      await new Promise((r) => setTimeout(r, 100));
    }

    // Seed Iceberg tables in stand-in for BOTH tenantA and tenantB.
    const t1 = "2026-06-01T10:00:00.000Z";
    const t2 = "2026-06-01T10:15:00.000Z";
    standin.ingestRuns([
      { schema_version: 1, ts: t1, event: "run_completed", tenant_id: tenantA.tenantId, agent_id: agentId, run_id: runId, actor: "alice", definition_slug: "support", status: "completed", model: "mock/default", cost_usd: 0.25 },
      { schema_version: 1, ts: t2, event: "run_completed", tenant_id: tenantA.tenantId, agent_id: agentId, run_id: "run_z2", status: "completed", model: "openrouter/test", cost_usd: 0.75 },
      { schema_version: 1, ts: t1, event: "run_completed", tenant_id: tenantB.tenantId, agent_id: "agt_b", run_id: "run_b1", status: "completed", model: "mock/default", cost_usd: 99.0 },
    ]);
    // The failed call must sort after both successful ones, regardless of the generated run's hex prefix.
    standin.ingestCalls([
      buildCallRecord({ tenant_id: tenantA.tenantId, agent_id: agentId, run_id: runId, call_id: `${runId}:m:1`, call_kind: "model", provider: "mock", model: "mock/default", ok: true, ts: t1, cost_usd: 0.25, cost_estimate_usd: 0.25, cost_status: "billed", actor: "alice", user_id: "usr_alice" }),
      buildCallRecord({ tenant_id: tenantA.tenantId, agent_id: agentId, run_id: runId, call_id: `${runId}:t:1`, call_kind: "tool", tool_name: "read", ok: true, ts: t1, actor: "alice", user_id: "usr_alice" }),
      buildCallRecord({ tenant_id: tenantA.tenantId, agent_id: agentId, run_id: "run_z2", call_id: "run_z2:m:1", call_kind: "model", provider: "openrouter", model: "openrouter/test", ok: false, error_layer: "model", error_category: "rate_limited", error_retryable: true, error_raw_code: "rate_limited", ts: t2, cost_usd: 0, cost_estimate_usd: 0.12, cost_status: "pending", actor: "bob", user_id: "usr_bob" }),
      buildCallRecord({ tenant_id: tenantB.tenantId, agent_id: "agt_b", run_id: "run_b1", call_id: "run_b1:m:1", call_kind: "model", provider: "mock", model: "mock/default", ok: true, ts: t1, cost_usd: 99.0, actor: "mallory", user_id: "usr_mallory" }),
    ]);
    standin.ingestErrors([
      buildErrorRecord({ tenant_id: tenantA.tenantId, agent_id: agentId, run_id: "run_z2", call_id: "run_z2:m:1", source: "call", source_id: "run_z2:m:1", layer: "model", category: "rate_limited", retryable: true, raw_code: "rate_limited", model: "openrouter/test", recovered: false, run_status: "failed", actor: "bob", user_id: "usr_bob", ts: t2 }),
      buildErrorRecord({ tenant_id: tenantB.tenantId, agent_id: "agt_b", run_id: "run_b1", call_id: "run_b1:m:1", source: "call", source_id: "run_b1:m:1", layer: "tool", category: "execution", retryable: false, raw_code: "tool_error", tool_name: "secret_b_tool", recovered: false, run_status: "failed", actor: "mallory", user_id: "usr_mallory", ts: t1 }),
    ]);

    // 1. Cross-tenant SQL query attempt returns ZERO rows even when tenantB rows exist!
    const crossTenant = await req("POST", "/v2/analytics/sql", {
      sql: `SELECT * FROM calls WHERE tenant_id = '${tenantB.tenantId}'`,
    });
    assert.equal(crossTenant.status, 200);
    assert.equal(crossTenant.json.count, 0);
    assert.equal(crossTenant.json.countName, "rows");
    assert.equal(crossTenant.json.coverage.sampled, false);
    assert.equal(crossTenant.json.coverage.costs.openrouterPricingUrl, OPENROUTER_PRICING_URL);

    // 2. Boolean restoration + consoleUrl + row truncation across tenantA calls!
    const callsRes = await req("POST", "/v2/analytics/sql", {
      sql: `SELECT call_id, agent_id, run_id, ok, error_retryable FROM calls ORDER BY call_id ASC`,
      limit: 2,
    });
    assert.equal(callsRes.status, 200);
    assert.equal(callsRes.json.count, 2);
    assert.equal(callsRes.json.truncated, true);
    assert.equal(callsRes.json.cut, true);
    assert.equal(callsRes.json.coverage.truncated, true);
    assert.equal(callsRes.json.coverage.dataStartAt, t1);
    assert.equal(callsRes.json.coverage.costs.pendingCount, 1);
    assert.equal(callsRes.json.coverage.costs.unpricedCount, 1);
    assert.equal(callsRes.json.coverage.costs.estimatedCount, 0);
    assert.equal(typeof callsRes.json.coverage.freshnessLagMs, "number");
    assert.equal(callsRes.json.rows[0].call_id, `${runId}:m:1`);
    assert.strictEqual(callsRes.json.rows[0].ok, true);
    const failedCall = await req("POST", "/v2/analytics/sql", { sql: "SELECT ok FROM calls ORDER BY call_id DESC LIMIT 1" });
    assert.strictEqual(failedCall.json.rows[0].ok, false);
    assert.match(callsRes.json.rows[0].consoleUrl, /\/console\/agents\/.+\/runs\?run=/);

    // 3. Adversarial SQL attacks via HTTP return 400 sql_query_rejected.
    for (const bad of [
      "SELECT * FROM calls; DROP TABLE calls",
      "SELECT * FROM runs WHERE 1=1 -- bypass",
      "SELECT sqlite_version() FROM calls",
      "SELECT run_id FROM runs UNION SELECT run_id FROM calls",
    ]) {
      const r = await req("POST", "/v2/analytics/sql", { sql: bad });
      assert.equal(r.status, 400, bad);
      assert.equal(r.json.error.code, "sql_query_rejected", bad);
    }

    // 4. All three logical tables now exist in the runs pipeline. An empty
    // family has no coverage bounds even when the tenant has terminal runs.
    const identity = { schema_version: 7, tenant_id: tenantA.tenantId, agent_id: agentId, run_id: runId,
      actor: "alice", user_id: "usr_alice", ts: t2 };
    const foreign = { ...identity, tenant_id: tenantB.tenantId, ts: t1, user_id: "zzz" };
    for (const [table, event, fields] of [
      ["admission_events", "admission_event", { status: "queued", model: "api", duration_ms: 23 }],
      ["outcomes", "goal_hit", { goal_slug: "paid", goal_source: "customer", event_id: "purchase" }],
      ["events", "customer_event", { event_name: "paid", event_id: "purchase", event_properties: "{}" }],
    ] as const) {
      const query = { sql: `SELECT * FROM ${table} LIMIT 5` };
      standin.ingestRuns([{ ...foreign, event, ...fields }]);
      const empty = await req("POST", "/v2/analytics/sql", query);
      assert.equal(empty.status, 200);
      assert.equal(empty.json.count, 0);
      assert.equal(empty.json.coverage.dataStartAt, null);
      assert.equal(empty.json.coverage.unavailableTables, undefined);
      const queryCountBefore = standin.recordedQueries.length;
      standin.ingestRuns([{ ...identity, event, ...fields }]);
      const page = await req("POST", "/v2/analytics/sql", query);
      assert.equal(page.status, 200);
      assert.equal(page.json.count, 1);
      assert.deepEqual(page.json.scope.tables, [table]);
      assert.equal(page.json.coverage.dataStartAt, t2);
      assert.match(page.json.coverage.note, /camelrun\.runs/);
      for (const [col, value] of Object.entries({ ...identity, event, ...fields })) assert.equal(page.json.rows[0][col], value, col);
      assert.equal(standin.recordedQueries.length, queryCountBefore + 2);
    }
    // Duplicate delivery and a second tenant with identical run and agent IDs
    // cannot inflate spend or change the resolved user. A legacy run survives.
    const snapshot = { ...identity, event: "run_indexed", event_name: "handoff", event_properties: "Alice's request", goal_hits: "[]", cost_usd: 0.25 };
    standin.ingestRuns([snapshot, snapshot, { ...snapshot, ...foreign, event_name: "standard", event_properties: "zzz private", goal_hits: '["paid"]' }]);
    const runs = await req("POST", "/v2/analytics/sql", {
      sql: "SELECT actor, user_id, goal_hits, cost_usd FROM runs ORDER BY ts",
    });
    assert.equal(runs.status, 200);
    assert.equal(runs.json.count, 2);
    assert.equal(runs.json.coverage.dataStartAt, t1);
    assert.equal(runs.json.rows[0].actor, "alice");
    assert.equal(runs.json.rows[0].user_id, "usr_alice");
    assert.equal(runs.json.rows[0].goal_hits, "[]");
    assert.equal(runs.json.rows[0].cost_usd, 0.25);
    assert.equal(runs.json.rows[1].user_id, null);

    // The operator route can see both tenants, but snapshots still belong to one tenant
    // even for identical agent/run IDs. Neither internal events nor retries add spend.
    standin.ingestRuns([
      { ...foreign, event: "run_failed", cost_usd: 7 },
      { ...foreign, event: "credential_injection", cost_usd: 100 },
    ]);
    const opsSql = async (sql: string, tenantId?: string) => {
      const response = await fetch(origin + "/v2/admin/ops/sql-query", {
        method: "POST",
        headers: { "X-Admin-Key": adminSecret, "X-Ops-Viewer": "analyst", "Content-Type": "application/json" },
        body: JSON.stringify({ reason: "Investigate spend", sql, tenantId }),
      });
      assert.equal(response.status, 200);
      assert.equal(response.headers.get("cache-control"), "no-store");
      return (await response.json() as { rows: Record<string, unknown>[] }).rows;
    };
    const byCost = "SELECT tenant_id, user_id, goal_hits, cost_usd FROM runs ORDER BY cost_usd";
    assert.equal((await req("POST", "/v2/admin/ops/sql-query", { reason: "Triage", sql: byCost })).status, 401);
    const all = await opsSql(byCost);
    assert.deepEqual(all, [
      { tenant_id: tenantA.tenantId, user_id: "usr_alice", goal_hits: "[]", cost_usd: 0.25 },
      { tenant_id: tenantA.tenantId, user_id: null, goal_hits: null, cost_usd: 0.75 },
      { tenant_id: tenantB.tenantId, user_id: "zzz", goal_hits: '["paid"]', cost_usd: 7 },
      { tenant_id: tenantB.tenantId, user_id: null, goal_hits: null, cost_usd: 99 },
    ]);
    assert.deepEqual(await opsSql(byCost, tenantB.tenantId), all.slice(2));
    for (const [table, event] of [["admission_events", "admission_event"], ["outcomes", "goal_hit"], ["events", "customer_event"]]) {
      assert.deepEqual(await opsSql(`SELECT event, COUNT(*) AS n FROM ${table} GROUP BY event`), [{ event, n: 2 }]);
    }
    assert.deepEqual(await opsSql("SELECT event FROM runs WHERE event = 'credential_injection'"), []);

    // 5. MCP client: verify query_sql works, byte cap (40 KB) sets cut=true, and all 4 tools carry Ask 7 coverage + scope.
    const { rpc, call } = createMcpClient({
      send: (init) => fetch(`${origin}/mcp`, { method: "POST", ...init }),
      defaultBearer: () => tenantA.apiKey,
    });
    const tenantTools = ((await rpc("tools/list", {})).result?.tools ?? []) as Array<{ name: string }>;
    assert.ok(tenantTools.some((t) => t.name === "query_sql"));
    assert.ok(tenantTools.some((t) => t.name === "get_billing"));

    const join = { sql: "SELECT * FROM runs JOIN calls ON runs.run_id = calls.run_id ORDER BY calls.call_id" };
    const http = await req("POST", "/v2/analytics/sql", join);
    const mcp = await call("query_sql", join);
    assert.equal(http.status, 200);
    assert.equal(mcp.isError, false);
    assert.deepEqual(mcp.json.columns, http.json.columns);
    assert.deepEqual(mcp.json.rows, http.json.rows);
    assert.equal(http.json.count, 3);
    assert.equal(http.json.rows[0]["runs.status"], "completed");
    assert.equal(http.json.rows[0]["runs.run_id"], runId);
    assert.equal(http.json.rows[0]["calls.run_id"], runId);
    assert.equal(http.json.rows[0]["calls.ok"], true);
    const v3 = {
      schemaVersion: "v3",
      sql: "SELECT r.session_id, r.run_id, r.agent, r.user_id, r.session_ms FROM runs r JOIN calls c ON r.session_id = c.session_id AND r.run_id = c.run_id WHERE r.agent = 'support'",
    };
    const sessions = await req("POST", "/v2/analytics/sql", v3);
    assert.equal(sessions.status, 200);
    assert.deepEqual(sessions.json.rows, Array(2).fill({
      session_id: agentId, run_id: runId, agent: "support", user_id: "usr_alice", session_ms: null,
      consoleUrl: `${origin}/console/agents/${agentId}/runs?run=${runId}`,
    }));
    assert.deepEqual((await call("query_sql", v3)).json.rows, sessions.json.rows);
    const native = createMcpClient({
      send: init => fetch(origin + "/v3/mcp", { method: "POST", ...init }),
      defaultBearer: tenantA.apiKey,
    });
    const sqlPath = "/v3/analytics/sql";
    const defaultQuery = { sql: v3.sql };
    const nativeHttp = await req("POST", sqlPath, defaultQuery);
    assert.equal(nativeHttp.status, 200);
    const nativeTool = await native.call("query_sql", defaultQuery);
    for (const result of [nativeHttp.json, nativeTool.json]) {
      assert.deepEqual(result.rows, sessions.json.rows);
      assert.equal(result.nextCursor, null);
      assert.equal(result.scope.tenantId, tenantA.tenantId);
      assert.equal(result.coverage.source, "iceberg");
    }
    const details = { sql: "SELECT title, handoff FROM runs ORDER BY ts" };
    const rows = (await req("POST", sqlPath, details)).json.rows;
    // SQLite represents computed booleans as integers in the Basin stand-in.
    assert.deepEqual(rows, [{ title: "Alice's request", handoff: 1 }, { title: null, handoff: null }]);
    assert.deepEqual((await native.call("query_sql", details)).json.rows, rows);

    const counts = [{ day: "2026-06-01T00:00:00.000Z", handoffs: 1 }];
    assert.deepEqual((await req("POST", sqlPath, dailyHandoffs)).json.rows, counts);
    assert.deepEqual((await native.call("query_sql", dailyHandoffs)).json.rows, counts);
    assert.deepEqual(await opsSql(details.sql, tenantB.tenantId).then(result => result.find(r => r.title)), {
      title: "zzz private", handoff: 0,
    });
    const oldQuery = { sql: "SELECT agent_id FROM runs" };
    assert.equal((await req("POST", sqlPath, oldQuery)).status, 400);
    assert.equal((await req("POST", sqlPath, { ...oldQuery, schemaVersion: "v2" })).status, 200);
    assert.equal((await req("POST", sqlPath, { ...oldQuery, schemaVersion: "other" })).status, 400);
    const ambiguous = { sql: join.sql.replace("*", "run_id") };
    const badHttp = await req("POST", "/v2/analytics/sql", ambiguous);
    const badMcp = await call("query_sql", ambiguous);
    assert.equal(badHttp.status, 400);
    assert.match(badHttp.json.error.message, /ambiguous.*runs\.run_id or calls\.run_id/);
    assert.ok(badMcp.isError && badMcp.text.includes(badHttp.json.error.message));

    // Seed many large rows in stand-in errors table to verify MCP 40 KB byte truncation.
    const bigSummary = "界".repeat(600);
    standin.ingestErrors(Array.from({ length: 120 }, (_, idx) =>
      buildErrorRecord({
        tenant_id: tenantA.tenantId, agent_id: agentId, run_id: `run_big_${idx}`, call_id: `c_${idx}`,
        source: "tool", source_id: `s_${idx}`, layer: "tool", category: "execution",
        raw_code: "tool_error", tool_name: "bulk_tool", error_summary: bigSummary,
        recovered: false, run_status: "failed", ts: t2,
      }),
    ));
    const explicit = await req("POST", "/v2/analytics/sql", { sql: "SELECT run_id FROM errors LIMIT 110" });
    assert.equal(explicit.json.count, 110);
    const capped = await req("POST", "/v2/analytics/sql", { sql: "SELECT run_id FROM errors LIMIT 110", limit: 5 });
    assert.equal(capped.json.count, 5);
    assert.equal(capped.json.scope.limit, 5);
    assert.equal(capped.json.coverage.truncated, true);
    const wide = await req("POST", "/v2/analytics/sql", {
      sql: "SELECT error_summary || error_summary || error_summary || error_summary AS message FROM errors LIMIT 120",
    });
    assert.ok(wide.rawBytes <= 256 * 1024 && wide.json.count > 0 && wide.json.coverage.truncated);
    const bigSql = await call("query_sql", { sql: "SELECT run_id, agent_id, error_summary FROM errors LIMIT 120", limit: 120 });
    assert.equal(bigSql.isError, false);
    assert.equal(bigSql.json.cut, true);
    assert.equal(bigSql.json.truncated, true);
    assert.ok(bigSql.json.count > 0 && bigSql.json.count < 120);
    assert.ok(Buffer.byteLength(JSON.stringify(bigSql.json)) <= 40_000);

    const nativeBig = await native.call("query_sql", { sql: "SELECT session_id, error_summary FROM errors LIMIT 120" });
    assert.ok(nativeBig.json.coverage.truncated && nativeBig.json.cut);
    assert.ok(Buffer.byteLength(nativeBig.text) <= 40_000);
    assert.equal(nativeBig.json.nextCursor, null);

    // Verify Ask 7 metadata on REST + MCP for query_runs, summarize_runs, query_issues!
    const runsRest = await req("GET", `/v2/runs?agent=${agentId}`);
    assert.equal(runsRest.status, 200);
    assert.equal(runsRest.json.countName, "runs");
    assert.equal(runsRest.json.scope.halfOpen, true);
    assert.match(runsRest.json.runs[0].consoleUrl, /\/console\/agents\/.+\/runs\?run=/);
    assert.equal(runsRest.json.coverage.sampled, false);
    assert.equal(runsRest.json.coverage.costs.openrouterPricingUrl, OPENROUTER_PRICING_URL);

    const sumRest = await req("GET", "/v2/runs/summary?groupBy=agent");
    assert.equal(sumRest.status, 200);
    assert.equal(sumRest.json.countName, "runs");
    assert.equal(sumRest.json.scope.halfOpen, true);
    assert.equal(sumRest.json.scope.groupBy, "agent");
    assert.match(sumRest.json.groups[0].consoleUrl, /\/console\/agents\/.+$/);
    assert.ok(typeof sumRest.json.totals.costUsd === "number");

    const issuesMcp = await call("query_issues", { since: "2026-01-01T00:00:00Z", until: "2027-01-01T00:00:00Z" });
    assert.equal(issuesMcp.isError, false);
    assert.equal(issuesMcp.json.coverage.costs.openrouterPricingUrl, OPENROUTER_PRICING_URL);
    assert.equal(issuesMcp.json.scope.halfOpen, true);
    assert.match(issuesMcp.json.issues[0].consoleUrl, /\/console\/agents\/.+\/runs\?run=/);
    const page = issuesMcp.json as Awaited<ReturnType<Tools["query_issues"]>>;
    const issues = Array.from({ length: 100 }, (_, i) => ({ ...page.issues[0]!, issueKey: String(i), count: 2 }));
    const clipped = boundIssuesReply({ ...page, issues, count: 100, totalErrors: 200 });
    assert.ok(clipped.cut && clipped.truncated && clipped.coverage.truncated);
    assert.ok(clipped.count > 0 && clipped.count < issues.length);
    assert.equal(clipped.count, clipped.issues.length);
    assert.equal(clipped.totalErrors, 2 * clipped.count);
    assert.ok(Buffer.byteLength(JSON.stringify(clipped)) <= 40_000);

    // 6. OAuth sees the same tenant spend as a member. Billing still requires a separate grant.
    const oauthToken = await mintOAuthToken(origin, adminSecret, tenantA.tenantId);
    let lastReply = "";
    const oauthMcp = createMcpClient({
      onRawText: raw => { lastReply = raw; },
      send: (init) => fetch(`${origin}/mcp`, { method: "POST", ...init }),
      defaultBearer: () => oauthToken,
    });
    const oauthTools = ((await oauthMcp.rpc("tools/list", {})).result?.tools ?? []) as Array<{ name: string }>;
    assert.equal(oauthTools.some((t) => t.name === "get_billing"), false, "OAuth MCP must hide get_billing");
    assert.ok(oauthTools.some((t) => t.name === "query_sql"));

    assert.equal((await req("GET", "/v2/usage", undefined, oauthToken)).status, 403);
    assert.equal((await req("GET", "/v2/billing?detail=true", undefined, oauthToken)).status, 403);
    const billing = await oauthMcp.rpc("tools/call", { name: "get_billing", arguments: { detail: true } });
    assert.ok(billing.error || billing.result?.isError);
    assert.doesNotMatch(JSON.stringify(billing), /"recent"|nextCursor/);

    const runArgs = { agent: "sql-agent", runId, include: "responses" };
    const ownerDetail = await call("get_run", runArgs);
    assert.equal(ownerDetail.json.totals.modelTokensCostUsd, 0.25);
    assert.equal(ownerDetail.json.usage.costUsd, runRes.json.usage.costUsd);
    assert.equal(ownerDetail.json.totals.reconciles, true);
    for (const detail of [
      await oauthMcp.call("get_run", runArgs),
      await oauthMcp.call("task_status", { taskId: `run:sql-agent:${runId}`, include: "responses" }),
    ]) {
      assert.equal(detail.isError, false);
      assert.deepEqual(detail.json.usage, ownerDetail.json.usage);
      assert.deepEqual(detail.json.responses, ownerDetail.json.responses);
      assert.deepEqual(detail.json.totals, ownerDetail.json.totals);
    }

    // Allowed OAuth account-wide SQL spend total (must NOT include tenantB's $99):
    const oauthSpendSql = await oauthMcp.call("query_sql", {
      sql: "SELECT SUM(cost_usd) AS total_spend FROM runs WHERE ts >= '2026-01-01T00:00:00Z' AND ts < '2027-01-01T00:00:00Z'",
    });
    assert.equal(oauthSpendSql.isError, false);
    assert.equal(oauthSpendSql.json.rows[0].total_spend, 1.0);
    assert.equal(oauthSpendSql.json.scope.oauthTotalsOnly, false);
    assert.ok(!("oauthSpendPolicy" in oauthSpendSql.json.coverage));

    const oauthJoin = await oauthMcp.call("query_sql", join);
    assert.equal(oauthJoin.isError, false);
    assert.equal(oauthJoin.json.rows[0]["runs.cost_usd"], 0.25);
    assert.equal(oauthJoin.json.rows[0]["calls.cost_usd"], 0.25);
    assert.equal(oauthJoin.json.rows[0]["calls.cost_status"], "billed");
    assert.doesNotMatch(oauthJoin.text, /error_summary|\.extra/);
    assert.deepEqual(oauthJoin.json.rows, (await req("POST", "/v2/analytics/sql", join, oauthToken)).json.rows);

    const star = await req("POST", "/v2/analytics/sql", { sql: "SELECT * FROM calls ORDER BY call_id LIMIT 5" }, oauthToken);
    assert.equal(star.status, 200);
    assert.equal(star.json.rows[0].cost_usd, 0.25);
    assert.equal(star.json.rows[0].cost_estimate_usd, 0.25);
    assert.equal(star.json.rows[0].cost_status, "billed");
    assert.ok(!("error_summary" in star.json.rows[0]));
    for (const sql of ["SELECT error_summary FROM calls", "SELECT extra FROM runs"]) {
      const denied = await req("POST", "/v2/analytics/sql", { sql }, oauthToken);
      assert.equal(denied.status, 403, sql);
      assert.equal(denied.json.error.code, "forbidden", sql);
    }

    // Identical run, user and tool names in a second tenant must never contribute.
    for (const [tenant_id, cost_usd] of [[tenantA.tenantId, 0.125], [tenantB.tenantId, 99]] as const) {
      standin.ingestCalls([buildCallRecord({
        tenant_id, agent_id: agentId, run_id: runId, call_id: "search", call_kind: "tool", tool_name: "search",
        user_id: "usr_alice", cost_usd, cost_status: "billed", ok: true, ts: t1,
      })]);
    }
    for (const [sql, rows] of [
      ["SELECT model, SUM(cost_usd) AS spend FROM runs GROUP BY model ORDER BY model",
        [{ model: "mock/default", spend: 0.25 }, { model: "openrouter/test", spend: 0.75 }]],
      ["SELECT cost_usd FROM runs ORDER BY cost_usd", [{ cost_usd: 0.25 }, { cost_usd: 0.75 }]],
      [`SELECT SUM(cost_usd) AS spend FROM calls WHERE run_id = '${runId}'`, [{ spend: 0.375 }]],
      ["SELECT run_id FROM calls WHERE cost_usd > 0", Array(2).fill({ run_id: runId, consoleUrl: `${origin}/console/agents` })],
      ["SELECT definition_slug, SUM(cost_usd) AS spend FROM runs WHERE definition_slug = 'support' GROUP BY 1",
        [{ definition_slug: "support", spend: 0.25 }]],
      [`SELECT NULLIF(tool_name, '') AS label, SUM(cost_usd) AS spend FROM calls WHERE call_kind = 'tool'
        AND ts >= '2026-06-01T00:00:00.000Z' AND ts < '2026-06-02T00:00:00.000Z'
        GROUP BY 1 ORDER BY spend DESC NULLS LAST, label`,
        [{ label: "search", spend: 0.125 }, { label: "read", spend: 0 }]],
      ["SELECT user_id AS customer, SUM(cost_usd) AS spend FROM runs WHERE user_id IS NOT NULL GROUP BY 1",
        [{ customer: "usr_alice", spend: 0.25 }]],
    ] as const) {
      const viaMcp = await oauthMcp.call("query_sql", { sql });
      assert.equal(viaMcp.isError, false, sql);
      assert.deepEqual(viaMcp.json.rows, rows, sql);
      const viaRest = await req("POST", "/v2/analytics/sql", { sql }, oauthToken);
      assert.equal(viaRest.status, 200, sql);
      assert.deepEqual(viaRest.json.rows, rows, sql);
    }

    const oauthRuns = await oauthMcp.call("query_runs", {});
    assert.equal(oauthRuns.isError, false);
    const cost = runRes.json.usage.costUsd;
    assert.ok(cost >= 0.25);
    assert.equal(oauthRuns.json.runs[0].costUsd, cost);
    assert.ok(!("oauthSpendPolicy" in oauthRuns.json.coverage));
    assert.equal((await req("GET", "/v2/runs", undefined, oauthToken)).json.runs[0].costUsd, cost);

    const oauthSumUnnarrowed = await oauthMcp.call("summarize_runs", { groupBy: "model" });
    assert.equal(oauthSumUnnarrowed.isError, false);
    assert.equal(oauthSumUnnarrowed.json.totals.costUsd, cost);
    assert.equal(oauthSumUnnarrowed.json.groups[0].costUsd, cost);
    assert.ok(!("oauthSpendPolicy" in oauthSumUnnarrowed.json.coverage));

    const oauthSumFiltered = await oauthMcp.call("summarize_runs", { groupBy: "model", model: "mock/default" });
    assert.equal(oauthSumFiltered.isError, false);
    assert.equal(oauthSumFiltered.json.totals.costUsd, cost);
    assert.equal(oauthSumFiltered.json.groups[0].costUsd, cost);
    const summary = await req("GET", "/v2/runs/summary?groupBy=model&model=mock%2Fdefault", undefined, oauthToken);
    assert.deepEqual(summary.json.groups, oauthSumFiltered.json.groups);

    for (const filter of [{ actor: "alice" }, { userId: "alice" }, { userId: "usr_alice" }, { goalHit: false }, { userFirstSeenSince: 0 }]) {
      const narrowed = await oauthMcp.call("summarize_runs", { groupBy: "userId", ...filter });
      assert.equal(narrowed.isError, false);
      assert.equal(narrowed.json.totals.costUsd, filter.userId === "usr_alice" ? 0 : cost);
      if (filter.userId === "alice") assert.equal(narrowed.json.groups[0].costUsd, cost);
      assert.deepEqual(narrowed.json.scope.filters, filter);
    }

    const day = 86_400_000;
    const midnight = Math.floor(oauthRuns.json.runs[0].startedAt / day) * day;
    const lastMs = midnight + day - 1;
    const daily = await oauthMcp.call("summarize_runs", { since: midnight, until: lastMs });
    assert.equal(daily.isError, false);
    assert.equal(daily.json.totals.costUsd, oauthSumUnnarrowed.json.totals.costUsd);
    for (const bounds of [{ since: midnight + 1, until: lastMs }, { since: midnight, until: lastMs - 1 }]) {
      const partial = await oauthMcp.call("summarize_runs", bounds);
      assert.equal(partial.isError, false);
      assert.equal(partial.json.totals.costUsd, partial.json.totals.runs ? cost : 0);
    }

    await req("PUT", "/v2/agents/parent", { model: "mock/default", builtins: ["delegate"] });
    const parent = await req("POST", "/v2/agents/parent/runs", { prompt: '[CALL:delegate {"prompt":"hello"}]', wait: true });
    const tree = await oauthMcp.call("get_run", { agent: "parent", runId: parent.json.id, include: "children" });
    assert.equal(tree.isError, false, tree.text);
    assert.equal(tree.json.children.length, 1);
    assert.equal(tree.json.costUsd, parent.json.usage.costUsd);
    assert.equal(typeof tree.json.children[0].costUsd, "number");
    assert.equal(tree.json.treeCostUsd, Number((tree.json.costUsd + tree.json.children[0].costUsd).toFixed(8)));

    const perAgent = createMcpClient({
      send: init => fetch(`${origin}/v2/agents/sql-agent/mcp`, { method: "POST", ...init }),
      defaultBearer: oauthToken,
    });
    const message = await perAgent.rpc("tools/call", { name: "message", arguments: { text: "[COST:0.25] hello" } });
    assert.ok(message.result.structuredContent.usage.costUsd >= 0.25);

    const limited = await req("POST", "/v2/agents/sql-agent/runs", {
      prompt: "[COST:0.25] [CALL:noop_a] keep going", spendLimitUsd: 0.1, wait: true,
    });
    assert.equal(limited.json.error.code, "spend_limit_exceeded");
    const failed = await oauthMcp.call("get_run", { agent: "sql-agent", runId: limited.json.id });
    assert.match(failed.json.error.message, /spend limit exceeded \(\$/i);
    assert.equal(failed.json.error.message, limited.json.error.message);

    const swarm = parseMcpToolResult(await oauthMcp.rpc("tools/call", {
      name: "fan_out", _meta: { progressToken: "watch" },
      arguments: { preset: "plain", model: "mock/default", prompt: "[DELAY:1000] [COST:0.25] {{item}}", items: ["hello"], waitSeconds: 15 },
    }));
    const progress = parseSseJsonMessages(lastReply).find(m => m.method === "notifications/progress");
    assert.match(progress?.params.message, /items done, \$\d+\.\d{4}/);
    assert.equal(swarm.isError, false, swarm.text);
    const { taskId } = swarm.json;
    const status = await oauthMcp.call("task_status", { taskId, cursor: 0, waitSeconds: 15 });
    assert.equal(status.json.status, "completed", status.text);
    assert.ok(status.json.progress.costUsd >= 0.25);
    assert.equal(status.json.newItems[0].costUsd, status.json.progress.costUsd);
    const swarmPage = await oauthMcp.call("task_result", { taskId });
    assert.equal(swarmPage.json.items[0].costUsd, status.json.progress.costUsd);

    // 7. Basin SQL 80013 unauthorized and 503 unavailable return strict 503 analytics_backend_unavailable.
    standin.setFailMode("unauthorized");
    const err80013 = await req("POST", "/v2/analytics/sql", { sql: "SELECT COUNT(*) FROM runs" });
    assert.equal(err80013.status, 503);
    assert.equal(err80013.json.error.code, "analytics_backend_unavailable");
    standin.setFailMode("unavailable");
    const mcpErr503 = await call("query_sql", { sql: "SELECT COUNT(*) FROM runs" });
    assert.equal(mcpErr503.isError, true);
    assert.match(mcpErr503.text, /Analytics query backend unavailable/i);
  } finally {
    await worker.dispose();
    await standin.close();
    rmSync(tempDir, { recursive: true, force: true });
  }
});
