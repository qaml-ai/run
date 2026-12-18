import { createRequire } from "node:module";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { selectApi } from "@/lib/client/api";
import type { IssueRef } from "@/lib/client/types";

const { api } = selectApi(true);
const guardPath = "../../v2/worker/src/observability/sql-guard.ts";
const { guardAndRewriteSql } = await import(guardPath);

const fetcher = vi.fn<(path: string, init: RequestInit) => Promise<Response>>();
beforeEach(() => { vi.stubGlobal("fetch", fetcher); });
afterEach(() => {
  vi.unstubAllGlobals();
  fetcher.mockReset();
});

function reply(rows: unknown[], extra = {}) {
  fetcher.mockResolvedValueOnce(Response.json({
    rows, cut: false, truncated: false, scope: { tables: ["errors"] },
    coverage: { pipelineConfigured: null, freshnessLagMs: 320 }, ...extra,
  }));
}
function fail(status = 503, code = "analytics_backend_unavailable") {
  fetcher.mockResolvedValueOnce(Response.json({ error: { code, message: code } }, { status }));
}
function statements(calls = fetcher.mock.calls) {
  return calls.map(([url, init]) => {
    expect(url).toBe("/console/v3/analytics/sql");
    expect(init.method).toBe("POST");
    const { sql, limit, schemaVersion } = JSON.parse(String(init.body));
    expect(schemaVersion).toBe("v3");
    expect(sql.length).toBeLessThanOrEqual(8192);
    guardAndRewriteSql(sql, { tenantId: "tenant", schemaVersion, defaultLimit: limit });
    if (sql.includes("admission_events")) expect(sql).not.toMatch(/\bJOIN\b/i);
    return { sql: String(sql).replace(/\s+/g, " "), limit, signal: init.signal };
  });
}

const since = Date.UTC(2026, 11, 8), until = Date.UTC(2026, 11, 15);
const window = { since, until };
const buckets = Array.from({ length: 7 }, (_, i) => Date.UTC(2026, 11, 8 + i));
const tool: IssueRef = { key: "tool:timeout:it's", source: "errors", layer: "tool", category: "timeout", toolName: "it's" };
const queue: IssueRef = { key: "admission:queued", source: "queue", layer: "admission", category: "queued", toolName: "" };
const impact = {
  first_ts: "2026-11-30T01:00:00Z", last_ts: "2026-12-14T19:35:00Z", runs: "3", people: 2,
  d0: 1, d1: 0, d2: 0, d3: 0, d4: 1, d5: 0, d6: "1",
};
const group = {
  ...impact, issue_key: tool.key, layer: tool.layer, category: tool.category, tool_name: tool.toolName,
  summary: null, errors: "9", failed_runs: 1, finished_runs: 2,
};
const row = {
  session_id: "session", run_id: "run", ts: impact.last_ts, agent: "support",
  actor: "actor", user_id: "person", run_status: "failed", error_summary: "timeout", issue_key: tool.key,
};
const admission = { run_id: row.run_id, session_id: row.session_id, ts: row.ts, actor: row.actor, user_id: row.user_id };
const example = {
  sessionId: "session", runId: "run", at: Date.parse(row.ts), agent: "support",
  person: "actor", status: "failed", summary: "timeout",
};

it("keeps unzoned issue dates and examples on the same UTC clock", async () => {
  const ts = "2026-12-14 02:00:00";
  const at = Date.UTC(2026, 11, 14, 2);
  reply([{ ...group, first_ts: ts, last_ts: ts }]);
  reply([]);
  expect((await api.listIssueGroups({ ...window, buckets })).groups[0]).toMatchObject({ firstSeen: at, lastSeen: at });
  reply([{ ...row, ts }]);
  expect((await api.listIssueRuns({ ...window, issues: [tool] })).runs[0].at).toBe(at);
});

