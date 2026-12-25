/** Local calendar windows use epoch milliseconds, inclusive start and exclusive end. */
export type Bounds = { since: number; until: number };
export type Page = { limit?: number; cursor?: string };
export type Poll = { pollMs?: number };

export type TimeScope = { tenantId: string; since: string | null; until: string | null; halfOpen: true };
export type QueryScope<Filters, Time = number | null> = {
  timeRange: { since: Time; untilExclusive: Time };
  filters: Filters;
};
export type CursorPage<Scope> = { count: number; truncated: boolean; nextCursor: string | null; scope: Scope };
export type SqlTable = "runs" | "steps" | "errors" | "admission_events" | "outcomes" | "events";
export type Coverage = {
  source: "runs_index" | "iceberg"; dataStartAt: string | null; freshnessLagMs: number | null;
  queueDepth: number | null; deliveryFailures: number | null; deliveryDrops: number | null;
  truncated: boolean; sampled: false; pipelineConfigured: { runs: boolean; steps: boolean; errors: boolean } | null;
  costs: {
    pendingCount: number | null; unresolvedCount: number | null; estimatedCount: number | null;
    unpricedCount: number | null; estimatedNote: string; openrouterPricingUrl: string;
  };
  unavailableTables?: { table: SqlTable; status: "not_available_yet"; reason: string }[]; note?: string;
};
type SqlPage = {
  countName: "rows"; count: number; limit: number; truncated: boolean; cut: boolean;
  columns: { name: string; type: string }[]; coverage: Coverage;
};
type SqlScope = { tenantId: string; tables: SqlTable[]; limit: number; oauthTotalsOnly: boolean };
export type SqlResult<Row> = SqlPage & {
  scope: SqlScope & { sql: string }; rows: (Row & { consoleUrl?: string })[];
};
export type StepsQuery = Bounds & { runId: string; limit: number };
/** Report the requested filters in place of the generated SQL. */
export type Steps = SqlPage & { scope: SqlScope & { query: StepsQuery }; steps: Step[] };

// Settings shared by reusable agents and resolved sessions.
type Builtin = "files" | "images" | "bash" | "codemode" | "delegate" | "workflows" | "telemetry"
  | "web_search" | "web_fetch" | "web_extract" | "web_screenshot" | "human" | "skills"
  | "browser" | "swarm" | "tool_search" | "history";
