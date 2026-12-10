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
import { type RunCredentials } from "./agent-run-start.ts";
import { assertTenantScope } from "./auth.ts";
import { codingTaskExtras, startCodingTask } from "./coding-tasks.ts";
import { MAX_WAIT_SECONDS, parseTaskId, resolveWaitMs, waitSecondsSchema } from "./run-poll.ts";
import { normalizeSandboxInput } from "./lib/agent-policy.ts";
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

const POLL_MS = 2_000;

/** The server instructions' line about coding handoff (appended to hosted-mcp.ts's). */
export const CODING_MCP_INSTRUCTIONS =
  "- Coding handoff: delegate_task({ repo: \"owner/name\", task, mode?, budgetUsd? }): mode \"pr\" (default) pushes and opens a PR (needs stored GitHub token; never pass a token); mode \"patch\" clones read-only (no token for public repos), commits locally without pushing, and returns { branch, head, base, summary, testsPassed } (no prUrl). Poll task_status({ taskId, cursor }); task_artifacts({ taskId, kind: \"patch\" | \"diff\" }) returns changes.\n" +
  "- Changes from any run (no push): attach githubRepos (or clone under /workspace), run send_message, then task_artifacts({ taskId: \"run:<agentKey>:<runId>\", kind: \"diff\" | \"patch\" }); page with offset: nextOffset while truncated.";

const TOKEN_REFUSED =
  "githubRepos take url, credential, checkout, branch, mountPath, readOnly. A GitHub token is never accepted over MCP (store via PUT /v2/credentials/<key>, allowedHosts github.com and api.github.com).";

const githubRepoSchema = z.strictObject({
  url: z.string().min(1).describe("https://github.com/<owner>/<repo> (no .git)"),
  credential: z.string().min(1).max(128).nullable().optional()
    .describe("Stored credential key (PUT /v2/credentials/<key>; never pass a token). Omit to keep existing (none for public read-only); null clears"),
  checkout: z.union([
    z.strictObject({ type: z.literal("branch"), name: z.string().min(1) }),
    z.strictObject({ type: z.literal("commit"), sha: z.string().min(7) }),
  ]).optional().describe("Branch or commit (default branch). Fixed once attached"),
  branch: z.string().min(1).optional().describe("Branch shorthand"),
  mountPath: z.string().min(1).optional().describe("Path under /workspace (default /workspace/<repo>)"),
  readOnly: z.boolean().optional().describe("Read-only clone (no pushurl/GH_TOKEN, fetch-only creds)"),
}, { error: (iss) => (iss.code === "unrecognized_keys" ? TOKEN_REFUSED : undefined) });

/**
 * The coding fields of `upsert_agent` and `start_agent` (the core's `githubRepos`, `sandbox` and `network`, as
 * `PUT /v2/agents/:key` takes them, without a token).
 */
