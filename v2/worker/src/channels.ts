import { requestTraceParent } from "./lib/traceparent.ts";
import { runTitle } from "./agent/run-title.ts";
import { getAgentStub } from "./agent/shared.ts";
import { mintChannelId, openSecret, parseChannelTenantId, randomId, sealSecret, vaultKeys } from "./crypto.ts";
import { languageInput } from "./lib/language.ts";
import { assertSafeWebhookUrl } from "./lib/webhook-url.ts";
import { getTenantStub } from "./tenant-rpc.ts";
import { CONSOLE_ACCOUNTS_DO_NAME, type ChannelAdapterRecord, type ChannelView } from "./tenant/shared.ts";
import { ApiError, type AgentUpsertInput, type ChannelWebhookSettings, type Env } from "./types.ts";
import { adapterAgentKey, ensureChannelAgent } from "./channels/agents.ts";
import { getChannelStub } from "./channels/stub.ts";
import { buildAdapterCtx } from "./channels/ctx.ts";
import { isSendError, type AccessMode, type ChannelScope, type ChannelSetupStatus, type JsonSchemaLike, type RawRequest } from "./channels/contract.ts";
import { getAdapter, isAdapterId, type AdapterId } from "./channels/registry.ts";
import { processHttpInbound } from "./channels/http-inbound.ts";
import { normalizeDeclaredSettings, sharedBeyondOwner } from "./channels/channel-do-pure.ts";
import { extractApiError } from "./types.ts";
import { refuseGitHubRepos } from "./lib/github-repos.ts";
import { assertModelNotRetired } from "./model-ids.ts";
import { DEFAULT_LIMITS, EMAIL_DEFAULT_LIMITS, type ChannelAccess, type ChannelLimits, type ChannelRuntimeConfig } from "./channels/types.ts";

export type { ChannelView };

/**
 * The /v2/channels API (docs/guides/channels.md). Kinds:
 *
 * - `telegram`, `slack`, `email`: adapter channels on the channel core (ChannelDO).
 * - `http`: v2's existing webhook channel (verification by `webhookSettings`), on the core too. Given a `scope`, it is
 *   also the SDK/embedding channel with the tenant's own end users.
 * - `slack-webhook`, `email-webhook`: the legacy JSON-posting kinds, stored as `slack` / `email` rows with no adapter.
 *   For compatibility a bare `kind: "slack"` or `"email"` (no adapter field: credentials, scope, access, limits,
 *   settings) still creates the legacy row, and the response says so (`legacy: true`, `deprecation`).
 */

export interface ChannelCreateBody {
  id?: string;
  kind?: string;
  name?: string;
  definition?: string;
  agentConfig?: AgentUpsertInput;
  outboundUrl?: string;
  secret?: string;
  webhookSettings?: ChannelWebhookSettings;
  credentials?: Record<string, unknown>;
  scope?: ChannelScope;
  keyTemplate?: string;
  /**
   * `confirm: true` opens a channel to anyone. `sharedAgent: true` confirms that the named senders (allow, approvers)
   * of a channel answering as an existing agent share that agent's memory, files and tools. Neither is stored.
   */
  access?: { mode?: AccessMode; allow?: unknown; approvers?: unknown; owner?: unknown; confirm?: unknown; sharedAgent?: unknown };
  limits?: Partial<ChannelLimits>;
  settings?: Record<string, unknown>;
  /** #1388: an existing agent (id or key) to answer as, instead of `definition`. `null` on PATCH goes back. */
  agent?: string | null;
  /** Re-verify credentials and refresh adapter metadata without modifying channel settings (PATCH only). */
  check?: boolean;
}

export interface ChannelResponse extends ChannelView {
  webhookUrl: string;
  installUrl?: string;
  setup?: ChannelSetupStatus;
  pairUrl?: string | null;
  pairingCode?: string;
  pairingExpiresAt?: number;
  address?: string;
  legacy?: true;
  deprecation?: string;
}

/** The public origin channel webhook URLs are built on. */
export function channelPublicOrigin(env: Env, originOrRequest: Request | string): string {
  const configured = (env.CHANNEL_PUBLIC_URL ?? env.VOICE_PUBLIC_URL)?.trim().replace(/\/+$/, "");
  if (configured) {
    try {
      return new URL(configured).origin;
    } catch {
      throw new ApiError(500, "invalid_public_url", "CHANNEL_PUBLIC_URL is not a URL");
    }
  }
  return new URL(typeof originOrRequest === "string" ? originOrRequest : originOrRequest.url).origin;
}

export function channelWebhookUrl(origin: string, channelId: string): string {
  return `${origin}/v2/channels/${encodeURIComponent(channelId)}/inbound`;
}

export async function channelUsesAuthorizationSignature(env: Env, channelId: string): Promise<boolean> {
  const tenantId = parseChannelTenantId(channelId) ??
    await getTenantStub(env, CONSOLE_ACCOUNTS_DO_NAME).resolveChannelRoute(channelId);
  if (!tenantId) return false;
  const channel = await getTenantStub(env, tenantId).getChannelInternal(channelId);
  return channel?.webhookSettings?.signatureHeader?.toLowerCase() === "authorization";
}

type Resolved = { mode: "legacy"; kind: "http" | "slack" | "email"; deprecation?: string } | { mode: "adapter"; adapter: AdapterId };

function resolveKind(body: ChannelCreateBody): Resolved {
  const kind = body.kind ?? "http";
  const legacyFields = body.secret !== undefined || body.outboundUrl !== undefined || body.webhookSettings !== undefined;
  const adapterFields = body.credentials !== undefined || body.scope !== undefined || body.access !== undefined ||
    body.limits !== undefined || body.settings !== undefined || body.keyTemplate !== undefined || body.agent !== undefined;
  switch (kind) {
    case "http":
      // An http channel is always on the core; adapter fields add scopes and end users on top.
      return adapterFields ? { mode: "adapter", adapter: "http" } : { mode: "legacy", kind: "http" };
    case "slack-webhook":
      return { mode: "legacy", kind: "slack" };
    case "email-webhook":
      return { mode: "legacy", kind: "email" };
    case "slack":
    case "email":
      if (legacyFields && adapterFields) {
        throw new ApiError(400, "invalid_request", `A ${kind} channel takes either the legacy fields (secret, outboundUrl, webhookSettings) or the adapter fields (credentials, scope, access, limits, settings), not both`);
      }
      // Any adapter field makes it the Slack app / Cloudflare Email channel. A bare kind keeps v2's existing
      // JSON-posting channel, unchanged, and the response says how to get the new one.
      if (adapterFields) return { mode: "adapter", adapter: kind };
      return {
        mode: "legacy", kind,
        deprecation: `This is a legacy ${kind}-webhook channel (JSON posted to its inbound URL, replies to a URL). For the ${kind === "slack" ? "Slack app" : "Cloudflare Email"} channel send ${kind === "slack" ? "credentials or access" : "access or settings"}; for this one, use kind "${kind}-webhook".`,
      };
    case "telegram":
      return { mode: "adapter", adapter: "telegram" };
    default:
      throw new ApiError(400, "invalid_request", `Unknown channel kind '${kind}'; use telegram, slack, email, http, slack-webhook or email-webhook`);
  }
}

