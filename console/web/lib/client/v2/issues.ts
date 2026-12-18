import { requireWarehouseTime } from "../warehouse-time";
import { SQL_MAX_LIMIT, SQL_MAX_QUERY_CHARS } from "../../../../../v2/shared/observability";
import type { ConsoleApi } from "../adapter";
import type {
  Bounds, IssueDetail, IssueDetailQuery, IssueExample, IssueGroup, IssueGroups, IssueGroupsQuery, IssueRun, IssueRuns, IssueRunsQuery,
} from "../types";

/** The queue issue: runs that waited for a free slot, from admission events rather than errors. */
export const queueIssueKey = "admission:queued";
const queueKey = queueIssueKey;
const groupLimit = 500;
type Numeric = number | string;
type GroupRow = {
  first_ts: string; last_ts: string; runs: Numeric; people: Numeric;
  [day: `d${number}`]: Numeric;
};
type ErrorGroupRow = GroupRow & {
  issue_key: string; layer: string; category: string; tool_name: string; summary?: string | null;
  models?: Numeric; model?: string | null;
  errors: Numeric; failed_runs: Numeric; finished_runs: Numeric;
};
type ExampleRow = {
  run_id: string; agent_id: string; ts: string; definition_slug?: string | null; actor: string; user_id: string;
  run_status?: string; error_summary?: string | null;
};
type CallStats = { ok_calls: Numeric; failed_calls: Numeric; failed_min: Numeric | null; failed_max: Numeric | null };

const numberOrNull = (value: Numeric | null | undefined) => value == null ? null : Number(value);

function example(row: ExampleRow, queue: boolean): IssueExample {
  return {
    runId: row.run_id, sessionId: row.agent_id ?? "", at: requireWarehouseTime(row.ts), agent: row.definition_slug ?? "",
    person: row.actor || row.user_id || "", status: queue ? "queued" : row.run_status ?? "",
    summary: queue ? "" : row.error_summary ?? "",
  };
}

