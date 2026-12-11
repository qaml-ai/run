// PiAgentEngine workflow steps: bash, setup and commit commands, registered tools.
// Moved verbatim from the PiAgentEngine class: each function takes the instance as `t` (see ./engine-context.ts).
import type { Engine } from "./engine-context.ts";
import type { WaitOutcome } from "../agent/workflow-waits.ts";
import { renewConcurrencySlotForCommand } from "./engine-billing.ts";
import type { TextContent } from "@earendil-works/pi-ai";
import { ROOT_CONVERSATION_ID, type TaskId, type ToolExecutionResult } from "@earendil-works/pi-durable";
import { CamelFsClient } from "../camelfs.ts";
import { openSecret, randomId, sealSecret, vaultKeys } from "../crypto.ts";
import { ApiError, type AgentConfig } from "../types.ts";
import { normalizeCheckpointRef } from "./workflow-guards.ts";
import { approvalListMatches } from "../lib/approval.ts";
import { API_ERROR_CODES, apiError, type ApiErrorCode } from "../lib/error-codes.ts";
import {
  clampMcpTaskPollIntervalMs,
  decideMcpTaskAugmentation,
  normalizeHumanWaitTtlMs,
  normalizeMcpTaskTtlMs,
  type WorkflowWaitKind,
} from "../lib/codemode-park-policy.ts";
import {
  cancelMcpTask,
  closeMcpSessionBestEffort,
  getMcpTask,
  invokeMcpToolTaskAugmented,
  makeMcpStructuredError,
  McpAuthExpiredError,
  McpHttpStatusError,
  McpInputRequired,
  McpJsonRpcError,
  validateMcpTaskInputRequests,
  type McpInputResponse,
} from "../lib/mcp-tasks.ts";
import { buildMcpTaskPrompt, buildTaskTerminalOutcome, type WorkflowMcpTaskMeta } from "../agent/workflow-mcp-tasks.ts";
import { signToolCallbackToken, toolCallbackUrl, type ToolApproval } from "../tool-identity.ts";
import { wrapCommittedStepResult } from "../workflows.ts";
import { asyncWebhookTimeoutMs, CALLBACK_TOKEN_GRACE_MS, CLIENT_TOOL_TIMEOUT_MS, WS_TOOL_CALL_TIMEOUT_MS } from "./custom-tool-parks.ts";
import { BG } from "./engine-shared.ts";
import { buildExecutionEnv, ensureExtensionsInstalled, ensureMcpExtensionReady, resolveEnabledTools } from "./engine-extensions.ts";
import { HumanInputSignal, type HumanInputRequiredEvent } from "./extensions.ts";
import { ChildRunSettled, DelegateSlotAvailable } from "./park-signals.ts";
import { callWebhookTool } from "./tool-guards.ts";

export type WorkflowPreWaitResult =
  | {
      action: "settled";
      outcome: WaitOutcome;
      deliverySeq?: number | null;
      deliveredAt?: number | null;
    }
  | {
      action: "reattach";
      waitId: string;
      expiresAt: number;
      prompt?: Record<string, unknown>;
      meta?: WorkflowToolParkPayload["meta"];
    }
  | {
      action: "proceed";
      socketId?: string | null;
    };

export interface WorkflowToolInteractiveOptions {
  workflowId?: string;
  allowInteractivePark?: boolean;
  approvedBypass?: boolean;
  mcpResume?: { checkpoint: Record<string, unknown>; signal: Record<string, unknown> };
  effectiveMutating?: boolean;
  beforeMutatingToolExec?: () => void;
  asyncWebhook?: {
    prePost(params: { waitId: string; toolName: string; expiresAt: number }): Promise<WorkflowPreWaitResult>;
    settleInline(params: {
      waitId: string;
      value: unknown;
    }):
      | { raced: true; outcome: WaitOutcome; deliverySeq?: number | null; deliveredAt?: number | null }
      | { raced: false; value: unknown; deliverySeq?: number; deliveredAt?: number };
    abortPrePost(waitId: string): void;
  };
  wsTool?: {
    preDispatch(params: {
      waitId: string;
      toolName: string;
      args: Record<string, unknown>;
      expiresAt: number;
    }): WorkflowPreWaitResult;
    abortPreDispatch(waitId: string): void;
  };
  reserveMcpTaskSlot?: () => () => void;
  ambiguousMcpCreate?: boolean;
  beginMcpTaskCreate?: () => void;
  clearMcpTaskCreate?: () => void;
  failMcpTaskCreate?: (err: unknown) => unknown;
  persistMcpTaskWait?: (req: WorkflowToolParkPayload) => { persisted: boolean; queuedOutbox: boolean };
}

export interface WorkflowToolParkPayload {
  waitId: string;
  kind: WorkflowWaitKind;
  source: "ask_human" | "approval" | "signed_mcp" | "client_tool" | "ws_tool" | "webhook_callback" | "mcp_task";
  toolName: string;
  prompt?: Record<string, unknown>;
  expiresAt: number;
  nextPollAt?: number | null;
  emitInputRequiredOutbox?: boolean;
  releaseSlot?: () => void;
  meta: {
    source: "ask_human" | "approval" | "signed_mcp" | "client_tool" | "ws_tool" | "webhook_callback" | "mcp_task";
    mcpCheckpoint?: Record<string, unknown>;
    mcpInput?: Record<string, unknown>;
    mcpTask?: WorkflowMcpTaskMeta;
    socket?: string;
    tool?: string;
  };
}

