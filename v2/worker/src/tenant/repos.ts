// TenantDO skills and repos.
// Moved verbatim from the TenantDO class: each function takes the instance as `t` (see ./context.ts).
import type { Tenant } from "./context.ts";
import { randomId } from "../crypto.ts";
import type { SkillRecord, SkillSummary, SkillUpsertInput } from "../skills.ts";
import { ApiError, extractApiError } from "../types.ts";
import { type RepoRecord, TENANT_REPO_DELETIONS_JOB, parsePaginationCursor } from "./shared.ts";
import { readProfileOrNull, requireProfile } from "./accounts.ts";
import type { RepoForkedFromInput } from "../camelfs/repo-events.ts";
import { kickTenantWebhookOutbox } from "./cma-webhooks.ts";
import { recordOpsAuditSync } from "./ops.ts";
import { scheduleJob } from "./runtime.ts";

async function camelfsClient(t: Tenant, tenantId: string) {
  const { CamelFsClient } = await import("../camelfs.ts");
  return new CamelFsClient(t.env, tenantId);
}

// ---- 4b. Tenant-Scoped Skills ----

export async function upsertSkill(t: Tenant, slug: string, input: SkillUpsertInput): Promise<SkillSummary> {
  requireProfile(t);
  const { compareSlug, normalizeAndValidateSkill } = await import("../skills.ts");
  const normalized = await normalizeAndValidateSkill(slug, input);
  const now = Date.now();
  const tagsJson = JSON.stringify(normalized.tags);
  const filesJson = JSON.stringify(normalized.files);
  const fileList = Object.keys(normalized.files).sort(compareSlug);

  return t.ctx.storage.transactionSync(() => {
    const existing = t.ctx.storage.sql
      .exec<{
        version: number;
        content_hash: string;
        created_at: number;
        updated_at: number;
      }>(
        `SELECT version, content_hash, created_at, updated_at FROM skills WHERE slug = ?1 LIMIT 1`,
        normalized.slug,
      )
      .toArray()[0];

    if (existing && existing.content_hash === normalized.contentHash) {
      return {
        slug: normalized.slug,
        name: normalized.name,
        description: normalized.description,
        tags: normalized.tags,
        version: Number(existing.version),
        contentHash: existing.content_hash,
        files: fileList,
        createdAt: Number(existing.created_at),
        updatedAt: Number(existing.updated_at),
      };
    }

    const version = existing ? Number(existing.version) + 1 : 1;
    const createdAt = existing ? Number(existing.created_at) : now;
    const updatedAt = now;

    t.ctx.storage.sql.exec(
      `INSERT INTO skills (slug, name, description, tags_json, version, content_hash, markdown, files_json, created_at, updated_at)
         VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10)
         ON CONFLICT(slug) DO UPDATE SET
           name = excluded.name,
           description = excluded.description,
           tags_json = excluded.tags_json,
           version = excluded.version,
           content_hash = excluded.content_hash,
           markdown = excluded.markdown,
           files_json = excluded.files_json,
           updated_at = excluded.updated_at`,
      normalized.slug,
      normalized.name,
      normalized.description,
      tagsJson,
      version,
      normalized.contentHash,
      normalized.markdown,
      filesJson,
      createdAt,
      updatedAt,
    );

    return {
      slug: normalized.slug,
      name: normalized.name,
      description: normalized.description,
      tags: normalized.tags,
      version,
      contentHash: normalized.contentHash,
      files: fileList,
      createdAt,
      updatedAt,
    };
  });
}

export async function listSkills(t: Tenant, opts?: { prefix?: string; tag?: string }): Promise<SkillSummary[]> {
  requireProfile(t);
  const rows = t.ctx.storage.sql
    .exec<{
      slug: string;
      name: string;
      description: string;
      tags_json: string;
      version: number;
      content_hash: string;
      files_json: string;
      created_at: number;
      updated_at: number;
    }>(
      `SELECT slug, name, description, tags_json, version, content_hash, files_json, created_at, updated_at
         FROM skills ORDER BY slug ASC`,
    )
    .toArray();
  if (rows.length === 0) return [];
  const { compareSlug } = await import("../skills.ts");

  const prefix = opts?.prefix?.trim() || "";
  const tagLower = opts?.tag?.trim().toLowerCase() || "";

  const out: SkillSummary[] = [];
  for (const r of rows) {
    if (prefix && !r.slug.startsWith(prefix)) continue;
    const tags = JSON.parse(r.tags_json) as string[];
    if (tagLower && !tags.some((t) => t.toLowerCase() === tagLower)) continue;
    const filesMap = JSON.parse(r.files_json) as Record<string, string>;
    out.push({
      slug: r.slug,
      name: r.name,
      description: r.description,
      tags,
      version: Number(r.version),
      contentHash: r.content_hash,
      files: Object.keys(filesMap).sort(compareSlug),
      createdAt: Number(r.created_at),
      updatedAt: Number(r.updated_at),
    });
  }
  return out;
}

