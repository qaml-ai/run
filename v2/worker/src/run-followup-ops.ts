/**
 * Run follow-up signals for operators (`run-followup.ts`, `agent/followup.ts`): the one-off backfill over an
 * allowlisted account's agents, and the `silent_failure_rate` customer health shows while the allowlist is not empty.
 * Counts and ids only: no prompt or answer leaves an AgentDO.
 */
import type { Hono } from "hono";
import type { AdminCustomerHealth } from "../../../shared/ops-types.ts";
import { getAgentStub } from "./agent/shared.ts";
import { verifyAdminHeader } from "./auth.ts";
import { ANALYTICS_DATASET, DEFAULT_ACCOUNT_ID } from "./canary.ts";
import { getTenantStub } from "./tenant-rpc.ts";
import { ApiError, type Env } from "./types.ts";
import { emptyTally, mergeTally, runFollowupAllowlist, type FollowupClass, type FollowupTally } from "./run-followup.ts";

const ID = /^[A-Za-z0-9_.:@-]{1,200}$/;
const FANOUT = 8;
const AGENTS_PER_CALL_DEFAULT = 100;
const AGENTS_PER_CALL_MAX = 200;
const SAMPLE_MAX = 200;

export type SilentFailureRate = NonNullable<AdminCustomerHealth["silent_failure_rate"]>;

/** Rates from a tally: regretted and covered shares of completed runs (null without one). */
export function followupRates(t: FollowupTally): { silent_failure_rate: number | null; coverage: number | null; class_rates: Record<FollowupClass, number | null> } {
  const share = (n: number) => (t.completed > 0 ? Number((n / t.completed).toFixed(4)) : null);
  return {
    silent_failure_rate: share(t.completedByClass.regretted),
    coverage: share(t.completedWithSignal),
    class_rates: {
      accepted: share(t.completedByClass.accepted),
      regretted: share(t.completedByClass.regretted),
      abandoned: share(t.completedByClass.abandoned),
    },
  };
}

// ---- silent_failure_rate (Analytics Engine run_followup points) ----

/**
 * One account's completed runs' follow-up classes in the window. doubles: 15 steered, 16 cancelled, 17 config edit,
 * 19 terminal (see agent/followup.ts). The window is when the point was written (a backfill writes them all at once).
 */
export function silentFailureSql(tenantId: string, days: number): string {
  if (!ID.test(tenantId)) throw new Error("invalid tenant id");
  return `SELECT blob5 AS class,
       SUM(_sample_interval) AS runs,
       SUM(IF(double19 = 0 OR double15 = 1 OR double16 = 1 OR double17 = 1, _sample_interval, 0)) AS with_signal
FROM ${ANALYTICS_DATASET}
WHERE timestamp >= NOW() - INTERVAL '${Math.max(1, Math.min(90, Math.floor(days)))}' DAY
  AND blob1 = 'run_followup'
  AND index1 = '${tenantId}'
  AND blob7 = 'completed'
GROUP BY class`;
}

export function parseSilentFailureRows(rows: Array<{ class?: unknown; runs?: unknown; with_signal?: unknown }>): SilentFailureRate {
  const counts: Record<FollowupClass, number> = { accepted: 0, regretted: 0, abandoned: 0 };
  let withSignal = 0;
  for (const row of rows) {
    const cls = row.class;
    if (cls !== "accepted" && cls !== "regretted" && cls !== "abandoned") continue;
    counts[cls] += Math.round(Number(row.runs) || 0);
    withSignal += Math.round(Number(row.with_signal) || 0);
  }
  const completed = counts.accepted + counts.regretted + counts.abandoned;
  const share = (n: number) => (completed > 0 ? Number((n / completed).toFixed(4)) : null);
  return { rate: share(counts.regretted), coverage: share(withSignal), completed, with_signal: withSignal, ...counts };
}

/**
 * Undefined (the field is left out) while RUN_FOLLOWUP_TENANT_IDS is empty; null for an account outside it or when
 * Analytics Engine cannot be read.
 */
export async function readSilentFailureRate(
  env: Env,
  tenantId: string,
  days: number,
  fetchImpl: typeof fetch = fetch,
): Promise<SilentFailureRate | null | undefined> {
  const allow = runFollowupAllowlist(env);
  if (allow.size === 0) return undefined;
  if (!allow.has(tenantId)) return null;
  const token = env.CF_ANALYTICS_API_TOKEN?.trim();
  if (!token) return null;
  const account = env.CF_ANALYTICS_ACCOUNT_ID?.trim() || DEFAULT_ACCOUNT_ID;
  try {
    const res = await fetchImpl(`https://api.cloudflare.com/client/v4/accounts/${account}/analytics_engine/sql`, {
      method: "POST",
      headers: { authorization: `Bearer ${token}` },
      body: silentFailureSql(tenantId, days),
      signal: AbortSignal.timeout(20_000),
    });
    if (!res.ok) {
      console.warn(JSON.stringify({ event: "silent_failure_rate_unavailable", tenantId, status: res.status }));
      return null;
    }
    return parseSilentFailureRows(((await res.json()) as { data?: [] }).data ?? []);
  } catch (error) {
    console.warn(JSON.stringify({ event: "silent_failure_rate_unavailable", tenantId, error: error instanceof Error ? error.message : String(error) }));
    return null;
  }
}

