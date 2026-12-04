/**
 * The tenant's Managed Agents webhook endpoints (`compat/anthropic/webhook-store.ts` holds the tables and rules) and the
 * events raised to them (`compat/anthropic/webhook-events.ts`).
 */
import * as cmaWebhooks from "../compat/anthropic/webhook-store.ts";
import type { CmaWebhookEvent } from "../compat/anthropic/webhook-events.ts";
import { vaultSecret } from "../crypto.ts";
import { deliverCmaWebhookMessage } from "../webhooks.ts";
import { readProfileOrNull, requireProfile } from "./accounts.ts";
import type { WebhookDeliveryResult } from "./channels.ts";
import { neverInitialized, type TenantState } from "./runtime.ts";

export async function createCmaWebhookEndpoint(
  runtime: TenantState, input: { url: string; name?: string; description?: string; enabledEvents: string[] },
) {
  requireProfile(runtime);
  return cmaWebhooks.createCmaWebhookEndpoint(runtime.sql, vaultSecret(runtime.env), input);
}

export async function listCmaWebhookEndpoints(runtime: TenantState): Promise<cmaWebhooks.CmaWebhookEndpointView[]> {
  requireProfile(runtime);
  return cmaWebhooks.listCmaWebhookEndpoints(runtime.sql);
}

export async function getCmaWebhookEndpoint(runtime: TenantState, id: string): Promise<cmaWebhooks.CmaWebhookEndpointView | null> {
  requireProfile(runtime);
  return cmaWebhooks.getCmaWebhookEndpoint(runtime.sql, id);
}

export async function updateCmaWebhookEndpoint(
  runtime: TenantState, id: string, patch: cmaWebhooks.CmaWebhookPatch,
): Promise<cmaWebhooks.CmaWebhookEndpointView | null> {
  requireProfile(runtime);
  return cmaWebhooks.updateCmaWebhookEndpoint(runtime.sql, id, patch);
}

export async function deleteCmaWebhookEndpoint(runtime: TenantState, id: string): Promise<boolean> {
  requireProfile(runtime);
  return cmaWebhooks.deleteCmaWebhookEndpoint(runtime.sql, id);
}

export async function regenerateCmaWebhookSecret(runtime: TenantState, id: string): Promise<string | null> {
  requireProfile(runtime);
  return cmaWebhooks.regenerateCmaWebhookSecret(runtime.sql, vaultSecret(runtime.env), id);
}

export async function getCmaWebhookTarget(runtime: TenantState, id: string): Promise<cmaWebhooks.CmaWebhookTarget | null> {
  if (!readProfileOrNull(runtime)) return null;
  return cmaWebhooks.getCmaWebhookTarget(runtime.sql, id);
}

export async function recordCmaWebhookDelivery(runtime: TenantState, result: WebhookDeliveryResult, disableReason?: string): Promise<void> {
  if (neverInitialized(runtime) || !readProfileOrNull(runtime)) return;
  cmaWebhooks.recordCmaWebhookDelivery(runtime.sql, result, disableReason);
}

/**
 * Raises Managed Agents events (`compat/anthropic/webhook-events.ts`): one events-queue message per event and endpoint
 * subscribed to it now, or nothing. Without a queue (local runs) each is delivered once, after this returns.
 */
export async function emitCmaWebhooks(runtime: TenantState, events: CmaWebhookEvent[]): Promise<number> {
  if (!Array.isArray(events) || neverInitialized(runtime)) return 0;
  const profile = readProfileOrNull(runtime);
  if (!profile) return 0;
  const messages = await cmaWebhooks.cmaWebhookMessages(runtime.sql, profile.id, events);
  if (!messages.length) return 0;
  const queue = runtime.env.EVENTS_QUEUE;
  if (queue) {
    for (let i = 0; i < messages.length; i += 100) {
      await queue.sendBatch(messages.slice(i, i + 100).map((body) => ({ body })));
    }
  } else {
    runtime.ctx.waitUntil(Promise.all(messages.map((m) => deliverCmaWebhookMessage(runtime.env, m).catch((error: unknown) => {
      console.error({ message: "Managed Agents webhook delivery failed (no events queue, not retried)", tenantId: profile.id, eventId: m.eventId, endpointId: m.endpointId, error: error instanceof Error ? error.message : String(error) });
    }))));
  }
  return messages.length;
}
