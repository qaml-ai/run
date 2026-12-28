export interface WebProviders { enabled?: boolean; order?: ("context" | "firecrawl")[] }

export interface ByteStreamReaderLike {
  read(): Promise<{ done: boolean; value?: Uint8Array }>;
  releaseLock(): void;
  cancel?(reason?: unknown): Promise<unknown>;
}
export interface ByteStreamLike { getReader(): ByteStreamReaderLike; }

export interface ResponseLike {
  readonly ok: boolean;
  readonly status: number;
  readonly headers: { get(name: string): string | null };
  readonly body?: ByteStreamLike | null;
  text(): Promise<string>;
  json(): Promise<unknown>;
  arrayBuffer(): Promise<ArrayBuffer>;
}

export type FetchLike = (
  input: string,
  init?: { method?: string; headers?: Record<string, string>; body?: string | Uint8Array | ArrayBuffer; signal?: AbortSignal },
) => Promise<ResponseLike>;

export interface WebSocketLike {
  readonly readyState: number;
  send(data: string): void;
  close(code?: number, reason?: string): void;
  addEventListener(type: "open", listener: () => void): void;
  addEventListener(type: "message", listener: (event: { data: unknown }) => void): void;
  addEventListener(type: "error", listener: (event: unknown) => void): void;
  addEventListener(type: "close", listener: (event: unknown) => void): void;
}
export type WebSocketConstructorLike = new (url: string) => WebSocketLike;

export interface CamelRunOptions {
  /** A tenant API key (`cr_live_…`) or an agent token (`agt_tok_…`). Defaults to the `CAMELRUN_API_KEY` environment variable. */
  apiKey?: string;
  /** Defaults to `CAMELRUN_URL`, else `https://run.camelai.com`. */
  baseUrl?: string;
  fetch?: FetchLike;
  WebSocket?: WebSocketConstructorLike;
}
export interface CamelRunAdminOptions { baseUrl: string; adminKey: string; fetch?: FetchLike; }
export interface CreateTenantOptions extends CamelRunAdminOptions { name: string; initialCreditsUsd?: number; }
export interface CreatedTenant { tenantId: string; name: string; apiKey: string; balanceUsd: number; }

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

export type AccountSettingsPatch = Partial<Pick<AccountSettings, "webProviders" | "defaultModel" | "setup" | "runLimits">>;

export interface AccountSettings {
  runLimits?: RunLimitsConfig | null;
  webProviders?: WebProviders | null;
  agents: { followDefault: number; ownModel: number; ownModelInKeySet: number };
  starterCreditModel?: string;
  defaultModel: string | null;
  platformDefaultModel: string;
  effectiveDefaultModel: string;
  defaultModelAvailable?: boolean;
  defaultModelUnavailableReason?: string;
  /** Get started skipped or finished on the account, `null` when neither. Absent on an older server. */
  setup?: "skipped" | "done" | null;
  /** First run started with an API key or agent token (ms); `null`: none since it was recorded. Absent on an older server. */
  firstApiKeyRunAt?: number | null;
}

export interface TenantInfo {
  accountDefaultModel?: string | null;
  platformDefaultModel?: string;
  tenantId: string;
  name: string;
  balanceUsd: number;
  tier: string;
  defaultModel?: string;
  starterCreditUsd?: number;
  starterCreditModel?: string;
  busyAgents: { active: number; limit: number; queued?: number };
  /** The account's Claude Managed Agents organization id (a UUID): Anthropic's Terraform provider's `organization_id`. */
  anthropicOrganizationId?: string;
  /** The account's Claude Managed Agents workspace id (`wrkspc_…`): the provider's optional `workspace_id`. */
  anthropicWorkspaceId?: string;
}

export interface ApiToken {
  id: string;
  name?: string;
  apiKey?: string;
  token?: string;
  prefix?: string;
  scopes?: string[];
  current?: boolean;
  createdAt?: number;
  lastUsedAt?: number | null;
}
export interface CreateTokenInput { name?: string; scopes?: string[]; expiresInSeconds?: number; }
export interface ProviderConfig {
  apiKey: string;
  baseUrl?: string;
  modelAliases?: Record<string, string>;
}

export interface BillingUsageEntry {
  day?: string;
  model?: string;
  runsCount?: number;
  inputTokens?: number;
  outputTokens?: number;
  vmMs?: number;
  agentMs?: number;
  costUsd?: number;
  amountUsd?: number;
  [key: string]: unknown;
}
export interface BillingActivityEntry {
  id: string;
  refId: string;
  amountUsd: number;
  kind: string;
  note: string | null;
  createdAt: number;
  /** The agent a usage entry was charged to. Absent when none is on record, or the account runs older code. */
  agentId?: string;
  /** The agent's current key; `null` once the agent is deleted. */
  agentKey?: string | null;
}
/** `limit`: entries per page, 1-200 (default 50). `cursor`: the previous page's `nextCursor` (`null` reads page one). */
export interface BillingOptions { limit?: number; cursor?: string | null; }
export interface BillingInfo {
  /** One page of the credit ledger, newest first. */
  recent?: BillingActivityEntry[];
  /** Pass as `cursor` for the next page; `null` when there is no more. Absent while the account runs older code. */
  nextCursor?: string | null;
  balanceUsd: number;
  monthlyCapUsd: number | null;
  monthlyCapControl?: { selfServe: boolean; minUsd: number; maxUsd: number };
  usage: BillingUsageEntry[];
  starterCreditUsd?: number;
  starterCreditModel?: string;
  infraCreditUsd?: number;
  monthSpendUsd?: number;
  defaultModel?: string;
  busyAgents?: { busy: number; limit: number | null; queued?: number };
}
export interface AddCreditsInput { amountUsd: number; refId?: string; note?: string; adminKey: string; }

export type BuiltinCategory =
  | "files" | "images" | "browser" | "bash" | "codemode" | "delegate" | "swarm" | "workflows" | "web_search" | "web_fetch" | "web_extract" | "web_screenshot" | "human" | "skills" | "tool_search" | "telemetry"
  | (string & {});

