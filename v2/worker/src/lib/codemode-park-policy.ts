/**
 * Shared park-policy module for camelRun codemode (background workflows & foreground codemode).
 *
 * Single source of truth for foreground Class A barrier predicates, wait/input TTL bounds,
 * workflow wait kinds, and bounded preload thresholds. Keep internal runtime limits as code
 * constants here so `v2/config/settings.json` stays synced only with real env bindings/vars.
 */
import type { TaskId, TaskRecord } from "@earendil-works/pi-durable";
import { ApiError, type AgentConfig, type CustomToolSpec } from "../types.ts";
import { EGRESS_DEADLINES, mcpCallTimeoutMs } from "./egress.ts";
import { DeadlineError, FetchError } from "./reliable.ts";

/** Task statuses reported by `pi-durable` `TaskRecord.state.status`. */
export type CodemodeNestedTaskStatus =
  | TaskRecord<unknown, unknown, unknown>["state"]["status"]
  | undefined;

/** Snapshot of an in-flight nested tool call evaluated by a codemode park barrier predicate. */
export interface CodemodeBarrierCallState {
  readonly taskId: TaskId;
  readonly toolName: string;
  readonly status: CodemodeNestedTaskStatus;
  readonly abortRequested: boolean;
  readonly startedAt: number;
  readonly now: number;
}

/** Predicate deciding whether one outstanding nested call qualifies the outer codemode run to park. */
export type CodemodeParkBarrierPredicate = (call: CodemodeBarrierCallState) => boolean;

/**
 * Class A park policy: only nested calls already parked at pi-durable (`sleeping` or `waiting`,
 * and not abort-marked) satisfy the barrier. Class B timer policies compose on top of this later.
 */
export function isClassAParkedCall(call: CodemodeBarrierCallState): boolean {
  return !call.abortRequested && (call.status === "sleeping" || call.status === "waiting");
}

/** Default TTL for foreground human inputs (`ask_human`, signed-MCP elicitation) and client-executed tools (14 d). */
export const DEFAULT_HUMAN_INPUT_TTL_MS = 14 * 24 * 60 * 60 * 1000;

export const WF_HUMAN_DEFAULT_TTL_MS = 24 * 60 * 60 * 1000; // 24 h
export const WF_HUMAN_MAX_TTL_MS = 30 * 24 * 60 * 60 * 1000; // 30 d

export const WF_MAX_PARKED_PER_AGENT = 128;
export const WF_MAX_PARKS = 200;

export const WF_PRELOAD_INLINE_MAX_BYTES = 16 * 1024;
export const WF_PRELOAD_TOTAL_MAX_BYTES = 4 * 1024 * 1024;

export const WF_SLEEP_PARK_THRESHOLD_MS = 2_000;
export const WF_SLEEP_PARK_MAX_MS = WF_HUMAN_MAX_TTL_MS;

export function shouldParkSleep(ms: number): boolean {
  return Number.isFinite(ms) && ms > WF_SLEEP_PARK_THRESHOLD_MS;
}

export function isInteractiveWaitKind(kind: WorkflowWaitKind): boolean {
  return kind === "human" || kind === "approval" || kind === "client_tool";
}

export function isInteractiveWorkflowWait(wait: {
  kind: WorkflowWaitKind;
  prompt?: Record<string, unknown>;
  mcpTask?: { status?: string };
}): boolean {
  if (wait.kind === "mcp_task") {
    return wait.mcpTask?.status === "input_required" || wait.prompt !== undefined;
  }
  return isInteractiveWaitKind(wait.kind) && !(wait.kind === "client_tool" && wait.prompt?.wsTool === true);
}

export function hasInteractiveWait(
  waits?: ReadonlyArray<{ kind: WorkflowWaitKind; prompt?: Record<string, unknown>; mcpTask?: { status?: string } }>,
): boolean {
  return Boolean(waits?.some(isInteractiveWorkflowWait));
}

/**
 * Owner-declared mutating classification for `wf.tool`: checks `tools[].mutating` and
 * `mcpServers[].mutatingTools` (overriding untrusted MCP `ToolAnnotations`).
 */
