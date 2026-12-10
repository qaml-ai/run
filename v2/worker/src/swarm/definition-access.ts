/** Who may run swarm workers from a definition (swarm/service.ts preflight; importable without Worker bindings). */
import { assertTenantScope } from "../auth.ts";
import { attachesCredential, normalizeCredentialAttachments } from "../credentials/native.ts";
import { CREDENTIAL_SCOPES } from "../lib/scopes.ts";
import { ApiError, extractApiError, type AuthContext } from "../types.ts";

/**
 * Workers made from a definition wield its native credentials (child-runner.ts `childEgressSecrets`) with prompts,
 * and on REST instructions and builtins, the caller chooses. So running them takes what attaching a credential takes
 * (`PUT /v2/definitions`, `PUT /v2/agents`): a tenant key with `credential:read` or `credential:write`; never an OAuth
 * session (a connected app, as Hosted MCP's upsert_agent refuses), a team member's key (credentials are withheld from
 * it) or a narrower scoped key. Refused with 403 before anything is written.
 */
export function assertMayRunDefinitionWorkers(auth: AuthContext, definition: string, definitionConfig: { credentials?: unknown }): void {
  if (!attachesCredential(normalizeCredentialAttachments(definitionConfig.credentials, "definition.credentials"))) return;
  if (auth.kind === "oauth") {
    throw new ApiError(403, "forbidden", `Definition '${definition}' attaches credentials: OAuth sessions cannot run workers from it (use an API key with a credential scope)`);
  }
  try {
    assertTenantScope(auth, CREDENTIAL_SCOPES, { disallowOAuth: true });
  } catch (err) {
    if (extractApiError(err)?.status !== 403) throw err;
    throw new ApiError(403, "forbidden", `Definition '${definition}' attaches credentials: running workers from it needs the credential:read or credential:write scope`);
  }
}