function stringList(value: unknown, field: string): string[] {
  if (value === undefined) return [];
  if (!Array.isArray(value) || value.length > 500 || value.some(entry => typeof entry !== "string" || !entry.trim() || entry.length > 254)) {
    throw new ApiError(400, "invalid_request", `${field} must be a list of at most 500 non-empty strings`);
  }
  return [...new Set((value as string[]).map(entry => entry.trim()))];
}

function withNormalizedLanguage(agentConfig: AgentUpsertInput | undefined): AgentUpsertInput | undefined {
  refuseGitHubRepos(agentConfig, "a channel's agentConfig");
  return agentConfig?.language !== undefined
    ? { ...agentConfig, language: languageInput(agentConfig.language) }
    : agentConfig;
}

function headersRecord(headers: Headers): Record<string, string> {
  const out: Record<string, string> = {};
  headers.forEach((value, key) => { out[key.toLowerCase()] = value; });
  return out;
}

function normalizeAccess(adapter: AdapterId, input: ChannelCreateBody["access"], current?: ChannelAccess): ChannelAccess {
  const manifest = getAdapter(adapter).manifest;
  if (adapter === "http") {
    if (input !== undefined) throw new ApiError(400, "invalid_request", "An http channel has no access settings: the tenant's own server is its only sender");
    return { mode: "anyone", allow: [], approvers: [] };
  }
  if (input !== undefined && (!input || typeof input !== "object" || Array.isArray(input))) {
    throw new ApiError(400, "invalid_request", "access must be an object");
  }
  const allow = input?.allow !== undefined ? stringList(input.allow, "access.allow") : current?.allow ?? [];
  const approvers = input?.approvers !== undefined ? stringList(input.approvers, "access.approvers") : current?.approvers ?? [];
  const mode = (input?.mode ?? (input?.allow !== undefined && !current ? "allowlist" : current?.mode ?? "owner")) as AccessMode;
  if (!(manifest.access as readonly string[]).includes(mode)) {
    throw new ApiError(400, "invalid_request", `${manifest.label} channels support access ${manifest.access.map(m => `"${m}"`).join(", ")}, not "${mode}"${mode === "workspace" ? " (it has no workspaces)" : ""}`);
  }
  if (mode === "anyone" && current?.mode !== "anyone" && input?.confirm !== true) {
    throw new ApiError(400, "confirmation_required", 'access.mode "anyone" lets anyone who finds the bot use the agent (and spend your credit): send access.confirm: true to confirm');
  }
  if (mode === "allowlist" && allow.length === 0) {
    throw new ApiError(400, "invalid_request", 'access.mode "allowlist" needs at least one access.allow entry');
  }
  let owner = current?.owner;
  if (input?.owner !== undefined) {
    if (input.owner !== null && (typeof input.owner !== "string" || !input.owner.trim() || input.owner.length > 254)) {
      throw new ApiError(400, "invalid_request", "access.owner must be a platform user id (or null to unpair)");
    }
    owner = input.owner === null ? undefined : (input.owner as string).trim();
  }
  return { mode, allow, approvers, ...(owner ? { owner } : {}) };
}

function normalizeLimits(adapter: AdapterId, input: Partial<ChannelLimits> | undefined, current?: ChannelLimits): ChannelLimits {
  const base = current ?? (adapter === "email" ? EMAIL_DEFAULT_LIMITS : DEFAULT_LIMITS);
  if (input === undefined) return base;
  if (!input || typeof input !== "object" || Array.isArray(input)) throw new ApiError(400, "invalid_request", "limits must be an object");
  const out = { ...base };
  for (const [key, value] of Object.entries(input)) {
    if (!(key in DEFAULT_LIMITS)) throw new ApiError(400, "invalid_request", `Unknown limit '${key}'; limits are ${Object.keys(DEFAULT_LIMITS).join(", ")}`);
    if (typeof value !== "number" || !Number.isInteger(value) || value < 1 || value > 1_000_000) {
      throw new ApiError(400, "invalid_request", `limits.${key} must be an integer from 1 to 1,000,000`);
    }
    out[key as keyof ChannelLimits] = value;
  }
  return out;
}

function normalizeScope(adapter: AdapterId, scope: unknown, keyTemplate: unknown): { scope: ChannelScope; keyTemplate?: string } {
  const manifest = getAdapter(adapter).manifest;
  const value = (scope ?? manifest.scopes[0]) as ChannelScope;
  if (!(manifest.scopes as readonly string[]).includes(value)) {
    throw new ApiError(400, "invalid_request", `${manifest.label} channels support scope ${manifest.scopes.map(s => `"${s}"`).join(", ")}, not "${String(value)}"`);
  }
  if (value === "key") {
    if (typeof keyTemplate !== "string" || !keyTemplate.trim() || keyTemplate.length > 200 || !/\{(conversation|thread|sender|channel)\}/.test(keyTemplate)) {
      throw new ApiError(400, "invalid_request", 'scope "key" needs a keyTemplate using {conversation}, {thread}, {sender} or {channel}');
    }
    return { scope: value, keyTemplate: keyTemplate.trim() };
  }
  if (keyTemplate !== undefined) throw new ApiError(400, "invalid_request", 'keyTemplate is only for scope "key"');
  return { scope: value };
}

