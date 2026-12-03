import * as Layer from "effect/Layer";
import { verifyAdminHeader } from "../../auth.ts";
import { getCamelfsLineageStub } from "../../camelfs/lineage-do.ts";
import { objectKey } from "../../camelfs/objects.ts";
import { ApiError } from "../../types.ts";
import { route, type RouteInput } from "../routes.ts";
import { readJson, webJson } from "../support.ts";

// ---- Internal Native Cloudflare camelFS Admin Endpoints ----
async function outboxStatus({ request, env, params }: RouteInput<"/v2/internal/camelfs/lineages/:lineage/outbox">) {
  const query = new URL(request.url).searchParams;
  if (!verifyAdminHeader(env, request)) {
    throw new ApiError(401, "unauthorized", "Invalid or missing X-Admin-Key");
  }
  const lineage = params.lineage;
  const flush = query.get("flush") === "1" || query.get("flush") === "true";
  const verifyR2Hash = query.get("verifyR2Hash") ?? "";
  const status = await getCamelfsLineageStub(env, lineage).outboxStatus({ flush });
  let r2Exists: boolean | null = null;
  if (verifyR2Hash && /^[a-f0-9]{64}$/.test(verifyR2Hash) && env.CAMELFS_BUCKET) {
    const head = await env.CAMELFS_BUCKET.head(objectKey(verifyR2Hash));
    r2Exists = head !== null;
  }
  return webJson({ ...status, r2Exists });
}

async function listVms({ request, env, params }: RouteInput<"/v2/internal/camelfs/lineages/:lineage/vms">) {
  const query = new URL(request.url).searchParams;
  if (!verifyAdminHeader(env, request)) {
    throw new ApiError(401, "unauthorized", "Invalid or missing X-Admin-Key");
  }
  const lineage = params.lineage;
  const limit = Number(query.get("limit") ?? "") || undefined;
  const vms = await getCamelfsLineageStub(env, lineage).listVms({ limit });
  return webJson({ vms });
}

async function storageStatus({ request, env, params }: RouteInput<"/v2/internal/camelfs/lineages/:lineage/storage">) {
  const query = new URL(request.url).searchParams;
  if (!verifyAdminHeader(env, request)) {
    throw new ApiError(401, "unauthorized", "Invalid or missing X-Admin-Key");
  }
  const lineage = params.lineage;
  const stub = getCamelfsLineageStub(env, lineage);
  const prune = query.get("prune") === "1" || query.get("prune") === "true";
  const maintenance = prune ? await stub.runStorageMaintenance({ force: true }) : null;
  const stats = await stub.storageStats();
  return webJson({ ...stats, maintenance });
}

async function importLineages({ request, env }: RouteInput<"/v2/internal/camelfs/import-lineages">) {
  if (!verifyAdminHeader(env, request)) {
    throw new ApiError(401, "unauthorized", "Invalid or missing X-Admin-Key");
  }
  const body = (await readJson(request)) as {
    lineages: Array<{
      lineage: string;
      tenantId: string;
      defaultRef: string;
      createdAt: number;
      refs: Array<{ name: string; commit: string; tree: string; updatedAt: number }>;
    }>;
  };
  if (!Array.isArray(body.lineages) || body.lineages.length === 0) {
    throw new ApiError(400, "invalid_request", "`lineages` non-empty array is required");
  }
  if (body.lineages.length > 50) {
    throw new ApiError(400, "invalid_request", "max 50 lineages per batch");
  }
  const results = await Promise.all(
    body.lineages.map((lin) => getCamelfsLineageStub(env, lin.lineage).importLineage(lin)),
  );
  let importedRefs = 0;
  let skippedNewerRefs = 0;
  for (const r of results) {
    importedRefs += r.importedRefs;
    skippedNewerRefs += r.skippedNewerRefs;
  }
  return webJson({ count: results.length, importedRefs, skippedNewerRefs });
}

async function putRawR2({ request, env }: RouteInput<"/v2/internal/camelfs/put-raw-r2">) {
  const query = new URL(request.url).searchParams;
  if (!verifyAdminHeader(env, request)) {
    throw new ApiError(401, "unauthorized", "Invalid or missing X-Admin-Key");
  }
  if (!env.CAMELFS_BUCKET) {
    throw new ApiError(503, "camelfs_not_configured", "CAMELFS_BUCKET not configured");
  }
  const key = query.get("key") ?? "";
  if (!key.startsWith("objects/")) {
    throw new ApiError(400, "invalid_request", "key must start with objects/");
  }
  const kind = query.get("kind") ?? "";
  const body = await request.arrayBuffer();
  await env.CAMELFS_BUCKET.put(key, body, kind ? { customMetadata: { kind } } : undefined);
  return webJson({ ok: true, key, bytes: body.byteLength });
}

async function verifyLineage({ request, env, params }: RouteInput<"/v2/internal/camelfs/lineages/:lineage/verify">) {
  const query = new URL(request.url).searchParams;
  if (!verifyAdminHeader(env, request)) {
    throw new ApiError(401, "unauthorized", "Invalid or missing X-Admin-Key");
  }
  const lineage = params.lineage;
  const path = query.get("path") ?? "";
  const at = query.get("at") || "refs/heads/main";
  const stub = getCamelfsLineageStub(env, lineage);
  const refs = await stub.listRefs();
  const ls = await stub.ls({ at, path: "", recursive: true });
  let file = null;
  if (path) {
    file = await stub.read({ at, path });
  }
  return webJson({ lineage, refs: refs.refs, entryCount: ls.entries.length, entries: ls.entries.slice(0, 20), file });
}

export const camelfsInternalRoutes = Layer.mergeAll(
  route("GET", "/v2/internal/camelfs/lineages/:lineage/outbox", outboxStatus),
  route("GET", "/v2/internal/camelfs/lineages/:lineage/vms", listVms),
  route("GET", "/v2/internal/camelfs/lineages/:lineage/storage", storageStatus),
  route("POST", "/v2/internal/camelfs/import-lineages", importLineages),
  route("POST", "/v2/internal/camelfs/put-raw-r2", putRawR2),
  route("GET", "/v2/internal/camelfs/lineages/:lineage/verify", verifyLineage),
);
