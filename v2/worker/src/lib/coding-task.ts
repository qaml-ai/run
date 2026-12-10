/**
 * Coding handoff: a local coding agent (Claude Code, Codex, OpenCode) hands one repository task to a cloud agent,
 * which works on a branch, runs the tests, and either pushes + opens a pull request (`mode: "pr"`, default) or commits
 * locally with push disabled (`mode: "patch"`). The core of `POST /v2/coding-tasks`, Hosted MCP's `delegate_task` and
 * `task_artifacts` (hosted-mcp-coding.ts, a thin adapter), and `GET /v2/presets`.
 *
 * - **Presets** are built-in agent configurations (`camelrun/coder`, `camelrun/coder-patch`): builtins, instructions,
 *   structured output and a default model. Not tenant definitions (those live in the TenantDO and can be edited): a
 *   preset is code, the same on every account, and a request may override its model.
 * - **Repository and token.** A task names a GitHub repository (`owner/name` or its URL). In `"pr"` mode (or private
 *   `"patch"` clones), its token is a credential the person stored themselves (`PUT /v2/credentials/:key`, never through
 *   the model), referenced by key (`githubRepos[].credential`, lib/github-repos.ts); the egress gateway puts it only in
 *   the Authorization header of requests to github.com and api.github.com, so it never enters the sandbox. Public repos
 *   in `"patch"` mode need no credential; private repos in `"patch"` mode restrict any credential to read-only git
 *   clone/fetch and never expose `GH_TOKEN`/`GITHUB_TOKEN`.
 * - **Agent per repository and mode.** PR tasks reuse `coder-<owner>--<name>`; patch tasks reuse `patch-<owner>--<name>`.
 *   Separate agent keys guarantee PR mode's write credentials and patch mode's disabled push config never corrupt each
 *   other's clone, while each mode still reuses its persistent clone across tasks (and tasks within a mode serialize).
 * - **Task handle** `run:<agentKey>:<runId>` (run-poll.ts `runTaskId`/`parseTaskId`, shared with `task_status`).
 * - **Diff and patch** of a finished task: lib/run-artifacts.ts (`readRunArtifact`), which serves any run, not only
 *   coding tasks; a task's branch comes from its output (`coderOutput`).
 */
import { ApiError, type RunRecord } from "../types.ts";
import { runTaskId } from "../run-poll.ts";
import { apiError } from "./error-codes.ts";
import { githubCredentialHint } from "./github-repos.ts";

// ---- Modes ----

export type CodingTaskMode = "pr" | "patch";
export const CODING_TASK_MODES: readonly CodingTaskMode[] = ["pr", "patch"];

/** Validates `mode` (`"pr"` by default, or `"patch"`); anything else is `400 invalid_coding_mode`. */
export function normalizeCodingMode(raw: unknown): CodingTaskMode {
  if (raw === undefined) return "pr";
  if (raw === "pr" || raw === "patch") return raw;
  throw apiError("invalid_coding_mode", `mode: expected "pr" or "patch" (got ${typeof raw === "string" ? `'${raw.slice(0, 40)}'` : String(raw)})`);
}

// ---- Presets ----

/** The default model of the coder preset: the strongest platform model the PR runs already use (no claude-* default). */
export const CODER_DEFAULT_MODEL = "azure/gpt-6.2-sol";
export const CODER_PRESET_SLUG = "camelrun/coder";
export const CODER_PATCH_PRESET_SLUG = "camelrun/coder-patch";

/** What a PR coding run answers with (its `output`). */
export const CODER_OUTPUT_SCHEMA = {
  type: "object",
  properties: {
    prUrl: { type: ["string", "null"], description: "The pull request's URL, or null when none was opened" },
    branch: { type: "string", description: "The branch the change was pushed to" },
    summary: { type: "string", description: "At most 5 lines: what changed and why" },
    testsPassed: { type: ["boolean", "null"], description: "Whether the repository's tests passed; null when there are none or they could not run" },
  },
  required: ["prUrl", "branch", "summary", "testsPassed"],
  additionalProperties: false,
} as const;

