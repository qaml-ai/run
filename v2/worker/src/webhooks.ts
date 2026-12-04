import * as Predicate from "effect/Predicate";
import * as Schema from "effect/Schema";
import { EGRESS_DEADLINES, withDeadline } from "./lib/egress.ts";
import { fetchWithoutRedirects, UnexpectedRedirect } from "./lib/no-redirect.ts";
import { assertSafeWebhookUrl } from "./lib/webhook-url.ts";
import { openSecret, randomId, signStandardWebhook, signWebhookPayload, vaultSecret } from "./crypto.ts";
import { CMA_WEBHOOK_TEST_EVENT, cmaWebhookData, cmaWebhookEnvelope } from "./compat/anthropic/webhook-events.ts";
import { DISABLED_INVALID_ADDRESS, DISABLED_REDIRECT } from "./compat/anthropic/webhook-store.ts";
import type { WebhookDelivery, WebhookDeliveryResult, WebhookPatch, WebhookTargetRecord, WebhookView } from "./tenant-do.ts";
import { getTenantStub, isMissingRpcMethod } from "./tenant-rpc.ts";
import { ApiError, type Env, type QueueMessagePayload } from "./types.ts";
import { recordCriticalSignal } from "./critical-signal.ts";

export type { WebhookView };

export const MAX_WEBHOOK_RETRY_AFTER_MS = 300_000;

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

// Delivery decides from the headers alone and retains the original timeout and redirect errors for classification.
function postWebhook(url: string, headers: Record<string, string>, body: string, signal: AbortSignal) {
  return fetchWithoutRedirects(fetch, url, { method: "POST", headers, body, signal });
}

async function signPayload(env: Env, sealedSecret: string, payload: string) {
  return signWebhookPayload(payload, await openSecret(sealedSecret, vaultSecret(env)));
}

function retryableStatus(response: Response, required: boolean, sender: string): WebhookRetryableError | undefined {
  const status = response.status;
  if (response.ok || (!required && status < 500 && status !== 429)) return;
  const retryAfter = status === 429 || status === 503
    ? parseRetryAfterMs(response.headers.get("retry-after"))
    : undefined;
  return new WebhookRetryableError(`${sender} failed with HTTP ${status}`, status, retryAfter);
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
  input: { url: string; events?: unknown; secret?: string },
): Promise<WebhookView & { secret: string }> {
  assertSafeWebhookUrl(input.url, env);
  return getTenantStub(env, tenantId).createWebhook(input);
}

export async function listWebhookRecords(env: Env, tenantId: string): Promise<WebhookView[]> {
  return getTenantStub(env, tenantId).listWebhooks();
}

const isBoolean = Schema.is(Schema.Boolean);

function parseWebhookPatch(env: Env, body: unknown): WebhookPatch {
  if (!Predicate.isObject(body)) {
    throw new ApiError(400, "invalid_request", "Send a JSON object with url, events or enabled");
  }
  const input = body;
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
    if (!isBoolean(input.enabled)) throw new ApiError(400, "invalid_request", "enabled must be true or false");
    patch.enabled = input.enabled;
  }
  if (!Object.keys(patch).length) throw new ApiError(400, "invalid_request", "Send at least one of url, events or enabled");
  return patch;
}

export async function updateWebhookRecord(env: Env, tenantId: string, webhookId: string, body: unknown): Promise<WebhookView> {
  const patch = parseWebhookPatch(env, body);
  const tenant = getTenantStub(env, tenantId);
  let hook;
  try {
    hook = await tenant.updateWebhook(webhookId, patch);
  } catch (error) {
    if (isMissingRpcMethod(error, "updateWebhook")) {
      throw new ApiError(503, "webhook_update_unavailable", "Changing a webhook isn't available on this account yet. Try again later today.");
    }
    throw error;
  }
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
    const msg: WebhookMessage = { kind: "webhook", tenantId, eventType, eventId: randomId("evt", 8), createdAt: Date.now(), payload };
    if (env.EVENTS_QUEUE) await env.EVENTS_QUEUE.send(msg);
    else await deliverWebhookMessage(env, msg);
  } catch (error) {
    // Voice and admin events are best-effort. Run-terminal and channel replies use the AgentDO outbox.
    console.error({ message: "Webhook event dropped", tenantId, eventType, error: error instanceof Error ? error.message : String(error) });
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
  return { kind: body.kind, tenantId: body.tenantId };
}

