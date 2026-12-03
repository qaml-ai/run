import * as Schema from "effect/Schema";
import { AgentLatestRunSchema, AgentListSchema, AgentPageSchema, AgentSummarySchema } from "./agents";
import { ProviderEntrySchema } from "./providers";
import { AgentUsageSchema, UsageByAgentResponseSchema, UsageDaySchema, UsageResponseSchema, UsageTotalsSchema } from "./usage";
import { request, useConsoleApi, type RequestOptions } from "./effect-runtime";

export { ApiError, pollWhileVisible } from "./effect-runtime";

const { Array: List, Boolean, Literals, NullOr, Number, optionalKey, String, Struct } = Schema;

// Schema fields are readonly by default. The console's public payload types are mutable.
type Mutable<T> = { -readonly [K in keyof T]: Mutable<T[K]> };

/** Base prefix proxied by camelrun-v2-ingress to camelrun-v2-prod (/v2/*) using the HttpOnly console session cookie. */
export const V2_API_BASE = "/console/v2";

export function v2Path(path: string): string {
  if (path.startsWith("/console/")) return path;
  if (path.startsWith("/v2/")) return `/console${path}`;
  if (path === "/v2") return V2_API_BASE;
  return `${V2_API_BASE}${path.startsWith("/") ? path : `/${path}`}`;
}

type ApiOptions = Pick<RequestOptions, "method" | "body" | "headers" | "signal">;

export async function api<T = any>(path: string, init: ApiOptions = {}): Promise<T> {
  const target = v2Path(path);
  const method = init.method ?? (init.body === undefined ? "GET" : "POST");
  return (await request(target, init, responseSchema<T>(target, method))).value;
}

export function useApi<T>(path: string | undefined, intervalMs?: number) {
  const target = path ? v2Path(path) : undefined;
  return useConsoleApi<T>(target, intervalMs, target ? responseSchema<T>(target, "GET") : undefined);
}

// ---- CamelRun v2 API types ----

const MeSchema = Struct({
  tenantId: String,
  tenant: String,
  name: String,
  balanceUsd: Number,
  starterCreditUsd: optionalKey(Number),
  starterCreditModel: optionalKey(String),
  /** What an agent that follows the default runs on now: the account default, else the platform's. */
  defaultModel: optionalKey(String),
  /** The account default as set (null: the platform default); missing from older servers. */
  accountDefaultModel: optionalKey(NullOr(String)),
  platformDefaultModel: optionalKey(String),
  tier: String,
  busyAgents: Struct({ active: Number, limit: Number }),
  email: optionalKey(String),
  login: optionalKey(String),
  signIn: optionalKey(Literals(["github", "google", "password"])),
});
export interface Me extends Mutable<typeof MeSchema.Type> {}

export const accountLabel = (tenant: string) => (/^tnt_[0-9a-f]{16}$/.test(tenant) ? undefined : tenant);

/** Use the canonical origin for the public alias and the console origin on other hosts. */
export function canonicalApiOrigin(): string {
  if (typeof location === "undefined" || location.hostname === "agents.camelai.dev") return "https://run.camelai.com";
  return location.origin;
}

const ApiTokenSchema = Struct({
  id: String, name: String, prefix: String, scopes: List(String),
  current: optionalKey(Boolean), createdAt: Number, lastUsedAt: NullOr(Number),
});
export interface ApiToken extends Mutable<typeof ApiTokenSchema.Type> {}

export interface ProviderEntry extends Mutable<typeof ProviderEntrySchema.Type> {}