export interface McpServerConfig {
  name: string;
  url: string;
  headers?: Record<string, string>;
  /** Use a signed runtime identity or an attached native credential as a bearer token. */
  auth?: { type: "runtime"; tokenFormat?: "legacy" | "rfc9068" } | { type: "credential"; credential: string };
  audience?: string;
  allowTools?: string[];
  denyTools?: string[];
  mutatingTools?: string[];
  idempotentTools?: string[];
  readOnlyTools?: string[];
  deferred?: boolean;
}

export interface ToolDefinition {
  name: string;
  description: string;
  parameters: Record<string, unknown>;
  url?: string;
  headers?: Record<string, string>;
  requiresApproval?: boolean;
  /** Approval text, optionally containing {{argument}} placeholders. */
  approvalSummary?: string;
  deferred?: boolean;
  /** The webhook may answer `202 Accepted` and POST its result later to the callback in the request. */
  async?: boolean;
  /** How long to wait for the callback, in milliseconds (default one hour, 1 second to 24 hours). */
  callbackTimeoutMs?: number;
  /** The caller runs the tool via `inputs` (or a connected WebSocket client). */
  client?: boolean;
  /** Deliver the client result in a follow-up turn while the model continues. */
  background?: boolean;
  /** Owner-asserted mutating marker for `wf.tool` so mid-call crashes fail closed rather than retrying. */
  mutating?: boolean;
  /** Owner-asserted idempotent marker for `wf.tool`: safe to retry on cold-start recovery if not mutating. */
  idempotent?: boolean;
}
export interface LocalTool<TArgs = Record<string, unknown>, TResult = unknown> extends Omit<ToolDefinition, "url"> {
  execute: (args: TArgs) => TResult | Promise<TResult>;
}

export interface QueueConfig { mode: "each" | "batch"; windowMs?: number; }
export interface DreamingConfig { enabled: boolean; idleSeconds?: number; }
export interface CompactOnIdleConfig {
  enabled: boolean;
  /** Idle duration in seconds before warm-cache idle compaction fires (default 240 = 4 min, before 5-min prompt cache TTL expires). */
  idleSeconds: number;
  /** Minimum active context tokens required to schedule/run idle compaction (default 24_000). */
  minTokens?: number;
  /** Approximate recent tokens kept verbatim when compacting on idle (default 4_000). */
  keepRecentTokens?: number;
}

export type AgentEngine = "pi";

/** web_search's provider and an opt-in fallback list (tried in order only after `provider` fails). */
export type SearchProvider = "cloudflare-ceramic" | "cloudflare-exa" | "cloudflare-linkup" | "exa" | "brave" | "parallel";
export interface SearchConfig { provider?: SearchProvider; fallback?: SearchProvider[]; }
/** Interactive browser session settings shared by all browser providers. */
export interface BrowserSessionConfig {
  /** Allow browser_evaluate (default: off on Cloudflare Browser Run, on for the account's own cdp browser). */
  evaluate?: boolean;
  /** Names of `browser-credential-<name>` provider records the agent's sessions apply (each to its exact origin). */
  credentials?: string[];
  /** Open sessions at a time, 1-10 (default 3). */
  maxSessions?: number;
  /** Default idle timeout of a session, 30-1200 s (default 300). */
  idleTimeoutSeconds?: number;
}
export type BrowserConfig = (
  | { provider: "cloudflare"; engine?: "kitesurf" | "chromium" }
  | { provider: "cdp" }
  | {
      provider: "browser-use";
      proxyCountryCode?: string | null;
      profileId?: string;
      solveCaptchas?: boolean;
      enableRecording?: boolean;
      timeoutMinutes?: number;
    }
) & BrowserSessionConfig;
/** A short-lived browser token for one run, applied to one exact origin only (`browserCredentials` on a run). */
export interface RunBrowserCredential { origin: string; headers?: Record<string, string>; cookies?: Record<string, string>; }

export interface DelegateConfig {
  /** Maximum concurrent in-flight `delegate` child runs started by this agent (1–100, default 16). */
  maxParallel?: number;
  /** Default branch policy for delegated/spawned children (`"new"` default, or `"shared"`). */
  defaultBranch?: "new" | "shared";
}

export interface AgentConfig {
  runLimits?: RunLimitsConfig | null;
  engine?: AgentEngine;
  model?: string;
  instructions?: string;
  language?: string | null;
  definition?: string;
  tools?: Array<ToolDefinition | LocalTool<any, any>>;
  credentials?: Array<string | { credential: string | null; env?: string; git?: { username: string } }> | null;
  mcpServers?: McpServerConfig[];
  toolIdentity?: { subject: string; context?: Record<string, unknown> };
  builtins?: BuiltinCategory[];
  /** Allowlist including camelrun.decide and camelrun.extract. Null restores all enabled builtins. */
  builtinTools?: string[] | null;
  skills?: string[];
  queue?: QueueConfig;
  repoId?: string | null;
  branch?: string;
  spendLimitUsd?: number;
  idleTtlSeconds?: number;
  compactThresholdTokens?: number;
  compactOnIdle?: CompactOnIdleConfig | null;
  dreaming?: DreamingConfig;
  browser?: BrowserConfig | null;
  webProviders?: WebProviders | null;
  search?: SearchConfig | null;
  /** Read-only workspace or read-only subtrees, enforced by the sandbox's mounts (bash included); `null` clears it. */
  workspace?: WorkspaceAccess | null;
  /**
   * Packages and setup commands installed once as the sandbox user (every VM boots from the result), plus the VM's
   * `instanceType`, `idleTimeoutSeconds` (how long a VM stays up after a command: 60-540 s at `standard-2`, less at
   * larger sizes; absent: the account's default), and `prewarm` (`"auto"` | `"always"` | `"never"`, default `"auto"`).
   * Replaced as a whole; `null` clears it (the bare image at the default instance type, idle window, and prewarm mode).
   */
  sandbox?: (SandboxEnvironment & {
    instanceType?: SandboxInstanceType | null;
    idleTimeoutSeconds?: number | null;
    prewarm?: SandboxPrewarmMode | null;
  }) | null;
  /** The default verify step of the agent's runs (see `RunOptions.verify`); `null` clears it. */
  verify?: RunVerifySpec | string | null;
  /** Concurrency and delegation settings (`{ maxParallel?: number }`); `null` clears back to defaults. */
  delegate?: DelegateConfig | null;
}
/** Custom Cloudflare Containers resources. All three fields are required. */
export interface CustomSandboxInstanceType {
  /** 0.0625–8 vCPU. */
  vcpu: number;
  /** 256–24576 MiB, whole numbers only. */
  memoryMib: number;
  /** 2000–40000 MB, whole numbers only. The image must fit on this disk. */
  diskMb: number;
}
/**
 * Named workspace sizes (see API_V2.md, `sandbox.instanceType`): `standard-2` (the hosted default: 1 vCPU, 6 GiB, 12 GB),
 * `standard-1` (the cheaper option: 1/2 vCPU, 4 GiB, 8 GB), `standard-3` (2 vCPU, 8 GiB, 16 GB), `standard-4` (4 vCPU, 12 GiB, 20 GB).
 */