it("reads both sources in parallel, keeps first seen outside the range and maps daily counts", async () => {
  reply([group], { cut: true });
  reply([impact], { coverage: { pipelineConfigured: null, freshnessLagMs: 999 } });
  const { signal } = new AbortController();
  const result = api.listIssueGroups({ ...window, buckets, agent: "Bob's agent" }, signal);
  expect(fetcher).toHaveBeenCalledTimes(2);
  const [errors, waits] = statements();
  expect(errors).toMatchObject({ limit: 500, signal });
  expect(errors.sql).toContain("FROM errors WHERE ts < '2026-12-15T00:00:00.000Z' AND agent = 'Bob''s agent'");
  expect(errors.sql).toContain("GROUP BY 1, 2, 3, 4 HAVING MAX(ts) >= '2026-12-08T00:00:00.000Z' ORDER BY runs DESC, last_ts DESC LIMIT 500");
  expect(errors.sql).toContain("COUNT(DISTINCT CASE WHEN ts >= '2026-12-08T00:00:00.000Z' THEN NULLIF(user_id, '') END) AS people");
  expect(errors.sql).toContain("run_status = 'completed' THEN NULLIF(run_id, '') END) AS finished_runs");
  expect(errors.sql).toContain("run_status = 'failed' THEN NULLIF(run_id, '') END) AS failed_runs");
  expect(waits).toMatchObject({ limit: 1, signal });
  expect(waits.sql).toContain("FROM admission_events AS a WHERE a.status = 'queued' AND a.ts < '2026-12-15T00:00:00.000Z'");
  expect(waits.sql).toContain("AND a.run_id IN (SELECT DISTINCT run_id FROM runs WHERE agent = 'Bob''s agent')");
  expect(waits.sql).toContain("COUNT(CASE WHEN a.ts >= '2026-12-08T00:00:00.000Z' THEN 1 END) AS runs");
  const counts = {
    firstSeen: Date.parse(impact.first_ts), lastSeen: Date.parse(impact.last_ts),
    runs: 3, people: 2, daily: [1, 0, 0, 0, 1, 0, 1], summary: "",
  };
  expect(await result).toEqual({
    groups: [
      { ...tool, ...counts, errors: 9, failedRuns: 1, finishedRuns: 2 },
      { ...queue, ...counts, errors: 3, failedRuns: 0, finishedRuns: 0 },
    ],
    truncated: true, freshnessLagMs: 320,
  });
});

it("names a model issue's model only when every error in the range came from one", async () => {
  const modelGroup = { ...group, layer: "model", category: "provider_error", tool_name: "" };
  reply([
    { ...modelGroup, issue_key: "one", models: "1", model: "anthropic/claude-sonnet-4-5" },
    { ...modelGroup, issue_key: "several", models: 2, model: "openai/gpt-5-mini" },
    { ...modelGroup, issue_key: "unknown", models: 0, model: null },
    { ...group, models: 1, model: "ignored/for-tools" },
  ]);
  reply([{ runs: "0" }]);
  const { groups } = await api.listIssueGroups({ ...window, buckets });
  expect(statements()[0].sql).toContain("COUNT(DISTINCT CASE WHEN ts >= '2026-12-08T00:00:00.000Z' THEN NULLIF(model, '') END) AS models");
  expect(groups.map(g => g.model)).toEqual(["anthropic/claude-sonnet-4-5", undefined, undefined, undefined]);
});

it("uses half-open buckets before Today, preserves the partial last day and skips an empty queue", async () => {
  reply([group]);
  reply([{ runs: "0" }]);
  const today = { since: buckets[6], until: Date.UTC(2026, 11, 14, 15, 5), buckets };
  const page = await api.listIssueGroups(today);
  expect(page.groups).toHaveLength(1);
  expect(page.truncated).toBe(false);
  const [errors, waits] = statements();
  expect(errors.sql).toContain("ts >= '2026-12-14T00:00:00.000Z' THEN 1 END) AS errors");
  expect(errors.sql).toContain("ts >= '2026-12-08T00:00:00.000Z' AND ts < '2026-12-09T00:00:00.000Z' THEN NULLIF(run_id, '') END) AS d0");
  expect(waits.sql).toContain("a.ts >= '2026-12-14T00:00:00.000Z' AND a.ts < '2026-12-14T15:05:00.000Z' THEN 1 END) AS d6");
  expect(waits.sql).not.toMatch(/JOIN|agent/);
});

