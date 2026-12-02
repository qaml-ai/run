/**
 * The ops rollup: cross-tenant ops reports read D1 (`OPS_DB`) instead of waking every TenantDO on each request.
 *
 * - The 15-minute cron starts the Workflow `ops-rollup-<slot>` (`durableTask(env, "ops_rollup")`). It copies the
 *   tenant registry into D1, then reads the registered TenantDOs in batched steps of `OPS_ROLLUP_BATCH` and upserts
 *   one snapshot per tenant per UTC day, plus the tenant's `usage_daily` rows. Every write is an upsert or a
 *   delete-then-insert of one tenant's day range in one D1 batch, so a step retried, or a slot run again, ends with the
 *   same rows.
 * - Reports (`collectReportTenants` in ops-api.ts) read the newest complete slot and compute their figures in its clock
 *   (`as_of`), with the same builders the live path uses. They carry `snapshot` (source, as_of, slot, age).
 * - `OPS_REPORT_SOURCE=live` keeps the old fan-out (self-host without D1): an explicit mode, never a fallback.
 *
 * Version skew: Durable Objects run deferred code updates up to a day old. Each tenant is asked `opsRollupSupport()`
 * first; an object without it is read with `getOpsSnapshot` once per window (same figures, more work) and counted as
 * `legacy` in the slot.
 *
 * The Workflow class is in `ops-rollup-workflow.ts`. Schema: `worker/migrations/ops/`, documented in
 * `v2/docs/OPS_ROLLUP.md`.
 */
import {
  DAY_MS,
  parseAdminWindow,
  utcDate,
  type AdminCustomerHealthReport,
  type AdminSnapshotInfo,
} from "../../../shared/ops-types.ts";
import { buildNewCustomers } from "./customer-health.ts";
import { durableTask, durableTaskId } from "./lib/durable-task.ts";
import {
  getTenantStub,
  type OpsRegisteredTenant,
  type OpsRollupCapture,
  type OpsRollupWindow,
  type OpsWindowStats,
  type TenantOpsSnapshot,
} from "./tenant-do.ts";
import type { OpsHistoryTenant } from "./ops-v1-history.ts";
import { ApiError, type Env } from "./types.ts";

/** The console accounts DO (`ops-api.ts` CONSOLE_ACCOUNTS_DO_NAME): it holds the tenant registry. */
const REGISTRY_DO_NAME = "__console_accounts__";

/** The usage report's windows the rollup captures (agents that ran and end users are distinct counts per window). */
export const OPS_ROLLUP_WINDOWS = [30, 1, 7, 14, 90] as const;
/** Usage rows kept: the longest `getOpsSnapshot` lookback. */
export const OPS_ROLLUP_LOOKBACK_DAYS = 730;
/** Tenants per Workflow step, and TenantDO reads in flight within one. */
export const OPS_ROLLUP_BATCH = 50;
const OPS_ROLLUP_CONCURRENCY = 10;
/** Usage days re-read on every slot (late settlements land on recent days); the 00:00 slot re-reads everything. */
const USAGE_RESYNC_DAYS = 7;
/** Rows per json_each insert (D1 caps a statement at 100 KB and 100 bound parameters). */
const JSON_CHUNK = 200;
const SLOT_MS = 15 * 60_000;
/**
 * The customer-health list variants kept, as [days, limit]: the console's Customers tab (7, 30 or 90 days, 100
 * accounts) and the ops MCP tool's default (14 days, 50). Captured once an hour: each reads up to 100 new accounts'
 * agents.
 */
export const OPS_ROLLUP_CUSTOMER_HEALTH: ReadonlyArray<readonly [number, number]> = [[7, 100], [14, 100], [30, 100], [90, 100], [14, 50]];
const SLOT_NAME = /^[A-Za-z0-9_-]{1,60}$/;

export interface OpsRollupParams {
  v: 1;
  slot: string;
  /** ms: every window of the slot is computed in this clock, so a rerun captures the same windows. */
  asOf: number;
}

