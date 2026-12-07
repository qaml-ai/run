/**
 * The verification email for a password account: one sentence, one button, the plain link, how long it works, and a
 * line for people who didn't sign up. Sent after signup and on "Send again" (docs/design/account-email.md).
 *
 * A password signup through a team invite has no session until it verifies, so its email names the team (and who
 * invited them, when known): verifying is what lets them in (§6). Names are user text, cut to one line and escaped
 * like the team invite email's.
 */
import { address, checkedUrl, escapeHtml, linkLifetime, oneLine, renderHtml, renderText, strong, type RenderedEmail } from "./layout.ts";

export interface VerifyEmailInput {
  /** https://run.camelai.com/console/verify-email/<token> */
  url: string;
  /** The address being verified (the account's email). */
  email: string;
  /** When the link stops working (24 hours after it was issued). */
  expiresAt: string | number | Date;
  /** A signup through a team invite: the team verifying joins. Without it, the plain verification email. */
  teamName?: string | null;
  /** A signup through a team invite: the name of the person who sent it, when known. */
  inviterName?: string | null;
  /** For tests: the time the email is rendered. */
  now?: number;
}

/** The longest team name an email shows, as in the team invite email (older team names can be 120 characters). */
export const TEAM_NAME_MAX = 60;
/** The longest inviter name, as in the team invite email. */
export const INVITER_NAME_MAX = 80;

/** One line of user text, cut at a word when it's longer than `max` ("Northwind Labs Platform…", never "Experienc…"). */
export function shortName(value: string | null | undefined, max: number): string {
  const line = oneLine(value, Number.MAX_SAFE_INTEGER);
  if (line.length <= max) return line;
  const head = line.slice(0, max - 1);
  const space = head.lastIndexOf(" ");
  // A word boundary in the second half; otherwise (one long word) cut where it is.
  return `${(space >= max / 2 ? head.slice(0, space) : head).replace(/[\s,;:.–-]+$/, "")}…`;
}

export function renderVerifyEmail(input: VerifyEmailInput): RenderedEmail {
  const what = "Verification email";
  const url = checkedUrl(input.url, what);
  const email = address(input.email, what);
  const lifetime = linkLifetime(input.expiresAt, what, input.now);
  if (input.teamName != null) {
    return renderInviteVerifyEmail({
      url,
      email,
      lifetime,
      team: shortName(input.teamName, TEAM_NAME_MAX),
      inviter: shortName(input.inviterName, INVITER_NAME_MAX),
    });
  }

  const subject = "Verify your email for camelRun";
  const title = "Verify your email";
  const button = { label: "Verify email", url };
  const note = `The link works for ${lifetime}.`;
  const footer = ["If you didn't sign up for camelRun, you can ignore this email."];

  const html = renderHtml({
    subject,
    preheader: `Confirm this is your address for camelRun. The link works for ${lifetime}.`,
    title,
    paragraphs: [`Confirm that ${strong(email)} is your email address for camelRun.`],
    button,
    note,
    footer,
  });
  const text = renderText({
    title,
    paragraphs: [`Confirm that ${email} is your email address for camelRun.`],
    button,
    note,
    footer,
  });
  return { subject, html, text };
}

/**
 * The invite signup's email: the team in the subject and headline (once; the body doesn't repeat it), who invited them
 * when known, what verifying does, and a footer telling someone who didn't sign up not to click (a signup under their
 * address joins the team only through this link).
 */
function renderInviteVerifyEmail({ url, email, lifetime, team, inviter }: {
  url: string;
  email: string;
  lifetime: string;
  team: string;
  inviter: string;
}): RenderedEmail {
  // Only a bug sends an empty team name; the email still reads true.
  const name = team || "your team";
  const subject = `Verify your email to join ${name} on camelRun`;
  const title = `Verify your email to join ${name}`;
  const button = { label: "Verify and join", url };
  const note = `The link works for ${lifetime}.`;
  const footer = ["If you didn't sign up for camelRun, ignore this email and don't click the link."];
  const confirm = (who: string) => `Confirm that ${who} is your email address, and you're in.`;
  // Said either way, so "you're in" always follows an invite.
  const invitedBy = (by: string) => (by ? `${by} invited you to join the team.` : "You were invited to join the team.");

  const html = renderHtml({
    subject,
    preheader: `One step left: confirm your email to join ${name} on camelRun. The link works for ${lifetime}.`,
    title,
    paragraphs: [`${invitedBy(escapeHtml(inviter))} ${confirm(strong(email))}`],
    button,
    note,
    footer,
  });
  const text = renderText({
    title,
    paragraphs: [`${invitedBy(inviter)} ${confirm(email)}`],
    button,
    note,
    footer,
  });
  return { subject, html, text };
}
