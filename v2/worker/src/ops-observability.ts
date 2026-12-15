/** OPS-1. Audited searches. The caller is behind registerOpsRoutes' admin middleware. */
import { Buffer } from "node:buffer";
import type { Context } from "hono";
import { getAgentStub } from "./agent/shared.ts";
import { sha256Hex } from "./crypto.ts";
import { apiError, mapWithConcurrency } from "./lib/reliable.ts";
import { capTranscriptText, intParam, OPS_ID_RE, redactTranscriptText, UNTRUSTED_NOTICE } from "./ops-transcripts.ts";
import { parseRunsList, type RunIndexItem } from "./runs-observability.ts";
import { buildObsCoverage, readTenantObsDelivery } from "./observability/coverage.ts";
import { executeGuardedSql, prepareAnalyticsSql } from "./observability/sql-query.ts";
import { ALL_TENANTS } from "./observability/sql-tables.ts";
import { parseIssuesQuery, queryOpsCalls, queryOpsIssues, type ParsedIssuesQuery } from "./observability/issues.ts";
import { getRawTenantStub, getTenantStub } from "./tenant-rpc.ts";
import type { OpsRunKey, scanOpsRuns } from "./tenant/runs-index.ts";
import { CONSOLE_ACCOUNTS_DO_NAME } from "./tenant/shared.ts";
import type { Env } from "./types.ts";

type Run = ReturnType<typeof scanOpsRuns>["runs"][number];
type Cursor = { start: string; width?: number; after?: OpsRunKey; offset: number; until: number; hash: string };
const DAY = 86_400_000;
// One RPC per tenant, leaving headroom for audit, registry, histories and ingress.
const TENANTS_PER_SCAN = 2048;
const CONCURRENCY = 6;
const HISTORIES_PER_SCAN = 64;

function invalid(): never { throw apiError("invalid_request", "Invalid observability filters, window or cursor"); }

function decode(raw: string): Cursor {
  if (raw.length > 1000 || !/^[\w-]+$/.test(raw)) invalid();
  try {
    const c = JSON.parse(Buffer.from(raw, "base64url").toString());
    const id = (v: unknown) => typeof v === "string" && OPS_ID_RE.test(v);
    if (Number.isSafeInteger(c.until) && c.until >= 0 && c.until <= 8.64e15 &&
        (c.width === undefined || (Number.isInteger(c.width) && c.width > 0 && c.width <= TENANTS_PER_SCAN)) &&
        Number.isSafeInteger(c.offset) && c.offset >= 0 && (c.start === "" || id(c.start)) &&
        (c.after === undefined || (id(c.after.runId) && id(c.after.tenantId) &&
          Number.isSafeInteger(c.after.startedAt) && Object.keys(c.after).length === 3))) return c;
  } catch { /* Invalid cursor. */ }
  return invalid();
}

// Match SQLite binary order on the ASCII ids, including ties across tenants.
function compare(a: OpsRunKey, b: OpsRunKey) {
  const desc = (x: string, y: string) => x === y ? 0 : x > y ? -1 : 1;
  return b.startedAt - a.startedAt || desc(a.runId, b.runId) || desc(a.tenantId, b.tenantId);
}

// Normalize only already-redacted, bounded text. Keep the error words and the tool as the grouping key.
function signature(text: string | null) {
  return text?.toLowerCase()
    .replace(/"[^"]*"|'[^']*'|`[^`]*`/g, "<str>")
    .replace(/(?:[a-z]:|\.{1,2}|~)?[\\/][^\s]+/g, "<path>")
    .replace(/\b(?:[a-f0-9]{8,}(?:-[a-f0-9]+)*|(?:run|agt|tnt|call|req|id)_[\w-]+)\b/g, "<id>")
    .replace(/\d+/g, "#").replace(/\s+/g, " ").trim().slice(0, 160) ?? null;
}

type Failure = Awaited<ReturnType<typeof import("./ops-transcripts.ts").readFailedCalls>>["calls"][number] &
  Pick<Run, "tenantId" | "agentId" | "runId" | "model"> & { ok: false };

