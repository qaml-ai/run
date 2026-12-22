// Private HTTP contracts. Share fields that have the same names and units on both sides.
import type { AgentSummary, AutoTopUp, LedgerEntry, MonthlyCapControl, RunLimitsConfig, RunStatus, StoredMessage } from "../../api";
import type { UsageModel, UsageRow, UsageTotals } from "../../usage-export";
import type {
  AttachedFile, AdmissionCounts, AdmissionEvent, AdmissionKind as Kind, AdmissionMetadata, Agent, AgentConfig, Bounds, Coverage as ProductCoverage, CursorPage,
  CustomerEvent, ExperimentDetail, Goal, Issue, Issues as ProductIssues, Layer, Limits, Me as Account, Origin as ProductOrigin, Page, People, Person,
  PersonDetail, QueryScope, RecordedRunStatus, Run, RunFilters, RunsSummary, SendMessageOptions, SessionDetail, SessionHistory, SessionRun,
  SqlResult, SqlTable as ProductTable, SummaryEntry, TimeScope,
} from "../types";

export type WebTools = {
  search?: { allowedDomains?: string[]; blockedDomains?: string[]; userLocation?: {
    country?: string; city?: string; region?: string; timezone?: string;
  } };
  fetch?: { allowedDomains?: string[]; blockedDomains?: string[]; maxContentTokens?: number };
};
export type Roster = { definitions: string[]; inline: string | null };
export type Definition = Omit<Agent, "config"> & {
  config: Omit<AgentConfig, "agent" | "delegateRoster" | "workflowRoster" | "runLimits" | "webTools"> & {
    definition?: string; runLimits?: RunLimitsConfig | null; webTools?: WebTools | null;
    delegateRoster?: Roster | null; workflowRoster?: Roster | null;
  };
};
export type Definitions = { definitions: Definition[] };
export type AgentQuery = Page & { order?: "id" | "recent"; prefix?: string; definitionId?: string };
export type AgentRow = AgentSummary & Required<Pick<AgentSummary, "running" | "needsInput" | "latestRun" | "failedRuns24h">>;
type AgentList = { agents: AgentRow[]; failures24h: { runs: number; agents: number } };
export type Agents = AgentList & { counts: { total: number; needsInput: number; latestFailed: number } };
export type AgentPage = AgentList & { total: number; nextCursor?: string };
export type History = {
  messages: StoredMessage[]; nextAfter: number | null; nextBefore?: number | null;
  compaction?: SessionHistory["compaction"] | null;
};
export type AgentEvent = { seq: number; runId: string | null; type: string; data: Record<string, unknown>; createdAt: number };
export type AgentEvents = { events: AgentEvent[]; nextAfter: number };
export type Schedules = {
  schedules: {
    id: string; cronExpr: string | null; intervalSeconds: number | null; timeZone?: string;
    nextDueAt: number; enabled: boolean; prompt: string;
  }[];
};
export type RunState = { runs: RunRecord[] };
export type InputResponse = { approved: boolean; answer?: string | Record<string, unknown>; message?: string; actor?: string; wait: false };
export type StartRun = SendMessageOptions & { prompt: string; wait: false; files?: AttachedFile[] };
export type RunRecord = Omit<SessionRun, "sessionId" | "inputs" | "runLimits" | "toolSteps" | "usage" | "totals"> & {
  agentId: string; runLimits?: RunLimitsConfig | null;
  inputs: (Omit<SessionRun["inputs"][number], "stepId"> & { toolCallId: string })[];
  toolCalls: SessionRun["toolSteps"];
  usage: Omit<SessionRun["usage"], "activeMs" | "browserSteps"> & { agentMs?: number; browserCalls?: number };
  totals?: (Omit<NonNullable<SessionRun["totals"]>, "activeTimeUsd"> & { agentTimeUsd: number }) | null;
};
export type AgentView = Omit<SessionDetail, "agent" | "delegateRoster" | "lastRun" | "runLimits" | "webTools"> & {
  definition?: string | null; delegateRoster?: Roster; webTools?: WebTools;
  runLimits?: RunLimitsConfig; lastRun: RunRecord | null;
};
export type Me = Omit<Account, "busySessions"> & { busyAgents: Account["busySessions"] };
type UsageTime = { agentMs?: number };
export type Usage = { days: (UsageRow & UsageTime)[] };
export type AgentUsage = Usage & {
  agents: (UsageTotals & UsageTime & {
    agentId: string; agentKey: string | null; deleted?: boolean; models: (UsageModel & UsageTime)[];
  })[];
  otherAgents: (UsageTotals & UsageTime & { count: number }) | null;
  unattributed: UsageTotals & UsageTime;
};
export type BillingQuery = Page & { detail?: boolean };
export type Billing = Pick<Me, "balanceUsd" | "starterCreditUsd" | "starterCreditModel" | "defaultModel" |
  "accountDefaultModel" | "platformDefaultModel" | "tier"> & {
  monthlyCapUsd: number; monthSpendUsd: number; rateLimitRpm: number; busyAgents: Limits["concurrentSessions"];
  monthlyCapControl: MonthlyCapControl; autoTopUp?: AutoTopUp; infraCreditUsd?: number;
  usage?: { day: string; model: string; runsCount: number; inputTokens: number; outputTokens: number;
    cacheReadTokens: number; vmMs: number; agentMs: number; costUsd: number }[];
  recent?: (LedgerEntry & { agentId?: string; agentKey?: string | null })[]; nextCursor?: string | null;
};