function credentialInput(adapter: AdapterId, input: Record<string, unknown> | undefined, required: boolean): Record<string, string> | null {
  const manifest = getAdapter(adapter).manifest;
  if (input === undefined) {
    if (required && manifest.secrets.length) {
      throw new ApiError(400, "invalid_request", `Send credentials: ${manifest.secrets.map(s => `${s.name} (${s.label})`).join(", ")}`);
    }
    return null;
  }
  if (!input || typeof input !== "object" || Array.isArray(input)) throw new ApiError(400, "invalid_request", "credentials must be an object");
  const out: Record<string, string> = {};
  for (const key of Object.keys(input)) {
    if (!manifest.secrets.some(secret => secret.name === key)) {
      throw new ApiError(400, "invalid_request", `Unknown credential '${key}' for ${manifest.label}; it takes ${manifest.secrets.map(s => s.name).join(", ") || "none"}`);
    }
  }
  for (const secret of manifest.secrets) {
    const value = input[secret.name];
    if (typeof value !== "string" || !value.trim()) {
      throw new ApiError(400, "invalid_request", `credentials.${secret.name} is required: ${secret.label}`);
    }
    if (secret.pattern && !new RegExp(secret.pattern).test(value.trim())) {
      throw new ApiError(400, "invalid_credentials", `credentials.${secret.name} does not look like ${secret.label}`);
    }
    out[secret.name] = value.trim();
  }
  return out;
}

function maskCredentials(credentials: Record<string, string>): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [name, value] of Object.entries(credentials)) {
    if (value.startsWith("xoxb-")) out[name] = `xoxb-…${value.slice(-4)}`;
    else if (/^\d+:/.test(value)) out[name] = `${value.slice(0, value.indexOf(":") + 1)}…${value.slice(-4)}`;
    else out[name] = `…${value.slice(-4)}`;
  }
  return out;
}

const RESERVED_LOCALS = new Set(["postmaster", "abuse", "mailer-daemon", "hostmaster", "webmaster", "admin", "administrator", "root", "security", "noreply", "no-reply"]);
const LOCAL_PART = /^[a-z0-9](?:[a-z0-9._+-]{0,62}[a-z0-9])?$/;

export function channelEmailDomains(env: Env): string[] {
  return (env.CHANNEL_EMAIL_DOMAIN ?? "").split(",").map(value => value.trim().toLowerCase()).filter(Boolean);
}

/** The domain new email addresses are on, or null when this deployment can't make email channels. */
export function channelEmailDomain(env: Env): string | null {
  return env.CHANNEL_EMAIL && env.CHANNEL_DO ? channelEmailDomains(env)[0] ?? null : null;
}

/**
 * Email channels need both halves of Cloudflare Email Service: a receiving domain (`CHANNEL_EMAIL_DOMAIN`, routed to
 * this Worker) and the `CHANNEL_EMAIL` send_email binding. A deployment without them refuses email channels with one
 * specific error naming what is missing; every other kind is unaffected.
 */
export function assertChannelEmailConfigured(env: Env): void {
  const missing = [
    ...(channelEmailDomains(env).length === 0 ? ["the CHANNEL_EMAIL_DOMAIN var (with Email Routing to this Worker)"] : []),
    ...(env.CHANNEL_EMAIL ? [] : ["the CHANNEL_EMAIL send_email binding"]),
  ];
  if (missing.length) {
    throw new ApiError(503, "channel_email_not_configured", `Email channels are not configured on this deployment: it needs ${missing.join(" and ")}`);
  }
}

function emailAddress(env: Env, requested: unknown): string {
  assertChannelEmailConfigured(env);
  const domains = channelEmailDomains(env);
  if (requested === undefined) return `agent-${randomId("x", 5).slice(2)}@${domains[0]}`;
  if (typeof requested !== "string") throw new ApiError(400, "invalid_request", "settings.address must be a string");
  let value = requested.trim().toLowerCase();
  let domain = domains[0]!;
  if (value.includes("@")) {
    domain = value.slice(value.lastIndexOf("@") + 1);
    value = value.slice(0, value.lastIndexOf("@"));
    if (!domains.includes(domain)) throw new ApiError(400, "invalid_request", `settings.address must be on ${domains.join(" or ")}`);
  }
  if (!LOCAL_PART.test(value)) throw new ApiError(400, "invalid_request", "settings.address: letters, digits, and . _ + - inside, up to 64 characters");
  if (RESERVED_LOCALS.has(value)) throw new ApiError(400, "invalid_request", `settings.address: ${value} is reserved`);
  return `${value}@${domain}`;
}

/** `conversation: "channel"` picks the agent the way a per-thread scope would not; other scopes already say it. */
function checkConversationScope(scope: ChannelScope, settings: Record<string, unknown>): void {
  if (settings.conversation === "channel" && scope !== "thread") {
    throw new ApiError(400, "invalid_request", `settings.conversation "channel" applies to scope "thread" (the default); scope "${scope}" already decides which agent answers`);
  }
}

function normalizeSettings(adapter: AdapterId, env: Env, input: Record<string, unknown> | undefined, current?: Record<string, unknown>): Record<string, unknown> {
  if (input !== undefined && (!input || typeof input !== "object" || Array.isArray(input))) throw new ApiError(400, "invalid_request", "settings must be an object");
  if (adapter !== "email") {
    const manifest = getAdapter(adapter).manifest;
    const schema: JsonSchemaLike | undefined = manifest.settings;
    if (!schema) {
      if (input && Object.keys(input).length) throw new ApiError(400, "invalid_request", `${manifest.label} channels have no settings`);
      return {};
    }
    try {
      return normalizeDeclaredSettings(manifest.label, schema, input, current);
    } catch (error) {
      throw new ApiError(400, "invalid_request", (error as Error).message);
    }
  }
  const merged = { ...current, ...input };
  for (const key of Object.keys(merged)) {
    if (!["address", "fromName"].includes(key)) throw new ApiError(400, "invalid_request", `Unknown email setting '${key}'; email settings are address and fromName`);
  }
  if (merged.fromName !== undefined && (typeof merged.fromName !== "string" || !merged.fromName.trim() || merged.fromName.length > 100)) {
    throw new ApiError(400, "invalid_request", "settings.fromName must be 1-100 characters");
  }
  if (current?.address && input?.address !== undefined && input.address !== current.address) {
    throw new ApiError(400, "invalid_request", "An email channel's address can't change; create a new channel");
  }
  return {
    address: current?.address ?? emailAddress(env, input?.address),
    ...(typeof merged.fromName === "string" ? { fromName: merged.fromName.trim() } : {}),
  };
}

function webhookSecret(): string {
  const bytes = new Uint8Array(32);
  crypto.getRandomValues(bytes);
  return Array.from(bytes, b => "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789_-"[b % 64]).join("");
}

