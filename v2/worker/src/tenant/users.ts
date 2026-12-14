import { fromBase64Url, toBase64Url } from "../crypto.ts";
import { apiError } from "../lib/error-codes.ts";

export const MAX_REBIND_ROWS = 5_000;

export function ensureUsersSchema(sql: SqlStorage) {
  sql.exec(`
    CREATE TABLE IF NOT EXISTS obs_users (
      user_id TEXT PRIMARY KEY, first_seen INTEGER, last_seen INTEGER, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL
    ) WITHOUT ROWID;
    CREATE INDEX IF NOT EXISTS idx_obs_users_last_seen ON obs_users(last_seen DESC, user_id DESC);
    CREATE INDEX IF NOT EXISTS idx_obs_users_first_seen ON obs_users(first_seen DESC, user_id DESC);
    CREATE TABLE IF NOT EXISTS obs_actors (
      actor TEXT PRIMARY KEY, first_seen INTEGER NOT NULL, last_seen INTEGER NOT NULL
    ) WITHOUT ROWID;
    CREATE TABLE IF NOT EXISTS obs_user_aliases (
      actor TEXT PRIMARY KEY, user_id TEXT NOT NULL, linked_at INTEGER NOT NULL
    ) WITHOUT ROWID;
    CREATE INDEX IF NOT EXISTS idx_obs_user_aliases_user ON obs_user_aliases(user_id, actor);
  `);
}

export type UserRecord = {
  userId: string; aliases: string[]; firstSeen: number | null; lastSeen: number | null;
  converted?: boolean; firstConvertedAt?: number | null;
};
export type UsersListQuery = {
  firstSeenSince?: number; firstSeenUntil?: number; lastSeenSince?: number; lastSeenUntil?: number;
  goal?: string; goalHit?: boolean; limit?: number; cursor?: string;
};
export type UsersListResponse = { users: UserRecord[]; nextCursor: string | null };
export type UserDetailResponse = UserRecord & {
  resolvedFromAlias?: string; runsCount: number; failedRunsCount: number; goalHitsCount: number;
};
export type PurgeUserResult = {
  purged: true; userId: string; aliasesPurged: number; deletedRuns: number; deletedEvents: number;
  deletedGoalHits: number; deletedDailyActors: number;
};
type RebindResult = { user: UserRecord; reboundRows: number; rebindTruncated: boolean };
export type UserLinkResult = RebindResult & { linkedAliases: string[] };
export type UserUnlinkResult = RebindResult & { unlinkedAlias: string };

export function normalizeActorValue(raw: unknown): string | null {
  const value = typeof raw === "string" && raw.trim();
  return value && value.length <= 200 ? value : null;
}

function required(raw: unknown) {
  const value = normalizeActorValue(raw);
  if (!value) throw apiError("invalid_request", "Expected a user or actor of 1 to 200 characters");
  return value;
}

export function resolveUserIdSync(sql: SqlStorage, id: string): string {
  return sql.exec<{ user_id: string }>("SELECT user_id FROM obs_user_aliases WHERE actor = ?", id).toArray()[0]?.user_id ?? id;
}

function aliasesFor(sql: SqlStorage, id: string) {
  return sql.exec<{ actor: string }>("SELECT actor FROM obs_user_aliases WHERE user_id = ? ORDER BY actor", id)
    .toArray().map(r => r.actor);
}

export function actorsForUserSync(sql: SqlStorage, userId: string): string[] {
  return resolveUserIdSync(sql, userId) === userId ? [userId, ...aliasesFor(sql, userId)] : [];
}

export function observeActorSync(sql: SqlStorage, rawActor: string, at: number, now: number): string {
  const actor = required(rawActor);
  sql.exec(`INSERT INTO obs_actors VALUES (?1, ?2, ?2) ON CONFLICT(actor) DO UPDATE SET
    first_seen = MIN(first_seen, ?2), last_seen = MAX(last_seen, ?2)`, actor, at);
  const id = resolveUserIdSync(sql, actor);
  sql.exec(`INSERT INTO obs_users VALUES (?1, ?2, ?2, ?3, ?3) ON CONFLICT(user_id) DO UPDATE SET
    first_seen = CASE WHEN first_seen IS NULL THEN ?2 ELSE MIN(first_seen, ?2) END,
    last_seen = CASE WHEN last_seen IS NULL THEN ?2 ELSE MAX(last_seen, ?2) END, updated_at = ?3`, id, at, now);
  return id;
}

