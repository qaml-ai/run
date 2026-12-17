// TenantDO schema (ensureSql) and alarm jobs.
// Moved verbatim from the TenantDO class: each function takes the instance as `t` (see ./context.ts).
import { ensureSlotLedger } from "./slot-ledger.ts";
import { ensureIdentities } from "./v3-schema.ts";
import { ensureGoalsSchema, ensureUsersSchema } from "./obs-schema.ts";
import type { Tenant } from "./context.ts";
import { AUTO_TOP_UP_JOB } from "../auto-top-up.ts";
import * as cmaWebhooks from "../compat/anthropic/webhook-store.ts";
import { STARTER_CREDIT_MODEL } from "../starter-credit.ts";
import { foldAgentKey } from "../lib/agent-key-prefix.ts";
import type { AlarmJob, AlarmJobOutcome } from "../lib/alarm-jobs.ts";
import { INVITE_EMAIL_JOB } from "./team-invites.ts";
import { replayTeamSync, TEAM_SYNC_JOB } from "./team-members.ts";
import { END_SESSIONS_JOB, retryAccountSessionsEnd, type SessionRotation } from "./account-sessions.ts";
import { abuseAlarm } from "./abuse.ts";
import { readProfileOrNull } from "./accounts.ts";
import { ensureOtelSchema } from "./otel-storage.ts";
import { drainTenantWebhookOutbox } from "./cma-webhooks.ts";
import { adoptLegacyAutomationSchedules, fireCompatTimers } from "./compat.ts";
import { resolvePendingCosts } from "./ledger.ts";
import { ensureOpsAggregates } from "./ops.ts";
import { ensureAdmissionQueueSchema, runAdmissionQueueAlarm } from "./admission-queue.ts";
import { drainObsOutbox, ensureObsOutboxSchema } from "./obs-outbox.ts";
import { FREEBUFF_CONVERSION_JOB, TENANT_ABUSE_JOB, TENANT_ADMISSION_QUEUE_JOB, TENANT_OBS_OUTBOX_JOB, TENANT_OTEL_JOB, TENANT_ALARM_JOBS, TENANT_COMPAT_TIMERS_JOB, TENANT_PENDING_COSTS_JOB, TENANT_REPO_DELETIONS_JOB, TENANT_REPO_TOKENS_SWEEP_JOB, TENANT_WEBHOOK_OUTBOX_JOB, type TenantAlarmJobId } from "./shared.ts";
import { drainPendingRepoLineageDeletions } from "./repos.ts";
import { isTenantBindingPending } from "../lib/transfer-window.ts";

/** Adds any missing columns to `table` in one `PRAGMA table_info`, returning the column names that were added. */
export function ensureColumns(
  sql: SqlStorage,
  table: string,
  columns: ReadonlyArray<readonly [name: string, definition: string]>,
): Set<string> {
  const existing = new Set(sql.exec<{ name: string }>(`PRAGMA table_info(${table})`).toArray().map((c) => c.name));
  const added = new Set<string>();
  for (const [name, definition] of columns) {
    if (!existing.has(name)) {
      sql.exec(`ALTER TABLE ${table} ADD COLUMN ${name} ${definition}`);
      added.add(name);
    }
  }
  return added;
}

/**
 * Where #1510's TenantDO kept the first API-key run (KV, `{ at, credential, runId }`) before it moved to
 * `tenant_profile.first_api_key_run_at`. An object that wrote it is migrated once, at its next start (`ensureSql`).
 */
export const LEGACY_FIRST_API_RUN_KV = "first_api_run";

/** A job that threw runs again this much later (or sooner, when a caller asked for it while it ran). */
export const TENANT_JOB_RETRY_MS = 60_000;

export function ensureMemberMirror(sql: SqlStorage): void {
  sql.exec(`CREATE TABLE IF NOT EXISTS team_members (
    account_id TEXT PRIMARY KEY, role TEXT NOT NULL, rev INTEGER NOT NULL,
    key_id TEXT, key_sealed TEXT, updated_at INTEGER NOT NULL)`);
}

// The console directory also records ops reads. It has its own schema (including team_members).
export function ensureOpsAudit(sql: SqlStorage): void {
  sql.exec(`
      CREATE TABLE IF NOT EXISTS ops_audit (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        at INTEGER NOT NULL,
        actor TEXT NOT NULL,
        action TEXT NOT NULL,
        field TEXT NOT NULL,
        old_value TEXT,
        new_value TEXT,
        reason TEXT
      );
    `);
}

