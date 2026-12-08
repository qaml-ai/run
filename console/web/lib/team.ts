import { accountLabel, api, type ApiError, type Me } from "@/lib/api";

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
  /** The address the invite went to, when they joined with another address of the same account (a GitHub one, say). */
  invitedEmail?: string;
}

export interface Invite {
  id: string;
  /** Servers may say; otherwise it's worked out from `expiresAt`. Expired invites stay listed and can be resent. */
  status?: "pending" | "expired";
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
  /** Null for a plain API key; the console always has a person. */
  you: { accountId: string; role: Role } | null;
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
  team?: { name: string };
  inviter?: { name: string | null };
  email?: string;
  role?: Role;
  expiresAt?: string;
  /** This server can email the confirmation link a new email account needs; without it, no new email accounts here. */
  emailSignup?: boolean;
  /**
   * Who this browser is signed in as. Only an account that owns the invited address, confirmed, can join: `matches`
   * says it owns it (any confirmed address of a Google or GitHub account, or an email account's own address before
   * it's confirmed), `verified` that the invited address is confirmed on it. Both come with a valid invite only.
   */
  signedIn?: { name: string | null; email: string | null; matches?: boolean; verified?: boolean } | null;
  /** Signed in and already on the team (the invite may still be another address's). */
  alreadyMember?: boolean;
}

/** The signed-in account owns the invited address. (Servers that don't say: the account's own address matches.) */
export function ownsInvite(invite: Pick<InviteLookup, "email" | "signedIn">): boolean {
  const person = invite.signedIn;
  if (!person) return false;
  if (typeof person.matches === "boolean") return person.matches;
  return !!invite.email && !!person.email && person.email.trim().toLowerCase() === invite.email.trim().toLowerCase();
}

export const TEAM_PATH = "/v2/team";

export const inviteTeam = (emails: string[], role: Role) =>
  api<InviteResult>("/v2/team/invites", { method: "POST", body: { emails, role } });
/** Removal and role changes can answer 503 `team_change_pending` while the team settles: safe to repeat, so we do. */
async function settled<T>(work: () => Promise<T>): Promise<T> {
  for (let attempt = 0; ; attempt++) {
    try {
      return await work();
    } catch (caught) {
      if (attempt >= 2 || (caught as ApiError).code !== "team_change_pending") throw caught;
      await new Promise(resolve => setTimeout(resolve, 800 * (attempt + 1)));
    }
  }
}

export const resendInvite = (id: string) =>
  api<{ invite: Invite }>(`/v2/team/invites/${encodeURIComponent(id)}/resend`, { method: "POST", body: {} });
export const revokeInvite = (id: string) =>
  api(`/v2/team/invites/${encodeURIComponent(id)}`, { method: "DELETE" });
export const setRole = (accountId: string, role: Role) =>
  settled(() => api<{ member: Member }>(`/v2/team/members/${encodeURIComponent(accountId)}`, { method: "PATCH", body: { role } }));
/** Removes someone (or you: leaving). `revokeKeys` also deletes the API keys they made. */
export const removeMember = (accountId: string, options: { revokeKeys?: boolean } = {}) =>
  settled(() => api(`/v2/team/members/${encodeURIComponent(accountId)}${options.revokeKeys ? "?revokeKeys=true" : ""}`, { method: "DELETE" }));
export const renameTeam = (name: string) =>
  api<{ team: Team["team"] }>(TEAM_PATH, { method: "PATCH", body: { name } });
export const listTeams = () => api<{ teams: TeamSummary[] }>("/console/auth/teams");
export const switchTeam = (teamId: string) =>
  api<{ team: { id: string; name: string; role: Role } }>("/console/auth/teams/switch", { method: "POST", body: { teamId } });
export const lookupInvite = (token: string) =>
  api<InviteLookup>(`/console/auth/invites/${encodeURIComponent(token)}`);
export const acceptInvite = (token: string) =>
  api<{ team: { id: string; name: string; role: Role } }>(`/console/auth/invites/${encodeURIComponent(token)}/accept`, { method: "POST", body: {} });
/**
 * Emails a new link to confirm the invited address. Someone who just signed up through the invite isn't signed in
 * until then, so the invite says whose address it is, and opening the link also joins the team. Signed in, it's the
 * account's own address, and joining is a click on the invite page after.
 */
