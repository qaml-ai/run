import { EGRESS_DEADLINES, withDeadline } from "./lib/egress.ts";
import { fetchWithoutRedirects } from "./lib/no-redirect.ts";
import { assertSafeWebhookUrl } from "./lib/webhook-url.ts";
import { openSecret, randomId, signWebhookPayload } from "./crypto.ts";
import { getTenantStub, type WebhookView } from "./tenant-do.ts";
import type { Env, QueueMessagePayload } from "./types.ts";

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
  input: { url: string; events?: string[]; secret?: string },
): Promise<WebhookView & { secret: string }> {
  assertSafeWebhookUrl(input.url, env);
  // No id from callers here, so a new webhook (and its secret) is always created.
  const created = await getTenantStub(env, tenantId).createWebhook({ url: input.url, events: input.events, secret: input.secret });
  if (!created.secret) throw new Error("Webhook was created without a signing secret");
  return { ...created, secret: created.secret };
}

export async function listWebhookRecords(env: Env, tenantId: string): Promise<WebhookView[]> {
  return getTenantStub(env, tenantId).listWebhooks();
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
  }
}

export async function processEventsQueueBatch(
  batch: MessageBatch<QueueMessagePayload>,
  env: Env,
): Promise<void> {
  for (const msg of batch.messages) {
    try {
      const body = msg.body;
      if (body.kind === "webhook") {
        await deliverWebhookMessage(env, body);
      } else if (body.kind === "channel_reply") {
        await deliverChannelReplyMessage(env, body);
      }
      msg.ack();
    } catch (error) {
      if (error instanceof WebhookRetryableError && error.retryAfterMs !== undefined) {
        msg.retry({ delaySeconds: Math.max(1, Math.ceil(error.retryAfterMs / 1_000)) });
      } else {
        msg.retry();
      }
    }
  }
}

export async function deliverWebhookMessage(
  env: Env,
  item: Extract<QueueMessagePayload, { kind: "webhook" }>,
  required = false,
): Promise<void> {
  const hooks = await getTenantStub(env, item.tenantId).listEnabledWebhookTargets();
  if (hooks.length === 0) return;

  const envelope = JSON.stringify({
    id: item.eventId,
    type: item.eventType,
    tenantId: item.tenantId,
    createdAt: item.createdAt,
    data: item.payload,
  });

  await Promise.all(
    hooks.map(async (hook) => {
      const subscribed = hook.events?.length ? hook.events : ["*"];
      const norm = (s: string) => s.replace(/^agent\./, "").replaceAll(".", "_");
      if (
        !subscribed.includes("*") &&
        !subscribed.some((s) => s === item.eventType || norm(s) === norm(item.eventType))
      ) {
        return;
      }
      const safeUrl = assertSafeWebhookUrl(hook.url, env).toString();
      const secret = await openSecret(hook.sealedSecret, env.VAULT_SECRET);
      const { signature, timestamp } = await signWebhookPayload(envelope, secret);

      const res = await fetchWithoutRedirects(fetch, safeUrl, {
        method: "POST",
        signal: withDeadline(EGRESS_DEADLINES.webhookMs),
        headers: {
          "Content-Type": "application/json",
          "X-CamelRun-Signature": signature,
          "X-CamelRun-Event": item.eventType,
          "X-CamelRun-Delivery": item.eventId,
          "X-CamelRun-Timestamp": String(timestamp),
        },
        body: envelope,
      });
      if (!res.ok && (required || res.status >= 500 || res.status === 429)) {
        const retryAfterMs =
          res.status === 429 || res.status === 503
            ? parseRetryAfterMs(res.headers.get("retry-after"))
            : undefined;
        throw new WebhookRetryableError(
          `Webhook ${hook.id} failed with HTTP ${res.status}`,
          res.status,
          retryAfterMs,
        );
      }
    }),
  );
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
    const secret = await openSecret(item.sealedSecret, env.VAULT_SECRET);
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
