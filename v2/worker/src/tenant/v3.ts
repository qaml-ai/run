// The tenant-local projection for v3. Keep the binding even after a definition disappears.
// In particular a session never looks up its parent by slug after creation.
import { getAgentStub } from "../agent/shared.ts";
import { apiError } from "../lib/error-codes.ts";
import { assertNoStoredCredentials } from "../v3/credential-guard.ts";
import { headerSealState, openConfigHeaders, sealConfigHeaders } from "../lib/tool-header-seal.ts";
import { isAgentId, newAgentId, newAgentSlug, UNASSIGNED, UNTITLED_AGENT, v3ErrorCode } from "../v3/model.ts";
import { requestsDefaultModel } from "../starter-credit.ts";
import { retirementReplacements } from "../../../shared/model-retirements.ts";
import { storedModelId, VIRTUAL_MODEL_ALIASES } from "../model-ids.ts";
import type { AgentUpsertInput } from "../types.ts";
import { requireProfile } from "./accounts.ts";
import { ADMISSION_SLOT_TTL_MS } from "./admission-queue.ts";
import { agentListMapper, agentPrefixFilter, definitionForRpc, deleteAgentIndex, normalizeDefinitionConfig, type AgentIndexRow } from "./agents.ts";
import type { Tenant } from "./context.ts";
import { starterModelSettings } from "./ledger.ts";
import { listedAgentSql, readAgentFailures24h } from "./ops.ts";
import { parsePaginationCursor } from "./shared.ts";