/** Check credentials with the platform and register its webhook. Errors name the platform's reason, never the token. */
async function connectAdapter(
  env: Env,
  adapter: AdapterId,
  input: { channelId: string; credentials: Record<string, string>; settings: Record<string, unknown>; account?: Record<string, string>; webhookUrl: string; secret: string },
): Promise<Record<string, string>> {
  const impl = getAdapter(adapter);
  const ctx = buildAdapterCtx(env, impl, {
    channelId: input.channelId, credentials: input.credentials, settings: input.settings, account: input.account ?? {},
    log: (event, fields) => console.log(JSON.stringify({ type: "channel_connect", channel: input.channelId, event, ...fields })),
  });
  try {
    return (await impl.connect(ctx, { url: input.webhookUrl, secret: input.secret })).account;
  } catch (error) {
    if (isSendError(error)) {
      if (error.code === "channel_email_not_configured") throw new ApiError(503, "channel_email_not_configured", error.message);
      throw new ApiError(422, "invalid_credentials", error.message);
    }
    throw error;
  }
}

function adapterAppName(view: ChannelView): string {
  if (view.name === `${view.kind}-${view.id}` && view.definition) return view.definition;
  return view.name;
}

async function finishResponse(
  env: Env,
  view: ChannelView,
  origin: string,
  options: { pair?: boolean; deprecation?: string },
): Promise<ChannelResponse> {
  const webhookUrl = channelWebhookUrl(origin, view.id);
  const response: ChannelResponse = { ...view, webhookUrl };
  if (!view.adapter) {
    if (view.kind !== "http") response.legacy = true;
    if (options.deprecation) response.deprecation = options.deprecation;
    return response;
  }
  const impl = getAdapter(view.adapter);
  const appName = adapterAppName(view);
  if (impl.installLink) response.installUrl = impl.installLink(webhookUrl, appName);
  if (impl.setupStatus) {
    response.setup = impl.setupStatus({
      webhookUrl,
      channelName: appName,
      account: view.account ?? {},
      status: view.status ?? "active",
    });
  }
  if (view.adapter === "email" && typeof view.settings?.address === "string") response.address = view.settings.address;
  if (options.pair && view.adapter !== "http" && view.status === "active" && !view.access?.owner) {
    const pairing = await getChannelStub(env, view.id).newPairingCode();
    response.pairUrl = pairing.pairUrl;
    response.pairingCode = pairing.code;
    response.pairingExpiresAt = pairing.expiresAt;
  }
  return response;
}

// ---- #1388: a channel that answers as an existing agent ----

/** `access.sharedAgent` is a boolean, and only for a channel that answers as an existing agent. */
function checkSharedAgentField(input: ChannelCreateBody["access"], answersAsAgent: boolean): void {
  const value = input && typeof input === "object" ? input.sharedAgent : undefined;
  if (value === undefined) return;
  if (typeof value !== "boolean") throw new ApiError(400, "invalid_request", "access.sharedAgent must be a boolean");
  if (!answersAsAgent) {
    throw new ApiError(400, "invalid_request", "access.sharedAgent is for a channel that answers as an existing agent (agent)");
  }
}

/**
 * Who may write to a channel that answers as an existing agent. The owner alone (`access.mode` `owner`, no `allow` or
 * `approvers`), or named senders: `allowlist` (or `owner` with `allow`), with optional `approvers`. Named senders
 * share the agent's memory, files and tools, so the request that first shares it confirms with `access.sharedAgent:
 * true`; later updates to the same agent need not repeat it. `anyone` and `workspace` stay refused: anyone who finds
 * the bot (or anyone in the workspace) would share the agent.
 */
function checkAgentAccess(access: ChannelAccess, input: ChannelCreateBody["access"], alreadyShared: boolean): void {
  if (access.mode === "anyone" || access.mode === "workspace") {
    throw new ApiError(400, "agent_needs_owner_only", `A channel that answers as an existing agent can't be open to ${access.mode === "anyone" ? "anyone" : "a whole workspace"}: use access.mode "owner" (only you) or "allowlist" (named senders, with access.sharedAgent: true)`);
  }
  if (sharedBeyondOwner(access) && !alreadyShared && input?.sharedAgent !== true) {
    throw new ApiError(400, "confirmation_required", "Everyone on access.allow and access.approvers would share this agent's memory, files and tools: send access.sharedAgent: true to confirm");
  }
}

/**
 * Check `agent` for a channel and resolve it (an id or a key) to the tenant's agent. Only an owner-only or allowlist
 * channel may answer as an existing agent (`checkAgentAccess`). `sharedWith` is the agent this channel already shares
 * with its named senders, if any: pointing it at another agent asks for the confirmation again. Both Durable Objects
 * that keep the field are asked first, so one still on older code (up to a day after a deploy) refuses instead of
 * dropping `agent` and leaving a channel that makes its own agents from no definition.
 */
async function channelAgentFor(
  env: Env,
  tenantId: string,
  adapter: AdapterId,
  access: ChannelAccess,
  input: Pick<ChannelCreateBody, "agent" | "definition" | "agentConfig" | "access">,
  sharedWith?: string,
): Promise<{ id: string; key: string }> {
  const { agent } = input;
  if (typeof agent !== "string" || !agent.trim() || agent.length > 200) {
    throw new ApiError(400, "invalid_request", "agent must be an agent's id or key");
  }
  if (input.definition != null || input.agentConfig != null) {
    throw new ApiError(400, "invalid_request", "A channel answers as an agent or with a definition (and agentConfig), not both");
  }
  if (adapter === "http") {
    throw new ApiError(400, "invalid_request", "An http channel's end users would all share one agent: agent is for telegram, slack and email channels");
  }
  // Refused up front, before any object is asked; the confirmation for a channel already shared waits for the agent's id.
  checkAgentAccess(access, input.access, sharedWith !== undefined);
  const entry = await getTenantStub(env, tenantId).resolveAgent(agent.trim());
  if (!entry) throw new ApiError(404, "agent_not_found", `No agent '${agent.trim()}' on this account`);
  if (sharedWith !== undefined && sharedWith !== entry.id) checkAgentAccess(access, input.access, false);
  return { id: entry.id, key: entry.key };
}

/** Give the agent its channel binding (send_channel_message), or take it back. Only that field of the agent changes. */
async function bindAgentToChannel(env: Env, tenantId: string, agentId: string, channel: { id: string; kind: string }): Promise<void> {
  await getAgentStub(env, agentId).bindChannel({ tenantId, channel });
}