/** What a patch-mode coding run answers with (its `output`): no PR, commits kept locally for `task_artifacts`. */
export const CODER_PATCH_OUTPUT_SCHEMA = {
  type: "object",
  properties: {
    branch: { type: "string", description: "The local branch the changes were committed to" },
    head: { type: "string", description: "The full 40-character HEAD commit SHA on the branch" },
    base: { type: "string", description: "The full 40-character base commit SHA the branch started from (git merge-base)" },
    summary: { type: "string", description: "At most 5 lines: what changed and why" },
    testsPassed: { type: ["boolean", "null"], description: "Whether the repository's tests passed; null when there are none or they could not run" },
  },
  required: ["branch", "head", "base", "summary", "testsPassed"],
  additionalProperties: false,
} as const;

export const CODER_INSTRUCTIONS = [
  "You are a careful software engineer working in a GitHub repository cloned into your workspace.",
  "For each task:",
  "1. Start from the repository's up-to-date default branch: `git fetch origin` then `git checkout -B <branch> origin/HEAD`, with the branch name the task gives (it starts with `camelrun/`). Never commit to the default branch.",
  "2. Read the repository's conventions first: AGENTS.md, CLAUDE.md, CONTRIBUTING.md and the README, where they exist, and follow them.",
  "3. Make the change, small and focused on the task.",
  "4. Run the repository's tests (or the subset that covers the change) and fix what your change broke. If there are no tests or they cannot run here, say so.",
  "5. Commit with a clear message, `git push -u origin <branch>`, and open a pull request with `gh pr create` (title and body describing the change and how it was tested).",
  "6. Reply with the pull request's URL and a summary of at most 5 lines.",
  "Never print, echo or upload GH_TOKEN, GITHUB_TOKEN or any other credential variable.",
].join("\n");

export const CODER_PATCH_INSTRUCTIONS = [
  "You are a careful software engineer working in a read-only clone of a GitHub repository in your workspace.",
  "For each task:",
  "1. Start from the repository's up-to-date default branch: `git fetch origin` then `git checkout -B <branch> origin/HEAD`, with the branch name the task gives (it starts with `camelrun/`). Never commit to the default branch.",
  "2. Read the repository's conventions first: AGENTS.md, CLAUDE.md, CONTRIBUTING.md and the README, where they exist, and follow them.",
  "3. Make the change, small and focused on the task.",
  "4. Run the repository's tests (or the subset that covers the change) and fix what your change broke. If there are no tests or they cannot run here, say so.",
  "5. Commit your changes locally on `<branch>` with a clear message. NEVER run `git push`, `gh pr create`, or open a pull request — pushing and GitHub API writes are disabled in this mode; the caller retrieves your commits via task_artifacts.",
  "6. Record `base` (`git merge-base origin/HEAD HEAD`) and `head` (`git rev-parse HEAD`), and reply with branch, head, base, testsPassed, and a summary of at most 5 lines.",
  "Never print, echo or upload GH_TOKEN, GITHUB_TOKEN or any other credential variable.",
].join("\n");

export interface AgentPreset {
  slug: string;
  title: string;
  description: string;
  /** The default model; a request's `model` overrides it. */
  model: string;
  builtins: Array<"files" | "bash">;
  instructions: string;
  outputSchema: Record<string, unknown>;
}

export const CODER_PRESET: AgentPreset = {
  slug: CODER_PRESET_SLUG,
  title: "Coder",
  description: "Works on a new branch camelrun/<task>, follows the repository's AGENTS.md/CLAUDE.md, runs its tests, commits, pushes and opens a pull request; answers {prUrl, branch, summary, testsPassed}.",
  model: CODER_DEFAULT_MODEL,
  builtins: ["files", "bash"],
  instructions: CODER_INSTRUCTIONS,
  outputSchema: CODER_OUTPUT_SCHEMA as unknown as Record<string, unknown>,
};

