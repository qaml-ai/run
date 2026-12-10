/**
 * A run's changes as a diff or a patch: what an agent changed in a git working copy in its sandbox, for ANY run (a
 * plain `send_message` run on an agent with a `githubRepos` mount or a repository it cloned itself, and a
 * `delegate_task` coding task alike). The core of `GET /v2/agents/:key/runs/:runId/artifacts` and of Hosted MCP's
 * `task_artifacts` (hosted-mcp-coding.ts, a thin adapter).
 *
 * One read-only git command runs in the agent's sandbox as a platform command (not part of the conversation): it picks
 * the working copy, lists the changed files (noise directories such as node_modules excluded, and counted), and prints
 * one page of the diff (`kind: "diff"`: the commits since the base plus uncommitted and untracked changes) or of a
 * `git format-patch` mbox (`kind: "patch"`: the commits since the base, for `git am`). Pages are byte ranges
 * (`offset`, `limit`, `nextOffset`), cut on a UTF-8 character boundary, so the pages of an unchanged working copy
 * concatenate to exactly the whole output.
 */
import { ApiError, type RunRecord } from "../types.ts";
import { coderOutput, isSafeRefName } from "./coding-task.ts";

export type ArtifactKind = "diff" | "patch";

/**
 * Default page size. Measured in the dogfood trial (dogfood-1.md): Claude Code's MCP tool-output limit cut replies at
 * about 88-100 KB of text, and one status reply reached 381 KB. A page goes out as a JSON string, where newlines, tabs
 * and quotes are escaped (a code diff grows by roughly 10-25%), next to the file list (up to `ARTIFACT_MAX_FILES`
 * entries, about 10 KB), so 48,000 bytes of diff keep the whole reply near 70 KB, under the smallest limit seen.
 */
export const ARTIFACT_PAGE_BYTES = 48_000;
/**
 * Largest page (bytes). The sandbox prints at most this (+4 bytes to find a character boundary) per call, base64 in
 * transit, so one call moves at most about 270 KB from the VM through the Durable Object and the Worker. Larger
 * artifacts are paged.
 */
export const ARTIFACT_MAX_PAGE_BYTES = 200_000;
/**
 * Changed files listed per call. A dependency install in a repository without a .gitignore adds tens of thousands of
 * untracked files (the 381 KB status reply was such a list), and 200 entries of about 50 bytes stay near 10 KB of the
 * page budget above; `filesCount` says how many there are in all.
 */
export const ARTIFACT_MAX_FILES = 200;
/**
 * Directories that are never a change worth returning: package-manager stores, installed dependencies and caches
 * (the pnpm store under .local/share/pnpm filled the dogfood status replies). Excluded from the file list and from
 * the diff or patch at any depth, and counted as `noiseFilesExcluded` so nothing disappears silently.
 */
export const ARTIFACT_NOISE_DIRS: readonly string[] = ["node_modules", ".pnpm-store", ".local/share/pnpm", ".yarn/cache", ".npm", ".cache", ".venv", "__pycache__"];
/** Where the sandbox looks for a working copy when none is named: /workspace itself and its direct subdirectories. */
export const ARTIFACT_DISCOVERY_ROOT = "/workspace";
/** Highest offset accepted (bytes): far above any page sequence a client would fetch, well within a shell integer. */
const MAX_OFFSET = 1_000_000_000;

const MARKER = "@@camelrun-artifact@@";
const EXIT_NO_CLONE = 20;
const EXIT_NO_REF = 21;
const EXIT_NO_BASE = 22;
const EXIT_GIT = 23;
const EXIT_SEVERAL = 24;

/** What the sandbox command takes (validated by `normalizeArtifactInput`). */
export interface GitArtifactInput {
  kind: ArtifactKind;
  /** A working copy under /workspace; absent: discovery under `ARTIFACT_DISCOVERY_ROOT`. */
  mountPath?: string;
  /** A branch to read instead of the working copy (only its commits since the base). */
  branch?: string;
  base?: string;
  offset: number;
  limit: number;
}