async function unbindAgentFromChannel(env: Env, tenantId: string, agentId: string, channelId: string): Promise<void> {
  // The agent may be gone already (deleted, which is why the channel let it go): nothing to take back then.
  await getAgentStub(env, agentId).bindChannel({ tenantId, channel: null, expectChannelId: channelId }).catch(error => {
    const known = extractApiError(error);
    if (known?.code === "agent_not_initialized") return;
    throw error;
  });
}

/**
 * PATCH's `agent`, checked before anything is written: point the channel at an existing agent, at another one, or back
 * at a definition (`agent: null`, with the new `definition` if any). Returns the change to apply, or null.
 */
async function checkChannelAgentChange(
  env: Env,
  tenantId: string,
  runtime: ChannelRuntimeConfig,
  input: ChannelCreateBody,
): Promise<{ to: { id: string; key: string } | null } | null> {
  checkSharedAgentField(input.access, input.agent === undefined ? Boolean(runtime.agent) : input.agent !== null);
  if (input.agent === undefined) {
    if (!runtime.agent) return null;
    if (input.definition != null || input.agentConfig != null) {
      throw new ApiError(400, "invalid_request", "This channel answers as an agent: send agent: null with the definition to answer with a definition again");
    }
    if (input.access !== undefined) {
      // The same agent: sharing it again needs no new confirmation; opening it to more than named senders is refused.
      const access = normalizeAccess(runtime.adapter as AdapterId, input.access, runtime.access);
      checkAgentAccess(access, input.access, sharedBeyondOwner(runtime.access));
    }
    return null;
  }
  if (!runtime.adapter) throw new ApiError(400, "invalid_request", `agent is for adapter channels; this is a legacy ${runtime.kind} channel`);
  if (input.agent === null) return runtime.agent ? { to: null } : null;
  const access = normalizeAccess(runtime.adapter as AdapterId, input.access, runtime.access);
  const sharedWith = runtime.agent && sharedBeyondOwner(runtime.access) ? runtime.agent : undefined;
  const next = await channelAgentFor(env, tenantId, runtime.adapter as AdapterId, access, input, sharedWith);
  return next.id === runtime.agent ? null : { to: next };
}

/** Apply a checked `agent` change, right before the rest of the update is saved and pushed to the ChannelDO. */
async function applyChannelAgentChange(
  env: Env,
  tenantId: string,
  runtime: ChannelRuntimeConfig,
  change: { to: { id: string; key: string } | null } | null,
  definition: string | null | undefined,
): Promise<void> {
  if (!change) return;
  const tenantStub = getTenantStub(env, tenantId);
  if (change.to === null) {
    await tenantStub.setChannelAgent(runtime.id, null, definition ?? null);
    await unbindAgentFromChannel(env, tenantId, runtime.agent!, runtime.id);
    return;
  }
  await bindAgentToChannel(env, tenantId, change.to.id, { id: runtime.id, kind: runtime.adapter! });
  try {
    await tenantStub.setChannelAgent(runtime.id, change.to.id);
  } catch (error) {
    await unbindAgentFromChannel(env, tenantId, change.to.id, runtime.id).catch(() => {});
    throw error;
  }
  if (runtime.agent) await unbindAgentFromChannel(env, tenantId, runtime.agent, runtime.id);
}

export async function createChannelRecord(
  env: Env,
  tenantId: string,
  input: ChannelCreateBody,
  originOrRequest: Request | string,
): Promise<ChannelResponse> {
  if (input.id !== undefined && (typeof input.id !== "string" || !/^ch_[a-f0-9]{20}$/.test(input.id))) {
    throw new ApiError(400, "invalid_request", "Channel id must match ch_ followed by 20 lowercase hex characters");
  }
  if (input.check !== undefined) {
    throw new ApiError(400, "invalid_request", "check is only supported on PATCH /v2/channels/:id");
  }
  // Before any route or webhook is registered: a refused config leaves nothing behind.
  refuseGitHubRepos(input.agentConfig, "a channel's agentConfig");
  assertModelNotRetired(input.agentConfig?.model);
  const resolved = resolveKind(input);
  const origin = channelPublicOrigin(env, originOrRequest);
  const tenantStub = getTenantStub(env, tenantId);
  if (resolved.mode === "legacy") {
    if (input.outboundUrl !== undefined && input.outboundUrl !== "") assertSafeWebhookUrl(input.outboundUrl, env);
    const agentConfig = withNormalizedLanguage(input.agentConfig);
    const view = await tenantStub.createRoutedChannel({ ...input, ...(agentConfig ? { agentConfig } : {}), kind: resolved.kind });
    return finishResponse(env, view, origin, { ...(resolved.deprecation ? { deprecation: resolved.deprecation } : {}) });
  }

  const adapter = resolved.adapter;
  if (adapter === "email") assertChannelEmailConfigured(env);
  if (!env.CHANNEL_DO) throw new ApiError(503, "channels_unavailable", "This deployment has no CHANNEL_DO binding; channels need it");
  if (input.id !== undefined) throw new ApiError(400, "invalid_request", "Only legacy channels keep an imported id");
  if (adapter === "http") {
    if (input.credentials !== undefined) throw new ApiError(400, "invalid_request", "An http channel takes secret and webhookSettings, not credentials");
    if (input.outboundUrl !== undefined && input.outboundUrl !== "") assertSafeWebhookUrl(input.outboundUrl, env);
  }
  const { scope, keyTemplate } = normalizeScope(adapter, input.scope, input.keyTemplate);
  const access = normalizeAccess(adapter, input.access);
  const limits = normalizeLimits(adapter, input.limits);
  const settings = normalizeSettings(adapter, env, input.settings);
  checkConversationScope(scope, settings);
  checkSharedAgentField(input.access, input.agent != null);
  const channelId = mintChannelId(tenantId);
  const answeringAs = input.agent != null ? await channelAgentFor(env, tenantId, adapter, access, input) : null;
  // The agent learns its channel before anything else is set up (a webhook registered, an address taken): an agent
  // already on another channel refuses here, and a channel row never names an agent that would refuse it.
  if (answeringAs) await bindAgentToChannel(env, tenantId, answeringAs.id, { id: channelId, kind: adapter });
  const webhookUrl = channelWebhookUrl(origin, channelId);
  // Slack: the manifest link comes first, the credentials after the app exists. Everything else needs them now.
  const credentials = credentialInput(adapter, input.credentials, adapter !== "slack");
  const secret = webhookSecret();
  let account: Record<string, string> = {};
  let status: ChannelAdapterRecord["status"] = "active";
  if (adapter === "email") {
    await getTenantStub(env, CONSOLE_ACCOUNTS_DO_NAME).registerChannelEmailRoute(String(settings.address), channelId, tenantId);
  }
  try {
    if (adapter === "slack" && !credentials) status = "pending_credentials";
    else if (adapter !== "http") account = await connectAdapter(env, adapter, { channelId, credentials: credentials ?? {}, settings, webhookUrl, secret });
  } catch (error) {
    if (adapter === "email") await getTenantStub(env, CONSOLE_ACCOUNTS_DO_NAME).deleteChannelEmailRoutes(channelId, tenantId).catch(() => {});
    if (answeringAs) await unbindAgentFromChannel(env, tenantId, answeringAs.id, channelId).catch(() => {});
    throw error;
  }
  const adapterRecord: ChannelAdapterRecord = {
    adapter, scope, ...(keyTemplate ? { keyTemplate } : {}), access, limits, settings, account, status,
    sealedCredentials: credentials ? await sealSecret(JSON.stringify(credentials), vaultKeys(env)) : null,
    sealedWebhookSecret: await sealSecret(secret, vaultKeys(env)),
    maskedCredentials: credentials ? maskCredentials(credentials) : {},
  };
  const view = await tenantStub.createRoutedChannel({
    id: undefined, kind: adapter, name: input.name, definition: input.definition, agentConfig: withNormalizedLanguage(input.agentConfig),
    ...(adapter === "http" ? { outboundUrl: input.outboundUrl, secret: input.secret, webhookSettings: input.webhookSettings } : {}),
    adapterRecord,
    preassignedId: channelId,
    ...(answeringAs ? { agentId: answeringAs.id } : {}),
  }).catch(async error => {
    if (answeringAs) await unbindAgentFromChannel(env, tenantId, answeringAs.id, channelId).catch(() => {});
    throw error;
  });
  const runtime = await tenantStub.getChannelRuntime(view.id);
  await getChannelStub(env, view.id).configure(runtime!);
  return finishResponse(env, view, origin, { pair: access.mode !== "anyone" });
}

