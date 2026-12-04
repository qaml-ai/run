import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import { type DoSqlite, SqlStorageError } from "./do-sqlite.ts";

export const OUTBOX_CLAIM_MS = 60_000;
export const OUTBOX_MAX_BACKOFF_MS = 3_600_000;
export const OUTBOX_MAX_BACKOFF_EXPONENT = 12;
export const OUTBOX_MAX_AGE_MS = 7 * 24 * 3_600_000;

export function outboxBackoffMs(attempts: number, maxExponent = OUTBOX_MAX_BACKOFF_EXPONENT): number {
  return Math.min(OUTBOX_MAX_BACKOFF_MS, 1_000 * 2 ** Math.min(Math.max(0, attempts), maxExponent));
}

/** Table and column names are supplied by the outbox definitions. Only row values are bound at delivery time. */
export function outboxTable<Key extends string>(table: string, ...keys: Key[]) {
  type Statement = [string, ...SqlStorageValue[]];
  const where = keys.map((column) => `${column} = ?`).join(" AND ");
  const identity = (row: Record<Key, SqlStorageValue>) => keys.map(key => row[key]);
  return {
    enqueue(sql: SqlStorage, fields: Record<string, SqlStorageValue>, now: number): void {
      const columns = Object.keys(fields);
      sql.exec(`INSERT OR IGNORE INTO ${table} (${columns.join(", ")}, created_at, next_attempt_at, attempts)
        VALUES (${columns.map(() => "?").join(", ")}, ?, ?, 0)`, ...Object.values(fields), now, now);
    },
    schedule: (row: Record<Key, SqlStorageValue>, at: number, count = false): Statement =>
      [`UPDATE ${table} SET next_attempt_at = ?${count ? ", attempts = attempts + 1" : ""} WHERE ${where}`, at, ...identity(row)],
    remove: (row: Record<Key, SqlStorageValue>): Statement => [`DELETE FROM ${table} WHERE ${where}`, ...identity(row)],
    dueAt: (sql: SqlStorage, from = table, column = "next_attempt_at"): number | null =>
      sql.exec<{ due: number | null }>(`SELECT MIN(${column}) AS due FROM ${from}`).one().due,
  };
}

export type OutboxService = Pick<typeof DoSqlite.Service, "exec">;

/** Compatibility adapter for callers that already hold synchronous SqlStorage. */
export const runOutbox = <A>(sql: SqlStorage, effect: (db: OutboxService) => Effect.Effect<A, SqlStorageError>): Promise<A> =>
  Effect.runPromise(effect({ exec: (query, ...bindings) => Effect.try({
    try: () => sql.exec(query, ...bindings).toArray(),
    catch: (cause) => new SqlStorageError({ cause }),
  }) }).pipe(Effect.mapError(error => error.cause)));

export const sendOutbox = (send: () => Promise<unknown>) => Effect.tryPromise({ try: async () => send(), catch: error => error });

export const deliverDueOutbox = Effect.fn("Outbox.deliverDue")(function*<Key extends string, Row extends
  Record<Key, SqlStorageValue> & { attempts: number; created_at?: number }, Payload>(
  db: OutboxService, table: ReturnType<typeof outboxTable<Key>>, rows: Row[], now: number, stopping: () => boolean,
  delivery: {
    prepare: (row: Row, attempt: number) => Payload;
    send: (payload: Payload) => Promise<unknown>;
    /** Single-flight drains can leave rows unchanged until delivery finishes. */
    claim?: boolean;
    /** Override the delay, or return null to drop the row. */
    retryDelay?: (payload: Payload, attempt: number, error: unknown) => number | null;
    onRetry?: (payload: Payload, attempt: number, next: number, error: unknown) => void;
    onDrop?: (payload: Payload, attempt: number, error: unknown) => void;
  },
): Effect.fn.Return<void, SqlStorageError> {
  if (!rows.length) return;
  const claim = delivery.claim !== false;
  if (claim) {
    for (const row of rows) yield* db.exec(...table.schedule(row, now + OUTBOX_CLAIM_MS, true));
  }
  const sendRow = Effect.fn("Outbox.deliverRow")(function*(row: Row) {
    const attempt = row.attempts + 1;
    const payload = delivery.prepare(row, attempt);
    const sent = yield* Effect.result(Effect.gen(function*() {
      yield* sendOutbox(() => delivery.send(payload));
      if (!stopping()) yield* db.exec(...table.remove(row)).pipe(Effect.mapError(error => error.cause));
    }));
    if (sent._tag === "Success" || stopping()) return;
    const error = sent.failure;
    const delay = delivery.retryDelay ? delivery.retryDelay(payload, attempt, error) : outboxBackoffMs(attempt);
    const finished = yield* Clock.currentTimeMillis;
    if (delay === null || (delivery.onDrop && row.created_at !== undefined && finished - row.created_at > OUTBOX_MAX_AGE_MS)) {
      delivery.onDrop?.(payload, attempt, error);
      yield* db.exec(...table.remove(row));
      return;
    }
    const next = finished + delay;
    yield* db.exec(...table.schedule(row, next, !claim));
    delivery.onRetry?.(payload, attempt, next, error);
  });
  const run = Effect.runPromiseWith(yield* Effect.context<never>());
  // An error decoding or writing one row still allows the other in-flight deliveries to finish, as with Promise.all.
  yield* Effect.promise(() => Promise.all(rows.map(row => run(sendRow(row).pipe(Effect.mapError(error => error.cause))))));
});
