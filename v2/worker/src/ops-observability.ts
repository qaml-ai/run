/** OPS-1. Live, audited searches. The caller is behind registerOpsRoutes' admin middleware. */
import { Buffer } from "node:buffer";
import type { Context } from "hono";
import { getAgentStub } from "./agent/shared.ts";
import { sha256Hex } from "./crypto.ts";
import { apiError, mapWithConcurrency } from "./lib/reliable.ts";
import { intParam, OPS_ID_RE, redactTranscriptText, UNTRUSTED_NOTICE } from "./ops-transcripts.ts";
import { parseRunsList } from "./runs-observability.ts";
import { getTenantStub } from "./tenant-rpc.ts";
import type { OpsRunKey, scanOpsRuns } from "./tenant/runs-index.ts";
import { CONSOLE_ACCOUNTS_DO_NAME } from "./tenant/shared.ts";
import type { Env } from "./types.ts";

type Run = ReturnType<typeof scanOpsRuns>["runs"][number];
type Cursor = { start: string; after?: OpsRunKey; offset: number; until: number; hash: string };
const DAY = 86_400_000;
const TENANTS_PER_SCAN = 32;
const HISTORIES_PER_SCAN = 64;

function invalid(): never { throw apiError("invalid_request", "Invalid observability filters, window or cursor"); }

