import { isUpdatingCode, updatingError } from "../../shared/updating.ts";
import type { RunLimitsConfig } from "./lib/run-limits.ts";
import type { DurableObject } from "cloudflare:workers";
import type { AgentChange } from "@earendil-works/pi-durable";
import type { OutputGrade } from "./pi/output-grader.ts";
import type { OutcomeEvaluation, OutcomeSpec } from "./pi/outcome-grader.ts";
import type { TenantDO } from "./tenant-do.ts";
import type { ToolImageRef } from "./tool-images.ts";
import type { AgentDO } from "./agent-do.ts";
import type { VoiceCallDO } from "./voice-call-do.ts";
import type { CamelfsLineageDO } from "./camelfs/lineage-do.ts";
import type { WorkspaceAccess } from "./lib/workspace-access.ts";
import type { EgressSecretBinding } from "./lib/egress-secrets.ts";
import type { CredentialAttachment } from "./credentials/native.ts";
import type { AgentGitHubRepo, AgentGitHubRepoInput } from "./lib/github-repos.ts";
import type { SandboxEnvironment } from "./lib/sandbox-env.ts";
import type { RunVerification, RunVerifySpec } from "./lib/run-verify.ts";
import type { DelegateRoster } from "./lib/delegate-roster.ts";
import type { VmSize } from "./lib/vm-size.ts";
import type { VmPrewarmMode } from "./lib/vm-prewarm.ts";
import type { CamelfsContainerDO } from "./camelfs/container-do.ts";
import type { CamelfsObjectIndexDO } from "./camelfs/object-index.ts";
import type { SignupGuardDO } from "./signup-guard-do.ts";
import type { BrowserConfig } from "./browser.ts";
import type { SearchConfig } from "./pi/web/search.ts";
import type { NetworkPolicy } from "./lib/network-policy.ts";
import type { WebToolsPolicy } from "./lib/web-tool-policy.ts";
import type { RunResponseUsage, RunResponseTotals } from "../../sdk/src/types.ts";
export type { RunResponseUsage, RunResponseTotals };

export type RpcStub<T extends DurableObject<Env>> = DurableObjectStub<undefined> & {
  [K in Exclude<keyof T, keyof DurableObject<Env>>]: T[K];
};

