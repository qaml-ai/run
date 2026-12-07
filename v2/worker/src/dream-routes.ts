/**
 * Native v2 HTTP routes for unified core dream jobs (`/v2/dreams*`).
 *
 * Thin format-neutral JSON routes over `v2/worker/src/dreams.ts`.
 * Uses camelRun v2 conventions (`cancelled`, camelCase, single `memory_store` sink with branch-edit-merge
 * audit trail) — no CMA `BetaDream` wire fields leak here.
 */
import type { Context, Hono } from "hono";
import {
  archiveDream,
  cancelDream,
  createDream,
  dreamErrorToApiError,
  getDream,
  listDreams,
  type CoreDreamJob,
  type DreamCtx,
  type DreamInput,
} from "./dreams.ts";
import type { MemoryActor } from "./memory-stores.ts";
import { getTenantStub } from "./tenant-rpc.ts";
import { ApiError, type AuthContext, type Env } from "./types.ts";

type C = Context<{ Bindings: Env }>;
type Json = Record<string, unknown>;
type TenantRouteFn = (
  scope: string | readonly string[],
  fn: (c: C, auth: AuthContext) => Response | Promise<Response>,
) => (c: C) => Promise<Response>;

function dreamCtx(c: C, auth: AuthContext): DreamCtx {
  return { env: c.env, tenantId: auth.tenantId, tenant: getTenantStub(c.env, auth.tenantId) };
}

function actorOf(auth: AuthContext): MemoryActor {
  return { type: "api_actor", api_key_id: auth.keyId ?? auth.kind };
}

function formatDream(d: CoreDreamJob): Json {
  return {
    id: d.id,
    status: d.status,
    trigger: d.trigger,
    agentId: d.agentId,
    inputs: d.inputs,
    targetStoreId: d.targetStoreId,
    model: d.model,
    instructions: d.instructions,
    budgetUsd: d.budgetUsd,
    branchRef: d.branchRef,
    baseCommit: d.baseCommit,
    dreamHead: d.dreamHead,
    mergeCommit: d.mergeCommit,
    chunks: d.chunks,
    remaining: Boolean(d.remaining),
    unprocessedChunks: d.unprocessedChunks ?? 0,
    unreadSessions: d.unreadSessions ?? 0,
    unreadNotes: d.unreadNotes ?? 0,
    stopReason: d.stopReason ?? null,
    consolidatedThrough: d.consolidatedThrough,
    usage: d.usage,
    error: d.error,
    archivedAt: d.archivedAt,
    createdAt: d.createdAt,
    updatedAt: d.updatedAt,
    endedAt: d.endedAt,
  };
}

function parseBoolQuery(raw: string | undefined, def: boolean): boolean {
  if (raw === undefined || raw === "") return def;
  if (raw === "true" || raw === "1") return true;
  if (raw === "false" || raw === "0") return false;
  throw new ApiError(400, "invalid_request", `Expected boolean query value, got '${raw}'`);
}

function parseIntQuery(raw: string | undefined, name: string): number | undefined {
  if (raw === undefined || raw === "") return undefined;
  const n = Number(raw);
  if (!Number.isInteger(n)) throw new ApiError(400, "invalid_request", `'${name}' must be an integer`);
  return n;
}

async function readBody(c: C): Promise<Json> {
  const text = await c.req.text();
  if (!text.trim()) throw new ApiError(400, "invalid_request", "JSON request body is required");
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    throw new ApiError(400, "invalid_json", "Request body must be valid JSON");
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new ApiError(400, "invalid_request", "Request body must be a JSON object");
  }
  return parsed as Json;
}

function parseInputs(raw: unknown): DreamInput[] {
  if (!Array.isArray(raw) || raw.length === 0) {
    throw new ApiError(400, "invalid_request", "'inputs' must be a non-empty array");
  }
  const out: DreamInput[] = [];
  for (const item of raw) {
    if (!item || typeof item !== "object" || Array.isArray(item)) {
      throw new ApiError(400, "invalid_request", "Each entry in 'inputs' must be an object");
    }
    const o = item as Json;
    if (o.type === "memory_store") {
      if (typeof o.memoryStoreId !== "string" || !o.memoryStoreId.trim()) {
        throw new ApiError(400, "invalid_request", "memory_store input requires 'memoryStoreId'");
      }
      out.push({ type: "memory_store", memoryStoreId: o.memoryStoreId.trim() });
    } else if (o.type === "sessions") {
      if (!Array.isArray(o.agentIds) || o.agentIds.length === 0) {
        throw new ApiError(400, "invalid_request", "sessions input requires a non-empty 'agentIds' array");
      }
      const agentIds = (o.agentIds as unknown[]).map((a) => {
        if (typeof a !== "string" || !a.trim()) {
          throw new ApiError(400, "invalid_request", "sessions.agentIds must contain non-empty strings");
        }
        return a.trim();
      });
      out.push({ type: "sessions", agentIds });
    } else if (o.type === "agent") {
      if (typeof o.agentId !== "string" || !o.agentId.trim()) {
        throw new ApiError(400, "invalid_request", "agent input requires 'agentId'");
      }
      out.push({ type: "sessions", agentIds: [o.agentId.trim()] });
    } else if (o.type === "history_store") {
      if (typeof o.historyStoreId !== "string" || !o.historyStoreId.trim()) {
        throw new ApiError(400, "invalid_request", "history_store input requires 'historyStoreId'");
      }
      out.push({ type: "history_store", historyStoreId: o.historyStoreId.trim() });
    } else {
      throw new ApiError(400, "invalid_request", `Unsupported dream input type '${String(o.type)}'`);
    }
  }
  return out;
}

