import * as Clock from "effect/Clock";
import { ensureCmaWebhookSchema } from "../compat/anthropic/webhook-store.ts";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import { DoSqlite, SqlStorageError } from "../effect/do-sqlite.ts";
import { BadRequestError, isDomainError, toApiError } from "../effect/errors.ts";
import type { AlarmJob, AlarmJobOutcome, AlarmJobs } from "../lib/alarm-jobs.ts";
import type { VaultOAuthTokenResult } from "../compat/vault-oauth.ts";
import type { TenantAbuseControls } from "../abuse-controls.ts";
import { AUTO_TOP_UP_JOB, type AutoTopUp, type AutoTopUpAuth } from "../auto-top-up.ts";
import { makeAutoTopUp, resolvePendingCosts } from "./ledger.ts";
import { readProfileOrNull } from "./accounts.ts";
import { abuseAlarm } from "./abuse.ts";
import { STARTER_CREDIT_MODEL } from "../starter-credit.ts";
import { foldAgentKey } from "../lib/agent-key-prefix.ts";
import { ensureOpsAggregates } from "./ops.ts";
import { adoptLegacyAutomationSchedules, fireCompatTimers } from "./compat.ts";
import type { Env } from "../types.ts";
import type { TenantDO } from "../tenant-do.ts";

export type TenantArgs<F> = F extends (runtime: TenantState, ...args: infer Args) => unknown ? Args : never;

// Intra-object calls that originally dispatched on the DO still go through its methods.
type TenantRpc = Pick<TenantDO,
  "authorizeAndPrepareRun" | "compatGet" | "createChannel" | "deleteChannel" | "getMonthSpendUsd"
  | "getOpsSnapshot" | "getRepo" | "getSettings" | "listAgents" | "listProviders" | "patchSettings" | "settleUsage" | "verifyApiKey"
>;

export class TenantState {
  readonly #context;
  readonly #clock = Effect.runSync(Clock.clockWith(Effect.succeed));
  readonly ctx: DurableObjectState;
  readonly env: Env;
  readonly alarmJobs: AlarmJobs;
  readonly rpc: TenantRpc;
  // Operations that use rowsWritten, raw iteration, or a cursor within a transaction use the native cursor.
  readonly sql: SqlStorage;
  readonly autoTopUp: AutoTopUp;
  /** Jobs running in this isolate, with the earliest time a caller asked for while each ran. */
  readonly runningJobs = new Map<string, number | null>();
  readonly lastKeyTouchAt = new Map<string, number>();
  /** Vault OAuth refreshes running in this object, one per credential (`compat/vault-oauth.ts`). */
  readonly vaultOAuthInFlight = new Map<string, Promise<VaultOAuthTokenResult>>();
  schemaReady = false;
  textRunSchemaReady = false;
  voiceSchemaReady = false;
  consoleAccountsSchemaReady = false;
  scanLoginSchemaReady = false;
  firstApiKeyRunKnown = false;
  /** The abuse identity kind, once known, for a legacy console key (`recordFirstApiKeyRun`). */
  legacyKeyIdentityKind?: "self_serve" | "operator_made" | "operator";
  abuseState?: TenantAbuseControls;
  abuseInventoryStep?: ReturnType<typeof import("./abuse.ts").inventoryAbuseStorage>;
  channelMutation: Promise<unknown> = Promise.resolve();

  constructor(
    ctx: DurableObjectState,
    env: Env,
    alarmJobs: AlarmJobs,
    rpc: TenantRpc,
    canEnableCharges: (auth: AutoTopUpAuth) => boolean,
  ) {
    this.ctx = ctx;
    this.env = env;
    this.alarmJobs = alarmJobs;
    this.rpc = rpc;
    this.sql = ctx.storage.sql;
    this.#context = Effect.runSync(Effect.context<DoSqlite>().pipe(Effect.provide(DoSqlite.fromStorage(ctx.storage))));
    this.autoTopUp = makeAutoTopUp(this, canEnableCharges);
  }

  now(): number {
    return this.#clock.currentTimeMillisUnsafe();
  }