export interface Env {
  SIGNUP_GUARD_DO?: DurableObjectNamespace<SignupGuardDO>;
  TEAMS_ENABLED?: string;
  SIGNUP_MODE?: "open" | "oauth_only" | "invite";
  TURNSTILE_SITE_KEY?: string;
  TURNSTILE_SECRET?: string;
  /** Freebuff's ingest key for signup conversions (freebuff-conversions.ts). Unset: nothing is reported. */
  FREEBUFF_INGEST_KEY?: string;
  AUTH_RATE_LIMIT_ENABLED?: string;
  SIGNUP_IP_LIMIT?: string;
  SIGNUP_ASN_LIMIT?: string;
  SIGNIN_IP_LIMIT?: string;
  SIGNIN_ACCOUNT_LIMIT?: string;
  SIGNIN_WINDOW_SECONDS?: string;
  DISPOSABLE_EMAIL_BLOCK_ENABLED?: string;
  DISPOSABLE_DOMAINS_EXTRA?: string;
  /** `claim` turns on v1 account claims at console sign-in (worker/src/v1-migration.ts); anything else leaves them off. */
  V1_MIGRATION?: string;
  NEW_TENANT_QUOTAS_ENABLED?: string;
  NEW_TENANT_DAYS?: string;
  NEW_TENANT_VM_MINUTES_PER_DAY?: string;
  NEW_TENANT_R2_BYTES?: string;
  NEW_TENANT_RUNS_PER_DAY?: string;
  AUTO_SUSPEND_ENABLED?: string;
  /** AWS Bedrock AgentCore compat routes; "false"/"0"/"off"/"no" answers 404 on all of them (forward recovery). */
  AGENTCORE_COMPAT_ENABLED?: string;
  /** "1": AgentCoreDO logs rows read and bytes materialized per query (tests). */
  AGENTCORE_QUERY_STATS?: string;
  AUTO_SUSPEND_MODE?: "log" | "enforce";
  ABUSE_VM_QUOTA_MULTIPLIER?: string;
  ABUSE_EGRESS_BYTES_PER_MINUTE?: string;
  ABUSE_EGRESS_SUSTAINED_MINUTES?: string;
  OPS_ABUSE_ALERT_TENANT_ID?: string;
  OPS_ALERT_EMAIL?: string;
  /** The synthetic canary tenant's API key (`canary.ts`); unset, the canary does not run. */
  CANARY_TENANT_KEY?: string;
  /** Account Analytics: Read, for the analytics alerts in `canary.ts`; unset, they do not run. */
  CF_ANALYTICS_API_TOKEN?: string;
  /** The account whose Analytics Engine the analytics alerts query (default camelRun's). */
  CF_ANALYTICS_ACCOUNT_ID?: string;
  /** The speed alert (`speed.ts`): p90 time to first tool over the last hour, in ms, above which it pages (default 20000). */
  SPEED_ALERT_FIRST_TOOL_P90_MS?: string;
  /** The speed alert's minimum runs with a tool call in the hour before a p90 can page (default 5). */
  SPEED_ALERT_MIN_RUNS?: string;
  /** The canary's fresh-agent create-to-first-command check: every 15, 30 or 60 minutes, or `off` (default 15). */
  CANARY_FIRST_COMMAND_MINUTES?: string;
  ANALYTICS?: AnalyticsEngineDataset;
  /** Basin Pipelines stream for the long-term copy of every ANALYTICS point (`analytics.ts`, docs/ANALYTICS_LONG_TERM.md). */
  ANALYTICS_PIPELINE?: import("cloudflare:pipelines").Pipeline<import("./analytics.ts").CamelRunAnalyticsRecord>;
  /** Basin Pipelines stream for per-call model & tool analytics (`camelrun.calls`). */
  ANALYTICS_CALLS_PIPELINE?: import("cloudflare:pipelines").Pipeline<import("./observability/records.ts").CallAnalyticsRecord>;
  /** Basin Pipelines stream for normalized error analytics (`camelrun.errors`). */
  ANALYTICS_ERRORS_PIPELINE?: import("cloudflare:pipelines").Pipeline<import("./observability/records.ts").ErrorAnalyticsRecord>;
  /** "true": send each ANALYTICS point to ANALYTICS_PIPELINE as well. Off by default and when unbound. */
  ANALYTICS_PIPELINE_ENABLED?: string;
  /** Basin SQL warehouse / account-bucket endpoint overrides for analytics queries. */
  BASIN_SQL_ENDPOINT?: string;
  BASIN_SQL_WAREHOUSE?: string;
  BASIN_SQL_AUTH_TOKEN?: string;
  /** The ops rollup's D1 database (`ops-rollup.ts`, schema in worker/migrations/ops). */
  OPS_DB?: D1Database;
  /** The Workflow `ops-rollup` (`OpsRollupWorkflow`), started by the 15-minute cron. */
  OPS_ROLLUP_WORKFLOW?: Workflow;
  /** Where cross-tenant ops reports read: `d1` (default, needs OPS_DB) or `live` (every TenantDO, for self-host). */
  OPS_REPORT_SOURCE?: string;
  /** `self_host` (set by `npm run byo:deploy`): not camelAI production, so deep health checks only universally required config. */
  DEPLOYMENT_KIND?: string;
  MEDIA_BUCKET?: R2Bucket;
  CAMELFS_BUCKET?: R2Bucket;
  IMAGES?: ImagesBinding;
  /** Worker version metadata (`version_metadata` binding): `GET /v2/version` reports it. The deploy sets `tag` to the commit. */
  CF_VERSION_METADATA?: WorkerVersionMetadata;
  /**
   * Cloudflare Browser Run. The code assumes it is bound and uses `quickAction` and the Chromium session methods
   * (`acquire`, `connectSession`, `closeSession`, `getSession`, `history`), all of it in
   * `worker/src/bindings/browser.ts`; self-hosters bind the CDP shim in `v2/self-host/` in its place.
   */
  BROWSER: BrowserRun;
  /**
   * Workers AI. The code assumes it is bound and uses `websearch` (Cloudflare Web Search, all of it in
   * `worker/src/bindings/ai-search.ts`) and `run` (Cloudflare-hosted decision models, all of it in `runWorkersAi` in
   * `worker/src/decision-classifiers.ts`); self-hosters bind the shim in `v2/self-host/` in its place.
   */
  AI: Pick<Ai, "websearch" | "run">;
  /** The AI Gateway `env.AI.websearch` runs through (optional; unset: `default`, which every Cloudflare account has). */
  CF_AI_GATEWAY_ID?: string;
  SVG_RENDERER?: Fetcher;
  EVENTS_QUEUE?: Queue<QueueMessagePayload>;
  TENANT_DO: DurableObjectNamespace<TenantDO>;
  AGENT_DO: DurableObjectNamespace<AgentDO>;
  /** Agent deletion (agent-deletion.ts), a Cloudflare Workflow. Absent: deletion is refused with 503 workflows_not_configured. */
  AGENT_DELETION_WORKFLOW?: Workflow<import("./agent-deletion.ts").AgentDeletionParams>;
  /** One occurrence of an OpenAI Agents new_session automation (compat/openai/automation-workflow.ts), a Cloudflare Workflow. */
  OPENAI_AUTOMATION_WORKFLOW?: Workflow<import("./compat/openai/routes.ts").AutomationOccurrence>;
  /** One scheduled slot of a Managed Agents deployment (compat/anthropic/deployment-workflow.ts), a Cloudflare Workflow. */
  ANTHROPIC_DEPLOYMENT_WORKFLOW?: Workflow<import("./compat/anthropic/deployments.ts").DeploymentSlot>;
  /** Abuse stop of a tenant's VMs for one event (abuse-workflows.ts), a Cloudflare Workflow. */
  ABUSE_STOP_WORKFLOW?: Workflow<import("./abuse-workflow-record.ts").AbuseStopParams>;
  /** Operator recovery of a suspended tenant's VMs (abuse-workflows.ts), a Cloudflare Workflow. */
  ABUSE_UNSUSPEND_WORKFLOW?: Workflow<import("./abuse-workflow-record.ts").AbuseUnsuspendParams>;
  /**
   * Which engine runs durable tasks (lib/durable-task.ts): `cloudflare_workflows` (the *_WORKFLOW bindings) or
   * `durable_object` (DURABLE_TASK_DO). Required: unset or unknown, every durable task answers a named 503.
   */
  DURABLE_TASK_ENGINE?: string;
  /** The durable_object engine: one DurableTaskDO per task instance (lib/durable-task-do.ts). */
  DURABLE_TASK_DO?: DurableObjectNamespace<import("./lib/durable-task-do.ts").DurableTaskDO>;
  /** One per channel (worker/src/channels/channel-do.ts). Absent: channel routes answer 503 channels_unavailable. */
  CHANNEL_DO?: DurableObjectNamespace<import("./channels/channel-do.ts").ChannelDO>;
  /** Cloudflare Email Service binding for product email. */
  EMAIL?: { send(message: unknown): Promise<{ messageId?: string }> };
  EMAIL_FROM?: string;
  EMAIL_OUTBOX?: string;
  /** "true": send camelAI's hosted welcome email once per newly verified user. Unset/off by default for self-hosters. */
  WELCOME_EMAIL_ENABLED?: string;
  /** Cloudflare Email Service `send_email` binding for email channel replies. */
  CHANNEL_EMAIL?: { send(message: unknown): Promise<{ messageId: string }> };
  /** Domains email channels receive on, comma separated; the first is where new addresses are made. */
  CHANNEL_EMAIL_DOMAIN?: string;
  /** Public origin for channel webhook URLs (default: VOICE_PUBLIC_URL, else the request's origin). */
  CHANNEL_PUBLIC_URL?: string;
  /** Test stubs only: where the Telegram and Slack adapters send API calls. Never set in production. */
  CHANNEL_TELEGRAM_API_URL?: string;
  CHANNEL_SLACK_API_URL?: string;
  VOICE_CALL_DO?: DurableObjectNamespace<VoiceCallDO>;
  CAMELFS_LINEAGE_DO?: DurableObjectNamespace<CamelfsLineageDO>;
  CAMELFS_CONTAINER_DO?: DurableObjectNamespace<CamelfsContainerDO>;
  /** camelFS object index (camelfs/object-index.ts): object owners, tenant purge, R2 sweep. Unbound: nothing is ever swept. */
  CAMELFS_OBJECT_INDEX_DO?: DurableObjectNamespace<CamelfsObjectIndexDO>;
  CODEMODE_SANDBOX: DurableObjectNamespace;
  ADMIN_SECRET: string;
  VAULT_SECRET: string;
  VAULT_SECRET_NEXT?: string;
  VAULT_SEAL_KEY?: string;
  AGENTCORE_KEY_ID_SECRET?: string;
  /** "1": tests and local development may run without VAULT_SECRET on a fixed value (`vaultKeys` in crypto.ts); ignored on production runtimes. */
  ALLOW_DEV_VAULT_SECRET?: string;
  CONSOLE_SESSION_SECRET?: string;
  /** `required`: console OAuth sign-in must carry the provider's proof (console-oauth-proof.ts). Unset: proof is checked when sent. */
  CONSOLE_OAUTH_PROOF?: string;
  /** The console's Google OAuth client id (the ingress's value): the audience a Google ID token proof must name. */
  GOOGLE_CLIENT_ID?: string;
  /** Tests only: Google issuer override (default https://accounts.google.com). */
  GOOGLE_ISSUER?: string;
  /** Tests only: GitHub API override (default https://api.github.com). */
  GITHUB_API_URL?: string;
  /** The console's GitHub OAuth app (the ingress's values): a GitHub proof must be a token issued to this app. */
  CONTEXT_OAUTH_CLIENT_ID?: string;
  CONTEXT_OAUTH_CLIENT_SECRET?: string;
  GITHUB_CLIENT_ID?: string;
  GITHUB_CLIENT_SECRET?: string;
  SCAN_LOGIN_ADMIN_TOKEN?: string;
  SCAN_LOGIN_SECRET?: string;
  SCAN_LOGIN_USER?: string;
  SCAN_LOGIN_IPS?: string;
  STRIPE_SECRET_KEY?: string;
  STRIPE_WEBHOOK_SECRET?: string;
  STRIPE_AUTO_TOP_UP?: string;
  STRIPE_MODE?: "test" | "live";
  /** Full console billing page URL used for Stripe return URLs. */
  STRIPE_BILLING_URL?: string;
  BUILDER_CUTOVER_CREDIT_TENANT_ID?: string;
  APP_RUNTIME_CREDIT_TENANT_IDS?: string;
  /**
   * Tenant ids (comma-separated) whose agents classify each finished run by the customer's next action (`run_followup`
   * analytics, `run-followup.ts`). Empty (the default): off for everyone; no prompt is read for it.
   */
  RUN_FOLLOWUP_TENANT_IDS?: string;
  /** Staff email domains, comma-separated (exempt from new-tenant quotas, staff in ops). No default. */
  OPS_INTERNAL_DOMAINS?: string;
  /** The deployment's public hostnames, comma-separated, the first primary (`shared/public-hosts.ts`). No default. */
  PUBLIC_HOSTNAMES?: string;
  CAMELFS_BACKEND?: "http" | "cloudflare";
  CAMELFS_URL?: string;
  CAMELFS_SIGNING_KEY?: string;
  CAMELFS_DEV_TOKEN?: string;
  CAMELFS_CONTAINER_URL?: string;
  /** Authentication for the local daemon override only; production uses a per-container DO token. */
  CAMELFS_CONTAINER_TOKEN?: string;
  CAMELFS_CONTAINER_INSTANCE?: string;
  /** "true": test runs may hold a lineage's checkpoint at a named step or drop one delta ack (tests only). */
  CAMELFS_TEST_HOOKS?: string;
  /** "on": an agent's `sandbox.instanceType` starts its VM at that size (lib/vm-size.ts). Otherwise another size than the default is 501. */
  CAMELFS_VM_SIZES?: string;
  /** Idle seconds before a workspace VM is reaped (default 60). */
  CAMELFS_VM_IDLE_TIMEOUT_S?: string;
  /** Idle seconds for a VM that ran a command, for accounts no VM quota counts (camelfs/lineage-do.ts activeIdleTimeoutFor). */
  CAMELFS_VM_ACTIVE_IDLE_TIMEOUT_S?: string;
  /** `off` turns workspace VM prewarms off (pi/engine-extensions.ts prewarmVm); unset or `on`: on. */
  CAMELFS_PREWARM?: string;
  /**
   * `off`: a mounted VM does not prefetch its committed workspace in the background (the daemon's `prefetch: false`);
   * its files then come back only as they are read. Unset or `on`: it prefetches.
   */
  CAMELFS_PREFETCH?: string;
  /** Test-only overrides of the lineage DO storage maintenance budgets (bytes). */
  CAMELFS_LINEAGE_HOT_BLOBS_BUDGET_BYTES?: string;
  /** Tests only: checkpoint batches one invocation commits (CHECKPOINT_MAX_BATCHES_PER_CALL). */
  CAMELFS_CHECKPOINT_BATCHES_PER_CALL?: string;
  CAMELFS_LINEAGE_META_OBJECTS_BUDGET_BYTES?: string;
  CAMELFS_LINEAGE_MAINTENANCE_MIN_BYTES?: string;
  TOOL_IDENTITY_ISSUER?: string;
  TOOL_IDENTITY_PRIVATE_JWK?: string;
  /** Rotation: the public JWK that will sign next, published in JWKS ahead of the switch (tool-identity.ts). */
  TOOL_IDENTITY_NEXT_PUBLIC_JWK?: string;
  /** Rotation: the public JWK that signed until the switch, published while its tokens live. Never a leaked key. */
  TOOL_IDENTITY_PREVIOUS_PUBLIC_JWK?: string;
  /**
   * Workload authorization grants (credentials/wag.ts): the base of this deployment's grant issuers, e.g.
   * `https://run.camelai.com/v2` (https, no query or fragment). Unset: `wag` credentials are refused.
   */
  WAG_ISSUER_BASE_URL?: string;
  /** `tenant` (default, hosted): one issuer per tenant; `deployment` (self-host, BYO): one issuer for the deployment. */
  WAG_ISSUER_MODE?: string;
  /** Secret: the EC P-256 private JWK (with a `kid`) that signs workload authorization grants (wag-issuer.ts). */
  WAG_SIGNING_PRIVATE_JWK?: string;
  /** Rotation: the public JWK that will sign grants next, published ahead of the switch. */
  WAG_SIGNING_NEXT_PUBLIC_JWK?: string;
  /** Rotation: the public JWK that signed grants until the switch, published while its grants live. Never a leaked key. */
  WAG_SIGNING_PREVIOUS_PUBLIC_JWK?: string;
  /** Rollout only: `observe` signs MCP audiences the old way and logs what the new rule would change (tool-identity.ts). */
  MCP_AUDIENCE_POLICY?: string;
  DEFAULT_MODEL?: string;
  BROWSER_DEFAULT_ENGINE?: string;
  /** Interactive Kitesurf sessions: Browser Run's CDP endpoint needs the account and an API token (only the Browser Run Write permission). */
  BROWSER_RUN_ACCOUNT_ID?: string;
  BROWSER_RUN_API_TOKEN?: string;
  BROWSER_USE_API_KEY?: string;
  BROWSER_USE_PRICE_PER_HOUR_USD?: string;
  OPENAI_API_KEY?: string;
  AZURE_OPENAI_SOL_ENDPOINT?: string;
  AZURE_OPENAI_SOL_API_KEY?: string;
  AZURE_OPENAI_LUNA_ENDPOINT?: string;
  AZURE_OPENAI_LUNA_API_KEY?: string;
  AZURE_OPENAI_REALTIME_ENDPOINT?: string;
  AZURE_OPENAI_REALTIME_API_KEY?: string;
  AZURE_OPENAI_REALTIME_MODELS?: string;
  ANTHROPIC_API_KEY?: string;
  GEMINI_API_KEY?: string;
  OPENROUTER_API_KEY?: string;
  /** web_search's default provider (`v2/worker/src/pi/web/search.ts`); unset: cloudflare-ceramic. */
  WEB_SEARCH_DEFAULT_PROVIDER?: string;
  /** Platform keys of the direct web_search providers `exa`, `brave` and `parallel`. */
  EXA_API_KEY?: string;
  BRAVE_SEARCH_API_KEY?: string;
  PARALLEL_API_KEY?: string;
  /** Tests only: loopback search endpoints, honoured outside production as `COMPAT_ANTHROPIC_API_ORIGIN` is. */
  WEB_SEARCH_EXA_URL?: string;
  WEB_SEARCH_BRAVE_URL?: string;
  WEB_SEARCH_PARALLEL_URL?: string;
  ELEVENLABS_API_KEY?: string;
  VOICE_OPENAI_BASE_URL?: string;
  /**
   * Tests only: the Anthropic origin the Managed Agents importer calls. Honoured only for `http://127.0.0.1:<port>` and
   * outside production (see `anthropicApiOrigin`); everywhere else the importer calls `https://api.anthropic.com`.
   */
  COMPAT_ANTHROPIC_API_ORIGIN?: string;
  MEDIA_OPENAI_BASE_URL?: string;
  /** "1" lets a production-like runtime (Cloudflare camelFS, live Stripe) serve mock/* models: tests only. */
  ALLOW_MOCK_MODELS?: string;
  /** Tests only (ignored in production): the pending-cost lookup's first retry delay in ms (default 2000). */
  PENDING_COST_RETRY_BASE_MS?: string;
  VOICE_ELEVENLABS_BASE_URL?: string;
  VOICE_PUBLIC_URL?: string;
  AGENT_VOICE_SESSIONS_PER_TENANT?: string;
  /** Workflow auto-park threshold for slow_call tools in ms (default 15000, clamped <= 20000; "0"/"off"/"false"/"disabled" disables). */
  WF_AUTO_PARK_THRESHOLD_MS?: string;
  /** Workflow auto-park threshold for child runs/delegates in ms (default 120000; "0"/"off"/"false"/"disabled" disables). */
  WF_CHILD_PARK_THRESHOLD_MS?: string;
}

