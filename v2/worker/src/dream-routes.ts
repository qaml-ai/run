/**
 * Native v2 HTTP routes for core dream jobs (`/v2/dreams*`).
 */
import type { Context, Hono } from "hono";
import {
  archiveDream,
  cancelDream,
  createDream,
  dreamErrorToApiError,
  getDream,
  listDreams,
  type DreamCtx,
  type DreamInput,
  type DreamOutputBehavior,
} from "./dreams.ts";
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

function parseBoolQuery(raw: string | undefined, def: boolean): boolean {
  if (raw === undefined || raw === "") return def;
  if (raw === "true" || raw === "1") return true;
  if (raw === "false" || raw === "0") return false;
  throw new ApiError(400, "invalid_request", `Expected boolean query value, got '${raw}'`);
}

function parseLimit(raw: string | undefined, def = 20): number {
  if (raw === undefined || raw === "") return def;
  const n = Number(raw);
  if (!Number.isInteger(n) || n < 1 || n > 100) {
    throw new ApiError(400, "invalid_request", "'limit' must be an integer between 1 and 100");
  }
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
  return raw.map((item) => {
    if (!item || typeof item !== "object" || Array.isArray(item)) {
      throw new ApiError(400, "invalid_request", "Each entry in 'inputs' must be an object");
    }
    const o = item as Json;
    if (o.type === "memory_store") {
      const memoryStoreId = typeof o.memoryStoreId === "string" ? o.memoryStoreId : typeof o.memory_store_id === "string" ? o.memory_store_id : "";
      if (!memoryStoreId) throw new ApiError(400, "invalid_request", "memory_store input requires 'memoryStoreId'");
      return { type: "memory_store", memoryStoreId };
    }
    if (o.type === "history_store") {
      const historyStoreId = typeof o.historyStoreId === "string" ? o.historyStoreId : typeof o.history_store_id === "string" ? o.history_store_id : "";
      if (!historyStoreId) throw new ApiError(400, "invalid_request", "history_store input requires 'historyStoreId'");
      return { type: "history_store", historyStoreId };
    }
    if (o.type === "agents") {
      if (!Array.isArray(o.agentIds) || o.agentIds.some((a) => typeof a !== "string" || !a.trim())) {
        throw new ApiError(400, "invalid_request", "agents input requires non-empty string array 'agentIds'");
      }
      return { type: "agents", agentIds: (o.agentIds as string[]).map((a) => a.trim()) };
    }
    throw new ApiError(400, "invalid_request", `Unknown dream input type '${String(o.type)}'`);
  });
}

function parseOutputBehavior(raw: unknown): DreamOutputBehavior | undefined {
  if (raw === undefined || raw === null) return undefined;
  if (typeof raw !== "object" || Array.isArray(raw)) {
    throw new ApiError(400, "invalid_request", "'outputBehavior' must be an object");
  }
  const o = raw as Json;
  if (o.type === "create_new") return { type: "create_new" };
  if (o.type === "update_existing") {
    const memoryStoreId = typeof o.memoryStoreId === "string" ? o.memoryStoreId : typeof o.memory_store_id === "string" ? o.memory_store_id : undefined;
    return { type: "update_existing", ...(memoryStoreId ? { memoryStoreId } : {}) };
  }
  throw new ApiError(400, "invalid_request", "'outputBehavior.type' must be 'create_new' or 'update_existing'");
}

async function run<T>(fn: () => Promise<T>): Promise<T> {
  try {
    return await fn();
  } catch (err) {
    throw dreamErrorToApiError(err);
  }
}

function safeExec(c: C): Pick<ExecutionContext, "waitUntil"> {
  try {
    const exec = c.executionCtx;
    return { waitUntil: (p) => exec.waitUntil(p) };
  } catch {
    return { waitUntil: (p) => { void p.catch(() => {}); } };
  }
}

export function registerDreamRoutes(app: Hono<{ Bindings: Env }>, tenantRoute: TenantRouteFn): void {
  const READ = "agent:read";
  const WRITE = "agent:write";

  app.post("/v2/dreams", tenantRoute(WRITE, async (c, auth) => {
    const body = await readBody(c);
    const inputs = parseInputs(body.inputs);
    const model = typeof body.model === "string" && body.model.trim() ? body.model.trim() : "camelrun/default";
    const outputBehavior = parseOutputBehavior(body.outputBehavior ?? body.output_behavior);
    const dream = await run(() =>
      createDream(
        dreamCtx(c, auth),
        safeExec(c),
        {
          inputs,
          model,
          instructions: (body.instructions as string | null | undefined) ?? null,
          outputBehavior,
          budgetUsd: (body.budgetUsd as number | null | undefined) ?? null,
        },
        { type: "api_actor", api_key_id: auth.keyId ?? auth.kind },
      ),
    );
    return c.json({ dream }, 201);
  }));

  app.get("/v2/dreams", tenantRoute(READ, async (c, auth) => {
    const statuses = c.req.queries("status") ?? c.req.queries("statuses") ?? undefined;
    const out = await run(() =>
      listDreams(dreamCtx(c, auth), {
        limit: parseLimit(c.req.query("limit")),
        after: c.req.query("after") || undefined,
        includeArchived: parseBoolQuery(c.req.query("includeArchived"), false),
        statuses: statuses && statuses.length > 0 ? statuses : undefined,
      }),
    );
    return c.json({ dreams: out.dreams, nextCursor: out.next });
  }));

  app.get("/v2/dreams/:dreamId", tenantRoute(READ, async (c, auth) => {
    const dream = await run(() => getDream(dreamCtx(c, auth), c.req.param("dreamId")!));
    return c.json({ dream });
  }));

  app.post("/v2/dreams/:dreamId/cancel", tenantRoute(WRITE, async (c, auth) => {
    const dream = await run(() => cancelDream(dreamCtx(c, auth), c.req.param("dreamId")!));
    return c.json({ dream });
  }));

  app.post("/v2/dreams/:dreamId/archive", tenantRoute(WRITE, async (c, auth) => {
    const dream = await run(() => archiveDream(dreamCtx(c, auth), c.req.param("dreamId")!));
    return c.json({ dream });
  }));
}
