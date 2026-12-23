import { apiError } from "../lib/error-codes.ts";
import { eventSchema } from "../event-schema.ts";
// TenantDO webhooks and channels (routes, deliveries, email routes).
// Moved verbatim from the TenantDO class: each function takes the instance as `t` (see ./context.ts).
import type { Tenant } from "./context.ts";
import { getTenantStub } from "../tenant-rpc.ts";
import { DEFAULT_LIMITS, type ChannelRuntimeConfig } from "../channels/types.ts";
import { MAX_WEBHOOKS_PER_TENANT, parseWebhookEvents, storedWebhookEvents } from "../webhook-subscriptions.ts";
import { constantTimeEqual, mintChannelId, openSecret, parseChannelTenantId, randomId, sealSecret, vaultKeys } from "../crypto.ts";
import { configJsonNeedsSealing, configJsonSealState, sealConfigJson } from "../lib/tool-header-seal.ts";
import { ApiError, type AgentUpsertInput, type ChannelWebhookSettings } from "../types.ts";
import { refuseGitHubRepos } from "../lib/github-repos.ts";
import { assertModelNotRetired } from "../model-ids.ts";
import { CONSOLE_ACCOUNTS_DO_NAME, type ChannelAdapterRecord, type ChannelCreateInput, type ChannelInternalRecord, type ChannelRow, type ChannelView, type WebhookDelivery, type WebhookDeliveryResult, type WebhookPatch, type WebhookTargetRecord, type WebhookCreateResult, type WebhookTargetRow, type WebhookView, type WebhookViewRow, adapterJsonOf } from "./shared.ts";
import { ensureConsoleAccountTables, readProfileOrNull, requireProfile } from "./accounts.ts";
import { neverInitialized } from "./runtime.ts";
import { refuseBindingPending, tenantBindingPending } from "../lib/transfer-window.ts";

/** A stored `events_json` through `storedWebhookEvents`; JSON that does not parse is unusable too (V2-L20). */
export function readWebhookEvents(json: string): string[] | null {
  try {
    return storedWebhookEvents(JSON.parse(json));
  } catch {
    return null;
  }
}

export const webhookViewColumns = "id, url, schema_version, events_json, enabled, created_at, last_delivery_json, last_success_at, consecutive_failures";

export const webhookTargetColumns = "id, url, schema_version, events_json, sealed_secret, last_delivery_at, last_success_at";

export function channelViewOf(row: ChannelRow): ChannelView {
  const base: ChannelView = {
    id: row.id,
    kind: row.kind,
    name: row.name,
    definition: row.definition_slug,
    outboundUrl: row.outbound_url,
    ...(!row.adapter || row.adapter === "http" ? { hasSecret: Boolean(row.sealed_secret) } : {}),
    ...(row.webhook_settings_json === null ? {} : { webhookSettings: JSON.parse(row.webhook_settings_json) as ChannelWebhookSettings }),
    createdAt: row.created_at,
  };
  if (!row.adapter || !row.adapter_json) return base;
  const json = JSON.parse(row.adapter_json) as ReturnType<typeof adapterJsonOf>;
  return {
    ...base,
    adapter: row.adapter,
    scope: json.scope,
    ...(json.keyTemplate ? { keyTemplate: json.keyTemplate } : {}),
    access: json.access,
    limits: json.limits,
    settings: json.settings,
    account: json.account,
    status: (row.status ?? "active") as ChannelRuntimeConfig["status"],
    ...(row.status_reason ? { statusReason: row.status_reason } : {}),
    credentials: json.masked ?? {},
    ...(row.agent_id ? { agent: row.agent_id } : {}),
  };
}

export function channelRuntimeOf(row: ChannelRow, tenantId: string): ChannelRuntimeConfig {
  const json = row.adapter_json ? JSON.parse(row.adapter_json) as ReturnType<typeof adapterJsonOf> : null;
  return {
    id: row.id,
    tenantId,
    kind: row.kind,
    adapter: (row.adapter as ChannelRuntimeConfig["adapter"]) ?? null,
    name: row.name,
    definition: row.definition_slug,
    agentConfigJson: row.agent_config_json,
    scope: json?.scope ?? "thread",
    ...(json?.keyTemplate ? { keyTemplate: json.keyTemplate } : {}),
    access: json?.access ?? { mode: "anyone", allow: [], approvers: [] },
    limits: json?.limits ?? DEFAULT_LIMITS,
    settings: json?.settings ?? {},
    account: json?.account ?? {},
    status: (row.status ?? "active") as ChannelRuntimeConfig["status"],
    ...(row.status_reason ? { statusReason: row.status_reason } : {}),
    sealedCredentials: row.sealed_credentials,
    sealedWebhookSecret: row.sealed_webhook_secret,
    outboundUrl: row.outbound_url,
    sealedSecret: row.sealed_secret,
    ...(row.webhook_settings_json === null ? {} : { webhookSettings: JSON.parse(row.webhook_settings_json) as ChannelWebhookSettings }),
    createdAt: row.created_at,
    ...(row.adapter && row.agent_id ? { agent: row.agent_id } : {}),
  };
}

