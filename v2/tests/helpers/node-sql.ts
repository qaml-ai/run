/**
 * A Durable Object `SqlStorage` stand-in over `node:sqlite` for unit tests of code that only uses `exec(...)` with
 * `toArray()`, `one()` and `rowsWritten`.
 */
import { DatabaseSync } from "node:sqlite";

export function nodeSqlStorage(): SqlStorage & { db: DatabaseSync } {
  const db = new DatabaseSync(":memory:");
  const exec = (query: string, ...bindings: unknown[]) => {
    const statements = query.split(";").map((q) => q.trim()).filter(Boolean);
    if (statements.length > 1 && bindings.length === 0) {
      db.exec(query);
      return cursor([], 0);
    }
    const stmt = db.prepare(query);
    const params = bindings.map((b) => (typeof b === "boolean" ? (b ? 1 : 0) : b === undefined ? null : b)) as Array<string | number | null>;
    // node:sqlite treats numbered SQLite parameters as named slots.
    const indexed = /\?\d+/.test(query) ? Object.fromEntries(params.map((value, i) => [String(i + 1), value])) : null;
    if (/^\s*(SELECT|WITH|PRAGMA)/i.test(query) || /RETURNING/i.test(query)) {
      return cursor((indexed ? stmt.all(indexed) : stmt.all(...params)) as Record<string, unknown>[], 0);
    }
    const r = indexed ? stmt.run(indexed) : stmt.run(...params);
    return cursor([], Number(r.changes));
  };
  return { exec, db } as unknown as SqlStorage & { db: DatabaseSync };
}

function cursor(rows: Record<string, unknown>[], written: number) {
  return {
    toArray: () => rows,
    one: () => {
      if (rows.length !== 1) throw new Error(`expected one row, got ${rows.length}`);
      return rows[0];
    },
    rowsWritten: written,
    [Symbol.iterator]: () => rows[Symbol.iterator](),
  };
}