export interface V3AgentOptions { id?: string; name?: string; updatedAt?: number; withoutCredentials?: boolean }
export interface V3SessionOptions { agentId?: string; requestHash: string; withoutCredentials?: boolean }
export interface V3ListOptions {
  agent?: string; includeSystem?: boolean; modelDiffers?: boolean; limit?: number; cursor?: string;
  prefix?: string; order?: "id" | "recent"; channel?: string; personId?: string; email?: string;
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

// A failed initialization can still roll back both the claim and its private parent.
const visible = "(v3_inline_session IS NULL OR NOT EXISTS (SELECT 1 FROM agents_index WHERE id=v3_inline_session AND v3_pending=1))";

export function findAgent(t: Tenant, ref: string) {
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
    "runLimits", "engine", "model", "thinkingLevel", "instructions", "language", "handoffTools", "tools", "mcpServers", "toolIdentity",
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

type Session = AgentIndexRow & {
  v3_handoff_tools: string | null; handed_off: number;
  v3_system: number; v3_agent_id: string | null; v3_revision: number | null;
  v3_slug: string | null; name: string | null; v3_request_hash: string | null; v3_pending: number | null;
};
const sessionSource = "FROM agents_index s LEFT JOIN definitions d ON s.v3_agent_id=d.v3_id";
// SQLite trim defaults to space alone. Match ECMAScript WhiteSpace and LineTerminator.
const whitespace = "char(9,10,11,12,13,32,160,5760,8192,8193,8194,8195,8196,8197,8198,8199,8200,8201,8202,8232,8233,8239,8287,12288,65279)";
const sessionsSql = (hasParent = false) => `SELECT s.id, s.agent_key, s.model, s.created_at, s.updated_at, s.v3_system, s.v3_deleting, s.last_run_status,
  s.key_scope, s.repo_id, s.branch, s.definition_slug, s.last_run_id, s.last_run_at, s.last_run_error_code, s.last_run_provider_error,
  s.v3_handoff_tools, (SELECT handoff_json IS NOT NULL FROM runs_index WHERE run_id=s.last_run_id) AS handed_off,
  s.v3_agent_id, COALESCE(s.v3_slug, s.definition_slug) AS v3_slug, s.v3_revision, s.v3_request_hash, s.v3_pending, COALESCE(${hasParent ? "NULL" : "d.v3_name"}, s.v3_name, s.v3_slug) AS name
  ${hasParent ? "FROM agents_index s" : sessionSource}`;

function session(row: Session) {
  return {
    id: row.id, key: row.agent_key, model: row.model, createdAt: row.created_at, updatedAt: row.updated_at,
    kind: row.v3_system ? "system" as const : "customer" as const,
    agent: row.v3_slug, agentId: row.v3_agent_id, agentName: row.name,
    agentRevision: row.v3_revision, handedOff: !!row.handed_off,
    handoffTools: JSON.parse(row.v3_handoff_tools ?? "[]") as string[],
  };
}

// A lost preparation reply leaves no Worker to clean up. Give the creator the initial
// slot lifetime, then fence its AgentDO before releasing the key, inline parent and slot.
export async function reclaimPreparation(t: Tenant, key: string, hash: string) {
  const sql = t.ctx.storage.sql;
  const claim = sql.exec<{ id: string }>(
    "SELECT id FROM agents_index WHERE agent_key=? AND v3_request_hash=? AND v3_pending=1 AND created_at<=?",
    key, hash, Date.now() - ADMISSION_SLOT_TTL_MS,
  ).toArray()[0];
  if (!claim || !await getAgentStub(t.env, claim.id).abandonV3Preparation()) return;
  if (sql.exec("SELECT 1 FROM agents_index WHERE id=? AND v3_request_hash=? AND v3_pending=1", claim.id, hash).toArray().length) {
    await deleteAgentIndex(t, claim.id, true);
  }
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
    `${sessionsSql()} WHERE s.id=?1 OR s.agent_key=?1 ORDER BY s.id=?1 DESC LIMIT 1`, idOrKey,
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

// Bind as one JSON object so aliases and dated retirements do not exhaust SQLite's parameter limit.
const replacements = JSON.stringify(retirementReplacements());
function effectiveModelSql(args: string[], defaultModel: string) {
  const fallback = args.push(defaultModel);
  const retired = args.push(replacements);
  const aliases = Object.entries({ ...VIRTUAL_MODEL_ALIASES, "camelrun/default": defaultModel })
    .map(([key, value]) => `WHEN ?${args.push(key)} THEN ?${args.push(value)}`).join(" ");
  return (column: string) => {
    const model = `trim(${column}, ${whitespace})`;
    const replacement = `json_extract(?${retired}, '$.' || json_quote(lower(${model})))`;
    return `CASE ${model} ${aliases} ELSE COALESCE(${replacement}, NULLIF(${model}, ''), ?${fallback}) END`;
  };
}

// Snapshot the current parent by immutable ID and the raw session model for the idle CAS.
// Page by ID, since every successful write removes a row from the filter.
export function sessionModelTargets(t: Tenant, opts: { ids?: string[]; agent?: string; cursor?: string }) {
  const { defaultModel } = starterModelSettings(t, requireProfile(t));
  // Unassigned sessions have no parent to differ from, even if a v2 slug shadows the filter.
  if (opts.agent === UNASSIGNED) return { rows: [], defaultModel, nextCursor: null };
  const args = [opts.cursor ?? ""];
  const effective = effectiveModelSql(args, defaultModel);
  const model = "json_extract(d.config_json, '$.model')";
  const differs = `${effective("s.model")} <> ${effective(model)}`;
  const visibleSession = "s.v3_pending IS NULL AND s.v3_system=0";
  const id = opts.ids ? "i.value" : "s.id";
  const source = opts.ids
    ? `FROM json_each(?${args.push(JSON.stringify(opts.ids))}) i LEFT JOIN agents_index s ON s.id=i.value AND ${visibleSession}
       LEFT JOIN definitions d ON s.v3_agent_id=d.v3_id`
    : sessionSource;
  const where = [`${id}>?1`];
  if (!opts.ids) {
    where.push(visibleSession, "d.v3_id IS NOT NULL", differs);
    if (opts.agent) where.push(`d.v3_id=?${args.push(findAgent(t, opts.agent)?.v3_id ?? "")}`);
  }
  // Match the creation guard's truthiness. json_extract returns 0 for false and NULL for a missing marker.
  // One AgentDO call per candidate plus index sync. Use the directory page size to bound fan-out.
  const rows = t.ctx.storage.sql.exec<{
    id: string; model: string | null; target: string | null; parent: string | null; differs: number; needsChoice: number;
  }>(`SELECT ${id} AS id, s.model, d.v3_id AS parent, ${differs} AS differs,
      CASE WHEN json_type(d.config_json, '$.model')='text' THEN ${model} END AS target,
      (json_extract(d.config_json, '$.modelNeedsChoosing') NOT IN ('', 0)
        OR json_type(d.config_json, '$.model') NOT IN ('null','text')) IS TRUE AS needsChoice
      ${source} WHERE ${where.join(" AND ")} ORDER BY ${id} LIMIT 201`, ...args).toArray();
  const more = rows.length > 200;
  if (more) rows.pop();
  return { rows, defaultModel, nextCursor: more ? rows.at(-1)!.id : null };
}

export async function listV3Sessions(t: Tenant, opts: V3ListOptions) {
  const { defaultModel } = starterModelSettings(t, requireProfile(t));
  const now = Date.now();
  const sql = t.ctx.storage.sql;
  const limit = Math.min(200, Math.max(1, Math.floor(opts.limit ?? 50)));
  const offset = parsePaginationCursor(opts.cursor);
  const where = ["s.v3_pending IS NULL", opts.includeSystem ? "1" : "s.v3_system=0"];
  const args: string[] = [];
  if (opts.prefix) where.push(agentPrefixFilter(opts.prefix, args, "s."));
  let parent: Definition | undefined;
  if (opts.agent === UNASSIGNED) where.push("s.v3_agent_id IS NULL");
  else if (opts.agent !== undefined) {
    where.push("s.v3_agent_id=?");
    // Filtering by the immutable id continues to work after deletion.
    parent = findAgent(t, opts.agent);
    args.push(parent?.v3_id ?? opts.agent);
  }
  if (opts.channel) {
    // Both existing sessions bound to a channel and conversation keys made by channels/agents.ts.
    // The key range ends at the character after "_" so underscores stay literal.
    where.push(`s.id IN (
      WITH channels_selected AS (
        SELECT agent_id, 'ch_' || replace(id, '.', '_') AS root FROM channels WHERE ? IN (id, kind, adapter)
      )
      SELECT agent_id FROM channels_selected WHERE agent_id IS NOT NULL
      UNION ALL SELECT a.id FROM channels_selected c JOIN agents_index a
        ON a.agent_key >= c.root || '_' AND a.agent_key < c.root || char(96)
    )`);
    args.push(opts.channel);
  }
  if (opts.personId || opts.email) {
    // Resolve current aliases before paging, even if a large rebind left stale runs_index.user_id
    // values. Only tenant-local run actors establish participation. Never search prompts or profiles.
    const identities = new Set([opts.personId ?? opts.email!]);
    if (opts.email) {
      const address = opts.email.toLowerCase();
      for (const prefix of ["", "email:", "channel:email:", "channel:http:"]) identities.add(prefix + address);
    }
    where.push(`s.id IN (
      WITH people AS (
        SELECT COALESCE(a.user_id, j.value) AS id FROM json_each(?) j LEFT JOIN obs_user_aliases a ON a.actor=j.value
      ), actors AS (
        SELECT id FROM people UNION SELECT actor FROM obs_user_aliases WHERE user_id IN (SELECT id FROM people)
      )
      SELECT agent_id FROM runs_index WHERE actor != '' AND actor IN (SELECT id FROM actors)
      UNION ALL SELECT agent_id FROM runs_index WHERE actor='' AND user_id != '' AND user_id IN (SELECT id FROM people)
    )`);
    args.push(JSON.stringify([...identities]));
  }
  // Compare the snapshot with the current parent by immutable ID. Resolve both sides
  // like agentListMapper, including the tenant default and virtual aliases.
  if (opts.modelDiffers) {
    const effective = effectiveModelSql(args, defaultModel);
    if (parent) {
      const { model } = JSON.parse(parent.config_json) as AgentUpsertInput;
      const current = requestsDefaultModel(model) ? defaultModel : storedModelId(model, t.env);
      where.push(`${effective("s.model")} <> ?${args.push(current)}`);
    } else {
      where.push(`d.v3_id IS NOT NULL AND ${effective("s.model")} <> ${effective("json_extract(d.config_json, '$.model')")}`);
    }
  }
  const filter = where.join(" AND ");
  const order = (alias: string) => opts.order === "id" ? `${alias}.id ASC` : `${alias}.updated_at DESC, ${alias}.id DESC`;
  // The cursor walks every indexed match. As in v2, console counts exclude channel test sessions (V2-L26).
  const { matches: total, ...counts } = sql.exec<{ matches: number; total: number; waitingForAnswer: number; lastRunFailed: number }>(
    `WITH matched AS (SELECT s.id, s.last_run_status, ${listedAgentSql("s.agent_key")} AS listed
      ${opts.modelDiffers && !parent ? sessionSource : "FROM agents_index s"} WHERE ${filter})
     SELECT COUNT(*) AS matches, COUNT(*) FILTER (WHERE listed) AS total,
       COUNT(*) FILTER (WHERE last_run_status='input_required' AND listed) AS waitingForAnswer,
       COUNT(*) FILTER (WHERE last_run_status='failed' AND listed
         AND id NOT IN (SELECT agent_id FROM active_leases WHERE expires_at > ?)) AS lastRunFailed
     FROM matched`, ...args, now,
  ).one();
  // Check only this page. Local turns are admitted (lease or queue) before acknowledgment.
  // A parked workflow can outlive its run, and a second report can overtake a pending input.
  // Reuse the same definition for the display name without joining it again.
  const rows = offset >= total ? [] : sql.exec<Session & { live: number | null }>(
    `WITH page AS (${sessionsSql(!!parent)} WHERE ${filter} ORDER BY ${order("s")} LIMIT ? OFFSET ?)
     SELECT p.*, (p.v3_deleting OR p.last_run_status IN ('running','input_required','queued')
       OR p.id IN (SELECT agent_id FROM active_leases)
       OR EXISTS (SELECT 1 FROM admission_queue WHERE agent_id=p.id)
       OR EXISTS (SELECT 1 FROM runs_index WHERE agent_id=p.id AND status='input_required')
       OR EXISTS (SELECT 1 FROM workflow_agents WHERE agent_id=p.id AND v3_mark IS NOT '')) AS live
     FROM page p ORDER BY ${order("p")}`,
    ...args, limit, offset,
  ).toArray();
  const mapRow = agentListMapper(t, defaultModel, now);
  const { counts: failed, failures24h } = readAgentFailures24h(t);
  const sessions = rows.map(row => {
    if (parent?.v3_name != null) row.name = parent.v3_name;
    const { effectiveModel, keyScope, repoId, branch, running, latestRun, needsInput } = mapRow(row);
    if (latestRun?.error) latestRun.error.code = v3ErrorCode(latestRun.error.code);
    return {
      ...session(row), live: !!row.live, effectiveModel, keyScope, repoId, branch,
      isRunning: running, waitingForAnswer: needsInput, lastRun: latestRun, failedRuns24h: failed.get(row.id) ?? 0,
    };
  });
  return {
    modelDiffers: opts.modelDiffers, sessions, total, counts, failures24h: { runs: failures24h.runs, sessions: failures24h.agents },
    nextCursor: offset + limit < total ? String(offset + limit) : null,
  };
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
