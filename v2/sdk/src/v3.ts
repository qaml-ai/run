import { buildQuery } from "./agent.ts";
import { traceHeaders } from "./trace.ts";
import { DEFAULT_BASE_URL, readEnv, throwHttpError } from "./client.ts";
import {
  CamelRunError, type AgentEvent, type AgentSummary, type AnswerInputPayload, type CamelRunOptions, type DefinitionConfig, type FetchLike,
  type HistoryMessage, type RunFile, type RunOptions, type RunRecord, type RunResponseUsage, type RunResponseTotals, type RunToolCall,
  type RunUsage, type StatelessRunOptions, type TraceOptions,
} from "./types.ts";
import { v3Routes, type V3Operation } from "./v3-routes.ts";

export { CamelRunError, v3Routes, type V3Operation };
export type { CustomSandboxInstanceType, NamedSandboxInstanceType, SandboxInstanceKey, SandboxInstanceType } from "./types.ts";
export type AgentId = `agent_${string}`;
export type SessionId = `agt_${string}`;
export type SessionState = "active" | "waiting" | "queued" | "idle" | "deleting";
export type NotFoundCode = "agent_not_found" | "session_not_found";

export interface Agent {
  id: AgentId;
  slug: string;
  name: string;
  config: DefinitionConfig;
  createdAt: number;
  updatedAt: number;
}

interface AgentReference {
  agent: string | null;
  agentId: AgentId | null;
  agentName: string | null;
}

export interface Session extends AgentReference {
  id: SessionId;
  key: string;
  kind: "customer" | "system";
  model: string;
  agentRevision: number | null;
  state: SessionState;
  status?: "running" | "idle";
  /** Single-session reads include the effective instance size. */
  sandbox?: AgentSummary["sandbox"];
  createdAt: number;
  updatedAt: number;
}

export interface SessionListItem extends Session {
  effectiveModel: string;
  keyScope: string | null;
  repoId: string | null;
  branch: string;
  isRunning: boolean;
  waitingForAnswer: boolean;
  lastRun: { id: string; status: RunRecord["status"]; at: number; error?: { code: string; providerError?: string } } | null;
  failedRuns24h: number;
}

export interface Deletion {
  sessionId: SessionId;
  statusUrl: string;
  status: "deleting" | "deleted" | "failed";
}

export type CreateSession = Omit<DefinitionConfig, "name"> & {
  key?: string;
  agent?: string;
  prompt?: string;
  idempotencyKey?: string;
};
export type UploadFile = { name: string; contentType?: string } & (
  { text: string; base64?: never } | { base64: string; text?: never }
);
export type StartRun = Omit<RunOptions, "traceparent" | "throwOnError" | "signal" | "outputSchema" | "outputSchemaRetries"> & {
  prompt: string;
  keyScope?: string | null;
  outputSchema?: JsonObject | null;
  outputSchemaRetries?: number | null;
  notify?: { webhook: string } | null;
  outcome?: { id: string; description: string; rubric: string; maxIterations?: number } | null;
};
export type Run = Omit<RunRecord, "agentId" | "children" | "usage" | "totals"> & AgentReference & {
  sessionId: SessionId;
  replayPoints?: Array<{ turn: number; atSeq: number; after: string }>;
  title?: string | null;
  usage: Omit<RunUsage, "agentMs"> & { activeMs?: number; activeTimeUsd?: number };
  totals?: (Omit<RunResponseTotals, "agentTimeUsd"> & { activeTimeUsd: number }) | null;
  children?: Array<Omit<NonNullable<RunRecord["children"]>[number], "agentId" | "agentKey"> & {
    sessionId: SessionId; sessionKey: string;
  }>;
};
export type Call = (RunToolCall & { kind: "tool" }) |
  (Omit<RunResponseUsage, "kind"> & { id: string; kind: "model"; responseKind: RunResponseUsage["kind"] });
export interface CallPage {
  runId: string;
  sessionId: SessionId;
  calls: Call[];
  nextResponseOffset?: number;
}

export type IssueTransition = {
  state: "open" | "resolved" | "ignored" | "regressed"; actor: string; at: number; version: number;
};
export type Issue = IssueTransition & JsonObject & { id: string; key: string; count: number };
export type IssueDetail = Issue & { history: IssueTransition[] };
type IssueReadMetadata = { scope: JsonObject; coverage: JsonObject; nextCursor: string | null };

export interface SlotHistoryBucket {
  start: number;
  end: number;
  agentId: AgentId | null;
  /** Counts and limit at the same peak of running + queued. */
  peakAt: number;
  running: number;
  queued: number;
  queuedByCause: { concurrency: number; rate_limit: number };
  limit: number | null;
  limitScope: "tenant";
  atLimitMs: number;
  transitions: number;
}

