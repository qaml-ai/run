import { isProductionRuntime } from "../lib/runtime-env.ts";
import type { Env } from "../types.ts";
import type { EmailMessage } from "./index.ts";

type Entry = EmailMessage & { messageId: string };
const messages: Entry[] = [];

export function emailConfigured(env: Env): boolean {
  return Boolean(env.EMAIL || memoryOutbox(env));
}

export function memoryOutbox(env: Env): Entry[] | undefined {
  return env.EMAIL_OUTBOX === "memory" && !isProductionRuntime(env) ? messages : undefined;
}

export function recordMessage(outbox: Entry[], message: EmailMessage): string {
  const messageId = `memory-${crypto.randomUUID()}`;
  outbox.push({ ...structuredClone(message), messageId });
  if (outbox.length > 100) outbox.shift();
  return messageId;
}