export function isOwnerMutatingTool(
  toolName: string,
  cfg?: Pick<AgentConfig, "tools" | "mcpServers"> | null,
): boolean {
  if (!cfg) return false;
  if (cfg.tools?.some((t) => t.name === toolName && t.mutating === true)) {
    return true;
  }
  for (const server of cfg.mcpServers ?? []) {
    if (!server.mutatingTools?.length) continue;
    const prefix = `${server.name}__`;
    if (!toolName.startsWith(prefix)) continue;
    const bare = toolName.slice(prefix.length);
    if (
      server.mutatingTools.includes("*") ||
      server.mutatingTools.includes(toolName) ||
      server.mutatingTools.includes(bare)
    ) {
      return true;
    }
  }
  return false;
}

export const MCP_TASKS_EXTENSION_ID = "io.modelcontextprotocol/tasks";
export const WF_MAX_CONCURRENT_MCP_TASKS = 32;
export const WF_MCP_TASK_DEFAULT_TTL_MS = 24 * 60 * 60 * 1000; // 24 h
export const WF_MCP_TASK_MAX_TTL_MS = 24 * 60 * 60 * 1000; // 24 h
export const WF_MCP_TASK_DEFAULT_POLL_MS = 5_000;
export const WF_MCP_TASK_MIN_POLL_MS = 1_000;
export const WF_MCP_TASK_MAX_POLL_MS = 60_000;
export const WF_MCP_TASK_MAX_ERROR_BACKOFF_MS = 5 * 60 * 1000; // 5 min

export const WORKFLOW_WAIT_KINDS = [
  "human",
  "approval",
  "client_tool",
  "mcp_task",
  "webhook_callback",
  "child_run",
  "timer",
  "slow_call",
] as const;

export type WorkflowWaitKind = (typeof WORKFLOW_WAIT_KINDS)[number];

export type McpToolTaskSupport = "forbidden" | "optional" | "required";

export interface McpTaskNegotiationInput {
  serverSupportsTasks: boolean;
  toolTaskSupport?: McpToolTaskSupport;
  callerCanPark: boolean;
}

export type McpTaskNegotiationDecision =
  | { mode: "task_augmented" }
  | { mode: "standard" }
  | { mode: "reject_unsupported"; code: "mcp_task_unsupported"; message: string };

/**
 * Pre-send MCP Tasks negotiation (spec 2026-07-28, B-M3): decide BEFORE sending `tools/call`
 * whether to attach the `io.modelcontextprotocol/tasks` client capability. Never upgrades a
 * non-task call mid-flight.
 */
export function decideMcpTaskAugmentation(input: McpTaskNegotiationInput): McpTaskNegotiationDecision {
  if (!input.serverSupportsTasks || input.toolTaskSupport === "forbidden") {
    return { mode: "standard" };
  }
  if (!input.callerCanPark) {
    if (input.toolTaskSupport === "required") {
      return {
        mode: "reject_unsupported",
        code: "mcp_task_unsupported",
        message: "This MCP tool requires asynchronous task execution (run in a background workflow with wait: false)",
      };
    }
    return { mode: "standard" };
  }
  return { mode: "task_augmented" };
}

/** Bound an MCP Task's TTL by 24 h (falls back to 24 h when null/absent; >= 50 ms for tests). */
export function normalizeMcpTaskTtlMs(serverTtlMs: unknown): number {
  if (serverTtlMs === null || serverTtlMs === undefined) {
    return WF_MCP_TASK_DEFAULT_TTL_MS;
  }
  if (typeof serverTtlMs === "number" && Number.isFinite(serverTtlMs) && serverTtlMs > 0) {
    return Math.min(Math.max(50, Math.round(serverTtlMs)), WF_MCP_TASK_MAX_TTL_MS);
  }
  return WF_MCP_TASK_DEFAULT_TTL_MS;
}

/** Clamp server-advised `pollIntervalMs` into [1 s, 60 s] (default 5 s). */
export function clampMcpTaskPollIntervalMs(pollIntervalMs: unknown): number {
  if (typeof pollIntervalMs === "number" && Number.isFinite(pollIntervalMs) && pollIntervalMs > 0) {
    return Math.min(Math.max(WF_MCP_TASK_MIN_POLL_MS, Math.round(pollIntervalMs)), WF_MCP_TASK_MAX_POLL_MS);
  }
  return WF_MCP_TASK_DEFAULT_POLL_MS;
}
/**
 * Normalize an `ask_human` / interactive wait TTL (`timeoutSeconds`): defaults to 24 h, capped at 30 d.
 * Allows sub-second finite values (>= 50 ms) for deterministic tests.
 */
