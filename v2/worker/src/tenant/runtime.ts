// TenantDO schema (ensureSql) and alarm jobs.
// Moved verbatim from the TenantDO class: each function takes the instance as `t` (see ./context.ts).
import type { Tenant } from "./context.ts";
import { AUTO_TOP_UP_JOB } from "../auto-top-up.ts";
import * as cmaWebhooks from "../compat/anthropic/webhook-store.ts";
import { STARTER_CREDIT_MODEL } from "../starter-credit.ts";
import { foldAgentKey } from "../lib/agent-key-prefix.ts";
import type { AlarmJob, AlarmJobOutcome } from "../lib/alarm-jobs.ts";
import { TENANT_ABUSE_JOB, TENANT_ALARM_JOBS, TENANT_COMPAT_TIMERS_JOB, TENANT_PENDING_COSTS_JOB, type TenantAlarmJobId } from "./shared.ts";

/**
 * Where #1510's TenantDO kept the first API-key run (KV, `{ at, credential, runId }`) before it moved to
 * `tenant_profile.first_api_key_run_at`. An object that wrote it is migrated once, at its next start (`ensureSql`).
 */
export const LEGACY_FIRST_API_RUN_KV = "first_api_run";

/** A job that threw runs again this much later (or sooner, when a caller asked for it while it ran). */
export const TENANT_JOB_RETRY_MS = 60_000;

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
      CREATE TABLE IF NOT EXISTS active_leases (
        run_id TEXT PRIMARY KEY,
        agent_id TEXT NOT NULL,
        acquired_at INTEGER NOT NULL,
        expires_at INTEGER NOT NULL
      );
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
      );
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
      );
      CREATE TABLE IF NOT EXISTS tenant_kv (
        k TEXT PRIMARY KEY,
        v TEXT NOT NULL
      );
    `);
  // V2-L12: keep only the latest delivery on each existing endpoint.
  const webhookColumns = t.ctx.storage.sql.exec<{ name: string }>("PRAGMA table_info(webhooks)").toArray();
  for (const [column, type] of [
    ["last_delivery_json", "TEXT"],
    ["last_delivery_at", "INTEGER"],
    ["last_success_at", "INTEGER"],
    ["consecutive_failures", "INTEGER NOT NULL DEFAULT 0"],
  ]) {
    if (!webhookColumns.some(({ name }) => name === column)) {
      t.ctx.storage.sql.exec(`ALTER TABLE webhooks ADD COLUMN ${column} ${type}`);
    }
  }
  cmaWebhooks.ensureCmaWebhookSchema(t.ctx.storage.sql);
  // `headerSealState` of each stored config (V2-L16): the key ids that sealed its MCP and webhook header values,
  // "plain" while any is plain, "" none. NULL: written by code from before sealing, not yet checked.
  const definitionColumns = t.ctx.storage.sql.exec<{ name: string }>("PRAGMA table_info(definitions)").toArray();
  if (!definitionColumns.some(({ name }) => name === "headers_sealed_by")) {
    t.ctx.storage.sql.exec("ALTER TABLE definitions ADD COLUMN headers_sealed_by TEXT");
  }
  const channelColumns = t.ctx.storage.sql.exec<{ name: string }>("PRAGMA table_info(channels)").toArray();
  if (!channelColumns.some(({ name }) => name === "headers_sealed_by")) {
    t.ctx.storage.sql.exec("ALTER TABLE channels ADD COLUMN headers_sealed_by TEXT");
  }
  if (!channelColumns.some(({ name }) => name === "webhook_settings_json")) {
    t.ctx.storage.sql.exec("ALTER TABLE channels ADD COLUMN webhook_settings_json TEXT");
  }
  // Adapter channels (2026-12-01). Legacy rows keep these null. agent_id: a channel that answers as an existing
  // agent (2026-12-02, #1388).
  for (const column of ["adapter", "adapter_json", "sealed_credentials", "sealed_webhook_secret", "status", "status_reason", "agent_id"]) {
    if (!channelColumns.some(({ name }) => name === column)) {
      t.ctx.storage.sql.exec(`ALTER TABLE channels ADD COLUMN ${column} TEXT`);
    }
  }
  const providerColumns = t.ctx.storage.sql.exec<{ name: string }>("PRAGMA table_info(provider_keys)").toArray();
  if (!providerColumns.some(({ name }) => name === "model_aliases_json")) {
    t.ctx.storage.sql.exec("ALTER TABLE provider_keys ADD COLUMN model_aliases_json TEXT");
  }
  if (!providerColumns.some(({ name }) => name === "sealed_headers_json")) {
    t.ctx.storage.sql.exec("ALTER TABLE provider_keys ADD COLUMN sealed_headers_json TEXT");
  }
  if (!providerColumns.some(({ name }) => name === "api_style")) {
    t.ctx.storage.sql.exec("ALTER TABLE provider_keys ADD COLUMN api_style TEXT");
  }
  if (!providerColumns.some(({ name }) => name === "model_specs_json")) {
    t.ctx.storage.sql.exec("ALTER TABLE provider_keys ADD COLUMN model_specs_json TEXT");
  }
  const scopedColumns = t.ctx.storage.sql.exec<{ name: string }>("PRAGMA table_info(scoped_provider_keys)").toArray();
  if (!scopedColumns.some(({ name }) => name === "model_specs_json")) {
    t.ctx.storage.sql.exec("ALTER TABLE scoped_provider_keys ADD COLUMN model_specs_json TEXT");
  }
  // The agent a repo was provisioned for (`createRepo({ forAgent })`): its deletion deletes the repo when nothing else
  // uses it. Repos from before the column, and repos a caller created, have none and are never deleted with an agent.
  const repoColumns = t.ctx.storage.sql.exec<{ name: string }>("PRAGMA table_info(repos)").toArray();
  if (!repoColumns.some(({ name }) => name === "owner_agent_id")) {
    t.ctx.storage.sql.exec("ALTER TABLE repos ADD COLUMN owner_agent_id TEXT");
  }
  // A repo row removed with its agent, its lineage not yet deleted (a retried step finishes it).
  t.ctx.storage.sql.exec(`CREATE TABLE IF NOT EXISTS repo_lineage_deletions (
      lineage TEXT PRIMARY KEY, repo_id TEXT NOT NULL, agent_id TEXT NOT NULL, created_at INTEGER NOT NULL
    )`);
  const agentColumns = t.ctx.storage.sql.exec<{ name: string }>("PRAGMA table_info(agents_index)").toArray();
  if (!agentColumns.some(({ name }) => name === "model_revision")) {
    t.ctx.storage.sql.exec("ALTER TABLE agents_index ADD COLUMN model_revision INTEGER NOT NULL DEFAULT 0");
  }
  if (!agentColumns.some(({ name }) => name === "key_scope")) {
    t.ctx.storage.sql.exec("ALTER TABLE agents_index ADD COLUMN key_scope TEXT");
  }
  if (!agentColumns.some(({ name }) => name === "features_json")) {
    t.ctx.storage.sql.exec("ALTER TABLE agents_index ADD COLUMN features_json TEXT");
  }
  for (const [column, type] of [
    ["last_run_id", "TEXT"], ["last_run_status", "TEXT"], ["last_run_at", "INTEGER"],
    ["last_run_error_code", "TEXT"], ["last_run_provider_error", "TEXT"], ["last_run_seq", "INTEGER NOT NULL DEFAULT 0"],
  ]) {
    if (!agentColumns.some(({ name }) => name === column)) {
      t.ctx.storage.sql.exec(`ALTER TABLE agents_index ADD COLUMN ${column} ${type}`);
    }
  }
  t.ensureAgentKeyFolded(agentColumns.some(({ name }) => name === "agent_key_lc"));
  // V2-L13: start attributing new settlements at table creation. Old usage remains unattributed.
  const sql = t.ctx.storage.sql;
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
  const usageColumns = t.ctx.storage.sql.exec<{ name: string }>("PRAGMA table_info(usage_daily)").toArray();
  if (!usageColumns.some(({ name }) => name === "cache_read_tokens")) {
    t.ctx.storage.sql.exec("ALTER TABLE usage_daily ADD COLUMN cache_read_tokens INTEGER NOT NULL DEFAULT 0");
  }
  if (!usageColumns.some(({ name }) => name === "own_key_runs")) {
    t.ctx.storage.sql.exec("ALTER TABLE usage_daily ADD COLUMN own_key_runs INTEGER NOT NULL DEFAULT 0");
  }
  if (!usageColumns.some(({ name }) => name === "agent_ms")) {
    t.ctx.storage.sql.exec("ALTER TABLE usage_daily ADD COLUMN agent_ms INTEGER NOT NULL DEFAULT 0");
  }
  const profileColumns = t.ctx.storage.sql.exec<{ name: string }>("PRAGMA table_info(tenant_profile)").toArray();
  if (!profileColumns.some(({ name }) => name === "default_model")) {
    t.ctx.storage.sql.exec("ALTER TABLE tenant_profile ADD COLUMN default_model TEXT");
  }
  // Internal billing (2026-12-01): existing tenants stay prepaid until an operator marks them.
  if (!profileColumns.some(({ name }) => name === "billing_mode")) {
    t.ctx.storage.sql.exec("ALTER TABLE tenant_profile ADD COLUMN billing_mode TEXT NOT NULL DEFAULT 'prepaid'");
  }
  if (!profileColumns.some(({ name }) => name === "hard_monthly_cap")) {
    t.ctx.storage.sql.exec("ALTER TABLE tenant_profile ADD COLUMN hard_monthly_cap INTEGER NOT NULL DEFAULT 0");
  }
  if (!profileColumns.some(({ name }) => name === "limits_updated_at")) {
    t.ctx.storage.sql.exec("ALTER TABLE tenant_profile ADD COLUMN limits_updated_at INTEGER");
  }
  // #1445: a facade timer whose handler threw is retried at `retry_at`; its `due_at` (the occurrence) stays.
  const timerColumns = t.ctx.storage.sql.exec<{ name: string }>("PRAGMA table_info(compat_timers)").toArray();
  if (!timerColumns.some(({ name }) => name === "retry_at")) {
    t.ctx.storage.sql.exec("ALTER TABLE compat_timers ADD COLUMN retry_at INTEGER");
  }
  t.adoptLegacyAutomationSchedules();
  // Browser billing (2026-12-02): null is the default cap (BROWSER_TENANT_SESSION_LIMIT_DEFAULT).
  if (!profileColumns.some(({ name }) => name === "browser_session_limit")) {
    t.ctx.storage.sql.exec("ALTER TABLE tenant_profile ADD COLUMN browser_session_limit INTEGER");
  }
  // Get started (2026-12-02, V2-L20): when a run was first started with an API key or agent token. No backfill.
  if (!profileColumns.some(({ name }) => name === "first_api_key_run_at")) {
    t.ctx.storage.sql.exec("ALTER TABLE tenant_profile ADD COLUMN first_api_key_run_at INTEGER");
  }
  // Which credential that first run used ('api_key' or 'agent_token'), for the ops new-customer alert.
  if (!profileColumns.some(({ name }) => name === "first_api_key_run_credential")) {
    t.ctx.storage.sql.exec("ALTER TABLE tenant_profile ADD COLUMN first_api_key_run_credential TEXT");
  }
  // An object that ran #1510's code alone kept the mark in KV: move it into the column once (the column wins when
  // both are set; an object runs one code version at a time and never goes back, so nothing writes the KV again).
  // `kv?`: SQLite-backed objects always have it; some unit-test storages don't.
  const legacyMark = t.ctx.storage.kv?.get<{ at?: unknown; credential?: unknown }>(LEGACY_FIRST_API_RUN_KV);
  if (legacyMark) {
    if (typeof legacyMark.at === "number" && Number.isFinite(legacyMark.at)) {
      const credential = legacyMark.credential === "api_key" || legacyMark.credential === "agent_token" ? legacyMark.credential : null;
      t.ctx.storage.sql.exec(
        `UPDATE tenant_profile SET first_api_key_run_at = ?1, first_api_key_run_credential = ?2
           WHERE id = 1 AND first_api_key_run_at IS NULL`, legacyMark.at, credential,
      );
    }
    t.ctx.storage.kv.delete(LEGACY_FIRST_API_RUN_KV);
  }
  // Get started (2026-12-02, V2-L20): 'skipped' or 'done' (PATCH /v2/settings), null before or once cleared.
  if (!profileColumns.some(({ name }) => name === "setup_state")) {
    t.ctx.storage.sql.exec("ALTER TABLE tenant_profile ADD COLUMN setup_state TEXT");
  }
  t.ctx.storage.sql.exec(`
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
      CREATE TABLE IF NOT EXISTS funding_alerts (
        key TEXT PRIMARY KEY,
        last_at INTEGER NOT NULL
      );
    `);
  t.ensureOpsAggregates();
  t.schemaReady = true;
}

/**
 * V2-L27: `agent_key_lc` is the key lowercased (foldAgentKey), with its own index, so `GET /v2/agents?prefix=`
 * matches keys ignoring case through an index range instead of a scan. Both agents_index inserts set it; no
 * statement changes `agent_key`. Rows with no folded key are filled at every start, through the index (a start with
 * none reads no rows): the first start on this code fills every row (two rows written per agent, once), and a start
 * after a rollback fills the rows the older code inserted without it. Folding runs in JavaScript, not SQLite's
 * lower() (ASCII only), so a backfilled row folds as a newly inserted one does.
 */
export function ensureAgentKeyFolded(t: Tenant, hasColumn: boolean): void {
  const sql = t.ctx.storage.sql;
  if (!hasColumn) sql.exec("ALTER TABLE agents_index ADD COLUMN agent_key_lc TEXT");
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
  if(due!==undefined && due<=at) return;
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
  if(t.alarmJobs.list().length===0 && t.readProfileOrNull()) {
    for(const id of TENANT_ALARM_JOBS) t.alarmJobs.pushSync({id,fn:id,time:Date.now(),retry:"retry"});
  }
  await t.alarmJobs.runDue((job)=>t.runAlarmJob(job));
}

export async function runAlarmJob(t: Tenant, job:AlarmJob): Promise<AlarmJobOutcome> {
  const id=job.id as TenantAlarmJobId;
  t.runningJobs.set(id,null);
  let next:number|null;
  try {
    if(id===TENANT_ABUSE_JOB) next=await t.abuseAlarm();
    else if (id === AUTO_TOP_UP_JOB) next = await t.autoTopUp.run();
    else if(id===TENANT_PENDING_COSTS_JOB) next=await t.resolvePendingCosts();
    else if(id===TENANT_COMPAT_TIMERS_JOB) next=await t.fireCompatTimers();
    else {
      console.error(JSON.stringify({ event: "tenant_alarm_job_unknown", jobId: job.id, fn: job.fn }));
      next=null;
    }
  } catch(error) {
    const event=id===TENANT_PENDING_COSTS_JOB?"pending_cost_resolve_failed":id===TENANT_COMPAT_TIMERS_JOB?"compat_timers_failed":"tenant_alarm_job_failed";
    console.error(JSON.stringify({ event, jobId: job.id, error: error instanceof Error ? error.message : String(error) }));
    next=Date.now()+TENANT_JOB_RETRY_MS;
  }
  const asked=t.runningJobs.get(id) ?? null;
  t.runningJobs.delete(id);
  const at=next===null?asked:asked===null?next:Math.min(next,asked);
  return at===null?undefined:{rescheduleAt:at};
}
