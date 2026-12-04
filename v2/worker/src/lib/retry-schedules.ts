// The backoff schedules of the durable outboxes, on `backoffMs` (lib/reliable.ts) without jitter. These retries are
// rows with a next-attempt time that an alarm picks up, not in-memory loops, so they use the schedule, not `retry`.

import { backoffMs } from "./reliable.ts";

/** ChannelDO outbox: after failed attempt n (1-based), wait 2^n s, at most 64 s (2, 4, ... 64, 64). */
export function outboxBackoffMs(attempts: number): number {
  return backoffMs(attempts + 1, { baseMs: 1_000, maxMs: 64_000, jitter: false });
}

/** AgentDO app webhook deliveries: after failed attempt n (1-based), wait 2^n s, at most 256 s. */
export function appWebhookBackoffMs(attempts: number): number {
  return backoffMs(attempts + 1, { baseMs: 1_000, maxMs: 256_000, jitter: false });
}