export type NamedSandboxInstanceType = "standard-1" | "standard-2" | "standard-3" | "standard-4";
export type SandboxInstanceType = NamedSandboxInstanceType | CustomSandboxInstanceType;
export type SandboxInstanceKey = NamedSandboxInstanceType | `custom:${number}:${number}:${number}`;
/** Workspace VM prewarm policy (`sandbox.prewarm`): `"auto"` (default), `"always"`, or `"never"`. */
export type SandboxPrewarmMode = "auto" | "always" | "never";
/** A sandbox environment (see API_V2.md, `sandbox`). */
export interface SandboxEnvironment {
  packages?: { system?: string[]; pip?: string[]; npm?: string[]; cargo?: string[]; go?: string[] };
  setup?: Array<string | { command: string; cwd?: string }>;
  env?: Record<string, string>;
  files?: Array<{ path: string; data: string }>;
  /** Background services every VM starts and supervises (see API_V2.md, `sandbox.services`); not built into the snapshot. */
  services?: SandboxService[];
  /** Absolute directories every command of the sandbox sees (/app, /logs, ...); see API_V2.md, `sandbox.layout`. */
  layout?: SandboxLayout;
  /**
   * A Dockerfile to translate into packages, setup, env and files (see API_V2.md, `sandbox.dockerfile`). Lines the
   * sandbox does not reproduce are a 400 unless `dockerfileStrict: false`, which keeps them as `dockerfileUnmapped`.
   */
  dockerfile?: string;
  /** The files COPY and ADD read, context-relative path to UTF-8 text (with `dockerfile`; not stored as such). */
  buildContext?: Record<string, string>;
  dockerfileStrict?: boolean;
  /** Output only: the Dockerfile lines accepted with `dockerfileStrict: false`. */
  dockerfileUnmapped?: DockerfileUnmapped[];
}
/** `workspace`: a workspace directory, committed; `env`: the environment snapshot's; `tmp`: empty on every VM start. */
export interface SandboxLayoutPath {
  source: "workspace" | "env" | "tmp";
  /** workspace: the workspace-relative directory (default: the layout path without its leading '/'). */
  path?: string;
}
export interface SandboxLayout {
  paths: Record<string, SandboxLayoutPath | SandboxLayoutPath["source"]>;
  /** Where the sandbox's shell starts (a layout path or inside one); default /workspace. */
  workdir?: string;
}
export interface DockerfileUnmapped {
  line: number;
  instruction: string;
  reason: string;
}
/** `POST /v2/sandbox/dockerfile`: a Dockerfile's translation, nothing stored. */
export interface DockerfileTranslation {
  sandbox: SandboxEnvironment | null;
  unmapped: DockerfileUnmapped[];
  ignored: Array<{ line: number; instruction: string; args: string }>;
  base: { ref: string; image: string; tag: string; digest?: string; family: string };
  suggestedLayout: SandboxLayout | null;
}
/** A run's verify step (see API_V2.md, "Verify step"). */
export interface RunVerifySpec {
  command: string;
  /** 1 to 1170 (default 600). */
  timeoutSeconds?: number;
  /**
   * Environment variables for the command. API reads return each key with `"***"`; sending `"***"` back on agent or
   * definition updates (or a run with the same `command` and `cwd` as the agent default) keeps the saved value.
   */
  env?: Record<string, string>;
  cwd?: string;
}
export interface RunVerification {
  status: "running" | "passed" | "failed" | "timed_out" | "error";
  command: string;
  startedAt: number;
  durationMs?: number;
  exitCode?: number;
  stdout?: string;
  stderr?: string;
  stdoutBytes?: number;
  stderrBytes?: number;
  stdoutTruncated?: boolean;
  stderrTruncated?: boolean;
  /** Number of execution attempts (1 normally; >1 when resumed/retried after an agent restart). */
  attempts?: number;
  error?: { code: string; message: string };
}
/** A long-running process the sandbox starts with every VM (a database, a cache, an app server). */
export interface SandboxService {
  /** 1-63 of `a-z0-9_-`; its log is `$CAMELRUN_SERVICES_DIR/<name>.log`. */
  name: string;
  command: string;
  /** Absolute; default `/workspace`. */
  cwd?: string;
  env?: Record<string, string>;
  /** Exactly one of `command` (exits 0 once ready) or `port` (127.0.0.1 accepts); `timeoutS` 1-300, default 30. */
  ready?: { command?: string; port?: number; timeoutS?: number };
  /** Default `always`; restarts back off from 1 s to 30 s. */
  restart?: "always" | "on-failure" | "never";
}
/** An environment's build: `pending` until built, then `ready` or `failed` (with the install log's tail). */
export interface SandboxEnvStatus {
  envKey?: string;
  state: "pending" | "ready" | "failed";
  error?: { code: string; message: string; logTail?: string };
  updatedAt?: number;
  snapshotBytes?: number;
  buildMs?: number;
  /** Where the build's time went, per stage (`single`, or `system` then `tenant`), in ms. */
  buildPhases?: Array<{
    stage: "single" | "system" | "tenant";
    queueMs: number;
    containerStartMs?: number;
    installMs?: number;
    statusWaitMs?: number;
    snapshotMs?: number;
    totalMs?: number;
  }>;
}
/** `readOnly`: nothing the agent runs can change /workspace. `readOnlyPaths`: only those subtrees are read-only. */
export interface WorkspaceAccess { readOnly?: boolean; readOnlyPaths?: string[]; }
export type UpsertAgentInput = AgentConfig;
export type AgentUpsertInput = AgentConfig;
export type AgentDetail = AgentSummary;
export interface UpsertOptions {
  /** Fail with HTTP 412 if the agent key (`agent_exists`) or definition slug (`definition_exists`) already exists. */
  createOnly?: boolean;
}
export type DefinitionConfig = Omit<AgentConfig, "tools" | "definition" | "toolIdentity"> & { name?: string; tools?: ToolDefinition[]; };
export interface AgentDefinition extends DefinitionConfig { slug: string; config: DefinitionConfig; createdAt?: number; updatedAt?: number; }

