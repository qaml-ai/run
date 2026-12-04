import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import { readAgentDeletion, startAgentDeletion } from "../../agent-deletion.ts";
import { startPreparedRun } from "../../agent-run-start.ts";
import { canReceiveAgentToken, parseRequestCredentials } from "../../auth.ts";
import { sandboxEnvironmentStatus } from "../../camelfs/environments.ts";
import { handleLanggraphImport } from "../../compat/langgraph/import.ts";
import { randomId } from "../../crypto.ts";
import { redactAgentConfigFields } from "../../lib/redact.ts";
import { effectiveVmSize } from "../../lib/vm-size.ts";
import { bridgeEvents } from "../../sse-bridge.ts";
import { requestsDefaultModel } from "../../starter-credit.ts";
import { getTenantStub } from "../../tenant-do.ts";
import { isMissingRpcMethod } from "../../tenant-rpc.ts";
import {
  ApiError,
  extractApiError,
  type AgentUpsertInput,
  type Env,
  type StartRunInput,
  type StoredMessage,
} from "../../types.ts";
import { getAgentTarget, prepareAgentRun } from "../agent-target.ts";
import { resolveTenantDefaultModel, upsertKeyedAgent } from "../agent-upsert.ts";
import { route, tenantAuth, tenantRoute, type RouteInput } from "../routes.ts";
import { createOnlyRequested, decodeOrBadRequest, positiveIntegerParam, readJson, requestQuery, webJson } from "../support.ts";

const { optionalKey } = Schema;
const listOrder = Schema.Literals(["id", "recent"]);
const nonBlank = Schema.String.check(Schema.makeFilter((value) => !!value.trim()));
const nullableString = Schema.NullOr(Schema.String);
const modelChange = Schema.Struct({ model: nonBlank, expectedModel: nonBlank, keyScope: optionalKey(Schema.Unknown) });
const spendLimit = Schema.Number.check(Schema.isFinite(), Schema.isGreaterThanOrEqualTo(0));
const spendLimitChange = Schema.Struct({ spendLimitUsd: spendLimit, expectedSpendLimitUsd: spendLimit });
const messagesSchema = Schema.Array(Schema.Unknown);
const keepRepoQuery = Schema.Literals(["true", "1", "false", "0"]);
const keepRepoBody = Schema.Struct({ keepRepo: optionalKey(Schema.Boolean) });
const toolIdentity = Schema.Struct({
  subject: nonBlank,
  context: optionalKey(Schema.Record(Schema.String, Schema.Unknown)),
});

type AgentPath = `/v2/agents/:idOrKey${"" | `/${string}`}`;
type AgentTarget = Awaited<ReturnType<typeof getAgentTarget>>;

type AgentMethod = "GET" | "POST" | "PATCH" | "PUT" | "DELETE";
type AgentOperation = Parameters<typeof getAgentTarget>[3];
type AgentInput<Path extends AgentPath> = RouteInput<Path> & AgentTarget;

function agentRoute<const Path extends AgentPath>(
  method: AgentMethod,
  path: Path,
  operation: AgentOperation,
  handle: (input: AgentInput<Path>) => Response | Promise<Response>,
  allowQueryToken = false,
) {
  return route(method, path, async (input) => {
    const { idOrKey } = input.params as { idOrKey: string };
    const target = await getAgentTarget(input.env, input.request, idOrKey, operation, allowQueryToken);
    return handle({ ...input, ...target });
  });
}

function agentJsonRoute<const Path extends AgentPath>(
  method: AgentMethod,
  path: Path,
  operation: AgentOperation,
  handle: (input: AgentInput<Path>) => unknown,
) {
  return agentRoute(method, path, operation, async (input) => webJson(await handle(input)));
}

