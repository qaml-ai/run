import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import { randomId } from "../crypto.ts";
import { BadRequestError, toApiError } from "../effect/errors.ts";
import { computeNextScheduleDue, validateCronExpression, validateScheduleTimeZone } from "../schedules.ts";
import type { ScheduleRecord } from "../types.ts";

export interface CreateScheduleInput {
  id?: string;
  intervalSeconds?: number;
  cron?: string;
  cronExpr?: string;
  timeZone?: string;
  runAt?: string | number;
  enabled?: boolean;
  prompt: string;
}

interface AgentSchedulesHost {
  sql(): SqlStorage;
  ensureSql(): void;
  assertNotDeleting(): void;
  scheduleNextAlarm(): Promise<void>;
}

const invalidRequest = (message: string) => Effect.fail(new BadRequestError({ code: "invalid_request", message }));

export function makeAgentSchedules(host: AgentSchedulesHost) {
  const scheduleNextAlarm = () => Effect.promise(() => host.scheduleNextAlarm());

  const list = Effect.fn("AgentSchedules.list")(function*() {
    yield* Effect.sync(host.ensureSql);
    const rows = host.sql()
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
  });

  const create = Effect.fn("AgentSchedules.create")(function*(body: CreateScheduleInput) {
    host.assertNotDeleting();
    host.ensureSql();
    if (!body.prompt?.trim()) {
      return yield* invalidRequest("`prompt` is required for schedule");
    }
    const intervalSeconds =
      typeof body.intervalSeconds === "number" && body.intervalSeconds > 0
        ? Math.floor(body.intervalSeconds)
        : null;
    if (
      (body.cron !== undefined && typeof body.cron !== "string") ||
      (body.cronExpr !== undefined && typeof body.cronExpr !== "string")
    ) {
      return yield* invalidRequest("`cron`/`cronExpr` must be a string");
    }
    const rawCron = (body.cronExpr ?? body.cron)?.trim() || null;
    const cronExpr = rawCron ? validateCronExpression(rawCron) : null;
    const timeZone = validateScheduleTimeZone(body.timeZone);
    let parsedRunAt: number | null = null;
    if (body.runAt !== undefined && body.runAt !== null && body.runAt !== "") {
      const ms = typeof body.runAt === "number" ? body.runAt : Date.parse(body.runAt);
      if (!Number.isFinite(ms) || ms <= 0) {
        return yield* invalidRequest("`runAt` must be a valid ISO timestamp or Unix ms");
      }
      parsedRunAt = Math.floor(ms);
    }
    if (!intervalSeconds && !cronExpr && parsedRunAt === null) {
      return yield* invalidRequest("Provide `intervalSeconds`, `cron`/`cronExpr`, or `runAt`");
    }

    const id = body.id?.trim() || randomId("sch", 6);
    const enabled = body.enabled !== false;
    const nextDueAt =
      parsedRunAt !== null && !intervalSeconds && !cronExpr
        ? parsedRunAt
        : computeNextScheduleDue(intervalSeconds, cronExpr, (yield* Clock.currentTimeMillis), timeZone);
    host.sql().exec(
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
    yield* scheduleNextAlarm();
    return {
      id,
      intervalSeconds,
      cronExpr,
      ...(timeZone ? { timeZone } : {}),
      prompt: body.prompt.trim(),
      nextDueAt,
      enabled,
    };
  });

  const remove = Effect.fn("AgentSchedules.delete")(function*(scheduleId: string) {
    host.ensureSql();
    host.sql().exec(`DELETE FROM schedules WHERE id = ?1`, scheduleId);
    yield* scheduleNextAlarm();
    return { deleted: true as const };
  });

  return {
    list: (): Promise<{ schedules: ScheduleRecord[] }> => Effect.runPromise(list()),
    create: (body: CreateScheduleInput): Promise<ScheduleRecord> =>
      Effect.runPromise(create(body).pipe(Effect.mapError(toApiError))),
    delete: (scheduleId: string): Promise<{ deleted: true }> => Effect.runPromise(remove(scheduleId)),
  };
}