export function normalizeHumanWaitTtlMs(timeoutSeconds?: unknown): number {
  if (timeoutSeconds === undefined || timeoutSeconds === null) {
    return WF_HUMAN_DEFAULT_TTL_MS;
  }
  const n = typeof timeoutSeconds === "number" ? timeoutSeconds : Number(timeoutSeconds);
  if (!Number.isFinite(n) || n <= 0) {
    throw new ApiError(400, "invalid_request", "`timeoutSeconds` must be a positive number");
  }
  return Math.min(Math.max(50, Math.round(n * 1000)), WF_HUMAN_MAX_TTL_MS);
}

/** Class B slow_call auto-park threshold (ms). */
export const WF_AUTO_PARK_THRESHOLD_MS = 15_000;
/** Child run / delegate inline wait threshold before parking into hibernated `child_run` wait (ms). */
export const WF_CHILD_PARK_THRESHOLD_MS = 120_000;
/** Extra buffer added on top of a call's transport timeout for its durable `slow_call` hard ceiling (ms). */
export const WF_CALL_TIMER_CEILING_BUFFER_MS = 10_000;
/** Smallest non-bash per-call ceiling (sync custom webhook: 10 s + 10 s = 20 s); upper clamp for WF_AUTO_PARK_THRESHOLD_MS. */
export const WF_AUTO_PARK_MAX_THRESHOLD_MS = EGRESS_DEADLINES.webhookMs + WF_CALL_TIMER_CEILING_BUFFER_MS;
/** Hard durable ceiling for `wf.commit` R2/DO ref updates (ms). */
export const WF_COMMIT_CEILING_MS = EGRESS_DEADLINES.mediaMs + WF_CALL_TIMER_CEILING_BUFFER_MS;
/** Per-AgentDO cap on concurrent held in-memory `slow_call` executions (`B-B1`). */
export const WF_MAX_HELD_CALLS_PER_AGENT = 8;

// V2-L103. Only a live request can hold off the stalled-run watchdog. Forget it
// on settlement or eviction, and never treat a timed-out request as progress.
export class LongMcpCalls {
  private readonly pending = new Set<{ taskId: TaskId; runId: string; until: number }>();

  start(taskId: TaskId, runId: string, until: number): () => void {
    const call = { taskId, runId, until };
    this.pending.add(call);
    return () => { this.pending.delete(call); };
  }

  isWaiting(runId: string, now: number): boolean {
    for (const call of this.pending) if (call.runId === runId && now < call.until) return true;
    return false;
  }

  /** Release an idle VM. Pi keeps the running child and replays its result on wake. */
  shouldPark(call: CodemodeBarrierCallState): boolean {
    if (isClassAParkedCall(call)) return true;
    if (call.abortRequested || call.status !== "running" || call.now - call.startedAt < WF_AUTO_PARK_THRESHOLD_MS) return false;
    for (const pending of this.pending) if (pending.taskId === call.taskId && call.now < pending.until) return true;
    return false;
  }
}

function parseThresholdMsEnv(
  varName: string,
  raw: string | undefined,
  defaultMs: number,
  maxMs: number,
): number | null {
  if (raw === undefined) return defaultMs;
  const trimmed = raw.trim().toLowerCase();
  if (!trimmed) return defaultMs;
  if (trimmed === "0" || trimmed === "off" || trimmed === "false" || trimmed === "disabled") {
    return null;
  }
  if (!/^[1-9]\d*$/.test(trimmed)) {
    throw new Error(
      `Invalid ${varName}="${raw.slice(0, 64)}": expected a positive integer (ms), "0", "off", "false", "disabled", or unset`,
    );
  }
  const parsed = Number(trimmed);
  if (!Number.isSafeInteger(parsed) || parsed <= 0) {
    throw new Error(
      `Invalid ${varName}="${raw.slice(0, 64)}": expected a positive integer (ms), "0", "off", "false", "disabled", or unset`,
    );
  }
  return Math.min(parsed, maxMs);
}

