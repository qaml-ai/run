import { request } from "../adapter-request";
import type { UsageQuery } from "../adapter";
import type { UsageBySession, UsageResponse } from "../../usage-export";
import type * as Wire from "./wire";

// Its own path builder: importing the shared paths module would split it into a chunk of its own.
const usagePath = (fields: Record<string, string | number>) => "/v3/usage?" + new URLSearchParams(Object.entries(fields).map(([k, x]) => [k, String(x)]));

// Read only by the Usage tab's export, so it loads on first use and stays out of the entry chunk.
async function readDetail<T>(path: string, signal?: AbortSignal): Promise<T> {
  const { scope, coverage, nextCursor, ...row } = await request<T & Wire.ReadMetadata>(path, signal);
  return row as T;
}

export function getUsage(query: UsageQuery & { by: "session" }, signal?: AbortSignal): Promise<UsageResponse & UsageBySession>;
export function getUsage(query: UsageQuery, signal?: AbortSignal): Promise<UsageResponse>;
export async function getUsage({ days, by }: UsageQuery, signal?: AbortSignal) {
  if (!by) return readDetail<UsageResponse>(usagePath({ days }), signal);
  const path = usagePath({ days, by, limit: 1000 });
  const data = await request<Wire.UsageBySessionResponse>(path, signal);
  return {
    days: data.days, otherSessions: data.otherSessions, unattributed: data.unattributed,
    // The usage ledger calls this field deleted on both versions of the API.
    sessions: data.sessions.map(({ deleted, ...row }) => ({
      ...row, ...(deleted !== undefined && { sessionDeleted: deleted }),
    })),
  };
}

