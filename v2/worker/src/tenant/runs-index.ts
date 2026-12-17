import { matchesAgentScope } from "../lib/goal-matcher.ts";
import { actorsForUserSync } from "./users.ts";
import {
  encodeRunsCursor, normalizeIndexedRunError, queryScope, SUMMARY_MAX_ROWS, type RunIndexItem, type RunsListQuery, type RunsListResponse,
  type RunsSummaryQuery, type RunsSummaryResponse, type SummaryEntry,
} from "../runs-observability.ts";

function parseStringArray(raw: string | null | undefined): string[] {
  if (!raw) return [];
  try {
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed) ? parsed.filter((x): x is string => typeof x === "string") : [];
  } catch {
    return [];
  }
}

export { indexRunReport } from "./index-run-report.ts";

const resolvedUser = "CASE WHEN r.actor != '' THEN COALESCE(ua.user_id, r.actor) ELSE r.user_id END";
const aliases = "LEFT JOIN obs_user_aliases ua ON ua.actor = r.actor";
const identity = `${resolvedUser} AS userId, r.goal_hits_json AS goalHitsJson`;
type ScanState = { firstSeen?: number | null; lastSeen?: number | null; truncated: boolean; rows: number; oldestStartedAt: number };

type IndexFilters = Pick<RunsListQuery, "model" | "errorCode" | "errorLayer" | "errorCategory" | "actor" | "userId" | "goal" | "goalHit">;

function runFilters(sql: SqlStorage, q: IndexFilters & { tool?: string }, scan?: ScanState) {
  const where: string[] = [];
  const values: (string | number)[] = [];
  function filter(predicate: string, ...args: (string | number)[]) {
    where.push(predicate);
    values.push(...args);
  }
  if (q.model) filter("r.model = ?", q.model);
  if (q.errorCode) filter("r.error_code = ?", q.errorCode);
  if (q.errorLayer) filter("r.error_layer = ?", q.errorLayer);
  if (q.errorCategory) filter("r.error_category = ?", q.errorCategory);
  if (q.tool) filter("EXISTS (SELECT 1 FROM json_each(r.failed_tools_json) WHERE value = ?)", q.tool);
  if (q.actor) filter("r.actor = ?", q.actor);
  if (q.userId) {
    const actors = actorsForUserSync(sql, q.userId);
    if (!actors.length) return;
    filter("(r.actor IN (SELECT value FROM json_each(?)) OR (r.actor = '' AND r.user_id = ?))", JSON.stringify(actors), q.userId);
  }
  if (q.goal && (!scan || q.goalHit !== undefined)) {
    filter(`${q.goalHit === false ? "NOT " : ""}EXISTS (SELECT 1 FROM obs_run_goal_hits gh WHERE gh.run_id = r.run_id AND gh.goal_slug = ?)`, q.goal);
  } else if (!q.goal && q.goalHit !== undefined) {
    filter(q.goalHit ? "r.goal_hits_json != '[]'" : "r.goal_hits_json = '[]'");
  }
  return { where, values, filter };
}

