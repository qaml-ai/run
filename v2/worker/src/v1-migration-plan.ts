// Pure half of the v1 -> v2 account migration: export shapes, identity matching, model mapping and the plan of what
// a claim creates. No Durable Object or binding access, so it is unit-tested directly. See worker/src/v1-migration.ts.

import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import { legacy, runLegacy } from "./api/support.ts";
import { sha256Hex } from "./crypto.ts";
import { assertSafeWebhookUrl } from "./lib/webhook-url.ts";
import { lookupCatalogModel, modelRetirement } from "./model-catalog-data.ts";
import type { AgentUpsertInput, BuiltinSuite, Env, McpServerSpec } from "./types.ts";

export const V1_EXPORT_PREFIX = "ops/v1-export/";
export const V1_EXPORT_INDEX_KEY = `${V1_EXPORT_PREFIX}index.json`;
/** All unused v1 free grants migrated into one v2 tenant together stay within this (approved 2026-12-01). */
export const V1_GRANT_CAP_USD = 5;

// ---- Export shapes (written by the one-time export; see docs/V1_MIGRATION.md) ----

const tenantStatusSchema = Schema.Literals(["eligible", "excluded", "premigrated", "operator"]);
export type V1TenantStatus = typeof tenantStatusSchema.Type;
const strings = Schema.mutable(Schema.Array(Schema.String));
const nullableString = Schema.NullOr(Schema.String);

const exportIndexSchema = Schema.Struct({
  version: Schema.Literal(1),
  exportedAt: Schema.Finite,
  sourceSnapshot: Schema.String,
  /** `google:<sub>`, `v1_tenant:<u-id>`, `github:<id>`, `github_login:<login>`, `email:<lowercased>` -> v1 tenants. */
  keys: Schema.Record(Schema.String, strings),
  tenants: Schema.Record(Schema.String, Schema.Struct({
    status: tenantStatusSchema,
    premigratedTo: Schema.optionalKey(Schema.String),
    staff: Schema.optionalKey(Schema.Boolean),
    paidUsd: Schema.Finite,
    freeUsd: Schema.Finite,
  })),
});
export type V1ExportIndex = typeof exportIndexSchema.Type;

type V1Model = string | { provider?: string; id?: string } | null | undefined;

const agentSpec = Schema.Record(Schema.String, Schema.Unknown);
const exportTenantSchema = Schema.Struct({
  version: Schema.Literal(1),
  v1Tenant: Schema.String,
  status: tenantStatusSchema,
  excludedReason: Schema.optionalKey(Schema.String),
  premigratedTo: Schema.optionalKey(Schema.String),
  staff: Schema.optionalKey(Schema.Boolean),
  identity: Schema.Struct({
    signIn: Schema.String, githubLogin: nullableString, githubId: nullableString, googleSub: nullableString,
    createdAt: Schema.Finite, billing: Schema.String,
    /** `google`: verified by Google at v1 sign-in; `password_signup`: typed at a v1 email signup, never verified. */
    emails: Schema.mutable(Schema.Array(Schema.Struct({ email: Schema.String, source: Schema.Literals(["google", "password_signup"]) }))),
  }),
  identityKeys: strings,
  credit: Schema.Struct({
    paidRemainingUsd: Schema.Finite, freeRemainingUsd: Schema.Finite, disputed: Schema.Boolean, ledgerMatchesBalance: Schema.Boolean,
  }),
  definitions: Schema.mutable(Schema.Array(Schema.Struct({
    id: Schema.String, name: Schema.String, revision: Schema.Finite, spec: agentSpec,
  }))),
  agents: Schema.mutable(Schema.Array(Schema.Struct({
    id: Schema.String, key: nullableString, name: nullableString, type: Schema.String, definition: nullableString, config: agentSpec,
  }))),
  schedules: Schema.mutable(Schema.Array(Schema.Struct({
    id: Schema.String, agent: Schema.String, text: nullableString, has_code: Schema.Boolean,
    every_seconds: Schema.NullOr(Schema.Finite), cron: Schema.Unknown, has_calendar: Schema.Boolean, has_email: Schema.Boolean,
  }))),
  channels: Schema.mutable(Schema.Array(Schema.Struct({
    id: Schema.String, type: Schema.String, name: nullableString, definition: nullableString, has_secret: Schema.Boolean,
  }))),
  webhooks: Schema.mutable(Schema.Array(Schema.Struct({ id: Schema.String, url: Schema.String, events: strings }))),
  triggers: Schema.Finite,
  providerKeys: Schema.mutable(Schema.Array(Schema.Struct({ provider: Schema.String }))),
});
export type V1ExportTenant = typeof exportTenantSchema.Type;

