/**
 * Core service for starting coding handoff tasks (`POST /v2/coding-tasks` and Hosted MCP's `delegate_task`).
 *
 * Validates inputs, enforces stored-credential permissions before reading any credential, probes GitHub repository
 * visibility in `mode: "patch"` so public repositories run without a token or credential scope, creates/reuses the
 * per-repo durable agent (`coder-<owner>--<name>` for PR mode, `patch-<owner>--<name>` for patch mode), and starts
 * the run.
 */
import type { AgentDO } from "./agent-do.ts";
import { getAgentStub } from "./agent/shared.ts";
import { startPreparedRun, type RunCredentials } from "./agent-run-start.ts";
import { assertMayUseStoredCredentials, firstStoredCredential } from "./credentials/github-use.ts";
import {
  coderAgentInput,
  coderAgentKey,
  coderAgentMatches,
  coderRunInput,
  delegateBudget,
  githubCredentialCandidates,
  missingGitHubCredentialMessage,
  normalizeCodingMode,
  parseRepoRef,
  resolveCodingPreset,
  taskBranch,
  type CodingTaskMode,
  type RepoRef,
} from "./lib/coding-task.ts";
import { CREDENTIAL_KEY_RE } from "./lib/egress-secrets.ts";
import { apiError } from "./lib/error-codes.ts";
import { GITHUB_TOKEN_AS_KEY, looksLikeGitHubToken } from "./lib/github-repos.ts";
import { fetchChecked } from "./lib/reliable.ts";
import { normalizeTaskNotify } from "./lib/task-notify.ts";
import type { getTenantStub } from "./tenant-rpc.ts";
import { ApiError, extractApiError, type AuthContext, type Env, type RpcStub, type RunRecord } from "./types.ts";

type TenantStub = ReturnType<typeof getTenantStub>;

export type GitHubRepoVisibilityProbe = "public" | "auth_required" | "unknown";

export interface StartCodingTaskInput {
  repo?: unknown;
  task?: unknown;
  prompt?: unknown;
  mode?: unknown;
  budgetUsd?: unknown;
  model?: unknown;
  preset?: unknown;
  credential?: unknown;
  notify?: unknown;
  requestId?: unknown;
}

export interface StartCodingTaskDeps {
  env: Env;
  ctx: Pick<ExecutionContext, "waitUntil">;
  auth: AuthContext;
  runCreds: RunCredentials;
  tenantStub: TenantStub;
  publicOrigin: string;
  upsertAgent: (args: { key: string } & Record<string, unknown>) => Promise<{ id: string; key: string; model: string }>;
  /** Overridable in unit tests; defaults to `probePublicGitHubRepo`. */
  probePublicRepo?: (repo: RepoRef) => Promise<GitHubRepoVisibilityProbe>;
}

export interface StartedCodingTask {
  agentId: string;
  agentKey: string;
  run: RunRecord;
  repo: string;
  mode: CodingTaskMode;
  preset: string;
  budgetUsd: number;
  branch: string;
  model?: string;
  credential?: string;
  retried: boolean;
}

const PROBE_TIMEOUT_MS = 5_000;

/**
 * Probes whether `repo` allows anonymous git clone/fetch (`git-upload-pack`) without authentication. Returns
 * `"public"` on HTTP 200, `"auth_required"` on 401/403/404, and `"unknown"` on network or transient errors.
 */
export async function probePublicGitHubRepo(repo: RepoRef): Promise<GitHubRepoVisibilityProbe> {
  let url = `${repo.url}.git/info/refs?service=git-upload-pack`;
  for (let hop = 0; hop < 2; hop++) {
    try {
      const res = await fetchChecked(url, {
        timeoutMs: PROBE_TIMEOUT_MS,
        stream: true,
        label: "github repo visibility probe",
        okStatuses: (s) => s === 200 || s === 301 || s === 302 || s === 307 || s === 308 || s === 401 || s === 403 || s === 404,
        init: { method: "GET", redirect: "manual", headers: { "User-Agent": "git/2.43.0" } },
      });
      await res.body?.cancel().catch(() => {});
      if (res.status === 200) return "public";
      if (res.status === 401 || res.status === 403 || res.status === 404) return "auth_required";
      const location = res.headers.get("location");
      if (!location) return "unknown";
      const next = new URL(location, url);
      if (next.protocol !== "https:" || next.hostname.toLowerCase() !== "github.com") return "unknown";
      url = next.toString();
    } catch {
      return "unknown";
    }
  }
  return "unknown";
}

