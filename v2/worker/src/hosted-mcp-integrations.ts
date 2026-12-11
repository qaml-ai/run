/**
 * Hosted MCP tools for channels and webhooks (`channels_read`, `channels_write`, `webhooks_read`, `webhooks_write`):
 * thin Zod + auth + confirmation + cursor-bounding adapters over the Response-free cores in channels.ts and webhooks.ts.
 *
 * Security invariants:
 * - Plaintext bot/channel/webhook secrets are NEVER accepted or returned over MCP (credentialRefs / secretCredential
 *   must name a stored native credential from PUT /v2/credentials/:key, checked via assertMayUseStoredCredentials
 *   before any credential lookup).
 * - `GET /v2/webhooks/notify-secret` and `POST /v2/webhooks/notify-secret/rotate` are intentionally omitted (HOLD BACK).
 * - Outbound URLs (webhooks and channel outboundUrl) reuse assertSafeWebhookUrl SSRF protection.
 * - Destructive / open-access / URL-or-event mutations require explicit `confirm: true`.
 */
import { z } from "zod";
import {
  channelEmailDomain,
  channelEvents,
  createChannelRecord,
  deleteChannelRecord,
  getChannelRecord,
  listChannelRecords,
  pairChannel,
  testChannel,
  updateChannelRecord,
  type ChannelCreateBody,
  type ChannelResponse,
} from "./channels.ts";
import { getAdapter } from "./channels/registry.ts";
import { assertMayUseStoredCredentials } from "./credentials/github-use.ts";
import {
  attachesCredential,
  findCredential,
  findCredentials,
  normalizeCredentialAttachments,
} from "./credentials/native.ts";
import { openCredentialValue } from "./credentials/store.ts";
import { CREDENTIAL_KEY_RE } from "./lib/egress-secrets.ts";
import { lazy } from "./lib/lazy.ts";
import { hostMatches } from "./lib/network-policy.ts";
import { assertSafeWebhookUrl, parseIpBytes } from "./lib/webhook-url.ts";
import type { getTenantStub } from "./tenant-rpc.ts";
import { ApiError, type AgentUpsertInput, type AuthContext, type Env } from "./types.ts";
import {
  createWebhookRecord,
  deleteWebhookRecord,
  listWebhookRecords,
  parseWebhookEvents,
  sendWebhookTest,
  updateWebhookRecord,
} from "./webhooks.ts";

type TenantStub = ReturnType<typeof getTenantStub>;

export const MAX_INTEGRATIONS_REPLY_BYTES = 40_000;
const LIST_DEFAULT_LIMIT = 50;
const LIST_MAX_LIMIT = 100;
const EVENTS_MAX_LIMIT = 200;
const MIN_KEPT_CHARS = 400;

const utf8 = new TextEncoder();
const jsonBytes = (value: unknown): number => utf8.encode(JSON.stringify(value)).byteLength;

const HEAD_KEYS = [
  "action",
  "channelId",
  "webhookId",
  "id",
  "kind",
  "adapter",
  "status",
  "agentId",
  "agentKey",
  "runId",
  "ms",
  "costUsd",
  "emailDomain",
  "limit",
  "cursor",
  "nextCursor",
  "before",
  "total",
  "returned",
  "truncated",
  "hint",
  "note",
] as const;

const COMPACT_ITEM_KEYS = ["id", "kind", "adapter", "status", "type", "url", "enabled"] as const;

type ToolAnn = {
  readOnlyHint: boolean;
  destructiveHint: boolean;
  openWorldHint: boolean;
  idempotentHint?: boolean;
};

type RegisterFn = <S extends z.ZodRawShape>(
  name: string,
  title: string,
  description: string,
  inputSchema: z.ZodObject<S>,
  annotations: ToolAnn,
  handler: (args: z.infer<z.ZodObject<S>>) => Promise<unknown>,
  options: { scope: string | readonly string[]; disallowOAuth?: boolean; skipCap?: boolean },
) => void;

export interface IntegrationsToolDeps {
  env: Env;
  auth: AuthContext;
  tenantStub: TenantStub;
  publicOrigin: string;
  register: RegisterFn;
}

function clipUtf16Safe(text: string, maxChars: number): string {
  if (text.length <= maxChars) return text;
  let cut = maxChars;
  if (cut > 0) {
    const code = text.charCodeAt(cut - 1);
    if (code >= 0xd800 && code <= 0xdbff) cut -= 1;
  }
  return `${text.slice(0, cut)}…`;
}

function compactSingleItem(item: unknown): unknown {
  if (!item || typeof item !== "object" || Array.isArray(item)) return undefined;
  const obj = item as Record<string, unknown>;
  const keys = Object.keys(obj);
  const compact: Record<string, unknown> = {};
  for (const k of COMPACT_ITEM_KEYS) {
    if (obj[k] !== undefined) compact[k] = obj[k];
  }
  if (!Object.keys(compact).length || keys.every((k) => k in compact)) return undefined;
  return compact;
}

