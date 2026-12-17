// V2-L85. Store the two edges of each occupancy together. The live tables already
// persist the opening edge and the current deadline. Archive only when an interval
// closes, in the same transaction, including cancellation, cleanup and failed drains.
// No write for lease heartbeats, dispatch retries, waiter refreshes or refusals.
export const SLOT_RETENTION_MS = 30 * 86_400_000;
// Like admission_events, cap storm traffic too. At ~140 bytes per interval this
// bounds history to ~7 MiB before the index, and a replay to ~100k edges.
export const SLOT_HISTORY_ROWS = 50_000;
export const SLOT_NOW_SQL = "CAST(round(unixepoch('subsec') * 1000) AS INTEGER)";

export function ensureSlotLedger(sql: SqlStorage) {
  function close(start: string, end: string, reason = "NULL") {
    return `INSERT INTO slot_history(start, end, session, agent, reason)
      VALUES (OLD.${start}, min(OLD.expires_at, ${end}), OLD.agent_id,
        (SELECT v3_agent_id FROM agents_index WHERE id=OLD.agent_id), ${reason});`;
  }
  const cause = "coalesce(OLD.reason,'concurrency')";
  sql.exec(`
    CREATE TABLE IF NOT EXISTS slot_history (
      id INTEGER PRIMARY KEY, start INTEGER, end INTEGER NOT NULL,
      session TEXT, agent TEXT, reason TEXT, previous_limit INTEGER
    );
    CREATE INDEX IF NOT EXISTS slot_history_end ON slot_history(end);
    CREATE INDEX IF NOT EXISTS slot_history_limits ON slot_history(end) WHERE previous_limit IS NOT NULL;
    CREATE TRIGGER IF NOT EXISTS slot_released AFTER DELETE ON active_leases BEGIN
      ${close("acquired_at", SLOT_NOW_SQL)}
    END;
    CREATE TRIGGER IF NOT EXISTS slot_lapsed AFTER UPDATE OF acquired_at ON active_leases
      WHEN NEW.acquired_at != OLD.acquired_at BEGIN
      ${close("acquired_at", "OLD.expires_at")}
    END;
    CREATE TRIGGER IF NOT EXISTS slot_dequeued AFTER UPDATE OF state ON admission_queue
      WHEN OLD.state='queued' AND NEW.state!='queued' BEGIN
      ${close("enqueued_at", "NEW.last_dispatch_at", cause)}
    END;
    CREATE TRIGGER IF NOT EXISTS slot_cancelled AFTER DELETE ON admission_queue
      WHEN OLD.state='queued' BEGIN
      ${close("enqueued_at", SLOT_NOW_SQL, cause)}
    END;
    -- Replace the earlier trigger that required a non-null limits_updated_at.
    DROP TRIGGER IF EXISTS slot_limit_changed;
    CREATE TRIGGER IF NOT EXISTS slot_limit_changed_v2 AFTER UPDATE OF concurrency_limit ON tenant_profile
      WHEN NEW.concurrency_limit != OLD.concurrency_limit BEGIN
      INSERT INTO slot_history(end, previous_limit)
        VALUES (coalesce(NEW.limits_updated_at, ${SLOT_NOW_SQL}), OLD.concurrency_limit);
    END;

    -- A late sweep can archive an older expiry out of order. Advance the coverage
    -- floor through the latest discarded end, never through an open interval.
    CREATE TRIGGER IF NOT EXISTS slot_trim AFTER INSERT ON slot_history WHEN NEW.id % 128 = 0 BEGIN
      UPDATE tenant_kv SET v=max(CAST(v AS INTEGER),
        (SELECT max(end) FROM slot_history NOT INDEXED WHERE id<=NEW.id-${SLOT_HISTORY_ROWS}))
        WHERE k='slot_history_since' AND EXISTS (SELECT 1 FROM slot_history WHERE id<=NEW.id-${SLOT_HISTORY_ROWS});
      DELETE FROM slot_history WHERE id<=NEW.id-${SLOT_HISTORY_ROWS};
      DELETE FROM slot_history WHERE id IN
        (SELECT id FROM slot_history WHERE end<NEW.end-${SLOT_RETENTION_MS} ORDER BY end LIMIT 512);
    END;
  `);
  // Store the last unavailable millisecond. After a trim this is the latest
  // discarded end, including the transition at that instant.
  sql.exec("INSERT OR IGNORE INTO tenant_kv(k,v) VALUES ('slot_history_since', ?)", String(Date.now() - 1));
}
