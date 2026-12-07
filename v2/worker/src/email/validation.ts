import type { EmailMessage } from "./index.ts";

const control = /[\x00-\x1f\x7f]/;
const mailbox = /^[A-Z0-9.!#$%&'*+/=?^_`{|}~-]+@[A-Z0-9](?:[A-Z0-9-]*[A-Z0-9])?(?:\.[A-Z0-9](?:[A-Z0-9-]*[A-Z0-9])?)+$/i;

export function validAddress(value: unknown): value is string {
  return typeof value === "string" && mailbox.test(value) && !value.startsWith(".") && !value.includes("..") && !value.includes(".@");
}

export function cleanFromName(value: unknown, limit = 64) {
  if (typeof value !== "string") return "";
  const name = value.replace(/[\p{Cc}"'<>]/gu, "").trim().replace(/\s+/gu, " ");
  return [...name].slice(0, limit).join("").trimEnd();
}

export function parseSender(value: unknown) {
  if (typeof value !== "string" || control.test(value)) return undefined;
  const sender = value.trim();
  if (validAddress(sender)) return sender;
  const named = /^([^<>]+?)\s*<([^<>]+)>$/.exec(sender);
  if (named && named[1].trim() && validAddress(named[2])) return { email: named[2], name: named[1].trim() };
  return undefined;
}

export function validMessage(message: EmailMessage): boolean {
  if (!validAddress(message.to) || (message.replyTo !== undefined && !validAddress(message.replyTo))) return false;
  if (typeof message.subject !== "string" || control.test(message.subject)) return false;
  if (typeof message.text !== "string" || typeof message.html !== "string" || !(message.text || message.html)) return false;
  const { headers } = message;
  if (headers === undefined) return true;
  if (!headers || typeof headers !== "object" || Array.isArray(headers)) return false;
  return Object.entries(headers).every(([name, value]) =>
    /^(?:[A-Z0-9-]+|X-[A-Z0-9_-]+)$/i.test(name) && typeof value === "string" && !control.test(value));
}