export const resendConfirmation = (teamInvite: string) =>
  api<{ sent: true; email?: string }>("/console/auth/email/verify/resend", { method: "POST", body: { teamInvite } });

/**
 * A refusal in words: the server's own message, except for the limits on invite emails, which it states tersely. A
 * resend waits a minute after the last email to that address; a team sends at most 30 an hour and 200 a day.
 */
export function teamErrorMessage(caught: unknown): string {
  const error = caught as ApiError;
  if (error.code !== "team_invite_rate_limited") return error.message;
  return (error.retryAfter ?? 0) <= 60
    ? "Wait a minute before sending this invite again."
    : "Your team has sent a lot of invites recently. Try again later.";
}

// ---- Roles ----

/** The one sentence on roles, said the same way everywhere. */
export const ROLES_SENTENCE = "Admins manage people and billing.";

export const ROLE_LABELS: Record<Role, string> = { admin: "Admin", member: "Member" };

/** What each role can do, where someone picks one. */
export const ROLE_DESCRIPTIONS: Record<Role, string> = {
  member: "Builds and runs agents and makes API keys. Can't manage people or billing.",
  admin: "Also invites and removes people, adds credit and changes billing settings.",
};

/**
 * Teams are on: `/v2/me` names the active team. Until a server turns them on it doesn't, and the console shows no team
 * features (no Team page, no invites, no switcher).
 */
export const teamsOn = (me: Pick<Me, "team">) => !!me.team;

/** The signed-in person's role in the active team. With teams off there's no role: the one person owns everything. */
export const roleOf = (me: Pick<Me, "team">): Role => me.team?.role ?? "admin";
export const isAdmin = (me: Pick<Me, "team">) => roleOf(me) === "admin";

// ---- Names ----

/** A person as the team sees them: their name, else their GitHub login, else their email. */
export const memberName = (member: Pick<Member, "name" | "login" | "email">) =>
  member.name?.trim() || member.login || member.email || "Someone";

/**
 * The line under a person's name: their email, else where they sign in (a GitHub account may share no email), so a
 * bare login like "tbecker" reads as someone real.
 */
export const memberDetail = (member: Pick<Member, "name" | "login" | "email">) =>
  member.email || (member.login
    ? member.login !== memberName(member) ? `@${member.login} on GitHub` : "GitHub account"
    : undefined);

/**
 * The team's name for people to read, or undefined while it has none: an account made before teams is named by its
 * id (`tnt_…`), which says nothing to someone you invite.
 */
export const teamLabel = (name: string | null | undefined) => (name ? accountLabel(name.trim()) : undefined);

/**
 * A team named after the person who made it ("Ana", from before teams had names of their own). It reads oddly
 * beside that person's name ("Ana invited you to Ana"), so the invite dialog offers a real name first, and the
 * invite page calls it "Ana Ruiz's team".
 */
export function namedAfter(teamName: string | null | undefined, personName: string | null | undefined): boolean {
  const team = teamName?.trim().toLowerCase();
  const person = personName?.trim().toLowerCase();
  if (!team || !person) return false;
  return team === person || team === person.split(/\s+/)[0] || team === person.split("@")[0];
}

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

export const inviteExpired = (invite: Pick<Invite, "expiresAt" | "status">, now = Date.now()) =>
  invite.status === "expired" || Date.parse(invite.expiresAt) <= now;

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

/**
 * How often the Team page asks again while an invite email is on its way: every 2 seconds in the minute after it was
 * sent, then every 30. A send that fails for a while is retried for about two and a half hours (1, 5, 30 and 120
 * minutes apart) and reads as sending until then. Each send, first or again, sets the expiry 7 days out.
 */
export function sendingPoll(invites: Invite[], now = Date.now()): number | undefined {
  const sending = invites.filter(invite => invite.emailStatus === "sending" && !inviteExpired(invite, now));
  if (!sending.length) return undefined;
  return sending.some(invite => now - (Date.parse(invite.expiresAt) - 7 * DAY) < 60_000) ? 2000 : 30_000;
}

/** Where the invite page takes the person once they're in: home, with the light "You joined" notice. */
export const joinedPath = (teamId: string) => `/console/?joined=${encodeURIComponent(teamId)}`;
