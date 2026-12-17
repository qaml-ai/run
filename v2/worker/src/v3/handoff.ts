import { getAgentStub } from "../agent/shared.ts";
import { isMissingRpcMethod } from "../tenant-rpc.ts";
import type { Env } from "../types.ts";

export type Receipt = { tool: string; callId: string; at: number };

// Read only the runs in the authorized response. The tenant outbox may not have drained yet.
export async function handoffs(env: Env, session: string, data: Record<string, unknown>) {
  const rows = Array.isArray(data.runs) ? data.runs : [data.run ?? data.lastRun ?? data];
  const ids = rows.filter(row => row?.agentId === session && row.endedAt != null).map(row => row.id);
  const receipts = new Map<string, Receipt>();
  if (ids.length) {
    try {
      for (const row of await getAgentStub(env, session).getV3Handoffs(ids)) {
        receipts.set(row.id, JSON.parse(row.handoff_json));
      }
    } catch (err) {
      if (!isMissingRpcMethod(err, "getV3Handoffs")) throw err;
    }
  }
  return receipts;
}
