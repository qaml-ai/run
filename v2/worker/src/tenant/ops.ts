// TenantDO ops registry, rollups and snapshots, tenant limits and the ops audit log.
// Moved verbatim from the TenantDO class: each function takes the instance as `t` (see ./context.ts).
import type { Tenant } from "./context.ts";
import { ApiError } from "../types.ts";
import { FREEBUFF_CONVERSION_JOB, type BillingMode, type FirstApiRun, type OpsAuditEntry, type OpsRegisteredTenant, type OpsRollupCapture, type OpsRollupWindow, type OpsWindowStats, type TenantOpsSnapshot, type TenantProfile, extractAgentFeatureKeys, isScanLoginTenantId } from "./shared.ts";
import { ensureConsoleAccountTables, firstApiRunSync, readProfileOrNull, requireProfile } from "./accounts.ts";
import { claimAndScheduleAdmissionDrainSync, executeDrainPlan, hasPendingAdmissionQueueSync, type DrainPlan } from "./admission-queue.ts";
import { peekRateBucketSync, pruneExpiredLeases, rateLimitCapacity, RUNS_RATE_BUCKET_KEY, writeRateBucketSync } from "./agents.ts";
import { pruneUsageLedger, readStarterCredit } from "./ledger.ts";
import { ensureSql, ensureOpsAudit, neverInitialized } from "./runtime.ts";
import { logEvent } from "../lib/reliable.ts";

export function parseAgentUsageNote(note: string): { agentKey: string; agentId: string } | null {
  const match = /^Agent (.+) \(([^()]+)\)$/.exec(note);
  if (!match) return null;
  return { agentKey: match[1]!, agentId: match[2]! };
}

/**
 * Running aggregates for the ops snapshot, so routine snapshots avoid scanning credit_ledger on the hottest DO.
 *
 * `ledger_totals` (per kind: sum, first row time, row count) and `agent_usage_daily` (per day and
 * agent note: response rows, newest row time) are maintained by an AFTER INSERT trigger on
 * credit_ledger, so every writer, present and future, keeps them current without touching the
 * money path. The first ops snapshot also covers rows that predate the trigger.
 */
