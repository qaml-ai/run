/**
 * Managed Agents Dreams adapter (`/v1/dreams*`, `client.beta.dreams.*`).
 *
 * Thin view over core dream jobs (`v2/worker/src/dreams.ts`):
 * - Translates Managed Agents `inputs` (`memory_store`, `sessions`), `model` (string or `{ id, speed }`), and
 *   `output_behavior` (`create_new`, `update_existing`) onto core dream jobs.
 * - Maps `DreamStoreError` / `ApiError` to Managed Agents `CompatError` shapes and formats `BetaDream` envelopes.
 */
import type { Context, Hono } from "hono";
import * as core from "../../dreams.ts";
import { ApiError, type Env } from "../../types.ts";
import { CompatError, invalid, notFound } from "./errors.ts";

type C = Context<{ Bindings: Env }>;
type Json = Record<string, unknown>;

export interface CmaDreamDeps {
  route: (
    scope: string,
    fn: (c: C, cma: { env: Env; auth: { tenantId: string; keyId?: string; kind: string }; tenant: ReturnType<typeof import("../../tenant-rpc.ts").getTenantStub> }) => Promise<Response>,
  ) => (c: C) => Promise<Response>;
  READ: string;
  WRITE: string;
  readJson: (c: C) => Promise<Json>;
  limitParam: (c: C, def: number, max: number) => number;
  pageParam: (c: C) => string | undefined;
  boolParam: (c: C, name: string) => boolean;
  mapModel: (cma: any, modelId: string) => Promise<string>;
  resolveSessionAgentId: (cma: any, sessionId: string) => Promise<string | null>;
}

function mapError(err: unknown): never {
  if (err instanceof CompatError) throw err;
  if (err instanceof core.DreamStoreError) {
    if (err.kind === "not_found") throw notFound("Dream", err.resourceId ?? "");
    throw invalid(err.message);
  }
  if (err instanceof ApiError) {
    if (err.status === 404) throw new CompatError(404, "not_found_error", err.message);
    if (err.status === 400) throw invalid(err.message);
    throw new CompatError(err.status, "api_error", err.message);
  }
  throw err;
}

async function wrap<T>(fn: () => Promise<T>): Promise<T> {
  try {
    return await fn();
  } catch (err) {
    mapError(err);
  }
}

function renderInputs(inputs: core.DreamInput[]): Json[] {
  return inputs.map((i) => {
    if (i.type === "memory_store") {
      return { type: "memory_store", memory_store_id: i.memoryStoreId };
    }
    if (i.type === "agents") {
      return { type: "sessions", session_ids: [...(i.sessionIds ?? i.agentIds)].sort() };
    }
    return { type: "memory_store", memory_store_id: i.historyStoreId };
  });
}

function renderDream(d: core.CoreDreamJob): Json {
  return {
    id: d.id,
    archived_at: d.archivedAt,
    created_at: d.createdAt,
    ended_at: d.endedAt,
    error: d.error ? { type: d.error.type, message: d.error.message } : null,
    inputs: renderInputs(d.inputs),
    instructions: d.instructions,
    model: { id: d.modelDisplayId, speed: d.modelSpeed },
    output_behavior: { type: d.outputBehavior.type },
    outputs: d.outputs.map((o) => ({ type: "memory_store", memory_store_id: o.memoryStoreId })),
    session_id: null,
    status: d.status,
    type: "dream",
    usage: {
      cache_creation_input_tokens: d.usage.cacheCreationTokens,
      cache_read_input_tokens: d.usage.cacheReadTokens,
      input_tokens: d.usage.inputTokens,
      output_tokens: d.usage.outputTokens,
    },
  };
}

function parseModelParam(raw: unknown): { id: string; speed: "standard" | "fast" } {
  if (typeof raw === "string") {
    const id = raw.trim();
    if (!id || id.length > 256) throw invalid("model must be a string of 1 to 256 characters");
    return { id, speed: "standard" };
  }
  if (raw && typeof raw === "object" && !Array.isArray(raw)) {
    const o = raw as Json;
    if (typeof o.id !== "string" || !o.id.trim() || o.id.length > 256) {
      throw invalid("model.id must be a string of 1 to 256 characters");
    }
    const speed = o.speed === undefined || o.speed === null ? "standard" : o.speed;
    if (speed !== "standard") throw invalid("model.speed must be 'standard' for dreams");
    return { id: o.id.trim(), speed: "standard" };
  }
  throw invalid("model is required");
}

function parseOutputBehavior(raw: unknown): core.DreamOutputBehavior {
  if (raw === undefined || raw === null) return { type: "create_new" };
  if (typeof raw !== "object" || Array.isArray(raw)) throw invalid("output_behavior must be an object");
  const o = raw as Json;
  if (o.type === "create_new") return { type: "create_new" };
  if (o.type === "update_existing") return { type: "update_existing" };
  throw invalid("output_behavior.type must be 'create_new' or 'update_existing'");
}

