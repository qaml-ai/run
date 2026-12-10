// TenantDO Managed Agents (CMA) webhook endpoints and durable webhook outbox.
// Moved verbatim from the TenantDO class: each function takes the instance as `t` (see ./context.ts).
import type { Tenant } from "./context.ts";
import { deliverChannelReplyMessage, deliverCmaWebhookMessage, deliverWebhookMessage, WebhookRetryableError, webhookSubscribes } from "../webhooks.ts";
import { readWebhookEvents } from "./channels.ts";
import * as cmaWebhooks from "../compat/anthropic/webhook-store.ts";
import type { CmaWebhookEvent } from "../compat/anthropic/webhook-events.ts";
import { vaultKeys } from "../crypto.ts";
import { recordCriticalSignal } from "../critical-signal.ts";
import { drainSqlOutbox, outboxBackoffMs } from "../lib/sql-outbox.ts";
import { extractApiError, type QueueMessagePayload } from "../types.ts";
import { readProfileOrNull, requireProfile } from "./accounts.ts";
import { neverInitialized, scheduleJob } from "./runtime.ts";
import { TENANT_WEBHOOK_OUTBOX_JOB, type WebhookDeliveryResult } from "./shared.ts";

/** Non-required TenantDO outbox deliveries (CMA webhooks, non-required webhooks) are dropped after this many attempts. */
export const TENANT_WEBHOOK_MAX_ATTEMPTS = 12;

export function nextTenantWebhookDueAt(t: Tenant): number | null {
  const next = t.ctx.storage.sql
    .exec<{ due: number | null }>("SELECT MIN(next_attempt_at) AS due FROM tenant_webhook_deliveries")
    .one().due;
  return next === null ? null : Math.max(next, Date.now() + 250);
}

/** Arms `TENANT_WEBHOOK_OUTBOX_JOB` durably before returning and kicks an optional fast-path drain via `waitUntil`. */
export async function kickTenantWebhookOutbox(t: Tenant, now = Date.now()): Promise<void> {
  await scheduleJob(t, TENANT_WEBHOOK_OUTBOX_JOB, now + 250);
  // Start now; the armed alarm is the durable backstop if this isolate goes away.
  t.ctx.waitUntil(drainTenantWebhookOutboxNow(t));
}

/** Runs `fn` inside a synchronous SQLite transaction when supported by storage. */
export function runTenantTx<R>(t: Tenant, fn: () => R): R {
  return t.ctx.storage.transactionSync ? t.ctx.storage.transactionSync(fn) : fn();
}

/** Inserts a webhook delivery row idempotently on `id` into `tenant_webhook_deliveries`. */
export function insertTenantWebhookDeliverySync(
  sql: SqlStorage,
  id: string,
  message: QueueMessagePayload,
  nextAttemptAt: number,
  required: 0 | 1 | 2 = 0,
): void {
  sql.exec(
    "INSERT OR IGNORE INTO tenant_webhook_deliveries(id,message_json,next_attempt_at,required,created_at)VALUES(?1,?2,?3,?4,?3)",
    id,
    JSON.stringify(message),
    nextAttemptAt,
    required,
  );
}

export const repoEventDeps = {
  sub: (eventsJson: string, eventType: string): boolean => {
    const events = readWebhookEvents(eventsJson);
    return events !== null && webhookSubscribes(events, eventType);
  },
  insert: insertTenantWebhookDeliverySync,
};

/**
 * Persists outbound webhook messages synchronously to TenantDO SQLite, durably arms the
 * `TENANT_WEBHOOK_OUTBOX_JOB` alarm before returning, and kicks an optional fast-path drain via `waitUntil`.
 */
async function enqueueTenantWebhookDeliveries(
  t: Tenant,
  entries: Array<{ id: string; message: QueueMessagePayload; required: 0 | 1 | 2 }>,
): Promise<void> {
  if (!entries.length) return;
  const now = Date.now();
  const sql = t.ctx.storage.sql;
  runTenantTx(t, () => {
    for (const entry of entries) insertTenantWebhookDeliverySync(sql, entry.id, entry.message, now, entry.required);
  });
  await kickTenantWebhookOutbox(t, now);
}

