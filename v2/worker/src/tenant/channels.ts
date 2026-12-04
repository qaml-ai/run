import * as Predicate from "effect/Predicate";
import * as Schema from "effect/Schema";
import { type TenantState, neverInitialized } from "./runtime.ts";
import { getTenantStub } from "../tenant-rpc.ts";
import { DEFAULT_LIMITS, type ChannelRuntimeConfig } from "../channels/types.ts";
import { mintChannelId, parseChannelTenantId, randomId, sealSecret, vaultSecret } from "../crypto.ts";
import { configJsonNeedsSealing, configJsonSealState, sealConfigJson } from "../lib/tool-header-seal.ts";
import { type AgentUpsertInput, type ChannelWebhookSettings } from "../types.ts";
import { requireProfile, readProfileOrNull, CONSOLE_ACCOUNTS_DO_NAME, ensureConsoleAccountTables } from "./accounts.ts";
import { BadRequestError, ConflictError } from "../effect/errors.ts";
import { parseWebhookEvents, storedWebhookEvents } from "../webhooks.ts";

export interface ChannelView {
  id: string;
  kind: string;
  name: string;
  definition: string | null;
  outboundUrl: string | null;
  /** Whether an http or legacy webhook channel has a signing secret. */
  hasSecret?: boolean;
  webhookSettings?: ChannelWebhookSettings;
  createdAt: number;
  /** Adapter channels (telegram, slack, email, and http created with a scope): their adapter. Legacy rows: absent. */
  adapter?: string;
  scope?: ChannelRuntimeConfig["scope"];
  keyTemplate?: string;
  access?: ChannelRuntimeConfig["access"];
  limits?: ChannelRuntimeConfig["limits"];
  settings?: Record<string, unknown>;
  account?: Record<string, string>;
  status?: ChannelRuntimeConfig["status"];
  statusReason?: string;
  /** Masked credentials, e.g. `{ botToken: "1234:…abcd" }`; never the values. */
  credentials?: Record<string, string>;
  /** The existing agent (its id) every conversation goes to, instead of agents made from `definition` (#1388). */
  agent?: string;
}

export interface ChannelInternalRecord extends ChannelView {
  tenantId: string;
  agentConfigJson: string;
  sealedSecret: string | null;
}

export interface ChannelCreateInput {
  id?: string;
  kind?: string;
  name?: string;
  definition?: string;
  agentConfig?: AgentUpsertInput;
  outboundUrl?: string;
  secret?: string;
  webhookSettings?: ChannelWebhookSettings;
  /** Set by worker/src/channels.ts for adapter channels, after it checked the credentials with the platform. */
  adapterRecord?: ChannelAdapterRecord;
  /** The id the adapter's webhook was registered with (minted for this tenant before the row exists). */
  preassignedId?: string;
  /** An existing agent's id: every conversation goes to it (#1388). Adapter channels only; the Worker checks it. */
  agentId?: string;
}

/** The adapter columns of a channel row, sealed values already sealed. */
export interface ChannelAdapterRecord {
  adapter: string;
  scope: ChannelRuntimeConfig["scope"];
  keyTemplate?: string;
  access: ChannelRuntimeConfig["access"];
  limits: ChannelRuntimeConfig["limits"];
  settings: Record<string, unknown>;
  account: Record<string, string>;
  status: ChannelRuntimeConfig["status"];
  statusReason?: string;
  sealedCredentials: string | null;
  sealedWebhookSecret: string | null;
  maskedCredentials: Record<string, string>;
}

function invalidRequest(message: string): BadRequestError {
  return new BadRequestError({ code: "invalid_request", message });
}