export type RepoTokenMode = "read" | "write";

export type AuthKind = "admin" | "tenant" | "oauth" | "agent" | "repo";

export interface AuthContext {
  accountId?: string;
  createdByAccountId?: string;
  /** The tenant attested that the key's "member" scope grants Teams permissions. */
  memberGrant?: true;
  kind: AuthKind;
  tenantId: string;
  keyId?: string;
  agentId?: string;
  agentTokenHash?: string;
  repoId?: string;
  repoMode?: RepoTokenMode;
  scopes: string[];
}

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

export type BuiltinSuite =
  | "files"
  | "images"
  | "browser"
  | "bash"
  | "codemode"
  | "delegate"
  | "swarm"
  | "workflows"
  | "web_search"
  | "web_fetch"
  | "web_extract"
  | "web_screenshot"
  | "human"
  | "skills"
  | "tool_search"
  | "history";

export interface CustomToolSpec {
  name: string;
  description?: string;
  parameters?: Record<string, unknown>;
  url?: string;
  headers?: Record<string, string>;
  requiresApproval?: boolean;
  deferred?: boolean;
  /**
   * The webhook may answer `202 Accepted` and POST its result later to the callback URL in the request (see
   * `docs/guides/tools.md`). Without it a `202` is an ordinary result, as before.
   */
  async?: boolean;
  /** How long the call waits for the callback, in milliseconds (default one hour, from 1 second to 24 hours). */
  callbackTimeoutMs?: number;
  /**
   * The caller runs the tool. With no `url` and no connected WebSocket client that registered it, the call parks on a
   * pending `question` input whose prompt is `{ clientTool: true, tool, args }`; the answer becomes the tool result
   * (`POST /v2/agents/:idOrKey/inputs/:inputId`). An answer with `is_error: true` fails the call:
   * `{ is_error: true, error }` makes `error` the result text, `{ is_error: true, content }` keeps its content.
   */
  client?: boolean;
  /** A client result arrives in a follow-up turn. The model may continue while the client works. */
  background?: boolean;
  /**
   * Owner-asserted mutating marker for `wf.tool`: marks this tool as non-idempotent so a mid-call
   * Durable Object restart fails closed with `workflow_step_interrupted` rather than re-running it.
   */
  mutating?: boolean;
  /** Owner-asserted idempotent marker for `wf.tool`: safe to retry on cold-start recovery if not mutating. */
  idempotent?: boolean;
}