export interface SlotHistory {
  buckets: SlotHistoryBucket[];
  scope: {
    tenantId: string;
    groupBy: "tenant" | "agent";
    bucketMs: number;
    filters: { agent?: string };
    timeRange: { since: number; untilExclusive: number };
  };
  coverage: {
    source: "slot_history";
    sampled: false;
    truncated: boolean;
    availableSince: number;
    untilExclusive: number;
  };
  nextCursor: string | null;
}

type Query = Record<string, string | number | boolean | undefined>;
type JsonObject = Record<string, unknown>;
type AgentWriteOptions = { secretsFrom?: string };

export interface RequestOptions extends TraceOptions {
  params?: Record<string, string>;
  query?: Query;
  body?: unknown;
  idempotencyKey?: string;
  signal?: AbortSignal;
}

export type ReplayRequest = ({ turn: number; atSeq?: never } | { atSeq: number; turn?: never }) & {
  budget: { maxSpendUsd: number }; tools?: "recorded"; trials?: number; overrides?: JsonObject;
};
export interface Replay extends JsonObject {
  id: string;
  evalSet: "@replay";
  status: "queued" | "running" | "completed" | "completed_with_errors" | "budget_exhausted" | "cancelled" | "failed";
  cancelling?: boolean;
  replay?: { agentId: string; runId: string; turn: number; atSeq: number; original: { text: string; calls: string[] } };
  results?: Array<JsonObject & { trial: number; status: string; outputExcerpt: string | null }>;
  resultsNextCursor?: string | null;
}

export type ResetSessionModels = ({ ids: string[]; modelDiffers?: never; agent?: never }
  | { modelDiffers: true; agent?: string; ids?: never }) & { dryRun?: boolean; cursor?: string };
export type SessionModelResult = {
  requested: number; matched: number; switched: number; wouldSwitch: number; skipped: number; failed: number;
  skips: { id: string; reason: string }[]; failures: { id: string; reason: string }[]; nextCursor: string | null;
};

export type WorkflowValidation = { valid: boolean; errors: JsonObject[]; warnings: JsonObject[]; plan: JsonObject };
type StartResult<T extends StartWorkflow, R> = T extends { validateOnly: true } ? WorkflowValidation
  : "validateOnly" extends keyof T ? true extends T["validateOnly"] ? R | WorkflowValidation : R
  : R;
export type StartWorkflow = {
  requestId?: string; validateOnly?: boolean;
  code: string; input?: unknown; wait?: boolean; idempotencyKey?: string; name?: string; description?: string | null;
  phases?: { id?: string; name: string; description?: string | null }[]; budgetUsd?: number | null;
  timeoutSeconds?: number; maxChildren?: number; actor?: string; notify?: { webhook: string } | null;
};
type SessionStart = StartWorkflow & { spendLimitUsd?: number | null; pauseOnBudget?: boolean };
// Inference preserves literal validateOnly, but a bare generic constraint also accepts misspelled flags.
type CheckedStart<T, Allowed> = T & Record<Exclude<keyof T, keyof Allowed>, never>;
export type StartWorkflowEntry = StartWorkflow & { repo?: string; credential?: string; model?: string; waitSeconds?: number };
export type Workflow = JsonObject & {
  workflowId: string; replayScope: string; status: "running" | "idle" | "parked" | "completed" | "stopped" | "failed";
  result: unknown; output: unknown; costUsd?: number; error: { code: string; message: string } | null;
};
export type WorkflowEntry = Workflow & { taskId: string; sessionKey: string; cursor?: number; newEvents?: JsonObject[] };

/** Opt-in REST client. Resource methods return the original JSON envelopes, including cursors. */
export class CamelRunV3 {
  readonly baseUrl: string;
  private readonly apiKey: string;
  private readonly fetchImpl: FetchLike;

  constructor(options: Omit<CamelRunOptions, "WebSocket"> = {}) {
    const env = readEnv();
    const apiKey = options.apiKey ?? env.CAMELRUN_API_KEY;
    if (!apiKey) throw new CamelRunError("No API key: pass apiKey, or set CAMELRUN_API_KEY", { code: "missing_api_key" });
    // Fetch can quote the entire Authorization header in validation errors.
    if (typeof apiKey !== "string" || /[^\x21-\x7e]/.test(apiKey)) {
      throw new CamelRunError("Invalid API key format", { code: "invalid_api_key" });
    }
    this.baseUrl = (options.baseUrl ?? env.CAMELRUN_URL ?? DEFAULT_BASE_URL).replace(/\/+$/, "");
    this.apiKey = apiKey;
    this.fetchImpl = options.fetch ?? (globalThis.fetch.bind(globalThis) as unknown as FetchLike);
  }