const UnavailableReason = Literals([
  "no_tenant_key", "platform_key_missing", "scope_excludes_platform", "unpriced", "not_offered_by_provider",
  "batch_only", "retired", "model_retired", "context_unknown",
]);
const ModelCostSchema = Struct({ input: Number, output: Number });
const ModelSchema = Struct({
  id: String,
  provider: String,
  modelId: String,
  reasoning: optionalKey(Boolean),
  maxTokens: optionalKey(NullOr(Number)),
  input: List(String),
  /** Null for a tenant's own model alias, which camelRun does not bill. */
  cost: NullOr(ModelCostSchema),
  available: Boolean,
  /** Set when `available` is false; see GET /v2/models?include=unavailable. */
  unavailableReason: optionalKey(UnavailableReason),
  /** With `model_retired`: the model to move to (camelRun never switches to it for you). */
  replacement: optionalKey(String),
  /** With `model_retired`: the day the provider retired it (YYYY-MM-DD). */
  retiredOn: optionalKey(String),
});
export interface Model extends Mutable<typeof ModelSchema.Type> {}

export type BuiltinSuite =
  | "files"
  | "images"
  | "bash"
  | "codemode"
  | "delegate"
  | "workflows"
  | "web_search"
  | "web_fetch"
  | "human"
  | "skills";

export interface CustomToolSpec {
  name: string;
  description?: string;
  parameters?: Record<string, unknown>;
  url?: string;
  headers?: Record<string, string>;
  requiresApproval?: boolean;
}

export interface McpServerSpec {
  name: string;
  url: string;
  headers?: Record<string, string>;
  auth?: { type: "runtime" };
  audience?: string;
  allowTools?: string[];
}

/** An agent's latest run as the list reports it: its state, when it got there, and for a failure the error's code. */
export interface AgentLatestRun extends Mutable<typeof AgentLatestRunSchema.Type> {}

export interface AgentSummary extends Mutable<typeof AgentSummarySchema.Type> {}

const AccountSettingsSchema = Struct({
  /** The account default; null follows the platform default. */
  defaultModel: NullOr(String),
  platformDefaultModel: String,
  /** What an agent that follows the default runs on now. */
  effectiveDefaultModel: String,
  /** False when the default can't run now (a key removed, a model retired); missing if it couldn't be checked. */
  defaultModelAvailable: optionalKey(Boolean),
  /** `starter_credit_only`: the account has only starter credit, which pays for another model, and no key of its own. */
  defaultModelUnavailableReason: optionalKey(Schema.Union([UnavailableReason, Schema.Literal("starter_credit_only")])),
  /** Set while the account has only starter credit: the one model it pays for. */
  starterCreditModel: optionalKey(String),
  /** Every agent of the account, counted on the server (no cap): following the default, or with a model of its own. */
  agents: optionalKey(Struct({ followDefault: Number, ownModel: Number, ownModelInKeySet: Number })),
  /** Get started skipped or finished on the account, `null` when neither. Absent on an older server. */
  setup: optionalKey(NullOr(Literals(["skipped", "done"]))),
  /** First run started with an API key or agent token (ms); `null`: none since it was recorded. Absent on an older server. */
  firstApiKeyRunAt: optionalKey(NullOr(Number)),
});
/** `GET` and `PATCH /v2/settings` (V2-L15). Older servers answer 503 `settings_unavailable`. */
export interface AccountSettings extends Mutable<typeof AccountSettingsSchema.Type> {}

/** `GET /v2/agents?limit=&cursor=&order=id`: one page of every agent, walked to the end with `nextCursor`. */
export interface AgentPage extends Mutable<typeof AgentPageSchema.Type> {}

/** `GET /v2/agents`. `failures24h` counts every agent, not only the 200 listed; missing from older servers. */
export interface AgentList extends Mutable<typeof AgentListSchema.Type> {}

export type RunStatus = "queued" | "running" | "input_required" | "completed" | "failed" | "cancelled";

export interface RunUsage {
  inputTokens: number;
  outputTokens: number;
  costUsd: number;
  vmMs: number;
}

export interface PendingInputView {
  id: string;
  runId: string;
  toolCallId: string;
  kind: "approval" | "question";
  prompt: Record<string, unknown>;
  status: "pending" | "answered" | "denied" | "expired";
  expiresAt: number;
}

