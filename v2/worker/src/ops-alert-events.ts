import type { Env } from "./types.ts";

/**
 * Automatic alerts from sendOpsAlert and tenant/abuse.ts. Health checks receiver coverage for all of them.
 * The manual ops.test uses the same delivery path without requiring existing webhooks to subscribe to it.
 */
export const OPS_ALERT_EVENT_TYPES = [
  "ops.canary_failed",
  "ops.analytics_alert",
  "ops.speed_alert",
  "ops.funding_blocked",
  "ops.funding_warning",
  "ops.customer_attention",
  "ops.new_customer",
  "ops.new_customer_digest",
  "ops.event_dead_lettered",
  "tenant.suspension_detected",
  "tenant.suspended",
  "tenant.vm_recovery_required",
  "tenant.vms_stopped",
  "tenant.vms_resumed",
] as const;

const OPS_ALERT_EVENTS: ReadonlySet<string> = new Set([...OPS_ALERT_EVENT_TYPES, "ops.test"]);

export function isOpsAlertEvent(eventType: string): boolean {
  return OPS_ALERT_EVENTS.has(eventType);
}

export function opsEmailRecipients(env: Pick<Env, "OPS_ALERT_EMAIL">): string[] {
  return [...new Set((env.OPS_ALERT_EMAIL ?? "").split(",").map((s) => s.trim()).filter(Boolean))];
}
