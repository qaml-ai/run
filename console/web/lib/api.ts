import { useCallback, useEffect, useRef, useState } from "react";
import { isUpdatingCode } from "../../../v2/shared/updating";
import { accountSignal, pendingAccountCheck, sessionChanged } from "./account-session";
import { withUpdateRetry, waitingForUpdate } from "./updating";

export interface WebProviders { enabled?: boolean; order?: ("context" | "firecrawl")[] }

/** Base prefix proxied by camelrun-v2-ingress to camelrun-v2-prod (/v2/*) using the HttpOnly console session cookie. */
export const V2_API_BASE = "/console/v2";

export function v2Path(path: string): string {
  if (path.startsWith("/console/")) return path;
  if (path.startsWith("/v2/") || path.startsWith("/v3/") || path === "/v3") return `/console${path}`;
  if (path === "/v2") return V2_API_BASE;
  return `${V2_API_BASE}${path.startsWith("/") ? path : `/${path}`}`;
}

export class ApiError extends Error {
  status: number;
  code?: string;
  retryAfter?: number;
  /** Where the server says to go instead (a refused sign-in through a team invite names the invite's page). */
  next?: string;
  starterCreditModel?: string;
  constructor(status: number, message: string, code?: string, retryAfter?: number, next?: string, starterCreditModel?: string) {
    super(message);
    this.status = status;
    this.code = code;
    this.retryAfter = retryAfter;
    this.next = next;
    this.starterCreditModel = starterCreditModel;
  }
}

export function isUpdating(error: unknown): error is { code: string; message: string } {
  // Stored run errors carry code and message without an HTTP status.
  return !!error && typeof error === "object" && "code" in error && "message" in error && typeof error.message === "string"
    && (!("status" in error) || error.status === 503) && isUpdatingCode(error.code, error.message);
}

function sendConsole(target: string, init: RequestInit, original?: AbortSignal | null, manualRetry = false) {
  const send = async () => {
    // The tab may have been hidden and shown again while /me was in flight.
    for (let check = pendingAccountCheck(); check; check = pendingAccountCheck()) await check;
    init.signal?.throwIfAborted();
    return fetch(target, init);
  };
  return manualRetry ? send() : withUpdateRetry(send, init.signal, original);
}

export function fetchConsole(target: string, init: RequestInit) {
  return sendConsole(target, { ...init, signal: accountSignal(init.signal) }, init.signal);
}

export async function api<T = any>(
  path: string,
  init: {
    method?: string; body?: unknown; headers?: Record<string, string>; signal?: AbortSignal; keepalive?: boolean;
    /** Streaming responses share the console's request and error handling. */
    read?: (response: Response) => Promise<T>;
    /** A single-use challenge or a submission that may already have started paid work needs a fresh submit. */
    manualRetry?: boolean;
  } = {},
): Promise<T> {
  const method = init.method ?? (init.body === undefined ? "GET" : "POST");
  const target = v2Path(path);
  const signal = accountSignal(init.signal);
  const response = await sendConsole(target, {
    method,
    credentials: "same-origin",
    signal,
    keepalive: init.keepalive,
    headers: {
      ...(init.body !== undefined ? { "Content-Type": "application/json" } : {}),
      // Required for any cookie-authenticated write; cross-site pages cannot send it.
      ...(method !== "GET" && method !== "HEAD" ? { "X-Agent-Runtime-Console": "1" } : {}),
      ...init.headers,
    },
    body: init.body === undefined ? undefined : JSON.stringify(init.body),
  }, init.signal, init.manualRetry);
  signal?.throwIfAborted();
  if (response.ok && init.read) return init.read(response);
  const text = await response.text();
  signal?.throwIfAborted();
  let value: any = undefined;
  try { value = text ? JSON.parse(text) : undefined; } catch { value = text; }
  if (!response.ok) {
    const errObj = value?.error;
    // A rate limit says when to try again in its body (`retryAfterSeconds`, auth routes) or in Retry-After.
    const delay = errObj?.retryAfterSeconds ?? value?.retryAfterSeconds ?? response.headers.get("Retry-After");
    const retry = Number.isNaN(Number(delay)) ? (Date.parse(delay) - Date.now()) / 1000 : Number(delay);
    const message = typeof errObj === "string"
      ? errObj
      : typeof errObj?.message === "string"
        ? errObj.message
        : `HTTP ${response.status}`;
    const code = typeof errObj?.code === "string"
      ? errObj.code
      : typeof value?.code === "string"
        ? value.code
        : undefined;
    throw new ApiError(
      response.status,
      message,
      code,
      Number.isFinite(retry) && retry > 0 ? retry : undefined,
      typeof value?.next === "string" ? value.next : undefined,
      typeof errObj?.starterCreditModel === "string" ? errObj.starterCreditModel : undefined,
    );
  }
  if (method === "POST" && target.startsWith("/console/auth/")) {
    const action = target.slice("/console/auth/".length);
    if (action === "teams/switch" || action === "logout" || /^invites\/[^/]+\/accept$/.test(action)
      || ((action === "password" || action === "signup") && !value?.pendingVerification)
      || (action === "password/reset" && value?.signedIn !== false)
      || (action === "email/verify" && value?.joined)) sessionChanged();
  }
  return value as T;
}

