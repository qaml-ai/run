/**
 * Hosted MCP's `run_workflow`, and `workflow:<agentKey>:<workflowId>` handles in task_status, task_result,
 * task_cancel: a thin adapter over the `/v2/workflows` core (workflow-routes.ts `startWorkflowEntry` and friends).
 * Input mapping only; every check (budget, notify URL, host agent, credentials, code) is the core's.
 *
 * run_workflow is the way to run long work asynchronously: it returns at once (waitSeconds 0) with a taskId, and the
 * workflow keeps running in the cloud. The caller learns it settled from a signed `notify.webhook` event (exactly once
 * per terminal status and per budget pause, durable across restarts: lib/workflow-notify.ts), or by polling
 * task_status. delegate_task runs one coding task on a repository through the coding core, and fan_out runs one prompt
 * over a list on the swarm batch engine; all three share task_status, task_result, and task_cancel handles (and
 * child-runner.ts for child execution).
 *
 * `budgetUsd` is required here and at most `FAN_OUT_MAX_BUDGET_USD` ($50), for fan_out's reason (lib/fan-out.ts): an
 * unattended local agent holds this key, so a mistake must cost a bounded amount. A larger workflow goes through
 * `POST /v2/workflows` with an API key.
 */
import { DECIDE_DOC } from "./decision-docs.ts";
import type { WorkflowRegister } from "./lib/hosted-tool.ts";
import * as z from "zod";
import { getAgentStub } from "./agent/shared.ts";
import { FAN_OUT_MAX_BUDGET_USD } from "./lib/fan-out.ts";
import { DeadlineError, withTimeout } from "./lib/reliable.ts";
import { boundRunReply, MAX_RUN_REPLY_BYTES, MAX_WAIT_SECONDS, resolveWaitMs, RUN_REPLY_REST } from "./run-poll.ts";
import { sendProgress, type McpExtraLike } from "./hosted-mcp-swarm.ts";
import type { getTenantStub } from "./tenant-rpc.ts";
import { ApiError, type AgentUpsertInput, type AuthContext, type Env } from "./types.ts";
import {
  cancelWorkflowEntry, newRpc, readWorkflowEntry, startWorkflowEntry, validateWorkflowEntry, type WorkflowEntryDeps,
} from "./workflow-routes.ts";
import { WF_MAX_CHILDREN_HARD } from "./swarm/workflow-step.ts";
import type { WorkflowRecord } from "./workflows.ts";
import { hasInteractiveWait } from "./lib/codemode-park-policy.ts";

type TenantStub = ReturnType<typeof getTenantStub>;

/** Every Hosted MCP caller names a budget of at most $50 (module comment); the core checks it too. */
export const MCP_BUDGET_POLICY = { requireBudget: true, maxBudgetUsd: FAN_OUT_MAX_BUDGET_USD } as const;
const BUDGET_ERROR = `budget_required: budgetUsd > 0, at most ${FAN_OUT_MAX_BUDGET_USD}`;
type Handle = { agentKey: string; workflowId: string };

/** The server instructions' line about workflows (appended to hosted-mcp.ts's). */
export const WORKFLOW_MCP_INSTRUCTIONS = "- Long work: run_workflow.";

const RUNNING_HINT = "Running; wait for notify.webhook or poll task_status { taskId, cursor }.";

/** One slice of a workflow wait: a progress heartbeat and an abort check between slices. */
const WAIT_SLICE_MS = 5_000;
const WAIT_SLICE_GRACE_MS = 2_000;
const FULL_RECORD = "GET /v2/workflows/<taskId> has the whole record";
/** Where a trimmed workflow field can be read in full (run-poll.ts boundRunReply). */
const WORKFLOW_REPLY_REST: Record<string, string> = { ...RUN_REPLY_REST, result: FULL_RECORD, output: FULL_RECORD, logs: FULL_RECORD };

/**
 * A workflow reply bounded as #1826 bounds run replies (at most 40 KB; taskId, status and cursor first; `truncated` names
 * each shortened field and where to read it): a stored record can be up to 1 MB, and a poll repeats it.
 */
function boundWorkflowReply(view: Record<string, unknown>): Record<string, unknown> {
  return boundRunReply(view, MAX_RUN_REPLY_BYTES, undefined, WORKFLOW_REPLY_REST);
}

