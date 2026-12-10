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
import { GITHUB_TOKEN_AS_KEY, githubCredentialHint, looksLikeGitHubToken } from "./lib/github-repos.ts";
import { DeadlineError, fetchChecked, sleep, withTimeout } from "./lib/reliable.ts";
import { isRunInFlight } from "./run-poll.ts";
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

/** Response metadata shared by `POST /v2/coding-tasks` and Hosted MCP's `delegate_task`. */
export function codingTaskExtras(s: StartedCodingTask) {
  return {
    repo: s.repo,
    mode: s.mode,
    preset: s.preset,
    budgetUsd: s.budgetUsd,
    ...(s.model ? { model: s.model } : {}),
    ...(s.credential ? { credential: s.credential } : {}),
    ...(s.retried ? { retried: true } : {}),
  };
}

const PROBE_STATUSES = new Set([200, 301, 302, 307, 308, 401, 403, 404]);

/** Probes whether `repo` allows anonymous git clone/fetch without auth (`public`, `auth_required`, or `unknown`). */
export async function probePublicGitHubRepo(repo: RepoRef): Promise<GitHubRepoVisibilityProbe> {
  let url = `${repo.url}.git/info/refs?service=git-upload-pack`;
  for (let hop = 0; hop < 2; hop++) {
    try {
      const res = await fetchChecked(url, {
        timeoutMs: 5_000,
        stream: true,
        label: "github repo visibility probe",
        okStatuses: (s) => PROBE_STATUSES.has(s),
        init: { method: "GET", redirect: "manual", headers: { "User-Agent": "git/2.43.0" } },
      });
      await res.body?.cancel().catch(() => {});
      if (res.status === 200) return "public";
      if (res.status >= 400) return "auth_required";
      const loc = res.headers.get("location");
      if (!loc) return "unknown";
      const next = new URL(loc, url);
      if (next.protocol !== "https:" || next.hostname.toLowerCase() !== "github.com") return "unknown";
      url = next.toString();
    } catch {
      return "unknown";
    }
  }
  return "unknown";
}

const bad = (msg: string) => new ApiError(400, "invalid_request", msg);

function optStr(val: unknown, name: string, max?: number): string | undefined {
  if (val === undefined) return undefined;
  const s = typeof val === "string" ? val.trim() : "";
  if (!s || (max !== undefined && s.length > max)) throw bad(max ? `${name}: 1-${max} chars` : `${name}: non-empty string`);
  return s;
}

