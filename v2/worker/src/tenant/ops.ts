import * as Schema from "effect/Schema";
import { type TenantState, ensureSql, neverInitialized } from "./runtime.ts";
import { type TenantProfile, type BillingMode, type OpsAuditEntry, type FirstApiRun, requireProfile, readProfileOrNull, readFirstApiRun, isScanLoginTenantId, ensureConsoleAccountTables } from "./accounts.ts";
import { extractAgentFeatureKeys, pruneExpiredLeases } from "./agents.ts";
import { readCreditLedger, readDailyUsage, readStarterCredit } from "./ledger.ts";
import { BadRequestError, ForbiddenError } from "../effect/errors.ts";

export interface OpsRegisteredTenant {
  tenantId: string;
  name: string | null;
  kind: "self_serve" | "operator_made" | "operator";
  signIn: "github" | "google" | "email" | null;
  email: string | null;
  login: string | null;
  signupSource?: { ref?: string; referrer?: string } | null;
  createdAt: number;
  updatedAt: number;
}

export interface TenantOpsSnapshot {
  starterCredit?: { grantedUsd: number; usedUsd: number; remainingUsd: number; allowedModel: string } | null;
  profile: TenantProfile;
  busyAgents: number;
  activeLeaseAgentIds: string[];
  totalAgents: number;
  configuredModels?: Array<{
    model: string;
    count: number;
  }>;
  featureCounts?: Record<string, number>;
  earliestUsageAt?: number | null;
  agentsRanCurrent?: number;
  agentsRanPrevious?: number;
  endUsersCurrent?: number;
  endUsersPrevious?: number;
  topAgentUsage?: Array<{
    agentId: string;
    agentKey: string;
    model: string;
    deleted: boolean;
    responses: number;
    activeDays: number;
    lastAt: number;
    endUsers: number;
  }>;
  agents: Array<{
    id: string;
    key: string;
    model: string;
    repoId: string | null;
    branch: string;
    definition: string | null;
    running: boolean;
    createdAt: number;
    updatedAt: number;
  }>;
  usageDaily: Array<{
    day: string;
    model: string;
    runsCount: number;
    ownKeyRuns?: number;
    inputTokens: number;
    outputTokens: number;
    vmMs: number;
    agentMs?: number;
    costUsd: number;
  }>;
  ledger: Array<{
    id: string;
    refId: string;
    amountUsd: number;
    kind: string;
    note: string | null;
    createdAt: number;
  }>;
  ledgerSummary: {
    purchasedUsd: number;
    grantedUsd: number;
    refundedUsd: number;
    usageUsd: number;
    firstTopupAt: number | null;
    stripePurchasesOnly?: true;
  };
  providers: string[];
  channels: Array<{ kind: string; name: string }>;
  counts: {
    apiKeys: number;
    definitions: number;
    repos: number;
    webhooks: number;
    channels: number;
  };
}

/** The window-dependent part of `TenantOpsSnapshot` (`TenantDO.opsWindowStats`). */
export type OpsWindowStats = Required<Pick<TenantOpsSnapshot,
  "agentsRanCurrent" | "agentsRanPrevious" | "endUsersCurrent" | "endUsersPrevious" | "topAgentUsage">>;

/**
 * The ops rollup RPC this code answers (`ops-rollup.ts`): 1 = `getOpsRollup`. The rollup Workflow asks
 * `opsRollupSupport()` first; an object still on code from before (deferred updates, up to a day) has no such method
 * and is read with the older `getOpsSnapshot`, once per window.
 */
export const OPS_ROLLUP_VERSION = 1;

/** One window the rollup captures, in the slot's clock (`parseAdminWindow(days, asOf)`). */
export interface OpsRollupWindow { days: number; currentFromMs: number; currentUntilMs: number; previousFromMs: number }

/** What `getOpsRollup` returns: the snapshot for its first window, the stats of every window, usage since a day. */
export interface OpsRollupCapture {
  snapshot: TenantOpsSnapshot;
  windows: Record<string, OpsWindowStats>;
}

/**
 * Pruning `usage` ledger rows is OFF by default: GET /v2/billing pages a tenant's whole ledger
 * regardless of age, so pruning would take old usage rows out of its history. Turn it on
 * once customer-visible history is served from the aggregates (or a retention is agreed); the
 * totals, per-agent counts and usage_daily never depend on a pruned row either way.
 */
const LEDGER_USAGE_PRUNE_ENABLED = false;

/** `usage` ledger rows older than this are pruned when LEDGER_USAGE_PRUNE_ENABLED; funding rows never are. */
const LEDGER_USAGE_RETENTION_MS = 90 * 86_400_000;

/** Rows one prune pass deletes; getOpsSnapshot runs one pass, so a backlog drains over ops loads. */
const LEDGER_PRUNE_BATCH_ROWS = 5_000;

/** Longest `lookbackDays` getOpsSnapshot accepts (730); daily aggregates past it are pruned. */
const OPS_DAILY_RETENTION_DAYS = 730;

const USAGE_AGENT_RETENTION_DAYS = 400;

function parseAgentUsageNote(note: string): { agentKey: string; agentId: string } | null {
  const match = /^Agent (.+) \(([^()]+)\)$/.exec(note);
  if (!match) return null;
  return { agentKey: match[1]!, agentId: match[2]! };
}

