/**
 * Hosted MCP's coding handoff (`delegate_task`, `task_artifacts`, and the `githubRepos`/`sandbox`/`network` fields
 * of `upsert_agent`/`start_agent`): a thin adapter over the core in lib/coding-task.ts and lib/github-repos.ts, kept
 * apart from hosted-mcp.ts so that file only wires it in.
 *
 * A GitHub token is never an MCP input (it would land in the model's transcript and the client's logs): a repository
 * names a stored credential (`credential`, `PUT /v2/credentials/:key`), which the person stores themselves.
 */
import { z } from "zod";
import type { AgentDO } from "./agent-do.ts";
import { getAgentStub } from "./agent/shared.ts";
import { startPreparedRun, type RunCredentials } from "./agent-run-start.ts";
import { assertTenantScope } from "./auth.ts";
import { MAX_WAIT_SECONDS, parseTaskId, resolveWaitMs, waitSecondsSchema } from "./run-poll.ts";
import { findCredentials } from "./credentials/native.ts";
import { normalizeSandboxInput } from "./lib/agent-policy.ts";
import {
  coderAgentInput,
  coderAgentKey,
  coderAgentMatches,
  coderRunInput,
  codingTaskView,
  delegateBudget,
  DELEGATE_DEFAULT_BUDGET_USD,
  DELEGATE_MAX_BUDGET_USD,
  getPreset,
  githubCredentialCandidates,
  parseRepoRef,
  taskBranch,
} from "./lib/coding-task.ts";
import { ARTIFACT_MAX_PAGE_BYTES, ARTIFACT_MIN_PAGE_BYTES, ARTIFACT_PAGE_BYTES, readRunArtifact } from "./lib/run-artifacts.ts";
import {
  assertAgentSupportsGitHubRepos,
  githubCredentialHint,
  GITHUB_TOKEN_AS_KEY,
  looksLikeGitHubToken,
  normalizeGitHubReposInput,
  referencesGitHubCredential,
  resolveGitHubRepoCredentials,
  type AgentGitHubRepoUpsert,
} from "./lib/github-repos.ts";
import { normalizeNetworkPolicy } from "./lib/network-policy.ts";
import { normalizeTaskNotify } from "./lib/task-notify.ts";
import { assertMayUseStoredCredentials } from "./credentials/github-use.ts";
import type { getTenantStub } from "./tenant-rpc.ts";
import { ApiError, extractApiError, type AgentUpsertInput, type AuthContext, type Env, type RpcStub, type RunRecord } from "./types.ts";

type TenantStub = ReturnType<typeof getTenantStub>;

const POLL_MS = 2_000;

/** The server instructions' line about coding handoff (appended to hosted-mcp.ts's). */
export const CODING_MCP_INSTRUCTIONS =
  "- Coding handoff: delegate_task({ repo: \"owner/name\", task, budgetUsd }) has a cloud agent fix it on a branch and open a pull request (the repository's GitHub token must be stored by a person as a credential first; never pass a token to a tool). Poll task_status({ taskId, cursor }) until it is done (prUrl, summary, testsPassed in output); task_artifacts({ taskId }) returns the diff.\n" +
  "- Getting changes back from any cloud run (no push needed): give the agent a repository (upsert_agent githubRepos, or let it clone under /workspace), send_message the work, then task_artifacts({ taskId: \"run:<agentKey>:<runId>\", kind: \"diff\" | \"patch\" }). kind patch is a git format-patch mbox of its commits for git am; diff also covers uncommitted files for git apply. Fetch every page: while truncated, call again with offset: nextOffset and append.";

const TOKEN_REFUSED =
  "githubRepos entries take url, credential, checkout, branch and mountPath. A GitHub token is never accepted over MCP " +
  "(it would land in the model's transcript): the person stores it with PUT /v2/credentials/<key> (allowedHosts " +
  "github.com and api.github.com), and the entry names it as credential.";

const githubRepoSchema = z.strictObject({
  url: z.string().min(1).describe("https://github.com/<owner>/<repo> (no .git)"),
  credential: z.string().min(1).max(128).nullable().optional()
    .describe("Key of a stored credential holding the repository's GitHub token (stored by a person with PUT /v2/credentials/<key>; never pass a token here). Omit to keep the stored one (none for a public repository, read-only); null clears it."),
  checkout: z.union([
    z.strictObject({ type: z.literal("branch"), name: z.string().min(1) }),
    z.strictObject({ type: z.literal("commit"), sha: z.string().min(7) }),
  ]).optional().describe("Branch or commit to clone (default: the repository's default branch). Fixed once attached."),
  branch: z.string().min(1).optional().describe("Shorthand for checkout { type: 'branch', name }"),
  mountPath: z.string().min(1).optional().describe("Where to clone, under /workspace (default /workspace/<repo>)"),
}, { error: (iss) => (iss.code === "unrecognized_keys" ? TOKEN_REFUSED : undefined) });