export async function processEventsQueueBatch(batch: MessageBatch<QueueMessagePayload>, env: Env): Promise<void> {
  for (const msg of batch.messages) {
    try {
      const body = msg.body;
      if (body.kind === "webhook") await deliverWebhookMessage(env, body, false, msg.attempts);
      if (body.kind === "channel_reply") await deliverChannelReplyMessage(env, body);
      if (body.kind === "cma_webhook") await deliverCmaWebhookMessage(env, body, msg.attempts);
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
export const OPT_IN_WEBHOOK_EVENTS: ReadonlySet<string> = new Set(["usage.tool_recorded"]);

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
export function webhookSubscribes(events: unknown, eventType: string): boolean {
  const list = events === undefined ? [] : storedWebhookEvents(events);
  if (list === null) return false;
  const subscribed = list.length ? list : ["*"];
  const norm = (s: string) => s.replace(/^agent\./, "").replaceAll(".", "_");
  if (subscribed.some((s) => s === eventType || norm(s) === norm(eventType))) return true;
  return !OPT_IN_WEBHOOK_EVENTS.has(eventType) && subscribed.includes("*");
}

type WebhookMessage = Extract<QueueMessagePayload, { kind: "webhook" }>;
type WebhookAttempt = { delivery: WebhookDelivery } & ({ error: unknown } | { response: Response });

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
): Promise<WebhookAttempt> {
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
  const secret = await openSecret(hook.sealedSecret, vaultSecret(env));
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
  try {
    const response = await postWebhook(safeUrl, headers, envelope, signal);
    return { delivery: delivery(response.status, response.ok ? null : `http_${response.status}`), response };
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
}

async function recordDeliveries(tenant: ReturnType<typeof getTenantStub>, item: WebhookMessage, results: WebhookDeliveryResult[]) {
  try {
    await tenant.recordWebhookDeliveries(results);
  } catch {
    console.warn({ message: "Webhook delivery record failed", tenantId: item.tenantId, eventId: item.eventId });
  }
}

/** `POST /v2/webhooks/:id/test` (V2-L19): one signed `webhook.test` event to that webhook only, paused or not. */
export async function sendWebhookTest(env: Env, tenantId: string, webhookId: string): Promise<WebhookDelivery> {
  const tenant = getTenantStub(env, tenantId);
  let hook;
  try {
    hook = await tenant.getWebhookTarget(webhookId);
  } catch (error) {
    if (isMissingRpcMethod(error, "getWebhookTarget")) {
      throw new ApiError(503, "webhook_test_unavailable", "Sending a test event isn't available on this account yet. Try again later today.");
    }
    throw error;
  }
  if (!hook) throw new ApiError(404, "not_found", "Webhook not found");
  const item: WebhookMessage = {
    kind: "webhook", tenantId, eventType: "webhook.test", eventId: randomId("evt", 16),
    createdAt: Date.now(), payload: { webhookId },
  };
  const { delivery } = await sendToWebhook(env, hook, item, webhookEnvelope(item), 1);
  await recordDeliveries(tenant, item, [{ ...delivery, webhookId, url: hook.url }]);
  return delivery;
}

export async function deliverWebhookMessage(
  env: Env, item: WebhookMessage, required = false, attempt = 1,
): Promise<void> {
  const tenant = getTenantStub(env, item.tenantId);
  // Re-read on every attempt: a webhook paused since the event was raised gets neither it nor its retries (V2-L19).
  const hooks = await tenant.listEnabledWebhookTargets();
  if (hooks.length === 0) return;

  const envelope = webhookEnvelope(item);
  const results: WebhookDeliveryResult[] = [];
  // The error thrown is the first to happen, as with Promise.all before delivery results were recorded: it decides the
  // retry (a 429's Retry-After). Every send is awaited, so each result is recorded.
  let first: { cause: unknown } | undefined;
  const sendOne = async (hook: WebhookTargetRecord) => {
    const events = hook.events === undefined ? [] : storedWebhookEvents(hook.events);
    if (events === null) {
      console.warn({ message: "Webhook skipped: its events are not a list of event types", webhookId: hook.id,
        tenantId: item.tenantId, eventId: item.eventId, eventType: item.eventType });
      return;
    }
    if (!webhookSubscribes(events, item.eventType)) return;
    const sent = await sendToWebhook(env, hook, item, envelope, attempt);
    // The URL it went to: a result for a URL changed since is not recorded (V2-L19).
    results.push({ ...sent.delivery, webhookId: hook.id, url: hook.url });
    if ("error" in sent) throw sent.error;
    const res = sent.response;
    const retryable = retryableStatus(res, required, `Webhook ${hook.id}`);
    if (retryable) throw retryable;
    if (!res.ok) {
      // A client error on a delivery that is not required is final: it is not retried.
      console.warn({ message: "Webhook delivery refused; not retried", webhookId: hook.id, eventType: item.eventType, eventId: item.eventId, status: res.status });
    }
  };
  await Promise.all(hooks.map((hook) => sendOne(hook).catch((cause: unknown) => {
    first ??= { cause };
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
  if (first) throw first.cause;
}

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
    const { signature } = await signPayload(env, item.sealedSecret, payload);
    headers["X-CamelRun-Signature"] = signature;
  }

  const res = await postWebhook(safeUrl, headers, payload, withDeadline(EGRESS_DEADLINES.webhookMs));
  const retryable = retryableStatus(res, false, `Channel outbound ${item.channelId}`);
  if (retryable) throw retryable;
}