type RunLimits = {
  maxCostUsd?: number | null; maxOutputTokens?: number | null; maxTurnOutputTokens?: number | null;
  streamIdleTimeoutSeconds?: number | null; maxTurnDurationSeconds?: number | null; maxIdenticalToolSteps?: number | null;
};
type Verify = { command: string; timeoutSeconds?: number; env?: Record<string, string>; cwd?: string };
type Credential = { credential: string | null; env?: string; git?: { username: string } };
type Network = { allowedHosts: string[]; blockedHosts?: string[]; packageManagers?: boolean };
type Workspace = {
  readOnly?: boolean; readOnlyPaths?: string[]; sessionDir?: boolean; memoryDir?: boolean; rootUsers?: boolean;
};
type Delegate = { maxParallel?: number; defaultBranch?: "new" | "shared" };
type WebProviders = { enabled?: boolean; order?: ("context" | "firecrawl")[] };
type SearchProvider = "cloudflare-ceramic" | "cloudflare-exa" | "cloudflare-linkup" | "exa" | "brave" | "parallel";
type Search = { provider?: SearchProvider; fallback?: SearchProvider[] };
type Browser = {
  evaluate?: boolean; credentials?: string[]; maxSessions?: number; idleTimeoutSeconds?: number;
} & (
  | { provider: "cloudflare"; engine?: "kitesurf" | "chromium" }
  | { provider: "cdp" }
  | {
      provider: "browser-use"; proxyCountryCode?: string | null; profileId?: string;
      solveCaptchas?: boolean; enableRecording?: boolean; timeoutMinutes?: number;
    }
);
type ThinkingLevel = "off" | "minimal" | "low" | "medium" | "high" | "xhigh" | "max";
type DomainRules = { allowedDomains?: string[]; blockedDomains?: string[] };
type WebTools = {
  search?: DomainRules & { location?: { country?: string; city?: string; region?: string; timezone?: string } };
  fetch?: DomainRules & { maxContentTokens?: number };
};
type Store = { storeId: string; access: "read_only" | "read_write" };
type StoreInput = { storeId: string; access?: Store["access"] };
type Roster = { agents: string[]; inline: string | null };
type Checkout = { type: "branch"; name: string } | { type: "commit"; sha: string };
type GitHubRepo = {
  id: string; url: string; mountPath: string; checkout: Checkout | null; hasToken: boolean;
  readOnly?: true; credential?: string; ghEnv?: true;
};
type ToolSchema = { name: string; description?: string; parameters?: Record<string, unknown> };
type Tool = ToolSchema & {
  url?: string; headers?: Record<string, string>; requiresApproval?: boolean;
  deferred?: boolean; async?: boolean; callbackTimeoutMs?: number; client?: boolean;
  background?: boolean; mutating?: boolean; idempotent?: boolean;
};
export type McpServer = {
  name: string; url: string; headers?: Record<string, string>; audience?: string; allowTools?: string[];
  auth?: { type: "runtime"; tokenFormat?: "legacy" | "rfc9068" } | { type: "credential"; credential: string };
  denyTools?: string[]; mutatingTools?: string[]; idempotentTools?: string[]; readOnlyTools?: string[]; deferred?: boolean;
  vaultOAuth?: { facade: "cma" | "oai"; credentialId: string }; vaultWag?: { facade: "cma"; credentialId: string };
};
type NamedInstanceType = "standard-1" | "standard-2" | "standard-3" | "standard-4";
type InstanceType = NamedInstanceType | { vcpu: number; memoryMib: number; diskMb: number };
type Prewarm = "auto" | "always" | "never";
type PathSource = "workspace" | "env" | "tmp";
type Sandbox = {
  packages?: { system?: string[]; pip?: string[]; npm?: string[]; cargo?: string[]; go?: string[] };
  setup?: (string | { command: string; cwd?: string })[]; env?: Record<string, string>;
  files?: { path: string; data: string }[];
  services?: {
    name: string; command: string; cwd?: string; env?: Record<string, string>;
    ready?: { command?: string; port?: number; timeoutS?: number }; restart?: "always" | "on-failure" | "never";
  }[];
  layout?: { paths: Record<string, PathSource | { source: PathSource; path?: string }>; workdir?: string };
  dockerfile?: string; dockerfileUnmapped?: { line: number; instruction: string; reason: string }[];
};
type SandboxStatus = {
  envKey?: string; state: "pending" | "ready" | "failed"; error?: { code: string; message: string; logTail?: string };
  updatedAt?: number; snapshotBytes?: number; buildMs?: number; systemPackages?: string[];
  buildPhases?: {
    stage: "single" | "system" | "tenant"; queueMs: number; containerStartMs?: number; installMs?: number;
    statusWaitMs?: number; snapshotMs?: number; totalMs?: number; aptRetries?: number;
  }[];
};
type AgentSettings = {
  instructions?: string; model?: string; thinkingLevel?: ThinkingLevel; skills?: string[];
  builtins?: Builtin[]; builtinTools?: string[] | null;
};

// An agent can omit a setting or clear an inherited value.
export type AgentConfig = AgentSettings & {
  /** v3 tools that can end a run with a handoff. */
  handoffTools?: string[];
  agent?: string; engine?: "pi"; keyScope?: string | null; language?: string | null; tools?: Tool[]; mcpServers?: McpServer[];
  toolIdentity?: { subject: string; context?: Record<string, unknown> }; approvalRequired?: string[];
  network?: Network | null; webTools?: WebTools | null; webProviders?: WebProviders | null;
  runLimits?: RunLimits | null; credentials?: Credential[] | null;
  queue?: { mode?: "each" | "batch"; windowMs?: number }; repoId?: string | null; branch?: string;
  spendLimitUsd?: number; idleTtlSeconds?: number; compactThresholdTokens?: number;
  compactOnIdle?: { enabled?: boolean; idleSeconds?: number; minTokens?: number; keepRecentTokens?: number } | null;
  dreaming?: { enabled?: boolean; idleSeconds?: number; instructions?: string; budgetUsd?: number };
  history?: { enabled?: boolean } | null; browser?: Browser | null; search?: Search | null; workspace?: Workspace | null;
  delegate?: Delegate | null; delegateRoster?: Roster | null; workflowRoster?: Roster | null;
  memoryStores?: (string | (StoreInput & { instructions?: string | null }))[] | null;
  historyStores?: (string | StoreInput)[] | null;
  githubRepos?: {
    url: string; credential?: string | null; mountPath?: string | null; checkout?: Checkout | null; readOnly?: boolean;
  }[] | null;
  sandbox?: (Sandbox & {
    buildContext?: Record<string, string>; dockerfileStrict?: boolean;
    instanceType?: InstanceType | null; idleTimeoutSeconds?: number | null; prewarm?: Prewarm | null;
  }) | null;
  verify?: Verify | string | null;
  prompt?: string; idempotencyKey?: string; whileRunning?: "queue" | "steer"; admission?: "queue" | "reject"; wait?: boolean;
  outputSchema?: Record<string, unknown> | null; outputSchemaRetries?: number | null; maxSteps?: number;
  supersedeInputs?: boolean; modelNeedsChoosing?: string;
};
export type Agent = {
  /** Stable agent ID and display name from v3. */
  id?: string; name?: string;
  slug: string; createdAt: number; updatedAt: number; config: AgentConfig;
};