export function ensureSql(t: Tenant): void {
  if (t.schemaReady) return;
  t.ctx.storage.sql.exec(`
      CREATE TABLE IF NOT EXISTS tenant_profile (
        id INTEGER PRIMARY KEY CHECK (id = 1),
        tenant_id TEXT NOT NULL,
        name TEXT NOT NULL,
        tier TEXT NOT NULL DEFAULT 'pro',
        balance_usd REAL NOT NULL DEFAULT 0,
        monthly_cap_usd REAL NOT NULL DEFAULT 1000,
        concurrency_limit INTEGER NOT NULL DEFAULT 250,
        rate_limit_rpm INTEGER NOT NULL DEFAULT 6000,
        created_at INTEGER NOT NULL
      );
      CREATE TABLE IF NOT EXISTS api_keys (
        id TEXT PRIMARY KEY,
        name TEXT NOT NULL DEFAULT 'default',
        prefix TEXT NOT NULL,
        key_hash TEXT NOT NULL UNIQUE,
        scopes_json TEXT NOT NULL DEFAULT '["*"]',
        created_at INTEGER NOT NULL,
        last_used_at INTEGER
      );
      CREATE INDEX IF NOT EXISTS idx_api_keys_hash ON api_keys(key_hash);
      CREATE TABLE IF NOT EXISTS provider_keys (
        provider TEXT PRIMARY KEY,
        sealed_api_key TEXT NOT NULL,
        base_url TEXT,
        updated_at INTEGER NOT NULL
      );
      CREATE TABLE IF NOT EXISTS credit_ledger (
        id TEXT PRIMARY KEY,
        ref_id TEXT NOT NULL UNIQUE,
        amount_usd REAL NOT NULL,
        kind TEXT NOT NULL,
        note TEXT,
        created_at INTEGER NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_credit_ledger_kind_created ON credit_ledger(kind, created_at);
      CREATE TABLE IF NOT EXISTS stripe_checkout_orders (
        request_id TEXT NOT NULL,
        live INTEGER NOT NULL,
        order_id TEXT NOT NULL UNIQUE,
        credit_micros INTEGER NOT NULL,
        billing_url TEXT NOT NULL,
        created_at INTEGER NOT NULL,
        PRIMARY KEY (request_id, live)
      );
      CREATE TABLE IF NOT EXISTS stripe_credit_reversals (
        ref_id TEXT PRIMARY KEY,
        payment_intent TEXT NOT NULL,
        amount_cents INTEGER NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_stripe_reversal_payment ON stripe_credit_reversals(payment_intent);
      CREATE TABLE IF NOT EXISTS agent_actors_daily (
        day TEXT NOT NULL,
        agent_id TEXT NOT NULL,
        actor TEXT NOT NULL,
        PRIMARY KEY (day, agent_id, actor)
      );
      CREATE TABLE IF NOT EXISTS usage_daily (
        day TEXT NOT NULL,
        model TEXT NOT NULL,
        runs_count INTEGER NOT NULL DEFAULT 0,
        input_tokens INTEGER NOT NULL DEFAULT 0,
        output_tokens INTEGER NOT NULL DEFAULT 0,
        cache_read_tokens INTEGER NOT NULL DEFAULT 0,
        vm_ms INTEGER NOT NULL DEFAULT 0,
        agent_ms INTEGER NOT NULL DEFAULT 0,
        cost_usd REAL NOT NULL DEFAULT 0,
        PRIMARY KEY (day, model)
      );
      CREATE TABLE IF NOT EXISTS definitions (
        slug TEXT PRIMARY KEY,
        config_json TEXT NOT NULL,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL
      );
      CREATE TABLE IF NOT EXISTS compat_docs (
        namespace TEXT NOT NULL,
        id TEXT NOT NULL,
        parent TEXT,
        doc_json TEXT NOT NULL,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL,
        PRIMARY KEY (namespace, id)
      );
      CREATE INDEX IF NOT EXISTS compat_docs_by_created ON compat_docs (namespace, created_at, id);
      CREATE INDEX IF NOT EXISTS compat_docs_by_parent ON compat_docs (namespace, parent, created_at, id);
      CREATE TABLE IF NOT EXISTS compat_timers (
        namespace TEXT NOT NULL,
        id TEXT NOT NULL,
        due_at INTEGER NOT NULL,
        PRIMARY KEY (namespace, id)
      );
      CREATE INDEX IF NOT EXISTS compat_timers_by_due ON compat_timers (due_at);
      CREATE TABLE IF NOT EXISTS skills (
        slug TEXT PRIMARY KEY,
        name TEXT NOT NULL,
        description TEXT NOT NULL,
        tags_json TEXT NOT NULL DEFAULT '[]',
        version INTEGER NOT NULL DEFAULT 1,
        content_hash TEXT NOT NULL,
        markdown TEXT NOT NULL,
        files_json TEXT NOT NULL DEFAULT '{}',
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL
      );
      CREATE TABLE IF NOT EXISTS agents_index (
        id TEXT PRIMARY KEY,
        agent_key TEXT NOT NULL UNIQUE,
        token_hash TEXT NOT NULL UNIQUE,
        sealed_token TEXT NOT NULL,
        model TEXT NOT NULL,
        model_revision INTEGER NOT NULL DEFAULT 0,
        repo_id TEXT,
        branch TEXT NOT NULL DEFAULT 'refs/heads/main',
        definition_slug TEXT,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL
      );
      CREATE TABLE IF NOT EXISTS agent_run_failures (
        run_id TEXT PRIMARY KEY,
        agent_id TEXT NOT NULL,
        at INTEGER NOT NULL,
        error_code TEXT
      );
      CREATE INDEX IF NOT EXISTS idx_agent_run_failures_at ON agent_run_failures(at);
      CREATE INDEX IF NOT EXISTS idx_agents_token ON agents_index(token_hash);
      CREATE TABLE IF NOT EXISTS repos (
        id TEXT PRIMARY KEY,
        name TEXT NOT NULL,
        lineage TEXT NOT NULL,
        default_ref TEXT NOT NULL DEFAULT 'refs/heads/main',
        commit_hash TEXT NOT NULL DEFAULT '',
        created_at INTEGER NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_repos_lineage ON repos(lineage);
      CREATE TABLE IF NOT EXISTS repo_tokens (
        id TEXT PRIMARY KEY,
        repo_id TEXT NOT NULL,
        token_hash TEXT NOT NULL UNIQUE,
        mode TEXT NOT NULL CHECK (mode IN ('read', 'write')),
        label TEXT,
        created_by_key_id TEXT,
        created_at INTEGER NOT NULL,
        expires_at INTEGER NOT NULL,
        revoked_at INTEGER,
        last_used_at INTEGER
      );
      CREATE INDEX IF NOT EXISTS idx_repo_tokens_hash ON repo_tokens(token_hash);
      CREATE INDEX IF NOT EXISTS idx_repo_tokens_repo_active ON repo_tokens(repo_id, revoked_at, expires_at);
      CREATE INDEX IF NOT EXISTS idx_repo_tokens_expires ON repo_tokens(expires_at);
      CREATE TABLE IF NOT EXISTS webhooks (
        id TEXT PRIMARY KEY,
        url TEXT NOT NULL,
        events_json TEXT NOT NULL DEFAULT '["*"]',
        sealed_secret TEXT NOT NULL,
        enabled INTEGER NOT NULL DEFAULT 1,
        created_at INTEGER NOT NULL
      );
      CREATE TABLE IF NOT EXISTS channels (
        id TEXT PRIMARY KEY,
        kind TEXT NOT NULL,
        name TEXT NOT NULL,
        definition_slug TEXT,
        agent_config_json TEXT NOT NULL DEFAULT '{}',
        outbound_url TEXT,
        sealed_secret TEXT,
        created_at INTEGER NOT NULL
      );
      CREATE TABLE IF NOT EXISTS channel_deliveries (
        delivery_key TEXT PRIMARY KEY,
        channel_id TEXT NOT NULL,
        created_at INTEGER NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_channel_deliveries_created ON channel_deliveries(created_at);
      -- New tenants store leases and credit receipts under their single lookup key.
      -- Keep existing tables in place, including receipts for past settlements.
      CREATE TABLE IF NOT EXISTS active_leases (
        run_id TEXT PRIMARY KEY,
        agent_id TEXT NOT NULL,
        acquired_at INTEGER NOT NULL,
        expires_at INTEGER NOT NULL
      ) WITHOUT ROWID;
      CREATE TABLE IF NOT EXISTS browser_session_leases (
        agent_id TEXT NOT NULL,
        session_id TEXT NOT NULL,
        opened_at INTEGER NOT NULL,
        expires_at INTEGER NOT NULL,
        PRIMARY KEY (agent_id, session_id)
      );
      CREATE TABLE IF NOT EXISTS rate_buckets (
        bucket_key TEXT PRIMARY KEY,
        tokens REAL NOT NULL,
        updated_at INTEGER NOT NULL
      );
      CREATE TABLE IF NOT EXISTS scoped_provider_keys (
        scope TEXT NOT NULL,
        provider TEXT NOT NULL,
        sealed_api_key TEXT NOT NULL,
        base_url TEXT,
        updated_at INTEGER NOT NULL,
        model_aliases_json TEXT,
        sealed_headers_json TEXT,
        api_style TEXT,
        PRIMARY KEY (scope, provider)
      );
      CREATE TABLE IF NOT EXISTS starter_credit (
        id INTEGER PRIMARY KEY CHECK (id = 1),
        granted_usd REAL NOT NULL DEFAULT 0,
        used_usd REAL NOT NULL DEFAULT 0,
        allowed_model TEXT NOT NULL DEFAULT '${STARTER_CREDIT_MODEL}',
        note TEXT NOT NULL DEFAULT '',
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL
      );
      CREATE TABLE IF NOT EXISTS starter_credit_refs (
        ref_id TEXT PRIMARY KEY,
        kind TEXT NOT NULL,
        amount_usd REAL NOT NULL,
        created_at INTEGER NOT NULL
      ) WITHOUT ROWID;
      CREATE TABLE IF NOT EXISTS infra_credit (
        id INTEGER PRIMARY KEY CHECK (id = 1),
        granted_usd REAL NOT NULL DEFAULT 0,
        used_usd REAL NOT NULL DEFAULT 0,
        note TEXT,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL
      );
      CREATE TABLE IF NOT EXISTS infra_credit_refs (
        ref_id TEXT PRIMARY KEY,
        kind TEXT NOT NULL,
        amount_usd REAL NOT NULL,
        created_at INTEGER NOT NULL
      ) WITHOUT ROWID;
      CREATE TABLE IF NOT EXISTS tenant_kv (
        k TEXT PRIMARY KEY,
        v TEXT NOT NULL
      );
    `);
  const sql = t.ctx.storage.sql;
  // V2-L12: keep only the latest delivery on each existing endpoint.
  ensureColumns(sql, "api_keys", [["account_id", "TEXT"], ["created_by_account_id", "TEXT"]]);
  // The directory also runs ensureSql (e.g. on an alarm). Its team_members has a different primary key.
  if (sql.exec("SELECT 1 FROM tenant_profile LIMIT 1").toArray().length) ensureMemberMirror(sql);
  ensureColumns(sql, "webhooks", [
    ["schema_version", "TEXT NOT NULL DEFAULT 'v2'"],
    ["last_delivery_json", "TEXT"],
    ["last_delivery_at", "INTEGER"],
    ["last_success_at", "INTEGER"],
    ["consecutive_failures", "INTEGER NOT NULL DEFAULT 0"],
  ]);
  cmaWebhooks.ensureCmaWebhookSchema(sql);
  ensureOtelSchema(sql);
  // `headerSealState` of each stored config (V2-L16): the key ids that sealed its MCP and webhook header values,
  // "plain" while any is plain, "" none. NULL: written by code from before sealing, not yet checked.
  ensureColumns(sql, "definitions", [
    ["headers_sealed_by", "TEXT"], ["v3_id", "TEXT"], ["v3_name", "TEXT"], ["v3_inline_session", "TEXT"],
  ]);
  // Adapter channels (2026-12-01). Legacy rows keep these null. agent_id: a channel that answers as an existing
  // agent (2026-12-02, #1388).
  ensureColumns(sql, "channels", [
    ["headers_sealed_by", "TEXT"],
    ["webhook_settings_json", "TEXT"],
    ["adapter", "TEXT"],
    ["adapter_json", "TEXT"],
    ["sealed_credentials", "TEXT"],
    ["sealed_webhook_secret", "TEXT"],
    ["status", "TEXT"],
    ["status_reason", "TEXT"],
    ["agent_id", "TEXT"],
  ]);
  ensureColumns(sql, "provider_keys", [
    ["model_aliases_json", "TEXT"],
    ["sealed_headers_json", "TEXT"],
    ["api_style", "TEXT"],
    ["model_specs_json", "TEXT"],
  ]);
  ensureColumns(sql, "scoped_provider_keys", [["model_specs_json", "TEXT"]]);
  // The agent (`owner_agent_id`) or swarm (`owner_swarm_id`) a repo was provisioned for: its deletion deletes the
  // repo when nothing else uses it. Repos without an owner are never deleted automatically.
  ensureColumns(sql, "repos", [
    ["owner_agent_id", "TEXT"],
    ["owner_swarm_id", "TEXT"],
  ]);
  // A repo row removed with its agent or swarm, its lineage not yet deleted (a retried step or alarm sweep finishes it).
  sql.exec(`CREATE TABLE IF NOT EXISTS repo_lineage_deletions (
      lineage TEXT PRIMARY KEY, repo_id TEXT NOT NULL, agent_id TEXT NOT NULL, created_at INTEGER NOT NULL
    )`);
  ensureColumns(sql, "repo_lineage_deletions", [["swarm_id", "TEXT"]]);
  sql.exec(`CREATE TABLE IF NOT EXISTS runs_index (
    title TEXT,
    run_id TEXT PRIMARY KEY, agent_id TEXT NOT NULL, agent_key TEXT NOT NULL DEFAULT '',
    experiment_id TEXT, experiment_arm TEXT,
    status TEXT NOT NULL, started_at INTEGER NOT NULL, ended_at INTEGER, duration_ms INTEGER,
    model TEXT NOT NULL DEFAULT '', definition_slug TEXT NOT NULL DEFAULT '', config_hash TEXT NOT NULL DEFAULT '',
    billing_mode TEXT NOT NULL DEFAULT '', error_code TEXT, provider_error TEXT, error_layer TEXT NOT NULL DEFAULT '', error_category TEXT NOT NULL DEFAULT '', cost_usd REAL NOT NULL DEFAULT 0,
    input_tokens INTEGER NOT NULL DEFAULT 0, output_tokens INTEGER NOT NULL DEFAULT 0,
    cache_read_tokens INTEGER NOT NULL DEFAULT 0, cache_write_tokens INTEGER NOT NULL DEFAULT 0,
    vm_ms INTEGER NOT NULL DEFAULT 0, agent_ms INTEGER NOT NULL DEFAULT 0, first_token_ms INTEGER, first_tool_ms INTEGER,
    tool_call_count INTEGER NOT NULL DEFAULT 0, tool_error_count INTEGER NOT NULL DEFAULT 0,
    handoff_json TEXT, failed_tools_json TEXT NOT NULL DEFAULT '[]',
    files_changed_count INTEGER NOT NULL DEFAULT 0, last_seq INTEGER NOT NULL DEFAULT 0, updated_at INTEGER NOT NULL
  ) WITHOUT ROWID`);
  ensureColumns(sql, "runs_index", [
    ["title", "TEXT"],
    ["handoff_json", "TEXT"],
    ["failed_tools_json", "TEXT NOT NULL DEFAULT '[]'"],
    ["error_layer", "TEXT NOT NULL DEFAULT ''"],
    ["error_category", "TEXT NOT NULL DEFAULT ''"],
    ["actor", "TEXT NOT NULL DEFAULT ''"], ["user_id", "TEXT NOT NULL DEFAULT ''"],
    ["goal_hits_json", "TEXT NOT NULL DEFAULT '[]'"],
    ["experiment_id", "TEXT"], ["experiment_arm", "TEXT"],
  ]);
  sql.exec(`CREATE INDEX IF NOT EXISTS idx_runs_index_experiment ON runs_index(experiment_id, experiment_arm, duration_ms)
    WHERE experiment_id IS NOT NULL`);
  sql.exec("CREATE INDEX IF NOT EXISTS idx_runs_index_started ON runs_index (started_at DESC, run_id DESC)");
  ensureUsersSchema(sql);
  ensureGoalsSchema(sql);
  sql.exec("CREATE INDEX IF NOT EXISTS idx_runs_index_actor ON runs_index(actor, started_at DESC, run_id DESC) WHERE actor != ''");
  sql.exec("CREATE INDEX IF NOT EXISTS idx_runs_index_user ON runs_index(user_id, started_at DESC, run_id DESC) WHERE user_id != ''");
  sql.exec("CREATE INDEX IF NOT EXISTS idx_v3_handoff ON runs_index(started_at DESC, run_id DESC) WHERE handoff_json IS NOT NULL");
  // An input can still be open after a newer run has been cancelled. Ordinary runs never enter this index.
  sql.exec("CREATE INDEX IF NOT EXISTS idx_v3_input ON runs_index(agent_id) WHERE status='input_required'");
  sql.exec("CREATE TABLE IF NOT EXISTS workflow_agents (agent_id TEXT PRIMARY KEY, marked_at INTEGER NOT NULL)");
  ensureColumns(sql, "workflow_agents", [["v3_mark", "TEXT"]]);
  ensureColumns(sql, "agents_index", [
    ["model_revision", "INTEGER NOT NULL DEFAULT 0"],
    ["key_scope", "TEXT"],
    ["features_json", "TEXT"],
    ["last_run_id", "TEXT"],
    ["last_run_status", "TEXT"],
    ["last_run_at", "INTEGER"],
    ["last_run_error_code", "TEXT"],
    ["last_run_provider_error", "TEXT"],
    ["last_run_seq", "INTEGER NOT NULL DEFAULT 0"],
    ["agent_key_lc", "TEXT"],
    ["v3_agent_id", "TEXT"], ["v3_slug", "TEXT"], ["v3_name", "TEXT"],
    ["v3_deleting", "INTEGER"],
    ["v3_handoff_tools", "TEXT"], ["v3_revision", "INTEGER"], ["v3_system", "INTEGER"], ["v3_request_hash", "TEXT"], ["v3_pending", "INTEGER"],
  ]);
  ensureIdentities(t);
  ensureAgentKeyFolded(t);
  // V2-L13: start attributing new settlements at table creation. Old usage remains unattributed.
  if (!sql.exec("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'usage_agent_daily'").toArray().length) {
    t.ctx.storage.transactionSync(() => {
      sql.exec(`CREATE TABLE IF NOT EXISTS usage_agent_daily (
          day TEXT NOT NULL, agent_id TEXT NOT NULL, model TEXT NOT NULL,
          runs_count INTEGER NOT NULL DEFAULT 0, own_key_runs INTEGER NOT NULL DEFAULT 0,
          input_tokens INTEGER NOT NULL DEFAULT 0, output_tokens INTEGER NOT NULL DEFAULT 0,
          cache_read_tokens INTEGER NOT NULL DEFAULT 0, vm_ms INTEGER NOT NULL DEFAULT 0,
          agent_ms INTEGER NOT NULL DEFAULT 0, cost_usd REAL NOT NULL DEFAULT 0,
          PRIMARY KEY (day, agent_id, model)
        )`);
      sql.exec("INSERT OR IGNORE INTO tenant_kv (k, v) VALUES ('usage_by_agent_since', ?1)", String(Date.now()));
    });
  }
  // V2-L17: GET /v2/usage?agent= reads one agent's days through this index. Outside the block above so a table from
  // before it gets it too: built once, one written row per existing row. Then one written row when a settlement
  // starts a row and one when pruning removes it. A revert must keep readUsageByAgent's `GROUP BY +agent_id`.
  sql.exec("CREATE INDEX IF NOT EXISTS idx_usage_agent_daily_agent_day ON usage_agent_daily (agent_id, day)");
  ensureColumns(sql, "usage_daily", [
    ["cache_read_tokens", "INTEGER NOT NULL DEFAULT 0"],
    ["own_key_runs", "INTEGER NOT NULL DEFAULT 0"],
    ["agent_ms", "INTEGER NOT NULL DEFAULT 0"],
  ]);
  // Internal billing (2026-12-01): existing tenants stay prepaid until an operator marks them.
  // Browser billing (2026-12-02): null is the default cap (BROWSER_TENANT_SESSION_LIMIT_DEFAULT).
  // Get started (2026-12-02, V2-L20): first_api_key_run_at/credential (no backfill) and setup_state ('skipped' | 'done').
  ensureColumns(sql, "tenant_profile", [
    ["default_model", "TEXT"],
    ["billing_mode", "TEXT NOT NULL DEFAULT 'prepaid'"],
    ["hard_monthly_cap", "INTEGER NOT NULL DEFAULT 0"],
    ["limits_updated_at", "INTEGER"],
    ["browser_session_limit", "INTEGER"],
    ["first_api_key_run_at", "INTEGER"],
    ["first_api_key_run_credential", "TEXT"],
    ["setup_state", "TEXT"],
  ]);
  // An object that ran #1510's code alone kept the mark in KV: move it into the column once (the column wins when
  // both are set; an object runs one code version at a time and never goes back, so nothing writes the KV again).
  // `kv?`: SQLite-backed objects always have it; some unit-test storages don't.
  const legacyMark = t.ctx.storage.kv?.get<{ at?: unknown; credential?: unknown }>(LEGACY_FIRST_API_RUN_KV);
  if (legacyMark) {
    if (typeof legacyMark.at === "number" && Number.isFinite(legacyMark.at)) {
      const credential = legacyMark.credential === "api_key" || legacyMark.credential === "agent_token" ? legacyMark.credential : null;
      sql.exec(
        `UPDATE tenant_profile SET first_api_key_run_at = ?1, first_api_key_run_credential = ?2
           WHERE id = 1 AND first_api_key_run_at IS NULL`, legacyMark.at, credential,
      );
    }
    t.ctx.storage.kv.delete(LEGACY_FIRST_API_RUN_KV);
  }
  // #1445: a facade timer whose handler threw is retried at `retry_at`; its `due_at` (the occurrence) stays.
  ensureColumns(sql, "compat_timers", [["retry_at", "INTEGER"]]);
  ensureColumns(sql, "credit_ledger", [["cost_source", "TEXT"]]);
  adoptLegacyAutomationSchedules(t);
  ensureOpsAudit(sql);
  sql.exec(`
      CREATE TABLE IF NOT EXISTS funding_alerts (
        key TEXT PRIMARY KEY,
        last_at INTEGER NOT NULL
      );
      CREATE TABLE IF NOT EXISTS tenant_webhook_deliveries (
        id TEXT PRIMARY KEY,
        message_json TEXT NOT NULL,
        next_attempt_at INTEGER NOT NULL,
        attempts INTEGER NOT NULL DEFAULT 0,
        required INTEGER NOT NULL DEFAULT 0,
        created_at INTEGER NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_tenant_webhook_deliveries_due ON tenant_webhook_deliveries(next_attempt_at);
    `);
  ensureOpsAggregates(t);
  sql.exec(`CREATE TABLE IF NOT EXISTS admission_events (
    id INTEGER PRIMARY KEY AUTOINCREMENT, at INTEGER NOT NULL, kind TEXT NOT NULL,
    error_code TEXT, agent_id TEXT, run_id TEXT, limit_value INTEGER, observed_value INTEGER,
    wait_ms INTEGER, origin TEXT NOT NULL DEFAULT 'api', detail TEXT,
    entry_kind TEXT, queue_position INTEGER, retry_after_ms INTEGER, actor TEXT
  );
  CREATE INDEX IF NOT EXISTS idx_admission_events_at ON admission_events (at DESC, id DESC);
  CREATE UNIQUE INDEX IF NOT EXISTS idx_admission_expired_run ON admission_events(run_id) WHERE kind = 'queue_expired';`);
  ensureColumns(sql, "admission_events", [
    ["entry_kind", "TEXT"], ["queue_position", "INTEGER"], ["retry_after_ms", "INTEGER"], ["actor", "TEXT"],
  ]);
  ensureAdmissionQueueSchema(sql);
  ensureSlotLedger(sql);
  ensureObsOutboxSchema(sql);
  t.schemaReady = true;
  if (t.runningJobs.size === 0 && typeof t.ctx.storage.getAlarm === "function") {
    t.ctx.waitUntil(t.alarmJobs.start().catch((error: unknown) => {
      console.error("tenant alarm jobs: re-arm on start failed", error);
    }));
  }
}