export interface OpsRollupTotals { registered: number; captured: number; legacy: number; missing: number; failed: number }

/** `20261202T1745`: the 15-minute slot a time falls in (UTC). */
export function opsRollupSlot(ms: number): string {
  const start = Math.floor(ms / SLOT_MS) * SLOT_MS;
  return new Date(start).toISOString().slice(0, 16).replace(/[-:]/g, "");
}

export function opsRollupSlotStart(ms: number): number {
  return Math.floor(ms / SLOT_MS) * SLOT_MS;
}

export type OpsReportSource = "d1" | "live";

/**
 * Where cross-tenant reports read from. `OPS_REPORT_SOURCE` = `d1` (the default) needs `OPS_DB`; `live` is the fan-out
 * over every TenantDO, for a self-host without D1. Anything else is refused.
 */
export function opsReportSource(env: Env): OpsReportSource {
  const raw = (env.OPS_REPORT_SOURCE ?? "").trim().toLowerCase();
  if (raw === "live") return "live";
  if (raw !== "" && raw !== "d1") {
    throw new ApiError(503, "ops_report_source_invalid", `OPS_REPORT_SOURCE must be "d1" or "live", not "${raw}"`);
  }
  if (!env.OPS_DB) {
    throw new ApiError(
      503,
      "ops_db_not_configured",
      "Ops reports read the D1 rollup (OPS_REPORT_SOURCE=d1, the default), and this deployment has no OPS_DB binding. " +
        "Bind it (docs/operations/deploy-your-own-cloudflare.md#ops-rollup-d1), or set OPS_REPORT_SOURCE=live",
    );
  }
  return "d1";
}

function db(env: Env): D1Database {
  if (!env.OPS_DB) throw new ApiError(503, "ops_db_not_configured", "The ops rollup needs the OPS_DB (D1) binding");
  return env.OPS_DB;
}

function rollupWindow(days: number, asOf: number): OpsRollupWindow {
  const win = parseAdminWindow(days, asOf);
  return { days, currentFromMs: win.from, currentUntilMs: win.until, previousFromMs: win.previousFrom };
}

/** Starts the slot's Workflow. `created: false`: that slot already has one (the cron fired twice, or a rerun). */
export async function startOpsRollup(
  env: Env,
  input: { slot?: string; asOf?: number; now?: number; instanceSuffix?: string },
): Promise<{ id: string; created: boolean; slot: string; asOf: number }> {
  const now = input.now ?? Date.now();
  const slot = input.slot ?? opsRollupSlot(now);
  if (!SLOT_NAME.test(slot)) throw new ApiError(400, "invalid_request", "`slot` must be 1-60 characters of A-Z a-z 0-9 _ -");
  const asOf = input.asOf ?? (input.slot ? now : opsRollupSlotStart(now));
  const task = durableTask<OpsRollupParams>(env, "ops_rollup");
  const id = await durableTaskId("ops-rollup", slot, ...(input.instanceSuffix ? [input.instanceSuffix] : []));
  const started = await task.start(id, { v: 1, slot, asOf });
  return { ...started, slot, asOf };
}

/** The cron's part: start this slot's rollup unless reports read live. Never throws (the cron runs other monitors). */
export async function scheduleOpsRollup(env: Env, scheduledTime: number): Promise<void> {
  try {
    if ((env.OPS_REPORT_SOURCE ?? "").trim().toLowerCase() === "live") return;
    const started = await startOpsRollup(env, { now: scheduledTime });
    console.log(JSON.stringify({ event: "ops_rollup_started", id: started.id, created: started.created }));
  } catch (error) {
    const code = error instanceof ApiError ? error.code : "ops_rollup_start_failed";
    console.error(JSON.stringify({ event: "ops_rollup_start_failed", code, error: error instanceof Error ? error.message : String(error) }));
  }
}