/** The core's answer, bounded, with MCP's next step while it runs (REST's idle hint, plus task_cancel). */
function mcpView(record: WorkflowRecord, view: Record<string, unknown>, waitedMs = 0): Record<string, unknown> {
  if (record.status === "running" || (record.status === "parked" && !hasInteractiveWait(record.waiting))) {
    return boundWorkflowReply({ ...view, nextPollSeconds: waitedMs > 0 ? 0 : 5, hint: RUNNING_HINT });
  }
  if (record.status === "parked") {
    return boundWorkflowReply({ ...view, hint: "Waiting for input; call list_inputs and answer_input (or task_cancel)." });
  }
  return boundWorkflowReply(record.status === "idle" ? { ...view, hint: `${view.hint} Or task_cancel.` } : view);
}

/** The handle's agent on the caller's account (another account's agent key names nothing here). */
const agentStubOf = (env: Env, tenantStub: TenantStub) => async (agentKey: string) => {
  const entry = await tenantStub.resolveAgent(agentKey);
  if (!entry) throw new ApiError(404, "agent_not_found", `Agent '${agentKey}' not found`);
  return getAgentStub(env, entry.id);
};

/**
 * Waits up to `waitMs` in `WAIT_SLICE_MS` slices for a workflow to leave `running`, sending a progress heartbeat
 * between slices (when the client asked for one) and stopping right away when the client aborts.
 */
export async function waitWorkflowSliced(
  stub: { waitWorkflow: (workflowId: string, timeoutMs: number) => Promise<WorkflowRecord> },
  workflowId: string,
  waitMs: number,
  extra?: McpExtraLike,
  initial?: WorkflowRecord,
  sliceMs = WAIT_SLICE_MS,
): Promise<WorkflowRecord | undefined> {
  const deadline = Date.now() + waitMs;
  let beats = 0;
  let last = initial;
  for (let left = waitMs; left > 0 && !extra?.signal.aborted; left = deadline - Date.now()) {
    const slice = Math.min(sliceMs, left);
    const call = () => newRpc("waitWorkflow", () => stub.waitWorkflow(workflowId, slice));
    try {
      last = extra?.signal
        ? await withTimeout(call, slice + WAIT_SLICE_GRACE_MS, "waitWorkflow", { signal: extra.signal })
        : await call();
    } catch (err) {
      if (extra?.signal.aborted) break;
      if (err instanceof DeadlineError) continue;
      throw err;
    }
    if (last.status !== "running" && !(last.status === "parked" && !hasInteractiveWait(last.waiting))) break;
    if (extra && !extra.signal.aborted) sendProgress(extra, ++beats, "running");
  }
  return last;
}

/**
 * task_status / task_result on a workflow: handle (task_result is task_status without a wait or cursor). Waits in
 * slices, with a progress heartbeat between them and an end when the client gives up.
 */
export async function followWorkflowTask(
  env: Env, tenantStub: TenantStub, handle: Handle, waitMs: number, cursor: number | undefined, extra?: McpExtraLike,
): Promise<Record<string, unknown>> {
  const agentStub = agentStubOf(env, tenantStub);
  if (waitMs > 0 && !extra?.signal.aborted) {
    const stub = await agentStub(handle.agentKey);
    await waitWorkflowSliced(stub, handle.workflowId, waitMs, extra);
  }
  const { record, view } = await readWorkflowEntry({ agentStub }, handle, cursor, 0);
  return mcpView(record, view, waitMs);
}

/** task_cancel on a workflow: handle. A workflow already ended is reported (`cancelled: false`), not an error. */
export async function cancelWorkflowTask(env: Env, tenantStub: TenantStub, handle: Handle): Promise<Record<string, unknown>> {
  const { view } = await cancelWorkflowEntry({ agentStub: agentStubOf(env, tenantStub) }, handle);
  const { hint: _hint, ...rest } = view;
  return boundWorkflowReply({ ...rest, ...(view.cancelled ? {} : { note: "Already ended." }) });
}

export interface WorkflowToolDeps {
  env: Env;
  auth: AuthContext;
  tenantStub: TenantStub;
  publicOrigin: string;
  register: WorkflowRegister<McpExtraLike>;
  /** hosted-mcp.ts's `upsert_agent` (the host agent is created with the caller's credentials). */
  upsertAgent: (input: { key: string } & Record<string, unknown>) => Promise<{ id: string }>;
}

export function mcpWorkflowDeps(d: Omit<WorkflowToolDeps, "register">, extra: McpExtraLike): WorkflowEntryDeps {
  return {
    async wait(stub, id, ms, initial) {
      const last = await waitWorkflowSliced(stub, id, ms, extra, initial);
      // Poll from the current record after waiting, just as task_status does.
      return initial ? last ?? initial : stub.getWorkflow(id);
    },
    env: d.env,
    tenantStub: d.tenantStub,
    publicOrigin: d.publicOrigin,
    upsertAgent: (key: string, input: AgentUpsertInput) => d.upsertAgent({ ...(input as Record<string, unknown>), key }),
    agentStub: agentStubOf(d.env, d.tenantStub),
  };
}