const actorFilter = "actor != '' AND actor IN (SELECT value FROM json_each(?1))";

export function recomputeUserSeenSync(sql: SqlStorage, userId: string, now: number): void {
  const { fs, ls } = sql.exec<{ fs: number | null; ls: number | null }>(
    `SELECT MIN(first_seen) AS fs, MAX(last_seen) AS ls FROM obs_actors WHERE ${actorFilter}`,
    JSON.stringify(actorsForUserSync(sql, userId))).one();
  sql.exec("UPDATE obs_users SET first_seen = ?, last_seen = ?, updated_at = ? WHERE user_id = ?", fs, ls, now, userId);
}

// SQLite changes() counts affected records even when a write also updates secondary indexes.
function changes(sql: SqlStorage) {
  return sql.exec<{ n: number }>("SELECT changes() AS n").one().n;
}

export function rebindActorRowsBounded(sql: SqlStorage, actor: string, targetUserId: string, maxRows = MAX_REBIND_ROWS) {
  let reboundRows = 0;
  for (const table of ["runs_index", "obs_events", "obs_run_goal_hits"]) {
    const pk = table === "runs_index" ? "run_id" : "rowid";
    const from = `FROM ${table} WHERE actor != '' AND actor = ?1 AND user_id != ?2`;
    if (reboundRows < maxRows) {
      sql.exec(`UPDATE ${table} SET user_id = ?2 WHERE ${pk} IN (SELECT ${pk} ${from} LIMIT ?3)`,
        actor, targetUserId, maxRows - reboundRows);
      reboundRows += changes(sql);
    }
    if (reboundRows >= maxRows && sql.exec(`SELECT 1 ${from} LIMIT 1`, actor, targetUserId).toArray().length) {
      return { reboundRows, truncated: true };
    }
  }
  return { reboundRows, truncated: false };
}

function userRecord(sql: SqlStorage, userId: string): UserRecord {
  const seen = sql.exec<{ firstSeen: number | null; lastSeen: number | null }>(
    `SELECT first_seen AS firstSeen, last_seen AS lastSeen FROM obs_users WHERE user_id = ?1
     UNION ALL SELECT first_seen, last_seen FROM obs_actors WHERE actor = ?1 LIMIT 1`, userId).toArray()[0];
  if (!seen) throw apiError("user_not_found", "User not found");
  return { userId, aliases: aliasesFor(sql, userId), ...seen };
}

export function linkUserAliases(sql: SqlStorage, userId: string, aliases: string[], now = Date.now()): UserLinkResult {
  userId = required(userId);
  if (!Array.isArray(aliases) || !aliases.length || aliases.length > 50) throw apiError("invalid_request", "Expected 1 to 50 aliases");
  const linkedAliases = Array.from(aliases, required);
  if (new Set(linkedAliases).size !== aliases.length || linkedAliases.includes(userId)) {
    throw apiError("invalid_request", "Aliases must be distinct from each other and the user");
  }
  if (resolveUserIdSync(sql, userId) !== userId || sql.exec(
    "SELECT 1 FROM obs_user_aliases WHERE user_id IN (SELECT value FROM json_each(?)) LIMIT 1",
    JSON.stringify(linkedAliases)).toArray().length) throw apiError("conflict", "Alias chains are not allowed");

  sql.exec("INSERT OR IGNORE INTO obs_users VALUES (?1, NULL, NULL, ?2, ?2)", userId, now);
  const owners = new Set([userId]);
  let reboundRows = 0, rebindTruncated = false;
  for (const alias of linkedAliases) {
    const old = resolveUserIdSync(sql, alias);
    if (old !== alias) owners.add(old);
    sql.exec(`INSERT INTO obs_user_aliases VALUES (?, ?, ?) ON CONFLICT(actor) DO UPDATE SET
      user_id = excluded.user_id, linked_at = excluded.linked_at`, alias, userId, now);
    sql.exec("DELETE FROM obs_users WHERE user_id = ?", alias);
    if (!rebindTruncated) {
      const result = rebindActorRowsBounded(sql, alias, userId, MAX_REBIND_ROWS - reboundRows);
      reboundRows += result.reboundRows;
      rebindTruncated = result.truncated;
    }
  }
  for (const id of owners) recomputeUserSeenSync(sql, id, now);
  return { user: userRecord(sql, userId), linkedAliases, reboundRows, rebindTruncated };
}