type StartedStatus = "running" | "input_required" | "completed" | "failed" | "cancelled";
export type RunStatus = "queued" | StartedStatus;
type SessionLifecycle = {
  /** v3 session state. Deleting sessions have no product state. */
  state?: "active" | "waiting" | "queued" | "idle";
  /** In v3, the last run ended through the agent's handoff tool. */
  handedOff?: boolean;
};
export type Session = SessionLifecycle & {
  id: string; key: string; agent: string | null; model: string; effectiveModel?: string; keyScope?: string | null;
  repoId: string | null; branch: string; createdAt: number; updatedAt: number;
  isRunning?: boolean; waitingForAnswer?: boolean; failedRuns24h?: number;
  lastRun?: { id: string; status: StartedStatus; at: number; error?: { code: string; providerError?: string } } | null;
};
export type ResetSessionModels = ({ ids: string[]; modelDiffers?: never; agent?: never }
  | { modelDiffers: true; agent?: string; ids?: never }) & { dryRun?: boolean; cursor?: string };
export type SessionModelResult = {
  requested: number; matched: number; switched: number; wouldSwitch: number; skipped: number; failed: number;
  skips: { id: string; reason: string }[]; failures: { id: string; reason: string }[]; nextCursor: string | null;
};

export type SessionQuery = Page & {
  modelDiffers?: boolean; state?: Session["state"]; prefix?: string; agent?: string; channel?: string; order?: "id" | "recent";
};
export type { Message, SessionHistory } from "./transcript";
export type SessionHistoryQuery = { id: string; before?: number | "latest"; limit?: number };
export type PendingInput = {
  id: string; runId: string; kind: "approval" | "question"; prompt: Record<string, unknown> & { person?: { id: string; name?: string } };
  expiresAt: number; actor?: string; runStartedAt: number;
};
/** An MCP form's answers, by the names its server gave the fields. */
export type FormAnswer = Record<string, string | number | boolean | string[]>;
export type InputAnswer = { approved: boolean; answer?: string | FormAnswer; message?: string; actor?: string };
export type SessionEvent = {
  seq: number; runId: string | null; type: string; at: number; data: Record<string, unknown>;
};
export type SessionSchedule = {
  id: string; cron: string | null; intervalSeconds: number | null; timeZone?: string;
  nextDueAt: number; enabled: boolean; prompt: string;
};
export type Preview =
  | { kind: "asked"; text: string }
  /** A sign-in, in its server's words without the link: the page is only for the person it's for. */
  | { kind: "signIn"; text: string }
  | { kind: "wants"; tool: string; summary?: string; person?: PendingInput["prompt"]["person"] }
  | { kind: "said"; who: "person" | "agent"; text: string };
export type Held = { key: string; endsAt: number };
export type Sessions = {
  sessions: Session[]; total?: number; nextCursor?: string; complete: boolean;
  counts?: { total: number; waitingForAnswer: number; lastRunFailed: number };
  failures24h?: { runs: number; sessions: number };
};
type OutcomeResult = "satisfied" | "needs_revision" | "max_iterations_reached" | "failed";
type Evaluation = {
  iteration: number; startedAt: number; endedAt?: number;
  result?: OutcomeResult;
  explanation?: string; usage?: { input: number; output: number; cacheRead: number; cacheWrite: number }; error?: string;
};
type ResponseUsage = {
  inputTokens: number; cachedInputTokens: number; cacheWriteTokens: number; uncachedInputTokens: number;
  outputTokens: number; reasoningTokens: number; costUsd: number; costPending?: true;
};
export type RunLookup = { run: string; session?: string };
export type RunQuery = { session: string; run: string };
export type HistoryQuery = { session: string; after?: number; before?: number | "latest"; limit?: number };
export type HistoryMessage = {
  seq: number; runId: string | null; role: "system" | "user" | "assistant" | "tool"; at: number;
  text?: string; files?: AttachedFile[];
  /** Steps the agent asked for in this message. Arguments are pretty JSON or the raw string. */
  stepCalls?: { id: string; name: string; args?: string }[];
  /** On a tool message, the step it answers. */
  stepId?: string; toolName?: string; isError?: boolean;
};
export type History = { messages: HistoryMessage[]; nextAfter: number | null; nextBefore: number | null };
export type ReplayPoint = { turn: number; atSeq: number; after: string };
export type ReplayStart = { turn: number; overrides: Record<string, unknown>; trials: number; maxSpendUsd: number };
export type ReplayTrial = {
  trial: number; status: string; costUsd: number; costPending: boolean;
  calls?: string[]; lastTurn?: number;
  divergence?: { turn: number; expected: string[]; actual: string[]; reason?: string };
  error?: string; outputExcerpt?: string;
  /** The turn to look at when the trial did not pass, following failedTurn in components/replay.tsx. */
  failedTurn?: number;
};
export type Replay = {
  id: string; status: string; cancelling?: boolean; error?: string;
  sessionId: string; runId: string; turn: number;
  original: { text: string; calls: string[] };
  trials: ReplayTrial[];
};
type RunMetadata = {
  /** First prompt text from v3, or null when unknown. */
  title?: string | null;
  /** v3 records whether a handoff ended the run and the tool call that completed it. */
  handedOff?: boolean;
  handoff?: { tool: string; callId: string; at: number };
};
/** A file a message carries: written to the session's repository first, then named by its path and commit. */
export type AttachedFile = { path: string; commit: string; contentType: string };
export type SendMessageOptions = {
  whileRunning?: "queue" | "steer";
  idempotencyKey?: string;
  outputSchema?: Record<string, unknown>;
};