  /** All manifest operations, including schedules, inputs, forks and replay. */
  async request<T = JsonObject>(operation: V3Operation, options: RequestOptions = {}): Promise<T> {
    const [method, template] = v3Routes[operation];
    const path = template.replace(/:(\w+)/g, (_, key: string) => {
      const value = options.params?.[key];
      const parts = operation === "get_model" ? value?.split("/") : [value];
      if (!value || parts?.some(part => !part || part === "." || part === ".." || /[/\\\x00-\x1f]/.test(part))) {
        throw new CamelRunError(`Invalid path parameter: ${key}`, { code: "invalid_request" });
      }
      return encodeURIComponent(value);
    }) + buildQuery(options.query ?? {});
    const headers: Record<string, string> = { Authorization: `Bearer ${this.apiKey}`, ...traceHeaders(options.traceparent) };
    if (options.idempotencyKey !== undefined) headers["Idempotency-Key"] = options.idempotencyKey;
    if (options.body !== undefined) headers["Content-Type"] = "application/json";
    const res = await this.fetchImpl(this.baseUrl + path, {
      method, headers,
      ...(options.body !== undefined && { body: JSON.stringify(options.body) }),
      ...(options.signal && { signal: options.signal }),
    });
    if (!res.ok) await throwHttpError(res, path);
    return await res.json() as T;
  }

  readonly agents = {
    create: (body: DefinitionConfig & { slug: string }, query?: AgentWriteOptions) =>
      this.request<Agent>("create_agent", { query, body }),
    list: () => this.request<{ agents: Agent[] }>("list_agents"),
    get: (agent: string) => this.request<Agent>("get_agent", { params: { agent } }),
    replace: (agent: string, body: DefinitionConfig, query?: AgentWriteOptions) =>
      this.request<Agent>("replace_agent", { query, params: { agent }, body }),
    update: (agent: string, body: DefinitionConfig, query?: AgentWriteOptions) =>
      this.request<Agent>("update_agent", { query, params: { agent }, body }),
    delete: (agent: string) => this.request<{ deleted: boolean }>("delete_agent", { params: { agent } }),
  };

  readonly sessions = {
    create: (body: CreateSession = {}, options?: TraceOptions & { idempotencyKey?: string }) =>
      this.request<Session & { created: boolean; sessionToken?: string; run?: Run }>("create_session", { ...options, body }),
    list: (query?: { agent?: string; state?: SessionState; includeSystem?: boolean; modelDiffers?: boolean; limit?: number; cursor?: string;
      order?: "id" | "recent"; prefix?: string; channel?: string; person?: string; personId?: string; email?: string }) =>
      this.request<{ sessions: SessionListItem[]; total: number; complete: boolean; nextCursor: string | null;
        counts: { total: number; waitingForAnswer: number; lastRunFailed: number };
        failures24h: { runs: number; sessions: number }; scope: JsonObject; coverage: JsonObject }>("list_sessions", { query }),
    updateConfig: (session: string, body: Pick<DefinitionConfig, "instructions" | "tools" | "mcpServers" | "builtins" | "builtinTools" | "skills" | "sandbox">
      & { systemPrompt?: string; approvalRequired?: string[] }) =>
      this.request<Session & JsonObject>("update_session_config", { params: { session }, body }),
    resetModels: (body: ResetSessionModels) => this.request<SessionModelResult>("reset_session_models", { body }),
    get: (session: string) => this.request<Session & JsonObject>("get_session", { params: { session } }),
    delete: (session: string, query?: Query) => this.request<Deletion>("delete_session", { params: { session }, query }),
    deletion: (session: string) => this.request<Deletion>("get_session_deletion", { params: { session } }),
    uploadFiles: (session: string, files: UploadFile[]) =>
      this.request<{ files: RunFile[] }>("upload_files", { params: { session }, body: { files } }),
    send: (session: string, body: StartRun, options?: TraceOptions) => this.request<Run>("send_message", { ...options, params: { session }, body }),
    answerInput: (session: string, inputId: string, body: AnswerInputPayload, options?: TraceOptions) =>
      this.request("answer_input", { ...options, params: { session, inputId }, body }),
    events: (session: string, query?: { after?: number | "latest"; runId?: string }) =>
      this.request<{ events: AgentEvent[]; nextAfter: number }>("list_events", { params: { session }, query }),
    history: (session: string, query?: { after?: number; before?: number | "latest"; limit?: number }) =>
      this.request<{ messages: HistoryMessage[]; nextAfter: number; nextBefore?: number | null;
        compaction: { id: string; upToSeq: number; summary: string } | null }>("get_history", { params: { session }, query }),
  };