export async function getSkill(t: Tenant, slug: string): Promise<SkillRecord | null> {
  if (!readProfileOrNull(t)) return null;
  const clean = slug.trim();
  if (!clean) return null;
  const row = t.ctx.storage.sql
    .exec<{
      slug: string;
      name: string;
      description: string;
      tags_json: string;
      version: number;
      content_hash: string;
      markdown: string;
      files_json: string;
      created_at: number;
      updated_at: number;
    }>(
      `SELECT slug, name, description, tags_json, version, content_hash, markdown, files_json, created_at, updated_at
         FROM skills WHERE slug = ?1 LIMIT 1`,
      clean,
    )
    .toArray()[0];
  if (!row) return null;
  return {
    slug: row.slug,
    name: row.name,
    description: row.description,
    tags: JSON.parse(row.tags_json) as string[],
    version: Number(row.version),
    contentHash: row.content_hash,
    markdown: row.markdown,
    files: JSON.parse(row.files_json) as Record<string, string>,
    createdAt: Number(row.created_at),
    updatedAt: Number(row.updated_at),
  };
}

export async function deleteSkill(t: Tenant, slug: string): Promise<{ deleted: boolean }> {
  requireProfile(t);
  const clean = slug.trim();
  if (!clean) return { deleted: false };
  const existing = t.ctx.storage.sql
    .exec<{ slug: string }>(`SELECT slug FROM skills WHERE slug = ?1 LIMIT 1`, clean)
    .toArray();
  if (existing.length === 0) return { deleted: false };
  t.ctx.storage.sql.exec(`DELETE FROM skills WHERE slug = ?1`, clean);
  return { deleted: true };
}

export async function resolveSkills(t: Tenant, selectors: string[]): Promise<SkillRecord[]> {
  if (!readProfileOrNull(t)) return [];
  if (!Array.isArray(selectors) || selectors.length === 0) return [];
  const cleaned = selectors.map((s) => (typeof s === "string" ? s.trim() : "")).filter(Boolean);
  if (cleaned.length === 0) return [];

  const rows = t.ctx.storage.sql
    .exec<{
      slug: string;
      name: string;
      description: string;
      tags_json: string;
      version: number;
      content_hash: string;
      markdown: string;
      files_json: string;
      created_at: number;
      updated_at: number;
    }>(
      `SELECT slug, name, description, tags_json, version, content_hash, markdown, files_json, created_at, updated_at
         FROM skills ORDER BY slug ASC`,
    )
    .toArray();

  const { selectSkillsBySelectors } = await import("../skills.ts");
  const matchedRows = selectSkillsBySelectors(rows, cleaned);
  return matchedRows.map((row) => ({
    slug: row.slug,
    name: row.name,
    description: row.description,
    tags: JSON.parse(row.tags_json) as string[],
    version: Number(row.version),
    contentHash: row.content_hash,
    markdown: row.markdown,
    files: JSON.parse(row.files_json) as Record<string, string>,
    createdAt: Number(row.created_at),
    updatedAt: Number(row.updated_at),
  }));
}

// ---- 6. Repos Directory (`repos`) ----

