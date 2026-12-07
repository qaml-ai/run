import { accountLabel, api, type Me } from "@/lib/api";

// ---- The Teams API (GET /v2/team and friends; session-level routes under /console/auth) ----

export type Role = "admin" | "member";
export type EmailStatus = "sending" | "sent" | "failed" | "not_configured";

export interface Member {
  accountId: string;
  name: string | null;
  email: string | null;
  login: string | null;
  provider: "google" | "github" | "password" | null;
  role: Role;
  joinedAt: string;
  you: boolean;
}

export interface Invite {
  id: string;
  email: string;
  role: Role;
  invitedBy: { accountId: string; name: string | null };
  createdAt: string;
  expiresAt: string;
  emailStatus: EmailStatus;
  /** Admins only. */
  url?: string;
}

export interface Team {
  team: { id: string; name: string; createdAt: string };
  you: { accountId: string; role: Role };
  members: Member[];
  invites: Invite[];
  limits: { maxMembers: number; maxPendingInvites: number };
  emailEnabled: boolean;
}

export type SkipReason = "already_member" | "already_invited" | "invalid_email" | "limit";

export interface InviteResult {
  invites: Invite[];
  skipped: { email: string; reason: SkipReason }[];
}

export interface TeamSummary {
  id: string;
  name: string;
  role: Role;
  memberCount: number;
  active: boolean;
}

export type InviteStatus = "valid" | "expired" | "revoked" | "accepted" | "not_found";

/** GET /console/auth/invites/:token. Team details come only with a valid invite. */
export interface InviteLookup {
  status: InviteStatus;
  team?: { name: string; id?: string };
  inviter?: { name: string | null };
  email?: string;
  role?: Role;
  expiresAt?: string;
  signedIn?: { name: string | null; email: string | null } | null;
  alreadyMember?: boolean;
}

export const TEAM_PATH = "/v2/team";

export const inviteTeam = (emails: string[], role: Role) =>
  api<InviteResult>("/v2/team/invites", { method: "POST", body: { emails, role } });
export const resendInvite = (id: string) =>
  api<{ invite: Invite }>(`/v2/team/invites/${encodeURIComponent(id)}/resend`, { method: "POST", body: {} });
export const revokeInvite = (id: string) =>
  api(`/v2/team/invites/${encodeURIComponent(id)}`, { method: "DELETE" });
export const setRole = (accountId: string, role: Role) =>
  api<{ member: Member }>(`/v2/team/members/${encodeURIComponent(accountId)}`, { method: "PATCH", body: { role } });
export const removeMember = (accountId: string) =>
  api(`/v2/team/members/${encodeURIComponent(accountId)}`, { method: "DELETE" });
export const renameTeam = (name: string) =>
  api<{ team: Team["team"] }>(TEAM_PATH, { method: "PATCH", body: { name } });
export const listTeams = () => api<{ teams: TeamSummary[] }>("/console/auth/teams");
export const switchTeam = (teamId: string) =>
  api<{ team: { id: string; name: string; role: Role } }>("/console/auth/teams/switch", { method: "POST", body: { teamId } });
export const lookupInvite = (token: string) =>
  api<InviteLookup>(`/console/auth/invites/${encodeURIComponent(token)}`);
export const acceptInvite = (token: string) =>
  api<{ team: { id: string; name: string; role: Role } }>(`/console/auth/invites/${encodeURIComponent(token)}/accept`, { method: "POST", body: {} });

// ---- Roles ----

/** The one sentence on roles, said the same way everywhere. */
export const ROLES_SENTENCE = "Admins manage people and billing.";

export const ROLE_LABELS: Record<Role, string> = { admin: "Admin", member: "Member" };

/** What each role can do, where someone picks one. */
export const ROLE_DESCRIPTIONS: Record<Role, string> = {
  member: "Uses the team's agents, API keys and credit.",
  admin: "Also invites people and manages billing.",
};

/** The signed-in person's role in the active team. Servers from before teams have no role: everyone was the owner. */
export const roleOf = (me: Pick<Me, "team">): Role => me.team?.role ?? "admin";
export const isAdmin = (me: Pick<Me, "team">) => roleOf(me) === "admin";

// ---- Names ----

/** A person as the team sees them: their name, else their GitHub login, else their email. */
export const memberName = (member: Pick<Member, "name" | "login" | "email">) =>
  member.name?.trim() || member.login || member.email || "Someone";

/** The line under a person's name: their email, else their GitHub login when the name isn't already that. */
export const memberDetail = (member: Pick<Member, "name" | "login" | "email">) =>
  member.email || (member.login && member.login !== memberName(member) ? `@${member.login}` : undefined);

/**
 * The team's name for people to read, or undefined while it has none: an account made before teams is named by its
 * id (`tnt_…`), which says nothing to someone you invite.
 */
export const teamLabel = (name: string | null | undefined) => (name ? accountLabel(name.trim()) : undefined);

/** The rules the server applies to a team name (it is shown in invite emails). */
export const TEAM_NAME_MAX = 60;

export function teamNameError(raw: string): string | undefined {
  const name = raw.trim();
  if (!name) return "Give the team a name.";
  if (name.length > TEAM_NAME_MAX) return `Use ${TEAM_NAME_MAX} characters or fewer.`;
  if (/:\/\/|[<>]/.test(name)) return "Use a name without “://”, “<” or “>”.";
  if (!teamLabel(name)) return "Choose a name people will recognize.";
  return undefined;
}

// ---- Emails ----

const EMAIL = /^[^\s@,;<>()]+@[^\s@,;<>()]+\.[^\s@,;<>()]+$/;

export const isEmail = (value: string) => EMAIL.test(value);

/**
 * The addresses in what someone typed or pasted: split on commas, semicolons, spaces and new lines, with a contact
 * copied from a mail app ("Ana Ruiz <ana@ruiz.studio>") reduced to its address, lowercased and without repeats, in
 * the order given.
 */
export function splitEmails(text: string): string[] {
  const found: string[] = [];
  for (const entry of text.split(/[,;\n\r]+/)) {
    const contact = /<([^<>\s]+@[^<>\s]+)>/.exec(entry);
    for (const part of contact ? [contact[1]] : entry.split(/\s+/)) {
      const address = part.replace(/^[<("']+|[>)"']+$/g, "").replace(/^mailto:/i, "").trim().toLowerCase();
      if (address && !found.includes(address)) found.push(address);
    }
  }
  return found;
}

/** "a", "a and b", "a, b and c"; or "a or b" to ask any one of them. */
export const joinWords = (items: string[], last: "and" | "or" = "and") =>
  items.length < 2 ? items.join("") : `${items.slice(0, -1).join(", ")} ${last} ${items.at(-1)}`;

export const plural = (count: number, one: string, many = `${one}s`) => `${count} ${count === 1 ? one : many}`;

// ---- Invites ----

export const inviteExpired = (invite: Pick<Invite, "expiresAt">, now = Date.now()) => Date.parse(invite.expiresAt) <= now;

const DAY = 24 * 60 * 60 * 1000;

/** "Expires today", "Expires tomorrow", "Expires in 6 days", or "Expired". */
export function expiryLabel(expiresAt: string, now = Date.now()): string {
  const left = Date.parse(expiresAt) - now;
  if (!(left > 0)) return "Expired";
  const days = Math.floor(left / DAY);
  if (days === 0) return "Expires today";
  if (days === 1) return "Expires tomorrow";
  return `Expires in ${days} days`;
}

/** Where the invite page takes the person once they're in: home, with the light "You joined" notice. */
export const joinedPath = (teamId: string) => `/console/?joined=${encodeURIComponent(teamId)}`;
