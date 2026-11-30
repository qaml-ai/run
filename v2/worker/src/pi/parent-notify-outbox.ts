/**
 * Child-to-parent delivery outbox of a delegated run.
 *
 * A parent that delegates parks its tool call on `ChildRunSettled.key(childRunId)` and holds no invocation. pi's own
 * `SubmissionSettled` notification only reaches a task in the same Harness, and a child is another Durable Object, so
 * the child keeps a durable row per waiting parent task and, once its run settles (or needs input), tells the parent's
 * AgentDO, which delivers the signal with `harness.signal`.
 *
 * - One row per (run, parent task): written when the delegated run starts, deleted when the parent acknowledges. The
 *   row survives eviction of the child; a terminal run with an undelivered row is due on the next alarm tick.
 * - Delivery is retried with exponential backoff capped at an hour and is idempotent: the parent's signal key is the
 *   child run id and pi answers `duplicate` to a second delivery, which counts as delivered.
 * - A row whose parent never acknowledges is dropped after PARENT_NOTIFY_MAX_AGE_MS (the parent's wait has long
 *   expired by then).
 */
export const PARENT_NOTIFY_SCHEMA = `
  CREATE TABLE IF NOT EXISTS parent_notifications (
    run_id TEXT NOT NULL,
    parent_task_id INTEGER NOT NULL,
    parent_agent_id TEXT NOT NULL,
    tenant_id TEXT NOT NULL,
    created_at INTEGER NOT NULL,
    next_attempt_at INTEGER NOT NULL,
    attempts INTEGER NOT NULL DEFAULT 0,
    PRIMARY KEY (run_id, parent_task_id)
  );
`;

/** Run statuses that settle a parent's wait: terminal, or needing input (what `wait_agent` always returned on). */
export const PARENT_NOTIFY_STATUSES = ["completed", "failed", "cancelled", "input_required"] as const;
const STATUS_LIST = PARENT_NOTIFY_STATUSES.map((s) => `'${s}'`).join(", ");

export const PARENT_NOTIFY_CLAIM_MS = 60_000;
export const PARENT_NOTIFY_MAX_BACKOFF_MS = 3_600_000;
export const PARENT_NOTIFY_MAX_AGE_MS = 7 * 24 * 3_600_000;

export interface ParentNotification {
  readonly runId: string;
  readonly parentTaskId: number;
  readonly parentAgentId: string;
  readonly tenantId: string;
  readonly attempts: number;
  /** The run's status when the row was read. */
  readonly status: string;
  readonly createdAt: number;
}

export type ParentDeliveryOutcome = "delivered" | "duplicate" | "closed" | "not_found" | "rejected";

export function parentNotifyBackoffMs(attempts: number): number {
  return Math.min(PARENT_NOTIFY_MAX_BACKOFF_MS, 1_000 * 2 ** Math.min(Math.max(0, attempts), 12));
}

export function enqueueParentNotification(
  sql: SqlStorage,
  row: { runId: string; parentTaskId: number; parentAgentId: string; tenantId: string },
  now = Date.now(),
): void {
  sql.exec(
    `INSERT OR IGNORE INTO parent_notifications (run_id, parent_task_id, parent_agent_id, tenant_id, created_at, next_attempt_at, attempts)
     VALUES (?1, ?2, ?3, ?4, ?5, ?5, 0)`,
    row.runId,
    row.parentTaskId,
    row.parentAgentId,
    row.tenantId,
    now,
  );
}

/** Whether any row is waiting (a cheap guard so agents that never delegated pay one empty read). */
export function hasParentNotifications(sql: SqlStorage): boolean {
  return sql.exec(`SELECT 1 FROM parent_notifications LIMIT 1`).toArray().length > 0;
}

/** Earliest time a settled run's row is due, or null. A row whose run is still going is not due. */
export function parentNotificationDueAt(sql: SqlStorage): number | null {
  // The empty-table probe keeps agents that never delegated from joining against `runs`.
  if (!hasParentNotifications(sql)) return null;
  const row = sql
    .exec<{ due: number | null }>(
      `SELECT MIN(n.next_attempt_at) AS due FROM parent_notifications n
       JOIN runs r ON r.id = n.run_id WHERE r.status IN (${STATUS_LIST})`,
    )
    .one();
  return row.due;
}

export function hasDueParentNotification(sql: SqlStorage, now: number): boolean {
  const due = parentNotificationDueAt(sql);
  return due !== null && due <= now;
}

type DueRow = {
  run_id: string;
  parent_task_id: number;
  parent_agent_id: string;
  tenant_id: string;
  attempts: number;
  status: string;
  created_at: number;
};

/**
 * Deliver the due rows. Each row is claimed first (its `next_attempt_at` moves out), delivered with `deliver`, and
 * deleted when the parent acknowledges (anything but a thrown error). A throw reschedules with backoff.
 */
export async function deliverDueParentNotifications(
  sql: SqlStorage,
  now: number,
  deliver: (row: ParentNotification) => Promise<ParentDeliveryOutcome>,
  stopping: () => boolean,
  limit = 10,
): Promise<void> {
  if (!hasParentNotifications(sql)) return;
  const rows = sql
    .exec<DueRow>(
      `SELECT n.run_id, n.parent_task_id, n.parent_agent_id, n.tenant_id, n.attempts, n.created_at, r.status
       FROM parent_notifications n JOIN runs r ON r.id = n.run_id
       WHERE r.status IN (${STATUS_LIST}) AND n.next_attempt_at <= ?1
       ORDER BY n.next_attempt_at LIMIT ?2`,
      now,
      limit,
    )
    .toArray();
  const remove = (row: DueRow) =>
    sql.exec(`DELETE FROM parent_notifications WHERE run_id = ?1 AND parent_task_id = ?2`, row.run_id, row.parent_task_id);
  for (const row of rows) {
    sql.exec(
      `UPDATE parent_notifications SET next_attempt_at = ?1, attempts = attempts + 1 WHERE run_id = ?2 AND parent_task_id = ?3`,
      now + PARENT_NOTIFY_CLAIM_MS,
      row.run_id,
      row.parent_task_id,
    );
  }
  await Promise.all(
    rows.map(async (row) => {
      const attempt = row.attempts + 1;
      try {
        await deliver({
          runId: row.run_id,
          parentTaskId: row.parent_task_id,
          parentAgentId: row.parent_agent_id,
          tenantId: row.tenant_id,
          attempts: attempt,
          status: row.status,
          createdAt: row.created_at,
        });
        if (!stopping()) remove(row);
      } catch (error) {
        if (stopping()) return;
        if (Date.now() - row.created_at > PARENT_NOTIFY_MAX_AGE_MS) {
          console.error({ message: "Parent notification dropped after retries", runId: row.run_id, attempt });
          remove(row);
          return;
        }
        sql.exec(
          `UPDATE parent_notifications SET next_attempt_at = ?1 WHERE run_id = ?2 AND parent_task_id = ?3`,
          Date.now() + parentNotifyBackoffMs(attempt),
          row.run_id,
          row.parent_task_id,
        );
        if (attempt === 6) {
          console.error({
            message: "Parent notification delayed",
            runId: row.run_id,
            attempt,
            error: error instanceof Error ? error.message : String(error),
          });
        }
      }
    }),
  );
}
