import { apiError } from "./lib/error-codes.ts";
import { logEvent, retry, withTimeout } from "./lib/reliable.ts";
import { getTenantStub, isMissingRpcMethod } from "./tenant-rpc.ts";
import { CONSOLE_ACCOUNTS_DO_NAME } from "./tenant/shared.ts";
import type { AuthContext, Env } from "./types.ts";

export const TEAM_LIMITS = { maxMembers: 100, maxPendingInvites: 50 } as const;
export type TeamRole = "admin" | "member";
export type MemberRevision = { accountId: string; role: TeamRole | "removed"; rev: number; revokeKeysRev?: number | null };
export type OAuthCutoffs = { removedGrantCutoff?: number | null; legacyGrantCutoff?: number | null };
export type OAuthAccess = { accountId?: string; issuedAt: number };
export type TeamRevision = MemberRevision & OAuthCutoffs & { tenantId: string };
export type MembershipChange = { tenantId: string; accountId: string } & (
  | { action: "add"; role: TeamRole; invitedBy: string; inviteId: string; invitedEmail?: string }
  | { action: "role"; role: TeamRole; actorId: string; trustedAdmin?: boolean }
  | { action: "remove"; actorId: string; revokeKeys?: boolean; trustedAdmin?: boolean; selfLeave?: boolean }
);

export function teamsEnabled(env: Pick<Env, "TEAMS_ENABLED">): boolean {
  return env.TEAMS_ENABLED === "true";
}

export function formatTeamAuditActor(actorId: string): string {
  return actorId.startsWith("account:") || actorId.startsWith("key:") || actorId === "admin" ? actorId : `account:${actorId}`;
}

export async function teamRpc<T>(call: () => Promise<T>): Promise<T> {
  try {
    return await call();
  } catch (error) {
    if (isMissingRpcMethod(error)) throw apiError("do_update_pending", "Team service is updating. Retry shortly.");
    throw error;
  }
}

/** The dedicated RPC records an explicit member grant. A pre-Teams key with that literal scope stays narrow. */
export function storeIssuedKey(env: Env, tenant: ReturnType<typeof getTenantStub>, auth: AuthContext,
  input: Parameters<typeof tenant.createApiKey>[0]) {
  const key = { ...input, createdByAccountId: auth.accountId ?? auth.createdByAccountId };
  return teamsEnabled(env)
    ? teamRpc(() => tenant.createTeamApiKey(key, auth.memberGrant === true || auth.scopes.includes("*")))
    : tenant.createApiKey(key);
}

export function applyTeamRevision(env: Env, row: TeamRevision) {
  const { accountId, role, rev } = row;
  const tenant = getTenantStub(env, row.tenantId);
  if (row.removedGrantCutoff || row.legacyGrantCutoff) {
    return withTimeout(() => teamRpc(() => tenant.applyMemberWithOAuthCutoffs(row)), 3_000, "apply team membership");
  }
  return withTimeout(() => teamRpc(() => row.revokeKeysRev
    ? tenant.applyMemberWithKeyRevocation({ accountId, role, rev }, row.revokeKeysRev)
    : tenant.applyMember({ accountId, role, rev })),
    3_000, "apply team membership");
}

/** The directory has already queued durable repair before we ask the tenant to enforce the change. */
export async function changeTeamMembership(env: Env, input: MembershipChange) {
  if (!teamsEnabled(env)) throw apiError("not_found", "Team service is disabled");
  const directory = getTenantStub(env, CONSOLE_ACCOUNTS_DO_NAME);
  const row = await teamRpc(() => directory.changeMembershipWithOAuthCutoffs(input));
  let applied;
  try {
    applied = await retry(() => applyTeamRevision(env, row), {
      attempts: 3, baseMs: 100, maxMs: 500, retryOn: () => true, label: "sync team membership",
    });
    await teamRpc(() => directory.ackTeamSync(row.tenantId, row.accountId, row.rev));
  } catch {
    logEvent("team_change_pending", { tenantId: row.tenantId, accountId: row.accountId, rev: row.rev });
    throw apiError("team_change_pending", "Team membership is syncing. Retry shortly.");
  }
  if (applied.rev !== row.rev) throw apiError("account_changed", "Team membership changed again. Refresh and retry.");
  return { ...row, apiKey: applied.apiKey };
}