// ---- 7. Webhooks & Channels ----

// Old outboxes can exhaust their delivery retries before deferred code updates finish.
// Deploy readers first. Keep existing subscriptions readable even if the flag is later unset.
function requireWebhookSenders(t: Tenant, schema: string): void {
  if (schema === "v3" && t.env.WEBHOOK_V3_SENDERS_READY !== "true") {
    throw apiError("do_update_pending", "Webhook senders are updating");
  }
}

/**
 * `POST /v2/webhooks`: a create, or the endpoint an identical earlier create made.
 *
 * A create is a retry when the tenant already has an enabled endpoint with the same URL (see `webhookUrlKey`) and the
 * same schema and event set (order and repeats aside). Then nothing is added and the existing endpoint comes back with
 * `created: false` (the route answers 200, not 201), so a client whose first 201 was lost does not end up with two
 * endpoints and every event twice. The stored secret is never rotated and never disclosed to a caller that does not
 * already know it:
 * - a request that sends a `secret` must send the stored one (`409 webhook_exists` otherwise), and gets it back;
 * - one that sends none gets the endpoint without `secret`. A client that lost the first answer and needs the
 *   generated secret deletes the endpoint and adds it again.
 * A deleted endpoint is gone and a paused one (`enabled: false`) delivers nothing, so neither blocks a new create.
 *
 * A new endpoint is refused with `409 webhook_limit_reached` once the tenant has `MAX_WEBHOOKS_PER_TENANT`, enabled or
 * paused; a tenant already above it keeps its endpoints. The match, the count and the insert run in one synchronous
 * block (no await between them), so concurrent creates in this Durable Object cannot both insert.
 */
export async function createWebhook(t: Tenant, input: {
    schemaVersion?: unknown;
    url: string;
    events?: unknown;
    secret?: unknown;
  }): Promise<WebhookCreateResult> {
  requireProfile(t);
  const events = parseWebhookEvents(input.events);
  const schemaVersion = eventSchema(input.schemaVersion);
  requireWebhookSenders(t, schemaVersion);
  // Omission means v2, including on responses to old clients.
  const schema = schemaVersion === "v3" ? { schemaVersion } as const : {};
  if (input.secret != null && typeof input.secret !== "string") {
    throw new ApiError(400, "invalid_request", "secret must be a string. Leave it out to have one generated.");
  }
  // A blank secret is no secret, as before: one is generated.
  const suppliedSecret = typeof input.secret === "string" ? input.secret.trim() || undefined : undefined;
  const secret = suppliedSecret ?? randomId("whsec", 16);
  // Sealed before the critical section: an await inside it would let another create interleave.
  const sealedSecret = await sealSecret(secret, vaultKeys(t.env));
  const urlKey = webhookUrlKey(input.url);
  const eventsKey = webhookEventsKey(events);
  const sql = t.ctx.storage.sql;

  const outcome = t.ctx.storage.transactionSync((): { existing: WebhookExistingRow } | { created: WebhookCreateResult } => {
    const rows = sql.exec<WebhookExistingRow>(
      "SELECT id, url, schema_version, events_json, sealed_secret, enabled, created_at FROM webhooks ORDER BY created_at DESC, id DESC",
    ).toArray();
    const existing = rows.find((row) => {
      if (!row.enabled || row.schema_version !== schemaVersion || webhookUrlKey(row.url) !== urlKey) return false;
      const stored = readWebhookEvents(row.events_json);
      return stored !== null && webhookEventsKey(stored) === eventsKey;
    });
    if (existing) return { existing };
    if (rows.length >= MAX_WEBHOOKS_PER_TENANT) {
      throw new ApiError(
        409,
        "webhook_limit_reached",
        `An account can have at most ${MAX_WEBHOOKS_PER_TENANT} webhooks, enabled or paused. Delete one first (DELETE /v2/webhooks/:id), or let one endpoint take several event types.`,
      );
    }
    const id = randomId("wh", 8);
    const createdAt = Date.now();
    sql.exec(
      `INSERT INTO webhooks (id, url, schema_version, events_json, sealed_secret, enabled, created_at)
         VALUES (?1, ?2, ?6, ?3, ?4, 1, ?5)`,
      id,
      input.url,
      JSON.stringify(events),
      sealedSecret,
      createdAt,
      schemaVersion,
    );
    return { created: { ...schema, id, url: input.url, events, enabled: true, createdAt, secret, created: true } };
  });
  if ("created" in outcome) return outcome.created;

  const row = outcome.existing;
  const base: WebhookCreateResult = {
    ...schema,
    id: row.id,
    url: row.url,
    events: readWebhookEvents(row.events_json),
    enabled: true,
    createdAt: row.created_at,
    created: false,
  };
  // Without a secret in the request the answer has none: the stored one goes only to a caller that proves it knows it.
  if (suppliedSecret === undefined) return base;
  const stored = await openSecret(row.sealed_secret, vaultKeys(t.env));
  if (!constantTimeEqual(suppliedSecret, stored)) {
    throw new ApiError(
      409,
      "webhook_exists",
      `Webhook ${row.id} already sends these events to this URL with another secret. Delete it first to use a new secret.`,
    );
  }
  return { ...base, secret: stored };
}

