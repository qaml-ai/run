/**
 * Hosted MCP's coding handoff (`delegate_task`, `task_artifacts`, and the `githubRepos`/`sandbox`/`network` fields
 * of `upsert_agent`/`start_agent`): a thin adapter over the core in lib/coding-task.ts and lib/github-repos.ts, kept
 * apart from hosted-mcp.ts so that file only wires it in.
 *
 * A GitHub token is never an MCP input (it would land in the model's transcript and the client's logs): a repository
 * names a stored credential (`credential`, `PUT /v2/credentials/:key`), which the person stores themselves.
 */
import type { CodingRegister, Signal as McpExtraLike, ToolAnn } from "./lib/hosted-tool.ts";
import * as z from "zod";
import type { AgentDO } from "./agent-do.ts";
import { getAgentStub } from "./agent/shared.ts";
import { type RunCredentials } from "./agent-run-start.ts";
import { assertTenantScope } from "./auth.ts";
import { codingTaskExtras, startCodingTask } from "./coding-tasks.ts";
import { lazy } from "./lib/lazy.ts";
import { withTraceparent } from "./lib/traceparent.ts";
import { MAX_WAIT_SECONDS, traceparentField, parseTaskId, resolveWaitMs, waitSecondsSchema } from "./run-poll.ts";
import { normalizeSandboxInput } from "./lib/agent-policy.ts";
import { CUSTOM_VM_LIMITS, VM_SIZES } from "../../shared/vm-size.ts";
import {
  codingTaskView,
  DELEGATE_DEFAULT_BUDGET_USD,
  DELEGATE_MAX_BUDGET_USD,
} from "./lib/coding-task.ts";
import { ARTIFACT_MAX_PAGE_BYTES, ARTIFACT_MIN_PAGE_BYTES, ARTIFACT_PAGE_BYTES, readRunArtifact } from "./lib/run-artifacts.ts";
import {
  assertAgentSupportsGitHubRepos,
  normalizeGitHubReposInput,
  referencesGitHubCredential,
  referencesReadOnlyGitHubRepo,
  resolveGitHubRepoCredentials,
  type AgentGitHubRepoUpsert,
} from "./lib/github-repos.ts";
import { normalizeNetworkPolicy } from "./lib/network-policy.ts";
import { assertMayUseStoredCredentials } from "./credentials/github-use.ts";
import type { getTenantStub } from "./tenant-rpc.ts";
import { ApiError, type AgentUpsertInput, type AuthContext, type Env, type RpcStub, type RunRecord } from "./types.ts";

type TenantStub = ReturnType<typeof getTenantStub>;

/** The server instructions' line about coding handoff (appended to hosted-mcp.ts's). */
export const CODING_MCP_INSTRUCTIONS =
  "- Coding handoff: delegate_task({ repo: \"owner/name\", task, mode?, budgetUsd? }): mode \"pr\" (default) works on a branch and opens a pull request (a person must store the GitHub token as a credential first; never pass a token to a tool); mode \"patch\" clones read-only (public repos need no token), commits locally without pushing, and returns { branch, head, base, summary, testsPassed } (no prUrl). Poll task_status({ taskId, cursor }) until done; task_artifacts({ taskId, kind: \"patch\" | \"diff\" }) returns changes.\n" +
  "- Getting changes back from any cloud run (no push needed): give the agent a repository (upsert_agent githubRepos, or let it clone under /workspace), send_message the work, then task_artifacts({ taskId: \"run:<agentKey>:<runId>\", kind: \"diff\" | \"patch\" }). kind patch is a git format-patch mbox of its commits for git am; diff also covers uncommitted files for git apply. Fetch every page: while truncated, call again with offset: nextOffset and append.";

const TOKEN_REFUSED =
  "githubRepos entries take url, credential, checkout, branch, mountPath and readOnly. A GitHub token is never accepted over MCP " +
  "(it would land in the model's transcript): the person stores it with PUT /v2/credentials/<key> (allowedHosts " +
  "github.com and api.github.com), and the entry names it as credential.";

const githubRepoSchema = z.strictObject({
  url: z.string().min(1).describe("https://github.com/<owner>/<repo> (no .git)"),
  credential: z.string().min(1).max(128).nullable().optional()
    .describe("Stored credential key (never a token). Omit keeps; null clears"),
  checkout: z.union([
    z.strictObject({ type: z.literal("branch"), name: z.string().min(1) }),
    z.strictObject({ type: z.literal("commit"), sha: z.string().min(7) }),
  ]).optional().describe("Branch or commit to clone (fixed once attached)"),
  branch: z.string().min(1).optional().describe("Checkout branch name"),
  mountPath: z.string().min(1).optional().describe("Path under /workspace"),
  readOnly: z.boolean().optional().describe("Read-only clone; omit tokens"),
}, { error: (iss) => (iss.code === "unrecognized_keys" ? TOKEN_REFUSED : undefined) });