export interface RunRecord {
  id: string;
  agentId: string;
  actor?: string;
  idempotencyKey: string | null;
  startedAt: number;
  endedAt?: number;
  status: RunStatus;
  text: string;
  output: unknown;
  batchedInto: string | null;
  inputs: PendingInputView[];
  toolCalls: { id: string; name: string; ok: boolean }[];
  filesChanged: string[];
  usage: RunUsage;
  error: { code: string; message: string } | null;
}

export interface AgentDetail {
  id: string;
  key: string;
  tenantId: string;
  model: string;
  keyScope?: string | null;
  instructions: string;
  definition?: string | null;
  tools: CustomToolSpec[];
  mcpServers: McpServerSpec[];
  builtins: BuiltinSuite[];
  /** Only these tools of the enabled suites (absent: every tool). */
  builtinTools?: string[];
  /** Tools that wait for a person's approval before they run. */
  approvalRequired?: string[];
  /** The hosts the sandbox can reach (absent: unrestricted). */
  network?: NetworkPolicy;
  /** Read-only parts of the workspace (absent: writable). */
  workspace?: WorkspaceAccess;
  /** Packages and setup the sandbox is built with (absent: the bare image). */
  sandbox?: Record<string, unknown>;
  /** Skills the agent can load, by slug (`/v2/skills`). */
  skills?: string[];
  queue: { mode: "each" | "batch"; windowMs: number };
  repoId: string | null;
  lineage: string | null;
  branch: string;
  spendLimitUsd: number;
  idleTtlSeconds: number;
  dreaming: { enabled: boolean; idleSeconds: number };
  status: "running" | "idle";
  activeRunId: string | null;
  messageCount: number;
  lastRun: RunRecord | null;
  createdAt: number;
  updatedAt: number;
}

export interface StoredMessage {
  seq: number;
  runId: string | null;
  role: "system" | "user" | "assistant" | "tool";
  content: {
    text?: string;
    files?: { path: string; commit: string; contentType: string; size?: number }[];
    toolCalls?: { id: string; name: string; argumentsJson?: string; args?: Record<string, unknown> }[];
    toolCallId?: string;
    toolName?: string;
    isError?: boolean;
    meta?: Record<string, unknown>;
  };
  tokensEst: number;
  createdAt: number;
}

export interface AgentEventRecord {
  seq: number;
  runId: string | null;
  type: string;
  data: Record<string, unknown>;
  createdAt: number;
}

export interface ScheduleRecord {
  id: string;
  intervalSeconds: number | null;
  cronExpr: string | null;
  /** The IANA zone a cron schedule runs in; absent means UTC. */
  timeZone?: string;
  prompt: string;
  nextDueAt: number;
  enabled: boolean;
}

export interface NetworkPolicy {
  allowedHosts: string[];
  packageManagers?: boolean;
}

export interface WorkspaceAccess {
  readOnly?: boolean;
  readOnlyPaths?: string[];
  sessionDir?: boolean;
}

export interface DefinitionConfig {
  model?: string;
  /** Migrated from camelRun v1 with a model v2 doesn't offer (the v1 id); saving with a model clears it. */
  modelNeedsChoosing?: string;
  keyScope?: string | null;
  instructions?: string;
  builtins?: BuiltinSuite[];
  builtinTools?: string[] | null;
  approvalRequired?: string[];
  network?: NetworkPolicy | null;
  workspace?: WorkspaceAccess | null;
  sandbox?: Record<string, unknown> | null;
  skills?: string[];
  mcpServers?: McpServerSpec[];
  tools?: CustomToolSpec[];
  spendLimitUsd?: number;
  idleTtlSeconds?: number;
  dreaming?: { enabled: boolean; idleSeconds: number };
}

export interface Definition {
  slug: string;
  config: DefinitionConfig;
  createdAt: number;
  updatedAt: number;
}

export interface RepoRecord {
  repoId: string;
  name: string;
  lineage: string;
  defaultRef: string;
  commit: string;
  createdAt: number;
  refs?: { name: string; commit: string; tree: string; updatedAt: number }[];
}