type WebhookExistingRow = {
  schema_version: string;
  id: string;
  url: string;
  events_json: string;
  sealed_secret: string;
  enabled: number;
  created_at: number;
};

/**
 * A webhook URL as create compares it: `new URL().href` (host case, default port, empty path, dot segments), without a
 * fragment (never sent) and without a trailing dot on the host (as `assertSafeWebhookUrl` reads it); as sent if it does
 * not parse.
 */
export function webhookUrlKey(url: string): string {
  try {
    const parsed = new URL(url);
    parsed.hash = "";
    const host = parsed.hostname.replace(/\.+$/, "");
    if (host && host !== parsed.hostname) parsed.hostname = host;
    return parsed.href;
  } catch {
    return url;
  }
}

/** An event set as create compares it: order and repeats do not matter. */
export function webhookEventsKey(events: readonly string[]): string {
  return JSON.stringify([...new Set(events.length ? events : ["*"])].sort());
}

function webhookView(r: WebhookViewRow): WebhookView {
  return {
    ...(r.schema_version === "v3" && { schemaVersion: r.schema_version }),
    id: r.id,
    url: r.url,
    events: readWebhookEvents(r.events_json),
    enabled: Boolean(r.enabled),
    createdAt: r.created_at,
    lastDelivery: r.last_delivery_json === null ? null : JSON.parse(r.last_delivery_json) as WebhookDelivery,
    lastSuccessAt: r.last_success_at,
    consecutiveFailures: r.consecutive_failures,
  };
}

export async function listWebhooks(t: Tenant): Promise<WebhookView[]> {
  requireProfile(t);
  return t.ctx.storage.sql.exec<WebhookViewRow>(
    `SELECT ${webhookViewColumns} FROM webhooks ORDER BY created_at DESC`,
  ).toArray().map(webhookView);
}

export async function updateWebhook(t: Tenant, webhookId: string, patch: WebhookPatch): Promise<WebhookView | null> {
  requireProfile(t);
  if (typeof webhookId !== "string") throw new ApiError(400, "invalid_request", "Webhook id must be a string");
  if (!patch || typeof patch !== "object" || Array.isArray(patch)) {
    throw new ApiError(400, "invalid_request", "Send a JSON object with url, events or enabled");
  }
  const updates: string[] = [];
  const bindings: SqlStorageValue[] = [];
  if (patch.url !== undefined) {
    if (typeof patch.url !== "string") throw new ApiError(400, "invalid_request", "url must be a string");
    updates.push("url = ?");
    bindings.push(patch.url);
  }
  if (patch.events !== undefined) {
    const events = parseWebhookEvents(patch.events);
    updates.push("events_json = ?");
    bindings.push(JSON.stringify(events.length ? events : ["*"]));
  }
  if (patch.enabled !== undefined) {
    if (typeof patch.enabled !== "boolean") throw new ApiError(400, "invalid_request", "enabled must be true or false");
    updates.push("enabled = ?");
    bindings.push(Number(patch.enabled));
  }
  if (!updates.length) throw new ApiError(400, "invalid_request", "Send at least one of url, events or enabled");

  const sql = t.ctx.storage.sql;
  const existing = sql.exec<{ url: string; schema_version: string }>(
    "SELECT url, schema_version FROM webhooks WHERE id = ?", webhookId,
  ).toArray()[0];
  if (!existing) return null;
  if (patch.enabled === true) requireWebhookSenders(t, existing.schema_version);
  if (patch.url !== undefined && patch.url !== existing.url) {
    updates.push("last_delivery_json = NULL", "last_delivery_at = NULL", "last_success_at = NULL", "consecutive_failures = 0");
  }
  const row = sql.exec<WebhookViewRow>(
    `UPDATE webhooks SET ${updates.join(", ")} WHERE id = ? RETURNING ${webhookViewColumns}`, ...bindings, webhookId,
  ).one();
  return webhookView(row);
}

