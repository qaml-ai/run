import ignore, { type Ignore } from "ignore";
import { WORKSPACE_NOISE_DIRS } from "../lib/files-changed.ts";
import type { TreeEntry } from "./objects.ts";

// Only child-runner's item forks. A user branch named swarm/... alone must never change checkpoint policy.
export function isSwarmItemRef(lineage: string, ref: string): boolean {
  const item = /^refs\/heads\/swarm\/(swm_[a-f0-9]+)\/item-(\d+)$/.exec(ref);
  return !!item && lineage.startsWith(`swm-${item[1]}-i${item[2]}-a`);
}

const cacheDirs = WORKSPACE_NOISE_DIRS.map((dir) => `/${dir}/`);

/**
 * GitHub import removes .git. The camelFS tree is the index for an automatic checkpoint.
 * Read only .gitignore files on a new path's ancestors, once per batch. An explicit file-tool
 * write is already tracked. It and any edits or deletions of tracked files always survive.
 */
export function swarmCheckpointFilter(entries: TreeEntry[], read: (hash: string) => Promise<Uint8Array>) {
  const tracked = new Map(entries.map((entry) => [entry.path, entry]));
  const rules = new Map<string, Ignore>();
  return async (path: string): Promise<boolean> => {
    if (tracked.has(path)) return true;
    const absolute = "/" + path;
    if (cacheDirs.some((dir) => absolute.includes(dir))) return false;
    let ignored = false;
    for (let start = 0; ; ) {
      const file = tracked.get(path.slice(0, start) + ".gitignore");
      if (file?.type === "file") {
        let matcher = rules.get(file.hash);
        if (!matcher) {
          matcher = ignore({ ignorecase: false }).add(new TextDecoder().decode(await read(file.hash)));
          rules.set(file.hash, matcher);
        }
        const relative = path.slice(start);
        // A nested rule cannot restore a path inside an excluded parent directory.
        const parent = relative.lastIndexOf("/");
        if (parent >= 0 && matcher.ignores(relative.slice(0, parent + 1))) return false;
        const match = matcher.test(relative);
        if (match.ignored) ignored = true;
        if (match.unignored) ignored = false;
      }
      const slash = path.indexOf("/", start);
      if (slash === -1) return !ignored;
      start = slash + 1;
    }
  };
}