it("stays within the SQL guard for 30 days and marks a full page incomplete", async () => {
  const starts = Array.from({ length: 30 }, (_, i) => Date.UTC(2026, 11, i - 15));
  const days = Object.fromEntries(starts.map((_, i) => ["d" + i, 1]));
  reply(Array(500).fill({ ...group, ...days }));
  reply([]);
  const page = await api.listIssueGroups({ since: starts[0], until, buckets: starts, agent: "a".repeat(512) });
  expect(page.truncated).toBe(true);
  for (const { sql } of statements()) {
    expect(sql.match(/ AS d\d+\b/g)).toHaveLength(30);
  }
});

it.each([2, 10])("counts 90 local days across month %i, including both sides of midnight", async month => {
  const { DatabaseSync } = createRequire(import.meta.url)("node:sqlite");
  const db = new DatabaseSync(":memory:");
  const starts = Array.from({ length: 90 }, (_, i) => +new Date(2026, month, i - 40));
  const end = +new Date(2026, month, 49, 12);
  const agent = "a".repeat(512);
  try {
    db.exec(`CREATE TABLE errors (ts, issue_key, layer, category, tool_name, run_id, run_status, user_id, error_summary, model, agent);
      CREATE TABLE admission_events (ts, status, run_id, user_id);
      CREATE TABLE runs (run_id, agent);`);
    const add = (time: number, id: number) => {
      const ts = new Date(time).toISOString();
      db.prepare("INSERT INTO errors VALUES (?, 'k', 'tool', 'error', 't', ?, 'failed', 'u', '', '', ?)").run(ts, id, agent);
      db.prepare("INSERT INTO admission_events VALUES (?, 'queued', ?, 'u')").run(ts, id);
      db.prepare("INSERT INTO runs VALUES (?, ?)").run(id, agent);
    };
    for (const [i, start] of starts.entries()) {
      add(start - 1, i);
      add(start, i);
      if (i % 3 === 0) add(start, i); // Repeated errors count once per run per day.
    }
    add(end, 100);
    fetcher.mockImplementation(async (_, init) => {
      const { sql } = JSON.parse(String(init.body));
      return Response.json({ rows: db.prepare(sql).all(), scope: { tables: [] }, coverage: {} });
    });
    const { groups } = await api.listIssueGroups({ since: starts[0], until: end, buckets: starts, agent });
    expect(statements()).toHaveLength(2);
    expect(groups[0].firstSeen).toBe(starts[0] - 1);
    expect(groups[0].runs).toBe(90);
    expect(groups[0].daily).toEqual(starts.map((_, i) => i === 89 ? 1 : 2));
    expect(groups[1].daily).toEqual(starts.map((_, i) => i === 89 ? 1 : i % 3 === 0 ? 3 : 2));
  } finally {
    db.close();
  }
});

it.each(["queue", "errors"])("rejects the range if %s is unavailable", async source => {
  if (source === "errors") fail(); else reply([]);
  if (source === "queue") fail(); else reply([]);
  const error = await api.listIssueGroups({ ...window, buckets }).catch(e => e);
  expect(api.isAnalyticsUnavailable(error)).toBe(true);
});

