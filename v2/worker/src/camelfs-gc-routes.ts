// Operator API of the camelFS object index (camelfs/object-index.ts, docs/operations/camelfs-object-gc.md):
// backfill, tenant purge, dry runs and the explicit real sweep. Admin only (X-Admin-Key). One route, `op` in the body.
import type { Context, Hono } from "hono";
import { apiError, logEvent } from "./lib/reliable.ts";
import { ApiError, type Env } from "./types.ts";
import { GC_DEFAULT_GRACE_MS, GC_MIN_GRACE_MS, GC_REGISTER_MAX, gcControl, gcIndexNamespace, gcShard, gcShardName, gcShardNames, type GcItem } from "./camelfs/object-index.ts";

type C = Context<{ Bindings: Env }>;
type AdminRoute = (fn: (c: C) => Response | Promise<Response>) => (c: C) => Response | Promise<Response>;

const HASH_RE = /^[0-9a-f]{64}$/;

function str(v: unknown, name: string, max = 200): string {
  if (typeof v !== "string" || !v.trim() || v.length > max) throw apiError("invalid_request", `${name} is required`);
  return v.trim();
}

function shardArg(v: unknown): string {
  const i = Number(v);
  if (!Number.isInteger(i) || i < 0 || i >= gcShardNames().length) throw apiError("invalid_request", "shard is 0-15");
  return gcShardNames()[i]!;
}

function grace(v: unknown): number {
  if (v === undefined) return GC_DEFAULT_GRACE_MS;
  const ms = Number(v);
  if (!Number.isSafeInteger(ms) || ms < GC_MIN_GRACE_MS) throw apiError("invalid_request", `graceMs is at least ${GC_MIN_GRACE_MS}`);
  return ms;
}

/** The explicit flag a real deletion needs: `confirmDelete` spelled "delete <owner>". */
function requireDeleteConfirmation(owner: string, v: unknown): void {
  if (v !== `delete ${owner}`) {
    throw new ApiError(409, "camelfs_gc_refused", `a real sweep needs confirmDelete: "delete ${owner}" (without it, everything here is a dry run)`);
  }
}

function groupByShard(items: GcItem[]): Map<string, GcItem[]> {
  const out = new Map<string, GcItem[]>();
  for (const it of items) {
    if (!HASH_RE.test(it.hash)) throw apiError("invalid_request", `not an object hash: ${String(it.hash).slice(0, 80)}`);
    const name = gcShardName(it.hash);
    const list = out.get(name);
    if (list) list.push(it);
    else out.set(name, [it]);
  }
  return out;
}

