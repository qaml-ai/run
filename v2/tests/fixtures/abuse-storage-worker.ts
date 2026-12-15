import { TenantDO, getTenantStub } from "../../worker/src/tenant-do.ts";
import { abuseMeteredBucket } from "../../worker/src/abuse-storage.ts";
import { toApiErrorResponse } from "../../worker/src/lib/api-error-response.ts";
import { extractApiError, type Env } from "../../worker/src/types.ts";

export { TenantDO };

function barrier() {
  let release!: () => void;
  const promise = new Promise<void>(resolve => { release = resolve; });
  return { promise, release };
}

/** R2 commits immediately; response barriers reproduce delayed network completion. */
function controlledBucket(
  objects: Map<string, number>,
  hooks: { put?: (bytes: number) => Promise<void>; delete?: () => Promise<void>; head?: () => Promise<void> } = {},
): R2Bucket {
  return {
    async put(key: string, value: string) {
      const size = new TextEncoder().encode(value).byteLength;
      objects.set(key, size);
      await hooks.put?.(size);
      return { key, size };
    },
    async delete(keys: string | string[]) {
      for (const key of typeof keys === "string" ? [keys] : keys) objects.delete(key);
      await hooks.delete?.();
    },
    async head(key: string) {
      const size = objects.get(key);
      await hooks.head?.();
      return size === undefined ? null : { key, size };
    },
  } as unknown as R2Bucket;
}

export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    if (request.headers.get("X-Admin-Key") !== env.ADMIN_SECRET) return new Response(null, { status: 401 });
    try {
      const scenario = new URL(request.url).pathname.slice(1);
      const tenantId = `tnt_storage_${scenario}`;
      const tenant = getTenantStub(env, tenantId);
      await tenant.initTenant({ tenantId, name: "Storage race fixture", keyId: "fixture", keyHash: "fixture", keyPrefix: "fixture" });
      await tenant.configureAbuseIdentity({ kind: "self_serve", provider: "github", verified: true, email: "storage@example.com" });
      const key = `skills/${tenantId}/mutable`;
      const objects = new Map<string, number>();
      const entered = barrier();
      const release = barrier();
      let bucket: R2Bucket;
      if (scenario === "delete-put") {
        objects.set(key, 900);
        await tenant.admitAbuseStorage([{ key, bytes: 900 }]);
        bucket = abuseMeteredBucket(env, tenantId, controlledBucket(objects, {
          delete: async () => { entered.release(); await release.promise; },
        }));
        const delayed = bucket.delete(key);
        await Promise.race([entered.promise, delayed]);
        try { await bucket.put(key, "x".repeat(900)); }
        finally { release.release(); }
        await delayed;
      } else if (scenario === "put-put") {
        bucket = abuseMeteredBucket(env, tenantId, controlledBucket(objects, {
          put: async bytes => { if (bytes === 100) { entered.release(); await release.promise; } },
        }));
        const delayed = bucket.put(key, "x".repeat(100));
        await Promise.race([entered.promise, delayed]);
        try { await bucket.put(key, "x".repeat(900)); }
        finally { release.release(); }
        await delayed;
      } else if (scenario === "stale-head") {
        let heads = 0;
        bucket = abuseMeteredBucket(env, tenantId, controlledBucket(objects, {
          head: async () => { if (heads++ === 0) { entered.release(); await release.promise; } },
        }));
        const delayed = bucket.put(key, "x".repeat(100));
        await Promise.race([entered.promise, delayed]);
        try { await bucket.put(key, "x".repeat(900)); }
        finally { release.release(); }
        await delayed;
      } else if (scenario === "settled") {
        bucket = abuseMeteredBucket(env, tenantId, controlledBucket(objects));
        await bucket.put(key, "x".repeat(900));
        await bucket.put(key, "x".repeat(100));
        const shrunk = (await tenant.getAbuseStatus()).usage.r2Bytes;
        await bucket.delete(key);
        const deleted = (await tenant.getAbuseStatus()).usage.r2Bytes;
        await bucket.put(key, "x".repeat(1000));
        return Response.json({ shrunk, deleted, replaced: (await tenant.getAbuseStatus()).usage.r2Bytes });
      } else return new Response(null, { status: 404 });

      const state = await tenant.getAbuseStatus();
      let rejection: { status?: number; code?: string } | null = null;
      try { await bucket.put(`${key}-extra`, "x".repeat(101)); }
      catch (error) { rejection = extractApiError(error); }
      return Response.json({
        physicalBytes: objects.get(key), accountedBytes: state.usage.r2Bytes,
        pending: (await tenant.getAbuseStorageReconciliation(key)).pending,
        rejection, extraObject: objects.has(`${key}-extra`),
      });
    } catch (error) {
      return toApiErrorResponse(error);
    }
  },
};
