import { recordCamelRunAnalytics } from "../analytics.ts";
import { getAgentStub } from "../agent/shared.ts";
import { randomId } from "../crypto.ts";
import { apiError } from "../lib/error-codes.ts";
import {
  DEFAULT_EVENT_WINDOW_MS, MAX_GOALS_PER_TENANT, matchesAgentScope, matchesConditions, plainObject,
  validateGoalInput, validateGoalSlug, type GoalDefinition, type GoalSource, type RunGoalHit, type ToolCallGoalMatcher,
} from "../lib/goal-matcher.ts";
import { redactSecretObject } from "../lib/redact.ts";
import type { RunReport } from "../pi/run-report-outbox.ts";
import { readProfileOrNull } from "./accounts.ts";
import type { Tenant } from "./context.ts";
import { actorsForUserSync, decodePage, encodePage, observeActorSync, pageLimit, resolveUserIdSync } from "./users.ts";

export function ensureGoalsSchema(sql: SqlStorage) {
  sql.exec(`
    CREATE TABLE IF NOT EXISTS obs_goals (
      slug TEXT PRIMARY KEY, name TEXT NOT NULL, description TEXT NOT NULL DEFAULT '', agent_scope TEXT,
      matcher_json TEXT NOT NULL, source TEXT NOT NULL, enabled INTEGER NOT NULL DEFAULT 1,
      created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL
    ) WITHOUT ROWID;
    CREATE TABLE IF NOT EXISTS obs_run_goal_hits (
      goal_slug TEXT NOT NULL, run_id TEXT NOT NULL, agent_id TEXT NOT NULL DEFAULT '', actor TEXT NOT NULL DEFAULT '',
      user_id TEXT NOT NULL DEFAULT '', source TEXT NOT NULL, hit_at INTEGER NOT NULL, event_id TEXT, created_at INTEGER NOT NULL,
      PRIMARY KEY (goal_slug, run_id)
    );
    CREATE INDEX IF NOT EXISTS idx_obs_hits_user ON obs_run_goal_hits(user_id, goal_slug, hit_at DESC);
    CREATE INDEX IF NOT EXISTS idx_obs_hits_run ON obs_run_goal_hits(run_id, hit_at ASC);
    CREATE INDEX IF NOT EXISTS idx_obs_hits_actor ON obs_run_goal_hits(actor, goal_slug);
    CREATE TABLE IF NOT EXISTS obs_events (
      id TEXT PRIMARY KEY, name TEXT NOT NULL, actor TEXT NOT NULL, user_id TEXT NOT NULL, agent TEXT, run_id TEXT,
      timestamp INTEGER NOT NULL, properties_json TEXT NOT NULL DEFAULT '{}', dedupe_id TEXT, created_at INTEGER NOT NULL
    );
    CREATE UNIQUE INDEX IF NOT EXISTS idx_obs_events_dedupe ON obs_events(dedupe_id) WHERE dedupe_id IS NOT NULL;
    CREATE INDEX IF NOT EXISTS idx_obs_events_user_ts ON obs_events(user_id, timestamp DESC, id DESC);
    CREATE INDEX IF NOT EXISTS idx_obs_events_name_ts ON obs_events(name, timestamp DESC, id DESC);
    CREATE INDEX IF NOT EXISTS idx_obs_events_actor ON obs_events(actor);
    CREATE INDEX IF NOT EXISTS idx_obs_events_run ON obs_events(run_id, timestamp) WHERE run_id IS NOT NULL;
  `);
}

type GoalRow = {
  slug: string; name: string; description: string; agent_scope: string | null; matcher_json: string;
  source: GoalSource; enabled: number; created_at: number; updated_at: number;
};

function definition(r: GoalRow): GoalDefinition {
  return { slug: r.slug, name: r.name, description: r.description, agent: r.agent_scope, matcher: JSON.parse(r.matcher_json),
    source: r.source, enabled: !!r.enabled, createdAt: r.created_at, updatedAt: r.updated_at };
}

export function listGoals(sql: SqlStorage, opts: { agent?: string; enabled?: boolean } = {}) {
  return sql.exec<GoalRow>(`SELECT * FROM obs_goals WHERE (?1 IS NULL OR agent_scope IS NULL OR agent_scope = ?1)
    AND (?2 IS NULL OR enabled = ?2) ORDER BY slug`, opts.agent ?? null, opts.enabled === undefined ? null : +opts.enabled)
    .toArray().map(definition);
}

export function getGoal(sql: SqlStorage, slug: string) {
  const row = sql.exec<GoalRow>("SELECT * FROM obs_goals WHERE slug = ?", validateGoalSlug(slug)).toArray()[0];
  if (!row) throw apiError("goal_not_found", "Goal not found");
  return definition(row);
}