export async function createRepo(t: Tenant, body?: {
    repoId?: string;
    name?: string;
    existingLineage?: string;
    defaultRef?: string;
    commit?: string;
    /** True for internal non-workspace repositories (memory stores, dreams, staged files); suppresses `repo.*` events. */
    internal?: boolean;
    /** Also points this agent at the new repo (what `updateAgentRepo` does), in the same call; `branch` defaults to the repo's. */
    forAgent?: { agentId: string; branch?: string };
    /** When set, the repo is owned by a swarm (`owner_swarm_id`, hidden from default `listRepos`). */
    ownerSwarmId?: string;
    /** Source fork details; when set, emits a transactional `repo.forked` webhook event. */
    forkedFrom?: RepoForkedFromInput;
  }): Promise<RepoRecord> {
  const profile = requireProfile(t);
  const repoId = body?.repoId || randomId("repo", 8);
  const name = body?.name?.trim() || repoId;
  const createdAt = Date.now();

  let lineage = body?.existingLineage ?? "";
  let defaultRef = body?.defaultRef ?? "refs/heads/main";
  let commit = body?.commit ?? "";

  if (!lineage) {
    const cfs = await camelfsClient(t, profile.id);
    const calledAt = Date.now();
    const created = await cfs.createLineage(undefined, body);
    const lineageMs = Date.now() - calledAt;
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

  const sql = t.ctx.storage.sql;
  const writeRepo = () => {
    sql.exec(
      "INSERT INTO repos(id,name,lineage,default_ref,commit_hash,created_at,owner_agent_id,owner_swarm_id)VALUES(?1,?2,?3,?4,?5,?6,?7,?8)",
      repoId,
      name,
      lineage,
      defaultRef,
      commit,
      createdAt,
      body?.forAgent?.agentId ?? null,
      body?.ownerSwarmId ?? null,
    );
    if (body?.forAgent) {
      sql.exec(
        "UPDATE agents_index SET repo_id=?1,branch=?2,updated_at=?3 WHERE id=?4",
        repoId,
        body.forAgent.branch || defaultRef,
        Date.now(),
        body.forAgent.agentId,
      );
    }
  };
  if (body?.forkedFrom) {
    await (await import("./repo-events.ts")).commitForkRepo(t, profile.id, repoId, lineage, defaultRef, commit, createdAt, body.forkedFrom, writeRepo, kickTenantWebhookOutbox);
  } else {
    writeRepo();
  }

  return {
    repoId,
    name,
    lineage,
    defaultRef,
    commit,
    createdAt,
    ...(body?.ownerSwarmId ? { ownerSwarmId: body.ownerSwarmId } : {}),
  };
}

/** Creates a swarm-owned repository (hidden from default `listRepos`, deleted with the swarm). */
export async function createSwarmOwnedRepo(t: Tenant, body: {
    name?: string;
    existingLineage: string;
    defaultRef?: string;
    commit?: string;
    internal?: boolean;
    ownerSwarmId: string;
  }): Promise<RepoRecord> {
  const ownerSwarmId = body.ownerSwarmId.trim();
  if (!ownerSwarmId || !body.existingLineage) {
    throw new ApiError(400, "invalid_request", "ownerSwarmId and existingLineage are required");
  }
  return createRepo(t, { ...body, ownerSwarmId });
}

export async function listRepos(t: Tenant, opts?: {
    limit?: number;
    cursor?: string;
    prefix?: string;
  }): Promise<RepoRecord[] | { repos: RepoRecord[]; nextCursor?: string; total: number }> {
  requireProfile(t);
  type RepoRow = {
    id: string;
    name: string;
    lineage: string;
    default_ref: string;
    commit_hash: string;
    created_at: number;
    owner_agent_id: string | null;
    owner_swarm_id?: string | null;
  };
  const mapRow = (r: RepoRow): RepoRecord => ({
    repoId: r.id,
    name: r.name,
    lineage: r.lineage,
    defaultRef: r.default_ref,
    commit: r.commit_hash,
    createdAt: r.created_at,
    ...(r.owner_agent_id ? { ownerAgentId: r.owner_agent_id } : {}),
    ...(r.owner_swarm_id ? { ownerSwarmId: r.owner_swarm_id } : {}),
  });

  if (opts === undefined) {
    const rows = t.ctx.storage.sql
      .exec<RepoRow>(`SELECT * FROM repos WHERE owner_swarm_id IS NULL ORDER BY created_at DESC, id DESC`)
      .toArray();
    return rows.map(mapRow);
  }

  const limit = Math.min(200, Math.max(1, Math.floor(opts.limit ?? 50)));
  const offset = parsePaginationCursor(opts.cursor);
  const prefix = opts.prefix?.trim() || "";

  const clauses: string[] = [`owner_swarm_id IS NULL`];
  const params: unknown[] = [];
  if (prefix) {
    params.push(prefix.length, prefix, prefix.length, prefix);
    clauses.push(`(substr(id, 1, ?1) = ?2 OR substr(name, 1, ?3) = ?4)`);
  }
  const whereSql = `WHERE ${clauses.join(" AND ")}`;

  const totalRow = t.ctx.storage.sql
    .exec<{ cnt: number }>(`SELECT COUNT(*) AS cnt FROM repos ${whereSql}`, ...params)
    .one();
  const total = Number(totalRow.cnt ?? 0);

  const pageParams = [...params, limit, offset];
  const limitIdx = params.length + 1;
  const offsetIdx = params.length + 2;
  const rows = t.ctx.storage.sql
    .exec<RepoRow>(
      `SELECT * FROM repos ${whereSql} ORDER BY created_at DESC, id DESC LIMIT ?${limitIdx} OFFSET ?${offsetIdx}`,
      ...pageParams,
    )
    .toArray();

  const repos = rows.map(mapRow);
  const nextOffset = offset + repos.length;
  return {
    repos,
    ...(nextOffset < total ? { nextCursor: String(nextOffset) } : {}),
    total,
  };
}

export async function getRepo(t: Tenant, repoId: string): Promise<RepoRecord> {
  requireProfile(t);
  const row = t.ctx.storage.sql
    .exec<{
      id: string;
      name: string;
      lineage: string;
      default_ref: string;
      commit_hash: string;
      created_at: number;
      owner_agent_id: string | null;
      owner_swarm_id?: string | null;
    }>(`SELECT * FROM repos WHERE id = ?1 LIMIT 1`, repoId)
    .toArray()[0];
  if (!row) {
    throw new ApiError(404, "not_found", `Repository '${repoId}' not found`);
  }
  return {
    repoId: row.id,
    name: row.name,
    lineage: row.lineage,
    defaultRef: row.default_ref,
    commit: row.commit_hash,
    createdAt: row.created_at,
    ...(row.owner_agent_id ? { ownerAgentId: row.owner_agent_id } : {}),
    ...(row.owner_swarm_id ? { ownerSwarmId: row.owner_swarm_id } : {}),
  };
}

export async function updateRepoCommit(t: Tenant, repoId: string, commit: string): Promise<void> {
  if (!readProfileOrNull(t) || !commit) return;
  t.ctx.storage.sql.exec(
    `UPDATE repos SET commit_hash = ?1 WHERE id = ?2`,
    commit,
    repoId,
  );
}

/**
 * The agent-deletion step after its index entry is gone (`agent-deletion.ts`): deletes the repos provisioned for
 * `agentId` (`owner_agent_id`) that nothing else uses (no agent's index entry, definition or channel config names
 * it), with their lineages. Others are kept and reported. The row goes first, in one transaction with the check, so
 * nothing can attach to a repo being deleted; its lineage is queued and deleted after, and a retried call finishes
 * the queue. Repos without an owner (created by a caller, or before the column) are never touched.
 */
export async function deleteAgentOwnedRepos(t: Tenant, agentId: string): Promise<{
    v: 1;
    deleted: string[];
    kept: Array<{ repoId: string; reason: string }>;
  }> {
  const profile = readProfileOrNull(t);
  if (!profile) return { v: 1, deleted: [], kept: [] };
  const sql = t.ctx.storage.sql;
  const kept: Array<{ repoId: string; reason: string }> = [];
  const deleted: string[] = [];
  t.ctx.storage.transactionSync(() => {
    const owned = sql.exec<{ id: string; lineage: string }>(
      `SELECT id, lineage FROM repos WHERE owner_agent_id = ?1 ORDER BY id`, agentId,
    ).toArray();
    for (const repo of owned) {
      const agent = sql.exec<{ id: string }>(
        `SELECT id FROM agents_index WHERE repo_id = ?1 AND id != ?2 LIMIT 1`, repo.id, agentId,
      ).toArray()[0];
      const definition = sql.exec<{ slug: string }>(
        `SELECT slug FROM definitions WHERE json_extract(config_json, '$.repoId') = ?1 LIMIT 1`, repo.id,
      ).toArray()[0];
      const channel = sql.exec<{ id: string }>(
        `SELECT id FROM channels WHERE json_extract(agent_config_json, '$.repoId') = ?1 LIMIT 1`, repo.id,
      ).toArray()[0];
      const reason = agent ? `used by agent ${agent.id}` : definition ? `named by definition ${definition.slug}` : channel ? `named by channel ${channel.id}` : null;
      if (reason) {
        kept.push({ repoId: repo.id, reason });
        continue;
      }
      sql.exec(`DELETE FROM repos WHERE id = ?1`, repo.id);
      deleteRepoTokensForRepoSync(t, repo.id);
      sql.exec(
        `INSERT OR IGNORE INTO repo_lineage_deletions (lineage, repo_id, agent_id, created_at) VALUES (?1, ?2, ?3, ?4)`,
        repo.lineage, repo.id, agentId, Date.now(),
      );
      deleted.push(repo.id);
    }
  });
  const pending = sql.exec<{ lineage: string; repo_id: string }>(
    `SELECT lineage, repo_id FROM repo_lineage_deletions WHERE agent_id = ?1`, agentId,
  ).toArray();
  const cfs = await camelfsClient(t, profile.id);
  for (const { lineage, repo_id } of pending) {
    try {
      await cfs.deleteLineage(lineage);
    } catch (err) {
      const apiErr = extractApiError(err);
      if (!apiErr || apiErr.status !== 404) throw err;
    }
    sql.exec(`DELETE FROM repo_lineage_deletions WHERE lineage = ?1`, lineage);
    if (!deleted.includes(repo_id)) deleted.push(repo_id);
  }
  return { v: 1, deleted, kept };
}

function repoReferenceReasonSync(sql: SqlStorage, repoId: string): string | null {
  const agent = sql.exec<{ id: string }>(
    `SELECT id FROM agents_index WHERE repo_id = ?1 LIMIT 1`, repoId,
  ).toArray()[0];
  if (agent) return `used by agent ${agent.id}`;
  const definition = sql.exec<{ slug: string }>(
    `SELECT slug FROM definitions WHERE json_extract(config_json, '$.repoId') = ?1 LIMIT 1`, repoId,
  ).toArray()[0];
  if (definition) return `named by definition ${definition.slug}`;
  const channel = sql.exec<{ id: string }>(
    `SELECT id FROM channels WHERE json_extract(agent_config_json, '$.repoId') = ?1 LIMIT 1`, repoId,
  ).toArray()[0];
  return channel ? `named by channel ${channel.id}` : null;
}

const REPO_DELETION_RETRY_MS = 60_000;
const REPO_DELETION_SWEEP_BATCH = 25;

async function scheduleRepoDeletionSweep(t: Tenant): Promise<void> {
  if (typeof t.ctx.storage.setAlarm === "function") {
    await scheduleJob(t, TENANT_REPO_DELETIONS_JOB, Date.now() + REPO_DELETION_RETRY_MS).catch(() => {});
  }
}

async function drainLineagesBestEffort(t: Tenant, profileId: string, lineages: Array<{ lineage: string }>): Promise<void> {
  if (lineages.length === 0) return;
  const sql = t.ctx.storage.sql, cfs = await camelfsClient(t, profileId);
  for (const { lineage } of lineages) {
    try {
      await cfs.deleteLineage(lineage);
      sql.exec(`DELETE FROM repo_lineage_deletions WHERE lineage = ?1`, lineage);
    } catch (err) {
      const api = extractApiError(err);
      if (api?.status === 404) sql.exec(`DELETE FROM repo_lineage_deletions WHERE lineage = ?1`, lineage);
      else console.warn(JSON.stringify({ event: "tenant_repo_lineage_deletion_retry", lineage, error: err instanceof Error ? err.message : String(err) }));
    }
  }
}

async function deleteSwarmOwnedRows(t: Tenant, swarmId: string, repoId?: string): Promise<{ deleted: string[]; kept: Array<{ repoId: string; reason: string }> }> {
  const profile = readProfileOrNull(t);
  if (!profile) return { deleted: [], kept: [] };
  const sql = t.ctx.storage.sql;
  const kept: Array<{ repoId: string; reason: string }> = [], deleted: string[] = [], lineages: Array<{ lineage: string }> = [];
  t.ctx.storage.transactionSync(() => {
    const owned = (repoId
      ? sql.exec<{ id: string; lineage: string }>(`SELECT id, lineage FROM repos WHERE id = ?1 AND owner_swarm_id = ?2 LIMIT 1`, repoId, swarmId)
      : sql.exec<{ id: string; lineage: string }>(`SELECT id, lineage FROM repos WHERE owner_swarm_id = ?1 ORDER BY id`, swarmId)
    ).toArray();
    for (const repo of owned) {
      const reason = repoReferenceReasonSync(sql, repo.id);
      if (reason) {
        sql.exec(`UPDATE repos SET owner_swarm_id = NULL WHERE id = ?1`, repo.id);
        kept.push({ repoId: repo.id, reason });
        continue;
      }
      sql.exec(`DELETE FROM repos WHERE id = ?1`, repo.id);
      deleteRepoTokensForRepoSync(t, repo.id);
      sql.exec(`INSERT OR IGNORE INTO repo_lineage_deletions (lineage, repo_id, agent_id, swarm_id, created_at) VALUES (?1, ?2, '', ?3, ?4)`, repo.lineage, repo.id, swarmId, Date.now());
      deleted.push(repo.id);
      lineages.push({ lineage: repo.lineage });
    }
  });
  if (lineages.length > 0) {
    await scheduleRepoDeletionSweep(t);
    await drainLineagesBestEffort(t, profile.id, lineages);
  }
  return { deleted, kept };
}

/** Deletes one swarm-owned repo (unhiding if still referenced instead of deleting). */
export async function deleteSwarmOwnedRepo(t: Tenant, swarmId: string, repoId: string): Promise<{ v: 1; deleted: boolean; keptReason?: string }> {
  const { deleted, kept } = await deleteSwarmOwnedRows(t, swarmId, repoId);
  return { v: 1, deleted: deleted.length > 0, ...(kept[0] ? { keptReason: kept[0].reason } : {}) };
}

/** Deletes all repos owned by `swarmId` before Swarm DO tables are dropped (unhiding still-referenced repos). */
export async function deleteSwarmOwnedRepos(t: Tenant, swarmId: string): Promise<{ v: 1; deleted: string[]; kept: Array<{ repoId: string; reason: string }> }> {
  return { v: 1, ...(await deleteSwarmOwnedRows(t, swarmId)) };
}

/** Alarm sweep (`TENANT_REPO_DELETIONS_JOB`): drains residual `repo_lineage_deletions` rows and reschedules while any remain (M6). */
export async function drainPendingRepoLineageDeletions(t: Tenant): Promise<number | null> {
  const profile = readProfileOrNull(t);
  if (!profile) return null;
  const sql = t.ctx.storage.sql;
  const rows = sql.exec<{ lineage: string }>(`SELECT lineage FROM repo_lineage_deletions ORDER BY created_at ASC LIMIT ?1`, REPO_DELETION_SWEEP_BATCH).toArray();
  await drainLineagesBestEffort(t, profile.id, rows);
  return sql.exec(`SELECT 1 FROM repo_lineage_deletions LIMIT 1`).toArray().length > 0 ? Date.now() + REPO_DELETION_RETRY_MS : null;
}

/** Deletes all tokens belonging to `repoId` when the repository is deleted (called inside the deletion transaction). */
export function deleteRepoTokensForRepoSync(t: Tenant, repoId: string, now = Date.now()): number {
  const sql = t.ctx.storage.sql;
  const activeCount = Number(
    sql.exec<{ cnt: number }>(
      `SELECT COUNT(*) AS cnt FROM repo_tokens WHERE repo_id = ?1 AND revoked_at IS NULL AND expires_at > ?2`,
      repoId,
      now,
    ).one().cnt ?? 0,
  );
  sql.exec(`DELETE FROM repo_tokens WHERE repo_id = ?1`, repoId);
  if (activeCount > 0) {
    recordOpsAuditSync(
      t,
      [{ action: "repo_tokens_revoked_on_delete", field: repoId, oldValue: { activeCount }, newValue: null }],
      "tenant",
      null,
      now,
    );
  }
  return activeCount;
}

export async function deleteRepo(t: Tenant, repoId: string): Promise<{ deleted: true }> {
  const profile = requireProfile(t);
  const repo = await t.getRepo(repoId);
  const cfs = await camelfsClient(t, profile.id);
  try {
    await cfs.deleteLineage(repo.lineage);
  } catch (err) {
    const apiErr = extractApiError(err);
    if (!apiErr || apiErr.status !== 404) {
      throw err;
    }
  }
  t.ctx.storage.transactionSync(() => {
    t.ctx.storage.sql.exec(`DELETE FROM repos WHERE id = ?1`, repoId);
    deleteRepoTokensForRepoSync(t, repoId);
  });
  return { deleted: true };
}