/**
 * V2-L27: `agent_key_lc` is the key lowercased (foldAgentKey), with its own index, so `GET /v2/agents?prefix=`
 * matches keys ignoring case through an index range instead of a scan. Both agents_index inserts set it; no
 * statement changes `agent_key`. Rows with no folded key are filled at every start, through the index (a start with
 * none reads no rows): the first start on this code fills every row (two rows written per agent, once), and a start
 * after a rollback fills the rows the older code inserted without it. Folding runs in JavaScript, not SQLite's
 * lower() (ASCII only), so a backfilled row folds as a newly inserted one does.
 */
export function ensureAgentKeyFolded(t: Tenant): void {
  const sql = t.ctx.storage.sql;
  sql.exec("CREATE INDEX IF NOT EXISTS idx_agents_key_lc ON agents_index(agent_key_lc)");
  const unfolded = sql.exec<{ id: string; agent_key: string }>(
    "SELECT id, agent_key FROM agents_index WHERE agent_key_lc IS NULL",
  ).toArray();
  if (!unfolded.length) return;
  t.ctx.storage.transactionSync(() => {
    for (const row of unfolded) {
      sql.exec("UPDATE agents_index SET agent_key_lc = ?1 WHERE id = ?2", foldAgentKey(row.agent_key), row.id);
    }
  });
}

