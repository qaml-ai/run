import * as Effect from "effect/Effect";
import { BadRequestError, toApiError } from "./effect/errors.ts";
import { compatibleTenantStub, getTenantStub } from "./tenant-rpc.ts";
import type { TenantDO } from "./tenant-do.ts";
import type { Env, RpcStub } from "./types.ts";

const storageCall = <A>(call: () => PromiseLike<A>) => Effect.tryPromise({ try: call, catch: (error) => error });

function knownByteLength(value: Parameters<R2Bucket["put"]>[1]): number | undefined {
  if (typeof value === "string") return new TextEncoder().encode(value).byteLength;
  if (value instanceof Blob) return value.size;
  if (value instanceof ArrayBuffer || ArrayBuffer.isView(value)) return value.byteLength;
  if (value === null) return 0;
}

/** All stored objects are charged once per tenant/key, including pending writes. */
export function abuseMeteredBucket(env: Pick<Env, "TENANT_DO">, tenantId: string, bucket: R2Bucket): R2Bucket {
  const tenant = () => {
    try { return getTenantStub(env, tenantId); }
    catch {
      console.warn({ event: "abuse_rpc_binding_unavailable", tenantId });
      return compatibleTenantStub({} as RpcStub<TenantDO>, tenantId);
    }
  };
  const reconcile = Effect.fn("AbuseStorage.reconcile")(function*(key: string) {
    const snapshot = yield* storageCall(() => tenant().getAbuseStorageReconciliation(key));
    if (snapshot.pending) return;
    const object = yield* storageCall(() => bucket.head(key));
    yield* storageCall(() => tenant().reconcileAbuseStorage(key, snapshot.revision, object?.size ?? 0));
  }, Effect.catchCause(() => Effect.sync(() => {
    // The object operation succeeded. Retain its conservative reservation if
    // HEAD or accounting is unavailable; a later mutation can reconcile it.
    console.warn({ event: "abuse_storage_reconciliation_failed", tenantId });
  })));

  const put = Effect.fn("AbuseStorage.put")(function*(
    key: string, value: Parameters<R2Bucket["put"]>[1], options?: R2PutOptions,
  ) {
    const bytes = knownByteLength(value);
    if (bytes === undefined) return yield* Effect.fail(toApiError(new BadRequestError({
      code: "object_length_required",
      message: "Metered object writes require a known byte length",
    })));
    const token = yield* storageCall(() => tenant().beginAbuseStorageWrite(key, bytes));
    const write = storageCall(() => bucket.put(key, value, options));
    if (!token) return yield* write;
    // Keep the durable reservation if R2 fails: the request may have committed remotely.
    // A retry of the same key is free, and a rejected write never escapes the quota.
    return yield* Effect.gen(function*() {
      const result = yield* write;
      if (result) yield* storageCall(() => tenant().finishAbuseStorageWrite(token));
      else yield* storageCall(() => tenant().cancelAbuseStorageWrite(token));
      yield* reconcile(key);
      return result;
    }).pipe(Effect.tapError(() => storageCall(() => tenant().failAbuseStorageWrite(token)).pipe(Effect.ignore)));
  });

  const remove = Effect.fn("AbuseStorage.delete")(function*(keys: string | string[]) {
    const pending: Array<{ key: string; token: string }> = [];
    yield* Effect.gen(function*() {
      for (const key of new Set(typeof keys === "string" ? [keys] : keys)) {
        const token = yield* storageCall(() => tenant().beginAbuseStorageDelete(key));
        if (token) pending.push({ key, token });
      }
    }).pipe(Effect.tapError(() => Effect.gen(function*() {
      for (const { token } of pending) yield* storageCall(() => tenant().cancelAbuseStorageWrite(token));
    })));
    yield* Effect.gen(function*() {
      yield* storageCall(() => bucket.delete(keys));
      for (const { key, token } of pending) {
        yield* storageCall(() => tenant().finishAbuseStorageWrite(token));
        yield* reconcile(key);
      }
    }).pipe(Effect.tapError(() => Effect.gen(function*() {
      for (const { token } of pending) yield* storageCall(() => tenant().failAbuseStorageWrite(token)).pipe(Effect.ignore);
    })));
  });

  return new Proxy(bucket, {
    get(target, property) {
      if (property === "put") return (key: string, value: Parameters<R2Bucket["put"]>[1], options?: R2PutOptions) =>
        Effect.runPromise(put(key, value, options));
      if (property === "delete") return (keys: string | string[]) => Effect.runPromise(remove(keys));
      const value = Reflect.get(target, property, target) as unknown;
      return typeof value === "function" ? value.bind(target) : value;
    },
  });
}