export interface SkillUpsertInput {
  name?: string;
  description?: string;
  tags?: string[];
  markdown: string;
  files?: Record<string, string>;
}

export interface SkillSummary {
  slug: string;
  name: string;
  description: string;
  tags: string[];
  version: number;
  contentHash: string;
  files: string[];
  createdAt: number;
  updatedAt: number;
}

export interface SkillRecord {
  slug: string;
  name: string;
  description: string;
  tags: string[];
  version: number;
  contentHash: string;
  markdown: string;
  files: Record<string, string>;
  createdAt: number;
  updatedAt: number;
}

export interface ListSkillsOptions {
  prefix?: string;
  tag?: string;
}

export interface LatestRun {
  id: string;
  status: Exclude<RunStatus, "queued">;
  at: number;
  error?: { code: string; providerError?: string };
}

export interface ListAgentsOptions {
  limit?: number;
  cursor?: string;
  /** Agents whose key starts with this, ignoring case, or whose id does. Older servers match the key's case. */
  prefix?: string;
  definitionId?: string;
  order?: "recent" | "id";
}

export interface AgentListPage {
  agents: AgentSummary[];
  nextCursor?: string;
  total: number;
  /** Account-wide failed runs and affected agents in the last 24 hours, omitted by older servers. */
  failures24h?: { runs: number; agents: number };
}

/** `DELETE /v2/agents/:idOrKey` and `GET /v2/agents/:id/deletion`. */
export interface AgentDeletion {
  object: "agent_deletion";
  agentId: string;
  agentKey: string | null;
  /** `deleting` until the background deletion finishes; `failed` when its retries ran out (DELETE again). */
  status: "deleting" | "deleted" | "failed";
  deletionId: string;
  statusUrl: string;
  requestedAt: number | null;
  deletedAt: number | null;
  workflowState: string | null;
  error: { message: string } | null;
  /** Whether the agent's provisioned repo is kept (absent while its object runs code from before the option). */
  keepRepo?: boolean;
}

export interface AgentDeleteOptions {
  /** Poll until the deletion is `deleted` or `failed` (default false: return the accepted deletion). */
  wait?: boolean;
  /** With `wait`: give up after this long (default 120000). */
  timeoutMs?: number;
  /** Keep the repo camelRun provisioned for the agent (default false: it is deleted with the agent when unused). */
  keepRepo?: boolean;
}

export interface AgentSummary {
  runLimits?: RunLimitsConfig | null;
  /** The default verify step of the agent's runs, when set. */
  verify?: RunVerifySpec;
  /** The model the agent runs on now; `model` is `camelrun/default` for one that follows the account default. */
  effectiveModel?: string;
  /** Its model key set, if any. */
  keyScope?: string | null;
  id: string;
  key: string;
  engine?: AgentEngine;
  agentToken?: string;
  repoId?: string | null;
  lineage?: string | null;
  branch?: string;
  commit?: string;
  model?: string;
  instructions?: string;
  language?: string | null;
  definition?: string | null;
  skills?: string[];
  compactThresholdTokens?: number;
  compactOnIdle?: CompactOnIdleConfig;
  browser?: BrowserConfig;
  webProviders?: WebProviders;
  search?: SearchConfig;
  workspace?: WorkspaceAccess;
  /** Concurrency and delegation settings when explicitly configured. */
  delegate?: DelegateConfig;
  /**
   * The environment, if any, and the instance type the agent's VMs start at (always present on a single-agent read),
   * plus the idle window and prewarm mode when explicitly set.
   */
  sandbox?: SandboxEnvironment & {
    instanceType?: SandboxInstanceType;
    idleTimeoutSeconds?: number;
    prewarm?: SandboxPrewarmMode;
  };
  sandboxStatus?: SandboxEnvStatus;
  status?: "idle" | "running" | (string & {});
  activeRunId?: string | null;
  messageCount?: number;
  lastRun?: RunRecord | null;
  latestRun?: LatestRun | null;
  needsInput?: boolean;
  failedRuns24h?: number;
  forkedFrom?: { agentId: string; atSeq: number; atCommit?: string };
  created?: boolean;
  createdAt?: number;
  updatedAt?: number;
}

export type RunAdmissionMode = "reject" | "queue";
export type RunStatus = "queued" | "running" | "input_required" | "completed" | "failed" | "cancelled";

/** A file already written to the agent's repository. */
export interface RunFile {
  path: string;
  commit: string;
  contentType: string;
}

export interface TraceOptions {
  /** W3C traceparent header for the run creation request. */
  traceparent?: string;
}
export interface RunOptions extends RunLimitsConfig, TraceOptions {
  runLimits?: RunLimitsConfig | null;
  actor?: string;
  files?: RunFile[];
  idempotencyKey?: string;
  whileRunning?: "queue" | "steer";
  /** Queue by default at the tenant rate or concurrency limit. Use `"reject"` for an immediate 429. */
  admission?: RunAdmissionMode;
  wait?: boolean;
  outputSchema?: Record<string, unknown>;
  /** Corrective retries when the answer does not match `outputSchema`: default 0 (opt-in), max 5. */
  outputSchemaRetries?: number;
  maxSteps?: number;
  spendLimitUsd?: number | null;
  supersedeInputs?: boolean;
  /** Short-lived browser tokens for this run's browser sessions, each for one exact origin; never stored past the run. */
  browserCredentials?: RunBrowserCredential[];
  /** A command run in the sandbox after the agent's turns, recorded as `verification`; `null` skips the agent's default. */
  verify?: RunVerifySpec | string | null;
  throwOnError?: boolean;
  signal?: AbortSignal;
}
export interface StatelessRunOptions extends RunLimitsConfig {
  runLimits?: RunLimitsConfig | null;
  admission?: RunAdmissionMode;
  input: string;
  model?: string;
  instructions?: string;
  language?: string | null;
  outputSchema?: Record<string, unknown>;
  tools?: ToolDefinition[];
  maxSteps?: number;
  spendLimitUsd?: number | null;
}