function drainTenantWebhookOutboxNow(t: Tenant): Promise<void> {
  return drainTenantWebhookOutbox(t)
    .then(async (nextAt) => {
      if (t.runningJobs.has(TENANT_WEBHOOK_OUTBOX_JOB)) {
        if (nextAt !== null) await scheduleJob(t, TENANT_WEBHOOK_OUTBOX_JOB, nextAt);
        return;
      }
      if (nextAt !== null) {
        await t.alarmJobs.push({ id: TENANT_WEBHOOK_OUTBOX_JOB, fn: TENANT_WEBHOOK_OUTBOX_JOB, time: nextAt, retry: "retry" });
        return;
      }
      // Re-check before cancelling in case another row was inserted while draining.
      const latest = nextTenantWebhookDueAt(t);
      if (latest === null) await t.alarmJobs.cancel(TENANT_WEBHOOK_OUTBOX_JOB);
      else await t.alarmJobs.push({ id: TENANT_WEBHOOK_OUTBOX_JOB, fn: TENANT_WEBHOOK_OUTBOX_JOB, time: latest, retry: "retry" });
    })
    .catch((error) => {
      console.warn("Tenant webhook outbox fast-path drain failed", error instanceof Error ? error.message : String(error));
    });
}

export async function drainTenantWebhookOutbox(t: Tenant, now = Date.now()): Promise<number | null> {
  const profile = readProfileOrNull(t);
  if (!profile) return null;
  const sql = t.ctx.storage.sql;
  const rows = sql
    .exec<{ id: string; message_json: string; attempts: number; required: number }>(
      "SELECT id, message_json, attempts, required FROM tenant_webhook_deliveries WHERE next_attempt_at <= ? ORDER BY next_attempt_at LIMIT 10",
      now,
    )
    .toArray();
  await drainSqlOutbox({
    sql,
    table: "tenant_webhook_deliveries",
    keyWhere: "id = ?",
    keyParams: (row) => [row.id],
    rows,
    now,
    stopping: () => false,
    deliver: async ({ message_json, required }, attempt) => {
      const message = JSON.parse(message_json) as QueueMessagePayload;
      if (message.kind === "cma_webhook") {
        await deliverCmaWebhookMessage(t.env, message, attempt);
      } else if (message.kind === "webhook") {
        await deliverWebhookMessage(t.env, message, required === 1, attempt);
      } else if (message.kind === "channel_reply") {
        await deliverChannelReplyMessage(t.env, message);
      }
    },
    onFailure: ({ id, attempts, required }, attempt, error) => {
      const delivery = { id, attempt, code: extractApiError(error)?.code };
      // required: 1 retries any non-2xx without a cap; 2 (server_errors) retries 5xx/429/transport without a cap
      // (its other 4xx were final in deliverWebhookMessage); 0 retries up to TENANT_WEBHOOK_MAX_ATTEMPTS.
      if (required === 0 && attempt >= TENANT_WEBHOOK_MAX_ATTEMPTS) {
        console.error({ message: "Tenant webhook outbox delivery dropped after retries", tenantId: profile.id, ...delivery });
        recordCriticalSignal(t.env.ANALYTICS, "outbound_delivery_dropped", {
          tenantId: profile.id,
          detail: `tenant webhook ${id} after ${attempt} attempts${delivery.code ? `: ${delivery.code}` : ""}`,
        });
        return "drop";
      }
      console.warn({ message: "Tenant webhook outbox delivery retry", tenantId: profile.id, ...delivery });
      const backoffDelay = outboxBackoffMs(attempts, 256_000);
      const retryAfterMs =
        error instanceof WebhookRetryableError && error.retryAfterMs !== undefined
          ? error.retryAfterMs
          : undefined;
      return Date.now() + (retryAfterMs !== undefined ? Math.max(backoffDelay, retryAfterMs) : backoffDelay);
    },
  });
  return nextTenantWebhookDueAt(t);
}

/**
 * Durable hand-off onto TenantDO's webhook outbox for events that outlive their AgentDO (e.g. `usage.tool_recorded`
 * on agent deletion when `EVENTS_QUEUE` is absent on self-host). Persists the row and arms the alarm before returning.
 */
export async function enqueueWebhookDelivery(
  t: Tenant,
  message: Extract<QueueMessagePayload, { kind: "webhook" }>,
  required: boolean | "server_errors" = "server_errors",
): Promise<{ id: string }> {
  if (neverInitialized(t) || !readProfileOrNull(t)) return { id: message.eventId };
  const reqNum: 0 | 1 | 2 = required === "server_errors" ? 2 : required ? 1 : 0;
  await enqueueTenantWebhookDeliveries(t, [{ id: message.eventId, message, required: reqNum }]);
  return { id: message.eventId };
}

