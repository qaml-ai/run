import type { Env } from "../types.ts";
import { logEvent, withTimeout } from "../lib/reliable.ts";
import { classifyEmailError } from "./errors.ts";
import { memoryOutbox, recordMessage } from "./outbox.ts";
import { cleanFromName, parseSender, validMessage } from "./validation.ts";

export type EmailMessage = {
  to: string;
  subject: string;
  html: string;
  text: string;
  replyTo?: string;
  fromName?: string;
  tag: string;
  headers?: Record<string, string>;
};
export type SendResult =
  | { status: "sent"; messageId: string }
  | { status: "not_configured" }
  | { status: "failed"; error: string; retryable: boolean };

export function emailConfigured(env: Env): boolean {
  return Boolean(env.EMAIL || memoryOutbox(env));
}

export async function sendEmail(env: Env, message: EmailMessage, opts: { signal?: AbortSignal } = {}): Promise<SendResult> {
  const start = Date.now();
  let result: SendResult;
  try {
    const binding = env.EMAIL;
    const outbox = memoryOutbox(env);
    const { EMAIL_FROM = "camelRun <no-reply@mail.camelai.com>" } = env;
    const sender = parseSender(EMAIL_FROM);
    if (!outbox && !binding) result = { status: "not_configured" };
    else if (!sender) result = { status: "failed", error: "invalid_sender", retryable: false };
    else if (!validMessage(message)) result = { status: "failed", error: "invalid_message", retryable: false };
    else {
      const { fromName: rawName, ...envelope } = message;
      const { to, subject, html, text, replyTo, headers } = envelope;
      const fromName = cleanFromName(rawName);
      const from = fromName ? { email: typeof sender === "string" ? sender : sender.email, name: fromName } : sender;
      const { messageId } = await withTimeout(
        () => outbox ? { messageId: recordMessage(outbox, { ...envelope, ...(fromName && { fromName }) }) } : binding!.send({
          from, to, subject, html, text, ...(replyTo !== undefined && { replyTo }), ...(headers && { headers }),
        }),
        10_000, "email_send", opts,
      );
      // A binding may acknowledge delivery without returning a receipt.
      result = { status: "sent", messageId: messageId ?? "" };
    }
  } catch (error) {
    result = classifyEmailError(error);
  }
  logEvent("email_send", {
    tag: typeof message?.tag === "string" && /^[a-zA-Z0-9_-]{1,64}$/.test(message.tag) ? message.tag : "unknown",
    result: result.status, latencyMs: Date.now() - start, ...(result.status === "failed" && { error: result.error }),
  });
  return result;
}
