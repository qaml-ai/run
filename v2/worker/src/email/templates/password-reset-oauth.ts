/**
 * Someone asked to reset the password of an account that signs in with Google or GitHub and has no password. The email
 * says so, names the provider, and links to the sign-in page. It's sent in place of a reset link, so "Forgot password?"
 * answers the same whatever the account (docs/design/account-email.md §4).
 */
import { address, checkedUrl, renderHtml, renderText, strong, type RenderedEmail } from "./layout.ts";

export type SignInProvider = "google" | "github";

export interface PasswordResetOAuthEmailInput {
  /** The account's email. */
  email: string;
  /** How the account signs in, in the order to name them. */
  providers: SignInProvider[];
  /** The console's sign-in page: https://run.camelai.com/console/ */
  signInUrl: string;
  /** Unused; accepted so every account email takes the same options. */
  now?: number;
}

const NAMES: Record<SignInProvider, string> = { google: "Google", github: "GitHub" };

export function renderPasswordResetOAuthEmail(input: PasswordResetOAuthEmailInput): RenderedEmail {
  const what = "Password reset (Google or GitHub) email";
  const url = checkedUrl(input.signInUrl, what);
  const email = address(input.email, what);
  const known = [...new Set(input.providers)].filter(provider => provider in NAMES);
  // Only a bug sends this with no provider; the email still reads true.
  const names = (known.length ? known : (["google", "github"] as const)).map(provider => NAMES[provider]);
  const either = names.join(" or ");
  const buttons = names.map(name => `Continue with ${name}`);

  const subject = `You sign in to camelRun with ${either}`;
  const title = `You sign in with ${either}`;
  const button = { label: "Go to sign-in", url };
  const footer = ["If you didn't ask for this, you can ignore this email. Nothing about your account changed."];
  const reason = (who: string) =>
    `We got a request to reset the password for ${who}. This account has no password, so there's nothing to reset.`;

  const html = renderHtml({
    subject,
    preheader: `Your camelRun account doesn't use a password. Sign in with ${either} instead.`,
    title,
    paragraphs: [
      reason(strong(email)),
      `On the sign-in page, choose ${buttons.map(label => `<strong class="cr-text" style="font-weight:600;">${label}</strong>`).join(" or ")}.`,
    ],
    button,
    footer,
  });
  const text = renderText({
    title,
    paragraphs: [reason(email), `On the sign-in page, choose ${buttons.join(" or ")}.`],
    button,
    footer,
  });
  return { subject, html, text };
}