export type SessionRun = RunMetadata & {
  /** Recorded agent slug from v3. */
  agent?: string | null;
  /** v3 could only retrieve the index row. The transcript and step lists are empty. */
  indexedOnly?: true;
  sessionDeleted?: boolean;
  failedTools?: string[];
  id: string; sessionId: string; actor?: string; idempotencyKey: string | null; runLimits?: RunLimits | null;
  experimentId?: string; experimentArm?: "control" | "candidate"; configHash?: string;
  startedAt: number; endedAt?: number; queuedAt?: number; queuePosition?: number; historyAfter?: number;
  status: RunStatus; text: string; output: unknown; batchedInto: string | null;
  outputGrade?: { status: "valid" | "invalid" | "unchecked"; attempts: number; retries: number; maxRetries: number; errors: string[] };
  outcome?: { id: string; maxIterations: number; evaluations: Evaluation[] };
  verify?: Verify;
  verification?: {
    status: "running" | "passed" | "failed" | "timed_out" | "error"; command: string; startedAt: number;
    durationMs?: number; exitCode?: number; stdout?: string; stderr?: string; stdoutBytes?: number; stderrBytes?: number;
    stdoutTruncated?: boolean; stderrTruncated?: boolean; attempts?: number; error?: { code: string; message: string };
  };
  inputs: {
    id: string; runId: string; stepId: string; kind: "approval" | "question"; prompt: Record<string, unknown>;
    status: "pending" | "answered" | "denied" | "expired" | "superseded" | "cancelled"; expiresAt: number;
  }[];
  toolSteps: { id: string; name: string; ok: boolean }[];
  filesChanged: string[]; filesChangedSource?: "sandbox_writes"; filesChangedCount?: number; filesChangedHidden?: number;
  filesChangedTruncated?: boolean; commitPending?: boolean; skippedFiles?: { path: string; size: number; limit?: number }[];
  usage: {
    inputTokens: number; outputTokens: number; cacheReadTokens?: number; cacheWriteTokens?: number;
    costUsd: number; costSource?: "openrouter" | "estimate"; vmMs: number; vmUsd?: number;
    vmMsByInstanceType?: { [size in NamedInstanceType | `custom:${number}:${number}:${number}`]?: number }; activeMs?: number;
    webSearches?: number; webFetches?: number; webExtracts?: number; webScreenshots?: number; webSearchUsd?: number;
    browserSteps?: number; browserMs?: number; browserUsd?: number; environmentWaitMs?: number; vmBootMs?: number; byok?: boolean;
    vmCommitMs?: number; vmCommitPhasesMs?: Record<string, number>; reasoningRetries?: number; firstToolMs?: number;
    firstTokenMs?: number; vmBootSource?: "image" | "snapshot" | "warm" | "unknown";
  };
  responses?: (ResponseUsage & {
    index: number; kind: "response" | "compaction"; provider: string; model: string; byok: boolean; responseId?: string;
    costSource?: "openrouter" | "estimate";
  })[] | null;
  totals?: (ResponseUsage & {
    modelTokensCostUsd: number; vmUsd: number; activeTimeUsd: number; toolCostUsd: number; reconciles: boolean;
  }) | null;
  nextResponseOffset?: number;
  error: { code: string; message: string; providerError?: string; category?: ErrorCategory } | null;
};
export type SessionDetail = SessionLifecycle & {
  id: string; key: string; tenantId: string; agent: string | null; configHash: string;
  engine: "pi"; model: string; thinkingLevel?: ThinkingLevel; keyScope: string | null; instructions: string;
  language: string | null; tools: Tool[]; mcpServers: McpServer[];
  toolIdentity?: { subject: string; context?: Record<string, unknown> };
  builtins: Builtin[]; builtinTools?: string[]; approvalRequired: string[]; skills: string[];
  network?: Network; webTools?: WebTools; webProviders?: WebProviders; runLimits?: RunLimits; credentials?: Credential[];
  queue: { mode: "each" | "batch"; windowMs: number }; repoId: string | null; branch: string;
  spendLimitUsd: number; idleTtlSeconds: number; compactThresholdTokens?: number;
  compactOnIdle?: { enabled: boolean; idleSeconds: number; minTokens?: number; keepRecentTokens?: number };
  dreaming: { enabled: boolean; idleSeconds: number; instructions?: string; budgetUsd?: number };
  history: { enabled: boolean }; browser?: Browser; search?: Search; workspace?: Workspace;
  delegate?: Delegate; delegateRoster?: Roster; verify?: Verify;
  sandbox: Sandbox & { dockerfileStrict?: false; instanceType: InstanceType; idleTimeoutSeconds?: number; prewarm?: Prewarm };
  historyIndex?: { messages: number; scannedThrough: number; rowsWritten: number }; defaultMemoryStoreId?: string;
  memoryStores?: (Store & { instructions?: string })[]; historyStores?: Store[]; githubRepos?: GitHubRepo[];
  lineage: string | null; sandboxStatus?: SandboxStatus; channel?: { id: string; kind: string };
  status: "running" | "idle"; activeRunId: string | null; messageCount: number; lastRun: SessionRun | null;
  createdAt: number; updatedAt: number;
};
export type Me = {
  tenantId: string; tenant: string; name: string; tier: string; balanceUsd: number;
  accountDefaultModel?: string | null; platformDefaultModel?: string;
  email?: string; login?: string; signIn?: "github" | "google" | "password"; accountId?: string;
  team?: { id: string; name: string; role: "admin" | "member" }; teamCount?: number;
  starterCreditUsd: number; starterCreditModel: string; defaultModel: string;
  busySessions: { active: number; limit: number; queued: number };
  anthropicOrganizationId: string; anthropicWorkspaceId: string;
};
export type Limits = {
  tier: string; rateLimitRpm: number;
  concurrentSessions: { busy: number; limit: number | null; queued: number };
};
export type SlotHistoryQuery = Bounds & { bucketMs: number; agent?: string };
export type SlotBucket = {
  start: number; end: number; peakAt: number; running: number; queued: number;
  queuedByCause: { concurrency: number; rate_limit: number };
  limit: number | null; limitScope: "tenant"; atLimitMs: number; transitions: number;
};
/** One team or one selected agent. Only unfiltered multi-agent reads can page. */
export type SlotHistory = {
  buckets: SlotBucket[];
  scope: QueryScope<{ agent?: string }, number> & { tenantId: string; groupBy: "tenant" | "agent"; bucketMs: number };
  coverage: { source: "slot_history"; sampled: false; availableSince: number; untilExclusive: number; truncated: boolean };
  nextCursor: null;
};
export type Budget = {
  monthSpendUsd: number; monthlyCapUsd: number | null; balanceUsd: number; starterCreditUsd: number;
  autoTopUp: { thresholdUsd: number; amountUsd: number } | null;
  /** creditSpendUsd is present when the balance shown covers only part of the day's spend. */
  days: { day: string; spendUsd: number; creditSpendUsd?: number }[];
};

