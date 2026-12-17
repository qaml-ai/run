// The tenant-local projection for v3. Keep the binding even after a definition disappears.
// In particular a session never looks up its parent by slug after creation.
import { apiError } from "../lib/error-codes.ts";
import { headerSealState, openConfigHeaders, sealConfigHeaders } from "../lib/tool-header-seal.ts";
import { AGENT_ID_SQL, AGENT_PREFIX, isAgentId, newAgentId, newAgentSlug, UNASSIGNED, UNTITLED_AGENT } from "../v3/model.ts";
import type { AgentUpsertInput } from "../types.ts";
import { requireProfile } from "./accounts.ts";
import { definitionForRpc, normalizeDefinitionConfig } from "./agents.ts";
import type { Tenant } from "./context.ts";
import { parsePaginationCursor } from "./shared.ts";

export interface V3AgentOptions { id?: string; name?: string; updatedAt?: number }
export interface V3SessionOptions { agentId?: string; requestHash?: string }
export interface V3ListOptions { agent?: string; includeSystem?: boolean; limit?: number; cursor?: string }

// These generated names also identify rows written before explicit origin tags. v3 customer keys
// never use the heuristic. A caller can always list both kinds with includeSystem.
export function systemKeySql(column: "agent_key" | "?2"): string {
  return [
    "workflow-host", "coder-*--*", "patch-*--*", "agentcore.*", "cma_sesn_*", "oai_sess_*",
    "swm_*", "wfw_*", "*__sub_*",
  ].map(pattern => `${column} GLOB '${pattern}'`).join(" OR ") +
    ` OR (substr(${column},-18,2)='__' AND substr(${column},-16) NOT GLOB '*[^0-9a-f]*')`;
}

/** On first start (also after rollback), only rows predating the binding columns need work. */
export function ensureIdentities(t: Tenant): void {
  const sql = t.ctx.storage.sql;
  sql.exec("CREATE UNIQUE INDEX IF NOT EXISTS idx_v3_agent ON definitions(v3_id)");
  sql.exec("CREATE INDEX IF NOT EXISTS idx_v3_sessions ON agents_index(v3_agent_id) WHERE v3_agent_id IS NOT NULL");
  sql.exec("CREATE INDEX IF NOT EXISTS idx_v3_legacy ON agents_index(id) WHERE v3_system IS NULL");
  if (!sql.exec(`SELECT 1 FROM definitions WHERE v3_id IS NULL
    UNION ALL SELECT 1 FROM agents_index WHERE v3_system IS NULL LIMIT 1`).toArray().length) return;
  t.ctx.storage.transactionSync(() => {
    sql.exec(`UPDATE definitions SET v3_id=${AGENT_ID_SQL} WHERE v3_id IS NULL`, AGENT_PREFIX);
    // A replacement definition cannot be the parent of an older session. Never infer its original revision.
    sql.exec(`UPDATE agents_index SET v3_system=(${systemKeySql("agent_key")}),
      (v3_agent_id, v3_slug, v3_name) = (SELECT v3_id, slug, v3_name FROM definitions
        WHERE slug=agents_index.definition_slug AND created_at<=agents_index.created_at AND v3_inline_session IS NULL)
      WHERE v3_system IS NULL`);
  });
}

type Definition = {
  slug: string; config_json: string; created_at: number; updated_at: number;
  v3_id: string; v3_name: string | null;
};

async function project(t: Tenant, tenantId: string, row: Definition) {
  return {
    id: row.v3_id, slug: row.slug, name: row.v3_name ?? row.slug,
    createdAt: row.created_at, updatedAt: row.updated_at,
    config: await definitionForRpc(t, tenantId, row),
  };
}

function findAgent(t: Tenant, ref: string) {
  // v2 accepts arbitrary slugs. A slug spelling a deleted id must never capture requests for that id.
  const column = isAgentId(ref) ? "v3_id" : "slug";
  return t.ctx.storage.sql.exec<Definition>(`SELECT * FROM definitions WHERE ${column}=?`, ref).toArray()[0];
}

