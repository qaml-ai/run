import { AUTO_TOP_UP_JOB } from "../auto-top-up.ts";
import { autoTopUpAlarm } from "./auto-top-up.ts";
import type { TenantState } from "./runtime.ts";
import { type AlarmJob, type AlarmJobOutcome } from "../lib/alarm-jobs.ts";
import { readProfileOrNull } from "./profile.ts";
import { resolvePendingCosts } from "./pending-costs.ts";
import { abuseAlarm } from "./abuse.ts";
import { fireCompatTimers } from "./timers.ts";

/**
 * TenantDO's jobs on its one alarm (`lib/alarm-jobs.ts`). Each keeps its own due time, so scheduling one never moves
 * another: before 2026-12-02 every caller set the shared alarm by hand, and `unsuspendAbuse` setting it a minute out
 * postponed a pending-cost lookup due in two seconds; facade timers (`compat_timers`) could fire a minute late.
 */
export const TENANT_ABUSE_JOB = "tenant:abuse";

export const TENANT_PENDING_COSTS_JOB = "tenant:pending-costs";

export const TENANT_COMPAT_TIMERS_JOB = "tenant:compat-timers";

export const TENANT_ALARM_JOBS = [TENANT_ABUSE_JOB, TENANT_PENDING_COSTS_JOB, TENANT_COMPAT_TIMERS_JOB] as const;

export type TenantAlarmJobId = (typeof TENANT_ALARM_JOBS)[number] | typeof AUTO_TOP_UP_JOB;

/** A job that threw runs again this much later (or sooner, when a caller asked for it while it ran). */
const TENANT_JOB_RETRY_MS = 60_000;

/**
 * Run job `id` no later than `at`. An earlier due time wins; a job running now takes the request into the time it
 * reschedules itself to, so a request made while it runs is never lost.
 */
export async function scheduleJob(runtime: TenantState, id:TenantAlarmJobId,at:number):Promise<void> {
  if(runtime.runningJobs.has(id)) {
    const asked=runtime.runningJobs.get(id);
    runtime.runningJobs.set(id,asked==null?at:Math.min(asked,at));
    return;
  }
  const due=runtime.alarmJobs.dueAt(id);
  if(due!==undefined && due<=at) return;
  await runtime.alarmJobs.push({id,fn:id,time:at,retry:"retry"});
}

/** Make every TenantDO job due now, as the shared alarm ran them all before (test fixtures drive the alarm by hand). */
export async function makeAlarmJobsDue(runtime: TenantState):Promise<void> {
  for(const id of TENANT_ALARM_JOBS) await runtime.alarmJobs.push({id,fn:id,time:runtime.now(),retry:"retry"});
}

export async function alarm(runtime: TenantState): Promise<void> {
  runtime.alarmJobs.noteAlarmFired();
  // An alarm set by hand before the jobs existed (the release before 2026-12-02) finds no job rows: run both once,
  // as that alarm did; each reschedules itself if it has more to do.
  if(runtime.alarmJobs.list().length===0 && readProfileOrNull(runtime)) {
    for(const id of TENANT_ALARM_JOBS) runtime.alarmJobs.pushSync({id,fn:id,time:runtime.now(),retry:"retry"});
  }
  await runtime.alarmJobs.runDue((job)=>runAlarmJob(runtime, job));
}

async function runAlarmJob(runtime: TenantState, job:AlarmJob):Promise<AlarmJobOutcome> {
  const id=job.id as TenantAlarmJobId;
  runtime.runningJobs.set(id,null);
  let next:number|null;
  try {
    if(id===TENANT_ABUSE_JOB) next=await abuseAlarm(runtime);
    else if (id === AUTO_TOP_UP_JOB) next = await autoTopUpAlarm(runtime);
    else if(id===TENANT_PENDING_COSTS_JOB) next=await resolvePendingCosts(runtime);
    else if(id===TENANT_COMPAT_TIMERS_JOB) next=await fireCompatTimers(runtime);
    else {
      console.error(JSON.stringify({ event: "tenant_alarm_job_unknown", jobId: job.id, fn: job.fn }));
      next=null;
    }
  } catch(error) {
    const event=id===TENANT_PENDING_COSTS_JOB?"pending_cost_resolve_failed":id===TENANT_COMPAT_TIMERS_JOB?"compat_timers_failed":"tenant_alarm_job_failed";
    console.error(JSON.stringify({ event, jobId: job.id, error: error instanceof Error ? error.message : String(error) }));
    next=runtime.now()+TENANT_JOB_RETRY_MS;
  }
  const asked=runtime.runningJobs.get(id) ?? null;
  runtime.runningJobs.delete(id);
  const at=next===null?asked:asked===null?next:Math.min(next,asked);
  return at===null?undefined:{rescheduleAt:at};
}
