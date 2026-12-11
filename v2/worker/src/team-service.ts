/**
 * Shared Response-free core team operations for REST (`team-routes.ts`), console (`console-teams.ts`), and Hosted MCP
 * (`hosted-mcp-account.ts`). Kept separate from `teams.ts` so `TenantDO`'s split closure never pulls `oauth.ts`.
 */
import { assertTenantScope } from "./auth.ts";
import { emailConfigured } from "./email/index.ts";
import { apiError } from "./lib/error-codes.ts";
import { logEvent } from "./lib/reliable.ts";
import { hasScope } from "./lib/scopes.ts";
import { sweepTeamOAuthGrants } from "./oauth.ts";
import {
  changeTeamMembership,
  TEAM_LIMITS,
  teamRpc,
  teamsEnabled,
  type TeamRole,
} from "./teams.ts";
import { getTenantStub } from "./tenant-rpc.ts";
import { CONSOLE_ACCOUNTS_DO_NAME } from "./tenant/shared.ts";
import type { AuthContext, Env } from "./types.ts";

export function teamActorId(auth: Pick<AuthContext, "accountId" | "createdByAccountId" | "keyId" | "kind">): string {
  return auth.accountId ?? auth.createdByAccountId ?? (auth.keyId ? `key:${auth.keyId}` : auth.kind);
}

export function teamAuditActor(auth: Pick<AuthContext, "accountId" | "createdByAccountId" | "keyId" | "kind">): string {
  if (auth.accountId) return `account:${auth.accountId}`;
  if (auth.keyId) {
    return auth.createdByAccountId ? `key:${auth.keyId} (createdBy:${auth.createdByAccountId})` : `key:${auth.keyId}`;
  }
  return auth.kind;
}

function parseTeamRole(value: unknown): TeamRole {
  if (value === "admin" || value === "member") return value;
  throw apiError("invalid_request", "Role must be admin or member");
}

const directoryStub = (env: Env) => getTenantStub(env, CONSOLE_ACCOUNTS_DO_NAME);

function assertTeamsEnabled(env: Pick<Env, "TEAMS_ENABLED">): void {
  if (!teamsEnabled(env)) throw apiError("not_found", "Teams are not enabled on this deployment");
}

export async function teamName(env: Env, tenantId: string): Promise<string> {
  const profile = await getTenantStub(env, tenantId).getProfile();
  if (!profile) throw apiError("tenant_not_found", "Team not found");
  return profile.name;
}

function resolveTeamWriteActor(auth: AuthContext): { actorId: string; auditActor: string; trustedAdmin: boolean } {
  assertTenantScope(auth, "team:write", { disallowOAuth: true });
  return {
    actorId: teamActorId(auth),
    auditActor: teamAuditActor(auth),
    trustedAdmin: !auth.accountId && !auth.createdByAccountId,
  };
}

async function recordTeamAuditFor(
  env: Env,
  auth: AuthContext,
  actorId: string,
  action: string,
  ids: string[],
  value: string | null = null,
): Promise<void> {
  try {
    await teamRpc(() => getTenantStub(env, auth.tenantId).recordTeamAudit(actorId, action, ids, value));
  } catch (error) {
    logEvent("team_audit_failed", { tenantId: auth.tenantId, accountId: auth.accountId ?? auth.createdByAccountId, action });
    throw error;
  }
}

export async function getTeamView(env: Env, auth: AuthContext) {
  assertTeamsEnabled(env);
  assertTenantScope(auth, "team:read", { disallowOAuth: true });
  const [profile, roster] = await Promise.all([
    getTenantStub(env, auth.tenantId).getProfile(),
    teamRpc(() => directoryStub(env).getTeamRoster(auth.tenantId, auth.accountId ?? null, hasScope(auth, "team:write"))),
  ]);
  if (!profile) throw apiError("tenant_not_found", "Team not found");
  return {
    team: { id: profile.id, name: profile.name, createdAt: new Date(profile.createdAt).toISOString() },
    ...roster,
    limits: TEAM_LIMITS,
    emailEnabled: emailConfigured(env),
  };
}

export async function listAccountTeamsWithNames(env: Env, accountId: string, activeTenantId?: string) {
  const rows = await teamRpc(() => directoryStub(env).listAccountTeams(accountId));
  return {
    teams: await Promise.all(rows.map(async (row) => ({
      ...row,
      name: await teamName(env, row.id),
      active: row.id === activeTenantId,
    }))),
  };
}

export async function listMyTeams(env: Env, auth: AuthContext) {
  assertTeamsEnabled(env);
  assertTenantScope(auth, "team:read", { disallowOAuth: true });
  if (auth.accountId) {
    return listAccountTeamsWithNames(env, auth.accountId, auth.tenantId);
  }
  // Tenant API keys are single-tenant by design; never resolve createdByAccountId across other tenants.
  const [profile, members] = await Promise.all([
    getTenantStub(env, auth.tenantId).getProfile(),
    teamRpc(() => directoryStub(env).listTeamMembers(auth.tenantId)),
  ]);
  if (!profile) throw apiError("tenant_not_found", "Team not found");
  return {
    teams: [{
      id: profile.id,
      role: hasScope(auth, "team:write") ? ("admin" as const) : ("member" as const),
      memberCount: members.length,
      name: profile.name,
      active: true,
    }],
  };
}

