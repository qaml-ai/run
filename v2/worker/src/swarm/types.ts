/**
 * Core swarm and fan-out types, justified limits, and request normalizers.
 *
 * Shared by:
 * - Workflow fan-out steps (`wf.run`, `wf.map`, `wf.parallel` in `workflows.ts`)
 * - Native batch/fan-out API (`POST /v2/swarms`, `GET /v2/swarms/:id`, `POST /v2/swarms/:id/cancel`)
 * - Leader agent builtin tools (`builtins: ["swarm"]`: `map_agents`, `run_agents`, `get_swarm_result`)
 */
import { apiError } from "../lib/error-codes.ts";
import type { BoundedFilesChanged } from "../lib/files-changed.ts";
import type { RepoDiffResult } from "../lib/repo-diff.ts";
import type { RunVerifySpec } from "../lib/run-verify.ts";
import type { SwarmRepoInput, SwarmRepoSummary } from "../lib/swarm-repo.ts";
import type {
  AgentConfig,
  AgentUpsertInput,
  BuiltinSuite,
  CustomToolSpec,
  McpServerSpec,
  RunUsage,
} from "../types.ts";

// ---- Limits (derived from camelRun's Durable Object, TenantDO, and billing bounds) ----

/**
 * Default concurrent child runs per fan-out (`wf.map`, `POST /v2/swarms`, `map_agents`, `run_agents`).
 *
 * Reason:
 * - Free tier allows 50 busy agents per tenant and Tier 1 allows 250. Defaulting to 25 leaves 50%
 *   headroom on Free tier so interactive runs on the same account are not starved.
 * - Measured shared-lineage throughput (swarm-feasibility.md M2): 25 concurrent writers on one
 *   CamelfsLineageDO landed 25/25 commits at 252 ms p50 / 339 ms p95.
 */
export const SWARM_DEFAULT_CONCURRENCY = 25;

/**
 * Maximum concurrent child runs per fan-out (`wf.map`, `wf.parallel`, `POST /v2/swarms`, `map_agents`).
 *
 * Reason:
 * - Cloudflare Workers Paid plan allows 10,000 subrequests per invocation (see `docs/reference/limits.md`).
 * - With `getDefinition` cached per fan-out and 2-RPC collapsed ephemeral cleanup (`deleteEphemeralNow` +
 *   `cleanupEphemeralAgent`), each ephemeral child uses ~7-9 DO subrequests (`resolveAgent`, `upsertAgentIndex`,
 *   `initAgent`, `startRun`, cleanup). Bounding peak concurrent launches to 100 keeps burst load under
 *   Cloudflare Durable Objects' 1,000 req/s soft ceiling per object and within the 128 MiB isolate budget.
 * - Larger batches (up to SWARM_MAX_ITEMS) chunk across invocations via `AlarmJobs` in `/v2/swarms`
 *   (250 items/wave ≈ 2,000 subrequests/invocation, well under the 10,000 subrequest ceiling).
 */
export const SWARM_MAX_CONCURRENCY = 100;

/**
 * Maximum items in one `POST /v2/swarms`, `map_agents`, or `run_agents` call.
 *
 * Reason:
 * - `POST /v2/swarms` sends the item list to the Swarm DO in one Durable Object RPC, which Workers
 *   caps at 32 MiB serialized arguments (we also cap the HTTP request at SWARM_MAX_REQUEST_BYTES).
 * - In DO SQLite, 2,000 rows × ~2-4 KiB average result is ~4-8 MB, keeping progress aggregation
 *   (`COUNT(*) GROUP BY status`, `SUM(cost_usd)`) single-digit milliseconds per poll.
 * - Larger workloads can split into multiple swarms or iterate batches inside a workflow.
 */
export const SWARM_MAX_ITEMS = 2_000;

/**
 * Maximum items driven in a single Swarm DO invocation before yielding to an immediate `AlarmJobs` tick.
 *
 * Reason: each ephemeral child uses ~7–9 DO subrequests (with definition cache + 2-RPC collapsed cleanup).
 * 250 items × ~9 subrequests ≈ 2,250 subrequests (<25% of Cloudflare Workers Paid plan's 10,000 subrequest
 * limit per invocation), so a 2,000-item swarm completes smoothly across 8 waves without ever hitting the
 * subrequest cap.
 */
