import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import type { TenantState } from "./runtime.ts";
import { parseWebhookEvents, storedWebhookEvents } from "../webhooks.ts";
import { randomId, sealSecret, vaultSecret } from "../crypto.ts";
import { requireProfile, readProfileOrNull } from "./profile.ts";
import { neverInitialized } from "./schema.ts";
import { DoSqlite } from "../effect/do-sqlite.ts";
import { BadRequestError } from "../effect/errors.ts";

export interface WebhookView {
  id: string;
  url: string;
  events: string[] | null;
  enabled: boolean;
  createdAt: number;
  lastDelivery?: WebhookDelivery | null;
  lastSuccessAt?: number | null;
  consecutiveFailures?: number;
}

/** A stored `events_json` through `storedWebhookEvents`; JSON that does not parse is unusable too (V2-L20). */
function readWebhookEvents(json: string): string[] | null {
  try {
    return storedWebhookEvents(JSON.parse(json));
  } catch {
    return null;
  }
}

/** A webhook's latest delivery attempt as `GET /v2/webhooks` reports it (V2-L12). `error` is a fixed code, never text. */
export interface WebhookDelivery {
  at: number;
  eventId: string;
  eventType: string;
  ok: boolean;
  status: number | null;
  error: `http_${number}` | "timeout" | "redirect" | "invalid_webhook_url" | "network" | null;
  attempt: number;
  durationMs: number;
}

export interface WebhookDeliveryResult extends WebhookDelivery {
  webhookId: string;
  url?: string;
}

export type WebhookPatch = Partial<Pick<WebhookView, "url" | "events" | "enabled">>;

export interface WebhookTargetRecord {
  id: string;
  url: string;
  events: string[];
  sealedSecret: string;
  /** When the latest delivery was recorded and when one last worked (V2-L12); absent from TenantDOs before it. */
  lastDeliveryAt?: number | null;
  lastSuccessAt?: number | null;
}

// ---- 7. Webhooks & Channels ----

const webhookColumns = {
  id: Schema.String,
  url: Schema.String,
  events_json: Schema.String,
  last_success_at: Schema.NullOr(Schema.Number),
};
const WebhookMetadataRow = Schema.Struct({
  ...webhookColumns,
  enabled: Schema.Number,
  created_at: Schema.Number,
  last_delivery_json: Schema.NullOr(Schema.String),
  consecutive_failures: Schema.Number,
});
const WebhookTargetRow = Schema.Struct({
  ...webhookColumns,
  sealed_secret: Schema.String,
  last_delivery_at: Schema.NullOr(Schema.Number),
});
const webhookViewColumns = "id, url, events_json, enabled, created_at, last_delivery_json, last_success_at, consecutive_failures";
const webhookTargetColumns = "id, url, events_json, sealed_secret, last_delivery_at, last_success_at";
const WebhookUrlRow = Schema.Struct({ url: Schema.String });
const WebhookTargetWithEnabledRow = Schema.Struct({ ...WebhookTargetRow.fields, enabled: Schema.Number });

function webhookView(row: typeof WebhookMetadataRow.Type): WebhookView {
  return {
    id: row.id,
    url: row.url,
    events: readWebhookEvents(row.events_json),
    enabled: Boolean(row.enabled),
    createdAt: row.created_at,
    lastDelivery: row.last_delivery_json === null ? null : JSON.parse(row.last_delivery_json) as WebhookDelivery,
    lastSuccessAt: row.last_success_at,
    consecutiveFailures: row.consecutive_failures,
  };
}

function webhookTarget(row: typeof WebhookTargetRow.Type, events: string[]): WebhookTargetRecord {
  return {
    id: row.id,
    url: row.url,
    events,
    sealedSecret: row.sealed_secret,
    lastDeliveryAt: row.last_delivery_at,
    lastSuccessAt: row.last_success_at,
  };
}

const readWebhookMetadata = Effect.fn("TenantWebhooks.readMetadata")(function*() {
  const db = yield* DoSqlite;
  return yield* db.queryDecoded(WebhookMetadataRow,
    `SELECT ${webhookViewColumns} FROM webhooks ORDER BY created_at DESC`,
  );
});

const readWebhookTargets = Effect.fn("TenantWebhooks.readTargets")(function*() {
  const db = yield* DoSqlite;
  return yield* db.queryDecoded(WebhookTargetRow,
    `SELECT ${webhookTargetColumns} FROM webhooks WHERE enabled = 1`,
  );
});

const readWebhookTarget = Effect.fn("TenantWebhooks.readTarget")(function*(webhookId: string) {
  const db = yield* DoSqlite;
  const [row] = yield* db.queryDecoded(WebhookTargetWithEnabledRow,
    `SELECT ${webhookTargetColumns}, enabled FROM webhooks WHERE id = ?`, webhookId,
  );
  return row;
});

export async function createWebhook(runtime: TenantState, input: {
  url: string;
  events?: unknown;
  secret?: string;
}): Promise<WebhookView & { secret: string }> {
  requireProfile(runtime);
  const events = parseWebhookEvents(input.events);
  const id = randomId("wh", 8);
  const secret = input.secret?.trim() || randomId("whsec", 16);
  const sealedSecret = await sealSecret(secret, vaultSecret(runtime.env));
  const createdAt = runtime.now();

  runtime.sql.exec(
    `INSERT INTO webhooks (id, url, events_json, sealed_secret, enabled, created_at)
     VALUES (?1, ?2, ?3, ?4, 1, ?5)`,
    id,
    input.url,
    JSON.stringify(events),
    sealedSecret,
    createdAt,
  );

  return { id, url: input.url, events, enabled: true, createdAt, secret };
}