it("scopes every detail query and uses nearest ranks for successful and category-matched failed calls", async () => {
  reply([{ agent: "support", runs: "4" }]);
  reply([{ ...row, actor: "" }]);
  reply([row]);
  reply([{ spend: "0.35" }]);
  reply([{ ok_calls: 11, failed_calls: 4, failed_min: 0, failed_max: 400 }]);
  reply([{ duration_ms: "12" }]);
  reply([{ duration_ms: 42 }]);
  reply([{ duration_ms: 200 }]);
  const result = await api.getIssueDetail({ ...window, issue: tool, agent: "Bob's" });
  expect(result).toEqual({
    agents: [{ agent: "support", runs: 4 }], models: [], failedRunSpend: 0.35, waits: null,
    first: { ...example, person: "person" }, latest: example,
    calls: { okCalls: 11, failedCalls: 4, typicalMs: 12, slowMs: 42, failedTypicalMs: 200, failedMinMs: 0, failedMaxMs: 400 },
  });
  const sql = statements().map(s => s.sql);
  for (const text of sql) {
    expect(text).toContain("agent = 'Bob''s'");
    expect(text).toContain("ts >= '2026-12-08T00:00:00.000Z' AND ts < '2026-12-15T00:00:00.000Z'");
    if (text.includes("FROM calls")) expect(text).toContain("call_kind = 'tool' AND tool_name = 'it''s'");
    else expect(text).toContain("issue_key = 'tool:timeout:it''s' AND layer = 'tool' AND category = 'timeout' AND tool_name = 'it''s'");
  }
  expect(sql[1]).toContain("run_id <> '' ORDER BY ts ASC LIMIT 1");
  expect(sql[2]).toContain("run_id <> '' ORDER BY ts DESC LIMIT 1");
  expect(sql[3]).toContain("SUM(cost_usd) AS spend FROM runs WHERE status = 'failed' AND run_id IN (SELECT run_id FROM errors");
  expect(sql[4]).toContain("MIN(CASE WHEN ok = FALSE AND error_category = 'timeout' THEN duration_ms END)");
  expect(sql[5]).toContain("ok = TRUE ORDER BY duration_ms LIMIT 1 OFFSET 5");
  expect(sql[6]).toContain("ok = TRUE ORDER BY duration_ms LIMIT 1 OFFSET 9");
  expect(sql[7]).toContain("ok = FALSE AND error_category = 'timeout' ORDER BY duration_ms LIMIT 1 OFFSET 1");
});

it("omits unavailable ranks and permits offset 10000 inclusive", async () => {
  for (let i = 0; i < 4; i++) fail();
  reply([{ ok_calls: 20002, failed_calls: 0, failed_min: null, failed_max: null }]);
  reply([{ duration_ms: 0 }]);
  const detail = await api.getIssueDetail({ ...window, issue: tool });
  expect(detail.calls).toEqual({
    okCalls: 20002, failedCalls: 0, typicalMs: 0, slowMs: null, failedTypicalMs: null, failedMinMs: null, failedMaxMs: null,
  });
  expect(statements()).toHaveLength(6);
  expect(statements()[5].sql).toContain("OFFSET 10000");
});

it("keeps independent model results, including zero spend, when samples fail", async () => {
  fail();
  fail();
  reply([]);
  reply([{ spend: 0 }]);
  reply([{ model: "example", runs: 7 }]);
  const issue = { ...tool, layer: "model", toolName: "", category: "timeout" };
  expect(await api.getIssueDetail({ ...window, issue })).toEqual({
    agents: [], models: [{ model: "example", runs: 7 }], first: null, latest: null, failedRunSpend: 0, calls: null, waits: null,
  });
  expect(statements()[4].sql).toContain("SELECT model, COUNT(DISTINCT run_id)");
});

it("reads the queue's examples and agents from arrivals and its waits from departures", async () => {
  reply([{ agent: "support", runs: 1 }]);
  reply([admission]);
  reply([]);
  reply([{ average_ms: "22.5", longest_ms: 42 }]);
  reply([{ run_id: "run", agent: "support" }]);
  const { signal } = new AbortController();
  expect(await api.getIssueDetail({ ...window, issue: queue, agent: "support" }, signal)).toEqual({
    agents: [{ agent: "support", runs: 1 }], models: [], calls: null, failedRunSpend: null,
    first: { ...example, status: "queued", summary: "" }, latest: null, waits: { averageMs: 22.5, longestMs: 42 },
  });
  const queries = statements();
  expect(queries).toHaveLength(5);
  const [agents, first, latest, waits, lookup] = queries;
  expect(agents.sql).toContain("SELECT agent, COUNT(DISTINCT run_id) AS runs FROM runs WHERE run_id IN (SELECT a.run_id FROM admission_events AS a");
  expect(agents.sql).toContain("a.run_id <> '') AND agent = 'support' GROUP BY 1 ORDER BY runs DESC");
  const range = "a.ts >= '2026-12-08T00:00:00.000Z' AND a.ts < '2026-12-15T00:00:00.000Z'";
  for (const { sql } of [agents, first, latest]) expect(sql).toContain("a.status = 'queued' AND " + range);
  expect(waits.sql).toContain("a.status = 'dequeued' AND " + range);
  for (const { sql } of [first, latest, waits]) {
    expect(sql).toContain("AND a.run_id IN (SELECT DISTINCT run_id FROM runs WHERE agent = 'support')");
  }
  expect(first.sql).toContain("ORDER BY a.ts ASC LIMIT 1");
  expect(latest.sql).toContain("ORDER BY a.ts DESC LIMIT 1");
  expect(lookup).toMatchObject({ sql: "SELECT run_id, agent FROM runs WHERE run_id IN ('run')", signal });
});

