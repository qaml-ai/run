/**
 * Coding handoff: a local coding agent (Claude Code, Codex, OpenCode) hands one repository task to a cloud agent,
 * which works on a branch, runs the tests, pushes and opens a pull request. The core of Hosted MCP's `delegate_task`
 * and `task_artifacts` (hosted-mcp-coding.ts, a thin adapter) and of `GET /v2/presets`; nothing here is MCP-specific.
 *
 * - **Presets** are built-in agent configurations (`camelrun/coder`): builtins, instructions, structured output and a
 *   default model. Not tenant definitions (those live in the TenantDO and can be edited): a preset is code, the same
 *   on every account, and a request may override its model.
 * - **Repository and token.** A task names a GitHub repository (`owner/name` or its URL). Its token is a credential the
 *   person stored themselves (`PUT /v2/credentials/:key`, never through the model), referenced by key
 *   (`githubRepos[].credential`, lib/github-repos.ts); the egress gateway puts it only in the Authorization header of
 *   requests to github.com and api.github.com, so it never enters the sandbox.
 * - **Agent per repository.** Tasks on one repository reuse one durable agent (`coder-<owner>--<name>`), so its clone
 *   persists in the workspace and later tasks skip the clone. Its tasks run one after another (a second one queues).
 * - **Task handle** `run:<agentKey>:<runId>`: what it points at, nothing stored for it (`parseTaskId`).
 * - **Diff** of a finished task: `git diff <base>...<branch>` in the agent's clone, run in its sandbox as a platform
 *   command (not part of the conversation), capped at `DIFF_MAX_BYTES` with `truncated` and the list of files.
 */
import { ApiError, type RunRecord } from "../types.ts";

// ---- Presets ----

/** The default model of the coder preset: the strongest platform model the PR runs already use (no claude-* default). */
export const CODER_DEFAULT_MODEL = "azure/gpt-6.2-sol";
export const CODER_PRESET_SLUG = "camelrun/coder";

/** What a coding run answers with (its `output`). */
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

export const PRESETS: Readonly<Record<string, AgentPreset>> = { [CODER_PRESET_SLUG]: CODER_PRESET };

/** A preset by slug (`camelrun/coder`, or `coder` for short); unknown: `404 preset_not_found` naming the presets. */
export function getPreset(raw: string | undefined): AgentPreset {
  const slug = (raw ?? CODER_PRESET_SLUG).trim();
  const preset = PRESETS[slug] ?? PRESETS[`camelrun/${slug}`];
  if (!preset) throw new ApiError(404, "preset_not_found", `Unknown preset '${slug.slice(0, 80)}'. Presets: ${Object.keys(PRESETS).join(", ")}`);
  return preset;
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
 * The durable agent of a repository's coding tasks: `coder-<owner>--<name>`, lowercase (GitHub names ignore case).
 * An owner never holds `--` or ends in `-`, so two repositories never share a key; a key over 80 characters ends in
 * a hash of the repository instead.
 */
export async function coderAgentKey(repo: RepoRef): Promise<string> {
  const key = `coder-${repo.owner}--${repo.name}`.toLowerCase();
  if (key.length <= 80) return key;
  const digest = new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(`${repo.owner}/${repo.name}`.toLowerCase())));
  const hex = Array.from(digest.slice(0, 6), (b) => b.toString(16).padStart(2, "0")).join("");
  return `${key.slice(0, 67)}-${hex}`;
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
export function coderTaskPrompt(input: { task: string; repo: RepoRef; mountPath: string; branch: string }): string {
  return [
    `Repository: ${input.repo.url} (cloned at ${input.mountPath}).`,
    `Branch to create for this task: ${input.branch}`,
    "",
    "Task:",
    input.task.trim(),
  ].join("\n");
}

