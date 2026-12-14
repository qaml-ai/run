import { Buffer } from "node:buffer";
import { apiError } from "./lib/error-codes.ts";
import { callTenantRpcOrPending, getTenantStub } from "./tenant-rpc.ts";
import { normalizeError, type ErrorLayer, type NormalizedCause } from "./observability/error-normalizer.ts";
import type { Env, RunStatus } from "./types.ts";

export const SUMMARY_MAX_ROWS = 20_000;
export const groupings = ["model", "agent", "configHash", "errorCode", "day"] as const;
export type RunsSummaryGroupBy = typeof groupings[number];
type Filters = {
  agent?: string;
  status?: string;
  model?: string;
  errorCode?: string;
  errorLayer?: ErrorLayer;
  errorCategory?: string;
  tool?: string;
  configHash?: string;
  definitionSlug?: string;
  since?: string | number;
  until?: string | number;
  limit?: number;
};
export type QueryRunsInput = Filters & { cursor?: string };
export type SummarizeRunsInput = Filters & { days?: number; groupBy?: RunsSummaryGroupBy };

type Cursor = { startedAt: number; runId: string };
type ParsedFilters = Omit<Filters, "status" | "since" | "until" | "limit"> & {
  status?: RunStatus[]; since?: number; until?: number; limit: number;
};
export type RunsListQuery = ParsedFilters & { cursor?: Cursor };
export type RunsSummaryQuery = ParsedFilters & { groupBy: RunsSummaryGroupBy; since: number; until: number };

type Usage = {
  costUsd: number; inputTokens: number; outputTokens: number; cacheReadTokens: number; cacheWriteTokens: number;
};
export type RunIndexItem = Usage & Cursor & {
  agentId: string; agentKey: string; agentDeleted: boolean; status: RunStatus;
  endedAt: number | null; durationMs: number | null; model: string; definitionSlug: string;
  configHash: string; billingMode: string; errorCode: string | null; providerError: string | null;
  error?: NormalizedCause | null;
  failedTools: string[];
  vmMs: number; agentMs: number; firstTokenMs: number | null; firstToolMs: number | null;
  toolCallCount: number; toolErrorCount: number; filesChangedCount: number;
};

export function normalizeIndexedRunError(
  status: RunStatus,
  errorCode: string | null,
  providerError: string | null,
): NormalizedCause | null {
  if (status !== "failed" && !errorCode && !providerError) return null;
  const inferred = normalizeError({ code: errorCode, providerError });
  if (inferred.layer === "api") {
    return normalizeError({ code: errorCode, providerError, source: "harness" });
  }
  return inferred;
}
export type RunsListResponse = { runs: RunIndexItem[]; nextCursor: string | null };
type Percentiles = { p50: number | null; p90: number | null };
export type SummaryEntry = Usage & {
  key: string; agentKey?: string; agentDeleted?: boolean;
  runs: number; completed: number; failed: number; cancelled: number; active: number; failureRate: number;
  toolCalls: number; toolErrors: number; durationMs: Percentiles; firstTokenMs: Percentiles;
};
export type RunsSummaryResponse = {
  window: { since: number; until: number };
  scannedWindow: { since: number; until: number };
  scannedRows: number;
  groupBy: RunsSummaryGroupBy; truncated: boolean;
  totals: SummaryEntry; groups: SummaryEntry[];
};

export function encodeRunsCursor({ startedAt, runId }: Cursor): string {
  return Buffer.from(JSON.stringify({ startedAt, runId })).toString("base64url");
}

export function decodeRunsCursor(value: string): Cursor {
  if (/^[\w-]+$/.test(value)) {
    try {
      const c = JSON.parse(Buffer.from(value, "base64url").toString());
      if (Number.isSafeInteger(c.startedAt) && c.startedAt >= 0 && typeof c.runId === "string" && c.runId &&
          Object.keys(c).length === 2) return c;
    } catch { /* invalid cursor */ }
  }
  throw apiError("invalid_request", "Invalid run cursor");
}

type Raw = Record<string, string | number | undefined>;
function invalid(field: string): never {
  throw apiError("invalid_request", `Invalid run query parameter: ${field}`);
}

function positive(value: string | number, max: number, field: string): number {
  if (!/^\d+$/.test(String(value)) || +value < 1 || +value > max) invalid(field);
  return +value;
}

function timestamp(value: string | number, field: string): number {
  const s = String(value);
  if (/^\d+$/.test(s) && +s <= 8.64e15) return +s;
  const date = /^\d{4}-\d\d-\d\d/.exec(s)?.[0];
  if (date && /^\d{4}-\d\d-\d\d(?:T\d\d:\d\d(?::\d\d(?:\.\d+)?)?(?:Z|[+-]\d\d:\d\d))?$/.test(s)
      && Number.isFinite(Date.parse(s)) && new Date(date).toISOString().startsWith(date)) return Date.parse(s);
  return invalid(field);
}

const statuses = new Set<RunStatus>(["queued", "running", "input_required", "completed", "failed", "cancelled"]);
function filters(raw: Raw, extra: string[]): ParsedFilters {
  const allowed = ["agent", "status", "model", "errorCode", "errorLayer", "errorCategory", "tool", "configHash", "definitionSlug", "since", "until", "limit", ...extra];
  for (const [key, value] of Object.entries(raw)) {
    if (!allowed.includes(key) || (typeof value === "string" && !value.trim())) invalid(key);
  }
  const status = raw.status === undefined ? undefined : String(raw.status).split(",") as RunStatus[];
  if (status?.some(s => !statuses.has(s))) invalid("status");
  const since = raw.since === undefined ? undefined : timestamp(raw.since, "since");
  const until = raw.until === undefined ? undefined : timestamp(raw.until, "until");
  if (since !== undefined && until !== undefined && since > until) invalid("since");
  const { agent, model, errorCode, errorLayer, errorCategory, tool, configHash, definitionSlug } = raw as Filters;
  if (errorLayer !== undefined && !["api", "admission", "model", "tool", "harness", "delivery"].includes(errorLayer)) {
    invalid("errorLayer");
  }
  return { agent, model, errorCode, errorLayer, errorCategory, tool, configHash, definitionSlug, status, since, until,
    limit: positive(raw.limit ?? 50, 200, "limit") };
}

export function parseRunsList(raw: Raw): RunsListQuery {
  return { ...filters(raw, ["cursor"]), cursor: raw.cursor === undefined ? undefined : decodeRunsCursor(String(raw.cursor)) };
}

export function parseRunsSummary(raw: Raw, now = Date.now()): RunsSummaryQuery {
  const q = filters(raw, ["days", "groupBy"]);
  const groupBy = (raw.groupBy ?? "model") as RunsSummaryGroupBy;
  if (!groupings.includes(groupBy)) invalid("groupBy");
  if (raw.days !== undefined && (q.since !== undefined || q.until !== undefined)) invalid("days");
  const until = q.until ?? now;
  const since = q.since ?? (q.until === undefined ? until - positive(raw.days ?? 30, 365, "days") * 86_400_000 : 0);
  if (since > until) invalid("since");
  return { ...q, groupBy, since, until };
}

export function queryRuns(env: Env, tenantId: string, raw: Raw) {
  const query = parseRunsList(raw);
  return callTenantRpcOrPending("queryRuns", () => getTenantStub(env, tenantId).queryRuns(query));
}

export function summarizeRuns(env: Env, tenantId: string, raw: Raw) {
  const query = parseRunsSummary(raw);
  return callTenantRpcOrPending("summarizeRuns", () => getTenantStub(env, tenantId).summarizeRuns(query));
}