/** Control-flow error thrown by `executeRegisteredTool` when a background workflow must park for Class A input. */
export class WorkflowToolParkRequest extends Error {
  readonly request: WorkflowToolParkPayload;
  constructor(request: WorkflowToolParkPayload) {
    super(`Workflow tool '${request.toolName}' requires interactive wait '${request.waitId}'`);
    this.name = "WorkflowToolParkRequest";
    this.request = request;
  }
}

export function isWorkflowToolParkRequest(err: unknown): err is WorkflowToolParkRequest {
  return err instanceof WorkflowToolParkRequest;
}

/** Signal types a workflow tool step (`executeRegisteredTool`) can wait on without human or client interaction. */
const WORKFLOW_WAITABLE_SIGNALS = new Set<string>([ChildRunSettled.name, DelegateSlotAvailable.name]);
const MAX_STANDALONE_PARKS = 4;
const MAX_STANDALONE_SIGNAL_BUFFER = 1024;
const MAX_TIMER_MS = 2_147_483_647;

type StandaloneSignalState = { kind: "value"; value: unknown } | { kind: "expired" };

interface StandalonePark {
  kind: "sleep";
  checkpoint?: unknown;
  until?: number;
  signals?: Array<{ signal: string; key: string }>;
}

function isWorkflowWaitablePark(out: unknown): out is StandalonePark {
  if (!out || typeof out !== "object" || (out as { kind?: unknown }).kind !== "sleep") return false;
  const signals = (out as { signals?: unknown }).signals;
  if (!Array.isArray(signals) || signals.length === 0) return false;
  return signals.every(
    (s) =>
      s &&
      typeof s === "object" &&
      typeof (s as { signal?: unknown }).signal === "string" &&
      typeof (s as { key?: unknown }).key === "string" &&
      WORKFLOW_WAITABLE_SIGNALS.has((s as { signal: string }).signal),
  );
}

/**
 * Delivers a signal to a standalone workflow tool call (`executeRegisteredTool`, taskId = 0). Buffers the value when
 * it arrives before the tool returns its `{ kind: "sleep" }` park (e.g. a fast child run finishing mid-call).
 */
export function deliverStandaloneSignal(
  t: Engine,
  signalName: string,
  key: string,
  value: unknown,
): "delivered" | "duplicate" {
  const mapKey = `${signalName}\0${key}`;
  let slot = t.standaloneSignals.get(mapKey);
  if (slot && slot.value !== undefined) return "duplicate";
  if (slot && slot.waiters.size > 0) {
    const waiters = [...slot.waiters];
    slot.waiters.clear();
    // All active waiters receive the value now; remove the entry so an in-isolate retry never reads a stale signal.
    t.standaloneSignals.delete(mapKey);
    for (const wake of waiters) wake(value);
    return "delivered";
  }
  if (!slot) {
    slot = { waiters: new Set() };
    t.standaloneSignals.set(mapKey, slot);
  }
  slot.value = value;
  if (t.standaloneSignals.size > MAX_STANDALONE_SIGNAL_BUFFER) {
    for (const [k, entry] of t.standaloneSignals) {
      if (entry.waiters.size === 0) {
        t.standaloneSignals.delete(k);
        if (t.standaloneSignals.size <= MAX_STANDALONE_SIGNAL_BUFFER) break;
      }
    }
  }
  return "delivered";
}

function waitForStandaloneSignals(
  t: Engine,
  signals: ReadonlyArray<{ signal: string; key: string }>,
  timeoutMs: number,
  abortSignal?: AbortSignal,
): Promise<{ mapKey: string; state: StandaloneSignalState; aborted?: boolean }> {
  if (abortSignal?.aborted) {
    return Promise.resolve({
      mapKey: `${signals[0]!.signal}\0${signals[0]!.key}`,
      state: { kind: "expired" },
      aborted: true,
    });
  }
  for (const s of signals) {
    const mapKey = `${s.signal}\0${s.key}`;
    const existing = t.standaloneSignals.get(mapKey);
    if (existing && existing.value !== undefined) {
      const value = existing.value;
      // Consume buffered early delivery so a later retry with the same key never sees stale state.
      if (existing.waiters.size === 0) {
        t.standaloneSignals.delete(mapKey);
      } else {
        existing.value = undefined;
      }
      return Promise.resolve({ mapKey, state: { kind: "value", value } });
    }
  }
  const firstKey = `${signals[0]!.signal}\0${signals[0]!.key}`;
  if (timeoutMs <= 0) {
    return Promise.resolve({ mapKey: firstKey, state: { kind: "expired" } });
  }
  return new Promise((resolve) => {
    const cleanups: Array<() => void> = [];
    let settled = false;
    const finish = (mapKey: string, state: StandaloneSignalState, aborted?: boolean) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (abortSignal && onAbort) abortSignal.removeEventListener("abort", onAbort);
      for (const cleanup of cleanups) cleanup();
      resolve({ mapKey, state, ...(aborted ? { aborted: true } : {}) });
    };
    const onAbort = abortSignal
      ? () => finish(firstKey, { kind: "expired" }, true)
      : undefined;
    if (abortSignal && onAbort) abortSignal.addEventListener("abort", onAbort, { once: true });
    const timer = setTimeout(() => finish(firstKey, { kind: "expired" }), Math.min(timeoutMs, MAX_TIMER_MS));
    for (const s of signals) {
      const mapKey = `${s.signal}\0${s.key}`;
      let slot = t.standaloneSignals.get(mapKey);
      if (!slot) {
        slot = { waiters: new Set() };
        t.standaloneSignals.set(mapKey, slot);
      }
      const onValue = (value: unknown) => finish(mapKey, { kind: "value", value });
      slot.waiters.add(onValue);
      cleanups.push(() => {
        slot!.waiters.delete(onValue);
        if (slot!.waiters.size === 0 && slot!.value === undefined) {
          t.standaloneSignals.delete(mapKey);
        }
      });
    }
  });
}