export function unlinkUserAlias(sql: SqlStorage, userId: string, alias: string, now = Date.now()): UserUnlinkResult {
  userId = required(userId);
  alias = required(alias);
  if (!sql.exec("DELETE FROM obs_user_aliases WHERE actor = ? AND user_id = ?", alias, userId).rowsWritten) {
    throw apiError("user_not_found", "Alias not found");
  }
  sql.exec(
    `INSERT INTO obs_users SELECT actor, first_seen, last_seen, ?2, ?2 FROM obs_actors WHERE actor = ?1
     ON CONFLICT(user_id) DO UPDATE SET first_seen = excluded.first_seen, last_seen = excluded.last_seen, updated_at = excluded.updated_at`,
    alias, now);
  recomputeUserSeenSync(sql, userId, now);
  const { reboundRows, truncated } = rebindActorRowsBounded(sql, alias, alias);
  return { user: userRecord(sql, userId), unlinkedAlias: alias, reboundRows, rebindTruncated: truncated };
}

export function getUser(sql: SqlStorage, id: string): UserDetailResponse {
  id = required(id);
  const userId = resolveUserIdSync(sql, id);
  const user = userRecord(sql, userId);
  const counts = sql.exec<{ runsCount: number; failedRunsCount: number; goalHitsCount: number }>(
    `SELECT COUNT(*) AS runsCount, COUNT(*) FILTER (WHERE status = 'failed') AS failedRunsCount,
      (SELECT COUNT(*) FROM obs_run_goal_hits WHERE ${actorFilter}) AS goalHitsCount FROM runs_index WHERE ${actorFilter}`,
    JSON.stringify([userId, ...user.aliases])).one();
  return { ...user, ...counts, ...(id !== userId ? { resolvedFromAlias: id } : {}) };
}

export function purgeUser(sql: SqlStorage, id: string): PurgeUserResult {
  const userId = resolveUserIdSync(sql, required(id));
  const actorList = actorsForUserSync(sql, userId);
  const actors = JSON.stringify(actorList.length ? actorList : [userId]);
  const byUserOrActor = "((actor IS NULL OR actor = '') AND user_id = ?1) OR (actor != '' AND actor IN (SELECT value FROM json_each(?2)))";
  sql.exec(
    `DELETE FROM obs_run_goal_hits WHERE ${byUserOrActor}
       OR run_id IN (SELECT run_id FROM runs_index WHERE ${byUserOrActor})`,
    userId, actors);
  const deletedGoalHits = changes(sql);
  sql.exec(`DELETE FROM runs_index WHERE ${byUserOrActor}`, userId, actors);
  const deletedRuns = changes(sql);
  sql.exec(`DELETE FROM obs_events WHERE ${byUserOrActor}`, userId, actors);
  const deletedEvents = changes(sql);
  sql.exec(`DELETE FROM agent_actors_daily WHERE ${actorFilter}`, actors);
  const deletedDailyActors = changes(sql);
  // Preserve queue state and refusal counts while removing the user's identity.
  sql.exec(`UPDATE admission_queue SET actor = NULL WHERE ${actorFilter}`, actors);
  sql.exec(`UPDATE admission_events SET actor = NULL WHERE ${actorFilter}`, actors);
  sql.exec(`DELETE FROM obs_user_aliases WHERE user_id = ?1 OR actor IN (SELECT value FROM json_each(?2))`, userId, actors);
  const aliasesPurged = changes(sql);
  sql.exec(`DELETE FROM obs_actors WHERE ${actorFilter}`, actors);
  sql.exec("DELETE FROM obs_users WHERE user_id = ?1 OR user_id IN (SELECT value FROM json_each(?2))", userId, actors);
  return { purged: true, userId, aliasesPurged, deletedRuns, deletedEvents, deletedGoalHits, deletedDailyActors };
}

