export function isTeamInviteError(code: string | undefined) {
  return !!code && (code.startsWith("team_invite_") || code === "team_full" || code === "team_membership_limit");
}

export function inviteErrorPath(token: string, code: string) {
  return `/console/invite/${encodeURIComponent(token)}?error=${encodeURIComponent(code)}`;
}