/** The coder agent of a repository as an upsert takes it (`PUT /v2/agents/:key`, Hosted MCP's upsert alike). */
export function coderAgentInput(input: { preset: AgentPreset; repo: RepoRef; credential: string; model?: string }) {
  return {
    model: input.model ?? input.preset.model,
    instructions: input.preset.instructions,
    builtins: [...input.preset.builtins],
    githubRepos: [{ url: input.repo.url, credential: input.credential }],
  };
}

/**
 * Whether an existing agent already has `coderAgentInput`'s configuration (so a task changes nothing shared). `state`
 * is the agent's (its model as stored, `githubRepos` as read back).
 */
export function coderAgentMatches(
  state: { model?: string; instructions?: string; builtins?: readonly string[]; githubRepos?: ReadonlyArray<{ url: string; credential?: string; mountPath: string }> },
  want: ReturnType<typeof coderAgentInput>,
): boolean {
  const repos = state.githubRepos ?? [];
  return state.model === want.model && state.instructions === want.instructions &&
    JSON.stringify([...(state.builtins ?? [])].sort()) === JSON.stringify([...want.builtins].sort()) &&
    repos.length === 1 && repos[0]!.url === want.githubRepos[0]!.url && repos[0]!.credential === want.githubRepos[0]!.credential;
}

/** A coding task's run: the prompt with its branch, the budget as the run's spend limit, the preset's output schema. */
export function coderRunInput(input: { task: string; repo: RepoRef; branch: string; budgetUsd: number; preset: AgentPreset; requestId?: string }) {
  return {
    prompt: coderTaskPrompt({ task: input.task, repo: input.repo, mountPath: `/workspace/${input.repo.name}`, branch: input.branch }),
    wait: false as const,
    spendLimitUsd: input.budgetUsd,
    outputSchema: input.preset.outputSchema,
    ...(input.requestId ? { idempotencyKey: input.requestId } : {}),
  };
}

// ---- Task handles ----

export interface RunTaskId {
  kind: "run";
  agentKey: string;
  runId: string;
}

export function formatRunTaskId(agentKey: string, runId: string): string {
  return `run:${agentKey}:${runId}`;
}

/** `run:<agentKey>:<runId>` (the agent key may hold `:`; the run id never does). Other forms are a 400. */
export function parseTaskId(raw: string): RunTaskId {
  const text = raw.trim();
  const m = /^run:(.+):(run_[A-Za-z0-9_-]+)$/.exec(text);
  if (!m) throw new ApiError(400, "invalid_request", `taskId: expected run:<agentKey>:<runId>, as delegate_task returns (got '${text.slice(0, 120)}')`);
  return { kind: "run", agentKey: m[1]!, runId: m[2]! };
}

// ---- Diff ----

export const DIFF_MAX_BYTES = 200_000;
export const DIFF_MAX_FILES = 1_000;
const DIFF_MARKER = "@@camelrun-diff@@";
const EXIT_NO_CLONE = 20;
const EXIT_NO_BRANCH = 21;
const EXIT_NO_BASE = 22;
const EXIT_GIT = 23;

/**
 * A git branch or ref name safe to pass to git: letters, digits and `._/+-` only (stricter than git check-ref-format:
 * it comes from a run's output), within git's rules, and no leading `-`.
 */
