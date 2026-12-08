/**
 * Managed Agents webhook endpoints in TenantDO SQLite (`cma_webhook_endpoints`), apart from camelRun's own `webhooks`
 * table: the two never see each other's endpoints, so a native endpoint subscribed to `*` gets no Managed Agents event
 * and old code that lists native webhooks never meets one of these.
 *
 * The signing secret is sealed at rest (AES-GCM, `VAULT_SECRET`) and returned only by create and by regenerate, as
 * Anthropic returns it. Delivery recording keeps only the latest attempt per endpoint, as the native table does
 * (V2-L12), and an auto-disable (a redirect, an address that is not public) sets `state` and `disabled_reason`.
 */
import { type VaultKeys, mintStandardWebhookSecret, randomId, sealSecret, sha256Hex } from "../../crypto.ts";
import type { WebhookDelivery, WebhookDeliveryResult } from "../../tenant-do.ts";
import { ApiError, type QueueMessagePayload } from "../../types.ts";
import { cmaWebhookData, cmaWebhookExtraKeys, isCmaWebhookEventType, type CmaWebhookEvent } from "./webhook-events.ts";

/** Endpoints per account, enabled or disabled (Anthropic's organization endpoints have the same cap). */
export const CMA_WEBHOOK_MAX_ENDPOINTS = 32;
export const CMA_WEBHOOK_NAME_MAX = 255;
export const CMA_WEBHOOK_DESCRIPTION_MAX = 1024;

export const DISABLED_REDIRECT = "auto-disabled: endpoint URL returned a redirect (3xx)";
export const DISABLED_INVALID_ADDRESS = "auto-disabled: endpoint URL resolved to an invalid address";

export type CmaWebhookState = "enabled" | "disabled";

export interface CmaWebhookEndpointView {
  id: string;
  url: string;
  name: string;
  description: string;
  enabledEvents: string[];
  state: CmaWebhookState;
  disabledReason: string;
  createdAt: number;
  updatedAt: number;
  lastDelivery: WebhookDelivery | null;
  lastSuccessAt: number | null;
  consecutiveFailures: number;
}

export interface CmaWebhookTarget {
  id: string;
  url: string;
  state: CmaWebhookState;
  sealedSecret: string;
  lastDeliveryAt: number | null;
  lastSuccessAt: number | null;
}

export interface CmaWebhookPatch {
  url?: string;
  name?: string;
  description?: string;
  enabledEvents?: string[];
  state?: CmaWebhookState;
}

type Row = {
  id: string;
  url: string;
  name: string;
  description: string;
  events_json: string;
  sealed_secret: string;
  state: string;
  disabled_reason: string;
  created_at: number;
  updated_at: number;
  last_delivery_json: string | null;
  last_delivery_at: number | null;
  last_success_at: number | null;
  consecutive_failures: number;
};

export function ensureCmaWebhookSchema(sql: SqlStorage): void {
  sql.exec(`
    CREATE TABLE IF NOT EXISTS cma_webhook_endpoints (
      id TEXT PRIMARY KEY,
      url TEXT NOT NULL,
      name TEXT NOT NULL DEFAULT '',
      description TEXT NOT NULL DEFAULT '',
      events_json TEXT NOT NULL,
      sealed_secret TEXT NOT NULL,
      state TEXT NOT NULL DEFAULT 'enabled',
      disabled_reason TEXT NOT NULL DEFAULT '',
      created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL,
      last_delivery_json TEXT,
      last_delivery_at INTEGER,
      last_success_at INTEGER,
      consecutive_failures INTEGER NOT NULL DEFAULT 0
    );
  `);
}

function readEvents(json: string): string[] {
  try {
    const v = JSON.parse(json) as unknown;
    return Array.isArray(v) ? v.filter((e): e is string => typeof e === "string") : [];
  } catch {
    return [];
  }
}

function view(r: Row): CmaWebhookEndpointView {
  return {
    id: r.id,
    url: r.url,
    name: r.name,
    description: r.description,
    enabledEvents: readEvents(r.events_json),
    state: r.state === "disabled" ? "disabled" : "enabled",
    disabledReason: r.disabled_reason,
    createdAt: r.created_at,
    updatedAt: r.updated_at,
    lastDelivery: r.last_delivery_json === null ? null : (JSON.parse(r.last_delivery_json) as WebhookDelivery),
    lastSuccessAt: r.last_success_at,
    consecutiveFailures: r.consecutive_failures,
  };
}

/** Checks what the Worker validated again (an RPC caller is trusted, but a row must never hold an unknown event type). */
function checkEvents(events: unknown): string[] {
  if (!Array.isArray(events) || events.length === 0 || !events.every(isCmaWebhookEventType)) {
    throw new ApiError(400, "invalid_request", "enabled_events must list at least one Managed Agents event type");
  }
  return [...new Set(events)];
}

