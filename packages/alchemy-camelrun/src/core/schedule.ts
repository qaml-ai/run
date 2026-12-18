// A schedule that starts a run of a session (`POST /v2/agents/:idOrKey/schedules`). Like `camelrun_schedule`: the POST
// upserts by schedule id, so every change but the session or a configured schedule id applies in place.

import type { AgentSchedule, ScheduleCreateInput } from "@camelai/run";
import { type Change, type Client, isNotFound, orNotFound } from "./api.ts";

export interface ScheduleInput {
  /** The session's id or key (`session.id`). Changing it, or switching between id and key, replaces the schedule. */
  agent: string;
  /** Default: generated (`sch_...`). Changing it replaces the schedule. */
  scheduleId?: string;
  prompt: string;
  /** At least one of intervalSeconds, cron and runAt. */
  intervalSeconds?: number;
  /** `0 9 * * 1-5`, in timeZone (default UTC). */
  cron?: string;
  /** IANA, such as `America/Chicago`. */
  timeZone?: string;
  /** Run once at this time (RFC 3339). A fired one-off schedule is gone from the session. */
  runAt?: string;
  /** Default true. */
  enabled?: boolean;
}

export interface ScheduleState {
  /** `<agent>/<schedule id>`, the Terraform import id. */
  id: string;
  agent: string;
  scheduleId: string;
  /** When it next fires (Unix ms). */
  nextDueAt: number | null;
}

export function scheduleChange(olds: ScheduleInput | undefined, news: ScheduleInput): Change {
  if (olds === undefined) return "update";
  if (olds.agent !== news.agent) return "replace";
  // Like RequiresReplaceIfConfigured: leaving scheduleId out keeps the generated one.
  if (news.scheduleId !== undefined && news.scheduleId !== olds.scheduleId) return "replace";
  return "update";
}

export function validateSchedule(input: ScheduleInput): void {
  if (input.intervalSeconds === undefined && input.cron === undefined && input.runAt === undefined) {
    throw new Error("A schedule needs at least one of intervalSeconds, cron and runAt");
  }
}

function toState(agent: string, s: AgentSchedule): ScheduleState {
  return { id: `${agent}/${s.id}`, agent, scheduleId: s.id, nextDueAt: s.nextDueAt ?? null };
}

export async function reconcileSchedule(client: Client, input: ScheduleInput, output: ScheduleState | undefined): Promise<ScheduleState> {
  validateSchedule(input);
  const id = input.scheduleId ?? output?.scheduleId;
  const body: ScheduleCreateInput = {
    prompt: input.prompt,
    enabled: input.enabled ?? true,
    ...(id !== undefined ? { id } : {}),
    ...(input.intervalSeconds !== undefined ? { intervalSeconds: input.intervalSeconds } : {}),
    ...(input.cron !== undefined ? { cronExpr: input.cron } : {}),
    ...(input.timeZone !== undefined ? { timeZone: input.timeZone } : {}),
    ...(input.runAt !== undefined ? { runAt: input.runAt } : {}),
  };
  // The SDK reaches schedules through an agent handle, so this is a GET of the agent and then the upsert.
  const agent = await client.agents.get(input.agent);
  return toState(input.agent, await agent.schedules.create(body));
}

export async function readSchedule(client: Client, output: ScheduleState | undefined): Promise<ScheduleState | undefined> {
  if (!output) return undefined;
  const agent = await orNotFound(client.agents.get(output.agent));
  if (!agent) return undefined;
  const found = (await agent.schedules.list()).find((s) => s.id === output.scheduleId);
  return found ? toState(output.agent, found) : undefined;
}

export async function deleteSchedule(client: Client, state: ScheduleState): Promise<void> {
  const agent = await orNotFound(client.agents.get(state.agent));
  if (!agent) return; // the session is gone, and its schedules with it
  try {
    await agent.schedules.delete(state.scheduleId);
  } catch (err) {
    if (!isNotFound(err)) throw err;
  }
}