export interface RepoLsEntry {
  path: string;
  type: "file" | "dir" | "symlink";
  size: number;
  mode: number;
  hash: string;
}

export interface RepoReadResult {
  commit: string;
  path: string;
  size: number;
  mode: number;
  binary: boolean;
  content: string | null;
  base64: string | null;
}

export interface RepoCommit {
  commit: string;
  tree: string;
  parents: string[];
  author: string;
  message: string;
  createdAt: number;
}

/** How an HTTP channel checks requests that come without an API key; set through the API. */
export interface ChannelWebhookSettings {
  signatureType?: "hmac-sha256" | "token";
  signatureHeader?: string;
  signaturePrefix?: string;
  signatureEncoding?: "hex" | "base64";
  promptPrefix?: string;
  sender?: string;
  idHeader?: string;
  conversationKey?: string;
}

export type ChannelAdapter = "telegram" | "slack" | "email" | "http";
export type ChannelScope = "thread" | "chat" | "user" | "shared" | "key";
export type ChannelAccessMode = "owner" | "allowlist" | "workspace" | "anyone";
export type ChannelStatus = "active" | "pending_credentials" | "disabled";

export interface ChannelLimits {
  perSenderPerMinute: number;
  perSenderPerDay: number;
  perChannelPerDay: number;
  proactivePerDay: number;
}

export interface Channel {
  id: string;
  /** The stored kind: telegram, slack, email or http (legacy rows: slack, email or http with no `adapter`). */
  kind: string;
  name: string;
  definition: string | null;
  outboundUrl: string | null;
  webhookSettings?: ChannelWebhookSettings;
  createdAt: number;
  adapter?: ChannelAdapter;
  scope?: ChannelScope;
  keyTemplate?: string;
  access?: { mode: ChannelAccessMode; allow: string[]; approvers: string[]; owner?: string };
  limits?: ChannelLimits;
  settings?: Record<string, unknown>;
  account?: Record<string, string>;
  status?: ChannelStatus;
  statusReason?: string;
  /** Masked: the last characters only, never the values. */
  credentials?: Record<string, string>;
  webhookUrl: string;
  installUrl?: string;
  pairUrl?: string | null;
  pairingCode?: string;
  pairingExpiresAt?: number;
  address?: string;
  legacy?: true;
  deprecation?: string;
}

export interface ChannelSummary {
  owner: string | null;
  paired: boolean;
  pairing: { expiresAt: number } | null;
  conversations: number;
  uncertain: number;
  failed: number;
  pending: number;
}

export interface ChannelPairing {
  code: string;
  expiresAt: number;
  pairUrl: string | null;
}

export interface ChannelEvent {
  id: number;
  at: number;
  type: string;
  eventId: string | null;
  conversation: string | null;
  outcome: string | null;
  detail: string | null;
}

export interface ChannelUndeliveredPart {
  id: number;
  conversation: string | null;
  runId: string | null;
  state: "uncertain" | "failed";
  attempts: number;
  error: string | null;
  createdAt: number;
}

export interface ChannelTestResult {
  reply: string;
  status: RunStatus;
  ms: number;
  runId: string;
  agentKey?: string;
  agentId?: string;
  /** The run record's cost: final once the run ended, so far at input_required. Absent (an older Worker): unknown. */
  costUsd?: number;
}

/** A legacy row (slack-webhook, email-webhook, or an http channel made without adapter fields). */
export const isLegacyChannel = (channel: Channel) => channel.legacy === true || !channel.adapter;

/** The scopes each kind offers, its default first. */
export const CHANNEL_SCOPES: Record<ChannelAdapter, ChannelScope[]> = {
  telegram: ["thread", "chat", "user", "shared"],
  slack: ["thread", "chat", "user", "shared"],
  email: ["thread", "user", "shared"],
  http: ["thread", "user", "shared"],
};