export async function executeBashStep(t: Engine, command: string, opts?: Record<string, unknown>): Promise<{ exitCode: number; stdout: string; stderr: string; commit?: string; billableMs?: number }> {
  const cfg = t.host.getConfig();
  if (!(cfg.builtins ?? []).includes("bash")) {
    throw new ApiError(403, "tool_not_enabled", "Tool 'bash' is not enabled on this agent");
  }
  return runSandboxCommand(t, cfg, command, opts);
}

/**
 * A command the platform runs in the agent's sandbox to prepare its workspace (a Managed Agents session's GitHub
 * clone, `AgentDO.runWorkspaceSetup`): the same VM, policy, billing and workspace commit as a bash call, whatever
 * tools the agent has, and not part of its conversation.
 */
export async function executeSetupCommand(t: Engine, command: string, timeoutSeconds: number): Promise<{ exitCode: number; stdout: string; stderr: string; billableMs?: number }> {
  // During a run (native `githubRepos`), its concurrency lease must outlive the step; outside one this is a no-op.
  renewConcurrencySlotForCommand(t, timeoutSeconds);
  return runSandboxCommand(t, t.host.getConfig(), command, { timeoutSeconds });
}

export async function runSandboxCommand(t: Engine, cfg: AgentConfig, command: string, opts?: Record<string, unknown>): Promise<{ exitCode: number; stdout: string; stderr: string; commit?: string; billableMs?: number }> {
  const { isByok, model } = await t.assertVmComputeCredits(cfg);
  const pendingSettlements: Promise<void>[] = [];
  let recordedBillableMs = 0;
  const execEnv = buildExecutionEnv(t, {
    standaloneByok: isByok,
    standaloneModel: model,
    onStandaloneSettlement: (p) => pendingSettlements.push(p),
    onBillableMs: (ms) => {
      recordedBillableMs += ms;
    },
  });
  const timeoutSeconds =
    typeof opts?.timeoutSeconds === "number" && opts.timeoutSeconds > 0
      ? opts.timeoutSeconds
      : 60;
  let stdout = "";
  let stderr = "";
  try {
    const res = await execEnv.exec(
      command,
      {
        timeout: timeoutSeconds,
        ...(typeof opts?.cwd === "string" ? { cwd: opts.cwd } : {}),
        onOutput: (chunk, _ctx, meta) => {
          if (meta?.stream === "stderr") stderr += chunk;
          else stdout += chunk;
        },
      },
      BG,
    );
    if (!res.ok) {
      throw new Error(res.error.message || "Bash command failed");
    }
    return {
      exitCode: res.value.exitCode,
      stdout,
      stderr,
      ...(recordedBillableMs > 0 ? { billableMs: recordedBillableMs } : {}),
    };
  } finally {
    if (pendingSettlements.length > 0) {
      await Promise.all(pendingSettlements);
    }
  }
}

export async function executeCommitStep(t: Engine, message: string): Promise<{ ref: string; commit: string }> {
  const checkpointRef = normalizeCheckpointRef(message);
  const cfg = t.host.getConfig();
  const { lineage, branch } = await t.host.ensureAgentRepository();
  const cfs = new CamelFsClient(t.host.env, cfg.tenantId);
  const refsRes = await cfs.listRefs(lineage, branch);
  const head = refsRes.refs.find((r) => r.name === branch) ?? refsRes.refs[0];
  if (!head) {
    throw new Error(`Branch '${branch}' not found`);
  }
  return cfs.updateRef(lineage, {
    ref: checkpointRef,
    commit: head.commit,
    holder: cfg.id,
  });
}