/** Resolve the Class B `slow_call` auto-park threshold from Worker env (`null` = disabled; clamped to <= 20 s). */
export function resolveWfAutoParkThresholdMs(env?: { WF_AUTO_PARK_THRESHOLD_MS?: string }): number | null {
  return parseThresholdMsEnv(
    "WF_AUTO_PARK_THRESHOLD_MS",
    env?.WF_AUTO_PARK_THRESHOLD_MS,
    WF_AUTO_PARK_THRESHOLD_MS,
    WF_AUTO_PARK_MAX_THRESHOLD_MS,
  );
}

/** Resolve the `child_run` inline-wait threshold before parking (`null` = disabled). */
export function resolveWfChildParkThresholdMs(env?: { WF_CHILD_PARK_THRESHOLD_MS?: string }): number | null {
  return parseThresholdMsEnv(
    "WF_CHILD_PARK_THRESHOLD_MS",
    env?.WF_CHILD_PARK_THRESHOLD_MS,
    WF_CHILD_PARK_THRESHOLD_MS,
    WF_HUMAN_MAX_TTL_MS,
  );
}

/** True when a custom tool uses Class A parking (`async`, `client: true`, or WS tool with no `url`). */
export function isParkingCustomTool(spec: Pick<CustomToolSpec, "url" | "async" | "client">): boolean {
  return Boolean(spec.async || spec.client || !spec.url);
}

/**
 * Hard per-call ceiling (`transportTimeout + 10 s`) for slow-capable `wf.tool` calls, or `null`
 * when the call is not a Class B `slow_call` (Class A parks, child waits, or fast local builtins).
 */
export function slowCallCeilingMs(input: {
  toolName: string;
  extensionName?: string;
  mcpTimeoutMs?: number;
  customTool?: Pick<CustomToolSpec, "url" | "async" | "client">;
  args?: Record<string, unknown>;
}): number | null {
  const { toolName, extensionName, customTool, args } = input;
  if (toolName === "delegate" || toolName === "wait_agent" || toolName === "ask_human") {
    return null;
  }
  if (extensionName === "camelrun-custom" || customTool) {
    return customTool?.url && !isParkingCustomTool(customTool)
      ? EGRESS_DEADLINES.webhookMs + WF_CALL_TIMER_CEILING_BUFFER_MS
      : null;
  }
  if (extensionName === "camelrun-mcp") {
    return mcpCallTimeoutMs(args, input.mcpTimeoutMs) + WF_CALL_TIMER_CEILING_BUFFER_MS;
  }
  if (extensionName === "camelrun-browser") {
    return EGRESS_DEADLINES.mcpCallMs + WF_CALL_TIMER_CEILING_BUFFER_MS;
  }
  if (toolName === "web_fetch") {
    return EGRESS_DEADLINES.webFetchMs + WF_CALL_TIMER_CEILING_BUFFER_MS;
  }
  if (
    toolName === "web_search" ||
    toolName === "render_image" ||
    extensionName === "camelrun-images" ||
    extensionName === "camelrun-channel"
  ) {
    return EGRESS_DEADLINES.mediaMs + WF_CALL_TIMER_CEILING_BUFFER_MS;
  }
  if (toolName === "bash") {
    const rawTimeout = typeof args?.timeoutSeconds === "number"
      ? args.timeoutSeconds
      : typeof args?.timeout === "number"
        ? args.timeout
        : 60;
    const timeoutS = Number.isFinite(rawTimeout) && rawTimeout > 0 ? Math.min(Math.ceil(rawTimeout), 1170) : 60;
    return timeoutS * 1000 + WF_CALL_TIMER_CEILING_BUFFER_MS;
  }
  return null;
}

/**
 * Owner-declared idempotency check for `slow_call` and MCP Task cold-start recovery (`B-M1`).
 * Never trusts remote MCP `ToolAnnotations`; explicit `mutating` / `mutatingTools` always wins (fail closed).
 */