const { vcpu, memoryMib, diskMb } = CUSTOM_VM_LIMITS;
export const sandboxField = z.looseObject({
  instanceType: z.union([
    z.enum(VM_SIZES),
    z.strictObject({
      vcpu: z.number().min(vcpu.minimum).max(vcpu.maximum),
      memoryMib: z.int().min(memoryMib.minimum).max(memoryMib.maximum),
      diskMb: z.int().min(diskMb.minimum).max(diskMb.maximum),
    }),
  ]).nullable().optional().describe("Larger sizes cost more. Null uses the deployment default."),
}).nullable().optional().describe("Sandbox environment and VM size. Null resets both.");

/**
 * The coding fields of `upsert_agent`, `start_agent` and `configure_agent` (`githubRepos`, `sandbox`, `network`
 * as `PUT /v2/agents/:key` takes them, without a raw token).
 */
export const codingAgentFieldsSchema = {
  githubRepos: z.array(githubRepoSchema).max(16).nullable().optional()
    .describe("GitHub repos via stored credentials; null clears"),
  // Four v2 tools share a tight tools/list budget. Validate via splitSandboxInput on every write.
  sandbox: z.looseObject({
    instanceType: z.unknown().optional().describe(
      `standard-1..4, null or {vcpu ${vcpu.minimum}–${vcpu.maximum}, memoryMib int ${memoryMib.minimum}–${memoryMib.maximum}, diskMb int ${diskMb.minimum}–${diskMb.maximum}}`,
    ),
  }).nullable().optional().describe("Null resets sandbox."),
  network: z.strictObject({
    allowedHosts: z.array(z.string()).optional(),
    blockedHosts: z.array(z.string()).optional(),
    packageManagers: z.boolean().optional(),
  }).nullable().optional()
    .describe("Sandbox egress policy; null unrestricts"),
};

/** Subset for callers extending a shared schema that already includes `sandbox` and `network`. */
export const githubReposFieldSchema = {
  githubRepos: codingAgentFieldsSchema.githubRepos,
};

type McpGitHubRepoArg = z.infer<typeof githubRepoSchema>;

/** The coding fields, validated by the core as `PUT /v2/agents/:key` validates them, plus what the upsert must check. */
export interface McpCodingFields {
  githubRepos?: AgentGitHubRepoUpsert[] | null;
  /** Some repo names a stored credential: needs the credential scope, and the agent's code to take references. */
  credentialRefs: boolean;
  /** Some repo sets `readOnly: true`: needs an AgentDO supporting read-only GitHub repositories. */
  readOnlyRepos: boolean;
}

/**
 * Normalizes the coding fields of an MCP upsert in place (`network`, `sandbox`) and resolves `githubRepos`, before
 * anything is written: an unknown credential is refused with how to store one. A connected app (OAuth) may use a
 * stored credential only on a team admin's grant (a member's API key cannot attach credentials either); API keys
 * need a credential scope, which the TenantDO checks (`authorizeAndPrepareAgent`).
 */
export async function prepareMcpCodingFields(
  env: Env, tenantStub: TenantStub, auth: AuthContext, publicOrigin: string, input: AgentUpsertInput,
): Promise<McpCodingFields> {
  if (input.network !== undefined) input.network = normalizeNetworkPolicy(input.network);
  if (input.sandbox !== undefined) input.sandbox = normalizeSandboxInput(env, input.sandbox);
  if (input.githubRepos === undefined) return { credentialRefs: false, readOnlyRepos: false };
  const args = input.githubRepos as McpGitHubRepoArg[] | null;
  if (args?.some((r) => r.branch !== undefined && r.checkout !== undefined)) {
    throw new ApiError(400, "invalid_request", "githubRepos: give either branch or checkout, not both");
  }
  const raw = args === null ? null : args.map(({ branch, checkout, ...r }) => ({
    ...r,
    ...(checkout !== undefined ? { checkout } : branch !== undefined ? { checkout: { type: "branch" as const, name: branch } } : {}),
  }));
  // The core input is what the TenantDO's scope check reads.
  input.githubRepos = raw as AgentUpsertInput["githubRepos"];
  const credentialRefs = referencesGitHubCredential(raw);
  const readOnlyRepos = referencesReadOnlyGitHubRepo(raw);
  // Authorized before any credential is read: a caller who may not use them learns nothing about which exist.
  if (credentialRefs) await assertMayUseStoredCredentials(tenantStub, auth);
  const repos = await resolveGitHubRepoCredentials(tenantStub, normalizeGitHubReposInput(raw), publicOrigin);
  return { githubRepos: repos, credentialRefs, readOnlyRepos };
}