/**
 * Running aggregates for the ops snapshot, so /ops never scans credit_ledger on the hottest DO.
 *
 * `ledger_totals` (per kind: sum, first row time, row count) and `agent_usage_daily` (per day and
 * agent note: response rows, newest row time) are maintained by an AFTER INSERT trigger on
 * credit_ledger, so every writer, present and future, keeps them current without touching the
 * money path. Rows that predate the trigger are folded in once by `backfillOpsAggregates`
 * (rowid <= the cutoff recorded here); rows after it are the trigger's. Deleting a ledger row
 * never changes the totals, which is what lets `pruneUsageLedger` drop old usage rows.
 */
export function ensureOpsAggregates(runtime: TenantState): void {
  const sql = runtime.sql;
  runtime.exec(`
    CREATE TABLE IF NOT EXISTS ledger_totals (
      kind TEXT PRIMARY KEY,
      total_usd REAL NOT NULL DEFAULT 0,
      first_at INTEGER,
      row_count INTEGER NOT NULL DEFAULT 0
    );
    CREATE TABLE IF NOT EXISTS agent_usage_daily (
      day TEXT NOT NULL,
      note TEXT NOT NULL,
      responses INTEGER NOT NULL DEFAULT 0,
      last_at INTEGER NOT NULL,
      PRIMARY KEY (day, note)
    );
    CREATE TABLE IF NOT EXISTS ops_aggregate_state (
      k TEXT PRIMARY KEY,
      v TEXT NOT NULL
    );
    CREATE TRIGGER IF NOT EXISTS credit_ledger_ops_aggregates_ai AFTER INSERT ON credit_ledger BEGIN
      INSERT INTO ledger_totals (kind, total_usd, first_at, row_count)
        VALUES (NEW.kind, NEW.amount_usd, NEW.created_at, 1)
        ON CONFLICT(kind) DO UPDATE SET
          total_usd = total_usd + excluded.total_usd,
          first_at = MIN(first_at, excluded.first_at),
          row_count = row_count + 1;
      INSERT INTO agent_usage_daily (day, note, responses, last_at)
        SELECT strftime('%Y-%m-%d', NEW.created_at / 1000, 'unixepoch'), NEW.note, 1, NEW.created_at
        WHERE NEW.kind = 'usage' AND NEW.note LIKE 'Agent %(%)'
        ON CONFLICT(day, note) DO UPDATE SET
          responses = responses + 1,
          last_at = MAX(last_at, excluded.last_at);
    END;
  `);
  const state = sql.exec<{ v: string }>(`SELECT v FROM ops_aggregate_state WHERE k = 'backfill_cutoff_rowid'`).toArray();
  if (state.length === 0) {
    const maxRowid = Number(
      sql.exec<{ max_rowid: number | null }>(`SELECT MAX(rowid) AS max_rowid FROM credit_ledger`).one().max_rowid ?? 0,
    );
    sql.exec(`INSERT INTO ops_aggregate_state (k, v) VALUES ('backfill_cutoff_rowid', ?1)`, String(maxRowid));
  }
}

/** Folds the ledger rows that predate the aggregate trigger into the aggregates, once (a full scan, off the money path). */
function backfillOpsAggregates(runtime: TenantState): void {
  const sql = runtime.sql;
  const cutoffRow = sql
    .exec<{ v: string }>(`SELECT v FROM ops_aggregate_state WHERE k = 'backfill_cutoff_rowid'`)
    .toArray()[0];
  if (!cutoffRow) return;
  const cutoff = Number(cutoffRow.v);
  runtime.transactionSync(() => {
    if (cutoff > 0) {
      sql.exec(
        `INSERT INTO ledger_totals (kind, total_usd, first_at, row_count)
         SELECT kind, COALESCE(SUM(amount_usd), 0), MIN(created_at), COUNT(*) FROM credit_ledger
         WHERE rowid <= ?1 GROUP BY kind
         ON CONFLICT(kind) DO UPDATE SET
           total_usd = total_usd + excluded.total_usd,
           first_at = MIN(COALESCE(first_at, excluded.first_at), excluded.first_at),
           row_count = row_count + excluded.row_count`,
        cutoff,
      );
      sql.exec(
        `INSERT INTO agent_usage_daily (day, note, responses, last_at)
         SELECT strftime('%Y-%m-%d', created_at / 1000, 'unixepoch') AS day, note, COUNT(*), MAX(created_at)
         FROM credit_ledger
         WHERE rowid <= ?1 AND kind = 'usage' AND note LIKE 'Agent %(%)'
         GROUP BY day, note
         ON CONFLICT(day, note) DO UPDATE SET
           responses = responses + excluded.responses,
           last_at = MAX(last_at, excluded.last_at)`,
        cutoff,
      );
    }
    sql.exec(`DELETE FROM ops_aggregate_state WHERE k = 'backfill_cutoff_rowid'`);
  });
}

/**
 * Drops `usage` ledger rows older than LEDGER_USAGE_RETENTION_MS in one bounded batch, and
 * agent_actors_daily days past the longest ops lookback. The balance is `tenant_profile.balance_usd`,
 * kept per charge; the kind totals and per-agent counts live in the aggregates; usage_daily keeps the
 * per-day cost. A pruned row is needed by none of them. Funding rows (topup, purchase, grant, refund)
 * are never pruned: they are few and the ops ledger lists them. Settlement replays are deduplicated
 * on ref_id, so retention must outlast any retry window: 90 days does, by far.
 */