export function ensureOpsAggregates(t: Tenant): void {
  const sql = t.ctx.storage.sql;
  sql.exec(`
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
}

/**
 * CE-115: deleting the old cutoff after backfill let each cold start add the same rows again.
 * Ignore any legacy cutoff. Only a committed rebuild marks this version complete. TenantDO
 * retains credit_ledger in full (pruneUsageLedger trims daily tables only). Replace both
 * aggregates together, including rows already counted by the trigger before this snapshot.
 */
function rebuildOpsAggregatesOnce(t: Tenant): void {
  const sql = t.ctx.storage.sql;
  if (sql.exec("SELECT 1 FROM ops_aggregate_state WHERE k = 'rebuild_v1'").toArray().length) return;
  t.ctx.storage.transactionSync(() => {
    sql.exec(`
      DELETE FROM ledger_totals;
      DELETE FROM agent_usage_daily;
      INSERT INTO ledger_totals (kind, total_usd, first_at, row_count)
        SELECT kind, SUM(amount_usd), MIN(created_at), COUNT(*) FROM credit_ledger GROUP BY kind;
      INSERT INTO agent_usage_daily (day, note, responses, last_at)
        SELECT strftime('%Y-%m-%d', created_at / 1000, 'unixepoch') AS day, note, COUNT(*), MAX(created_at)
        FROM credit_ledger WHERE kind = 'usage' AND note LIKE 'Agent %(%)'
        GROUP BY day, note;
      INSERT INTO ops_aggregate_state (k, v) VALUES ('rebuild_v1', 'done');
    `);
  });
}

export const listedAgentSql = (key: "agent_key" | "a.agent_key" | "s.agent_key") =>
  `NOT (${key} GLOB 'ch_?*_console-test' OR (${key} GLOB 'ch_?*_console-test_??????????'
      AND substr(${key}, -10) NOT GLOB '*[^0-9a-f]*'))`;

/**
 * Account-wide agent counts for the unpaged list (V2-L26), so the console's Needs you counts every agent, not the
 * ones it loaded. One scan of `agents_index` (about one row read per agent), less the failed agents that hold a live
 * lease, found from the leases (about two rows read per lease), so a failed agent costs no lookup of its own. No
 * index on `last_run_status`: run reports set it twice per run, and an index would add rows written to every run.
 * `latestFailed` matches the console's Failed status: the latest run failed and the agent holds no run slot.
 * Channel test agents (`ch_<channel>_console-test[_<10 hex>]`, isChannelTestAgent in console/web/lib/agents.ts)
 * are left out, as the console's lists leave them out. The GLOB patterns stay short: Durable Object SQLite refuses
 * long ones ("LIKE or GLOB pattern too complex").
 */
export function readAgentStatusCounts(t: Tenant): { total: number; needsInput: number; latestFailed: number } {
  const row = t.ctx.storage.sql.exec<{ total: number; needs_input: number | null; failed: number | null; failed_running: number }>(
    `SELECT COUNT(*) AS total,
         SUM(last_run_status = 'input_required') AS needs_input,
         SUM(last_run_status = 'failed') AS failed,
         (SELECT COUNT(DISTINCT l.agent_id) FROM active_leases l JOIN agents_index a ON a.id = l.agent_id
           WHERE l.expires_at > ?1 AND a.last_run_status = 'failed' AND ${listedAgentSql("a.agent_key")}) AS failed_running
       FROM agents_index
       WHERE ${listedAgentSql("agent_key")}`,
    Date.now(),
  ).one();
  return {
    total: Number(row.total),
    needsInput: Number(row.needs_input ?? 0),
    latestFailed: Number(row.failed ?? 0) - Number(row.failed_running),
  };
}

export function readAgentFailures24h(t: Tenant) {
  const rows = t.ctx.storage.sql.exec<{ agent_id: string; n: number }>(
    "SELECT agent_id, COUNT(*) AS n FROM agent_run_failures WHERE at > ? GROUP BY agent_id",
    Date.now() - 24 * 3_600_000,
  ).toArray();
  const counts = new Map(rows.map(row => [row.agent_id, row.n]));
  return {
    counts,
    failures24h: { runs: rows.reduce((sum, row) => sum + row.n, 0), agents: rows.length },
  };
}

// ---- 11. Ops Registry & Per-Tenant Ops Snapshot ----

export async function registerOpsTenant(t: Tenant, input: {
    tenantId: string;
    name?: string | null;
    kind?: "self_serve" | "operator_made" | "operator";
    signIn?: "github" | "google" | "email" | null;
    email?: string | null;
    login?: string | null;
    signupSource?: { ref?: string; referrer?: string } | null;
    /** A new account's Freebuff click id (freebuff-conversions.ts); kept only when the row has none. */
    freebuffClickId?: string | null;
    /** A password sign-up's account: its conversion waits for the email to be verified. */
    freebuffAwaitAccountId?: string;
    createdAt?: number;
  }): Promise<OpsRegisteredTenant> {
  ensureConsoleAccountTables(t);
  // Loaded only for a sign-up with a click id (the tenant script's cold isolate stays small: do-script-split.test.ts),
  // and before any write, so the account's row and its click are written together.
  const freebuff = input.freebuffClickId ? await import("../freebuff-conversions.ts").catch(() => null) : null;
  const now = Date.now();
  const tenantId = input.tenantId.trim();
  if (!tenantId) {
    throw new ApiError(400, "invalid_request", "`tenantId` is required");
  }
  if (isScanLoginTenantId(tenantId)) {
    throw new ApiError(403, "forbidden", "Scan accounts cannot be registered in operations");
  }
  const existing = t.ctx.storage.sql
    .exec<{
      tenant_id: string;
      name: string | null;
      kind: string;
      sign_in: string | null;
      email: string | null;
      login: string | null;
      signup_source_json: string | null;
      created_at: number;
    }>(`SELECT * FROM ops_tenants WHERE tenant_id = ?1 LIMIT 1`, tenantId)
    .toArray()[0];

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

  t.ctx.storage.sql.exec(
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

  if (freebuff && input.freebuffClickId) {
    // In the same synchronous step as the account's row, and never failing the registration: the POST is the alarm's.
    try {
      const at = freebuff.recordFreebuffClick(t.ctx.storage.sql, t.env, { tenantId, clickId: input.freebuffClickId, createdAt, now,
        ...(input.freebuffAwaitAccountId ? { awaitVerificationOf: input.freebuffAwaitAccountId } : {}) });
      if (at !== null) {
        t.alarmJobs.pushSync({ id: FREEBUFF_CONVERSION_JOB, fn: FREEBUFF_CONVERSION_JOB,
          time: Math.min(at, t.alarmJobs.dueAt(FREEBUFF_CONVERSION_JOB) ?? Infinity), retry: "retry" });
      }
    } catch (error) {
      logEvent("freebuff_click_record_failed", { tenantId, error: error instanceof Error ? error.message : String(error) }, { level: "error" });
    }
    await t.alarmJobs.rearm().catch(() => {});
  }

  let parsedSource: { ref?: string; referrer?: string } | null = null;
  if (signupSourceJson) {
    try {
      parsedSource = JSON.parse(signupSourceJson) as { ref?: string; referrer?: string };
    } catch {
      parsedSource = null;
    }
  }

  return {
    tenantId,
    name,
    kind,
    signIn,
    email,
    login,
    ...(parsedSource !== null ? { signupSource: parsedSource } : {}),
    createdAt,
    updatedAt: now,
  };
}

/** Same directory membership as listOpsTenants, without loading identities or signup metadata. */
export async function listOpsSearchTenants(t: Tenant, start: string, limit: number) {
  ensureConsoleAccountTables(t);
  const sql = t.ctx.storage.sql;
  const registry = "SELECT tenant_id FROM ops_tenants UNION SELECT tenant_id FROM console_accounts WHERE tenant_id <> ''";
  const { total } = sql.exec<{ total: number }>(`SELECT count(*) AS total FROM (${registry})`).one();
  const ids = sql.exec<{ tenant_id: string }>(
    `SELECT tenant_id FROM (${registry}) WHERE tenant_id >= ? ORDER BY tenant_id LIMIT ?`, start, limit + 1,
  ).toArray().map(r => r.tenant_id);
  return { total, ids: ids.slice(0, limit), next: ids[limit] };
}

export async function listOpsTenants(t: Tenant): Promise<OpsRegisteredTenant[]> {
  ensureConsoleAccountTables(t);
  const byId = new Map<string, OpsRegisteredTenant>();

  const registered = t.ctx.storage.sql
    .exec<{
      tenant_id: string;
      name: string | null;
      kind: string;
      sign_in: string | null;
      email: string | null;
      login: string | null;
      signup_source_json: string | null;
      created_at: number;
      updated_at: number;
    }>(`SELECT * FROM ops_tenants ORDER BY created_at DESC`)
    .toArray();
  for (const row of registered) {
    const kind: OpsRegisteredTenant["kind"] =
      row.kind === "operator" || row.kind === "operator_made" ? row.kind : "self_serve";
    const signIn: OpsRegisteredTenant["signIn"] =
      row.sign_in === "github" || row.sign_in === "google" || row.sign_in === "email" ? row.sign_in : null;
    let signupSource: { ref?: string; referrer?: string } | null | undefined;
    if (row.signup_source_json) {
      try {
        signupSource = JSON.parse(row.signup_source_json) as { ref?: string; referrer?: string };
      } catch {
        signupSource = null;
      }
    }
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
  const consoleAccounts = t.ctx.storage.sql
    .exec<{
      id: string;
      tenant_id: string;
      email: string | null;
      login: string | null;
      name: string | null;
      password_hash: string | null;
      created_at: number;
      updated_at: number;
    }>(`SELECT id, tenant_id, email, login, name, password_hash, created_at, updated_at FROM console_accounts WHERE tenant_id <> '' ORDER BY created_at DESC`)
    .toArray();
  const identRows = t.ctx.storage.sql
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
    if (prev) {
      byId.set(acct.tenant_id, {
        ...prev,
        name: prev.name ?? acct.name,
        signIn: prev.signIn ?? inferredSignIn,
        email: prev.email ?? acct.email,
        login: prev.login ?? acct.login,
        createdAt: Math.min(prev.createdAt, Number(acct.created_at)),
        updatedAt: Math.max(prev.updatedAt, Number(acct.updated_at)),
      });
    } else {
      byId.set(acct.tenant_id, {
        tenantId: acct.tenant_id,
        name: acct.name,
        kind: "self_serve",
        signIn: inferredSignIn,
        email: acct.email,
        login: acct.login,
        createdAt: Number(acct.created_at),
        updatedAt: Number(acct.updated_at),
      });
    }
  }

  return [...byId.values()].sort((a, b) => b.createdAt - a.createdAt);
}

/**
 * One read for the ops rollup (`ops-rollup.ts`): `getOpsSnapshot` for the first window, the window stats of each
 * other window, and `usageDaily` only from `usageSinceDay` (the rollup keeps older days in D1).
 */
export async function getOpsRollup(t: Tenant, req: { lookbackDays: number; usageSinceDay: string; windows: OpsRollupWindow[] }): Promise<OpsRollupCapture | null> {
  const [first, ...rest] = req.windows;
  if (!first) throw new Error("getOpsRollup needs at least one window");
  const snapshot = await getOpsSnapshot(t, req.lookbackDays, { ...first, usageSinceDay: req.usageSinceDay });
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
  for (const w of rest) windows[String(w.days)] = opsWindowStats(t, w.currentFromMs, w.currentUntilMs, w.previousFromMs);
  return { snapshot, windows };
}

export async function getOpsSnapshot(
  t: Tenant,
  lookbackDays = 400,
  opts?: { currentFromMs?: number; currentUntilMs?: number; previousFromMs?: number; usageSinceDay?: string },
): Promise<TenantOpsSnapshot | null> {
  const profile = readProfileOrNull(t);
  if (!profile) return null;
  const now = Date.now();
  pruneExpiredLeases(t, now);
  rebuildOpsAggregatesOnce(t);
  pruneUsageLedger(t, now);

  const activeRows = t.ctx.storage.sql
    .exec<{ agent_id: string }>(`SELECT DISTINCT agent_id FROM active_leases WHERE expires_at > ?1`, now)
    .toArray();
  const activeLeaseAgentIds = activeRows.map((r) => r.agent_id);
  const activeSet = new Set(activeLeaseAgentIds);

  const configuredModelRows = t.ctx.storage.sql
    .exec<{ model: string; cnt: number }>(
      `SELECT model, COUNT(*) AS cnt FROM agents_index GROUP BY model ORDER BY cnt DESC`,
    )
    .toArray();
  const totalAgents = configuredModelRows.reduce((sum, r) => sum + Number(r.cnt), 0);

  // Aggregate agent features across all live agents via features_json, definitions, and repo_id
  const featureGroups = t.ctx.storage.sql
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
  const neededDefSlugs = [
    ...new Set(
      featureGroups
        .filter((g) => !g.features_json && g.definition_slug)
        .map((g) => g.definition_slug!),
    ),
  ];
  const defFeatureMap = new Map<string, string[]>();
  if (neededDefSlugs.length > 0) {
    const defRows = t.ctx.storage.sql
      .exec<{ slug: string; config_json: string }>(
        `SELECT slug, config_json FROM definitions WHERE slug IN (SELECT value FROM json_each(?1))`,
        JSON.stringify(neededDefSlugs),
      )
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
  }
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

  const agentRows = t.ctx.storage.sql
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
  const effectiveSince = opts?.usageSinceDay && opts.usageSinceDay > since ? opts.usageSinceDay : since;
  const usageRows = t.ctx.storage.sql
    .exec<{
      day: string;
      model: string;
      runs_count: number;
      own_key_runs: number;
      input_tokens: number;
      output_tokens: number;
      vm_ms: number;
      agent_ms: number;
      cost_usd: number;
    }>(`SELECT day, model, runs_count, own_key_runs, input_tokens, output_tokens, vm_ms, agent_ms, cost_usd FROM usage_daily WHERE day >= ?1 ORDER BY day DESC, model ASC`, effectiveSince)
    .toArray();

  // Filter to funding/refund ledger rows so high-volume `usage` and reserve `grant` rows never crowd out topups/purchases/refunds
  const ledgerRows = t.ctx.storage.sql
    .exec<{
      id: string;
      ref_id: string;
      amount_usd: number;
      kind: string;
      note: string | null;
      created_at: number;
    }>(
      `SELECT id, ref_id, amount_usd, kind, note, created_at
         FROM credit_ledger
         WHERE kind IN ('topup', 'purchase', 'refund')
         ORDER BY created_at DESC
         LIMIT 500`,
    )
    .toArray();

  const ledgerAgg = t.ctx.storage.sql
    .exec<{
      kind: string;
      total: number;
      first_at: number | null;
    }>(`SELECT kind, total_usd AS total, first_at FROM ledger_totals`)
    .toArray();

  // Funding rows are retained forever and indexed by kind. Classify the complete funding
  // history separately from the display's 500 rows, without scanning high-volume usage.
  const funding = t.ctx.storage.sql.exec<{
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
  const { agentsRanCurrent, agentsRanPrevious, endUsersCurrent, endUsersPrevious, topAgentUsage } =
    opsWindowStats(t, currentFromMs, currentUntilMs, previousFromMs);

  const providerRows = t.ctx.storage.sql
    .exec<{ provider: string }>(`SELECT provider FROM provider_keys ORDER BY provider ASC`)
    .toArray();
  const channelRows = t.ctx.storage.sql
    .exec<{ kind: string; name: string }>(`SELECT kind, name FROM channels ORDER BY created_at DESC`)
    .toArray();

  const counts = t.ctx.storage.sql
    .exec<{ api_keys: number; definitions: number; repos: number; webhooks: number }>(
      `SELECT
         (SELECT COUNT(*) FROM api_keys) AS api_keys,
         (SELECT COUNT(*) FROM definitions) AS definitions,
         (SELECT COUNT(*) FROM repos) AS repos,
         (SELECT COUNT(*) FROM webhooks) AS webhooks`,
    )
    .one();

  return {
    profile,
    starterCredit: readStarterCredit(t),
    busyAgents: activeLeaseAgentIds.length,
    activeLeaseAgentIds,
    totalAgents,
    configuredModels: configuredModelRows.map((r) => ({ model: r.model, count: Number(r.cnt) })),
    featureCounts,
    earliestUsageAt,
    agentsRanCurrent,
    agentsRanPrevious,
    endUsersCurrent,
    endUsersPrevious,
    topAgentUsage,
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
      runsCount: Number(u.runs_count),
      ownKeyRuns: Number(u.own_key_runs ?? 0),
      inputTokens: Number(u.input_tokens),
      outputTokens: Number(u.output_tokens),
      vmMs: Number(u.vm_ms),
      agentMs: Number(u.agent_ms ?? 0),
      costUsd: Number(u.cost_usd),
    })),
    ledger: ledgerRows.map((l) => ({
      id: l.id,
      refId: l.ref_id,
      amountUsd: Number(l.amount_usd),
      kind: l.kind,
      note: l.note,
      createdAt: Number(l.created_at),
    })),
    ledgerSummary: {
      purchasedUsd,
      grantedUsd,
      refundedUsd,
      usageUsd,
      firstTopupAt,
      stripePurchasesOnly: true,
    },
    providers: providerRows.map((p) => p.provider),
    channels: channelRows.map((c) => ({ kind: c.kind, name: c.name })),
    counts: {
      apiKeys: Number(counts.api_keys ?? 0),
      definitions: Number(counts.definitions ?? 0),
      repos: Number(counts.repos ?? 0),
      webhooks: Number(counts.webhooks ?? 0),
      channels: channelRows.length,
    },
  };
}

/**
 * The ops figures that depend on a window: distinct agents that ran and end users (current and previous window),
 * and the top 50 agents by responses in the current window. `getOpsSnapshot` and `getOpsRollup` share it.
 */
function opsWindowStats(t: Tenant, currentFromMs: number, currentUntilMs: number, previousFromMs: number): OpsWindowStats {
  const curFromDay = new Date(currentFromMs).toISOString().slice(0, 10);
  const curUntilDay = new Date(Math.max(currentFromMs, currentUntilMs - 1)).toISOString().slice(0, 10);
  const prevFromDay = new Date(previousFromMs).toISOString().slice(0, 10);

  const agentCounts = t.ctx.storage.sql
    .exec<{ cur: number; prev: number }>(
      `SELECT COUNT(DISTINCT CASE WHEN day >= ?2 AND day <= ?3 THEN note END) AS cur,
              COUNT(DISTINCT CASE WHEN day >= ?1 AND day < ?2 THEN note END) AS prev
         FROM agent_usage_daily
         WHERE (day >= ?1 AND day < ?2) OR (day >= ?2 AND day <= ?3)`,
      prevFromDay,
      curFromDay,
      curUntilDay,
    )
    .one();
  const actorCounts = t.ctx.storage.sql
    .exec<{ cur: number; prev: number }>(
      `SELECT COUNT(DISTINCT CASE WHEN day >= ?2 AND day <= ?3 THEN actor END) AS cur,
              COUNT(DISTINCT CASE WHEN day >= ?1 AND day < ?2 THEN actor END) AS prev
         FROM agent_actors_daily
         WHERE (day >= ?1 AND day < ?2) OR (day >= ?2 AND day <= ?3)`,
      prevFromDay,
      curFromDay,
      curUntilDay,
    )
    .one();
  const agentsRanCurrent = Number(agentCounts.cur ?? 0);
  const agentsRanPrevious = Number(agentCounts.prev ?? 0);
  const endUsersCurrent = Number(actorCounts.cur ?? 0);
  const endUsersPrevious = Number(actorCounts.prev ?? 0);

  const rawTopAgentUsage = t.ctx.storage.sql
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
        agentId: parsed.agentId,
        agentKey: parsed.agentKey,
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
    const liveRows = t.ctx.storage.sql
      .exec<{ id: string; agent_key: string; model: string }>(
        `SELECT id, agent_key, model FROM agents_index WHERE id IN (${placeholders})`,
        ...ids,
      )
      .toArray();
    for (const r of liveRows) {
      liveModelById.set(r.id, { model: r.model, key: r.agent_key });
    }
    const actorRows = t.ctx.storage.sql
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
export async function updateTenantLimits(t: Tenant, input: {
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
  const profile = requireProfile(t);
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
  const prevRateCap = rateLimitCapacity(profile);
  const nextRateCap = rateLimitCapacity({ rateLimitRpm: nextRpm });
  const nextName = typeof input.name === "string" && input.name.trim() ? input.name.trim().slice(0, 120) : profile.name;
  const nextBilling: BillingMode = input.billingMode === "internal" || input.billingMode === "prepaid" ? input.billingMode : profile.billingMode;
  const nextHard = typeof input.hardMonthlyCap === "boolean" ? input.hardMonthlyCap : profile.hardMonthlyCap;
  const storedBrowserLimit = t.ctx.storage.sql
    .exec<{ v: number | null }>(`SELECT browser_session_limit AS v FROM tenant_profile WHERE id = 1`).one().v;
  const nextBrowserLimit: number | null = input.browserSessionLimit === null
    ? null
    : input.browserSessionLimit !== undefined && Number.isInteger(input.browserSessionLimit) && input.browserSessionLimit >= 0
      ? input.browserSessionLimit
      : storedBrowserLimit;

  const changes: Array<[field: string, oldValue: unknown, newValue: unknown]> = (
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
  ).filter(([, before, after]) => before !== after);
  if (!changes.length) return profile;
  const now = Date.now();
  t.ctx.storage.transactionSync(() => {
    t.ctx.storage.sql.exec(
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
    if (nextRateCap > prevRateCap &&
        t.ctx.storage.sql.exec("SELECT 1 FROM rate_buckets WHERE bucket_key = ?1", RUNS_RATE_BUCKET_KEY).toArray().length) {
      const { tokens } = peekRateBucketSync(t, profile, RUNS_RATE_BUCKET_KEY, now);
      writeRateBucketSync(t, RUNS_RATE_BUCKET_KEY, Math.min(nextRateCap, tokens + nextRateCap - prevRateCap), now);
    }
    if (nextCap === 0 && profile.monthlyCapUsd !== 0) t.autoTopUp.turnOff("cap_removed");
    recordOpsAuditSync(t, changes.map(([field, oldValue, newValue]) => ({
      action: "update_limits", field, oldValue, newValue,
    })), input.audit?.actor ?? "system", input.audit?.reason ?? null, now);
  });
  console.info(JSON.stringify({
    event: "tenant_limits_updated", tenantId: profile.id, operator: input.audit?.actor ?? "system",
    changes: changes.map(([field, oldValue, newValue]) => ({ field, oldValue, newValue })),
  }));
  if ((nextConcurrency > profile.concurrencyLimit || nextRateCap > prevRateCap) && hasPendingAdmissionQueueSync(t)) {
    let drainPlan: DrainPlan | null = null;
    t.ctx.storage.transactionSync(() => {
      drainPlan = claimAndScheduleAdmissionDrainSync(t, Date.now());
    });
    if (drainPlan) t.ctx.waitUntil(executeDrainPlan(t, drainPlan));
  }
  return requireProfile(t);
}

export function recordOpsAuditSync(t: Tenant, rows: Array<{ action: string; field: string; oldValue: unknown; newValue: unknown }>, actor: string, reason: string | null, at = Date.now()): void {
  const text = (v: unknown) => v === null || v === undefined ? null : typeof v === "string" ? v : JSON.stringify(v);
  for (const row of rows) {
    t.ctx.storage.sql.exec(
      `INSERT INTO ops_audit (at, actor, action, field, old_value, new_value, reason) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7)`,
      at, actor.slice(0, 200), row.action, row.field, text(row.oldValue), text(row.newValue), reason?.slice(0, 500) ?? null,
    );
  }
}

/**
 * An operator's read of this tenant's data (`ops-transcripts.ts`: one row per transcript page or summary), in the
 * same `ops_audit` table as changes. `detail` names what was read (agent, run, page), never its content.
 */
export async function recordOpsRead(t: Tenant, input: { action: string; field: string; detail: string; actor: string; reason: string }): Promise<{ at: number }> {
  if (input.field === "observability") ensureOpsAudit(t.ctx.storage.sql);
  else requireProfile(t);
  const at = Date.now();
  recordOpsAuditSync(t, [{ action: input.action, field: input.field, oldValue: null, newValue: input.field === "observability" ? input.detail : input.detail.slice(0, 500) }],
    input.actor, input.reason, at);
  return { at };
}

/** The newest operator changes to (and reads of) this tenant's billing, cap, limits, credit and transcripts. */
export async function listOpsAudit(t: Tenant, limit = 50): Promise<OpsAuditEntry[]> {
  ensureOpsAudit(t.ctx.storage.sql);
  return t.ctx.storage.sql
    .exec<{ id: number; at: number; actor: string; action: string; field: string; old_value: string | null; new_value: string | null; reason: string | null }>(
      `SELECT * FROM ops_audit ORDER BY id DESC LIMIT ?1`, Math.max(1, Math.min(500, Math.floor(limit))),
    )
    .toArray()
    .map((r) => ({ id: Number(r.id), at: Number(r.at), actor: r.actor, action: r.action, field: r.field, oldValue: r.old_value, newValue: r.new_value, reason: r.reason }));
}

/**
 * The new-customer alerts' dedupe (`new-customer-alerts.ts`): which of this account's once-ever events are due, each
 * claimed as it is returned so it is never reported twice. `signup` asks for the signup event (the caller decides
 * whether the signup is recent enough to report); the first API-key run is due once it was recorded. `dryRun`
 * answers what is due without claiming it (the alert destination is missing, so nothing will be sent).
 */
export async function claimNewCustomerAlerts(t: Tenant, input: { signup: boolean; now?: number; dryRun?: boolean }): Promise<{ signup: boolean; firstApiRun: FirstApiRun | null }> {
  const profile = neverInitialized(t) ? null : readProfileOrNull(t);
  // Internal billing is an operator account: never a new customer.
  if (!profile || profile.billingMode === "internal") return { signup: false, firstApiRun: null };
  const now = input.now ?? Date.now();
  const claimedEver = (key: string) => {
    const seen = t.ctx.storage.kv.get<number>(key);
    if (seen) return false;
    if (!input.dryRun) t.ctx.storage.kv.put(key, now);
    return true;
  };
  const signup = input.signup && claimedEver("new_customer_alert:signup");
  const mark = firstApiRunSync(t);
  const firstApiRun = mark && claimedEver("new_customer_alert:first_api_run") ? mark : null;
  return { signup, firstApiRun };
}