export interface HumanInput {
  id: string;
  runId?: string;
  toolCallId?: string;
  kind?: "approval" | "question" | (string & {});
  type?: "approval" | "question" | (string & {});
  prompt?: (Record<string, unknown> & { summary?: string; person?: { id: string; name?: string } }) | string;
  status?: "pending" | "answered" | "denied" | "expired" | "superseded" | "cancelled" | (string & {});
  expiresAt?: number;
  approved?: boolean;
  answer?: unknown;
}
export interface RunToolCall { id: string; name: string; ok: boolean; }
export interface RunUsage {
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens?: number;
  cacheWriteTokens?: number;
  costUsd: number;
  costSource?: "openrouter" | "estimate";
  vmMs: number;
  /** What `vmMs` cost (included in `costUsd`): each command's VM time at its instance type's price, Cloudflare's cost. */
  vmUsd?: number;
  /** `vmMs` by named size or `custom:<vcpu>:<memoryMib>:<diskMb>`. */
  vmMsByInstanceType?: Partial<Record<SandboxInstanceKey, number>>;
  agentMs?: number;
  /** web_search calls a provider answered, and their cost (included in `costUsd`). */
  webSearches?: number;
  webFetches?: number;
  webExtracts?: number;
  webScreenshots?: number;
  webSearchUsd?: number;
  /** Browser tool calls, the browser time they used, and its cost (Chromium $0.09 per browser-hour, Kitesurf $0 in beta; included in `costUsd`). */
  browserCalls?: number;
  browserMs?: number;
  browserUsd?: number;
  /** ms the run's commands waited for the sandbox environment's build, and for VMs to boot (not billed as VM time). */
  environmentWaitMs?: number;
  vmBootMs?: number;
  byok?: boolean;
}

export interface OutputGrade {
  /** `valid`, `invalid` (still not matching after all retries), or `unchecked` (the schema could not be compiled). */
  status: "valid" | "invalid" | "unchecked";
  /** Answers graded, including the final one (retries + 1). */
  attempts: number;
  retries: number;
  maxRetries: number;
  errors: string[];
}

/** The body of `AgentHandle.answerInput` (`POST /v2/agents/:idOrKey/inputs/:inputId`). */
export interface AnswerInputPayload {
  /** Approve (`true`) or decline (`false`). Required for approval inputs; defaults to `true` for questions. */
  approved?: boolean;
  /** The answer to a question, form or client tool input. */
  answer?: unknown;
  /**
   * The reason for a decline, at most 4000 characters. Only with `approved: false` (anything else is a 400); the
   * agent's model reads it with the denial.
   */
  message?: string;
  /** Wait for the resumed run to settle (default `true`). */
  wait?: boolean;
  /** The run's actor, when the run has one (a tenant key only). */
  actor?: string;
}

interface ResponseTokens {
  /** All input, including cache reads and writes. */
  inputTokens: number;
  cachedInputTokens: number;
  cacheWriteTokens: number;
  uncachedInputTokens: number;
  /** All output, including provider-reported reasoning. */
  outputTokens: number;
  reasoningTokens: number;
  costUsd: number;
  costPending?: true;
}

export interface RunResponseUsage extends ResponseTokens {
  /** Zero-based position within the run. */
  index: number;
  kind: "response" | "compaction";
  provider: string;
  model: string;
  byok: boolean;
  responseId?: string;
  costSource?: RunUsage["costSource"];
}

/** Whole-run totals, independent of the page returned. */
export interface RunResponseTotals extends ResponseTokens {
  modelTokensCostUsd: number;
  vmUsd: number;
  agentTimeUsd: number;
  toolCostUsd: number;
  reconciles: boolean;
}

export type RunReadOptions = { include: "responses"; responseOffset?: number } | { include: "children" };

export interface RunRecord<TOutput = unknown> {
  runLimits?: RunLimitsConfig | null;
  actor?: string;
  id: string;
  agentId: string;
  idempotencyKey: string | null;
  startedAt: number;
  endedAt?: number;
  /** Epoch ms when the run entered the per-tenant admission queue. */
  queuedAt?: number;
  /** 1-based FIFO position in the per-tenant admission queue while `status === "queued"`. */
  queuePosition?: number;
  /** Pass as history's `after` cursor to read from the start of this run. */
  historyAfter?: number;
  status: RunStatus;
  text: string;
  output: TOutput | null;
  /** Present when the run had an `outputSchema`: how the final answer fared against it. */
  outputGrade?: OutputGrade;
  /** The run's verify step and, once it ran, its result. */
  verify?: RunVerifySpec;
  verification?: RunVerification;
  batchedInto: string | null;
  inputs: HumanInput[];
  toolCalls: RunToolCall[];
  /**
   * Paths the run changed, bounded: at most 50, leaving out package-manager and tool caches (node_modules, .git,
   * .cache, the pnpm store and similar). The full set of changes is in the agent's workspace.
   */
  filesChanged: string[];
  filesChangedSource?: "sandbox_writes";
  /** Distinct sandbox paths written, including .git. Use the artifact's filesCount for Git changes. */
  filesChangedCount?: number;
  /** How many changed paths are in cache directories and so not listed in `filesChanged`. */
  filesChangedHidden?: number;
  /** True when more paths outside cache directories changed than `filesChanged` lists. */
  filesChangedTruncated?: boolean;
  usage: RunUsage;
  /** Opt in with include: "children". Usage stays per run. A deleted child's cost and tree total are null. */
  children?: Array<{ agentId: string; agentKey: string; runId: string; status: RunStatus | "unavailable"; costUsd: number | null }>;
  treeCostUsd?: number | null;
  /** Opt in with include: "responses". Null when response usage is unavailable. */
  responses?: RunResponseUsage[] | null;
  totals?: RunResponseTotals | null;
  nextResponseOffset?: number;
  error: string | { code?: string; message: string } | null;
}

