// Leaf module for TenantDO's `cma.deployment` facade timer (`lib/compat-timers.ts`), kept free of the Hono routes and
// provider SDKs so `entry-tenant.ts` (`camelrun-v2-prod-tenant`) can register it without bloating TenantDO cold starts.
import { durableTask, durableTaskId } from "../../lib/durable-task.ts";
import { computeNextScheduleDue } from "../../schedules.ts";
import { getTenantStub } from "../../tenant-rpc.ts";
import type { Env } from "../../types.ts";

export const NS_DEPLOYMENT = "cma.deployment";

type Json = Record<string, unknown>;

/** The params of one slot's task (`deployment-workflow.ts`). */
export interface DeploymentSlot {
  v: 1;
  tenantId: string;
  deploymentId: string;
  /** The slot (Unix ms): the instant the cron matched, before any delay. */
  scheduledAt: number;
}

/** The durable task of one scheduled slot. */
export function deploymentSlotTaskId(tenantId: string, deploymentId: string, scheduledAt: number): Promise<string> {
  return durableTaskId("cmad", tenantId, deploymentId, scheduledAt);
}

/** When the schedule fires next after `from` (Unix ms). */
export function nextDeploymentOccurrence(schedule: Json, from: number): number {
  return computeNextScheduleDue(null, String(schedule.expression), from, String(schedule.timezone));
}

/**
 * The deployment's timer fired (TenantDO's alarm, `registerCompatTimer` in index.ts and entry-tenant.ts). It starts the
 * slot's task, whose id makes the slot run once (a retried alarm keeps `dueAt` and finds the task), and returns the
 * next slot. A slot that fires late (a TenantDO that updated late, an outage) runs once, late; the slots it missed are
 * not backfilled. Without an engine for the task this throws its 503 and the alarm retries.
 */
export async function fireAnthropicDeployment(env: Env, tenantId: string, id: string, dueAt: number, now = Date.now()): Promise<number | null> {
  const tenant = getTenantStub(env, tenantId);
  const d = (await tenant.compatGet(NS_DEPLOYMENT, id)) as { deployment?: Json } | null;
  const p = d?.deployment;
  if (!p || p.archived_at || p.paused_reason || !p.schedule) return null;
  const slot: DeploymentSlot = { v: 1, tenantId, deploymentId: id, scheduledAt: dueAt };
  await durableTask<DeploymentSlot>(env, "anthropic_deployment").start(await deploymentSlotTaskId(tenantId, id, dueAt), slot);
  return nextDeploymentOccurrence(p.schedule as Json, Math.max(now, dueAt));
}