export function isOwnerIdempotentTool(
  toolName: string,
  cfg?: Pick<AgentConfig, "tools" | "mcpServers"> | null,
  opts?: { serverName?: string; remoteName?: string },
): boolean {
  if (!cfg) {
    return toolName === "web_fetch" || toolName === "web_search";
  }
  if (isOwnerMutatingTool(toolName, cfg)) {
    return false;
  }
  const custom = cfg.tools?.find((t) => t.name === toolName);
  if (custom) {
    return custom.mutating !== true && custom.idempotent === true;
  }
  if (cfg.mcpServers?.length) {
    for (const server of cfg.mcpServers) {
      if (opts?.serverName && server.name !== opts.serverName) continue;
      const prefix = `${server.name}__`;
      if (!opts?.serverName && !toolName.startsWith(prefix)) continue;
      const bare = opts?.remoteName ?? (toolName.startsWith(prefix) ? toolName.slice(prefix.length) : toolName);
      const matches = (list?: string[]): boolean =>
        Boolean(list?.length && (list.includes("*") || list.includes(toolName) || list.includes(bare)));
      if (matches(server.idempotentTools) || matches(server.readOnlyTools)) {
        return true;
      }
    }
  }
  return toolName === "web_fetch" || toolName === "web_search";
}

function hasTimeoutMessage(msg: string): boolean {
  const lower = msg.toLowerCase();
  return (
    lower.includes("request timed out") ||
    lower.includes("did not answer within") ||
    lower.includes("hard ceiling") ||
    lower.includes("exceeded call ceiling") ||
    lower.includes("timed out after")
  );
}

/** True when an error (or its causal chain) represents a transport/ceiling timeout rather than explicit stop/abort. */
export function isTransportTimeoutError(err: unknown): boolean {
  const seen = new Set<unknown>();
  let cur: unknown = err;
  for (let depth = 0; depth < 5 && cur && !seen.has(cur); depth++) {
    seen.add(cur);
    if (cur instanceof DeadlineError) return true;
    if (cur instanceof FetchError) {
      if (cur.kind === "timeout") return true;
      if (cur.kind === "aborted") {
        cur = cur.cause;
        continue;
      }
    }
    if (typeof DOMException !== "undefined" && cur instanceof DOMException && cur.name === "TimeoutError") {
      return true;
    }
    if (cur instanceof Error) {
      const code = (cur as { code?: unknown }).code;
      if (
        cur.name === "TimeoutError" ||
        cur.name === "DeadlineError" ||
        code === "tool_timeout" ||
        code === "ETIMEDOUT" ||
        code === "UND_ERR_CONNECT_TIMEOUT" ||
        code === "UND_ERR_HEADERS_TIMEOUT" ||
        code === "UND_ERR_BODY_TIMEOUT" ||
        code === -32001 ||
        code === "MCP error -32001"
      ) {
        return true;
      }
      if (cur.name !== "AbortError" && hasTimeoutMessage(cur.message)) {
        return true;
      }
      cur = (cur as { cause?: unknown }).cause;
      continue;
    }
    if (typeof cur === "object") {
      const rec = cur as { code?: unknown; kind?: unknown; cause?: unknown; error?: unknown };
      if (rec.code === "tool_timeout" || rec.code === -32001 || rec.kind === "timeout") {
        return true;
      }
      cur = rec.cause ?? rec.error;
      continue;
    }
    break;
  }
  return false;
}

export type ToolTimeoutErrorProps = {
  error: "tool_timeout";
  code: "tool_timeout";
  tool: string;
  callId: number;
  stepKey: string;
  elapsedMs: number;
  retryable: true;
  outcomeKnown: false;
};

/** Build the structured, JSON-serializable properties for a `tool_timeout` error (`B-M2`). */
export function buildToolTimeoutProperties(params: {
  tool: string;
  callId: number;
  stepKey: string;
  elapsedMs: number;
}): ToolTimeoutErrorProps {
  return {
    error: "tool_timeout",
    code: "tool_timeout",
    tool: params.tool,
    callId: params.callId,
    stepKey: params.stepKey,
    elapsedMs: Math.max(0, Math.round(params.elapsedMs)),
    retryable: true,
    outcomeKnown: false,
  };
}

/** Build a throwable Error carrying `tool_timeout` structured properties for workflow script catch/replay. */
export function buildToolTimeoutError(params: {
  tool: string;
  callId: number;
  stepKey: string;
  elapsedMs: number;
  message?: string;
}): Error & ToolTimeoutErrorProps {
  const props = buildToolTimeoutProperties(params);
  const msg = params.message ?? `Tool '${params.tool}' timed out after ${props.elapsedMs} ms (outcomeKnown: false)`;
  return Object.assign(new Error(msg), props);
}
