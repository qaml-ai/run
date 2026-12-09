/**
 * Native v2 HTTP routes for swarms / fan-out batches (`/v2/swarms*`).
 *
 * Backed by the same `swarm/child-runner.ts` and `swarm/batch-engine.ts` core as workflow `wf.run`/`wf.map`
 * and the leader agent's `builtins: ["swarm"]` tools.
 */
import type { Context, Hono } from "hono";
import { getAgentStub } from "../agent/shared.ts";
import { randomId } from "../crypto.ts";
import { apiError } from "../lib/error-codes.ts";
import { assertSetupFunding } from "../setup-funding.ts";
import { getTenantStub, isMissingRpcMethod } from "../tenant-rpc.ts";
import type { AuthContext, Env } from "../types.ts";
import { validateSwarmCreateInput } from "./batch-engine.ts";
import {
  normalizeSwarmTarget,
  SWARM_MAX_REQUEST_BYTES,
  SWARM_PAGE_DEFAULT_LIMIT,
  SWARM_PAGE_MAX_LIMIT,
  swarmDoName,
  type SwarmCreateInput,
  type SwarmTarget,
} from "./types.ts";

type C = Context<{ Bindings: Env }>;
type TenantRouteFn = (
  scope: string | readonly string[],
  fn: (c: C, auth: AuthContext) => Response | Promise<Response>,
) => (c: C) => Promise<Response>;

function parseBoolQuery(raw: string | undefined, def: boolean): boolean {
  if (raw === undefined || raw === "") return def;
  if (raw === "true" || raw === "1") return true;
  if (raw === "false" || raw === "0") return false;
  throw apiError("invalid_request", `Expected boolean query value, got '${raw}'`);
}

function parseIntQuery(raw: string | undefined, name: string): number | undefined {
  if (raw === undefined || raw === "") return undefined;
  const n = Number(raw);
  if (!Number.isInteger(n)) throw apiError("invalid_request", `'${name}' must be an integer`);
  return n;
}

async function readSwarmBody(c: C): Promise<SwarmCreateInput> {
  const contentLength = Number(c.req.header("content-length") ?? 0);
  if (Number.isFinite(contentLength) && contentLength > SWARM_MAX_REQUEST_BYTES) {
    throw apiError(
      "payload_too_large",
      `Swarm request body exceeds maximum size of ${SWARM_MAX_REQUEST_BYTES} bytes`,
    );
  }
  const text = await c.req.text();
  if (text.length > SWARM_MAX_REQUEST_BYTES) {
    throw apiError(
      "payload_too_large",
      `Swarm request body exceeds maximum size of ${SWARM_MAX_REQUEST_BYTES} bytes`,
    );
  }
  if (!text.trim()) throw apiError("invalid_request", "JSON request body is required");
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    throw apiError("invalid_json", "Request body must be valid JSON");
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw apiError("invalid_request", "Request body must be a JSON object");
  }
  const obj = parsed as Record<string, unknown>;
  if (obj.items === undefined && Array.isArray(obj.inputs)) {
    obj.items = obj.inputs;
  }
  return obj as unknown as SwarmCreateInput;
}

async function callSwarmRpc<T>(method: string, fn: () => Promise<T>): Promise<T> {
  try {
    return await fn();
  } catch (err) {
    if (isMissingRpcMethod(err, method)) {
      throw apiError(
        "do_update_pending",
        "Swarm service is rolling out on this Durable Object; retry shortly",
      );
    }
    throw err;
  }
}

async function preflightTarget(
  tenant: ReturnType<typeof getTenantStub>,
  target: SwarmTarget,
): Promise<{ model?: string; keyScope?: string | null }> {
  const norm = normalizeSwarmTarget(target);
  if (norm.kind === "agent") {
    const existing = await tenant.resolveAgent(norm.agentIdOrKey);
    if (!existing) throw apiError("agent_not_found", `Target agent '${norm.agentIdOrKey}' not found`);
    return { model: existing.model || undefined, keyScope: existing.keyScope ?? null };
  }
  if (norm.kind === "definition") {
    const def = await tenant.getDefinition(norm.definition);
    if (!def) throw apiError("definition_not_found", `Agent definition '${norm.definition}' not found`);
    const defCfg = def.config as { model?: string; keyScope?: string | null };
    return {
      model: norm.overrides.model ?? defCfg.model,
      keyScope: norm.overrides.keyScope !== undefined ? norm.overrides.keyScope : (defCfg.keyScope ?? null),
    };
  }
  return {
    model: norm.config.model,
    keyScope: norm.config.keyScope ?? null,
  };
}