export interface McpServerSpec {
  name: string;
  url: string;
  headers?: Record<string, string>;
  auth?: { type: "runtime" };
  audience?: string;
  /** When set, only these remote tool names are registered. */
  allowTools?: string[];
  /** Remote tool names never registered (applied after `allowTools`); every other tool the server reports is. */
  denyTools?: string[];
  /**
   * Owner override of untrusted MCP `ToolAnnotations`: remote tool names (bare, qualified `server__tool`,
   * or `"*"`) treated as mutating so `wf.tool` fails closed on mid-call crash rather than retrying.
   */
  mutatingTools?: string[];
  /** Owner-marked remote tool names safe to retry automatically on ambiguous creation failure. */
  idempotentTools?: string[];
  /** Owner-marked read-only remote tool names safe to retry automatically on ambiguous creation failure. */
  readOnlyTools?: string[];
  deferred?: boolean;
  /**
   * Set by the compatibility facades on a server whose `Authorization` is a vault `mcp_oauth` credential's access token
   * (`compat/vault-oauth.ts`): on a 401 the agent's MCP client asks the account's object for a refreshed token (only
   * for this credential, only for this server's URL) and retries once.
   */
  vaultOAuth?: { facade: "cma" | "oai"; credentialId: string };
  /**
   * Set by the Managed Agents facade on a server bound to a vault `wag` credential (credentials/wag-exchange.ts): the
   * agent's MCP client asks the account's object for an access token at connect (and again after a 401). The grant
   * names the agent from the agent's own state and its session, never from this reference.
   */
  vaultWag?: { facade: "cma"; credentialId: string };
}

export interface ToolIdentity {
  subject: string;
  context?: Record<string, unknown>;
}

export interface QueueModeConfig {
  mode: "each" | "batch";
  windowMs: number;
}

/** A core memory store attached to an agent (`pi/memory-extension.ts`). */
export type AgentHistoryStoreAccess = "read_write" | "read_only";

export interface AgentHistoryStoreBinding {
  storeId: string;
  access: AgentHistoryStoreAccess;
}

export type AgentHistoryStoreInput = string | { storeId: string; access?: AgentHistoryStoreAccess };

export interface AgentMemoryStoreBinding {
  storeId: string;
  access: "read_write" | "read_only";
  instructions?: string;
}

export type AgentMemoryStoreInput =
  | string
  | { storeId: string; access?: "read_write" | "read_only"; instructions?: string | null };

/** The `history` tools (`pi/history-extension.ts`): on for every agent unless `enabled: false`. */
export interface HistoryConfig {
  enabled: boolean;
}

export interface DreamingConfig {
  enabled: boolean;
  idleSeconds: number;
  instructions?: string;
  budgetUsd?: number;
}

export interface CompactOnIdleConfig {
  enabled: boolean;
  /** Idle duration in seconds before warm-cache idle compaction fires (default 240 = 4 min, before 5-min prompt cache TTL expires). */
  idleSeconds: number;
  /** Minimum active context tokens required to schedule/run idle compaction (default 24_000). */
  minTokens?: number;
  /** Approximate recent tokens kept verbatim when compacting on idle (default 4_000). */
  keepRecentTokens?: number;
}

export const DEFAULT_COMPACT_ON_IDLE_SECONDS = 240;
export const DEFAULT_COMPACT_ON_IDLE_MIN_TOKENS = 24_000;
export const DEFAULT_COMPACT_ON_IDLE_KEEP_RECENT_TOKENS = 4_000;

export function normalizeCompactOnIdleConfig(
  raw: unknown,
): CompactOnIdleConfig | null | undefined {
  if (raw === undefined) return undefined;
  if (raw === null) return null;
  if (typeof raw !== "object" || Array.isArray(raw)) {
    throw new ApiError(400, "invalid_request", "`compactOnIdle` must be an object or null");
  }
  const obj = raw as Record<string, unknown>;
  if (obj.enabled !== undefined && typeof obj.enabled !== "boolean") {
    throw new ApiError(400, "invalid_request", "`compactOnIdle.enabled` must be a boolean");
  }
  const enabled = obj.enabled ?? false;

  let idleSeconds = DEFAULT_COMPACT_ON_IDLE_SECONDS;
  if (obj.idleSeconds !== undefined) {
    if (
      typeof obj.idleSeconds !== "number" ||
      !Number.isFinite(obj.idleSeconds) ||
      obj.idleSeconds < 1
    ) {
      throw new ApiError(
        400,
        "invalid_request",
        "`compactOnIdle.idleSeconds` must be a finite integer >= 1",
      );
    }
    idleSeconds = Math.floor(obj.idleSeconds);
  }

  let minTokens: number | undefined;
  if (obj.minTokens !== undefined) {
    if (
      typeof obj.minTokens !== "number" ||
      !Number.isFinite(obj.minTokens) ||
      obj.minTokens < 0
    ) {
      throw new ApiError(
        400,
        "invalid_request",
        "`compactOnIdle.minTokens` must be a finite number >= 0",
      );
    }
    minTokens = Math.floor(obj.minTokens);
  }

  let keepRecentTokens: number | undefined;
  if (obj.keepRecentTokens !== undefined) {
    if (
      typeof obj.keepRecentTokens !== "number" ||
      !Number.isFinite(obj.keepRecentTokens) ||
      obj.keepRecentTokens < 0
    ) {
      throw new ApiError(
        400,
        "invalid_request",
        "`compactOnIdle.keepRecentTokens` must be a finite number >= 0",
      );
    }
    keepRecentTokens = Math.floor(obj.keepRecentTokens);
  }

  return {
    enabled,
    idleSeconds,
    ...(minTokens !== undefined ? { minTokens } : {}),
    ...(keepRecentTokens !== undefined ? { keepRecentTokens } : {}),
  };
}

export interface DelegateConfig {
  /**
   * Maximum concurrent in-flight `delegate` child runs started by this agent (1–100, default 16).
   * Excess `delegate` calls wait in FIFO order until a running child settles.
   */
  maxParallel?: number;
  /**
   * Default branch policy for delegated/spawned children on the parent's repository:
   * - `"new"` (default for native `/v2` agents): each child gets `refs/heads/sub/<slug>`.
   * - `"shared"`: children share the parent's branch (used by CMA and OpenAI facade sessions so child writes land on
   *   the session branch for output/artifact publishing).
   */
  defaultBranch?: "new" | "shared";
}

export type AgentEngine = "pi";