function pruneUsageLedger(runtime: TenantState, now: number): void {
  const sql = runtime.sql;
  if (LEDGER_USAGE_PRUNE_ENABLED) {
    const before = now - LEDGER_USAGE_RETENTION_MS;
    sql.exec(
      `DELETE FROM credit_ledger WHERE rowid IN (
         SELECT rowid FROM credit_ledger WHERE kind = 'usage' AND created_at < ?1 ORDER BY created_at ASC LIMIT ?2
       )`,
      before,
      LEDGER_PRUNE_BATCH_ROWS,
    );
  }
  const oldestDay = new Date(now - OPS_DAILY_RETENTION_DAYS * 86_400_000).toISOString().slice(0, 10);
  sql.exec(`DELETE FROM agent_actors_daily WHERE day < ?1`, oldestDay);
  sql.exec(`DELETE FROM agent_usage_daily WHERE day < ?1`, oldestDay);
  const oldestUsageDay = new Date(now - USAGE_AGENT_RETENTION_DAYS * 86_400_000).toISOString().slice(0, 10);
  sql.exec(`DELETE FROM usage_agent_daily WHERE day < ?1`, oldestUsageDay);
}

// ---- 11. Ops Registry & Per-Tenant Ops Snapshot ----

type OpsTenantRow = {
  tenant_id: string;
  name: string | null;
  kind: string;
  sign_in: string | null;
  email: string | null;
  login: string | null;
  signup_source_json: string | null;
  created_at: number;
  updated_at: number;
};

function parseSignupSource(raw: string | null): OpsRegisteredTenant["signupSource"] {
  if (!raw) return undefined;
  try {
    return JSON.parse(raw) as OpsRegisteredTenant["signupSource"];
  } catch {
    return null;
  }
}

export async function registerOpsTenant(runtime: TenantState, input: {
  tenantId: string;
  name?: string | null;
  kind?: "self_serve" | "operator_made" | "operator";
  signIn?: "github" | "google" | "email" | null;
  email?: string | null;
  login?: string | null;
  signupSource?: { ref?: string; referrer?: string } | null;
  createdAt?: number;
}): Promise<OpsRegisteredTenant> {
  ensureConsoleAccountTables(runtime);
  const now = runtime.now();
  const tenantId = input.tenantId.trim();
  if (!tenantId) {
    throw new BadRequestError({ code: "invalid_request", message: "`tenantId` is required" });
  }
  if (isScanLoginTenantId(tenantId)) {
    throw new ForbiddenError({ code: "forbidden", message: "Scan accounts cannot be registered in operations" });
  }
  const existing = runtime.sql.exec<OpsTenantRow>("SELECT * FROM ops_tenants WHERE tenant_id = ?1 LIMIT 1", tenantId).toArray()[0];

  const kind: OpsRegisteredTenant["kind"] =
    input.kind ??
    (existing?.kind === "operator" || existing?.kind === "operator_made" || existing?.kind === "self_serve"
      ? existing.kind
      : input.signIn
        ? "self_serve"
        : "operator_made");
  const name = input.name !== undefined ? input.name : (existing?.name ?? null);
  const signIn = input.signIn !== undefined
    ? input.signIn
    : ((existing?.sign_in as OpsRegisteredTenant["signIn"]) ?? null);
  const email = input.email !== undefined ? input.email : (existing?.email ?? null);
  const login = input.login !== undefined ? input.login : (existing?.login ?? null);
  const signupSourceJson =
    existing?.signup_source_json ??
    (input.signupSource !== undefined && input.signupSource !== null ? JSON.stringify(input.signupSource) : null);
  const createdAt = existing
    ? Math.min(Number(existing.created_at), input.createdAt ?? Number(existing.created_at))
    : (input.createdAt ?? now);

  runtime.sql.exec(
    `INSERT INTO ops_tenants (tenant_id, name, kind, sign_in, email, login, signup_source_json, created_at, updated_at)
     VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9)
     ON CONFLICT(tenant_id) DO UPDATE SET
       name = COALESCE(excluded.name, ops_tenants.name),
       kind = excluded.kind,
       sign_in = COALESCE(excluded.sign_in, ops_tenants.sign_in),
       email = COALESCE(excluded.email, ops_tenants.email),
       login = COALESCE(excluded.login, ops_tenants.login),
       signup_source_json = COALESCE(ops_tenants.signup_source_json, excluded.signup_source_json),
       created_at = MIN(ops_tenants.created_at, excluded.created_at),
       updated_at = excluded.updated_at`,
    tenantId,
    name,
    kind,
    signIn,
    email,
    login,
    signupSourceJson,
    createdAt,
    now,
  );

  const parsedSource = parseSignupSource(signupSourceJson);

  return {
    tenantId,
    name,
    kind,
    signIn,
    email,
    login,
    ...(parsedSource != null ? { signupSource: parsedSource } : {}),
    createdAt,
    updatedAt: now,
  };
}

