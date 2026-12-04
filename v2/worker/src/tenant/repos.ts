import * as Schema from "effect/Schema";
import { offsetPageOptions, readOffsetPage, type TenantState } from "./runtime.ts";
import { compareSlug, normalizeAndValidateSkill, selectSkillsBySelectors, type SkillRecord, type SkillSummary, type SkillUpsertInput } from "../skills.ts";
import { updateAgentRepoSync } from "./agents.ts";
import { CamelFsClient } from "../camelfs.ts";
import { randomId } from "../crypto.ts";
import { extractApiError } from "../types.ts";
import { requireProfile, readProfileOrNull } from "./accounts.ts";
import { NotFoundError } from "../effect/errors.ts";

export interface RepoRecord {
  repoId: string;
  name: string;
  lineage: string;
  defaultRef: string;
  commit: string;
  createdAt: number;
  /** The agent this repo was provisioned for: its deletion deletes the repo when nothing else uses it. */
  ownerAgentId?: string;
}

const RepoRow = Schema.Struct({
  id: Schema.String,
  name: Schema.String,
  lineage: Schema.String,
  default_ref: Schema.String,
  commit_hash: Schema.String,
  created_at: Schema.Number,
  owner_agent_id: Schema.optional(Schema.NullOr(Schema.String)),
});

function repoFromRow(row: typeof RepoRow.Type): RepoRecord {
  return {
    repoId: row.id,
    name: row.name,
    lineage: row.lineage,
    defaultRef: row.default_ref,
    commit: row.commit_hash,
    createdAt: row.created_at,
    ...(row.owner_agent_id ? { ownerAgentId: row.owner_agent_id } : {}),
  };
}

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
    `INSERT INTO repos (id, name, lineage, default_ref, commit_hash, created_at, owner_agent_id)
     VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7)`,
    repoId,
    name,
    lineage,
    defaultRef,
    commit,
    createdAt,
    body?.forAgent?.agentId ?? null,
  );
  if (body?.forAgent) {
    updateAgentRepoSync(runtime, body.forAgent.agentId, repoId, body.forAgent.branch || defaultRef);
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
  const order = "created_at DESC, id DESC";
  const read = (query: string, ...bindings: SqlStorageValue[]) => runtime.queryDecoded(RepoRow, query, ...bindings).map(repoFromRow);
  if (opts === undefined) return read(`SELECT * FROM repos ORDER BY ${order}`);

  const page = offsetPageOptions(opts);
  const prefix = opts.prefix?.trim() || "";
  const { rows, ...pagination } = readOffsetPage(runtime, page, {
    table: "repos", order,
    whereSql: prefix ? "WHERE (substr(id, 1, ?1) = ?2 OR substr(name, 1, ?3) = ?4)" : "",
    bindings: prefix ? [prefix.length, prefix, prefix.length, prefix] : [],
  }, read);
  return { repos: rows, ...pagination };
}

export async function getRepo(runtime: TenantState, repoId: string): Promise<RepoRecord> {
  requireProfile(runtime);
  const repo = runtime.queryOne(RepoRow, "SELECT * FROM repos WHERE id = ?1 LIMIT 1", repoId);
  if (!repo) {
    throw new NotFoundError({ code: "not_found", message: `Repository '${repoId}' not found` });
  }
  return repoFromRow(repo);
}

export async function updateRepoCommit(runtime: TenantState, repoId: string, commit: string): Promise<void> {
  if (!readProfileOrNull(runtime) || !commit) return;
  runtime.sql.exec("UPDATE repos SET commit_hash = ?1 WHERE id = ?2", commit, repoId);
}

/**
 * The agent-deletion step after its index entry is gone (`agent-deletion.ts`): deletes the repos provisioned for
 * `agentId` (`owner_agent_id`) that nothing else uses (no agent's index entry, definition or channel config names
 * it), with their lineages. Others are kept and reported. The row goes first, in one transaction with the check, so
 * nothing can attach to a repo being deleted; its lineage is queued and deleted after, and a retried call finishes
 * the queue. Repos without an owner (created by a caller, or before the column) are never touched.
 */
export async function deleteAgentOwnedRepos(runtime: TenantState, agentId: string): Promise<{
  v: 1;
  deleted: string[];
  kept: Array<{ repoId: string; reason: string }>;
}> {
  const profile = readProfileOrNull(runtime);
  if (!profile) return { v: 1, deleted: [], kept: [] };
  const sql = runtime.sql;
  const kept: Array<{ repoId: string; reason: string }> = [];
  const deleted: string[] = [];
  runtime.transactionSync(() => {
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
      sql.exec(
        `INSERT OR IGNORE INTO repo_lineage_deletions (lineage, repo_id, agent_id, created_at) VALUES (?1, ?2, ?3, ?4)`,
        repo.lineage, repo.id, agentId, runtime.now(),
      );
      deleted.push(repo.id);
    }
  });
  const pending = sql.exec<{ lineage: string; repo_id: string }>(
    `SELECT lineage, repo_id FROM repo_lineage_deletions WHERE agent_id = ?1`, agentId,
  ).toArray();
  const cfs = new CamelFsClient(runtime.env, profile.id);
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

// Tenant-scoped skills