function decode(raw: string): Cursor {
  if (raw.length > 1000 || !/^[\w-]+$/.test(raw)) invalid();
  try {
    const c = JSON.parse(Buffer.from(raw, "base64url").toString());
    const id = (v: unknown) => typeof v === "string" && OPS_ID_RE.test(v);
    if (Number.isSafeInteger(c.until) && c.until >= 0 && c.until <= 8.64e15 &&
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

export async function opsSearch(c: Context<{ Bindings: Env }>, failures: boolean) {
  const raw = c.req.query();
  const reason = raw.reason?.trim();
  if (!reason) throw apiError("reason_required", "Give a reason for the search");
  if (reason.length > 500) invalid();
  const auditView = !failures && raw.view === "audit";
  const allowed = ["reason", "limit", ...(auditView ? ["view"] : [
    "since", "until", "model", "tenantId", "agentId", "cursor", ...(failures ? ["tool", "exitCode"] : ["status", "errorCode", "view"]),
  ])];
  for (const [k, v] of Object.entries(raw)) {
    if (!allowed.includes(k) || !v?.trim() || (k !== "reason" && k !== "cursor" && v.length > 200)) invalid();
  }
  const limit = intParam(raw.limit, "limit", 50, 1, 100);
  const { tenantId, agentId, model, status, errorCode, tool } = raw;
  if ((tenantId && !OPS_ID_RE.test(tenantId)) || (agentId && !OPS_ID_RE.test(agentId)) ||
      (raw.view && !auditView && raw.view !== "runs") || status?.includes(",")) invalid();
  const exitCode = raw.exitCode === undefined ? undefined : Number(raw.exitCode);
  if (exitCode !== undefined && !Number.isSafeInteger(exitCode)) invalid();
  const cursor = raw.cursor ? decode(raw.cursor) : null;
  const window = parseRunsList({ since: raw.since, until: raw.until, status });
  const until = window.until ?? cursor?.until ?? Date.now();
  const since = window.since ?? Math.max(0, until - DAY);
  if (since < 0 || since > until || until - since > 7 * DAY) invalid();
  const filters = { tenantId, agentId, model, status, errorCode, tool, exitCode };
  const action = auditView ? "observability_audit" : failures ? "failed_tool_calls" : "runs_search";
  const scope = auditView ? { view: "audit" } : { since, until, filters };
  const hash = (await sha256Hex(JSON.stringify({ action, scope }))).slice(0, 24);
  if (cursor && cursor.hash !== hash) invalid();
  const { start = "", after, offset = 0 } = cursor ?? {};
  const actor = (c.req.header("x-ops-viewer")?.trim() || "operator").slice(0, 200);
  const directory = getTenantStub(c.env, CONSOLE_ACCOUNTS_DO_NAME);
  const detail = JSON.stringify({ start, after, offset, limit, ...scope });
  const { at } = await directory.recordOpsRead({ action, field: "observability", actor, reason, detail })
    .catch(() => { throw apiError("analytics_unavailable", "Cannot record search audit"); });
  const base = { audit: { at: new Date(at).toISOString(), actor, reason }, scope, limit, notice: UNTRUSTED_NOTICE };
  if (auditView) {
    const entries = await directory.listOpsAudit(limit + 1);
    const body = { ...base, rows: entries.slice(0, limit), truncated: entries.length > limit };
    while (!fits(body) && body.rows.length) {
      body.rows.length >>= 1;
      body.truncated = true;
    }
    return c.json(body);
  }

  const batch = tenantId ? { ids: [tenantId], total: 1, next: undefined } : await directory.listOpsSearchTenants(start, TENANTS_PER_SCAN);
  const pages = await mapWithConcurrency(batch.ids, 8, async id => {
    try {
      return await getTenantStub(c.env, id).scanOpsRuns({ since, until, agentId, model, status, errorCode, failures, after });
    } catch { return null; }
  });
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
  // The same model often occurs on thousands of runs. Only scrub labels we will send.
  for (const run of runs.slice(failures ? 0 : offset, failures ? runs.length : offset + limit)) {
    run.model = redactTranscriptText(run.model);
  }
  const history = failures ? await failedCalls(c.env, runs, tool, exitCode) : null;
  const rows = history?.rows ?? runs;
  const admissionEventsByKind: Record<string, number> = Object.create(null);
  for (const page of scanned) for (const { kind, events } of page.admission?.counts ?? []) {
    admissionEventsByKind[kind] = (admissionEventsByKind[kind] ?? 0) + events;
  }
  const counts = (field: "status" | "errorCode") => {
    const values: Record<string, number> = Object.create(null);
    for (const run of runs) {
      const value = run[field];
      if (value) values[value] = (values[value] ?? 0) + 1;
    }
    return values;
  };
  const runsByStatus = counts("status");
  const codes = Object.entries(counts("errorCode")).sort((a, b) => b[1] - a[1]);
  const admissionRetentionLimitedTenants = scanned.filter(p => p.admission?.incomplete).length;
  const coverage = {
    tenantsTotal: batch.total, tenantsScanned: scanned.length, tenantsUnreadable: pages.length - scanned.length,
    indexRowsScanned: scanned.reduce((n, p) => n + p.scanned, 0), start, after, through: boundary,
    ...(history ? history.coverage : { admissionRetentionLimitedTenants }),
    note: "Live run starts (ms), no index expiry or historical backfill. Reports may lag. Deleted agents remain indexed. " +
      (failures ? "History excludes deleted agents and batch followers. Missing output uses run start."
        : "Admission events are best effort, latest 50k/30 days per tenant. Only window, tenant, agent and error code apply. Counted on first scan of each tenant batch."),
  };
  const next = (start: string, after?: OpsRunKey, offset = 0) =>
    Buffer.from(JSON.stringify({ hash, until, start, after, offset })).toString("base64url");
  const nextScan = boundary ? next(start, boundary) : batch.next ? next(batch.next) : null;
  const incomplete = !!(start || after || nextScan || coverage.tenantsUnreadable || history?.incomplete || admissionRetentionLimitedTenants);
  const groups = history ? history.clusters.length : codes.length;
  let take = Math.min(limit, Math.max(0, rows.length - offset));
  let show = Math.min(50, groups);
  for (;;) {
    const moreRows = offset + take < rows.length;
    const body = { ...base, coverage, incomplete, offset,
      ...(history ? { failedCalls: rows.length, clusterCount: groups, clusters: history.clusters.slice(0, show) }
        : { matchedRuns: runs.length, runsByStatus, errorCodeCount: groups, runsByErrorCode: Object.fromEntries(codes.slice(0, show)),
          admissionEventsByKind: after ? null : admissionEventsByKind }),
      groupsTruncated: show < groups, truncated: incomplete || show < groups || moreRows, nextScanCursor: nextScan,
      rows: rows.slice(offset, offset + take), nextCursor: moreRows ? next(start, after, offset + take) : nextScan };
    if (fits(body)) return c.json(body);
    if (show > 1 && (show >= take || take <= 1)) show >>= 1;
    else if (take > 1) take >>= 1;
    else if (show) show = 0;
    else throw apiError("payload_too_large", "Search row exceeds response budget");
  }
}