/** Who may write to each kind; http has no access settings (the tenant's own server is its only sender). */
export const CHANNEL_ACCESS: Record<ChannelAdapter, ChannelAccessMode[]> = {
  telegram: ["owner", "allowlist", "anyone"],
  slack: ["owner", "allowlist", "workspace", "anyone"],
  email: ["owner", "allowlist", "workspace", "anyone"],
  http: [],
};

/** One attempt to deliver an event to a webhook. `error` is a fixed code: `http_<status>`, `timeout`, `redirect`, `invalid_webhook_url` or `network`. */
export interface WebhookDelivery {
  at: number;
  eventId: string;
  eventType: string;
  ok: boolean;
  status: number | null;
  error: string | null;
  attempt: number;
  durationMs: number;
}

export interface Webhook {
  id: string;
  url: string;
  events: string[];
  enabled: boolean;
  createdAt: number;
  /** The latest attempt, or null before the first. Missing while the account's data is on code from before delivery status. */
  lastDelivery?: WebhookDelivery | null;
  lastSuccessAt?: number | null;
  /** Failed attempts since the last success, retries included. */
  consecutiveFailures?: number;
}

export interface UsageDay extends Mutable<typeof UsageDaySchema.Type> {}

export interface UsageResponse extends Mutable<typeof UsageResponseSchema.Type> {}

/** Spend and calls summed over a range (`GET /v2/usage?by=agent`). */
export interface UsageTotals extends Mutable<typeof UsageTotalsSchema.Type> {}

export interface AgentUsage extends Mutable<typeof AgentUsageSchema.Type> {}

export interface UsageByAgentResponse extends Mutable<typeof UsageByAgentResponseSchema.Type> {}

const LedgerEntrySchema = Struct({
  id: String, refId: String, amountUsd: Number, kind: String, note: NullOr(String), createdAt: Number,
});
export interface LedgerEntry extends Mutable<typeof LedgerEntrySchema.Type> {}

const MonthlyCapControlSchema = Struct({
  /** False when camelRun manages the account's billing (internal billing): the cap is read-only. */
  selfServe: Boolean,
  minUsd: Number,
  maxUsd: Number,
});
export interface MonthlyCapControl extends Mutable<typeof MonthlyCapControlSchema.Type> {}

const AutoTopUpOffReasonSchema = Literals([
  "turned_off", "declined", "authentication_required", "expired_card", "charge_failed", "unconfirmed",
  "card_removed", "cap_removed", "refunded", "disputed", "suspended",
]);
export type AutoTopUpOffReason = typeof AutoTopUpOffReasonSchema.Type;

const AutoTopUpSchema = Struct({
  enabled: Boolean,
  thresholdUsd: Number,
  /** Credit each top-up adds; the charge adds the 5.5% processing fee. */
  amountUsd: Number,
  card: NullOr(Struct({ brand: String, last4: String })),
  /** Why it's off; null when on, or never turned on. */
  offReason: NullOr(AutoTopUpOffReasonSchema),
  /** Off after a disputed charge until support unlocks it. */
  locked: Boolean,
  /** A charge in flight, or one Stripe hasn't confirmed yet (turning on waits for it). */
  pending: NullOr(Literals(["charging", "unconfirmed"])),
  /** On, but this month's spend reached the monthly cap, so it isn't charging. */
  capReached: Boolean,
  /** Changes with every change to it; turning on sends the one on screen, so a stale page can't turn it back on. */
  revision: Number,
});
/** GET /v2/billing's `autoTopUp`: one saved card, charged once when credit falls below `thresholdUsd`. */
export interface AutoTopUp extends Mutable<typeof AutoTopUpSchema.Type> {}

