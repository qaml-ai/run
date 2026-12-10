// PiAgentEngine workflow steps: bash, setup and commit commands, registered tools.
// Moved verbatim from the PiAgentEngine class: each function takes the instance as `t` (see ./engine-context.ts).
import type { Engine } from "./engine-context.ts";
import { renewConcurrencySlotForCommand } from "./engine-billing.ts";
import type { TextContent } from "@earendil-works/pi-ai";
import { ROOT_CONVERSATION_ID, type TaskId, type ToolExecutionResult } from "@earendil-works/pi-durable";
import { CamelFsClient } from "../camelfs.ts";
import { randomId } from "../crypto.ts";
import { ApiError, type AgentConfig } from "../types.ts";
import { normalizeCheckpointRef } from "./workflow-guards.ts";
import { approvalListMatches } from "../lib/approval.ts";
import { normalizeHumanWaitTtlMs, type WorkflowWaitKind } from "../lib/codemode-park-policy.ts";
import { BG } from "./engine-shared.ts";
import { buildExecutionEnv, ensureExtensionsInstalled, ensureMcpExtensionReady, resolveEnabledTools } from "./engine-extensions.ts";
import { HumanInputSignal, type HumanInputRequiredEvent } from "./extensions.ts";
import { ChildRunSettled, DelegateSlotAvailable } from "./park-signals.ts";

export interface WorkflowToolInteractiveOptions {
  allowInteractivePark?: boolean;
  approvedBypass?: boolean;
  mcpResume?: { checkpoint: Record<string, unknown>; signal: Record<string, unknown> };
}

export interface WorkflowToolParkPayload {
  waitId: string;
  kind: WorkflowWaitKind;
  source: "ask_human" | "approval" | "signed_mcp";
  toolName: string;
  prompt: Record<string, unknown>;
  expiresAt: number;
  meta: {
    source: "ask_human" | "approval" | "signed_mcp";
    mcpCheckpoint?: Record<string, unknown>;
    mcpInput?: Record<string, unknown>;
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
  if (customSpec?.client && !customSpec.url) {
    throw new ApiError(409, "tool_requires_input", `Tool '${toolName}' is executed by the client and cannot be invoked directly`);
  }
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
  if (
    !workflowInteractive?.approvedBypass &&
    (customSpec?.requiresApproval || approvalListMatches(cfg.approvalRequired, toolName))
  ) {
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
