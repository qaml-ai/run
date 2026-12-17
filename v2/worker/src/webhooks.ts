import { eventSchema, v3Event, type EventSchema } from "./event-schema.ts";
import { EGRESS_DEADLINES, withDeadline } from "./lib/egress.ts";
import { fetchWithoutRedirects, UnexpectedRedirect } from "./lib/no-redirect.ts";
import { assertSafeWebhookUrl } from "./lib/webhook-url.ts";
import { openSecret, randomId, signStandardWebhook, signWebhookPayload, vaultKeys } from "./crypto.ts";
import { CMA_WEBHOOK_TEST_EVENT, cmaWebhookData, cmaWebhookEnvelope } from "./compat/anthropic/webhook-events.ts";
import { DISABLED_INVALID_ADDRESS, DISABLED_REDIRECT } from "./compat/anthropic/webhook-store.ts";
import type { WebhookCreateResult, WebhookDelivery, WebhookDeliveryResult, WebhookPatch, WebhookTargetRecord, WebhookView } from "./tenant-do.ts";
import { getTenantStub } from "./tenant-rpc.ts";
import { ApiError, type Env, type QueueMessagePayload } from "./types.ts";
import { recordCriticalSignal } from "./critical-signal.ts";
import { apiError } from "./lib/error-codes.ts";
import { isOpsAlertEvent, opsEmailRecipients } from "./ops-alert-events.ts";
import type { TaskNotifyMessage } from "./lib/task-notify.ts";

export type { WebhookCreateResult, WebhookView };

export const MAX_WEBHOOK_RETRY_AFTER_MS = 300_000;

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

export class WebhookRetryableError extends Error {
  readonly status: number;
  readonly retryAfterMs?: number;

  constructor(message: string, status: number, retryAfterMs?: number) {
    super(message);
    this.name = "WebhookRetryableError";
    this.status = status;
    this.retryAfterMs = retryAfterMs;
  }
}

export function parseRetryAfterMs(headerValue: string | null, now = Date.now()): number | undefined {
  const trimmed = headerValue?.trim();
  if (!trimmed) return undefined;
  if (/^\d+$/.test(trimmed)) {
    const seconds = Number(trimmed);
    if (!Number.isFinite(seconds)) return undefined;
    return Math.min(MAX_WEBHOOK_RETRY_AFTER_MS, Math.max(1_000, seconds * 1_000));
  }
  const parsedAt = Date.parse(trimmed);
  if (!Number.isFinite(parsedAt)) return undefined;
  return Math.min(MAX_WEBHOOK_RETRY_AFTER_MS, Math.max(1_000, parsedAt - now));
}

export async function createWebhookRecord(
  env: Env,
  tenantId: string,
  input: { url: string; events?: unknown; secret?: unknown; schemaVersion?: unknown },
  defaultSchema: EventSchema = "v2",
): Promise<WebhookCreateResult> {
  assertSafeWebhookUrl(input.url, env);
  const events = parseWebhookEvents(input.events);
  return getTenantStub(env, tenantId).createWebhook({ ...input, events, schemaVersion: eventSchema(input.schemaVersion, defaultSchema) });
}

export async function listWebhookRecords(env: Env, tenantId: string): Promise<WebhookView[]> {
  return getTenantStub(env, tenantId).listWebhooks();
}

export async function updateWebhookRecord(env: Env, tenantId: string, webhookId: string, body: unknown): Promise<WebhookView> {
  if (!body || typeof body !== "object" || Array.isArray(body)) {
    throw new ApiError(400, "invalid_request", "Send a JSON object with url, events or enabled");
  }
  const input = body as Record<string, unknown>;
  if ("schemaVersion" in input) throw new ApiError(400, "invalid_request", "Webhook schemaVersion is immutable");
  if ("secret" in input) {
    throw new ApiError(400, "invalid_request", "A webhook's secret can't be changed. Delete the webhook and add it again for a new secret.");
  }
  const patch: WebhookPatch = {};
  if (input.url !== undefined) {
    assertSafeWebhookUrl(input.url, env);
    patch.url = input.url as string;
  }
  // As on create (V2-L20): null or [] is every event.
  if (input.events !== undefined) patch.events = parseWebhookEvents(input.events);
  if (input.enabled !== undefined) {
    if (typeof input.enabled !== "boolean") throw new ApiError(400, "invalid_request", "enabled must be true or false");
    patch.enabled = input.enabled;
  }
  if (!Object.keys(patch).length) throw new ApiError(400, "invalid_request", "Send at least one of url, events or enabled");

  const hook = await getTenantStub(env, tenantId).updateWebhook(webhookId, patch);
  if (!hook) throw new ApiError(404, "not_found", "Webhook not found");
  return hook;
}

