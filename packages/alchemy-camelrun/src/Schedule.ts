import { isResolved } from "alchemy/Diff";
import * as Provider from "alchemy/Provider";
import { Resource } from "alchemy/Resource";
import * as Effect from "effect/Effect";
import { call } from "./Client.ts";
import * as core from "./core/schedule.ts";
import type { Providers } from "./Providers.ts";

export type ScheduleProps = core.ScheduleInput;
export type ScheduleAttributes = core.ScheduleState;

export type Schedule = Resource<"CamelRun.Schedule", ScheduleProps, ScheduleAttributes, never, Providers>;

/**
 * A schedule that starts a run of a session (`POST /v2/agents/:idOrKey/schedules`), every `intervalSeconds`, on a
 * `cron` expression, or once at `runAt`. The POST upserts by schedule id, so changes apply in place; a new `agent`
 * (or a configured `scheduleId`) replaces it.
 *
 * ```typescript
 * yield* CamelRun.Schedule("daily-report", {
 *   agent: support.id,
 *   prompt: "Summarize yesterday's tickets and post the report.",
 *   cron: "0 9 * * 1-5",
 *   timeZone: "America/Chicago",
 * });
 * ```
 */
export const Schedule = Resource<Schedule>("CamelRun.Schedule");

export const ScheduleProvider = () =>
  Provider.succeed(Schedule, {
    stables: ["agent", "scheduleId", "id"],
    diff: Effect.fn(function* ({ olds, news }) {
      if (!isResolved(news)) return undefined;
      return core.scheduleChange(olds, news) === "replace" ? ({ action: "replace" } as const) : undefined;
    }),
    read: Effect.fn(function* ({ output }) {
      if (!output) return undefined;
      return yield* call(`Reading schedule ${output.id}`, (c) => core.readSchedule(c, output));
    }),
    reconcile: Effect.fn(function* ({ news, output }) {
      return yield* call(`Saving a schedule of session ${news.agent}`, (c) => core.reconcileSchedule(c, news, output));
    }),
    delete: Effect.fn(function* ({ output }) {
      yield* call(`Deleting schedule ${output.id}`, (c) => core.deleteSchedule(c, output));
    }),
  });