async function run<T>(fn: () => Promise<T>): Promise<T> {
  try {
    return await fn();
  } catch (err) {
    throw dreamErrorToApiError(err);
  }
}

export function registerDreamRoutes(app: Hono<{ Bindings: Env }>, tenantRoute: TenantRouteFn): void {
  const READ = ["agent:read", "repo:read"];
  const WRITE = ["agent:run", "agent:write"];

  app.post("/v2/dreams", tenantRoute(WRITE, async (c, auth) => {
    const body = await readBody(c);
    const inputs = parseInputs(body.inputs);
    if (body.targetStoreId !== undefined && body.targetStoreId !== null && typeof body.targetStoreId !== "string") {
      throw new ApiError(400, "invalid_request", "'targetStoreId' must be a string");
    }
    if (body.agentId !== undefined && body.agentId !== null && typeof body.agentId !== "string") {
      throw new ApiError(400, "invalid_request", "'agentId' must be a string");
    }
    if (body.model !== undefined && body.model !== null && typeof body.model !== "string") {
      throw new ApiError(400, "invalid_request", "'model' must be a string");
    }
    if (body.keyScope !== undefined && body.keyScope !== null && typeof body.keyScope !== "string") {
      throw new ApiError(400, "invalid_request", "'keyScope' must be a string");
    }
    if (body.instructions !== undefined && body.instructions !== null && typeof body.instructions !== "string") {
      throw new ApiError(400, "invalid_request", "'instructions' must be a string");
    }
    if (body.budgetUsd !== undefined && body.budgetUsd !== null && typeof body.budgetUsd !== "number") {
      throw new ApiError(400, "invalid_request", "'budgetUsd' must be a number");
    }

    const dream = await run(() =>
      createDream(
        dreamCtx(c, auth),
        {
          inputs,
          targetStoreId: (body.targetStoreId as string | null | undefined) ?? null,
          agentId: (body.agentId as string | null | undefined) ?? null,
          model: (body.model as string | null | undefined) ?? null,
          keyScope: (body.keyScope as string | null | undefined) ?? null,
          instructions: (body.instructions as string | null | undefined) ?? null,
          budgetUsd: (body.budgetUsd as number | null | undefined) ?? null,
          trigger: "job",
        },
        actorOf(auth),
      ),
    );
    return c.json({ dream: formatDream(dream) }, 201);
  }));

  app.get("/v2/dreams", tenantRoute(READ, async (c, auth) => {
    const limit = parseIntQuery(c.req.query("limit"), "limit") ?? 20;
    if (limit < 1 || limit > 100) {
      throw new ApiError(400, "invalid_request", "'limit' must be between 1 and 100");
    }
    const rawStatuses = [
      ...(c.req.queries("statuses") ?? []),
      ...(c.req.queries("statuses[]") ?? []),
      ...(c.req.query("status") ? [c.req.query("status")!] : []),
    ]
      .flatMap((s) => s.split(","))
      .map((s) => s.trim())
      .filter(Boolean);

    const out = await run(() =>
      listDreams(dreamCtx(c, auth), {
        limit,
        after: c.req.query("after") || undefined,
        includeArchived: parseBoolQuery(c.req.query("includeArchived"), false),
        statuses: rawStatuses.length > 0 ? rawStatuses : undefined,
        createdGt: c.req.query("createdGt") || undefined,
        createdLt: c.req.query("createdLt") || undefined,
        createdGte: c.req.query("createdGte") || undefined,
        createdLte: c.req.query("createdLte") || undefined,
      }),
    );
    return c.json({ dreams: out.dreams.map(formatDream), nextCursor: out.next });
  }));

  app.get("/v2/dreams/:dreamId", tenantRoute(READ, async (c, auth) => {
    const dream = await run(() => getDream(dreamCtx(c, auth), c.req.param("dreamId")!));
    return c.json({ dream: formatDream(dream) });
  }));

  app.post("/v2/dreams/:dreamId/cancel", tenantRoute(WRITE, async (c, auth) => {
    const dream = await run(() => cancelDream(dreamCtx(c, auth), c.req.param("dreamId")!));
    return c.json({ dream: formatDream(dream) });
  }));

  app.post("/v2/dreams/:dreamId/archive", tenantRoute(WRITE, async (c, auth) => {
    const dream = await run(() => archiveDream(dreamCtx(c, auth), c.req.param("dreamId")!));
    return c.json({ dream: formatDream(dream) });
  }));
}