export const SWARM_WAVE_MAX_ITEMS = 250;

/**
 * Maximum items allowed for synchronous `wait: true` `POST /v2/swarms` and synchronous leader tool calls
 * (`map_agents` / `run_agents`). Matches `SWARM_WAVE_MAX_ITEMS` so a waited HTTP request or tool call stays
 * cleanly inside one invocation's 10,000-subrequest budget; larger swarms use `wait: false` and poll.
 */
export const SWARM_SYNC_MAX_ITEMS = SWARM_WAVE_MAX_ITEMS;
export const SWARM_LEADER_MAX_ITEMS = SWARM_WAVE_MAX_ITEMS;

/** Retention window before a terminal Swarm DO self-cleans its SQLite tables via `AlarmJobs` (30 days). */
export const SWARM_RETENTION_MS = 30 * 24 * 60 * 60 * 1000;

/** Maximum serialized request body for `POST /v2/swarms` (half of the 32 MiB DO RPC argument limit). */
export const SWARM_MAX_REQUEST_BYTES = 16 * 1024 * 1024;

/** Default per-child run timeout in seconds (1 hour: prevents a single stuck call from holding a slot for 6 hours). */
export const SWARM_DEFAULT_ITEM_TIMEOUT_SECONDS = 3_600;

/** Minimum per-child timeout in seconds. */
export const SWARM_MIN_ITEM_TIMEOUT_SECONDS = 5;

/**
 * Maximum per-child timeout in seconds (6 hours), matching `WF_MAX_WALL_MS` and `DELEGATE_WAIT_TIMEOUT_MS`,
 * the platform's existing upper bound for orchestrated waits.
 */
export const SWARM_MAX_ITEM_TIMEOUT_SECONDS = 6 * 3_600;

/** Maximum total wall-clock time for a swarm (6 hours, matching `WF_MAX_WALL_MS`). */
export const SWARM_MAX_WALL_MS = 6 * 60 * 60 * 1000;

/** Default and maximum page sizes for `GET /v2/swarms/:id` item pagination (matches `/v2/agents/:id/history`). */
export const SWARM_PAGE_DEFAULT_LIMIT = 50;
export const SWARM_PAGE_MAX_LIMIT = 500;

/**
 * Runaway spend backstop multiple for a swarm's total `spendLimitUsd` (matches `delegate` #1511 / AGENTS.md):
 * new children stop launching as soon as real spend reaches `spendLimitUsd`; in-flight children are aborted
 * once real spend reaches `SWARM_RUNAWAY_SPEND_FACTOR * spendLimitUsd`. Budget is never reserved up front.
 */
export const SWARM_RUNAWAY_SPEND_FACTOR = 2;

/**
 * Compact leader-tool output bounds (`map_agents` / `run_agents` / `get_swarm_result`):
 * - Direct model `output` text stays under 24,000 characters (with text-only summaries truncated to
 *   400 characters) so a 30–250 worker fan-out never overflows the leader's context window.
 * - Programmatic `structuredOutput` (delivered directly to `codemode` QuickJS scripts and workflows,
 *   never placed directly in the LLM prompt) uses a 256 KiB budget so N=100–250 structured outputs fit
 *   in a single `map_agents` call without fallback `get_swarm_result` loops.
 */
export const SWARM_TOOL_SUMMARY_MAX_CHARS = 400;
export const SWARM_TOOL_MAX_RESPONSE_CHARS = 24_000;
export const SWARM_TOOL_STRUCTURED_SUMMARY_MAX_CHARS = 2_000;
export const SWARM_TOOL_MAX_STRUCTURED_CHARS = 256_000;

// ---- Target & Worker Configuration ----

