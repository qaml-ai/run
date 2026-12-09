import { inviteErrorPath } from "../../shared/team-invites.ts";
import { sha256Hex } from "./crypto.ts";
import { emailConfigured } from "./email/index.ts";
import { recordTeamMemberJoined } from "./funnel-analytics.ts";
import { apiError } from "./lib/error-codes.ts";
import { enforceAuthRateLimit, normalizeConsoleEmail } from "./signup-guard.ts";
import { applyTeamRevision, teamRpc, teamsEnabled } from "./teams.ts";
import { CONSOLE_ACCOUNTS_DO_NAME } from "./tenant/shared.ts";
import { getTenantStub } from "./tenant-rpc.ts";
import type { Env } from "./types.ts";
import type { ConsoleAccountInput } from "./tenant/accounts.ts";

const directory = (env: Env) => getTenantStub(env, CONSOLE_ACCOUNTS_DO_NAME);
const unauthorized = () => apiError("unauthorized", "Sign in to a team to continue");

/**
 * Whether a console session, by when it signed in (`issuedAt`, ms; 0 for cookies from before that was recorded), still
 * stands for the account: a password reset since then ended it, even where it acts on the account ID alone.
 */
export async function sessionCurrent(env: Env, accountId: string, issuedAt: unknown) {
  const notBefore = await teamRpc(() => directory(env).accountSessionsNotBefore(accountId));
  return !notBefore || (typeof issuedAt === "number" && Number.isFinite(issuedAt) && issuedAt >= notBefore);
}

export async function assertSessionCurrent(env: Env, accountId: string, issuedAt: unknown) {
  if (!await sessionCurrent(env, accountId, issuedAt)) throw unauthorized();
}

export function teamInviteToken(env: Env, raw: unknown) {
  return teamsEnabled(env) && typeof raw === "string" && raw ? raw : undefined;
}

async function teamName(env: Env, tenantId: string) {
  const profile = await getTenantStub(env, tenantId).getProfile();
  if (!profile) throw apiError("tenant_not_found", "Team not found");
  return profile.name;
}

/** No provisioning here. Only a fresh sign-in may create a personal team. */
export async function memberSession(env: Env, accountId: string, target?: string, remember = false) {
  const dir = directory(env);
  for (let attempt = 0; attempt < 3; attempt++) {
    const row = await teamRpc(() => target === undefined ? dir.landingMembership(accountId) : dir.getMembership(target, accountId));
    if (!row || row.role === "removed") return null;
    const applied = await applyTeamRevision(env, row);
    if (applied.rev !== row.rev || !applied.apiKey) continue;
    if (remember && !await teamRpc(() => dir.rememberTeam(row.tenantId, accountId, row.rev))) continue;
    return { tenantId: row.tenantId, accountId, apiKey: applied.apiKey,
      team: { id: row.tenantId, role: row.role, name: await teamName(env, row.tenantId) } };
  }
  throw apiError("team_change_pending", "Team membership is changing. Retry shortly.");
}

export async function acceptTeamInvite(env: Env, token: string, accountId: string, method: string) {
  const row = await teamRpc(() => directory(env).acceptVerifiedInvite(token, accountId));
  if (row.consumed) recordTeamMemberJoined(env, { tenantId: row.tenantId, accountId, newAccount: false, method });
  const session = await memberSession(env, accountId, row.tenantId, true);
  if (!session) throw unauthorized();
  return { ...session, joinedTeamId: row.tenantId };
}

export async function invitedSignup(env: Env, token: string, input: ConsoleAccountInput, method: string) {
  const { account, membership } = await teamRpc(() => directory(env).createAccountFromEmailInvite(token, input));
  if (!membership) return { signupAccountId: account.id, next: inviteErrorPath(token, "team_invite_email_unverified"), pendingVerification: true as const };
  recordTeamMemberJoined(env, { tenantId: membership.tenantId, accountId: account.id, newAccount: true, method });
  const session = await memberSession(env, account.id, membership.tenantId, true);
  if (!session) throw unauthorized();
  return { ...session, name: account.name, login: account.login, email: account.email, created: true, joinedTeamId: membership.tenantId };
}