function cluster(rows: Failure[]) {
  const groups = new Map<string, Failure[]>();
  for (const row of rows) {
    const key = JSON.stringify([row.tool, signature(row.error)]);
    const group = groups.get(key);
    if (group) group.push(row);
    else groups.set(key, [row]);
  }
  return [...groups.values()].sort((a, b) => b.length - a.length).map(group => {
    const { tenantId, agentId, runId, tool, error } = group[0]!;
    const times = group.map(r => r.time);
    return { tool, signature: signature(error), failedCalls: group.length,
      tenants: new Set(group.map(r => r.tenantId)).size,
      agents: new Set(group.map(r => [r.tenantId, r.agentId].join("/"))).size,
      runs: new Set(group.map(r => [r.tenantId, r.runId].join("/"))).size,
      firstSeen: Math.min(...times), lastSeen: Math.max(...times), sample: { tenantId, agentId, runId } };
  });
}

async function failedCalls(env: Env, runs: Run[], tool?: string, exitCode?: number) {
  const agents = new Set<string>();
  let deletedRuns = 0, unreadableRuns = 0, incompleteRuns = 0, followers = 0, historyRuns = 0;
  const results = await mapWithConcurrency(runs, 4, async r => {
    const { tenantId, agentId, runId, model } = r;
    if (r.agentDeleted) { deletedRuns++; return []; }
    try {
      const result = await getAgentStub(env, agentId).getOpsFailedCalls(tenantId, runId);
      agents.add(agentId);
      historyRuns++;
      if (result.follower) { followers++; return []; }
      if (result.incomplete || result.calls.length !== r.toolErrorCount || result.calls.some(c => c.error === null)) incompleteRuns++;
      return result.calls.filter(c => (!tool || c.tool === tool) && (exitCode === undefined || c.exitCode === exitCode))
        .map(c => ({ tenantId, agentId, runId, model, ok: false as const, ...c }));
    } catch { unreadableRuns++; return []; }
  });
  const rows = results.flat();
  const clusters = cluster(rows);
  return { rows, clusters, incomplete: !!(deletedRuns || unreadableRuns || incompleteRuns),
    coverage: { candidateRuns: runs.length, agentsRead: agents.size, historyRuns, deletedRuns, unreadableRuns, incompleteRuns, followers } };
}

// report() sends the same JSON twice, once as escaped text. Leave room for the JSON-RPC envelope.
function fits(body: unknown) {
  const json = JSON.stringify(body);
  return Buffer.byteLength(json) + Buffer.byteLength(JSON.stringify(json)) <= 39 * 1024;
}

type OpsContext = Context<{ Bindings: Env }>;
type Search = "runs_search" | "failed_tool_calls" | "issues_search";

function searchReason(value: unknown) {
  const reason = typeof value === "string" && value.trim();
  if (!reason) throw apiError("reason_required", "Give a reason for the search");
  if (reason.length > 500 || reason.includes("\0")) invalid();
  return reason;
}

async function auditSearch(c: OpsContext, action: string, reason: string, scope: object) {
  const actor = (c.req.header("x-ops-viewer")?.trim() || "operator").slice(0, 200);
  const directory = getTenantStub(c.env, CONSOLE_ACCOUNTS_DO_NAME);
  const { at } = await directory.recordOpsRead({ action, field: "observability", actor, reason, detail: JSON.stringify(scope) })
    .catch(() => { throw apiError("analytics_unavailable", "Cannot record search audit"); });
  return { directory, audit: { at: new Date(at).toISOString(), actor, reason } };
}