/** Step 1: the registry into D1 (in its order, for the batches), and the slot row. Returns how many tenants. */
export async function copyRegistry(env: Env, slot: string, asOf: number): Promise<number> {
  const d1 = db(env);
  const registry = await getTenantStub(env, REGISTRY_DO_NAME).listOpsTenants();
  const statements: D1PreparedStatement[] = [
    d1.prepare(
      `INSERT INTO ops_rollup_slots (slot, as_of, started_at, status, registered) VALUES (?1, ?2, ?3, 'running', ?4)
       ON CONFLICT (slot) DO UPDATE SET registered = excluded.registered`,
    ).bind(slot, asOf, Date.now(), registry.length),
  ];
  for (let i = 0; i < registry.length; i += JSON_CHUNK) {
    const rows = registry.slice(i, i + JSON_CHUNK).map((reg, j) => ({ id: reg.tenantId, reg: JSON.stringify(reg), pos: i + j }));
    statements.push(d1.prepare(
      `INSERT INTO ops_registry (tenant_id, registration_json, seen_slot, position)
       SELECT value ->> '$.id', value ->> '$.reg', ?2, value ->> '$.pos' FROM json_each(?1) WHERE true
       ON CONFLICT (tenant_id) DO UPDATE SET registration_json = excluded.registration_json,
         seen_slot = excluded.seen_slot, position = excluded.position`,
    ).bind(JSON.stringify(rows), slot));
  }
  await d1.batch(statements);
  return registry.length;
}

type Captured =
  | { kind: "captured"; rpc: "rollup-v1" | "legacy-snapshot"; capture: OpsRollupCapture }
  | { kind: "missing" };

/** One tenant: the v1 rollup RPC when its object has it, else `getOpsSnapshot` once per window. */
export async function captureTenant(env: Env, tenantId: string, asOf: number, usageSinceDay: string): Promise<Captured> {
  const stub = getTenantStub(env, tenantId);
  const windows = OPS_ROLLUP_WINDOWS.map((days) => rollupWindow(days, asOf));
  let version = 0;
  try {
    version = Number((await stub.opsRollupSupport()).version) || 0;
  } catch {
    version = 0; // Code from before the method: the legacy read below.
  }
  if (version >= 1) {
    const capture = await stub.getOpsRollup({ lookbackDays: OPS_ROLLUP_LOOKBACK_DAYS, usageSinceDay, windows });
    return capture ? { kind: "captured", rpc: "rollup-v1", capture } : { kind: "missing" };
  }
  let snapshot: TenantOpsSnapshot | null = null;
  const stats: Record<string, OpsWindowStats> = {};
  for (const w of windows) {
    const s = await stub.getOpsSnapshot(OPS_ROLLUP_LOOKBACK_DAYS, w);
    if (!s) return { kind: "missing" };
    snapshot ??= s;
    stats[String(w.days)] = {
      agentsRanCurrent: s.agentsRanCurrent ?? 0,
      agentsRanPrevious: s.agentsRanPrevious ?? 0,
      endUsersCurrent: s.endUsersCurrent ?? 0,
      endUsersPrevious: s.endUsersPrevious ?? 0,
      topAgentUsage: s.topAgentUsage ?? [],
    };
  }
  snapshot!.usageDaily = snapshot!.usageDaily.filter((row) => row.day >= usageSinceDay);
  return { kind: "captured", rpc: "legacy-snapshot", capture: { snapshot: snapshot!, windows: stats } };
}

function stateOf(snapshot: TenantOpsSnapshot): Omit<TenantOpsSnapshot, "usageDaily"> {
  const {
    usageDaily: _usage, agentsRanCurrent: _a, agentsRanPrevious: _b, endUsersCurrent: _c, endUsersPrevious: _d,
    topAgentUsage: _e, ...state
  } = snapshot;
  return state;
}

async function mapLimit<T, R>(items: T[], limit: number, fn: (item: T) => Promise<R>): Promise<R[]> {
  const out = new Array<R>(items.length);
  let next = 0;
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, async () => {
    while (next < items.length) {
      const i = next++;
      out[i] = await fn(items[i]!);
    }
  }));
  return out;
}