export async function listOpsTenants(runtime: TenantState): Promise<OpsRegisteredTenant[]> {
  ensureConsoleAccountTables(runtime);
  const byId = new Map<string, OpsRegisteredTenant>();

  const registered = runtime.sql.exec<OpsTenantRow>("SELECT * FROM ops_tenants ORDER BY created_at DESC").toArray();
  for (const row of registered) {
    const kind: OpsRegisteredTenant["kind"] =
      row.kind === "operator" || row.kind === "operator_made" ? row.kind : "self_serve";
    const signIn: OpsRegisteredTenant["signIn"] =
      row.sign_in === "github" || row.sign_in === "google" || row.sign_in === "email" ? row.sign_in : null;
    const signupSource = parseSignupSource(row.signup_source_json);
    byId.set(row.tenant_id, {
      tenantId: row.tenant_id,
      name: row.name,
      kind,
      signIn,
      email: row.email,
      login: row.login,
      ...(signupSource !== undefined ? { signupSource } : {}),
      createdAt: Number(row.created_at),
      updatedAt: Number(row.updated_at),
    });
  }

  // Automatically include every console_accounts entry (including accounts created before ops_tenants existed)
  const consoleAccounts = runtime.sql
    .exec<{
      id: string;
      tenant_id: string;
      email: string | null;
      login: string | null;
      name: string | null;
      password_hash: string | null;
      created_at: number;
      updated_at: number;
    }>(`SELECT id, tenant_id, email, login, name, password_hash, created_at, updated_at FROM console_accounts ORDER BY created_at DESC`)
    .toArray();
  const identRows = runtime.sql
    .exec<{ account_id: string; identity_key: string }>(`SELECT account_id, identity_key FROM console_identities`)
    .toArray();
  const identByAccount = new Map<string, string[]>();
  for (const row of identRows) {
    const list = identByAccount.get(row.account_id) ?? [];
    list.push(row.identity_key);
    identByAccount.set(row.account_id, list);
  }

  for (const acct of consoleAccounts) {
    const keys = identByAccount.get(acct.id) ?? [];
    let inferredSignIn: OpsRegisteredTenant["signIn"] = null;
    if (keys.some((k) => k.startsWith("github:") || k.startsWith("github_login:"))) inferredSignIn = "github";
    else if (keys.some((k) => k.startsWith("google:"))) inferredSignIn = "google";
    else if (acct.password_hash || keys.some((k) => k.startsWith("email:"))) inferredSignIn = "email";

    const prev = byId.get(acct.tenant_id);
    const createdAt = Number(acct.created_at);
    const updatedAt = Number(acct.updated_at);
    byId.set(acct.tenant_id, {
      ...prev,
      tenantId: acct.tenant_id,
      name: prev?.name ?? acct.name,
      kind: prev?.kind ?? "self_serve",
      signIn: prev?.signIn ?? inferredSignIn,
      email: prev?.email ?? acct.email,
      login: prev?.login ?? acct.login,
      createdAt: prev ? Math.min(prev.createdAt, createdAt) : createdAt,
      updatedAt: prev ? Math.max(prev.updatedAt, updatedAt) : updatedAt,
    });
  }

  return [...byId.values()].sort((a, b) => b.createdAt - a.createdAt);
}

/** The ops rollup RPC this code answers (`OPS_ROLLUP_VERSION`); code from before has no such method. */
export async function opsRollupSupport(runtime: TenantState): Promise<{ version: number }> {
  return { version: OPS_ROLLUP_VERSION };
}

/**
 * One read for the ops rollup (`ops-rollup.ts`): `getOpsSnapshot` for the first window, the window stats of each
 * other window, and `usageDaily` only from `usageSinceDay` (the rollup keeps older days in D1).
 */
export async function getOpsRollup(runtime: TenantState, req: { lookbackDays: number; usageSinceDay: string; windows: OpsRollupWindow[] }): Promise<OpsRollupCapture | null> {
  const [first, ...rest] = req.windows;
  if (!first) throw new Error("getOpsRollup needs at least one window");
  const snapshot = await runtime.rpc.getOpsSnapshot(req.lookbackDays, first);
  if (!snapshot) return null;
  const windows: Record<string, OpsWindowStats> = {
    [String(first.days)]: {
      agentsRanCurrent: snapshot.agentsRanCurrent ?? 0,
      agentsRanPrevious: snapshot.agentsRanPrevious ?? 0,
      endUsersCurrent: snapshot.endUsersCurrent ?? 0,
      endUsersPrevious: snapshot.endUsersPrevious ?? 0,
      topAgentUsage: snapshot.topAgentUsage ?? [],
    },
  };
  for (const w of rest) windows[String(w.days)] = opsWindowStats(runtime, w.currentFromMs, w.currentUntilMs, w.previousFromMs);
  snapshot.usageDaily = snapshot.usageDaily.filter((row) => row.day >= req.usageSinceDay);
  return { snapshot, windows };
}

function readCount(runtime: TenantState, query: string, ...bindings: SqlStorageValue[]): number {
  return Number(runtime.sql.exec<{ cnt: number }>(query, ...bindings).one().cnt ?? 0);
}