export function issueReads({ sql, literal, timeFilter }: Pick<ConsoleApi, "sql" | "literal" | "timeFilter">) {
  const instant = (ms: number) => literal(new Date(ms).toISOString());
  const filter = (agent?: string) => agent === undefined ? "" : ` AND definition_slug = ${literal(agent)}`;

  // IN avoids scanning runs for each admission. DISTINCT lets SQLite skip the
  // run_indexed lookup that the SQL guard adds when we select a.user_id.
  function admissionFilter(agent?: string) {
    return agent === undefined ? "" : ` AND a.run_id IN (SELECT DISTINCT run_id FROM runs WHERE definition_slug = ${literal(agent)})`;
  }

  function queuedRuns(q: Bounds) {
    return `FROM admission_events AS a WHERE a.status = 'queued'
      AND a.ts >= ${instant(q.since)} AND a.ts < ${instant(q.until)} AND a.run_id <> ''`;
  }

  async function listIssueGroups(q: IssueGroupsQuery, signal?: AbortSignal): Promise<IssueGroups> {
    const since = instant(q.since), until = instant(q.until);
    const daily = (queue: boolean) => q.buckets.map((start, i) => {
      const ts = queue ? "a.ts" : "ts";
      const day = `${ts} >= ${instant(start)} AND ${ts} < ${instant(q.buckets[i + 1] ?? q.until)}`;
      return queue ? `, COUNT(CASE WHEN ${day} THEN 1 END) AS d${i}`
        : `, COUNT(DISTINCT CASE WHEN ${day} THEN NULLIF(run_id, '') END) AS d${i}`;
    }).join("");

    // The lower bound applies only to range totals. First seen and the sparkline can predate it.
    const [errors, queue] = await Promise.all([
      sql<ErrorGroupRow>(`SELECT issue_key, layer, category, tool_name,
        MIN(ts) AS first_ts, MAX(ts) AS last_ts,
        COUNT(CASE WHEN ts >= ${since} THEN 1 END) AS errors,
        COUNT(DISTINCT CASE WHEN ts >= ${since} THEN NULLIF(run_id, '') END) AS runs,
        COUNT(DISTINCT CASE WHEN ts >= ${since} AND run_status = 'failed' THEN NULLIF(run_id, '') END) AS failed_runs,
        COUNT(DISTINCT CASE WHEN ts >= ${since} AND run_status = 'completed' THEN NULLIF(run_id, '') END) AS finished_runs,
        COUNT(DISTINCT CASE WHEN ts >= ${since} THEN NULLIF(user_id, '') END) AS people,
        MAX(CASE WHEN ts >= ${since} THEN error_summary END) AS summary,
        COUNT(DISTINCT CASE WHEN ts >= ${since} THEN NULLIF(model, '') END) AS models,
        MAX(CASE WHEN ts >= ${since} THEN NULLIF(model, '') END) AS model${daily(false)}
        FROM errors WHERE ts < ${until}${filter(q.agent)}
        GROUP BY 1, 2, 3, 4 HAVING MAX(ts) >= ${since}
        ORDER BY runs DESC, last_ts DESC LIMIT ${groupLimit}`, groupLimit, signal),
      sql<GroupRow>(`SELECT MIN(a.ts) AS first_ts, MAX(a.ts) AS last_ts,
        COUNT(CASE WHEN a.ts >= ${since} THEN 1 END) AS runs,
        COUNT(DISTINCT CASE WHEN a.ts >= ${since} THEN NULLIF(a.user_id, '') END) AS people${daily(true)}
        FROM admission_events AS a WHERE a.status = 'queued' AND a.ts < ${until}${admissionFilter(q.agent)}`, 1, signal),
    ]);

    const impact = (row: GroupRow) => ({
      firstSeen: requireWarehouseTime(row.first_ts), lastSeen: requireWarehouseTime(row.last_ts),
      runs: Number(row.runs), people: Number(row.people), daily: q.buckets.map((_, i) => Number(row[`d${i}`])),
    });
    const groups = errors.rows.map((row): IssueGroup => ({
      ...impact(row), key: row.issue_key, source: "errors", layer: row.layer, category: row.category,
      toolName: row.tool_name ?? "", summary: row.summary ?? "",
      ...(row.layer === "model" && Number(row.models) === 1 && row.model ? { model: row.model } : {}), errors: Number(row.errors),
      failedRuns: Number(row.failed_runs), finishedRuns: Number(row.finished_runs),
    }));
    const waited = queue.rows[0];
    if (waited && Number(waited.runs) > 0) groups.push({
      ...impact(waited), key: queueKey, source: "queue", layer: "admission", category: "queued",
      toolName: "", summary: "", errors: Number(waited.runs), failedRuns: 0, finishedRuns: 0,
    });
    return {
      groups, truncated: errors.cut || errors.truncated || errors.rows.length === groupLimit,
      freshnessLagMs: errors.coverage.freshnessLagMs,
    };
  }

  async function toolCalls(q: IssueDetailQuery, signal?: AbortSignal): Promise<IssueDetail["calls"]> {
    const where = `call_kind = 'tool' AND tool_name = ${literal(q.issue.toolName)} AND ${timeFilter(q)}${filter(q.agent)}`;
    const failed = `ok = FALSE AND error_category = ${literal(q.issue.category)}`;
    const { rows: [row] } = await sql<CallStats>(`SELECT
      COUNT(CASE WHEN ok = TRUE THEN 1 END) AS ok_calls,
      COUNT(CASE WHEN ${failed} THEN 1 END) AS failed_calls,
      MIN(CASE WHEN ${failed} THEN duration_ms END) AS failed_min,
      MAX(CASE WHEN ${failed} THEN duration_ms END) AS failed_max
      FROM calls WHERE ${where}`, 1, signal);
    if (!row) return null;
    const okCalls = Number(row.ok_calls), failedCalls = Number(row.failed_calls);
    async function percentile(condition: string, n: number, p: number) {
      const offset = Math.ceil(n * p) - 1;
      if (n === 0 || offset > 10_000) return null;
      const page = await sql<{ duration_ms: Numeric }>(`SELECT duration_ms FROM calls WHERE ${where}
        AND ${condition} ORDER BY duration_ms LIMIT 1 OFFSET ${offset}`, 1, signal);
      return numberOrNull(page.rows[0]?.duration_ms);
    }
    const [typicalMs, slowMs, failedTypicalMs] = await Promise.all([
      percentile("ok = TRUE", okCalls, .5).catch(() => null),
      percentile("ok = TRUE", okCalls, .9).catch(() => null),
      percentile(failed, failedCalls, .5).catch(() => null),
    ]);
    return {
      okCalls, failedCalls, typicalMs, slowMs, failedTypicalMs,
      failedMinMs: numberOrNull(row.failed_min), failedMaxMs: numberOrNull(row.failed_max),
    };
  }

  function queueExamples(q: Bounds & { agent?: string }) {
    return `SELECT a.run_id, a.agent_id, a.ts, a.actor, a.user_id ${queuedRuns(q)}${admissionFilter(q.agent)}`;
  }

  // Size batches after quoting, including any pagination appended later.
  function inQueries(start: string, values: string[], end: string, reserve = 0) {
    const room = SQL_MAX_QUERY_CHARS - start.length - end.length - reserve;
    const queries: string[] = [];
    let batch = "";
    for (const value of new Set(values)) {
      const key = literal(value);
      if (key.length > room) throw new RangeError("A single ID or issue key exceeds the SQL query limit.");
      if (batch && batch.length + key.length + 2 > room) {
        queries.push(start + batch + end);
        batch = "";
      }
      batch += (batch ? ", " : "") + key;
    }
    if (batch) queries.push(start + batch + end);
    return queries;
  }

  async function fillQueueAgents(examples: IssueExample[], signal?: AbortSignal) {
    if (!examples.length) return;
    const queries = inQueries("SELECT run_id, definition_slug FROM runs WHERE run_id IN (", examples.map(e => e.runId), ")");
    const agents = new Map<string, string>();
    await Promise.all(queries.map(async query => {
      const { rows } = await sql<{ run_id: string; definition_slug: string | null }>(query, SQL_MAX_LIMIT, signal);
      for (const row of rows) agents.set(row.run_id, row.definition_slug ?? "");
    }));
    for (const e of examples) e.agent = agents.get(e.runId) ?? "";
  }

  async function getIssueDetail(q: IssueDetailQuery, signal?: AbortSignal): Promise<IssueDetail> {
    const { issue, agent } = q;
    const queue = issue.source === "queue";
    const errors = `errors WHERE issue_key = ${literal(issue.key)} AND layer = ${literal(issue.layer)}
      AND category = ${literal(issue.category)} AND tool_name = ${literal(issue.toolName)} AND ${timeFilter(q)}${filter(agent)}`;
    const examples = queue ? queueExamples(q)
      : `SELECT run_id, agent_id, ts, definition_slug, actor, user_id, run_status, error_summary FROM ${errors} AND run_id <> ''`;
    async function sample(order: "ASC" | "DESC") {
      const { rows } = await sql<ExampleRow>(`${examples} ORDER BY ${queue ? "a.ts" : "ts"} ${order} LIMIT 1`, 1, signal);
      return rows.length ? example(rows[0], queue) : null;
    }

    async function agentCounts() {
      const source = queue
        ? `runs WHERE run_id IN (SELECT a.run_id ${queuedRuns(q)})${filter(agent)}`
        : `${errors} AND run_id <> ''`;
      const { rows } = await sql<{ definition_slug: string | null; runs: Numeric }>(`
        SELECT definition_slug, COUNT(DISTINCT run_id) AS runs FROM ${source}
        GROUP BY 1 ORDER BY runs DESC`, SQL_MAX_LIMIT, signal);
      const agents = rows.map(row => ({ agent: row.definition_slug ?? "", runs: Number(row.runs) }));
      // The unfiltered breakdown also counts runs that haven't finished yet.
      if (queue && agent === undefined) {
        const missing = await sql<{ runs: Numeric }>(`SELECT COUNT(DISTINCT a.run_id) AS runs ${queuedRuns(q)}
          AND a.run_id NOT IN (SELECT run_id FROM runs WHERE run_id IS NOT NULL)`, 1, signal);
        const count = Number(missing.rows[0]?.runs ?? 0);
        if (count) {
          const unknown = rows.findIndex(row => row.definition_slug == null);
          if (unknown >= 0) agents[unknown].runs += count;
          else agents.push({ agent: "", runs: count });
          agents.sort((a, b) => b.runs - a.runs);
        }
      }
      return { agents: agents.slice(0, SQL_MAX_LIMIT) };
    }

    const pieces: Promise<Partial<IssueDetail>>[] = [
      agentCounts(),
      sample("ASC").then(first => ({ first })),
      sample("DESC").then(latest => ({ latest })),
    ];
    if (queue) {
      pieces.push(sql<{ average_ms: Numeric | null; longest_ms: Numeric | null }>(
        `SELECT AVG(a.duration_ms) AS average_ms, MAX(a.duration_ms) AS longest_ms
          FROM admission_events AS a WHERE a.status = 'dequeued'
          AND a.ts >= ${instant(q.since)} AND a.ts < ${instant(q.until)}${admissionFilter(agent)}`, 1, signal,
      ).then(({ rows: [row] }) => ({
        waits: row ? { averageMs: numberOrNull(row.average_ms), longestMs: numberOrNull(row.longest_ms) } : null,
      })));
    } else {
      pieces.push(sql<{ spend: Numeric | null }>(`SELECT SUM(cost_usd) AS spend FROM runs
        WHERE status = 'failed' AND run_id IN (SELECT run_id FROM ${errors})`, 1, signal)
        .then(({ rows }) => ({ failedRunSpend: numberOrNull(rows[0]?.spend) })));
      if (issue.layer === "model") {
        pieces.push(sql<{ model: string; runs: Numeric }>(`SELECT model, COUNT(DISTINCT run_id) AS runs
          FROM ${errors} AND run_id <> '' GROUP BY 1 ORDER BY runs DESC`, 1000, signal)
          .then(({ rows }) => ({ models: rows.map(row => ({ model: row.model, runs: Number(row.runs) })) })));
      }
      if (issue.layer === "tool" && issue.toolName) pieces.push(toolCalls(q, signal).then(calls => ({ calls })));
    }

    const results = await Promise.allSettled(pieces);
    if (results.every(result => result.status === "rejected")) throw results[0].reason;
    const detail: IssueDetail = {
      agents: [], models: [], failedRunSpend: null, first: null, latest: null, calls: null, waits: null,
    };
    for (const result of results) if (result.status === "fulfilled") Object.assign(detail, result.value);
    if (queue) {
      const samples = [detail.first, detail.latest].filter(e => e !== null);
      // Agent lookup is optional for detail, like the other independent reads.
      await fillQueueAgents(samples, signal).catch(() => signal?.throwIfAborted());
    }
    return detail;
  }

  async function listIssueRuns(q: IssueRunsQuery, signal?: AbortSignal): Promise<IssueRuns> {
    const limit = Math.min(SQL_MAX_LIMIT, Math.max(1, Math.trunc(q.limit ?? 100)));
    const offset = Math.max(0, Math.trunc(q.offset ?? 0));
    const keys = q.issues.filter(i => i.source === "errors").map(i => i.key);
    const start = `SELECT run_id, agent_id, issue_key, MAX(ts) AS ts, MAX(definition_slug) AS definition_slug,
      MAX(actor) AS actor, MAX(user_id) AS user_id, MAX(run_status) AS run_status, MAX(error_summary) AS error_summary
      FROM errors WHERE issue_key IN (`;
    const end = `) AND ${timeFilter(q)} AND run_id <> ''${filter(q.agent)}
      GROUP BY run_id, agent_id, issue_key ORDER BY ts DESC, run_id, agent_id, issue_key`;
    const sources = inQueries(start, keys, end, " LIMIT 1000 OFFSET 10000".length)
      .map(statement => ({ statement, queue: false }));
    if (q.issues.some(i => i.source === "queue")) {
      sources.push({ statement: queueExamples(q) + " ORDER BY a.ts DESC, a.run_id, a.agent_id", queue: true });
    }

    // With multiple sources the offset applies to the merged order, never to each source separately.
    const skip = sources.length > 1 ? offset : 0;
    const pages = await Promise.all(sources.map(async ({ statement, queue }): Promise<IssueRuns> => {
      const runs: IssueRun[] = [];
      let truncated = false;
      do {
        const n = Math.min(SQL_MAX_LIMIT, skip + limit - runs.length);
        const o = offset - skip + runs.length;
        const page = await sql<ExampleRow & { issue_key: string }>(`${statement} LIMIT ${n} OFFSET ${o}`, n, signal);
        for (const row of page.rows) runs.push({ ...example(row, queue), issueKey: queue ? queueKey : row.issue_key });
        truncated = page.cut || page.truncated;
        if (!page.rows.length || sources.length === 1) break;
      } while (truncated && runs.length < skip + limit);
      return { runs, truncated };
    }));
    const runs = pages.flatMap(page => page.runs).sort((a, b) => b.at - a.at);
    const page = runs.slice(skip, skip + limit);
    await fillQueueAgents(page.filter(run => run.issueKey === queueKey), signal);
    return {
      runs: page,
      truncated: runs.length > skip + limit || pages.some(page => page.truncated),
    };
  }

  return { listIssueGroups, getIssueDetail, listIssueRuns };
}