export async function executeRegisteredTool(
  t: Engine,
  toolName: string,
  args: Record<string, unknown>,
  callId = randomId("tool", 6),
  insideActiveRun = false,
  abortSignal?: AbortSignal,
  workflowInteractive?: WorkflowToolInteractiveOptions,
): Promise<unknown> {
  const cfg = t.host.getConfig();
  await ensureExtensionsInstalled(t, cfg);
  if ((cfg.mcpServers?.length ?? 0) > 0) {
    await ensureMcpExtensionReady(t, cfg);
  }
  const snap = t.registry.snapshot();
  const enabled = resolveEnabledTools(t, cfg);
  const entry = enabled.find((t) => t.tool.name === toolName);
  if (!entry) {
    const existsInRegistry = [...snap.tools()].some((t) => t.tool.name === toolName);
    if (existsInRegistry) {
      throw new ApiError(403, "tool_not_enabled", `Tool '${toolName}' is not enabled on this agent`);
    }
    throw new ApiError(404, "unknown_tool", `Tool '${toolName}' is not registered on this agent`);
  }
  const customSpec = cfg.tools?.find((t) => t.name === toolName);
  const unwrapSettledOutcome = (
    outcome: WaitOutcome,
    delivery?: { deliverySeq?: number | null; deliveredAt?: number | null },
  ): unknown => {
    const hasDelivery =
      typeof delivery?.deliverySeq === "number" && typeof delivery?.deliveredAt === "number";
    if (outcome.kind === "value") {
      return wrapCommittedStepResult(
        outcome.value,
        hasDelivery
          ? { deliverySeq: delivery!.deliverySeq!, deliveredAt: delivery!.deliveredAt! }
          : undefined,
      );
    }
    if (outcome.kind === "cancelled") throw apiError("workflow_stopped", outcome.message);
    if (outcome.kind === "error") {
      if (hasDelivery) {
        return wrapCommittedStepResult(null, {
          deliverySeq: delivery!.deliverySeq!,
          deliveredAt: delivery!.deliveredAt!,
          outcome: {
            ok: false,
            message: outcome.message,
            properties: { ...(outcome.properties ?? {}), code: outcome.code },
          },
          errorCode: outcome.code,
        });
      }
      const info = (API_ERROR_CODES as Record<string, { status: number }>)[outcome.code as ApiErrorCode];
      throw Object.assign(
        new ApiError(info?.status ?? 409, outcome.code, outcome.message),
        outcome.properties ?? {},
      );
    }
    throw new Error(`Unexpected settled wait outcome kind '${outcome.kind}'`);
  };

  if (toolName === "ask_human") {
    if (!workflowInteractive?.allowInteractivePark) {
      throw new ApiError(409, "tool_requires_input", `Tool '${toolName}' requires interactive input`);
    }
    const question = typeof args.question === "string" ? args.question.trim() : "";
    if (!question) {
      throw new ApiError(400, "invalid_request", "Tool 'ask_human' requires a non-empty `question` string");
    }
    const ttlMs = normalizeHumanWaitTtlMs(args.timeoutSeconds ?? args.ttlSeconds);
    throw new WorkflowToolParkRequest({
      waitId: `inp_${randomId("h", 8)}`,
      kind: "human",
      source: "ask_human",
      toolName: "ask_human",
      prompt: {
        question,
        ...(args.options !== undefined ? { options: args.options } : {}),
        args,
      },
      expiresAt: Date.now() + ttlMs,
      meta: { source: "ask_human" },
    });
  }
  const requiresApproval =
    customSpec?.client && !customSpec.url
      ? Boolean(customSpec.requiresApproval)
      : Boolean(customSpec?.requiresApproval) || approvalListMatches(cfg.approvalRequired, toolName);
  if (!workflowInteractive?.approvedBypass && requiresApproval) {
    if (!workflowInteractive?.allowInteractivePark) {
      throw new ApiError(409, "tool_requires_input", `Tool '${toolName}' requires interactive approval`);
    }
    throw new WorkflowToolParkRequest({
      waitId: `inp_${randomId("a", 8)}`,
      kind: "approval",
      source: "approval",
      toolName,
      prompt: {
        tool: toolName,
        args,
        message: `Approve execution of tool '${toolName}'?`,
      },
      expiresAt: Date.now() + normalizeHumanWaitTtlMs(undefined),
      meta: { source: "approval" },
    });
  }
  if (customSpec && !customSpec.url) {
    if (!workflowInteractive?.allowInteractivePark) {
      throw new ApiError(409, "tool_requires_input", `Tool '${toolName}' is executed by the client and cannot be invoked directly`);
    }
    if (t.host.hasWebSocketTool(toolName) && workflowInteractive.wsTool) {
      const waitId = `wst_${randomId("w", 8)}`;
      const expiresAt = Date.now() + WS_TOOL_CALL_TIMEOUT_MS;
      const pre = workflowInteractive.wsTool.preDispatch({
        waitId,
        toolName,
        args,
        expiresAt,
      });
      if (pre.action === "settled") {
        return unwrapSettledOutcome(pre.outcome, pre);
      }
      if (pre.action === "reattach") {
        throw new WorkflowToolParkRequest({
          waitId: pre.waitId,
          kind: "client_tool",
          source: "ws_tool",
          toolName,
          prompt: pre.prompt ?? { clientTool: true, wsTool: true, tool: toolName, args },
          expiresAt: pre.expiresAt,
          emitInputRequiredOutbox: false,
          meta: pre.meta ?? { source: "ws_tool", tool: toolName },
        });
      }
      try {
        t.host.dispatchWebSocketTool(toolName, args, waitId, () => {});
      } catch (err) {
        workflowInteractive.wsTool.abortPreDispatch(waitId);
        throw err;
      }
      throw new WorkflowToolParkRequest({
        waitId,
        kind: "client_tool",
        source: "ws_tool",
        toolName,
        prompt: { clientTool: true, wsTool: true, tool: toolName, args },
        expiresAt,
        emitInputRequiredOutbox: false,
        meta: {
          source: "ws_tool",
          tool: toolName,
          ...(pre.socketId ? { socket: pre.socketId } : {}),
        },
      });
    }
    if (customSpec.client) {
      throw new WorkflowToolParkRequest({
        waitId: `inp_${randomId("c", 8)}`,
        kind: "client_tool",
        source: "client_tool",
        toolName,
        prompt: { clientTool: true, tool: toolName, args },
        expiresAt: Date.now() + CLIENT_TOOL_TIMEOUT_MS,
        emitInputRequiredOutbox: true,
        meta: { source: "client_tool" },
      });
    }
    throw new Error(
      `Tool '${toolName}' has no webhook url and no connected WebSocket client registered it`,
    );
  }
  if (customSpec?.url && customSpec.async && workflowInteractive?.allowInteractivePark && workflowInteractive.asyncWebhook) {
    const until = Date.now() + asyncWebhookTimeoutMs(customSpec);
    const waitId = `whc_${randomId("w", 8)}`;
    const runId = workflowInteractive.workflowId || callId;
    const callback = {
      url: toolCallbackUrl(t.host.env, waitId),
      token: await signToolCallbackToken(t.host.env, cfg, { runId, callId: waitId }, until + CALLBACK_TOKEN_GRACE_MS),
      expiresAt: until,
      method: "POST",
    };
    const pre = await workflowInteractive.asyncWebhook.prePost({ waitId, toolName, expiresAt: until });
    if (pre.action === "settled") {
      return unwrapSettledOutcome(pre.outcome, pre);
    }
    if (pre.action === "reattach") {
      throw new WorkflowToolParkRequest({
        waitId: pre.waitId,
        kind: "webhook_callback",
        source: "webhook_callback",
        toolName,
        prompt: pre.prompt ?? { webhook: true, tool: toolName },
        expiresAt: pre.expiresAt,
        emitInputRequiredOutbox: false,
        meta: pre.meta ?? { source: "webhook_callback" },
      });
    }
    const webhookPayload = {
      callId: waitId,
      agentId: cfg.id,
      runId,
      name: customSpec.name,
      args: args ?? {},
      callback,
    };
    const webhookCtx = { env: t.host.env, tenantId: cfg.tenantId, agentId: cfg.id, runId, signal: abortSignal };
    let response: { status: number; ok: boolean; text: string };
    try {
      response = await callWebhookTool(customSpec, webhookPayload, webhookCtx);
    } catch (err) {
      workflowInteractive.asyncWebhook.abortPrePost(waitId);
      throw err;
    }
    if (response.status === 202) {
      throw new WorkflowToolParkRequest({
        waitId,
        kind: "webhook_callback",
        source: "webhook_callback",
        toolName,
        prompt: { webhook: true, tool: toolName },
        expiresAt: until,
        emitInputRequiredOutbox: false,
        meta: { source: "webhook_callback" },
      });
    }
    if (!response.ok) {
      workflowInteractive.asyncWebhook.abortPrePost(waitId);
      throw new Error(`Webhook tool '${toolName}' returned HTTP ${response.status}: ${response.text}`);
    }
    let value: unknown = response.text;
    try {
      value = JSON.parse(response.text);
    } catch {
      // plain text is a result too
    }
    const settled = workflowInteractive.asyncWebhook.settleInline({ waitId, value });
    if (settled.raced) {
      return unwrapSettledOutcome(settled.outcome, settled);
    }
    return wrapCommittedStepResult(
      settled.value,
      settled.deliverySeq !== undefined && settled.deliveredAt !== undefined
        ? { deliverySeq: settled.deliverySeq, deliveredAt: settled.deliveredAt }
        : undefined,
    );
  }
  const mcpMeta = t.mcpToolMeta.get(toolName);
  if (mcpMeta) {
    const decision = decideMcpTaskAugmentation({
      serverSupportsTasks: mcpMeta.serverSupportsTasks,
      toolTaskSupport: mcpMeta.toolTaskSupport,
      callerCanPark: Boolean(workflowInteractive?.allowInteractivePark),
    });
    if (decision.mode === "reject_unsupported") {
      throw apiError(decision.code, decision.message);
    }
    if (decision.mode === "task_augmented") {
      let approval: ToolApproval | undefined;
      let mcpInput: McpInputResponse | undefined;
      if (workflowInteractive?.mcpResume) {
        const cp = workflowInteractive.mcpResume.checkpoint;
        const val = workflowInteractive.mcpResume.signal;
        if (cp.mode === "approval") {
          approval = {
            input: String(cp.inputId ?? ""),
            by: { id: typeof val.actor === "string" ? val.actor : cfg.id },
            at: typeof val.at === "number" ? val.at : Date.now(),
          };
        } else if (typeof cp.key === "string") {
          const requestState =
            typeof cp.sealedState === "string"
              ? await openSecret(cp.sealedState, vaultKeys(t.host.env))
              : undefined;
          const action: "accept" | "decline" =
            val.action === "decline" || val.approved === false ? "decline" : "accept";
          mcpInput = {
            key: cp.key,
            ...(requestState !== undefined ? { requestState } : {}),
            response: {
              action,
              ...(val.content !== undefined
                ? { content: val.content }
                : val.answer !== undefined
                  ? { content: val.answer }
                  : {}),
            },
          };
        }
      }

      if (workflowInteractive?.ambiguousMcpCreate) {
        const ownerMarkedSafe =
          !workflowInteractive.effectiveMutating &&
          (Boolean(mcpMeta.server.idempotentTools?.includes(mcpMeta.remoteName)) ||
            Boolean(mcpMeta.server.readOnlyTools?.includes(mcpMeta.remoteName)));
        if (!ownerMarkedSafe) {
          throw makeMcpStructuredError(
            "workflow_step_interrupted",
            `MCP task creation for tool '${toolName}' was interrupted before a taskId was recorded; outcome is unknown (outcomeKnown: false)`,
            {
              error: "workflow_step_interrupted",
              code: "workflow_step_interrupted",
              tool: toolName,
              outcomeKnown: false,
            },
          );
        }
      }

      const releaseSlot = workflowInteractive?.reserveMcpTaskSlot?.();
      let parkHandedOff = false;
      workflowInteractive?.beginMcpTaskCreate?.();
      try {
        const outcome = await invokeMcpToolTaskAugmented(
          mcpMeta,
          args,
          {
            env: t.host.env,
            agent: cfg,
            call: { runId: `wf_${callId}`, callId, ...(approval ? { approval } : {}) },
            onCredentialsDropped: (event) => {
              t.host.recordAndBroadcastEvent(null, "run_warning", {
                code: "mcp_redirect_credentials_dropped",
                servers: [event.server],
                message:
                  `MCP server '${event.server}' redirected from ${event.fromOrigin} to ${event.toOrigin}; ` +
                  `its credentials (${event.headers.join(", ")}) were not sent there. Set the server's URL to the new endpoint.`,
              });
            },
          },
          abortSignal,
          mcpInput,
        );
        if (outcome.kind === "result") {
          workflowInteractive?.clearMcpTaskCreate?.();
          return outcome.value;
        }
        let { task, sessionId } = outcome;
        const { protocolVersion } = outcome;
        if (
          (task.status === "completed" && !task.result) ||
          (task.status === "failed" && !task.error) ||
          (task.status === "input_required" && !task.inputRequests)
        ) {
          const fetched = await getMcpTask(
            mcpMeta.server,
            {
              taskId: task.taskId,
              protocolVersion,
              ...(sessionId ? { sessionId } : {}),
            },
            { env: t.host.env, agent: cfg },
            abortSignal,
          );
          task = fetched.task;
          sessionId = fetched.sessionId ?? sessionId;
          if (task.status === "completed" || task.status === "failed" || task.status === "cancelled") {
            void closeMcpSessionBestEffort(mcpMeta.server, sessionId, protocolVersion, {
              env: t.host.env,
              agent: cfg,
            });
          }
        }
        if (task.status === "completed" || task.status === "failed" || task.status === "cancelled") {
          workflowInteractive?.clearMcpTaskCreate?.();
          const term = buildTaskTerminalOutcome(task, toolName);
          if (term.kind === "value") return term.value;
          if (term.kind === "error") {
            throw makeMcpStructuredError(
              term.code as Parameters<typeof apiError>[0],
              term.message,
              term.properties ?? {},
            );
          }
        }

        const now = Date.now();
        const pollIntervalMs = clampMcpTaskPollIntervalMs(task.pollIntervalMs);
        const ttlMs = normalizeMcpTaskTtlMs(task.ttlMs);
        const expiresAt = now + ttlMs;
        const baseTaskMeta: WorkflowMcpTaskMeta = {
          serverName: mcpMeta.server.name,
          serverUrl: mcpMeta.server.url,
          remoteName: mcpMeta.remoteName,
          taskId: task.taskId,
          protocolVersion,
          ...(sessionId ? { sessionId } : {}),
          status: task.status === "input_required" ? "input_required" : "working",
          ...(task.statusMessage ? { statusMessage: task.statusMessage } : {}),
          pollIntervalMs,
          ttlMs,
          ...(task.createdAt ? { createdAt: task.createdAt } : {}),
          ...(task.lastUpdatedAt ? { lastUpdatedAt: task.lastUpdatedAt } : {}),
          answeredInputKeys: [],
          consecutivePollErrors: 0,
        };

        let parkPayload: WorkflowToolParkPayload;
        if (task.status === "input_required") {
          const validated = validateMcpTaskInputRequests(task.inputRequests);
          if (!validated.ok) {
            workflowInteractive?.clearMcpTaskCreate?.();
            t.host.ctx.waitUntil(
              cancelMcpTask(
                mcpMeta.server,
                {
                  taskId: task.taskId,
                  protocolVersion,
                  ...(sessionId ? { sessionId } : {}),
                },
                { env: t.host.env, agent: cfg },
              ).catch(() => {}),
            );
            throw makeMcpStructuredError(
              "mcp_task_input_unsupported",
              validated.reason,
              {
                error: "mcp_task_input_unsupported",
                code: "mcp_task_input_unsupported",
                tool: toolName,
                taskId: task.taskId,
              },
            );
          }
          const first = validated.entries[0]!;
          const { prompt, mode } = buildMcpTaskPrompt(toolName, task.taskId, first.key, first.input);
          parkPayload = {
            waitId: `inp_${randomId("mt", 8)}`,
            kind: "mcp_task",
            source: "mcp_task",
            toolName,
            prompt,
            expiresAt,
            nextPollAt: null,
            emitInputRequiredOutbox: true,
            meta: {
              source: "mcp_task",
              mcpTask: {
                ...baseTaskMeta,
                status: "input_required",
                pendingInputKey: first.key,
                pendingInputMode: mode,
              },
            },
          };
        } else {
          parkPayload = {
            waitId: `inp_${randomId("mt", 8)}`,
            kind: "mcp_task",
            source: "mcp_task",
            toolName,
            expiresAt,
            nextPollAt: now + pollIntervalMs,
            emitInputRequiredOutbox: false,
            meta: {
              source: "mcp_task",
              mcpTask: baseTaskMeta,
            },
          };
        }

        if (workflowInteractive?.persistMcpTaskWait) {
          let persistedRes: { persisted: boolean; queuedOutbox: boolean };
          try {
            persistedRes = workflowInteractive.persistMcpTaskWait(parkPayload);
          } catch (persistErr) {
            t.host.ctx.waitUntil(
              cancelMcpTask(
                mcpMeta.server,
                {
                  taskId: task.taskId,
                  protocolVersion,
                  ...(sessionId ? { sessionId } : {}),
                },
                { env: t.host.env, agent: cfg },
              ).catch(() => {}),
            );
            workflowInteractive.clearMcpTaskCreate?.();
            throw persistErr;
          }
          if (!persistedRes.persisted) {
            t.host.ctx.waitUntil(
              cancelMcpTask(
                mcpMeta.server,
                {
                  taskId: task.taskId,
                  protocolVersion,
                  ...(sessionId ? { sessionId } : {}),
                },
                { env: t.host.env, agent: cfg },
              ).catch(() => {}),
            );
            workflowInteractive.clearMcpTaskCreate?.();
            throw apiError("workflow_stopped", "Workflow attempt was superseded before MCP task could be persisted");
          }
          parkHandedOff = true;
          releaseSlot?.();
          throw new WorkflowToolParkRequest({
            ...parkPayload,
            emitInputRequiredOutbox: false,
          });
        }

        parkHandedOff = true;
        throw new WorkflowToolParkRequest({
          ...parkPayload,
          releaseSlot,
        });
      } catch (err) {
        if (err instanceof WorkflowToolParkRequest) {
          throw err;
        }
        if (err instanceof McpInputRequired) {
          workflowInteractive?.clearMcpTaskCreate?.();
          const inputId = `inp_${randomId("mcp", 8)}`;
          const expiresAt = Date.now() + normalizeHumanWaitTtlMs(undefined);
          const elicitation = err.input.method === "elicitation/create" ? err.input.params : undefined;
          const isApproval = !elicitation;
          if (isApproval && approval) {
            throw new Error(`MCP tool '${toolName}' requested approval again`);
          }
          const sealedState =
            !isApproval && err.requestState !== undefined
              ? await sealSecret(err.requestState, vaultKeys(t.host.env))
              : undefined;
          const mode = elicitation ? elicitation.mode : "approval";
          throw new WorkflowToolParkRequest({
            waitId: inputId,
            kind: isApproval ? "approval" : "human",
            source: "signed_mcp",
            toolName,
            prompt: isApproval
              ? { tool: toolName, args, message: `Approve execution of tool '${toolName}'?` }
              : { tool: toolName, question: elicitation.message, elicitation },
            expiresAt,
            meta: {
              source: "signed_mcp",
              mcpCheckpoint: {
                inputId,
                mode,
                ...(!isApproval ? { key: err.key } : {}),
                ...(sealedState !== undefined ? { sealedState } : {}),
              },
              mcpInput: { mode, ...(!isApproval ? { key: err.key } : {}), url: mcpMeta.server.url },
            },
          });
        }
        if (
          err instanceof McpJsonRpcError ||
          (err instanceof McpHttpStatusError &&
            err.status >= 400 &&
            err.status < 500 &&
            err.status !== 408 &&
            err.status !== 429) ||
          err instanceof McpAuthExpiredError ||
          (err instanceof ApiError &&
            (err.code === "mcp_task_protocol_error" ||
              err.code === "mcp_auth_expired" ||
              err.code === "invalid_webhook_url" ||
              err.code === "invalid_tool_auth" ||
              err.code.startsWith("tool_header_") ||
              err.code.startsWith("mcp_oauth_") ||
              err.code === "mcp_authentication_failed_error" ||
              err.code === "mcp_connection_failed_error" ||
              err.code === "mcp_redirect_credentials_dropped"))
        ) {
          workflowInteractive?.clearMcpTaskCreate?.();
        } else if (!abortSignal?.aborted && workflowInteractive?.failMcpTaskCreate) {
          const committed = workflowInteractive.failMcpTaskCreate(err);
          if (committed !== undefined) return committed;
        }
        throw err;
      } finally {
        if (!parkHandedOff) releaseSlot?.();
      }
    }
  }
  const vmBilling = toolName === "bash" ? await t.assertVmComputeCredits(cfg) : undefined;
  const pendingSettlements: Promise<void>[] = [];
  const execEnv = buildExecutionEnv(t, {
    standaloneByok: vmBilling?.isByok,
    standaloneModel: vmBilling?.model,
    onStandaloneSettlement: (p) => pendingSettlements.push(p),
  });
  const memos = new Map<string, unknown>();
  const signals = new Map<string, StandaloneSignalState>();
  let wake: { reason: "woken" | "expired" } | undefined;
  let checkpoint: unknown;
  if (workflowInteractive?.mcpResume) {
    checkpoint = workflowInteractive.mcpResume.checkpoint;
    wake = { reason: "woken" };
    const cpInputId =
      checkpoint && typeof checkpoint === "object"
        ? (checkpoint as Record<string, unknown>).inputId
        : undefined;
    if (typeof cpInputId === "string" && cpInputId) {
      signals.set(`${HumanInputSignal.name}\0${cpInputId}`, {
        kind: "value",
        value: workflowInteractive.mcpResume.signal,
      });
    }
  }
  const captured: { ev?: HumanInputRequiredEvent } = {};
  const takeCaptured = () => {
    const ev = captured.ev;
    captured.ev = undefined;
    return ev;
  };
  t.standaloneInputCaptures.set(callId, (ev) => {
    captured.ev = ev;
  });
  const fakeApi = {
    callId,
    conversationId: ROOT_CONVERSATION_ID,
    taskId: 0 as TaskId,
    env: execEnv,
    now: () => Date.now(),
    get wake() {
      return wake;
    },
    get checkpoint() {
      return checkpoint;
    },
    // pi-durable's `api.memo` has two overloads: 2-arg get `(key, ctx)` and 3-arg set-if-absent `(key, value, ctx)`.
    // Returning arg 2 unconditionally broke 2-arg getters by handing `ctx` (`BG`) back as the memoized value.
    memo: async <T>(key: string, ...rest: unknown[]): Promise<T | undefined> => {
      if (rest.length >= 2) {
        if (!memos.has(key)) memos.set(key, rest[0]);
      }
      return memos.get(key) as T | undefined;
    },
    readSignal: async (token: { name: string }, key: string) => signals.get(`${token.name}\0${key}`),
    snapshot: async () => undefined,
  };
  try {
    let out: unknown;
    for (let parkCount = 0; ; parkCount++) {
      captured.ev = undefined;
      if (parkCount === 0) {
        workflowInteractive?.beforeMutatingToolExec?.();
      }
      out = await t.standaloneTool.run(!insideActiveRun, () => entry.tool.execute(args as never, fakeApi as never, BG));
      if (!out || typeof out !== "object" || !("kind" in out) || (out.kind !== "sleep" && out.kind !== "wait")) {
        break;
      }
      const ev = takeCaptured();
      if (ev && workflowInteractive?.allowInteractivePark) {
        const rawCp = (out as { checkpoint?: unknown }).checkpoint;
        throw new WorkflowToolParkRequest({
          waitId: ev.inputId,
          kind: ev.kind === "approval" ? "approval" : "human",
          source: "signed_mcp",
          toolName,
          prompt: ev.prompt,
          expiresAt: ev.expiresAt ?? Date.now() + normalizeHumanWaitTtlMs(undefined),
          meta: {
            source: "signed_mcp",
            ...(rawCp && typeof rawCp === "object" ? { mcpCheckpoint: rawCp as Record<string, unknown> } : {}),
            ...(ev.mcpInput ? { mcpInput: ev.mcpInput } : {}),
          },
        });
      }
      if (!isWorkflowWaitablePark(out)) {
        throw new ApiError(409, "tool_requires_input", `Tool '${toolName}' requires interactive input`);
      }
      if (parkCount >= MAX_STANDALONE_PARKS) {
        throw new Error(`Tool '${toolName}' parked too many times`);
      }
      const until = typeof out.until === "number" && Number.isFinite(out.until) ? out.until : Date.now();
      const waited = await waitForStandaloneSignals(t, out.signals!, Math.max(0, until - Date.now()), abortSignal);
      if (waited.aborted) {
        checkpoint = out.checkpoint;
        if (typeof entry.tool.cancel === "function") {
          await entry.tool.cancel(args as never, fakeApi as never, BG).catch(() => undefined);
        }
        const reason = abortSignal?.reason;
        throw reason instanceof Error ? reason : new Error(String(reason ?? `Tool '${toolName}' aborted`));
      }
      signals.set(waited.mapKey, waited.state);
      checkpoint = out.checkpoint;
      wake = { reason: waited.state.kind === "value" ? "woken" : "expired" };
    }
    const result = out as ToolExecutionResult;
    if (result.isError) {
      const errText = (result.output ?? [])
        .filter((b): b is TextContent => b.type === "text" && typeof b.text === "string")
        .map((b) => b.text)
        .join("\n");
      throw new Error(result.diagnostics?.[0]?.message || errText || `Tool '${toolName}' failed`);
    }
    if (result.structuredOutput !== undefined) {
      return result.structuredOutput;
    }
    const text = (result.output ?? [])
      .filter((b): b is TextContent => b.type === "text" && typeof b.text === "string")
      .map((b) => b.text)
      .join("\n");
    try {
      return JSON.parse(text);
    } catch {
      return text;
    }
  } finally {
    t.standaloneInputCaptures.delete(callId);
    if (pendingSettlements.length > 0) {
      await Promise.all(pendingSettlements);
    }
  }
}