export async function getOpsSnapshot(
  runtime: TenantState,
  lookbackDays = 400,
  opts?: { currentFromMs?: number; currentUntilMs?: number; previousFromMs?: number },
): Promise<TenantOpsSnapshot | null> {
  const profile = readProfileOrNull(runtime);
  if (!profile) return null;
  const now = runtime.now();
  pruneExpiredLeases(runtime, now);
  backfillOpsAggregates(runtime);
  pruneUsageLedger(runtime, now);

  const activeRows = runtime.sql
    .exec<{ agent_id: string }>(`SELECT DISTINCT agent_id FROM active_leases WHERE expires_at > ?1`, now)
    .toArray();
  const activeLeaseAgentIds = activeRows.map((r) => r.agent_id);
  const activeSet = new Set(activeLeaseAgentIds);

  const totalAgents = readCount(runtime, "SELECT COUNT(*) AS cnt FROM agents_index");
  const configuredModelRows = runtime.sql
    .exec<{ model: string; cnt: number }>(
      `SELECT model, COUNT(*) AS cnt FROM agents_index GROUP BY model ORDER BY cnt DESC`,
    )
    .toArray();

  // Aggregate agent features across all live agents via features_json, definitions, and repo_id
  const defFeatureMap = new Map<string, string[]>();
  const defRows = runtime.sql
    .exec<{ slug: string; config_json: string }>(`SELECT slug, config_json FROM definitions`)
    .toArray();
  for (const def of defRows) {
    try {
      const parsed = JSON.parse(def.config_json) as {
        builtins?: unknown;
        mcpServers?: unknown;
        tools?: unknown;
        repoId?: string | null;
      };
      defFeatureMap.set(def.slug, extractAgentFeatureKeys(parsed));
    } catch {
      // Ignore malformed definition JSON
    }
  }
  const featureGroups = runtime.sql
    .exec<{
      features_json: string | null;
      definition_slug: string | null;
      has_repo: number;
      cnt: number;
    }>(
      `SELECT features_json, definition_slug, CASE WHEN repo_id IS NOT NULL THEN 1 ELSE 0 END AS has_repo, COUNT(*) AS cnt
       FROM agents_index
       GROUP BY features_json, definition_slug, has_repo`,
    )
    .toArray();
  const featureCounts: Record<string, number> = {};
  for (const group of featureGroups) {
    const keys = new Set<string>();
    if (group.features_json) {
      try {
        const parsed = JSON.parse(group.features_json) as unknown;
        if (Array.isArray(parsed)) {
          for (const item of parsed) {
            if (typeof item === "string" && item.trim()) keys.add(item.trim());
          }
        }
      } catch {
        // Ignore malformed features_json
      }
    } else if (group.definition_slug && defFeatureMap.has(group.definition_slug)) {
      for (const key of defFeatureMap.get(group.definition_slug)!) {
        keys.add(key);
      }
    }
    if (group.has_repo) keys.add("workspace");
    const cnt = Number(group.cnt ?? 0);
    for (const key of keys) {
      featureCounts[key] = (featureCounts[key] ?? 0) + cnt;
    }
  }

  const agentRows = runtime.sql
    .exec<{
      id: string;
      agent_key: string;
      model: string;
      repo_id: string | null;
      branch: string;
      definition_slug: string | null;
      created_at: number;
      updated_at: number;
    }>(`SELECT id, agent_key, model, repo_id, branch, definition_slug, created_at, updated_at FROM agents_index ORDER BY updated_at DESC LIMIT 200`)
    .toArray();

  const clampedDays = Math.min(730, Math.max(1, Math.floor(lookbackDays)));
  const since = new Date(now - clampedDays * 86_400_000).toISOString().slice(0, 10);
  const usageRows = readDailyUsage(runtime.sql, since, "ownKeyRuns");

  // Keep usage and reserve grants from crowding out funding and refunds in the display.
  const ledger = readCreditLedger(runtime.sql, 500, true);
  const ledgerAgg = runtime.sql
    .exec<{
      kind: string;
      total: number;
      first_at: number | null;
    }>(`SELECT kind, total_usd AS total, first_at FROM ledger_totals`)
    .toArray();

  // Funding rows are retained forever and indexed by kind. Classify the complete funding
  // history separately from the display's 500 rows, without scanning high-volume usage.
  const funding = runtime.sql.exec<{
    purchased: number; adjustments: number; refunded: number; first_at: number | null;
  }>(`SELECT
    COALESCE(SUM(CASE WHEN kind IN ('topup', 'purchase') AND amount_usd > 0 AND ref_id GLOB 'stripe:*' THEN amount_usd ELSE 0 END), 0) AS purchased,
    COALESCE(SUM(CASE WHEN kind IN ('topup', 'purchase') AND amount_usd > 0 AND ref_id NOT GLOB 'stripe:*' THEN amount_usd ELSE 0 END), 0) AS adjustments,
    COALESCE(SUM(CASE WHEN kind = 'refund' AND amount_usd < 0 AND ref_id GLOB 'stripe:*' THEN -amount_usd ELSE 0 END), 0) AS refunded,
    MIN(CASE WHEN kind IN ('topup', 'purchase') AND amount_usd > 0 AND ref_id GLOB 'stripe:*' THEN created_at END) AS first_at
    FROM credit_ledger WHERE kind IN ('topup', 'purchase', 'refund')`).one();
  const purchasedUsd = Number(funding.purchased);
  let grantedUsd = Number(funding.adjustments);
  const refundedUsd = Number(funding.refunded);
  const firstTopupAt = funding.first_at === null ? null : Number(funding.first_at);
  let usageUsd = 0;
  let earliestUsageAt: number | null = null;
  for (const row of ledgerAgg) {
    if (row.kind === "grant") {
      grantedUsd += Number(row.total);
    } else if (row.kind === "usage") {
      usageUsd += Math.abs(Number(row.total));
      if (row.first_at !== null) {
        earliestUsageAt =
          earliestUsageAt === null ? Number(row.first_at) : Math.min(earliestUsageAt, Number(row.first_at));
      }
    }
  }

  // Per-agent response counts, active days, and distinct agents ran come from agent_usage_daily
  // (one row per day and agent note, kept by the credit_ledger trigger), by day like end users.
  const currentFromMs = opts?.currentFromMs ?? now - clampedDays * 86_400_000;
  const currentUntilMs = opts?.currentUntilMs ?? now + 86_400_000;
  const previousFromMs = opts?.previousFromMs ?? currentFromMs - (currentUntilMs - currentFromMs);
  const windowStats = opsWindowStats(runtime, currentFromMs, currentUntilMs, previousFromMs);

  const providerRows = runtime.sql
    .exec<{ provider: string }>(`SELECT provider FROM provider_keys ORDER BY provider ASC`)
    .toArray();
  const channels = runtime.sql.exec<{ kind: string; name: string }>(
    "SELECT kind, name FROM channels ORDER BY created_at DESC",
  ).toArray();

  const apiKeyCount = readCount(runtime, `SELECT COUNT(*) AS cnt FROM api_keys`);
  const defCount = readCount(runtime, `SELECT COUNT(*) AS cnt FROM definitions`);
  const repoCount = readCount(runtime, `SELECT COUNT(*) AS cnt FROM repos`);
  const webhookCount = readCount(runtime, `SELECT COUNT(*) AS cnt FROM webhooks`);

  return {
    profile,
    starterCredit: readStarterCredit(runtime),
    busyAgents: activeLeaseAgentIds.length,
    activeLeaseAgentIds,
    totalAgents,
    configuredModels: configuredModelRows.map((r) => ({ model: r.model, count: Number(r.cnt) })),
    featureCounts,
    earliestUsageAt,
    ...windowStats,
    agents: agentRows.map((r) => ({
      id: r.id,
      key: r.agent_key,
      model: r.model,
      repoId: r.repo_id,
      branch: r.branch,
      definition: r.definition_slug,
      running: activeSet.has(r.id),
      createdAt: Number(r.created_at),
      updatedAt: Number(r.updated_at),
    })),
    usageDaily: usageRows.map((u) => ({
      day: u.day,
      model: u.model,
      runsCount: Number(u.runsCount),
      ownKeyRuns: Number(u.ownKeyRuns ?? 0),
      inputTokens: Number(u.inputTokens),
      outputTokens: Number(u.outputTokens),
      vmMs: Number(u.vmMs),
      agentMs: Number(u.agentMs ?? 0),
      costUsd: Number(u.costUsd),
    })),
    ledger,
    ledgerSummary: {
      purchasedUsd,
      grantedUsd,
      refundedUsd,
      usageUsd,
      firstTopupAt,
      stripePurchasesOnly: true,
    },
    providers: providerRows.map((p) => p.provider),
    channels,
    counts: {
      apiKeys: apiKeyCount,
      definitions: defCount,
      repos: repoCount,
      webhooks: webhookCount,
      channels: channels.length,
    },
  };
}