export async function listWebhooks(runtime: TenantState): Promise<WebhookView[]> {
  requireProfile(runtime);
  return runtime.runSync(readWebhookMetadata()).map(webhookView);
}

const applyWebhookPatch = Effect.fn("TenantWebhooks.updateWebhook")(function*(webhookId: string, patch: WebhookPatch) {
  const invalid = (message: string) => new BadRequestError({ code: "invalid_request", message });
  if (typeof webhookId !== "string") return yield* invalid("Webhook id must be a string");
  if (!patch || typeof patch !== "object" || Array.isArray(patch)) {
    return yield* invalid("Send a JSON object with url, events or enabled");
  }
  const updates: string[] = [];
  const bindings: SqlStorageValue[] = [];
  if (patch.url !== undefined) {
    if (typeof patch.url !== "string") return yield* invalid("url must be a string");
    updates.push("url = ?");
    bindings.push(patch.url);
  }
  if (patch.events !== undefined) {
    const events = parseWebhookEvents(patch.events);
    updates.push("events_json = ?");
    bindings.push(JSON.stringify(events));
  }
  if (patch.enabled !== undefined) {
    if (typeof patch.enabled !== "boolean") return yield* invalid("enabled must be true or false");
    updates.push("enabled = ?");
    bindings.push(Number(patch.enabled));
  }
  if (!updates.length) return yield* invalid("Send at least one of url, events or enabled");

  const db = yield* DoSqlite;
  const [existing] = yield* db.queryDecoded(WebhookUrlRow, "SELECT url FROM webhooks WHERE id = ?", webhookId);
  if (!existing) return null;
  if (patch.url !== undefined && patch.url !== existing.url) {
    updates.push("last_delivery_json = NULL", "last_delivery_at = NULL", "last_success_at = NULL", "consecutive_failures = 0");
  }
  const [row] = yield* db.queryDecoded(WebhookMetadataRow,
    `UPDATE webhooks SET ${updates.join(", ")} WHERE id = ? RETURNING ${webhookViewColumns}`, ...bindings, webhookId,
  );
  return webhookView(row!);
});

export async function updateWebhook(runtime: TenantState, webhookId: string, patch: WebhookPatch): Promise<WebhookView | null> {
  requireProfile(runtime);
  return runtime.runSync(applyWebhookPatch(webhookId, patch));
}

export async function recordWebhookDeliveries(runtime: TenantState, results: WebhookDeliveryResult[]): Promise<void> {
  if (!Array.isArray(results) || !results.length || neverInitialized(runtime) || !readProfileOrNull(runtime)) return;
  runtime.transactionSync(() => {
    for (const result of results.slice(0, 100)) {
      if (!result || typeof result !== "object") continue;
      const { webhookId, url, at, eventId, eventType, ok, status, error, attempt, durationMs } = result;
      if (
        (url !== undefined && typeof url !== "string") ||
        typeof webhookId !== "string" || typeof eventId !== "string" || typeof eventType !== "string" ||
        typeof ok !== "boolean" || !Number.isSafeInteger(at) || !Number.isSafeInteger(attempt) || attempt < 1 ||
        !Number.isSafeInteger(durationMs) || durationMs < 0 || (status !== null && !Number.isSafeInteger(status))
      ) continue;
      if (
        error !== null && error !== "timeout" && error !== "redirect" && error !== "invalid_webhook_url" &&
        error !== "network" && !(status !== null && error === `http_${status}`)
      ) continue;
      runtime.sql.exec(
        `UPDATE webhooks SET last_delivery_json = ?1, last_delivery_at = ?2,
           last_success_at = CASE WHEN ?3 THEN ?2 ELSE last_success_at END,
           consecutive_failures = CASE WHEN ?3 THEN 0 ELSE consecutive_failures + 1 END
         WHERE id = ?4 AND (?5 IS NULL OR url = ?5) AND (last_delivery_at IS NULL OR last_delivery_at <= ?2)`,
        JSON.stringify({ at, eventId, eventType, ok, status, error, attempt, durationMs }), at, Number(ok), webhookId, url ?? null,
      );
    }
  });
}

export async function listEnabledWebhookTargets(runtime: TenantState): Promise<WebhookTargetRecord[]> {
  const profile = readProfileOrNull(runtime);
  if (!profile) return [];
  const rows = runtime.runSync(readWebhookTargets());
  const targets: WebhookTargetRecord[] = [];
  for (const r of rows) {
    const events = readWebhookEvents(r.events_json);
    // Left out, not sent as []: an older AgentDO or Worker delivering from this list reads [] as every event.
    if (events === null) {
      console.warn({ message: "Webhook skipped: its events are not a list of event types", webhookId: r.id, tenantId: profile.id });
      continue;
    }
    targets.push(webhookTarget(r, events));
  }
  return targets;
}

/** One webhook, paused or not, for `POST /v2/webhooks/:id/test`. A test ignores `events`, so unusable ones are []. */
export async function getWebhookTarget(runtime: TenantState, webhookId: string): Promise<(WebhookTargetRecord & { enabled: boolean }) | null> {
  requireProfile(runtime);
  const row = runtime.runSync(readWebhookTarget(webhookId));
  return row ? { ...webhookTarget(row, readWebhookEvents(row.events_json) ?? []), enabled: Boolean(row.enabled) } : null;
}

export async function deleteWebhook(runtime: TenantState, webhookId: string): Promise<boolean> {
  requireProfile(runtime);
  const existing = runtime.sql
    .exec<{ id: string }>(`SELECT id FROM webhooks WHERE id = ?1 LIMIT 1`, webhookId)
    .toArray();
  if (existing.length === 0) return false;
  runtime.sql.exec(`DELETE FROM webhooks WHERE id = ?1`, webhookId);
  return true;
}