/** OPS-2. Use the tenant SQL grammar. Only this audited route can select ALL_TENANTS. */
export async function opsSqlQuery(c: OpsContext, { reason, tenantId, ...input }: Record<string, unknown>) {
  const why = searchReason(reason);
  if (tenantId !== undefined && (typeof tenantId !== "string" || !OPS_ID_RE.test(tenantId))) invalid();
  const { sql, guarded } = prepareAnalyticsSql(input, tenantId ?? ALL_TENANTS);
  const scope = { tenantId: tenantId ?? null, tables: guarded.referencedTables, limit: guarded.limit, sqlHash: await sha256Hex(sql) };
  const { audit } = await auditSearch(c, "sql_query", why, scope);
  const basin = await executeGuardedSql(c.env, guarded);
  // A single tenant is one RPC. Avoid a directory-wide scan for every SQL query.
  const delivery = tenantId ? await readTenantObsDelivery(c.env, tenantId) : undefined;
  // Column labels may contain literals from expressions. Redact both labels and values, including aliased text.
  const columns = basin.schema.map(({ name, type }) => ({ name: redactTranscriptText(name), type }));
  const rows = basin.rows.slice(0, guarded.limit).map(row => Object.fromEntries(basin.schema.map(({ name }, i) => {
    const value = row[name];
    return [columns[i].name, typeof value === "string" ? redactTranscriptText(value) : value];
  })));
  for (;;) {
    const truncated = rows.length < basin.rows.length;
    // The live run index's earliest start is not an Iceberg coverage bound.
    const coverage = buildObsCoverage({ source: "iceberg", truncated, delivery: delivery && { ...delivery, dataStartAt: null },
      note: "Delivered records only. Iceberg may lag. Delivery counters cover all streams and are available only with tenantId." });
    const body = { audit, scope, notice: UNTRUSTED_NOTICE, columns, rows, countName: "rows", count: rows.length,
      limit: guarded.limit, truncated, cut: truncated, coverage };
    if (fits(body)) return c.json(body);
    if (rows.length <= 1) throw apiError("payload_too_large", "Search row exceeds response budget");
    rows.length >>= 1;
  }
}