/**
 * A hidden tab owes at most one poll when it becomes visible again. That catch-up starts the interval over, so the
 * next tick isn't moments later.
 */
export function pollWhileVisible(reload: () => void, ms: number) {
  let skipped = false;
  const tick = () => {
    if (document.visibilityState === "hidden") {
      skipped = true;
    } else {
      skipped = false;
      reload();
    }
  };
  let timer = setInterval(tick, ms);
  const onVisibilityChange = () => {
    if (skipped && document.visibilityState === "visible") {
      skipped = false;
      clearInterval(timer);
      timer = setInterval(tick, ms);
      reload();
    }
  };
  document.addEventListener("visibilitychange", onVisibilityChange);
  return () => {
    clearInterval(timer);
    document.removeEventListener("visibilitychange", onVisibilityChange);
  };
}

export function useApi<T>(path: string | undefined, intervalMs?: number) {
  const [data, setData] = useState<T>();
  const [error, setError] = useState<ApiError>();
  const [loading, setLoading] = useState(!!path);
  // Reads can land out of order (a poll that started before a save, then the save's own reload): a read that started
  // before the last one applied is dropped, so an older answer never replaces a newer one.
  const controller = useRef<AbortController | null>(null);
  const started = useRef(0);
  const applied = useRef(0);
  const reload = useCallback(async () => {
    const signal = controller.current?.signal;
    // Polls must not start fresh retry windows while this read waits for an update.
    if (!path || !signal || signal.aborted || waitingForUpdate(signal)) return;
    const mine = ++started.current;
    try {
      const value = await api<T>(path, { signal });
      if (signal.aborted || mine < applied.current) return;
      applied.current = mine;
      setData(value);
      setError(undefined);
    } catch (caught) {
      if (signal.aborted || mine < applied.current) return;
      applied.current = mine;
      setError(caught instanceof ApiError ? caught : new ApiError(0, String(caught)));
    } finally {
      if (!signal.aborted) setLoading(false);
    }
  }, [path]);
  useEffect(() => {
    const current = controller.current = new AbortController();
    setLoading(!!path);
    void reload();
    const stop = intervalMs && path ? pollWhileVisible(reload, intervalMs) : undefined;
    return () => {
      current.abort();
      stop?.();
    };
  }, [reload, intervalMs, path]);
  return { data, error, loading, reload };
}

// ---- CamelRun v2 API types ----

export interface Me {
  tenantId: string;
  tenant: string;
  name: string;
  balanceUsd: number;
  starterCreditUsd?: number;
  starterCreditModel?: string;
  /** What an agent that follows the default runs on now: the account default, else the platform's. */
  defaultModel?: string;
  /** The account default as set (null: the platform default); missing from older servers. */
  accountDefaultModel?: string | null;
  platformDefaultModel?: string;
  tier: string;
  busyAgents: { active: number; limit: number };
  email?: string;
  login?: string;
  signIn?: "github" | "google" | "password";
  /** Your own account (a person, across teams); missing from servers before teams. */
  accountId?: string;
  /** The team this console session acts in, and your role there; missing from servers before teams. */
  team?: { id: string; name: string; role: "admin" | "member" };
  /** How many teams you belong to; the team switcher shows from two. */
  teamCount?: number;
}