export function registerCamelfsGcRoutes(app: Hono<{ Bindings: Env }>, adminRoute: AdminRoute): void {
  app.post("/v2/admin/camelfs-gc", adminRoute(async (c) => {
    if (!gcIndexNamespace(c.env)) throw new ApiError(503, "camelfs_gc_not_configured", "CAMELFS_OBJECT_INDEX_DO is not bound on this Worker");
    const body = (await c.req.json().catch(() => null)) as Record<string, unknown> | null;
    if (!body || typeof body !== "object") throw apiError("invalid_request", "Expected a JSON object");
    const op = str(body.op, "op");
    const control = gcControl(c.env);
    switch (op) {
      case "status": {
        const shards = await Promise.all(gcShardNames().map(async (name) => ({ name, ...(await gcShard(c.env, name).shardStats()) })));
        return c.json({ control: await control.status(), shards });
      }
      case "backfill-reset":
        return c.json(await control.resetBackfill(typeof body.note === "string" ? body.note.slice(0, 200) : undefined));
      case "backfill-start":
        return c.json(await control.startBackfill(typeof body.note === "string" ? body.note.slice(0, 200) : undefined));
      case "backfill-lineage": {
        const ns = c.env.CAMELFS_LINEAGE_DO;
        if (!ns) throw new ApiError(503, "camelfs_not_configured", "CAMELFS_LINEAGE_DO is not configured");
        const objectId = str(body.objectId, "objectId", 64);
        if (!/^[0-9a-f]{64}$/.test(objectId)) throw apiError("invalid_request", "objectId is a 64-hex Durable Object id");
        return c.json(await ns.get(ns.idFromString(objectId)).gcBackfillStep({ restart: body.restart === true }));
      }
      case "backfill-complete": {
        const ids = body.listedIds;
        if (!Array.isArray(ids) || ids.some((id) => typeof id !== "string")) throw apiError("invalid_request", "listedIds is an array of object ids");
        const res = await control.completeBackfill(ids as string[]);
        logEvent("camelfs_gc_backfill_marked_complete", { listed: res.listed });
        return c.json(res);
      }
      case "purge-tenant": {
        const tenantId = str(body.tenantId, "tenantId");
        if (body.confirm !== tenantId) throw apiError("invalid_request", "confirm must repeat the tenantId");
        if (body.approve === true) requireDeleteConfirmation(tenantId, body.confirmDelete);
        return c.json(await control.startPurge({ owner: tenantId, kind: "tenant", graceMs: grace(body.graceMs), approve: body.approve === true, by: "admin" }));
      }
      case "approve": {
        const owner = str(body.owner, "owner");
        requireDeleteConfirmation(owner, body.confirmDelete);
        return c.json(await control.approvePurge(owner, "admin"));
      }
      case "run-purge":
        return c.json(await control.runPurgeSteps(str(body.owner, "owner"), Math.min(200, Math.max(1, Number(body.steps) || 1))));
      case "preview-tenant": {
        const tenantId = str(body.tenantId, "tenantId");
        return c.json(await gcShard(c.env, shardArg(body.shard)).previewOwner(tenantId, typeof body.after === "string" ? body.after : undefined, Number(body.limit) || 1000));
      }
      case "sweep": {
        const owner = str(body.owner, "owner");
        const mode = body.mode === "delete" ? "delete" : "dry-run";
        if (mode === "delete") requireDeleteConfirmation(owner, body.confirmDelete);
        return c.json(await gcShard(c.env, shardArg(body.shard)).sweep({
          owner, mode, ...(typeof body.after === "string" ? { after: body.after } : {}),
          ...(body.headBudget !== undefined ? { headBudget: Number(body.headBudget) } : {}),
        }));
      }
      case "owners": {
        const hashes = body.hashes;
        if (!Array.isArray(hashes) || hashes.length > 1000) throw apiError("invalid_request", "hashes is an array of up to 1000 object hashes");
        const out: Record<string, unknown> = {};
        const perShard = await Promise.all(
          [...groupByShard((hashes as string[]).map((hash) => ({ hash })))].map(([name, items]) =>
            gcShard(c.env, name).ownersOf(items.map((i) => i.hash)),
          ),
        );
        Object.assign(out, ...perShard);
        return c.json(out);
      }
      case "owned-hashes":
        return c.json(await gcShard(c.env, shardArg(body.shard)).ownedHashes(typeof body.after === "string" ? body.after : undefined, Number(body.limit) || 5000));
      case "condemn-orphans": {
        const run = str(body.run, "run");
        if (!run.startsWith("orphans:")) throw apiError("invalid_request", "run is orphans:<id>");
        const items = body.items;
        if (!Array.isArray(items) || items.length > GC_REGISTER_MAX) throw apiError("invalid_request", `items is an array of up to ${GC_REGISTER_MAX} { hash, bytes }`);
        const backfill = (await control.status()).backfill;
        if (backfill.state !== "complete") throw new ApiError(409, "camelfs_gc_refused", `the object backfill is ${backfill.state}: orphans are only known after it completes`);
        const groups = [...groupByShard(items as GcItem[])];
        const graceMs = grace(body.graceMs);
        const results = await Promise.all(
          groups.map(([name, list]) => gcShard(c.env, name).condemnOrphans(run, list, graceMs)),
        );
        let condemned = 0;
        let owned = 0;
        for (const r of results) {
          condemned += r.condemned;
          owned += r.owned;
        }
        const purge = await control.startPurge({ owner: run, kind: "orphans", graceMs, by: "admin" });
        return c.json({ condemned, owned, purge });
      }
      default:
        throw apiError("invalid_request", `unknown op ${op}`);
    }
  }));
}
