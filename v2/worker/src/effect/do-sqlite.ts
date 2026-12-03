import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Predicate from "effect/Predicate";
import * as Schema from "effect/Schema";
import type { DatabaseSync } from "node:sqlite";

export class SqlStorageError extends Schema.TaggedError<SqlStorageError>()("SqlStorageError", {
  cause: Schema.Defect(),
}) {}

type Row = Record<string, SqlStorageValue>;

function sqliteService(storage: Pick<DurableObjectStorage, "sql" | "transactionSync">) {
  const exec = Effect.fn("DoSqlite.exec")((query: string, ...bindings: SqlStorageValue[]) =>
    Effect.try({
      try: (): ReadonlyArray<Row> => storage.sql.exec<Row>(query, ...bindings).toArray(),
      catch: (cause) => new SqlStorageError({ cause }),
    }),
  );

  return {
    exec,
    queryDecoded: Effect.fn("DoSqlite.queryDecoded")(function*<A>(
      schema: Schema.ConstraintDecoder<A>, query: string, ...bindings: SqlStorageValue[]
    ): Effect.fn.Return<ReadonlyArray<A>, SqlStorageError | Schema.SchemaError> {
      const decode = Schema.decodeUnknownEffect(schema);
      return yield* Effect.forEach(yield* exec(query, ...bindings), (row) => decode(row));
    }),
    transactionSync: Effect.fn("DoSqlite.transactionSync")(<A>(
      fn: (sql: SqlStorage) => A & (A extends PromiseLike<unknown> ? never : unknown),
    ) => Effect.try({
      try: () => storage.transactionSync((): A => {
        const result = fn(storage.sql);
        if (Predicate.isPromiseLike(result)) {
          if (result instanceof Promise) void result.catch(() => undefined);
          throw new TypeError("SQLite transaction callbacks must be synchronous");
        }
        return result;
      }),
      catch: (cause) => new SqlStorageError({ cause }),
    })),
  };
}

export class DoSqlite extends Context.Service<DoSqlite, ReturnType<typeof sqliteService>>()("camelrun/DoSqlite") {
  static fromStorage(storage: DurableObjectStorage): Layer.Layer<DoSqlite> {
    return Layer.succeed(DoSqlite, sqliteService(storage));
  }

  static readonly memoryTestLayer = Layer.effect(DoSqlite, Effect.acquireRelease(
    Effect.sync(() => new (process.getBuiltinModule("node:sqlite").DatabaseSync)(":memory:")),
    (db) => Effect.sync(() => db.close()),
  ).pipe(Effect.map((db) => sqliteService(memoryStorage(db)))));
}

class MemoryCursor<T extends Row> implements SqlStorageCursor<T> {
  readonly #rows: T[];
  readonly columnNames: string[];
  readonly rowsWritten: number;
  #offset = 0;

  constructor(rows: T[] = [], columnNames: string[] = [], rowsWritten = 0) {
    this.#rows = rows;
    this.columnNames = columnNames;
    this.rowsWritten = rowsWritten;
  }

  get rowsRead() { return this.#offset; }
  toArray() { return Array.from(this); }
  next(): IteratorResult<T, undefined> {
    return this.#offset < this.#rows.length
      ? { done: false, value: this.#rows[this.#offset++]! }
      : { done: true, value: undefined };
  }
  one() {
    const rows = this.toArray();
    if (rows.length !== 1) throw new Error(`Expected one row, got ${rows.length}`);
    return rows[0]!;
  }
  *raw<U extends SqlStorageValue[]>(): IterableIterator<U> {
    for (const row of this) yield this.columnNames.map((name) => row[name]) as U;
  }
  *[Symbol.iterator](): IterableIterator<T> {
    for (let row = this.next(); !row.done; row = this.next()) yield row.value;
  }
}

function memoryStorage(db: DatabaseSync): Pick<DurableObjectStorage, "sql" | "transactionSync"> {
  const rowCount = db.prepare("SELECT total_changes() AS count");
  const sql: SqlStorage = {
    Cursor: MemoryCursor,
    Statement: class {},
    get databaseSize() {
      return Number(db.prepare("PRAGMA page_count").get()?.page_count)
        * Number(db.prepare("PRAGMA page_size").get()?.page_size);
    },
    exec<T extends Row>(query: string, ...bindings: SqlStorageValue[]) {
      const statement = db.prepare(query);
      const params = bindings.map((value) => value instanceof ArrayBuffer ? new Uint8Array(value) : value);
      const count = Number(rowCount.get()?.count);
      const rows = /\?\d+/.test(query)
        ? statement.all(Object.fromEntries(params.map((value, i) => [`?${i + 1}`, value])))
        : statement.all(...params);
      const values = rows.map((row) => Object.fromEntries(Object.entries(row).map(([key, value]) => [
        key, value instanceof Uint8Array ? new Uint8Array(value).buffer : typeof value === "bigint" ? Number(value) : value,
      ])) as T);
      return new MemoryCursor(values, statement.columns().map(({ name }) => name), Number(rowCount.get()?.count) - count);
    },
  };

  return {
    sql,
    transactionSync<A>(fn: () => A): A {
      db.exec("SAVEPOINT camelrun_effect");
      try {
        const result = fn();
        db.exec("RELEASE camelrun_effect");
        return result;
      } catch (cause) {
        db.exec("ROLLBACK TO camelrun_effect; RELEASE camelrun_effect");
        throw cause;
      }
    },
  };
}
