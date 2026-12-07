/**
 * The password reset email for a password account: what was asked for, one button, the plain link, how long it works,
 * that it signs other browsers out, and a line for people who didn't ask. The same request for an address with no
 * account sends nothing; for a Google or GitHub account it sends `renderPasswordResetOAuthEmail` instead.
 */
import { address, checkedUrl, linkLifetime, renderHtml, renderText, strong, type RenderedEmail } from "./layout.ts";

export interface PasswordResetEmailInput {
  /** https://run.camelai.com/console/reset-password/<token> */
  url: string;
  /** The account's email. */
  email: string;
  /** When the link stops working (30 minutes after it was issued). */
  expiresAt: string | number | Date;
  /** For tests: the time the email is rendered. */
  now?: number;
}

export function renderPasswordResetEmail(input: PasswordResetEmailInput): RenderedEmail {
  const what = "Password reset email";
  const url = checkedUrl(input.url, what);
  const email = address(input.email, what);
  const lifetime = linkLifetime(input.expiresAt, what, input.now);

  const subject = "Reset your camelRun password";
  const title = "Reset your password";
  const button = { label: "Choose a new password", url };
  const note = `The link works once, for the next ${lifetime}. A new password signs you out of camelRun in other browsers. Your API keys and agents keep working.`;
  const footer = ["If you didn't ask for this, you can ignore this email. Your password stays the same."];

  const html = renderHtml({
    subject,
    preheader: `Choose a new password. The link works for ${lifetime}.`,
    title,
    paragraphs: [`We got a request to reset the password for ${strong(email)}.`],
    button,
    note,
    footer,
  });
  const text = renderText({
    title,
    paragraphs: [`We got a request to reset the password for ${email}.`],
    button,
    note,
    footer,
  });
  return { subject, html, text };
}
