/**
 * Hosted camelRun welcome email sent once per newly verified account.
 */
import type { EmailMessage } from "../index.ts";
import type { RenderedEmail } from "./layout.ts";

export const WELCOME_EMAIL_TAG = "welcome";
export const WELCOME_EMAIL_SUBJECT = "Welcome to camelRun";
export const WELCOME_EMAIL_FROM = { name: "Miguel Salinas", email: "miguel@mail.camelai.com" } as const;
export const WELCOME_EMAIL_REPLY_TO = "miguel@camelai.com";
export const WELCOME_EMAIL_LINKS = {
  console: "https://run.camelai.com/console/",
  docs: "https://run.camelai.com/docs",
  quickstart: "https://camelai.com/docs/camelrun/quickstart",
  calendar: "https://calendar.app.google/VhZUfhtgwCQg5RRC8",
} as const;

export function renderWelcomeEmail(): RenderedEmail {
  const { console: consoleUrl, docs, quickstart, calendar } = WELCOME_EMAIL_LINKS;
  const text = [
    "Hey,",
    "",
    "Thanks for signing up for camelRun. Your account starts with $1 in starter credit on azure/gpt-6-luna, plus $5 for running time (~100 hours) when you use your own model key.",
    "",
    `Three quick ways to build your first agent in the console (${consoleUrl}):`,
    "- Browser: chat with an agent in Get started.",
    "- Code or MCP: call it from curl, TypeScript, or Python, or connect Claude Code, Codex, or ChatGPT over MCP.",
    "- Channels: connect Telegram, Slack, or email so an agent replies there.",
    "",
    `Prefer a walkthrough? Start with the quickstart (${quickstart}) or browse the docs (${docs}).`,
    "",
    `What are you trying to build? If anything felt confusing or got in your way, just reply to this email — I read every one. You can also grab time on my calendar (${calendar}).`,
    "",
    "Miguel",
  ].join("\n");

  const html = [
    "<p>Hey,</p>",
    "<p>Thanks for signing up for camelRun. Your account starts with $1 in starter credit on <code>azure/gpt-6-luna</code>, plus $5 for running time (~100 hours) when you use your own model key.</p>",
    `<p>Three quick ways to build your first agent in <a href="${consoleUrl}">the console</a>:</p>`,
    "<ul>",
    "<li><strong>Browser:</strong> chat with an agent in Get started.</li>",
    "<li><strong>Code or MCP:</strong> call it from curl, TypeScript, or Python, or connect Claude Code, Codex, or ChatGPT over MCP.</li>",
    "<li><strong>Channels:</strong> connect Telegram, Slack, or email so an agent replies there.</li>",
    "</ul>",
    `<p>Prefer a walkthrough? Start with the <a href="${quickstart}">quickstart</a> or browse the <a href="${docs}">docs</a>.</p>`,
    `<p>What are you trying to build? If anything felt confusing or got in your way, just reply to this email — I read every one. You can also <a href="${calendar}">grab time on my calendar</a>.</p>`,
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