function safeExec(c: C): Pick<ExecutionContext, "waitUntil"> {
  try {
    const exec = c.executionCtx;
    return { waitUntil: (p) => exec.waitUntil(p) };
  } catch {
    return { waitUntil: (p) => { void p.catch(() => {}); } };
  }
}

export function registerCmaDreamRoutes(app: Hono<{ Bindings: Env }>, deps: CmaDreamDeps): void {
  const { route, READ, WRITE, readJson, limitParam, pageParam, boolParam } = deps;

  app.post("/v1/dreams", route(WRITE, async (c, cma) => {
    const body = await readJson(c);
    if (!Array.isArray(body.inputs) || body.inputs.length === 0) {
      throw invalid("inputs must be a non-empty array");
    }
    const inputs: core.DreamInput[] = [];
    for (const raw of body.inputs) {
      if (!raw || typeof raw !== "object" || Array.isArray(raw)) throw invalid("Each entry in inputs must be an object");
      const o = raw as Json;
      if (o.type === "memory_store") {
        if (typeof o.memory_store_id !== "string" || !o.memory_store_id.trim()) {
          throw invalid("inputs[].memory_store_id is required");
        }
        inputs.push({ type: "memory_store", memoryStoreId: o.memory_store_id.trim() });
      } else if (o.type === "sessions") {
        if (!Array.isArray(o.session_ids) || o.session_ids.length < 1 || o.session_ids.length > 100) {
          throw invalid("inputs[].session_ids must contain 1 to 100 session ids");
        }
        const sessionIds = (o.session_ids as unknown[]).map((s) => {
          if (typeof s !== "string" || !s.trim()) throw invalid("inputs[].session_ids must contain strings");
          return s.trim();
        });
        if (new Set(sessionIds).size !== sessionIds.length) throw invalid("inputs[].session_ids must not contain duplicates");
        const agentIds: string[] = [];
        for (const sid of sessionIds) {
          const aid = await deps.resolveSessionAgentId(cma, sid);
          if (!aid) throw notFound("Session", sid);
          agentIds.push(aid);
        }
        inputs.push({ type: "agents", agentIds, sessionIds: [...sessionIds].sort() });
      } else {
        throw invalid(`Unsupported dream input type '${String(o.type)}'`);
      }
    }

    const parsedModel = parseModelParam(body.model);
    const mappedModel = await deps.mapModel(cma, parsedModel.id);
    const outputBehavior = parseOutputBehavior(body.output_behavior);
    const instructions =
      body.instructions === undefined || body.instructions === null
        ? null
        : typeof body.instructions === "string"
          ? body.instructions
          : (() => {
              throw invalid("instructions must be a string");
            })();

    const dream = await wrap(() =>
      core.createDream(
        { env: cma.env, tenantId: cma.auth.tenantId, tenant: cma.tenant },
        safeExec(c),
        {
          inputs,
          model: mappedModel,
          modelDisplayId: parsedModel.id,
          modelSpeed: parsedModel.speed,
          instructions,
          outputBehavior,
        },
        { type: "api_actor", api_key_id: cma.auth.keyId ?? cma.auth.kind },
      ),
    );
    return c.json(renderDream(dream));
  }));

  app.get("/v1/dreams", route(READ, async (c, cma) => {
    const rawStatuses = [
      ...(c.req.queries("statuses") ?? []),
      ...(c.req.queries("statuses[]") ?? []),
    ].filter(Boolean);
    const out = await wrap(() =>
      core.listDreams(
        { env: cma.env, tenantId: cma.auth.tenantId, tenant: cma.tenant },
        {
          limit: limitParam(c, 20, 100),
          after: pageParam(c),
          includeArchived: boolParam(c, "include_archived"),
          statuses: rawStatuses.length > 0 ? rawStatuses : undefined,
          createdGt: c.req.query("created_at[gt]"),
          createdLt: c.req.query("created_at[lt]"),
          createdGte: c.req.query("created_at[gte]"),
          createdLte: c.req.query("created_at[lte]"),
        },
      ),
    );
    return c.json({ data: out.dreams.map(renderDream), next_page: out.next });
  }));

  app.get("/v1/dreams/:id", route(READ, async (c, cma) => {
    const dream = await wrap(() =>
      core.getDream({ env: cma.env, tenantId: cma.auth.tenantId, tenant: cma.tenant }, c.req.param("id") ?? ""),
    );
    return c.json(renderDream(dream));
  }));

  app.post("/v1/dreams/:id/archive", route(WRITE, async (c, cma) => {
    const dream = await wrap(() =>
      core.archiveDream({ env: cma.env, tenantId: cma.auth.tenantId, tenant: cma.tenant }, c.req.param("id") ?? ""),
    );
    return c.json(renderDream(dream));
  }));

  app.post("/v1/dreams/:id/cancel", route(WRITE, async (c, cma) => {
    const dream = await wrap(() =>
      core.cancelDream({ env: cma.env, tenantId: cma.auth.tenantId, tenant: cma.tenant }, c.req.param("id") ?? ""),
    );
    return c.json(renderDream(dream));
  }));
}
