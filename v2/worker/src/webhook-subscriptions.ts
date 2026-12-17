import { ApiError } from "./types.ts";

/**
 * Webhook endpoints per tenant, enabled or paused; `POST /v2/webhooks` past it is `409 webhook_limit_reached`, and a
 * tenant already above it keeps its endpoints. Chosen from our delivery costs, not copied from v1's 16: every event is
 * POSTed to every matching endpoint, all started at once in one invocation (`deliverWebhookMessage`), and a failure
 * retries the whole message to all of them, so each endpoint adds a POST to every event and every retry. Past 6 the
 * sends also queue behind Workers' 6 open connections while their 10 s deadlines run, so slow receivers can time out
 * healthy ones (a delivery-code issue no cap fully fixes: the outboxes drain 10 events at once). One endpoint takes any
 * number of event types, so 12 covers one per receiver (production, staging, a few Zaps or workflows); raising it later
 * breaks no one, lowering it would. See docs/operations/unreleased/webhook-create-idempotent.md.
 */
export const MAX_WEBHOOKS_PER_TENANT = 12;

const INVALID_EVENTS = 'events must be an array of event type strings, such as ["run.completed"]. Leave it out to get every event.';

function isEventType(value: unknown): value is string {
  return typeof value === "string" && value.trim().length > 0;
}

/** `events` as POST /v2/webhooks takes it (V2-L20): absent, null or [] is every event; else non-empty strings, kept as sent. */
export function parseWebhookEvents(value: unknown): string[] {
  if (value == null) return ["*"];
  if (!Array.isArray(value)) throw new ApiError(400, "invalid_request", INVALID_EVENTS);
  for (const entry of value) {
    if (!isEventType(entry)) throw new ApiError(400, "invalid_request", INVALID_EVENTS);
  }
  return value.length ? value : ["*"];
}

/**
 * A stored `events` as delivery reads it. Rows from before V2-L20 can hold anything: a string is the one type it names,
 * an array keeps its non-empty strings, and anything else (or an array with none) is null: that webhook gets nothing.
 */
export function storedWebhookEvents(value: unknown): string[] | null {
  if (isEventType(value)) return [value];
  if (!Array.isArray(value)) return null;
  const events = value.filter(isEventType);
  return events.length || !value.length ? events : null;
}
