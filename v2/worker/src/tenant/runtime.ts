import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import { DoSqlite, SqlStorageError } from "../effect/do-sqlite.ts";
import { isDomainError, toApiError } from "../effect/errors.ts";
import type { AlarmJobs } from "../lib/alarm-jobs.ts";
import type { VaultOAuthTokenResult } from "../compat/vault-oauth.ts";
import type { TenantAbuseControls } from "../abuse-controls.ts";
import type { AutoTopUp, AutoTopUpAuth } from "../auto-top-up.ts";
import { makeAutoTopUp } from "./auto-top-up.ts";
import type { Env } from "../types.ts";
import type { TenantDO } from "../tenant-do.ts";

export type TenantArgs<F> = F extends (runtime: TenantState, ...args: infer Args) => unknown ? Args : never;

// Intra-object calls that originally dispatched on the DO still go through its methods.
type TenantRpc = Pick<TenantDO,
  "authorizeAndPrepareRun" | "compatGet" | "createChannel" | "deleteChannel" | "getMonthSpendUsd"
  | "getOpsSnapshot" | "getRepo" | "getSettings" | "listAgents" | "listProviders" | "patchSettings" | "settleUsage" | "verifyApiKey"
>;

export class TenantState {
  readonly #context;
  readonly #clock = Effect.runSync(Clock.clockWith(Effect.succeed));
  readonly ctx: DurableObjectState;
  readonly env: Env;
  readonly alarmJobs: AlarmJobs;
  readonly rpc: TenantRpc;
  // Operations that use rowsWritten, raw iteration, or a cursor within a transaction use the native cursor.
  readonly sql: SqlStorage;
  readonly autoTopUp: AutoTopUp;
  /** Jobs running in this isolate, with the earliest time a caller asked for while each ran. */
  readonly runningJobs = new Map<string, number | null>();
  readonly lastKeyTouchAt = new Map<string, number>();
  /** Vault OAuth refreshes running in this object, one per credential (`compat/vault-oauth.ts`). */
  readonly vaultOAuthInFlight = new Map<string, Promise<VaultOAuthTokenResult>>();
  schemaReady = false;
  textRunSchemaReady = false;
  voiceSchemaReady = false;
  consoleAccountsSchemaReady = false;
  scanLoginSchemaReady = false;
  firstApiKeyRunKnown = false;
  /** The abuse identity kind, once known, for a legacy console key (`recordFirstApiKeyRun`). */
  legacyKeyIdentityKind?: "self_serve" | "operator_made" | "operator";
  abuseState?: TenantAbuseControls;
  abuseInventoryStep?: ReturnType<typeof import("./abuse.ts").inventoryAbuseStorage>;
  channelMutation: Promise<unknown> = Promise.resolve();

  constructor(
    ctx: DurableObjectState,
    env: Env,
    alarmJobs: AlarmJobs,
    rpc: TenantRpc,
    canEnableCharges: (auth: AutoTopUpAuth) => boolean,
  ) {
    this.ctx = ctx;
    this.env = env;
    this.alarmJobs = alarmJobs;
    this.rpc = rpc;
    this.sql = ctx.storage.sql;
    this.#context = Effect.runSync(Effect.context<DoSqlite>().pipe(Effect.provide(DoSqlite.fromStorage(ctx.storage))));
    this.autoTopUp = makeAutoTopUp(this, canEnableCharges);
  }

  now(): number {
    return this.#clock.currentTimeMillisUnsafe();
  }

  runSync<A, E>(operation: Effect.Effect<A, E, DoSqlite>): A {
    const result = Effect.runSyncWith(this.#context)(Effect.result(operation));
    if (result._tag === "Success") return result.success;
    // Skew handlers distinguish native missing-table and missing-column errors.
    throw result.failure instanceof SqlStorageError ? result.failure.cause : result.failure;
  }

  exec(query: string, ...bindings: SqlStorageValue[]): ReadonlyArray<Record<string, SqlStorageValue>> {
    return this.runSync(Effect.flatMap(DoSqlite, (db) => db.exec(query, ...bindings)));
  }

  transactionSync<A>(operation: () => A & (A extends PromiseLike<unknown> ? never : unknown)): A {
    return this.runSync(Effect.flatMap(DoSqlite, (db) => db.transactionSync(operation)));
  }
}

const tenantRpc = Effect.fn("Tenant.rpc")(<A>(operation: () => Promise<A>) =>
  Effect.tryPromise({ try: operation, catch: (error) => error }),
);

function throwRpcError(error: unknown): never {
  if (isDomainError(error)) throw toApiError(error);
  throw error;
}

export async function runTenantRpc<A>(operation: () => Promise<A>): Promise<A> {
  const result = await Effect.runPromise(Effect.result(tenantRpc(operation)));
  if (result._tag === "Failure") throwRpcError(result.failure);
  return result.success;
}

export function runTenantRpcSync<A>(operation: () => A): A {
  try {
    return operation();
  } catch (error) {
    throwRpcError(error);
  }
}
