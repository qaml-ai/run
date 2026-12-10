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
 * Smallest page (bytes): one page must hold the widest UTF-8 character (4 bytes), or a page cut back to a character
 * boundary could be empty and never advance.
 */
export const ARTIFACT_MIN_PAGE_BYTES = 4;
/**
 * Largest page (bytes). The sandbox prints at most this (+1 byte to see whether more follows) per call, base64 in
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
    !p.includes("//") && !p.split("/").some((s) => s === "." || s === ".." || s.startsWith("-"));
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
  if (!Number.isSafeInteger(limit) || limit < ARTIFACT_MIN_PAGE_BYTES || limit > ARTIFACT_MAX_PAGE_BYTES) {
    throw bad(`limit: must be an integer from ${ARTIFACT_MIN_PAGE_BYTES} to ${ARTIFACT_MAX_PAGE_BYTES}`);
  }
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

/** Every command name the sandbox command runs: a shell function by one of these names is dropped first. */
const SHELL_NAMES = "builtin command declare typeset echo printf read cd test [ shopt set unset export exit return env git head tail base64 wc sed";
/** git's environment: nothing inherited (`env -i`), no user or system config, no optional locks, no lazy fetch. */
const GIT_ENV = "PATH=/usr/local/bin:/usr/bin:/bin HOME=/nonexistent LC_ALL=C GIT_CONFIG_NOSYSTEM=1 GIT_CONFIG_GLOBAL=/dev/null " +
  "GIT_OPTIONAL_LOCKS=0 GIT_NO_LAZY_FETCH=1 GIT_TERMINAL_PROMPT=0 GIT_PAGER=cat GIT_NO_REPLACE_OBJECTS=1";
/** Settings that would run a configured command, reach a remote, or change which paths the output covers. */
const GIT_CONFIG = [
  "core.fsmonitor=false", "core.quotepath=off", "core.hooksPath=/dev/null", "diff.external=", "protocol.allow=never",
  "diff.relative=false",
].map((c) => `-c ${c}`).join(" ");

/**
 * The read-only bash command that prints a working copy's changes: a header (working copy, base, merge base, head,
 * counts, and on the first page the changed files), the marker, then one page of the diff or patch in base64 (so byte
 * offsets are exact).
 *
 * - Working copy: `mountPath`, else the single one of /workspace and /workspace/* that has a `.git`.
 * - Head: `branch` (local, else `origin/<branch>`; only its commits), else the working copy (HEAD's commits plus
 *   uncommitted and untracked files for a diff). Base: `base`, else the remote's default branch (`origin/HEAD`,
 *   `origin/main`, `origin/master`); changes are counted from the merge base of the two.
 *
 * It runs in the agent's own shell, which the agent (and the repository) can shape, so it is hardened:
 * - a subshell; shell functions named like any command it runs are dropped (in POSIX mode, where the special builtin
 *   `unset` cannot itself be a function), and IFS, `set` and glob options are reset, so nothing the agent's shell set
 *   or defined changes what runs or how names expand, and nothing here touches the agent's shell;
 * - git runs under `env -i` with a fixed environment: no inherited GIT_* variable (GIT_EXEC_PATH, GIT_DIR, traces), no
 *   user or system config;
 * - read-only and offline: no command that writes (`GIT_OPTIONAL_LOCKS=0`, so not even an index refresh), no remote
 *   transport (`protocol.allow=never`, `GIT_NO_LAZY_FETCH`), and no command the repository configures: no fsmonitor,
 *   hooks, external diff or textconv, and every `filter.*.clean/smudge/process` of its config emptied;
 * - bounded in the sandbox: `tail -c`/`head -c` cut the page there (git stops on SIGPIPE), the file list at
 *   `ARTIFACT_MAX_FILES` lines, printed on the first page only;
 * - every git exit status is checked: a failure is exit 23 with git's error, never an empty or partial page.
 */