export function isSafeRefName(name: string): boolean {
  return name.length >= 1 && name.length <= 255 && /^[A-Za-z0-9._/+-]+$/.test(name) && !name.startsWith("-") && !name.startsWith("/") && !name.endsWith("/") &&
    !name.endsWith(".lock") && !name.endsWith(".") && !/[\x00-\x20~^:?*[\\\x7f]|\.\.|@\{|\/\//.test(name);
}

const shq = (s: string) => `'${s.replace(/'/g, `'\\''`)}'`;

/**
 * The read-only shell command that prints a clone's changes on `branch` since it left `base` (default: the remote's
 * default branch, `origin/HEAD`, else `origin/main`, else `origin/master`): a header, the changed files
 * (`git diff --name-status`), the marker, then the diff, cut at `maxBytes + 1` bytes so a truncation shows. `branch`
 * falls back to `origin/<branch>` when only the pushed branch exists (an `origin/` prefix is accepted).
 *
 * It runs in the agent's own shell, which the agent (and the repository it cloned) can shape, so it is hardened:
 * - a subshell: nothing it sets (cwd, variables, `exit`) touches the agent's shell, whatever `set` options it has;
 * - a fixed PATH and `command git` (no function or alias named git); `core.fsmonitor` off, `--no-ext-diff` and
 *   `--no-textconv`, so no command the repository configures runs;
 * - git's own exit status checked (`PIPESTATUS`): a failure is exit 23 with git's error, never an empty diff; git
 *   stopped by the cut (SIGPIPE, 141) is the truncation, not an error.
 * Names are validated and quoted: they come from the run's output.
 */
export function gitDiffCommand(input: { mountPath: string; branch: string; base?: string; maxBytes?: number }): string {
  const branch = input.branch.replace(/^origin\//, "");
  for (const [field, v] of [["branch", branch], ["base", input.base]] as const) {
    if (v !== undefined && !isSafeRefName(v)) throw new ApiError(400, "invalid_request", `${field}: '${v.slice(0, 80)}' is not a valid git ref name`);
  }
  if (!input.mountPath.startsWith("/workspace/") || /[\x00-\x1f"`$\\]/.test(input.mountPath) || input.mountPath.split("/").some((p) => p === "." || p === "..")) {
    throw new ApiError(400, "invalid_request", "mountPath: must be a path under /workspace");
  }
  const max = Math.max(1, Math.min(input.maxBytes ?? DIFF_MAX_BYTES, DIFF_MAX_BYTES));
  const ok = `s=\${PIPESTATUS[0]}; [ "$s" = 0 ] || [ "$s" = 141 ] || exit ${EXIT_GIT}`;
  return [
    "(",
    "set +e +u +o pipefail 2>/dev/null",
    "export PATH=/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin GIT_TERMINAL_PROMPT=0 GIT_PAGER=cat",
    "unset GIT_EXTERNAL_DIFF GIT_DIFF_OPTS",
    "unalias -a 2>/dev/null; unset -f git 2>/dev/null",
    "g() { command git -c core.fsmonitor=false -c core.quotepath=off -c diff.external= \"$@\"; }",
    `cd ${shq(input.mountPath)} 2>/dev/null && [ -d .git ] || { echo "no git clone at ${input.mountPath}" >&2; exit ${EXIT_NO_CLONE}; }`,
    `branch=${shq(branch)}`,
    `g rev-parse --verify -q "refs/heads/$branch^{commit}" >/dev/null || { g rev-parse --verify -q "refs/remotes/origin/$branch^{commit}" >/dev/null && branch="origin/$branch"; } || { echo "branch $branch not found in the clone" >&2; exit ${EXIT_NO_BRANCH}; }`,
    input.base !== undefined
      ? `base=${shq(input.base)}`
      : `base="$(g symbolic-ref -q --short refs/remotes/origin/HEAD 2>/dev/null)"; [ -n "$base" ] || { g rev-parse --verify -q origin/main >/dev/null && base=origin/main; } || base=origin/master`,
    `g rev-parse --verify -q "$base^{commit}" >/dev/null || { echo "base $base not found in the clone" >&2; exit ${EXIT_NO_BASE}; }`,
    `echo "base $base"`,
    `echo "head $(g rev-parse "$branch")"`,
    `g diff --no-color --no-ext-diff --no-textconv --name-status "$base...$branch" -- | head -n ${DIFF_MAX_FILES + 1}; ${ok}`,
    `echo ${DIFF_MARKER}`,
    `g diff --no-color --no-ext-diff --no-textconv "$base...$branch" -- | head -c ${max + 1}; ${ok}`,
    "exit 0",
    ")",
  ].join("\n");
}

export interface DiffFile {
  /** git's status letter: A(dded), M(odified), D(eleted), R(enamed, with a score), C(opied), T(ype changed). */
  status: string;
  path: string;
  /** Renames and copies: where it came from. */
  from?: string;
}