/**
 * The ops figures that depend on a window: distinct agents that ran and end users (current and previous window),
 * and the top 50 agents by responses in the current window. `getOpsSnapshot` and `getOpsRollup` share it.
 */
function opsWindowStats(runtime: TenantState, currentFromMs: number, currentUntilMs: number, previousFromMs: number): OpsWindowStats {
  const curFromDay = new Date(currentFromMs).toISOString().slice(0, 10);
  const curUntilDay = new Date(Math.max(currentFromMs, currentUntilMs - 1)).toISOString().slice(0, 10);
  const prevFromDay = new Date(previousFromMs).toISOString().slice(0, 10);

  const agentsRanCurrent = readCount(runtime,
    `SELECT COUNT(DISTINCT note) AS cnt FROM agent_usage_daily WHERE day >= ?1 AND day <= ?2`, curFromDay, curUntilDay,
  );
  const agentsRanPrevious = readCount(runtime,
    `SELECT COUNT(DISTINCT note) AS cnt FROM agent_usage_daily WHERE day >= ?1 AND day < ?2`, prevFromDay, curFromDay,
  );
  const endUsersCurrent = readCount(runtime,
    `SELECT COUNT(DISTINCT actor) AS cnt FROM agent_actors_daily WHERE day >= ?1 AND day <= ?2`, curFromDay, curUntilDay,
  );
  const endUsersPrevious = readCount(runtime,
    `SELECT COUNT(DISTINCT actor) AS cnt FROM agent_actors_daily WHERE day >= ?1 AND day < ?2`, prevFromDay, curFromDay,
  );

  const rawTopAgentUsage = runtime.sql
    .exec<{
      note: string;
      responses: number;
      active_days: number;
      last_at: number;
    }>(
      `SELECT note,
              SUM(responses) AS responses,
              COUNT(*) AS active_days,
              MAX(last_at) AS last_at
       FROM agent_usage_daily
       WHERE day >= ?1 AND day <= ?2
       GROUP BY note
       ORDER BY responses DESC, last_at DESC
       LIMIT 50`,
      curFromDay,
      curUntilDay,
    )
    .toArray();

  const parsedTop = rawTopAgentUsage
    .map((row) => {
      const parsed = parseAgentUsageNote(row.note);
      if (!parsed) return null;
      return {
        ...parsed,
        responses: Number(row.responses),
        activeDays: Number(row.active_days),
        lastAt: Number(row.last_at),
      };
    })
    .filter((item): item is NonNullable<typeof item> => item !== null);

  const liveModelById = new Map<string, { model: string; key: string }>();
  const actorsByAgentId = new Map<string, number>();
  if (parsedTop.length > 0) {
    const ids = parsedTop.map((item) => item.agentId);
    const placeholders = ids.map((_, idx) => `?${idx + 1}`).join(", ");
    const liveRows = runtime.sql
      .exec<{ id: string; agent_key: string; model: string }>(
        `SELECT id, agent_key, model FROM agents_index WHERE id IN (${placeholders})`,
        ...ids,
      )
      .toArray();
    for (const r of liveRows) {
      liveModelById.set(r.id, { model: r.model, key: r.agent_key });
    }
    const actorRows = runtime.sql
      .exec<{ agent_id: string; cnt: number }>(
        `SELECT agent_id, COUNT(DISTINCT actor) AS cnt
         FROM agent_actors_daily
         WHERE day >= ?1 AND day <= ?2 AND agent_id IN (${ids.map((_, idx) => `?${idx + 3}`).join(", ")})
         GROUP BY agent_id`,
        curFromDay,
        curUntilDay,
        ...ids,
      )
      .toArray();
    for (const r of actorRows) {
      actorsByAgentId.set(r.agent_id, Number(r.cnt));
    }
  }

  const topAgentUsage = parsedTop.map((item) => {
    const live = liveModelById.get(item.agentId);
    return {
      agentId: item.agentId,
      agentKey: live?.key ?? item.agentKey,
      model: live?.model ?? "",
      deleted: !live,
      responses: item.responses,
      activeDays: item.activeDays,
      lastAt: item.lastAt,
      endUsers: actorsByAgentId.get(item.agentId) ?? 0,
    };
  });
  return { agentsRanCurrent, agentsRanPrevious, endUsersCurrent, endUsersPrevious, topAgentUsage };
}