export interface AgentEvent {
  seq: number;
  runId?: string | null;
  type: string;
  event?: unknown;
  data?: Record<string, unknown> | unknown;
  createdAt?: number;
  [key: string]: unknown;
}

export interface HistoryMessage {
  seq?: number;
  runId?: string | null;
  role: "system" | "user" | "assistant" | "tool" | (string & {});
  content: unknown;
  tokensEst?: number;
  createdAt?: number;
}

export interface RepoRefLease { holder: string; epoch: number; expiresAt: number; }
export interface RepoRefInfo { name: string; commit: string; tree: string; updatedAt: number; lease?: RepoRefLease | null; }
export interface RepoInfo { repoId: string; name?: string | null; lineage: string; defaultRef: string; commit: string; tree?: string; createdAt?: number; refs?: RepoRefInfo[]; }
export interface RepoEntry { path: string; type: "file" | "dir" | (string & {}); size: number; mode: number; hash: string; }
export interface RepoPutFile { path: string; content?: string; base64?: string; blob?: string; mode?: number; }
export interface RepoMoveFile { from: string; to: string; }
export interface RepoBlobUploadResult { hash: string; size: number; stored: boolean; }
export interface RepoForkInput { name?: string; sourceRef?: string; atCommit?: string; shallow?: boolean; }
export type RepoBlobUploadData = Uint8Array | (() => Uint8Array | ByteStreamLike | Promise<Uint8Array | ByteStreamLike>);
export interface RepoBlobUploadOptions { size?: number; signal?: AbortSignal; maxRetries?: number; }
export interface RepoSyncProgress { filesDone: number; filesTotal: number; bytesDone: number; bytesTotal: number; }
export interface RepoSyncFileEntry { path: string; size: number; mode?: number; hash: () => string | Promise<string>; open: () => Uint8Array | ByteStreamLike | Promise<Uint8Array | ByteStreamLike>; }
export interface RepoSyncOptions { ref?: string; message?: string; expectedCommit?: string; concurrency?: number; maxRetries?: number; signal?: AbortSignal; onProgress?: (progress: RepoSyncProgress) => void; }
export interface RepoSyncResult { repoId: string; ref: string; commit: string; uploaded: number; inline: number; deleted: number; unchanged: number; chunks: number; }
export interface RepoWriteInput {
  ref?: string; expectedCommit?: string; holder?: string; author?: string; message?: string;
  puts?: RepoPutFile[]; deletes?: string[]; moves?: RepoMoveFile[];
  path?: string; content?: string; base64?: string; blob?: string; mode?: number;
}
export interface RepoWriteResult { commit: string; tree: string; changed: string[]; totalBytes: number; }
export interface RepoReadResult { commit: string; path: string; size: number; mode: number; binary: boolean; content: string | null; base64: string | null; }
export interface RepoGrepMatch { path: string; line: number; column: number; text: string; }
export interface RepoCommit { commit: string; tree: string; parents: string[]; author: string; message: string; createdAt: number; }
export interface RepoUpdateRefInput { ref: string; commit?: string; expectedCommit?: string; holder?: string; delete?: boolean; }
export interface RepoUpdateRefResult { ref: string; commit: string; tree: string; }
export interface RepoLeaseRefInput { ref: string; holder: string; ttlMs?: number; release?: boolean; }
export interface RepoLeaseRefResult { ref: string; commit: string; tree: string; holder: string; epoch: number; expiresAt: number; }
export interface RepoDiffOptions { from: string; to?: string; path?: string; statOnly?: boolean; maxBytes?: number; contextLines?: number; }
export interface RepoDiffFile {
  path: string;
  status: "added" | "modified" | "deleted";
  oldHash?: string;
  newHash?: string;
  oldSize?: number;
  newSize?: number;
  additions?: number;
  deletions?: number;
  binary?: boolean;
  patch?: string;
  truncated?: boolean;
}
export interface RepoDiffResult {
  from: string;
  to: string;
  fromTree?: string;
  toTree?: string;
  identical: boolean;
  summary: { added: number; modified: number; deleted: number; totalFiles: number };
  files: RepoDiffFile[];
  truncated: boolean;
}
export type RepoTokenMode = "read" | "write";
export interface RepoTokenCreateInput { mode: RepoTokenMode; ttlSeconds?: number; label?: string; }
export interface RepoTokenSummary {
  id: string;
  repoId: string;
  mode: RepoTokenMode;
  label: string | null;
  createdAt: number;
  expiresAt: number;
  createdBy: string | null;
  revokedAt: number | null;
  lastUsedAt: number | null;
}
export interface RepoTokenCreated {
  id: string;
  token: string;
  repoId: string;
  mode: RepoTokenMode;
  label: string | null;
  createdAt: number;
  expiresAt: number;
  createdBy: string | null;
}
export interface RepoTokenRevokeResult { id: string; repoId: string; revoked: true; revokedAt: number; }

/** Defaults to cloudflare/clef-2. Alternatives include cloudflare/clef, cloudflare/clef-omni, cloudflare/clef-flash,
 * cloudflare/typesafe/jev-1.14.0, openrouter/typesafe/jev-1.14 and openrouter/typesafe/jev-1.13. */
export interface DecisionRequest<TChoice extends string = string> { input: string; choices: readonly TChoice[]; instructions?: string; model?: string; }
export interface DecisionResult<TChoice extends string = string> { model?: string; choice: TChoice; confidence: number; scores: Record<TChoice, number>; costUsd: number; }

export interface ChannelConfig {
  id?: string;
  name?: string;
  kind?: "slack" | "email" | "http" | (string & {});
  type?: "slack" | "email" | "http" | (string & {});
  definition?: string;
  agentConfig?: AgentConfig;
  outboundUrl?: string;
  secret?: string;
  [key: string]: unknown;
}
export interface ChannelInfo extends ChannelConfig { id: string; createdAt?: number; }
export interface ModelInfo {
  id: string;
  provider: string;
  available: boolean;
  aliases?: string[];
  pricingNote?: string;
  pricingUrl?: string;
  unavailableReason?: string;
  retiredOn?: string;
  replacement?: string;
  [key: string]: unknown;
}
export interface ListModelsOptions { provider?: string; includeUnavailable?: boolean; keyScope?: string; }

