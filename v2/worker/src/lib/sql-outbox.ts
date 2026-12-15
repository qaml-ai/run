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
  deliver: (row: Row, attempt: number) => Promise<void>;
  /**
   * Decide what to do when `deliver` throws: return `"drop"` to delete the row, or a future `nextAttemptAt`
   * timestamp to reschedule it. Defaults to `Date.now() + outboxBackoffMs(attempt)`.
   */
  onFailure?: (row: Row, attempt: number, error: unknown) => "drop" | number;
}

export async function drainSqlOutbox<Row extends { attempts: number }>(opts: SqlOutboxOptions<Row>): Promise<void> {
  const { sql, table, keyWhere, keyParams, rows, now, stopping, deliver } = opts;
  if (rows.length === 0) return;
  const claimUntil = now + (opts.claimMs ?? DEFAULT_OUTBOX_CLAIM_MS);
  for (const row of rows) {
    sql.exec(`UPDATE ${table} SET next_attempt_at = ?, attempts = attempts + 1 WHERE ${keyWhere}`, claimUntil, ...keyParams(row));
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
        sql.exec(`UPDATE ${table} SET next_attempt_at = ? WHERE ${keyWhere}`, outcome, ...keyParams(row));
      }
    }),
  );
}
