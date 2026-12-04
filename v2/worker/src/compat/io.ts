import * as Effect from "effect/Effect";
import type { getTenantStub } from "../tenant-rpc.ts";
import type { Env } from "../types.ts";
import type { Json } from "./schema.ts";

/** Keep provider and RPC failures intact until the facade renders its own envelope. */
export function compatCall<A>(run: () => A | PromiseLike<A>): Effect.Effect<A, unknown> {
  return Effect.tryPromise({ try: async () => run(), catch: (error) => error });
}

type TenantStub = ReturnType<typeof getTenantStub>;
type DocQuery = NonNullable<Parameters<TenantStub["compatList"]>[1]>;

/** Reads opaque-cursor pages until the filtered page fills or the existing scan limit is reached. */
export async function scanDocs<T>(
  tenant: Pick<TenantStub, "compatList">,
  namespace: string,
  query: DocQuery & { limit: number },
  select: (doc: Json) => T | undefined,
) {
  const data: T[] = [];
  let after = query.after;
  for (let i = 0; i < 20 && data.length < query.limit; i++) {
    const page = await tenant.compatList(namespace, { ...query, after, limit: query.limit - data.length });
    for (const doc of page.docs) {
      const selected = select(doc);
      if (selected !== undefined) data.push(selected);
    }
    after = page.next ?? undefined;
    if (!after) break;
  }
  return { data, next: after ?? null };
}

export type InternalFetch = (req: Request, env: Env, ctx: ExecutionContext) => Response | Promise<Response>;

interface InternalContext {
  env: Env;
  exec: ExecutionContext;
  origin: string;
  bearer: string;
  internal: InternalFetch;
}

type InternalFailure = (status: number, error?: { code?: string; message?: string }) => Error;

export function internalRequest(
  ctx: InternalContext, method: string, path: string, body: unknown, sendJson = body !== undefined,
): Response | Promise<Response> {
  return ctx.internal(new Request(`${ctx.origin}${path}`, {
    method,
    headers: { authorization: `Bearer ${ctx.bearer}`, ...(sendJson ? { "content-type": "application/json" } : {}) },
    body: body === undefined ? undefined : JSON.stringify(body),
  }), ctx.env, ctx.exec);
}

/** AgentCore uses its existing empty-object fallback when an internal response cannot be parsed. */
export async function agentCoreJson(
  ctx: InternalContext, method: string, path: string, body: unknown, failure: InternalFailure,
): Promise<Json> {
  const response = await internalRequest(ctx, method, path, body, true);
  const json = (await response.json().catch(() => ({}))) as Json;
  if (!response.ok) throw failure(response.status, json.error as { code?: string; message?: string } | undefined);
  return json;
}

/** Keep whole files together. A file larger than the limit is its own batch. */
export function* fileBatches<A>(files: Iterable<A>, max: number, sizeOf: (file: A) => number): Generator<A[]> {
  let batch: A[] = [];
  let bytes = 0;
  for (const file of files) {
    const size = sizeOf(file);
    if (batch.length > 0 && bytes + size > max) {
      yield batch;
      batch = [];
      bytes = 0;
    }
    batch.push(file);
    bytes += size;
  }
  if (batch.length > 0) yield batch;
}