/**
 * The coding fields of `upsert_agent` and `start_agent` (the core's `githubRepos`, `sandbox` and `network`, as
 * `PUT /v2/agents/:key` takes them, without a token).
 */
export const codingAgentFieldsSchema = {
  githubRepos: z.array(githubRepoSchema).max(16).nullable().optional()
    .describe("GitHub repositories cloned into the workspace before each run (git, gh and pushes authenticate through the stored credential; the token never enters the sandbox). null detaches them."),
  sandbox: z.record(z.string(), z.unknown()).nullable().optional()
    .describe("Sandbox environment as PUT /v2/agents takes it: { packages?, setup?, env? (non-secret), files?, services?, layout?, instanceType?, idleTimeoutSeconds?, prewarm? }; null for the bare image"),
  network: z.strictObject({
    allowedHosts: z.array(z.string()).optional(),
    blockedHosts: z.array(z.string()).optional(),
    packageManagers: z.boolean().optional(),
  }).nullable().optional()
    .describe("Sandbox egress: { allowedHosts } (an allowlist; include github.com and api.github.com for repositories), or { blockedHosts }; null for unrestricted"),
};

type McpGitHubRepoArg = z.infer<typeof githubRepoSchema>;

/** The coding fields, validated by the core as `PUT /v2/agents/:key` validates them, plus what the upsert must check. */
export interface McpCodingFields {
  githubRepos?: AgentGitHubRepoUpsert[] | null;
  /** Some repo names a stored credential: needs the credential scope, and the agent's code to take references. */
  credentialRefs: boolean;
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
  if (input.githubRepos === undefined) return { credentialRefs: false };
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
  // Authorized before any credential is read: a caller who may not use them learns nothing about which exist.
  if (credentialRefs) await assertMayUseStoredCredentials(tenantStub, auth);
  const repos = await resolveGitHubRepoCredentials(tenantStub, normalizeGitHubReposInput(raw), publicOrigin);
  return { githubRepos: repos, credentialRefs };
}

/** What the agent must confirm before `initAgent` gets the coding fields (rollouts: older objects drop them). */
export async function assertMcpCodingFieldsSupported(stub: RpcStub<AgentDO>, fields: McpCodingFields): Promise<void> {
  if (fields.githubRepos !== undefined) await assertAgentSupportsGitHubRepos(stub, fields.credentialRefs);
}

interface McpExtraLike {
  signal: AbortSignal;
}

/** The first of `keys` with a stored credential, or null. */
async function firstStoredCredential(env: Env, tenantId: string, tenantStub: TenantStub, keys: string[]): Promise<string | null> {
  const found = await findCredentials({ env, tenantId, tenant: tenantStub }, keys);
  const i = found.findIndex((c) => c !== null);
  return i >= 0 ? keys[i]! : null;
}

type ToolAnn = { readOnlyHint: boolean; destructiveHint: boolean; openWorldHint: boolean; idempotentHint?: boolean };
type RegisterFn = <S extends z.ZodRawShape>(
  name: string, title: string, description: string, inputSchema: S, annotations: ToolAnn,
  handler: (args: z.infer<z.ZodObject<S>>, extra: McpExtraLike) => Promise<unknown>,
  options: { scope: string | readonly string[]; skipCap?: boolean },
) => void;

export interface CodingToolDeps {
  env: Env;
  ctx: Pick<ExecutionContext, "waitUntil">;
  auth: AuthContext;
  runCreds: RunCredentials;
  tenantStub: TenantStub;
  publicOrigin: string;
  register: RegisterFn;
  /** hosted-mcp.ts's capped wait and summary (the same as get_run's: task handle, cursor, where to poll next). */
  followRun: (stub: RpcStub<AgentDO>, agent: { id: string; key: string }, run: RunRecord, waitMs: number, extra: McpExtraLike) => Promise<Record<string, any>>;
  /** hosted-mcp.ts's upsert (the same as `upsert_agent`). */
  upsertAgent: (args: { key: string } & Record<string, unknown>) => Promise<{ id: string; key: string; model: string }>;
}

