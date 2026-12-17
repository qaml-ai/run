export function ensureAliasesSchema(sql: SqlStorage) {
  sql.exec(`CREATE TABLE IF NOT EXISTS obs_user_aliases (
    actor TEXT PRIMARY KEY,
    user_id TEXT NOT NULL,
    linked_at INTEGER NOT NULL
  ) WITHOUT ROWID`);
}

export function ensureUsersSchema(sql: SqlStorage) {
  ensureAliasesSchema(sql);
  sql.exec(`
    CREATE TABLE IF NOT EXISTS v3_deleted_sessions (
      session_id TEXT PRIMARY KEY, agent_id TEXT NOT NULL, slug TEXT NOT NULL, name TEXT
    ) WITHOUT ROWID;
    CREATE TABLE IF NOT EXISTS obs_users (
      user_id TEXT PRIMARY KEY, first_seen INTEGER, last_seen INTEGER, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL
    ) WITHOUT ROWID;
    CREATE INDEX IF NOT EXISTS idx_obs_users_last_seen ON obs_users(last_seen DESC, user_id DESC);
    CREATE INDEX IF NOT EXISTS idx_obs_users_first_seen ON obs_users(first_seen DESC, user_id DESC);
    CREATE TABLE IF NOT EXISTS obs_actors (
      actor TEXT PRIMARY KEY, first_seen INTEGER NOT NULL, last_seen INTEGER NOT NULL
    ) WITHOUT ROWID;
    CREATE INDEX IF NOT EXISTS idx_obs_user_aliases_user ON obs_user_aliases(user_id, actor);
  `);
}

export function normalizeActorValue(raw: unknown): string | null {
  const value = typeof raw === "string" && raw.trim();
  return value && value.length <= 200 ? value : null;
}

export function resolveUserIdSync(sql: SqlStorage, id: string): string {
  return sql.exec<{ user_id: string }>("SELECT user_id FROM obs_user_aliases WHERE actor = ?", id).toArray()[0]?.user_id ?? id;
}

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
