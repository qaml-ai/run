import { apiError } from "./lib/reliable.ts";
import { normalizeHostedOrigin } from "../../shared/public-hosts.ts";
import { callTenantRpcOrPending, getTenantStub } from "./tenant-rpc.ts";
import type { Env } from "./types.ts";

export const admissionKinds = ["concurrency_refused", "rate_limited", "queue_full", "queued", "dequeued", "queue_expired", "browser_limit", "agent_busy", "quota_refused"] as const;
export type AdmissionKind = typeof admissionKinds[number];
export const admissionOrigins = ["api", "mcp", "compat", "channel", "schedule", "swarm", "workflow", "internal", "agent"] as const;
export type AdmissionOrigin = typeof admissionOrigins[number];
export interface AdmissionEvent {
  id: number;
  at: number;
  tenantId: string;
  kind: AdmissionKind;
  origin: AdmissionOrigin;
  actor?: string;
  userId?: string;
  agentId?: string;
  runId?: string;
  errorCode?: string;
  detail?: string;
  limitValue?: number;
  observedValue?: number;
  waitMs?: number;
  entryKind?: "agent" | "stateless";
  queuePosition?: number;
  retryAfterMs?: number;
}
export type AdmissionInput = Omit<AdmissionEvent, "id" | "tenantId" | "at" | "origin" | "userId"> & { origin?: AdmissionOrigin };

// Keep detail limited to fixed operational labels, separate from the run actor.
const details = new Set(["at_capacity", "queued_ahead", "runs", "api", "mcp", "rate_limited", "proactive_limit",
  "tenant_chromium_limit", "agent_browser_limit", "browser_use_limit", "history_import", "agent_config",
  "coding_task", "compaction", "orphan", "concurrency", "rate_limit"]);
export function normalizeAdmissionEvent(input: AdmissionInput): AdmissionInput & { origin: AdmissionOrigin } {
  return { ...input, origin: input.origin && admissionOrigins.includes(input.origin) ? input.origin : "api",
    detail: input.detail && details.has(input.detail) ? input.detail : undefined };
}
export type AdmissionPage = ReturnType<typeof admissionMetadata> & {
  events: (AdmissionEvent & { consoleUrl?: string })[]; nextCursor: string | null;
};
export type AdmissionQuery = {
  kind?: string; agent?: string; actor?: string; origin?: AdmissionOrigin; since?: string | number; until?: string | number;
  limit?: number; errorCode?: string; cursor?: string;
};
export type AdmissionSummaryQuery = Omit<AdmissionQuery, "cursor" | "errorCode"> & { days?: number; groupBy?: "kind" | "agent" | "day" };
export type AdmissionCounts = {
  events: number; refused: number; queued: number; expired: number;
  avgWaitMs: number | null; p90WaitMs: number | null; maxWaitMs: number | null;
};
export type AdmissionSummary = ReturnType<typeof admissionMetadata> & {
  window: { since: number; until: number }; groupBy: "kind" | "agent" | "day"; truncated: boolean;
  totals: AdmissionCounts; groups: Array<AdmissionCounts & { key: string; consoleUrl?: string }>;
};

export function forwardAdmission(host: { ctx: Pick<ExecutionContext, "waitUntil">; env: Env }, tenantId: string, input: AdmissionInput) {
  try {
    // Includes missing RPC methods during deferred updates.
    host.ctx.waitUntil(getTenantStub(host.env, tenantId).recordAdmissionEvent(input).catch(() => {}));
  } catch { /* Telemetry must never replace the refusal. */ }
}

export function admissionCursor({ at, id }: { at: number; id: number }) {
  return btoa(JSON.stringify({ at, id })).replaceAll("+", "-").replaceAll("/", "_").replace(/=+$/, "");
}

function invalid(field: string): never { throw apiError("invalid_request", "Invalid admission parameter " + field); }

export function decodeAdmissionCursor(value: string): { at: number; id: number } {
  try {
    const pair = JSON.parse(atob(value.replaceAll("-", "+").replaceAll("_", "/")));
    if (Number.isSafeInteger(pair.at) && pair.at >= 0 && Number.isSafeInteger(pair.id) && pair.id > 0 &&
        admissionCursor(pair) === value) return pair;
  } catch { /* Invalid cursor. */ }
  return invalid("cursor");
}