/** Called by account-email after it commits the verified address. */
export async function acceptPendingInviteOnVerified(env: Env, accountId: string) {
  if (!teamsEnabled(env)) return { status: "none" as const };
  const result = await teamRpc(() => directory(env).acceptPendingInviteOnVerified(accountId));
  if (result.status !== "joined") return result;
  const session = await memberSession(env, accountId, result.tenantId, true);
  if (!session) throw unauthorized();
  return { ...result, session };
}

export async function consoleTeamSession(env: Env, body: Record<string, unknown>) {
  if (!teamsEnabled(env)) return { teamsEnabled: false };
  if (body.action === "status") return { teamsEnabled: true };
  const dir = directory(env);
  const tenantId = typeof body.tenantId === "string" ? body.tenantId : "";
  let accountId = typeof body.accountId === "string" ? body.accountId : "";
  if (body.action === "upgrade") {
    if (!tenantId || typeof body.apiKey !== "string") throw unauthorized();
    const key = await getTenantStub(env, tenantId).verifyApiKey(await sha256Hex(body.apiKey));
    if (!key || key.tenantId !== tenantId) throw unauthorized();
    accountId = key.accountId ?? "";
    if (!accountId) {
      const { provider, providerId } = body;
      if (provider !== "google" && provider !== "github" && provider !== "password") throw unauthorized();
      accountId = await teamRpc(() => dir.resolveLegacySessionAccount(provider, normalizeConsoleEmail(body.email),
        typeof providerId === "string" ? providerId : undefined)) ?? "";
    }
  }
  if (!accountId) throw unauthorized();
  if (body.action === "switch" && (typeof body.teamId !== "string" || !body.teamId)) throw apiError("invalid_request", "A team ID is required");
  if (!["switch", "landing", "upgrade"].includes(String(body.action))) throw apiError("invalid_request", "Unknown session operation");
  await assertSessionCurrent(env, accountId, body.issuedAt);
  const target = body.action === "switch" ? body.teamId as string : body.action === "upgrade" ? tenantId : undefined;
  const session = await memberSession(env, accountId, target, body.action === "switch");
  if (!session) throw unauthorized();
  return session;
}

export async function listConsoleTeams(env: Env, body: Record<string, unknown>) {
  if (typeof body.accountId !== "string" || !body.accountId) throw unauthorized();
  const accountId = body.accountId;
  await assertSessionCurrent(env, accountId, body.issuedAt);
  const rows = await teamRpc(() => directory(env).listAccountTeams(accountId));
  return { teams: await Promise.all(rows.map(async row => ({
    ...row, name: await teamName(env, row.id), active: row.id === body.tenantId,
  }))) };
}

export async function consoleInviteStatus(env: Env, body: Record<string, unknown>) {
  await enforceAuthRateLimit(env, { kind: "invite_lookup", ip: typeof body.ip === "string" ? body.ip : "unknown" });
  const dir = directory(env);
  const token = typeof body.token === "string" ? body.token : "";
  // A session a password reset ended reads the invite as signed out.
  const claimed = typeof body.accountId === "string" && body.accountId ? body.accountId : undefined;
  const accountId = claimed && await sessionCurrent(env, claimed, body.issuedAt) ? claimed : undefined;
  const invite = await teamRpc(() => dir.lookupInvite(token, accountId));
  if (invite.status !== "valid") return invite;
  if (accountId && invite.signedIn === undefined) throw apiError("do_update_pending", "Invite status is updating. Retry shortly.");
  const { tenantId, ...publicFields } = invite;
  const membership = accountId && await teamRpc(() => dir.getMembership(tenantId, accountId));
  return { ...publicFields, emailSignup: emailConfigured(env), team: { name: await teamName(env, tenantId) },
    ...(accountId ? { alreadyMember: !!membership && membership.role !== "removed" } : {}) };
}