export interface TaskDiff {
  base: string;
  /** The branch's commit. */
  head: string;
  files: DiffFile[];
  /** The file list was cut at `DIFF_MAX_FILES`. */
  filesTruncated: boolean;
  diff: string;
  /** The diff was cut at `maxBytes` bytes. */
  truncated: boolean;
  /** The diff's size as returned (bytes). */
  bytes: number;
}

/** Reads `gitDiffCommand`'s output; its exit codes become readable errors. */
export function parseGitDiffOutput(out: { exitCode: number | null; stdout: string; stderr: string }, maxBytes = DIFF_MAX_BYTES): TaskDiff {
  const detail = out.stderr.trim().split("\n").filter(Boolean).slice(-3).join("; ").slice(0, 500);
  if (out.exitCode === EXIT_NO_CLONE) throw new ApiError(409, "diff_no_clone", `The agent's workspace has no clone of the repository (${detail})`);
  if (out.exitCode === EXIT_NO_BRANCH) throw new ApiError(404, "diff_ref_not_found", `The task's branch is not in the agent's clone (${detail}); pass branch if the run reported another one`);
  if (out.exitCode === EXIT_NO_BASE) throw new ApiError(404, "diff_ref_not_found", `The diff's base is not in the agent's clone (${detail}); pass base`);
  if (out.exitCode === EXIT_GIT) throw new ApiError(502, "diff_failed", `git diff failed${detail ? `: ${detail}` : ""}`);
  if (out.exitCode !== 0) throw new ApiError(502, "diff_failed", `git diff failed (exit ${out.exitCode ?? "none"})${detail ? `: ${detail}` : ""}`);
  const at = out.stdout.indexOf(`\n${DIFF_MARKER}\n`);
  if (at < 0) throw new ApiError(502, "diff_failed", "git diff printed no result");
  const header = out.stdout.slice(0, at).split("\n");
  const base = header.find((l) => l.startsWith("base "))?.slice(5) ?? "";
  const head = header.find((l) => l.startsWith("head "))?.slice(5) ?? "";
  const fileLines = header.filter((l) => /^[A-Z][0-9]*\t/.test(l));
  const files = fileLines.slice(0, DIFF_MAX_FILES).map((l): DiffFile => {
    const [status, a, b] = l.split("\t");
    return b !== undefined ? { status: status!, path: b, from: a! } : { status: status!, path: a! };
  });
  const max = Math.max(1, Math.min(maxBytes, DIFF_MAX_BYTES));
  const bytes = new TextEncoder().encode(out.stdout.slice(at + DIFF_MARKER.length + 2));
  const truncated = bytes.length > max;
  const kept = truncated ? bytes.slice(0, max) : bytes;
  // A cut inside a multi-byte character leaves a replacement character at the end, never invalid text.
  const diff = new TextDecoder().decode(kept);
  return { base, head, files, filesTruncated: fileLines.length > DIFF_MAX_FILES, diff, truncated, bytes: kept.length };
}

// ---- Task views over an agent's run ----

type RunLike = Pick<RunRecord, "id" | "status" | "text" | "output" | "usage" | "error" | "filesChanged">;

const ACTIVE = new Set<RunRecord["status"]>(["queued", "running"]);

/** The structured answer of a coder run (`CODER_OUTPUT_SCHEMA`), with only the fields of the right type. */
export function coderOutput(output: unknown): { prUrl?: string; branch?: string; summary?: string; testsPassed?: boolean | null } {
  if (!output || typeof output !== "object" || Array.isArray(output)) return {};
  const o = output as Record<string, unknown>;
  return {
    ...(typeof o.prUrl === "string" && /^https:\/\/github\.com\/[^/\s]+\/[^/\s]+\/pull\/\d+\/?$/.test(o.prUrl) ? { prUrl: o.prUrl } : {}),
    ...(typeof o.branch === "string" && isSafeRefName(o.branch) ? { branch: o.branch } : {}),
    ...(typeof o.summary === "string" ? { summary: o.summary.slice(0, 2000) } : {}),
    ...(typeof o.testsPassed === "boolean" || o.testsPassed === null ? { testsPassed: o.testsPassed as boolean | null } : {}),
  };
}