export type Layer = "api" | "admission" | "model" | "tool" | "harness" | "delivery";
type Usage = { costUsd: number; inputTokens: number; outputTokens: number; cacheReadTokens: number; cacheWriteTokens: number };
type GoalSource = "runtime" | "customer" | "model" | "unknown";
type ErrorCategory =
  | "auth" | "rate_limit" | "quota_or_budget" | "validation" | "not_found" | "conflict" | "timeout"
  | "context_length" | "content_filter" | "reasoning_required" | "runaway_output" | "output_limit"
  | "model_unavailable" | "provider_error" | "tool_execution" | "tool_denied" | "sandbox_or_vm"
  | "mcp_error" | "browser_error" | "admission_queue" | "concurrency_limit" | "crash_or_recovery"
  | "cancelled" | "delivery_failed" | "upstream_unavailable" | "internal" | "unknown";
export type Run = Usage & RunMetadata & {
  id: string; sessionId: string; sessionKey: string; sessionDeleted: boolean; agent: string; actor: string; personId: string;
  goals: { goal: string; source: GoalSource; at: number }[]; status: RunStatus; startedAt: number;
  endedAt: number | null; durationMs: number | null; model: string; configHash: string; billingMode: string;
  errorCode: string | null; providerError: string | null;
  error?: { layer: Layer; category: ErrorCategory; retryable: boolean; rawCode: string; providerError?: string } | null;
  failedTools: string[]; vmMs: number; activeMs: number; firstTokenMs: number | null; firstToolMs: number | null;
  toolStepCount: number; toolErrorCount: number; filesChangedCount: number; consoleUrl?: string | null;
  experimentId: string | null; experimentArm: "control" | "candidate" | null;
};
export type Step = Usage & {
  schemaVersion: number; recordId: string; ts: string; tenantId: string; consoleUrl?: string;
  id: string; parentId: string; runId: string; sessionId: string; agent: string; actor: string; personId: string;
  kind: "model" | "tool"; provider: string; model: string; toolName: string; startedAt: string; endedAt: string;
  durationMs: number; ok: boolean; attempt: number; retryOf: string; errorLayer: string; errorCategory: string;
  errorRetryable: boolean; errorRawCode: string; errorSummary: string; stopReason: string; costEstimateUsd: number;
  costStatus: "billed" | "estimated" | "pending" | "unpriced" | "free"; billingMode: string; configHash: string;
};
type RunCriteria = {
  handedOff?: boolean;
  session?: string; agent?: string; personId?: string; actor?: string; personFirstSeenSince?: number; personFirstSeenUntil?: number;
  goal?: string; goalHit?: boolean; model?: string; tool?: string;
  errorCode?: string; errorLayer?: Layer; errorCategory?: string; configHash?: string;
};
export type RunFilters = Bounds & RunCriteria & { limit?: number; status?: RunStatus | RunStatus[] };
export type RunsQuery = RunFilters & Page;
export type RunGroup = "model" | "session" | "configHash" | "errorCode" | "day" | "actor" | "personId";
export type SummaryQuery = RunFilters & { groupBy: RunGroup };
type Percentiles = { p50: number | null; p90: number | null };
export type SummaryEntry = Usage & {
  key: string; consoleUrl?: string | null; sessionKey?: string; sessionDeleted?: boolean;
  distinctPeople: number; distinctActors: number; goalHits: number; firstSeen?: number | null; lastSeen?: number | null;
  aliasCount?: number; runs: number; completed: number; failed: number; cancelled: number; active: number; failureRate: number;
  toolSteps: number; toolErrors: number; durationMs: Percentiles; firstTokenMs: Percentiles;
  conversion?: {
    goal: string; eligibleRuns: number; convertedRuns: number; runConversionRate: number; eligiblePeople: number;
    convertedPeople: number; personConversionRate: number; hitsBySource: Record<GoalSource, number>;
  };
};
type RunScope<Time = number | null> = QueryScope<RunCriteria & { status?: RunStatus[] }, Time> & {
  tenantId?: string; since?: string | null; until?: string | null; halfOpen?: true;
};
export type Runs = CursorPage<RunScope> & {
  runs: Run[]; countName?: "runs"; cut?: boolean; coverage?: Coverage;
};
export type RecordedRunStatus = "completed" | "failed" | "cancelled";
/** A finished run and its failed tools in first-call order (SQL `runs` and `calls`). */
export type RecordedRun = {
  /** Unknown when the handoff index could not be read completely. */
  handedOff?: boolean;
  id: string; sessionId: string; agent: string; personId: string; actor: string; status: RecordedRunStatus;
  startedAt: number; endedAt: number; durationMs: number | null; costUsd: number; model: string; configHash: string;
  errorCode: string | null; errorSummary: string | null; failedTools: string[]; errorCategory: string | null;
};
export type RecordedRunsQuery = Partial<Bounds> & {
  ids?: string[]; issue?: string; calledTool?: string; agent?: string; session?: string; personId?: string;
  status?: RecordedRunStatus[]; limit: number; offset?: number;
};
/** byStatus ignores the status filter and byAgent ignores the agent filter, so menus can show cross-filtered counts. */
export type RecordedRuns = {
  /** Handed-off matches across all pages, when known. */
  handedOff?: number;
  runs: RecordedRun[]; total: number; byStatus: Record<RecordedRunStatus, number>; byAgent: Record<string, number>;
  truncated: boolean; coverage: Coverage;
};
export type RunStepError = {
  issueKey: string; layer: string; category: string; toolName: string; summary: string; recovered: boolean;
  stepId: string; at: number;
};
export type RunErrorsQuery = Partial<Bounds> & { runId: string };
export type RunsSummary = {
  countName?: "runs"; scope: RunScope<number> & { groupBy: RunGroup };
  counts: { matchedRuns: number; failedRuns: number; distinctPeople: number; goalHits: number; groupsReturned: number; groupsTotal: number };
  window: Bounds; scannedWindow: Bounds; scannedRows: number; groupBy: RunGroup; truncated: boolean; cut?: boolean;
  totals: SummaryEntry; groups: SummaryEntry[]; coverage?: Coverage;
};