it("counts distinct unfinished runs in the breakdown and looks up both examples together", async () => {
  reply([{ agent: "support", runs: "2" }]);
  reply([admission]);
  reply([{ ...admission, run_id: "pending's" }]);
  reply([]);
  reply([{ runs: "3" }]);
  reply([{ run_id: "run", agent: "support" }]);
  const detail = await api.getIssueDetail({ ...window, issue: queue });
  expect(detail.agents).toEqual([{ agent: "", runs: 3 }, { agent: "support", runs: 2 }]);
  expect(detail.first).toMatchObject({ runId: "run", agent: "support" });
  expect(detail.latest).toMatchObject({ runId: "pending's", agent: "" });
  const [agents, first, latest, waits, missing, ...lookups] = statements();
  expect(agents.sql).toContain("a.run_id <> '') GROUP BY 1");
  for (const { sql } of [first, latest, waits]) expect(sql).not.toMatch(/FROM runs|agent/);
  expect(missing.sql).toContain("COUNT(DISTINCT a.run_id) AS runs FROM admission_events AS a WHERE a.status = 'queued'");
  expect(missing.sql).toContain("a.run_id <> '' AND a.run_id NOT IN (SELECT run_id FROM runs WHERE run_id IS NOT NULL)");
  expect(lookups.map(q => q.sql)).toEqual(["SELECT run_id, agent FROM runs WHERE run_id IN ('run', 'pending''s')"]);
});

it("rejects with the first error when every detail read fails", async () => {
  fail();
  for (let i = 0; i < 3; i++) fail(400, "sql_query_rejected");
  await expect(api.getIssueDetail({ ...window, issue: queue })).rejects.toMatchObject({ status: 503 });
});

it("keeps queue samples and waits if the agent lookup is unavailable", async () => {
  reply([{ agent: null, runs: 1 }]);
  reply([admission]);
  reply([admission]);
  reply([{ average_ms: 5, longest_ms: 9 }]);
  reply([{ runs: 1 }]);
  fail();
  const detail = await api.getIssueDetail({ ...window, issue: queue });
  expect(detail.agents).toEqual([{ agent: "", runs: 2 }]);
  expect(detail.first).toMatchObject({ runId: "run", agent: "" });
  expect(detail.latest).toEqual(detail.first);
  expect(detail.waits).toEqual({ averageMs: 5, longestMs: 9 });
  expect(statements().at(-1)?.sql).toBe("SELECT run_id, agent FROM runs WHERE run_id IN ('run')");
});

it("filters both the runs drawer and its counts by queued admissions in the window", async () => {
  reply([]);
  reply([]);
  fetcher.mockResolvedValueOnce(Response.json({ runs: [], nextCursor: null, scope: { filters: {} } }));
  await api.findRuns({ ...window, issue: queue.key, session: "s", limit: 20 });
  expect(fetcher.mock.calls).toHaveLength(3);
  expect(fetcher.mock.calls[2][0]).toContain("handedOff=true");
  const queries = statements(fetcher.mock.calls.slice(0, 2));
  expect(queries).toHaveLength(2);
  const time = "ts >= '2026-12-08T00:00:00.000Z' AND ts < '2026-12-15T00:00:00.000Z'";
  for (const { sql } of queries) {
    expect(sql).toContain(`FROM runs WHERE run_id IN (SELECT run_id FROM admission_events WHERE status = 'queued' AND ${time}) AND session_id = 's'`);
    expect(sql).not.toContain("FROM errors");
  }
});

it("groups repeated errors per run, quotes keys, maps the page and short-circuits an empty list", async () => {
  expect(await api.listIssueRuns({ ...window, issues: [] })).toEqual({ runs: [], truncated: false });
  reply([row], { truncated: true });
  const result = await api.listIssueRuns({ ...window, issues: [tool], agent: "support", offset: 2 });
  expect(result).toEqual({ runs: [{ ...example, issueKey: tool.key }], truncated: true });
  const [{ sql }] = statements();
  expect(sql).toContain("issue_key IN ('tool:timeout:it''s')");
  expect(sql).toContain("run_id <> '' AND agent = 'support' GROUP BY run_id, session_id, issue_key");
  expect(sql).toMatch(/ORDER BY ts DESC.*LIMIT 100 OFFSET 2/);
});