export interface SwarmWorkerConfig {
  model?: string;
  instructions?: string;
  keyScope?: string | null;
  language?: string | null;
  builtins?: BuiltinSuite[];
  builtinTools?: string[];
  approvalRequired?: string[];
  skills?: string[];
  tools?: CustomToolSpec[];
  mcpServers?: McpServerSpec[];
  repoId?: string | null;
  branch?: string;
  spendLimitUsd?: number;
  maxSteps?: number;
  thinkingLevel?: AgentConfig["thinkingLevel"];
  browser?: AgentConfig["browser"] | null;
  search?: AgentConfig["search"] | null;
  network?: AgentConfig["network"] | null;
  webProviders?: AgentConfig["webProviders"] | null;
  webTools?: AgentConfig["webTools"] | null;
  workspace?: AgentConfig["workspace"] | null;
  sandbox?: AgentUpsertInput["sandbox"];
  instanceType?: AgentConfig["instanceType"] | null;
  vmIdleTimeoutS?: AgentConfig["vmIdleTimeoutS"] | null;
  vmPrewarm?: AgentConfig["vmPrewarm"] | null;
  history?: { enabled?: boolean } | null;
  /**
   * The worker's runs' `verify` step (lib/run-verify.ts): a command run in its sandbox after the agent finishes, whose
   * result is recorded on the run. Evals use it for `code` graders (evals/graders.ts).
   */
  verify?: RunVerifySpec | string | null;
}

export type SwarmTarget =
  | string
  | { agent: string }
  | ({ definition: string } & Partial<SwarmWorkerConfig>)
  | { config: SwarmWorkerConfig };

export type NormalizedSwarmTarget =
  | { kind: "agent"; agentIdOrKey: string }
  | { kind: "definition"; definition: string; overrides: Partial<SwarmWorkerConfig> }
  | { kind: "config"; config: SwarmWorkerConfig };

export type SwarmBranchMode = "new" | "inherit" | "shared" | "none" | (string & {});

export interface SwarmRunOptions {
  outputSchema?: Record<string, unknown> | null;
  spendLimitUsd?: number;
  timeoutSeconds?: number;
  branch?: SwarmBranchMode;
  collect?: string[];
  collectTo?: string;
  fork?: boolean;
  forkRepo?: boolean;
  keepAgent?: boolean;
  keep?: boolean;
  key?: string;
  maxSteps?: number;
  model?: string;
  instructions?: string;
}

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

export interface SwarmCreateInput {
  target?: SwarmTarget;
  items: Array<SwarmItemInput | string>;
  concurrency?: number;
  outputSchema?: Record<string, unknown> | null;
  /** Total spend budget for the whole swarm (stops launching new children once real spend reaches it). */
  spendLimitUsd?: number;
  /** Alias for `spendLimitUsd` (total swarm budget). */
  budgetUsd?: number;
  /** Default per-child spend limit (overridable per item via `items[i].spendLimitUsd`). */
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
  /** Completion notification (lib/task-notify.ts): one signed `task.<status>` POST to `webhook` when the swarm settles. */
  notify?: { webhook: string } | null;
}

// ---- Durable Swarm Records & Views ----

export type SwarmStatus = "running" | "completed" | "failed" | "cancelled";
export type SwarmPrepareState = "pending" | "done" | "failed";
export type SwarmItemStatus = "pending" | "running" | "completed" | "failed" | "cancelled" | "skipped";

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