/**
 * True when this object never held a tenant (no tenant_profile table). It only reads sqlite_master, so credential
 * checks addressed to a made-up tenant id (forged API keys and agent tokens on any route) return without creating
 * the schema. A real tenant's object has the table, and its checks still run ensureSql and its migrations.
 */
export function neverInitialized(t: Tenant): boolean {
  if (t.schemaReady) return false;
  return t.ctx.storage.sql
    .exec(`SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'tenant_profile' LIMIT 1`)
    .toArray().length === 0;
}

/**
 * Run job `id` no later than `at`. An earlier due time wins; a job running now takes the request into the time it
 * reschedules itself to, so a request made while it runs is never lost.
 */
export async function scheduleJob(t: Tenant, id:TenantAlarmJobId, at:number): Promise<void> {
  if(t.runningJobs.has(id)) {
    const asked=t.runningJobs.get(id);
    t.runningJobs.set(id,asked==null?at:Math.min(asked,at));
    return;
  }
  const due=t.alarmJobs.dueAt(id);
  if(due!==undefined && due<=at) {
    // Repair a lost platform alarm if an earlier pushSync succeeded before setAlarm threw.
    await t.alarmJobs.rearm();
    return;
  }
  await t.alarmJobs.push({id,fn:id,time:at,retry:"retry"});
}