export function upsertGoal(sql: SqlStorage, slug: string, raw: unknown, now = Date.now()) {
  const g = validateGoalInput(slug, raw);
  const created = !sql.exec("SELECT 1 FROM obs_goals WHERE slug = ?", slug).toArray().length;
  if (created && sql.exec<{ n: number }>("SELECT COUNT(*) AS n FROM obs_goals").one().n >= MAX_GOALS_PER_TENANT) {
    throw apiError("goal_limit_reached", "Too many goals");
  }
  sql.exec(`INSERT INTO obs_goals VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?8)
    ON CONFLICT(slug) DO UPDATE SET name = ?2, description = ?3, agent_scope = ?4, matcher_json = ?5,
      source = ?6, enabled = ?7, updated_at = ?8`,
    slug, g.name, g.description, g.agent, JSON.stringify(g.matcher), g.source, +g.enabled, now);
  return { goal: getGoal(sql, slug), created };
}

export function deleteGoal(sql: SqlStorage, slug: string) {
  if (!sql.exec("DELETE FROM obs_goals WHERE slug = ?", validateGoalSlug(slug)).rowsWritten) {
    throw apiError("goal_not_found", "Goal not found");
  }
  return { deleted: true };
}

type Hit = {
  goalSlug: string; runId: string; agentId: string; actor: string; userId: string; source: GoalSource;
  hitAt: number; eventId?: string | null;
};

export function emitGoalHits(t: Tenant, tenantId: string, hits: Hit[]) {
  for (const hit of hits) {
    recordCamelRunAnalytics(t.env, {
      event: "goal_hit", tenantId, agentId: hit.agentId, runId: hit.runId, actor: hit.actor, userId: hit.userId,
      goalSlug: hit.goalSlug, goalSource: hit.source, eventId: hit.eventId ?? undefined,
    });
  }
}