export async function opsSearch(c: OpsContext, kind: Search) {
  const failures = kind === "failed_tool_calls";
  const iceberg = kind === "issues_search";
  const raw = c.req.query();
  const reason = searchReason(raw.reason);
  const auditView = kind === "runs_search" && raw.view === "audit";
  const calls = iceberg && raw.view === "calls";
  const allowed = ["reason", "limit"];
  if (!failures) allowed.push("view");
  if (!auditView) {
    allowed.push("since", "until", "tenantId", "cursor");
    if (!calls) allowed.push("agentId", "model");
    if (iceberg) {
      if (calls) allowed.push("runId");
      else allowed.push("layer", "category", "tool", "recovered");
    } else if (failures) allowed.push("tool", "exitCode");
    else allowed.push("status", "errorCode", "errorLayer", "errorCategory", "failedTool", "userId", "actor", "goal", "goalHit");
  }
  for (const [k, v] of Object.entries(raw)) {
    if (!allowed.includes(k) || !v?.trim() || v.includes("\0") || (k !== "reason" && k !== "cursor" && v.length > 200)) invalid();
  }
  const limit = intParam(raw.limit, "limit", 50, 1, 100);
  const { tenantId, agentId, model, status, errorCode, errorCategory, failedTool, tool,
    layer, category, recovered, runId } = raw;
  if ((tenantId && !OPS_ID_RE.test(tenantId)) || (agentId && !OPS_ID_RE.test(agentId)) ||
      (calls && (!tenantId || !runId || !OPS_ID_RE.test(runId))) ||
      (raw.view && !auditView && !calls && raw.view !== (iceberg ? "issues" : "runs")) || status?.includes(",")) invalid();
  const exitCode = raw.exitCode === undefined ? undefined : Number(raw.exitCode);
  if (exitCode !== undefined && !Number.isSafeInteger(exitCode)) invalid();
  const cursor = raw.cursor ? decode(raw.cursor) : null;
  const window = parseRunsList({ since: raw.since, until: raw.until, status, errorLayer: raw.errorLayer,
    userId: raw.userId, actor: raw.actor, goal: raw.goal, goalHit: raw.goalHit });
  const { errorLayer, userId, actor, goal, goalHit } = window;
  const needsIdentity = userId || actor || goal || goalHit !== undefined;
  const until = window.until ?? cursor?.until ?? Date.now();
  const since = window.since ?? Math.max(0, until - DAY);
  if (since < 0 || since > until || until - since > 7 * DAY) invalid();
  const runFilters = { agentId, model, status, errorCode, errorLayer, errorCategory, failedTool, userId, actor, goal, goalHit };
  const filters = { tenantId, ...runFilters, tool, exitCode, layer, category, recovered, runId };
  const action = auditView ? "observability_audit" : kind;
  const scope = auditView ? { view: "audit" } : { since, until, filters,
    ...(iceberg ? { view: calls ? "calls" : "issues", halfOpen: true } : {}) };
  const hash = (await sha256Hex(JSON.stringify({ action, scope }))).slice(0, 24);
  if (cursor && cursor.hash !== hash) invalid();
  const { start = "", after, offset = 0, width } = cursor ?? {};
  const q = iceberg ? parseIssuesQuery({ since, until, limit, offset, model, agentId, tool, layer, category, recovered }) : null;
  const next = (pos: Pick<Cursor, "start" | "after" | "width">, offset = 0) =>
    Buffer.from(JSON.stringify({ hash, until, ...pos, offset })).toString("base64url");
  const { directory, audit } = await auditSearch(c, action, reason, { start, width, after, offset, limit, ...scope });
  const base = { audit, scope, limit, notice: UNTRUSTED_NOTICE };
  if (auditView) {
    const entries = await directory.listOpsAudit(limit + 1);
    const body = { ...base, rows: entries.slice(0, limit), truncated: entries.length > limit };
    while (!fits(body) && body.rows.length) {
      body.rows.length >>= 1;
      body.truncated = true;
    }
    return c.json(body);
  }

  if (q) return icebergPage(c, q, base, tenantId, runId, n => next({ start: "" }, n));

  const batch = tenantId ? { ids: [tenantId], total: 1, next: undefined } :
    await directory.listOpsSearchTenants(start, width ?? TENANTS_PER_SCAN);
  // Sparse windows can cover thousands of tenants. Check the budget between 16-tenant
  // waves (at most 8,000 more matches), and pin the batch width across continuations.
  const pages = [];
  let matched = 0;
  for (let i = 0; i < batch.ids.length; i += 16) {
    const wave = await mapWithConcurrency(batch.ids.slice(i, i + 16), CONCURRENCY, async id => {
      try {
        const page = await getRawTenantStub(c.env, id).scanOpsRuns({ since, until, ...runFilters, failures, after });
        // A TenantDO still on the previous release ignores these filters. Count it as unreadable.
        if (needsIdentity && page?.runs[0] && page.runs[0].goalHitsJson === undefined) return null;
        return page;
      } catch { return null; }
    });
    pages.push(...wave);
    for (const page of wave) matched += page?.scanned ?? 0;
    if (!width && matched >= 8000) break;
    // A live rescan can grow if late reports arrive. Never lose the rest of a pinned batch.
    if (matched > 16000) throw apiError("invalid_request", "Scan changed during paging. Restart with a narrower window.");
  }
  const nextTenant = batch.ids[pages.length] ?? batch.next;
  const position = { start, width: pages.length, after };
  const scanned = pages.filter(p => p !== null);
  // A full shard sets a common stop key for this batch. Re-read its peers below that key on
  // the next scan. Advancing past the oldest row from every shard would skip busy tenants' runs.
  let boundary = scanned.flatMap(p => p.boundary ? [p.boundary] : []).sort(compare)[0];
  let runs = scanned.flatMap(p => p.runs).filter(r => !boundary || compare(r, boundary) <= 0).sort(compare);
  if (failures && runs.length > HISTORIES_PER_SCAN) {
    runs = runs.slice(0, HISTORIES_PER_SCAN);
    const { startedAt, runId, tenantId } = runs.at(-1)!;
    boundary = { startedAt, runId, tenantId };
  }
  const history = failures ? await failedCalls(c.env, runs, tool, exitCode) : null;
  const rows = history?.rows ?? runs;
  // Only expand goal lists and scrub labels for this page, not thousands of matches.
  const pageRows = history?.rows.slice(offset, offset + limit) ??
    runs.slice(offset, offset + limit).map(({ userId, goalHitsJson, ...run }) => {
      const goals: RunIndexItem["goals"] | undefined = goalHitsJson ? JSON.parse(goalHitsJson) : undefined;
      for (const hit of goals ?? []) hit.goal = redactTranscriptText(hit.goal);
      return { ...run, userId: userId && redactTranscriptText(userId), goals };
    });
  for (const row of pageRows) row.model = redactTranscriptText(row.model);
  const admissionEventsByKind: Record<string, number> = Object.create(null);
  for (const page of scanned) for (const { kind, events } of page.admission?.counts ?? []) {
    admissionEventsByKind[kind] = (admissionEventsByKind[kind] ?? 0) + events;
  }
  const counts = (field: "status" | "errorCode" | "layer" | "category") => {
    const values: Record<string, number> = Object.create(null);
    for (const run of runs) {
      const value = field === "layer" || field === "category" ? run.error?.[field] : run[field];
      if (value) values[value] = (values[value] ?? 0) + 1;
    }
    return values;
  };
  const runsByStatus = counts("status");
  const runsByErrorLayer = counts("layer");
  const runsByErrorCategory = counts("category");
  const codes = Object.entries(counts("errorCode")).sort((a, b) => b[1] - a[1]);
  const admissionRetentionLimitedTenants = scanned.filter(p => p.admission?.incomplete).length;
  const coverage = {
    tenantsTotal: batch.total, tenantsScanned: scanned.length, tenantsUnreadable: pages.length - scanned.length,
    indexMatchesRead: matched, start, after, through: boundary,
    ...(history ? history.coverage : { admissionRetentionLimitedTenants }),
    note: "Live run starts (ms), no index expiry or historical backfill. Reports may lag. Deleted agents remain indexed. " +
      (failures ? "History excludes deleted agents and batch followers. Missing output uses run start."
        : "Admission events are best effort, latest 50k/30 days per tenant. Only window, tenant, agent and error code apply. Count once per batch (coverage.start). Older reports can lack indexed layer, category or failed tools."),
  };
  const nextScan = boundary ? next({ ...position, after: boundary }) : nextTenant ? next({ start: nextTenant }) : null;
  const incomplete = !!(start || after || nextScan || coverage.tenantsUnreadable || history?.incomplete || admissionRetentionLimitedTenants);
  const groups = history ? history.clusters.length : codes.length;
  let take = Math.min(limit, Math.max(0, rows.length - offset));
  let show = Math.min(50, groups);
  for (;;) {
    const moreRows = offset + take < rows.length;
    const body = { ...base, coverage, incomplete, offset,
      ...(history ? { failedCalls: rows.length, clusterCount: groups, clusters: history.clusters.slice(0, show) }
        : { matchedRuns: runs.length, runsByStatus, runsByErrorLayer, runsByErrorCategory, errorCodeCount: groups, runsByErrorCode: Object.fromEntries(codes.slice(0, show)),
          admissionEventsByKind }),
      groupsTruncated: show < groups, truncated: incomplete || show < groups || moreRows, nextScanCursor: nextScan,
      rows: pageRows.slice(0, take), nextCursor: moreRows ? next(position, offset + take) : nextScan };
    if (fits(body)) return c.json(body);
    if (show > 1 && (show >= take || take <= 1)) show >>= 1;
    else if (take > 1) take >>= 1;
    else if (show) show = 0;
    else throw apiError("payload_too_large", "Search row exceeds response budget");
  }
}