/** Make every TenantDO job due now, as the shared alarm ran them all before (test fixtures drive the alarm by hand). */
export async function makeAlarmJobsDue(t: Tenant): Promise<void> {
  for(const id of TENANT_ALARM_JOBS) await t.alarmJobs.push({id,fn:id,time:Date.now(),retry:"retry"});
}

export async function alarm(t: Tenant): Promise<void> {
  t.alarmJobs.noteAlarmFired();
  // An alarm set by hand before the jobs existed (the release before 2026-12-02) finds no job rows: run both once,
  // as that alarm did; each reschedules itself if it has more to do.
  if(t.alarmJobs.list().length===0 && readProfileOrNull(t)) {
    for(const id of TENANT_ALARM_JOBS) t.alarmJobs.pushSync({id,fn:id,time:Date.now(),retry:"retry"});
  }
  await t.alarmJobs.runDue((job)=>runAlarmJob(t, job));
}

export async function runAlarmJob(t: Tenant, job:AlarmJob): Promise<AlarmJobOutcome> {
  if (job.id === TEAM_SYNC_JOB || job.id === INVITE_EMAIL_JOB) {
    const at = job.id === TEAM_SYNC_JOB
      ? await replayTeamSync(t)
      : await (await import("./team-invite-email.ts")).runInviteEmailJob(t);
    return at === null ? undefined : { rescheduleAt: at };
  }
  if (job.fn === END_SESSIONS_JOB) return retryAccountSessionsEnd(t, job.payload as SessionRotation);
  if (job.id === FREEBUFF_CONVERSION_JOB) {
    const { runFreebuffConversions } = await import("../freebuff-conversions.ts");
    const at = await runFreebuffConversions(t.ctx.storage.sql, t.env);
    return at === null ? undefined : { rescheduleAt: at };
  }
  const id=job.id as TenantAlarmJobId;
  t.runningJobs.set(id,null);
  let next:number|null;
  try {
    if(id===TENANT_ABUSE_JOB) next=await abuseAlarm(t);
    else if (id === AUTO_TOP_UP_JOB) next = await t.autoTopUp.run();
    else if(id===TENANT_PENDING_COSTS_JOB) next=await resolvePendingCosts(t);
    else if(id===TENANT_COMPAT_TIMERS_JOB) next=await fireCompatTimers(t);
    else if(id===TENANT_OTEL_JOB) next=(await import("./otel.ts")).startTraceDrain(t);
    else if(id===TENANT_WEBHOOK_OUTBOX_JOB) next=await drainTenantWebhookOutbox(t);
    else if(id===TENANT_ADMISSION_QUEUE_JOB) next=await runAdmissionQueueAlarm(t);
    else if(id===TENANT_OBS_OUTBOX_JOB) next=await drainObsOutbox(t);
    else if(id===TENANT_REPO_TOKENS_SWEEP_JOB) next=neverInitialized(t)||!readProfileOrNull(t)?null:(await import("./repo-tokens.ts")).sweepExpiredRepoTokens(t);
    else if(id===TENANT_REPO_DELETIONS_JOB) next=neverInitialized(t)||!readProfileOrNull(t)?null:await drainPendingRepoLineageDeletions(t);
    else {
      console.error(JSON.stringify({ event: "tenant_alarm_job_unknown", jobId: job.id, fn: job.fn }));
      next=null;
    }
  } catch(error) {
    if (isTenantBindingPending(error)) throw error;
    const event=id===TENANT_PENDING_COSTS_JOB?"pending_cost_resolve_failed":id===TENANT_COMPAT_TIMERS_JOB?"compat_timers_failed":"tenant_alarm_job_failed";
    console.error(JSON.stringify({ event, jobId: job.id, error: error instanceof Error ? error.message : String(error) }));
    next=Date.now()+TENANT_JOB_RETRY_MS;
  }
  const asked=t.runningJobs.get(id) ?? null;
  t.runningJobs.delete(id);
  const at=next===null?asked:asked===null?next:Math.min(next,asked);
  return at===null?undefined:{rescheduleAt:at};
}