export function gitArtifactCommand(raw: GitArtifactInput): string {
  const input = normalizeArtifactInput(raw);
  const wt = input.branch === undefined;
  const first = input.offset === 0;
  const spec = ["--", ".", ...ARTIFACT_NOISE_DIRS.map((d) => shq(`:(exclude,glob)**/${d}/**`))].join(" ");
  // `--src-prefix`/`--dst-prefix` on the command line beat any noprefix or mnemonicPrefix config (git apply and git am
  // need a/ b/); a `format.noprefix=false` override is not used, because git 2.43 reads any value of it as true.
  const diffOpts = "--no-color --no-ext-diff --no-textconv --src-prefix=a/ --dst-prefix=b/";
  const ok = (v: string) => `{ [ "${v}" = 0 ] || [ "${v}" = 141 ]; }`;
  // The changed files (status TAB path), given a pathspec: for a diff of the working copy, against the merge base
  // plus untracked files ("?"); otherwise the commits since the merge base. A git failure is the function's status.
  const names = wt && input.kind === "diff"
    ? `names() { g diff ${diffOpts} --name-status "$mb" "$@" || return ${EXIT_GIT}; g ls-files --others --exclude-standard "$@" | sed 's/^/?\t/'; [ "\${PIPESTATUS[0]}" = 0 ] || return ${EXIT_GIT}; }`
    : `names() { g diff ${diffOpts} --name-status "$mb" "$head" "$@" || return ${EXIT_GIT}; }`;
  const body = input.kind === "patch"
    ? `body() { g format-patch --stdout ${diffOpts} "$mb..$head" ${spec}; }`
    : wt
      ? [
        "body() {",
        `  g diff ${diffOpts} "$mb" ${spec}; s=$?; ${ok("$s")} || return ${EXIT_GIT}; [ "$s" = 0 ] || return 141`,
        // Untracked files as additions (`diff --no-index` exits 1 when they differ, which they do). An untracked
        // nested repository is listed as a directory: it is skipped, as git skips it.
        `  g ls-files -z --others --exclude-standard ${spec} | while IFS= read -r -d '' f; do [ -d "$f" ] && [ ! -L "$f" ] && continue; g diff ${diffOpts} --no-index -- /dev/null "$f"; s=$?; [ "$s" -le 1 ] || exit "$s"; done`,
        `  l=("\${PIPESTATUS[@]}"); ${ok("${l[0]}")} || return ${EXIT_GIT}; [ "\${l[1]}" = 0 ] && return 0; [ "\${l[1]}" = 141 ] && return 141; return ${EXIT_GIT}`,
        "}",
      ].join("\n")
      : `body() { g diff ${diffOpts} "$mb" "$head" ${spec}; }`;
  const candidates = input.mountPath !== undefined ? shq(input.mountPath) : `${ARTIFACT_DISCOVERY_ROOT} ${ARTIFACT_DISCOVERY_ROOT}/*/`;
  return [
    "(",
    // POSIX mode first (an assignment, not a command): there the special builtin `unset` wins over a function, so
    // the functions that could stand in for what runs below are dropped whatever the agent's shell defined.
    "POSIXLY_CORRECT=1",
    `unset -f ${SHELL_NAMES.split(" ").map((n) => (n === "[" ? "'['" : n)).join(" ")} 2>/dev/null`,
    "unset POSIXLY_CORRECT",
    "IFS=$' \\t\\n'",
    "set +e +u +f +x +v +o pipefail +o posix 2>/dev/null",
    "shopt -u failglob nullglob dotglob nocaseglob globstar 2>/dev/null",
    "export PATH=/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin LC_ALL=C 2>/dev/null",
    "fk=()",
    `g() { command -p env -i ${GIT_ENV} git ${GIT_CONFIG} "\${fk[@]}" "$@"; }`,
    `found=(); for d in ${candidates}; do d="\${d%/}"; [ -e "$d/.git" ] && found+=("$d"); done`,
    `[ \${#found[@]} -gt 0 ] || { echo "no git working copy at ${input.mountPath ?? `${ARTIFACT_DISCOVERY_ROOT} or ${ARTIFACT_DISCOVERY_ROOT}/*`}" >&2; exit ${EXIT_NO_CLONE}; }`,
    `[ \${#found[@]} = 1 ] || { printf '%s\\n' "\${found[@]}" >&2; exit ${EXIT_SEVERAL}; }`,
    `cd "\${found[0]}" || exit ${EXIT_NO_CLONE}`,
    // The repository's own content filters are commands: each one configured is emptied for every git call below.
    `while IFS= read -r k; do [ -n "$k" ] && fk+=(-c "$k="); done <<< "$(g config --name-only --get-regexp '^filter\\..*\\.(clean|smudge|process)$' 2>/dev/null)"`,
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
    `n="$(g rev-list --count "$mb..$head")" || exit ${EXIT_GIT}; echo "commits $n"`,
    ...(wt ? [`n="$( { g diff --name-only HEAD ${spec} && g ls-files --others --exclude-standard ${spec}; } | wc -l; exit "\${PIPESTATUS[0]}")" || exit ${EXIT_GIT}; echo "uncommitted $n"`] : []),
    // The file list and its counts, on the first page only (later pages omit them): one pass with the noise
    // excluded (the list), one without (to count the noise).
    ...(first
      ? [
        `kl="$(names ${spec})" || exit ${EXIT_GIT}; kept=0; [ -z "$kl" ] || kept="$(printf '%s\\n' "$kl" | wc -l)"`,
        `all="$(names -- . | wc -l; exit "\${PIPESTATUS[0]}")" || exit ${EXIT_GIT}`,
        `echo "files $kept"; echo "noise $((all - kept))"`,
        `[ -z "$kl" ] || printf '%s\\n' "$kl" | head -n ${ARTIFACT_MAX_FILES}`,
      ]
      : []),
    `echo ${MARKER}`,
    // One page, base64 so the Worker counts exact bytes: `limit` + 1 to see whether more follows.
    `body | tail -c +${input.offset + 1} | head -c ${input.limit + 1} | base64; p=("\${PIPESTATUS[@]}")`,
    `${ok("${p[0]}")} || { echo "git failed (exit \${p[0]})" >&2; exit ${EXIT_GIT}; }`,
    `${ok("${p[1]}")} && [ "\${p[2]}" = 0 ] && [ "\${p[3]}" = 0 ] || { echo "reading the output failed (\${p[*]})" >&2; exit ${EXIT_GIT}; }`,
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
  /** The first page only (offset 0): the changed files, at most `ARTIFACT_MAX_FILES`. */
  files?: ArtifactFile[];
  /** First page only: changed files in all, noise excluded. */
  filesCount?: number;
  filesTruncated?: boolean;
  noiseFilesExcluded?: number;
  content: string;
  offset: number;
  /** Bytes of `content` (UTF-8). */
  bytes: number;
  truncated: boolean;
  /** The next page's offset while `truncated`. */
  nextOffset?: number;
}

/**
 * Reads `gitArtifactCommand`'s output; its exit codes become readable errors. `configuredRepo`: the working copy read
 * is a `githubRepos` repository (one not cloned yet is `diff_no_clone`; any other missing one is `no_git_workspace`).
 */
export function parseGitArtifactOutput(
  out: { exitCode: number | null; stdout: string; stderr: string },
  input: { offset: number; limit: number; configuredRepo?: boolean },
): GitArtifactPage {
  const detail = out.stderr.trim().split("\n").filter(Boolean).slice(-3).join("; ").slice(0, 500);
  if (out.exitCode === EXIT_NO_CLONE) {
    if (!input.configuredRepo) throw noGitWorkspace(detail || "no git working copy in /workspace or a directory directly under it");
    throw new ApiError(409, "diff_no_clone", `The agent's workspace has no clone of the repository (${detail}); a githubRepos repository is cloned when the agent's next run starts`);
  }
  if (out.exitCode === EXIT_SEVERAL) {
    throw bad(`mountPath: the sandbox has several git working copies (${out.stderr.trim().split("\n").slice(0, 10).join(", ")}); pass one`);
  }
  if (out.exitCode === EXIT_NO_REF) throw new ApiError(404, "diff_ref_not_found", `${detail}; pass branch if the run worked on another one`);
  if (out.exitCode === EXIT_NO_BASE) throw new ApiError(404, "diff_ref_not_found", `The base is not usable (${detail}); pass base (a branch, tag or commit in the working copy)`);
  if (out.exitCode !== 0) throw new ApiError(502, "diff_failed", `git failed (exit ${out.exitCode ?? "none"})${detail ? `: ${detail}` : ""}`);
  // The last marker: a file name in the header may hold one, base64 never does.
  const at = out.stdout.lastIndexOf(`\n${MARKER}\n`);
  if (at < 0) throw new ApiError(502, "diff_failed", "git printed no result");
  const header = out.stdout.slice(0, at).split("\n");
  const field = (name: string) => header.find((l) => l.startsWith(`${name} `))?.slice(name.length + 1) ?? "";
  const count = (name: string) => Number.parseInt(field(name), 10) || 0;
  const files = header.filter((l) => /^([A-Z][0-9]*|\?)\t/.test(l)).map((l): ArtifactFile => {
    const [status, a, b] = l.split("\t");
    return b !== undefined ? { status: status!, path: b, from: a! } : { status: status!, path: a! };
  });
  let raw: Uint8Array;
  try {
    raw = base64Bytes(out.stdout.slice(at + MARKER.length + 2));
  } catch {
    throw new ApiError(502, "diff_failed", "The sandbox's git output was cut or malformed; retry with a smaller limit");
  }
  const truncated = raw.length > input.limit;
  // Cut at `limit`, moved back to the start of a UTF-8 character (never more than 3 bytes): pages join exactly.
  let end = raw.length;
  if (truncated) {
    end = input.limit;
    for (let back = 0; back < 3 && end > 0 && (raw[end]! & 0xc0) === 0x80; back++) end--;
    // Bytes that are not UTF-8 (a run of continuation bytes): cut at `limit` anyway, so the next page always advances.
    if (end === 0) end = input.limit;
  }
  const page = raw.subarray(0, end);
  const uncommitted = header.some((l) => l.startsWith("uncommitted ")) ? count("uncommitted") : undefined;
  const listed = header.some((l) => l.startsWith("files "));
  const filesCount = count("files");
  return {
    mountPath: field("mount"),
    base: field("base"),
    baseCommit: field("baseCommit"),
    head: field("head"),
    commits: count("commits"),
    ...(uncommitted !== undefined ? { uncommitted } : {}),
    ...(listed ? { files, filesCount, filesTruncated: filesCount > files.length, noiseFilesExcluded: count("noise") } : {}),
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

/** What `readRunArtifact` needs of an agent (its Durable Object stub). */
export interface ArtifactStub {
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
  const branch = input.branch ?? coderOutput(run.output).branch?.replace(/^origin\//, "");
  const state = await stub.getState();
  const repos = state.githubRepos ?? [];
  let mountPath = input.mountPath;
  if (mountPath === undefined && repos.length > 1) {
    throw bad(`mountPath: the agent has ${repos.length} repositories; pass one of ${repos.map((r) => r.mountPath).join(", ")}`);
  }
  if (mountPath === undefined && repos.length === 1) mountPath = repos[0]!.mountPath;
  const configuredRepo = mountPath !== undefined && repos.some((r) => r.mountPath === mountPath);
  // Not a githubRepos repository and no shell: the agent cannot have cloned one, so no sandbox is started to look.
  if (!configuredRepo && !(state.builtins ?? []).includes("bash")) {
    throw noGitWorkspace(mountPath !== undefined
      ? `${mountPath} is not one of its githubRepos repositories, and it has no bash tool to clone one`
      : "it has no githubRepos repository and no bash tool to clone one");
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
  const { content, files, ...page } = parseGitArtifactOutput(raw, { offset: input.offset, limit: input.limit, configuredRepo });
  if (input.kind === "patch" && page.commits === 0) {
    // Branch mode never looked at the working copy, so it says nothing about uncommitted changes there.
    const pending = page.uncommitted === undefined
      ? `; branch ${branch} has none of its own: omit branch to read the working copy, or have the agent commit on it`
      : page.uncommitted > 0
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
    ...(files ? { filesChanged: files } : {}),
    ...(input.kind === "patch" ? { patch: content } : { diff: content }),
  };
}