const BillingUsageSchema = Struct({
  day: String, model: String, runsCount: Number, inputTokens: Number, outputTokens: Number, vmMs: Number, costUsd: Number,
});
const BillingSchema = Struct({
  balanceUsd: Number,
  starterCreditUsd: optionalKey(Number),
  starterCreditModel: optionalKey(String),
  defaultModel: optionalKey(String),
  /** Free credit that pays only for agents on the account's own model key; absent when the account has none. */
  infraCreditUsd: optionalKey(Number),
  monthlyCapUsd: Number,
  monthSpendUsd: optionalKey(Number),
  tier: optionalKey(String),
  rateLimitRpm: optionalKey(Number),
  busyAgents: Struct({ busy: Number, limit: NullOr(Number) }),
  usage: List(BillingUsageSchema),
  recent: optionalKey(List(LedgerEntrySchema)),
  /** The self-serve monthly cap; missing from older servers. */
  monthlyCapControl: optionalKey(MonthlyCapControlSchema),
  /** Present only where auto top-up is available (the server flag is on and the account's object runs the new code). */
  autoTopUp: optionalKey(AutoTopUpSchema),
});
export interface Billing extends Mutable<typeof BillingSchema.Type> {}

// The Worker includes metadata beyond the fields used by the console.
const excessFields = Schema.Record(String, Schema.Unknown);
const withExtras = <S extends Schema.StructWithRest.Objects>(schema: S) =>
  Schema.StructWithRest(schema, [excessFields]);

const SettingsResponseSchema = withExtras(AccountSettingsSchema);
const AgentPageResponseSchema = withExtras(AgentPageSchema);
const AgentListResponseSchema = withExtras(AgentListSchema);
const BillingResponseSchema = withExtras(Struct({
  ...BillingSchema.fields,
  usage: List(withExtras(BillingUsageSchema)),
  recent: optionalKey(List(withExtras(LedgerEntrySchema))),
}));
const ModelsSchema = List(withExtras(Struct({ ...ModelSchema.fields, cost: NullOr(withExtras(ModelCostSchema)) })));
const ProvidersSchema = withExtras(Struct({ providers: List(withExtras(ProviderEntrySchema)) }));
const TokensSchema = Struct({ tokens: List(ApiTokenSchema) });
const usageDays = List(withExtras(UsageDaySchema));
const UsageReadSchema = Struct({ days: usageDays });
const UsageByAgentReadSchema = Struct({ ...UsageByAgentResponseSchema.fields, days: usageDays });

function responseSchema<T>(target: string, method: string): Schema.Decoder<T> | undefined {
  return knownResponseSchema(target, method) as Schema.Decoder<T> | undefined;
}

function knownResponseSchema(target: string, method: string): Schema.Decoder<unknown> | undefined {
  const [path, query] = target.split("?", 2);
  if (path === `${V2_API_BASE}/settings` && (method === "GET" || method === "PATCH")) return SettingsResponseSchema;
  if (method !== "GET") return;
  switch (path) {
    case `${V2_API_BASE}/me`: return MeSchema;
    case `${V2_API_BASE}/billing`: return BillingResponseSchema;
    case `${V2_API_BASE}/agents`: {
      const params = new URLSearchParams(query);
      return params.has("limit") || params.has("cursor") ? AgentPageResponseSchema : AgentListResponseSchema;
    }
    case `${V2_API_BASE}/usage`:
      return new URLSearchParams(query).get("by") === "agent" ? UsageByAgentReadSchema : UsageReadSchema;
    case `${V2_API_BASE}/models`: return ModelsSchema;
    case `${V2_API_BASE}/providers`: return ProvidersSchema;
    case `${V2_API_BASE}/tokens`: return TokensSchema;
  }
  if (/^\/console\/v2\/key-scopes\/[^/]+\/providers$/.test(path)) return ProvidersSchema;
}

// ---- Formatting ----
// Everything else is in "@/lib/format".

export const formatBytes = (value: number) => {
  const units = ["B", "KB", "MB", "GB"];
  let index = 0;
  let size = value;
  for (; size >= 1024 && index < units.length - 1; index++) size /= 1024;
  return `${index ? size.toFixed(1) : size} ${units[index]}`;
};
