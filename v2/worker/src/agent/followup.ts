// Run follow-up signals in the AgentDO (`run-followup.ts` classifies): one counts-only `run_followup` analytics point
// per finished primary run, written when the agent admits a later run, when it is deleted, or by the admin backfill
// (`POST /v2/admin/ops/run-followup/backfill`). Only tenants in RUN_FOLLOWUP_TENANT_IDS (default empty) take part.
//
// Prompts are read here and nowhere else: what leaves this object is a class, booleans, a similarity and a gap.
import type { Agent } from "./context.ts";
import { recordCamelRunAnalytics } from "../analytics.ts";
import {
  addToTally,
  AUTOMATED_REPEATS,
  classifyRunFollowups,
  emptyTally,
  normalizePrompt,
  PROMPT_CHARS,
  runFollowupEnabled,
  TERMINAL_AFTER_MS,
  type FollowupClass,
  type FollowupContext,
  type FollowupRun,
  type FollowupTally,
  type RunFollowup,
} from "../run-followup.ts";

/** runtime_kv: the last run settled ({ startedAt, id }), and the owner's recent config edit times. */
export const FOLLOWUP_CURSOR_KEY = "run_followup_cursor";
const FOLLOWUP_EDITS_KEY = "run_followup_config_edits";
const EDITS_KEPT = 50;
/** Rows read per page, and at most per call (a backfill of a long history continues on the next call). */
const PAGE = 500;
const MAX_RUNS_PER_CALL = 20_000;

export interface FollowupPass {
  tenantId: string;
  agentId: string;
  tally: FollowupTally;
  /** Run ids per class (at most `sample` each, newest last). Ids only. */
  samples: Record<FollowupClass, string[]>;
  /** False when the call stopped at its run budget with history left to read. */
  done: boolean;
}

function readKv(t: Agent, key: string): string | null {
  return t.ctx.storage.sql.exec<{ v: string }>(`SELECT v FROM runtime_kv WHERE k = ?1 LIMIT 1`, key).toArray()[0]?.v ?? null;
}

function writeKv(t: Agent, key: string, value: string): void {
  t.ctx.storage.sql.exec(`INSERT INTO runtime_kv (k, v) VALUES (?1, ?2) ON CONFLICT(k) DO UPDATE SET v = excluded.v`, key, value);
}

function readEdits(t: Agent): number[] {
  try {
    const parsed = JSON.parse(readKv(t, FOLLOWUP_EDITS_KEY) ?? "[]") as unknown;
    return Array.isArray(parsed) ? parsed.filter((v): v is number => typeof v === "number" && Number.isFinite(v)) : [];
  } catch {
    return [];
  }
}

/** JSON with sorted keys, without the timestamps a write always moves. */
function canonicalConfig(value: unknown): string {
  const sort = (v: unknown): unknown =>
    Array.isArray(v) ? v.map(sort)
      : v && typeof v === "object"
        ? Object.fromEntries(Object.keys(v).sort().filter((k) => k !== "updatedAt" && k !== "engine").map((k) => [k, sort((v as Record<string, unknown>)[k])]))
        : v;
  return JSON.stringify(sort(JSON.parse(JSON.stringify(value ?? null))));
}

/**
 * An existing agent's config was written through initAgent (an owner's update, or an upsert by key that may change
 * nothing). Recorded as an edit only when the config changed, and only for allowlisted tenants.
 */
export function noteConfigEdit<T extends { tenantId: string }>(t: Agent, before: unknown, after: T, at = Date.now()): void {
  try {
    if (!runFollowupEnabled(t.env, after.tenantId)) return;
    if (canonicalConfig(before) === canonicalConfig(after)) return;
    writeKv(t, FOLLOWUP_EDITS_KEY, JSON.stringify([...readEdits(t), at].slice(-EDITS_KEPT)));
  } catch (error) {
    console.warn({ message: "run_followup config edit not recorded", error: error instanceof Error ? error.message : String(error) });
  }
}

type Row = {
  id: string;
  status: string;
  prompt: string;
  started_at: number;
  ended_at: number | null;
  idempotency_key: string | null;
  origin_json: string | null;
};

/**
 * Classifies and records every finished run after the cursor that can be decided now, and moves the cursor past them.
 * Null when the tenant is not allowlisted. Never throws: a failure is logged and the cursor stays where it was.
 */