export type SqlTable = Exclude<ProductTable, "steps"> | "calls";
export type Coverage = Omit<ProductCoverage, "pipelineConfigured" | "unavailableTables"> & {
  pipelineConfigured: { runs: boolean; calls: boolean; errors: boolean } | null;
  unavailableTables?: { table: SqlTable; status: "not_available_yet"; reason: string }[];
};

// Timed reads always send explicit epoch-ms bounds. Status is comma-separated on input and an array in scope.
export type RunQuery = Omit<RunFilters, "session" | "agent" | "personId" | "personFirstSeenSince" | "personFirstSeenUntil" | "status"> & {
  agent?: string; definitionSlug?: string; userId?: string; userFirstSeenSince?: number; userFirstSeenUntil?: number; status?: string;
};
export type Group = "model" | "agent" | "configHash" | "errorCode" | "day" | "actor" | "userId";
export type ListRunsQuery = RunQuery & { cursor?: string };
export type SummaryQuery = RunQuery & { groupBy: Group };
type AppliedRunFilters = Omit<RunQuery, keyof Bounds | "limit" | "status"> & { status?: RunStatus[] };
export type RunScope<Time = number | null> = QueryScope<AppliedRunFilters, Time> & Partial<TimeScope>;
export type RunRow = Omit<Run, "id" | "agent" | "sessionId" | "sessionKey" | "sessionDeleted" | "personId" |
  "activeMs" | "toolStepCount" | "handedOff"> & {
  agentMs: number; toolCallCount: number;
  runId: string; agentId: string; agentKey: string; agentDeleted: boolean; definitionSlug: string; userId: string;
};
export type Runs = CursorPage<RunScope> & { countName?: "runs"; cut?: boolean; coverage?: Coverage; runs: RunRow[] };
export type Entry = Omit<SummaryEntry, "sessionKey" | "sessionDeleted" | "distinctPeople" | "conversion" | "toolSteps"> & {
  toolCalls: number;
  agentKey?: string; agentDeleted?: boolean; distinctUsers: number;
  conversion?: Omit<NonNullable<SummaryEntry["conversion"]>, "eligiblePeople" | "convertedPeople" | "personConversionRate"> & {
    eligibleUsers: number; convertedUsers: number; userConversionRate: number;
  };
};
export type Summary = Omit<RunsSummary, "scope" | "groups" | "totals" | "counts" | "groupBy" | "coverage"> & {
  coverage?: Coverage;
  scope: RunScope<number> & { groupBy: Group }; groupBy: Group;
  counts: Omit<RunsSummary["counts"], "distinctPeople"> & { distinctUsers: number }; totals: Entry; groups: Entry[];
};

type IssueFilters = {
  layer?: Layer; category?: string; tool?: string; model?: string; agentId?: string; actor?: string; userId?: string;
  recovered?: "true" | "false" | "all";
};
export type IssuesQuery = Bounds & IssueFilters & { limit?: number; offset?: number };
export type IssueRow = Omit<Issue, "key" | "affectedPeople" | "exampleRuns"> & {
  issueKey: string; affectedUsers: number;
  exampleRuns: (Omit<Issue["exampleRuns"][number], "sessionId" | "stepId"> & { agentId: string; callId?: string })[];
};
export type Issues = Omit<ProductIssues, "issues" | "scope" | "coverage"> & {
  coverage: Coverage;
  issues: IssueRow[];
  scope: TimeScope & { since: string; until: string; groupBy: ["issueKey", "layer", "category", "tool"]; filters: IssueFilters };
};
export type SqlQuery = { sql: string; limit?: number };
export type Sql<Row> = Omit<SqlResult<Row>, "scope" | "coverage"> & {
  scope: Omit<SqlResult<Row>["scope"], "tables"> & { tables: SqlTable[] };
  coverage: Coverage;
};