/** Only delivery diagnostics are bounded by the directory scan. Iceberg sees all delivered rows in scope. */
async function deliveryCoverage(env: Env, tenantId: string | undefined, stream: "errors" | "calls") {
  const directory = getTenantStub(env, CONSOLE_ACCOUNTS_DO_NAME);
  const batch = tenantId ? { ids: [tenantId], total: 1 } : await directory.listOpsSearchTenants("", TENANTS_PER_SCAN);
  const stats = await mapWithConcurrency(batch.ids, CONCURRENCY, async id => {
    try {
      const delivery = await getRawTenantStub(env, id).getObsCoverage();
      const s = delivery.streams[stream];
      return { configured: delivery.pipelineConfigured[stream], ...s };
    } catch { return null; }
  });
  const read = stats.filter(s => s !== null);
  const sum = (key: "queueDepth" | "failedCount" | "droppedCount") => read.reduce((n, s) => n + s[key], 0);
  const oldest = read.flatMap(s => s.oldestQueuedAt == null ? [] : [s.oldestQueuedAt]);
  return {
    source: "iceberg", stream, tenantsTotal: batch.total, tenantsScanned: read.length,
    tenantsUnreadable: stats.length - read.length, configuredTenants: read.filter(s => s.configured).length,
    queueDepth: sum("queueDepth"), deliveryFailures: sum("failedCount"), deliveryDrops: sum("droppedCount"),
    oldestQueuedAt: oldest.length ? new Date(Math.min(...oldest)).toISOString() : null,
    note: "Delivered records only. Delivery diagnostics cover scanned tenants, with current queue and lifetime failures and drops for this stream. Iceberg may lag.",
  };
}

