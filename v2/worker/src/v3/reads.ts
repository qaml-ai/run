import type { Context } from "hono";
import { v3Routes, type V3Operation } from "../v3-routes.ts";

type Row = Record<string, unknown>;

// Only echo selectors used by the handler. Never reflect arbitrary query strings (including tokens).
const selectors: Partial<Record<V3Operation, string[]>> = {
  list_workflows: ["status", "limit"],
  get_workflow_entry: ["cursor", "waitSeconds"],
  list_models: ["provider", "available", "include", "q", "reasoning", "detail", "keyScope", "limit"],
  get_model: ["keyScope"],
  list_goals: ["session", "enabled"],
  get_usage: ["days", "by", "session", "limit"],
  get_billing: ["detail", "limit"],
  list_events: ["runId", "after"],
  get_replay: ["results", "resultsLimit", "resultsCursor"],
  get_history: ["before", "after", "limit"],
  get_session_run: ["by", "include", "responseOffset"],
  get_run: ["include", "responseOffset"],
  list_calls: ["responseOffset"],
  list_session_calls: ["responseOffset"],
  get_run_artifacts: ["kind", "branch", "base", "mountPath", "offset", "limit"],
  get_session_run_artifacts: ["kind", "branch", "base", "mountPath", "offset", "limit"],
};

function continuation(op: V3Operation, req: Context["req"], data: Row) {
  if (op === "get_workflow_entry" && data.moreEvents) return data.cursor;
  if ("nextCursor" in data) return data.nextCursor ?? null;
  if ("nextBefore" in data) return data.nextBefore;
  // Forward pages have a resume sequence even on an empty poll. Only a full window
  // can continue. The native nextAfter remains available for tailing in either case.
  if (op === "get_history" || op === "list_events") {
    const limit = op === "get_history" ? Math.min(500, Math.max(1, Math.floor(Number(req.query("limit") || 50)))) : 500;
    const page = data.messages ?? data.events;
    return Array.isArray(page) && page.length >= limit ? data.nextAfter : null;
  }
  return data.nextResponseOffset ?? data.nextOffset ?? null;
}

export function readMetadata(op: V3Operation, req: Context["req"], value: object) {
  const data = value as Row;
  const next = continuation(op, req, data);
  const resource = v3Routes[op][1];
  const filters = { ...req.param() };
  for (const name of selectors[op] ?? []) {
    const field = req.query(name);
    if (field !== undefined) filters[name] = field;
  }
  return {
    ...data,
    scope: data.scope ?? { resource, filters },
    coverage: data.coverage ?? {
      source: op === "get_workflow_entry" || resource.includes(":session") || resource.includes(":runId") ? "session" : "tenant",
      sampled: false,
      truncated: !!(data.truncated || data.cut || data.otherSessions || next != null),
      ...(op === "list_session_runs" && { note: "Open runs and up to 64 recent settled runs." }),
    },
    nextCursor: next == null ? null : String(next),
  };
}

// The first v3 release accepts userId. Keep that spelling and its filters working.
export function personFilters(filters: Record<string, string | undefined>) {
  const byPerson = filters.groupBy === "personId";
  if (byPerson) filters.groupBy = "userId";
  for (const suffix of ["Id", "FirstSeenSince", "FirstSeenUntil"]) {
    const key = "person" + suffix;
    if (filters[key] === undefined) continue;
    const stored = "user" + suffix;
    if (filters[stored] !== undefined && filters[stored] !== filters[key]) return null;
    filters[stored] = filters[key];
    delete filters[key];
  }
  return byPerson;
}
