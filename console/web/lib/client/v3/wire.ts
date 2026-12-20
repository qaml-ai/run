// Private HTTP contracts. Share fields whose names and units already match the product.
import type { AgentEventRecord, AutoTopUp, RunLimitsConfig, ScheduleRecord, StoredMessage } from "../../api";
import type { SessionUsage, UsageBySession, UsageResponse } from "../../usage-export";
import type {
  AttachedFile, AdmissionQuery as AdmissionFilters, Agent, AgentConfig, Budget, Coverage as ProductCoverage, Experiment,
  Goal, InputAnswer, Issue, Issues as ProductIssues, People, QueryScope, RecordedRunStatus, Run, RunFilters, Runs as ProductRuns,
  RunsSummary, SendMessageOptions, Session, SessionDetail, SessionHistory, SessionRun, Sessions, SlotBucket, SlotHistory as ProductSlotHistory,
  SqlResult, SqlTable as ProductTable, SummaryEntry, TimeScope,
} from "../types";

export type UsageBySessionResponse = UsageResponse & Omit<UsageBySession, "sessions"> & {
  sessions: (SessionUsage & { deleted?: boolean })[];
};

export type ReadMetadata = {
  scope: object;
  coverage: { source: string; sampled: boolean; truncated: boolean; note?: string };
  nextCursor: string | null;
};
export type SlotHistory = Omit<ProductSlotHistory, "buckets"> & {
  buckets: (SlotBucket & { agentId: string | null })[];
};

export type WebTools = {
  search?: { allowedDomains?: string[]; blockedDomains?: string[]; userLocation?: {
    country?: string; city?: string; region?: string; timezone?: string;
  } };
  fetch?: { allowedDomains?: string[]; blockedDomains?: string[]; maxContentTokens?: number };
};
export type Roster = { definitions: string[]; inline: string | null };
export type AgentRow = Omit<Agent, "config"> & {
  id: string; name: string;
  config: Omit<AgentConfig, "agent" | "delegateRoster" | "workflowRoster" | "runLimits" | "webTools"> & {
    definition?: string; runLimits?: RunLimitsConfig | null; webTools?: WebTools | null;
    delegateRoster?: Roster | null; workflowRoster?: Roster | null;
  };
};
export type Agents = { agents: AgentRow[] };

type Binding = { agent: string | null; agentId: string | null; agentName: string | null };
type SessionBinding = Binding & {
  state: NonNullable<Session["state"]> | "deleting";
  kind: "customer" | "system"; agentRevision: number | null; handedOff: boolean; handoffTools: string[];
};
export type SessionRow = Omit<Session, "state"> & SessionBinding;
export type SessionPage = Required<Omit<Sessions, "sessions" | "nextCursor">> & {
  sessions: SessionRow[]; nextCursor: string | null;
};
export type History = {
  messages: StoredMessage[]; nextAfter: number | null; nextBefore?: number | null;
  compaction?: SessionHistory["compaction"] | null;
};
export type SessionEvents = { events: AgentEventRecord[]; nextAfter: number };
export type InputResponse = InputAnswer & { wait: false };
export type SendMessage = SendMessageOptions & { prompt: string; wait: false; files?: AttachedFile[] };
export type Schedules = { schedules: ScheduleRecord[] };
// Both the runs and inputs lists repeat the run's id as runId.
export type RunState = { runs: (RunRecord & { runId: string })[] };
export type RunRecord = Binding & Omit<SessionRun, "inputs" | "runLimits" | "toolSteps" | "usage" | "indexedOnly"> & {
  indexedOnly?: false; runLimits?: RunLimitsConfig | null;
  inputs: (Omit<SessionRun["inputs"][number], "stepId"> & { toolCallId: string })[];
  toolCalls: SessionRun["toolSteps"];
  usage: Omit<SessionRun["usage"], "browserSteps"> & { browserCalls?: number };
};
export type SessionView = SessionBinding & Omit<SessionDetail, "state" | "delegateRoster" | "lastRun" | "runLimits" | "webTools"> & {
  delegateRoster?: Roster; webTools?: WebTools;
  runLimits?: RunLimitsConfig; lastRun: RunRecord | null;
};
export type Billing = Pick<Budget, "balanceUsd" | "starterCreditUsd" | "monthSpendUsd" | "monthlyCapUsd"> & {
  starterCreditModel?: string;
  autoTopUp?: AutoTopUp;
  usage?: { day: string; model: string; runsCount: number; inputTokens: number; outputTokens: number;
    cacheReadTokens: number; vmMs: number; activeMs: number; costUsd: number }[];
};

