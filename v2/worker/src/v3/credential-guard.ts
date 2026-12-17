import { apiError } from "../lib/error-codes.ts";
import type { AgentConfig, AgentUpsertInput } from "../types.ts";

// Check the actual snapshot inside the DO. A Worker-side preflight alone could race
// another writer attaching a credential between lookup and copy, replace or delete.
export function assertNoStoredCredentials(config: AgentConfig | AgentUpsertInput) {
  if (config.credentials?.length || ("egressSecrets" in config && config.egressSecrets?.length) ||
      config.mcpServers?.some(s => s?.auth?.type === "credential" || s?.vaultOAuth || s?.vaultWag)) {
    throw apiError("forbidden", "Managing a configuration with credentials requires credential:write");
  }
}
