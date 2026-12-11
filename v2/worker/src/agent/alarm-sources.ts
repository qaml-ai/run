/** What scheduleNextAlarm reads from SQL, in one statement. */
export interface AlarmSources {
  /** MIN(next_attempt_at) of app_webhook_deliveries (as the delivery outbox). */
  deliveryDue: number | null;
  /** hasReconcilablePendingChannelReplies: a pending channel reply whose run (or primary run) ended or is gone. */
  pendingChannelReplies: boolean;
  /** runReportDueAt. */
  reportDue: number | null;
  /** settlementDueAt. */
  settlementDue: number | null;
  /** hasUnreconciledRuns. */
  unreconciledRuns: boolean;
  /** The next enabled schedule (0 or null: none). */
  scheduleDue: number | null;
  /** The earliest VM session lease (0 or null: none). */
  vmLeaseDue: number | null;
}

/**
 * The seven alarm sources scheduleNextAlarm used to read with seven statements (docs/perf/worker-profile-2026-12-05.md),
 * each subquery exactly the one its helper runs (tests/alarm-sources.test.ts compares them).
 */
export function readAlarmSources(sql: SqlStorage): AlarmSources {
  const row = sql.exec<{
    delivery_due: number | null; pending_replies: number; report_due: number | null; settlement_due: number | null;
    unreconciled: number; schedule_due: number | null; vm_due: number | null;
  }>(`SELECT
      (SELECT MIN(next_attempt_at) FROM app_webhook_deliveries) AS delivery_due,
      EXISTS (SELECT 1
                FROM pending_channel_replies p
                LEFT JOIN runs r ON r.id = p.run_id
                LEFT JOIN runs pr ON pr.id = r.batched_into
               WHERE r.id IS NULL
                  OR r.status IN ('completed', 'failed', 'cancelled')
                  OR pr.status IN ('completed', 'failed', 'cancelled')) AS pending_replies,
      (SELECT MIN(next_attempt_at) FROM run_reports) AS report_due,
      (SELECT MIN(next_attempt_at) FROM settlements) AS settlement_due,
      EXISTS (SELECT 1 FROM runs WHERE status IN ('completed', 'failed', 'cancelled') AND settlement_enqueued_at IS NULL) AS unreconciled,
      (SELECT MIN(next_due_at) FROM schedules WHERE enabled = 1) AS schedule_due,
      (SELECT MIN(lease_expires_at) FROM vm_session) AS vm_due`).one();
  return {
    deliveryDue: row.delivery_due,
    pendingChannelReplies: Number(row.pending_replies) === 1,
    reportDue: row.report_due,
    settlementDue: row.settlement_due,
    unreconciledRuns: Number(row.unreconciled) === 1,
    scheduleDue: row.schedule_due === null ? null : Number(row.schedule_due),
    vmLeaseDue: row.vm_due === null ? null : Number(row.vm_due),
  };
}

/**
 * The runs the run watch follows: the oldest running run, and the oldest queued one unless a run waits for input,
 * each unbatched and (when parked waits exist) not parked. One statement; scheduleNextAlarm reads it several times
 * per run (docs/perf/worker-profile-2026-12-05.md). Compared with the statements it replaced in tests/alarm-sources.test.ts.
 */
export function readWatchableRuns(sql: SqlStorage, parked: boolean, parkedUntil: number, excludeWaitingSlot = false): Array<{ id: string; status: string; started_at: number }> {
  const notParked = parked ? "AND NOT EXISTS (SELECT 1 FROM parked_waits p WHERE p.run_id = runs.id AND p.until_at > ?1)" : "";
  const oldest = (status: string) => {
    const admissionFilter = excludeWaitingSlot && status === "queued"
      ? "AND (admission_state IS NULL OR admission_state <> 'waiting_slot')"
      : "";
    return `(SELECT json_array(id, status, started_at) FROM runs WHERE status = '${status}' AND batched_into IS NULL ${admissionFilter} ${notParked} ORDER BY started_at LIMIT 1)`;
  };
  const row = sql.exec<{ running: string | null; waiting: number; queued: string | null }>(
    `SELECT ${oldest("running")} AS running,
            EXISTS (SELECT 1 FROM runs WHERE status = 'input_required' AND batched_into IS NULL ${notParked}) AS waiting,
            ${oldest("queued")} AS queued`,
    ...(parked ? [parkedUntil] : []),
  ).one();
  const run = (json: string | null) => {
    if (json === null) return [];
    const [id, status, started_at] = JSON.parse(json) as [string, string, number];
    return [{ id, status, started_at }];
  };
  return Number(row.waiting) === 1 ? run(row.running) : [...run(row.running), ...run(row.queued)];
}