export type IssueState = "open" | "resolved" | "ignored" | "regressed";
export type Issue = {
  /** v3 issue identity, latest transition and, on detail reads, full history. */
  id?: string; state?: IssueState; actor?: string; at?: number; version?: number;
  history?: { state: IssueState; actor: string; at: number; version: number }[];
  key: string; layer: string; category: string; toolName: string; rawCodes: string[]; count: number;
  failedRunCount: number; recoveredCount: number; firstSeen: string; lastSeen: string; affectedPeople: number;
  exampleRuns: { runId: string; sessionId: string; stepId?: string; ts: string; recovered: boolean; runStatus: string; consoleUrl: string }[];
  consoleUrl: string; sampleSummary?: string;
};
type IssueFilters = {
  /** v3 filters by issue state and recorded agent slug or agent ID. */
  state?: IssueState; agent?: string;
  layer?: Layer; category?: string; tool?: string; model?: string; session?: string; actor?: string;
  personId?: string; recovered?: boolean | "all";
};
export type IssuesQuery = Bounds & IssueFilters & { limit?: number; offset?: number };

export type Issues = {
  countName: "issues"; count: number; totalErrors: number; limit: number; offset: number;
  scope: TimeScope & {
    since: string; until: string; groupBy: ["key", "layer", "category", "tool"];
    filters: IssueFilters;
  };
  issues: Issue[]; truncated: boolean; cut: boolean; coverage: Coverage;
};

