/** TenantDO checks attachment permissions and camelFS looks up records. Keep these imports
 * independent of native.ts so those paths don't load AWS role creation and signing. */
import { assertScope, CREDENTIAL_SCOPES } from "../lib/scopes.ts";
import type { AgentUpsertInput, AuthContext } from "../types.ts";

export const NS_CREDENTIAL = "v2.credential";
export const NS_CREDENTIAL_KEY = "v2.credential_key";
export const NS_CREDENTIAL_TOMBSTONE = "v2.credential_tombstone";
export const NS_CREDENTIAL_AUDIT = "v2.credential_audit";

export function referencesMcpCredential(input: AgentUpsertInput): boolean {
  return Boolean(input.mcpServers?.some(s => s?.auth?.type === "credential"));
}

/** OAuth read is metadata only. Keep the existing API-key attachment grant. */
export function assertCredentialConfig(auth: AuthContext, input: AgentUpsertInput, definition?: string): void {
  if (input.credentials === undefined && !referencesMcpCredential(input)) return;
  if (auth.kind === "oauth") {
    assertScope(auth, "credential:write", definition
      ? `Definition '${definition}' attaches credentials: request credential:write`
      : "OAuth sessions cannot manage native credentials without credential:write");
  } else {
    assertScope(auth, CREDENTIAL_SCOPES);
  }
}
