import type {
  AgentSummary, BuiltinSuite, CredentialAttachment, CustomToolSpec, McpServerSpec, Me as Account,
  NetworkPolicy, PendingInputView, RunLimitsConfig, RunStatus, WorkspaceAccess,
} from "../api";
import type {
  BrowserConfig, CompactOnIdleConfig, DelegateConfig, RunRecord, RunVerifySpec, SandboxEnvironment,
  SandboxEnvStatus, SandboxInstanceType, SandboxPrewarmMode, SearchConfig, WebProviders,
} from "../../../../v2/sdk/src/types";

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
export type SqlTable = "runs" | "calls" | "errors" | "admission_events" | "outcomes" | "events";
export type Coverage = {
  source: "runs_index" | "iceberg"; dataStartAt: string | null; freshnessLagMs: number | null;
  queueDepth: number | null; deliveryFailures: number | null; deliveryDrops: number | null;
  truncated: boolean; sampled: false; pipelineConfigured: { runs: boolean; calls: boolean; errors: boolean } | null;
  costs: {
    pendingCount: number | null; unresolvedCount: number | null; estimatedCount: number | null;
    unpricedCount: number | null; estimatedNote: string; openrouterPricingUrl: string;
  };
  unavailableTables?: { table: SqlTable; status: "not_available_yet"; reason: string }[]; note?: string;
};
export type SqlResult<Row> = {
  countName: "rows"; count: number; limit: number; truncated: boolean; cut: boolean;
  scope: { tenantId: string; tables: SqlTable[]; limit: number; sql: string; oauthTotalsOnly: boolean };
  columns: { name: string; type: string }[]; rows: (Row & { consoleUrl?: string })[]; coverage: Coverage;
};