export async function getV3Agent(t: Tenant, ref: string) {
  const tenantId = requireProfile(t).id;
  const row = findAgent(t, ref);
  return row ? project(t, tenantId, row) : null;
}

export async function listV3Agents(t: Tenant) {
  const tenantId = requireProfile(t).id;
  // Managed Agents provisions internal definitions for the members of a session's roster.
  return Promise.all(t.ctx.storage.sql.exec<Definition>(
    "SELECT * FROM definitions WHERE v3_name IS NOT NULL OR slug NOT GLOB 'cma_sesn_*_*' ORDER BY slug",
  ).toArray().map(row => project(t, tenantId, row)));
}

// A display edit must not change the v2 document or its snapshot revision.
export async function renameV3Agent(t: Tenant, id: string, name: string) {
  const tenantId = requireProfile(t).id;
  const row = t.ctx.storage.sql.exec<Definition>(
    "UPDATE definitions SET v3_name=? WHERE v3_id=? RETURNING *", name, id,
  ).toArray()[0];
  if (!row) throw apiError("definition_not_found", "Definition not found");
  return project(t, tenantId, row);
}

export async function saveV3Agent(t: Tenant, slug: string, config: AgentUpsertInput, opts: V3AgentOptions) {
  const tenantId = requireProfile(t).id;
  const stored = await sealConfigHeaders(t.env, tenantId, normalizeDefinitionConfig(t, config));
  const sql = t.ctx.storage.sql;
  // Recheck the identity and revision after the asynchronous validation and sealing step.
  const row = findAgent(t, opts.id ?? slug);
  const id = opts.id ?? newAgentId();
  const name = opts.name ?? row?.v3_name ?? slug;
  const updatedAt = Math.max(Date.now(), (row?.updated_at ?? 0) + 1);
  if (opts.id) {
    if (row?.v3_id !== id || row.slug !== slug) throw apiError("definition_not_found", "Definition not found");
    if (opts.updatedAt !== undefined && row.updated_at !== opts.updatedAt) throw apiError("cas_conflict", "Definition changed, retry");
    sql.exec("UPDATE definitions SET config_json=?, updated_at=?, headers_sealed_by=?, v3_name=? WHERE v3_id=?",
      JSON.stringify(stored), updatedAt, headerSealState(stored), name, id);
  } else {
    if (row) throw apiError("definition_exists", "Definition already exists");
    insert(t, id, slug, name, stored, updatedAt);
  }
  return { id, slug, name, config: await openConfigHeaders(t.env, tenantId, stored), createdAt: row?.created_at ?? updatedAt, updatedAt };
}

function insert(t: Tenant, id: string, slug: string, name: string, stored: AgentUpsertInput, now: number, sessionId?: string) {
  t.ctx.storage.sql.exec(
    `INSERT INTO definitions (slug, config_json, created_at, updated_at, headers_sealed_by, v3_id, v3_name, v3_inline_session)
     VALUES (?1, ?2, ?3, ?3, ?4, ?5, ?6, ?7)`,
    slug, JSON.stringify(stored), now, headerSealState(stored), id, name, sessionId ?? null);
}

export async function deleteV3Agent(t: Tenant, ref: string) {
  requireProfile(t);
  const row = findAgent(t, ref);
  if (!row) return false;
  t.ctx.storage.sql.exec("DELETE FROM definitions WHERE v3_id=?", row.v3_id);
  return true;
}