export const CODER_PATCH_PRESET: AgentPreset = {
  slug: CODER_PATCH_PRESET_SLUG,
  title: "Coder (patch-only)",
  description: "Works on a new local branch camelrun/<task> in a read-only clone without pushing or opening a PR, runs tests, commits locally; answers {branch, head, base, summary, testsPassed}. Retrieve changes via task_artifacts.",
  model: CODER_DEFAULT_MODEL,
  builtins: ["files", "bash"],
  instructions: CODER_PATCH_INSTRUCTIONS,
  outputSchema: CODER_PATCH_OUTPUT_SCHEMA as unknown as Record<string, unknown>,
};

export const PRESETS: Readonly<Record<string, AgentPreset>> = {
  [CODER_PRESET_SLUG]: CODER_PRESET,
  [CODER_PATCH_PRESET_SLUG]: CODER_PATCH_PRESET,
};

/** A preset by slug (`camelrun/coder`, `camelrun/coder-patch`, or short `coder` / `coder-patch`); unknown: `404 preset_not_found`. */
export function getPreset(raw: string | undefined): AgentPreset {
  const slug = (raw ?? CODER_PRESET_SLUG).trim();
  const preset = PRESETS[slug] ?? PRESETS[`camelrun/${slug}`];
  if (!preset) throw new ApiError(404, "preset_not_found", `Unknown preset '${slug.slice(0, 80)}'. Presets: ${Object.keys(PRESETS).join(", ")}`);
  return preset;
}

/** Picks the preset for `mode` (defaulting to `camelrun/coder` for `pr` and `camelrun/coder-patch` for `patch`). */
export function resolveCodingPreset(raw: string | undefined, mode: CodingTaskMode): AgentPreset {
  if (raw === undefined) return mode === "patch" ? CODER_PATCH_PRESET : CODER_PRESET;
  const requested = getPreset(raw);
  if (mode === "patch" && requested.slug === CODER_PRESET_SLUG) {
    throw new ApiError(400, "invalid_request", `preset '${requested.slug}' is for mode: "pr" (omit preset or use '${CODER_PATCH_PRESET_SLUG}' for mode: "patch")`);
  }
  if (mode === "pr" && requested.slug === CODER_PATCH_PRESET_SLUG) {
    throw new ApiError(400, "invalid_request", `preset '${requested.slug}' is for mode: "patch" (omit preset or use '${CODER_PRESET_SLUG}' for mode: "pr")`);
  }
  return requested;
}

// ---- Repository ----

export interface RepoRef {
  owner: string;
  name: string;
  /** `https://github.com/<owner>/<name>`, the form `githubRepos[].url` takes. */
  url: string;
}

const OWNER_RE = /^[A-Za-z0-9](?:[A-Za-z0-9]|-(?=[A-Za-z0-9])){0,38}$/;
const NAME_RE = /^[A-Za-z0-9._-]{1,100}$/;

/**
 * `owner/name`, `github.com/owner/name` or `https://github.com/owner/name(.git)(/)`; anything else is a 400. The result
 * is lowercase (GitHub ignores case), so `Acme/App` and `acme/app` are one repository: one agent, one clone, one
 * token document.
 */
