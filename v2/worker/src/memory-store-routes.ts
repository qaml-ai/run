/**
 * Native v2 HTTP routes for core memory stores (`/v2/memory-stores*`).
 *
 * Thin JSON routes over `v2/worker/src/memory-stores.ts`, using camelCase payloads matching `/v2/repos` and `/v2/skills`.
 */
import type { Hono } from "hono";
import {
  archiveMemoryStore,
  createMemory,
  createMemoryStore,
  deleteMemory,
  deleteMemoryStore,
  formatMemory,
  formatMemoryStore,
  formatMemoryVersion,
  getMemory,
  getMemoryStore,
  getMemoryVersion,
  listMemoriesPage,
  listMemoryStores,
  listMemoryVersions,
  memoryActorOf,
  memoryErrorToApiError,
  resolveStoreParam,
  updateMemory,
  updateMemoryStore,
} from "./memory-stores.ts";
import { parseBoolQuery, parseIntQuery, readBody, storeContext as memCtx, withStoreErrors, type TenantRouteFn } from "./store-routes.ts";
import { ApiError, type Env } from "./types.ts";

const run = withStoreErrors(memoryErrorToApiError);

export function registerMemoryStoreRoutes(app: Hono<{ Bindings: Env }>, tenantRoute: TenantRouteFn): void {
  const READ = ["agent:read", "repo:read"];
  const WRITE = ["agent:write", "repo:write"];

  app.post("/v2/memory-stores", tenantRoute(WRITE, async (c, auth) => {
    const body = await readBody(c, true);
    const store = await run(() =>
      createMemoryStore(memCtx(c, auth), {
        name: body.name,
        description: body.description,
        metadata: body.metadata,
      }),
    );
    return c.json({ store: formatMemoryStore(store) }, 201);
  }));

  app.get("/v2/memory-stores", tenantRoute(READ, async (c, auth) => {
    const limit = parseIntQuery(c.req.query("limit"), "limit") ?? 50;
    if (limit < 1 || limit > 100) throw new ApiError(400, "invalid_request", "'limit' must be between 1 and 100");
    const out = await run(() =>
      listMemoryStores(memCtx(c, auth), {
        limit,
        after: c.req.query("after") || undefined,
        includeArchived: parseBoolQuery(c.req.query("includeArchived"), false),
      }),
    );
    return c.json({ stores: out.stores.map(formatMemoryStore), nextCursor: out.next });
  }));

  app.get("/v2/memory-stores/:storeId", tenantRoute(READ, async (c, auth) => {
    const ctx = memCtx(c, auth);
    const storeId = await resolveStoreParam(ctx, c.req.param("storeId")!);
    const store = await run(() => getMemoryStore(ctx, storeId));
    return c.json({ store: formatMemoryStore(store) });
  }));

  app.patch("/v2/memory-stores/:storeId", tenantRoute(WRITE, async (c, auth) => {
    const body = await readBody(c);
    const ctx = memCtx(c, auth);
    const storeId = await resolveStoreParam(ctx, c.req.param("storeId")!);
    const store = await run(() =>
      updateMemoryStore(ctx, storeId, {
        name: body.name,
        description: body.description,
        metadata: body.metadata,
      }),
    );
    return c.json({ store: formatMemoryStore(store) });
  }));

  app.post("/v2/memory-stores/:storeId/archive", tenantRoute(WRITE, async (c, auth) => {
    const ctx = memCtx(c, auth);
    const storeId = await resolveStoreParam(ctx, c.req.param("storeId")!);
    const store = await run(() => archiveMemoryStore(ctx, storeId));
    return c.json({ store: formatMemoryStore(store) });
  }));

  app.delete("/v2/memory-stores/:storeId", tenantRoute(WRITE, async (c, auth) => {
    const ctx = memCtx(c, auth);
    const storeId = await resolveStoreParam(ctx, c.req.param("storeId")!);
    const out = await run(() => deleteMemoryStore(ctx, storeId));
    return c.json({ ok: true, deleted: true, id: out.id });
  }));

  app.post("/v2/memory-stores/:storeId/memories", tenantRoute(WRITE, async (c, auth) => {
    const body = await readBody(c);
    const includeContent = parseBoolQuery(c.req.query("includeContent"), true);
    const ctx = memCtx(c, auth);
    const storeId = await resolveStoreParam(ctx, c.req.param("storeId")!);
    const memory = await run(() =>
      createMemory(
        ctx,
        storeId,
        { path: body.path, content: body.content, includeContent },
        memoryActorOf(auth),
      ),
    );
    return c.json({ memory: formatMemory(memory) }, 201);
  }));

  app.get("/v2/memory-stores/:storeId/memories", tenantRoute(READ, async (c, auth) => {
    const includeContent = parseBoolQuery(c.req.query("includeContent"), false);
    const ctx = memCtx(c, auth);
    const storeId = await resolveStoreParam(ctx, c.req.param("storeId")!);
    const page = await run(() =>
      listMemoriesPage(ctx, storeId, {
        limit: parseIntQuery(c.req.query("limit"), "limit"),
        after: c.req.query("after") || undefined,
        prefix: c.req.query("prefix"),
        depth: c.req.query("depth") || undefined,
        includeContent,
      }),
    );
    return c.json({
      memories: page.memories,
      ...(page.prefixes.length > 0 ? { prefixes: page.prefixes } : {}),
      nextCursor: page.nextCursor,
    });
  }));

  app.get("/v2/memory-stores/:storeId/memories/:memoryId", tenantRoute(READ, async (c, auth) => {
    const includeContent = parseBoolQuery(c.req.query("includeContent"), true);
    const ctx = memCtx(c, auth);
    const storeId = await resolveStoreParam(ctx, c.req.param("storeId")!);
    const memory = await run(() =>
      getMemory(ctx, storeId, c.req.param("memoryId")!, includeContent),
    );
    return c.json({ memory: formatMemory(memory) });
  }));

  app.patch("/v2/memory-stores/:storeId/memories/:memoryId", tenantRoute(WRITE, async (c, auth) => {
    const body = await readBody(c);
    const includeContent = parseBoolQuery(c.req.query("includeContent"), true);
    const ctx = memCtx(c, auth);
    const storeId = await resolveStoreParam(ctx, c.req.param("storeId")!);
    const memory = await run(() =>
      updateMemory(
        ctx,
        storeId,
        c.req.param("memoryId")!,
        {
          path: body.path,
          content: body.content,
          expectedRevision: body.expectedRevision as number | null | undefined,
          expectedSha256: body.expectedSha256 as string | null | undefined,
          includeContent,
        },
        memoryActorOf(auth),
      ),
    );
    return c.json({ memory: formatMemory(memory) });
  }));

  app.delete("/v2/memory-stores/:storeId/memories/:memoryId", tenantRoute(WRITE, async (c, auth) => {
    const rawRev = c.req.query("expectedRevision");
    const expectedRevision = rawRev !== undefined ? parseIntQuery(rawRev, "expectedRevision") : undefined;
    const expectedSha256 = c.req.query("expectedSha256") || undefined;
    const ctx = memCtx(c, auth);
    const storeId = await resolveStoreParam(ctx, c.req.param("storeId")!);
    const out = await run(() =>
      deleteMemory(
        ctx,
        storeId,
        c.req.param("memoryId")!,
        { ...(expectedRevision !== undefined ? { expectedRevision } : {}), ...(expectedSha256 ? { expectedSha256 } : {}) },
        memoryActorOf(auth),
      ),
    );
    return c.json({ ok: true, deleted: true, id: out.id });
  }));

  app.get("/v2/memory-stores/:storeId/versions", tenantRoute(READ, async (c, auth) => {
    const includeContent = parseBoolQuery(c.req.query("includeContent"), false);
    const ctx = memCtx(c, auth);
    const storeId = await resolveStoreParam(ctx, c.req.param("storeId")!);
    const out = await run(() =>
      listMemoryVersions(ctx, storeId, {
        limit: parseIntQuery(c.req.query("limit"), "limit"),
        page: c.req.query("after") || undefined,
        includeContent,
        memoryId: c.req.query("memoryId") || undefined,
        operation: c.req.query("operation") || undefined,
      }),
    );
    return c.json({ versions: out.versions.map(formatMemoryVersion), nextCursor: out.nextPage });
  }));

  app.get("/v2/memory-stores/:storeId/versions/:versionId", tenantRoute(READ, async (c, auth) => {
    const includeContent = parseBoolQuery(c.req.query("includeContent"), true);
    const ctx = memCtx(c, auth);
    const storeId = await resolveStoreParam(ctx, c.req.param("storeId")!);
    const version = await run(() =>
      getMemoryVersion(ctx, storeId, c.req.param("versionId")!, includeContent),
    );
    return c.json({ version: formatMemoryVersion(version) });
  }));
}
