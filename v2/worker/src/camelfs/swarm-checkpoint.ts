import ignore, { type Ignore } from "ignore";
import { WORKSPACE_NOISE_DIRS } from "../lib/files-changed.ts";
import type { ContainerDeltaResponse } from "./delta-wire.ts";
import { base64ToBytes, exactWorkspacePath, hashObject, type TreeEntry } from "./objects.ts";

// Only child-runner's item forks. A user branch named swarm/... alone must never change checkpoint policy.
export function isSwarmItemRef(lineage: string, ref: string): boolean {
  const item = /^refs\/heads\/swarm\/(swm_[a-f0-9]+)\/item-(\d+)$/.exec(ref);
  return !!item && lineage.startsWith(`swm-${item[1]}-i${item[2]}-a`);
}

const cacheDirs = WORKSPACE_NOISE_DIRS.map((dir) => `/${dir}/`);

type Put = ContainerDeltaResponse["puts"][number];

function bytes(put: Put): Uint8Array {
  return put.data ?? (put.base64 ? base64ToBytes(put.base64) : new Uint8Array());
}

function parseRules(data: Uint8Array): Ignore {
  return ignore({ ignorecase: false }).add(new TextDecoder().decode(data));
}

/** GitHub import removes .git. Use the pre-command camelFS tree as the index across delta chunks. */
export function swarmCheckpointFilter(entries: TreeEntry[], read: (hash: string) => Promise<Uint8Array>) {
  const tracked = new Map(entries.map((entry) => [entry.path, entry]));
  const deleted = new Set<string>();
  let allHashes: Set<string> | undefined;
  // null means removed, false means the changed rules aren't available inline. Keep files in doubt.
  const rules = new Map<string, Ignore | null | false>();
  const isRules = (path: string) => path === ".gitignore" || path.endsWith("/.gitignore");

  async function include(path: string, chunk: ContainerDeltaResponse): Promise<boolean> {
    if (tracked.has(path)) return true;
    let ignored = false;
    let allowed = false;
    for (let start = 0; ; ) {
      const name = path.slice(0, start) + ".gitignore";
      // The daemon walks in path order. A dotfile can sort before its directory's rules in a later chunk.
      if (chunk.hasMore && (!chunk.nextAfterPath || name > chunk.nextAfterPath)) return true;
      let matcher = rules.get(name);
      if (matcher === undefined) {
        const file = tracked.get(name);
        matcher = file?.type === "file" ? parseRules(await read(file.hash)) : null;
        rules.set(name, matcher);
      }
      if (matcher === false) return true;
      if (matcher) {
        const relative = path.slice(start);
        for (let i = relative.indexOf("/"); i >= 0; i = relative.indexOf("/", i + 1)) {
          const parent = matcher.test(relative.slice(0, i + 1));
          if (parent.ignored) return false;
          if (parent.unignored) allowed = true;
        }
        const match = matcher.test(relative);
        if (match.ignored) ignored = true;
        if (match.unignored) {
          ignored = false;
          allowed = true;
        }
      }
      const slash = path.indexOf("/", start);
      if (slash === -1) break;
      start = slash + 1;
    }
    const absolute = "/" + path;
    return !ignored && (allowed || !cacheDirs.some((dir) => absolute.includes(dir)));
  }

  return async (chunk: ContainerDeltaResponse): Promise<Put[]> => {
    // Install the whole chunk's rule changes before examining any of its paths, regardless of wire order.
    for (const path of chunk.deletes ?? []) {
      const source = tracked.get(path);
      if (source) deleted.add(source.hash);
      if (isRules(path)) rules.set(path, null);
    }
    for (const put of chunk.puts ?? []) {
      if (isRules(put.path)) rules.set(put.path, put.linkTarget ? null : put.blob ? false : parseRules(bytes(put)));
    }
    for (const file of chunk.skipped ?? []) if (isRules(file.path)) rules.set(file.path, false);

    const kept: Put[] = [];
    for (const put of chunk.puts ?? []) {
      if (await include(exactWorkspacePath(put.path), chunk)) {
        kept.push(put);
        continue;
      }
      // A rename is a delete and a put, in either order and possibly in separate chunks.
      // Only consider all tracked hashes when a later chunk could still contain the deletion.
      if (!chunk.hasMore && !deleted.size) continue;
      const candidates = chunk.hasMore ? (allHashes ??= new Set(entries.map((entry) => entry.hash))) : deleted;
      const hash = put.blob?.objectHash ?? await hashObject(
        "blob", put.linkTarget ? new TextEncoder().encode(put.linkTarget) : bytes(put),
      );
      if (candidates.has(hash)) kept.push(put);
    }
    return kept;
  };
}