export function parseRepoRef(raw: string): RepoRef {
  const text = raw.trim();
  const m = /^(?:(?:https:\/\/)?(?:www\.)?github\.com\/)?([^/\s]+)\/([^/\s]+?)(?:\.git)?\/?$/i.exec(text);
  const owner = m?.[1];
  const name = m?.[2];
  if (!owner || !name || !OWNER_RE.test(owner) || !NAME_RE.test(name) || name === "." || name === ".." || (/^[a-z]+:/i.test(text) && !/^https:\/\//i.test(text))) {
    throw new ApiError(400, "invalid_request", `repo: expected a GitHub repository as owner/name or https://github.com/owner/name (got '${text.includes("@") ? "[a value with credentials, not shown]" : text.slice(0, 120)}')`);
  }
  const o = owner.toLowerCase();
  const n = name.toLowerCase();
  return { owner: o, name: n, url: `https://github.com/${o}/${n}` };
}

/**
 * The durable agent of a repository's coding tasks: `coder-<owner>--<name>` for PR mode, `patch-<owner>--<name>` for
 * patch mode, lowercase (GitHub names ignore case). Separate prefixes guarantee PR mode's write credentials and patch
 * mode's read-only clone never corrupt each other. An owner never holds `--` or ends in `-`, so two repositories
 * never share a key; a key over 80 characters ends in a hash of the mode and repository instead.
 */
export async function coderAgentKey(repo: RepoRef, mode: CodingTaskMode = "pr"): Promise<string> {
  const prefix = mode === "patch" ? "patch" : "coder";
  const key = `${prefix}-${repo.owner}--${repo.name}`.toLowerCase();
  if (key.length <= 80) return key;
  const seed = mode === "patch" ? `patch:${repo.owner}/${repo.name}` : `${repo.owner}/${repo.name}`;
  const digest = new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(seed.toLowerCase())));
  const hex = Array.from(digest.slice(0, 6), (b) => b.toString(16).padStart(2, "0")).join("");
  return `${key.slice(0, 67)}-${hex}`;
}

/**
 * Error text for `404 github_credential_not_found`: states that an agent cannot store credentials, what a person must
 * do to store one, and that `mode: "patch"` works for public repositories without any GitHub token.
 */
export function missingGitHubCredentialMessage(opts: {
  repoUrl: string;
  candidates: readonly string[];
  publicOrigin: string;
  mode: CodingTaskMode;
}): string {
  const hint = githubCredentialHint(opts.candidates[0]!, opts.repoUrl, { readOnly: opts.mode === "patch" }).replaceAll("{{BASE_URL}}", opts.publicOrigin);
  if (opts.mode === "patch") {
    return `No stored credential holds a GitHub token for ${opts.repoUrl} (repository not found, or private; looked for ${opts.candidates.join(", ")}). Public repositories work without any token in mode: "patch"; verify the owner/name if it is public, or have a person store a read-only token if it is private. ${hint}. Then call delegate_task again.`;
  }
  return `No stored credential holds a GitHub token for ${opts.repoUrl} (looked for ${opts.candidates.join(", ")}). ${hint}. If this is a public repository and you do not need a pull request or push, call delegate_task with mode: "patch" (works without any GitHub token and returns changes via task_artifacts). Otherwise store the credential and call delegate_task again.`;
}

/**
 * The credential keys a task on `repo` looks for, in order, when it names none: `github-<owner>-<name>` (one repo's
 * fine-grained token), `github-<owner>` (an organization's), `github` (the account's). The task's result names the
 * one used. Characters a key cannot hold become `_`.
 */
export function githubCredentialCandidates(repo: RepoRef): string[] {
  const clean = (s: string) => s.toLowerCase().replace(/[^a-z0-9_-]/g, "_");
  return [`github-${clean(repo.owner)}-${clean(repo.name)}`.slice(0, 128), `github-${clean(repo.owner)}`, "github"];
}

// ---- Budget ----

export const DELEGATE_DEFAULT_BUDGET_USD = 1;
/** A ceiling for one unattended task: a typical coding run costs cents; this stops a runaway, not real work. */
export const DELEGATE_MAX_BUDGET_USD = 25;

export function delegateBudget(raw: number | undefined): number {
  if (raw === undefined) return DELEGATE_DEFAULT_BUDGET_USD;
  if (!Number.isFinite(raw) || raw <= 0 || raw > DELEGATE_MAX_BUDGET_USD) {
    throw new ApiError(400, "invalid_request", `budgetUsd: must be more than 0 and at most ${DELEGATE_MAX_BUDGET_USD} (default ${DELEGATE_DEFAULT_BUDGET_USD})`);
  }
  return raw;
}

// ---- Branch and prompt ----

/**
 * `camelrun/<slug of the task's first words>-<4 characters>`: a valid, new git branch name. The 4 characters are random,
 * or derived from `seed` (a request id), so a retry of the same request names the same branch.
 */
