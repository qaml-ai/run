import { acceptPendingInviteOnVerified } from "../console-teams.ts";
import { DeadlineError, logEvent } from "../lib/reliable.ts";
import { teamsEnabled } from "../teams.ts";
import { CONSOLE_ACCOUNTS_DO_NAME } from "../tenant/shared.ts";
import { getTenantStub, isMissingRpcMethod } from "../tenant-rpc.ts";
import { extractApiError, type Env } from "../types.ts";

type EndedInvite = "expired" | "revoked" | "accepted" | "not_found";
type InviteDirectory = Pick<ReturnType<typeof getTenantStub>, "lookupAccountEmail" | "pendingAccountEmailInvite" | "pendingPasswordInviteToken"> & {
  lookupInvite(token: string): Promise<{ status: EndedInvite } |
    { status: "valid"; tenantId: string; email: string; inviter: { name: string | null } }>;
};
type MemberSession = { accountId: string; tenantId: string; apiKey: string };
type TeamsAcceptance = { status: "none" | EndedInvite | "unverified" } |
  { status: "joined"; tenantId: string; session: MemberSession & { team: { name: string } } };
type JoinResult = { status: "none" } | { status: EndedInvite | "team_full" | "team_membership_limit" | "unavailable" } |
  { status: "joined"; teamId: string; teamName: string; session: MemberSession };

const inviteDirectory = (env: Env): InviteDirectory | null =>
  teamsEnabled(env) ? getTenantStub(env, CONSOLE_ACCOUNTS_DO_NAME) : null;
const acceptInvite: (env: Env, accountId: string) => Promise<TeamsAcceptance> = acceptPendingInviteOnVerified;

async function optionalTeamsRpc<T>(operation: string, call: () => Promise<T>) {
  try {
    return await call();
  } catch (error) {
    // console-teams' teamRpc translates a missing method into do_update_pending.
    if (!isMissingRpcMethod(error) && extractApiError(error)?.code !== "do_update_pending") throw error;
    logEvent("account_email_teams", { operation, result: "upgrade_pending" });
    return null;
  }
}

/** Read the names before acceptance consumes the invite. This lookup must not change membership or clear an ended invite. */
export function pendingInviteFor(env: Env, accountId: string, directory = inviteDirectory) {
  return optionalTeamsRpc("pendingInviteFor", async () => {
    const dir = directory(env);
    if (!dir) return null;
    const invite = await dir.pendingAccountEmailInvite(accountId);
    if (!invite) return null;
    const team = await getTenantStub(env, invite.tenantId).getProfile();
    return team && { teamName: team.name, inviterName: invite.inviterName };
  });
}

/** Teams console-teams.ts acceptPendingInviteOnVerified(env, accountId) supplies the member session. */
export async function joinOnVerified(env: Env, accountId: string, accept = acceptInvite): Promise<JoinResult> {
  try {
    const result = await optionalTeamsRpc("joinOnVerified", () => accept(env, accountId));
    if (!result) return { status: "unavailable" };
    if (result.status === "unverified") {
      logEvent("account_email_teams", { operation: "joinOnVerified", result: "unverified" });
      return { status: "none" };
    }
    if (result.status !== "joined") return { status: result.status };
    const { accountId: memberId, tenantId, apiKey, team } = result.session;
    return { status: "joined", teamId: result.tenantId, teamName: team.name, session: { accountId: memberId, tenantId, apiKey } };
  } catch (error) {
    const api = extractApiError(error);
    if (api?.code === "team_change_pending" || error instanceof DeadlineError) return { status: "unavailable" };
    if (api?.status === 409 && (api.code === "team_full" || api.code === "team_membership_limit")) return { status: api.code };
    throw error;
  }
}

/** Teams directory.lookupInvite(inviteToken), lookupAccountEmail(invite.email), then pendingPasswordInviteToken(accountId) must match. */
export function accountForInvite(env: Env, inviteToken: string, directory = inviteDirectory) {
  return optionalTeamsRpc("accountForInvite", async () => {
    const dir = directory(env);
    if (!dir) return null;
    const invite = await dir.lookupInvite(inviteToken);
    if (invite.status !== "valid") return null;
    const account = await dir.lookupAccountEmail(invite.email);
    if (account.kind !== "password" || await dir.pendingPasswordInviteToken(account.accountId) !== inviteToken) return null;
    return { accountId: account.accountId, email: invite.email };
  });
}
