/**
 * Top-level `repo` option for swarms (`POST /v2/swarms` and Hosted MCP's `fan_out`):
 * normalization, ref validation, conflict rules, camelRun-grounded import limits, and redacted projections.
 */
import { parseRepoRef, type RepoRef } from "./coding-task.ts";
import { apiError } from "./error-codes.ts";
import { GITHUB_TOKEN_AS_KEY, looksLikeGitHubToken } from "./github-repos.ts";
import { normalizeSwarmTarget, type SwarmCreateInput, type SwarmTarget } from "../swarm/types.ts";

/**
 * Import bounds from container & DO budgets: 25,000 files (4×800 R2 batch checkpoint flush & 512 MiB tree JSON),
 * 1 GiB total / 500 MiB per file (12 GB container disk & 512 MiB tmpfs delta layer in `cowfuse.go`), 300 s (~$0.01 cap).
 * Larger repos push a filtered copy via `camelrun repo push --exclude ...`.
 */
export const SWARM_IMPORT_MAX_FILES = 25_000;
export const SWARM_IMPORT_MAX_TOTAL_BYTES = 1024 * 1024 * 1024;
export const SWARM_IMPORT_MAX_FILE_BYTES = 500 * 1024 * 1024;
export const SWARM_IMPORT_TIMEOUT_S = 300;

export interface SwarmRepoObjectInput { id?: string; github?: string; ref?: string; credential?: string; }
export type SwarmRepoInput = string | SwarmRepoObjectInput;

export type NormalizedSwarmRepo =
  | { kind: "camelfs"; repoId: string; ref?: string }
  | { kind: "github"; repo: RepoRef; ref?: string; credential?: string };

export type SwarmRepoConfig =
  | { source: "camelfs"; baseRepoId: string; baseLineage: string; baseRef: string; baseCommit: string }
  | {
      source: "github";
      github: RepoRef;
      ref?: string;
      credentialKey?: string;
      credentialId?: string;
      importAttempt?: number;
      importRetryAt?: number;
      baseRepoId?: string;
      baseLineage?: string;
      baseRef?: string;
      baseCommit?: string;
      sourceSha?: string;
    };

export interface SwarmRepoSummary {
  source: "camelfs" | "github";
  repoId?: string;
  github?: string;
  ref?: string;
  baseCommit?: string;
  sourceSha?: string;
}

const CAMELFS_REPO_ID_RE = /^repo_[A-Za-z0-9_-]{4,128}$/;
const ALLOWED_REPO_KEYS = new Set(["id", "github", "ref", "credential"]);

