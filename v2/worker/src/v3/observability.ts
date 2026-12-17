import { apiError } from "../lib/error-codes.ts";
import type { V3Operation } from "../v3-routes.ts";
import { storedErrorCode } from "./model.ts";
import { project } from "./wire.ts";

// Leave validation, inclusive time bounds, opaque cursors and alias resolution to v2.
export function observabilityQuery(op: V3Operation, q: URLSearchParams) {
  function rename(from: string, to: string) {
    const value = q.get(from);
    if (value === null) return;
    if (q.has(to)) throw apiError("invalid_request", `Conflicting filters: ${from} and ${to}`);
    q.set(to, value);
    q.delete(from);
  }
  if (op === "list_people") {
    const seen = q.get("seen") ?? "last";
    if (seen !== "first" && seen !== "last") throw apiError("invalid_request", "Expected seen=first or seen=last");
    q.delete("seen");
    rename("since", seen + "SeenSince");
    rename("until", seen + "SeenUntil");
    return;
  }
  const admission = op === "list_admission_events" || op === "summarize_admission";
  if (!admission && op !== "list_customer_events" && op !== "list_goals") return;
  if (q.has("agent")) throw apiError("invalid_request", "Filter by session ID or key using session");
  rename("session", "agent");
  if (op === "list_customer_events") rename("personId", "userId");
  if (!admission) return;
  const kind = q.get("kind");
  if (kind) q.set("kind", kind.split(",").map(k => k === "session_busy" ? "agent_busy" : k).join(","));
  if (q.get("origin") === "session") q.set("origin", "agent");
  if (q.get("groupBy") === "agent") throw apiError("invalid_request", "Use groupBy=session");
  if (q.get("groupBy") === "session") q.set("groupBy", "agent");
  const code = q.get("errorCode");
  if (code) q.set("errorCode", storedErrorCode(code));
}

type Row = Record<string, unknown>;
const person = ({ userId, ...row }: Row) => ({ ...row, id: userId });
const kind = (value: unknown) => value === "agent_busy" ? "session_busy" : value;

// Translate event rows and their echoed filters only. Customer properties and goal
// matcher values may contain any of these names and must round-trip unchanged.
function event({ userId, ...row }: Row) {
  if (userId !== undefined) row.personId = userId;
  if (row.origin === "agent") row.origin = "session";
  if (row.entryKind === "agent") row.entryKind = "session";
  if ("kind" in row) row.kind = Array.isArray(row.kind) ? row.kind.map(kind) : kind(row.kind);
  return project(row);
}

export function observabilityView(op: V3Operation, data: Row): object {
  if (op === "get_person") return person(data);
  if (op === "list_people") {
    const { users, ...page } = data;
    return { ...page, people: (users as Row[]).map(person) };
  }
  if (op === "get_goal") return project(data);
  if (op === "list_goals") return { ...data, goals: (data.goals as Row[]).map(goal => project(goal)) };
  if (op === "list_customer_events" || op === "list_admission_events" || op === "summarize_admission") {
    const scope = data.scope as Row;
    const view = { ...data, scope: { ...scope, filters: event(scope.filters as Row) } };
    if (op !== "summarize_admission") return { ...view, events: (data.events as Row[]).map(event) };
    if (data.groupBy === "kind") {
      return { ...view, groups: (data.groups as Row[]).map(group => ({ ...group, key: kind(group.key) })) };
    }
    return data.groupBy === "agent"
      ? { ...view, groupBy: "session", scope: { ...view.scope, groupBy: "session" } }
      : view;
  }
  return data;
}