export async function deleteWebhookRecord(
  env: Env,
  tenantId: string,
  webhookId: string,
): Promise<boolean> {
  return getTenantStub(env, tenantId).deleteWebhook(webhookId);
}

export async function enqueueWebhookEvent(
  env: Env,
  tenantId: string,
  eventType: string,
  payload: Record<string, unknown>,
): Promise<void> {
  try {
    const msg: Extract<QueueMessagePayload, { kind: "webhook" }> = {
      kind: "webhook",
      tenantId,
      eventType,
      eventId: randomId("evt", 8),
      createdAt: Date.now(),
      payload,
    };
    if (env.EVENTS_QUEUE) {
      await env.EVENTS_QUEUE.send(msg);
    } else {
      await deliverWebhookMessage(env, msg);
    }
  } catch (error) {
    // Best effort by design (voice session events, admin notices); the loss is logged, never silent.
    // Run-terminal and channel-reply deliveries go through the AgentDO outbox instead.
    console.error({
      message: "Webhook event dropped",
      tenantId,
      eventType,
      error: error instanceof Error ? error.message : String(error),
    });
    recordCriticalSignal(env.ANALYTICS, "outbound_delivery_dropped", { tenantId, detail: `webhook ${eventType}: enqueue failed` });
  }
}

/**
 * The events queue consumer's `max_retries` in every wrangler config (tests/config-docs.test.ts checks it). A message is
 * delivered at most this many times plus one; after that the platform moves it to the dead-letter queue (`<queue>-dlq`).
 */
export const EVENTS_QUEUE_MAX_RETRIES = 5;
/** Backoff between attempts: 30 s, doubling, at most 15 minutes. A receiver's Retry-After (at most 5 minutes) wins. */
export const EVENTS_QUEUE_RETRY_BASE_SECONDS = 30;
export const EVENTS_QUEUE_RETRY_MAX_SECONDS = 900;

export function eventsQueueRetryDelaySeconds(attempts: number): number {
  const n = Math.max(1, Math.floor(attempts));
  return Math.min(EVENTS_QUEUE_RETRY_MAX_SECONDS, EVENTS_QUEUE_RETRY_BASE_SECONDS * 2 ** (n - 1));
}

/** What a log line or alert may say about a queued message: ids and kinds, never its payload or reply text. */
export function describeQueueMessage(body: QueueMessagePayload): Record<string, string> {
  if (body.kind === "webhook") return { kind: body.kind, tenantId: body.tenantId, eventType: body.eventType, eventId: body.eventId };
  if (body.kind === "channel_reply") return { kind: body.kind, tenantId: body.tenantId, channelId: body.channelId, runId: body.runId };
  if (body.kind === "cma_webhook") return { kind: body.kind, tenantId: body.tenantId, eventType: body.eventType, eventId: body.eventId, endpointId: body.endpointId };
  // Never the URL: a notify URL can carry its own token (a Slack or Zapier hook).
  if (body.kind === "task_notify") return { kind: body.kind, tenantId: body.tenantId, eventType: body.eventType, eventId: body.eventId };
  return { kind: body.kind, tenantId: body.tenantId };
}