export function pageLimit(limit = 50) {
  if (!Number.isInteger(limit) || limit < 1 || limit > 200) throw apiError("invalid_request", "Expected limit 1 to 200");
  return limit;
}

export function encodePage(data: object) {
  return toBase64Url(new TextEncoder().encode(JSON.stringify(data)));
}

export function decodePage(cursor: string, key: string) {
  try {
    const data = JSON.parse(new TextDecoder().decode(fromBase64Url(cursor)));
    if (Number.isSafeInteger(data.sortAt) && typeof data[key] === "string") return data as Record<string, string | number>;
  } catch { /* Invalid cursor. */ }
  throw apiError("invalid_cursor", "Invalid cursor");
}

export function listUsers(sql: SqlStorage, q: UsersListQuery = {}): UsersListResponse {
  const limit = pageLimit(q.limit);
  const cursor = q.cursor === undefined ? null : decodePage(q.cursor, "userId");
  const where: string[] = [];
  const args: (string | number)[] = [];
  for (const [op, value] of [["first_seen >=", q.firstSeenSince], ["first_seen <=", q.firstSeenUntil],
    ["last_seen >=", q.lastSeenSince], ["last_seen <=", q.lastSeenUntil]] as const) {
    if (value !== undefined) {
      where.push(op + " ?");
      args.push(value);
    }
  }
  if (cursor) {
    where.push("(sortAt, user_id) < (?, ?)");
    args.push(cursor.sortAt, cursor.userId);
  }
  if (q.goal && q.goalHit !== undefined) where.push(q.goalHit ? "convertedAt IS NOT NULL" : "convertedAt IS NULL");
  // Aggregate once by the current owner. Stored user_id may lag a large alias move.
  const conversions = q.goal ? `LEFT JOIN (
    SELECT COALESCE(a.user_id, h.actor) AS owner, MIN(h.hit_at) AS convertedAt
    FROM obs_run_goal_hits h LEFT JOIN obs_user_aliases a ON a.actor = h.actor
    WHERE h.goal_slug = ? GROUP BY owner
  ) c ON c.owner = u.user_id` : "";
  type Row = { userId: string; aliases: string; firstSeen: number | null; lastSeen: number | null;
    sortAt: number; convertedAt: number | null };
  const rows = sql.exec<Row>(`SELECT u.user_id AS userId, first_seen AS firstSeen, last_seen AS lastSeen,
    COALESCE(last_seen, created_at) AS sortAt, ${q.goal ? "convertedAt" : "NULL AS convertedAt"},
    (SELECT json_group_array(actor) FROM (SELECT actor FROM obs_user_aliases WHERE user_id = u.user_id ORDER BY actor)) AS aliases
    FROM obs_users u ${conversions} ${where.length ? "WHERE " + where.join(" AND ") : ""}
    ORDER BY sortAt DESC, user_id DESC LIMIT ?`, ...(q.goal ? [q.goal] : []), ...args, limit + 1).toArray();
  const more = rows.length > limit;
  if (more) rows.pop();
  const last = rows.at(-1);
  const users = rows.map(({ userId, aliases, firstSeen, lastSeen, convertedAt }) => ({
    userId, firstSeen, lastSeen, aliases: JSON.parse(aliases) as string[],
    ...(q.goal ? { converted: convertedAt !== null, firstConvertedAt: convertedAt } : {}),
  }));
  return { users, nextCursor: more && last ? encodePage({ sortAt: last.sortAt, userId: last.userId }) : null };
}
