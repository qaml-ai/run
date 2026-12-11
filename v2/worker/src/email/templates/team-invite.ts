/**
 * The team invite email: someone on a camelRun team invited a coworker. One message, one button, the plain link, how
 * long it works, and a line for people who didn't expect it. HTML for mail clients (tables, inline styles, a dark-mode
 * stylesheet for the clients that read one) and a plain-text twin. Every name in it is user text and is escaped; the
 * team name is also capped, and names never become links.
 */

import { ADDRESS_MAX, escapeHtml, LIGHT, oneLine, renderHtml, renderText, type RenderedEmail } from "./layout.ts";

export type { RenderedEmail };

export type TeamInviteRole = "admin" | "member";

export interface TeamInviteEmailInput {
  /** Who sent the invite, as the team sees them (their name, else their email or GitHub login). */
  inviterName: string;
  /** Their email, shown beside the name and used as Reply-To by the sender. */
  inviterEmail?: string | null;
  teamName: string;
  role: TeamInviteRole;
  /** The invite link: https://run.camelai.com/console/invite/<token>. */
  url: string;
  /** When the link stops working. */
  expiresAt: string | number | Date;
}

const TEAM_NAME_MAX = 60;
const PERSON_NAME_MAX = 80;

/**
 * User text for the HTML body: escaped, with a zero-width space after each dot and "@" so mail clients don't turn a
 * name like "pay.example.com" into a link. Addresses we mean to show as addresses go through `escapeHtml` alone.
 */
const safeName = (value: string) => escapeHtml(value).replace(/([.@])/g, "$1&#8203;");

function inviteUrl(raw: string): string {
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    throw new Error("Team invite email needs an absolute invite URL");
  }
  if (url.protocol !== "https:" && url.protocol !== "http:") throw new Error("Team invite email needs an http(s) invite URL");
  return url.href;
}

/**
 * A team still named after the person who made it ("Ana", from before teams had names of their own): the email then
 * says "their team" rather than "Ana invited you to Ana".
 */
function namedAfter(team: string, person: string): boolean {
  const t = team.toLowerCase();
  const p = person.toLowerCase();
  return t === p || t === p.split(/\s+/)[0] || t === p.split("@")[0];
}

/** "December 14, 2026", read the same way wherever the reader is (UTC). */
function longDate(at: Date): string {
  return new Intl.DateTimeFormat("en-US", { month: "long", day: "numeric", year: "numeric", timeZone: "UTC" }).format(at);
}

export function renderTeamInviteEmail(input: TeamInviteEmailInput): RenderedEmail {
  const team = oneLine(input.teamName, TEAM_NAME_MAX) || "a team";
  const inviter = oneLine(input.inviterName, PERSON_NAME_MAX) || "Someone";
  const inviterEmail = oneLine(input.inviterEmail, ADDRESS_MAX) || undefined;
  const url = inviteUrl(input.url);
  const expires = new Date(input.expiresAt);
  if (Number.isNaN(expires.getTime())) throw new Error("Team invite email needs a valid expiry");
  const admin = input.role === "admin";
  // A date, not "in 7 days": the email may be read days after it was sent.
  const until = longDate(expires);
  const theirs = namedAfter(team, inviter);
  // How the team is named in a sentence ("join Northwind", "join their team") and in the headline.
  const teamInSentence = theirs ? "their team" : team;
  const teamInTitle = theirs ? `${inviter}${/s$/i.test(inviter) ? "'" : "'s"} team` : team;
  // A long team name would make a long button; the sentence above it names the team anyway.
  const buttonLabel = !theirs && team.length <= 28 ? `Join ${team}` : "Join the team";

  const subject = `${inviter} invited you to ${teamInSentence} on camelRun`;
  const preheader = `Use the team's AI agents and API keys, paid from its credit. Joining is free. The link expires on ${until}.`;
  const roleSentence = admin
    ? "as an admin, so you can also invite people and manage billing"
    : "as a member";
  const linkNote = `Opening the link doesn't join you; you'll confirm first. It expires on ${until}.`;
  const about = "camelRun, by camelAI, runs AI agents for teams.";
  const aboutSite = { origin: "https://run.camelai.com", host: "run.camelai.com" };
  const ignoreLine = "If you weren't expecting this invite, you can ignore this email. Nothing happens unless you open the link and join.";

  const text = renderText({
    paragraphs: [
      `${inviter}${inviterEmail && inviterEmail !== inviter ? ` (${inviterEmail})` : ""} invited you to join ${teamInSentence} on camelRun ${roleSentence}. You'll use the team's AI agents and API keys, and its credit pays for what you run. Joining is free.`,
    ],
    button: { label: buttonLabel, url },
    note: linkNote,
    footer: [[...(inviterEmail ? [`Questions? Reply to this email to reach ${inviter}.`] : []), ignoreLine].join("\n")],
    about,
    aboutSite,
  });

  const html = renderHtml({
    subject,
    preheader,
    title: `Join ${teamInTitle} on camelRun`,
    titleHtml: `Join ${safeName(teamInTitle)} on camelRun`,
    paragraphs: [
      `${safeName(inviter)}${inviterEmail && inviterEmail !== inviter ? ` <span class="cr-muted" style="color:${LIGHT.muted};">(${escapeHtml(inviterEmail)})</span>` : ""} invited you to join ${theirs ? teamInSentence : safeName(team)} ${roleSentence}. You'll use the team's AI agents and API keys, and its credit pays for what you run. Joining is free.`,
    ],
    button: { label: buttonLabel, labelHtml: safeName(buttonLabel), url },
    note: linkNote,
    inlineNote: true,
    footer: [ignoreLine],
    footerHtml: [
      ...(inviterEmail ? [`Questions? Reply to this email to reach ${safeName(inviter)}.`] : []),
      ignoreLine,
    ],
    about,
    aboutSite,
  });

  return { subject, html, text };
}