export function taskBranch(task: string, seed?: string): string {
  const words = task.toLowerCase().replace(/[^a-z0-9]+/g, " ").trim().split(/\s+/).filter(Boolean).slice(0, 6);
  let slug = words.join("-").slice(0, 40).replace(/-+$/, "");
  if (!slug) slug = "task";
  const alphabet = "abcdefghijklmnopqrstuvwxyz0123456789";
  const bytes = seed !== undefined ? fnv1aBytes(seed) : crypto.getRandomValues(new Uint8Array(4));
  const suffix = Array.from(bytes, (b) => alphabet[b % alphabet.length]).join("");
  return `camelrun/${slug}-${suffix}`;
}

/** 4 bytes of FNV-1a over `text` (a stable, non-cryptographic name suffix). */
function fnv1aBytes(text: string): Uint8Array {
  let h = 0x811c9dc5;
  for (const b of new TextEncoder().encode(text)) h = Math.imul(h ^ b, 0x01000193) >>> 0;
  return new Uint8Array([h >>> 24, (h >>> 16) & 255, (h >>> 8) & 255, h & 255]);
}

/** The task as the coder agent receives it: the repository, where it is, the branch to create, then the task. */
export function coderTaskPrompt(input: { task: string; repo: RepoRef; mountPath: string; branch: string; mode?: CodingTaskMode }): string {
  return [
    `Repository: ${input.repo.url} (cloned at ${input.mountPath}).`,
    `Branch to create for this task: ${input.branch}`,
    ...(input.mode === "patch"
      ? ["Mode: patch-only (read-only clone, pushing disabled). Commit locally on that branch; do not push or open a pull request."]
      : []),
    "",
    "Task:",
    input.task.trim(),
  ].join("\n");
}

/** The coder agent of a repository as an upsert takes it (`PUT /v2/agents/:key`, Hosted MCP's upsert alike). */
export function coderAgentInput(input: { preset: AgentPreset; repo: RepoRef; credential: string | null; model?: string; mode?: CodingTaskMode }) {
  const readOnly = input.mode === "patch";
  return {
    model: input.model ?? input.preset.model,
    instructions: input.preset.instructions,
    builtins: [...input.preset.builtins],
    githubRepos: [{
      url: input.repo.url,
      ...(readOnly ? { readOnly: true as const } : {}),
      credential: input.credential,
    }],
  };
}

/**
 * Whether an existing agent already has `coderAgentInput`'s configuration (so a task changes nothing shared). `state`
 * is the agent's (its model as stored, `githubRepos` as read back).
 */
export function coderAgentMatches(
  state: { model?: string; instructions?: string; builtins?: readonly string[]; githubRepos?: ReadonlyArray<{ url: string; credential?: string; readOnly?: boolean; mountPath: string }> },
  want: ReturnType<typeof coderAgentInput>,
): boolean {
  const repos = state.githubRepos ?? [];
  const wantRepo = want.githubRepos[0]!;
  return state.model === want.model && state.instructions === want.instructions &&
    JSON.stringify([...(state.builtins ?? [])].sort()) === JSON.stringify([...want.builtins].sort()) &&
    repos.length === 1 &&
    repos[0]!.url === wantRepo.url &&
    (repos[0]!.credential ?? null) === (wantRepo.credential ?? null) &&
    Boolean(repos[0]!.readOnly) === Boolean(wantRepo.readOnly);
}

/** A coding task's run: the prompt with its branch, the budget as the run's spend limit, the preset's output schema. Always starts non-blocking (`wait: false`); adapters cap any wait themselves. */
export function coderRunInput(input: { task: string; repo: RepoRef; branch: string; budgetUsd: number; preset: AgentPreset; mode?: CodingTaskMode; requestId?: string }) {
  return {
    prompt: coderTaskPrompt({ task: input.task, repo: input.repo, mountPath: `/workspace/${input.repo.name}`, branch: input.branch, mode: input.mode }),
    wait: false as const,
    spendLimitUsd: input.budgetUsd,
    outputSchema: input.preset.outputSchema,
    ...(input.requestId ? { idempotencyKey: input.requestId } : {}),
  };
}