export async function renameTeamFor(env: Env, auth: AuthContext, name: unknown) {
  assertTeamsEnabled(env);
  const { actorId, auditActor, trustedAdmin } = resolveTeamWriteActor(auth);
  const team = await teamRpc(() =>
    getTenantStub(env, auth.tenantId).renameTeam(
      actorId,
      typeof name === "string" ? name.trim() : "",
      { ...(trustedAdmin ? { trustedAdmin: true } : {}), auditActor },
    ),
  );
  return { team };
}

export async function createTeamInvitesFor(env: Env, auth: AuthContext, input: { emails: unknown; role?: unknown }) {
  assertTeamsEnabled(env);
  const { actorId, auditActor, trustedAdmin } = resolveTeamWriteActor(auth);
  if (!Array.isArray(input.emails) || !input.emails.every((e): e is string => typeof e === "string") || input.emails.length > 50) {
    throw apiError("invalid_request", "Supply a list of up to 50 email addresses");
  }
  const inviteRole = parseTeamRole(input.role === undefined ? "member" : input.role);
  const result = await teamRpc(() =>
    directoryStub(env).createTeamInvites(
      auth.tenantId,
      actorId,
      input.emails as string[],
      inviteRole,
      trustedAdmin ? { trustedAdmin: true } : undefined,
    ),
  );
  if (result.invites.length) {
    await recordTeamAuditFor(env, auth, auditActor, "team_invite_created", result.invites.map((i) => i.id), inviteRole);
  }
  return result;
}

export async function resendTeamInviteFor(env: Env, auth: AuthContext, id: string) {
  assertTeamsEnabled(env);
  const { actorId, auditActor, trustedAdmin } = resolveTeamWriteActor(auth);
  const result = await teamRpc(() =>
    directoryStub(env).resendTeamInvite(
      auth.tenantId,
      actorId,
      id,
      trustedAdmin ? { trustedAdmin: true } : undefined,
    ),
  );
  if (result.retryAfter === undefined) {
    await recordTeamAuditFor(env, auth, auditActor, "team_invite_resent", [id]);
  }
  return result;
}

export async function revokeTeamInviteFor(env: Env, auth: AuthContext, id: string) {
  assertTeamsEnabled(env);
  const { actorId, auditActor, trustedAdmin } = resolveTeamWriteActor(auth);
  await teamRpc(() =>
    directoryStub(env).revokeTeamInvite(
      auth.tenantId,
      actorId,
      id,
      trustedAdmin ? { trustedAdmin: true } : undefined,
    ),
  );
  await recordTeamAuditFor(env, auth, auditActor, "team_invite_revoked", [id]);
}

export async function updateTeamMemberRoleFor(env: Env, auth: AuthContext, accountId: string, rawRole: unknown) {
  assertTeamsEnabled(env);
  const { actorId, auditActor, trustedAdmin } = resolveTeamWriteActor(auth);
  const nextRole = parseTeamRole(rawRole);
  const changed = await changeTeamMembership(env, {
    tenantId: auth.tenantId,
    accountId,
    action: "role",
    role: nextRole,
    actorId,
    ...(trustedAdmin ? { trustedAdmin: true } : {}),
  });
  if (nextRole === "member") await sweepTeamOAuthGrants(env, auth.tenantId, accountId, changed);
  await recordTeamAuditFor(env, auth, auditActor, "team_member_role", [accountId], nextRole);
  const member = await teamRpc(() => directoryStub(env).getTeamMember(auth.tenantId, accountId, auth.accountId ?? null));
  if (!member) throw apiError("team_member_not_found", "Team member not found");
  return { member };
}

export async function removeTeamMemberFor(env: Env, auth: AuthContext, accountId: string, opts?: { revokeKeys?: boolean }) {
  assertTeamsEnabled(env);
  const isSelfLeave = Boolean(auth.accountId && auth.accountId === accountId);
  assertTenantScope(auth, isSelfLeave ? "team:read" : "team:write", { disallowOAuth: true });
  const actorId = teamActorId(auth);
  const auditActor = teamAuditActor(auth);
  const trustedAdmin = !auth.accountId && !auth.createdByAccountId;
  const revokeKeys = opts?.revokeKeys === true;
  const changed = await changeTeamMembership(env, {
    tenantId: auth.tenantId,
    accountId,
    action: "remove",
    actorId,
    revokeKeys,
    ...(isSelfLeave ? {} : { selfLeave: false }),
    ...(trustedAdmin ? { trustedAdmin: true } : {}),
  });
  await sweepTeamOAuthGrants(env, auth.tenantId, accountId, changed);
  await recordTeamAuditFor(env, auth, auditActor, "team_member_removed", [accountId], revokeKeys ? "revokeKeys" : null);
}