export const codingAgentFieldsSchema = {
  githubRepos: z.array(githubRepoSchema).max(16).nullable().optional()
    .describe("GitHub repos cloned before runs (auth via stored credential; null detaches)"),
  sandbox: z.record(z.string(), z.unknown()).nullable().optional()
    .describe("Sandbox: { packages?, setup?, env?, files?, services?, layout?, instanceType?, idleTimeoutSeconds?, prewarm? }; null resets"),
  network: z.strictObject({
    allowedHosts: z.array(z.string()).optional(),
    blockedHosts: z.array(z.string()).optional(),
    packageManagers: z.boolean().optional(),
  }).nullable().optional()
    .describe("Egress: { allowedHosts } (include github.com, api.github.com for repos) or { blockedHosts }; null unrestricted"),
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

interface McpExtraLike {
  signal: AbortSignal;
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
  followRun: (
    stub: RpcStub<AgentDO>, agent: { id: string; key: string }, run: RunRecord, waitMs: number, extra: McpExtraLike,
    cursor?: number, shape?: { extend?: (run: RunRecord) => Record<string, unknown> },
  ) => Promise<Record<string, any>>;
  /** hosted-mcp.ts's upsert (the same as `upsert_agent`). */
  upsertAgent: (args: { key: string } & Record<string, unknown>) => Promise<{ id: string; key: string; model: string }>;
}

export function registerCodingTools(d: CodingToolDeps): void {
  d.register("delegate_task", "Delegate a coding task",
    `Hand a coding task on GitHub to a cloud agent: default mode "pr" works on camelrun/<task>, runs tests, commits, pushes and opens a pull request using a stored GitHub token (PUT /v2/credentials/github-<owner>-<repo>, github-<owner>, or github; never pass a token). ` +
    `Mode "patch" clones read-only (no token for public repos; optional read-only stored credential for private), commits locally with pushing/PRs disabled, answering { branch, head, base, summary, testsPassed } without prUrl for task_artifacts. ` +
    `Returns immediately (or waits up to ${MAX_WAIT_SECONDS}s) with taskId run:<agentKey>:<runId>; poll task_status. Reuses one agent per repo+mode (coder-/patch-); budgetUsd defaults ${DELEGATE_DEFAULT_BUDGET_USD}, max ${DELEGATE_MAX_BUDGET_USD}.`,
    {
      repo: z.string().min(1).describe("GitHub repo: owner/name or URL"),
      task: z.string().min(1).max(100_000).optional().describe("Task instructions"),
      prompt: z.string().min(1).max(100_000).optional().describe("Alias for task"),
      mode: z.enum(["pr", "patch"]).optional()
        .describe("pr (default: pushes+PR; needs stored token) or patch (read-only clone, no token for public, local commits for task_artifacts)"),
      budgetUsd: z.number().positive().max(DELEGATE_MAX_BUDGET_USD).optional()
        .describe(`Spend limit USD (default ${DELEGATE_DEFAULT_BUDGET_USD}, max ${DELEGATE_MAX_BUDGET_USD})`),
      model: z.string().min(1).optional().describe("Model ID (default azure/gpt-6.2-sol)"),
      preset: z.string().min(1).optional().describe("Preset (camelrun/coder or camelrun/coder-patch)"),
      credential: z.string().min(1).max(128).optional()
        .describe("Stored GitHub credential key (auto-resolves github-<owner>-<repo>, github-<owner>, github; omitted on public patch repos)"),
      notify: z.strictObject({ webhook: z.string().url() }).optional()
        .describe("Signed webhook POST on settle; secret at GET /v2/webhooks/notify-secret"),
      requestId: z.string().min(1).max(120).optional()
        .describe("Idempotency key"),
      wait: z.boolean().optional().describe(`Wait up to ${MAX_WAIT_SECONDS}s (keeps running either way)`),
      waitSeconds: waitSecondsSchema.optional()
        .describe(`Wait seconds (0-${MAX_WAIT_SECONDS}, default 0)`),
    },
    { readOnlyHint: false, destructiveHint: false, openWorldHint: true },
    async (args, extra) => {
      if (d.auth.kind !== "oauth") assertTenantScope(d.auth, "agent:run");
      const { wait, waitSeconds, ...taskInput } = args;
      const started = await startCodingTask({
        env: d.env, ctx: d.ctx, auth: d.auth, runCreds: d.runCreds,
        tenantStub: d.tenantStub, publicOrigin: d.publicOrigin, upsertAgent: d.upsertAgent,
      }, taskInput);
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
    "Diff or format-patch mbox of a finished run's git working copy (any run:<agentKey>:<runId>). " +
    `Returns filesChanged (max 200, caches excluded), base, baseCommit, head, and paged bytes (default ${ARTIFACT_PAGE_BYTES}, max ${ARTIFACT_MAX_PAGE_BYTES}; poll offset: nextOffset while truncated).`,
    {
      taskId: z.string().min(1).describe("run:<agentKey>:<runId>"),
      kind: z.enum(["diff", "patch"]).optional().describe("diff (commits+uncommitted, default) or patch (git format-patch mbox)"),
      branch: z.string().min(1).optional().describe("Branch to inspect"),
      base: z.string().min(1).optional().describe("Base branch, tag, or commit"),
      mountPath: z.string().min(1).optional().describe("Mount path under /workspace"),
      offset: z.number().int().min(0).optional().describe("Byte offset (default 0)"),
      maxBytes: z.number().int().min(ARTIFACT_MIN_PAGE_BYTES).max(ARTIFACT_MAX_PAGE_BYTES).optional()
        .describe(`Page size bytes (default ${ARTIFACT_PAGE_BYTES}, max ${ARTIFACT_MAX_PAGE_BYTES})`),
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
