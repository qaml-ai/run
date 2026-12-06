/**
 * Every event type camelRun sends to the ops alert tenant (`OPS_ABUSE_ALERT_TENANT_ID`): `sendOpsAlert` (canary.ts) and
 * the abuse events (tenant/abuse.ts). The ops `health` report checks that the tenant's enabled webhooks subscribe to all
 * of them, and delivery logs `ops_alert_undelivered` when none does. Add a type here when adding an ops alert.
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

const OPS_ALERT_EVENTS: ReadonlySet<string> = new Set(OPS_ALERT_EVENT_TYPES);

export function isOpsAlertEvent(eventType: string): boolean {
  return OPS_ALERT_EVENTS.has(eventType);
}
