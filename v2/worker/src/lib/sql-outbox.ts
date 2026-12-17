/**
 * Shared durable SQLite outbox drain helper (claim, parallel deliver, delete or backoff/drop).
 */

export const DEFAULT_OUTBOX_CLAIM_MS = 60_000;
export const DEFAULT_OUTBOX_MAX_BACKOFF_MS = 3_600_000;

export function outboxBackoffMs(attempts: number, maxMs = DEFAULT_OUTBOX_MAX_BACKOFF_MS): number {
  return Math.min(maxMs, 1_000 * 2 ** Math.min(Math.max(0, attempts), 12));
}

export interface SqlOutboxOptions<Row extends { attempts: number }> {
  sql: SqlStorage;
  table: "settlements" | "parent_notifications" | "app_webhook_deliveries" | "tenant_webhook_deliveries" | "otel_outbox";
  keyWhere: string;
  keyParams: (row: Row) => SqlStorageValue[];
  rows: Row[];
  now: number;
  stopping: () => boolean;
  claimMs?: number;
  /** The insert already reserved the first attempt. Count it on retry, so eviction before delivery costs no attempt. */
  claimedOnInsert?: boolean;
  deliver: (row: Row, attempt: number) => Promise<void>;
  /**
   * Decide what to do when `deliver` throws: return `"drop"` to delete the row, or a future `nextAttemptAt`
   * timestamp to reschedule it, or deferUntil to release the claim without charging an attempt. Defaults to `Date.now() + outboxBackoffMs(attempt)`.
   */
  onFailure?: (row: Row, attempt: number, error: unknown) => "drop" | number | { deferUntil: number };
}

export async function drainSqlOutbox<Row extends { attempts: number }>(opts: SqlOutboxOptions<Row>): Promise<void> {
  const { sql, table, keyParams, rows, now, stopping, deliver } = opts;
  if (rows.length === 0) return;
  // A slow first delivery cannot clear or postpone a row reclaimed by the alarm.
  const keyWhere = opts.claimedOnInsert ? `${opts.keyWhere} AND attempts = 0` : opts.keyWhere;
  if (!opts.claimedOnInsert) {
    const claimUntil = now + (opts.claimMs ?? DEFAULT_OUTBOX_CLAIM_MS);
    for (const row of rows) {
      sql.exec(`UPDATE ${table} SET next_attempt_at = ?, attempts = attempts + 1 WHERE ${keyWhere}`, claimUntil, ...keyParams(row));
    }
  }
  const remove = (row: Row) => sql.exec(`DELETE FROM ${table} WHERE ${keyWhere}`, ...keyParams(row));
  await Promise.all(
    rows.map(async (row) => {
      const attempt = row.attempts + 1;
      try {
        await deliver(row, attempt);
        if (!stopping()) remove(row);
      } catch (error) {
        if (stopping()) return;
        const outcome = opts.onFailure ? opts.onFailure(row, attempt, error) : Date.now() + outboxBackoffMs(attempt);
        if (outcome === "drop") {
          remove(row);
          return;
        }
        if (typeof outcome === "object") {
          // Only refund this claim. A reclaimed delivery belongs to the newer attempt.
          sql.exec(`UPDATE ${table} SET next_attempt_at = ?, attempts = ? WHERE ${keyWhere} AND attempts = ?`,
            outcome.deferUntil, row.attempts, ...keyParams(row), opts.claimedOnInsert ? row.attempts : attempt);
          return;
        }
        const count = opts.claimedOnInsert ? ", attempts = 1" : "";
        sql.exec(`UPDATE ${table} SET next_attempt_at = ?${count} WHERE ${keyWhere}`, outcome, ...keyParams(row));
      }
    }),
  );
}
