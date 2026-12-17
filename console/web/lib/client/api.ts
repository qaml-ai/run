import { setAgentIndexSource } from "../agent-index";
import type { ConsoleApi } from "./adapter";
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
