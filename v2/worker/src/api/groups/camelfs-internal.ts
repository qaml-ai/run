import * as Layer from "effect/Layer";
import { getCamelfsLineageStub } from "../../camelfs/lineage-do.ts";
import { objectKey } from "../../camelfs/objects.ts";
import { ApiError } from "../../types.ts";
import { adminRoute, type RouteInput } from "../routes.ts";
import { readJson, requestQuery, webJson } from "../support.ts";

type LineageStub = ReturnType<typeof getCamelfsLineageStub>;
type ImportLineage = Parameters<LineageStub["importLineage"]>[0];
const internalPath = "/v2/internal/camelfs";

async function importLineages({ request, env }: RouteInput<"/v2/internal/camelfs/import-lineages">) {
  const body = await readJson<{ lineages: ImportLineage[] }>(request);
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
  const query = requestQuery(request);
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

type LineageInput = Pick<RouteInput, "env"> & { lineage: string; stub: LineageStub; query: URLSearchParams };

function lineageRoute(suffix: "outbox" | "vms" | "storage" | "verify", handle: (input: LineageInput) => Promise<Response>) {
  return adminRoute("GET", `${internalPath}/lineages/:lineage/${suffix}`, ({ request, env, params: { lineage } }) =>
    handle({ env, lineage, stub: getCamelfsLineageStub(env, lineage), query: requestQuery(request) }));
}

function enabled(query: URLSearchParams, key: "flush" | "prune") {
  const value = query.get(key);
  return value === "1" || value === "true";
}

export const camelfsInternalRoutes = Layer.mergeAll(
  lineageRoute("outbox", async ({ env, stub, query }) => {
    const verifyR2Hash = query.get("verifyR2Hash") ?? "";
    const status = await stub.outboxStatus({ flush: enabled(query, "flush") });
    const r2Exists = /^[a-f0-9]{64}$/.test(verifyR2Hash) && env.CAMELFS_BUCKET
      ? await env.CAMELFS_BUCKET.head(objectKey(verifyR2Hash)) !== null
      : null;
    return webJson({ ...status, r2Exists });
  }),
  lineageRoute("vms", async ({ stub, query }) => {
    const limit = Number(query.get("limit") ?? "") || undefined;
    return webJson({ vms: await stub.listVms({ limit }) });
  }),
  lineageRoute("storage", async ({ stub, query }) => {
    const maintenance = enabled(query, "prune") ? await stub.runStorageMaintenance({ force: true }) : null;
    return webJson({ ...await stub.storageStats(), maintenance });
  }),
  adminRoute("POST", `${internalPath}/import-lineages`, importLineages),
  adminRoute("POST", `${internalPath}/put-raw-r2`, putRawR2),
  lineageRoute("verify", async ({ lineage, stub, query }) => {
    const path = query.get("path") ?? "";
    const at = query.get("at") || "refs/heads/main";
    const { refs } = await stub.listRefs();
    const { entries } = await stub.ls({ at, path: "", recursive: true });
    const file = path ? await stub.read({ at, path }) : null;
    return webJson({ lineage, refs, entryCount: entries.length, entries: entries.slice(0, 20), file });
  }),
);
