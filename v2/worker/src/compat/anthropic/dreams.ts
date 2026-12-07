/**
 * Managed Agents Dreams adapter (`/v1/dreams*`, `client.beta.dreams.*`).
 *
 * Thin view over core dream jobs (`v2/worker/src/dreams.ts`):
 * - Translates CMA `inputs` (`memory_store`, `sessions`), `model` (string or `{ id, speed }`), and
 *   `output_behavior` onto core's single branch-edit-merge dream behavior (no core modes).
 * - Keeps all CMA-only display metadata (`modelDisplayId`, `modelSpeed`, `sessionIds`, `outputBehaviorType`)
 *   strictly in a `cma.dream_meta` sidecar document in TenantDO so `/v2/dreams` stays format-neutral.
 * - Maps core status `"cancelled"` <-> CMA `"canceled"`.
 * - Never mis-labels a `history_store` input as `memory_store`.
 */
import type { Context, Hono } from "hono";
import * as core from "../../dreams.ts";
import { ApiError, type Env } from "../../types.ts";
import { CompatError, invalid, notFound } from "./errors.ts";

type C = Context<{ Bindings: Env }>;
type Json = Record<string, unknown>;
type Tenant = ReturnType<typeof import("../../tenant-rpc.ts").getTenantStub>;

const NS_CMA_DREAM_META = "cma.dream_meta";

interface CmaDreamMeta extends Json {
  modelDisplayId: string;
  modelSpeed: "standard" | "fast";
  outputBehaviorType: "create_new" | "update_existing";
  /** Indexed by input position: original sorted CMA `session_ids` for each `sessions` input. */
  sessionIdsByIndex?: Record<string, string[]>;
}

export interface CmaDreamDeps {
  route: (
    scope: string,
    fn: (c: C, cma: { env: Env; auth: { tenantId: string; keyId?: string; kind: string }; tenant: Tenant }) => Promise<Response>,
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

export function toCmaDreamStatus(status: core.DreamStatus): string {
  return status === "cancelled" ? "canceled" : status;
}

export function fromCmaDreamStatus(raw: string): string {
  if (raw === "canceled") return "cancelled";
  if (raw === "cancelled") throw invalid("Invalid status 'cancelled'; expected 'canceled'");
  return raw;
}

export function renderCmaDreamInputs(inputs: core.DreamInput[], meta?: CmaDreamMeta | null): Json[] {
  const out: Json[] = [];
  for (let idx = 0; idx < inputs.length; idx++) {
    const i = inputs[idx]!;
    if (i.type === "memory_store") {
      out.push({ type: "memory_store", memory_store_id: i.memoryStoreId });
    } else if (i.type === "sessions") {
      const sids = meta?.sessionIdsByIndex?.[String(idx)] ?? [...i.agentIds].sort();
      out.push({ type: "sessions", session_ids: sids });
    } else if (i.type === "history_store") {
      // Never mis-label a history_store input as memory_store.
      out.push({ type: "history_store", history_store_id: i.historyStoreId });
    }
  }
  return out;
}

export function renderCmaDream(d: core.CoreDreamJob, meta?: CmaDreamMeta | null): Json {
  const outputs =
    d.status === "pending"
      ? []
      : [{ type: "memory_store", memory_store_id: d.targetStoreId }];
  return {
    id: d.id,
    archived_at: d.archivedAt,
    created_at: d.createdAt,
    ended_at: d.endedAt,
    error: d.error ? { type: d.error.type, message: d.error.message } : null,
    inputs: renderCmaDreamInputs(d.inputs, meta),
    instructions: d.instructions,
    model: {
      id: meta?.modelDisplayId ?? d.model,
      speed: meta?.modelSpeed ?? "standard",
    },
    output_behavior: { type: meta?.outputBehaviorType ?? "create_new" },
    outputs,
    remaining: Boolean(d.remaining),
    session_id: null,
    status: toCmaDreamStatus(d.status),
    stop_reason: d.stopReason ?? null,
    type: "dream",
    unprocessed_chunks: d.unprocessedChunks ?? 0,
    unread_notes: d.unreadNotes ?? 0,
    unread_sessions: d.unreadSessions ?? 0,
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

function parseOutputBehavior(raw: unknown): "create_new" | "update_existing" {
  if (raw === undefined || raw === null) return "create_new";
  if (typeof raw !== "object" || Array.isArray(raw)) throw invalid("output_behavior must be an object");
  const o = raw as Json;
  if (o.type === "create_new") return "create_new";
  if (o.type === "update_existing") return "update_existing";
  throw invalid("output_behavior.type must be 'create_new' or 'update_existing'");
}

async function loadMeta(tenant: Tenant, dreamId: string): Promise<CmaDreamMeta | null> {
  return (await tenant.compatGet(NS_CMA_DREAM_META, dreamId)) as CmaDreamMeta | null;
}

export function registerCmaDreamRoutes(app: Hono<{ Bindings: Env }>, deps: CmaDreamDeps): void {
  const { route, READ, WRITE, readJson, limitParam, pageParam, boolParam } = deps;

  app.post("/v1/dreams", route(WRITE, async (c, cma) => {
    const body = await readJson(c);
    if (!Array.isArray(body.inputs) || body.inputs.length === 0) {
      throw invalid("inputs must be a non-empty array");
    }
    const inputs: core.DreamInput[] = [];
    const sessionIdsByIndex: Record<string, string[]> = {};
    let hasSessionMeta = false;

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
        sessionIdsByIndex[String(inputs.length)] = [...sessionIds].sort();
        hasSessionMeta = true;
        inputs.push({ type: "sessions", agentIds });
      } else {
        throw invalid(`Unsupported dream input type '${String(o.type)}'`);
      }
    }

    const parsedModel = parseModelParam(body.model);
    const mappedModel = await deps.mapModel(cma, parsedModel.id);
    const outputBehaviorType = parseOutputBehavior(body.output_behavior);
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
        {
          inputs,
          model: mappedModel,
          instructions,
          trigger: "job",
        },
        { type: "api_actor", api_key_id: cma.auth.keyId ?? cma.auth.kind },
      ),
    );

    const meta: CmaDreamMeta = {
      modelDisplayId: parsedModel.id,
      modelSpeed: parsedModel.speed,
      outputBehaviorType,
      ...(hasSessionMeta ? { sessionIdsByIndex } : {}),
    };
    await cma.tenant.compatPut(NS_CMA_DREAM_META, dream.id, meta);

    return c.json(renderCmaDream(dream, meta));
  }));