export const accountLabel = (tenant: string) => (/^tnt_[0-9a-f]{16}$/.test(tenant) ? undefined : tenant);

/** Use the canonical origin for the public alias and the console origin on other hosts. */
export function canonicalApiOrigin(): string {
  if (typeof location === "undefined" || location.hostname === "agents.camelai.dev") return "https://run.camelai.com";
  return location.origin;
}

export interface ApiToken {
  id: string;
  name: string;
  prefix: string;
  scopes: string[];
  current?: boolean;
  createdAt: number;
  lastUsedAt: number | null;
  /** Who made it, on servers with teams; null for keys from before (or made by the platform). */
  createdBy?: { accountId: string; name: string | null } | null;
}

export interface ProviderEntry {
  provider: string;
  baseUrl: string | null;
  apiStyle: string | null;
  modelAliases?: Record<string, string>;
  updatedAt: number;
}

export interface Model {
  id: string;
  provider: string;
  modelId: string;
  reasoning?: boolean;
  maxTokens?: number | null;
  input: string[];
  /** Null for a tenant's own model alias or an OpenRouter model (which carries `pricingNote`). */
  cost: { input: number; output: number } | null;
  aliases?: string[];
  pricingNote?: string;
  pricingUrl?: string;
  available: boolean;
  /** Set when `available` is false; see GET /v3/models?include=unavailable. */
  unavailableReason?:
    | "no_tenant_key"
    | "platform_key_missing"
    | "scope_excludes_platform"
    | "unpriced"
    | "not_offered_by_provider"
    | "batch_only"
    | "retired"
    | "model_retired"
    | "context_unknown";
  /** With `model_retired`: the model to move to (camelRun never switches to it for you). */
  replacement?: string;
  /** With `model_retired`: the day the provider retired it (YYYY-MM-DD). */
  retiredOn?: string;
}

export type BuiltinSuite =
  | "files"
  | "images"
  | "bash"
  | "codemode"
  | "delegate"
  | "workflows"
  | "telemetry"
  | "web_search"
  | "web_fetch" | "web_extract" | "web_screenshot"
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

export interface CredentialAttachment {
  credential: string | null;
  env?: string;
  git?: { username: string };
}

export interface McpServerSpec {
  name: string;
  url: string;
  headers?: Record<string, string>;
  auth?: { type: "runtime"; tokenFormat?: "legacy" | "rfc9068" } | { type: "credential"; credential: string };
  audience?: string;
  allowTools?: string[];
}

/** An agent's latest run as the list reports it: its state, when it got there, and for a failure the error's code. */
export interface AgentLatestRun {
  id: string;
  status: "running" | "input_required" | "completed" | "failed" | "cancelled";
  at: number;
  error?: { code: string; providerError?: string };
}

export interface AgentSummary {
  id: string;
  key: string;
  /** `camelrun/default` for an agent that follows the account default. */
  model: string;
  /** The model it runs on now; missing from older servers. */
  effectiveModel?: string;
  /** Its model key set, if any; missing from older servers. */
  keyScope?: string | null;
  repoId: string | null;
  branch: string;
  definition: string | null;
  running?: boolean;
  /** Available on the v3 session index. */
  state?: string;
  handedOff?: boolean;
  createdAt: number;
  updatedAt: number;
  /** Null until the agent reports a run (its next run after the update that added this); missing from older servers. */
  latestRun?: AgentLatestRun | null;
  needsInput?: boolean;
  /** Its failed runs in the last 24 hours. */
  failedRuns24h?: number;
}

export interface RunLimitsConfig {
  /** Per-run cost cap in USD (null = unlimited). */
  maxCostUsd?: number | null;
  /** Cumulative output tokens across the run (null = unlimited). */
  maxOutputTokens?: number | null;
  /** Output tokens per model turn (null = catalog ceiling only). */
  maxTurnOutputTokens?: number | null;
  /** Seconds without provider stream activity (null = disabled). */
  streamIdleTimeoutSeconds?: number | null;
  /** Wall-clock seconds per model stream (null = disabled). */
  maxTurnDurationSeconds?: number | null;
  /** Consecutive identical tool rounds (null = disabled). */
  maxIdenticalToolCalls?: number | null;
}

