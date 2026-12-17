// A webhook endpoint (`POST /v2/webhooks`, `PATCH /v2/webhooks/:id`). Like `camelrun_webhook`: url, events and
// enabled change in place, and a new secret replaces the webhook (the API can't change a secret).

import type { WebhookEndpoint } from "@camelai/run";
import { type Change, type Client, deleteIgnoringNotFound, sameList } from "./api.ts";

export interface WebhookInput {
  url: string;
  events?: string[];
  enabled?: boolean;
  /** The signing secret. Left out, camelRun generates one and returns it once. Changing it replaces the webhook. */
  secret?: string;
}

export interface WebhookState {
  id: string;
  url: string;
  events: string[];
  enabled: boolean;
  /** The signing secret as the API returned it at creation (the given one, or the generated one). */
  secret: string | undefined;
}

export function webhookChange(olds: WebhookInput | undefined, news: WebhookInput): Change {
  return olds !== undefined && olds.secret !== news.secret ? "replace" : "update";
}

async function findWebhook(client: Client, id: string): Promise<WebhookEndpoint | undefined> {
  return (await client.webhooks.list()).find((w) => w.id === id);
}

function toState(w: WebhookEndpoint, secret: string | undefined): WebhookState {
  return { id: w.id, url: w.url, events: w.events, enabled: w.enabled ?? true, secret };
}

export async function reconcileWebhook(client: Client, input: WebhookInput, output: WebhookState | undefined): Promise<WebhookState> {
  let live = output ? await findWebhook(client, output.id) : undefined;
  let secret = output?.secret;
  if (!live) {
    live = await client.webhooks.create({
      url: input.url,
      ...(input.events ? { events: input.events } : {}),
      ...(input.secret !== undefined ? { secret: input.secret } : {}),
    });
    secret = live.secret ?? input.secret;
  }
  const enabled = input.enabled ?? true;
  const patch: { url?: string; events?: string[]; enabled?: boolean } = {};
  if (live.url !== input.url) patch.url = input.url;
  if (input.events !== undefined && !sameList(live.events, input.events)) patch.events = input.events;
  if ((live.enabled ?? true) !== enabled) patch.enabled = enabled;
  if (Object.keys(patch).length > 0) live = await client.webhooks.update(live.id, patch);
  return toState(live, secret);
}

export async function readWebhook(client: Client, output: WebhookState | undefined): Promise<WebhookState | undefined> {
  if (!output) return undefined;
  const live = await findWebhook(client, output.id);
  return live ? toState(live, output.secret) : undefined;
}

export async function deleteWebhook(client: Client, state: WebhookState): Promise<void> {
  await deleteIgnoringNotFound(() => client.webhooks.delete(state.id));
}