export async function processEventsQueueBatch(
  batch: MessageBatch<QueueMessagePayload>,
  env: Env,
): Promise<void> {
  for (const msg of batch.messages) {
    try {
      const body = msg.body;
      if (body.kind === "webhook") {
        await deliverWebhookMessage(env, body, false, msg.attempts);
      } else if (body.kind === "channel_reply") {
        await deliverChannelReplyMessage(env, body);
      } else if (body.kind === "cma_webhook") {
        await deliverCmaWebhookMessage(env, body, msg.attempts);
      } else if (body.kind === "task_notify") {
        await deliverTaskNotifyMessage(env, body, msg.attempts);
      }
      msg.ack();
    } catch (error) {
      const delaySeconds = error instanceof WebhookRetryableError && error.retryAfterMs !== undefined
        ? Math.max(1, Math.ceil(error.retryAfterMs / 1_000))
        : eventsQueueRetryDelaySeconds(msg.attempts);
      if (msg.attempts > EVENTS_QUEUE_MAX_RETRIES) {
        // The last attempt: the platform moves the message to the dead-letter queue (or drops it where none is set).
        console.error(JSON.stringify({
          event: "event_delivery_exhausted",
          ...describeQueueMessage(msg.body),
          messageId: msg.id,
          attempts: msg.attempts,
          error: error instanceof Error ? error.message : String(error),
        }));
      }
      msg.retry({ delaySeconds });
    }
  }
}

/**
 * Event types an endpoint gets only by naming one in its `events`: never through `*` or an empty list (which means
 * `*`), so adding one never changes what an existing endpoint receives.
 */
export const OPT_IN_WEBHOOK_EVENTS: ReadonlySet<string> = new Set([
  "usage.tool_recorded",
  "repo.checkpoint",
  "repo.forked",
  "repo.restored",
]);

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

/** Whether an endpoint subscribed to `events` gets `eventType` (`agent.run.completed` and `run_completed` name `run.completed`). */
export function webhookSubscribes(events: unknown, eventType: string, schema: EventSchema = "v2"): boolean {
  const list = events === undefined ? [] : storedWebhookEvents(events);
  if (list === null) return false;
  const subscribed = list.length ? list : ["*"];
  // Legacy v2 alias only. In v3 agent.* is a separate namespace.
  const norm = (s: string) => (schema === "v2" ? s.replace(/^agent\./, "") : s).replaceAll(".", "_");
  if (subscribed.some((s) => s === eventType || norm(s) === norm(eventType))) return true;
  return !OPT_IN_WEBHOOK_EVENTS.has(eventType) && subscribed.includes("*");
}

type WebhookMessage = Extract<QueueMessagePayload, { kind: "webhook" }>;

function projectWebhook(item: WebhookMessage, schema: EventSchema = "v2"): WebhookMessage {
  if (schema === "v2") return item;
  const { type, data } = v3Event(item.eventType, item.payload);
  return { ...item, eventType: type, payload: data };
}

function webhookEnvelope(item: WebhookMessage): string {
  return JSON.stringify({
    id: item.eventId,
    type: item.eventType,
    tenantId: item.tenantId,
    createdAt: item.createdAt,
    data: item.payload,
  });
}

/** One signed POST to one webhook: the URL check, the deadline, the headers, no redirects. Shared by deliveries and tests. */
async function sendToWebhook(
  env: Env, hook: Pick<WebhookTargetRecord, "url" | "sealedSecret">, item: Pick<WebhookMessage, "eventId" | "eventType">,
  envelope: string, attempt: number, scheme: "camelrun" | "standard" = "camelrun",
): Promise<{ delivery: WebhookDelivery } & ({ error: unknown } | { response: Response })> {
  const startedAt = Date.now();
  const delivery = (status: number | null, error: WebhookDelivery["error"]): WebhookDelivery => {
    const at = Date.now();
    return {
      eventId: item.eventId, eventType: item.eventType, at, ok: error === null,
      status, error, attempt, durationMs: Math.max(0, at - startedAt),
    };
  };
  let safeUrl: string;
  try {
    safeUrl = assertSafeWebhookUrl(hook.url, env).toString();
  } catch (error) {
    if (error instanceof ApiError && error.code === "invalid_webhook_url") {
      return { delivery: delivery(null, "invalid_webhook_url"), error };
    }
    throw error;
  }
  const secret = await openSecret(hook.sealedSecret, vaultKeys(env));
  let headers: Record<string, string>;
  if (scheme === "standard") {
    // Standard Webhooks (Managed Agents): the timestamp is the attempt's, signed again on every retry.
    const timestamp = Math.floor(Date.now() / 1000);
    headers = {
      "Content-Type": "application/json",
      "webhook-id": item.eventId,
      "webhook-timestamp": String(timestamp),
      "webhook-signature": await signStandardWebhook(secret, item.eventId, timestamp, envelope),
    };
  } else {
    const { signature, timestamp } = await signWebhookPayload(envelope, secret);
    headers = {
      "Content-Type": "application/json",
      "X-CamelRun-Signature": signature,
      "X-CamelRun-Event": item.eventType,
      "X-CamelRun-Delivery": item.eventId,
      "X-CamelRun-Timestamp": String(timestamp),
    };
  }
  const signal = withDeadline(EGRESS_DEADLINES.webhookMs);
  let response: Response;
  try {
    response = await fetchWithoutRedirects(fetch, safeUrl, {
      method: "POST",
      signal,
      headers,
      body: envelope,
    });
  } catch (error) {
    if (error instanceof TypeError && error.cause instanceof UnexpectedRedirect) {
      return { delivery: delivery(error.cause.status, "redirect"), error };
    }
    if (signal.aborted && (error === signal.reason ||
        (error instanceof Error && (error.name === "AbortError" || error.name === "TimeoutError")))) {
      return { delivery: delivery(null, "timeout"), error };
    }
    return { delivery: delivery(null, "network"), error };
  }
  return { delivery: delivery(response.status, response.ok ? null : `http_${response.status}`), response };
}