/** `GET` and `PATCH /v2/settings` (V2-L15). Older servers answer 503 `settings_unavailable`. */
export interface AccountSettings {
  runLimits?: RunLimitsConfig | null;
  /** The account default; null follows the platform default. */
  webProviders?: WebProviders | null;
  defaultModel: string | null;
  platformDefaultModel: string;
  /** What an agent that follows the default runs on now. */
  effectiveDefaultModel: string;
  /** False when the default can't run now (a key removed, a model retired); missing if it couldn't be checked. */
  defaultModelAvailable?: boolean;
  /** `starter_credit_only`: the account has only starter credit, which pays for another model, and no key of its own. */
  defaultModelUnavailableReason?: Model["unavailableReason"] | "starter_credit_only";
  /** Set while the account has only starter credit: the one model it pays for. */
  starterCreditModel?: string;
  /** Every agent of the account, counted on the server (no cap): following the default, or with a model of its own. */
  agents?: { followDefault: number; ownModel: number; ownModelInKeySet: number };
}

/** `GET /v2/agents?limit=&cursor=&order=id`: one page of every agent, walked to the end with `nextCursor`. */
export interface AgentPage {
  agents: AgentSummary[];
  nextCursor?: string;
  total: number;
}

/** `GET /v2/agents`. The counts cover the whole account, beyond the 200 listed. Older servers omit them. */
export interface AgentList {
  agents: AgentSummary[];
  counts?: { total: number; needsInput: number; latestFailed: number };
  failures24h?: { runs: number; agents: number };
}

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

export interface StartRunBody extends RunLimitsConfig {
  prompt: string;
  wait?: boolean;
  spendLimitUsd?: number | null;
  runLimits?: RunLimitsConfig | null;
}

export interface AgentUpsertBody extends DefinitionConfig {
  definition?: string;
}

export interface RunRecord {
  historyAfter?: number;
  runLimits?: RunLimitsConfig | null;
  id: string;
  agentId: string;
  actor?: string;
  idempotencyKey: string | null;
  startedAt: number;
  endedAt?: number;
  status: RunStatus;
  queuedAt?: number;
  queuePosition?: number;
  text: string;
  output: unknown;
  batchedInto: string | null;
  inputs: PendingInputView[];
  toolCalls: { id: string; name: string; ok: boolean }[];
  /** At most 50 paths, package-manager and tool caches left out (see filesChangedCount for all). */
  filesChanged: string[];
  filesChangedCount?: number;
  filesChangedHidden?: number;
  filesChangedTruncated?: boolean;
  usage: RunUsage;
  error: { code: string; message: string } | null;
}