// ---- Backfill ----

type Sampled = { tenantId: string; agentId: string; runId: string };

export function registerRunFollowupRoutes(app: Hono<{ Bindings: Env }>): void {
  /**
   * Classifies an allowlisted account's history, one page of its agents per call: `{ tenantId, cursor?, limit?,
   * sample? }`. Each agent records each finished run once (a repeat skips what it already recorded). Answers counts,
   * rates, up to `sample` completed run ids per class (random among this page's), and `nextCursor` while agents remain.
   */
  app.post("/v2/admin/ops/run-followup/backfill", async (c) => {
    if (!verifyAdminHeader(c.env, c.req.raw)) throw new ApiError(401, "unauthorized", "Invalid or missing X-Admin-Key");
    const body = (await c.req.json().catch(() => ({}))) as { tenantId?: unknown; cursor?: unknown; limit?: unknown; sample?: unknown };
    const tenantId = typeof body.tenantId === "string" ? body.tenantId.trim() : "";
    if (!ID.test(tenantId)) throw new ApiError(400, "invalid_request", "`tenantId` must be an id");
    if (!runFollowupAllowlist(c.env).has(tenantId)) {
      throw new ApiError(403, "forbidden", "Run follow-up signals are off for this account (RUN_FOLLOWUP_TENANT_IDS)");
    }
    const limit = typeof body.limit === "number" && Number.isSafeInteger(body.limit)
      ? Math.max(1, Math.min(AGENTS_PER_CALL_MAX, body.limit)) : AGENTS_PER_CALL_DEFAULT;
    const sample = typeof body.sample === "number" && Number.isSafeInteger(body.sample)
      ? Math.max(0, Math.min(SAMPLE_MAX, body.sample)) : 30;
    const cursor = typeof body.cursor === "string" && body.cursor ? body.cursor : undefined;
    const tenant = getTenantStub(c.env, tenantId);
    if (!(await tenant.getProfile())) throw new ApiError(404, "account_not_found", "Account not found");
    const page = await tenant.listAgents({ order: "id", limit, ...(cursor ? { cursor } : {}) });
    const agents = page.agents.filter((a) => a.latestRun !== null);

    const tally = emptyTally();
    const pools: Record<FollowupClass, Sampled[]> = { accepted: [], regretted: [], abandoned: [] };
    const outcome = { read: 0, unfinished: 0, skipped: 0, failed: 0 };
    let next = 0;
    await Promise.all(Array.from({ length: Math.min(FANOUT, agents.length) }, async () => {
      while (next < agents.length) {
        const entry = agents[next++]!;
        try {
          const pass = await getAgentStub(c.env, entry.id).runFollowupBackfill({ sample });
          // Null: the agent is not configured, or not this tenant's. An object on older code throws (counted failed).
          if (!pass || pass.tenantId !== tenantId) { outcome.skipped++; continue; }
          outcome.read++;
          if (!pass.done) outcome.unfinished++;
          mergeTally(tally, pass.tally);
          for (const cls of ["accepted", "regretted", "abandoned"] as const) {
            for (const runId of pass.samples[cls]) pools[cls].push({ tenantId, agentId: pass.agentId, runId });
          }
        } catch {
          outcome.failed++;
        }
      }
    }));
    const pick = (list: Sampled[]) => {
      const copy = [...list];
      for (let i = copy.length - 1; i > 0; i--) {
        const j = Math.floor(Math.random() * (i + 1));
        [copy[i], copy[j]] = [copy[j]!, copy[i]!];
      }
      return copy.slice(0, sample);
    };
    const operator = c.req.header("x-ops-viewer")?.trim() || "operator";
    console.info(JSON.stringify({ event: "run_followup_backfill", tenantId, operator, agents: agents.length, ...outcome, runs: tally.runs }));
    return c.json({
      ok: true,
      tenantId,
      agents: { listed: page.agents.length, with_runs: agents.length, ...outcome },
      // Counts of runs recorded by this call (runs recorded by earlier calls or live are not counted again).
      tally,
      ...followupRates(tally),
      samples: { regretted: pick(pools.regretted), accepted: pick(pools.accepted), abandoned: pick(pools.abandoned) },
      ...(page.nextCursor ? { nextCursor: page.nextCursor } : {}),
    }, 200, { "Cache-Control": "no-store" });
  });
}
