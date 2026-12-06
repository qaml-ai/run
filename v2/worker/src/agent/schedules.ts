// AgentDO schedules.
// Moved verbatim from the AgentDO class: each function takes the instance as `t` (see ./context.ts).
import type { Agent } from "./context.ts";
import { randomId } from "../crypto.ts";
import { computeNextScheduleDue, validateCronExpression, validateScheduleTimeZone } from "../schedules.ts";
import { ApiError, type ScheduleRecord } from "../types.ts";
import { assertNotDeleting } from "./deletion.ts";

export async function listSchedules(t: Agent): Promise<{ schedules: ScheduleRecord[] }> {
  t.ensureSql();
  const rows = t.ctx.storage.sql
    .exec<{
      id: string;
      interval_seconds: number | null;
      cron_expr: string | null;
      time_zone: string | null;
      prompt: string;
      next_due_at: number;
      enabled: number;
    }>(`SELECT * FROM schedules ORDER BY next_due_at ASC`)
    .toArray();
  const schedules: ScheduleRecord[] = rows.map((r) => ({
    id: r.id,
    intervalSeconds: r.interval_seconds,
    cronExpr: r.cron_expr,
    ...(r.time_zone ? { timeZone: r.time_zone } : {}),
    prompt: r.prompt,
    nextDueAt: r.next_due_at,
    enabled: Boolean(r.enabled),
  }));
  return { schedules };
}

export async function createSchedule(t: Agent, body: {
    id?: string;
    intervalSeconds?: number;
    cron?: string;
    cronExpr?: string;
    timeZone?: string;
    runAt?: string | number;
    enabled?: boolean;
    prompt: string;
  }): Promise<ScheduleRecord> {
  assertNotDeleting(t);
  t.ensureSql();
  if (!body.prompt?.trim()) {
    throw new ApiError(400, "invalid_request", "`prompt` is required for schedule");
  }
  const intervalSeconds =
    typeof body.intervalSeconds === "number" && body.intervalSeconds > 0
      ? Math.floor(body.intervalSeconds)
      : null;
  if (
    (body.cron !== undefined && typeof body.cron !== "string") ||
    (body.cronExpr !== undefined && typeof body.cronExpr !== "string")
  ) {
    throw new ApiError(400, "invalid_request", "`cron`/`cronExpr` must be a string");
  }
  const rawCron = (body.cronExpr ?? body.cron)?.trim() || null;
  const cronExpr = rawCron ? validateCronExpression(rawCron) : null;
  const timeZone = validateScheduleTimeZone(body.timeZone);
  let parsedRunAt: number | null = null;
  if (body.runAt !== undefined && body.runAt !== null && body.runAt !== "") {
    const ms = typeof body.runAt === "number" ? body.runAt : Date.parse(body.runAt);
    if (!Number.isFinite(ms) || ms <= 0) {
      throw new ApiError(400, "invalid_request", "`runAt` must be a valid ISO timestamp or Unix ms");
    }
    parsedRunAt = Math.floor(ms);
  }
  if (!intervalSeconds && !cronExpr && parsedRunAt === null) {
    throw new ApiError(
      400,
      "invalid_request",
      "Provide `intervalSeconds`, `cron`/`cronExpr`, or `runAt`",
    );
  }

  const id = body.id?.trim() || randomId("sch", 6);
  const enabled = body.enabled !== false;
  const nextDueAt =
    parsedRunAt !== null && !intervalSeconds && !cronExpr
      ? parsedRunAt
      : computeNextScheduleDue(intervalSeconds, cronExpr, Date.now(), timeZone);
  t.ctx.storage.sql.exec(
    `INSERT INTO schedules (id, interval_seconds, cron_expr, time_zone, prompt, next_due_at, enabled)
       VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7)
       ON CONFLICT(id) DO UPDATE SET
         interval_seconds = excluded.interval_seconds,
         cron_expr = excluded.cron_expr,
         time_zone = excluded.time_zone,
         prompt = excluded.prompt,
         next_due_at = excluded.next_due_at,
         enabled = excluded.enabled`,
    id,
    intervalSeconds,
    cronExpr,
    timeZone ?? null,
    body.prompt.trim(),
    nextDueAt,
    enabled ? 1 : 0,
  );
  await t.scheduleNextAlarm();
  return {
    id,
    intervalSeconds,
    cronExpr,
    ...(timeZone ? { timeZone } : {}),
    prompt: body.prompt.trim(),
    nextDueAt,
    enabled,
  };
}

export async function deleteSchedule(t: Agent, scheduleId: string): Promise<{ deleted: true }> {
  t.ensureSql();
  t.ctx.storage.sql.exec(`DELETE FROM schedules WHERE id = ?1`, scheduleId);
  await t.scheduleNextAlarm();
  return { deleted: true };
}