/** Step 2..n: one batch of registered tenants, read and written to D1. */
export async function captureBatch(
  env: Env,
  slot: string,
  asOf: number,
  batch: number,
): Promise<Omit<OpsRollupTotals, "registered">> {
  const d1 = db(env);
  const day = utcDate(asOf);
  const fullResync = slot.endsWith("T0000");
  const { results: regs } = await d1.prepare(
    `SELECT tenant_id, usage_synced_day FROM ops_registry WHERE seen_slot = ?1 ORDER BY position LIMIT ?2 OFFSET ?3`,
  ).bind(slot, OPS_ROLLUP_BATCH, batch * OPS_ROLLUP_BATCH).all<{ tenant_id: string; usage_synced_day: string | null }>();
  const out = { captured: 0, legacy: 0, missing: 0, failed: 0 };
  await mapLimit(regs, OPS_ROLLUP_CONCURRENCY, async (reg) => {
    // A tenant synced before keeps its older days; the first sync, and the day's first slot, read all of them.
    const sinceDay = !reg.usage_synced_day || fullResync ? "0000-00-00" : utcDate(asOf - USAGE_RESYNC_DAYS * DAY_MS);
    let got: Captured;
    try {
      got = await captureTenant(env, reg.tenant_id, asOf, sinceDay);
    } catch (error) {
      out.failed++;
      console.error(JSON.stringify({
        event: "ops_rollup_tenant_failed", slot, tenantId: reg.tenant_id,
        error: error instanceof Error ? error.message : String(error),
      }));
      return;
    }
    if (got.kind === "missing") {
      out.missing++;
      return;
    }
    await writeTenant(d1, reg.tenant_id, slot, asOf, day, sinceDay, got.rpc, got.capture);
    out.captured++;
    if (got.rpc === "legacy-snapshot") out.legacy++;
  });
  return out;
}

async function writeTenant(
  d1: D1Database,
  tenantId: string,
  slot: string,
  asOf: number,
  day: string,
  sinceDay: string,
  rpc: string,
  capture: OpsRollupCapture,
): Promise<void> {
  const now = Date.now();
  const statements: D1PreparedStatement[] = [
    d1.prepare(
      `INSERT INTO ops_tenant_snapshots (tenant_id, day, slot, as_of, captured_at, rpc, state_json, windows_json)
       VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8)
       ON CONFLICT (tenant_id, day) DO UPDATE SET slot = excluded.slot, as_of = excluded.as_of,
         captured_at = excluded.captured_at, rpc = excluded.rpc, state_json = excluded.state_json,
         windows_json = excluded.windows_json`,
    ).bind(tenantId, day, slot, asOf, now, rpc, JSON.stringify(stateOf(capture.snapshot)), JSON.stringify(capture.windows)),
    d1.prepare(`DELETE FROM ops_usage_daily WHERE tenant_id = ?1 AND day >= ?2`).bind(tenantId, sinceDay),
  ];
  const usage = capture.snapshot.usageDaily;
  for (let i = 0; i < usage.length; i += JSON_CHUNK) {
    const rows = usage.slice(i, i + JSON_CHUNK).map((u) => [
      u.day, u.model, u.runsCount, u.ownKeyRuns ?? 0, u.inputTokens, u.outputTokens, u.vmMs, u.agentMs ?? 0, u.costUsd,
    ]);
    statements.push(d1.prepare(
      `INSERT INTO ops_usage_daily (tenant_id, day, model, runs_count, own_key_runs, input_tokens, output_tokens, vm_ms,
         agent_ms, cost_usd, captured_at)
       SELECT ?1, value ->> '$[0]', value ->> '$[1]', value ->> '$[2]', value ->> '$[3]', value ->> '$[4]',
         value ->> '$[5]', value ->> '$[6]', value ->> '$[7]', value ->> '$[8]', ?3 FROM json_each(?2) WHERE true
       ON CONFLICT (tenant_id, day, model) DO UPDATE SET runs_count = excluded.runs_count,
         own_key_runs = excluded.own_key_runs, input_tokens = excluded.input_tokens,
         output_tokens = excluded.output_tokens, vm_ms = excluded.vm_ms, agent_ms = excluded.agent_ms,
         cost_usd = excluded.cost_usd, captured_at = excluded.captured_at`,
    ).bind(tenantId, JSON.stringify(rows), now));
  }
  statements.push(d1.prepare(`UPDATE ops_registry SET usage_synced_day = ?2 WHERE tenant_id = ?1`).bind(tenantId, day));
  // One batch is one transaction: a tenant's day range is replaced whole or not at all.
  await d1.batch(statements);
}