/** What the agent must confirm before `initAgent` gets the coding fields (rollouts: older objects drop them). */
export async function assertMcpCodingFieldsSupported(stub: RpcStub<AgentDO>, fields: McpCodingFields): Promise<void> {
  if (fields.githubRepos !== undefined) await assertAgentSupportsGitHubRepos(stub, fields.credentialRefs, fields.readOnlyRepos);
}

const READ_ANN: ToolAnn = { readOnlyHint: true, destructiveHint: false, openWorldHint: false };
const WRITE_OPEN_ANN: ToolAnn = { readOnlyHint: false, destructiveHint: false, openWorldHint: true };

const codingToolSchemas = lazy(() => ({
  delegateTask: z.object({
    traceparent: traceparentField,
    repo: z.string().min(1).describe("GitHub repository: owner/name or https://github.com/owner/name"),
    task: z.string().min(1).max(100_000).optional().describe("What to do, as you would tell an engineer (the issue, the bug, the acceptance criteria)"),
    prompt: z.string().min(1).max(100_000).optional().describe("Alias for task"),
    mode: z.enum(["pr", "patch"]).optional()
      .describe("pr (default: commits, pushes, opens a PR; stored GitHub token required) or patch (read-only clone, public repos need no token, commits locally without pushing for task_artifacts)"),
    budgetUsd: z.number().positive().max(DELEGATE_MAX_BUDGET_USD).optional()
      .describe(`Spend limit of this task in USD (default ${DELEGATE_DEFAULT_BUDGET_USD})`),
    model: z.string().min(1).optional().describe("Model ID from list_models (default: the preset's, azure/gpt-6.2-sol; starter-credit-only accounts default to azure/gpt-6-luna, other models need balance or BYOK)"),
    preset: z.string().min(1).optional().describe("Agent preset (default camelrun/coder in pr mode, camelrun/coder-patch in patch mode)"),
    credential: z.string().min(1).max(128).optional()
      .describe("Key of the stored credential with the GitHub token (default: the first of github-<owner>-<repo>, github-<owner>, github that exists; omitted for public repos in patch mode)"),
    notify: z.strictObject({ webhook: z.string().url() }).optional()
      .describe("Completion notification: one signed POST (task.completed, task.failed, task.cancelled, or task.input_required when it needs an answer) to this https URL; the receiver verifies X-CamelRun-Signature with the account's notify secret (a person reads it from GET /v2/webhooks/notify-secret)"),
    requestId: z.string().min(1).max(120).optional()
      .describe("Idempotency key: retrying with the same requestId returns the same task"),
    wait: z.boolean().optional().describe(`Wait up to ${MAX_WAIT_SECONDS} s for the task to finish (same as waitSeconds: ${MAX_WAIT_SECONDS})`),
    waitSeconds: waitSecondsSchema.optional()
      .describe(`Seconds to wait for the task to finish before returning (0-${MAX_WAIT_SECONDS}, default 0); it keeps running either way`),
  }),
  taskArtifacts: z.object({
    taskId: z.string().min(1).describe("run:<agentKey>:<runId>, as send_message, start_agent, get_run or delegate_task return"),
    kind: z.enum(["diff", "patch"]).optional().describe("diff (default: commits since base plus uncommitted files) or patch (git format-patch of the commits since base)"),
    branch: z.string().min(1).optional().describe("Read this branch's commits instead of the working copy (default: the working copy, or a delegate_task's branch)"),
    base: z.string().min(1).optional().describe("Base branch, tag or commit (default: the remote's default branch)"),
    mountPath: z.string().min(1).optional().describe("The working copy's path under /workspace when the agent has several"),
    offset: z.number().int().min(0).optional().describe("Byte offset of the page: 0 (default), then the previous reply's nextOffset"),
    maxBytes: z.number().int().min(ARTIFACT_MIN_PAGE_BYTES).max(ARTIFACT_MAX_PAGE_BYTES).optional()
      .describe(`Page size in bytes (default ${ARTIFACT_PAGE_BYTES}, ${ARTIFACT_MIN_PAGE_BYTES} to ${ARTIFACT_MAX_PAGE_BYTES})`),
  }),
}));

export interface CodingToolDeps {
  env: Env;
  ctx: Pick<ExecutionContext, "waitUntil">;
  auth: AuthContext;
  runCreds: RunCredentials;
  tenantStub: TenantStub;
  publicOrigin: string;
  register: CodingRegister;
  /** hosted-mcp.ts's capped wait and summary (the same as get_run's: task handle, cursor, where to poll next). */
  followRun: (
    stub: RpcStub<AgentDO>, agent: { id: string; key: string }, run: RunRecord, waitMs: number, extra: McpExtraLike,
    cursor?: number, shape?: { extend?: (run: RunRecord) => Record<string, unknown> },
  ) => Promise<Record<string, any>>;
  /** hosted-mcp.ts's upsert (the same as `upsert_agent`). */
  upsertAgent: (args: { key: string } & Record<string, unknown>) => Promise<{ id: string; key: string; model: string }>;
}