export interface AgentConfig {
  /** Projected by getState. */
  configHash?: string;
  runLimits?: RunLimitsConfig | null;
  id: string;
  tenantId: string;
  key: string;
  /** The default `verify` of this agent's runs (lib/run-verify.ts); a run's own `verify` (or `null`) wins. */
  verify?: RunVerifySpec;
  engine?: AgentEngine;
  model: string;
  thinkingLevel?: AgentChange["thinkingLevel"];
  keyScope?: string | null;
  instructions: string;
  language?: string | null;
  definition?: string | null;
  tools: CustomToolSpec[];
  mcpServers: McpServerSpec[];
  toolIdentity?: ToolIdentity;
  builtins: BuiltinSuite[];
  /**
   * When set, a builtin tool (one a `builtins` suite adds) is registered only if its name is listed: the others do not
   * exist for the model or for direct and workflow tool calls. Includes camelrun.decide and camelrun.extract.
   * Custom, MCP and skill tools are not affected.
   */
  builtinTools?: string[];
  /** Egress limits for the sandbox, web_fetch and web_search (`lib/network-policy.ts`). Absent: unrestricted. */
  network?: NetworkPolicy;
  /** Per-tool web options: domain lists for web_search and web_fetch, a search location, a fetch cap (`lib/web-tool-policy.ts`). */
  webTools?: WebToolsPolicy;
  /** Tool names (builtin, custom, or MCP `server__tool`; a trailing `*` matches a prefix) that wait for approval. */
  approvalRequired?: string[];
  skills?: string[];
  /** Core memory stores attached to this agent; gives the agent memory_list/read/write/delete tools. */
  memoryStores?: AgentMemoryStoreBinding[];
  /** Core history stores attached to this agent (`read_write` enrolls + searches; `read_only` searches without enrolling). */
  historyStores?: AgentHistoryStoreBinding[];
  queue: QueueModeConfig;
  repoId: string | null;
  lineage: string | null;
  branch: string;
  spendLimitUsd: number;
  idleTtlSeconds: number;
  compactThresholdTokens?: number;
  compactOnIdle?: CompactOnIdleConfig;
  dreaming: DreamingConfig;
  /** Absent: the history tools are on. `{ enabled: false }` turns them (and the index) off. */
  history?: HistoryConfig;
  /** Where the browser tools run: Cloudflare Browser Run (default; `engine` picks the default engine), Browser Use or the account's own `cdp` browser. */
  browser?: BrowserConfig;
  webProviders?: WebProviders;
  /** Which provider web_search uses (default: WEB_SEARCH_DEFAULT_PROVIDER, else cloudflare-ceramic), and an opt-in fallback list. */
  search?: SearchConfig;
  /** Set on an adapter channel's agents: the channel they answer on (gives them send_channel_message). */
  channel?: { id: string; kind: string };
  /**
   * Read-only workspace (`readOnly`) or read-only subtrees (`readOnlyPaths`), enforced by the sandbox's mounts so it
   * holds for bash and everything it runs. Absent: fully writable.
   */
  workspace?: WorkspaceAccess;
  /**
   * The sandbox environment (`lib/sandbox-env.ts`): packages and setup commands installed once as the sandbox user, then
   * every VM boots from its snapshot. Absent: the bare image.
   */
  sandbox?: SandboxEnvironment;
  /**
   * Restricts the `delegate` builtin to listed definitions (`lib/delegate-roster.ts`): set by the Claude Managed Agents
   * facade from an agent's `multiagent` roster. Absent: any definition or none.
   */
  delegateRoster?: DelegateRoster;
  /** Concurrency and delegation settings (`delegate.maxParallel`: 1–100, default 16). */
  delegate?: DelegateConfig;
  /**
   * Restricts `wf.run` inside dynamic workflows to listed definitions (`lib/delegate-roster.ts`): set by the
   * Claude Managed Agents facade from `multiagent.workflows` or directly on native agents. Absent: unrestricted.
   */
  workflowRoster?: DelegateRoster;
  /**
   * The workspace VM's instance type (`sandbox.instanceType` on the API, lib/vm-size.ts). Absent: the deployment's
   * default (`CAMELFS_CONTAINER_INSTANCE`, `standard-1`), which is never stored.
   */
  instanceType?: VmSize;
  /**
   * The workspace VM's idle window in seconds (`sandbox.idleTimeoutSeconds` on the API, lib/vm-idle.ts): how long a VM
   * stays up after a command. Absent: the deployment's default for the account (60 s new and unfunded, 300 s funded).
   */
  vmIdleTimeoutS?: number;
  /**
   * Workspace VM prewarm policy (`sandbox.prewarm` on the API, lib/vm-prewarm.ts): `"auto"` (default when absent),
   * `"always"`, or `"never"`.
   */
  vmPrewarm?: VmPrewarmMode;
  /**
   * Set on delegated/swarm child agents created by `delegate` / `spawn_agent` (`pi/extensions.ts`) and
   * `wf.run` / `wf.map` / `/v2/swarms` (`swarm/child-runner.ts`): marks the agent as a swarm child so `"auto"`
   * prewarm skips speculative VM boots. Internal (never set from public PUT).
   */
  parentAgentId?: string;
  /**
   * `environment_variable` vault credentials of the facades (`lib/egress-secrets.ts`): each is a placeholder in the
   * sandbox's environment, replaced by the egress gateway on requests to the credential's allowed hosts. Set only by
   * the facades (never the public `/v2` input); no secret.
   */
  egressSecrets?: EgressSecretBinding[];
  /**
   * The agent's own native credential attachments as written (`credentials/native.ts`): keys, variable names and git
   * usernames only. The Worker resolves them with the definition's into `egressSecrets` at each upsert.
   */
  credentials?: CredentialAttachment[];
  /**
   * GitHub repositories cloned into the workspace before each run (`githubRepos`, lib/github-repos.ts). No token: it
   * is sealed in the TenantDO, and each repo's `kind: "github"` binding is in `egressSecrets`.
   */
  githubRepos?: AgentGitHubRepo[];
  createdAt: number;
  updatedAt: number;
}

export interface AgentUpsertInput {
  runLimits?: RunLimitsConfig | null;
  engine?: AgentEngine;
  /**
   * Native proxied credentials (`/v2/credentials`): `[{ credential, env?, git? }]`, merged over the definition's by
   * variable name; `{ env, credential: null }` removes an inherited one; `null` or `[]` clears the agent's own.
   */
  credentials?: CredentialAttachment[] | null;
  model?: string;
  thinkingLevel?: AgentChange["thinkingLevel"];
  keyScope?: string | null;
  instructions?: string;
  language?: string | null;
  definition?: string;
  tools?: CustomToolSpec[];
  mcpServers?: McpServerSpec[];
  toolIdentity?: ToolIdentity;
  builtins?: BuiltinSuite[];
  /** See `AgentConfig.builtinTools`; `null` clears it (every tool of the enabled suites). */
  builtinTools?: string[] | null;
  /** See `AgentConfig.network`; `null` clears it (unrestricted). */
  network?: NetworkPolicy | null;
  /** See `AgentConfig.webTools`; `null` clears it. */
  webTools?: WebToolsPolicy | null;
  approvalRequired?: string[];
  skills?: string[];
  /** Core memory stores attached to this agent (store id string or `{ storeId, access?, instructions? }`); `null` clears. */
  memoryStores?: AgentMemoryStoreInput[] | null;
  /** Core history stores attached to this agent (store id string or `{ storeId, access? }`); `null` clears. */
  historyStores?: AgentHistoryStoreInput[] | null;
  /** GitHub repositories to clone into the workspace (lib/github-repos.ts); `null` or `[]` detaches them all. */
  githubRepos?: AgentGitHubRepoInput[] | null;
  queue?: Partial<QueueModeConfig>;
  repoId?: string | null;
  branch?: string;
  spendLimitUsd?: number;
  idleTtlSeconds?: number;
  compactThresholdTokens?: number;
  compactOnIdle?: Partial<CompactOnIdleConfig> | null;
  dreaming?: Partial<DreamingConfig>;
  /** `{ enabled: false }` opts the agent out of the history tools; `{ enabled: true }` or `null` is the default (on). */
  history?: { enabled?: boolean } | null;
  /** `{ provider: "cloudflare", engine?: "kitesurf" | "chromium" }` or `{ provider: "cdp" | "browser-use" }`; `null` clears it. */
  browser?: BrowserConfig | null;
  webProviders?: WebProviders | null;
  /** `{ provider?, fallback? }` for web_search; `null` clears it. */
  search?: SearchConfig | null;
  /** `{ readOnly?: boolean, readOnlyPaths?: string[], sessionDir?: boolean, memoryDir?: boolean, rootUsers?: boolean }` (`rootUsers` is deprecated, always-on on Cloudflare sandboxes); `null` makes the workspace writable again. */
  workspace?: WorkspaceAccess | null;
  /**
   * `{ packages?, setup?, env?, files?, instanceType?, idleTimeoutSeconds?, prewarm? }`: the environment, the VM's
   * instance type (lib/vm-size.ts), idle window (lib/vm-idle.ts), and prewarm policy (lib/vm-prewarm.ts), replaced
   * together; `null` returns to the bare image at the default instance type, idle window, and prewarm mode (`"auto"`).
   */
  sandbox?: (SandboxEnvironment & {
    instanceType?: VmSize | null;
    idleTimeoutSeconds?: number | null;
    prewarm?: VmPrewarmMode | null;
  }) | null;
  /** See `AgentConfig.delegateRoster`; `null` clears it. */
  delegateRoster?: DelegateRoster | null;
  /** Concurrency and delegation settings (`{ maxParallel?: number }`); `null` returns to defaults. */
  delegate?: DelegateConfig | null;
  /** See `AgentConfig.workflowRoster`; `null` clears it. */
  workflowRoster?: DelegateRoster | null;
  /** The default `verify` of the agent's runs (see `StartRunInput.verify`); `null` clears it. */
  verify?: RunVerifySpec | string | null;
  /** Optional first run prompt to create + start an agent in a single HTTP request. */
  prompt?: string;
  idempotencyKey?: string;
  whileRunning?: "queue" | "steer";
  /** Queue by default at the tenant rate or concurrency limit. Use `"reject"` for an immediate 429. */
  admission?: RunAdmissionMode;
  wait?: boolean;
  outputSchema?: Record<string, unknown> | null;
  /** Corrective retries when the answer does not match `outputSchema` (default 0 = never retry, opt-in up to 5). */
  outputSchemaRetries?: number | null;
  maxSteps?: number;
  supersedeInputs?: boolean;
  /**
   * Set on a definition migrated from v1 whose model has no v2 equivalent (the v1 `provider/id`). An agent made from
   * it must name its own model; it never falls back to the default. Saving the definition again clears it.
   */
  modelNeedsChoosing?: string;
}