/** Validates a branch, tag, or commit ref passed via `repo.ref`. */
export function validateSwarmRepoRef(raw: unknown): string {
  if (typeof raw !== "string") throw apiError("invalid_request", "`repo.ref` must be a non-empty string");
  const ref = raw.trim();
  if (!ref || ref !== raw || ref.length > 256 || /[\x00-\x1f\x7f\s]|[~^:?*[\\]|@{|\.\.|\/\/|^[-/]|[/.]$/.test(ref)) {
    throw apiError("invalid_request", "`repo.ref` is invalid (empty, >256 chars, whitespace, control chars, or git metacharacters)");
  }
  return ref;
}

/** Normalizes top-level `repo` input into a camelFS repo ID or GitHub repo spec; rejects secrets passed inline. */
export function normalizeSwarmRepoInput(raw: unknown): NormalizedSwarmRepo | null {
  if (raw === undefined || raw === null) return null;
  if (typeof raw === "string") {
    const s = raw.trim();
    if (!s) throw apiError("invalid_request", "`repo` cannot be empty");
    if (looksLikeGitHubToken(s)) throw apiError("invalid_request", `repo: ${GITHUB_TOKEN_AS_KEY}`);
    if (s.startsWith("repo_")) {
      if (!CAMELFS_REPO_ID_RE.test(s)) throw apiError("invalid_request", `Invalid camelFS repository id '${s.slice(0, 80)}'`);
      return { kind: "camelfs", repoId: s };
    }
    return { kind: "github", repo: parseRepoRef(s) };
  }
  if (typeof raw !== "object" || Array.isArray(raw)) {
    throw apiError("invalid_request", "`repo` must be a camelFS repo id (`repo_*`), GitHub `owner/name`, or `{ id?, github?, ref?, credential? }`");
  }
  const obj = raw as Record<string, unknown>;
  for (const k of Object.keys(obj)) {
    if (!ALLOWED_REPO_KEYS.has(k)) throw apiError("invalid_request", `Unknown \`repo\` field '${k}'`);
  }
  const hasId = obj.id !== undefined && obj.id !== null;
  const hasGithub = obj.github !== undefined && obj.github !== null;
  if (hasId === hasGithub) {
    throw apiError("invalid_request", "`repo` object must set exactly one of `id` (camelFS repo) or `github` (`owner/name`)");
  }
  const ref = obj.ref !== undefined && obj.ref !== null ? validateSwarmRepoRef(obj.ref) : undefined;
  if (hasId) {
    if (typeof obj.id !== "string" || !CAMELFS_REPO_ID_RE.test(obj.id.trim())) {
      throw apiError("invalid_request", "`repo.id` must be a valid camelFS repository id (`repo_*`)");
    }
    if (obj.credential !== undefined && obj.credential !== null) {
      throw apiError("invalid_request", "`repo.credential` is only valid with `repo.github`");
    }
    return { kind: "camelfs", repoId: obj.id.trim(), ...(ref ? { ref } : {}) };
  }
  if (typeof obj.github !== "string" || !obj.github.trim()) {
    throw apiError("invalid_request", "`repo.github` must be a GitHub `owner/name` or URL");
  }
  if (looksLikeGitHubToken(obj.github.trim())) throw apiError("invalid_request", `repo.github: ${GITHUB_TOKEN_AS_KEY}`);
  const repo = parseRepoRef(obj.github);
  let credential: string | undefined;
  if (obj.credential !== undefined && obj.credential !== null) {
    if (typeof obj.credential !== "string") throw apiError("invalid_request", "`repo.credential` must be a stored credential key");
    credential = obj.credential;
  }
  return { kind: "github", repo, ...(ref ? { ref } : {}), ...(credential ? { credential } : {}) };
}

/** Rejects conflicting item/target options (`{ agent }` targets, `repoId` mismatches, `branch: inherit|shared`, `fork: false`, `keepAgent`). */
export function assertNoSwarmRepoConflicts(
  input: SwarmCreateInput,
  repo: NormalizedSwarmRepo,
  defaultTarget: SwarmTarget | null,
  items: ReadonlyArray<{ idx: number; target: SwarmTarget | null; branch: string | null; collect?: string[]; forkExplicitFalse?: boolean; keepAgent: boolean | null }>,
): void {
  const checkModes = (prefix: string, branch: string | null | undefined, noFork: boolean, keep: boolean | null | undefined, collect?: string[]) => {
    if (collect?.length) throw apiError("collect_cross_lineage_unsupported", `${prefix}collect is not supported with top-level \`repo\` because each worker runs on an isolated fork (different lineage)`);
    if (branch === "inherit" || branch === "shared" || branch === "none") throw apiError("invalid_request", `${prefix}branch: "${branch}" conflicts with top-level \`repo\``);
    if (noFork) throw apiError("invalid_request", `${prefix}fork: false conflicts with top-level \`repo\``);
    if (keep === true) throw apiError("invalid_request", `${prefix}keepAgent: true conflicts with top-level \`repo\``);
  };
  const checkTarget = (target: SwarmTarget, where: string) => {
    const norm = normalizeSwarmTarget(target);
    if (norm.kind === "agent") {
      throw apiError("invalid_request", `${where}: top-level \`repo\` cannot target an existing agent ('${norm.agentIdOrKey}'); use \`{ config }\` or \`{ definition }\``);
    }
    const targetRepoId = norm.kind === "config" ? norm.config.repoId : norm.overrides.repoId;
    if (targetRepoId && (repo.kind !== "camelfs" || targetRepoId !== repo.repoId)) {
      throw apiError("invalid_request", `${where}: \`repoId\` ('${targetRepoId}') conflicts with top-level \`repo\``);
    }
  };
  checkModes("", input.branch?.trim(), input.fork === false || input.forkRepo === false, input.keepAgents === true || input.keepAgent === true, input.collect);
  if (defaultTarget !== null) checkTarget(defaultTarget, "target");
  for (const item of items) {
    checkModes(`items[${item.idx}].`, item.branch, Boolean(item.forkExplicitFalse), item.keepAgent, item.collect);
    if (item.target !== null) checkTarget(item.target, `items[${item.idx}].target`);
  }
}

/** Projects stored swarm repository metadata for API/MCP responses (strips internal credential fields). */
export function redactSwarmRepoConfig(repo: SwarmRepoConfig | null | undefined): SwarmRepoSummary | undefined {
  if (!repo) return undefined;
  if (repo.source === "camelfs") {
    return { source: "camelfs", repoId: repo.baseRepoId, ref: repo.baseRef, ...(repo.baseCommit ? { baseCommit: repo.baseCommit } : {}) };
  }
  return {
    source: "github",
    github: `${repo.github.owner}/${repo.github.name}`,
    ...(repo.baseRepoId ? { repoId: repo.baseRepoId } : {}),
    ...(repo.baseRef || repo.ref ? { ref: repo.baseRef ?? repo.ref } : {}),
    ...(repo.baseCommit ? { baseCommit: repo.baseCommit } : {}),
    ...(repo.sourceSha ? { sourceSha: repo.sourceSha } : {}),
  };
}
