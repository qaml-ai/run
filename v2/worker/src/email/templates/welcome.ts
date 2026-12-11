/**
 * Hosted camelRun welcome email sent once per newly verified account.
 */
import type { EmailMessage } from "../index.ts";
import { escapeHtml, type RenderedEmail } from "./layout.ts";

export const WELCOME_EMAIL_TAG = "welcome";
export const WELCOME_EMAIL_SUBJECT = "Welcome to camelRun";
export const WELCOME_EMAIL_FROM = { name: "Miguel Salinas", email: "miguel@mail.camelai.com" } as const;
export const WELCOME_EMAIL_REPLY_TO = "miguel@camelai.com";
export const WELCOME_EMAIL_LINKS = {
  docs: "https://run.camelai.com/docs",
  quickstart: "https://camelai.com/docs/camelrun/quickstart",
  calendar: "https://calendar.app.google/VhZUfhtgwCQg5RRC8",
} as const;

function link(url: string): string {
  const escaped = escapeHtml(url);
  return `<a href="${escaped}">${escaped}</a>`;
}

export function renderWelcomeEmail(): RenderedEmail {
  const { docs, quickstart, calendar } = WELCOME_EMAIL_LINKS;
  const text = [
    "Hey,",
    "",
    `Thanks for signing up for camelRun. Here are the docs to get started: ${docs} (or jump straight into the quickstart: ${quickstart}).`,
    "",
    `If you run into anything or want to talk through what you're building, just reply to this email. You can also grab time with me here: ${calendar}.`,
    "",
    "Miguel",
  ].join("\n");

  const html = [
    "<p>Hey,</p>",
    `<p>Thanks for signing up for camelRun. Here are the docs to get started: ${link(docs)} (or jump straight into the quickstart: ${link(quickstart)}).</p>`,
    `<p>If you run into anything or want to talk through what you&#39;re building, just reply to this email. You can also grab time with me here: ${link(calendar)}.</p>`,
    "<p>Miguel</p>",
  ].join("\n");

  return { subject: WELCOME_EMAIL_SUBJECT, html, text };
}

export function welcomeEmailMessage(to: string): EmailMessage {
  return {
    to,
    tag: WELCOME_EMAIL_TAG,
    from: WELCOME_EMAIL_FROM,
    replyTo: WELCOME_EMAIL_REPLY_TO,
    ...renderWelcomeEmail(),
  };
}
