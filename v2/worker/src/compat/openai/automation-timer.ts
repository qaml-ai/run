// Leaf module for TenantDO's `oai.automation` facade timer (`lib/compat-timers.ts`), kept free of the Hono routes and
// provider SDKs so `entry-tenant.ts` (`camelrun-v2-prod-tenant`) can register it without bloating TenantDO cold starts.
import { getAgentStub } from "../../agent/shared.ts";
import { durableTask, durableTaskId } from "../../lib/durable-task.ts";
import { computeNextScheduleDue } from "../../schedules.ts";
import { getTenantStub } from "../../tenant-rpc.ts";
import type { Env } from "../../types.ts";

export const NS_AUTOMATION = "oai.automation";

type Json = Record<string, unknown>;

/** The params of one occurrence's `OpenAIAutomationWorkflow` (`automation-workflow.ts`). */
export interface AutomationOccurrence {
  v: 1;
  tenantId: string;
  automationId: string;
  dueAt: number;
}

/** When a `new_session` automation fires next after `from` (Unix ms), or null for a one-time one already past. */
export function nextAutomationOccurrence(auto: Json, from: number): number | null {
  if (auto.type === "periodic") return computeNextScheduleDue(null, String(auto.expression), from, String(auto.timezone));
  const at = Number(auto.run_at) * 1000;
  return at > from ? at : null;
}

export const automationOccurrenceId = (tenantId: string, automationId: string, dueAt: number) =>
  durableTaskId("auto", tenantId, automationId, dueAt);

/**
 * The facade timer of an automation fired (TenantDO's alarm, `registerCompatTimer` in index.ts and entry-tenant.ts).
 * The alarm does no delivery itself: it starts the occurrence's Workflow, `auto-<tenant>-<automation>-<dueAt>`, whose
 * instance id makes the occurrence run exactly once (a retried alarm finds `instance.already_exists`; TenantDO keeps
 * `dueAt` across retries), and says when the automation fires next. Without an engine for it this throws the engine's
 * 503 (`workflows_not_configured`, `durable_task_engine_not_selected`, ...), and the alarm retries; nothing is
 * delivered inline.
 *
 * An `existing_session` automation armed by older code still has a camelRun schedule on its session's agent (TenantDO
 * adopts it with a timer due now): that fire removes the schedule and re-arms the automation here, delivering nothing.
 */
export async function fireOpenAIAutomation(env: Env, tenantId: string, id: string, dueAt: number): Promise<number | null> {
  const tenant = getTenantStub(env, tenantId);
  const d = (await tenant.compatGet(NS_AUTOMATION, id)) as { automation: Json; camel: { scheduleId?: string | null; agentId?: string | null } } | null;
  if (!d || d.automation.status !== "active") return null;
  if (d.camel.scheduleId) {
    if (d.camel.agentId) await getAgentStub(env, d.camel.agentId).deleteSchedule(d.camel.scheduleId);
    d.camel.scheduleId = null;
    // The schedule ran a past `run_at` itself.
    const next = nextAutomationOccurrence(d.automation, Date.now());
    if (next === null && d.automation.type === "once") d.automation.status = "completed";
    await tenant.compatPut(NS_AUTOMATION, id, d, (d.automation.target as Json).type === "existing_session" ? String((d.automation.target as Json).session_id) : null);
    return next;
  }
  const task = durableTask<AutomationOccurrence>(env, "openai_automation");
  const next = nextAutomationOccurrence(d.automation, Math.max(Date.now(), dueAt));
  await task.start(await automationOccurrenceId(tenantId, id, dueAt), { v: 1, tenantId, automationId: id, dueAt });
  // A one-time automation's single occurrence is the Workflow's now: it marks the automation completed.
  return d.automation.type === "once" ? null : next;
}