/** What a coding task's status answers: the run's state, and once it is done the PR, branch, summary and cost. */
export function codingTaskView(agentKey: string, run: RunLike, extra: { branch?: string } = {}): Record<string, unknown> {
  const out = coderOutput(run.output);
  const done = !ACTIVE.has(run.status) && run.status !== "input_required";
  return {
    taskId: formatRunTaskId(agentKey, run.id),
    agentKey,
    runId: run.id,
    status: run.status,
    done,
    ...(out.branch ?? extra.branch ? { branch: out.branch ?? extra.branch } : {}),
    ...(out.prUrl ? { prUrl: out.prUrl } : {}),
    ...(out.summary !== undefined ? { summary: out.summary } : {}),
    ...(out.testsPassed !== undefined ? { testsPassed: out.testsPassed } : {}),
    ...(done && !out.summary && run.text ? { text: run.text.slice(0, 4000) } : {}),
    ...(run.filesChanged?.length ? { filesChanged: run.filesChanged.slice(0, 200) } : {}),
    costUsd: run.usage?.costUsd ?? 0,
    ...(run.error ? { error: run.error } : {}),
  };
}

interface DiffStub {
  getRun(runId: string, byIdempotencyKey?: boolean): Promise<RunRecord>;
  getState(): Promise<{ githubRepos?: Array<{ mountPath: string; url: string }> }>;
  workspaceGitDiff(input: { mountPath: string; branch: string; base?: string; maxBytes?: number }): Promise<{ version: 1; exitCode: number | null; stdout: string; stderr: string }>;
}

/**
 * A finished coding task's changes: `git diff <base>...<branch>` in the agent's clone, the branch from the run's
 * output unless given. A run still going is `409 task_running`; no branch is a 404 that says to pass one.
 */
export async function readTaskDiff(
  stub: DiffStub,
  runId: string,
  opts: { branch?: string; base?: string; mountPath?: string; maxBytes?: number } = {},
): Promise<TaskDiff & { runId: string; branch: string; mountPath: string; repo: string }> {
  const run = await stub.getRun(runId);
  if (ACTIVE.has(run.status) || run.status === "input_required") {
    throw new ApiError(409, "task_running", `The task is ${run.status}; its diff is available once it settles`);
  }
  const branch = opts.branch ?? coderOutput(run.output).branch;
  if (!branch) throw new ApiError(404, "diff_ref_not_found", "The run reported no branch (its output has none); pass branch");
  const repos = (await stub.getState()).githubRepos ?? [];
  const repo = opts.mountPath !== undefined ? repos.find((r) => r.mountPath === opts.mountPath) : repos.length === 1 ? repos[0] : undefined;
  if (!repo) {
    throw new ApiError(400, "invalid_request", repos.length ? `mountPath: the agent has ${repos.length} repositories; pass one of ${repos.map((r) => r.mountPath).join(", ")}` : "The agent has no GitHub repository");
  }
  const maxBytes = Math.max(1, Math.min(opts.maxBytes ?? DIFF_MAX_BYTES, DIFF_MAX_BYTES));
  let raw: Awaited<ReturnType<DiffStub["workspaceGitDiff"]>>;
  try {
    raw = await stub.workspaceGitDiff({ mountPath: repo.mountPath, branch, ...(opts.base !== undefined ? { base: opts.base } : {}), maxBytes });
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    if (/workspaceGitDiff|not a function|does not exist|no such method/i.test(msg)) {
      throw new ApiError(503, "diff_unavailable", "This agent runs code from before task diffs (a rollout is in progress). Retry shortly.");
    }
    throw err;
  }
  return { runId: run.id, branch, mountPath: repo.mountPath, repo: repo.url, ...parseGitDiffOutput(raw, maxBytes) };
}