function checkText(value: unknown, field: string, max: number): string {
  if (typeof value !== "string" || value.length > max) throw new ApiError(400, "invalid_request", `${field} must be a string of at most ${max} characters`);
  return value;
}

export async function createCmaWebhookEndpoint(
  sql: SqlStorage,
  vault: string | VaultKeys,
  input: { url: string; name?: string; description?: string; enabledEvents: string[] },
): Promise<{ endpoint: CmaWebhookEndpointView; signingSecret: string }> {
  if (typeof input.url !== "string" || !input.url) throw new ApiError(400, "invalid_request", "url is required");
  const events = checkEvents(input.enabledEvents);
  const name = checkText(input.name ?? "", "name", CMA_WEBHOOK_NAME_MAX);
  const description = checkText(input.description ?? "", "description", CMA_WEBHOOK_DESCRIPTION_MAX);
  const count = sql.exec<{ n: number }>("SELECT COUNT(*) AS n FROM cma_webhook_endpoints").one().n;
  if (count >= CMA_WEBHOOK_MAX_ENDPOINTS) {
    throw new ApiError(400, "invalid_request", `An account can have at most ${CMA_WEBHOOK_MAX_ENDPOINTS} webhook endpoints, enabled or disabled. Delete one first.`);
  }
  const secret = mintStandardWebhookSecret();
  const sealed = await sealSecret(secret, vault);
  const id = randomId("whep", 12);
  const now = Date.now();
  const row = sql.exec<Row>(
    `INSERT INTO cma_webhook_endpoints (id, url, name, description, events_json, sealed_secret, state, disabled_reason, created_at, updated_at)
     VALUES (?1, ?2, ?3, ?4, ?5, ?6, 'enabled', '', ?7, ?7) RETURNING *`,
    id, input.url, name, description, JSON.stringify(events), sealed, now,
  ).one();
  return { endpoint: view(row), signingSecret: secret };
}

export function listCmaWebhookEndpoints(sql: SqlStorage): CmaWebhookEndpointView[] {
  return sql.exec<Row>("SELECT * FROM cma_webhook_endpoints ORDER BY created_at DESC, id DESC").toArray().map(view);
}

export function getCmaWebhookEndpoint(sql: SqlStorage, id: string): CmaWebhookEndpointView | null {
  const row = sql.exec<Row>("SELECT * FROM cma_webhook_endpoints WHERE id = ?1", id).toArray()[0];
  return row ? view(row) : null;
}

/**
 * Changes only what `patch` names. An empty `enabledEvents` leaves the set unchanged, as at Anthropic. `state:
 * "enabled"` clears `disabled_reason`; a new URL clears the delivery record (it was about the old URL).
 */
export function updateCmaWebhookEndpoint(sql: SqlStorage, id: string, patch: CmaWebhookPatch): CmaWebhookEndpointView | null {
  const existing = sql.exec<Row>("SELECT * FROM cma_webhook_endpoints WHERE id = ?1", id).toArray()[0];
  if (!existing) return null;
  const sets: string[] = [];
  const binds: SqlStorageValue[] = [];
  const set = (column: string, value: SqlStorageValue) => {
    sets.push(`${column} = ?`);
    binds.push(value);
  };
  if (patch.url !== undefined && patch.url !== existing.url) {
    if (typeof patch.url !== "string" || !patch.url) throw new ApiError(400, "invalid_request", "url must be a string");
    set("url", patch.url);
    sets.push("last_delivery_json = NULL", "last_delivery_at = NULL", "last_success_at = NULL", "consecutive_failures = 0");
  }
  if (patch.name !== undefined) set("name", checkText(patch.name, "name", CMA_WEBHOOK_NAME_MAX));
  if (patch.description !== undefined) set("description", checkText(patch.description, "description", CMA_WEBHOOK_DESCRIPTION_MAX));
  if (patch.enabledEvents !== undefined && patch.enabledEvents.length) set("events_json", JSON.stringify(checkEvents(patch.enabledEvents)));
  if (patch.state !== undefined) {
    if (patch.state !== "enabled" && patch.state !== "disabled") throw new ApiError(400, "invalid_request", "state must be 'enabled' or 'disabled'");
    set("state", patch.state);
    // Disabled by request: no reason (the reason is only for Anthropic's, and here camelRun's, automatic disable).
    set("disabled_reason", "");
  }
  if (!sets.length) return view(existing);
  set("updated_at", Date.now());
  const row = sql.exec<Row>(`UPDATE cma_webhook_endpoints SET ${sets.join(", ")} WHERE id = ? RETURNING *`, ...binds, id).one();
  return view(row);
}

export function deleteCmaWebhookEndpoint(sql: SqlStorage, id: string): boolean {
  const gone = sql.exec<{ id: string }>("DELETE FROM cma_webhook_endpoints WHERE id = ?1 RETURNING id", id).toArray();
  return gone.length > 0;
}