export type RepoWebhookEventType = "repo.checkpoint" | "repo.forked" | "repo.restored";
export type RepoEventSource = "api" | "mcp" | "agent" | "auto_checkpoint" | "channel";
export interface RepoFileChangeCounts {
  added: number;
  modified: number;
  deleted: number;
}
export interface RepoCheckpointEventData {
  repoId: string | null;
  lineage: string;
  tenantId: string;
  ref: string;
  commit: string;
  parentCommit: string | null;
  firstCommit?: string;
  commitCount: number;
  seq: number;
  source: RepoEventSource;
  actor?: string;
  changes?: RepoFileChangeCounts;
  coalesced: boolean;
  windowMs?: number;
}
export interface RepoForkedEventData {
  repoId: string;
  lineage: string;
  tenantId: string;
  ref: string;
  commit: string;
  sourceRepoId: string | null;
  sourceLineage: string;
  sourceRef?: string;
  atCommit: string;
  source: "api" | "agent";
  actor?: string;
}
export interface RepoRestoredEventData {
  repoId: string | null;
  lineage: string;
  tenantId: string;
  ref: string;
  commit: string;
  parentCommit: string;
  previousCommit: string;
  targetCommit: string;
  seq: number;
  source: "api" | "agent";
  actor?: string;
}

export interface OtelExportInput {
  endpoint: string;
  /** Replaces all stored headers. Omit to clear them. */
  headers?: Record<string, string>;
}

export interface OtelExportView {
  /** Null for the account default. An agent lookup shows the override alone. */
  agentId: string | null;
  configured: boolean;
  endpoint: string | null;
  /** Values are always masked. */
  headers: Record<string, string>;
  status: {
    pending: number;
    failed: number;
    dropped: number;
    lastError: string | null;
    lastSuccessAt: number | null;
  };
  test?: { ok: boolean; error?: string };
}

export type WebhookDeliveryError = `http_${number}` | "timeout" | "redirect" | "invalid_webhook_url" | "network";
export interface WebhookDelivery {
  at: number;
  eventId: string;
  eventType: string;
  ok: boolean;
  status: number | null;
  error: WebhookDeliveryError | null;
  attempt: number;
  durationMs: number;
}
export interface WebhookEndpoint {
  id: string;
  url: string;
  events: string[];
  enabled?: boolean;
  secret?: string;
  createdAt?: number;
  lastDelivery?: WebhookDelivery | null;
  lastSuccessAt?: number | null;
  consecutiveFailures?: number;
}
export interface WebhookUpdateInput {
  url?: string;
  events?: string[];
  enabled?: boolean;
}
export interface WebhookTestResult {
  delivery: WebhookDelivery;
}

export type ScheduleCreateInput = {
  id?: string; cron?: string; cronExpr?: string; timeZone?: string; intervalSeconds?: number; runAt?: string | number; enabled?: boolean;
} & (
  | { prompt: string; workflow?: never }
  | { prompt?: never; workflow: { input?: unknown; budgetUsd?: number } & ({ code: string; codeRef?: never } | { codeRef: string; code?: never }) }
);
export interface AgentSchedule { id: string; lastWorkflowId?: string; lastTaskId?: string; prompt: string; workflow?: { codeRef?: string; budgetUsd?: number }; cron?: string | null; cronExpr?: string | null; timeZone?: string; intervalSeconds?: number | null; nextDueAt?: number | null; nextRunAt?: number | null; enabled?: boolean; }
export interface WorkflowPerModelUsage {
  steps: number;
  costUsd: number;
}

export interface WorkflowRunResult<TResult = unknown> {
  workflowId?: string; scope?: string; status?: "running" | "completed" | "failed" | (string & {});
  result?: TResult; output?: TResult; logs?: string[]; stepsExecuted?: number; cachedSteps?: number;
  costUsd?: number; perModel?: Record<string, WorkflowPerModelUsage>;
  error?: { code: string; message: string } | null; startedAt?: number; endedAt?: number | null;
  resumeCount?: number; resumedAt?: number | null;
  /** @deprecated never set by the runtime; read `workflowId`. */
  id?: string;
  [key: string]: unknown;
}

// ---- Swarms / Fan-out Batches ----

export type SwarmBranchMode = "new" | "inherit" | "shared" | "none" | (string & {});

export interface SwarmWorkerConfig {
  model?: string;
  instructions?: string;
  keyScope?: string | null;
  language?: string | null;
  builtins?: BuiltinCategory[];
  builtinTools?: string[];
  skills?: string[];
  tools?: ToolDefinition[];
  mcpServers?: McpServerConfig[];
  repoId?: string | null;
  branch?: string;
  spendLimitUsd?: number;
  maxSteps?: number;
  browser?: BrowserConfig | null;
  webProviders?: WebProviders | null;
  search?: SearchConfig | null;
  workspace?: WorkspaceAccess | null;
  sandbox?: AgentConfig["sandbox"];
}

export type SwarmTarget =
  | string
  | { agent: string }
  | ({ definition: string } & Partial<SwarmWorkerConfig>)
  | { config: SwarmWorkerConfig };

export interface SwarmItemInput {
  prompt?: string;
  input?: unknown;
  target?: SwarmTarget;
  metadata?: Record<string, unknown> | null;
  outputSchema?: Record<string, unknown> | null;
  spendLimitUsd?: number;
  timeoutSeconds?: number;
  branch?: SwarmBranchMode;
  collect?: string[];
  collectTo?: string;
  fork?: boolean;
  forkRepo?: boolean;
  keepAgent?: boolean;
  maxSteps?: number;
}

export interface SwarmRepoObjectInput {
  id?: string;
  github?: string;
  ref?: string;
  credential?: string;
}

export type SwarmRepoInput = string | SwarmRepoObjectInput;

export interface SwarmRepoSummary {
  source: "camelfs" | "github";
  repoId?: string;
  github?: string;
  ref?: string;
  baseCommit?: string;
  sourceSha?: string;
}

export interface SwarmItemDiffStat {
  added: number;
  modified: number;
  deleted: number;
  totalFiles: number;
}

