/**
 * The team invite email: someone on a camelRun team invited a coworker. One message, one button, the plain link, how
 * long it works, and a line for people who didn't expect it. HTML for mail clients (tables, inline styles, a dark-mode
 * stylesheet for the clients that read one) and a plain-text twin. Every name in it is user text and is escaped; the
 * team name is also capped, and names never become links.
 */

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

export interface RenderedEmail {
  subject: string;
  html: string;
  text: string;
}

const TEAM_NAME_MAX = 60;
const PERSON_NAME_MAX = 80;

// The console's palette: paper and ink, square corners, no accent on a button.
const LIGHT = { page: "#efede6", panel: "#f6f4ee", border: "#d5d2c9", text: "#111113", muted: "#3f3f45", button: "#111113", buttonText: "#f6f4ee" };
const DARK = { page: "#0b0b0c", panel: "#101013", border: "#232329", text: "#f4f2ea", muted: "#b3b1aa", button: "#f4f2ea", buttonText: "#0b0b0c" };
const SANS = "-apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, Helvetica, Arial, sans-serif";
const MONO = "ui-monospace, SFMono-Regular, Menlo, Consolas, 'Liberation Mono', monospace";

/** One line of user text: no control characters or line breaks, runs of spaces as one, at most `max` characters. */
function oneLine(value: string | null | undefined, max: number): string {
  const line = String(value ?? "").replace(/[\u0000-\u001f\u007f-\u009f\u2028\u2029]+/g, " ").replace(/\s+/g, " ").trim();
  return line.length > max ? `${line.slice(0, max - 1).trimEnd()}…` : line;
}