/** A new signing secret: the old one stops working at once, and this is the only time the new one is returned. */
export async function regenerateCmaWebhookSecret(sql: SqlStorage, vault: string | VaultKeys, id: string): Promise<string | null> {
  const exists = sql.exec("SELECT 1 FROM cma_webhook_endpoints WHERE id = ?1", id).toArray().length > 0;
  if (!exists) return null;
  const secret = mintStandardWebhookSecret();
  sql.exec("UPDATE cma_webhook_endpoints SET sealed_secret = ?1, updated_at = ?2 WHERE id = ?3", await sealSecret(secret, vault), Date.now(), id);
  return secret;
}

export function getCmaWebhookTarget(sql: SqlStorage, id: string): CmaWebhookTarget | null {
  const r = sql.exec<Row>("SELECT * FROM cma_webhook_endpoints WHERE id = ?1", id).toArray()[0];
  if (!r) return null;
  return {
    id: r.id, url: r.url, state: r.state === "disabled" ? "disabled" : "enabled", sealedSecret: r.sealed_secret,
    lastDeliveryAt: r.last_delivery_at, lastSuccessAt: r.last_success_at,
  };
}

/**
 * Records one delivery attempt (only for the URL it went to, and never over a later one) and, with `disableReason`,
 * disables the endpoint automatically. Returns whether a row changed.
 */
export function recordCmaWebhookDelivery(sql: SqlStorage, result: WebhookDeliveryResult, disableReason?: string): boolean {
  const { webhookId, url, at, eventId, eventType, ok, status, error, attempt, durationMs } = result;
  if (typeof webhookId !== "string" || typeof url !== "string" || !Number.isSafeInteger(at)) return false;
  const delivery = JSON.stringify({ at, eventId, eventType, ok, status, error, attempt, durationMs });
  const changed = sql.exec(
    `UPDATE cma_webhook_endpoints SET last_delivery_json = ?1, last_delivery_at = ?2,
       last_success_at = CASE WHEN ?3 THEN ?2 ELSE last_success_at END,
       consecutive_failures = CASE WHEN ?3 THEN 0 ELSE consecutive_failures + 1 END
     WHERE id = ?4 AND url = ?5 AND (last_delivery_at IS NULL OR last_delivery_at <= ?2) RETURNING id`,
    delivery, at, Number(ok === true), webhookId, url,
  ).toArray().length > 0;
  if (disableReason === DISABLED_REDIRECT || disableReason === DISABLED_INVALID_ADDRESS) {
    sql.exec(
      "UPDATE cma_webhook_endpoints SET state = 'disabled', disabled_reason = ?1, updated_at = ?2 WHERE id = ?3 AND url = ?4 AND state = 'enabled'",
      disableReason, Date.now(), webhookId, url,
    );
  }
  return changed;
}

type CmaWebhookMessage = Extract<QueueMessagePayload, { kind: "cma_webhook" }>;

/**
 * The deliveries for `events`: one message per event and enabled endpoint subscribed to its type now. Every endpoint
 * gets the same event id; a keyed event's id is stable (`webhook-events.ts`).
 */
export async function cmaWebhookMessages(sql: SqlStorage, tenantId: string, events: CmaWebhookEvent[]): Promise<CmaWebhookMessage[]> {
  const endpoints = sql.exec<{ id: string; events_json: string }>(
    "SELECT id, events_json FROM cma_webhook_endpoints WHERE state = 'enabled'",
  ).toArray().map((r) => ({ id: r.id, events: new Set(readEvents(r.events_json)) }));
  if (!endpoints.length) return [];
  const out: CmaWebhookMessage[] = [];
  const createdAt = Date.now();
  for (const event of events.slice(0, 50)) {
    if (!event || !isCmaWebhookEventType(event.type) || typeof event.id !== "string" || !event.id) continue;
    // The type's own ids are part of its shape: an event without one would not parse as the SDK's type.
    const missing = cmaWebhookExtraKeys(event.type).filter((k) => typeof (event.extra as Record<string, unknown> | undefined)?.[k] !== "string");
    if (missing.length) {
      console.error({ message: "Managed Agents webhook event refused: missing ids", type: event.type, missing });
      continue;
    }
    const targets = endpoints.filter((e) => e.events.has(event.type));
    if (!targets.length) continue;
    const eventId = typeof event.key === "string" && event.key
      ? `whe_${(await sha256Hex(`${tenantId}\n${event.key}`)).slice(0, 32)}`
      : randomId("whe", 16);
    const data = cmaWebhookData(tenantId, event);
    for (const t of targets) {
      out.push({ kind: "cma_webhook", tenantId, endpointId: t.id, eventType: event.type, eventId, createdAt, data });
    }
  }
  return out;
}