/** Last step: the slot's totals; reports start reading it. Snapshots past the lookback are dropped. */
export async function finishSlot(env: Env, slot: string, totals: OpsRollupTotals): Promise<void> {
  const d1 = db(env);
  const row = await d1.prepare(`SELECT as_of FROM ops_rollup_slots WHERE slot = ?1`).bind(slot).first<{ as_of: number }>();
  const oldest = utcDate((row?.as_of ?? Date.now()) - OPS_ROLLUP_LOOKBACK_DAYS * DAY_MS);
  await d1.batch([
    d1.prepare(
      `UPDATE ops_rollup_slots SET status = 'complete', finished_at = ?2, registered = ?3, captured = ?4, legacy = ?5,
         missing = ?6, failed = ?7 WHERE slot = ?1`,
    ).bind(slot, Date.now(), totals.registered, totals.captured, totals.legacy, totals.missing, totals.failed),
    d1.prepare(`DELETE FROM ops_tenant_snapshots WHERE day < ?1`).bind(oldest),
    d1.prepare(`DELETE FROM ops_usage_daily WHERE day < ?1`).bind(oldest),
  ]);
}

// ---------- Reading ----------

export interface RollupSlotRow {
  slot: string; as_of: number; started_at: number; finished_at: number | null; status: string;
  registered: number; captured: number; legacy: number; missing: number; failed: number;
}

export async function readRollupSlot(env: Env, slot: string): Promise<RollupSlotRow | null> {
  return db(env).prepare(`SELECT * FROM ops_rollup_slots WHERE slot = ?1`).bind(slot).first<RollupSlotRow>();
}

async function latestCompleteSlot(d1: D1Database): Promise<RollupSlotRow> {
  let row: RollupSlotRow | null;
  try {
    row = await d1.prepare(
      `SELECT * FROM ops_rollup_slots WHERE status = 'complete' ORDER BY as_of DESC, slot DESC LIMIT 1`,
    ).first<RollupSlotRow>();
  } catch (error) {
    if (/no such table/i.test(error instanceof Error ? error.message : String(error))) {
      throw new ApiError(503, "ops_db_not_migrated", "OPS_DB has no rollup tables: apply worker/migrations/ops (wrangler d1 migrations apply OPS_DB)");
    }
    throw error;
  }
  if (!row) {
    throw new ApiError(503, "ops_rollup_pending", "No ops rollup slot has completed yet. The cron starts one every 15 minutes; POST /v2/admin/ops/rollup starts one now");
  }
  return row;
}

/**
 * The tenants as of the newest complete slot, shaped like the live fan-out's (`{reg, snapshot}`), with usage from
 * `lookbackDays` before the slot. `windowDays` picks the usage report's window stats; without it they are absent
 * (only the usage report reads them).
 */