const numericSkillField = Schema.Union([Schema.Number, Schema.String]);
const SkillSummaryRow = Schema.Struct({
  slug: Schema.String,
  name: Schema.String,
  description: Schema.String,
  tags_json: Schema.String,
  version: numericSkillField,
  content_hash: Schema.String,
  files_json: Schema.String,
  created_at: numericSkillField,
  updated_at: numericSkillField,
});
const SkillRow = Schema.Struct({ ...SkillSummaryRow.fields, markdown: Schema.String });

const skillSummaryColumns = "slug, name, description, tags_json, version, content_hash, files_json, created_at, updated_at";

export async function upsertSkill(runtime: TenantState, slug: string, input: SkillUpsertInput): Promise<SkillSummary> {
  requireProfile(runtime);
  const skill = await normalizeAndValidateSkill(slug, input);
  const now = runtime.now();
  const tagsJson = JSON.stringify(skill.tags);
  const filesJson = JSON.stringify(skill.files);
  const files = Object.keys(skill.files).sort(compareSlug);

  return runtime.transactionSync(() => {
    const existing = runtime.sql.exec<{
      version: number; content_hash: string; created_at: number; updated_at: number;
    }>("SELECT version, content_hash, created_at, updated_at FROM skills WHERE slug = ?1 LIMIT 1", skill.slug).toArray()[0];
    const unchanged = existing?.content_hash === skill.contentHash;
    const version = existing ? Number(existing.version) + (unchanged ? 0 : 1) : 1;
    const createdAt = existing ? Number(existing.created_at) : now;
    const updatedAt = unchanged ? Number(existing.updated_at) : now;

    if (!unchanged) {
      runtime.sql.exec(
        `INSERT INTO skills (slug, name, description, tags_json, version, content_hash, markdown, files_json, created_at, updated_at)
         VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10)
         ON CONFLICT(slug) DO UPDATE SET
           name = excluded.name, description = excluded.description, tags_json = excluded.tags_json,
           version = excluded.version, content_hash = excluded.content_hash, markdown = excluded.markdown,
           files_json = excluded.files_json, updated_at = excluded.updated_at`,
        skill.slug, skill.name, skill.description, tagsJson, version,
        skill.contentHash, skill.markdown, filesJson, createdAt, updatedAt,
      );
    }
    return {
      slug: skill.slug, name: skill.name, description: skill.description, tags: skill.tags,
      version, contentHash: skill.contentHash, files, createdAt, updatedAt,
    };
  });
}

export async function listSkills(runtime: TenantState, opts?: { prefix?: string; tag?: string }): Promise<SkillSummary[]> {
  requireProfile(runtime);
  const rows = runtime.queryDecoded(SkillSummaryRow, `SELECT ${skillSummaryColumns} FROM skills ORDER BY slug ASC`);

  const prefix = opts?.prefix?.trim() || "";
  const tagLower = opts?.tag?.trim().toLowerCase() || "";

  const out: SkillSummary[] = [];
  for (const r of rows) {
    if (prefix && !r.slug.startsWith(prefix)) continue;
    const tags = JSON.parse(r.tags_json) as string[];
    if (tagLower && !tags.some((t) => t.toLowerCase() === tagLower)) continue;
    const filesMap = JSON.parse(r.files_json) as Record<string, string>;
    out.push({ ...skillMetadataFromRow(r), tags, files: Object.keys(filesMap).sort(compareSlug) });
  }
  return out;
}

export async function getSkill(runtime: TenantState, slug: string): Promise<SkillRecord | null> {
  if (!readProfileOrNull(runtime)) return null;
  const clean = slug.trim();
  if (!clean) return null;
  const row = runtime.queryOne(SkillRow, `SELECT ${skillSummaryColumns}, markdown FROM skills WHERE slug = ?1 LIMIT 1`, clean);
  return row ? skillRecordFromRow(row) : null;
}

function skillMetadataFromRow(row: typeof SkillSummaryRow.Type) {
  return {
    slug: row.slug,
    name: row.name,
    description: row.description,
    version: Number(row.version),
    contentHash: row.content_hash,
    createdAt: Number(row.created_at),
    updatedAt: Number(row.updated_at),
  };
}

function skillRecordFromRow(row: typeof SkillRow.Type): SkillRecord {
  return {
    ...skillMetadataFromRow(row),
    tags: JSON.parse(row.tags_json) as string[],
    markdown: row.markdown,
    files: JSON.parse(row.files_json) as Record<string, string>,
  };
}

export async function deleteSkill(runtime: TenantState, slug: string): Promise<{ deleted: boolean }> {
  requireProfile(runtime);
  const clean = slug.trim();
  if (!clean) return { deleted: false };
  return { deleted: runtime.sql.exec("DELETE FROM skills WHERE slug = ?1", clean).rowsWritten > 0 };
}

export async function resolveSkills(runtime: TenantState, selectors: string[]): Promise<SkillRecord[]> {
  if (!readProfileOrNull(runtime)) return [];
  if (!Array.isArray(selectors) || selectors.length === 0) return [];
  const cleaned = selectors.map((s) => (typeof s === "string" ? s.trim() : "")).filter(Boolean);
  if (cleaned.length === 0) return [];

  const rows = runtime.queryDecoded(SkillRow, `SELECT ${skillSummaryColumns}, markdown FROM skills ORDER BY slug ASC`);
  return selectSkillsBySelectors(rows, cleaned).map(skillRecordFromRow);
}
