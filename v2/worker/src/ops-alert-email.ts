import { emailConfigured, sendEmail } from "./email/index.ts";
import { escapeHtml } from "./email/templates/layout.ts";
import { validAddress } from "./email/validation.ts";
import { opsEmailRecipients } from "./ops-alert-events.ts";
import type { Env, QueueMessagePayload } from "./types.ts";

export function opsEmailConfigured(env: Partial<Env>, recipients = opsEmailRecipients(env)): boolean {
  return emailConfigured(env) && recipients.some(validAddress);
}

export async function sendOpsEmail(env: Env, item: Extract<QueueMessagePayload, { kind: "webhook" }>, recipients: string[]): Promise<void> {
  const { eventType, eventId, createdAt, payload } = item;
  const text = `${eventType}\nID: ${eventId}\nTime: ${new Date(createdAt).toISOString()}\n\n${JSON.stringify(payload, null, 2)}`;
  const message = { subject: `[camelRun ops] ${eventType}`, text, html: `<pre>${escapeHtml(text)}</pre>`, tag: "ops_alert" };
  const results = await Promise.all(recipients.map((to) => sendEmail(env, { ...message, to })));
  // Permanent rejections are final. The synchronous test must report them to the caller too.
  let shouldThrow = false;
  for (const result of results) {
    if (result.status === "sent") continue;
    const reason = result.status === "failed" ? result.error : result.status;
    console.error(JSON.stringify({ event: "ops_alert_email_failed", eventType, eventId, reason }));
    if (eventType === "ops.test" || (result.status === "failed" && result.retryable)) shouldThrow = true;
  }
  if (shouldThrow) throw new Error("Ops alert email failed");
}