  app.get("/v1/dreams", route(READ, async (c, cma) => {
    const rawStatuses = [
      ...(c.req.queries("statuses") ?? []),
      ...(c.req.queries("statuses[]") ?? []),
    ]
      .filter(Boolean)
      .map(fromCmaDreamStatus);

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
    const metas =
      out.dreams.length > 0
        ? ((await cma.tenant.compatGetMany(NS_CMA_DREAM_META, out.dreams.map((d) => d.id))) as Array<CmaDreamMeta | null>)
        : [];
    return c.json({
      data: out.dreams.map((d, i) => renderCmaDream(d, metas[i] ?? null)),
      next_page: out.next,
    });
  }));

  app.get("/v1/dreams/:id", route(READ, async (c, cma) => {
    const id = c.req.param("id") ?? "";
    const dream = await wrap(() =>
      core.getDream({ env: cma.env, tenantId: cma.auth.tenantId, tenant: cma.tenant }, id),
    );
    const meta = await loadMeta(cma.tenant, dream.id);
    return c.json(renderCmaDream(dream, meta));
  }));

  app.post("/v1/dreams/:id/archive", route(WRITE, async (c, cma) => {
    const id = c.req.param("id") ?? "";
    const dream = await wrap(() =>
      core.archiveDream({ env: cma.env, tenantId: cma.auth.tenantId, tenant: cma.tenant }, id),
    );
    const meta = await loadMeta(cma.tenant, dream.id);
    return c.json(renderCmaDream(dream, meta));
  }));

  app.post("/v1/dreams/:id/cancel", route(WRITE, async (c, cma) => {
    const id = c.req.param("id") ?? "";
    const dream = await wrap(() =>
      core.cancelDream({ env: cma.env, tenantId: cma.auth.tenantId, tenant: cma.tenant }, id),
    );
    const meta = await loadMeta(cma.tenant, dream.id);
    return c.json(renderCmaDream(dream, meta));
  }));
}