export interface SwarmItemRecord extends Partial<BoundedFilesChanged> {
  index: number;
  status: SwarmItemStatus;
  metadata: Record<string, unknown> | null;
  agentId: string | null;
  agentKey: string | null;
  runId: string | null;
  text: string | null;
  output: unknown;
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
  diff?: RepoDiffResult | null;
  filesChanged: string[];
  filesChangedSource?: "sandbox_writes";
  filesChangedCount?: number;
  filesChangedHidden?: number;
  filesChangedTruncated?: boolean;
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

export interface SwarmDetail extends SwarmSummary {
  items: SwarmItemRecord[];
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

export interface SwarmChildResult {
  agentId: string;
  agentKey: string;
  runId: string;
  model: string;
  status: string;
  text: string;
  output: unknown;
  usage: RunUsage;
  costUsd: number;
  branch: string | null;
  collected?: string[];
  repoId: string | null;
  lineage?: string | null;
  forkCommit?: string | null;
  forkTree?: string | null;
  commitPending?: boolean;
  skippedFiles?: SwarmItemSkippedFile[];
  filesChanged: string[];
  error: { code: string; message: string } | null;
  ephemeral: boolean;
}

// ---- Normalization helpers ----

export function normalizeSwarmTarget(raw: unknown): NormalizedSwarmTarget {
  if (typeof raw === "string") {
    const trimmed = raw.trim();
    if (!trimmed) throw apiError("invalid_request", "`target` must be a non-empty agent id/key, { definition }, or { config }");
    return { kind: "agent", agentIdOrKey: trimmed };
  }
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    throw apiError("invalid_request", "`target` must be an agent id/key string, { agent }, { definition }, or { config }");
  }
  const obj = raw as Record<string, unknown>;
  if (typeof obj.agent === "string" && obj.agent.trim()) {
    return { kind: "agent", agentIdOrKey: obj.agent.trim() };
  }
  if (typeof obj.definition === "string" && obj.definition.trim()) {
    const { definition: _def, ...rest } = obj;
    return {
      kind: "definition",
      definition: obj.definition.trim(),
      overrides: rest as Partial<SwarmWorkerConfig>,
    };
  }
  if (obj.config && typeof obj.config === "object" && !Array.isArray(obj.config)) {
    return { kind: "config", config: obj.config as SwarmWorkerConfig };
  }
  throw apiError(
    "invalid_request",
    "`target` must be an existing agent key/id string, `{ agent }`, `{ definition }`, or `{ config }`",
  );
}

export function normalizeSwarmPrompt(promptOrInput: unknown): string {
  if (typeof promptOrInput === "string") {
    const trimmed = promptOrInput.trim();
    if (!trimmed) throw apiError("invalid_request", "Item `prompt` must be a non-empty string");
    return promptOrInput;
  }
  if (promptOrInput && typeof promptOrInput === "object" && !Array.isArray(promptOrInput)) {
    const obj = promptOrInput as Record<string, unknown>;
    if (typeof obj.prompt === "string" && obj.prompt.trim()) {
      return obj.prompt;
    }
    if ("input" in obj && obj.input !== undefined) {
      return typeof obj.input === "string" ? obj.input : JSON.stringify(obj.input);
    }
  }
  if (promptOrInput === undefined || promptOrInput === null) {
    throw apiError("invalid_request", "Item requires a `prompt` or `input`");
  }
  return JSON.stringify(promptOrInput);
}

export function normalizeSwarmConcurrency(raw: unknown): number {
  if (raw === undefined || raw === null) return SWARM_DEFAULT_CONCURRENCY;
  const n = Number(raw);
  if (!Number.isInteger(n) || n < 1 || n > SWARM_MAX_CONCURRENCY) {
    throw apiError(
      "invalid_request",
      `\`concurrency\` must be an integer between 1 and ${SWARM_MAX_CONCURRENCY}`,
    );
  }
  return n;
}

export function normalizeOptionalSpendLimit(raw: unknown, field: string): number | undefined {
  if (raw === undefined || raw === null) return undefined;
  if (typeof raw !== "number" || !Number.isFinite(raw) || raw < 0) {
    throw apiError("invalid_spend_limit", `\`${field}\` must be a finite non-negative number`);
  }
  return raw;
}

export function normalizeItemTimeoutSeconds(raw: unknown): number {
  if (raw === undefined || raw === null) return SWARM_DEFAULT_ITEM_TIMEOUT_SECONDS;
  const n = Number(raw);
  if (!Number.isFinite(n) || n < SWARM_MIN_ITEM_TIMEOUT_SECONDS || n > SWARM_MAX_ITEM_TIMEOUT_SECONDS) {
    throw apiError(
      "invalid_request",
      `\`timeoutSeconds\` must be between ${SWARM_MIN_ITEM_TIMEOUT_SECONDS} and ${SWARM_MAX_ITEM_TIMEOUT_SECONDS}`,
    );
  }
  return Math.floor(n);
}

export function truncateSummary(text: string | null | undefined, maxChars = SWARM_TOOL_SUMMARY_MAX_CHARS): { summary: string; truncated: boolean } {
  const s = (text ?? "").trim();
  if (s.length <= maxChars) return { summary: s, truncated: false };
  return { summary: `${s.slice(0, Math.max(0, maxChars - 1))}…`, truncated: true };
}

export function swarmDoName(tenantId: string, swarmId: string): string {
  return `swarm:${tenantId}:${swarmId}`;
}

export function isTerminalSwarmStatus(status: string): boolean {
  return status === "completed" || status === "failed" || status === "cancelled";
}

export function isTerminalRunStatus(status: string): boolean {
  return status === "completed" || status === "failed" || status === "cancelled" || status === "input_required";
}
