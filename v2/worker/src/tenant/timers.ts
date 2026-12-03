import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import { DoSqlite } from "../effect/do-sqlite.ts";
import type { TenantState } from "./runtime.ts";
import { COMPAT_TIMER_RETRY_MS, COMPAT_TIMERS_PER_ALARM, compatTimerHandler } from "../lib/compat-timers.ts";
import { requireProfile, readProfileOrNull } from "./profile.ts";
import { TENANT_COMPAT_TIMERS_JOB, scheduleJob } from "./alarms.ts";
import { BadRequestError } from "../effect/errors.ts";

// ---- Facade timers (`lib/compat-timers.ts`): the OpenAI Agents facade's new-session automations ----

/**
 * What this object's facade timers do (its own code's handlers): version 2 fires `existing_session` automations and
 * keeps an occurrence's `due_at` across retries (#1445). A caller on newer code than a deferred object checks this
 * before moving work onto a timer; an object on older code has no such method.
 */
export async function compatTimerFeatures(runtime: TenantState): Promise<{ version: number }> {
  return { version: 2 };
}

/** Sets (or, with null, removes) a facade timer, and arms the alarm for it. A change clears a pending retry. */
export async function compatTimerSet(runtime: TenantState, namespace: string, id: string, dueAt: number | null): Promise<void> {
  requireProfile(runtime);
  const sql = runtime.sql;
  if (dueAt === null) {
    sql.exec(`DELETE FROM compat_timers WHERE namespace = ?1 AND id = ?2`, namespace, id);
    return;
  }
  if (!Number.isFinite(dueAt)) throw new BadRequestError({ code: "invalid_request", message: "A timer's due time must be a number" });
  sql.exec(
    `INSERT INTO compat_timers (namespace, id, due_at, retry_at) VALUES (?1, ?2, ?3, NULL)
     ON CONFLICT(namespace, id) DO UPDATE SET due_at = excluded.due_at, retry_at = NULL`,
    namespace,
    id,
    Math.floor(dueAt),
  );
  await scheduleJob(runtime, TENANT_COMPAT_TIMERS_JOB, nextCompatTimerAt(runtime) ?? runtime.now());
}

const TimerDue = Schema.Struct({ due_at: Schema.Number });

const readTimerDue = Effect.fn("TenantTimers.readDue")(function*(namespace: string, id: string) {
  const db = yield* DoSqlite;
  const [row] = yield* db.queryDecoded(
    TimerDue, `SELECT due_at FROM compat_timers WHERE namespace = ?1 AND id = ?2`, namespace, id,
  );
  return row?.due_at ?? null;
});

/** When a facade timer is due next, or null (for tests and ops). */
export async function compatTimerGet(runtime: TenantState, namespace: string, id: string): Promise<number | null> {
  if (!readProfileOrNull(runtime)) return null;
  return runtime.runSync(readTimerDue(namespace, id));
}

/** When the facade timers' job is due next (at least 250 ms out), or null when no timer waits. */
function nextCompatTimerAt(runtime: TenantState): number | null {
  const next = runtime.sql.exec<{ due: number | null }>(`SELECT MIN(COALESCE(retry_at, due_at)) AS due FROM compat_timers`).one().due;
  return next === null ? null : Math.max(next, runtime.now() + 250);
}

/**
 * #1445: an OpenAI `existing_session` automation armed by code from before 2026-12-02 fires as a camelRun schedule on
 * its session's agent, which skips the session's spend limit. Each active one gets a facade timer due now; its handler
 * (`fireOpenAIAutomation`) removes that schedule and re-arms the automation on the timer. Runs when the object loads
 * its schema; the namespace is the OpenAI facade's (`oai.automation`).
 */
export function adoptLegacyAutomationSchedules(runtime: TenantState): void {
  const sql = runtime.sql;
  const adopted = sql.exec(
    `INSERT OR IGNORE INTO compat_timers (namespace, id, due_at)
     SELECT namespace, id, ?1 FROM compat_docs
      WHERE namespace = 'oai.automation'
        AND json_extract(doc_json, '$.automation.target.type') = 'existing_session'
        AND json_extract(doc_json, '$.automation.status') = 'active'
        AND json_extract(doc_json, '$.camel.scheduleId') IS NOT NULL`,
    runtime.now(),
  ).rowsWritten;
  if (adopted > 0) runtime.ctx.waitUntil(scheduleJob(runtime, TENANT_COMPAT_TIMERS_JOB, runtime.now()).catch(() => {}));
}

/**
 * Fires the facade timers that are due, oldest first, each through the handler its facade registered. A timer
 * moves to the time its handler returns only if nothing changed it meanwhile (an update, pause or delete during the
 * fire wins), so a fire never undoes a change made while it ran. A handler that throws is retried at `retry_at` with
 * the same `due_at`: the occurrence keeps its time (and its durable task id), however often its start is retried.
 * Returns when the job is due next, or null.
 */
export async function fireCompatTimers(runtime: TenantState): Promise<number | null> {
  if (!readProfileOrNull(runtime)) return null;
  const sql = runtime.sql;
  const due = sql
    .exec<{ namespace: string; id: string; due_at: number }>(
      `SELECT namespace, id, due_at FROM compat_timers WHERE COALESCE(retry_at, due_at) <= ?1
        ORDER BY COALESCE(retry_at, due_at) LIMIT ?2`,
      runtime.now(),
      COMPAT_TIMERS_PER_ALARM,
    )
    .toArray();
  const tenantId = requireProfile(runtime).id;
  const exec = { waitUntil: (p: Promise<unknown>) => runtime.ctx.waitUntil(p), passThroughOnException: () => {}, props: {} } as unknown as ExecutionContext;
  for (const row of due) {
    const handler = compatTimerHandler(row.namespace);
    let next: number | null = null;
    let failed = false;
    if (!handler) {
      console.error(JSON.stringify({ event: "compat_timer_no_handler", namespace: row.namespace, id: row.id }));
      failed = true;
    } else {
      try {
        next = await handler(runtime.env, exec, tenantId, row.id, row.due_at);
      } catch (error) {
        console.error(JSON.stringify({
          event: "compat_timer_failed",
          namespace: row.namespace,
          id: row.id,
          error: error instanceof Error ? error.message.slice(0, 300) : String(error).slice(0, 300),
        }));
        failed = true;
      }
    }
    if (failed) {
      sql.exec(
        `UPDATE compat_timers SET retry_at = ?4 WHERE namespace = ?1 AND id = ?2 AND due_at = ?3`,
        row.namespace,
        row.id,
        row.due_at,
        runtime.now() + COMPAT_TIMER_RETRY_MS,
      );
    } else if (next === null) {
      sql.exec(`DELETE FROM compat_timers WHERE namespace = ?1 AND id = ?2 AND due_at = ?3`, row.namespace, row.id, row.due_at);
    } else {
      sql.exec(
        `UPDATE compat_timers SET due_at = ?4, retry_at = NULL WHERE namespace = ?1 AND id = ?2 AND due_at = ?3`,
        row.namespace,
        row.id,
        row.due_at,
        Math.floor(next),
      );
    }
  }
  return nextCompatTimerAt(runtime);
}