/**
 * Bounds a JSON response to `maxBytes` (default 40 KB) while keeping valid JSON and placing fixed metadata keys
 * (`action`, `limit`, `cursor`, `nextCursor`, `total`, `returned`, `truncated`, etc.) before data arrays.
 */
export function boundJsonReply(
  reply: Record<string, unknown>,
  opts: { maxBytes?: number; restHint?: string; offset?: number } = {},
): Record<string, unknown> {
  const maxBytes = opts.maxBytes ?? MAX_INTEGRATIONS_REPLY_BYTES;
  const restHint = opts.restHint ?? "use a smaller limit or cursor";
  const head: Record<string, unknown> = {};
  const body: Record<string, unknown> = {};
  for (const key of HEAD_KEYS) {
    if (reply[key] !== undefined) head[key] = reply[key];
  }
  for (const [key, value] of Object.entries(reply)) {
    if (!(key in head) && value !== undefined) body[key] = value;
  }
  const notes: Record<string, string> = { ...(head.truncated as Record<string, string> | undefined) };
  const original: Record<string, number> = {};

  const assemble = (): Record<string, unknown> => {
    const out: Record<string, unknown> = {};
    for (const key of HEAD_KEYS) {
      if (key === "truncated") {
        if (Object.keys(notes).length) out.truncated = notes;
      } else if (head[key] !== undefined) {
        out[key] = head[key];
      }
    }
    return Object.assign(out, body);
  };

  let out = assemble();
  while (jsonBytes(out) > maxBytes) {
    const bodyKeys = Object.keys(body);
    if (bodyKeys.length === 0) break;
    let key = bodyKeys[0]!;
    let maxSize = jsonBytes(body[key]);
    for (let i = 1; i < bodyKeys.length; i++) {
      const candidate = bodyKeys[i]!;
      const sz = jsonBytes(body[candidate]);
      if (sz > maxSize) {
        maxSize = sz;
        key = candidate;
      }
    }
    const value = body[key];

    if (Array.isArray(value) && value.length > 1) {
      original[key] ??= value.length;
      const kept = value.slice(0, Math.max(1, Math.floor(value.length / 2)));
      body[key] = kept;
      if (head.returned !== undefined && (key === "channels" || key === "webhooks" || key === "events")) {
        head.returned = kept.length;
      }
      if ((key === "channels" || key === "webhooks") && opts.offset !== undefined) {
        head.nextCursor = String(opts.offset + kept.length);
      } else if (key === "events") {
        const last = kept[kept.length - 1] as { id?: unknown } | undefined;
        if (last && typeof last.id === "number") head.nextCursor = String(last.id);
      }
      notes[key] = `kept ${kept.length} of ${original[key]} items; ${restHint}`;
      out = assemble();
      continue;
    }

    if (typeof value === "string" && value.length >= MIN_KEPT_CHARS) {
      original[key] ??= value.length;
      const trimmed = clipUtf16Safe(value, Math.floor(value.length / 2));
      body[key] = trimmed;
      notes[key] = `kept ${trimmed.length - 1} of ${original[key]} chars; ${restHint}`;
      out = assemble();
      continue;
    }

    if (Array.isArray(value) && value.length === 1) {
      original[key] ??= 1;
      const compacted = compactSingleItem(value[0]);
      if (compacted !== undefined) {
        body[key] = [compacted];
        notes[key] = `compacted 1 of ${original[key]} items; ${restHint}`;
        out = assemble();
        continue;
      }
    }

    if (value && typeof value === "object" && !Array.isArray(value)) {
      const obj = value as Record<string, unknown>;
      if ("manifestJson" in obj) {
        const { manifestJson: _manifest, ...rest } = obj;
        body[key] = rest;
        notes[key] = `omitted manifestJson; ${restHint}`;
        out = assemble();
        continue;
      }
    }

    delete body[key];
    notes[key] = `omitted (too large); ${restHint}`;
    out = assemble();
  }

  return out;
}

function parseOffsetCursor(cursor?: string): number {
  if (cursor === undefined || cursor === "") return 0;
  const trimmed = cursor.trim();
  if (!/^\d+$/.test(trimmed)) {
    throw new ApiError(400, "invalid_cursor", `Invalid pagination cursor '${cursor}'`);
  }
  const parsed = Number.parseInt(trimmed, 10);
  if (!Number.isSafeInteger(parsed) || parsed < 0) {
    throw new ApiError(400, "invalid_cursor", `Invalid pagination cursor '${cursor}'`);
  }
  return parsed;
}

function compactChannelView(channel: ChannelResponse): ChannelResponse {
  if (!channel.setup || !("manifestJson" in channel.setup)) return channel;
  const { manifestJson: _manifest, ...setupRest } = channel.setup;
  return { ...channel, setup: setupRest };
}

function looksLikeRawSecret(value: string): boolean {
  return (
    value.includes(":") ||
    /\s/.test(value) ||
    /^(?:xox[bpas]-|whsec_|cr_live_|aro_|gh[pousr]_|github_pat_)/.test(value)
  );
}