// Keep additional export metadata intact while validating the known fields.
const indexJson = Schema.fromJsonString(Schema.NullOr(Schema.declare<V1ExportIndex>(Schema.is(exportIndexSchema))));
const tenantJson = Schema.fromJsonString(Schema.declare<V1ExportTenant>(Schema.is(exportTenantSchema)));
export const decodeV1ExportIndex = Schema.decodeUnknownEffect(indexJson);
export const decodeV1ExportTenant = Schema.decodeUnknownEffect(tenantJson);

// ---- Identity matching ----

export interface V1SignInIdentity {
  provider: "google" | "github";
  externalId: string;
  /** Emails the provider marked verified for this sign-in. Unverified emails never match. */
  verifiedEmails: string[];
}

/**
 * The index keys a verified sign-in proves. A GitHub login is never one: logins are renamed and re-registered, so a
 * username alone never merges. Google sign-ins also prove the deterministic v1 tenant id
 * (`u-` + sha256("google:" + sub)[:16], v1 accounts.ts `tenantForGoogle`).
 */
export function v1IdentityKeys(identity: V1SignInIdentity): Promise<string[]> {
  return runLegacy(identityKeysEffect(identity));
}

const identityKeysEffect = Effect.fn("V1Migration.identityKeys")(function*(identity: V1SignInIdentity) {
  const keys: string[] = [];
  if (identity.provider === "google") {
    keys.push(`google:${identity.externalId}`);
    keys.push(`v1_tenant:u-${yield* digest(`google:${identity.externalId}`, 16)}`);
  } else {
    keys.push(`github:${identity.externalId}`);
  }
  for (const email of identity.verifiedEmails) {
    const normalized = email.trim().toLowerCase();
    if (normalized) keys.push(`email:${normalized}`);
  }
  return [...new Set(keys)];
});

export interface V1Match {
  v1Tenant: string;
  matchedBy: string;
  status: V1TenantStatus;
  premigratedTo?: string;
}

export function matchV1Tenants(index: V1ExportIndex, keys: string[]): V1Match[] {
  const out = new Map<string, V1Match>();
  for (const key of keys) {
    if (key.startsWith("github_login:")) continue;
    for (const v1Tenant of index.keys[key] ?? []) {
      const entry = index.tenants[v1Tenant];
      if (!entry || out.has(v1Tenant)) continue;
      out.set(v1Tenant, { v1Tenant, matchedBy: key.slice(0, key.indexOf(":")), status: entry.status, ...(entry.premigratedTo ? { premigratedTo: entry.premigratedTo } : {}) });
    }
  }
  return [...out.values()];
}

// ---- Translation (pure) ----

export type V1ModelMapping =
  | { kind: "mapped"; model: string }
  | { kind: "platform_default" }
  | { kind: "unmappable"; v1Model: string };

/**
 * A v1 model maps only to the same provider and model id in the v2 catalog (v1 `google/` is v2 `gemini/`). One its
 * provider retired is unmappable: its definition and agents wait for a model to be chosen, never get the replacement.
 */
export function mapV1Model(raw: V1Model): V1ModelMapping {
  const id = typeof raw === "string" ? raw.trim() : raw && typeof raw === "object" && raw.provider && raw.id ? `${raw.provider}/${raw.id}` : "";
  if (!id || id === "camelrun/default") return { kind: "platform_default" };
  const lower = id.toLowerCase();
  const candidates = [lower, ...(lower.startsWith("google/") ? [`gemini/${lower.slice("google/".length)}`] : [])];
  for (const candidate of candidates) {
    const entry = lookupCatalogModel(candidate);
    if (entry && entry.id.toLowerCase() === candidate) {
      if (modelRetirement(entry.id)) break;
      return { kind: "mapped", model: entry.id };
    }
  }
  return { kind: "unmappable", v1Model: id };
}