export function registerSwarmRoutes(
  app: Hono<{ Bindings: Env }>,
  tenantRoute: TenantRouteFn,
): void {
  app.post(
    "/v2/swarms",
    tenantRoute("agent:run", async (c, auth) => {
      const body = await readSwarmBody(c);
      // Validate ALL fields (items, concurrency, budgets, timeouts, wait:true cap, worker configs/SSRF)
      // BEFORE registering in TenantDO so invalid 400 requests never leave phantom `swarms_index` rows.
      const validated = validateSwarmCreateInput(c.env, body);

      const tenant = getTenantStub(c.env, auth.tenantId);
      await tenant.assertAbuseAdmission();

      // Validate targets up front and collect distinct (model, keyScope) pairs for upfront funding check.
      const fundingTargets = new Map<string, { model?: string; keyScope?: string | null }>();
      const recordFundingTarget = (info: { model?: string; keyScope?: string | null }) => {
        const key = `${info.model ?? ""}\0${info.keyScope ?? ""}`;
        if (!fundingTargets.has(key)) fundingTargets.set(key, info);
      };
      if (validated.defaultTarget !== null) {
        recordFundingTarget(await preflightTarget(tenant, validated.defaultTarget));
      }
      const checkedTargets = new Set<string>();
      for (const item of validated.normalizedItems) {
        if (item.target !== null) {
          const key = JSON.stringify(item.target);
          if (!checkedTargets.has(key)) {
            checkedTargets.add(key);
            recordFundingTarget(await preflightTarget(tenant, item.target));
          }
        }
      }

      // Upfront funding check (402 insufficient_credits before writing swarms_index or spinning up workers).
      let cachedDefaultModel: string | undefined;
      for (const ft of fundingTargets.values()) {
        let model = ft.model;
        if (!model || model === "default") {
          if (cachedDefaultModel === undefined) {
            cachedDefaultModel = (await tenant.getMe()).defaultModel;
          }
          model = cachedDefaultModel;
        }
        await assertSetupFunding(c.env, auth.tenantId, model, {
          surface: "swarm_create",
          keyScope: ft.keyScope ?? null,
        });
      }

      const headerIdem = c.req.header("idempotency-key")?.trim() || undefined;
      const idempotencyKey = body.idempotencyKey?.trim() || headerIdem;
      const candidateId = randomId("swm", 8);
      const { entry } = await callSwarmRpc("registerSwarm", () =>
        tenant.registerSwarm({
          id: candidateId,
          idempotencyKey: idempotencyKey ?? null,
          totalItems: validated.normalizedItems.length,
        }),
      );

      const swarmStub = getAgentStub(c.env, swarmDoName(auth.tenantId, entry.id));
      const result = await callSwarmRpc("startSwarm", () =>
        swarmStub.startSwarm({
          swarmId: entry.id,
          tenantId: auth.tenantId,
          input: { ...body, ...(idempotencyKey ? { idempotencyKey } : {}) },
        }),
      );

      return c.json(result, result.status === "running" ? 202 : 200);
    }),
  );

  app.get(
    "/v2/swarms",
    tenantRoute("agent:read", async (c, auth) => {
      const limit = parseIntQuery(c.req.query("limit"), "limit");
      if (limit !== undefined && (limit < 1 || limit > 100)) {
        throw apiError("invalid_request", "`limit` must be an integer between 1 and 100");
      }
      const status = c.req.query("status")?.trim() || null;
      if (status && !["running", "completed", "failed", "cancelled"].includes(status)) {
        throw apiError("invalid_request", `Invalid swarm status filter '${status}'`);
      }
      const tenant = getTenantStub(c.env, auth.tenantId);
      const swarms = await callSwarmRpc("listSwarms", () => tenant.listSwarms({ limit, status }));
      return c.json({ swarms });
    }),
  );

  app.get(
    "/v2/swarms/:swarmId",
    tenantRoute("agent:read", async (c, auth) => {
      const swarmId = c.req.param("swarmId") ?? "";
      const tenant = getTenantStub(c.env, auth.tenantId);
      const idx = await callSwarmRpc("getSwarmIndex", () => tenant.getSwarmIndex(swarmId));
      if (!idx) throw apiError("swarm_not_found", `Swarm '${swarmId}' not found`);

      const includeItems = parseBoolQuery(c.req.query("includeItems"), true);
      const limit = parseIntQuery(c.req.query("limit"), "limit") ?? SWARM_PAGE_DEFAULT_LIMIT;
      if (limit < 1 || limit > SWARM_PAGE_MAX_LIMIT) {
        throw apiError("invalid_request", `\`limit\` must be between 1 and ${SWARM_PAGE_MAX_LIMIT}`);
      }
      const cursor = c.req.query("cursor");
      const status = c.req.query("status");

      const swarmStub = getAgentStub(c.env, swarmDoName(auth.tenantId, swarmId));
      const detail = await callSwarmRpc("getSwarm", () =>
        swarmStub.getSwarm({
          tenantId: auth.tenantId,
          includeItems,
          limit,
          cursor,
          status,
        }),
      );
      return c.json(detail);
    }),
  );

  app.get(
    "/v2/swarms/:swarmId/items/:index",
    tenantRoute("agent:read", async (c, auth) => {
      const swarmId = c.req.param("swarmId") ?? "";
      const rawIdx = c.req.param("index") ?? "";
      const itemIdx = Number(rawIdx);
      if (!Number.isInteger(itemIdx) || itemIdx < 0) {
        throw apiError("invalid_request", "Item index must be a non-negative integer");
      }
      const tenant = getTenantStub(c.env, auth.tenantId);
      const idx = await callSwarmRpc("getSwarmIndex", () => tenant.getSwarmIndex(swarmId));
      if (!idx) throw apiError("swarm_not_found", `Swarm '${swarmId}' not found`);

      const swarmStub = getAgentStub(c.env, swarmDoName(auth.tenantId, swarmId));
      const item = await callSwarmRpc("getSwarmItem", () => swarmStub.getSwarmItem(auth.tenantId, itemIdx));
      return c.json(item);
    }),
  );

  app.post(
    "/v2/swarms/:swarmId/cancel",
    tenantRoute("agent:run", async (c, auth) => {
      const swarmId = c.req.param("swarmId") ?? "";
      const tenant = getTenantStub(c.env, auth.tenantId);
      const idx = await callSwarmRpc("getSwarmIndex", () => tenant.getSwarmIndex(swarmId));
      if (!idx) throw apiError("swarm_not_found", `Swarm '${swarmId}' not found`);

      const swarmStub = getAgentStub(c.env, swarmDoName(auth.tenantId, swarmId));
      const cancelled = await callSwarmRpc("cancelSwarm", () => swarmStub.cancelSwarm(auth.tenantId));
      return c.json(cancelled);
    }),
  );

  app.delete(
    "/v2/swarms/:swarmId",
    tenantRoute("agent:run", async (c, auth) => {
      const swarmId = c.req.param("swarmId") ?? "";
      const tenant = getTenantStub(c.env, auth.tenantId);
      const idx = await callSwarmRpc("getSwarmIndex", () => tenant.getSwarmIndex(swarmId));
      if (!idx) throw apiError("swarm_not_found", `Swarm '${swarmId}' not found`);

      const swarmStub = getAgentStub(c.env, swarmDoName(auth.tenantId, swarmId));
      await callSwarmRpc("deleteSwarm", () => swarmStub.deleteSwarm(auth.tenantId)).catch((err) => {
        if (err && typeof err === "object" && "code" in err && (err as { code?: string }).code === "swarm_not_found") {
          return;
        }
        throw err;
      });
      await callSwarmRpc("deleteSwarmIndex", () => tenant.deleteSwarmIndex(swarmId));
      return c.json({ deleted: true, id: swarmId });
    }),
  );
}