/** Validates, resolves credentials, configures the per-repo agent, and starts a coding handoff run. */
export async function startCodingTask(deps: StartCodingTaskDeps, raw: StartCodingTaskInput): Promise<StartedCodingTask> {
  if (typeof raw.repo !== "string" || !raw.repo.trim()) throw bad("repo: owner/name or GitHub URL");
  const mode = normalizeCodingMode(raw.mode);
  const notify = normalizeTaskNotify(deps.env, raw.notify);
  const rawTask = raw.task ?? raw.prompt;
  if (rawTask !== undefined && typeof rawTask !== "string") throw bad("task: must be string");
  const task = rawTask?.trim() ?? "";
  if (!task || task.length > 100_000) throw bad("task: 1-100,000 chars required");

  let credentialArg: string | undefined;
  if (raw.credential !== undefined) {
    if (typeof raw.credential !== "string") throw bad("credential: stored credential key");
    if (looksLikeGitHubToken(raw.credential)) throw bad(GITHUB_TOKEN_AS_KEY);
    if (!CREDENTIAL_KEY_RE.test(raw.credential)) throw bad("credential: 1-128 chars [A-Za-z0-9_-]");
    credentialArg = raw.credential;
  }

  const requestId = optStr(raw.requestId, "requestId", 120);
  const modelArg = optStr(raw.model, "model");
  const presetArg = optStr(raw.preset, "preset");
  if (raw.budgetUsd !== undefined && typeof raw.budgetUsd !== "number") throw bad("budgetUsd: positive number");

  const repo = parseRepoRef(raw.repo);
  const preset = resolveCodingPreset(presetArg, mode);
  const budgetUsd = delegateBudget(raw.budgetUsd as number | undefined);

  if (mode === "pr" || credentialArg !== undefined) await assertMayUseStoredCredentials(deps.tenantStub, deps.auth);

  const key = await coderAgentKey(repo, mode);
  const branch = taskBranch(task, requestId);
  const mk = (agentId: string, run: RunRecord, retried: boolean, more?: { model?: string; credential?: string }): StartedCodingTask => ({
    agentId, agentKey: key, run, repo: repo.url, mode, preset: preset.slug, budgetUsd, branch, retried, ...more,
  });

  const existing = await deps.tenantStub.resolveAgent(key);
  const existingStub: RpcStub<AgentDO> | null = existing ? getAgentStub(deps.env, existing.id) : null;
  if (existingStub && requestId) {
    const prior = await existingStub.getRun(requestId, true).catch((err: unknown) => {
      if (extractApiError(err)?.status === 404) return null;
      throw err;
    });
    if (prior) return mk(existing!.id, prior, true);
  }

  let statePromise: Promise<Awaited<ReturnType<RpcStub<AgentDO>["getState"]>> | null> | undefined;
  const getState = () => (statePromise ??= existingStub
    ? existingStub.getState().catch((err: unknown) => (extractApiError(err)?.code === "agent_not_initialized" ? null : Promise.reject(err)))
    : Promise.resolve(null));

  let credential: string | null = null;
  const tenantId = deps.auth.tenantId;
  const requireCred = async (candidates: string[]) => {
    const found = await firstStoredCredential(deps.env, tenantId, deps.tenantStub, candidates);
    if (found) return found;
    throw new ApiError(404, "github_credential_not_found", missingGitHubCredentialMessage({
      repoUrl: repo.url, candidates, publicOrigin: deps.publicOrigin, mode,
    }));
  };
  if (mode === "pr" || credentialArg !== undefined) {
    credential = await requireCred(credentialArg ? [credentialArg] : githubCredentialCandidates(repo));
  } else {
    const visibility = await (deps.probePublicRepo ?? probePublicGitHubRepo)(repo);
    if (visibility === "auth_required") {
      await assertMayUseStoredCredentials(deps.tenantStub, deps.auth);
      credential = await requireCred(githubCredentialCandidates(repo));
    } else if (visibility === "unknown") {
      const existingCred = (await getState())?.githubRepos?.[0]?.credential;
      try {
        await assertMayUseStoredCredentials(deps.tenantStub, deps.auth);
        credential = existingCred ?? await firstStoredCredential(deps.env, tenantId, deps.tenantStub, githubCredentialCandidates(repo));
      } catch (err) {
        if (existingCred || extractApiError(err)?.status !== 403) throw err;
      }
      if (!credential) {
        const candidates = githubCredentialCandidates(repo);
        const hint = githubCredentialHint(candidates[0]!, repo.url, { readOnly: true }).replaceAll("{{BASE_URL}}", deps.publicOrigin);
        throw apiError("github_probe_unavailable",
          `Cannot verify whether ${repo.url} is public (the GitHub check timed out or failed transiently) and no stored credential was found. Retry shortly, or pass a stored credential key. ${hint}`);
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
    ...coderRunInput({ task, repo, branch, budgetUsd, preset, mode, ...(requestId ? { requestId } : {}) }),
    ...(notify ? { notify } : {}),
  });

  return mk(agentId!, run, false, { model, ...(credential ? { credential } : {}) });
}

/** Waits up to `waitMs` (capped at `MAX_WAIT_SECONDS`) for a newly started coding run to settle. */
export async function waitForCodingRunCapped(stub: RpcStub<AgentDO>, run: RunRecord, waitMs: number, signal?: AbortSignal): Promise<RunRecord> {
  const deadline = Date.now() + waitMs;
  while (waitMs > 0 && isRunInFlight(run.status) && !signal?.aborted) {
    const left = deadline - Date.now();
    if (left <= 0) break;
    try {
      await sleep(Math.min(250, left), signal);
      run = await withTimeout(() => stub.getRun(run.id), Math.max(500, Math.min(2_000, deadline - Date.now() + 500)), "coding wait", { signal });
    } catch (err) {
      if (err instanceof DeadlineError || signal?.aborted) break;
      throw err;
    }
  }
  return run;
}
