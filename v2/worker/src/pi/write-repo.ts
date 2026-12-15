import type { CamelFsClient, CamelFsWriteRequest } from "../camelfs.ts";
import { normalizeRelPath } from "../camelfs/objects.ts";
import { createKeyedSerializer } from "../lib/reliable.ts";
import { ApiError } from "../types.ts";

// V2-L48: a deferred lineage may still reject every stale head, even for disjoint paths.
// Share the queue between Pi and codemode without turning same-path races into silent overwrites.
export function createFileWriter() {
  const writes = createKeyedSerializer();
  const pending = new Set<string>();
  return async (
    opts: Parameters<typeof writeRepoCommit>[0],
    put: NonNullable<CamelFsWriteRequest["puts"]>[number],
    message: string,
  ) => {
    const ref = JSON.stringify([opts.lineage, opts.branch]);
    const key = ref + normalizeRelPath(put.path, false);
    if (pending.has(key)) {
      throw new ApiError(409, "cas_conflict", `concurrent write on ref "${opts.branch}" (path "${put.path}" modified concurrently)`);
    }
    pending.add(key);
    try {
      return await writes.run(ref, () => writeRepoCommit(opts, { message, puts: [put] }));
    } finally {
      pending.delete(key);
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
  write: Pick<CamelFsWriteRequest, "puts" | "deletes"> & { message: string },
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