  runSync<A, E>(operation: Effect.Effect<A, E, DoSqlite>): A {
    const result = Effect.runSyncWith(this.#context)(Effect.result(operation));
    if (result._tag === "Success") return result.success;
    // Skew handlers distinguish native missing-table and missing-column errors.
    throw result.failure instanceof SqlStorageError ? result.failure.cause : result.failure;
  }

  exec(query: string, ...bindings: SqlStorageValue[]): ReadonlyArray<Record<string, SqlStorageValue>> {
    return this.runSync(Effect.flatMap(DoSqlite, (db) => db.exec(query, ...bindings)));
  }

  queryDecoded<A>(schema: Schema.ConstraintDecoder<A>, query: string, ...bindings: SqlStorageValue[]): ReadonlyArray<A> {
    return this.runSync(Effect.flatMap(DoSqlite, (db) => db.queryDecoded(schema, query, ...bindings)));
  }

  queryOne<A>(schema: Schema.ConstraintDecoder<A>, query: string, ...bindings: SqlStorageValue[]): A | undefined {
    return this.queryDecoded(schema, query, ...bindings)[0];
  }

  transactionSync<A>(operation: () => A & (A extends PromiseLike<unknown> ? never : unknown)): A {
    return this.runSync(Effect.flatMap(DoSqlite, (db) => db.transactionSync(operation)));
  }
}

function throwRpcError(error: unknown): never {
  if (isDomainError(error)) throw toApiError(error);
  throw error;
}

export async function runTenantRpc<A>(operation: () => Promise<A>): Promise<A> {
  try {
    return await operation();
  } catch (error) {
    throwRpcError(error);
  }
}

export function runTenantRpcSync<A>(operation: () => A): A {
  try {
    return operation();
  } catch (error) {
    throwRpcError(error);
  }
}

export function offsetPageOptions(options: { limit?: number; cursor?: string }): { limit: number; offset: number } {
  const limit = Math.min(200, Math.max(1, Math.floor(options.limit ?? 50)));
  const cursor = options.cursor;
  if (cursor === undefined || cursor === null || cursor === "") return { limit, offset: 0 };
  const trimmed = String(cursor).trim();
  const offset = /^\d+$/.test(trimmed) ? Number.parseInt(trimmed, 10) : NaN;
  if (!Number.isSafeInteger(offset) || offset < 0) {
    throw new BadRequestError({ code: "invalid_cursor", message: `Invalid pagination cursor '${cursor}'` });
  }
  return { limit, offset };
}

export function readOffsetPage<A>(
  runtime: TenantState,
  { limit, offset }: { limit: number; offset: number },
  source: { table: "agents_index" | "repos"; order: string; whereSql: string; bindings: SqlStorageValue[] },
  read: (query: string, ...bindings: SqlStorageValue[]) => A[],
): { rows: A[]; total: number; nextCursor?: string } {
  const { table, order, whereSql, bindings } = source;
  const { cnt } = runtime.sql.exec<{ cnt: number }>(`SELECT COUNT(*) AS cnt FROM ${table} ${whereSql}`, ...bindings).one();
  const total = Number(cnt ?? 0);
  const rows = read(
    `SELECT * FROM ${table} ${whereSql} ORDER BY ${order} LIMIT ?${bindings.length + 1} OFFSET ?${bindings.length + 2}`,
    ...bindings, limit, offset,
  );
  const nextOffset = offset + rows.length;
  return { rows, ...(nextOffset < total ? { nextCursor: String(nextOffset) } : {}), total };
}

/** Each job keeps its own due time on the shared DO alarm. */
export const TENANT_ABUSE_JOB = "tenant:abuse";
export const TENANT_PENDING_COSTS_JOB = "tenant:pending-costs";
export const TENANT_COMPAT_TIMERS_JOB = "tenant:compat-timers";
export const TENANT_ALARM_JOBS = [TENANT_ABUSE_JOB, TENANT_PENDING_COSTS_JOB, TENANT_COMPAT_TIMERS_JOB] as const;
export type TenantAlarmJobId = (typeof TENANT_ALARM_JOBS)[number] | typeof AUTO_TOP_UP_JOB;

const TENANT_JOB_RETRY_MS = 60_000;

/** An earlier due time wins, including requests made while the job runs. */
export async function scheduleJob(runtime: TenantState, id: TenantAlarmJobId, at: number): Promise<void> {
  if (runtime.runningJobs.has(id)) {
    const asked = runtime.runningJobs.get(id);
    runtime.runningJobs.set(id, Math.min(asked ?? at, at));
    return;
  }
  const due = runtime.alarmJobs.dueAt(id);
  if (due !== undefined && due <= at) return;
  await runtime.alarmJobs.push({ id, fn: id, time: at, retry: "retry" });
}

/** Test fixtures drive the shared alarm by hand. */
export async function makeAlarmJobsDue(runtime: TenantState): Promise<void> {
  for (const id of TENANT_ALARM_JOBS) {
    await runtime.alarmJobs.push({ id, fn: id, time: runtime.now(), retry: "retry" });
  }
}

export async function alarm(runtime: TenantState): Promise<void> {
  runtime.alarmJobs.noteAlarmFired();
  // Alarms scheduled before 2026-12-02 have no job rows. Run each legacy job once.
  if (runtime.alarmJobs.list().length === 0 && readProfileOrNull(runtime)) {
    for (const id of TENANT_ALARM_JOBS) {
      runtime.alarmJobs.pushSync({ id, fn: id, time: runtime.now(), retry: "retry" });
    }
  }
  await runtime.alarmJobs.runDue((job) => runAlarmJob(runtime, job));
}

async function runAlarmJob(runtime: TenantState, { id, fn }: AlarmJob): Promise<AlarmJobOutcome> {
  runtime.runningJobs.set(id, null);
  let next: number | null = null;
  try {
    switch (id) {
      case TENANT_ABUSE_JOB:
        next = await abuseAlarm(runtime);
        break;
      case AUTO_TOP_UP_JOB:
        next = await runtime.autoTopUp.run();
        break;
      case TENANT_PENDING_COSTS_JOB:
        next = await resolvePendingCosts(runtime);
        break;
      case TENANT_COMPAT_TIMERS_JOB:
        next = await fireCompatTimers(runtime);
        break;
      default:
        console.error(JSON.stringify({ event: "tenant_alarm_job_unknown", jobId: id, fn }));
    }
  } catch (error) {
    let event = "tenant_alarm_job_failed";
    if (id === TENANT_PENDING_COSTS_JOB) event = "pending_cost_resolve_failed";
    if (id === TENANT_COMPAT_TIMERS_JOB) event = "compat_timers_failed";
    console.error(JSON.stringify({ event, jobId: id, error: error instanceof Error ? error.message : String(error) }));
    next = runtime.now() + TENANT_JOB_RETRY_MS;
  }
  const asked = runtime.runningJobs.get(id) ?? null;
  runtime.runningJobs.delete(id);
  const at = next === null ? asked : Math.min(next, asked ?? next);
  if (at !== null) return { rescheduleAt: at };
}

/**
 * Where #1510's TenantDO kept the first API-key run (KV, `{ at, credential, runId }`) before it moved to
 * `tenant_profile.first_api_key_run_at`. An object that wrote it is migrated once, at its next start (`ensureSql`).
 */
const LEGACY_FIRST_API_RUN_KV = "first_api_run";

const ColumnName = Schema.Struct({ name: Schema.String });

function columnsOf(runtime: TenantState, table: string): Set<string> {
  return new Set(runtime.queryDecoded(ColumnName, `PRAGMA table_info(${table})`).map(({ name }) => name));
}

export function addMissingColumns(
  runtime: TenantState,
  table: string,
  columns: ReadonlyArray<readonly [string, string]>,
  existing: ReadonlySet<string> = columnsOf(runtime, table),
): void {
  for (const [name, type] of columns) {
    if (!existing.has(name)) runtime.exec(`ALTER TABLE ${table} ADD COLUMN ${name} ${type}`);
  }
}

export function ensureSql(runtime: TenantState): void {
  if (runtime.schemaReady) return;
  runtime.exec(`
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
  addMissingColumns(runtime, "webhooks", [
    ["last_delivery_json", "TEXT"],
    ["last_delivery_at", "INTEGER"],
    ["last_success_at", "INTEGER"],
    ["consecutive_failures", "INTEGER NOT NULL DEFAULT 0"],
  ]);
  ensureCmaWebhookSchema(runtime.sql);
  // `headerSealState` of each stored config (V2-L16): the key ids that sealed its MCP and webhook header values,
  // "plain" while any is plain, "" none. NULL: written by code from before sealing, not yet checked.
  addMissingColumns(runtime, "definitions", [["headers_sealed_by", "TEXT"]]);
  addMissingColumns(runtime, "channels", [
    ["headers_sealed_by", "TEXT"],
    ["webhook_settings_json", "TEXT"],
    // Adapter channels (2026-12-01). Legacy rows keep these null. agent_id: a channel that answers as an existing
    // agent (2026-12-02, #1388).
    ["adapter", "TEXT"],
    ["adapter_json", "TEXT"],
    ["sealed_credentials", "TEXT"],
    ["sealed_webhook_secret", "TEXT"],
    ["status", "TEXT"],
    ["status_reason", "TEXT"],
    ["agent_id", "TEXT"],
  ]);
  addMissingColumns(runtime, "provider_keys", [
    ["model_aliases_json", "TEXT"],
    ["sealed_headers_json", "TEXT"],
    ["api_style", "TEXT"],
    ["model_specs_json", "TEXT"],
  ]);
  addMissingColumns(runtime, "scoped_provider_keys", [["model_specs_json", "TEXT"]]);
  // The agent a repo was provisioned for (`createRepo({ forAgent })`): its deletion deletes the repo when nothing else
  // uses it. Repos from before the column, and repos a caller created, have none and are never deleted with an agent.
  addMissingColumns(runtime, "repos", [["owner_agent_id", "TEXT"]]);
  // A repo row removed with its agent, its lineage not yet deleted (a retried step finishes it).
  runtime.sql.exec(`CREATE TABLE IF NOT EXISTS repo_lineage_deletions (
    lineage TEXT PRIMARY KEY, repo_id TEXT NOT NULL, agent_id TEXT NOT NULL, created_at INTEGER NOT NULL
  )`);
  const agentColumns = columnsOf(runtime, "agents_index");
  addMissingColumns(runtime, "agents_index", [
    ["model_revision", "INTEGER NOT NULL DEFAULT 0"],
    ["key_scope", "TEXT"],
    ["features_json", "TEXT"],
    ["last_run_id", "TEXT"], ["last_run_status", "TEXT"], ["last_run_at", "INTEGER"],
    ["last_run_error_code", "TEXT"], ["last_run_provider_error", "TEXT"], ["last_run_seq", "INTEGER NOT NULL DEFAULT 0"],
  ], agentColumns);
  ensureAgentKeyFolded(runtime, agentColumns.has("agent_key_lc"));
  // V2-L13: start attributing new settlements at table creation. Old usage remains unattributed.
  const sql = runtime.sql;
  if (!sql.exec("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'usage_agent_daily'").toArray().length) {
    runtime.transactionSync(() => {
      sql.exec(`CREATE TABLE IF NOT EXISTS usage_agent_daily (
        day TEXT NOT NULL, agent_id TEXT NOT NULL, model TEXT NOT NULL,
        runs_count INTEGER NOT NULL DEFAULT 0, own_key_runs INTEGER NOT NULL DEFAULT 0,
        input_tokens INTEGER NOT NULL DEFAULT 0, output_tokens INTEGER NOT NULL DEFAULT 0,
        cache_read_tokens INTEGER NOT NULL DEFAULT 0, vm_ms INTEGER NOT NULL DEFAULT 0,
        agent_ms INTEGER NOT NULL DEFAULT 0, cost_usd REAL NOT NULL DEFAULT 0,
        PRIMARY KEY (day, agent_id, model)
      )`);
      sql.exec("INSERT OR IGNORE INTO tenant_kv (k, v) VALUES ('usage_by_agent_since', ?1)", String(runtime.now()));
    });
  }
  // V2-L17: GET /v2/usage?agent= reads one agent's days through this index. Outside the block above so a table from
  // before it gets it too: built once, one written row per existing row. Then one written row when a settlement
  // starts a row and one when pruning removes it. A revert must keep readUsageByAgent's `GROUP BY +agent_id`.
  sql.exec("CREATE INDEX IF NOT EXISTS idx_usage_agent_daily_agent_day ON usage_agent_daily (agent_id, day)");
  addMissingColumns(runtime, "usage_daily", [
    ["cache_read_tokens", "INTEGER NOT NULL DEFAULT 0"],
    ["own_key_runs", "INTEGER NOT NULL DEFAULT 0"],
    ["agent_ms", "INTEGER NOT NULL DEFAULT 0"],
  ]);
  const profileColumns = columnsOf(runtime, "tenant_profile");
  addMissingColumns(runtime, "tenant_profile", [
    ["default_model", "TEXT"],
    // Internal billing (2026-12-01): existing tenants stay prepaid until an operator marks them.
    ["billing_mode", "TEXT NOT NULL DEFAULT 'prepaid'"],
    ["hard_monthly_cap", "INTEGER NOT NULL DEFAULT 0"],
    ["limits_updated_at", "INTEGER"],
  ], profileColumns);
  // #1445: a facade timer whose handler threw is retried at `retry_at`; its `due_at` (the occurrence) stays.
  addMissingColumns(runtime, "compat_timers", [["retry_at", "INTEGER"]]);
  adoptLegacyAutomationSchedules(runtime);
  // Browser billing (2026-12-02): null is the default cap (BROWSER_TENANT_SESSION_LIMIT_DEFAULT).
  addMissingColumns(runtime, "tenant_profile", [["browser_session_limit", "INTEGER"]], profileColumns);
  addMissingColumns(runtime, "tenant_profile", [
    // Get started (2026-12-02, V2-L20): when a run was first started with an API key or agent token. No backfill.
    ["first_api_key_run_at", "INTEGER"],
    // Which credential that first run used ('api_key' or 'agent_token'), for the ops new-customer alert.
    ["first_api_key_run_credential", "TEXT"],
  ], profileColumns);
  // An object that ran #1510's code alone kept the mark in KV: move it into the column once (the column wins when
  // both are set; an object runs one code version at a time and never goes back, so nothing writes the KV again).
  // `kv?`: SQLite-backed objects always have it; some unit-test storages don't.
  const legacyMark = runtime.ctx.storage.kv?.get<{ at?: unknown; credential?: unknown }>(LEGACY_FIRST_API_RUN_KV);
  if (legacyMark) {
    if (typeof legacyMark.at === "number" && Number.isFinite(legacyMark.at)) {
      const credential = legacyMark.credential === "api_key" || legacyMark.credential === "agent_token" ? legacyMark.credential : null;
      runtime.exec(
        `UPDATE tenant_profile SET first_api_key_run_at = ?1, first_api_key_run_credential = ?2
         WHERE id = 1 AND first_api_key_run_at IS NULL`, legacyMark.at, credential,
      );
    }
    runtime.ctx.storage.kv.delete(LEGACY_FIRST_API_RUN_KV);
  }
  // Get started (2026-12-02, V2-L20): 'skipped' or 'done' (PATCH /v2/settings), null before or once cleared.
  addMissingColumns(runtime, "tenant_profile", [["setup_state", "TEXT"]], profileColumns);
  runtime.exec(`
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
  ensureOpsAggregates(runtime);
  runtime.schemaReady = true;
}

/**
 * V2-L27: `agent_key_lc` is the key lowercased (foldAgentKey), with its own index, so `GET /v2/agents?prefix=`
 * matches keys ignoring case through an index range instead of a scan. Both agents_index inserts set it; no
 * statement changes `agent_key`. Rows with no folded key are filled at every start, through the index (a start with
 * none reads no rows): the first start on this code fills every row (two rows written per agent, once), and a start
 * after a rollback fills the rows the older code inserted without it. Folding runs in JavaScript, not SQLite's
 * lower() (ASCII only), so a backfilled row folds as a newly inserted one does.
 */
function ensureAgentKeyFolded(runtime: TenantState, hasColumn: boolean): void {
  const sql = runtime.sql;
  if (!hasColumn) sql.exec("ALTER TABLE agents_index ADD COLUMN agent_key_lc TEXT");
  sql.exec("CREATE INDEX IF NOT EXISTS idx_agents_key_lc ON agents_index(agent_key_lc)");
  const unfolded = sql.exec<{ id: string; agent_key: string }>(
    "SELECT id, agent_key FROM agents_index WHERE agent_key_lc IS NULL",
  ).toArray();
  if (!unfolded.length) return;
  runtime.transactionSync(() => {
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
export function neverInitialized(runtime: TenantState): boolean {
  if (runtime.schemaReady) return false;
  return runtime.exec(`SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'tenant_profile' LIMIT 1`).length === 0;
}