export type IssueSource = "errors" | "queue";
export type IssueGroupsQuery = Bounds & {
  /** Local midnights, ascending. Daily bucket i is [buckets[i], buckets[i + 1]); the last ends at `until`. */
  buckets: number[];
  agent?: string;
};
export type IssueRef = {
  key: string; source: IssueSource; layer: string; category: string; toolName: string;
};
export type IssueGroup = IssueRef & {
  /** A sample error message, "" when hidden or absent. */
  summary: string;
  /** The one model every error in the range came from, when the API says so. Unset when there were several or it's unknown. */
  model?: string;
  /** All time, up to `until`. Epoch ms. */
  firstSeen: number; lastSeen: number;
  /** Inside [since, until). */
  errors: number; runs: number; failedRuns: number; finishedRuns: number; people: number;
  /** Distinct affected runs per daily bucket. */
  daily: number[];
};
export type IssueGroups = { groups: IssueGroup[]; truncated: boolean; freshnessLagMs: number | null };

export type IssueDetailQuery = Bounds & { issue: IssueRef; agent?: string };
export type IssueExample = {
  runId: string; sessionId: string; at: number; agent: string; person: string; status: string; summary: string;
};
export type IssueDetail = {
  agents: { agent: string; runs: number }[];          // most runs first
  models: { model: string; runs: number }[];          // model-layer issues only, else []
  failedRunSpend: number | null;                       // sum of run cost over failed runs the issue touched
  first: IssueExample | null; latest: IssueExample | null;
  /** Tool issues only. Durations in ms, nearest-rank percentiles; null when unavailable. */
  calls: null | {
    okCalls: number; failedCalls: number;              // failed = ok false AND error category = the issue's category
    typicalMs: number | null; slowMs: number | null;    // p50 and p90 of ok calls
    failedTypicalMs: number | null; failedMinMs: number | null; failedMaxMs: number | null;
  };
  /** Queue only. */
  waits: null | { averageMs: number | null; longestMs: number | null };
};

export type IssueRunsQuery = Bounds & { issues: IssueRef[]; agent?: string; limit?: number; offset?: number };
export type IssueRun = {
  runId: string; sessionId: string; issueKey: string; at: number; agent: string; person: string; status: string; summary: string;
};
export type IssueRuns = { runs: IssueRun[]; truncated: boolean };

export type AdmissionKind = "concurrency_refused" | "rate_limited" | "queue_full" | "queued" | "dequeued"
  | "queue_expired" | "browser_limit" | "session_busy" | "quota_refused";
