import assert from "node:assert/strict";
import type { DatabaseSync, SQLInputValue } from "node:sqlite";

// Keep the iterator and changes() semantics used by AgentDO, including numbered parameters.
export function sqliteCursorStorage(db: DatabaseSync) {
  return {
    exec(query: string, ...params: SQLInputValue[]) {
      const trimmed = query.trim();
      if (!params.length && (/^(CREATE|ALTER)/i.test(trimmed) || trimmed.includes(";"))) {
        db.exec(query);
        return { toArray: () => [], rowsWritten: 0, one: () => { throw new Error("no rows"); } };
      }
      const stmt = db.prepare(query);
      const bound = params.map((p) => (p instanceof ArrayBuffer ? new Uint8Array(p) : p));
      const rows = /\?\d+/.test(query)
        ? stmt.all(Object.fromEntries(bound.map((value, i) => [String(i + 1), value])))
        : stmt.all(...bound);
      const iterator = rows.values();
      return {
        next: () => iterator.next(),
        [Symbol.iterator]: () => iterator,
        toArray: () => rows,
        rowsWritten: Number(db.prepare("SELECT changes() AS n").get()!.n),
        one: () => {
          assert.equal(rows.length, 1);
          return rows[0];
        },
      };
    },
  };
}

export function syncTransaction(db: DatabaseSync) {
  return function transactionSync<T>(callback: () => T) {
    db.exec("SAVEPOINT sync_transaction");
    try {
      const value = callback();
      db.exec("RELEASE sync_transaction");
      return value;
    } catch (error) {
      db.exec("ROLLBACK TO sync_transaction");
      db.exec("RELEASE sync_transaction");
      throw error;
    }
  };
}

export function agentStorage(db: DatabaseSync, kv: Map<string, unknown>) {
  return {
    sql: sqliteCursorStorage(db),
    get: async (k: string) => kv.get(k),
    put: async (k: string, v: unknown) => kv.set(k, v),
    list: async (opts?: { prefix?: string }) =>
      new Map([...kv].filter(([k]) => !opts?.prefix || k.startsWith(opts.prefix))),
    kv: {
      get: kv.get.bind(kv),
      put: kv.set.bind(kv),
      delete: kv.delete.bind(kv),
      list: (opts?: { prefix?: string }) =>
        [...kv.entries()].filter(([k]) => !opts?.prefix || k.startsWith(opts.prefix)),
    },
    transactionSync: syncTransaction(db),
  };
}

export function agentContext(storage: object, dropWaitUntil = false) {
  const pending = new Set<Promise<unknown>>();
  let gate: Promise<unknown> = Promise.resolve();
  const ctx = {
    storage,
    getWebSockets: () => [],
    blockConcurrencyWhile<T>(fn: () => Promise<T>) {
      const p = gate.then(fn);
      gate = p.catch(() => {});
      return p;
    },
    waitUntil(p: Promise<unknown>) {
      if (dropWaitUntil) {
        void p.catch(() => {});
        return;
      }
      pending.add(p);
      void p.then(() => pending.delete(p), () => pending.delete(p));
    },
  } as unknown as DurableObjectState;
  return {
    ctx,
    pending,
    async flushWaitUntil() {
      while (pending.size > 0) await Promise.allSettled([...pending]);
    },
  };
}