function escapeHtml(value: string): string {
  return value
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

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
  const inviterEmail = oneLine(input.inviterEmail, 254) || undefined;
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

  const text = [
    `${inviter}${inviterEmail && inviterEmail !== inviter ? ` (${inviterEmail})` : ""} invited you to join ${teamInSentence} on camelRun ${roleSentence}. You'll use the team's AI agents and API keys, and its credit pays for what you run. Joining is free.`,
    "",
    `${buttonLabel}:`,
    url,
    "",
    linkNote,
    "",
    inviterEmail ? `Questions? Reply to this email to reach ${inviter}.` : "",
    "If you weren't expecting this invite, you can ignore this email. Nothing happens unless you open the link and join.",
    "",
    `${about} https://run.camelai.com`,
  ].filter((line, index, lines) => line !== "" || lines[index - 1] !== "").join("\n");

  const t = LIGHT;
  const html = `<!DOCTYPE html>
<html lang="en" xmlns="http://www.w3.org/1999/xhtml">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="x-apple-disable-message-reformatting">
<meta name="color-scheme" content="light dark">
<meta name="supported-color-schemes" content="light dark">
<title>${escapeHtml(subject)}</title>
<style>
  :root { color-scheme: light dark; supported-color-schemes: light dark; }
  body { margin: 0; padding: 0; width: 100% !important; -webkit-text-size-adjust: 100%; }
  a { text-decoration: underline; }
  @media (max-width: 600px) {
    .cr-panel { padding: 28px 22px !important; }
    .cr-h1 { font-size: 22px !important; line-height: 28px !important; }
    .cr-button-row { width: 100% !important; }
    .cr-button a { display: block !important; }
  }
  @media (prefers-color-scheme: dark) {
    .cr-page { background-color: ${DARK.page} !important; }
    .cr-panel { background-color: ${DARK.panel} !important; border-color: ${DARK.border} !important; }
    .cr-rule { border-color: ${DARK.border} !important; }
    .cr-text { color: ${DARK.text} !important; }
    .cr-muted { color: ${DARK.muted} !important; }
    .cr-button { background-color: ${DARK.button} !important; }
    .cr-button a { color: ${DARK.buttonText} !important; }
  }
  [data-ogsc] .cr-page { background-color: ${DARK.page} !important; }
  [data-ogsc] .cr-panel { background-color: ${DARK.panel} !important; border-color: ${DARK.border} !important; }
  [data-ogsc] .cr-text { color: ${DARK.text} !important; }
  [data-ogsc] .cr-muted { color: ${DARK.muted} !important; }
  [data-ogsb] .cr-button { background-color: ${DARK.button} !important; }
  [data-ogsc] .cr-button a { color: ${DARK.buttonText} !important; }
</style>
</head>
<body class="cr-page" style="margin:0;padding:0;background-color:${t.page};">
<div style="display:none;max-height:0;overflow:hidden;opacity:0;mso-hide:all;">${escapeHtml(preheader)}&#8199;&#847;&#8199;&#847;&#8199;&#847;&#8199;&#847;&#8199;&#847;&#8199;&#847;</div>
<table role="presentation" class="cr-page" width="100%" cellpadding="0" cellspacing="0" border="0" style="background-color:${t.page};">
  <tr>
    <td align="center" style="padding:40px 16px;">
      <table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" style="max-width:520px;">
        <tr>
          <td style="padding:0 0 20px 0;font-family:${SANS};">
            <span class="cr-text" style="font-family:${SANS};font-size:17px;line-height:22px;font-weight:700;color:${t.text};letter-spacing:-0.01em;">camelRun</span>
          </td>
        </tr>
        <tr>
          <td class="cr-panel" style="background-color:${t.panel};border:1px solid ${t.border};padding:36px 36px 32px 36px;">
            <h1 class="cr-text cr-h1" style="margin:0 0 12px 0;font-family:${SANS};font-size:24px;line-height:30px;font-weight:600;color:${t.text};letter-spacing:-0.01em;">Join ${safeName(teamInTitle)} on camelRun</h1>
            <p class="cr-text" style="margin:0 0 28px 0;font-family:${SANS};font-size:15px;line-height:24px;color:${t.text};">
              ${safeName(inviter)}${inviterEmail && inviterEmail !== inviter ? ` <span class="cr-muted" style="color:${t.muted};">(${escapeHtml(inviterEmail)})</span>` : ""} invited you to join ${theirs ? teamInSentence : safeName(team)} ${roleSentence}. You'll use the team's AI agents and API keys, and its credit pays for what you run. Joining is free.
            </p>
            <table role="presentation" class="cr-button-row" cellpadding="0" cellspacing="0" border="0" style="margin:0 0 28px 0;">
              <tr>
                <td class="cr-button" align="center" bgcolor="${t.button}" style="background-color:${t.button};">
                  <a href="${escapeHtml(url)}" target="_blank" style="display:inline-block;padding:13px 22px;font-family:${SANS};font-size:15px;line-height:20px;font-weight:600;color:${t.buttonText};text-decoration:none;">${safeName(buttonLabel)}</a>
                </td>
              </tr>
            </table>
            <p class="cr-muted" style="margin:0 0 8px 0;font-family:${SANS};font-size:13px;line-height:20px;color:${t.muted};">${escapeHtml(linkNote)} If the button doesn't work, paste this into your browser:</p>
            <p style="margin:0;font-family:${MONO};font-size:11px;line-height:17px;word-break:break-all;"><a class="cr-muted" href="${escapeHtml(url)}" target="_blank" style="color:${t.muted};">${escapeHtml(url)}</a></p>
          </td>
        </tr>
        <tr>
          <td style="padding:20px 0 0 0;font-family:${SANS};">
            ${inviterEmail ? `<p class="cr-muted" style="margin:0 0 8px 0;font-size:12px;line-height:18px;color:${t.muted};">Questions? Reply to this email to reach ${safeName(inviter)}.</p>` : ""}
            <p class="cr-muted" style="margin:0 0 8px 0;font-size:12px;line-height:18px;color:${t.muted};">If you weren't expecting this invite, you can ignore this email. Nothing happens unless you open the link and join.</p>
            <p class="cr-muted" style="margin:0;font-size:12px;line-height:18px;color:${t.muted};">${about} <a class="cr-muted" href="https://run.camelai.com" target="_blank" style="color:${t.muted};">run.camelai.com</a></p>
          </td>
        </tr>
      </table>
    </td>
  </tr>
</table>
</body>
</html>`;

  return { subject, html, text };
}
