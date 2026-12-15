import { isProductionRuntime } from "../lib/runtime-env.ts";
import type { Env } from "../types.ts";
import type { EmailMessage } from "./index.ts";
import type { Sender } from "./validation.ts";

type OutboxMessage = Omit<EmailMessage, "from"> & { from: Sender };
type Entry = OutboxMessage & { messageId: string };
const messages: Entry[] = [];

type OutboxEnv = Pick<Env, "EMAIL" | "EMAIL_OUTBOX" | "CAMELFS_BACKEND" | "STRIPE_MODE">;

export function emailConfigured(env: OutboxEnv): boolean {
  return Boolean(env.EMAIL || memoryOutbox(env));
}

export function memoryOutbox(env: OutboxEnv): Entry[] | undefined {
  return env.EMAIL_OUTBOX === "memory" && !isProductionRuntime(env) ? messages : undefined;
}

export function recordMessage(outbox: Entry[], message: OutboxMessage): string {
  const messageId = `memory-${crypto.randomUUID()}`;
  outbox.push({ ...structuredClone(message), messageId });
  if (outbox.length > 100) outbox.shift();
  return messageId;
}