export async function loadRollupTenants(
  env: Env,
  lookbackDays: number,
  windowDays?: number,
): Promise<{ tenants: OpsHistoryTenant[]; registeredCount: number; failedCount: number; snapshot: AdminSnapshotInfo; asOf: number }> {
  const d1 = db(env);
  const slot = await latestCompleteSlot(d1);
  const clamped = Math.min(OPS_ROLLUP_LOOKBACK_DAYS, Math.max(1, Math.floor(lookbackDays)));
  const since = utcDate(slot.as_of - clamped * DAY_MS);
  if (windowDays !== undefined && !(OPS_ROLLUP_WINDOWS as readonly number[]).includes(windowDays)) {
    throw new ApiError(
      400,
      "ops_window_not_rolled_up",
      `The ops rollup keeps agent and end-user counts for ${[...OPS_ROLLUP_WINDOWS].sort((a, b) => a - b).join(", ")} days; ` +
        `ask for one of those (got ${windowDays})`,
    );
  }
  const [regs, snaps, usage] = await d1.batch([
    d1.prepare(`SELECT tenant_id, registration_json FROM ops_registry WHERE seen_slot = ?1 ORDER BY position`).bind(slot.slot),
    d1.prepare(
      `SELECT s.tenant_id, s.slot, s.state_json, s.windows_json FROM ops_tenant_snapshots s
       JOIN ops_registry r ON r.tenant_id = s.tenant_id AND r.seen_slot = ?1
       WHERE s.day = (SELECT MAX(day) FROM ops_tenant_snapshots t WHERE t.tenant_id = s.tenant_id)`,
    ).bind(slot.slot),
    d1.prepare(
      `SELECT u.tenant_id, u.day, u.model, u.runs_count, u.own_key_runs, u.input_tokens, u.output_tokens, u.vm_ms,
         u.agent_ms, u.cost_usd
       FROM ops_usage_daily u JOIN ops_registry r ON r.tenant_id = u.tenant_id AND r.seen_slot = ?1
       WHERE u.day >= ?2 ORDER BY u.tenant_id, u.day DESC, u.model ASC`,
    ).bind(slot.slot, since),
  ]);
  const usageByTenant = new Map<string, TenantOpsSnapshot["usageDaily"]>();
  for (const u of usage!.results as Array<Record<string, unknown>>) {
    const id = String(u.tenant_id);
    let list = usageByTenant.get(id);
    if (!list) usageByTenant.set(id, (list = []));
    list.push({
      day: String(u.day),
      model: String(u.model),
      runsCount: Number(u.runs_count),
      ownKeyRuns: Number(u.own_key_runs),
      inputTokens: Number(u.input_tokens),
      outputTokens: Number(u.output_tokens),
      vmMs: Number(u.vm_ms),
      agentMs: Number(u.agent_ms),
      costUsd: Number(u.cost_usd),
    });
  }
  const snapById = new Map<string, { slot: string; state: string; windows: string }>();
  for (const s of snaps!.results as Array<Record<string, unknown>>) {
    snapById.set(String(s.tenant_id), { slot: String(s.slot), state: String(s.state_json), windows: String(s.windows_json) });
  }
  const tenants: OpsHistoryTenant[] = [];
  let stale = 0;
  for (const r of regs!.results as Array<Record<string, unknown>>) {
    const id = String(r.tenant_id);
    const snap = snapById.get(id);
    if (!snap) continue; // Never captured (no profile, or failed every slot so far): the live path skips it too.
    if (snap.slot !== slot.slot) stale++;
    const state = JSON.parse(snap.state) as Omit<TenantOpsSnapshot, "usageDaily">;
    const windows = JSON.parse(snap.windows) as Record<string, OpsWindowStats>;
    const win = windowDays !== undefined ? windows[String(windowDays)] : undefined;
    if (windowDays !== undefined && !win) {
      throw new ApiError(503, "ops_window_not_rolled_up", `Tenant ${id}'s snapshot has no ${windowDays}-day window yet; the next slot adds it`);
    }
    tenants.push({
      reg: JSON.parse(String(r.registration_json)) as OpsRegisteredTenant,
      snapshot: { ...state, ...(win ?? {}), usageDaily: usageByTenant.get(id) ?? [] },
    });
  }
  return {
    tenants,
    registeredCount: slot.registered,
    failedCount: slot.failed,
    asOf: slot.as_of,
    snapshot: {
      source: "d1",
      as_of: new Date(slot.as_of).toISOString(),
      slot: slot.slot,
      age_seconds: Math.max(0, Math.round((Date.now() - slot.as_of) / 1000)),
      tenants: tenants.length,
      stale_tenants: stale,
      failed_tenants: slot.failed,
    },
  };
}