export type RunAdmissionMode = "reject" | "queue";

export function parseAdmissionMode(raw: unknown): RunAdmissionMode {
  if (raw === undefined || raw === "queue") return "queue";
  if (raw === "reject") return "reject";
  throw new ApiError(400, "invalid_request", '`admission` must be "reject" or "queue"');
}

export type RunStatus =
  | "queued"
  | "running"
  | "input_required"
  | "completed"
  | "failed"
  | "cancelled";

export type CostSource = "openrouter" | "estimate";

export interface RunUsage {
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens?: number;
  cacheWriteTokens?: number;
  costUsd: number;
  costSource?: CostSource;
  vmMs: number;
  /**
   * What `vmMs` cost (included in `costUsd`): each command's VM time at its instance type's price, Cloudflare's cost
   * with no margin (lib/vm-size.ts). Absent on runs from before per-size prices and on runs with no VM time.
   */
  vmUsd?: number;
  /** `vmMs` by the instance type the VM ran at (`standard-1`...): the effective size of the run's VM time. */
  vmMsByInstanceType?: Partial<Record<VmSize, number>>;
  /**
   * Time the run's commands waited before running: for the agent's sandbox environment to finish building
   * (`environmentWaitMs`), and for VMs to boot (`vmBootMs`, from the environment's snapshot when it has one). Neither is
   * billed as VM time.
   */
  environmentWaitMs?: number;
  vmBootMs?: number;
  /**
   * Time the run's commands spent after they finished, committing their workspace changes before the tool result
   * returned (not billed as VM time), and that time and the checkpoints' sizes summed by phase (`chunks`, `files`,
   * `bytes`, `daemonCollectMs`, `stageMs`, `publishMs`, ...: lineage-do.ts `ExecCommitTiming`). A diagnostic; its
   * phase names can change.
   */
  vmCommitMs?: number;
  vmCommitPhasesMs?: Record<string, number>;
  /** Wall-clock ms the run spent in `running` status (not queued / input_required); billed at AGENT_TIME_USD_PER_HOUR (not metered while parked on a signal). */
  agentMs?: number;
  /** web_search calls a provider answered, and what they cost (included in `costUsd`; $0 on the tenant's own key). */
  webSearches?: number;
  webFetches?: number;
  webExtracts?: number;
  webScreenshots?: number;
  webSearchUsd?: number;
  /**
   * Browser tool calls (Browser Run responses), the browser time Cloudflare reported for them, and what it cost at
   * the engine's per-hour price (included in `costUsd`; Kitesurf is $0 while in beta).
   */
  browserCalls?: number;
  browserMs?: number;
  browserUsd?: number;
  byok?: boolean;
  /**
   * Responses whose provider refused reasoning off and were retried once at "low" (same model and provider). The
   * usual unmetered refusal adds no tokens or cost. A metered refusal counts alongside the retry.
   */
  reasoningRetries?: number;
  /**
   * Milliseconds from run start to Pi starting the first top-level model tool task (`firstToolMs`) and to the
   * first text, thinking or tool call on the root generation stream (`firstTokenMs`). Absent if never reached.
   * Before V2-L42 these could measure progress replay at settlement.
   */
  firstToolMs?: number;
  firstTokenMs?: number;
  /**
   * How the run's first command got its VM: `image` (a fresh boot from the camelFS image), `snapshot` (a fresh boot
   * from its sandbox environment's snapshot), `warm` (a VM already running for the agent) or `unknown` (a backend that
   * does not say). Absent: the run ran no command.
   */
  vmBootSource?: VmBootSource;
}

export const VM_BOOT_SOURCES = ["image", "snapshot", "warm", "unknown"] as const;
export type VmBootSource = (typeof VM_BOOT_SOURCES)[number];

export interface ToolCallSummary {
  id: string;
  name: string;
  ok: boolean;
}

export interface PendingInputView {
  id: string;
  runId: string;
  toolCallId: string;
  kind: "approval" | "question";
  prompt: Record<string, unknown>;
  status: "pending" | "answered" | "denied" | "expired" | "superseded" | "cancelled";
  expiresAt: number;
}

export interface RunErrorShape {
  code: string;
  message: string;
  /**
   * With code `model_error`: what the provider's error was, when recognisable (`rate_limited`, `context_length`,
   * `content_filter`, `model_not_found`, `reasoning_required`, `auth`). See pi/provider-errors.ts.
   */
  providerError?: string;
}

export interface RunRecord {
  experimentId?: string;
  experimentArm?: "control" | "candidate";
  configHash?: string;
  runLimits?: RunLimitsConfig | null;
  id: string;
  agentId: string;
  actor?: string;
  idempotencyKey: string | null;
  startedAt: number;
  endedAt?: number;
  /** Epoch ms when the run entered the per-tenant admission queue (present if the run waited for a tenant slot). */
  queuedAt?: number;
  /** 1-based FIFO position in the per-tenant admission queue while `status === "queued"`. */
  queuePosition?: number;
  /** Pass as history's `after` cursor to read from the start of this run. */
  historyAfter?: number;
  status: RunStatus;
  text: string;
  output: unknown;
  /** Present for runs with an `outputSchema`: how the final answer fared against it (see docs/API_V2.md). */
  outputGrade?: OutputGrade;
  /** Present for runs started with an `outcome`: its id, iterations and the grader's evaluations so far. */
  outcome?: RunOutcomeView;
  /** The run's verify step (its own, or the agent's default), and its result once it ran (lib/run-verify.ts). */
  verify?: RunVerifySpec;
  verification?: RunVerification;
  batchedInto: string | null;
  inputs: PendingInputView[];
  toolCalls: ToolCallSummary[];
  filesChanged: string[];
  commitPending?: boolean;
  skippedFiles?: Array<{ path: string; size: number; limit?: number }>;
  usage: RunUsage;
  responses?: RunResponseUsage[] | null;
  totals?: RunResponseTotals | null;
  nextResponseOffset?: number;
  error: RunErrorShape | null;
}