export async function recordWebhookDeliveries(t: Tenant, results: WebhookDeliveryResult[]): Promise<void> {
  if (!Array.isArray(results) || !results.length || neverInitialized(t) || !readProfileOrNull(t)) return;
  t.ctx.storage.transactionSync(() => {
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
      t.ctx.storage.sql.exec(
        `UPDATE webhooks SET last_delivery_json = ?1, last_delivery_at = ?2,
             last_success_at = CASE WHEN ?3 THEN ?2 ELSE last_success_at END,
             consecutive_failures = CASE WHEN ?3 THEN 0 ELSE consecutive_failures + 1 END
           WHERE id = ?4 AND (?5 IS NULL OR url = ?5) AND (last_delivery_at IS NULL OR last_delivery_at <= ?2)`,
        JSON.stringify({ at, eventId, eventType, ok, status, error, attempt, durationMs }), at, Number(ok), webhookId, url ?? null,
      );
    }
  });
}

function webhookTarget(r: WebhookTargetRow, events: string[]): WebhookTargetRecord {
  return {
    ...(r.schema_version === "v3" && { schemaVersion: r.schema_version }),
    id: r.id,
    url: r.url,
    events,
    sealedSecret: r.sealed_secret,
    lastDeliveryAt: r.last_delivery_at,
    lastSuccessAt: r.last_success_at,
  };
}