// ---- Refs ----

/**
 * A git branch or ref name safe to pass to git: letters, digits and `._/+-` only (stricter than git check-ref-format:
 * it comes from a run's output), within git's rules, and no leading `-`.
 */
export function isSafeRefName(name: string): boolean {
  return name.length >= 1 && name.length <= 255 && /^[A-Za-z0-9._/+-]+$/.test(name) && !name.startsWith("-") && !name.startsWith("/") && !name.endsWith("/") &&
    !name.endsWith(".lock") && !name.endsWith(".") && !/[\x00-\x20~^:?*[\\\x7f]|\.\.|@\{|\/\//.test(name);
}

// ---- Task views over an agent's run ----

type RunLike = Pick<RunRecord, "id" | "status" | "text" | "output" | "usage" | "error" | "filesChanged">;

const ACTIVE = new Set<RunRecord["status"]>(["queued", "running"]);

const COMMIT_SHA_RE = /^[0-9a-f]{7,64}$/i;

/** The structured answer of a coder run (`CODER_OUTPUT_SCHEMA` or `CODER_PATCH_OUTPUT_SCHEMA`), with only fields of the right type. */
export function coderOutput(output: unknown, mode?: CodingTaskMode): {
  prUrl?: string;
  branch?: string;
  head?: string;
  base?: string;
  summary?: string;
  testsPassed?: boolean | null;
} {
  if (!output || typeof output !== "object" || Array.isArray(output)) return {};
  const o = output as Record<string, unknown>;
  const sha = (v: unknown) => (typeof v === "string" && COMMIT_SHA_RE.test(v.trim()) ? v.trim().toLowerCase() : undefined);
  const head = sha(o.head);
  const base = sha(o.base);
  return {
    ...(mode !== "patch" && typeof o.prUrl === "string" && /^https:\/\/github\.com\/[^/\s]+\/[^/\s]+\/pull\/\d+\/?$/.test(o.prUrl) ? { prUrl: o.prUrl } : {}),
    ...(typeof o.branch === "string" && isSafeRefName(o.branch) ? { branch: o.branch } : {}),
    ...(head ? { head } : {}),
    ...(base ? { base } : {}),
    ...(typeof o.summary === "string" ? { summary: o.summary.slice(0, 2000) } : {}),
    ...(typeof o.testsPassed === "boolean" || o.testsPassed === null ? { testsPassed: o.testsPassed as boolean | null } : {}),
  };
}

/** What a coding task's status answers: the run's state, and once it is done the branch/PR/commits, summary and cost. */
export function codingTaskView(agentKey: string, run: RunLike, extra: { branch?: string; mode?: CodingTaskMode } = {}): Record<string, unknown> {
  const out = coderOutput(run.output, extra.mode);
  const done = !ACTIVE.has(run.status) && run.status !== "input_required";
  return {
    taskId: runTaskId(agentKey, run.id),
    agentKey,
    runId: run.id,
    status: run.status,
    done,
    ...(extra.mode ? { mode: extra.mode } : {}),
    ...(out.branch ?? extra.branch ? { branch: out.branch ?? extra.branch } : {}),
    ...(extra.mode !== "patch" && out.prUrl ? { prUrl: out.prUrl } : {}),
    ...(out.head ? { head: out.head } : {}),
    ...(out.base ? { base: out.base } : {}),
    ...(out.summary !== undefined ? { summary: out.summary } : {}),
    ...(out.testsPassed !== undefined ? { testsPassed: out.testsPassed } : {}),
    ...(done && !out.summary && run.text ? { text: run.text.slice(0, 4000) } : {}),
    ...(run.filesChanged?.length ? { filesChanged: run.filesChanged.slice(0, 200) } : {}),
    costUsd: run.usage?.costUsd ?? 0,
    ...(run.error ? { error: run.error } : {}),
  };
}