export async function listChannelRecords(env: Env, tenantId: string, originOrRequest: Request | string): Promise<ChannelResponse[]> {
  const origin = channelPublicOrigin(env, originOrRequest);
  const views = await getTenantStub(env, tenantId).listChannels();
  return Promise.all(views.map(view => finishResponse(env, view, origin, {})));
}

export async function getChannelRecord(env: Env, tenantId: string, channelId: string, originOrRequest: Request | string): Promise<ChannelResponse & { summary?: unknown }> {
  const view = await getTenantStub(env, tenantId).getChannel(channelId);
  if (!view) throw new ApiError(404, "not_found", "Channel not found");
  const response = await finishResponse(env, view, channelPublicOrigin(env, originOrRequest), {});
  if (view.adapter && env.CHANNEL_DO) return { ...response, summary: await getChannelStub(env, channelId).summary() };
  return response;
}

export async function updateChannelRecord(
  env: Env,
  tenantId: string,
  channelId: string,
  input: ChannelCreateBody & { status?: "active" | "disabled" },
  originOrRequest: Request | string,
): Promise<ChannelResponse> {
  const tenantStub = getTenantStub(env, tenantId);
  const runtime = await tenantStub.getChannelRuntime(channelId);
  if (!runtime) throw new ApiError(404, "not_found", "Channel not found");
  const origin = channelPublicOrigin(env, originOrRequest);
  if (input.kind !== undefined && input.kind !== runtime.kind) throw new ApiError(400, "invalid_request", "A channel's kind can't change");
  if (input.check !== undefined && typeof input.check !== "boolean") throw new ApiError(400, "invalid_request", "check must be a boolean");
  const agentChange = await checkChannelAgentChange(env, tenantId, runtime, input);
  for (const field of ["id", "outboundUrl", "secret", "webhookSettings"] as const) {
    if (field === "secret" && runtime.kind === "http") continue;
    if (input[field] !== undefined) throw new ApiError(400, "invalid_request", `${field} can't be changed; create a new channel`);
  }
  const { secret } = input;
  if (secret !== undefined) {
    if (typeof secret !== "string" || !secret.trim()) {
      throw new ApiError(400, "invalid_request", "secret must be a non-empty string. A channel's secret can't be removed: create a new channel without one");
    }
    for (const field of ["name", "definition"] as const) {
      if (input[field] != null && typeof input[field] !== "string") throw new ApiError(400, "invalid_request", `${field} must be a string`);
    }
  }
  refuseGitHubRepos(input.agentConfig, "a channel's agentConfig");
  assertModelNotRetired(input.agentConfig?.model);
  const save = async (adapterRecord?: ChannelAdapterRecord, options: { silent?: boolean } = {}) => {
    const channel = adapterRecord || env.CHANNEL_DO ? getChannelStub(env, channelId) : undefined;
    if (secret !== undefined) {
      const sealed = await sealSecret(secret, vaultKeys(env));
      const replaced = await tenantStub.replaceChannelSecret(channelId, sealed);
      if (!replaced) throw new ApiError(404, "not_found", "Channel not found");
    }
    const updated = await tenantStub.updateChannel(channelId, {
      ...(input.name !== undefined ? { name: input.name } : {}),
      ...(input.definition !== undefined ? { definition: input.definition } : {}),
      ...(input.agentConfig !== undefined ? { agentConfig: input.agentConfig } : {}),
      ...(adapterRecord ? { adapterRecord } : {}),
    });
    if (!updated) throw new ApiError(404, "not_found", "Channel not found");
    await channel?.configure(updated.runtime, { clearOwner: input.access?.owner === null, ...(options.silent ? { silent: true } : {}) });
    return updated.view;
  };
  if (!runtime.adapter) {
    for (const field of ["credentials", "scope", "keyTemplate", "access", "limits", "settings", "status", "check"] as const) {
      if (input[field] !== undefined) throw new ApiError(400, "invalid_request", `${field} is for adapter channels; this is a legacy ${runtime.kind} channel`);
    }
    return finishResponse(env, await save(), origin, {});
  }
  const adapter = runtime.adapter;
  const view = await tenantStub.getChannel(channelId);
  if (!view) throw new ApiError(404, "not_found", "Channel not found");
  const scopeInput = input.scope ?? (input.keyTemplate !== undefined ? runtime.scope : undefined);
  const { scope, keyTemplate } = scopeInput !== undefined
    ? normalizeScope(adapter, scopeInput, input.keyTemplate ?? (scopeInput === "key" ? runtime.keyTemplate : undefined))
    : { scope: runtime.scope, keyTemplate: runtime.keyTemplate };
  const access = normalizeAccess(adapter, input.access, runtime.access);
  const limits = normalizeLimits(adapter, input.limits, runtime.limits);
  const settings = normalizeSettings(adapter, env, input.settings, runtime.settings);
  checkConversationScope(scope, settings);
  let account = runtime.account;
  let status = runtime.status;
  let statusReason = runtime.statusReason;
  let sealedCredentials = runtime.sealedCredentials;
  let masked = view.credentials ?? {};
  const credentials = credentialInput(adapter, input.credentials, false);
  if (input.check === true && runtime.status !== "active" && input.status !== "active" && credentials === null) {
    throw new ApiError(409, "channel_not_active", `The channel is ${runtime.status}`);
  }
  const checkOnly = input.check === true
    && input.name === undefined
    && input.definition === undefined
    && input.agentConfig === undefined
    && input.agent === undefined
    && input.credentials === undefined
    && input.scope === undefined
    && input.keyTemplate === undefined
    && input.access === undefined
    && input.limits === undefined
    && input.settings === undefined
    && input.status === undefined
    && input.secret === undefined;
  const reconnect = credentials !== null || (input.status === "active" && runtime.status !== "active") || input.check === true;
  if (input.status !== undefined && input.status !== "active" && input.status !== "disabled") {
    throw new ApiError(400, "invalid_request", 'status is "active" or "disabled"');
  }
  if (adapter === "http" && input.status === "disabled") {
    throw new ApiError(400, "invalid_request", "An HTTP channel can't be turned off yet. To stop it, delete the channel or remove its URL from your server.");
  }
  if (adapter === "http" && input.status === "active" && status !== "active") {
    status = "active";
    statusReason = undefined;
  }
  if (reconnect && adapter !== "http") {
    const current = credentials ?? (runtime.sealedCredentials ? JSON.parse(await openSecret(runtime.sealedCredentials, vaultKeys(env))) as Record<string, string> : null);
    if (!current && getAdapter(adapter).manifest.secrets.length) {
      throw new ApiError(400, "invalid_request", "Send credentials to activate this channel");
    }
    const secret = runtime.sealedWebhookSecret ? await openSecret(runtime.sealedWebhookSecret, vaultKeys(env)) : webhookSecret();
    account = await connectAdapter(env, adapter, {
      channelId, credentials: current ?? {}, settings, account: credentials ? {} : runtime.account,
      webhookUrl: channelWebhookUrl(origin, channelId), secret,
    });
    if (credentials !== null || input.status === "active") {
      status = "active";
      statusReason = undefined;
    }
    if (credentials) {
      sealedCredentials = await sealSecret(JSON.stringify(credentials), vaultKeys(env));
      masked = maskCredentials(credentials);
    }
  }
  if (input.status === "disabled") {
    status = "disabled";
    statusReason = "disabled_by_owner";
  }
  await applyChannelAgentChange(env, tenantId, runtime, agentChange, input.definition);
  const updated = await save({
    adapter, scope, ...(keyTemplate ? { keyTemplate } : {}), access, limits, settings, account, status,
    ...(statusReason ? { statusReason } : {}),
    sealedCredentials, sealedWebhookSecret: runtime.sealedWebhookSecret, maskedCredentials: masked,
  }, { silent: checkOnly });
  // A channel activated just now (Slack credentials pasted) gets its pairing link.
  return finishResponse(env, updated, origin, { pair: runtime.status !== "active" && status === "active" && access.mode !== "anyone" });
}