function parseCredentialKeyArg(raw: unknown, field: string): string {
  if (typeof raw !== "string" || !raw.trim()) {
    throw new ApiError(400, "invalid_request", `${field} must be a stored credential key`);
  }
  const key = raw.trim();
  if (looksLikeRawSecret(key)) {
    throw new ApiError(
      400,
      "invalid_request",
      `${field}: that looks like a raw secret or token, not a stored credential key. Store it via PUT /v2/credentials/<key> and pass the key.`,
    );
  }
  if (!CREDENTIAL_KEY_RE.test(key)) {
    throw new ApiError(400, "invalid_request", `${field} must be 1-128 letters, digits, '_' or '-' starting with a letter or digit`);
  }
  return key;
}

async function resolveChannelCredentialRefs(
  env: Env,
  tenantId: string,
  tenantStub: TenantStub,
  auth: AuthContext,
  publicOrigin: string,
  adapter: string,
  refs: Record<string, string>,
  alreadyAuthorized = false,
): Promise<Record<string, string>> {
  if (adapter !== "telegram" && adapter !== "slack") {
    throw new ApiError(400, "invalid_request", `Channel kind '${adapter}' does not accept credentialRefs`);
  }
  const entries = Object.entries(refs);
  if (entries.length === 0) {
    throw new ApiError(400, "invalid_request", "credentialRefs must map at least one secret name to a stored credential key");
  }
  // Check permission before reading any credential so unauthorized callers cannot probe credential keys.
  if (!alreadyAuthorized) await assertMayUseStoredCredentials(tenantStub, auth);

  const manifest = getAdapter(adapter).manifest;
  const parsed: Record<string, string> = {};
  for (const [secretName, rawKey] of entries) {
    if (!manifest.secrets.some((s) => s.name === secretName)) {
      throw new ApiError(
        400,
        "invalid_request",
        `Unknown credential '${secretName}' for ${manifest.label}; expected ${manifest.secrets.map((s) => s.name).join(", ")}`,
      );
    }
    parsed[secretName] = parseCredentialKeyArg(rawKey, `credentialRefs.${secretName}`);
  }
  for (const spec of manifest.secrets) {
    if (!parsed[spec.name]) {
      throw new ApiError(400, "invalid_request", `credentialRefs.${spec.name} is required: ${spec.label}`);
    }
  }

  const orderedEntries = Object.entries(parsed);
  const records = await findCredentials(
    { env, tenantId, tenant: tenantStub },
    orderedEntries.map(([, credKey]) => credKey),
  );
  const requiredHost = adapter === "telegram" ? "api.telegram.org" : "slack.com";
  const resolved: Record<string, string> = {};

  for (let i = 0; i < orderedEntries.length; i++) {
    const [secretName, credKey] = orderedEntries[i]!;
    const rec = records[i];
    if (!rec) {
      throw new ApiError(
        404,
        "credential_not_found",
        `Stored credential '${credKey}' for ${secretName} not found. Store it outside MCP with: curl -X PUT ${publicOrigin}/v2/credentials/${credKey} -H "Authorization: Bearer $CAMELRUN_API_KEY" -H "Content-Type: application/json" -d '{"value":"<secret>","envName":"CHANNEL_${secretName.toUpperCase()}","allowedHosts":["${requiredHost}"]}'`,
      );
    }
    if (!hostMatches(requiredHost, rec.allowed_hosts)) {
      throw new ApiError(
        400,
        "invalid_request",
        `Credential '${credKey}' allowedHosts (${rec.allowed_hosts.join(", ")}) must include '${requiredHost}'`,
      );
    }
    resolved[secretName] = await openCredentialValue(env, tenantId, "v2", rec.id, rec.sealed);
  }
  return resolved;
}

async function resolveSecretCredential(
  env: Env,
  tenantId: string,
  tenantStub: TenantStub,
  auth: AuthContext,
  publicOrigin: string,
  rawKey: string,
  targetUrl?: string,
  alreadyAuthorized = false,
): Promise<string> {
  // Check permission before reading any credential so unauthorized callers cannot probe credential keys.
  if (!alreadyAuthorized) await assertMayUseStoredCredentials(tenantStub, auth);
  const credKey = parseCredentialKeyArg(rawKey, "secretCredential");
  const rec = await findCredential({ env, tenantId, tenant: tenantStub }, credKey);

  let targetHost: string | null = null;
  if (targetUrl) {
    const rawHost = new URL(targetUrl).hostname.replace(/^\[(.*)\]$/, "$1").replace(/\.+$/, "").toLowerCase();
    if (!parseIpBytes(rawHost)) targetHost = rawHost;
  }

  if (!rec) {
    const hostHint = targetHost ?? "hooks.example.com";
    throw new ApiError(
      404,
      "credential_not_found",
      `Stored credential '${credKey}' not found. Store it outside MCP with: curl -X PUT ${publicOrigin}/v2/credentials/${credKey} -H "Authorization: Bearer $CAMELRUN_API_KEY" -H "Content-Type: application/json" -d '{"value":"<secret>","envName":"WEBHOOK_SECRET","allowedHosts":["${hostHint}"]}'`,
    );
  }
  if (targetHost && !hostMatches(targetHost, rec.allowed_hosts)) {
    throw new ApiError(
      400,
      "invalid_request",
      `Credential '${credKey}' allowedHosts (${rec.allowed_hosts.join(", ")}) must include '${targetHost}'`,
    );
  }
  return openCredentialValue(env, tenantId, "v2", rec.id, rec.sealed);
}

