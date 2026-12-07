import type { EmailMessage } from "./index.ts";

export const ADMIN_TEST_SUBJECT = "camelRun test email";
export const ADMIN_TEST_TEXT = "This is a test message from camelRun. Email sending works.";

export function adminTestMessage(to: string): EmailMessage {
  const html = ADMIN_TEST_TEXT.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;");
  return { to, subject: ADMIN_TEST_SUBJECT, text: ADMIN_TEST_TEXT, html: `<p>${html}</p>`, tag: "admin_test" };
}