export function registerWorkflowTools(d: WorkflowToolDeps): void {
  d.register("run_workflow", "Run a workflow in the cloud", RUN_WORKFLOW_DOC,
    {
      code: z.string().min(1).describe("Body of an async function with camelrun (alias wf) in scope"),
      input: z.unknown().optional().describe("Any JSON value available as input in the script (64 KiB)"),
      budgetUsd: z.number({ error: BUDGET_ERROR }).gt(0, BUDGET_ERROR).max(FAN_OUT_MAX_BUDGET_USD, BUDGET_ERROR)
        .describe("USD cap; pauses there, stops at 2x"),
      validateOnly: z.boolean().optional().describe("Check only; spends nothing"),
      repo: z.string().min(1).optional().describe("owner/name: run on its coding agent (camelrun.bash / wf.bash)"),
      credential: z.string().min(1).max(128).optional().describe("Stored credential key for repo (never a token)"),
      model: z.string().min(1).max(200).optional().describe("Default model for host agent (camelrun.agent / wf.agent)"),
      name: z.string().max(128).optional(),
      description: z.string().max(512).optional(),
      // Checked by the core (startOptionProblems): each a { name } of 1-128 characters.
      phases: z.array(z.looseObject({ name: z.string() })).optional(),
      timeoutSeconds: z.number().positive().max(86_400).optional(),
      maxChildren: z.number().int().min(1).max(WF_MAX_CHILDREN_HARD).optional(),
      notify: z.strictObject({ webhook: z.string().url() }).optional().describe("Signed task.* POST on each outcome"),
      idempotencyKey: z.string().min(1).max(200).optional(),
      requestId: z.string().min(1).max(200).optional().describe("Alias for idempotencyKey"),
      wait: z.boolean().optional(),
      waitSeconds: z.number().int().min(0).max(MAX_WAIT_SECONDS).optional(),
    },
    { readOnlyHint: false, destructiveHint: false, openWorldHint: true },
    async (args, extra) => {
      const deps = mcpWorkflowDeps(d, extra);
      const body = {
        code: args.code,
        input: args.input,
        budgetUsd: args.budgetUsd,
        repo: args.repo,
        credential: args.credential,
        model: args.model,
        name: args.name,
        description: args.description,
        phases: args.phases,
        timeoutSeconds: args.timeoutSeconds,
        maxChildren: args.maxChildren,
        notify: args.notify,
        idempotencyKey: args.idempotencyKey ?? args.requestId,
        ...(args.wait !== undefined ? { wait: args.wait } : {}),
        ...(args.waitSeconds !== undefined ? { waitSeconds: args.waitSeconds } : {}),
      };
      if (args.validateOnly) {
        return validateWorkflowEntry(deps, d.auth, body, MCP_BUDGET_POLICY);
      }
      const waitMs = resolveWaitMs({ wait: args.wait, waitSeconds: args.waitSeconds }, 0);
      const { record, view } = await startWorkflowEntry(deps, d.auth, body, MCP_BUDGET_POLICY);
      return mcpView(record, args.notify ? { ...view, notify: "webhook" } : view, waitMs);
    },
    { scope: "agent:run" });
}

export const RUN_WORKFLOW_DOC = `Run long work asynchronously in the cloud (delegate_task: one coding task; fan_out: one prompt over a list; run_workflow: steps, loops, mixed workers). validateOnly: true checks syntax, methods, definitions and models free (plan.models). Returns taskId at once; notify.webhook gets a signed task.* event per outcome, or poll task_status until completed, failed, stopped or idle; results report perModel spend.
Pass optional JSON as input (64 KiB), available as input in code.
code: async function body; camelrun (alias wf) in scope: camelrun.run(target, prompt, { model? }), camelrun.map(items, (item, i, itemWf) => ...) (itemWf after an await), camelrun.parallel, camelrun.phase, camelrun.step, camelrun.sleep, camelrun.agent(prompt, { model? }), camelrun.bash (needs repo). Without repo, camelrun.agent has no tools (no web or shell), even with a model override. For lookups use camelrun.run({ config: { builtins: ["web_fetch", "web_search"] } }, prompt). Optional top-level model sets the host default. No tokens in code.
wf.run workers (including in wf.map) inherit the host repo on refs/heads/sub/<slug> at its committed head by default. Use branch: 'none' to opt out, or collect paths/globs with optional collectTo to copy files back by blob hash and return collected paths.
${DECIDE_DOC}`;
