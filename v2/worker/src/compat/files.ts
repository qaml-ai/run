import * as Effect from "effect/Effect";
import { abuseMeteredBucket } from "../abuse-storage.ts";
import type { Env } from "../types.ts";

export interface FileTenant<Written = unknown> {
  compatGet(namespace: string, id: string): Promise<Record<string, unknown> | null>;
  compatPut(
    namespace: string,
    id: string,
    doc: Record<string, unknown>,
    parent?: string | null,
    opts?: { ifAbsent?: boolean; createdAt?: number },
  ): Promise<Written>;
  compatDelete(namespace: string, id: string): Promise<boolean>;
}

export function fileBucket(env: Env, tenantId: string, unavailable: () => Error): R2Bucket {
  if (!env.MEDIA_BUCKET) throw unavailable();
  return abuseMeteredBucket(env, tenantId, env.MEDIA_BUCKET);
}

export function fileObjectKey(prefix: "cma" | "oai", tenantId: string, id: string): string {
  return `${prefix}-files/${tenantId}/${id}`;
}

export function multipartUpload<E>(request: Request, maxBytes: number, tooLarge: () => E, invalidForm: () => E) {
  const declared = Number(request.headers.get("content-length"));
  return Number.isFinite(declared) && declared > maxBytes + 64 * 1024
    ? Effect.fail(tooLarge())
    : Effect.tryPromise({ try: () => request.formData(), catch: invalidForm });
}

export function uploadFilePart<E>(form: FormData, maxBytes: number, tooLarge: () => E, missingFile: () => E) {
  const file = form.get("file");
  if (!file || typeof file === "string") return Effect.fail(missingFile());
  if (file.size > maxBytes) return Effect.fail(tooLarge());
  return Effect.succeed(file);
}

/** Upload bytes first. If the tenant document write fails, remove the object and return the original error. */
export const storeUploadedFile = Effect.fn("CompatFiles.store")(function*<A, E>(
  storage: R2Bucket,
  key: string,
  input: { bytes: Uint8Array; mimeType: string },
  save: () => PromiseLike<A>,
  failure: (cause: unknown) => E,
) {
  const io = <T>(op: () => PromiseLike<T>) => Effect.tryPromise({ try: op, catch: failure });
  yield* io(() => storage.put(key, input.bytes, { httpMetadata: { contentType: input.mimeType } }));
  return yield* io(save).pipe(Effect.onError(() => io(() => storage.delete(key)).pipe(Effect.ignore)));
});