function label(value: unknown) {
  return capTranscriptText(String(value ?? ""), 200).text;
}

function issueRow(r: Record<string, unknown>) {
  const [tenant, agent, run, ...summary] = String(r.sample ?? "").split("/");
  const sample = capTranscriptText(summary.join("/"), 500);
  return {
    issueKey: label(r.issue_key), layer: label(r.layer), category: label(r.category), toolName: label(r.tool_name),
    errorCount: Number(r.error_count), recoveredCount: Number(r.recovered_count),
    affectedTenants: Number(r.affected_tenants), affectedUsers: Number(r.affected_users),
    firstSeen: r.first_seen, lastSeen: r.last_seen,
    sample: { tenantId: label(tenant), agentId: label(agent), runId: label(run) },
    sampleSummary: sample.text, summaryTruncated: sample.truncated,
  };
}

function callRow(r: Record<string, unknown>) {
  const summary = capTranscriptText(String(r.error_summary ?? ""), 500);
  return {
    time: r.ts, agentId: label(r.agent_id), callId: label(r.call_id), parentCallId: label(r.parent_call_id),
    kind: r.call_kind, attempt: r.attempt, retryOf: label(r.retry_of), tool: label(r.tool_name), model: label(r.model), durationMs: r.duration_ms,
    ok: r.ok, errorLayer: r.error_layer, errorCategory: r.error_category, errorCode: label(r.error_raw_code),
    errorSummary: summary.text, summaryTruncated: summary.truncated, costUsd: r.cost_usd, costStatus: r.cost_status,
  };
}

async function icebergPage(c: OpsContext, q: ParsedIssuesQuery, base: object, tenantId: string | undefined,
  runId: string | undefined, next: (offset: number) => string) {
  // Let executeBasinSql propagate analytics_backend_unavailable. Never mix live data into an Iceberg result.
  const rows = runId
    ? (await queryOpsCalls(c.env, q, tenantId!, runId)).map(callRow)
    : (await queryOpsIssues(c.env, q, tenantId)).map(issueRow);
  const coverage = await deliveryCoverage(c.env, tenantId, runId ? "calls" : "errors");
  const incomplete = coverage.configuredTenants < coverage.tenantsTotal || coverage.queueDepth > 0 || coverage.deliveryDrops > 0;
  let take = Math.min(q.limit, rows.length);
  for (;;) {
    const truncated = rows.length > take;
    const offsetLimited = truncated && q.offset + take > 10_000;
    const body = { ...base, coverage, incomplete, truncated, offsetLimited, offset: q.offset,
      countName: runId ? "callRecordsOnPage" : "issueGroupsOnPage", count: take, rows: rows.slice(0, take),
      nextCursor: truncated && !offsetLimited ? next(q.offset + take) : null };
    if (fits(body)) return c.json(body);
    if (take <= 1) throw apiError("payload_too_large", "Search row exceeds response budget");
    take >>= 1;
  }
}
