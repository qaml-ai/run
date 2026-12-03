import * as Cause from "effect/Cause";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import { EGRESS_DEADLINES, withDeadline } from "./lib/egress.ts";
import { fetchWithoutRedirects, UnexpectedRedirect } from "./lib/no-redirect.ts";
import { assertSafeWebhookUrl } from "./lib/webhook-url.ts";
import { openSecret, randomId, signWebhookPayload, vaultSecret } from "./crypto.ts";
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

class WebhookIoError extends Schema.TaggedError<WebhookIoError>()("WebhookIoError", {
  cause: Schema.Unknown,
}) {}

const webhookError = (cause: unknown) => new WebhookIoError({ cause });
const webhookIo = <A>(call: () => PromiseLike<A>) => Effect.tryPromise({ try: async () => call(), catch: webhookError });
function webhookCause(cause: Cause.Cause<WebhookIoError>): WebhookIoError {
  const error = Cause.squash(cause);
  return error instanceof WebhookIoError ? error : webhookError(error);
}
const runWebhook = <A>(effect: Effect.Effect<A, WebhookIoError>) =>
  Effect.runPromise(effect.pipe(Effect.mapError((error) => error.cause)));

// Delivery decides from the headers alone and retains the original timeout and redirect errors for classification.
const postWebhook = Effect.fn("Webhooks.post")(function*(
  url: string, headers: Record<string, string>, body: string, signal: AbortSignal,
) {
  return yield* webhookIo(() => fetchWithoutRedirects(fetch, url, { method: "POST", headers, body, signal }));
});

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

const createWebhookRecordEffect = Effect.fn("Webhooks.create")(function*(
  env: Env,
  tenantId: string,
  input: { url: string; events?: unknown; secret?: string },
): Effect.fn.Return<WebhookView & { secret: string }, WebhookIoError> {
  yield* Effect.try({ try: () => assertSafeWebhookUrl(input.url, env), catch: webhookError });
  return yield* webhookIo(() => getTenantStub(env, tenantId).createWebhook(input));
});

export async function createWebhookRecord(
  env: Env,
  tenantId: string,
  input: { url: string; events?: unknown; secret?: string },
): Promise<WebhookView & { secret: string }> {
  return runWebhook(createWebhookRecordEffect(env, tenantId, input));
}

const listWebhookRecordsEffect = Effect.fn("Webhooks.list")((env: Env, tenantId: string) =>
  webhookIo(() => getTenantStub(env, tenantId).listWebhooks()));

export async function listWebhookRecords(env: Env, tenantId: string): Promise<WebhookView[]> {
  return runWebhook(listWebhookRecordsEffect(env, tenantId));
}

function parseWebhookPatch(env: Env, body: unknown): WebhookPatch {
  if (!body || typeof body !== "object" || Array.isArray(body)) {
    throw new ApiError(400, "invalid_request", "Send a JSON object with url, events or enabled");
  }
  const input = body as Record<string, unknown>;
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
  return patch;
}

const updateWebhookRecordEffect = Effect.fn("Webhooks.update")(function*(
  env: Env, tenantId: string, webhookId: string, body: unknown,
): Effect.fn.Return<WebhookView, WebhookIoError> {
  const patch = yield* Effect.try({ try: () => parseWebhookPatch(env, body), catch: webhookError });
  const tenant = yield* Effect.try({ try: () => getTenantStub(env, tenantId), catch: webhookError });
  const hook = yield* webhookIo(() => tenant.updateWebhook(webhookId, patch)).pipe(
    Effect.mapError((error) => isMissingRpcMethod(error.cause, "updateWebhook")
      ? webhookError(new ApiError(503, "webhook_update_unavailable", "Changing a webhook isn't available on this account yet. Try again later today."))
      : error),
  );
  if (!hook) return yield* Effect.fail(webhookError(new ApiError(404, "not_found", "Webhook not found")));
  return hook;
});

export async function updateWebhookRecord(env: Env, tenantId: string, webhookId: string, body: unknown): Promise<WebhookView> {
  return runWebhook(updateWebhookRecordEffect(env, tenantId, webhookId, body));
}

const deleteWebhookRecordEffect = Effect.fn("Webhooks.delete")((env: Env, tenantId: string, webhookId: string) =>
  webhookIo(() => getTenantStub(env, tenantId).deleteWebhook(webhookId)));