/** `keepRepo` from `?keepRepo=true|false` and/or a JSON body `{ "keepRepo": boolean }`; they must agree. */
async function parseKeepRepo(request: Request): Promise<boolean> {
  const q = requestQuery(request).get("keepRepo");
  const fromQuery = q === null
    ? undefined
    : ["true", "1"].includes(decodeOrBadRequest(keepRepoQuery, q, "`keepRepo` must be true or false"));
  let fromBody: boolean | undefined;
  const text = await request.text().catch(() => "");
  if (text.trim()) {
    let body: unknown;
    try {
      body = JSON.parse(text);
    } catch {
      throw new ApiError(400, "invalid_request", "The request body must be JSON, e.g. { \"keepRepo\": true }");
    }
    const isObject = body !== null && typeof body === "object" && !Array.isArray(body);
    fromBody = isObject ? decodeOrBadRequest(keepRepoBody, body, "`keepRepo` must be a boolean").keepRepo : undefined;
  }
  if (fromQuery !== undefined && fromBody !== undefined && fromQuery !== fromBody) {
    throw new ApiError(400, "invalid_request", "`keepRepo` differs between the query and the body");
  }
  return fromQuery ?? fromBody ?? false;
}

async function startAgentRun(request: Request, env: Env, ctx: Pick<ExecutionContext, "waitUntil">, idOrKey: string) {
  const creds = await parseRequestCredentials(env, request);
  if (creds.kind === "admin") {
    throw new ApiError(401, "unauthorized", "Missing Bearer token");
  }
  const body = (await request.json()) as StartRunInput;
  if (body.actor !== undefined && creds.kind !== "tenant") {
    throw new ApiError(403, "forbidden", "A tenant credential is required to set the run actor");
  }
  if (body.keyScope !== undefined && creds.kind !== "tenant") {
    throw new ApiError(403, "forbidden", "A tenant credential is required to override keyScope");
  }
  const preacquireRunId = body.whileRunning !== "steer" ? randomId("run", 8) : undefined;
  const prep = await prepareAgentRun(env, creds, idOrKey, "run", {
    ...(body.keyScope !== undefined ? { keyScopeOverride: body.keyScope?.trim() || null } : {}),
    includeProviderCredentials: true,
    preacquireRunId,
  });
  return Response.json(
    await startPreparedRun(env, ctx, creds.tenantId, prep, preacquireRunId, (stub, hints) => stub.startRun(body, hints)),
  );
}