export type Origin = "api" | "mcp" | "compat" | "channel" | "schedule" | "swarm" | "workflow" | "internal" | "session";
export type AdmissionEvent = {
  id: number; at: number; tenantId: string; kind: AdmissionKind; origin: Origin; actor?: string; personId?: string;
  sessionId?: string; runId?: string; errorCode?: string; detail?: string; limitValue?: number; observedValue?: number;
  waitMs?: number; entryKind?: "session" | "stateless"; queuePosition?: number; retryAfterMs?: number; consoleUrl?: string;
};
type AdmissionFilters = Bounds & { kind?: AdmissionKind | AdmissionKind[]; session?: string; actor?: string; origin?: Origin; limit?: number };
export type AdmissionQuery = AdmissionFilters & Page & { errorCode?: string };
export type AdmissionSummaryQuery = AdmissionFilters & { groupBy: "kind" | "session" | "day" };
export type AdmissionCounts = {
  events: number; refused: number; queued: number; expired: number;
  avgWaitMs: number | null; p90WaitMs: number | null; maxWaitMs: number | null;
};

export type AdmissionMetadata = {
  countName: "admission_events"; count: number; cut: boolean;
  scope: TimeScope & {
    since: string;
    filters: { session?: string; actor?: string; origin?: Origin; kind?: AdmissionKind[]; errorCode?: string };
  };
  coverage: {
    sampled: false; truncated: boolean; dataStartAt: string | null; freshnessLagMs: number | null;
    source: "admission_events"; costs: null; unavailableTables?: Coverage["unavailableTables"];
  };
};
export type Admission = AdmissionMetadata & { events: AdmissionEvent[]; nextCursor: string | null };
export type AdmissionSummary = AdmissionMetadata & {
  window: Bounds; groupBy: AdmissionSummaryQuery["groupBy"]; truncated: boolean;
  scope: AdmissionMetadata["scope"] & { groupBy: AdmissionSummaryQuery["groupBy"] };
  totals: AdmissionCounts; groups: (AdmissionCounts & { key: string; consoleUrl?: string })[];
};

export type Person = {
  id: string; aliases: string[]; firstSeen: number | null; lastSeen: number | null;
  converted?: boolean; firstConvertedAt?: number | null; consoleUrl: null;
};
export type PersonDetail = Person & { resolvedFromAlias?: string; runsCount: number; failedRunsCount: number; goalHitsCount: number };
export type PeopleQuery = Bounds & Page & { seen?: "first" | "last"; goal?: string; goalHit?: boolean };
export type People = CursorPage<QueryScope<{
  firstSeenSince?: number; firstSeenUntil?: number; lastSeenSince?: number; lastSeenUntil?: number; goal?: string; goalHit?: boolean;
}>> & { people: Person[] };
type Condition = { path: string; op: "eq" | "contains" | "exists"; value?: string | number | boolean | null };
export type Goal = {
  slug: string; name: string; description: string; session: string | null; source: GoalSource;
  enabled: boolean; createdAt: number; updatedAt: number;
  matcher:
    | { kind: "tool_step"; tool: string; argConditions?: Condition[]; outputConditions?: Condition[] }
    | { kind: "run_status"; status: "completed" | "failed" | "cancelled" }
    | { kind: "rubric_outcome"; outcomeId?: string; result?: OutcomeResult }
    | { kind: "customer_event"; event: string; propertyConditions?: Condition[]; windowMs?: number };
};
export type GoalsQuery = { session?: string; enabled?: boolean };
export type CustomerEvent = {
  id: string; name: string; actor: string; personId: string; session: string | null; runId: string | null;
  timestamp: number; properties: Record<string, unknown>; dedupeId: string | null; createdAt: number;
};
type EventFilters = { name?: string; actor?: string; personId?: string; session?: string; runId?: string };
export type EventsQuery = Bounds & Page & EventFilters;
export type Events = CursorPage<QueryScope<EventFilters>> & { events: CustomerEvent[] };
export type Experiment = {
  id: string; sessionId: string; sessionKey: string; createdAt: number; stoppedAt?: number; evalRunId?: string;
  evalSet?: string; candidatePercent: number; state: "draft" | "running" | "stopped" | "promoted" | "discarded";
  lifecycle: "Live" | "Applied" | "Tested" | "Draft";
};
export type ExperimentDetail = Experiment & {
  candidate: AgentSettings & { tools?: ToolSchema[] };
  confirmation?: string; canUndo?: boolean;
};

type Rate = { rate: number | null; low: number | null; high: number | null };
type Arm = {
  runs: number; completed: number; failed: number; goalHits: number; costUsd: number; p50Ms: number | null; p90Ms: number | null;
  completionRate: Rate; failureRate: Rate; goalRate: Rate;
};
export type ExperimentResults = { control: Arm; candidate: Arm; significance: "Completion intervals do not overlap" | "Not significant yet" };

/** A model the account can call. `aliases` are other names the API accepts for it. */
export type Model = { id: string; provider: string; aliases?: string[] };
export type ModelsQuery = { q?: string };
