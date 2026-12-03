import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import type { TenantState } from "./runtime.ts";
import { getTenantStub } from "../tenant-rpc.ts";
import { DEFAULT_LIMITS, type ChannelRuntimeConfig } from "../channels/types.ts";
import { mintChannelId, parseChannelTenantId, sealSecret, vaultSecret } from "../crypto.ts";
import { configJsonNeedsSealing, configJsonSealState, sealConfigJson } from "../lib/tool-header-seal.ts";
import { type AgentUpsertInput, type ChannelWebhookSettings } from "../types.ts";
import { requireProfile, readProfileOrNull } from "./profile.ts";
import { CONSOLE_ACCOUNTS_DO_NAME, ensureConsoleAccountTables } from "./console-auth.ts";
import { neverInitialized } from "./schema.ts";
import { BadRequestError, ConflictError } from "../effect/errors.ts";
import { DoSqlite } from "../effect/do-sqlite.ts";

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

function channelViewOf(row: ChannelRow): ChannelView {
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

function channelRuntimeOf(row: ChannelRow, tenantId: string): ChannelRuntimeConfig {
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

function serializeChannelMutation<T>(runtime: TenantState, operation: () => Promise<T>): Promise<T> {
  const result = runtime.channelMutation.then(operation);
  // A failed import must not prevent subsequent channel operations.
  runtime.channelMutation = result.catch(() => undefined);
  return result;
}

export async function createRoutedChannel(runtime: TenantState, input: ChannelCreateInput): Promise<ChannelView> {
  return serializeChannelMutation(runtime, async () => {
    const profile = requireProfile(runtime);
    if (input.id !== undefined) {
      if (typeof input.id !== "string" || !/^ch_[a-f0-9]{20}$/.test(input.id)) {
        throw new BadRequestError({ code: "invalid_request", message: "Channel id must match ch_ followed by 20 lowercase hex characters" });
      }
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
  if (input.id !== undefined && (typeof input.id !== "string" || !/^ch_[a-f0-9]{20}$/.test(input.id))) {
    throw new BadRequestError({ code: "invalid_request", message: "Channel id must match ch_ followed by 20 lowercase hex characters" });
  }
  const settings = input.webhookSettings;
  if (settings !== undefined) {
    if (!settings || typeof settings !== "object" || Array.isArray(settings)) {
      throw new BadRequestError({ code: "invalid_request", message: "webhookSettings must be an object" });
    }
    if (settings.signatureType !== undefined && !["hmac-sha256", "token"].includes(settings.signatureType)) {
      throw new BadRequestError({ code: "invalid_request", message: "Invalid webhook signatureType" });
    }
    if (settings.signatureEncoding !== undefined && !["hex", "base64"].includes(settings.signatureEncoding)) {
      throw new BadRequestError({ code: "invalid_request", message: "Invalid webhook signatureEncoding" });
    }
    for (const field of ["signatureHeader", "signaturePrefix", "promptPrefix", "sender", "idHeader", "conversationKey"] as const) {
      if (settings[field] !== undefined && typeof settings[field] !== "string") {
        throw new BadRequestError({ code: "invalid_request", message: `webhookSettings.${field} must be a string` });
      }
    }
    for (const field of ["signatureHeader", "idHeader"] as const) {
      if (settings[field] !== undefined && !/^[!#$%&'*+.^_`|~0-9A-Za-z-]+$/.test(settings[field])) {
        throw new BadRequestError({ code: "invalid_request", message: `webhookSettings.${field} must be a valid header name` });
      }
    }
    if ([settings.signatureType, settings.signatureHeader, settings.signaturePrefix, settings.signatureEncoding].some(value => value !== undefined)
      && (typeof input.secret !== "string" || !input.secret.trim())) {
      throw new BadRequestError({ code: "invalid_request", message: "A webhook signature requires a non-empty secret" });
    }
  }
  if (input.preassignedId !== undefined && parseChannelTenantId(input.preassignedId) !== profile.id) {
    throw new BadRequestError({ code: "invalid_request", message: "A preassigned channel id must belong to this tenant" });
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

  if (input.agentId !== undefined && (!adapterRecord || typeof input.agentId !== "string" || !input.agentId || input.definition)) {
    throw new BadRequestError({ code: "invalid_request", message: "An agent is for adapter channels, instead of a definition" });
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

const readChannelRows = Effect.fn("TenantChannels.read")(function*(query: string, ...params: SqlStorageValue[]) {
  const db = yield* DoSqlite;
  return yield* db.queryDecoded(ChannelRow, query, ...params);
});

function readChannelRow(runtime: TenantState, channelId: string): ChannelRow | null {
  return runtime.runSync(readChannelRows(`SELECT * FROM channels WHERE id = ?1 LIMIT 1`, channelId))[0] ?? null;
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
  return runtime.runSync(readChannelRows(`SELECT * FROM channels ORDER BY created_at DESC`)).map(channelViewOf);
}

export async function getChannel(runtime: TenantState, channelId: string): Promise<ChannelView | null> {
  requireProfile(runtime);
  const row = readChannelRow(runtime, channelId);
  return row ? channelViewOf(row) : null;
}

export async function getChannelInternal(runtime: TenantState, channelId: string): Promise<ChannelInternalRecord | null> {
  // Reached before authentication (channel ingress and its Authorization-signature check), with a tenant id taken
  // from the channel id: a made-up tenant must not get a schema.
  if (neverInitialized(runtime)) return null;
  const profile = readProfileOrNull(runtime);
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
  if (neverInitialized(runtime)) return null;
  const profile = readProfileOrNull(runtime);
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
  const updated = readChannelRow(runtime, channelId)!;
  return { view: channelViewOf(updated), runtime: channelRuntimeOf(updated, profile.id) };
}

/** A new signing secret for an http channel, sealed by the Worker. The old one stops verifying at once. */
export async function replaceChannelSecret(runtime: TenantState, channelId: string, sealedSecret: string): Promise<{ view: ChannelView; runtime: ChannelRuntimeConfig } | null> {
  const profile = requireProfile(runtime);
  if (typeof sealedSecret !== "string" || !sealedSecret) {
    throw new BadRequestError({ code: "invalid_request", message: "sealedSecret must be a non-empty string" });
  }
  const row = readChannelRow(runtime, channelId);
  if (!row) return null;
  if (row.kind !== "http") throw new BadRequestError({ code: "invalid_request", message: "secret can't be changed; create a new channel" });
  runtime.exec("UPDATE channels SET sealed_secret = ?2 WHERE id = ?1", channelId, sealedSecret);
  const updated = readChannelRow(runtime, channelId)!;
  return { view: channelViewOf(updated), runtime: channelRuntimeOf(updated, profile.id) };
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
  if (!row.adapter) throw new BadRequestError({ code: "invalid_request", message: "agent is for adapter channels; this is a legacy channel" });
  if (agentId !== null) {
    if (typeof agentId !== "string" || !agentId) throw new BadRequestError({ code: "invalid_request", message: "agent must be an agent id" });
    runtime.sql.exec(
      "UPDATE channels SET agent_id = ?2, definition_slug = NULL, agent_config_json = '{}', headers_sealed_by = ?3 WHERE id = ?1",
      channelId, agentId, configJsonSealState("{}"),
    );
  } else {
    runtime.sql.exec(
      "UPDATE channels SET agent_id = NULL, definition_slug = ?2 WHERE id = ?1", channelId, definition ?? row.definition_slug,
    );
  }
  const updated = readChannelRow(runtime, channelId)!;
  return { view: channelViewOf(updated), runtime: channelRuntimeOf(updated, profile.id) };
}

export async function deleteChannel(runtime: TenantState, channelId: string): Promise<boolean> {
  requireProfile(runtime);
  const existing = runtime.sql
    .exec<{ id: string }>(`SELECT id FROM channels WHERE id = ?1 LIMIT 1`, channelId)
    .toArray();
  if (existing.length === 0) return false;
  runtime.sql.exec(`DELETE FROM channels WHERE id = ?1`, channelId);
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

export async function registerChannelRoute(runtime: TenantState, channelId: string, tenantId: string): Promise<{ created: boolean }> {
  ensureConsoleAccountTables(runtime);
  if (!/^ch_[a-f0-9]{20}$/.test(channelId) || !tenantId) {
    throw new BadRequestError({ code: "invalid_request", message: "A legacy channel id and tenant id are required" });
  }
  return runtime.transactionSync(() => {
    const existing = runtime.sql.exec<{ tenant_id: string }>(
      `SELECT tenant_id FROM channel_routes WHERE channel_id = ?1`, channelId,
    ).toArray()[0];
    if (existing) {
      if (existing.tenant_id !== tenantId) {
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
  const row = runtime.sql.exec<{ tenant_id: string }>(
    `SELECT tenant_id FROM channel_routes WHERE channel_id = ?1`, channelId,
  ).toArray()[0];
  return row?.tenant_id ?? null;
}

/** Email channels: an address belongs to one channel, across every tenant (the registry lives here). */
export async function registerChannelEmailRoute(runtime: TenantState, address: string, channelId: string, tenantId: string): Promise<void> {
  ensureConsoleAccountTables(runtime);
  const value = address.trim().toLowerCase();
  runtime.transactionSync(() => {
    const existing = runtime.sql.exec<{ channel_id: string }>(
      `SELECT channel_id FROM channel_email_routes WHERE address = ?1`, value,
    ).toArray()[0];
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
  const row = runtime.sql.exec<{ channel_id: string; tenant_id: string }>(
    `SELECT channel_id, tenant_id FROM channel_email_routes WHERE address = ?1`, address.trim().toLowerCase(),
  ).toArray()[0];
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
