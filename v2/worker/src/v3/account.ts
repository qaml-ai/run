import { apiError } from "../lib/error-codes.ts";
import type { V3Operation } from "../v3-routes.ts";
import { project } from "./wire.ts";

export function accountQuery(op: V3Operation, q: URLSearchParams) {
  if (op !== "get_usage") return;
  if (q.has("agent") || (q.has("by") && q.get("by") !== "session")) {
    throw apiError("invalid_request", "Use session or by=session for usage");
  }
  if (q.has("by")) q.set("by", "agent");
  if (q.has("session")) {
    q.set("agent", q.get("session")!);
    q.delete("session");
  }
}

function rows(items: unknown) {
  return Array.isArray(items) ? items.map(row => project(row)) : items;
}

function totals(value: unknown) {
  return value && typeof value === "object" ? project(value) : value;
}

export function accountView(op: V3Operation, data: Record<string, unknown>): object {
  switch (op) {
    case "get_me": {
      const { busyAgents, ...me } = data;
      return { ...me, busySessions: busyAgents };
    }
    case "get_limits":
      // Billing counts the same live leases and queue as /me, with null for an unlimited account.
      return { tier: data.tier, rateLimitRpm: data.rateLimitRpm, concurrentSessions: data.busyAgents };
    case "get_billing": {
      const { busyAgents, recent, ...summary } = data;
      return { ...project(summary), busySessions: busyAgents, concurrentSessions: busyAgents, recent: rows(recent) };
    }
    case "get_usage": {
      const { agents, otherAgents, unattributed, days, ...rest } = data;
      return {
        ...rest, days: rows(days),
        ...(Array.isArray(agents) && {
          sessions: agents.map(row => ({ ...project(row), models: rows(row.models) })),
          otherSessions: totals(otherAgents), unattributed: totals(unattributed),
        }),
      };
    }
    case "list_experiments": return { ...data, experiments: rows(data.experiments) };
    case "get_experiment": return project(data);
    default: return data;
  }
}