export function registerCodingTools(d: CodingToolDeps): void {
  const tenantId = d.auth.tenantId;

  d.register("delegate_task", "Delegate a coding task",
    `Hand a coding task on a GitHub repository to a cloud agent, which works on a new branch camelrun/<task>, follows the repository's AGENTS.md/CLAUDE.md, runs its tests, commits, pushes and opens a pull request. Returns at once (or after waitSeconds, at most ${MAX_WAIT_SECONDS}) with taskId run:<agentKey>:<runId>; poll task_status { taskId, cursor } (or get_run) until done, then read prUrl, summary and testsPassed; task_artifacts { taskId } gives the diff. ` +
    "The repository's GitHub token must already be stored by a person as a credential (PUT /v2/credentials/github-<owner>-<repo>, or github-<owner>, or github; never pass a token here). " +
    `Each repository has one agent (coder-<owner>--<repo>), so its clone is reused and its tasks run one after another. budgetUsd caps this task's spend (default ${DELEGATE_DEFAULT_BUDGET_USD}, at most ${DELEGATE_MAX_BUDGET_USD}).`,
    {
      repo: z.string().min(1).describe("GitHub repository: owner/name or https://github.com/owner/name"),
      task: z.string().min(1).max(100_000).optional().describe("What to do, as you would tell an engineer (the issue, the bug, the acceptance criteria)"),
      prompt: z.string().min(1).max(100_000).optional().describe("Alias for task"),
      budgetUsd: z.number().positive().max(DELEGATE_MAX_BUDGET_USD).optional()
        .describe(`Spend limit of this task in USD (default ${DELEGATE_DEFAULT_BUDGET_USD})`),
      model: z.string().min(1).optional().describe("Model ID from list_models (default: the preset's, azure/gpt-6.2-sol)"),
      preset: z.string().min(1).optional().describe("Agent preset (default camelrun/coder)"),
      credential: z.string().min(1).max(128).optional()
        .describe("Key of the stored credential with the GitHub token (default: the first of github-<owner>-<repo>, github-<owner>, github that exists)"),
      notify: z.strictObject({ webhook: z.string().url() }).optional()
        .describe("Completion notification: one signed POST (task.completed, task.failed, task.cancelled, or task.input_required when it needs an answer) to this https URL; the receiver verifies X-CamelRun-Signature with the account's notify secret (a person reads it from GET /v2/webhooks/notify-secret)"),
      requestId: z.string().min(1).max(120).optional()
        .describe("Idempotency key: retrying with the same requestId returns the same task"),
      wait: z.boolean().optional().describe(`Wait up to ${MAX_WAIT_SECONDS} s for the task to finish (same as waitSeconds: ${MAX_WAIT_SECONDS})`),
      waitSeconds: waitSecondsSchema.optional()
        .describe(`Seconds to wait for the task to finish before returning (0-${MAX_WAIT_SECONDS}, default 0); it keeps running either way`),
    },
    { readOnlyHint: false, destructiveHint: false, openWorldHint: true },
    async (args, extra) => {
      // Creating the agent needs agent:admin (checked by register) and the run agent:run; OAuth sessions hold both.
      if (d.auth.kind !== "oauth") assertTenantScope(d.auth, "agent:run");
      // Checked before anything is looked up or started (the agent checks it again when the run is written).
      const notify = normalizeTaskNotify(d.env, args.notify);
      const task = (args.task ?? args.prompt)?.trim();
      if (!task) throw new ApiError(400, "invalid_request", "Provide task (what to do)");
      if (args.credential !== undefined && looksLikeGitHubToken(args.credential)) throw new ApiError(400, "invalid_request", GITHUB_TOKEN_AS_KEY);
      const repo = parseRepoRef(args.repo);
      const preset = getPreset(args.preset);
      const budgetUsd = delegateBudget(args.budgetUsd);
      // Before any credential is looked up: a caller who may not use them learns nothing about which exist.
      await assertMayUseStoredCredentials(d.tenantStub, d.auth);
      const key = await coderAgentKey(repo);
      // The same requestId and task name the same branch, so a retry reports the branch the task was given.
      const branch = taskBranch(task, args.requestId);
      const extras = { repo: repo.url, preset: preset.slug, budgetUsd };
      // The wait is Hosted MCP's (run-poll.ts): at most MAX_WAIT_SECONDS, and a run still going is a normal result
      // with where to poll next (task_status { taskId, cursor }).
      const finish = async (agentId: string, first: RunRecord, more: Record<string, unknown>) => {
        const summary = await d.followRun(getAgentStub(d.env, agentId), { id: agentId, key }, first,
          resolveWaitMs({ wait: args.wait, waitSeconds: args.waitSeconds }, 0), extra);
        if (summary.status === "cancelled_wait") return { ...summary, ...extras, ...more };
        const view = codingTaskView(key, {
          id: String(summary.runId), status: summary.status as RunRecord["status"], text: String(summary.text ?? ""),
          output: summary.output ?? null, usage: summary.usage as RunRecord["usage"], error: (summary.error ?? null) as RunRecord["error"],
          filesChanged: (summary.filesChanged ?? []) as string[],
        }, { branch });
        return { ...summary, ...view, ...extras, ...more };
      };

      const existing = await d.tenantStub.resolveAgent(key);
      const existingStub = existing ? getAgentStub(d.env, existing.id) : null;
      // A retry of a task already started returns it, and changes nothing (not the agent, not its model).
      if (existingStub && args.requestId) {
        const prior = await existingStub.getRun(args.requestId, true).catch((err: unknown) => {
          if (extractApiError(err)?.status === 404) return null;
          throw err;
        });
        if (prior) return finish(existing!.id, prior, { retried: true });
      }

      const candidates = args.credential ? [args.credential] : githubCredentialCandidates(repo);
      const credential = await firstStoredCredential(d.env, tenantId, d.tenantStub, candidates);
      if (!credential) {
        throw new ApiError(404, "github_credential_not_found",
          `No stored credential holds a GitHub token for ${repo.url} (looked for ${candidates.join(", ")}). ${githubCredentialHint(candidates[0]!, repo.url).replaceAll("{{BASE_URL}}", d.publicOrigin)}. Then call delegate_task again.`);
      }
      const want = coderAgentInput({ preset, repo, credential, ...(args.model ? { model: args.model } : {}) });
      // The repository's agent is shared by its tasks: its configuration changes only when it differs, and never
      // while another task runs on it (that task would continue on another model or token).
      let agentId = existing?.id;
      let model = want.model;
      const state = existingStub ? await existingStub.getState().catch((err: unknown) => {
        if (extractApiError(err)?.code === "agent_not_initialized") return null;
        throw err;
      }) : null;
      if (!state || !coderAgentMatches(state, want)) {
        if (state && (state.status === "running" || state.activeRunId)) {
          throw new ApiError(409, "agent_busy",
            `Another task is running on ${key}, and this one needs a different model or credential (${state.model} -> ${want.model}). Retry once it finishes (get_run { agent: "${key}", runId: "${state.activeRunId ?? ""}" }), or leave model and credential as they are to queue behind it.`);
        }
        const agent = await d.upsertAgent({ key, ...want });
        agentId = agent.id;
        model = agent.model;
      }
      const run = await startPreparedRun(d.env, d.ctx, d.runCreds, agentId!, {
        ...coderRunInput({ task, repo, branch, budgetUsd, preset, ...(args.requestId ? { requestId: args.requestId } : {}) }),
        ...(notify ? { notify } : {}),
      });
      return finish(agentId!, run, { model, credential });
    },
    { scope: "agent:admin" });

  d.register("task_artifacts", "Get a run's diff or patch",
    "The changes a finished run made in its agent's git working copy (the agent's githubRepos repository, or the one git clone under /workspace), for any run:<agentKey>:<runId> (send_message, start_agent or delegate_task). " +
    "kind \"diff\" (default): the unified diff of the commits since base plus uncommitted and untracked files (git apply). kind \"patch\": a git format-patch mbox of the commits since base (git am); with only uncommitted changes it says so, use diff. " +
    `Returns filesChanged (status and path, at most 200, node_modules and package stores excluded and counted), base, baseCommit, head, and one page of at most maxBytes (default ${ARTIFACT_PAGE_BYTES}, at most ${ARTIFACT_MAX_PAGE_BYTES}); while truncated is true, call again with offset: nextOffset and append the pages in order. ` +
    "A delegate_task run defaults to its branch. An agent with no git working copy gets no_git_workspace: give it githubRepos. Runs one read-only git command in the agent's sandbox.",
    {
      taskId: z.string().min(1).describe("run:<agentKey>:<runId>, as send_message, start_agent, get_run or delegate_task return"),
      kind: z.enum(["diff", "patch"]).optional().describe("diff (default: commits since base plus uncommitted files) or patch (git format-patch of the commits since base)"),
      branch: z.string().min(1).optional().describe("Read this branch's commits instead of the working copy (default: the working copy, or a delegate_task's branch)"),
      base: z.string().min(1).optional().describe("Base branch, tag or commit (default: the remote's default branch)"),
      mountPath: z.string().min(1).optional().describe("The working copy's path under /workspace when the agent has several"),
      offset: z.number().int().min(0).optional().describe("Byte offset of the page: 0 (default), then the previous reply's nextOffset"),
      maxBytes: z.number().int().min(ARTIFACT_MIN_PAGE_BYTES).max(ARTIFACT_MAX_PAGE_BYTES).optional()
        .describe(`Page size in bytes (default ${ARTIFACT_PAGE_BYTES}, ${ARTIFACT_MIN_PAGE_BYTES} to ${ARTIFACT_MAX_PAGE_BYTES})`),
    },
    { readOnlyHint: true, destructiveHint: false, openWorldHint: false },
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