/**
 * An operator change to billing, cap or limits, with an `ops_audit` row per changed field (who, when, old, new,
 * why) in the same transaction. Validation of what the change would refuse is the ops route's
 * (`capChangeEffect`); this only applies it.
 */
export async function updateTenantLimits(runtime: TenantState, input: {
  tier?: string;
  monthlyCapUsd?: number;
  concurrencyLimit?: number;
  rateLimitRpm?: number;
  name?: string;
  billingMode?: BillingMode;
  hardMonthlyCap?: boolean;
  /** Open Chromium sessions across the tenant's agents; `null` puts it back to the default. */
  browserSessionLimit?: number | null;
  audit?: { actor: string; reason?: string | null };
}): Promise<TenantProfile> {
  const profile = requireProfile(runtime);
  const nextTier = typeof input.tier === "string" && input.tier.trim() ? input.tier.trim().slice(0, 64) : profile.tier;
  const nextCap = input.monthlyCapUsd !== undefined && Number.isFinite(input.monthlyCapUsd) && input.monthlyCapUsd >= 0
    ? Number(input.monthlyCapUsd)
    : profile.monthlyCapUsd;
  const nextConcurrency = input.concurrencyLimit !== undefined && Number.isInteger(input.concurrencyLimit) && input.concurrencyLimit >= 1
    ? input.concurrencyLimit
    : profile.concurrencyLimit;
  const nextRpm = input.rateLimitRpm !== undefined && Number.isInteger(input.rateLimitRpm) && input.rateLimitRpm >= 1
    ? input.rateLimitRpm
    : profile.rateLimitRpm;
  const nextName = typeof input.name === "string" && input.name.trim() ? input.name.trim().slice(0, 120) : profile.name;
  const nextBilling: BillingMode = input.billingMode === "internal" || input.billingMode === "prepaid" ? input.billingMode : profile.billingMode;
  const nextHard = typeof input.hardMonthlyCap === "boolean" ? input.hardMonthlyCap : profile.hardMonthlyCap;
  const storedBrowserLimit = runtime.sql
    .exec<{ v: number | null }>(`SELECT browser_session_limit AS v FROM tenant_profile WHERE id = 1`).one().v;
  const nextBrowserLimit: number | null = input.browserSessionLimit === null
    ? null
    : input.browserSessionLimit !== undefined && Number.isInteger(input.browserSessionLimit) && input.browserSessionLimit >= 0
      ? input.browserSessionLimit
      : storedBrowserLimit;

  const auditRows = (
    [
      ["name", profile.name, nextName],
      ["tier", profile.tier, nextTier],
      ["monthly_cap_usd", profile.monthlyCapUsd, nextCap],
      ["concurrency_limit", profile.concurrencyLimit, nextConcurrency],
      ["rate_limit_rpm", profile.rateLimitRpm, nextRpm],
      ["billing_mode", profile.billingMode, nextBilling],
      ["hard_monthly_cap", profile.hardMonthlyCap, nextHard],
      ["browser_session_limit", storedBrowserLimit, nextBrowserLimit],
    ] as Array<[string, unknown, unknown]>
  ).filter(([, before, after]) => before !== after)
    .map(([field, oldValue, newValue]) => ({ field, oldValue, newValue }));
  if (!auditRows.length) return profile;
  const now = runtime.now();
  runtime.transactionSync(() => {
    runtime.sql.exec(
      `UPDATE tenant_profile
       SET name = ?1, tier = ?2, monthly_cap_usd = ?3, concurrency_limit = ?4, rate_limit_rpm = ?5,
           billing_mode = ?6, hard_monthly_cap = ?7, limits_updated_at = ?8, browser_session_limit = ?9
       WHERE id = 1`,
      nextName,
      nextTier,
      nextCap,
      nextConcurrency,
      nextRpm,
      nextBilling,
      nextHard ? 1 : 0,
      now,
      nextBrowserLimit,
    );
    if (nextCap === 0 && profile.monthlyCapUsd !== 0) runtime.autoTopUp.turnOff("cap_removed");
    recordOpsAuditSync(runtime, auditRows.map(change => ({ action: "update_limits", ...change })), input.audit?.actor ?? "system", input.audit?.reason ?? null, now);
  });
  console.info(JSON.stringify({
    event: "tenant_limits_updated", tenantId: profile.id, operator: input.audit?.actor ?? "system",
    changes: auditRows,
  }));
  return requireProfile(runtime);
}