function timestamp(value: string | number | undefined, fallback: number) {
  if (value === undefined) return fallback;
  const s = String(value);
  const ms = /^\d+$/.test(s) ? Number(s) : /^\d{4}-\d\d-\d\d(?:T\d\d:\d\d(?::\d\d(?:\.\d+)?)?(?:Z|[+-]\d\d:\d\d))?$/.test(s)
    ? Date.parse(s) : NaN;
  if (!Number.isSafeInteger(ms) || ms < 0 || ms > 8640000000000000) invalid("timestamp");
  if (s.includes("-") && new Date(s.slice(0, 10)).toISOString().slice(0, 10) !== s.slice(0, 10)) invalid("timestamp");
  return ms;
}

export function admissionParams(raw: Record<string, string | number | undefined>, summary: boolean) {
  const allowed = ["agent", "actor", "kind", "origin", "limit", "since", "until", ...(summary ? ["days", "groupBy"] : ["cursor", "errorCode"])];
  for (const [k, v] of Object.entries(raw)) {
    if (!allowed.includes(k) || (v !== undefined && !String(v).trim())) invalid(k);
  }
  const integer = (k: string, fallback: number, max: number) => {
    const n = raw[k] ?? fallback;
    if (!/^\d+$/.test(String(n)) || +n < 1 || +n > max) invalid(k);
    return +n;
  };
  const q = raw as AdmissionQuery & AdmissionSummaryQuery;
  const kinds = q.kind?.split(",") as AdmissionKind[] | undefined;
  if (kinds?.some(k => !admissionKinds.includes(k))) invalid("kind");
  if (q.origin && !admissionOrigins.includes(q.origin)) invalid("origin");
  if (q.errorCode && !/^[a-z][a-z0-9_]*$/.test(q.errorCode)) invalid("errorCode");
  const groupBy = q.groupBy ?? "kind";
  if (!["kind", "agent", "day"].includes(groupBy)) invalid("groupBy");
  const days = integer("days", 30, 90);
  const until = timestamp(q.until, Date.now());
  const since = timestamp(q.since, summary ? Math.max(0, until - days * 86400000) : 0);
  if (since > until) invalid("since");
  return { since, until, groupBy, kinds: [...new Set(kinds)], limit: integer("limit", 50, 200),
    origin: q.origin, agent: q.agent, actor: q.actor?.trim(), errorCode: q.errorCode, cursor: q.cursor ? decodeAdmissionCursor(q.cursor) : undefined };
}
export type AdmissionParams = ReturnType<typeof admissionParams>;

function admissionMetadata(tenantId: string, q: AdmissionParams, first: number | undefined, last: number | undefined,
  count: number, cut: boolean, summary: boolean) {
  const { agent, origin, kinds, errorCode, groupBy, since, until } = q;
  return {
    countName: "admission_events" as const, count, cut,
    scope: {
      tenantId, since: new Date(since).toISOString(), until: new Date(until + 1).toJSON(), halfOpen: true as const,
      filters: { agent, actor: q.actor, origin, kind: kinds.length ? kinds : undefined, errorCode },
      groupBy: summary ? groupBy : undefined,
    },
    coverage: {
      source: "admission_events" as const, sampled: false as const, truncated: cut, costs: null,
      dataStartAt: first == null ? null : new Date(first).toISOString(),
      freshnessLagMs: last == null ? null : Math.max(0, Date.now() - last),
    },
  };
}

export async function queryAdmissionEvents(env: Env, tenantId: string, q: AdmissionParams, origin: string): Promise<AdmissionPage> {
  const { events, nextCursor, first, last } = await callTenantRpcOrPending("queryAdmissionEvents",
    () => getTenantStub(env, tenantId).queryAdmissionEvents(q));
  const agents = normalizeHostedOrigin(origin, env) + "/console/agents/";
  return {
    ...admissionMetadata(tenantId, q, first, last, events.length, !!nextCursor, false), nextCursor,
    events: events.map(e => e.agentId ? {
      ...e, consoleUrl: agents + encodeURIComponent(e.agentId) + (e.runId ? "/runs?run=" + encodeURIComponent(e.runId) : ""),
    } : e),
  };
}

export async function summarizeAdmissionEvents(env: Env, tenantId: string, q: AdmissionParams, origin: string): Promise<AdmissionSummary> {
  const { first, last, ...result } = await callTenantRpcOrPending("summarizeAdmissionEvents",
    () => getTenantStub(env, tenantId).summarizeAdmissionEvents(q));
  const agents = normalizeHostedOrigin(origin, env) + "/console/agents/";
  return {
    ...result, ...admissionMetadata(tenantId, q, first, last, result.totals.events, result.truncated, true),
    groups: result.groups.map(g => q.groupBy === "agent" && g.key ? { ...g, consoleUrl: agents + encodeURIComponent(g.key) } : g),
  };
}