export const agentRoutes = Layer.mergeAll(
  route("PUT", "/v2/agents/:key", async ({ request, env, executionCtx, params: { key: rawKey } }) => {
    const creds = await parseRequestCredentials(env, request, { allowAdmin: true });
    if (!creds.tenantId.trim()) throw new ApiError(400, "invalid_request", "X-Tenant-Id is required");
    const key = rawKey.trim();
    if (!key) {
      throw new ApiError(400, "invalid_request", "Agent key cannot be empty");
    }
    const createOnly = createOnlyRequested(request.headers.get("If-None-Match"));
    const input = (await readJson(request).catch(() => ({}))) as AgentUpsertInput;
    const out = await upsertKeyedAgent(env, executionCtx, creds, key, input, createOnly ? { createOnly: true } : undefined);
    return webJson(out.body, out.status);
  }),

  tenantRoute("GET", "/v2/agents", async ({ request, env, auth }) => {
    const tenant = getTenantStub(env, auth.tenantId);
    const query = requestQuery(request);
    const limit = query.get("limit");
    const cursor = query.get("cursor");
    if (limit !== null || cursor !== null) {
      const pageSize = limit === null ? undefined : Math.min(200, decodeOrBadRequest(
        positiveIntegerParam, limit, "limit must be a positive integer",
      ));
      const order = query.get("order");
      return webJson(await tenant.listAgents({
        limit: pageSize,
        cursor: cursor ?? undefined,
        order: order === null ? undefined : decodeOrBadRequest(listOrder, order, "order must be id or recent"),
        prefix: query.get("prefix") ?? undefined,
        definitionId: query.get("definitionId") ?? undefined,
      }));
    }
    try {
      return webJson(await tenant.listAgentsView());
    } catch (error) {
      if (!isMissingRpcMethod(error, "listAgentsView")) throw error;
      return webJson({ agents: await tenant.listAgents() });
    }
  }, "agent:read"),

  agentJsonRoute("GET", "/v2/agents/:idOrKey", "read", async ({ env, stub, defaultModel }) => {
    // MCP and webhook tool headers are write-only: agent tokens with agent:read are handed to browsers.
    const { followsDefault, ...state } = await stub.getState(defaultModel);
    const sandboxStatus = state.sandbox
      ? (await sandboxEnvironmentStatus(env, state.tenantId, state.sandbox, state.network).catch(() => null)) ?? { state: "pending" }
      : undefined;
    const { instanceType, ...rest } = state;
    return redactAgentConfigFields({
      ...rest,
      model: followsDefault ? "camelrun/default" : state.model,
      // The environment and the instance type the agent's VMs start at (the default when it names none).
      sandbox: { ...(state.sandbox ?? {}), instanceType: effectiveVmSize(instanceType, env) },
      ...(sandboxStatus ? { sandboxStatus } : {}),
    });
  }),

  agentJsonRoute("PATCH", "/v2/agents/:idOrKey/model", "admin", async ({ request, env, auth, stub, modelIndexUpdates, defaultModel }) => {
    const { model: newModel, expectedModel, keyScope: rawScope } = decodeOrBadRequest(
      modelChange, await readJson(request).catch(() => null), "model and expectedModel are required",
    );
    const keyScope = rawScope === undefined ? undefined : decodeOrBadRequest(
      nullableString, rawScope, "keyScope must be a string or null",
    );
    if (!modelIndexUpdates) {
      throw new ApiError(503, "model_update_unavailable", "The tenant is still using an earlier runtime version");
    }
    const followsDefault = requestsDefaultModel(newModel);
    const model = followsDefault
      ? defaultModel ?? await resolveTenantDefaultModel(env, getTenantStub(env, auth.tenantId))
      : newModel.trim();
    return stub.updateModelIfIdle(
      model, expectedModel.trim(), keyScope === undefined ? undefined : keyScope?.trim() || null, followsDefault,
    );
  }),

  agentJsonRoute("PATCH", "/v2/agents/:idOrKey/spend-limit", "admin", async ({ request, auth, agentId, stub }) => {
    const { spendLimitUsd, expectedSpendLimitUsd } = decodeOrBadRequest(
      spendLimitChange, await readJson(request).catch(() => null),
      "Spend limits must be finite non-negative numbers", "invalid_spend_limit",
    );
    return stub.updateSpendLimitIfIdle({ tenantId: auth.tenantId, agentId }, spendLimitUsd, expectedSpendLimitUsd);
  }),

  agentRoute("DELETE", "/v2/agents/:idOrKey", "admin", async ({ request, env, auth, agentId }) => {
    const keepRepo = await parseKeepRepo(request);
    const deletion = await startAgentDeletion(env, { tenantId: auth.tenantId, agentId, keepRepo });
    // 202 while the deletion Workflow runs; 200 when it had already finished (a repeated DELETE).
    return webJson(deletion, deletion.status === "deleted" ? 200 : 202, { Location: deletion.statusUrl });
  }),

  /**
   * The agent's deletion. It answers after the agent is gone too (its index entry and storage are removed, its tombstone
   * is not), so it is looked up by id when the key no longer resolves.
   */
  route("GET", "/v2/agents/:idOrKey/deletion", async ({ request, env, params: { idOrKey } }) => {
    let tenantId: string;
    let agentId: string;
    try {
      const target = await getAgentTarget(env, request, idOrKey, "read");
      tenantId = target.auth.tenantId;
      agentId = target.agentId;
    } catch (error) {
      if (extractApiError(error)?.status !== 404 || !idOrKey.startsWith("agt_")) throw error;
      tenantId = (await tenantAuth(env, request, "agent:read")).tenantId;
      agentId = idOrKey;
    }
    const deletion = await readAgentDeletion(env, tenantId, agentId);
    if (!deletion) throw new ApiError(404, "deletion_not_found", "This agent has no deletion");
    return webJson(deletion);
  }),

  agentJsonRoute("PUT", "/v2/agents/:idOrKey/repo", "admin", ({ stub }) => stub.ensureAgentRepository()),

  route("POST", "/v2/agents/:idOrKey/runs", ({ request, env, executionCtx, params: { idOrKey } }) =>
    startAgentRun(request, env, executionCtx, idOrKey),
  ),

  agentJsonRoute("GET", "/v2/agents/:idOrKey/runs", "read", ({ stub }) => stub.getRunState()),

  agentJsonRoute("GET", "/v2/agents/:idOrKey/runs/:runId", "read", async ({ request, params: { runId }, stub }) => {
    const by = requestQuery(request).get("by");
    return stub.getRun(runId, by === "idempotency-key");
  }),

  agentJsonRoute("POST", "/v2/agents/:idOrKey/abort", "run", async ({ request, stub }) => {
    const body = (await readJson(request).catch(() => ({}))) as { keepQueued?: boolean; supersedeInputs?: boolean };
    return stub.abortRuns(body);
  }),

  agentRoute("GET", "/v2/agents/:idOrKey/events", "read", async ({ request, stub }) => {
    const query = requestQuery(request);
    const cursor = query.get("after");
    const runId = query.get("runId") || null;
    const accept = request.headers.get("Accept") ?? "";
    if (accept.includes("text/event-stream")) {
      const after = Number(request.headers.get("Last-Event-ID") ?? cursor ?? 0);
      if (!Number.isSafeInteger(after) || after < 0) {
        throw new ApiError(400, "invalid_request", "The event cursor must be a non-negative integer");
      }
      return bridgeEvents(stub, {
        after,
        runId,
        follow: query.get("follow") === "1",
      }, request.signal);
    }
    const after = cursor === "latest" ? "latest" : cursor ? Number(cursor) : 0;
    return webJson(await stub.getEvents({ after, runId }));
  }, true),

  agentRoute("GET", "/v2/agents/:idOrKey/ws", "run", async ({ request, stub }) => {
    return stub.fetch(new Request("https://agent.internal/ws", request));
  }, true),

  agentJsonRoute("GET", "/v2/agents/:idOrKey/history", "read", async ({ request, stub }) => {
    const query = requestQuery(request);
    const afterParam = query.get("after");
    const beforeParam = query.get("before");
    const before = beforeParam === "latest" ? Number.MAX_SAFE_INTEGER : beforeParam === null ? undefined : Number(beforeParam);
    if (before !== undefined && (afterParam !== null || !Number.isSafeInteger(before) || before < 1)) {
      throw new ApiError(400, "invalid_request", "Use either after or before, where before is a positive sequence or latest");
    }
    const after = afterParam ? Number(afterParam) : 0;
    const limit = Number(query.get("limit") || 50);
    return stub.getHistory({ after, limit, before });
  }),

  // LangGraph Agent Server / Deep Agents importer (compat/langgraph). It writes through these same /v2 routes with the
  // caller's own key, so it gets their auth, scopes and quotas.
  route("POST", "/v2/import/langgraph", ({ request, env, fetch }) =>
    handleLanggraphImport(request, env, fetch),
  ),

  agentJsonRoute("POST", "/v2/agents/:idOrKey/import-history", "admin", async ({ request, stub }) => {
    const body = (await readJson(request).catch(() => null)) as {
      messages?: unknown;
      append?: unknown;
      compaction?: { id: string; upToSeq: number; summary: string; createdAt: number } | null;
      appendFromAgentId?: unknown;
    } | null;
    if (!body || typeof body !== "object") {
      throw new ApiError(400, "invalid_request", "Request body must be a JSON object");
    }
    const messages = body.messages === undefined ? undefined : decodeOrBadRequest(
      messagesSchema, body.messages, "`messages` must be an array",
    );
    const appendFromAgentId = body.appendFromAgentId === undefined ? null : decodeOrBadRequest(
      nullableString, body.appendFromAgentId, "`appendFromAgentId` must be a string or null",
    );
    return stub.importHistory({
      messages: messages as StoredMessage[] | undefined,
      append: Boolean(body.append),
      compaction: body.compaction ?? null,
      appendFromAgentId,
    });
  }),

  agentJsonRoute("POST", "/v2/agents/:idOrKey/compact", "run", async ({ request, stub }) => {
    const body = (await readJson(request).catch(() => ({}))) as { summary?: string; keepLast?: number };
    return stub.compactHistory(body);
  }),

  agentJsonRoute("POST", "/v2/agents/:idOrKey/reset-context", "run", async ({ request, stub }) => {
    const body = (await readJson(request).catch(() => ({}))) as { summary?: string; keepLast?: number };
    return stub.resetContext(body);
  }),

  agentJsonRoute("POST", "/v2/agents/:idOrKey/fork", "admin", async ({ request, auth, stub }) => {
    const body = (await readJson(request).catch(() => ({}))) as {
      key?: string;
      atSeq?: number;
      atCommit?: string;
      forkRepo?: boolean;
      instructions?: string;
      toolIdentity?: AgentUpsertInput["toolIdentity"];
    };
    if (body.atCommit !== undefined) {
      decodeOrBadRequest(nonBlank, body.atCommit, "`atCommit` must be a non-empty commit hash string", "invalid_at_commit");
    }
    if (body.toolIdentity !== undefined) {
      decodeOrBadRequest(toolIdentity, body.toolIdentity, "Tool identity needs a subject and optional context object", "invalid_tool_identity");
    }
    const forked = await stub.forkAgent(body);
    if (!canReceiveAgentToken(auth)) {
      const { agentToken: _redacted, ...rest } = forked;
      return rest;
    }
    return forked;
  }),

  agentJsonRoute("POST", "/v2/agents/:idOrKey/inputs/:inputId", "input", async ({ request, params: { inputId }, auth, stub }) => {
    const body = (await readJson(request).catch(() => ({}))) as {
      approved?: boolean;
      answer?: unknown;
      wait?: boolean;
      actor?: string;
      message?: string;
    };
    if (body.actor !== undefined && auth.kind !== "tenant") {
      throw new ApiError(403, "forbidden", "A tenant credential is required to set the input actor");
    }
    return stub.respondToInput(inputId, body, auth.kind === "tenant");
  }),

  agentJsonRoute("GET", "/v2/agents/:idOrKey/inputs", "read", async ({ stub }) => {
    return { runs: await stub.getRunsWithPendingInputs() };
  }),

  agentRoute("POST", "/v2/agents/:idOrKey/workflows", "run", async ({ request, stub }) => {
    const body = (await readJson(request)) as {
      code: string;
      idempotencyKey?: string;
      wait?: boolean;
    };
    const out = await stub.runWorkflow(body);
    // `wait: false` answers `202` with the `running` record; read it with GET .../workflows/:workflowId.
    return webJson(out, out.status === "running" ? 202 : out.status === "completed" ? 200 : 422);
  }),

  agentJsonRoute("GET", "/v2/agents/:idOrKey/workflows/:workflowId", "read", ({ params: { workflowId }, stub }) => stub.getWorkflow(workflowId)),

  agentJsonRoute("POST", "/v2/agents/:idOrKey/dream", "run", ({ stub }) => stub.triggerDream()),
);