const isString = Schema.is(Schema.String);
const isSignatureType = Schema.is(Schema.Literals(["hmac-sha256", "token"]));
const isSignatureEncoding = Schema.is(Schema.Literals(["hex", "base64"]));
const isHeaderName = Schema.is(Schema.String.check(Schema.isPattern(/^[!#$%&'*+.^_`|~0-9A-Za-z-]+$/)));
const nullableText = Schema.NullOr(Schema.String);
const ChannelRow = Schema.Struct({
  id: Schema.String,
  kind: Schema.String,
  name: Schema.String,
  definition_slug: nullableText,
  agent_config_json: Schema.String,
  outbound_url: nullableText,
  sealed_secret: nullableText,
  webhook_settings_json: nullableText,
  created_at: Schema.Number,
  adapter: nullableText,
  adapter_json: nullableText,
  sealed_credentials: nullableText,
  sealed_webhook_secret: nullableText,
  status: nullableText,
  status_reason: nullableText,
  /** Added 2026-12-02 (#1388); absent from rows read before the column exists. */
  agent_id: Schema.optionalKey(nullableText),
});
type ChannelRow = typeof ChannelRow.Type;

function adapterJsonOf(record: ChannelAdapterRecord) {
  return {
    scope: record.scope,
    ...(record.keyTemplate ? { keyTemplate: record.keyTemplate } : {}),
    access: record.access,
    limits: record.limits,
    settings: record.settings,
    account: record.account,
    masked: record.maskedCredentials,
  };
}

function channelBaseOf(row: ChannelRow) {
  return {
    id: row.id,
    kind: row.kind,
    name: row.name,
    definition: row.definition_slug,
    outboundUrl: row.outbound_url,
    ...(row.webhook_settings_json === null ? {} : { webhookSettings: JSON.parse(row.webhook_settings_json) as ChannelWebhookSettings }),
    createdAt: row.created_at,
  };
}

function channelStatusOf(row: ChannelRow) {
  return {
    status: (row.status ?? "active") as ChannelRuntimeConfig["status"],
    ...(row.status_reason ? { statusReason: row.status_reason } : {}),
  };
}

function channelViewOf(row: ChannelRow): ChannelView {
  const base = {
    ...channelBaseOf(row),
    ...(!row.adapter || row.adapter === "http" ? { hasSecret: Boolean(row.sealed_secret) } : {}),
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
    ...channelStatusOf(row),
    credentials: json.masked ?? {},
    ...(row.agent_id ? { agent: row.agent_id } : {}),
  };
}

function channelRuntimeOf(row: ChannelRow, tenantId: string): ChannelRuntimeConfig {
  const json = row.adapter_json ? JSON.parse(row.adapter_json) as ReturnType<typeof adapterJsonOf> : null;
  return {
    ...channelBaseOf(row),
    tenantId,
    adapter: (row.adapter as ChannelRuntimeConfig["adapter"]) ?? null,
    agentConfigJson: row.agent_config_json,
    scope: json?.scope ?? "thread",
    ...(json?.keyTemplate ? { keyTemplate: json.keyTemplate } : {}),
    access: json?.access ?? { mode: "anyone", allow: [], approvers: [] },
    limits: json?.limits ?? DEFAULT_LIMITS,
    settings: json?.settings ?? {},
    account: json?.account ?? {},
    ...channelStatusOf(row),
    sealedCredentials: row.sealed_credentials,
    sealedWebhookSecret: row.sealed_webhook_secret,
    sealedSecret: row.sealed_secret,
    ...(row.adapter && row.agent_id ? { agent: row.agent_id } : {}),
  };
}

function serializeChannelMutation<T>(runtime: TenantState, operation: () => Promise<T>): Promise<T> {
  const result = runtime.channelMutation.then(operation);
  // A failed import must not prevent subsequent channel operations.
  runtime.channelMutation = result.catch(() => undefined);
  return result;
}

const isLegacyChannelId = Schema.is(Schema.String.check(Schema.isPattern(/^ch_[a-f0-9]{20}$/)));

function validateLegacyChannelId(id: string): void {
  if (!isLegacyChannelId(id)) {
    throw invalidRequest("Channel id must match ch_ followed by 20 lowercase hex characters");
  }
}

export async function createRoutedChannel(runtime: TenantState, input: ChannelCreateInput): Promise<ChannelView> {
  return serializeChannelMutation(runtime, async () => {
    const profile = requireProfile(runtime);
    if (input.id !== undefined) {
      validateLegacyChannelId(input.id);
      // Reserve before creating the row. A failed import keeps its reservation
      // for this tenant to retry; another tenant cannot claim its public URL.
      await getTenantStub(runtime.env, CONSOLE_ACCOUNTS_DO_NAME).registerChannelRoute(input.id, profile.id);
    }
    return runtime.rpc.createChannel(input);
  });
}

export async function deleteRoutedChannel(runtime: TenantState, channelId: string): Promise<boolean> {
  return serializeChannelMutation(runtime, async () => {
    const profile = requireProfile(runtime);
    const deleted = await runtime.rpc.deleteChannel(channelId);
    if (!parseChannelTenantId(channelId)) {
      // Retry registry cleanup even if a previous attempt already removed the row.
      await getTenantStub(runtime.env, CONSOLE_ACCOUNTS_DO_NAME).deleteChannelRoute(channelId, profile.id);
    }
    return deleted;
  });
}

export async function createChannel(runtime: TenantState, input: ChannelCreateInput): Promise<ChannelView> {
  const profile = requireProfile(runtime);
  if (input.id !== undefined) validateLegacyChannelId(input.id);
  const settings = input.webhookSettings;
  if (settings !== undefined) {
    if (!Predicate.isObject(settings)) {
      throw invalidRequest("webhookSettings must be an object");
    }
    if (settings.signatureType !== undefined && !isSignatureType(settings.signatureType)) {
      throw invalidRequest("Invalid webhook signatureType");
    }
    if (settings.signatureEncoding !== undefined && !isSignatureEncoding(settings.signatureEncoding)) {
      throw invalidRequest("Invalid webhook signatureEncoding");
    }
    for (const field of ["signatureHeader", "signaturePrefix", "promptPrefix", "sender", "idHeader", "conversationKey"] as const) {
      if (settings[field] !== undefined && !isString(settings[field])) {
        throw invalidRequest(`webhookSettings.${field} must be a string`);
      }
    }
    for (const field of ["signatureHeader", "idHeader"] as const) {
      if (settings[field] !== undefined && !isHeaderName(settings[field])) {
        throw invalidRequest(`webhookSettings.${field} must be a valid header name`);
      }
    }
    if ([settings.signatureType, settings.signatureHeader, settings.signaturePrefix, settings.signatureEncoding].some(value => value !== undefined)
      && (!isString(input.secret) || !input.secret.trim())) {
      throw invalidRequest("A webhook signature requires a non-empty secret");
    }
  }
  if (input.preassignedId !== undefined && parseChannelTenantId(input.preassignedId) !== profile.id) {
    throw invalidRequest("A preassigned channel id must belong to this tenant");
  }
  const id = input.id ?? input.preassignedId ?? mintChannelId(profile.id);
  const adapterRecord = input.adapterRecord;
  const kind = adapterRecord
    ? (input.kind ?? adapterRecord.adapter)
    : input.kind === "slack" || input.kind === "email" ? input.kind : "http";
  const name = input.name?.trim() || `${kind}-${id}`;
  const sealedSecret = input.secret
    ? await sealSecret(input.secret, vaultSecret(runtime.env))
    : null;
  const createdAt = runtime.now();
  // MCP and webhook header values sealed at rest (V2-L16). The channel's ChannelDO keeps them sealed, and
  // ensureChannelAgent opens them for the agent it creates.
  const agentConfigJson = await sealConfigJson(runtime.env, profile.id, JSON.stringify(input.agentConfig ?? {}));

  if (input.agentId !== undefined && (!adapterRecord || !isString(input.agentId) || !input.agentId || input.definition)) {
    throw invalidRequest("An agent is for adapter channels, instead of a definition");
  }
  runtime.sql.exec(
    `INSERT INTO channels (id, kind, name, definition_slug, agent_config_json, outbound_url, sealed_secret, webhook_settings_json, created_at,
       adapter, adapter_json, sealed_credentials, sealed_webhook_secret, status, status_reason, headers_sealed_by, agent_id)
     VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12, ?13, ?14, ?15, ?16, ?17)`,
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
  );
  const row = readChannelRow(runtime, id);
  return channelViewOf(row!);
}

function readChannelRow(runtime: TenantState, channelId: string): ChannelRow | null {
  return runtime.queryOne(ChannelRow, "SELECT * FROM channels WHERE id = ?1 LIMIT 1", channelId) ?? null;
}

function channelUpdateResult(runtime: TenantState, channelId: string, tenantId: string) {
  const row = readChannelRow(runtime, channelId)!;
  return { view: channelViewOf(row), runtime: channelRuntimeOf(row, tenantId) };
}

/** The row, with a pre-sealing agent config sealed in place first (lazy migration, V2-L16). */
async function readSealedChannelRow(runtime: TenantState, channelId: string, tenantId: string): Promise<ChannelRow | null> {
  const row = readChannelRow(runtime, channelId);
  if (!row || !configJsonNeedsSealing(runtime.env, row.agent_config_json)) return row;
  const sealed = await sealConfigJson(runtime.env, tenantId, row.agent_config_json);
  runtime.sql.exec(
    `UPDATE channels SET agent_config_json = ?2, headers_sealed_by = ?3 WHERE id = ?1 AND agent_config_json = ?4`,
    channelId,
    sealed,
    configJsonSealState(sealed),
    row.agent_config_json,
  );
  return readChannelRow(runtime, channelId);
}

export async function listChannels(runtime: TenantState): Promise<ChannelView[]> {
  requireProfile(runtime);
  return runtime.queryDecoded(ChannelRow, "SELECT * FROM channels ORDER BY created_at DESC").map(channelViewOf);
}

export async function getChannel(runtime: TenantState, channelId: string): Promise<ChannelView | null> {
  requireProfile(runtime);
  const row = readChannelRow(runtime, channelId);
  return row ? channelViewOf(row) : null;
}

function readChannelIngressProfile(runtime: TenantState) {
  // Before channel authentication, a made-up tenant id must not get a schema.
  return neverInitialized(runtime) ? null : readProfileOrNull(runtime);
}

export async function getChannelInternal(runtime: TenantState, channelId: string): Promise<ChannelInternalRecord | null> {
  const profile = readChannelIngressProfile(runtime);
  if (!profile) return null;
  const row = await readSealedChannelRow(runtime, channelId, profile.id);
  if (!row) return null;
  return {
    ...channelViewOf(row),
    tenantId: profile.id,
    agentConfigJson: row.agent_config_json,
    sealedSecret: row.sealed_secret,
  };
}

/** What a ChannelDO runs on: the row with its sealed values, as one snapshot. */
export async function getChannelRuntime(runtime: TenantState, channelId: string): Promise<ChannelRuntimeConfig | null> {
  const profile = readChannelIngressProfile(runtime);
  if (!profile) return null;
  const row = await readSealedChannelRow(runtime, channelId, profile.id);
  return row ? channelRuntimeOf(row, profile.id) : null;
}

/**
 * Update an adapter channel's mutable fields. Returns the new runtime snapshot so the caller can push it to the
 * ChannelDO. `adapterPatch` carries already-sealed credentials when they changed.
 */
export async function updateChannel(runtime: TenantState, channelId: string, patch: {
  name?: string;
  definition?: string | null;
  agentConfig?: AgentUpsertInput;
  adapterRecord?: ChannelAdapterRecord;
}): Promise<{ view: ChannelView; runtime: ChannelRuntimeConfig } | null> {
  const profile = requireProfile(runtime);
  const row = await readSealedChannelRow(runtime, channelId, profile.id);
  if (!row) return null;
  const agentConfigJson = patch.agentConfig !== undefined
    ? await sealConfigJson(runtime.env, profile.id, JSON.stringify(patch.agentConfig))
    : row.agent_config_json;
  runtime.sql.exec(
    `UPDATE channels SET name = ?2, definition_slug = ?3, agent_config_json = ?4,
       adapter_json = coalesce(?5, adapter_json), sealed_credentials = coalesce(?6, sealed_credentials),
       status = coalesce(?7, status), status_reason = ?8, headers_sealed_by = ?9
     WHERE id = ?1`,
    channelId,
    patch.name?.trim() || row.name,
    patch.definition !== undefined ? patch.definition : row.definition_slug,
    agentConfigJson,
    patch.adapterRecord ? JSON.stringify(adapterJsonOf(patch.adapterRecord)) : null,
    patch.adapterRecord?.sealedCredentials ?? null,
    patch.adapterRecord?.status ?? null,
    patch.adapterRecord ? patch.adapterRecord.statusReason ?? null : row.status_reason,
    configJsonSealState(agentConfigJson),
  );
  return channelUpdateResult(runtime, channelId, profile.id);
}

/** A new signing secret for an http channel, sealed by the Worker. The old one stops verifying at once. */
export async function replaceChannelSecret(runtime: TenantState, channelId: string, sealedSecret: string): Promise<{ view: ChannelView; runtime: ChannelRuntimeConfig } | null> {
  const profile = requireProfile(runtime);
  if (!isString(sealedSecret) || !sealedSecret) {
    throw invalidRequest("sealedSecret must be a non-empty string");
  }
  const row = readChannelRow(runtime, channelId);
  if (!row) return null;
  if (row.kind !== "http") throw invalidRequest("secret can't be changed; create a new channel");
  runtime.exec("UPDATE channels SET sealed_secret = ?2 WHERE id = ?1", channelId, sealedSecret);
  return channelUpdateResult(runtime, channelId, profile.id);
}

/** Pairing in the ChannelDO names the owner; it is kept here so updates and a fresh ChannelDO know it. */
export async function setChannelOwner(runtime: TenantState, channelId: string, owner: string | null): Promise<void> {
  requireProfile(runtime);
  const row = readChannelRow(runtime, channelId);
  if (!row?.adapter_json) return;
  const json = JSON.parse(row.adapter_json) as ReturnType<typeof adapterJsonOf>;
  json.access = { ...json.access, ...(owner ? { owner } : {}) };
  if (!owner) delete json.access.owner;
  runtime.sql.exec(`UPDATE channels SET adapter_json = ?2 WHERE id = ?1`, channelId, JSON.stringify(json));
}

export async function setChannelStatus(runtime: TenantState, channelId: string, status: ChannelRuntimeConfig["status"], reason: string | null): Promise<void> {
  requireProfile(runtime);
  runtime.sql.exec(`UPDATE channels SET status = ?2, status_reason = ?3 WHERE id = ?1 AND adapter IS NOT NULL`, channelId, status, reason);
}

/**
 * #1388: whether this TenantDO stores a channel's agent. The Worker asks before it creates or changes a channel with
 * `agent`, so a TenantDO still on older code (up to a day after a deploy) refuses instead of dropping the field and
 * leaving a channel that makes its own agents from no definition. A missing method is the refusal.
 */
export async function channelAgentsSupported(runtime: TenantState): Promise<true> {
  return true;
}

/**
 * Point an adapter channel at an existing agent (its id), or back at its definition (`null`). Choosing an agent
 * clears the definition and the agentConfig overlay, which no longer apply; going back sets the given definition.
 */
export async function setChannelAgent(runtime: TenantState, channelId: string, agentId: string | null, definition?: string | null): Promise<{ view: ChannelView; runtime: ChannelRuntimeConfig } | null> {
  const profile = requireProfile(runtime);
  const row = readChannelRow(runtime, channelId);
  if (!row) return null;
  if (!row.adapter) throw invalidRequest("agent is for adapter channels; this is a legacy channel");
  if (agentId !== null) {
    if (typeof agentId !== "string" || !agentId) throw invalidRequest("agent must be an agent id");
    runtime.sql.exec(
      "UPDATE channels SET agent_id = ?2, definition_slug = NULL, agent_config_json = '{}', headers_sealed_by = ?3 WHERE id = ?1",
      channelId, agentId, configJsonSealState("{}"),
    );
  } else {
    runtime.sql.exec(
      "UPDATE channels SET agent_id = NULL, definition_slug = ?2 WHERE id = ?1", channelId, definition ?? row.definition_slug,
    );
  }
  return channelUpdateResult(runtime, channelId, profile.id);
}

export async function deleteChannel(runtime: TenantState, channelId: string): Promise<boolean> {
  requireProfile(runtime);
  const deleted = runtime.sql.exec("DELETE FROM channels WHERE id = ?1", channelId).rowsWritten > 0;
  if (!deleted) return false;
  runtime.sql.exec(`DELETE FROM channel_deliveries WHERE channel_id = ?1`, channelId);
  return true;
}

export async function claimChannelDelivery(runtime: TenantState, channelId: string, deliveryKey: string): Promise<boolean> {
  requireProfile(runtime);
  const now = runtime.now();
  // JSON tuple encoding keeps arbitrary caller keys isolated by channel.
  const key = JSON.stringify([channelId, deliveryKey]);
  return runtime.transactionSync(() => {
    runtime.sql.exec(`DELETE FROM channel_deliveries WHERE created_at < ?1`, now - 7 * 86_400_000);
    return runtime.sql.exec(
      `INSERT INTO channel_deliveries (delivery_key, channel_id, created_at) VALUES (?1, ?2, ?3)
       ON CONFLICT DO NOTHING RETURNING delivery_key`,
      key, channelId, now,
    ).toArray().length > 0;
  });
}

export async function releaseChannelDelivery(runtime: TenantState, channelId: string, deliveryKey: string): Promise<void> {
  requireProfile(runtime);
  runtime.sql.exec(`DELETE FROM channel_deliveries WHERE delivery_key = ?1`, JSON.stringify([channelId, deliveryKey]));
}

function channelRouteTenant(runtime: TenantState, channelId: string): string | null {
  const row = runtime.sql.exec<{ tenant_id: string }>(
    "SELECT tenant_id FROM channel_routes WHERE channel_id = ?1", channelId,
  ).toArray()[0];
  return row?.tenant_id ?? null;
}

export async function registerChannelRoute(runtime: TenantState, channelId: string, tenantId: string): Promise<{ created: boolean }> {
  ensureConsoleAccountTables(runtime);
  if (!/^ch_[a-f0-9]{20}$/.test(channelId) || !tenantId) {
    throw invalidRequest("A legacy channel id and tenant id are required");
  }
  return runtime.transactionSync(() => {
    const existing = channelRouteTenant(runtime, channelId);
    if (existing !== null) {
      if (existing !== tenantId) {
        throw new ConflictError({ code: "channel_id_conflict", message: "Channel id is already registered to another tenant" });
      }
      return { created: false };
    }
    runtime.sql.exec(
      `INSERT INTO channel_routes (channel_id, tenant_id, created_at) VALUES (?1, ?2, ?3)`,
      channelId, tenantId, runtime.now(),
    );
    return { created: true };
  });
}

export async function resolveChannelRoute(runtime: TenantState, channelId: string): Promise<string | null> {
  ensureConsoleAccountTables(runtime);
  return channelRouteTenant(runtime, channelId);
}

function readChannelEmailRoute(runtime: TenantState, address: string) {
  return runtime.sql.exec<{ channel_id: string; tenant_id: string }>(
    "SELECT channel_id, tenant_id FROM channel_email_routes WHERE address = ?1", address,
  ).toArray()[0];
}

/** Email channels: an address belongs to one channel, across every tenant (the registry lives here). */
export async function registerChannelEmailRoute(runtime: TenantState, address: string, channelId: string, tenantId: string): Promise<void> {
  ensureConsoleAccountTables(runtime);
  const value = address.trim().toLowerCase();
  runtime.transactionSync(() => {
    const existing = readChannelEmailRoute(runtime, value);
    if (existing && existing.channel_id !== channelId) {
      throw new ConflictError({ code: "email_address_taken", message: `The address ${value} is already used by another channel` });
    }
    if (!existing) {
      runtime.sql.exec(
        `INSERT INTO channel_email_routes (address, channel_id, tenant_id, created_at) VALUES (?1, ?2, ?3, ?4)`,
        value, channelId, tenantId, runtime.now(),
      );
    }
  });
}

export async function resolveChannelEmailRoute(runtime: TenantState, address: string): Promise<{ channelId: string; tenantId: string } | null> {
  ensureConsoleAccountTables(runtime);
  const row = readChannelEmailRoute(runtime, address.trim().toLowerCase());
  return row ? { channelId: row.channel_id, tenantId: row.tenant_id } : null;
}

export async function deleteChannelEmailRoutes(runtime: TenantState, channelId: string, tenantId: string): Promise<number> {
  ensureConsoleAccountTables(runtime);
  return runtime.sql.exec(
    `DELETE FROM channel_email_routes WHERE channel_id = ?1 AND tenant_id = ?2 RETURNING address`, channelId, tenantId,
  ).toArray().length;
}

export async function deleteChannelRoute(runtime: TenantState, channelId: string, tenantId?: string): Promise<boolean> {
  ensureConsoleAccountTables(runtime);
  return runtime.sql.exec(
    `DELETE FROM channel_routes WHERE channel_id = ?1 AND (?2 IS NULL OR tenant_id = ?2) RETURNING channel_id`,
    channelId, tenantId ?? null,
  ).toArray().length > 0;
}

// ---- Outbound event webhooks ----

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
  return runtime.queryDecoded(WebhookMetadataRow,
    `SELECT ${webhookViewColumns} FROM webhooks ORDER BY created_at DESC`,
  ).map(webhookView);
}

export async function updateWebhook(runtime: TenantState, webhookId: string, patch: WebhookPatch): Promise<WebhookView | null> {
  requireProfile(runtime);
  if (!isString(webhookId)) throw invalidRequest("Webhook id must be a string");
  if (!Predicate.isObject(patch)) {
    throw invalidRequest("Send a JSON object with url, events or enabled");
  }
  const updates: string[] = [];
  const bindings: SqlStorageValue[] = [];
  if (patch.url !== undefined) {
    if (!isString(patch.url)) throw invalidRequest("url must be a string");
    updates.push("url = ?");
    bindings.push(patch.url);
  }
  if (patch.events !== undefined) {
    const events = parseWebhookEvents(patch.events);
    updates.push("events_json = ?");
    bindings.push(JSON.stringify(events));
  }
  if (patch.enabled !== undefined) {
    if (typeof patch.enabled !== "boolean") throw invalidRequest("enabled must be true or false");
    updates.push("enabled = ?");
    bindings.push(Number(patch.enabled));
  }
  if (!updates.length) throw invalidRequest("Send at least one of url, events or enabled");

  const existing = runtime.queryOne(WebhookUrlRow, "SELECT url FROM webhooks WHERE id = ?", webhookId);
  if (!existing) return null;
  if (patch.url !== undefined && patch.url !== existing.url) {
    updates.push("last_delivery_json = NULL", "last_delivery_at = NULL", "last_success_at = NULL", "consecutive_failures = 0");
  }
  const row = runtime.queryOne(WebhookMetadataRow,
    `UPDATE webhooks SET ${updates.join(", ")} WHERE id = ? RETURNING ${webhookViewColumns}`, ...bindings, webhookId,
  );
  return webhookView(row!);
}

const isWebhookDeliveryResult = Schema.is(Schema.Struct({
  webhookId: Schema.String,
  url: Schema.optional(Schema.String),
  at: Schema.Int,
  eventId: Schema.String,
  eventType: Schema.String,
  ok: Schema.Boolean,
  status: Schema.NullOr(Schema.Int),
  attempt: Schema.Int.check(Schema.isGreaterThanOrEqualTo(1)),
  durationMs: Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)),
}));

export async function recordWebhookDeliveries(runtime: TenantState, results: WebhookDeliveryResult[]): Promise<void> {
  if (!Array.isArray(results) || !results.length || neverInitialized(runtime) || !readProfileOrNull(runtime)) return;
  runtime.transactionSync(() => {
    for (const result of results.slice(0, 100)) {
      if (!result || typeof result !== "object") continue;
      const { webhookId, url, at, eventId, eventType, ok, status, error, attempt, durationMs } = result;
      const delivery = { at, eventId, eventType, ok, status, error, attempt, durationMs };
      if (!isWebhookDeliveryResult({ webhookId, url, ...delivery })) continue;
      if (
        error !== null && error !== "timeout" && error !== "redirect" && error !== "invalid_webhook_url" &&
        error !== "network" && !(status !== null && error === `http_${status}`)
      ) continue;
      runtime.sql.exec(
        `UPDATE webhooks SET last_delivery_json = ?1, last_delivery_at = ?2,
           last_success_at = CASE WHEN ?3 THEN ?2 ELSE last_success_at END,
           consecutive_failures = CASE WHEN ?3 THEN 0 ELSE consecutive_failures + 1 END
         WHERE id = ?4 AND (?5 IS NULL OR url = ?5) AND (last_delivery_at IS NULL OR last_delivery_at <= ?2)`,
        JSON.stringify(delivery), at, Number(ok), webhookId, url ?? null,
      );
    }
  });
}

export async function listEnabledWebhookTargets(runtime: TenantState): Promise<WebhookTargetRecord[]> {
  const profile = readProfileOrNull(runtime);
  if (!profile) return [];
  const rows = runtime.queryDecoded(WebhookTargetRow,
    `SELECT ${webhookTargetColumns} FROM webhooks WHERE enabled = 1`,
  );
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
  const row = runtime.queryOne(WebhookTargetWithEnabledRow,
    `SELECT ${webhookTargetColumns}, enabled FROM webhooks WHERE id = ?`, webhookId,
  );
  return row ? { ...webhookTarget(row, readWebhookEvents(row.events_json) ?? []), enabled: Boolean(row.enabled) } : null;
}

export async function deleteWebhook(runtime: TenantState, webhookId: string): Promise<boolean> {
  requireProfile(runtime);
  return runtime.sql.exec("DELETE FROM webhooks WHERE id = ?1", webhookId).rowsWritten > 0;
}