export async function deleteWebhookRecord(
  env: Env,
  tenantId: string,
  webhookId: string,
): Promise<boolean> {
  return runWebhook(deleteWebhookRecordEffect(env, tenantId, webhookId));
}

const enqueueWebhookEventEffect = Effect.fn("Webhooks.enqueue")(function*(
  env: Env,
  tenantId: string,
  eventType: string,
  payload: Record<string, unknown>,
): Effect.fn.Return<void> {
  const enqueue = Effect.gen(function*() {
    const msg: Extract<QueueMessagePayload, { kind: "webhook" }> = {
      kind: "webhook",
      tenantId,
      eventType,
      eventId: yield* Effect.try({ try: () => randomId("evt", 8), catch: webhookError }),
      createdAt: yield* Clock.currentTimeMillis,
      payload,
    };
    const queue = env.EVENTS_QUEUE;
    if (queue) {
      yield* webhookIo(() => queue.send(msg));
    } else {
      yield* deliverWebhookMessageEffect(env, msg);
    }
  });
  yield* enqueue.pipe(Effect.catchCause((cause) => Effect.sync(() => {
    const { cause: error } = webhookCause(cause);
    // Best effort by design (voice session events, admin notices); the loss is logged, never silent.
    // Run-terminal and channel-reply deliveries go through the AgentDO outbox instead.
    console.error({
      message: "Webhook event dropped",
      tenantId,
      eventType,
      error: error instanceof Error ? error.message : String(error),
    });
    recordCriticalSignal(env.ANALYTICS, "outbound_delivery_dropped", { tenantId, detail: `webhook ${eventType}: enqueue failed` });
  })));
});

export async function enqueueWebhookEvent(
  env: Env,
  tenantId: string,
  eventType: string,
  payload: Record<string, unknown>,
): Promise<void> {
  return Effect.runPromise(enqueueWebhookEventEffect(env, tenantId, eventType, payload));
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
  return { kind: body.kind, tenantId: body.tenantId };
}

export const processEventsQueueBatchEffect = Effect.fn("Webhooks.processEventsQueueBatch")(function*(
  batch: MessageBatch<QueueMessagePayload>,
  env: Env,
): Effect.fn.Return<void> {
  for (const msg of batch.messages) {
    const deliver = Effect.gen(function*() {
      const body = msg.body;
      if (body.kind === "webhook") {
        yield* deliverWebhookMessageEffect(env, body, false, msg.attempts);
      } else if (body.kind === "channel_reply") {
        yield* deliverChannelReplyMessageEffect(env, body);
      }
      yield* Effect.try({ try: () => msg.ack(), catch: webhookError });
    });
    yield* deliver.pipe(Effect.catchCause((cause) => Effect.sync(() => {
      const { cause: error } = webhookCause(cause);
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
    })));
  }
});