async function assertOAuthChannelConfigAllowed(
  tenantStub: TenantStub,
  auth: AuthContext,
  definition?: string | null,
  agentConfig?: Record<string, unknown>,
): Promise<void> {
  if (auth.kind !== "oauth") return;
  if (typeof definition === "string" && definition.trim()) {
    const slug = definition.trim();
    const def = await tenantStub.getDefinition(slug);
    if (def && attachesCredential(normalizeCredentialAttachments(def.config?.credentials, "definition.credentials"))) {
      throw new ApiError(
        403,
        "forbidden",
        `Definition '${slug}' attaches credentials: OAuth sessions cannot attach it to a channel (use an API key)`,
      );
    }
  }
  if (agentConfig && "credentials" in agentConfig) {
    if (attachesCredential(normalizeCredentialAttachments(agentConfig.credentials, "agentConfig.credentials"))) {
      throw new ApiError(
        403,
        "forbidden",
        "OAuth sessions cannot attach native credentials in channel agentConfig (use an API key)",
      );
    }
  }
}

const READ_ANN: ToolAnn = { readOnlyHint: true, destructiveHint: false, openWorldHint: false };
const WRITE_ANN: ToolAnn = { readOnlyHint: false, destructiveHint: true, openWorldHint: true };
const INTEGRATIONS_SCOPE = ["*", "admin"] as const;

const integrationToolSchemas = lazy(() => {
  const channelAccessSchema = z.strictObject({
    mode: z.enum(["owner", "allowlist", "workspace", "anyone"]).optional(),
    allow: z.array(z.string()).optional(),
    approvers: z.array(z.string()).optional(),
    owner: z.string().nullable().optional(),
    confirm: z.boolean().optional(),
    sharedAgent: z.boolean().optional(),
  });

  const channelLimitsSchema = z.strictObject({
    perSenderPerMinute: z.number().int().min(1).max(1_000_000).optional(),
    perSenderPerDay: z.number().int().min(1).max(1_000_000).optional(),
    perChannelPerDay: z.number().int().min(1).max(1_000_000).optional(),
    proactivePerDay: z.number().int().min(1).max(1_000_000).optional(),
  });

  const channelWebhookSettingsSchema = z.strictObject({
    signatureType: z.enum(["hmac-sha256", "token"]).optional(),
    signatureHeader: z.string().optional(),
    signaturePrefix: z.string().optional(),
    signatureEncoding: z.enum(["hex", "base64"]).optional(),
    promptPrefix: z.string().optional(),
    sender: z.string().optional(),
    idHeader: z.string().optional(),
    conversationKey: z.string().optional(),
  });

  return {
    channelsRead: z.object({
      action: z.enum(["list", "get", "events"]).describe("Read operation: list, get, or events"),
      channelId: z.string().min(1).optional().describe("Channel ID (ch_...); required for get and events"),
      limit: z.number().int().min(1).max(EVENTS_MAX_LIMIT).optional()
        .describe("Page size (default 50; list max 100, events max 200)"),
      cursor: z.string().min(1).optional().describe("Pagination cursor (offset for list; event id for events)"),
      before: z.number().int().min(1).optional().describe("Events only: return events with id < before"),
      detail: z.boolean().optional().describe("List only: include full setup.manifestJson (default false)"),
    }),
    channelsWrite: z.object({
      action: z.enum(["create", "update", "delete", "pair", "test"]).describe("Write operation"),
      channelId: z.string().min(1).optional().describe("Channel ID (required for update, delete, pair, test)"),
      kind: z.enum(["telegram", "slack", "email", "http", "slack-webhook", "email-webhook"]).optional()
        .describe("Channel kind (create; default 'http')"),
      name: z.string().optional().describe("Display name"),
      definition: z.string().nullable().optional().describe("Agent definition slug (null on update clears)"),
      agent: z.string().nullable().optional().describe("Existing agent id or key to answer as (null on update reverts)"),
      agentConfig: z.record(z.string(), z.unknown()).optional().describe("Inline agent config overrides (no githubRepos)"),
      scope: z.enum(["user", "chat", "thread", "shared", "key"]).optional().describe("Conversation isolation scope"),
      keyTemplate: z.string().optional().describe("Agent key template when scope is 'key'"),
      access: channelAccessSchema.optional()
        .describe("Access policy; mode 'anyone' (open) requires confirm: true; sharedAgent: true required when sharing an existing agent"),
      limits: channelLimitsSchema.optional().describe("Rate limits"),
      settings: z.record(z.string(), z.unknown()).optional().describe("Adapter settings (e.g. email address/fromName, slack trigger/conversation)"),
      outboundUrl: z.string().optional().describe("HTTPS reply URL for HTTP/legacy channels (requires confirm: true)"),
      webhookSettings: channelWebhookSettingsSchema.optional().describe("Inbound HTTP verification and mapping settings"),
      credentialRefs: z.record(z.string(), z.string()).optional()
        .describe("Map of adapter secret names (e.g. { botToken: 'tg-bot' } or { botToken, signingSecret }) to stored credential keys"),
      secretCredential: z.string().min(1).max(128).optional()
        .describe("Stored credential key for an HTTP or legacy webhook channel's signing secret"),
      status: z.enum(["active", "disabled"]).optional().describe("Update only: enable or disable adapter channel"),
      check: z.boolean().optional().describe("Update only: re-verify adapter credentials and refresh metadata"),
      text: z.string().optional().describe("Test only: message text (1-8,000 chars)"),
      confirm: z.boolean().optional().describe("Required true for delete, access.mode 'anyone', or outboundUrl"),
      credentials: z.record(z.string(), z.unknown()).optional()
        .describe("Not accepted over MCP (plaintext secret); use credentialRefs instead"),
      secret: z.string().optional()
        .describe("Not accepted over MCP (plaintext secret); use secretCredential instead"),
    }),
    webhooksRead: z.object({
      action: z.enum(["list"]).optional().describe("Read operation (default 'list')"),
      limit: z.number().int().min(1).max(LIST_MAX_LIMIT).optional().describe("Webhooks per page, 1-100 (default 50)"),
      cursor: z.string().min(1).optional().describe("nextCursor from a previous call"),
    }),
    webhooksWrite: z.object({
      action: z.enum(["create", "update", "delete", "test"]).describe("Write operation"),
      webhookId: z.string().min(1).optional().describe("Webhook ID (wh_...); required for update, delete, and test"),
      url: z.string().min(1).optional().describe("HTTPS webhook destination URL (SSRF-checked)"),
      events: z.array(z.string()).nullable().optional()
        .describe("Subscribed event types, e.g. ['run.completed', 'run.failed'] (omit/null/[] for all default events)"),
      enabled: z.boolean().optional().describe("Update only: pause (false) or resume (true) without confirm"),
      secretCredential: z.string().min(1).max(128).optional()
        .describe("Create only: stored credential key (PUT /v2/credentials/<key>) to use as the HMAC signing secret instead of auto-generating"),
      confirm: z.boolean().optional().describe("Required true for create, delete, or updating url/events"),
      secret: z.string().optional()
        .describe("Not accepted over MCP (plaintext secret); omit to auto-generate or pass secretCredential"),
    }),
  };
});

