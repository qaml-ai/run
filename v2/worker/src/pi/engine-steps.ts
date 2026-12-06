// PiAgentEngine workflow steps: bash, setup and commit commands, registered tools.
// Moved verbatim from the PiAgentEngine class: each function takes the instance as `t` (see ./engine-context.ts).
import type { Engine } from "./engine-context.ts";
import type { TextContent } from "@earendil-works/pi-ai";
import { ROOT_CONVERSATION_ID, type TaskId, type ToolExecutionResult } from "@earendil-works/pi-durable";
import { CamelFsClient } from "../camelfs.ts";
import { randomId } from "../crypto.ts";
import { ApiError, type AgentConfig } from "../types.ts";
import { normalizeCheckpointRef } from "./workflow-guards.ts";
import { approvalListMatches } from "../lib/approval.ts";
import { BG } from "./engine-shared.ts";
import { buildExecutionEnv, ensureExtensionsInstalled, ensureMcpExtensionReady, resolveEnabledTools } from "./engine-extensions.ts";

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

export async function executeRegisteredTool(t: Engine, toolName: string, args: Record<string, unknown>, callId = randomId("tool", 6), insideActiveRun = false): Promise<unknown> {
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
  if (customSpec?.requiresApproval || approvalListMatches(cfg.approvalRequired, toolName)) {
    throw new ApiError(409, "tool_requires_input", `Tool '${toolName}' requires interactive approval`);
  }
  if (customSpec?.client && !customSpec.url) {
    throw new ApiError(409, "tool_requires_input", `Tool '${toolName}' is executed by the client and cannot be invoked directly`);
  }
  const vmBilling = toolName === "bash" ? await t.assertVmComputeCredits(cfg) : undefined;
  const pendingSettlements: Promise<void>[] = [];
  const execEnv = buildExecutionEnv(t, {
    standaloneByok: vmBilling?.isByok,
    standaloneModel: vmBilling?.model,
    onStandaloneSettlement: (p) => pendingSettlements.push(p),
  });
  const fakeApi = {
    callId,
    conversationId: ROOT_CONVERSATION_ID,
    taskId: 0 as TaskId,
    env: execEnv,
    now: () => Date.now(),
    memo: async <T>(_key: string, val: T) => val,
    readSignal: async () => undefined,
    snapshot: async () => undefined,
  };
  try {
    const out = await t.standaloneTool.run(!insideActiveRun, () => entry.tool.execute(args as never, fakeApi as never, BG));
    if (out && typeof out === "object" && "kind" in out && (out.kind === "sleep" || out.kind === "wait")) {
      throw new ApiError(409, "tool_requires_input", `Tool '${toolName}' requires interactive input`);
    }
    const result = out as ToolExecutionResult;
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
    if (pendingSettlements.length > 0) {
      await Promise.all(pendingSettlements);
    }
  }
}
