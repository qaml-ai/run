import type { CamelFsClient, CamelFsWriteRequest } from "../camelfs.ts";
import { normalizeRelPath } from "../camelfs/objects.ts";
import { createKeyedSerializer } from "../lib/reliable.ts";
import { ApiError } from "../types.ts";

// V2-L49: a deferred lineage may still reject every stale head, even for disjoint paths.
// Share the queue between Pi and codemode without turning same-path races into silent overwrites.
export function createFileWriter() {
  type PreparedWrite = Parameters<typeof writeRepoCommit>[1] | null;
  const writes = createKeyedSerializer();
  const pending = new Set<string>();
  return async (
    opts: Parameters<typeof writeRepoCommit>[0],
    paths: string[],
    prepare: () => Promise<PreparedWrite> | PreparedWrite,
  ) => {
    const ref = JSON.stringify([opts.lineage, opts.branch]);
    const keys = paths.map(path => ref + normalizeRelPath(path, false));
    const conflict = keys.findIndex(key => pending.has(key));
    if (conflict !== -1) {
      throw new ApiError(409, "cas_conflict", `concurrent write on ref "${opts.branch}" (path "${paths[conflict]}" modified concurrently)`);
    }
    for (const key of keys) pending.add(key);
    try {
      // Read a patch's base after earlier writes on this ref have landed.
      return await writes.run(ref, async () => {
        const write = await prepare();
        // A patch can create and remove a temporary file without changing the repository.
        if (write !== null) return writeRepoCommit(opts, write);
      });
    } finally {
      for (const key of keys) pending.delete(key);
    }
  };
}

export async function writeRepoCommit(
  opts: {
    cfs: Pick<CamelFsClient, "write">;
    repoId: string;
    lineage: string;
    branch: string;
    agentId: string;
    onFilesChanged?: (files: string[]) => void;
    onRepoCommit?: (repoId: string, commit: string) => void | Promise<void>;
  },
  write: Pick<CamelFsWriteRequest, "puts" | "deletes" | "expectedCommit"> & { message: string },
) {
  const out = await opts.cfs.write(opts.lineage, {
    ref: opts.branch,
    holder: opts.agentId,
    author: `agent:${opts.agentId}`,
    ...write,
  });
  opts.onFilesChanged?.(out.changed);
  await opts.onRepoCommit?.(opts.repoId, out.commit);
  return out;
}