const V1_BUILTINS: Record<string, BuiltinSuite | null> = {
  web_fetch: "web_fetch",
  web_search: "web_search",
  delegate: "delegate",
  agents: "delegate",
  ask_user: "human",
  human: "human",
  files: "files",
  images: "images",
  browser: "browser",
  codemode: "codemode",
  schedule: null,
};
const THINKING = new Set(["off", "minimal", "low", "medium", "high", "xhigh"]);
export function v1DefinitionSlug(name: string): string {
  const slug = name.trim().toLowerCase().replace(/[^a-z0-9._-]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 80);
  return slug || "v1-definition";
}

const digest = (value: string, length: number) => legacy(() => sha256Hex(value)).pipe(Effect.map((hash) => hash.slice(0, length)));

export interface V1PlannedDefinition { slug: string; v1Id: string; config: AgentUpsertInput; modelNeedsChoosing: string | null; dropped: string[] }
export interface V1PlannedAgent { key: string; v1Id: string; input: AgentUpsertInput | null; definition: string | null; waitingForModel: string | null; skipped: string | null }
export interface V1PlannedSchedule { id: string; agentKey: string; body: { id: string; prompt: string; intervalSeconds?: number; cronExpr?: string; timeZone?: string } | null; skipped: string | null }

export interface V1MigrationPlan {
  v1Tenant: string;
  status: V1TenantStatus;
  credit: { paidUsd: number; grantUsd: number; withheld: string | null };
  definitions: V1PlannedDefinition[];
  agents: V1PlannedAgent[];
  schedules: V1PlannedSchedule[];
  /** v1 webhook endpoints are not recreated: their signing secrets stay sealed. Listed so people set them up again. */
  webhooksToRecreate: Array<{ host: string; events: string[] }>;
  /** v1 channels are not recreated: their signing secrets and bot tokens stay sealed in the v1 snapshot. */
  channelsToRecreate: Array<{ name: string; type: string }>;
  secretsToReenter: string[];
  providerKeys: string[];
}

function stringArray(value: unknown): string[] {
  return Array.isArray(value) ? value.filter((v): v is string => typeof v === "string") : [];
}

function translateConfig(spec: Record<string, unknown>, where: string, env: Env, secrets: string[]): { config: AgentUpsertInput; model: V1ModelMapping; dropped: string[] } {
  const config: AgentUpsertInput = {};
  const dropped: string[] = [];
  const model = mapV1Model(spec.model as V1Model);
  if (model.kind === "mapped") config.model = model.model;
  if (typeof spec.systemPrompt === "string" && spec.systemPrompt.trim()) config.instructions = spec.systemPrompt;
  if (typeof spec.thinkingLevel === "string" && THINKING.has(spec.thinkingLevel)) config.thinkingLevel = spec.thinkingLevel as AgentUpsertInput["thinkingLevel"];
  if (typeof spec.language === "string" && spec.language.trim()) config.language = spec.language;
  const builtins = new Set<BuiltinSuite>();
  for (const name of stringArray(spec.builtins)) {
    const mapped = V1_BUILTINS[name];
    if (mapped) builtins.add(mapped);
    else dropped.push(`builtin:${name}`);
  }
  if (spec.fileTools === true) builtins.add("files");
  if (spec.codeMode === true || (spec.codeMode && typeof spec.codeMode === "object")) builtins.add("codemode");
  if (spec.webSearch && typeof spec.webSearch === "object") builtins.add("web_search");
  if (builtins.size) config.builtins = [...builtins].sort();
  const servers: McpServerSpec[] = [];
  for (const raw of Array.isArray(spec.mcpServers) ? spec.mcpServers : []) {
    const server = raw as { name?: unknown; url?: unknown; auth?: { type?: unknown }; allowTools?: unknown; _hadSecret?: unknown };
    const name = typeof server.name === "string" ? server.name : "mcp";
    if (typeof server.url !== "string") { dropped.push(`mcp:${name}`); continue; }
    try { assertSafeWebhookUrl(server.url, env); } catch { dropped.push(`mcp:${name}:unsafe_url`); continue; }
    if (server._hadSecret || server.auth?.type === "bearer" || server.auth?.type === "oauth") {
      secrets.push(`MCP server ${name} (${where})`);
      continue;
    }
    servers.push({
      name, url: server.url,
      ...(server.auth?.type === "runtime" ? { auth: { type: "runtime" as const } } : {}),
      ...(stringArray(server.allowTools).length ? { allowTools: stringArray(server.allowTools) } : {}),
    });
  }
  if (servers.length) config.mcpServers = servers;
  const limits = spec.limits as { idleTtlSeconds?: unknown } | undefined;
  if (typeof limits?.idleTtlSeconds === "number" && limits.idleTtlSeconds > 0) config.idleTtlSeconds = Math.floor(limits.idleTtlSeconds);
  for (const field of ["openApi", "runLimits", "temperature", "maxOutputTokens", "dataCollection", "queue", "mounts", "computer", "networking", "workflows", "humanInput", "decide", "idleCompaction"]) {
    if (spec[field] !== undefined && spec[field] !== null) dropped.push(field);
  }
  if (spec.delegate && typeof spec.delegate === "object") dropped.push("delegate.agents");
  return { config, model, dropped };
}