export type SqlTable = Exclude<ProductTable, "steps"> | "calls";
export type Coverage = Omit<ProductCoverage, "pipelineConfigured" | "unavailableTables"> & {
  pipelineConfigured: { runs: boolean; calls: boolean; errors: boolean } | null;
  unavailableTables?: { table: SqlTable; status: "not_available_yet"; reason: string }[];
};

// v3 includes the original user fields alongside the person fields.
export type RunQuery = Omit<RunFilters, "status"> & { status?: string };
type AppliedFilters = ProductRuns["scope"]["filters"] & {
  userId?: string; userFirstSeenSince?: number; userFirstSeenUntil?: number;
};
export type RunScope<Time = number | null> = QueryScope<AppliedFilters, Time> & Partial<TimeScope>;
export type RunRow = Binding & Omit<Run, "agent" | "toolStepCount"> & {
  runId: string; userId?: string; toolCallCount: number;
};
export type RunDetail = RunRecord | (RunRow & { indexedOnly: true });
export type Runs = Omit<ProductRuns, "runs" | "scope" | "coverage"> & {
  scope: RunScope; coverage?: Coverage; runs: RunRow[];
};
export type Entry = Omit<SummaryEntry, "toolSteps" | "conversion"> & {
  toolCalls: number; distinctUsers?: number;
  conversion?: SummaryEntry["conversion"] & {
    eligibleUsers?: number; convertedUsers?: number; userConversionRate?: number;
  };
};
export type Summary = Omit<RunsSummary, "groups" | "totals" | "scope" | "counts" | "coverage"> & {
  scope: RunScope<number> & { groupBy: RunsSummary["groupBy"] }; coverage?: Coverage;
  counts: RunsSummary["counts"] & { distinctUsers?: number }; totals: Entry; groups: Entry[];
};

export type IssueRow = Issue & Required<Pick<Issue, "id" | "state" | "actor" | "at" | "version">>;
export type Issues = Omit<ProductIssues, "coverage" | "issues"> & {
  coverage: Coverage; issues: IssueRow[]; nextCursor: string | null;
};
export type SqlQuery = { sql: string; limit: number; schemaVersion: "v3" };
export type Sql<Row> = Omit<SqlResult<Row>, "scope" | "coverage"> & {
  scope: Omit<SqlResult<Row>["scope"], "tables"> & { tables: SqlTable[] };
  coverage: Coverage;
};

export type AdmissionQuery = Omit<AdmissionFilters, "kind"> & { kind?: string };
export type PeopleQuery = People["scope"]["filters"] & { cursor?: string; limit?: number };
export type GoalRow = Omit<Goal, "matcher"> & {
  matcher: Exclude<Goal["matcher"], { kind: "tool_step" }>
    | (Omit<Extract<Goal["matcher"], { kind: "tool_step" }>, "kind"> & { kind: "tool_call" });
};
export type Goals = { goals: GoalRow[] };
export type Experiments = { experiments: Experiment[] };

export type RecordedRunRow = {
  run_id: string; session_id: string; agent: string; user_id: string | null; actor: string;
  status: RecordedRunStatus; ts: string; duration_ms: number | null; cost_usd: number; model: string;
  config_hash: string; error_code: string | null; error_summary: string | null;
};
export type RunCount = {
  status: RecordedRunStatus; agent: string; runs: number;
  first_end: string; last_end: string; longest_ms: number | null;
};
export type ErrorRow = {
  issue_key: string; layer: string; category: string; tool_name: string; error_summary: string;
  recovered: boolean; call_id: string; ts: string;
};
export type CallRow = {
  consoleUrl?: string; schema_version: number; record_id: string; ts: string; tenant_id: string;
  session_id: string; run_id: string; call_id: string; parent_call_id: string; retry_of: string; attempt: number;
  call_kind: "model" | "tool"; provider: string; model: string; tool_name: string; started_at: string; ended_at: string;
  duration_ms: number; ok: boolean; error_layer: string; error_category: string; error_retryable: boolean;
  error_raw_code: string; error_summary: string; stop_reason: string; input_tokens: number; output_tokens: number;
  cache_read_tokens: number; cache_write_tokens: number; cost_usd: number; cost_estimate_usd: number;
  cost_status: "billed" | "estimated" | "pending" | "unpriced" | "free"; billing_mode: string;
  actor: string; user_id: string; config_hash: string; agent: string;
};

export type Model = { id: string; provider: string; aliases?: string[]; available?: boolean };