  readonly workflows = {
    start: <T extends SessionStart>(session: string, body: CheckedStart<T, SessionStart>) =>
      this.request<StartResult<T, Workflow>>("start_workflow", { params: { session }, body }),
    list: (session: string, query?: { status?: Workflow["status"]; cursor?: string; limit?: number }) =>
      this.request<{ workflows: Workflow[]; nextCursor: string | null }>("list_workflows", { params: { session }, query }),
    get: (session: string, workflowId: string) => this.request<Workflow>("get_workflow", { params: { session, workflowId } }),
    resume: (session: string, workflowId: string, body?: { budgetUsd?: number | null }) =>
      this.request<Workflow>("resume_workflow", { params: { session, workflowId }, body }),
    cancel: (session: string, workflowId: string) => this.request<Workflow>("cancel_workflow", { params: { session, workflowId } }),
    startEntry: <T extends StartWorkflowEntry>(body: CheckedStart<T, StartWorkflowEntry>) =>
      this.request<StartResult<T, WorkflowEntry>>("start_workflow_entry", { body }),
    getEntry: (handle: string, query?: { cursor?: number; waitSeconds?: number }) =>
      this.request<WorkflowEntry>("get_workflow_entry", { params: { handle }, query }),
    cancelEntry: (handle: string) => this.request<WorkflowEntry & { cancelled: boolean }>("cancel_workflow_entry", { params: { handle } }),
    validate: (body: StartWorkflowEntry) =>
      this.request<WorkflowValidation>("validate_workflow", { body }),
  };

  readonly issues = {
    list: (query?: Query & { agent?: string; state?: Issue["state"] }) =>
      this.request<IssueReadMetadata & { issues: Issue[]; count: number; totalErrors: number; limit: number; offset: number; truncated: boolean }>("list_issues", { query }),
    get: (id: string) => this.request<IssueDetail & IssueReadMetadata>("get_issue", { params: { id } }),
    update: (id: string, body: { state: Exclude<Issue["state"], "regressed"> }) =>
      this.request<IssueDetail>("update_issue", { params: { id }, body }),
  };

  readonly slots = {
    /** Absolute bounds are inclusive. An agent filter implies groupBy="agent". */
    history: (query?: { since?: number | string; until?: number | string; bucketMs?: number;
      agent?: string; groupBy?: "tenant" | "agent"; cursor?: string }) =>
      this.request<SlotHistory>("get_slot_history", { query }),
  };

  readonly replays = {
    start: (session: string, runId: string, body: ReplayRequest) =>
      this.request<{ id: string }>("replay_run", { params: { session, runId }, body }),
    get: (id: string, query?: { results?: boolean; resultsLimit?: number; resultsCursor?: string }) =>
      this.request<Replay & { nextCursor: string | null }>("get_replay", { params: { id }, query }),
    cancel: (id: string) => this.request<Replay>("cancel_replay", { params: { id } }),
  };

  readonly runs = {
    create: (body: StatelessRunOptions & { images?: Array<{ mediaType: string; data: string }> }) => this.request<Omit<Run, "sessionId" | keyof AgentReference | "startedAt" | "idempotencyKey"> & { sessionId: null }>("run_stateless", { body }),
    start: (session: string, body: StartRun, options?: TraceOptions) => this.request<Run>("start_run", { ...options, params: { session }, body }),
    list: (query?: Query) => this.request<{ runs: Array<JsonObject & AgentReference & { id: string; runId: string; sessionId: SessionId; title: string | null; activeMs: number; status: Run["status"] }>;
      count: number; nextCursor: string | null; truncated: boolean }>("list_runs", { query }),
    listForSession: (session: string) => this.request<{ runs: Array<Run & { runId: string }> }>("list_session_runs", { params: { session } }),
    summary: (query?: Query) => this.request("summarize_runs", { query }),
    get: (runId: string, query?: Query) => this.request<Run>("get_run", { params: { runId }, query }),
    getForSession: (session: string, runId: string, query?: Query) =>
      this.request<Run>("get_session_run", { params: { session, runId }, query }),
    cancel: (runId: string) => this.request<Run>("cancel_run", { params: { runId } }),
    cancelForSession: (session: string, runId: string) => this.request<Run>("cancel_session_run", { params: { session, runId } }),
  };

  readonly calls = {
    list: (runId: string, query?: { responseOffset?: number }) =>
      this.request<CallPage>("list_calls", { params: { runId }, query }),
    listForSession: (session: string, runId: string, query?: { responseOffset?: number }) =>
      this.request<CallPage>("list_session_calls", { params: { session, runId }, query }),
  };
}