/**
 * The new-customer alerts' dedupe (`new-customer-alerts.ts`): which of this account's once-ever events are due, each
 * claimed as it is returned so it is never reported twice. `signup` asks for the signup event (the caller decides
 * whether the signup is recent enough to report); the first API-key run is due once it was recorded. `dryRun`
 * answers what is due without claiming it (the alert destination is missing, so nothing will be sent).
 */
export async function claimNewCustomerAlerts(
  runtime: TenantState,
  input: { signup: boolean; now?: number; dryRun?: boolean },
): Promise<{ signup: boolean; firstApiRun: FirstApiRun | null }> {
  ensureSql(runtime);
  const profile = neverInitialized(runtime) ? null : readProfileOrNull(runtime);
  // Internal billing is an operator account: never a new customer.
  if (!profile || profile.billingMode === "internal") return { signup: false, firstApiRun: null };
  const now = input.now ?? runtime.now();
  const claimedEver = (key: string) => {
    const seen = runtime.ctx.storage.kv.get<number>(key);
    if (seen) return false;
    if (!input.dryRun) runtime.ctx.storage.kv.put(key, now);
    return true;
  };
  const signup = input.signup && claimedEver("new_customer_alert:signup");
  const mark = readFirstApiRun(runtime);
  const firstApiRun = mark && claimedEver("new_customer_alert:first_api_run") ? mark : null;
  return { signup, firstApiRun };
}

export function recordOpsAuditSync(
  runtime: TenantState,
  rows: Array<{ action: string; field: string; oldValue: unknown; newValue: unknown }>,
  actor: string,
  reason: string | null,
  at = runtime.now(),
): void {
  const text = (v: unknown) => v === null || v === undefined ? null : typeof v === "string" ? v : JSON.stringify(v);
  for (const row of rows) {
    runtime.sql.exec(
      `INSERT INTO ops_audit (at, actor, action, field, old_value, new_value, reason) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7)`,
      at, actor.slice(0, 200), row.action, row.field, text(row.oldValue), text(row.newValue), reason?.slice(0, 500) ?? null,
    );
  }
}

/**
 * An operator's read of this tenant's data (`ops-transcripts.ts`: one row per transcript page or summary), in the
 * same `ops_audit` table as changes. `detail` names what was read (agent, run, page), never its content.
 */
export async function recordOpsRead(runtime: TenantState, input: { action: string; field: string; detail: string; actor: string; reason: string }): Promise<{ at: number }> {
  ensureSql(runtime);
  requireProfile(runtime);
  const at = runtime.now();
  recordOpsAuditSync(runtime, [{ action: input.action, field: input.field, oldValue: null, newValue: input.detail.slice(0, 500) }],
    input.actor, input.reason, at);
  return { at };
}

const OpsAuditRow = Schema.Struct({
  id: Schema.Number,
  at: Schema.Number,
  actor: Schema.String,
  action: Schema.String,
  field: Schema.String,
  oldValue: Schema.NullOr(Schema.String),
  newValue: Schema.NullOr(Schema.String),
  reason: Schema.NullOr(Schema.String),
});

/** The newest operator changes to (and reads of) this tenant's billing, cap, limits, credit and transcripts. */
export async function listOpsAudit(runtime: TenantState, limit = 50): Promise<OpsAuditEntry[]> {
  ensureSql(runtime);
  return [...runtime.queryDecoded(OpsAuditRow,
    "SELECT id, at, actor, action, field, old_value AS oldValue, new_value AS newValue, reason FROM ops_audit ORDER BY id DESC LIMIT ?1",
    Math.max(1, Math.min(500, Math.floor(limit))),
  )];
}