/** What migrating `record` would create. Pure apart from hashing; the admin dry-run returns it as is. */
export function planV1Migration(record: V1ExportTenant, env: Env): Promise<V1MigrationPlan> {
  return runLegacy(planV1MigrationEffect(record, env));
}

export const planV1MigrationEffect = Effect.fn("V1Migration.plan")(function*(record: V1ExportTenant, env: Env) {
  const secrets: string[] = [];
  const plan: V1MigrationPlan = {
    v1Tenant: record.v1Tenant,
    status: record.status,
    credit: { paidUsd: 0, grantUsd: 0, withheld: null },
    definitions: [], agents: [], schedules: [], webhooksToRecreate: [],
    channelsToRecreate: [], secretsToReenter: secrets,
    providerKeys: [...new Set(record.providerKeys.map(key => key.provider))].sort(),
  };
  if (record.status !== "eligible") return plan;

  const paid = record.credit.paidRemainingUsd;
  const withheld = record.identity.billing !== "prepaid" ? "unbilled_v1_account" : record.credit.disputed && paid > 0 ? "open_payment_dispute" : null;
  plan.credit = { paidUsd: withheld ? 0 : Math.max(0, paid), grantUsd: withheld === "unbilled_v1_account" ? 0 : Math.max(0, record.credit.freeRemainingUsd), withheld };

  const channelDefinitions = new Set(record.channels.map(channel => channel.definition).filter(Boolean));
  const slugs = new Map<string, string>();
  const taken = new Set<string>();
  for (const definition of [...record.definitions].sort((a, b) => a.name.localeCompare(b.name))) {
    if (definition.spec.channel || channelDefinitions.has(definition.id)) continue;
    let slug = v1DefinitionSlug(definition.name);
    if (taken.has(slug)) slug = `${slug}-${yield* digest(definition.id, 6)}`;
    taken.add(slug);
    slugs.set(definition.id, slug);
    const { config, model, dropped } = translateConfig(definition.spec, `definition ${slug}`, env, secrets);
    const modelNeedsChoosing = model.kind === "unmappable" ? model.v1Model : null;
    if (modelNeedsChoosing) config.modelNeedsChoosing = modelNeedsChoosing;
    plan.definitions.push({ slug, v1Id: definition.id, config, modelNeedsChoosing, dropped });
  }

  const byV1Agent = new Map<string, string>();
  for (const agent of [...record.agents].sort((a, b) => a.id.localeCompare(b.id))) {
    const key = (agent.key ?? agent.id).trim();
    byV1Agent.set(agent.id, key);
    if (agent.type !== "general") {
      plan.agents.push({ key, v1Id: agent.id, input: null, definition: null, waitingForModel: null, skipped: `type:${agent.type}` });
      continue;
    }
    const definition = agent.definition ? slugs.get(agent.definition) ?? null : null;
    const parent = definition ? plan.definitions.find(d => d.slug === definition) : undefined;
    const spec = { ...agent.config };
    if (typeof spec.systemPromptAppend === "string" && spec.systemPromptAppend.trim()) {
      const base = typeof spec.systemPrompt === "string" ? spec.systemPrompt : parent?.config.instructions ?? "";
      spec.systemPrompt = base ? `${base}\n\n${spec.systemPromptAppend}` : spec.systemPromptAppend;
    }
    const { config, model } = translateConfig(spec, `agent ${key}`, env, secrets);
    const inherited = spec.model === undefined && parent;
    const waitingForModel = model.kind === "unmappable" ? model.v1Model : inherited && parent.modelNeedsChoosing ? parent.modelNeedsChoosing : null;
    if (parent && !config.builtins && parent.config.builtins) config.builtins = parent.config.builtins;
    if (parent && !config.mcpServers && parent.config.mcpServers) config.mcpServers = parent.config.mcpServers;
    plan.agents.push({
      key, v1Id: agent.id, definition,
      input: waitingForModel ? null : { ...config, ...(definition ? { definition } : {}) },
      waitingForModel, skipped: null,
    });
  }

  for (const schedule of record.schedules) {
    const agentKey = byV1Agent.get(schedule.agent);
    const id = `sch_v1${yield* digest(`${record.v1Tenant}:${schedule.id}`, 12)}`;
    const planned = agentKey ? plan.agents.find(a => a.key === agentKey && a.input) : undefined;
    const cron = schedule.cron && typeof schedule.cron === "object" ? (schedule.cron as Record<string, unknown>) : null;
    const cronExpr = cron ? [cron.expression, cron.expr, cron.cron].find((v): v is string => typeof v === "string") : undefined;
    const timeZone = cron ? [cron.timeZone, cron.tz].find((v): v is string => typeof v === "string") : undefined;
    const skipped = !planned ? "agent_not_migrated"
      : schedule.has_code ? "code_schedule"
      : schedule.has_calendar || schedule.has_email ? "calendar_or_email_schedule"
      : !schedule.text?.trim() ? "no_prompt"
      : !schedule.every_seconds && !cronExpr ? "no_interval" : null;
    plan.schedules.push({
      id, agentKey: agentKey ?? schedule.agent, skipped,
      body: skipped ? null : { id, prompt: schedule.text!, ...(schedule.every_seconds ? { intervalSeconds: schedule.every_seconds } : { cronExpr, ...(timeZone ? { timeZone } : {}) }) },
    });
  }

  plan.channelsToRecreate = record.channels.map(channel => ({ name: channel.name ?? channel.id, type: channel.type }));
  plan.webhooksToRecreate = record.webhooks.map(webhook => ({ host: URL.parse(webhook.url)?.host ?? "unknown host", events: webhook.events }));
  return plan;
});

/** Excluded and previously migrated accounts cannot receive another self-serve grant at sign-in. */
export function v1MatchesExcluded(matches: V1Match[]): boolean {
  return matches.some(match => match.status === "excluded" || match.status === "premigrated");
}

/**
 * The v2 console identity keys an operator may link to a v1 account before its owner signs in: the stable provider
 * ids, and emails Google verified for it. A v1 email typed at a password signup was never verified, so it only ever
 * matches at sign-in, against an email the provider verifies then.
 */
export function v1ProactiveIdentityKeys(record: V1ExportTenant): string[] {
  return [
    ...(record.identity.googleSub ? [`google:${record.identity.googleSub}`] : []),
    ...(record.identity.githubId ? [`github:${record.identity.githubId}`] : []),
    ...record.identity.emails.filter(e => e.source === "google").map(e => `email:${e.email.toLowerCase()}`),
  ];
}
