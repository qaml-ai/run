import { AbuseStopWorkflow, AbuseUnsuspendWorkflow } from "./abuse-workflows.ts";
import { AgentDeletionWorkflow } from "./agent-deletion-workflow.ts";
import { tryCamelRunApi } from "./api/index.ts";
import { runScheduledMonitoring } from "./canary.ts";
import { receiveChannelEmail } from "./channels/email-inbound.ts";
import { OpenAIAutomationWorkflow, registerAutomationInternalFetch } from "./compat/openai/automation-workflow.ts";
import { fireOpenAIAutomation } from "./compat/openai/routes.ts";
import { AnthropicDeploymentWorkflow, registerDeploymentInternalFetch } from "./compat/anthropic/deployment-workflow.ts";
import { fireAnthropicDeployment } from "./compat/anthropic/deployments.ts";
import { onDeploymentEvent, type DeploymentLifecycleType, type DeploymentRunEventType } from "./compat/anthropic/deployment-events.ts";
import { cmaDeploymentRunWebhook, cmaDeploymentWebhook } from "./compat/anthropic/webhook-events.ts";
import { runCustomerAttentionMonitor } from "./customer-health.ts";
import { runTaskWithTelemetry } from "./effect/telemetry.ts";
import { isDeadLetterQueue, processDeadLetterBatch } from "./events-dlq.ts";
import { registerCompatTimer } from "./lib/compat-timers.ts";
import { registerDurableWorkflows } from "./lib/durable-task.ts";
import { runNewCustomerAlerts } from "./new-customer-alerts.ts";
import { OpsRollupWorkflow } from "./ops-rollup-workflow.ts";
import { scheduleOpsRollup } from "./ops-rollup.ts";
import { warnAbuseConfiguration } from "./signup-guard.ts";
import type { Env, QueueMessagePayload } from "./types.ts";
import { processEventsQueueBatch } from "./webhooks.ts";

export { AgentDO } from "./agent-do.ts";
export { upsertKeyedAgent, type UpsertKeyedAgentOptions } from "./api/agent-upsert.ts";
export { CamelfsBlobGateway, CamelfsContainerDO, CamelfsEgressGateway } from "./camelfs/container-do.ts";
export { CamelfsLineageDO } from "./camelfs/lineage-do.ts";
export { ChannelDO } from "./channels/channel-do.ts";
export { AgentCoreDO } from "./compat/agentcore/store.ts";
// The durable_object engine of durable tasks (lib/durable-task.ts), and the class each task runs on it.
export { DurableTaskDO } from "./lib/durable-task-do.ts";
export { SignupGuardDO } from "./signup-guard-do.ts";
export { TenantDO } from "./tenant-do.ts";
export { VoiceCallDO } from "./voice-call-do.ts";
export { AgentDeletionWorkflow, OpenAIAutomationWorkflow, AnthropicDeploymentWorkflow, AbuseStopWorkflow, AbuseUnsuspendWorkflow, OpsRollupWorkflow };

registerDurableWorkflows({
  agent_deletion: AgentDeletionWorkflow, ops_rollup: OpsRollupWorkflow, openai_automation: OpenAIAutomationWorkflow,
  anthropic_deployment: AnthropicDeploymentWorkflow,
  abuse_stop: AbuseStopWorkflow, abuse_unsuspend: AbuseUnsuspendWorkflow,
});

export function fetch(request: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
  warnAbuseConfiguration(env);
  return tryCamelRunApi(request, env, ctx);
}

// `new_session` automations fire from TenantDO's alarm and create their session through the routes above.
registerCompatTimer("oai.automation", (env, _exec, tenantId, id, dueAt) => fireOpenAIAutomation(env, tenantId, id, dueAt));
// ...each occurrence in its own Workflow (compat/openai/automation-workflow.ts), which creates the session through them.
registerAutomationInternalFetch(tryCamelRunApi);
// Managed Agents scheduled deployments: each slot fires from TenantDO's alarm and runs in its own durable task
// (compat/anthropic/deployment-workflow.ts), which creates the session through the routes above.
registerCompatTimer("cma.deployment", (env, _exec, tenantId, id, dueAt) => fireAnthropicDeployment(env, tenantId, id, dueAt));
registerDeploymentInternalFetch(tryCamelRunApi);
// ...and their lifecycle and run events are Managed Agents webhooks; the event's stable id keys the webhook event, so a
// retried step raises the same one.
onDeploymentEvent((env, e) => e.data.type === "deployment_run"
  ? cmaDeploymentRunWebhook(env, e.tenantId, e.type as DeploymentRunEventType, e.data.id, e.id)
  : cmaDeploymentWebhook(env, e.tenantId, e.type as DeploymentLifecycleType, e.data.id, e.id));

export default {
  fetch,
  /** Email channels: Cloudflare Email Routing hands each message for a channel address to this handler. */
  async email(message: ForwardableEmailMessage, env: Env, _ctx: ExecutionContext): Promise<void> {
    await runTaskWithTelemetry(env, "Worker.email", () => receiveChannelEmail(message, env));
  },
  async queue(
    batch: MessageBatch<QueueMessagePayload>,
    env: Env,
    _ctx: ExecutionContext,
  ): Promise<void> {
    const process = isDeadLetterQueue(batch.queue) ? processDeadLetterBatch : processEventsQueueBatch;
    await runTaskWithTelemetry(env, "Worker.queue", () => process(batch, env));
  },
  // The canary and analytics alerts (`canary.ts`), the new-customer signup and first-API-run alerts
  // (`new-customer-alerts.ts`) and the ops rollup (`ops-rollup.ts`) every tick, and once an hour (the tick in the first
  // quarter of the hour) the new-customer failure alert (`customer-health.ts`); only the production config has the
  // cron trigger.
  async scheduled(controller: ScheduledController, env: Env, ctx: ExecutionContext): Promise<void> {
    const hourly = new Date(controller.scheduledTime).getUTCMinutes() < 15;
    await runTaskWithTelemetry(env, "Worker.scheduled", async () => {
      await Promise.all([
        runScheduledMonitoring(env, (request) => tryCamelRunApi(request, env, ctx), controller.scheduledTime),
        hourly
          ? runCustomerAttentionMonitor(env, controller.scheduledTime).catch((error: unknown) => {
            console.error(JSON.stringify({ event: "customer_attention_monitor_crashed", error: error instanceof Error ? error.message : String(error) }));
          })
          : undefined,
        runNewCustomerAlerts(env, controller.scheduledTime).catch((error: unknown) => {
          console.error(JSON.stringify({ event: "new_customer_alerts_crashed", error: error instanceof Error ? error.message : String(error) }));
        }),
        // The ops rollup: this slot's Workflow, unless reports read live.
        scheduleOpsRollup(env, controller.scheduledTime),
      ]);
    });
  },
};