/** The registry as the newest complete slot saw it (the `tenants` report in D1 mode). */
export async function loadRollupRegistry(env: Env): Promise<{ tenants: OpsRegisteredTenant[]; snapshot: AdminSnapshotInfo }> {
  const d1 = db(env);
  const slot = await latestCompleteSlot(d1);
  const { results } = await d1.prepare(
    `SELECT registration_json FROM ops_registry WHERE seen_slot = ?1 ORDER BY position`,
  ).bind(slot.slot).all<{ registration_json: string }>();
  const tenants = results.map((r) => JSON.parse(r.registration_json) as OpsRegisteredTenant);
  return {
    tenants,
    snapshot: {
      source: "d1",
      as_of: new Date(slot.as_of).toISOString(),
      slot: slot.slot,
      age_seconds: Math.max(0, Math.round((Date.now() - slot.as_of) / 1000)),
      tenants: tenants.length,
      stale_tenants: 0,
      failed_tenants: slot.failed,
    },
  };
}

/** The newest slot row in any state (the rollup status endpoint without `slot`). */
export async function readLatestRollupSlot(env: Env): Promise<RollupSlotRow | null> {
  return db(env).prepare(`SELECT * FROM ops_rollup_slots ORDER BY as_of DESC, slot DESC LIMIT 1`).first<RollupSlotRow>();
}

/** One customer-health list, in the slot's clock, into D1. */
export async function captureCustomerHealth(env: Env, slot: string, asOf: number, days: number, limit: number): Promise<void> {
  const report = await buildNewCustomers(env, days, limit, asOf);
  await db(env).prepare(
    `INSERT INTO ops_customer_health (days, list_limit, slot, as_of, report_json) VALUES (?1, ?2, ?3, ?4, ?5)
     ON CONFLICT (days, list_limit) DO UPDATE SET slot = excluded.slot, as_of = excluded.as_of, report_json = excluded.report_json`,
  ).bind(days, limit, slot, asOf, JSON.stringify(report)).run();
}

/** The customer-health new-customers list from D1 (list mode in D1 mode), with when it was read. */
export async function loadRollupCustomerHealth(env: Env, days: number, limit: number): Promise<AdminCustomerHealthReport> {
  if (!OPS_ROLLUP_CUSTOMER_HEALTH.some(([d, l]) => d === days && l === limit)) {
    throw new ApiError(
      400,
      "ops_window_not_rolled_up",
      `The ops rollup keeps the new-customers list for ${OPS_ROLLUP_CUSTOMER_HEALTH.map(([d, l]) => `days=${d}&limit=${l}`).join(", ")}; ` +
        "ask for one of those, or add source=live",
    );
  }
  let row: { slot: string; as_of: number; report_json: string } | null;
  try {
    row = await db(env).prepare(`SELECT slot, as_of, report_json FROM ops_customer_health WHERE days = ?1 AND list_limit = ?2`)
      .bind(days, limit).first();
  } catch (error) {
    if (/no such table/i.test(error instanceof Error ? error.message : String(error))) {
      throw new ApiError(503, "ops_db_not_migrated", "OPS_DB has no rollup tables: apply worker/migrations/ops (wrangler d1 migrations apply OPS_DB)");
    }
    throw error;
  }
  if (!row) {
    throw new ApiError(503, "ops_rollup_pending", "No hourly ops rollup slot has kept this list yet; POST /v2/admin/ops/rollup starts one now");
  }
  const report = JSON.parse(row.report_json) as AdminCustomerHealthReport;
  return {
    ...report,
    snapshot: {
      source: "d1",
      as_of: new Date(row.as_of).toISOString(),
      slot: row.slot,
      age_seconds: Math.max(0, Math.round((Date.now() - row.as_of) / 1000)),
      tenants: report.accounts.length,
      stale_tenants: 0,
      failed_tenants: report.excluded?.unreadable ?? 0,
    },
  };
}