export interface AgentDetail {
  runLimits?: RunLimitsConfig | null;
  id: string;
  key: string;
  tenantId: string;
  model: string;
  keyScope?: string | null;
  instructions: string;
  definition?: string | null;
  tools: CustomToolSpec[];
  mcpServers: McpServerSpec[];
  credentials?: CredentialAttachment[] | null;
  builtins: BuiltinSuite[];
  /** Only these tools of the enabled suites (absent: every tool). */
  webProviders?: WebProviders | null;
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
    toolCalls?: { id: string; name: string; argumentsJson?: string; args?: Record<string, unknown>; nestedCalls?: { id: string }[] }[];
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
  workflow?: { codeRef?: string; budgetUsd?: number };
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
  runLimits?: RunLimitsConfig | null;
  model?: string;
  /** Migrated from camelRun v1 with a model v2 doesn't offer (the v1 id); saving with a model clears it. */
  modelNeedsChoosing?: string;
  keyScope?: string | null;
  instructions?: string;
  builtins?: BuiltinSuite[];
  webProviders?: WebProviders | null;
  builtinTools?: string[] | null;
  approvalRequired?: string[];
  network?: NetworkPolicy | null;
  workspace?: WorkspaceAccess | null;
  sandbox?: Record<string, unknown> | null;
  skills?: string[];
  mcpServers?: McpServerSpec[];
  credentials?: CredentialAttachment[] | null;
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

export interface ChannelSetupStatus {
  manifestVersion?: number;
  installedManifestVersion?: number;
  requiredScopes?: string[];
  grantedScopes?: string[];
  missingScopes?: string[];
  permissionsUnknown?: boolean;
  manifestJson?: string;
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
  setup?: ChannelSetupStatus;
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

export interface UsageDay {
  day: string;
  model: string;
  kind: string;
  cost: number;
  platformCost: number;
  responses: number;
  input: number;
  output: number;
}

export interface UsageResponse {
  days: UsageDay[];
}

/** Spend and calls summed over a range (`GET /v2/usage?by=agent`). */
export interface UsageTotals {
  cost: number;
  responses: number;
  input: number;
  output: number;
  vmMs: number;
  agentMs: number;
}

export interface AgentUsage extends UsageTotals {
  agentId: string;
  /** Null for an agent that was deleted. */
  agentKey: string | null;
  deleted: boolean;
  models: Array<UsageTotals & { model: string; kind: string }>;
}

export interface UsageByAgentResponse extends UsageResponse {
  /** The agents that spent most, up to `limit`. */
  agents: AgentUsage[];
  /** Every agent past `limit`, summed; null when there are none. */
  otherAgents: (UsageTotals & { count: number }) | null;
  /** Spend with no agent: one-off runs, decisions, images, calls without an agent, and anything before the split. */
  unattributed: UsageTotals;
  /** The UTC day spend started being split by agent (`YYYY-MM-DD`). */
  attributedSince: string | null;
}

export interface LedgerEntry {
  id: string;
  refId: string;
  amountUsd: number;
  kind: string;
  note: string | null;
  costSource?: "openrouter" | "estimate";
  createdAt: number;
}

export interface Billing {
  balanceUsd: number;
  starterCreditUsd?: number;
  starterCreditModel?: string;
  defaultModel?: string;
  /** Free credit that pays only for agents on the account's own model key; absent when the account has none. */
  infraCreditUsd?: number;
  monthlyCapUsd: number;
  monthSpendUsd?: number;
  tier?: string;
  rateLimitRpm?: number;
  busyAgents: { busy: number; limit: number | null };
  usage: {
    day: string;
    model: string;
    runsCount: number;
    inputTokens: number;
    outputTokens: number;
    vmMs: number;
    costUsd: number;
  }[];
  recent?: LedgerEntry[];
  /** The self-serve monthly cap; missing from older servers. */
  monthlyCapControl?: MonthlyCapControl;
  /** Present only where auto top-up is available (the server flag is on and the account's object runs the new code). */
  autoTopUp?: AutoTopUp;
}

export interface MonthlyCapControl {
  /** False when camelRun manages the account's billing (internal billing): the cap is read-only. */
  selfServe: boolean;
  minUsd: number;
  maxUsd: number;
}

export type AutoTopUpOffReason =
  | "turned_off" | "declined" | "authentication_required" | "expired_card" | "charge_failed" | "unconfirmed"
  | "card_removed" | "cap_removed" | "refunded" | "disputed" | "suspended";

/** GET /v2/billing's `autoTopUp`: one saved card, charged once when credit falls below `thresholdUsd`. */
export interface AutoTopUp {
  enabled: boolean;
  thresholdUsd: number;
  /** Credit each top-up adds; the charge adds the 5.5% processing fee. */
  amountUsd: number;
  card: { brand: string; last4: string } | null;
  /** Why it's off; null when on, or never turned on. */
  offReason: AutoTopUpOffReason | null;
  /** Off after a disputed charge until support unlocks it. */
  locked: boolean;
  /** A charge in flight, or one Stripe hasn't confirmed yet (turning on waits for it). */
  pending: "charging" | "unconfirmed" | null;
  /** On, but this month's spend reached the monthly cap, so it isn't charging. */
  capReached: boolean;
  /** Changes with every change to it; turning on sends the one on screen, so a stale page can't turn it back on. */
  revision: number;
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

interface AdmissionCounts {
  events: number;
  refused: number;
  queued: number;
  expired: number;
  avgWaitMs: number | null;
  p90WaitMs: number | null;
  maxWaitMs: number | null;
}

export interface AdmissionEventsSummary {
  window: { since: number; until: number };
  groupBy: "kind";
  truncated: boolean;
  totals: AdmissionCounts;
  groups: Array<AdmissionCounts & { key: string }>;
}
