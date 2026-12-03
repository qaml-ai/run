import { it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import { TestClock } from "effect/testing";
import { expect } from "vitest";
import { DoSqlite } from "../../worker/src/effect/do-sqlite.ts";
import {
  deliverDueOutbox, OUTBOX_CLAIM_MS, OUTBOX_MAX_AGE_MS, OUTBOX_MAX_BACKOFF_MS, outboxTable,
} from "../../worker/src/effect/outbox.ts";

const table = outboxTable("test_outbox", "id");
const row = { id: "row", attempts: 0, created_at: 0 };
const setup = Effect.gen(function*() {
  const db = yield* DoSqlite;
  yield* db.exec("CREATE TABLE test_outbox (id TEXT PRIMARY KEY, attempts INTEGER, created_at INTEGER, next_attempt_at INTEGER)");
  yield* db.exec("INSERT INTO test_outbox VALUES (?, ?, ?, 0)", row.id, row.attempts, row.created_at);
  return db;
});

it.effect("claims before delivery and leaves the claim intact when the DO stops", () =>
  Effect.gen(function*() {
    const db = yield* setup;
    const started = Promise.withResolvers<number>();
    const acknowledged = Promise.withResolvers<void>();
    let stopping = false;
    const deliver = (attempts: number, now: number) => deliverDueOutbox(
      db, table, [{ ...row, attempts }], now, () => stopping, {
        prepare: (_, attempt) => attempt,
        send: (attempt) => {
          started.resolve(attempt);
          return acknowledged.promise;
        },
        onRetry: () => expect.unreachable("delivery acknowledged"),
      },
    );
    const now = 100;
    const draining = yield* deliver(0, now).pipe(Effect.forkChild({ startImmediately: true }));
    expect(yield* Effect.promise(() => started.promise)).toBe(1);
    const claimed = { attempts: 1, next_attempt_at: now + OUTBOX_CLAIM_MS };
    expect(yield* db.exec("SELECT attempts, next_attempt_at FROM test_outbox")).toEqual([claimed]);

    stopping = true;
    acknowledged.resolve();
    yield* Fiber.join(draining);
    expect(yield* db.exec("SELECT attempts, next_attempt_at FROM test_outbox")).toEqual([claimed]);

    stopping = false;
    yield* deliver(1, claimed.next_attempt_at);
    expect(yield* db.exec("SELECT id FROM test_outbox")).toEqual([]);
  }).pipe(Effect.provide(DoSqlite.memoryTestLayer)));

it.effect("backs off from the time of failure and keeps old monetary obligations", () =>
  Effect.gen(function*() {
    const db = yield* setup;
    const now = OUTBOX_MAX_AGE_MS + 1;
    const error = new Error("upstream unavailable");
    const retries: unknown[] = [];
    yield* db.exec("UPDATE test_outbox SET attempts = 11");
    yield* TestClock.setTime(now + 500);
    yield* deliverDueOutbox(db, table, [{ ...row, attempts: 11 }], now, () => false, {
      prepare: ({ id }) => id,
      send: async () => { throw error; },
      onRetry: (...args) => { retries.push(args); },
    });
    const next = now + 500 + OUTBOX_MAX_BACKOFF_MS;
    expect(retries).toEqual([[row.id, 12, next, error]]);
    expect(yield* db.exec("SELECT attempts, next_attempt_at FROM test_outbox")).toEqual([
      { attempts: 12, next_attempt_at: next },
    ]);
  }).pipe(Effect.provide(DoSqlite.memoryTestLayer)));

it.effect("drops an expired notification after a failed send and reports its identity", () =>
  Effect.gen(function*() {
    const db = yield* setup;
    const dropped: unknown[] = [];
    const now = OUTBOX_MAX_AGE_MS + 1;
    yield* TestClock.setTime(now);
    yield* deliverDueOutbox(db, table, [row], now, () => false, {
      prepare: ({ id }) => id,
      send: async () => { throw new Error("parent unavailable"); },
      onRetry: () => expect.unreachable("expired notification rescheduled"),
      onDrop: (...args) => { dropped.push(args); },
    });
    expect(dropped).toEqual([[row.id, 1]]);
    expect(yield* db.exec("SELECT id FROM test_outbox")).toEqual([]);
  }).pipe(Effect.provide(DoSqlite.memoryTestLayer)));
