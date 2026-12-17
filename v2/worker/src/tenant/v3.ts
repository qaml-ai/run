// The tenant-local projection for v3. Keep the binding even after a definition disappears.
// In particular a session never looks up its parent by slug after creation.
import { getAgentStub } from "../agent/shared.ts";
import { apiError } from "../lib/error-codes.ts";
import { assertNoStoredCredentials } from "../v3/credential-guard.ts";
import { headerSealState, openConfigHeaders, sealConfigHeaders } from "../lib/tool-header-seal.ts";
import { isAgentId, newAgentId, newAgentSlug, UNASSIGNED, UNTITLED_AGENT } from "../v3/model.ts";
import type { AgentUpsertInput } from "../types.ts";
import { requireProfile } from "./accounts.ts";
import { definitionForRpc, normalizeDefinitionConfig } from "./agents.ts";
import type { Tenant } from "./context.ts";
import { parsePaginationCursor } from "./shared.ts";

export interface V3AgentOptions { id?: string; name?: string; updatedAt?: number; withoutCredentials?: boolean }
export interface V3SessionOptions { agentId?: string; requestHash: string; withoutCredentials?: boolean }
export interface V3ListOptions { agent?: string; includeSystem?: boolean; limit?: number; cursor?: string }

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

// A failed initialization can still roll back both the claim and its private parent.
const visible = "(v3_inline_session IS NULL OR NOT EXISTS (SELECT 1 FROM agents_index WHERE id=v3_inline_session AND v3_pending=1))";

function findAgent(t: Tenant, ref: string) {
  // v2 accepts arbitrary slugs. A slug spelling a deleted id must never capture requests for that id.
  const column = isAgentId(ref) ? "v3_id" : "slug";
  return t.ctx.storage.sql.exec<Definition>(`SELECT * FROM definitions WHERE ${column}=? AND ${visible}`, ref).toArray()[0];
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
    `SELECT * FROM definitions WHERE (v3_name IS NOT NULL OR slug NOT GLOB 'cma_sesn_*_*') AND ${visible} ORDER BY slug`,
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
  if (opts.withoutCredentials) {
    assertNoStoredCredentials(stored);
    if (row) assertNoStoredCredentials(JSON.parse(row.config_json));
  }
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

export async function deleteV3Agent(t: Tenant, ref: string, withoutCredentials: boolean) {
  requireProfile(t);
  const row = findAgent(t, ref);
  if (!row) return false;
  if (withoutCredentials) assertNoStoredCredentials(JSON.parse(row.config_json));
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
  v3_slug: string | null; name: string | null; v3_request_hash: string | null; v3_pending: number | null;
};
const sessionsSql = `SELECT s.id, s.agent_key, s.model, s.created_at, s.updated_at, s.v3_system, s.v3_deleting, s.last_run_status,
  s.v3_agent_id, COALESCE(s.v3_slug, s.definition_slug) AS v3_slug, s.v3_revision, s.v3_request_hash, s.v3_pending, COALESCE(d.v3_name, s.v3_name, s.v3_slug) AS name
  FROM agents_index s LEFT JOIN definitions d ON s.v3_agent_id=d.v3_id`;

function session(row: Session) {
  return {
    id: row.id, key: row.agent_key, model: row.model, createdAt: row.created_at, updatedAt: row.updated_at,
    kind: row.v3_system ? "system" as const : "customer" as const,
    agent: row.v3_slug, agentId: row.v3_agent_id, agentName: row.name,
    agentRevision: row.v3_revision,
  };
}

export function completeV3Session(t: Tenant, id: string, requestHash: string) {
  requireProfile(t);
  const updated = t.ctx.storage.sql.exec(
    "UPDATE agents_index SET v3_pending=NULL WHERE id=? AND v3_request_hash=? RETURNING id", id, requestHash,
  ).toArray();
  if (!updated.length) throw apiError("agent_not_found", "Agent not found");
}

export async function getV3Session(t: Tenant, idOrKey: string) {
  requireProfile(t);
  const row = t.ctx.storage.sql.exec<Session>(
    `${sessionsSql} WHERE s.id=?1 OR s.agent_key=?1 ORDER BY s.id=?1 DESC LIMIT 1`, idOrKey,
  ).toArray()[0];
  if (row?.v3_pending) {
    // Never infer completion from config or a run. The creator could still roll back.
    if (!row.v3_request_hash || !await getAgentStub(t.env, row.id).hasV3SessionReceipt(row.v3_request_hash)) {
      throw apiError("session_creation_pending", "Session creation is still in progress");
    }
    completeV3Session(t, row.id, row.v3_request_hash);
  }
  return row ? { ...session(row), requestHash: row.v3_request_hash } : null;
}

export async function listV3Sessions(t: Tenant, opts: V3ListOptions) {
  requireProfile(t);
  const limit = Math.min(200, Math.max(1, Math.floor(opts.limit ?? 50)));
  const offset = parsePaginationCursor(opts.cursor);
  const where = ["s.v3_pending IS NULL", opts.includeSystem ? "1" : "s.v3_system=0"];
  const args: string[] = [];
  if (opts.agent === UNASSIGNED) where.push("s.v3_agent_id IS NULL");
  else if (opts.agent !== undefined) {
    where.push("s.v3_agent_id=?");
    // Filtering by the immutable id continues to work after deletion.
    args.push(findAgent(t, opts.agent)?.v3_id ?? opts.agent);
  }
  // Check only this page. Local turns are admitted (lease or queue) before acknowledgment.
  // A parked workflow can outlive its run, and a second report can overtake a pending input.
  const rows = t.ctx.storage.sql.exec<Session & { live: number | null }>(
    `WITH page AS (${sessionsSql} WHERE ${where.join(" AND ")} ORDER BY s.updated_at DESC, s.id DESC LIMIT ? OFFSET ?)
     SELECT p.*, (p.v3_deleting OR p.last_run_status IN ('running','input_required')
       OR p.id IN (SELECT agent_id FROM active_leases)
       OR EXISTS (SELECT 1 FROM admission_queue WHERE agent_id=p.id AND state='queued')
       OR EXISTS (SELECT 1 FROM runs_index WHERE agent_id=p.id AND status='input_required')
       OR EXISTS (SELECT 1 FROM workflow_agents WHERE agent_id=p.id AND v3_mark IS NOT '')) AS live
     FROM page p ORDER BY p.updated_at DESC, p.id DESC`,
    ...args, limit + 1, offset,
  ).toArray();
  const sessions = rows.slice(0, limit).map(row => ({ ...session(row), live: !!row.live }));
  return { sessions, nextCursor: rows.length > limit ? String(offset + limit) : null };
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
