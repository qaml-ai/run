import { setAgentIndexSource } from "../agent-index";
import type { UsageBySession, UsageResponse } from "../usage-export";
import type { ConsoleApi, UsageQuery } from "./adapter";
import { v2Api } from "./v2/adapter";
import { v3Api, v3Columns } from "./v3/adapter";
import { sessionIndexSource } from "./v3/session-index";
import { USE_V3 } from "./version";

export function selectApi(useV3 = USE_V3) {
  setAgentIndexSource(useV3 ? sessionIndexSource : undefined);
  return clientFor(useV3);
}

function clientFor(useV3: boolean) {
  const api: ConsoleApi = useV3 ? v3Api : v2Api;
  const columns = useV3 ? v3Columns : { agent: "definition_slug", sessionId: "agent_id", activeMs: "agent_ms" };
  return { api, columns };
}

// The shell already selected its index in index-source.ts. Loading a picker must not change it.
export const { api, columns } = clientFor(USE_V3);

// Only the Usage tab's export reads this, so each version's reader loads on first use, outside the entry chunk.
export async function getUsage(query: UsageQuery & { by: "session" }, signal?: AbortSignal): Promise<UsageResponse & UsageBySession>;
export async function getUsage(query: UsageQuery, signal?: AbortSignal): Promise<UsageResponse>;
export async function getUsage(query: UsageQuery, signal?: AbortSignal) {
  const { getUsage: read } = await (columns.agent === "agent" ? import("./v3/usage") : import("./v2/usage"));
  return read(query as UsageQuery & { by: "session" }, signal);
}
