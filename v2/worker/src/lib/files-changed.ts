/**
 * The changed-file list a run reports to callers (REST run records and Hosted MCP's get_run / task_status), bounded.
 *
 * A run records every path its sandbox wrote (`RunRecord.filesChanged`, stored in full: delivery and the OpenAI
 * compat output scan read it). One `pnpm install` writes thousands of files under `.local/share/pnpm/store`, and a
 * `git clone` writes the whole `.git` tree; in our Hosted MCP dogfood trial (December 2026) that made a
 * single task_status reply 100 KB (Claude Code) and 381 KB (Gemini), past Claude Code's MCP output limit (cut at
 * about 88-100 KB), so the client lost the cursor at the end of the reply. Only the presented list is bounded here:
 * stored data, commits and delivery are untouched.
 */

/**
 * At most this many paths are listed. Our reason, from the trial's pnpm run (Codex R4 B): 1,974 changed paths, of which
 * 1,818 were in the pnpm store (median 163 characters each, about 300 KB) and 104 under .git or node_modules, leaving
 * 52 repository files (a fresh clone; median 27 characters). 50 lists a normal change in full, and 50 paths of that
 * size are under 2 KB, a small share of a 40 KB poll reply (run-poll.ts MAX_RUN_REPLY_BYTES).
 */
export const MAX_FILES_CHANGED_LISTED = 50;

/**
 * Directory names whose files are package-manager or tool caches, never the work itself: a path with any of these
 * as a segment is not listed (it is still counted). Written by installs, builds and git, never by hand.
 */
export const NOISE_SEGMENTS: readonly string[] = [
  "node_modules", ".git", ".cache", ".npm", ".pnpm-store", ".pnpm", "__pycache__", ".venv",
  "site-packages", ".mypy_cache", ".pytest_cache", ".ruff_cache", ".tox", ".gradle", ".m2", ".rustup",
  ".nuget", ".pub-cache",
];
const NOISE_SEGMENT_SET = new Set(NOISE_SEGMENTS);
/** Multi-segment cache directories (a lone `pnpm`, `cache` or `mod` directory may be real work). */
export const NOISE_SEQUENCES: readonly string[] = [
  ".local/share/pnpm", ".local/state/pnpm", ".local/share/uv",
  ".yarn/cache", ".yarn/berry", ".yarn/unplugged",
  ".cargo/registry", ".cargo/git", "go/pkg/mod",
  ".bun/install/cache", ".bun/cache",
];
const NOISE_SEQUENCE_SLUGS = NOISE_SEQUENCES.map((s) => `/${s}/`);
/** Single source of truth shared with `lib/run-artifacts.ts` (`ARTIFACT_NOISE_DIRS`, where `.git` is already excluded by git). */
export const WORKSPACE_NOISE_DIRS: readonly string[] = [
  ...NOISE_SEGMENTS.filter((s) => s !== ".git"),
  ...NOISE_SEQUENCES,
];

/** True for a path inside a package-manager or tool cache (see NOISE_SEGMENTS and NOISE_SEQUENCES). */
export function isNoisePath(path: string): boolean {
  const segments = path.split("/").filter((s) => s && s !== ".");
  if (segments.some((s) => NOISE_SEGMENT_SET.has(s))) return true;
  const joined = `/${segments.join("/")}/`;
  return NOISE_SEQUENCE_SLUGS.some((seq) => joined.includes(seq));
}

export interface BoundedFilesChanged {
  filesChangedSource: "sandbox_writes";
  /** At most MAX_FILES_CHANGED_LISTED paths, cache directories left out, in the order the run wrote them. */
  filesChanged: string[];
  /** Every path the run changed, cache directories included. */
  filesChangedCount: number;
  /** How many of them are in cache directories (node_modules, .git, the pnpm store, ...) and so not listed. */
  filesChangedHidden: number;
  /** True when more paths outside cache directories changed than `filesChanged` lists. */
  filesChangedTruncated: boolean;
}

export function boundFilesChanged(files: readonly string[] | null | undefined): BoundedFilesChanged {
  const all = files ?? [];
  const shown = all.filter((p) => !isNoisePath(p));
  return {
    filesChangedSource: "sandbox_writes",
    filesChanged: shown.slice(0, MAX_FILES_CHANGED_LISTED),
    filesChangedCount: all.length,
    filesChangedHidden: all.length - shown.length,
    filesChangedTruncated: shown.length > MAX_FILES_CHANGED_LISTED,
  };
}

/** A run record as callers see it: `filesChanged` bounded, with its count fields (other fields as they were). */
export function boundRunFilesChanged<T extends { filesChanged?: readonly string[] | null }>(run: T): T & Partial<BoundedFilesChanged> {
  if (!run || typeof run !== "object" || !Array.isArray(run.filesChanged)) return run as T & Partial<BoundedFilesChanged>;
  // Already bounded (it has the count): bounding again would count the listed paths only.
  if (typeof (run as { filesChangedCount?: unknown }).filesChangedCount === "number") return run as T & Partial<BoundedFilesChanged>;
  return { ...run, ...boundFilesChanged(run.filesChanged) };
}
