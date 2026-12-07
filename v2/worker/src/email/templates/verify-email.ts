/**
 * The verification email for a password account: one sentence, one button, the plain link, how long it works, and a
 * line for people who didn't sign up. Sent after signup and on "Send again" (docs/design/account-email.md).
 */
import { address, checkedUrl, linkLifetime, renderHtml, renderText, strong, type RenderedEmail } from "./layout.ts";

export interface VerifyEmailInput {
  /** https://run.camelai.com/console/verify-email/<token> */
  url: string;
  /** The address being verified (the account's email). */
  email: string;
  /** When the link stops working (24 hours after it was issued). */
  expiresAt: string | number | Date;
  /** For tests: the time the email is rendered. */
  now?: number;
}

export function renderVerifyEmail(input: VerifyEmailInput): RenderedEmail {
  const what = "Verification email";
  const url = checkedUrl(input.url, what);
  const email = address(input.email, what);
  const lifetime = linkLifetime(input.expiresAt, what, input.now);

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