// A left join keeps deleted agents visible without loading every live agent key into memory.
function* matching(sql: SqlStorage, q: RunsListQuery, limit: number, v3: boolean, scan?: ScanState): Generator<RunIndexItem> {
  const predicates = runFilters(sql, q, scan);
  if (!predicates) return;
  const { where, values, filter } = predicates;
  if (v3 && q.exactRunId) filter("r.run_id = ?", q.exactRunId);
  if (q.agent) {
    // Live agents win on key reuse so deleted-agent history never leaks into a live agent's key filter.
    const live = sql.exec<{ id: string }>(
      "SELECT id FROM agents_index WHERE id = ?1 OR agent_key = ?1 LIMIT 1",
      q.agent,
    ).toArray()[0];
    if (live) filter("r.agent_id = ?", live.id);
    else filter("(r.agent_id = ? OR r.agent_key = ?)", q.agent, q.agent);
  }
  const status = v3 ? "CASE WHEN r.handoff_json IS NOT NULL THEN 'completed' ELSE r.status END" : "r.status";
  if (v3 && q.handedOff !== undefined) filter(q.handedOff ? "r.handoff_json IS NOT NULL" : "r.handoff_json IS NULL");
  if (v3 && (q.errorCode || q.errorLayer || q.errorCategory)) filter("r.handoff_json IS NULL");
  if (q.status) filter(status + " IN (SELECT value FROM json_each(?))", JSON.stringify(q.status));
  if (q.configHash) filter("r.config_hash = ?", q.configHash);
  // Only the immutable session binding identifies an owner. A legacy recorded slug is a label
  // even when another definition now uses it. Inline sessions have no v2 recorded slug.
  const id = "COALESCE(a.v3_agent_id,h.agent_id)";
  const slug = v3 ? "COALESCE(a.v3_slug,h.slug,r.definition_slug)" : "r.definition_slug";
  if (v3 && q.definitionId !== undefined) filter(`${id} = ?`, q.definitionId);
  if (q.definitionSlug) filter(`${slug} = ?`, q.definitionSlug);
  if (q.userFirstSeenSince !== undefined) filter("u.first_seen >= ?", q.userFirstSeenSince);
  if (q.userFirstSeenUntil !== undefined) filter("u.first_seen <= ?", q.userFirstSeenUntil);
  // A selective status/model must not turn a summary into an unbounded table scan. For summaries
  // apply those predicates to the newest window rows, keeping the time range on the ordered index.
  const predicate = scan && where.length ? where.splice(0).join(" AND ") : "1";
  if (q.since !== undefined) filter("r.started_at >= ?", q.since);
  if (q.until !== undefined) filter("r.started_at <= ?", q.until);
  if (q.cursor) filter("(r.started_at, r.run_id) < (?, ?)", q.cursor.startedAt, q.cursor.runId);
  // An original run index can predate the identity tables and columns.
  const identities = sql.exec("SELECT 1 FROM sqlite_master WHERE name = 'obs_users'").toArray().length;
  type Row = Omit<RunIndexItem, "agentDeleted" | "goals" | "consoleUrl" | "failedTools" | "error"> & {
    handoffJson?: string | null; agentDeleted: number; failedToolsJson: string; matches: number; goalHitsJson: string; firstSeen: number | null; lastSeen: number | null;
  };
  const rows = sql.exec<Row>(`
    SELECT (${predicate}) AS matches, r.run_id AS runId, r.agent_id AS agentId, COALESCE(a.agent_key, r.agent_key) AS agentKey,
      r.experiment_id AS experimentId, r.experiment_arm AS experimentArm,
      ${identities ? `r.actor, ${identity},
        u.first_seen AS firstSeen, u.last_seen AS lastSeen` :
        "'' AS actor, '' AS userId, '[]' AS goalHitsJson, NULL AS firstSeen, NULL AS lastSeen"},
      a.id IS NULL AS agentDeleted, ${status} AS status, r.started_at AS startedAt, r.ended_at AS endedAt,
      r.duration_ms AS durationMs, r.model, ${slug} AS definitionSlug, r.config_hash AS configHash,
      ${v3 ? `r.title, r.handoff_json AS handoffJson, ${id} AS definitionId, COALESCE(d.v3_name,a.v3_name,h.name,a.v3_slug,h.slug) AS definitionName,` : ""}
      r.billing_mode AS billingMode, r.error_code AS errorCode, r.provider_error AS providerError,
      r.cost_usd AS costUsd, r.input_tokens AS inputTokens, r.output_tokens AS outputTokens,
      r.cache_read_tokens AS cacheReadTokens, r.cache_write_tokens AS cacheWriteTokens,
      r.vm_ms AS vmMs, r.agent_ms AS agentMs, r.first_token_ms AS firstTokenMs, r.first_tool_ms AS firstToolMs,
      r.tool_call_count AS toolCallCount, r.tool_error_count AS toolErrorCount,
      r.failed_tools_json AS failedToolsJson, r.files_changed_count AS filesChangedCount
    FROM runs_index r LEFT JOIN agents_index a ON a.id = r.agent_id
    ${v3 ? `LEFT JOIN v3_deleted_sessions h ON a.id IS NULL AND h.session_id = r.agent_id
      LEFT JOIN definitions d ON d.v3_id = ${id}` : ""}
    ${identities ? `${aliases}
      LEFT JOIN obs_users u ON u.user_id = ${resolvedUser}` : ""}
    ${where.length ? "WHERE " + where.join(" AND ") : ""}
    ORDER BY r.started_at DESC, r.run_id DESC LIMIT ?`, ...values, limit);
  let seen = 0;
  for (const { matches, handoffJson, failedToolsJson, goalHitsJson, firstSeen, lastSeen, ...row } of rows) {
    if (scan) {
      if (++seen > SUMMARY_MAX_ROWS) {
        scan.truncated = true;
        break;
      }
      scan.rows = seen;
      scan.firstSeen = firstSeen;
      scan.lastSeen = lastSeen;
      if (row.startedAt < scan.oldestStartedAt) scan.oldestStartedAt = row.startedAt;
    }
    if (matches) {
      yield {
        ...row,
        ...(v3 && { handedOff: !!handoffJson }),
        ...(handoffJson && { handoff: JSON.parse(handoffJson), errorCode: null, providerError: null }),
        agentDeleted: Boolean(row.agentDeleted),
        goals: JSON.parse(goalHitsJson),
        failedTools: parseStringArray(failedToolsJson),
        error: handoffJson ? null : normalizeIndexedRunError(row.status, row.errorCode, row.providerError),
      };
    }
  }
}

