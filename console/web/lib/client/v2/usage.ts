import { request } from "../adapter-request";
import type { UsageQuery } from "../adapter";
import type { UsageBySession, UsageResponse } from "../../usage-export";
import type * as Wire from "./wire";

// Its own path builder: importing the shared paths module would split it into a chunk of its own.
const usagePath = (fields: Record<string, string | number>) => "/v2/usage?" + new URLSearchParams(Object.entries(fields).map(([k, x]) => [k, String(x)]));

// Read only by the Usage tab's export, so it loads on first use and stays out of the entry chunk.
export function getUsage(query: UsageQuery & { by: "session" }, signal?: AbortSignal): Promise<UsageResponse & UsageBySession>;
export function getUsage(query: UsageQuery, signal?: AbortSignal): Promise<UsageResponse>;
export async function getUsage({ days, by }: UsageQuery, signal?: AbortSignal) {
  if (!by) {
    const data = await request<Wire.Usage>(usagePath({ days }), signal);
    return { days: data.days.map(usageFields) };
  }
  const path = usagePath({ days, by: "agent", limit: 1000 });
  const data = await request<Wire.AgentUsage>(path, signal);
  return {
    days: data.days.map(usageFields),
    sessions: data.agents.map(({ agentId, agentKey, deleted, models, ...row }) => ({
      ...usageFields(row), sessionId: agentId, sessionKey: agentKey,
      ...(deleted !== undefined && { sessionDeleted: deleted }), models: models.map(usageFields),
    })),
    otherSessions: data.otherAgents && usageFields(data.otherAgents),
    unattributed: usageFields(data.unattributed),
  };
}

function usageFields<T extends { agentMs?: number }>({ agentMs, ...row }: T) {
  return { ...row, ...(agentMs !== undefined && { activeMs: agentMs }) };
}