export function recordGoalHitsSync(sql: SqlStorage, hits: Hit[], now: number): Hit[] {
  const inserted = hits.filter(h => sql.exec(`INSERT OR IGNORE INTO obs_run_goal_hits
    (goal_slug, run_id, agent_id, actor, user_id, source, hit_at, event_id, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    h.goalSlug, h.runId, h.agentId, h.actor, h.userId, h.source, h.hitAt, h.eventId ?? null, now).rowsWritten > 0);
  for (const id of new Set(inserted.map(h => h.runId))) {
    const summary = sql.exec<RunGoalHit>(`SELECT goal_slug AS goal, source, hit_at AS at FROM obs_run_goal_hits
      WHERE run_id = ? ORDER BY hit_at, goal_slug`, id).toArray();
    sql.exec("UPDATE runs_index SET goal_hits_json = ? WHERE run_id = ?", JSON.stringify(summary), id);
  }
  return inserted;
}

export type PendingToolGoalEval = {
  agentId: string; runId: string; hitAt: number; specs: Array<{ slug: string; matcher: ToolCallGoalMatcher }>;
};

export function evaluateRunGoalsSync(sql: SqlStorage, agentId: string, agentKey: string | null, report: RunReport,
  actor: string | null, userId: string | null, now: number) {
  const hits: Hit[] = [];
  const pendingToolGoals: PendingToolGoalEval[] = [];
  const { runId, status } = report;
  if (status !== "completed" && status !== "failed" && status !== "cancelled") return { newHits: hits, pendingToolGoals };
  const hitAt = report.endedAt ?? report.at;
  const specs: PendingToolGoalEval["specs"] = [];
  for (const { slug, matcher: m, agent, source } of listGoals(sql, { enabled: true })) {
    if (!matchesAgentScope(agent, agentId, agentKey)) continue;
    if (m.kind === "run_status" && status !== m.status) continue;
    if (m.kind === "rubric_outcome" && (report.outcomeResult !== (m.result ?? "satisfied") ||
      (m.outcomeId && m.outcomeId !== report.outcomeId))) continue;
    if (m.kind === "tool_call") {
      if (!report.succeededTools?.includes(m.tool)) continue;
      if (m.argConditions?.length || m.outputConditions?.length) {
        specs.push({ slug, matcher: m });
        continue;
      }
    }
    if (m.kind === "customer_event") {
      for (const e of sql.exec<EventRow>("SELECT * FROM obs_events WHERE run_id = ? AND name = ? ORDER BY timestamp, id",
        runId, m.event)) {
        if (!matchesAgentScope(e.agent, agentId, agentKey) || !matchesConditions(JSON.parse(e.properties_json), m.propertyConditions)) continue;
        hits.push({ goalSlug: slug, runId, agentId, actor: e.actor, userId: resolveUserIdSync(sql, e.actor),
          source, hitAt: e.timestamp, eventId: e.id });
        break;
      }
      continue;
    }
    hits.push({ goalSlug: slug, runId, agentId, actor: actor ?? "", userId: userId ?? "", source, hitAt });
  }
  if (specs.length) pendingToolGoals.push({ agentId, runId, hitAt, specs });
  return { newHits: recordGoalHitsSync(sql, hits, now), pendingToolGoals };
}

export async function evaluatePendingToolGoalsAsync(t: Tenant, pending: PendingToolGoalEval[]): Promise<void> {
  const { storage } = t.ctx;
  const { sql } = storage;
  for (const { agentId, runId, specs, hitAt } of pending) {
    let matchedSlugs: string[];
    try {
      ({ matchedSlugs } = await getAgentStub(t.env, agentId).evaluateToolGoals(runId, specs));
    } catch { continue; } // Deleted or still running the preceding AgentDO version.
    if (!matchedSlugs.length) continue;
    const inserted = storage.transactionSync(() => {
      // A purge, alias move or goal edit can race the RPC.
      const run = sql.exec<{ actor: string; agent_key: string }>(
        "SELECT actor, agent_key FROM runs_index WHERE run_id = ? AND agent_id = ?", runId, agentId).toArray()[0];
      if (!run) return [];
      const userId = resolveUserIdSync(sql, run.actor);
      const goals = listGoals(sql, { enabled: true }).filter(g => matchedSlugs.includes(g.slug) &&
        matchesAgentScope(g.agent, agentId, run.agent_key) &&
        specs.some(s => s.slug === g.slug && JSON.stringify(s.matcher) === JSON.stringify(g.matcher)));
      return recordGoalHitsSync(sql, goals.map(g => ({ goalSlug: g.slug, runId, agentId, actor: run.actor, userId,
        source: g.source, hitAt })), Date.now());
    });
    if (inserted.length) emitGoalHits(t, readProfileOrNull(t)?.id ?? "", inserted);
  }
}

type EventRow = {
  id: string; name: string; actor: string; user_id: string; agent: string | null; run_id: string | null;
  timestamp: number; properties_json: string; dedupe_id: string | null; created_at: number;
};

const events = `SELECT e.*, COALESCE((SELECT user_id FROM obs_user_aliases WHERE actor = e.actor), e.actor) AS owner
  FROM obs_events e`;

function eventRecord(e: EventRow & { owner: string }) {
  return { id: e.id, name: e.name, actor: e.actor, userId: e.owner, agent: e.agent,
    runId: e.run_id, timestamp: e.timestamp, properties: JSON.parse(e.properties_json) as Record<string, unknown>,
    dedupeId: e.dedupe_id, createdAt: e.created_at };
}

function invalid(field: string): never {
  throw apiError("invalid_event", "Invalid event " + field);
}

function eventField(value: unknown, field: string, max = 128) {
  if (typeof value !== "string" || !value.trim() || value.trim().length > max) invalid(field);
  return value.trim();
}

function checkDepth(value: unknown, depth = 1): void {
  if (value === null || typeof value === "boolean" || typeof value === "string" || Number.isFinite(value)) return;
  if (depth > 4 || (!Array.isArray(value) && !plainObject(value))) invalid("properties");
  for (const child of Object.values(value)) checkDepth(child, depth + 1);
}

export function recordCustomerEventSync(sql: SqlStorage, input: unknown, now = Date.now()) {
  if (!plainObject(input)) invalid("body");
  const name = eventField(input.name, "name");
  const actor = eventField(input.actor, "actor", 200);
  const agent = input.agent === undefined ? null : eventField(input.agent, "agent");
  const runId = input.runId === undefined ? null : eventField(input.runId, "runId");
  const dedupeId = input.dedupeId === undefined ? null : eventField(input.dedupeId, "dedupeId");
  const { timestamp = now, properties = {} } = input;
  if (typeof timestamp !== "number" || !Number.isInteger(timestamp) || timestamp < 0 || timestamp > 8.64e15) invalid("timestamp");
  if (!plainObject(properties)) invalid("properties");
  checkDepth(properties);
  const json = JSON.stringify(properties);
  if (new TextEncoder().encode(json).length > 8192) invalid("properties");
  const hits: Hit[] = [];
  if (dedupeId) {
    const old = sql.exec<EventRow & { owner: string }>(events + " WHERE dedupe_id = ?", dedupeId).toArray()[0];
    if (old) {
      const oldHits = sql.exec<Hit>(
        `SELECT goal_slug AS goalSlug, run_id AS runId, agent_id AS agentId, actor, user_id AS userId, source,
          hit_at AS hitAt, event_id AS eventId FROM obs_run_goal_hits WHERE event_id = ?`,
        old.id).toArray();
      return { event: eventRecord(old), deduplicated: true, goalHits: oldHits };
    }
  }
  const userId = observeActorSync(sql, actor, timestamp, now);
  const id = randomId("evt", 8);
  sql.exec(`INSERT INTO obs_events (id, name, actor, user_id, agent, run_id, timestamp, properties_json, dedupe_id, created_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`, id, name, actor, userId, agent, runId, timestamp, json, dedupeId, now);
  let actors: string | undefined;
  for (const { slug, agent: scope, matcher: m, source } of listGoals(sql, { enabled: true })) {
    if (m.kind !== "customer_event" || m.event !== name || !matchesConditions(properties, m.propertyConditions)) continue;
    const match = `(?1 IS NULL OR ?1 IN (agent_id, agent_key)) AND (?2 IS NULL OR ?2 IN (agent_id, agent_key))`;
    const run = sql.exec<{ run_id: string; agent_id: string }>(`SELECT run_id, agent_id FROM runs_index WHERE ${match} AND ` +
      (runId ? "run_id = ?3" : `actor != '' AND actor IN (SELECT value FROM json_each(?3)) AND started_at <= ?4
        AND COALESCE(ended_at, started_at) >= ?5 ORDER BY started_at DESC, run_id DESC LIMIT 1`),
      agent, scope, ...(runId ? [runId] : [actors ??= JSON.stringify(actorsForUserSync(sql, userId)),
        timestamp, timestamp - (m.windowMs ?? DEFAULT_EVENT_WINDOW_MS)])).toArray()[0];
    if (run) hits.push({ goalSlug: slug, runId: run.run_id, agentId: run.agent_id, actor, userId, source, hitAt: timestamp, eventId: id });
  }
  const event = { id, name, actor, userId, agent, runId, timestamp, properties, dedupeId, createdAt: now };
  return { event, deduplicated: false, goalHits: recordGoalHitsSync(sql, hits, now) };
}

export function recordCustomerEvent(t: Tenant, input: unknown, now = Date.now()) {
  const result = t.ctx.storage.transactionSync(() => recordCustomerEventSync(t.ctx.storage.sql, input, now));
  if (!result.deduplicated) {
    const tenantId = readProfileOrNull(t)?.id ?? "";
    const e = result.event;
    recordCamelRunAnalytics(t.env, {
      event: "customer_event", tenantId, agentId: e.agent ?? "", runId: e.runId ?? undefined,
      actor: e.actor, userId: e.userId, eventName: e.name, eventId: e.id,
      eventProperties: JSON.stringify(redactSecretObject(e.properties)),
    });
    emitGoalHits(t, tenantId, result.goalHits);
  }
  return result;
}

export type EventsListQuery = {
  name?: string; actor?: string; userId?: string; agent?: string; runId?: string;
  since?: number; until?: number; limit?: number; cursor?: string;
};

export function listEvents(sql: SqlStorage, q: EventsListQuery = {}) {
  const limit = pageLimit(q.limit);
  const where: string[] = [];
  const args: (string | number)[] = [];
  for (const [op, v] of [["name =", q.name], ["actor =", q.actor], ["agent =", q.agent], ["run_id =", q.runId],
    ["timestamp >=", q.since], ["timestamp <=", q.until]] as const) {
    if (v !== undefined) {
      where.push(op + " ?");
      args.push(v);
    }
  }
  if (q.userId) {
    const actors = actorsForUserSync(sql, q.userId);
    if (!actors.length) return { events: [], nextCursor: null };
    where.push("actor IN (SELECT value FROM json_each(?))");
    args.push(JSON.stringify(actors));
  }
  if (q.cursor !== undefined) {
    const c = decodePage(q.cursor, "id");
    where.push("(timestamp, id) < (?, ?)");
    args.push(c.sortAt, c.id);
  }
  const rows = sql.exec<EventRow & { owner: string }>(`${events} ${where.length ? "WHERE " + where.join(" AND ") : ""}
    ORDER BY timestamp DESC, id DESC LIMIT ?`, ...args, limit + 1).toArray();
  const more = rows.length > limit;
  if (more) rows.pop();
  const last = rows.at(-1);
  return { events: rows.map(eventRecord),
    nextCursor: more && last ? encodePage({ sortAt: last.timestamp, id: last.id }) : null };
}