function assertOpenAccessConfirmed(
  access: { mode?: string; confirm?: boolean } | undefined,
  confirm: boolean | undefined,
): void {
  if (access?.mode === "anyone" && confirm !== true && access.confirm !== true) {
    throw new ApiError(
      400,
      "confirmation_required",
      'access.mode "anyone" lets anyone who finds the bot use the agent: pass confirm: true to confirm',
    );
  }
}

function withConfirmedOpenAccess<T extends { mode?: string; confirm?: boolean }>(
  access: T | undefined,
  confirm: boolean | undefined,
): T | undefined {
  return access ? { ...access, ...(confirm === true && access.mode === "anyone" ? { confirm: true } : {}) } : undefined;
}

export function registerIntegrationTools(d: IntegrationsToolDeps): void {
  const tenantId = d.auth.tenantId;
  const schemas = integrationToolSchemas();

  d.register(
    "channels_read",
    "Read channels",
    "List channels, inspect one channel (summary, masked credentials, setup), or page channel activity events.",
    schemas.channelsRead,
    READ_ANN,
    async ({ action, channelId, limit, cursor, before, detail }) => {
      if (action === "list") {
        const pageLimit = Math.min(LIST_MAX_LIMIT, Math.max(1, limit ?? LIST_DEFAULT_LIMIT));
        const offset = parseOffsetCursor(cursor);
        const all = await listChannelRecords(d.env, tenantId, d.publicOrigin);
        const emailDomain = channelEmailDomain(d.env);
        const sliced = all.slice(offset, offset + pageLimit);
        const channels = detail ? sliced : sliced.map(compactChannelView);
        const nextCursor = offset + sliced.length < all.length ? String(offset + sliced.length) : undefined;
        return boundJsonReply(
          {
            action: "list",
            total: all.length,
            returned: channels.length,
            limit: pageLimit,
            ...(offset > 0 ? { cursor: String(offset) } : {}),
            ...(nextCursor ? { nextCursor } : {}),
            emailDomain,
            channels,
          },
          { offset, restHint: "call channels_read with action: 'list' and cursor, or action: 'get'" },
        );
      }

      const id = channelId?.trim();
      if (!id) throw new ApiError(400, "invalid_request", `channelId is required for action '${action}'`);

      if (action === "get") {
        const channel = await getChannelRecord(d.env, tenantId, id, d.publicOrigin);
        return boundJsonReply(
          { action: "get", channelId: channel.id, ...channel },
          { restHint: "call GET /v2/channels/<id> for full setup metadata" },
        );
      }

      let resolvedBefore = before;
      if (cursor !== undefined) {
        const trimmed = cursor.trim();
        if (!/^[1-9]\d*$/.test(trimmed)) {
          throw new ApiError(400, "invalid_cursor", `Invalid events cursor '${cursor}'`);
        }
        const parsedCursor = Number.parseInt(trimmed, 10);
        if (!Number.isSafeInteger(parsedCursor)) {
          throw new ApiError(400, "invalid_cursor", `Invalid events cursor '${cursor}'`);
        }
        if (resolvedBefore !== undefined && resolvedBefore !== parsedCursor) {
          throw new ApiError(400, "invalid_request", "Pass either cursor or before, not conflicting values");
        }
        resolvedBefore = parsedCursor;
      }

      const pageLimit = Math.min(EVENTS_MAX_LIMIT, Math.max(1, limit ?? LIST_DEFAULT_LIMIT));
      const { events: rawEvents, undelivered } = await channelEvents(d.env, tenantId, id, {
        limit: Math.min(500, pageLimit + 1),
        ...(resolvedBefore !== undefined ? { before: resolvedBefore } : {}),
      });
      const hasMore = rawEvents.length > pageLimit;
      const events = hasMore ? rawEvents.slice(0, pageLimit) : rawEvents;
      const nextCursor = hasMore && events.length
        ? String((events[events.length - 1] as { id: number }).id)
        : undefined;
      return boundJsonReply(
        {
          action: "events",
          channelId: id,
          limit: pageLimit,
          ...(resolvedBefore !== undefined ? { before: resolvedBefore } : {}),
          ...(nextCursor ? { nextCursor } : {}),
          returned: events.length,
          events,
          undelivered,
        },
        { restHint: "call channels_read with action: 'events' and cursor: nextCursor" },
      );
    },
    { scope: INTEGRATIONS_SCOPE, skipCap: true },
  );

  d.register(
    "channels_write",
    "Configure or test channels",
    "Create, update, delete, pair, or test Telegram, Slack, Email, or HTTP channels. Plaintext secrets are refused (use credentialRefs or secretCredential referencing PUT /v2/credentials/<key>); delete, access.mode 'anyone', and outboundUrl require confirm: true.",
    schemas.channelsWrite,
    WRITE_ANN,
    async (args) => {
      if (args.credentials !== undefined || args.secret !== undefined) {
        throw new ApiError(
          400,
          "invalid_request",
          "Plaintext secrets are never accepted over MCP. Store bot/channel secrets via PUT /v2/credentials/<key> and pass credentialRefs or secretCredential instead.",
        );
      }

      if (args.action === "create") {
        if (args.definition === null) {
          throw new ApiError(400, "invalid_request", "definition cannot be null when creating a channel");
        }
        const kind = args.kind ?? "http";
        assertOpenAccessConfirmed(args.access, args.confirm);
        if (args.outboundUrl !== undefined && args.outboundUrl !== "") {
          assertSafeWebhookUrl(args.outboundUrl, d.env);
          if (args.confirm !== true) {
            throw new ApiError(
              400,
              "confirmation_required",
              "Configuring outboundUrl sends channel replies to an external URL: pass confirm: true to confirm",
            );
          }
        }
        await assertOAuthChannelConfigAllowed(d.tenantStub, d.auth, args.definition, args.agentConfig);

        let credentials: Record<string, string> | undefined;
        if (args.credentialRefs !== undefined) {
          credentials = await resolveChannelCredentialRefs(
            d.env,
            tenantId,
            d.tenantStub,
            d.auth,
            d.publicOrigin,
            kind,
            args.credentialRefs,
          );
        }

        let secret: string | undefined;
        if (args.secretCredential !== undefined) {
          if (kind !== "http" && kind !== "slack-webhook" && kind !== "email-webhook") {
            throw new ApiError(
              400,
              "invalid_request",
              `secretCredential is only for http, slack-webhook, or email-webhook channels (got '${kind}'); use credentialRefs for adapter secrets`,
            );
          }
          secret = await resolveSecretCredential(
            d.env,
            tenantId,
            d.tenantStub,
            d.auth,
            d.publicOrigin,
            args.secretCredential,
            args.outboundUrl || undefined,
          );
        }

        const access = withConfirmedOpenAccess(args.access, args.confirm);
        const body: ChannelCreateBody = {
          kind,
          ...(args.name !== undefined ? { name: args.name } : {}),
          ...(args.definition !== undefined ? { definition: args.definition } : {}),
          ...(args.agent !== undefined ? { agent: args.agent } : {}),
          ...(args.agentConfig !== undefined ? { agentConfig: args.agentConfig as AgentUpsertInput } : {}),
          ...(args.scope !== undefined ? { scope: args.scope } : {}),
          ...(args.keyTemplate !== undefined ? { keyTemplate: args.keyTemplate } : {}),
          ...(access !== undefined ? { access } : {}),
          ...(args.limits !== undefined ? { limits: args.limits } : {}),
          ...(args.settings !== undefined ? { settings: args.settings } : {}),
          ...(args.outboundUrl !== undefined ? { outboundUrl: args.outboundUrl } : {}),
          ...(args.webhookSettings !== undefined ? { webhookSettings: args.webhookSettings } : {}),
          ...(credentials !== undefined ? { credentials } : {}),
          ...(secret !== undefined ? { secret } : {}),
        };
        const created = await createChannelRecord(d.env, tenantId, body, d.publicOrigin);
        return boundJsonReply(
          { action: "create", channelId: created.id, ...created },
          { restHint: "call channels_read with action: 'get'" },
        );
      }

      const id = args.channelId?.trim();
      if (!id) throw new ApiError(400, "invalid_request", `channelId is required for action '${args.action}'`);

      if (args.action === "delete") {
        if (args.confirm !== true) {
          throw new ApiError(
            400,
            "confirmation_required",
            "Deleting a channel permanently stops inbound/outbound delivery: pass confirm: true to confirm",
          );
        }
        const result = await deleteChannelRecord(d.env, tenantId, id);
        if (!result.deleted) throw new ApiError(404, "not_found", "Channel not found");
        return boundJsonReply({ action: "delete", channelId: id, ...result });
      }

      if (args.action === "pair") {
        const pairing = await pairChannel(d.env, tenantId, id);
        return boundJsonReply({ action: "pair", channelId: id, ...pairing });
      }

      if (args.action === "test") {
        const tested = await testChannel(d.env, tenantId, id, args.text);
        return boundJsonReply(
          { action: "test", channelId: id, ...tested },
          { restHint: "read the full agent run with get_run" },
        );
      }

      // action === "update"
      assertOpenAccessConfirmed(args.access, args.confirm);
      if (args.outboundUrl !== undefined) {
        throw new ApiError(400, "invalid_request", "outboundUrl can't be changed; create a new channel");
      }
      const needsCredAuth = args.credentialRefs !== undefined || args.secretCredential !== undefined;
      if (needsCredAuth) {
        // Authorize credential use before checking whether the target channel exists.
        await assertMayUseStoredCredentials(d.tenantStub, d.auth);
      }
      await assertOAuthChannelConfigAllowed(d.tenantStub, d.auth, args.definition, args.agentConfig);

      const runtime = await d.tenantStub.getChannelRuntime(id);
      if (!runtime) throw new ApiError(404, "not_found", "Channel not found");

      let credentials: Record<string, string> | undefined;
      if (args.credentialRefs !== undefined) {
        if (!runtime.adapter) {
          throw new ApiError(400, "invalid_request", `credentialRefs is for adapter channels; this is a legacy ${runtime.kind} channel`);
        }
        credentials = await resolveChannelCredentialRefs(
          d.env,
          tenantId,
          d.tenantStub,
          d.auth,
          d.publicOrigin,
          runtime.adapter,
          args.credentialRefs,
          needsCredAuth,
        );
      }

      let secret: string | undefined;
      if (args.secretCredential !== undefined) {
        if (runtime.kind !== "http") {
          throw new ApiError(400, "invalid_request", "secretCredential can't be changed on this channel; create a new channel");
        }
        secret = await resolveSecretCredential(
          d.env,
          tenantId,
          d.tenantStub,
          d.auth,
          d.publicOrigin,
          args.secretCredential,
          runtime.outboundUrl ?? undefined,
          needsCredAuth,
        );
      }

      const access = withConfirmedOpenAccess(args.access, args.confirm);
      const body: ChannelCreateBody & { status?: "active" | "disabled" } = {
        ...(args.kind !== undefined ? { kind: args.kind } : {}),
        ...(args.name !== undefined ? { name: args.name } : {}),
        ...(args.definition !== undefined ? { definition: args.definition ?? undefined } : {}),
        ...(args.agent !== undefined ? { agent: args.agent } : {}),
        ...(args.agentConfig !== undefined ? { agentConfig: args.agentConfig as AgentUpsertInput } : {}),
        ...(args.scope !== undefined ? { scope: args.scope } : {}),
        ...(args.keyTemplate !== undefined ? { keyTemplate: args.keyTemplate } : {}),
        ...(access !== undefined ? { access } : {}),
        ...(args.limits !== undefined ? { limits: args.limits } : {}),
        ...(args.settings !== undefined ? { settings: args.settings } : {}),
        ...(args.webhookSettings !== undefined ? { webhookSettings: args.webhookSettings } : {}),
        ...(args.status !== undefined ? { status: args.status } : {}),
        ...(args.check !== undefined ? { check: args.check } : {}),
        ...(credentials !== undefined ? { credentials } : {}),
        ...(secret !== undefined ? { secret } : {}),
      };
      // Preserve explicit definition: null when clearing definition while pointing back from an agent.
      if (args.definition === null) {
        (body as Record<string, unknown>).definition = null;
      }

      const updated = await updateChannelRecord(d.env, tenantId, id, body, d.publicOrigin);
      return boundJsonReply(
        { action: "update", channelId: updated.id, ...updated },
        { restHint: "call channels_read with action: 'get'" },
      );
    },
    { scope: INTEGRATIONS_SCOPE, skipCap: true },
  );

  d.register(
    "webhooks_read",
    "List webhooks",
    "List account webhooks (URL, subscribed events, enabled state, delivery health; never returns signing secrets).",
    schemas.webhooksRead,
    READ_ANN,
    async ({ limit, cursor }) => {
      const pageLimit = Math.min(LIST_MAX_LIMIT, Math.max(1, limit ?? LIST_DEFAULT_LIMIT));
      const offset = parseOffsetCursor(cursor);
      const all = await listWebhookRecords(d.env, tenantId);
      const webhooks = all.slice(offset, offset + pageLimit);
      const nextCursor = offset + webhooks.length < all.length ? String(offset + webhooks.length) : undefined;
      return boundJsonReply(
        {
          action: "list",
          total: all.length,
          returned: webhooks.length,
          limit: pageLimit,
          ...(offset > 0 ? { cursor: String(offset) } : {}),
          ...(nextCursor ? { nextCursor } : {}),
          webhooks,
        },
        { offset, restHint: "call webhooks_read with cursor: nextCursor" },
      );
    },
    { scope: INTEGRATIONS_SCOPE, skipCap: true },
  );

  d.register(
    "webhooks_write",
    "Configure or test webhooks",
    "Create, update, delete, or test account webhooks. Plaintext secrets are never accepted or returned; creating, deleting, or changing URL/events requires confirm: true.",
    schemas.webhooksWrite,
    WRITE_ANN,
    async (args) => {
      if (args.secret !== undefined) {
        throw new ApiError(
          400,
          "invalid_request",
          "Plaintext webhook secrets are never accepted over MCP. Omit secret to auto-generate one, or pass secretCredential referencing a stored credential (PUT /v2/credentials/<key>).",
        );
      }

      if (args.action === "create") {
        if (!args.url?.trim()) throw new ApiError(400, "invalid_request", "url is required for action 'create'");
        const parsedUrl = assertSafeWebhookUrl(args.url, d.env);
        if (args.confirm !== true) {
          throw new ApiError(
            400,
            "confirmation_required",
            "Creating a webhook sends account events to an external URL: pass confirm: true to confirm",
          );
        }
        const events = parseWebhookEvents(args.events);
        const secret = args.secretCredential !== undefined
          ? await resolveSecretCredential(
              d.env,
              tenantId,
              d.tenantStub,
              d.auth,
              d.publicOrigin,
              args.secretCredential,
              parsedUrl.toString(),
            )
          : undefined;
        const { secret: _redactedSecret, ...safeHook } = await createWebhookRecord(d.env, tenantId, {
          url: args.url,
          events,
          ...(secret !== undefined ? { secret } : {}),
        });
        return boundJsonReply({
          action: "create",
          webhookId: safeHook.id,
          ...safeHook,
          hasSecret: true,
          secretRedacted: true,
          note: "Signing secret is never returned over MCP.",
        });
      }

      const id = args.webhookId?.trim();
      if (!id) throw new ApiError(400, "invalid_request", `webhookId is required for action '${args.action}'`);

      if (args.action === "delete") {
        if (args.confirm !== true) {
          throw new ApiError(
            400,
            "confirmation_required",
            "Deleting a webhook permanently stops deliveries to that endpoint: pass confirm: true to confirm",
          );
        }
        const deleted = await deleteWebhookRecord(d.env, tenantId, id);
        if (!deleted) throw new ApiError(404, "not_found", "Webhook not found");
        return boundJsonReply({ action: "delete", webhookId: id, deleted: true });
      }

      if (args.action === "test") {
        const delivery = await sendWebhookTest(d.env, tenantId, id);
        return boundJsonReply({ action: "test", webhookId: id, delivery });
      }

      // action === "update"
      if (args.secretCredential !== undefined) {
        throw new ApiError(
          400,
          "invalid_request",
          "A webhook's secret can't be changed. Delete the webhook and create a new one.",
        );
      }
      if (args.url !== undefined) assertSafeWebhookUrl(args.url, d.env);
      if ((args.url !== undefined || args.events !== undefined) && args.confirm !== true) {
        throw new ApiError(
          400,
          "confirmation_required",
          "Changing a webhook's URL or subscribed events requires confirm: true",
        );
      }
      const updated = await updateWebhookRecord(d.env, tenantId, id, {
        ...(args.url !== undefined ? { url: args.url } : {}),
        ...(args.events !== undefined ? { events: args.events } : {}),
        ...(args.enabled !== undefined ? { enabled: args.enabled } : {}),
      });
      return boundJsonReply({ action: "update", webhookId: updated.id, ...updated });
    },
    { scope: INTEGRATIONS_SCOPE, skipCap: true },
  );
}
