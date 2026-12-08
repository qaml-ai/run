// Plain placeholder for the team invite email. The console UI work replaces the design and words; keep the
// signature. Names are user text: control characters are dropped, the team name is cut to 60 characters (older
// tenant names can be 120) and everything is escaped in the HTML part.

export type TeamInviteEmailInput = {
  inviterName: string;
  /** Only when Google or GitHub proved the inviter's address. */
  inviterEmail?: string;
  teamName: string;
  role: "admin" | "member";
  url: string;
  /** ISO 8601. */
  expiresAt: string;
};

export type RenderedEmail = { subject: string; html: string; text: string };

const TEAM_NAME_MAX = 60;
const INVITER_NAME_MAX = 80;

function clean(value: string, max: number): string {
  const flat = value.replace(/[\x00-\x1f\x7f]+/g, " ").replace(/\s+/g, " ").trim();
  return flat.length > max ? `${flat.slice(0, max - 1).trimEnd()}…` : flat;
}

function escapeHtml(value: string): string {
  return value.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;").replaceAll("'", "&#39;");
}

function formatDate(iso: string): string {
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return iso;
  return date.toLocaleDateString("en-US", { month: "long", day: "numeric", year: "numeric", timeZone: "UTC" });
}

export function renderTeamInviteEmail(input: TeamInviteEmailInput): RenderedEmail {
  const team = clean(input.teamName, TEAM_NAME_MAX) || "a team";
  const inviter = clean(input.inviterName, INVITER_NAME_MAX) || "Someone";
  const inviterEmail = input.inviterEmail ? clean(input.inviterEmail, 254) : "";
  const who = inviterEmail ? `${inviter} (${inviterEmail})` : inviter;
  const role = input.role === "admin" ? "an Admin" : "a Member";
  const expires = formatDate(input.expiresAt);

  const subject = `${inviter} invited you to ${team} on camelRun`;
  const text = [
    `${who} invited you to join ${team} on camelRun as ${role}.`,
    "",
    `Join the team: ${input.url}`,
    "",
    `This link expires on ${expires}.`,
    "",
    "If you didn't expect this invite, you can ignore this email.",
  ].join("\n");
  const html = [
    `<p>${escapeHtml(who)} invited you to join <strong>${escapeHtml(team)}</strong> on camelRun as ${role}.</p>`,
    `<p><a href="${escapeHtml(input.url)}">Join the team</a></p>`,
    `<p>Or open this link: ${escapeHtml(input.url)}</p>`,
    `<p>This link expires on ${escapeHtml(expires)}.</p>`,
    "<p>If you didn't expect this invite, you can ignore this email.</p>",
  ].join("\n");
  return { subject, html, text };
}
