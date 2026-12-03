import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import { DoSqlite } from "../effect/do-sqlite.ts";
import type { TenantState } from "./runtime.ts";
import { compareSlug, normalizeAndValidateSkill, selectSkillsBySelectors, type SkillRecord, type SkillSummary, type SkillUpsertInput } from "../skills.ts";
import { requireProfile, readProfileOrNull } from "./profile.ts";

// ---- 4b. Tenant-Scoped Skills ----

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

const listSkillSummaryRows = Effect.fn("TenantSkills.listSkillSummaryRows")(function*() {
  const db = yield* DoSqlite;
  return yield* db.queryDecoded(SkillSummaryRow,
    `SELECT slug, name, description, tags_json, version, content_hash, files_json, created_at, updated_at
     FROM skills ORDER BY slug ASC`);
});

const readSkillRows = Effect.fn("TenantSkills.readSkillRows")(function*(slug?: string) {
  const db = yield* DoSqlite;
  const select = `SELECT slug, name, description, tags_json, version, content_hash, markdown, files_json, created_at, updated_at FROM skills`;
  return yield* (slug === undefined
    ? db.queryDecoded(SkillRow, `${select} ORDER BY slug ASC`)
    : db.queryDecoded(SkillRow, `${select} WHERE slug = ?1 LIMIT 1`, slug));
});

export async function upsertSkill(runtime: TenantState, slug: string, input: SkillUpsertInput): Promise<SkillSummary> {
  requireProfile(runtime);
  const normalized = await normalizeAndValidateSkill(slug, input);
  const now = runtime.now();
  const tagsJson = JSON.stringify(normalized.tags);
  const filesJson = JSON.stringify(normalized.files);
  const fileList = Object.keys(normalized.files).sort(compareSlug);

  return runtime.transactionSync(() => {
    const existing = runtime.sql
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

    runtime.sql.exec(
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

export async function listSkills(runtime: TenantState, opts?: { prefix?: string; tag?: string }): Promise<SkillSummary[]> {
  requireProfile(runtime);
  const rows = runtime.runSync(listSkillSummaryRows());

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

export async function getSkill(runtime: TenantState, slug: string): Promise<SkillRecord | null> {
  if (!readProfileOrNull(runtime)) return null;
  const clean = slug.trim();
  if (!clean) return null;
  const [row] = runtime.runSync(readSkillRows(clean));
  return row ? skillRecordFromRow(row) : null;
}

function skillRecordFromRow(row: typeof SkillRow.Type): SkillRecord {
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

export async function deleteSkill(runtime: TenantState, slug: string): Promise<{ deleted: boolean }> {
  requireProfile(runtime);
  const clean = slug.trim();
  if (!clean) return { deleted: false };
  const existing = runtime.sql
    .exec<{ slug: string }>(`SELECT slug FROM skills WHERE slug = ?1 LIMIT 1`, clean)
    .toArray();
  if (existing.length === 0) return { deleted: false };
  runtime.sql.exec(`DELETE FROM skills WHERE slug = ?1`, clean);
  return { deleted: true };
}

export async function resolveSkills(runtime: TenantState, selectors: string[]): Promise<SkillRecord[]> {
  if (!readProfileOrNull(runtime)) return [];
  if (!Array.isArray(selectors) || selectors.length === 0) return [];
  const cleaned = selectors.map((s) => (typeof s === "string" ? s.trim() : "")).filter(Boolean);
  if (cleaned.length === 0) return [];

  const rows = runtime.runSync(readSkillRows());
  return selectSkillsBySelectors(rows, cleaned).map(skillRecordFromRow);
}
