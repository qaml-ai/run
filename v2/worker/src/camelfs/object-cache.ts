import { WorkerEntrypoint } from "cloudflare:workers";
import { ApiError, type Env } from "../types.ts";
import { getObject, objectKey } from "./objects.ts";

/**
 * EXPERIMENT (`CAMELFS_BLOB_CACHE`, off unless set): a per-location cache in front of R2 for camelFS blobs.
 *
 * Objects are immutable and keyed by content hash (`objects/HH/<hash>`), so a blob read from R2 once could be served to
 * later restores from the Cloudflare location instead of R2. The read happens in `CamelfsContainerDO`, and Workers
 * Caching never applies to Durable Object invocations, and the Cache API (`caches.default`) is only documented for
 * Workers on a custom domain (the camelfs script has none). The sanctioned shape is a loopback fetch from the DO to
 * a named entrypoint with caching enabled on that entrypoint only (`exports.CamelfsObjectCache.cache.enabled` in the
 * camelfs Wrangler config): a hit is answered from the location's cache without running this code.
 *
 * Isolation: the container DO calls this only AFTER the VM's lineage DO confirmed the lineage owns the hash
 * (`readOwnedBlob(s)`), so a VM never reaches a hash its lineage does not reference, and a foreign hash is answered
 * 404 before any cache is consulted (identical to a missing one). The cache key is the entrypoint, the path and
 * `ctx.props`; the scope is in both the path and the props and must match:
 *  - `tenant`: scope is the lineage's tenant; VMs of one tenant share blobs, other tenants never do (no cross-tenant
 *    timing oracle).
 *  - `global`: one scope for everyone; common files (package files) are shared across tenants, at the price of a weak
 *    timing oracle: a tenant whose lineage owns file F can tell from a fast first read that some VM near it read F
 *    recently (see the experiment report).
 * No caller outside this account can supply props, and the bucket's bytes were verified against their hash when
 * stored (`storeVerifiedBlob`); the daemon verifies every blob it is served again.
 */
export type BlobCacheMode = "off" | "tenant" | "global";

export function blobCacheMode(env: Pick<Env, "CAMELFS_BLOB_CACHE">): BlobCacheMode {
  const v = (env.CAMELFS_BLOB_CACHE ?? "").trim();
  if (v === "" || v === "off") return "off";
  if (v === "tenant" || v === "global") return v;
  throw new ApiError(503, "camelfs_not_configured", `CAMELFS_BLOB_CACHE must be off, tenant or global (got "${v.slice(0, 40)}")`);
}

/** The loopback URL's origin: never resolved, only the entrypoint answers it. */
export const OBJECT_CACHE_ORIGIN = "http://camelfs-object-cache.internal";
/** Immutable content-addressed bytes: cacheable for a year. A miss (404) is never stored: the object may arrive later. */
const HIT_HEADERS = { "Cache-Control": "public, max-age=31536000, immutable", "Content-Type": "application/octet-stream" };
const NO_STORE = { "Cache-Control": "no-store" };
/** Set on every answer this code builds; a cached answer keeps the time it was first built (a hit is older). */
export const OBJECT_CACHE_BUILT_AT = "X-Camelfs-Object-Built-At";

const SCOPE_RE = /^[A-Za-z0-9_.:-]{1,128}$/;

export function objectCachePath(scope: string, hash: string): string {
  return `/s/${encodeURIComponent(scope)}/objects/${hash}`;
}

export class CamelfsObjectCache extends WorkerEntrypoint<Env, { scope: string }> {
  async fetch(request: Request): Promise<Response> {
    const url = new URL(request.url);
    const notFound = () => new Response(null, { status: 404, headers: NO_STORE });
    const scope = this.ctx.props?.scope;
    const m = /^\/s\/([^/]+)\/objects\/([a-f0-9]{64})$/.exec(url.pathname);
    if (url.origin !== OBJECT_CACHE_ORIGIN || url.search || (request.method !== "GET" && request.method !== "HEAD")) return notFound();
    if (!m || !scope || !SCOPE_RE.test(scope) || decodeURIComponent(m[1]!) !== scope) return notFound();
    const hash = m[2]!;
    const bucket = this.env.CAMELFS_BUCKET;
    if (!bucket) return new Response("CAMELFS_BUCKET is not configured", { status: 503, headers: NO_STORE });
    const built = { [OBJECT_CACHE_BUILT_AT]: String(Date.now()), ETag: `"${hash}"` };
    const obj = await bucket.get(objectKey(hash));
    if (!obj) return notFound();
    if (obj.customMetadata?.kind === "blob") {
      return new Response(request.method === "HEAD" ? null : obj.body, {
        headers: { ...HIT_HEADERS, ...built, "Content-Length": String(obj.size) },
      });
    }
    // An older object without metadata may be a packed legacy copy: unpacked here, so the cache holds plain bytes.
    await obj.body.cancel().catch(() => {});
    try {
      const { data } = await getObject(bucket, hash, "blob");
      return new Response(request.method === "HEAD" ? null : data, {
        headers: { ...HIT_HEADERS, ...built, "Content-Length": String(data.byteLength) },
      });
    } catch (err) {
      if (err instanceof ApiError && err.status === 404) return notFound();
      throw err;
    }
  }
}