export interface SwarmItemSkippedFile {
  path: string;
  size: number;
  limit?: number;
}

export interface SwarmGetItemOptions {
  includeDiff?: boolean;
  diffMaxBytes?: number;
}

export interface SwarmCreateInput {
  target?: SwarmTarget;
  items: Array<SwarmItemInput | string>;
  concurrency?: number;
  outputSchema?: Record<string, unknown> | null;
  /** Total spend budget for the whole swarm. */
  spendLimitUsd?: number;
  /** Alias for `spendLimitUsd`. */
  budgetUsd?: number;
  /** Default per-child spend limit (overridable per item). */
  itemSpendLimitUsd?: number;
  timeoutSeconds?: number;
  branch?: SwarmBranchMode;
  collect?: string[];
  collectTo?: string;
  fork?: boolean;
  forkRepo?: boolean;
  keepAgents?: boolean;
  keepAgent?: boolean;
  repo?: SwarmRepoInput;
  idempotencyKey?: string;
  metadata?: Record<string, unknown> | null;
  wait?: boolean;
}

export type SwarmStatus = "running" | "completed" | "failed" | "cancelled";
export type SwarmItemStatus = "pending" | "running" | "completed" | "failed" | "cancelled" | "skipped";

export interface SwarmProgress {
  total: number;
  pending: number;
  running: number;
  completed: number;
  failed: number;
  cancelled: number;
  skipped: number;
}

export interface SwarmAggregateUsage {
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens: number;
  cacheWriteTokens: number;
  costUsd: number;
  vmMs: number;
  agentMs: number;
}

export interface SwarmItemRecord<TOutput = unknown> {
  index: number;
  status: SwarmItemStatus;
  metadata: Record<string, unknown> | null;
  agentId: string | null;
  agentKey: string | null;
  runId: string | null;
  text: string | null;
  output: TOutput;
  summary: string | null;
  usage: RunUsage | null;
  costUsd: number;
  branch: string | null;
  collected?: string[];
  repoId?: string | null;
  forkCommit?: string | null;
  headCommit?: string | null;
  diffStat?: SwarmItemDiffStat | null;
  skipped?: SwarmItemSkippedFile[];
  filesChanged: string[];
  filesChangedSource?: "sandbox_writes";
  filesChangedCount?: number;
  filesChangedTruncated?: boolean;
  diff?: RepoDiffResult;
  error: { code: string; message: string } | null;
  startedAt: number | null;
  endedAt: number | null;
}

export interface SwarmSummary {
  id: string;
  status: SwarmStatus;
  phase?: "preparing";
  repo?: SwarmRepoSummary;
  idempotencyKey: string | null;
  target: SwarmTarget | null;
  concurrency: number;
  progress: SwarmProgress;
  costUsd: number;
  spendLimitUsd: number | null;
  itemSpendLimitUsd: number | null;
  budgetExceeded: boolean;
  usage: SwarmAggregateUsage;
  metadata: Record<string, unknown> | null;
  createdAt: number;
  startedAt: number;
  endedAt: number | null;
  cancelledAt: number | null;
  error: { code: string; message: string } | null;
}

export interface SwarmDetail<TOutput = unknown> extends SwarmSummary {
  items: Array<SwarmItemRecord<TOutput>>;
  nextCursor: string | null;
}

export interface SwarmIndexEntry {
  id: string;
  idempotencyKey: string | null;
  status: SwarmStatus;
  totalItems: number;
  completedItems: number;
  failedItems: number;
  costUsd: number;
  createdAt: number;
  endedAt: number | null;
}

export interface SwarmGetOptions {
  includeItems?: boolean;
  limit?: number;
  cursor?: string;
  status?: SwarmItemStatus;
}

export interface SwarmListOptions {
  limit?: number;
  status?: SwarmStatus;
}

export interface SwarmWaitOptions {
  pollIntervalMs?: number;
  timeoutMs?: number;
  includeItems?: boolean;
  limit?: number;
  signal?: AbortSignal;
}

export interface TranscribeInput {
  audioBase64?: string;
  file?: { arrayBuffer(): Promise<ArrayBuffer>; type?: string } | Uint8Array | ArrayBuffer;
  filename?: string; mimeType?: string; contentType?: string; url?: string; text?: string; model?: string; language?: string; prompt?: string;
}
/** File transcription returns text without word timestamps or speaker labels. */
export interface TranscriptionResult {
  text: string;
  id?: string;
  model?: string;
  language?: string | null;
  durationSeconds?: number | null;
  costUsd?: number;
  [key: string]: unknown;
}
export interface SpeechInput { input: string; voice?: string; model?: string; format?: string; }
export interface SpeechResult { audio?: Uint8Array; audioBase64?: string; contentType: string; id?: string; url?: string; costUsd?: number; }
export interface RenderImageOptions { files?: Record<string, string | { data: string }>; }
export interface RenderedImage { contentType: "image/png"; width: number; height: number; data: string; fallbackScripts?: string[]; }
export interface GenerateImageInput {
  prompt: string;
  model?: string;
  size?: string;
  quality?: string;
  background?: string;
  images?: Array<{ data: string; mediaType?: string } | { mediaId: string }>;
  /** @deprecated The service determines the output format. Read contentType on the result. */
  format?: string;
}
export interface ImageRecord { id: string; url?: string; contentType?: string; sizeBytes?: number; base64?: string; data?: Uint8Array; prompt?: string; costUsd?: number; }

export class CamelRunError extends Error {
  readonly code: string;
  readonly status?: number;
  readonly run?: RunRecord<unknown>;
  /** Failed workflow start (HTTP 422), including its polling identifiers. */
  readonly workflow?: WorkflowRunResult;
  readonly retryAfterMs?: number;

  constructor(message: string, options?: { code?: string; status?: number; run?: RunRecord<unknown>; workflow?: WorkflowRunResult; retryAfterMs?: number; cause?: unknown }) {
    super(message, options?.cause !== undefined ? { cause: options.cause } : undefined);
    this.name = "CamelRunError";
    this.code = options?.code ?? "camelrun_error";
    this.status = options?.status;
    this.run = options?.run;
    this.workflow = options?.workflow;
    this.retryAfterMs = options?.retryAfterMs;
  }
}