type ThinkingLevel = "off" | "minimal" | "low" | "medium" | "high" | "xhigh" | "max";
type DomainRules = { allowedDomains?: string[]; blockedDomains?: string[] };
type WebTools = {
  search?: DomainRules & { userLocation?: { country?: string; city?: string; region?: string; timezone?: string } };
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
type Tool = CustomToolSpec & {
  deferred?: boolean; async?: boolean; callbackTimeoutMs?: number; client?: boolean;
  background?: boolean; mutating?: boolean; idempotent?: boolean;
};
type McpServer = McpServerSpec & {
  denyTools?: string[]; mutatingTools?: string[]; idempotentTools?: string[]; readOnlyTools?: string[]; deferred?: boolean;
  vaultOAuth?: { facade: "cma" | "oai"; credentialId: string }; vaultWag?: { facade: "cma"; credentialId: string };
};
type Sandbox = Omit<SandboxEnvironment, "buildContext" | "dockerfileStrict"> & {
  dockerfileStrict?: false; instanceType: SandboxInstanceType; idleTimeoutSeconds?: number; prewarm?: SandboxPrewarmMode;
};
type BuildPhase = NonNullable<SandboxEnvStatus["buildPhases"]>[number] & { aptRetries?: number };
type SandboxStatus = Omit<SandboxEnvStatus, "buildPhases"> & { systemPackages?: string[]; buildPhases?: BuildPhase[] };

// Resolved session settings. A reusable agent can omit settings or explicitly clear inherited values.
type Config = {
  engine: "pi"; model: string; thinkingLevel?: ThinkingLevel; keyScope: string | null; instructions: string;
  language: string | null; tools: Tool[]; mcpServers: McpServer[];
  toolIdentity?: { subject: string; context?: Record<string, unknown> };
  builtins: (BuiltinSuite | "browser" | "swarm" | "tool_search" | "history")[];
  builtinTools?: string[]; approvalRequired: string[]; skills: string[];
  network?: NetworkPolicy & { blockedHosts?: string[] }; webTools?: WebTools; webProviders?: WebProviders;
  runLimits?: RunLimitsConfig; credentials?: CredentialAttachment[];
  queue: { mode: "each" | "batch"; windowMs: number }; repoId: string | null; branch: string;
  spendLimitUsd: number; idleTtlSeconds: number; compactThresholdTokens?: number; compactOnIdle?: CompactOnIdleConfig;
  dreaming: { enabled: boolean; idleSeconds: number; instructions?: string; budgetUsd?: number };
  history: { enabled: boolean }; browser?: BrowserConfig; search?: SearchConfig;
  workspace?: WorkspaceAccess & { memoryDir?: boolean; rootUsers?: boolean };
  delegate?: DelegateConfig; delegateRoster?: Roster; verify?: RunVerifySpec;
};
type Clearable = "runLimits" | "credentials" | "builtinTools" | "network" | "webTools" | "webProviders" | "browser"
  | "search" | "workspace" | "delegate" | "delegateRoster";
export type AgentConfig = Partial<Omit<Config, Clearable | "queue" | "compactOnIdle" | "dreaming" | "history" | "verify">> &
  { [K in Clearable]?: Config[K] | null } & {
    agent?: string; queue?: Partial<Config["queue"]>; compactOnIdle?: Partial<CompactOnIdleConfig> | null;
    dreaming?: Partial<Config["dreaming"]>; history?: { enabled?: boolean } | null;
    memoryStores?: (string | (StoreInput & { instructions?: string | null }))[] | null;
    historyStores?: (string | StoreInput)[] | null;
    githubRepos?: { url: string; credential?: string | null; mountPath?: string | null; checkout?: Checkout | null; readOnly?: boolean }[] | null;
    sandbox?: (SandboxEnvironment & {
      instanceType?: SandboxInstanceType | null; idleTimeoutSeconds?: number | null; prewarm?: SandboxPrewarmMode | null;
    }) | null;
    workflowRoster?: Roster | null; verify?: RunVerifySpec | string | null;
    prompt?: string; idempotencyKey?: string; whileRunning?: "queue" | "steer"; admission?: "queue" | "reject"; wait?: boolean;
    outputSchema?: Record<string, unknown> | null; outputSchemaRetries?: number | null; maxSteps?: number;
    supersedeInputs?: boolean; modelNeedsChoosing?: string;
  };
export type Agent = { slug: string; createdAt: number; updatedAt: number; config: AgentConfig };

// The shared index also accepts heads from older servers that omit the latest run and counts.
export type Session = Omit<AgentSummary, "definition"> & { agent: string | null };
export type SessionQuery = Page & { prefix?: string; agent?: string; order?: "id" | "recent" };
export type Sessions = {
  sessions: Session[]; total?: number; nextCursor?: string; complete: boolean;
  counts?: { total: number; needsInput: number; latestFailed: number };
  failures24h?: { runs: number; sessions: number };
};
type OutcomeResult = "satisfied" | "needs_revision" | "max_iterations_reached" | "failed";
type Evaluation = {
  iteration: number; startedAt: number; endedAt?: number;
  result?: OutcomeResult;
  explanation?: string; usage?: { input: number; output: number; cacheRead: number; cacheWrite: number }; error?: string;
};
export type SessionRun = Omit<RunRecord, "agentId" | "children" | "treeCostUsd" | "inputs" | "error"> & {
  sessionId: string; experimentId?: string; experimentArm?: "control" | "candidate"; configHash?: string;
  outcome?: { id: string; maxIterations: number; evaluations: Evaluation[] };
  inputs: (Omit<PendingInputView, "status"> & { status: PendingInputView["status"] | "superseded" | "cancelled" })[];
  commitPending?: boolean; skippedFiles?: { path: string; size: number; limit?: number }[];
  usage: RunRecord["usage"] & {
    vmCommitMs?: number; vmCommitPhasesMs?: Record<string, number>; reasoningRetries?: number; firstToolMs?: number;
    firstTokenMs?: number; vmBootSource?: "image" | "snapshot" | "warm" | "unknown";
  };
  error: { code: string; message: string; providerError?: string } | null;
};
export type SessionDetail = Config & {
  id: string; key: string; tenantId: string; agent: string | null; configHash: string;
  historyIndex?: { messages: number; scannedThrough: number; rowsWritten: number }; defaultMemoryStoreId?: string;
  memoryStores?: (Store & { instructions?: string })[]; historyStores?: Store[]; githubRepos?: GitHubRepo[];
  lineage: string | null; sandbox: Sandbox; sandboxStatus?: SandboxStatus; channel?: { id: string; kind: string };
  status: "running" | "idle"; activeRunId: string | null; messageCount: number; lastRun: SessionRun | null;
  createdAt: number; updatedAt: number;
};
export type Me = Omit<Account, "busyAgents"> & {
  starterCreditUsd: number; starterCreditModel: string; defaultModel: string;
  busySessions: { active: number; limit: number; queued: number };
  anthropicOrganizationId: string; anthropicWorkspaceId: string;
};
export type Limits = {
  tier: string; rateLimitRpm: number;
  concurrentSessions: { busy: number; limit: number | null; queued: number };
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
export type Run = Usage & {
  id: string; sessionId: string; sessionKey: string; sessionDeleted: boolean; agent: string; actor: string; personId: string;
  goals: { goal: string; source: GoalSource; at: number }[]; status: RunStatus; startedAt: number;
  endedAt: number | null; durationMs: number | null; model: string; configHash: string; billingMode: string;
  errorCode: string | null; providerError: string | null;
  error?: { layer: Layer; category: ErrorCategory; retryable: boolean; rawCode: string; providerError?: string } | null;
  failedTools: string[]; vmMs: number; agentMs: number; firstTokenMs: number | null; firstToolMs: number | null;
  toolCallCount: number; toolErrorCount: number; filesChangedCount: number; consoleUrl?: string | null;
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
export type RunFilters = Bounds & {
  session?: string; agent?: string; personId?: string; actor?: string; personFirstSeenSince?: number; personFirstSeenUntil?: number;
  goal?: string; goalHit?: boolean; status?: RunStatus | RunStatus[]; model?: string; tool?: string;
  errorCode?: string; errorLayer?: Layer; errorCategory?: string; configHash?: string; limit?: number;
};
export type RunsQuery = RunFilters & Page;
export type RunGroup = "model" | "session" | "configHash" | "errorCode" | "day" | "actor" | "personId";
export type SummaryQuery = RunFilters & { groupBy: RunGroup };
type Percentiles = { p50: number | null; p90: number | null };
export type SummaryEntry = Usage & {
  key: string; consoleUrl?: string | null; sessionKey?: string; sessionDeleted?: boolean;
  distinctPeople: number; distinctActors: number; goalHits: number; firstSeen?: number | null; lastSeen?: number | null;
  aliasCount?: number; runs: number; completed: number; failed: number; cancelled: number; active: number; failureRate: number;
  toolCalls: number; toolErrors: number; durationMs: Percentiles; firstTokenMs: Percentiles;
  conversion?: {
    goal: string; eligibleRuns: number; convertedRuns: number; runConversionRate: number; eligiblePeople: number;
    convertedPeople: number; personConversionRate: number; hitsBySource: Record<GoalSource, number>;
  };
};
type AppliedRunFilters = Omit<RunFilters, keyof Bounds | "limit" | "status"> & { status?: RunStatus[] };
type RunScope<Time = number | null> = QueryScope<AppliedRunFilters, Time> & Partial<TimeScope>;
export type Runs = CursorPage<RunScope> & {
  runs: Run[]; countName?: "runs"; cut?: boolean; coverage?: Coverage;
};
export type RunsSummary = {
  countName?: "runs"; scope: RunScope<number> & { groupBy: RunGroup };
  counts: { matchedRuns: number; failedRuns: number; distinctPeople: number; goalHits: number; groupsReturned: number; groupsTotal: number };
  window: Bounds; scannedWindow: Bounds; scannedRows: number; groupBy: RunGroup; truncated: boolean; cut?: boolean;
  totals: SummaryEntry; groups: SummaryEntry[]; coverage?: Coverage;
};

export type Issue = {
  key: string; layer: string; category: string; toolName: string; rawCodes: string[]; count: number;
  failedRunCount: number; recoveredCount: number; firstSeen: string; lastSeen: string; affectedPeople: number;
  exampleRuns: { runId: string; sessionId: string; stepId?: string; ts: string; recovered: boolean; runStatus: string; consoleUrl: string }[];
  consoleUrl: string; sampleSummary?: string;
};
export type IssuesQuery = Bounds & {
  layer?: Layer; category?: string; tool?: string; model?: string; session?: string; actor?: string;
  personId?: string; recovered?: boolean | "all"; limit?: number; offset?: number;
};

export type Issues = {
  countName: "issues"; count: number; totalErrors: number; limit: number; offset: number;
  scope: TimeScope & {
    since: string; until: string; groupBy: ["key", "layer", "category", "tool"];
    filters: Omit<IssuesQuery, keyof Bounds | "limit" | "offset">;
  };
  issues: Issue[]; truncated: boolean; cut: boolean; coverage: Coverage;
};

export type AdmissionKind = "concurrency_refused" | "rate_limited" | "queue_full" | "queued" | "dequeued"
  | "queue_expired" | "browser_limit" | "agent_busy" | "quota_refused";
export type Origin = "api" | "mcp" | "compat" | "channel" | "schedule" | "swarm" | "workflow" | "internal" | "agent";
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
  coverage: Pick<Coverage, "sampled" | "truncated" | "dataStartAt" | "freshnessLagMs"> & { source: "admission_events"; costs: null };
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
    | { kind: "tool_call"; tool: string; argConditions?: Condition[]; outputConditions?: Condition[] }
    | { kind: "run_status"; status: "completed" | "failed" | "cancelled" }
    | { kind: "rubric_outcome"; outcomeId?: string; result?: OutcomeResult }
    | { kind: "customer_event"; event: string; propertyConditions?: Condition[]; windowMs?: number };
};
export type GoalsQuery = { session?: string; enabled?: boolean };
export type CustomerEvent = {
  id: string; name: string; actor: string; personId: string; session: string | null; runId: string | null;
  timestamp: number; properties: Record<string, unknown>; dedupeId: string | null; createdAt: number;
};
export type EventsQuery = Bounds & Page & { name?: string; actor?: string; personId?: string; session?: string; runId?: string };
export type Events = CursorPage<QueryScope<Omit<EventsQuery, keyof Bounds | keyof Page>>> & { events: CustomerEvent[] };
export type Experiment = {
  id: string; sessionId: string; sessionKey: string; createdAt: number; stoppedAt?: number; evalRunId?: string;
  evalSet?: string; candidatePercent: number; state: "draft" | "running" | "stopped" | "promoted" | "discarded";
  lifecycle: "Live" | "Applied" | "Tested" | "Draft";
};
export type ExperimentDetail = Experiment & {
  candidate: Pick<AgentConfig, "instructions" | "model" | "thinkingLevel" | "skills" | "builtins" | "builtinTools"> & {
    tools?: Pick<Tool, "name" | "description" | "parameters">[];
  };
  confirmation?: string; canUndo?: boolean;
};

type Rate = { rate: number | null; low: number | null; high: number | null };
type Arm = {
  runs: number; completed: number; failed: number; goalHits: number; costUsd: number; p50Ms: number | null; p90Ms: number | null;
  completionRate: Rate; failureRate: Rate; goalRate: Rate;
};
export type ExperimentResults = { control: Arm; candidate: Arm; significance: "Completion intervals do not overlap" | "Not significant yet" };