export async function processEventsQueueBatch(batch: MessageBatch<QueueMessagePayload>, env: Env): Promise<void> {
  return Effect.runPromise(processEventsQueueBatchEffect(batch, env));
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
type WebhookAttempt = { delivery: WebhookDelivery } & ({ error: WebhookIoError } | { response: Response });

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
const sendToWebhook = Effect.fn("Webhooks.sendToTarget")(function*(
  env: Env, hook: WebhookTargetRecord, item: WebhookMessage, envelope: string, attempt: number,
): Effect.fn.Return<WebhookAttempt, WebhookIoError> {
  const clock = yield* Clock.clockWith((clock) => Effect.succeed(clock));
  const startedAt = clock.currentTimeMillisUnsafe();
  const delivery = (status: number | null, error: WebhookDelivery["error"]): WebhookDelivery => {
    const at = clock.currentTimeMillisUnsafe();
    return {
      eventId: item.eventId, eventType: item.eventType, at, ok: error === null,
      status, error, attempt, durationMs: Math.max(0, at - startedAt),
    };
  };
  const safeUrl = yield* Effect.result(Effect.try({
    try: () => assertSafeWebhookUrl(hook.url, env).toString(),
    catch: webhookError,
  }));
  if (safeUrl._tag === "Failure") {
    const error = safeUrl.failure.cause;
    if (error instanceof ApiError && error.code === "invalid_webhook_url") {
      return { delivery: delivery(null, "invalid_webhook_url"), error: safeUrl.failure };
    }
    return yield* Effect.fail(safeUrl.failure);
  }
  const secret = yield* webhookIo(() => openSecret(hook.sealedSecret, vaultSecret(env)));
  const { signature, timestamp } = yield* webhookIo(() => signWebhookPayload(envelope, secret));
  const signal = withDeadline(EGRESS_DEADLINES.webhookMs);
  const sent = yield* Effect.result(postWebhook(safeUrl.success, {
    "Content-Type": "application/json",
    "X-CamelRun-Signature": signature,
    "X-CamelRun-Event": item.eventType,
    "X-CamelRun-Delivery": item.eventId,
    "X-CamelRun-Timestamp": String(timestamp),
  }, envelope, signal));
  if (sent._tag === "Failure") {
    const error = sent.failure.cause;
    if (error instanceof TypeError && error.cause instanceof UnexpectedRedirect) {
      return { delivery: delivery(error.cause.status, "redirect"), error: sent.failure };
    }
    if (signal.aborted && (error === signal.reason ||
        (error instanceof Error && (error.name === "AbortError" || error.name === "TimeoutError")))) {
      return { delivery: delivery(null, "timeout"), error: sent.failure };
    }
    return { delivery: delivery(null, "network"), error: sent.failure };
  }
  const response = sent.success;
  return { delivery: delivery(response.status, response.ok ? null : `http_${response.status}`), response };
});

const recordDeliveries = Effect.fn("Webhooks.recordDeliveries")((
  tenant: ReturnType<typeof getTenantStub>, item: WebhookMessage, results: WebhookDeliveryResult[],
) => webhookIo(() => tenant.recordWebhookDeliveries(results)).pipe(Effect.catch(() => Effect.sync(() => {
  console.warn({ message: "Webhook delivery record failed", tenantId: item.tenantId, eventId: item.eventId });
}))));

const sendWebhookTestEffect = Effect.fn("Webhooks.sendTest")(function*(
  env: Env, tenantId: string, webhookId: string,
): Effect.fn.Return<WebhookDelivery, WebhookIoError> {
  const tenant = yield* Effect.try({ try: () => getTenantStub(env, tenantId), catch: webhookError });
  const hook = yield* webhookIo(() => tenant.getWebhookTarget(webhookId)).pipe(
    Effect.mapError((error) => isMissingRpcMethod(error.cause, "getWebhookTarget")
      ? webhookError(new ApiError(503, "webhook_test_unavailable", "Sending a test event isn't available on this account yet. Try again later today."))
      : error),
  );
  if (!hook) return yield* Effect.fail(webhookError(new ApiError(404, "not_found", "Webhook not found")));

  const item: WebhookMessage = {
    kind: "webhook", tenantId, eventType: "webhook.test", eventId: randomId("evt", 16),
    createdAt: yield* Clock.currentTimeMillis, payload: { webhookId },
  };
  const { delivery } = yield* sendToWebhook(env, hook, item, webhookEnvelope(item), 1);
  yield* recordDeliveries(tenant, item, [{ ...delivery, webhookId, url: hook.url }]);
  return delivery;
});

/** `POST /v2/webhooks/:id/test` (V2-L19): one signed `webhook.test` event to that webhook only, paused or not. */
export async function sendWebhookTest(env: Env, tenantId: string, webhookId: string): Promise<WebhookDelivery> {
  return runWebhook(sendWebhookTestEffect(env, tenantId, webhookId));
}

export const deliverWebhookMessageEffect = Effect.fn("Webhooks.deliver")(function*(
  env: Env, item: WebhookMessage, required = false, attempt = 1,
): Effect.fn.Return<void, WebhookIoError> {
  const tenant = yield* Effect.try({ try: () => getTenantStub(env, item.tenantId), catch: webhookError });
  // Re-read on every attempt: a webhook paused since the event was raised gets neither it nor its retries (V2-L19).
  const hooks = yield* webhookIo(() => tenant.listEnabledWebhookTargets());
  if (hooks.length === 0) return;

  const envelope = yield* Effect.try({ try: () => webhookEnvelope(item), catch: webhookError });
  const results: WebhookDeliveryResult[] = [];
  // The error thrown is the first to happen, as with Promise.all before delivery results were recorded: it decides the
  // retry (a 429's Retry-After). Every send is awaited, so each result is recorded.
  let first: WebhookIoError | undefined;
  const sendOne = Effect.fn("Webhooks.deliverToTarget")(function*(hook: WebhookTargetRecord) {
    const events = hook.events === undefined ? [] : storedWebhookEvents(hook.events);
    if (events === null) {
      console.warn({ message: "Webhook skipped: its events are not a list of event types", webhookId: hook.id,
        tenantId: item.tenantId, eventId: item.eventId, eventType: item.eventType });
      return;
    }
    if (!webhookSubscribes(events, item.eventType)) return;
    const sent = yield* sendToWebhook(env, hook, item, envelope, attempt);
    // The URL it went to: a result for a URL changed since is not recorded (V2-L19).
    results.push({ ...sent.delivery, webhookId: hook.id, url: hook.url });
    if ("error" in sent) return yield* Effect.fail(sent.error);
    const res = sent.response;
    const retryable = retryableStatus(res, required, `Webhook ${hook.id}`);
    if (retryable) return yield* Effect.fail(webhookError(retryable));
    if (!res.ok) {
      // A client error on a delivery that is not required is final: it is not retried.
      console.warn({ message: "Webhook delivery refused; not retried", webhookId: hook.id, eventType: item.eventType, eventId: item.eventId, status: res.status });
    }
  });
  yield* Effect.forEach(hooks, (hook) => sendOne(hook).pipe(Effect.catchCause((cause) => Effect.sync(() => {
    first ??= webhookCause(cause);
  }))), { concurrency: "unbounded", discard: true });

  // usage.recorded can go out on every model response: a working endpoint's success is recorded at most once a
  // minute (its "Delivered · 1m ago" is that late at worst). A failure, and the first success after one, always are.
  const byId = new Map(hooks.map((hook) => [hook.id, hook]));
  const recordable = results.filter((result) => {
    const hook = byId.get(result.webhookId);
    const lastWorked = hook?.lastSuccessAt != null && hook.lastSuccessAt === hook.lastDeliveryAt;
    return !result.ok || !lastWorked || result.at - hook!.lastSuccessAt! >= WEBHOOK_SUCCESS_RECORD_MS;
  });
  if (recordable.length) yield* recordDeliveries(tenant, item, recordable);
  if (first) return yield* Effect.fail(first);
});

export async function deliverWebhookMessage(
  env: Env, item: WebhookMessage, required = false, attempt = 1,
): Promise<void> {
  return runWebhook(deliverWebhookMessageEffect(env, item, required, attempt));
}

/** How often a webhook that keeps working has its success recorded (V2-L12). */
export const WEBHOOK_SUCCESS_RECORD_MS = 60_000;

export const deliverChannelReplyMessageEffect = Effect.fn("Webhooks.deliverChannelReply")(function*(
  env: Env,
  item: Extract<QueueMessagePayload, { kind: "channel_reply" }>,
): Effect.fn.Return<void, WebhookIoError> {
  if (!item.outboundUrl) return;
  const outboundUrl = item.outboundUrl;
  const safeUrl = yield* Effect.try({ try: () => assertSafeWebhookUrl(outboundUrl, env).toString(), catch: webhookError });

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
    const sealedSecret = item.sealedSecret;
    const secret = yield* webhookIo(() => openSecret(sealedSecret, vaultSecret(env)));
    const { signature } = yield* webhookIo(() => signWebhookPayload(payload, secret));
    headers["X-CamelRun-Signature"] = signature;
  }

  const res = yield* postWebhook(safeUrl, headers, payload, withDeadline(EGRESS_DEADLINES.webhookMs));
  const retryable = retryableStatus(res, false, `Channel outbound ${item.channelId}`);
  if (retryable) return yield* Effect.fail(webhookError(retryable));
});

export async function deliverChannelReplyMessage(
  env: Env,
  item: Extract<QueueMessagePayload, { kind: "channel_reply" }>,
): Promise<void> {
  return runWebhook(deliverChannelReplyMessageEffect(env, item));
}