export async function listEnabledWebhookTargets(t: Tenant): Promise<WebhookTargetRecord[]> {
  const profile = readProfileOrNull(t);
  if (!profile) return [];
  const rows = t.ctx.storage.sql.exec<WebhookTargetRow>(
    `SELECT ${webhookTargetColumns} FROM webhooks WHERE enabled = 1`,
  ).toArray();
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
export async function getWebhookTarget(t: Tenant, webhookId: string): Promise<(WebhookTargetRecord & { enabled: boolean }) | null> {
  requireProfile(t);
  const row = t.ctx.storage.sql.exec<WebhookTargetRow & { enabled: number }>(
    `SELECT ${webhookTargetColumns}, enabled FROM webhooks WHERE id = ?`, webhookId,
  ).toArray()[0];
  return row ? { ...webhookTarget(row, readWebhookEvents(row.events_json) ?? []), enabled: Boolean(row.enabled) } : null;
}

export async function deleteWebhook(t: Tenant, webhookId: string): Promise<boolean> {
  requireProfile(t);
  return t.ctx.storage.sql
    .exec<{ id: string }>(`DELETE FROM webhooks WHERE id = ?1 RETURNING id`, webhookId)
    .toArray().length > 0;
}

export function serializeChannelMutation<T>(t: Tenant, operation: () => Promise<T>): Promise<T> {
  const result = t.channelMutation.then(operation);
  // A failed import must not prevent subsequent channel operations.
  t.channelMutation = result.catch(() => undefined);
  return result;
}

function validateChannelAgentConfig(config?: AgentUpsertInput): void {
  refuseGitHubRepos(config, "a channel's agentConfig");
  assertModelNotRetired(config?.model);
}

export async function createRoutedChannel(t: Tenant, input: ChannelCreateInput): Promise<ChannelView> {
  validateChannelAgentConfig(input.agentConfig);
  return serializeChannelMutation(t, async () => {
    const profile = requireProfile(t);
    if (input.id !== undefined) {
      if (typeof input.id !== "string" || !/^ch_[a-f0-9]{20}$/.test(input.id)) {
        throw new ApiError(400, "invalid_request", "Channel id must match ch_ followed by 20 lowercase hex characters");
      }
      if (tenantBindingPending(t.env)) refuseBindingPending(t.ctx, "tenant", t.bindingPending, "createRoutedChannel");
      // Reserve before creating the row. A failed import keeps its reservation
      // for this tenant to retry; another tenant cannot claim its public URL.
      await getTenantStub(t.env, CONSOLE_ACCOUNTS_DO_NAME).registerChannelRoute(input.id, profile.id);
    }
    return t.createChannel(input);
  });
}

export async function deleteRoutedChannel(t: Tenant, channelId: string): Promise<boolean> {
  return serializeChannelMutation(t, async () => {
    const profile = requireProfile(t);
    if (!parseChannelTenantId(channelId) && tenantBindingPending(t.env)) {
      refuseBindingPending(t.ctx, "tenant", t.bindingPending, "deleteRoutedChannel");
    }
    const deleted = await t.deleteChannel(channelId);
    if (!parseChannelTenantId(channelId)) {
      // Retry registry cleanup even if a previous attempt already removed the row.
      await getTenantStub(t.env, CONSOLE_ACCOUNTS_DO_NAME).deleteChannelRoute(channelId, profile.id);
    }
    return deleted;
  });
}

export async function createChannel(t: Tenant, input: ChannelCreateInput): Promise<ChannelView> {
  validateChannelAgentConfig(input.agentConfig);
  const profile = requireProfile(t);
  if (input.id !== undefined && (typeof input.id !== "string" || !/^ch_[a-f0-9]{20}$/.test(input.id))) {
    throw new ApiError(400, "invalid_request", "Channel id must match ch_ followed by 20 lowercase hex characters");
  }
  const settings = input.webhookSettings;
  if (settings !== undefined) {
    if (!settings || typeof settings !== "object" || Array.isArray(settings)) {
      throw new ApiError(400, "invalid_request", "webhookSettings must be an object");
    }
    if (settings.signatureType !== undefined && !["hmac-sha256", "token"].includes(settings.signatureType)) {
      throw new ApiError(400, "invalid_request", "Invalid webhook signatureType");
    }
    if (settings.signatureEncoding !== undefined && !["hex", "base64"].includes(settings.signatureEncoding)) {
      throw new ApiError(400, "invalid_request", "Invalid webhook signatureEncoding");
    }
    for (const field of ["signatureHeader", "signaturePrefix", "promptPrefix", "sender", "idHeader", "conversationKey"] as const) {
      if (settings[field] !== undefined && typeof settings[field] !== "string") {
        throw new ApiError(400, "invalid_request", `webhookSettings.${field} must be a string`);
      }
    }
    for (const field of ["signatureHeader", "idHeader"] as const) {
      if (settings[field] !== undefined && !/^[!#$%&'*+.^_`|~0-9A-Za-z-]+$/.test(settings[field])) {
        throw new ApiError(400, "invalid_request", `webhookSettings.${field} must be a valid header name`);
      }
    }
    if ([settings.signatureType, settings.signatureHeader, settings.signaturePrefix, settings.signatureEncoding].some(value => value !== undefined)
      && (typeof input.secret !== "string" || !input.secret.trim())) {
      throw new ApiError(400, "invalid_request", "A webhook signature requires a non-empty secret");
    }
  }
  if (input.preassignedId !== undefined && parseChannelTenantId(input.preassignedId) !== profile.id) {
    throw new ApiError(400, "invalid_request", "A preassigned channel id must belong to this tenant");
  }
  const id = input.id ?? input.preassignedId ?? mintChannelId(profile.id);
  const adapterRecord = input.adapterRecord;
  const kind = adapterRecord
    ? (input.kind ?? adapterRecord.adapter)
    : input.kind === "slack" || input.kind === "email" ? input.kind : "http";
  const name = input.name?.trim() || `${kind}-${id}`;
  const sealedSecret = input.secret
    ? await sealSecret(input.secret, vaultKeys(t.env))
    : null;
  const createdAt = Date.now();
  // MCP and webhook header values sealed at rest (V2-L16). The channel's ChannelDO keeps them sealed, and
  // ensureChannelAgent opens them for the agent it creates.
  const agentConfigJson = await sealConfigJson(t.env, profile.id, JSON.stringify(input.agentConfig ?? {}));

  if (input.agentId !== undefined && (!adapterRecord || typeof input.agentId !== "string" || !input.agentId || input.definition)) {
    throw new ApiError(400, "invalid_request", "An agent is for adapter channels, instead of a definition");
  }
  const row = t.ctx.storage.sql.exec(
    `INSERT INTO channels (id, kind, name, definition_slug, agent_config_json, outbound_url, sealed_secret, webhook_settings_json, created_at,
         adapter, adapter_json, sealed_credentials, sealed_webhook_secret, status, status_reason, headers_sealed_by, agent_id)
       VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12, ?13, ?14, ?15, ?16, ?17)
       RETURNING *`,
    id,
    kind,
    name,
    input.definition ?? null,
    agentConfigJson,
    input.outboundUrl ?? null,
    sealedSecret,
    settings === undefined ? null : JSON.stringify(settings),
    createdAt,
    adapterRecord?.adapter ?? null,
    adapterRecord ? JSON.stringify(adapterJsonOf(adapterRecord)) : null,
    adapterRecord?.sealedCredentials ?? null,
    adapterRecord?.sealedWebhookSecret ?? null,
    adapterRecord?.status ?? null,
    adapterRecord?.statusReason ?? null,
    configJsonSealState(agentConfigJson),
    input.agentId ?? null,
  ).one() as unknown as ChannelRow;
  return channelViewOf(row);
}

function readChannelRow(t: Tenant, channelId: string): ChannelRow | null {
  return (t.ctx.storage.sql.exec(`SELECT * FROM channels WHERE id = ?1 LIMIT 1`, channelId).toArray()[0] as unknown as ChannelRow | undefined) ?? null;
}

/** The row, with a pre-sealing agent config sealed in place first (lazy migration, V2-L16). */
export async function readSealedChannelRow(t: Tenant, channelId: string, tenantId: string): Promise<ChannelRow | null> {
  const row = readChannelRow(t, channelId);
  if (!row || !configJsonNeedsSealing(t.env, row.agent_config_json)) return row;
  const sealed = await sealConfigJson(t.env, tenantId, row.agent_config_json);
  t.ctx.storage.sql.exec(
    `UPDATE channels SET agent_config_json = ?2, headers_sealed_by = ?3 WHERE id = ?1 AND agent_config_json = ?4`,
    channelId,
    sealed,
    configJsonSealState(sealed),
    row.agent_config_json,
  );
  return readChannelRow(t, channelId);
}

export async function listChannels(t: Tenant): Promise<ChannelView[]> {
  requireProfile(t);
  const rows = t.ctx.storage.sql
    .exec(`SELECT * FROM channels ORDER BY created_at DESC`)
    .toArray() as unknown as ChannelRow[];
  return rows.map(channelViewOf);
}

export async function getChannel(t: Tenant, channelId: string): Promise<ChannelView | null> {
  requireProfile(t);
  const row = readChannelRow(t, channelId);
  return row ? channelViewOf(row) : null;
}

export async function getChannelInternal(t: Tenant, channelId: string): Promise<ChannelInternalRecord | null> {
  // Reached before authentication (channel ingress and its Authorization-signature check), with a tenant id taken
  // from the channel id: a made-up tenant must not get a schema.
  if (neverInitialized(t)) return null;
  const profile = readProfileOrNull(t);
  if (!profile) return null;
  const row = await readSealedChannelRow(t, channelId, profile.id);
  if (!row) return null;
  return {
    ...channelViewOf(row),
    tenantId: profile.id,
    agentConfigJson: row.agent_config_json,
    sealedSecret: row.sealed_secret,
  };
}

/** What a ChannelDO runs on: the row with its sealed values, as one snapshot. */
export async function getChannelRuntime(t: Tenant, channelId: string): Promise<ChannelRuntimeConfig | null> {
  if (neverInitialized(t)) return null;
  const profile = readProfileOrNull(t);
  if (!profile) return null;
  const row = await readSealedChannelRow(t, channelId, profile.id);
  return row ? channelRuntimeOf(row, profile.id) : null;
}

/**
 * Update an adapter channel's mutable fields. Returns the new runtime snapshot so the caller can push it to the
 * ChannelDO. `adapterPatch` carries already-sealed credentials when they changed.
 */
export async function updateChannel(t: Tenant, channelId: string, patch: {
    name?: string;
    definition?: string | null;
    agentConfig?: AgentUpsertInput;
    adapterRecord?: ChannelAdapterRecord;
  }): Promise<{ view: ChannelView; runtime: ChannelRuntimeConfig } | null> {
  validateChannelAgentConfig(patch.agentConfig);
  const profile = requireProfile(t);
  const row = await readSealedChannelRow(t, channelId, profile.id);
  if (!row) return null;
  const agentConfigJson = patch.agentConfig !== undefined
    ? await sealConfigJson(t.env, profile.id, JSON.stringify(patch.agentConfig))
    : null;
  const updated = t.ctx.storage.sql.exec(
    `UPDATE channels SET name = ?2, definition_slug = ?3, agent_config_json = coalesce(?4, agent_config_json),
         adapter_json = coalesce(?5, adapter_json), sealed_credentials = coalesce(?6, sealed_credentials),
         status = coalesce(?7, status), status_reason = ?8, headers_sealed_by = coalesce(?9, headers_sealed_by)
       WHERE id = ?1 RETURNING *`,
    channelId,
    patch.name?.trim() || row.name,
    patch.definition !== undefined ? patch.definition : row.definition_slug,
    agentConfigJson,
    patch.adapterRecord ? JSON.stringify(adapterJsonOf(patch.adapterRecord)) : null,
    patch.adapterRecord?.sealedCredentials ?? null,
    patch.adapterRecord?.status ?? null,
    patch.adapterRecord ? patch.adapterRecord.statusReason ?? null : row.status_reason,
    agentConfigJson === null ? null : configJsonSealState(agentConfigJson),
  ).one() as unknown as ChannelRow;
  return { view: channelViewOf(updated), runtime: channelRuntimeOf(updated, profile.id) };
}

/** A new signing secret for an http channel, sealed by the Worker. The old one stops verifying at once. */
export async function replaceChannelSecret(t: Tenant, channelId: string, sealedSecret: string): Promise<{ view: ChannelView; runtime: ChannelRuntimeConfig } | null> {
  const profile = requireProfile(t);
  if (typeof sealedSecret !== "string" || !sealedSecret) throw new ApiError(400, "invalid_request", "sealedSecret must be a non-empty string");
  const row = readChannelRow(t, channelId);
  if (!row) return null;
  if (row.kind !== "http") throw new ApiError(400, "invalid_request", "secret can't be changed; create a new channel");
  const updated = t.ctx.storage.sql.exec("UPDATE channels SET sealed_secret = ?2 WHERE id = ?1 RETURNING *", channelId, sealedSecret).one() as unknown as ChannelRow;
  return { view: channelViewOf(updated), runtime: channelRuntimeOf(updated, profile.id) };
}

/** Pairing in the ChannelDO names the owner; it is kept here so updates and a fresh ChannelDO know it. */
export async function setChannelOwner(t: Tenant, channelId: string, owner: string | null): Promise<void> {
  requireProfile(t);
  const row = readChannelRow(t, channelId);
  if (!row?.adapter_json) return;
  const json = JSON.parse(row.adapter_json) as ReturnType<typeof adapterJsonOf>;
  json.access = { ...json.access, ...(owner ? { owner } : {}) };
  if (!owner) delete json.access.owner;
  t.ctx.storage.sql.exec(`UPDATE channels SET adapter_json = ?2 WHERE id = ?1`, channelId, JSON.stringify(json));
}

export async function setChannelStatus(t: Tenant, channelId: string, status: ChannelRuntimeConfig["status"], reason: string | null): Promise<void> {
  requireProfile(t);
  t.ctx.storage.sql.exec(`UPDATE channels SET status = ?2, status_reason = ?3 WHERE id = ?1 AND adapter IS NOT NULL`, channelId, status, reason);
}

/**
 * Point an adapter channel at an existing agent (its id), or back at its definition (`null`). Choosing an agent
 * clears the definition and the agentConfig overlay, which no longer apply; going back sets the given definition.
 */
export async function setChannelAgent(t: Tenant, channelId: string, agentId: string | null, definition?: string | null): Promise<{ view: ChannelView; runtime: ChannelRuntimeConfig } | null> {
  const profile = requireProfile(t);
  const row = readChannelRow(t, channelId);
  if (!row) return null;
  if (!row.adapter) throw new ApiError(400, "invalid_request", "agent is for adapter channels; this is a legacy channel");
  let updated: ChannelRow;
  if (agentId !== null) {
    if (typeof agentId !== "string" || !agentId) throw new ApiError(400, "invalid_request", "agent must be an agent id");
    updated = t.ctx.storage.sql.exec(
      "UPDATE channels SET agent_id = ?2, definition_slug = NULL, agent_config_json = '{}', headers_sealed_by = ?3 WHERE id = ?1 RETURNING *",
      channelId, agentId, configJsonSealState("{}"),
    ).one() as unknown as ChannelRow;
  } else {
    updated = t.ctx.storage.sql.exec(
      "UPDATE channels SET agent_id = NULL, definition_slug = ?2 WHERE id = ?1 RETURNING *", channelId, definition ?? row.definition_slug,
    ).one() as unknown as ChannelRow;
  }
  return { view: channelViewOf(updated), runtime: channelRuntimeOf(updated, profile.id) };
}

export async function deleteChannel(t: Tenant, channelId: string): Promise<boolean> {
  requireProfile(t);
  return t.ctx.storage.transactionSync(() => {
    const deleted = t.ctx.storage.sql
      .exec<{ id: string }>(`DELETE FROM channels WHERE id = ?1 RETURNING id`, channelId)
      .toArray();
    if (deleted.length === 0) return false;
    t.ctx.storage.sql.exec(`DELETE FROM channel_deliveries WHERE channel_id = ?1`, channelId);
    return true;
  });
}

export async function claimChannelDelivery(t: Tenant, channelId: string, deliveryKey: string): Promise<boolean> {
  requireProfile(t);
  const now = Date.now();
  // JSON tuple encoding keeps arbitrary caller keys isolated by channel.
  const key = JSON.stringify([channelId, deliveryKey]);
  return t.ctx.storage.transactionSync(() => {
    t.ctx.storage.sql.exec(`DELETE FROM channel_deliveries WHERE created_at < ?1`, now - 7 * 86_400_000);
    return t.ctx.storage.sql.exec(
      `INSERT INTO channel_deliveries (delivery_key, channel_id, created_at) VALUES (?1, ?2, ?3)
         ON CONFLICT DO NOTHING RETURNING delivery_key`,
      key, channelId, now,
    ).toArray().length > 0;
  });
}

export async function releaseChannelDelivery(t: Tenant, channelId: string, deliveryKey: string): Promise<void> {
  requireProfile(t);
  t.ctx.storage.sql.exec(`DELETE FROM channel_deliveries WHERE delivery_key = ?1`, JSON.stringify([channelId, deliveryKey]));
}

export async function registerChannelRoute(t: Tenant, channelId: string, tenantId: string): Promise<{ created: boolean }> {
  ensureConsoleAccountTables(t);
  if (!/^ch_[a-f0-9]{20}$/.test(channelId) || !tenantId) {
    throw new ApiError(400, "invalid_request", "A legacy channel id and tenant id are required");
  }
  return t.ctx.storage.transactionSync(() => {
    const existing = t.ctx.storage.sql.exec<{ tenant_id: string }>(
      `SELECT tenant_id FROM channel_routes WHERE channel_id = ?1`, channelId,
    ).toArray()[0];
    if (existing) {
      if (existing.tenant_id !== tenantId) {
        throw new ApiError(409, "channel_id_conflict", "Channel id is already registered to another tenant");
      }
      return { created: false };
    }
    t.ctx.storage.sql.exec(
      `INSERT INTO channel_routes (channel_id, tenant_id, created_at) VALUES (?1, ?2, ?3)`,
      channelId, tenantId, Date.now(),
    );
    return { created: true };
  });
}

export async function resolveChannelRoute(t: Tenant, channelId: string): Promise<string | null> {
  ensureConsoleAccountTables(t);
  const row = t.ctx.storage.sql.exec<{ tenant_id: string }>(
    `SELECT tenant_id FROM channel_routes WHERE channel_id = ?1`, channelId,
  ).toArray()[0];
  return row?.tenant_id ?? null;
}

/** Email channels: an address belongs to one channel, across every tenant (the registry lives here). */
export async function registerChannelEmailRoute(t: Tenant, address: string, channelId: string, tenantId: string): Promise<void> {
  ensureConsoleAccountTables(t);
  const value = address.trim().toLowerCase();
  t.ctx.storage.transactionSync(() => {
    const existing = t.ctx.storage.sql.exec<{ channel_id: string }>(
      `SELECT channel_id FROM channel_email_routes WHERE address = ?1`, value,
    ).toArray()[0];
    if (existing && existing.channel_id !== channelId) {
      throw new ApiError(409, "email_address_taken", `The address ${value} is already used by another channel`);
    }
    if (!existing) {
      t.ctx.storage.sql.exec(
        `INSERT INTO channel_email_routes (address, channel_id, tenant_id, created_at) VALUES (?1, ?2, ?3, ?4)`,
        value, channelId, tenantId, Date.now(),
      );
    }
  });
}

export async function resolveChannelEmailRoute(t: Tenant, address: string): Promise<{ channelId: string; tenantId: string } | null> {
  ensureConsoleAccountTables(t);
  const row = t.ctx.storage.sql.exec<{ channel_id: string; tenant_id: string }>(
    `SELECT channel_id, tenant_id FROM channel_email_routes WHERE address = ?1`, address.trim().toLowerCase(),
  ).toArray()[0];
  return row ? { channelId: row.channel_id, tenantId: row.tenant_id } : null;
}

export async function deleteChannelEmailRoutes(t: Tenant, channelId: string, tenantId: string): Promise<number> {
  ensureConsoleAccountTables(t);
  return t.ctx.storage.sql.exec(
    `DELETE FROM channel_email_routes WHERE channel_id = ?1 AND tenant_id = ?2 RETURNING address`, channelId, tenantId,
  ).toArray().length;
}

export async function deleteChannelRoute(t: Tenant, channelId: string, tenantId?: string): Promise<boolean> {
  ensureConsoleAccountTables(t);
  return t.ctx.storage.sql.exec(
    `DELETE FROM channel_routes WHERE channel_id = ?1 AND (?2 IS NULL OR tenant_id = ?2) RETURNING channel_id`,
    channelId, tenantId ?? null,
  ).toArray().length > 0;
}