/** Only reusable defaults. Never copy the prompt, GitHub tokens, attached files, history or per-user stores. */
export async function inlineDefaults(t: Tenant, tenantId: string, input: AgentUpsertInput) {
  const config: AgentUpsertInput = {};
  for (const field of [
    "runLimits", "engine", "model", "thinkingLevel", "instructions", "language", "tools", "mcpServers", "toolIdentity",
    "builtins", "builtinTools", "network", "webTools", "approvalRequired", "skills", "queue", "spendLimitUsd", "idleTtlSeconds",
    "compactThresholdTokens", "compactOnIdle", "dreaming", "history", "browser", "webProviders", "search", "workspace",
    "sandbox", "delegateRoster", "delegate", "workflowRoster", "verify",
  ] as const) {
    if (input[field] !== undefined) Object.assign(config, { [field]: input[field] });
  }
  return sealConfigHeaders(t.env, tenantId, normalizeDefinitionConfig(t, config));
}

export function createInlineAgent(t: Tenant, sessionId: string, stored: AgentUpsertInput, now: number) {
  const row = { v3_id: newAgentId(), slug: newAgentSlug(), v3_name: UNTITLED_AGENT, updated_at: now };
  insert(t, row.v3_id, row.slug, row.v3_name, stored, now, sessionId);
  return row;
}

type Session = {
  id: string; agent_key: string; model: string; created_at: number; updated_at: number;
  v3_system: number; v3_agent_id: string | null; v3_revision: number | null;
  v3_slug: string; name: string; v3_request_hash: string | null;
};
const sessionsSql = `SELECT s.id, s.agent_key, s.model, s.created_at, s.updated_at, s.v3_system,
  s.v3_agent_id, s.v3_slug, s.v3_revision, s.v3_request_hash, COALESCE(d.v3_name, s.v3_name, s.v3_slug) AS name
  FROM agents_index s LEFT JOIN definitions d ON s.v3_agent_id=d.v3_id`;

function session(row: Session) {
  return {
    id: row.id, key: row.agent_key, model: row.model, createdAt: row.created_at, updatedAt: row.updated_at,
    kind: row.v3_system ? "system" as const : "customer" as const,
    agent: row.v3_agent_id ? { id: row.v3_agent_id, slug: row.v3_slug, name: row.name } : null,
    agentRevision: row.v3_revision,
  };
}

export async function getV3Session(t: Tenant, idOrKey: string) {
  requireProfile(t);
  const row = t.ctx.storage.sql.exec<Session>(
    `${sessionsSql} WHERE s.id=?1 OR s.agent_key=?1 ORDER BY s.id=?1 DESC LIMIT 1`, idOrKey,
  ).toArray()[0];
  return row ? { ...session(row), requestHash: row.v3_request_hash } : null;
}

export async function listV3Sessions(t: Tenant, opts: V3ListOptions) {
  requireProfile(t);
  const limit = Math.min(200, Math.max(1, Math.floor(opts.limit ?? 50)));
  const offset = parsePaginationCursor(opts.cursor);
  const where = [opts.includeSystem ? "1" : "s.v3_system=0"];
  const args: string[] = [];
  if (opts.agent === UNASSIGNED) where.push("s.v3_agent_id IS NULL");
  else if (opts.agent !== undefined) {
    where.push("s.v3_agent_id=?");
    // Filtering by the immutable id continues to work after deletion.
    args.push(findAgent(t, opts.agent)?.v3_id ?? opts.agent);
  }
  const rows = t.ctx.storage.sql.exec<Session>(
    `${sessionsSql} WHERE ${where.join(" AND ")} ORDER BY s.updated_at DESC, s.id DESC LIMIT ? OFFSET ?`,
    ...args, limit + 1, offset,
  ).toArray();
  return { sessions: rows.slice(0, limit).map(session), nextCursor: rows.length > limit ? String(offset + limit) : null };
}

export async function v3RunSession(t: Tenant, runId: string) {
  requireProfile(t);
  // A run can be queued or admitted before it has written its first report.
  return t.ctx.storage.sql.exec<{ agent_id: string }>(
    `SELECT agent_id FROM runs_index WHERE run_id=?1
     UNION ALL SELECT agent_id FROM active_leases WHERE run_id=?1
     UNION ALL SELECT agent_id FROM admission_queue WHERE run_id=?1 LIMIT 1`, runId,
  ).toArray()[0]?.agent_id ?? null;
}