export async function deleteChannelRecord(env: Env, tenantId: string, channelId: string): Promise<{ deleted: boolean; disconnected?: boolean; disconnectError?: string }> {
  const tenantStub = getTenantStub(env, tenantId);
  const runtime = await tenantStub.getChannelRuntime(channelId);
  if (!runtime) return { deleted: false };
  let disconnected: boolean | undefined;
  let disconnectError: string | undefined;
  if (env.CHANNEL_DO) {
    const forgot = await getChannelStub(env, channelId).forget();
    if (runtime.adapter && runtime.adapter !== "http") {
      disconnected = forgot.disconnected;
      disconnectError = forgot.error;
    }
  }
  if (runtime.adapter === "email") await getTenantStub(env, CONSOLE_ACCOUNTS_DO_NAME).deleteChannelEmailRoutes(channelId, tenantId);
  const deleted = await tenantStub.deleteRoutedChannel(channelId);
  if (runtime.agent) await unbindAgentFromChannel(env, tenantId, runtime.agent, channelId).catch(() => {});
  return { deleted, ...(disconnected !== undefined ? { disconnected } : {}), ...(disconnectError ? { disconnectError } : {}) };
}

export async function pairChannel(env: Env, tenantId: string, channelId: string): Promise<{ code: string; expiresAt: number; pairUrl: string | null }> {
  const view = await getTenantStub(env, tenantId).getChannel(channelId);
  if (!view) throw new ApiError(404, "not_found", "Channel not found");
  if (!view.adapter || view.adapter === "http") throw new ApiError(400, "invalid_request", "Only Telegram, Slack and email channels pair");
  if (view.status !== "active") throw new ApiError(409, "channel_not_active", `The channel is ${view.status}`);
  return getChannelStub(env, channelId).newPairingCode();
}

export async function channelEvents(env: Env, tenantId: string, channelId: string, query: { limit?: number; before?: number }) {
  const view = await getTenantStub(env, tenantId).getChannel(channelId);
  if (!view) throw new ApiError(404, "not_found", "Channel not found");
  const stub = getChannelStub(env, channelId);
  const [{ events }, { parts }] = await Promise.all([stub.listEvents(query), stub.listUndelivered()]);
  return { events, undelivered: parts };
}

/**
 * The console's live test panel: run the channel's definition on a private test conversation and return the reply.
 * Nothing is posted to the platform, and the test agent can't post either.
 */