export function listRuns(sql: SqlStorage, q: RunsListQuery, v3 = false): RunsListResponse {
  const runs = [...matching(sql, q, q.limit + 1, v3)];
  const more = runs.length > q.limit;
  if (more) runs.pop();
  return { runs, count: runs.length, truncated: more, scope: queryScope(q), nextCursor: more ? encodeRunsCursor(runs.at(-1)!) : null };
}

/** Nearest rank. Zero is a sample, missing values are excluded. */
export function percentiles(samples: number[]) {
  samples.sort((a, b) => a - b);
  return { p50: samples[Math.ceil(samples.length * 0.5) - 1] ?? null, p90: samples[Math.ceil(samples.length * 0.9) - 1] ?? null };
}

function bucket(key: string, goal?: string) {
  return { key, runs: 0, completed: 0, failed: 0, cancelled: 0, active: 0, costUsd: 0,
    inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0, toolCalls: 0, toolErrors: 0,
    users: new Set<string>(), actors: new Set<string>(), goalHits: 0,
    conversion: goal ? { goal, eligibleRuns: 0, convertedRuns: 0, eligible: new Set<string>(), converted: new Set<string>(),
      hitsBySource: { runtime: 0, customer: 0, model: 0, unknown: 0 } } : undefined,
    durations: [] as number[], tokens: [] as number[] };
}
type Bucket = ReturnType<typeof bucket> & Pick<SummaryEntry, "agentKey" | "agentDeleted" | "firstSeen" | "lastSeen">;

function add(group: Bucket, run: RunIndexItem, goal: string | undefined, scope: string | null) {
  const { actor, userId, goals } = run;
  if (actor) group.actors.add(actor);
  if (userId) group.users.add(userId);
  const hit = goal && goals.find(h => h.goal === goal);
  group.goalHits += goal ? Number(!!hit) : goals.length;
  const c = group.conversion;
  if (c && matchesAgentScope(scope, run.agentId, run.agentKey)) {
    c.eligibleRuns++;
    if (userId) c.eligible.add(userId);
    if (hit) {
      c.convertedRuns++;
      if (userId) c.converted.add(userId);
      c.hitsBySource[hit.source]++;
    }
  }
  group.runs++;
  const { status } = run;
  if (status === "completed" || status === "failed" || status === "cancelled") group[status]++;
  else group.active++;
  for (const k of ["costUsd", "inputTokens", "outputTokens", "cacheReadTokens", "cacheWriteTokens"] as const) {
    group[k] += run[k];
  }
  group.toolCalls += run.toolCallCount;
  group.toolErrors += run.toolErrorCount;
  if (run.durationMs !== null) group.durations.push(run.durationMs);
  if (run.firstTokenMs !== null) group.tokens.push(run.firstTokenMs);
}

function finish({ durations, tokens, users, actors, conversion, ...counts }: Bucket): SummaryEntry {
  const entry: SummaryEntry = { ...counts, distinctUsers: users.size, distinctActors: actors.size,
    failureRate: counts.runs ? counts.failed / counts.runs : 0,
    durationMs: percentiles(durations), firstTokenMs: percentiles(tokens) };
  if (conversion) {
    const { eligible, converted, ...stats } = conversion;
    entry.conversion = { ...stats, eligibleUsers: eligible.size, convertedUsers: converted.size,
      runConversionRate: stats.eligibleRuns ? stats.convertedRuns / stats.eligibleRuns : 0,
      userConversionRate: eligible.size ? converted.size / eligible.size : 0 };
  }
  return entry;
}