export function registerCodingTools(d: CodingToolDeps): void {
  const schemas = codingToolSchemas();
  d.register("delegate_task", "Delegate a coding task",
    `Hand a coding task on a GitHub repository to a cloud agent: default mode "pr" works on a new branch camelrun/<task>, follows repository conventions, runs its tests, commits, pushes and opens a pull request, and requires the repository's GitHub token stored by a person as a credential (PUT /v2/credentials/github-<owner>-<repo>, or github-<owner>, or github; never pass a token here). ` +
    `Mode "patch" clones read-only (no token for public repos; optional read-only stored credential for private), commits locally with push/PR disabled, and returns { branch, head, base, summary, testsPassed } (no prUrl) for task_artifacts. filesChangedCount counts distinct sandbox paths written, including .git. Use task_artifacts filesCount for the Git diff. ` +
    `Returns at once (or after waitSeconds, at most ${MAX_WAIT_SECONDS}) with taskId run:<agentKey>:<runId>; poll task_status { taskId, cursor } (or get_run) until done. Reuses one agent per repo+mode (coder-<owner>--<repo> or patch-<owner>--<repo>); budgetUsd caps spend (default ${DELEGATE_DEFAULT_BUDGET_USD}, at most ${DELEGATE_MAX_BUDGET_USD}). For steps or loops see run_workflow.`,
    schemas.delegateTask,
    WRITE_OPEN_ANN,
    async (args, extra) => {
      if (d.auth.kind !== "oauth") assertTenantScope(d.auth, "agent:run");
      const { wait, waitSeconds, traceparent, ...taskInput } = args;
      const started = await withTraceparent(traceparent, () => startCodingTask({
        env: d.env, ctx: d.ctx, auth: d.auth, runCreds: d.runCreds,
        tenantStub: d.tenantStub, publicOrigin: d.publicOrigin, upsertAgent: d.upsertAgent,
      }, taskInput));
      const extras = codingTaskExtras(started);
      const summary = await d.followRun(
        getAgentStub(d.env, started.agentId),
        { id: started.agentId, key: started.agentKey },
        started.run,
        resolveWaitMs({ wait, waitSeconds }, 0),
        extra,
        undefined,
        {
          extend: (run) => {
            const { text: _text, filesChanged: _files, ...view } = codingTaskView(started.agentKey, run, {
              branch: started.branch,
              mode: started.mode,
            });
            return { ...view, ...extras };
          },
        },
      );
      if (summary.status === "cancelled_wait") return { ...summary, ...extras };
      return summary;
    },
    { scope: "agent:admin" });

  d.register("task_artifacts", "Get a run's diff or patch",
    "The changes a finished run made in its agent's git working copy (the agent's githubRepos repository, or the one git clone under /workspace), for any run:<agentKey>:<runId> (send_message, start_agent or delegate_task). " +
    "kind \"diff\" (default): the unified diff of the commits since base plus uncommitted and untracked files (git apply). kind \"patch\": a git format-patch mbox of the commits since base (git am); with only uncommitted changes it says so, use diff. " +
    `Returns filesCount (Git diff paths) and filesChanged (status and path, at most 200, node_modules and package stores excluded and counted), base, baseCommit, head, and one page of at most maxBytes (default ${ARTIFACT_PAGE_BYTES}, at most ${ARTIFACT_MAX_PAGE_BYTES}); while truncated is true, call again with offset: nextOffset and append the pages in order. ` +
    "A delegate_task run defaults to its branch. An agent with no git working copy gets no_git_workspace: give it githubRepos. Runs one read-only git command in the agent's sandbox.",
    schemas.taskArtifacts,
    READ_ANN,
    async ({ taskId, kind, branch, base, mountPath, offset, maxBytes }) => {
      const id = parseTaskId(taskId);
      if (id.kind !== "run") throw new ApiError(400, "invalid_task_id", "task_artifacts takes a run's task id, run:<agentKey>:<runId>");
      const entry = await d.tenantStub.resolveAgent(id.agentKey);
      if (!entry) throw new ApiError(404, "agent_not_found", `Agent '${id.agentKey}' not found`);
      const artifact = await readRunArtifact(getAgentStub(d.env, entry.id), id.runId, { kind, branch, base, mountPath, offset, limit: maxBytes });
      return { taskId: taskId.trim(), ...artifact };
    },
    // A page is bounded by maxBytes: not cut at the generic result cap (it carries its own `truncated` and `nextOffset`).
    { scope: "agent:read", skipCap: true });
}