it("applies one offset and limit after merging newest first, retaining queued runs without a terminal row", async () => {
  reply([row, { ...row, ts: "2026-12-09T00:00:00Z" }]);
  reply([{ ...admission, ts: "2026-12-11T00:00:00Z", actor: "", user_id: "" },
    { ...admission, run_id: "off-page", ts: "2026-12-10T00:00:00Z" }]);
  reply([]);
  const page = await api.listIssueRuns({ ...window, issues: [tool, queue], offset: 1, limit: 1 });
  expect(page).toEqual({
    runs: [{ ...example, issueKey: queue.key, at: Date.UTC(2026, 11, 11), agent: "", status: "queued", person: "", summary: "" }],
    truncated: true,
  });
  const [errors, queued, lookup] = statements();
  for (const { sql } of [errors, queued]) expect(sql).toContain("LIMIT 2 OFFSET 0");
  expect(queued.sql).not.toMatch(/FROM runs|agent/);
  expect(lookup.sql).toBe("SELECT run_id, agent FROM runs WHERE run_id IN ('run')");
});

it("filters queue pages by agent and resolves each distinct run once without collapsing admissions", async () => {
  reply([admission, admission], { cut: true });
  reply([{ run_id: "run", agent: "Bob's" }]);
  const { signal } = new AbortController();
  const page = await api.listIssueRuns({ ...window, issues: [queue], agent: "Bob's", limit: 2, offset: 4 }, signal);
  expect(page.runs.map(r => r.agent)).toEqual(["Bob's", "Bob's"]);
  expect(page.truncated).toBe(true);
  const [queued, lookup] = statements();
  expect(queued.sql).toContain("a.run_id IN (SELECT DISTINCT run_id FROM runs WHERE agent = 'Bob''s')");
  expect(queued.sql).toContain("ORDER BY a.ts DESC, a.run_id, a.session_id LIMIT 2 OFFSET 4");
  expect(lookup).toMatchObject({ sql: "SELECT run_id, agent FROM runs WHERE run_id IN ('run')", signal });
});

it("chunks quoted run ids within the SQL limit and merges agents by id across batches", async () => {
  const ids = Array.from({ length: 500 }, (_, i) => "queued-run-id-'number-" + i);
  reply(ids.map(run_id => ({ ...admission, run_id })));
  fetcher.mockImplementation(async (_, init) => {
    const { sql } = JSON.parse(String(init.body));
    const rows = ids.filter(id => sql.includes("'" + id.replaceAll("'", "''") + "'"))
      .reverse().map(run_id => ({ run_id, agent: "agent-" + run_id }));
    return Response.json({ rows, scope: { tables: ["runs"] }, coverage: {}, cut: false, truncated: false });
  });
  const page = await api.listIssueRuns({ ...window, issues: [queue], limit: ids.length });
  expect(page.runs.map(r => r.agent)).toEqual(ids.map(id => "agent-" + id));
  const lookups = statements().slice(1);
  expect(lookups.length).toBeGreaterThan(1);
  expect(lookups.flatMap(q => q.sql.match(/number-\d+/g))).toEqual(ids.map((_, i) => "number-" + i));
});

it("splits long lists of one-offs into legal statements without dropping or repeating keys", async () => {
  const issues = Array.from({ length: 500 }, (_, i) => ({ ...tool, key: "tool:timeout:lookup_" + i }));
  fetcher.mockImplementation(async () => Response.json({
    rows: [], scope: { tables: ["errors"] }, coverage: {}, cut: false, truncated: false,
  }));
  await api.listIssueRuns({ ...window, issues: [...issues, issues[0]] });
  const queries = statements();
  expect(queries.length).toBeGreaterThan(1);
  expect(queries.flatMap(({ sql }) => sql.match(/tool:timeout:lookup_\d+/g))).toEqual(issues.map(i => i.key));
});
