import type { ApiToken, Me } from "../web/lib/api";
import type { Invite, Member, Role, Team } from "../web/lib/team";

export const TEAM_NOW = new Date("2026-12-07T12:00:00Z");
const createdAt = "2026-12-06T12:00:00Z";
const team = { id: "tnt_0123456789abcdef", name: "Northwind", createdAt };

const maya = {
  accountId: "acct_maya",
  name: "Maya Okafor",
  email: "maya@example.com",
  login: null,
  provider: "password",
  role: "admin",
  joinedAt: createdAt,
  you: false,
} satisfies Member;

const jo = {
  ...maya,
  accountId: "acct_jo",
  name: "Jo Park",
  email: "jo@example.com",
} satisfies Member;

const sam = {
  ...maya,
  accountId: "acct_sam",
  name: "Sam Lee",
  email: "sam@example.com",
  role: "member",
} satisfies Member;

export const samKey: ApiToken = {
  id: "key_sam",
  name: "Build server",
  prefix: "cr_live_0123456789abcdef.key_sam_",
  scopes: ["member"],
  createdAt: Date.parse(createdAt),
  lastUsedAt: null,
  createdBy: { accountId: sam.accountId, name: sam.name },
};

export const pendingInvite: Invite = {
  id: "inv_taylor",
  email: "taylor@example.com",
  role: "member",
  invitedBy: { accountId: maya.accountId, name: maya.name },
  createdAt,
  expiresAt: "2026-12-13T12:00:00Z",
  emailStatus: "sent",
  url: "https://run.camelai.com/console/invite/taylor",
};

export function teamFixture(role: Role = "admin"): Team {
  const self = role === "admin" ? maya : sam;
  return {
    team,
    you: { accountId: self.accountId, role },
    members: [maya, jo, sam].map(member => ({ ...member, you: member.accountId === self.accountId })),
    invites: [{ ...pendingInvite, url: role === "admin" ? pendingInvite.url : undefined }],
    limits: { maxMembers: 30, maxPendingInvites: 20 },
    emailEnabled: true,
  };
}

export function teamMe(role: Role = "admin"): Me {
  const self = role === "admin" ? maya : sam;
  return {
    tenantId: team.id,
    tenant: team.name,
    name: self.name,
    email: self.email,
    balanceUsd: 20,
    tier: "free",
    busyAgents: { active: 0, limit: 25 },
    team: { id: team.id, name: team.name, role },
    teamCount: 1,
  };
}
