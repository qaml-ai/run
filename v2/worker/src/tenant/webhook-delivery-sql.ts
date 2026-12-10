// Zero-import SQL helpers shared by `tenant/cma-webhooks.ts` and the lazy `tenant/repo-events.ts` leaf.
import type { QueueMessagePayload } from "../types.ts";

/** Inserts a pending delivery onto TenantDO's durable webhook outbox (`tenant_webhook_deliveries`). */
export function insertTenantWebhookDelivery(
  sql: SqlStorage,
  id: string,
  message: QueueMessagePayload,
  nextAttemptAt: number,
  required: 0 | 1 | 2 = 0,
): void {
  sql.exec(
    "INSERT OR IGNORE INTO tenant_webhook_deliveries(id,message_json,next_attempt_at,required,created_at)VALUES(?1,?2,?3,?4,?3)",
    id,
    JSON.stringify(message),
    nextAttemptAt,
    required,
  );
}

/** Earliest `next_attempt_at` in `tenant_webhook_deliveries`, or `null` when empty. */
export function minTenantWebhookDueAt(sql: SqlStorage): number | null {
  return sql
    .exec<{ due: number | null }>("SELECT MIN(next_attempt_at) AS due FROM tenant_webhook_deliveries")
    .one().due;
}