/** The test conversation's own agent, made from the channel's definition (never bound to the platform). */
async function testAgent(env: Env, tenantId: string, runtime: ChannelRuntimeConfig): Promise<{ agentKey: string; agentId: string }> {
  const agentKey = await adapterAgentKey(runtime.id, "console-test");
  const { agentId } = await ensureChannelAgent(env, {
    id: runtime.id, tenantId, name: runtime.name, kind: runtime.kind, definition: runtime.definition,
    agentConfigJson: runtime.agentConfigJson, bindChannel: false,
  }, agentKey);
  return { agentKey, agentId };
}

/** #1388: a channel that answers as an existing agent is tested on that agent; the test is in its history. */
async function testBoundAgent(env: Env, tenantId: string, agent: string): Promise<{ agentKey: string; agentId: string }> {
  const entry = await getTenantStub(env, tenantId).resolveAgent(agent);
  if (!entry || entry.id !== agent) throw new ApiError(409, "agent_deleted", "The agent this channel answers as was deleted: point the channel at another agent");
  return { agentKey: entry.key, agentId: entry.id };
}

export async function testChannel(env: Env, tenantId: string, channelId: string, text: unknown): Promise<Record<string, unknown>> {
  if (typeof text !== "string" || !text.trim() || text.length > 8_000) throw new ApiError(400, "invalid_request", "text must be 1-8,000 characters");
  const runtime = await getTenantStub(env, tenantId).getChannelRuntime(channelId);
  if (!runtime) throw new ApiError(404, "not_found", "Channel not found");
  const { agentKey, agentId } = runtime.agent ? await testBoundAgent(env, tenantId, runtime.agent) : await testAgent(env, tenantId, runtime);
  const started = Date.now();
  const run = await getAgentStub(env, agentId).startRun({
    admission: "queue",
    prompt: `[Channel test message from the console]\n\n${text}`, actor: "channel:console-test", wait: true,
  }, { origin: "channel", traceParent: requestTraceParent(), channelTitle: runTitle(text, "console-test"), waitForQueued: true });
  if (env.CHANNEL_DO) await getChannelStub(env, channelId).recordTest({ runId: run.id, status: run.status, ms: Date.now() - started }).catch(() => {});
  // The run record's own cost, written with its status and its charge: final at completed, failed or cancelled, the
  // cost so far at input_required. Left out (unknown, never $0) if the record carries none.
  const costUsd = run.usage?.costUsd;
  return {
    agentKey, agentId, runId: run.id, status: run.status, reply: run.text, ms: Date.now() - started,
    ...(typeof costUsd === "number" && Number.isFinite(costUsd) ? { costUsd } : {}),
  };
}

async function inboundChannel(env: Env, channelId: string, authenticatedTenantId?: string) {
  const tenantId = parseChannelTenantId(channelId) ?? authenticatedTenantId ??
    await getTenantStub(env, CONSOLE_ACCOUNTS_DO_NAME).resolveChannelRoute(channelId);
  if (!tenantId) throw new ApiError(404, "channel_not_found", `Channel '${channelId}' not found`);
  if (authenticatedTenantId && tenantId !== authenticatedTenantId) throw new ApiError(403, "forbidden", "Channel belongs to a different tenant");
  const tenantStub = getTenantStub(env, tenantId);
  const row = await tenantStub.getChannelInternal(channelId);
  if (!row) throw new ApiError(404, "channel_not_found", `Channel '${channelId}' not found`);
  return { tenantId, tenantStub, row };
}

/**
 * Inbound for an adapter channel (Telegram, Slack, email over HTTP is refused): verified, recorded and acknowledged
 * by its ChannelDO, with the platform's own response body. Null when the channel is the http kind or a legacy row.
 */
export async function handleAdapterInbound(
  env: Env,
  channelId: string,
  rawBody: string,
  request: Request,
  authenticatedTenantId?: string,
): Promise<Response | null> {
  const { tenantId, row: view } = await inboundChannel(env, channelId, authenticatedTenantId);
  if (!view.adapter || view.adapter === "http") return null;
  const raw: RawRequest = { transport: "webhook", method: request.method, url: request.url, headers: headersRecord(request.headers), body: rawBody };
  const response = await getChannelStub(env, channelId).ingest({ tenantId, channelId, request: raw });
  return new Response(response.body ?? null, { status: response.status, headers: response.headers ?? {} });
}

/**
 * Inbound for the http kind and the legacy slack-webhook / email-webhook rows, with v2's existing response. On
 * ChannelDO when the deployment binds it; a deployment without CHANNEL_DO keeps today's path (dedupe in TenantDO),
 * which only these kinds have.
 */
export async function handleChannelInbound(
  env: Env,
  channelId: string,
  rawBody: string,
  headers: Headers,
  authenticatedTenantId?: string,
  options?: { wait?: boolean },
): Promise<Record<string, unknown>> {
  const { tenantId, tenantStub, row } = await inboundChannel(env, channelId, authenticatedTenantId);
  if (row.adapter && row.adapter !== "http") {
    throw new ApiError(400, "invalid_request", `This is a ${row.adapter} channel; its platform posts to it`);
  }
  // An http channel made through the channels API takes the tenant's API key or its signature (checked where the
  // delivery is processed). Only legacy rows (no adapter) take unsigned deliveries. Checked here, in the Worker,
  // so it holds while a ChannelDO still runs the previous release.
  if (row.adapter === "http" && !authenticatedTenantId && !row.sealedSecret) {
    throw new ApiError(401, "channel_auth_required", "This channel takes requests with your API key (Authorization: Bearer), or signed with the channel's secret");
  }
  // Legacy rows keep today's semantics exactly (tests pin them): the Slack app channel is the one that acknowledges
  // first and runs after, within Slack's 3 seconds.
  const wait = options?.wait ?? true;
  if (env.CHANNEL_DO) {
    return getChannelStub(env, channelId).ingestHttp({
      tenantId, channelId, rawBody, headers: headersRecord(headers), ...(authenticatedTenantId ? { authenticatedTenantId } : {}), wait,
    });
  }
  return processHttpInbound(env, { ...row, tenantId }, {
    rawBody, headers, ...(authenticatedTenantId ? { authenticatedTenantId } : {}), wait,
  }, {
    claim: key => tenantStub.claimChannelDelivery(row.id, key),
    release: key => tenantStub.releaseChannelDelivery(row.id, key),
    log: () => {},
  });
}

/** `?stream=1` or `Accept: text/event-stream` on an http channel: the run's events instead of a JSON body. */
export function wantsStream(request: Request): boolean {
  return new URL(request.url).searchParams.get("stream") === "1" || (request.headers.get("accept") ?? "").includes("text/event-stream");
}

export { isAdapterId };