async function recordDeliveries(
  tenant: ReturnType<typeof getTenantStub>, item: WebhookMessage, results: WebhookDeliveryResult[],
): Promise<void> {
  try {
    await tenant.recordWebhookDeliveries(results);
  } catch {
    console.warn({ message: "Webhook delivery record failed", tenantId: item.tenantId, eventId: item.eventId });
  }
}

/** `POST /v2/webhooks/:id/test` (V2-L19): one signed `webhook.test` event to that webhook only, paused or not. */
export async function sendWebhookTest(env: Env, tenantId: string, webhookId: string): Promise<WebhookDelivery> {
  const tenant = getTenantStub(env, tenantId);
  const hook = await tenant.getWebhookTarget(webhookId);
  if (!hook) throw new ApiError(404, "not_found", "Webhook not found");

  const item: WebhookMessage = {
    kind: "webhook", tenantId, eventType: "webhook.test", eventId: randomId("evt", 16),
    createdAt: Date.now(), payload: { webhookId },
  };
  const projected = projectWebhook(item, hook.schemaVersion);
  const { delivery } = await sendToWebhook(env, hook, projected, webhookEnvelope(projected), 1);
  await recordDeliveries(tenant, item, [{ ...delivery, webhookId, url: hook.url }]);
  return delivery;
}

/** Queue both channels together, with separate retries. Recipient addresses stay in Worker config. */
export async function dispatchOpsAlert(env: Env, item: WebhookMessage): Promise<void> {
  if (!env.EVENTS_QUEUE) return deliverWebhookMessage(env, item, true);
  if (!opsEmailRecipients(env).length) {
    await env.EVENTS_QUEUE.send(item);
    return;
  }
  await env.EVENTS_QUEUE.sendBatch([
    { body: { ...item, opsDelivery: "webhooks" } },
    { body: { ...item, opsDelivery: "email" } },
  ]);
}

/** One fixed event, inline so the caller knows whether the receivers accepted it. */
export async function sendOpsAlertTest(env: Env, tenantId: string): Promise<{ eventId: string }> {
  if (tenantId !== env.OPS_ABUSE_ALERT_TENANT_ID?.trim()) throw apiError("forbidden", "Only the ops alert tenant can test alerts");
  const eventId = randomId("evt", 16);
  try {
    await deliverWebhookMessage(env, { kind: "webhook", tenantId, eventType: "ops.test", eventId, createdAt: Date.now(), payload: {} }, true);
  } catch {
    throw apiError("ops_alert_test_failed", `Check receivers and delivery logs for ${eventId}`);
  }
  return { eventId };
}