export function emitRunFollowups(
  t: Agent,
  opts: { source: "live" | "backfill"; now?: number; deletedAt?: number | null; sample?: number },
): FollowupPass | null {
  let cfg: ReturnType<Agent["readConfigOrNull"]>;
  try {
    cfg = t.readConfigOrNull();
  } catch {
    return null;
  }
  if (!cfg || !runFollowupEnabled(t.env, cfg.tenantId)) return null;
  const pass: FollowupPass = {
    tenantId: cfg.tenantId, agentId: cfg.id, tally: emptyTally(),
    samples: { accepted: [], regretted: [], abandoned: [] }, done: true,
  };
  try {
    t.ensureSql();
    const sql = t.ctx.storage.sql;
    const now = opts.now ?? Date.now();
    const deletedAt = opts.deletedAt ?? null;
    const sample = Math.max(0, Math.min(200, opts.sample ?? 0));
    let ctx: FollowupContext | null = null;
    let automatedPrompts: Set<string> | null = null;

    let cursor = (() => {
      try {
        const c = JSON.parse(readKv(t, FOLLOWUP_CURSOR_KEY) ?? "null") as { startedAt?: unknown; id?: unknown } | null;
        return c && typeof c.startedAt === "number" && typeof c.id === "string" ? { startedAt: c.startedAt, id: c.id } : null;
      } catch {
        return null;
      }
    })();
    let read = 0;
    for (;;) {
      const rows = sql.exec<Row>(
        `SELECT id, status, substr(prompt, 1, ${PROMPT_CHARS}) AS prompt, started_at, ended_at, idempotency_key, origin_json
           FROM runs
          WHERE batched_into IS NULL AND (?1 IS NULL OR started_at > ?1 OR (started_at = ?1 AND id > ?2))
          ORDER BY started_at ASC, id ASC
          LIMIT ${PAGE + 1}`,
        cursor?.startedAt ?? null,
        cursor?.id ?? "",
      ).toArray();
      if (rows.length === 0) break;
      const first = rows[0]!;
      const firstFinished =
        (first.status === "completed" || first.status === "failed" || first.status === "cancelled") &&
        first.ended_at !== null;
      if (
        (!firstFinished && now - first.started_at <= TERMINAL_AFTER_MS) ||
        (firstFinished && rows.length === 1 && deletedAt === null && now - first.ended_at! <= TERMINAL_AFTER_MS)
      ) {
        break;
      }
      if (!ctx) {
        ctx = { now, configEdits: readEdits(t), deletedAt };
        // Backfill: the stored config's last update stands in for owner edits from before they were recorded. It can also
        // be an internal write (repository setup, a default-model change), so live passes never use it.
        const updatedAt = opts.source === "backfill"
          ? sql.exec<{ updated_at: number }>(`SELECT updated_at FROM config WHERE id = 1`).toArray()[0]?.updated_at
          : undefined;
        if (typeof updatedAt === "number" && updatedAt > (cfg.createdAt ?? 0) && !ctx.configEdits.includes(updatedAt)) {
          ctx.configEdits.push(updatedAt);
        }
        automatedPrompts = new Set<string>();
        for (const row of sql.exec<{ p: string }>(`SELECT substr(prompt, 1, ${PROMPT_CHARS}) AS p FROM schedules`)) {
          automatedPrompts.add(normalizePrompt(row.p));
        }
        for (const row of sql.exec<{ p: string }>(
          `SELECT substr(prompt, 1, ${PROMPT_CHARS}) AS p FROM runs WHERE batched_into IS NULL
             GROUP BY p HAVING COUNT(*) >= ${AUTOMATED_REPEATS} LIMIT 500`,
        )) {
          automatedPrompts.add(normalizePrompt(row.p));
        }
      }
      const complete = rows.length <= PAGE;
      const steered = new Set(
        sql.exec<{ id: string }>(
          `SELECT DISTINCT batched_into AS id FROM runs WHERE while_running = 'steer' AND batched_into IS NOT NULL AND started_at >= ?1`,
          first.started_at,
        ).toArray().map((r) => r.id),
      );
      const runs: FollowupRun[] = rows.map((row) => ({
        id: row.id,
        status: row.status,
        prompt: row.prompt,
        startedAt: row.started_at,
        endedAt: row.ended_at,
        automated: isAutomated(row, automatedPrompts!),
        steered: steered.has(row.id),
      }));
      const { results, consumed } = classifyRunFollowups(runs, ctx, complete);
      for (const f of results) {
        record(t, cfg.tenantId, cfg.id, f, opts.source);
        addToTally(pass.tally, f);
        if (sample > 0) {
          const list = pass.samples[f.class];
          if (f.runStatus === "completed") {
            list.push(f.runId);
            if (list.length > sample) list.shift();
          }
        }
      }
      if (consumed > 0) {
        const lastRow = rows[consumed - 1]!;
        cursor = { startedAt: lastRow.started_at, id: lastRow.id };
        writeKv(t, FOLLOWUP_CURSOR_KEY, JSON.stringify(cursor));
      }
      read += consumed;
      const settledPage = consumed === (complete ? rows.length : rows.length - 1);
      if (complete || !settledPage) break;
      if (read >= MAX_RUNS_PER_CALL) {
        pass.done = false;
        break;
      }
    }
  } catch (error) {
    console.warn({ message: "run_followup pass failed", agentId: cfg.id, error: error instanceof Error ? error.message : String(error) });
  }
  return pass;
}

/** A schedule's prompt, an HTTP webhook delivery, or a prompt that recurs in this agent's runs. */
function isAutomated(row: Row, automatedPrompts: Set<string>): boolean {
  if (automatedPrompts.size > 0 && automatedPrompts.has(normalizePrompt(row.prompt))) return true;
  if (row.origin_json) {
    try {
      const origin = JSON.parse(row.origin_json) as { channel?: { kind?: unknown } };
      if (origin.channel?.kind === "http") return true;
    } catch {}
    return false;
  }
  // An HTTP inbound delivery without an end user has a channel idempotency key and no origin.
  return (row.idempotency_key ?? "").startsWith("channel:");
}

/**
 * Analytics Engine `run_followup`: blob5 (status) the class, blob7 (errorCode) the run's own status, blob9
 * (definitionSlug) live or backfill, double1 the gap in ms (-1: no next run), double12..20 similarity (-1: none),
 * reask, correction, steered, cancelled, config_edit, deleted, terminal, automated (0 or 1).
 */
function record(t: Agent, tenantId: string, agentId: string, f: RunFollowup, source: "live" | "backfill"): void {
  const flag = (b: boolean) => (b ? 1 : 0);
  recordCamelRunAnalytics(t.env, {
    event: "run_followup",
    tenantId,
    agentId,
    runId: f.runId,
    status: f.class,
    errorCode: f.runStatus,
    definitionSlug: source,
    durationMs: f.gapMs ?? -1,
    phaseMs: [
      f.similarity ?? -1, flag(f.reask), flag(f.correction), flag(f.steered), flag(f.cancelled),
      flag(f.configEdit), flag(f.deleted), flag(f.terminal), flag(f.automated),
    ],
  });
}