export interface RunArtifactOptions {
  kind?: string;
  branch?: string;
  base?: string;
  mountPath?: string;
  offset?: number;
  limit?: number;
}

const bad = (message: string) => new ApiError(400, "invalid_request", message);

function isSafeMountPath(p: string): boolean {
  return p.length <= 1024 && (p === ARTIFACT_DISCOVERY_ROOT || p.startsWith(`${ARTIFACT_DISCOVERY_ROOT}/`)) && /^[A-Za-z0-9._/+@=,-]+$/.test(p) &&
    !p.split("/").some((s) => s === "." || s === ".." || s.startsWith("-"));
}

/**
 * Validates and defaults what a caller asked for (kind, refs, mount path, page), before anything runs: refs and the
 * mount path go into a shell command, so they are checked against a strict alphabet, never escaped into shape.
 */
export function normalizeArtifactInput(opts: RunArtifactOptions): Omit<GitArtifactInput, "mountPath"> & { mountPath?: string } {
  const kind = opts.kind ?? "diff";
  if (kind !== "diff" && kind !== "patch") throw bad(`kind: '${String(kind).slice(0, 40)}' is not one of diff, patch`);
  const branch = opts.branch?.replace(/^origin\//, "");
  for (const [field, v] of [["branch", branch], ["base", opts.base]] as const) {
    if (v !== undefined && !isSafeRefName(v)) throw bad(`${field}: '${v.slice(0, 80)}' is not a valid git ref name`);
  }
  if (opts.mountPath !== undefined && !isSafeMountPath(opts.mountPath.replace(/\/+$/, "") || "/")) {
    throw bad("mountPath: must be a plain path under /workspace");
  }
  const offset = opts.offset ?? 0;
  if (!Number.isSafeInteger(offset) || offset < 0 || offset > MAX_OFFSET) throw bad(`offset: must be an integer from 0 to ${MAX_OFFSET}`);
  const limit = opts.limit ?? ARTIFACT_PAGE_BYTES;
  if (!Number.isSafeInteger(limit) || limit < 1 || limit > ARTIFACT_MAX_PAGE_BYTES) throw bad(`limit: must be an integer from 1 to ${ARTIFACT_MAX_PAGE_BYTES}`);
  return {
    kind,
    ...(opts.mountPath !== undefined ? { mountPath: opts.mountPath.replace(/\/+$/, "") } : {}),
    ...(branch !== undefined ? { branch } : {}),
    ...(opts.base !== undefined ? { base: opts.base } : {}),
    offset,
    limit,
  };
}

const shq = (s: string) => `'${s.replace(/'/g, `'\\''`)}'`;

/**
 * The read-only bash command that prints a working copy's changes: a header (working copy, base, merge base, head,
 * counts, the changed files), the marker, then one page of the diff or patch in base64 (so byte offsets are exact).
 *
 * - Working copy: `mountPath`, else the single one of /workspace and /workspace/* that has a `.git`.
 * - Head: `branch` (local, else `origin/<branch>`; only its commits), else the working copy (HEAD's commits plus
 *   uncommitted and untracked files for a diff). Base: `base`, else the remote's default branch (`origin/HEAD`,
 *   `origin/main`, `origin/master`); changes are counted from the merge base of the two.
 *
 * It runs in the agent's own shell, which the agent (and the repository) can shape, so it is hardened:
 * - a subshell, with every shell function dropped, a fixed PATH and `command git`: nothing it sets touches the
 *   agent's shell, and nothing the agent defined replaces a command it runs;
 * - read-only and offline: no command that writes (`GIT_OPTIONAL_LOCKS=0`, so not even an index refresh), no remote
 *   transport (`protocol.allow=never`, `GIT_NO_LAZY_FETCH`), no command the repository configures (no fsmonitor,
 *   hooks, external diff or textconv);
 * - bounded in the sandbox: `tail -c`/`head -c` cut the page there (git stops on SIGPIPE), the file list at
 *   `ARTIFACT_MAX_FILES` lines;
 * - git's exit status is checked: a failure is exit 23 with git's error, never an empty page.
 */
export function gitArtifactCommand(raw: GitArtifactInput): string {
  const input = normalizeArtifactInput(raw);
  const wt = input.branch === undefined;
  const spec = ["--", ".", ...ARTIFACT_NOISE_DIRS.map((d) => shq(`:(exclude,glob)**/${d}/**`))].join(" ");
  const diffOpts = "--no-color --no-ext-diff --no-textconv";
  const ok = (v: string) => `{ [ "${v}" = 0 ] || [ "${v}" = 141 ]; }`;
  // The changed files (status TAB path), given a pathspec: for a diff of the working copy, against the merge base
  // plus untracked files ("?"); otherwise the commits since the merge base.
  const names = wt && input.kind === "diff"
    ? `names() { g diff ${diffOpts} --name-status "$mb" "$@"; g ls-files --others --exclude-standard "$@" | sed 's/^/?\t/'; }`
    : `names() { g diff ${diffOpts} --name-status "$mb" "$head" "$@"; }`;
  const body = input.kind === "patch"
    ? `body() { g format-patch --stdout ${diffOpts} "$mb..$head" ${spec}; }`
    : wt
      ? [
        "body() {",
        `  g diff ${diffOpts} "$mb" ${spec}; s=$?; ${ok("$s")} || return ${EXIT_GIT}; [ "$s" = 0 ] || return 141`,
        // Untracked files as additions; `diff --no-index` exits 1 when the files differ, which they do.
        `  g ls-files -z --others --exclude-standard ${spec} | while IFS= read -r -d '' f; do g diff ${diffOpts} --no-index -- /dev/null "$f"; s=$?; [ "$s" -le 1 ] || exit "$s"; done`,
        `  s=\${PIPESTATUS[1]}; [ "$s" = 0 ] && return 0; [ "$s" = 141 ] && return 141; return ${EXIT_GIT}`,
        "}",
      ].join("\n")
      : `body() { g diff ${diffOpts} "$mb" "$head" ${spec}; }`;
  const candidates = input.mountPath !== undefined ? shq(input.mountPath) : `${ARTIFACT_DISCOVERY_ROOT} ${ARTIFACT_DISCOVERY_ROOT}/*/`;
  return [
    "(",
    // First, as builtins: the agent's shell may define functions named like any command used here (even `set`).
    "while builtin read -r _ _ f; do builtin unset -f \"$f\"; done <<< \"$(builtin declare -F)\"",
    "builtin set +e +u +o pipefail 2>/dev/null",
    "unalias -a 2>/dev/null",
    "export PATH=/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin GIT_TERMINAL_PROMPT=0 GIT_PAGER=cat GIT_OPTIONAL_LOCKS=0 GIT_NO_LAZY_FETCH=1 LC_ALL=C",
    "unset GIT_EXTERNAL_DIFF GIT_DIFF_OPTS GIT_DIR GIT_WORK_TREE GIT_INDEX_FILE GIT_OBJECT_DIRECTORY GIT_ALTERNATE_OBJECT_DIRECTORIES GIT_CONFIG_PARAMETERS GIT_CONFIG_COUNT GIT_CEILING_DIRECTORIES",
    "g() { command git -c core.fsmonitor=false -c core.quotepath=off -c core.hooksPath=/dev/null -c diff.external= -c protocol.allow=never \"$@\"; }",
    `found=(); for d in ${candidates}; do d="\${d%/}"; [ -e "$d/.git" ] && found+=("$d"); done`,
    `[ \${#found[@]} -gt 0 ] || { echo "no git working copy at ${input.mountPath ?? `${ARTIFACT_DISCOVERY_ROOT} or ${ARTIFACT_DISCOVERY_ROOT}/*`}" >&2; exit ${EXIT_NO_CLONE}; }`,
    `[ \${#found[@]} = 1 ] || { printf '%s\\n' "\${found[@]}" >&2; exit ${EXIT_SEVERAL}; }`,
    `cd "\${found[0]}" || exit ${EXIT_NO_CLONE}`,
    wt
      ? `head=HEAD; g rev-parse --verify -q "HEAD^{commit}" >/dev/null || { echo "the working copy has no commit yet" >&2; exit ${EXIT_NO_REF}; }`
      : `head=${shq(input.branch!)}; g rev-parse --verify -q "refs/heads/$head^{commit}" >/dev/null || { g rev-parse --verify -q "refs/remotes/origin/$head^{commit}" >/dev/null && head="origin/$head"; } || { echo "branch $head not found in the working copy" >&2; exit ${EXIT_NO_REF}; }`,
    input.base !== undefined
      ? `base=${shq(input.base)}`
      : `base="$(g symbolic-ref -q --short refs/remotes/origin/HEAD 2>/dev/null)"; [ -n "$base" ] || { g rev-parse --verify -q origin/main >/dev/null && base=origin/main; } || base=origin/master`,
    `g rev-parse --verify -q "$base^{commit}" >/dev/null || { echo "base $base not found in the working copy" >&2; exit ${EXIT_NO_BASE}; }`,
    `mb="$(g merge-base "$base" "$head")" || { echo "base $base and $head share no history" >&2; exit ${EXIT_NO_BASE}; }`,
    names,
    body,
    `echo "mount \${found[0]}"`,
    `echo "base $base"`,
    `echo "baseCommit $mb"`,
    `echo "head $(g rev-parse "$head")"`,
    `echo "commits $(g rev-list --count "$mb..$head")"`,
    ...(wt ? [`echo "uncommitted $( { g diff --name-only HEAD ${spec}; g ls-files --others --exclude-standard ${spec}; } | wc -l)"`] : []),
    `all=$(names -- . | wc -l); kept=$(names ${spec} | wc -l)`,
    `echo "files $kept"; echo "noise $((all - kept))"`,
    `names ${spec} | head -n ${ARTIFACT_MAX_FILES}`,
    `echo ${MARKER}`,
    // One page, base64 so the Worker counts exact bytes: `limit` + up to 3 more to end on a character boundary.
    `body | tail -c +${input.offset + 1} | head -c ${input.limit + 4} | base64; p=("\${PIPESTATUS[@]}")`,
    `${ok("${p[0]}")} || { echo "git failed (exit \${p[0]})" >&2; exit ${EXIT_GIT}; }`,
    `[ "\${p[2]}" = 0 ] && [ "\${p[3]}" = 0 ] || { echo "reading the output failed (\${p[*]})" >&2; exit ${EXIT_GIT}; }`,
    "exit 0",
    ")",
  ].join("\n");
}

export interface ArtifactFile {
  /** git's status letter (A, M, D, R<score>, C<score>, T), or "?" for an untracked file (in a diff, not in a patch). */
  status: string;
  path: string;
  /** Renames and copies: where it came from. */
  from?: string;
}

export interface GitArtifactPage {
  mountPath: string;
  base: string;
  /** The merge base of `base` and the head: where the changes start. */
  baseCommit: string;
  head: string;
  /** Commits since `baseCommit`. */
  commits: number;
  /** Working copy only: uncommitted and untracked files (noise excluded). */
  uncommitted?: number;
  files: ArtifactFile[];
  /** Changed files in all, noise excluded (`files` holds at most `ARTIFACT_MAX_FILES`). */
  filesCount: number;
  filesTruncated: boolean;
  noiseFilesExcluded: number;
  content: string;
  offset: number;
  /** Bytes of `content` (UTF-8). */
  bytes: number;
  truncated: boolean;
  /** The next page's offset while `truncated`. */
  nextOffset?: number;
}

/** Reads `gitArtifactCommand`'s output; its exit codes become readable errors. `discovery`: no working copy was named. */
export function parseGitArtifactOutput(
  out: { exitCode: number | null; stdout: string; stderr: string },
  input: { offset: number; limit: number; discovery?: boolean },
): GitArtifactPage {
  const detail = out.stderr.trim().split("\n").filter(Boolean).slice(-3).join("; ").slice(0, 500);
  if (out.exitCode === EXIT_NO_CLONE) {
    if (input.discovery) throw noGitWorkspace(`no git working copy in /workspace or a directory directly under it`);
    throw new ApiError(409, "diff_no_clone", `The agent's workspace has no clone of the repository (${detail}); a githubRepos repository is cloned when the agent's next run starts`);
  }
  if (out.exitCode === EXIT_SEVERAL) {
    throw bad(`mountPath: the sandbox has several git working copies (${out.stderr.trim().split("\n").slice(0, 10).join(", ")}); pass one`);
  }
  if (out.exitCode === EXIT_NO_REF) throw new ApiError(404, "diff_ref_not_found", `${detail}; pass branch if the run worked on another one`);
  if (out.exitCode === EXIT_NO_BASE) throw new ApiError(404, "diff_ref_not_found", `The base is not usable (${detail}); pass base (a branch, tag or commit in the working copy)`);
  if (out.exitCode !== 0) throw new ApiError(502, "diff_failed", `git failed (exit ${out.exitCode ?? "none"})${detail ? `: ${detail}` : ""}`);
  const at = out.stdout.indexOf(`\n${MARKER}\n`);
  if (at < 0) throw new ApiError(502, "diff_failed", "git printed no result");
  const header = out.stdout.slice(0, at).split("\n");
  const field = (name: string) => header.find((l) => l.startsWith(`${name} `))?.slice(name.length + 1) ?? "";
  const count = (name: string) => Number.parseInt(field(name), 10) || 0;
  const files = header.filter((l) => /^([A-Z][0-9]*|\?)\t/.test(l)).map((l): ArtifactFile => {
    const [status, a, b] = l.split("\t");
    return b !== undefined ? { status: status!, path: b, from: a! } : { status: status!, path: a! };
  });
  const raw = base64Bytes(out.stdout.slice(at + MARKER.length + 2));
  const truncated = raw.length > input.limit;
  // Cut at `limit`, moved back to the start of a UTF-8 character (never more than 3 bytes): pages join exactly.
  let end = raw.length;
  if (truncated) {
    end = input.limit;
    for (let back = 0; back < 3 && end > 0 && (raw[end]! & 0xc0) === 0x80; back++) end--;
  }
  const page = raw.subarray(0, end);
  const uncommitted = header.some((l) => l.startsWith("uncommitted ")) ? count("uncommitted") : undefined;
  const filesCount = count("files");
  return {
    mountPath: field("mount"),
    base: field("base"),
    baseCommit: field("baseCommit"),
    head: field("head"),
    commits: count("commits"),
    ...(uncommitted !== undefined ? { uncommitted } : {}),
    files,
    filesCount,
    filesTruncated: filesCount > files.length,
    noiseFilesExcluded: count("noise"),
    content: new TextDecoder().decode(page),
    offset: input.offset,
    bytes: page.length,
    truncated,
    ...(truncated ? { nextOffset: input.offset + end } : {}),
  };
}

function base64Bytes(text: string): Uint8Array {
  const bin = atob(text.replace(/\s+/g, ""));
  const bytes = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
  return bytes;
}

const NO_GIT_HINT =
  "Give the agent a git working copy: attach the repository with githubRepos (PUT /v2/agents/:key or upsert_agent " +
  "{ githubRepos: [{ url: \"https://github.com/<owner>/<repo>\" }] }; it is cloned at the next run), or have the agent " +
  "clone it under /workspace and pass mountPath";

function noGitWorkspace(why: string): ApiError {
  return new ApiError(409, "no_git_workspace", `The agent has no git working copy to read changes from (${why}). ${NO_GIT_HINT}`);
}

const ACTIVE = new Set<RunRecord["status"]>(["queued", "running", "input_required"]);

interface ArtifactStub {
  getRun(runId: string, byIdempotencyKey?: boolean): Promise<RunRecord>;
  getState(): Promise<{ githubRepos?: Array<{ mountPath: string; url: string }>; builtins?: readonly string[] }>;
  workspaceGitArtifact(input: GitArtifactInput): Promise<{ version: 1; exitCode: number | null; stdout: string; stderr: string }>;
}

export interface RunArtifact extends Omit<GitArtifactPage, "content" | "files"> {
  runId: string;
  kind: ArtifactKind;
  /** The branch read (absent: the working copy). */
  branch?: string;
  /** The githubRepos repository at `mountPath`, if it is one. */
  repo?: string;
  /** The changed files (first page only: later pages omit them). */
  filesChanged?: ArtifactFile[];
  /** kind "diff": one page of the unified diff. */
  diff?: string;
  /** kind "patch": one page of the `git format-patch` mbox. */
  patch?: string;
}

/**
 * A settled run's changes: its agent's working copy (the `githubRepos` repository, or the one git working copy under
 * /workspace), or the branch a coding task reported (`delegate_task`'s output) or the caller names. This is the
 * working copy as it is now: a later run on the same agent changes it. A run still going is `409 task_running`; an
 * agent that cannot have a working copy is `409 no_git_workspace`, without starting its sandbox.
 */
export async function readRunArtifact(stub: ArtifactStub, runId: string, opts: RunArtifactOptions = {}): Promise<RunArtifact> {
  const input = normalizeArtifactInput(opts);
  const run = await stub.getRun(runId);
  if (ACTIVE.has(run.status)) throw new ApiError(409, "task_running", `The run is ${run.status}; its changes are available once it settles`);
  const branch = input.branch ?? coderOutput(run.output).branch;
  const state = await stub.getState();
  const repos = state.githubRepos ?? [];
  let mountPath = input.mountPath;
  if (mountPath === undefined && repos.length > 1) {
    throw bad(`mountPath: the agent has ${repos.length} repositories; pass one of ${repos.map((r) => r.mountPath).join(", ")}`);
  }
  if (mountPath === undefined && repos.length === 1) mountPath = repos[0]!.mountPath;
  // Without a repository and without a shell the agent cannot have cloned one: no sandbox is started to find out.
  if (mountPath === undefined && !(state.builtins ?? []).includes("bash")) {
    throw noGitWorkspace("it has no githubRepos repository and no bash tool to clone one");
  }
  const request: GitArtifactInput = { ...input, ...(mountPath !== undefined ? { mountPath } : {}), ...(branch !== undefined ? { branch } : {}) };
  let raw: Awaited<ReturnType<ArtifactStub["workspaceGitArtifact"]>>;
  try {
    raw = await stub.workspaceGitArtifact(request);
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    if (/workspaceGitArtifact|not a function|does not exist|no such method/i.test(msg)) {
      throw new ApiError(503, "diff_unavailable", "This agent runs code from before run artifacts (a rollout is in progress). Retry shortly.");
    }
    throw err;
  }
  const { content, files, ...page } = parseGitArtifactOutput(raw, { offset: input.offset, limit: input.limit, discovery: mountPath === undefined });
  if (input.kind === "patch" && page.commits === 0) {
    const pending = page.uncommitted
      ? `; the working copy has ${page.uncommitted} uncommitted file change(s): use kind "diff" (it includes them), or have the agent commit them`
      : "; the working copy has no changes either";
    throw new ApiError(409, "patch_no_commits", `No commits since ${page.base} (${page.baseCommit.slice(0, 12)}) in ${page.mountPath}${pending}`);
  }
  const repo = repos.find((r) => r.mountPath === page.mountPath)?.url;
  return {
    runId: run.id,
    kind: input.kind,
    ...(branch !== undefined ? { branch } : {}),
    ...(repo ? { repo } : {}),
    ...page,
    ...(input.offset === 0 ? { filesChanged: files } : {}),
    ...(input.kind === "patch" ? { patch: content } : { diff: content }),
  };
}