export async function deliverWebhookMessage(
  env: Env, item: WebhookMessage, required = false, attempt = 1,
): Promise<void> {
  const ops = isOpsAlertEvent(item.eventType) && item.tenantId === env.OPS_ABUSE_ALERT_TENANT_ID?.trim();
  const recipients = ops ? opsEmailRecipients(env) : [];
  // Keep the email sender and templates out of the tenant Worker's cold start.
  const email = recipients.length ? await import("./ops-alert-email.ts") : null;
  if (item.opsDelivery === "email") {
    if (email) return email.sendOpsEmail(env, item, recipients);
    console.error(JSON.stringify({ event: "ops_alert_email_failed", eventType: item.eventType, eventId: item.eventId, reason: "configuration_changed" }));
    return;
  }
  const tenant = getTenantStub(env, item.tenantId);
  // Re-read on every attempt: a webhook paused since the event was raised gets neither it nor its retries (V2-L19).
  const hooks = await tenant.listEnabledWebhookTargets();
  if (ops && !email?.opsEmailConfigured(env, recipients) && !hooks.some((hook) => webhookSubscribes(hook.events, item.eventType, hook.schemaVersion))) {
    console.error(JSON.stringify({ event: "ops_alert_undelivered", eventType: item.eventType, eventId: item.eventId, reason: OPS_ALERT_NO_RECEIVER }));
    if (item.eventType === "ops.test" && !email) throw new Error(OPS_ALERT_NO_RECEIVER);
  }
  const inlineEmail = item.opsDelivery ? null : email;
  if (!hooks.length && !inlineEmail) return;

  let v2Envelope: string | undefined;
  let v3Envelope: string | undefined;
  const results: WebhookDeliveryResult[] = [];
  // The error thrown is the first to happen, as with Promise.all before delivery results were recorded: it decides the
  // retry (a 429's Retry-After). Every send is awaited, so each result is recorded.
  let first: { error: unknown } | undefined;
  const sendOne = async (hook: (typeof hooks)[number]) => {
    const events = hook.events === undefined ? [] : storedWebhookEvents(hook.events);
    if (events === null) {
      console.warn({ message: "Webhook skipped: its events are not a list of event types", webhookId: hook.id,
        tenantId: item.tenantId, eventId: item.eventId, eventType: item.eventType });
      return;
    }
    const projected = projectWebhook(item, hook.schemaVersion);
    if (!webhookSubscribes(events, projected.eventType, hook.schemaVersion)) return;
    const envelope = hook.schemaVersion === "v3"
      ? v3Envelope ??= webhookEnvelope(projected)
      : v2Envelope ??= webhookEnvelope(projected);
    const sent = await sendToWebhook(env, hook, projected, envelope, attempt);
    // The URL it went to: a result for a URL changed since is not recorded (V2-L19).
    results.push({ ...sent.delivery, webhookId: hook.id, url: hook.url });
    if ("error" in sent) throw sent.error;
    const res = sent.response;
    if (res.ok) return;
    if (!required && res.status < 500 && res.status !== 429) {
      // A client error on a delivery that is not required is final: it is not retried.
      console.warn({ message: "Webhook delivery refused; not retried", webhookId: hook.id, eventType: item.eventType, eventId: item.eventId, status: res.status });
      return;
    }
    const retryAfterMs = res.status === 429 || res.status === 503 ? parseRetryAfterMs(res.headers.get("retry-after")) : undefined;
    throw new WebhookRetryableError(`Webhook ${hook.id} failed with HTTP ${res.status}`, res.status, retryAfterMs);
  };
  const sends = hooks.map(sendOne);
  if (inlineEmail) sends.push(inlineEmail.sendOpsEmail(env, item, recipients));
  await Promise.allSettled(sends.map((send) => send.catch((error: unknown) => {
    first ??= { error };
  })));

  // usage.recorded can go out on every model response: a working endpoint's success is recorded at most once a
  // minute (its "Delivered · 1m ago" is that late at worst). A failure, and the first success after one, always are.
  const byId = new Map(hooks.map((hook) => [hook.id, hook]));
  const recordable = results.filter((result) => {
    const hook = byId.get(result.webhookId);
    const lastWorked = hook?.lastSuccessAt != null && hook.lastSuccessAt === hook.lastDeliveryAt;
    return !result.ok || !lastWorked || result.at - hook!.lastSuccessAt! >= WEBHOOK_SUCCESS_RECORD_MS;
  });
  if (recordable.length) await recordDeliveries(tenant, item, recordable);
  if (first) throw first.error;
}