export function summarize(sql: SqlStorage, q: RunsSummaryQuery, v3 = false): RunsSummaryResponse {
  const { since, until, groupBy } = q;
  const goal = q.goalHit === undefined ? q.goal : undefined;
  const scope = goal ? sql.exec<{ agent_scope: string | null }>("SELECT agent_scope FROM obs_goals WHERE slug = ?1", goal)
    .toArray()[0]?.agent_scope ?? null : null;
  const all = bucket("all", goal);
  const groups = new Map<string, Bucket>();
  const scan: ScanState = { truncated: false, rows: 0, oldestStartedAt: until };
  for (const run of matching(sql, q, SUMMARY_MAX_ROWS + 1, v3, scan)) {
    const key = groupBy === "agent" ? run.agentId : groupBy === "day"
      ? new Date(run.startedAt).toISOString().slice(0, 10) : run[groupBy] ?? "";
    let group = groups.get(key);
    if (!group) {
      group = bucket(key, goal);
      if (groupBy === "userId") {
        group.firstSeen = scan.firstSeen;
        group.lastSeen = scan.lastSeen;
      }
      if (groupBy === "agent") {
        group.agentKey = run.agentKey;
        group.agentDeleted = run.agentDeleted;
      }
      groups.set(key, group);
    }
    add(all, run, q.goal, scope);
    add(group, run, q.goal, scope);
  }
  const ranked = [...groups.values()].sort((a, b) => b.runs - a.runs || a.key.localeCompare(b.key));
  const scannedWindow = scan.truncated ? { since: Math.max(since, scan.oldestStartedAt), until } : { since, until };
  const totals = finish(all);
  const returned = ranked.slice(0, q.limit).map(finish);
  if (groupBy === "userId" && returned.length) {
    const aliases = sql.exec<{ user_id: string; n: number }>(`SELECT user_id, COUNT(*) AS n FROM obs_user_aliases
      WHERE user_id IN (SELECT value FROM json_each(?)) GROUP BY user_id`, JSON.stringify(returned.map(g => g.key)));
    const counts = new Map(aliases.toArray().map(r => [r.user_id, r.n]));
    for (const g of returned) g.aliasCount = counts.get(g.key) ?? 0;
  }
  return {
    scope: { timeRange: { since, untilExclusive: until + 1 }, filters: queryScope(q).filters, groupBy },
    counts: { matchedRuns: totals.runs, failedRuns: totals.failed, distinctUsers: totals.distinctUsers,
      goalHits: totals.goalHits, groupsReturned: returned.length, groupsTotal: groups.size },
    window: { since, until },
    scannedWindow,
    scannedRows: scan.rows,
    groupBy,
    truncated: scan.truncated,
    totals, groups: returned,
  };
}

export type OpsRunKey = { startedAt: number; runId: string; tenantId: string };
type OpsRun = Pick<RunIndexItem, "runId" | "agentId" | "startedAt" | "endedAt" | "durationMs" |
  "status" | "errorCode" | "providerError" | "costUsd" | "toolCallCount" | "toolErrorCount">;

/** OPS-1. Apply selective filters on the indexed time range before taking the newest 500 matches. */
export function scanOpsRuns(sql: SqlStorage, tenantId: string, q: IndexFilters & {
  since: number; until: number; after?: OpsRunKey; agentId?: string; status?: string; failedTool?: string; failures: boolean;
}) {
  const { after } = q;
  const predicates = runFilters(sql, { ...q, tool: q.failedTool });
  if (!predicates) return { runs: [], boundary: undefined, scanned: 0 };
  const { where, values, filter } = predicates;
  filter("r.started_at BETWEEN ? AND ?", q.since, q.until);
  if (after) {
    // The merge orders all three keys descending. Tied rows in lower tenant ids are still due.
    filter(`(r.started_at, r.run_id) ${tenantId < after.tenantId ? "<=" : "<"} (?, ?)`, after.startedAt, after.runId);
  }
  if (q.agentId) filter("r.agent_id = ?", q.agentId);
  if (q.status) filter("r.status = ?", q.status);
  if (q.failures) where.push("r.tool_error_count > 0");
  const rows = sql.exec<OpsRun & { deleted: number; model: string | null; layer: string; category: string;
    userId?: string; goalHitsJson?: string }>(`
    SELECT r.run_id AS runId, r.agent_id AS agentId, a.id IS NULL AS deleted,
      ${q.failures ? "" : identity + ","}
      r.started_at AS startedAt, r.ended_at AS endedAt, r.duration_ms AS durationMs,
      CASE WHEN length(r.model) <= 200 THEN r.model END AS model, r.status, r.error_code AS errorCode,
      r.provider_error AS providerError, r.error_layer AS layer, r.error_category AS category,
      r.cost_usd AS costUsd, r.tool_call_count AS toolCallCount, r.tool_error_count AS toolErrorCount
    FROM runs_index r LEFT JOIN agents_index a ON a.id = r.agent_id
    ${q.failures ? "" : aliases}
    WHERE ${where.join(" AND ")}
    ORDER BY r.started_at DESC, r.run_id DESC LIMIT 501`, ...values).toArray();
  const more = rows.length > 500;
  if (more) rows.pop();
  const last = rows.at(-1);
  const boundary = more && last ? { tenantId, startedAt: last.startedAt, runId: last.runId } : undefined;
  const runs = rows.map(({ deleted, layer, category, providerError, ...r }) => {
    const cause = normalizeIndexedRunError(r.status, r.errorCode, providerError);
    // Keep the indexed classification used by WHERE. Older reports predate the two dimensions.
    const error = cause && { ...cause, layer: layer || cause.layer, category: category || cause.category };
    return { ...r, tenantId, agentDeleted: !!deleted, model: r.model ?? "[oversized model]", error };
  });
  return { runs, boundary, scanned: rows.length };
}
