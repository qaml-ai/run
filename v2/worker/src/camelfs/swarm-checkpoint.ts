import { WORKSPACE_NOISE_DIRS } from "../lib/files-changed.ts";

// Only child-runner's item forks. A user branch named swarm/... alone must never change checkpoint policy.
export function isSwarmItemRef(lineage: string, ref: string): boolean {
  const item = /^refs\/heads\/swarm\/(swm_[a-f0-9]+)\/item-(\d+)$/.exec(ref);
  return !!item && lineage.startsWith(`swm-${item[1]}-i${item[2]}-a`);
}

const cacheDirs = WORKSPACE_NOISE_DIRS.map((dir) => `/${dir}/`);

// Use the outermost cache directory, including its prefix. A vendored root node_modules
// protects everything inside it, but doesn't affect packages/app/node_modules.
function cacheRoot(path: string): string | undefined {
  const absolute = "/" + path;
  let first = Infinity;
  let root: string | undefined;
  for (const dir of cacheDirs) {
    const index = absolute.indexOf(dir);
    if (index >= 0 && index < first) {
      first = index;
      root = absolute.slice(0, index + dir.length);
    }
  }
  return root;
}

type File = { path: string; type: string; size?: number };

export function isIgnoreFile(path: string): boolean {
  return path === ".gitignore" || path.endsWith("/.gitignore");
}

export async function hasIgnoreNegation<T extends File>(files: T[], read: (file: T) => Promise<{ content: string | null }>): Promise<boolean> {
  for (const file of files) {
    const { path, type, size } = file;
    if (!isIgnoreFile(path)) continue;
    if (type !== "file") return true;
    const { content } = await read(file);
    if (content == null || content.includes("\0") || /^!/m.test(content)) return true;
    if (size !== undefined && new TextEncoder().encode(content).length !== size) return true;
  }
  return false;
}

/** A deletion could be the source of a move into any directory, even when the bytes changed. */
export function hasTrackedDeletion(base: File[], remaining: File[]): boolean {
  const paths = new Set(remaining.filter((file) => file.type !== "dir").map((file) => file.path));
  return base.some((file) => file.type !== "dir" && !paths.has(file.path));
}

/** Only discard wholly untracked caches. Check the immutable ignore files once, across all chunks. */
export function swarmCheckpointFilter(base: File[], hasNegation: () => Promise<boolean>) {
  const tracked = new Set(base.filter((file) => file.type !== "dir").map((file) => cacheRoot(file.path)));
  let keepAll: boolean | undefined;
  return async <T extends { path: string }>(puts: T[]): Promise<T[]> => {
    if (keepAll) return puts;
    const kept = puts.filter(({ path }) => {
      const root = cacheRoot(path);
      return !root || tracked.has(root) || isIgnoreFile(path);
    });
    if (kept.length === puts.length) return puts;
    // An unreadable rules file or incomplete scan must never cost the caller a file.
    keepAll ??= await hasNegation().catch(() => true);
    return keepAll ? puts : kept;
  };
}