/**
 * One task's own notification (`notify: { webhook }`, lib/task-notify.ts) to its one URL: the account webhooks' envelope
 * and `X-CamelRun-*` HMAC headers, signed with the tenant's task notification secret. The URL is checked again here (it
 * was at create). 2xx is done; a 5xx, 429 or network error throws for a retry (a 429's or 503's Retry-After wins); any
 * other 4xx, or a URL that no longer passes the SSRF check, is final and logged without the URL.
 */
export async function deliverTaskNotifyMessage(env: Env, item: TaskNotifyMessage, attempt = 1): Promise<void> {
  const tenant = getTenantStub(env, item.tenantId);
  const sealedSecret = await tenant.getTaskNotifySecret();
  const envelope = webhookEnvelope({ ...item, kind: "webhook" });
  const sent = await sendToWebhook(env, { url: item.url, sealedSecret }, item, envelope, attempt);
  const log = { tenantId: item.tenantId, eventType: item.eventType, eventId: item.eventId, attempt };
  if ("error" in sent) {
    if (sent.delivery.error === "invalid_webhook_url" || sent.delivery.error === "redirect") {
      console.warn({ message: "Task notification refused; not retried", ...log, reason: sent.delivery.error });
      return;
    }
    // Not the fetch error itself: a runtime error message can embed the URL, and a notify URL can hold a token.
    throw new WebhookRetryableError(`Task notification ${item.eventId} failed: ${sent.delivery.error ?? "network"}`, 0);
  }
  const res = sent.response;
  // The body is never read: release the connection.
  await res.body?.cancel().catch(() => {});
  if (res.ok) return;
  if (res.status < 500 && res.status !== 429) {
    console.warn({ message: "Task notification refused by its receiver; not retried", ...log, status: res.status });
    return;
  }
  const retryAfterMs = res.status === 429 || res.status === 503 ? parseRetryAfterMs(res.headers.get("retry-after")) : undefined;
  throw new WebhookRetryableError(`Task notification ${item.eventId} failed with HTTP ${res.status}`, res.status, retryAfterMs);
}

export const OPS_ALERT_NO_RECEIVER = "No ops alert email or enabled webhook subscribes to this event";

/** How often a webhook that keeps working has its success recorded (V2-L12). */
export const WEBHOOK_SUCCESS_RECORD_MS = 60_000;

type CmaWebhookMessage = Extract<QueueMessagePayload, { kind: "cma_webhook" }>;

/**
 * One Managed Agents event to one endpoint (`compat/anthropic/webhook-events.ts`), from the events queue: the same
 * send, deadline, SSRF check and retry policy as camelRun's own webhooks, Standard Webhooks signed.
 *
 * - An endpoint deleted or disabled since the event was raised gets neither it nor its retries (Anthropic does not
 *   replay events of a disabled endpoint either).
 * - A redirect, or a URL that fails the SSRF check at send time, disables the endpoint (`disabled_reason` as at
 *   Anthropic) and is not retried.
 * - Any other failure (a non-2xx, a network error, the deadline) is recorded and thrown, so the queue retries it with
 *   its backoff (a 429's or 503's Retry-After wins) and dead-letters it after the last attempt.
 */
