// Pure half of the v1 -> v2 account migration: export shapes, identity matching, model mapping and the plan of what
// a claim creates. No Durable Object or binding access, so it is unit-tested directly. See worker/src/v1-migration.ts.

import { sha256Hex } from "./crypto.ts";
import { assertSafeWebhookUrl } from "./lib/webhook-url.ts";
import { lookupCatalogModel } from "./model-catalog-data.ts";
import type { AgentUpsertInput, BuiltinSuite, Env, McpServerSpec } from "./types.ts";

export const V1_EXPORT_PREFIX = "ops/v1-export/";
export const V1_EXPORT_INDEX_KEY = `${V1_EXPORT_PREFIX}index.json`;
/** All unused v1 free grants migrated into one v2 tenant together stay within this (approved 2026-12-01). */
export const V1_GRANT_CAP_USD = 5;

// ---- Export shapes (written by the one-time export; see docs/V1_MIGRATION.md) ----

export type V1TenantStatus = "eligible" | "excluded" | "premigrated" | "operator";

export interface V1ExportIndex {
  version: 1;
  exportedAt: number;
  sourceSnapshot: string;
  /** `google:<sub>`, `v1_tenant:<u-id>`, `github:<id>`, `github_login:<login>`, `email:<lowercased>` -> v1 tenants. */
  keys: Record<string, string[]>;
  tenants: Record<string, { status: V1TenantStatus; premigratedTo?: string; staff?: boolean; paidUsd: number; freeUsd: number }>;
}

type V1Model = string | { provider?: string; id?: string } | null | undefined;

export interface V1ExportTenant {
  version: 1;
  v1Tenant: string;
  status: V1TenantStatus;
  excludedReason?: string;
  premigratedTo?: string;
  staff?: boolean;
  identity: {
    signIn: string; githubLogin: string | null; githubId: string | null; googleSub: string | null; createdAt: number; billing: string;
    /** `google`: verified by Google at v1 sign-in; `password_signup`: typed at a v1 email signup, never verified. */
    emails: Array<{ email: string; source: "google" | "password_signup" }>;
  };
  identityKeys: string[];
  credit: { paidRemainingUsd: number; freeRemainingUsd: number; disputed: boolean; ledgerMatchesBalance: boolean };
  definitions: Array<{ id: string; name: string; revision: number; spec: Record<string, unknown> }>;
  agents: Array<{ id: string; key: string | null; name: string | null; type: string; definition: string | null; config: Record<string, unknown> }>;
  schedules: Array<{ id: string; agent: string; text: string | null; has_code: boolean; every_seconds: number | null; cron: unknown; has_calendar: boolean; has_email: boolean }>;
  channels: Array<{ id: string; type: string; name: string | null; definition: string | null; has_secret: boolean }>;
  webhooks: Array<{ id: string; url: string; events: string[] }>;
  triggers: number;
  providerKeys: Array<{ provider: string }>;
}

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
export async function v1IdentityKeys(identity: V1SignInIdentity): Promise<string[]> {
  const keys: string[] = [];
  if (identity.provider === "google") {
    keys.push(`google:${identity.externalId}`);
    keys.push(`v1_tenant:u-${(await sha256Hex(`google:${identity.externalId}`)).slice(0, 16)}`);
  } else {
    keys.push(`github:${identity.externalId}`);
  }
  for (const email of identity.verifiedEmails) {
    const normalized = email.trim().toLowerCase();
    if (normalized) keys.push(`email:${normalized}`);
  }
  return [...new Set(keys)];
}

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

/** A v1 model maps only to the same provider and model id in the v2 catalog (v1 `google/` is v2 `gemini/`). */
export function mapV1Model(raw: V1Model): V1ModelMapping {
  const id = typeof raw === "string" ? raw.trim() : raw && typeof raw === "object" && raw.provider && raw.id ? `${raw.provider}/${raw.id}` : "";
  if (!id || id === "camelrun/default") return { kind: "platform_default" };
  const lower = id.toLowerCase();
  const candidates = [lower, ...(lower.startsWith("google/") ? [`gemini/${lower.slice("google/".length)}`] : [])];
  for (const candidate of candidates) {
    const entry = lookupCatalogModel(candidate);
    if (entry && entry.id.toLowerCase() === candidate) return { kind: "mapped", model: entry.id };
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
const V2_WEBHOOK_EVENTS: Record<string, string> = {
  "run.completed": "run.completed",
  "run.failed": "run.failed",
  "run.cancelled": "run.cancelled",
  "run.input_required": "run.input_required",
  "input.requested": "run.input_required",
};

export function v1DefinitionSlug(name: string): string {
  const slug = name.trim().toLowerCase().replace(/[^a-z0-9._-]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 80);
  return slug || "v1-definition";
}

async function digest(value: string, length = 16): Promise<string> {
  return (await sha256Hex(value)).slice(0, length);
}

export interface V1PlannedDefinition { slug: string; v1Id: string; config: AgentUpsertInput; modelNeedsChoosing: string | null; dropped: string[] }
export interface V1PlannedAgent { key: string; v1Id: string; input: AgentUpsertInput | null; definition: string | null; waitingForModel: string | null; skipped: string | null }
export interface V1PlannedSchedule { id: string; agentKey: string; body: { id: string; prompt: string; intervalSeconds?: number; cronExpr?: string; timeZone?: string } | null; skipped: string | null }
export interface V1PlannedWebhook { id: string; url: string; events: string[] | null; skipped: string | null }

export interface V1MigrationPlan {
  v1Tenant: string;
  status: V1TenantStatus;
  credit: { paidUsd: number; grantUsd: number; withheld: string | null };
  definitions: V1PlannedDefinition[];
  agents: V1PlannedAgent[];
  schedules: V1PlannedSchedule[];
  webhooks: V1PlannedWebhook[];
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
export async function planV1Migration(record: V1ExportTenant, env: Env): Promise<V1MigrationPlan> {
  const secrets: string[] = [];
  const plan: V1MigrationPlan = {
    v1Tenant: record.v1Tenant,
    status: record.status,
    credit: { paidUsd: 0, grantUsd: 0, withheld: null },
    definitions: [], agents: [], schedules: [], webhooks: [],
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
    if (taken.has(slug)) slug = `${slug}-${await digest(definition.id, 6)}`;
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
    const id = `sch_v1${await digest(`${record.v1Tenant}:${schedule.id}`, 12)}`;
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

  for (const webhook of record.webhooks) {
    const id = `wh_v1${await digest(`${record.v1Tenant}:${webhook.id}`, 12)}`;
    const events = [...new Set(webhook.events.map(event => V2_WEBHOOK_EVENTS[event]).filter((e): e is string => Boolean(e)))];
    let skipped: string | null = events.length ? null : "no_v2_events";
    try { assertSafeWebhookUrl(webhook.url, env); } catch { skipped = "unsafe_url"; }
    plan.webhooks.push({ id, url: webhook.url, events: skipped ? null : events, skipped });
    if (!skipped) secrets.push(`Webhook ${new URL(webhook.url).host} (new signing secret)`);
  }

  plan.channelsToRecreate = record.channels.map(channel => ({ name: channel.name ?? channel.id, type: channel.type }));
  return plan;
}

/** True when a sign-in matches an excluded v1 account: a new tenant for it gets no starter or infra grant. */
export function v1MatchesExcluded(matches: V1Match[]): boolean {
  return matches.some(match => match.status === "excluded");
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
