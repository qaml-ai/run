import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import type * as Schema from "effect/Schema";
import { DoSqlite } from "../effect/do-sqlite.ts";
import type { Env } from "../types.ts";
import { LineageCheckpoint } from "./lineage-checkpoint.ts";
import { LineageRepository } from "./lineage-repository.ts";
import { LineageStorage } from "./lineage-storage.ts";
import { LineageVms } from "./lineage-vms.ts";

interface LineageHooks extends Pick<LineageStorage, "getTreeFast" | "requireLineage" | "getRefRow" | "getRunningVmByRef">,
  Pick<LineageRepository, "resolveCommit">, Pick<LineageVms, "stopVmInternal"> {}

export class LineageRuntime {
  readonly ctx: DurableObjectState;
  readonly env: Env;
  readonly hooks: LineageHooks;
  readonly sql: SqlStorage;
  readonly storage: LineageStorage;
  readonly repository: LineageRepository;
  readonly vms: LineageVms;
  readonly checkpoint: LineageCheckpoint;
  readonly #database: typeof DoSqlite.Service;
  readonly #clock: Clock.Clock;

  private constructor(
    ctx: DurableObjectState,
    env: Env,
    hooks: LineageHooks,
    database: typeof DoSqlite.Service,
    clock: Clock.Clock,
  ) {
    this.ctx = ctx;
    this.env = env;
    this.hooks = hooks;
    this.sql = ctx.storage.sql;
    this.#database = database;
    this.#clock = clock;
    this.storage = new LineageStorage(this);
    this.repository = new LineageRepository(this);
    this.vms = new LineageVms(this);
    this.checkpoint = new LineageCheckpoint(this);
  }

  static make(ctx: DurableObjectState, env: Env, hooks: LineageHooks): LineageRuntime {
    return Effect.runSync(Effect.gen(function*() {
      return new LineageRuntime(ctx, env, hooks, yield* DoSqlite, yield* Clock.Clock);
    }).pipe(Effect.provide(DoSqlite.fromStorage(ctx.storage))));
  }

  now(): number { return this.#clock.currentTimeMillisUnsafe(); }

  rows<A>(schema: Schema.ConstraintDecoder<A>, query: string, ...bindings: SqlStorageValue[]): ReadonlyArray<A> {
    return Effect.runSync(this.#database.queryDecoded(schema, query, ...bindings).pipe(
      Effect.catchTag("SqlStorageError", ({ cause }) => Effect.fail(cause)),
    ));
  }

  transactionSync<A>(work: () => A & (A extends PromiseLike<unknown> ? never : unknown)): A {
    return Effect.runSync(this.#database.transactionSync<A>(work).pipe(
      Effect.mapError(({ cause }) => cause),
    ));
  }
}