/** Validates, resolves credentials, configures the per-repo agent, and starts a coding handoff run. */
export async function startCodingTask(deps: StartCodingTaskDeps, raw: StartCodingTaskInput): Promise<StartedCodingTask> {
  if (typeof raw.repo !== "string" || !raw.repo.trim()) {
    throw new ApiError(400, "invalid_request", "repo: expected a GitHub repository as owner/name or https://github.com/owner/name");
  }
  const mode = normalizeCodingMode(raw.mode);
  const notify = normalizeTaskNotify(deps.env, raw.notify);
  const rawTask = raw.task ?? raw.prompt;
  if (rawTask !== undefined && typeof rawTask !== "string") {
    throw new ApiError(400, "invalid_request", "task: must be a string");
  }
  const task = rawTask?.trim() ?? "";
  if (!task) throw new ApiError(400, "invalid_request", "Provide task (what to do)");
  if (task.length > 100_000) throw new ApiError(400, "invalid_request", "task: must be at most 100,000 characters");

  let credentialArg: string | undefined;
  if (raw.credential !== undefined) {
    if (typeof raw.credential !== "string") throw new ApiError(400, "invalid_request", "credential: must be a stored credential's key");
    if (looksLikeGitHubToken(raw.credential)) throw new ApiError(400, "invalid_request", GITHUB_TOKEN_AS_KEY);
    if (!CREDENTIAL_KEY_RE.test(raw.credential)) {
      throw new ApiError(400, "invalid_request", "credential: must be a stored credential's key (1 to 128 letters, digits, '_' and '-')");
    }
    credentialArg = raw.credential;
  }

  let requestId: string | undefined;
  if (raw.requestId !== undefined) {
    if (typeof raw.requestId !== "string" || !raw.requestId.trim() || raw.requestId.trim().length > 120) {
      throw new ApiError(400, "invalid_request", "requestId: must be a string of 1-120 characters");
    }
    requestId = raw.requestId.trim();
  }

  let modelArg: string | undefined;
  if (raw.model !== undefined) {
    if (typeof raw.model !== "string" || !raw.model.trim()) {
      throw new ApiError(400, "invalid_request", "model: must be a non-empty string");
    }
    modelArg = raw.model.trim();
  }

  let presetArg: string | undefined;
  if (raw.preset !== undefined) {
    if (typeof raw.preset !== "string" || !raw.preset.trim()) {
      throw new ApiError(400, "invalid_request", "preset: must be a non-empty string");
    }
    presetArg = raw.preset;
  }

  if (raw.budgetUsd !== undefined && typeof raw.budgetUsd !== "number") {
    throw new ApiError(400, "invalid_request", "budgetUsd: must be a positive number");
  }

  const repo = parseRepoRef(raw.repo);
  const preset = resolveCodingPreset(presetArg, mode);
  const budgetUsd = delegateBudget(raw.budgetUsd as number | undefined);

  // Before any credential is looked up: a caller who may not use stored credentials learns nothing about which exist.
  // Public repositories in `mode: "patch"` (without an explicit `credential`) need no stored credential or scope.
  if (mode === "pr" || credentialArg !== undefined) {
    await assertMayUseStoredCredentials(deps.tenantStub, deps.auth);
  }

  const key = await coderAgentKey(repo, mode);
  const branch = taskBranch(task, requestId);

  const existing = await deps.tenantStub.resolveAgent(key);
  const existingStub: RpcStub<AgentDO> | null = existing ? getAgentStub(deps.env, existing.id) : null;
  if (existingStub && requestId) {
    const prior = await existingStub.getRun(requestId, true).catch((err: unknown) => {
      if (extractApiError(err)?.status === 404) return null;
      throw err;
    });
    if (prior) {
      return {
        agentId: existing!.id,
        agentKey: key,
        run: prior,
        repo: repo.url,
        mode,
        preset: preset.slug,
        budgetUsd,
        branch,
        retried: true,
      };
    }
  }

  let statePromise: Promise<Awaited<ReturnType<RpcStub<AgentDO>["getState"]>> | null> | undefined;
  const getState = () => {
    if (!existingStub) return Promise.resolve(null);
    statePromise ??= existingStub.getState().catch((err: unknown) => {
      if (extractApiError(err)?.code === "agent_not_initialized") return null;
      throw err;
    });
    return statePromise;
  };

  let credential: string | null = null;
  const tenantId = deps.auth.tenantId;
  if (mode === "pr") {
    const candidates = credentialArg ? [credentialArg] : githubCredentialCandidates(repo);
    credential = await firstStoredCredential(deps.env, tenantId, deps.tenantStub, candidates);
    if (!credential) {
      throw new ApiError(404, "github_credential_not_found", missingGitHubCredentialMessage({
        repoUrl: repo.url, candidates, publicOrigin: deps.publicOrigin, mode,
      }));
    }
  } else if (credentialArg !== undefined) {
    const candidates = [credentialArg];
    credential = await firstStoredCredential(deps.env, tenantId, deps.tenantStub, candidates);
    if (!credential) {
      throw new ApiError(404, "github_credential_not_found", missingGitHubCredentialMessage({
        repoUrl: repo.url, candidates, publicOrigin: deps.publicOrigin, mode,
      }));
    }
  } else {
    const visibility = await (deps.probePublicRepo ?? probePublicGitHubRepo)(repo);
    if (visibility === "auth_required") {
      await assertMayUseStoredCredentials(deps.tenantStub, deps.auth);
      const candidates = githubCredentialCandidates(repo);
      credential = await firstStoredCredential(deps.env, tenantId, deps.tenantStub, candidates);
      if (!credential) {
        throw new ApiError(404, "github_credential_not_found", missingGitHubCredentialMessage({
          repoUrl: repo.url, candidates, publicOrigin: deps.publicOrigin, mode,
        }));
      }
    } else if (visibility === "unknown") {
      const existingCred = (await getState())?.githubRepos?.[0]?.credential;
      if (existingCred) {
        await assertMayUseStoredCredentials(deps.tenantStub, deps.auth);
        credential = existingCred;
      } else {
        let mayUseCreds = false;
        try {
          await assertMayUseStoredCredentials(deps.tenantStub, deps.auth);
          mayUseCreds = true;
        } catch (err) {
          if (extractApiError(err)?.status !== 403) throw err;
        }
        if (mayUseCreds) {
          credential = await firstStoredCredential(deps.env, tenantId, deps.tenantStub, githubCredentialCandidates(repo));
        }
        if (!credential) {
          throw apiError(
            "github_probe_unavailable",
            `Could not verify whether ${repo.url} is public (GitHub returned a transient error or timed out) and no usable stored GitHub credential was found. Retry in a moment, or pass a stored credential key.`,
          );
        }
      }
    }
  }

  const want = coderAgentInput({ preset, repo, credential, ...(modelArg ? { model: modelArg } : {}), mode });
  let agentId = existing?.id;
  let model = want.model;
  const state = await getState();
  if (!state || !coderAgentMatches(state, want)) {
    if (state && (state.status === "running" || state.activeRunId)) {
      throw new ApiError(409, "agent_busy",
        `Another task is running on ${key}, and this one needs a different model or credential (${state.model} -> ${want.model}). Retry once it finishes (get_run { agent: "${key}", runId: "${state.activeRunId ?? ""}" }), or leave model and credential as they are to queue behind it.`);
    }
    const agent = await deps.upsertAgent({ key, ...want });
    agentId = agent.id;
    model = agent.model;
  }

  const run = await startPreparedRun(deps.env, deps.ctx, deps.runCreds, agentId!, {
    ...coderRunInput({
      task,
      repo,
      branch,
      budgetUsd,
      preset,
      mode,
      ...(requestId ? { requestId } : {}),
    }),
    ...(notify ? { notify } : {}),
  });

  return {
    agentId: agentId!,
    agentKey: key,
    run,
    repo: repo.url,
    mode,
    preset: preset.slug,
    budgetUsd,
    branch,
    model,
    ...(credential ? { credential } : {}),
    retried: false,
  };
}