export type AdmissionKind = Exclude<Kind, "session_busy"> | "agent_busy";
type Origin = Exclude<ProductOrigin, "session"> | "agent";
export type AdmissionQuery = Bounds & { kind?: string; agent?: string; actor?: string; origin?: Origin; limit?: number };
type AdmissionGroup = "kind" | "agent" | "day";
export type AdmissionListQuery = AdmissionQuery & { errorCode?: string; cursor?: string };
export type AdmissionSummaryQuery = AdmissionQuery & { groupBy: AdmissionGroup };
export type AdmissionScope = TimeScope & {
  since: string; filters: { agent?: string; actor?: string; origin?: Origin; kind?: AdmissionKind[]; errorCode?: string };
};
type AdmissionPage = Omit<AdmissionMetadata, "scope">;
export type Admission = AdmissionPage & {
  scope: AdmissionScope;
  events: (Omit<AdmissionEvent, "sessionId" | "personId" | "entryKind" | "kind" | "origin"> & {
    kind: AdmissionKind; origin: Origin;
    agentId?: string; userId?: string; entryKind?: "agent" | "stateless";
  })[]; nextCursor: string | null;
};
export type AdmissionSummary = AdmissionPage & {
  scope: AdmissionScope & { groupBy: AdmissionGroup }; window: Bounds; groupBy: AdmissionGroup; truncated: boolean;
  totals: AdmissionCounts; groups: (AdmissionCounts & { key: string; consoleUrl?: string })[];
};

export type UsersQuery = Page & People["scope"]["filters"];
type User = Omit<Person, "id"> & { userId: string };
export type Users = CursorPage<People["scope"]> & { users: User[] };
export type UserDetail = User & Omit<PersonDetail, keyof Person>;
export type GoalsQuery = { agent?: string; enabled?: boolean };
export type GoalRow = Omit<Goal, "session" | "matcher"> & {
  agent: string | null;
  matcher: Exclude<Goal["matcher"], { kind: "tool_step" }>
    | (Omit<Extract<Goal["matcher"], { kind: "tool_step" }>, "kind"> & { kind: "tool_call" });
};
export type Goals = { goals: GoalRow[] };
type EventFilters = { name?: string; actor?: string; userId?: string; agent?: string; runId?: string };
export type EventsQuery = Bounds & Page & EventFilters;
export type Events = CursorPage<QueryScope<EventFilters>> & {
  events: (Omit<CustomerEvent, "personId" | "session"> & { userId: string; agent: string | null })[];
};
export type Experiment = Omit<ExperimentDetail, "sessionId" | "sessionKey"> & { agentId: string; agentKey: string };
export type Experiments = { experiments: Omit<Experiment, "candidate" | "confirmation" | "canUndo">[] };
export type { ExperimentResults } from "../types";

export type RecordedRunRow = {
  run_id: string; agent_id: string; definition_slug: string; user_id: string | null; actor: string;
  status: RecordedRunStatus; ts: string; duration_ms: number | null; cost_usd: number; model: string;
  config_hash: string; error_code: string | null; error_summary: string | null;
};
export type RunCount = { status: RecordedRunStatus; definition_slug: string; runs: number };
export type ErrorRow = {
  issue_key: string; layer: string; category: string; tool_name: string; error_summary: string;
  recovered: boolean; call_id: string; ts: string;
};
export type CallRow = {
  consoleUrl?: string; schema_version: number; record_id: string; ts: string; tenant_id: string;
  agent_id: string; run_id: string; call_id: string; parent_call_id: string; retry_of: string; attempt: number;
  call_kind: "model" | "tool"; provider: string; model: string; tool_name: string; started_at: string; ended_at: string;
  duration_ms: number; ok: boolean; error_layer: string; error_category: string; error_retryable: boolean;
  error_raw_code: string; error_summary: string; stop_reason: string; input_tokens: number; output_tokens: number;
  cache_read_tokens: number; cache_write_tokens: number; cost_usd: number; cost_estimate_usd: number;
  cost_status: "billed" | "estimated" | "pending" | "unpriced" | "free"; billing_mode: string;
  actor: string; user_id: string; config_hash: string; definition_slug: string;
};

export type Model = { id: string; provider: string; aliases?: string[]; available?: boolean };