export interface RunFile {
  path: string;
  commit: string;
  contentType: string;
}

export interface StoredRunFile extends RunFile {
  lineage: string;
  size: number;
  resized?: ToolImageRef;
}

/** A run's outcome as its run record shows it (`pi/run-outcome.ts`). */
export interface RunOutcomeView {
  id: string;
  maxIterations: number;
  evaluations: OutcomeEvaluation[];
}

export interface StartRunInput extends RunLimitsConfig {
  runLimits?: RunLimitsConfig | null;
  prompt: string;
  /**
   * Grade the agent's answers against a rubric and send it back to revise until satisfied or out of iterations
   * (`pi/outcome-grader.ts`). `maxIterations` defaults to 3, at most 20. Runs with an outcome are never batched.
   */
  outcome?: Partial<OutcomeSpec> | null;
  /**
   * A command run in the agent's sandbox after its turns end, recorded on the run as `verification`
   * (lib/run-verify.ts). Absent: the agent's default; `null`: none. Runs with one are never batched.
   */
  verify?: RunVerifySpec | string | null;
  actor?: string;
  keyScope?: string | null;
  files?: RunFile[];
  idempotencyKey?: string;
  whileRunning?: "queue" | "steer";
  /** Queue by default at the tenant rate or concurrency limit. Use `"reject"` for an immediate 429. */
  admission?: RunAdmissionMode;
  wait?: boolean;
  outputSchema?: Record<string, unknown> | null;
  /** Corrective retries when the answer does not match `outputSchema` (default 0 = never retry, opt-in up to 5). */
  outputSchemaRetries?: number | null;
  maxSteps?: number;
  spendLimitUsd?: number | null;
  supersedeInputs?: boolean;
  /** Short-lived browser tokens for this run, each for one exact origin (`browser-session/credentials.ts`); never logged. */
  browserCredentials?: unknown;
  /** A channel turn's origin: the channel, the conversation and who wrote (with `verified`). Tools receive it. */
  origin?: import("./channels/types.ts").ChannelOrigin;
  /**
   * The ChannelDO that started the run watches it: registered with the run itself, so no event is missed. `stream`
   * asks for the run's text as it is written (a channel that streams counts as an event subscriber).
   */
  channelWatch?: { channelId: string; tenantId: string; stream: boolean };
  /**
   * Completion notification for this run (lib/task-notify.ts): when it completes, fails, is cancelled or asks for
   * input, one signed `task.*` event is POSTed to `webhook` (SSRF-checked, retried). `null` or absent: none.
   */
  notify?: { webhook: string } | null;
}

export const CONSOLE_SESSION_KEY_NAME = "console-session";
export const CONSOLE_MEMBER_KEY_NAME = "console-member";
export const SCAN_LOGIN_SESSION_KEY_NAME = "scan-login-session";

export function isConsoleSignInKeyName(name: string): boolean {
  return name === CONSOLE_SESSION_KEY_NAME || name === SCAN_LOGIN_SESSION_KEY_NAME || name === CONSOLE_MEMBER_KEY_NAME;
}

export type SetupState = "skipped" | "done";

export type WebProvider = "context" | "firecrawl";
export interface WebProviders { enabled?: boolean; order?: WebProvider[] }

export function normalizeWebProviders(raw: unknown): WebProviders | null {
  if (raw === null) return null;
  const v = raw as WebProviders;
  if (!v || typeof v !== "object" || Array.isArray(v) ||
      Object.keys(v).some(k => k !== "enabled" && k !== "order") ||
      (v.enabled !== undefined && typeof v.enabled !== "boolean") ||
      (v.order !== undefined && (!Array.isArray(v.order) || !v.order.length ||
        new Set(v.order).size !== v.order.length || v.order.some(p => p !== "context" && p !== "firecrawl")))) {
    throw new ApiError(400, "invalid_request", "webProviders expects enabled (boolean) and/or order (unique list of context, firecrawl), or null");
  }
  return v;
}

export type AccountSettingsPatch = { runLimits?: RunLimitsConfig | null; webProviders?: WebProviders | null; defaultModel?: string | null; setup?: SetupState | null };

export function accountSettingsPatch(body: unknown): AccountSettingsPatch {
  if (!body || typeof body !== "object" || Array.isArray(body)) {
    throw new ApiError(400, "invalid_request", "Settings must be an object");
  }
  const patch: AccountSettingsPatch = {};
  if ("webProviders" in body) patch.webProviders = normalizeWebProviders(body.webProviders);
  if ("defaultModel" in body) {
    const value = body.defaultModel;
    if (value !== null && (typeof value !== "string" || !value.trim() || value.trim().length > 200)) {
      throw new ApiError(400, "invalid_request", "defaultModel must be a non-empty string of at most 200 characters or null");
    }
    patch.defaultModel = value === null ? null : value.trim();
  }
  if ("setup" in body) {
    const value = body.setup;
    if (value !== "skipped" && value !== "done" && value !== null) {
      throw new ApiError(400, "invalid_request", 'setup must be "skipped", "done" or null');
    }
    patch.setup = value;
  }
  return patch;
}

export interface StartRunHints {
  /** Claim this client input atomically with its result turn. Only set by the agent itself. */
  backgroundInputId?: string;
  /** Deferred rollout compatibility. New AgentDOs always wait for queued runs when wait is true. */
  waitForQueued?: boolean;
  origin?: import("./admission-events.ts").AdmissionOrigin;
  /** Concrete account default at admission. Older TenantDOs omit it. */
  defaultModel?: string;
  runId?: string;
  preacquiredSlot?: boolean;
  /**
   * The model is a concrete id. The AgentDO uses the credentials only when its concrete id,
   * key scope and the record's provider match (V2-L9).
   */
  prefetchedProvider?: { model: string; keyScope?: string | null; credentials: ProviderCredentials | null };
  prefetchedBalanceUsd?: number;
  prefetchedBilling?: import("./starter-credit.ts").PlatformBilling & { runLimits?: RunLimitsConfig | null; otel?: boolean };
  /** `runId` was admitted by `TenantDO.authorizeAndPrepareRun` (abuse controls); the agent does not admit it again. */
  runAdmitted?: boolean;
  /** Busy agent count reported by `TenantDO.acquireSlot` at run admission (used by `"auto"` VM prewarm burst gating). */
  activeBusyAgents?: number;
  queueReason?: "concurrency" | "rate_limit";
  queueWaitMs?: number;
}

export type ChatRole = "system" | "user" | "assistant" | "tool";

export interface NestedToolCallRecord {
  id: string;
  seq: number;
  name: string;
  args: Record<string, unknown>;
  status: "running" | "done";
  text?: string;
  toolImages?: Array<{ contentType?: string }>;
  toolImageUrls?: string[];
  isError?: boolean;
  createdAt: number;
  finishedAt?: number | null;
}

export interface ToolCallInvocation {
  id: string;
  name: string;
  argumentsJson: string;
  args: Record<string, unknown>;
  nestedCalls?: NestedToolCallRecord[];
}

export interface StoredMessageContent {
  toolImages?: ToolImageRef[];
  text?: string;
  files?: StoredRunFile[];
  toolCalls?: ToolCallInvocation[];
  toolCallId?: string;
  toolName?: string;
  nestedCalls?: NestedToolCallRecord[];
  isError?: boolean;
  stopReason?: string;
  errorMessage?: string;
  meta?: Record<string, unknown>;
}

export interface StoredMessage {
  seq: number;
  runId: string | null;
  role: ChatRole;
  content: StoredMessageContent;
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
  timeZone?: string;
  prompt: string;
  nextDueAt: number;
  enabled: boolean;
}

export type ProviderApiStyle =
  | "openai-chat"
  | "openai-responses"
  | "openai-codex"
  | "anthropic"
  | "gemini";