// ---- Managed Agents webhook endpoints (compat/anthropic/webhook-store.ts) ----

export async function createCmaWebhookEndpoint(t: Tenant, input: { url: string; name?: string; description?: string; enabledEvents: string[] }) {
  requireProfile(t);
  return cmaWebhooks.createCmaWebhookEndpoint(t.ctx.storage.sql, vaultKeys(t.env), input);
}

export async function listCmaWebhookEndpoints(t: Tenant): Promise<cmaWebhooks.CmaWebhookEndpointView[]> {
  requireProfile(t);
  return cmaWebhooks.listCmaWebhookEndpoints(t.ctx.storage.sql);
}

export async function getCmaWebhookEndpoint(t: Tenant, id: string): Promise<cmaWebhooks.CmaWebhookEndpointView | null> {
  requireProfile(t);
  return cmaWebhooks.getCmaWebhookEndpoint(t.ctx.storage.sql, id);
}

export async function updateCmaWebhookEndpoint(t: Tenant, id: string, patch: cmaWebhooks.CmaWebhookPatch): Promise<cmaWebhooks.CmaWebhookEndpointView | null> {
  requireProfile(t);
  return cmaWebhooks.updateCmaWebhookEndpoint(t.ctx.storage.sql, id, patch);
}

export async function deleteCmaWebhookEndpoint(t: Tenant, id: string): Promise<boolean> {
  requireProfile(t);
  return cmaWebhooks.deleteCmaWebhookEndpoint(t.ctx.storage.sql, id);
}

export async function regenerateCmaWebhookSecret(t: Tenant, id: string): Promise<string | null> {
  requireProfile(t);
  return cmaWebhooks.regenerateCmaWebhookSecret(t.ctx.storage.sql, vaultKeys(t.env), id);
}

export async function getCmaWebhookTarget(t: Tenant, id: string): Promise<cmaWebhooks.CmaWebhookTarget | null> {
  if (!readProfileOrNull(t)) return null;
  return cmaWebhooks.getCmaWebhookTarget(t.ctx.storage.sql, id);
}

export async function recordCmaWebhookDelivery(t: Tenant, result: WebhookDeliveryResult, disableReason?: string): Promise<void> {
  if (neverInitialized(t) || !readProfileOrNull(t)) return;
  cmaWebhooks.recordCmaWebhookDelivery(t.ctx.storage.sql, result, disableReason);
}

/**
 * Raises Managed Agents events (`compat/anthropic/webhook-events.ts`): one events-queue message per event and endpoint
 * subscribed to it now, or nothing. Without a queue (self-host/local), persists each delivery synchronously to
 * TenantDO's durable webhook outbox and arms the alarm before returning, draining with retries.
 */
export async function emitCmaWebhooks(t: Tenant, events: CmaWebhookEvent[]): Promise<number> {
  if (!Array.isArray(events) || neverInitialized(t)) return 0;
  const profile = readProfileOrNull(t);
  if (!profile) return 0;
  const messages = await cmaWebhooks.cmaWebhookMessages(t.ctx.storage.sql, profile.id, events);
  if (!messages.length) return 0;
  const toOutboxEntries = (batch: typeof messages) =>
    batch.map((message) => ({
      id: `cma:${message.eventId}:${message.endpointId}`,
      message,
      required: 0 as const,
    }));
  if (t.env.EVENTS_QUEUE) {
    for (let i = 0; i < messages.length; i += 100) {
      try {
        await t.env.EVENTS_QUEUE.sendBatch(messages.slice(i, i + 100).map((body) => ({ body })));
      } catch (error) {
        console.warn({
          message: "EVENTS_QUEUE.sendBatch failed for CMA webhooks; falling back to TenantDO outbox",
          tenantId: profile.id,
          count: messages.length - i,
          error: error instanceof Error ? error.message : String(error),
        });
        await enqueueTenantWebhookDeliveries(t, toOutboxEntries(messages.slice(i)));
        break;
      }
    }
  } else {
    await enqueueTenantWebhookDeliveries(t, toOutboxEntries(messages));
  }
  return messages.length;
}
