/**
 * Who may use the account's stored credentials as GitHub repository tokens (`githubRepos[].credential`, Hosted MCP's
 * `delegate_task`): checked before any credential is read, so a caller who may not learns nothing about which exist.
 */
import { assertScope, CREDENTIAL_SCOPES } from "../lib/scopes.ts";
import { teamRpc } from "../teams.ts";
import type { getTenantStub } from "../tenant-rpc.ts";
import { ApiError, type AuthContext, type Env } from "../types.ts";
import { findCredentials } from "./native.ts";

type TenantStub = ReturnType<typeof getTenantStub>;

/**
 * Whether the caller may use the account's stored credentials (as GitHub tokens), checked before any is read. API
 * keys need `credential:read` or `credential:write`, as attaching one does (a team member's session key holds
 * neither). A connected app's OAuth grant may only when it is a team admin's; a grant without an account is from
 * before teams, the founder's. Checked whenever the grant names an account, flag or not (a `TEAMS_ENABLED` rollback
 * leaves members' grants in place); a TenantDO on older code is `503 do_update_pending`, never a skipped check.
 */
export async function assertMayUseStoredCredentials(tenantStub: Pick<TenantStub, "oauthGrantMayUseCredentials">, auth: AuthContext): Promise<void> {
  if (auth.kind !== "oauth") {
    assertScope(auth, CREDENTIAL_SCOPES, "Using a stored credential as a GitHub token needs the credential:read or credential:write scope");
    return;
  }
  if (auth.accountId && !(await teamRpc(async () => tenantStub.oauthGrantMayUseCredentials(auth.accountId!)))) {
    throw new ApiError(403, "forbidden", "Only a team admin's connected app can use stored credentials as GitHub tokens; ask an admin, or use an API key with the credential:read scope");
  }
}


/** The first of `keys` with a stored credential, or null (Hosted MCP's `delegate_task`, `POST /v2/workflows`). */
export async function firstStoredCredential(env: Env, tenantId: string, tenantStub: TenantStub, keys: string[]): Promise<string | null> {
  const found = await findCredentials({ env, tenantId, tenant: tenantStub }, keys);
  const i = found.findIndex((c) => c !== null);
  return i >= 0 ? keys[i]! : null;
}
