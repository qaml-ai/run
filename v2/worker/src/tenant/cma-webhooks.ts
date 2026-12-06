// TenantDO Managed Agents (CMA) webhook endpoints.
// Moved verbatim from the TenantDO class: each function takes the instance as `t` (see ./context.ts).
import type { Tenant } from "./context.ts";
import { deliverCmaWebhookMessage } from "../webhooks.ts";
import * as cmaWebhooks from "../compat/anthropic/webhook-store.ts";
import type { CmaWebhookEvent } from "../compat/anthropic/webhook-events.ts";
import { vaultSecret } from "../crypto.ts";
import { readProfileOrNull, requireProfile } from "./accounts.ts";
import { neverInitialized } from "./runtime.ts";
import type { WebhookDeliveryResult } from "./shared.ts";

// ---- Managed Agents webhook endpoints (compat/anthropic/webhook-store.ts) ----

export async function createCmaWebhookEndpoint(t: Tenant, input: { url: string; name?: string; description?: string; enabledEvents: string[] }) {
  requireProfile(t);
  return cmaWebhooks.createCmaWebhookEndpoint(t.ctx.storage.sql, vaultSecret(t.env), input);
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
  return cmaWebhooks.regenerateCmaWebhookSecret(t.ctx.storage.sql, vaultSecret(t.env), id);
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
 * subscribed to it now, or nothing. Without a queue (local runs) each is delivered once, after this returns.
 */
export async function emitCmaWebhooks(t: Tenant, events: CmaWebhookEvent[]): Promise<number> {
  if (!Array.isArray(events) || neverInitialized(t)) return 0;
  const profile = readProfileOrNull(t);
  if (!profile) return 0;
  const messages = await cmaWebhooks.cmaWebhookMessages(t.ctx.storage.sql, profile.id, events);
  if (!messages.length) return 0;
  if (t.env.EVENTS_QUEUE) {
    for (let i = 0; i < messages.length; i += 100) {
      await t.env.EVENTS_QUEUE.sendBatch(messages.slice(i, i + 100).map((body) => ({ body })));
    }
  } else {
    t.ctx.waitUntil(Promise.all(messages.map((m) => deliverCmaWebhookMessage(t.env, m).catch((error: unknown) => {
      console.error({ message: "Managed Agents webhook delivery failed (no events queue, not retried)", tenantId: profile.id, eventId: m.eventId, endpointId: m.endpointId, error: error instanceof Error ? error.message : String(error) });
    }))));
  }
  return messages.length;
}
