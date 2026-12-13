import type { CamelFsClient, CamelFsWriteRequest } from "../camelfs.ts";

export async function writeRepoCommit(
  opts: {
    cfs: CamelFsClient;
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
