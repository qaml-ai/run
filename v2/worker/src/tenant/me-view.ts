/**
 * Shared Response-free projection for `GET /v2/me` and Hosted MCP `whoami`.
 */
import { anthropicIdentity } from "../compat/anthropic/identity.ts";
import { apiError } from "../lib/reliable.ts";
import { teamRpc, teamsEnabled } from "../teams.ts";
import { getTenantStub } from "../tenant-rpc.ts";
import { CONSOLE_ACCOUNTS_DO_NAME } from "./shared.ts";
import type { AuthContext, Env } from "../types.ts";

/**
 * Returns the authenticated tenant's `/v2/me` view, enriched with Anthropic facade identifiers and
 * (when Teams is enabled and `auth.accountId` is present) the caller's active team role and `teamCount`.
 */
export async function readMeView(
  env: Env,
  auth: Pick<AuthContext, "tenantId" | "accountId">,
) {
  const useTeams = teamsEnabled(env) && Boolean(auth.accountId);
  const [me, identity, memberships] = await Promise.all([
    getTenantStub(env, auth.tenantId).getMe(),
    // The account's Claude Managed Agents organization and workspace ids (compat/anthropic/identity.ts): the
    // `organization_id` and `workspace_id` of Anthropic's Terraform provider.
    anthropicIdentity(auth.tenantId),
    useTeams
      ? teamRpc(() => getTenantStub(env, CONSOLE_ACCOUNTS_DO_NAME).listMemberships(auth.accountId!))
      : null,
  ]);
  const result = { ...me, ...identity };
  if (!memberships) return result;
  const accountId = auth.accountId!;
  const active = memberships.find((row) => row.tenantId === auth.tenantId);
  if (!active) throw apiError("unauthorized", "Team membership is no longer active");
  return {
    ...result,
    accountId,
    team: { id: me.tenantId, name: me.name, role: active.role },
    teamCount: memberships.length,
  };
}