export async function deliverCmaWebhookMessage(env: Env, item: CmaWebhookMessage, attempt = 1): Promise<void> {
  const tenant = getTenantStub(env, item.tenantId);
  const hook = await tenant.getCmaWebhookTarget(item.endpointId);
  if (!hook || hook.state !== "enabled") return;
  const sent = await sendToWebhook(env, hook, item, cmaWebhookEnvelope(item.eventId, item.createdAt, item.data), attempt, "standard");
  const result = { ...sent.delivery, webhookId: hook.id, url: hook.url };
  // Any 3xx is a redirect to Anthropic, not only the ones fetch would follow.
  const redirect = sent.delivery.error === "redirect" || ("response" in sent && sent.response.status >= 300 && sent.response.status < 400);
  const disable = redirect ? DISABLED_REDIRECT
    : sent.delivery.error === "invalid_webhook_url" ? DISABLED_INVALID_ADDRESS
    : undefined;
  // As for camelRun's own webhooks (V2-L12): a working endpoint's success is recorded at most once a minute.
  const lastWorked = hook.lastSuccessAt != null && hook.lastSuccessAt === hook.lastDeliveryAt;
  if (!result.ok || !lastWorked || result.at - hook.lastSuccessAt! >= WEBHOOK_SUCCESS_RECORD_MS) {
    try {
      await tenant.recordCmaWebhookDelivery(result, disable);
    } catch {
      console.warn({ message: "Webhook delivery record failed", tenantId: item.tenantId, eventId: item.eventId, endpointId: item.endpointId });
    }
  }
  if (disable) {
    console.warn({ message: "Managed Agents webhook endpoint auto-disabled", tenantId: item.tenantId, endpointId: hook.id, reason: disable });
    return;
  }
  if ("error" in sent) throw sent.error;
  const res = sent.response;
  if (res.ok) return;
  const retryAfterMs = res.status === 429 || res.status === 503 ? parseRetryAfterMs(res.headers.get("retry-after")) : undefined;
  throw new WebhookRetryableError(`Webhook endpoint ${hook.id} failed with HTTP ${res.status}`, res.status, retryAfterMs);
}

/**
 * `POST /anthropic/v1/_camelrun/webhooks/:id/test`: one signed `webhook.test` event to that endpoint only, enabled or
 * not, recorded like any delivery. A test never disables the endpoint and is not retried.
 */
export async function sendCmaWebhookTest(env: Env, tenantId: string, endpointId: string): Promise<WebhookDelivery | null> {
  const tenant = getTenantStub(env, tenantId);
  const hook = await tenant.getCmaWebhookTarget(endpointId);
  if (!hook) return null;
  const item = { eventId: randomId("whe", 16), eventType: CMA_WEBHOOK_TEST_EVENT, createdAt: Date.now() };
  const data = cmaWebhookData(tenantId, { type: CMA_WEBHOOK_TEST_EVENT, id: hook.id });
  const { delivery } = await sendToWebhook(env, hook, item, cmaWebhookEnvelope(item.eventId, item.createdAt, data), 1, "standard");
  try {
    await tenant.recordCmaWebhookDelivery({ ...delivery, webhookId: hook.id, url: hook.url });
  } catch {
    console.warn({ message: "Webhook delivery record failed", tenantId, eventId: item.eventId, endpointId });
  }
  return delivery;
}

export async function deliverChannelReplyMessage(
  env: Env,
  item: Extract<QueueMessagePayload, { kind: "channel_reply" }>,
): Promise<void> {
  if (!item.outboundUrl) return;
  const safeUrl = assertSafeWebhookUrl(item.outboundUrl, env).toString();

  const payload =
    item.channelKind === "slack"
      ? JSON.stringify({
          text: item.replyText,
          thread_ts: item.threadId !== "default" ? item.threadId : undefined,
        })
      : JSON.stringify({
          channelId: item.channelId,
          kind: item.channelKind,
          threadId: item.threadId,
          agentId: item.agentId,
          runId: item.runId,
          text: item.replyText,
          meta: item.meta ?? {},
        });

  const headers: Record<string, string> = {
    "Content-Type": "application/json",
  };

  if (item.sealedSecret) {
    const secret = await openSecret(item.sealedSecret, vaultKeys(env));
    const { signature } = await signWebhookPayload(payload, secret);
    headers["X-CamelRun-Signature"] = signature;
  }

  const res = await fetchWithoutRedirects(fetch, safeUrl, {
    method: "POST",
    headers,
    body: payload,
    signal: withDeadline(EGRESS_DEADLINES.webhookMs),
  });
  if (!res.ok && (res.status >= 500 || res.status === 429)) {
    const retryAfterMs =
      res.status === 429 || res.status === 503
        ? parseRetryAfterMs(res.headers.get("retry-after"))
        : undefined;
    throw new WebhookRetryableError(
      `Channel outbound ${item.channelId} failed with HTTP ${res.status}`,
      res.status,
      retryAfterMs,
    );
  }
}
