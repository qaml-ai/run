import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import type { TenantState } from "./runtime.ts";
import { CamelFsClient } from "../camelfs.ts";
import { randomId } from "../crypto.ts";
import { extractApiError } from "../types.ts";
import { requireProfile, readProfileOrNull } from "./profile.ts";
import { parsePaginationCursor } from "./pagination.ts";
import { NotFoundError } from "../effect/errors.ts";
import { DoSqlite } from "../effect/do-sqlite.ts";

export interface RepoRecord {
  repoId: string;
  name: string;
  lineage: string;
  defaultRef: string;
  commit: string;
  createdAt: number;
}

const RepoRow = Schema.Struct({
  id: Schema.String,
  name: Schema.String,
  lineage: Schema.String,
  default_ref: Schema.String,
  commit_hash: Schema.String,
  created_at: Schema.Number,
});

const readRepos = Effect.fn("TenantRepos.read")(function*(query: string, ...params: SqlStorageValue[]) {
  const db = yield* DoSqlite;
  const rows = yield* db.queryDecoded(RepoRow, query, ...params);
  return rows.map((row): RepoRecord => ({
    repoId: row.id,
    name: row.name,
    lineage: row.lineage,
    defaultRef: row.default_ref,
    commit: row.commit_hash,
    createdAt: row.created_at,
  }));
});

// ---- 6. Repos Directory (`repos`) ----

export async function createRepo(runtime: TenantState, body?: {
  repoId?: string;
  name?: string;
  existingLineage?: string;
  defaultRef?: string;
  commit?: string;
  /** Also points this agent at the new repo (what `updateAgentRepo` does), in the same call; `branch` defaults to the repo's. */
  forAgent?: { agentId: string; branch?: string };
}): Promise<RepoRecord & { agentIndexed?: true }> {
  const profile = requireProfile(runtime);
  const repoId = body?.repoId || randomId("repo", 8);
  const name = body?.name?.trim() || repoId;
  const createdAt = runtime.now();

  let lineage = body?.existingLineage ?? "";
  let defaultRef = body?.defaultRef ?? "refs/heads/main";
  let commit = body?.commit ?? "";

  if (!lineage) {
    const cfs = new CamelFsClient(runtime.env, profile.id);
    const calledAt = runtime.now();
    const created = await cfs.createLineage();
    const lineageMs = runtime.now() - calledAt;
    const serverMs = (created as { serverMs?: number }).serverMs;
    // A new repository's lineage: the call into its new Durable Object (lineageHopMs, its creation) and the lineage's
    // own work (lineageServerMs).
    console.log(JSON.stringify({
      event: "camelfs_repo_create",
      lineageMs,
      ...(serverMs !== undefined ? { lineageServerMs: serverMs, lineageHopMs: Math.max(0, lineageMs - serverMs) } : {}),
    }));
    lineage = created.lineage;
    defaultRef = created.defaultRef || "refs/heads/main";
    commit = created.commit;
  }

  runtime.sql.exec(
    `INSERT INTO repos (id, name, lineage, default_ref, commit_hash, created_at)
     VALUES (?1, ?2, ?3, ?4, ?5, ?6)`,
    repoId,
    name,
    lineage,
    defaultRef,
    commit,
    createdAt,
  );
  if (body?.forAgent) {
    runtime.sql.exec(
      `UPDATE agents_index SET repo_id = ?1, branch = ?2, updated_at = ?3 WHERE id = ?4`,
      repoId,
      body.forAgent.branch || defaultRef,
      runtime.now(),
      body.forAgent.agentId,
    );
  }

  return {
    repoId,
    name,
    lineage,
    defaultRef,
    commit,
    createdAt,
    // The acknowledgement that the agent's index row points at this repo (#1444). A TenantDO from before forAgent
    // returns the repo without it, and the AgentDO then records the repo itself.
    ...(body?.forAgent ? { agentIndexed: true as const } : {}),
  };
}

export async function listRepos(runtime: TenantState, opts?: {
  limit?: number;
  cursor?: string;
  prefix?: string;
}): Promise<RepoRecord[] | { repos: RepoRecord[]; nextCursor?: string; total: number }> {
  requireProfile(runtime);
  if (opts === undefined) {
    return runtime.runSync(readRepos(`SELECT * FROM repos ORDER BY created_at DESC, id DESC`));
  }

  const limit = Math.min(200, Math.max(1, Math.floor(opts.limit ?? 50)));
  const offset = parsePaginationCursor(opts.cursor);
  const prefix = opts.prefix?.trim() || "";

  const clauses: string[] = [];
  const params: SqlStorageValue[] = [];
  if (prefix) {
    params.push(prefix.length, prefix, prefix.length, prefix);
    clauses.push(`(substr(id, 1, ?1) = ?2 OR substr(name, 1, ?3) = ?4)`);
  }
  const whereSql = clauses.length > 0 ? `WHERE ${clauses.join(" AND ")}` : "";

  const totalRow = runtime.sql
    .exec<{ cnt: number }>(`SELECT COUNT(*) AS cnt FROM repos ${whereSql}`, ...params)
    .one();
  const total = Number(totalRow.cnt ?? 0);

  const pageParams = [...params, limit, offset];
  const limitIdx = params.length + 1;
  const offsetIdx = params.length + 2;
  const repos = runtime.runSync(readRepos(
    `SELECT * FROM repos ${whereSql} ORDER BY created_at DESC, id DESC LIMIT ?${limitIdx} OFFSET ?${offsetIdx}`,
    ...pageParams,
  ));
  const nextOffset = offset + repos.length;
  return {
    repos,
    ...(nextOffset < total ? { nextCursor: String(nextOffset) } : {}),
    total,
  };
}

export async function getRepo(runtime: TenantState, repoId: string): Promise<RepoRecord> {
  requireProfile(runtime);
  const [repo] = runtime.runSync(readRepos(`SELECT * FROM repos WHERE id = ?1 LIMIT 1`, repoId));
  if (!repo) {
    throw new NotFoundError({ code: "not_found", message: `Repository '${repoId}' not found` });
  }
  return repo;
}

export async function updateRepoCommit(runtime: TenantState, repoId: string, commit: string): Promise<void> {
  if (!readProfileOrNull(runtime) || !commit) return;
  runtime.sql.exec(
    `UPDATE repos SET commit_hash = ?1 WHERE id = ?2`,
    commit,
    repoId,
  );
}

export async function deleteRepo(runtime: TenantState, repoId: string): Promise<{ deleted: true }> {
  const profile = requireProfile(runtime);
  const repo = await runtime.rpc.getRepo(repoId);
  const cfs = new CamelFsClient(runtime.env, profile.id);
  try {
    await cfs.deleteLineage(repo.lineage);
  } catch (err) {
    const apiErr = extractApiError(err);
    if (!apiErr || apiErr.status !== 404) {
      throw err;
    }
  }
  runtime.sql.exec(`DELETE FROM repos WHERE id = ?1`, repoId);
  return { deleted: true };
}