/**
 * What a tenant declares about a model of its own provider (one the catalog does not know): its context window and
 * longest reply, required to run it, and optionally its inputs, reasoning and price. Never guessed.
 */
export interface DeclaredModelSpec {
  contextWindow: number;
  maxTokens: number;
  input?: Array<"text" | "image">;
  reasoning?: boolean;
}

export interface ProviderCredentials {
  provider: string;
  apiKey: string;
  baseUrl?: string | null;
  modelAliases?: Record<string, string>;
  /** Declared specs for models the catalog does not know, by model id. */
  models?: Record<string, DeclaredModelSpec>;
  headers?: Record<string, string>;
  apiStyle?: ProviderApiStyle | null;
  scope?: string | null;
}

export type ModelStreamChunk =
  | { type: "text_delta"; delta: string }
  | { type: "tool_call"; id: string; name: string; argumentsJson: string; args: Record<string, unknown> }
  | { type: "done"; inputTokens: number; outputTokens: number; stopReason: string; cacheReadTokens?: number };

export interface LlmToolSchema {
  name: string;
  description: string;
  parameters: Record<string, unknown>;
}

export type QueueMessagePayload =
  | {
      kind: "webhook";
      /** Separate queue messages let ops email and webhooks retry independently. Omitted for inline delivery. */
      opsDelivery?: "email" | "webhooks";
      tenantId: string;
      eventType: string;
      eventId: string;
      createdAt: number;
      payload: Record<string, unknown>;
    }
  | {
      kind: "channel_event";
      tenantId: string;
      event: import("./channels/types.ts").ChannelRunEvent;
    }
  | {
      kind: "channel_reply";
      tenantId: string;
      channelId: string;
      channelKind: string;
      outboundUrl: string;
      sealedSecret?: string | null;
      threadId: string;
      agentId: string;
      runId: string;
      replyText: string;
      meta?: Record<string, unknown>;
    }
  | {
      /** One Managed Agents webhook event for one endpoint (`compat/anthropic/webhook-events.ts`), Standard Webhooks signed. */
      kind: "cma_webhook";
      tenantId: string;
      endpointId: string;
      eventType: string;
      eventId: string;
      createdAt: number;
      /** The event's `data`: `type`, `id`, `organization_id`, `workspace_id` and the type's own ids. */
      data: Record<string, unknown>;
    }
  | {
      /**
       * A task's own completion notification (`notify: { webhook }` on a run or swarm, lib/task-notify.ts): one signed
       * POST to that one URL, with the account webhooks' envelope and HMAC headers, signed with the tenant's task
       * notification secret (`GET /v2/webhooks/notify-secret`).
       */
      kind: "task_notify";
      tenantId: string;
      url: string;
      eventType: string;
      eventId: string;
      createdAt: number;
      payload: Record<string, unknown>;
    };

export class ApiError extends Error {
  readonly status: number;
  readonly code: string;
  /** With code `model_error`: the provider error's subtype, when known (RunErrorShape.providerError). */
  readonly providerError?: string;

  readonly retryAfterSeconds?: number;
  readonly unavailableReason?: string;
  /** With code `model_retired`: the model to move to (named only; never run in the retired model's place). */
  readonly replacement?: string;
  /** With code `insufficient_credits` on a starter-credit account: the model covered by starter credit. */
  readonly starterCreditModel?: string;

  constructor(status: number, code: string, message: string, extra?: { retryAfterSeconds?: number; providerError?: string; unavailableReason?: string; replacement?: string; starterCreditModel?: string; cause?: unknown }) {
    super(message, extra?.cause !== undefined ? { cause: extra.cause } : undefined);
    this.name = "ApiError";
    this.status = status;
    this.code = code;
    if (extra?.retryAfterSeconds !== undefined) this.retryAfterSeconds = extra.retryAfterSeconds;
    if (extra?.unavailableReason) this.unavailableReason = extra.unavailableReason;
    if (extra?.replacement) this.replacement = extra.replacement;
    if (extra?.providerError) this.providerError = extra.providerError;
    if (extra?.starterCreditModel) this.starterCreditModel = extra.starterCreditModel;
  }
}

/**
 * Extracts structured HTTP status/code/message from either a local `ApiError`
 * or an RPC-reconstructed Error serialized via `enhanced_error_serialization`.
 */
export function extractApiError(
  err: unknown,
): { status: number; code: string; message: string; retryAfterSeconds?: number; providerError?: string; unavailableReason?: string; replacement?: string; starterCreditModel?: string } | null {
  if (err instanceof ApiError) {
    return {
      status: err.status,
      code: err.code,
      message: err.message,
      ...(err.retryAfterSeconds !== undefined && { retryAfterSeconds: err.retryAfterSeconds }),
      ...(err.unavailableReason ? { unavailableReason: err.unavailableReason } : {}),
      ...(err.replacement ? { replacement: err.replacement } : {}),
      ...(err.providerError ? { providerError: err.providerError } : {}),
      ...(err.starterCreditModel ? { starterCreditModel: err.starterCreditModel } : {}),
    };
  }
  if (err && typeof err === "object") {
    const record = err as { status?: unknown; code?: unknown; message?: unknown; retryAfterSeconds?: unknown; providerError?: unknown; unavailableReason?: unknown; replacement?: unknown; starterCreditModel?: unknown };
    if (typeof record.status === "number" && typeof record.code === "string") {
      return {
        status: record.status,
        code: record.code,
        message:
          typeof record.message === "string" && record.message.length > 0
            ? record.message
            : record.code,
        ...(typeof record.retryAfterSeconds === "number" && { retryAfterSeconds: record.retryAfterSeconds }),
        ...(typeof record.unavailableReason === "string" ? { unavailableReason: record.unavailableReason } : {}),
        ...(typeof record.replacement === "string" ? { replacement: record.replacement } : {}),
        ...(typeof record.providerError === "string" ? { providerError: record.providerError } : {}),
        ...(typeof record.starterCreditModel === "string" ? { starterCreditModel: record.starterCreditModel } : {}),
      };
    }
  }
  return null;
}

/** Workerd names the absent method when a deferred object is still on an older release. */
export function isMissingRpcMethod(error: unknown, method?: string): boolean {
  const api = extractApiError(error);
  if (api) return api.code === "method_not_found" || api.code === "rpc_method_not_found";
  const match = error instanceof Error
    ? /RPC receiver does not implement the method ["']([^"']+)["']/i.exec(error.message)
    : null;
  return match !== null && (!method || match[1] === method);
}

/** Only normalize at the client boundary. Inside the Worker these codes can have distinct recovery paths. */
export function asUpdatingError(err: unknown) {
  const api = extractApiError(err);
  if (api?.status === 503 && (isUpdatingCode(api.code, api.message) || api.unavailableReason === "updating")) {
    return updatingError(api.code, api.retryAfterSeconds);
  }
  if (isMissingRpcMethod(err)) return updatingError("do_update_pending");
}

export function jsonResponse(data: unknown, status = 200, extraHeaders?: Record<string, string>): Response {
  return new Response(JSON.stringify(data), {
    status,
    headers: {
      "content-type": "application/json; charset=utf-8",
      ...(extraHeaders ?? {}),
    },
  });
}

export function errorResponse(status: number, code: string, message: string, providerError?: string): Response {
  return toApiErrorResponse({ status, code, message, providerError });
}

export function toApiErrorResponse(err: unknown): Response {
  const update = asUpdatingError(err);
  if (update) return jsonResponse({ error: update }, 503, { "Retry-After": String(update.retryAfterSeconds) });
  const apiErr = extractApiError(err);
  if (apiErr) {
    const { status, ...error } = apiErr;
    return jsonResponse({ error }, status);
  }
  const message = err instanceof Error ? err.message : String(err);
  return jsonResponse({ error: { code: "internal_error", message } }, 500);
}

export function estimateTokens(text: string): number {
  if (!text) return 0;
  return Math.max(1, Math.ceil(text.length / 4));
}

export function emptyUsage(): RunUsage {
  return { inputTokens: 0, outputTokens: 0, costUsd: 0, vmMs: 0, agentMs: 0 };
}
