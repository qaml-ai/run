import * as Layer from "effect/Layer";
import { readAgentDeletion, startAgentDeletion } from "../../agent-deletion.ts";
import { startPreparedRun } from "../../agent-run-start.ts";
import { assertTenantScope, authenticateRequest, canReceiveAgentToken, parseRequestCredentials } from "../../auth.ts";
import { sandboxEnvironmentStatus } from "../../camelfs/environments.ts";
import { handleLanggraphImport } from "../../compat/langgraph/import.ts";
import { randomId } from "../../crypto.ts";
import { redactAgentConfigFields } from "../../lib/redact.ts";
import { effectiveVmSize } from "../../lib/vm-size.ts";
import { DEFAULT_MODEL_ID } from "../../pi/models.ts";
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
import { getAgentTarget } from "../agent-target.ts";
import { upsertKeyedAgent } from "../agent-upsert.ts";
import { route } from "../routes.ts";
import { readJson, webJson } from "../support.ts";

function createOnlyRequested(request: Request): boolean {
  const value = request.headers.get("If-None-Match");
  if (value === null) return false;
  if (value.trim() === "*") return true;
  throw new ApiError(400, "invalid_request", "`If-None-Match` must be `*` (create only); this API has no ETags");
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
  const tenantStub = getTenantStub(env, creds.tenantId);
  const prep = await tenantStub.authorizeAndPrepareRun({
    credKind: creds.kind,
    tokenHash: creds.tokenHash,
    agentIdFromToken: creds.kind === "agent" ? creds.agentId : undefined,
    idOrKey,
    defaultModel: env.DEFAULT_MODEL ?? DEFAULT_MODEL_ID,
    ...(body.keyScope !== undefined ? { keyScopeOverride: body.keyScope?.trim() || null } : {}),
    operation: "run",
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
    const createOnly = createOnlyRequested(request);
    const input = (await readJson(request).catch(() => ({}))) as AgentUpsertInput;
    const out = await upsertKeyedAgent(env, executionCtx, creds, key, input, createOnly ? { createOnly: true } : undefined);
    return webJson(out.body, out.status);
  }),

  route("GET", "/v2/agents", async ({ request, env }) => {
    const auth = await authenticateRequest(env, request);
    assertTenantScope(auth, "agent:read");
    const tenant = getTenantStub(env, auth.tenantId);
    const query = new URL(request.url).searchParams;
    const limit = query.get("limit");
    const cursor = query.get("cursor");
    if (limit !== null || cursor !== null) {
      if (limit !== null && (!/^\d+$/.test(limit) || !Number.isSafeInteger(Number(limit)) || Number(limit) < 1)) {
        throw new ApiError(400, "invalid_request", "limit must be a positive integer");
      }
      const order = query.get("order");
      if (order !== null && order !== "id" && order !== "recent") {
        throw new ApiError(400, "invalid_request", "order must be id or recent");
      }
      return webJson(await tenant.listAgents({
        limit: limit === null ? undefined : Math.min(200, Number(limit)),
        cursor: cursor ?? undefined,
        order: order ?? undefined,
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
  }),

  route("GET", "/v2/agents/:idOrKey", async ({ request, env, params: { idOrKey } }) => {
    const { stub, defaultModel } = await getAgentTarget(env, request, idOrKey, "read");
    // MCP and webhook tool headers are write-only: agent tokens with agent:read are handed to browsers.
    const { followsDefault, ...state } = await stub.getState(defaultModel);
    const sandboxStatus = state.sandbox
      ? (await sandboxEnvironmentStatus(env, state.tenantId, state.sandbox, state.network).catch(() => null)) ?? { state: "pending" }
      : undefined;
    const { instanceType, ...rest } = state;
    return webJson(redactAgentConfigFields({
      ...rest,
      model: followsDefault ? "camelrun/default" : state.model,
      // The environment and the instance type the agent's VMs start at (the default when it names none).
      sandbox: { ...(state.sandbox ?? {}), instanceType: effectiveVmSize(instanceType, env) },
      ...(sandboxStatus ? { sandboxStatus } : {}),
    }));
  }),

  route("PATCH", "/v2/agents/:idOrKey/model", async ({ request, env, params: { idOrKey } }) => {
    const { auth, stub, modelIndexUpdates, defaultModel } = await getAgentTarget(env, request, idOrKey, "admin");
    const body = await readJson(request).catch(() => null) as { model?: unknown; expectedModel?: unknown; keyScope?: unknown } | null;
    if (typeof body?.model !== "string" || !body.model.trim() ||
        typeof body.expectedModel !== "string" || !body.expectedModel.trim()) {
      throw new ApiError(400, "invalid_request", "model and expectedModel are required");
    }
    if (body.keyScope !== undefined && body.keyScope !== null && typeof body.keyScope !== "string") {
      throw new ApiError(400, "invalid_request", "keyScope must be a string or null");
    }
    if (!modelIndexUpdates) {
      throw new ApiError(503, "model_update_unavailable", "The tenant is still using an earlier runtime version");
    }
    const followsDefault = requestsDefaultModel(body.model);
    const model = followsDefault
      ? defaultModel ?? (await getTenantStub(env, auth.tenantId).getMe()).defaultModel ?? env.DEFAULT_MODEL ?? DEFAULT_MODEL_ID
      : body.model.trim();
    return webJson(await stub.updateModelIfIdle(
      model,
      body.expectedModel.trim(),
      body.keyScope === undefined ? undefined : (body.keyScope?.trim() || null),
      followsDefault,
    ));
  }),

  route("PATCH", "/v2/agents/:idOrKey/spend-limit", async ({ request, env, params: { idOrKey } }) => {
    const { auth, agentId, stub } = await getAgentTarget(env, request, idOrKey, "admin");
    const body = await readJson(request).catch(() => null) as { spendLimitUsd?: unknown; expectedSpendLimitUsd?: unknown } | null;
    if (typeof body?.spendLimitUsd !== "number" || !Number.isFinite(body.spendLimitUsd) || body.spendLimitUsd < 0 ||
        typeof body.expectedSpendLimitUsd !== "number" || !Number.isFinite(body.expectedSpendLimitUsd) || body.expectedSpendLimitUsd < 0) {
      throw new ApiError(400, "invalid_spend_limit", "Spend limits must be finite non-negative numbers");
    }
    return webJson(await stub.updateSpendLimitIfIdle({ tenantId: auth.tenantId, agentId }, body.spendLimitUsd, body.expectedSpendLimitUsd));
  }),

  route("DELETE", "/v2/agents/:idOrKey", async ({ request, env, params: { idOrKey } }) => {
    const { auth, agentId } = await getAgentTarget(env, request, idOrKey, "admin");
    const deletion = await startAgentDeletion(env, { tenantId: auth.tenantId, agentId });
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
      const auth = await authenticateRequest(env, request);
      assertTenantScope(auth, "agent:read");
      tenantId = auth.tenantId;
      agentId = idOrKey;
    }
    const deletion = await readAgentDeletion(env, tenantId, agentId);
    if (!deletion) throw new ApiError(404, "deletion_not_found", "This agent has no deletion");
    return webJson(deletion);
  }),

  route("PUT", "/v2/agents/:idOrKey/repo", async ({ request, env, params: { idOrKey } }) => {
    const { stub } = await getAgentTarget(env, request, idOrKey, "admin");
    return webJson(await stub.ensureAgentRepository());
  }),

  route("POST", "/v2/agents/:idOrKey/runs", ({ request, env, executionCtx, params: { idOrKey } }) =>
    startAgentRun(request, env, executionCtx, idOrKey),
  ),

  route("GET", "/v2/agents/:idOrKey/runs", async ({ request, env, params: { idOrKey } }) => {
    const { stub } = await getAgentTarget(env, request, idOrKey, "read");
    return webJson(await stub.getRunState());
  }),

  route("GET", "/v2/agents/:idOrKey/runs/:runId", async ({ request, env, params: { idOrKey, runId } }) => {
    const { stub } = await getAgentTarget(env, request, idOrKey, "read");
    const by = new URL(request.url).searchParams.get("by");
    return webJson(await stub.getRun(runId, by === "idempotency-key"));
  }),

  route("POST", "/v2/agents/:idOrKey/abort", async ({ request, env, params: { idOrKey } }) => {
    const { stub } = await getAgentTarget(env, request, idOrKey, "run");
    const body = (await readJson(request).catch(() => ({}))) as { keepQueued?: boolean; supersedeInputs?: boolean };
    return webJson(await stub.abortRuns(body));
  }),

  route("GET", "/v2/agents/:idOrKey/events", async ({ request, env, params: { idOrKey } }) => {
    const { stub } = await getAgentTarget(env, request, idOrKey, "read", true);
    const query = new URL(request.url).searchParams;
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
  }),

  route("GET", "/v2/agents/:idOrKey/ws", async ({ request, env, params: { idOrKey } }) => {
    const { stub } = await getAgentTarget(env, request, idOrKey, "run", true);
    return stub.fetch(new Request("https://agent.internal/ws", request));
  }),

  route("GET", "/v2/agents/:idOrKey/history", async ({ request, env, params: { idOrKey } }) => {
    const { stub } = await getAgentTarget(env, request, idOrKey, "read");
    const query = new URL(request.url).searchParams;
    const afterParam = query.get("after");
    const beforeParam = query.get("before");
    const before = beforeParam === "latest" ? Number.MAX_SAFE_INTEGER : beforeParam === null ? undefined : Number(beforeParam);
    if (before !== undefined && (afterParam !== null || !Number.isSafeInteger(before) || before < 1)) {
      throw new ApiError(400, "invalid_request", "Use either after or before, where before is a positive sequence or latest");
    }
    const after = afterParam ? Number(afterParam) : 0;
    const limit = Number(query.get("limit") || 50);
    return webJson(await stub.getHistory({ after, limit, before }));
  }),

  // LangGraph Agent Server / Deep Agents importer (compat/langgraph). It writes through these same /v2 routes with the
  // caller's own key, so it gets their auth, scopes and quotas.
  route("POST", "/v2/import/langgraph", ({ request, env, fetch }) =>
    handleLanggraphImport(request, env, fetch),
  ),

  route("POST", "/v2/agents/:idOrKey/import-history", async ({ request, env, params: { idOrKey } }) => {
    const { stub } = await getAgentTarget(env, request, idOrKey, "admin");
    const body = (await readJson(request).catch(() => null)) as {
      messages?: unknown;
      append?: unknown;
      compaction?: { id: string; upToSeq: number; summary: string; createdAt: number } | null;
      appendFromAgentId?: unknown;
    } | null;
    if (!body || typeof body !== "object") {
      throw new ApiError(400, "invalid_request", "Request body must be a JSON object");
    }
    if (body.messages !== undefined && !Array.isArray(body.messages)) {
      throw new ApiError(400, "invalid_request", "`messages` must be an array");
    }
    if (
      body.appendFromAgentId !== undefined &&
      body.appendFromAgentId !== null &&
      typeof body.appendFromAgentId !== "string"
    ) {
      throw new ApiError(400, "invalid_request", "`appendFromAgentId` must be a string or null");
    }
    return webJson(
      await stub.importHistory({
        messages: body.messages as StoredMessage[] | undefined,
        append: Boolean(body.append),
        compaction: body.compaction ?? null,
        appendFromAgentId: (body.appendFromAgentId as string | null | undefined) ?? null,
      }),
    );
  }),

  route("POST", "/v2/agents/:idOrKey/compact", async ({ request, env, params: { idOrKey } }) => {
    const { stub } = await getAgentTarget(env, request, idOrKey, "run");
    const body = (await readJson(request).catch(() => ({}))) as { summary?: string; keepLast?: number };
    return webJson(await stub.compactHistory(body));
  }),

  route("POST", "/v2/agents/:idOrKey/reset-context", async ({ request, env, params: { idOrKey } }) => {
    const { stub } = await getAgentTarget(env, request, idOrKey, "run");
    const body = (await readJson(request).catch(() => ({}))) as { summary?: string; keepLast?: number };
    return webJson(await stub.resetContext(body));
  }),

  route("POST", "/v2/agents/:idOrKey/fork", async ({ request, env, params: { idOrKey } }) => {
    const { auth, stub } = await getAgentTarget(env, request, idOrKey, "admin");
    const body = (await readJson(request).catch(() => ({}))) as {
      key?: string;
      atSeq?: number;
      atCommit?: string;
      forkRepo?: boolean;
      instructions?: string;
      toolIdentity?: AgentUpsertInput["toolIdentity"];
    };
    if (body.atCommit !== undefined && (typeof body.atCommit !== "string" || !body.atCommit.trim())) {
      throw new ApiError(400, "invalid_at_commit", "`atCommit` must be a non-empty commit hash string");
    }
    const identity = body.toolIdentity;
    if (
      identity !== undefined &&
      (!identity ||
        typeof identity.subject !== "string" ||
        !identity.subject.trim() ||
        (identity.context !== undefined &&
          (!identity.context || typeof identity.context !== "object" || Array.isArray(identity.context))))
    ) {
      throw new ApiError(400, "invalid_tool_identity", "Tool identity needs a subject and optional context object");
    }
    const forked = await stub.forkAgent(body);
    if (!canReceiveAgentToken(auth)) {
      const { agentToken: _redacted, ...rest } = forked;
      return webJson(rest);
    }
    return webJson(forked);
  }),

  route("POST", "/v2/agents/:idOrKey/inputs/:inputId", async ({ request, env, params: { idOrKey, inputId } }) => {
    const { auth, stub } = await getAgentTarget(env, request, idOrKey, "input");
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
    return webJson(await stub.respondToInput(inputId, body, auth.kind === "tenant"));
  }),

  route("GET", "/v2/agents/:idOrKey/inputs", async ({ request, env, params: { idOrKey } }) => {
    const { stub } = await getAgentTarget(env, request, idOrKey, "read");
    return webJson({ runs: await stub.getRunsWithPendingInputs() });
  }),

  route("POST", "/v2/agents/:idOrKey/workflows", async ({ request, env, params: { idOrKey } }) => {
    const { stub } = await getAgentTarget(env, request, idOrKey, "run");
    const body = (await readJson(request)) as {
      code: string;
      idempotencyKey?: string;
      wait?: boolean;
    };
    const out = await stub.runWorkflow(body);
    // `wait: false` answers `202` with the `running` record; read it with GET .../workflows/:workflowId.
    return webJson(out, out.status === "running" ? 202 : out.status === "completed" ? 200 : 422);
  }),

  route("GET", "/v2/agents/:idOrKey/workflows/:workflowId", async ({ request, env, params: { idOrKey, workflowId } }) => {
    const { stub } = await getAgentTarget(env, request, idOrKey, "read");
    return webJson(await stub.getWorkflow(workflowId));
  }),

  route("POST", "/v2/agents/:idOrKey/dream", async ({ request, env, params: { idOrKey } }) => {
    const { stub } = await getAgentTarget(env, request, idOrKey, "run");
    return webJson(await stub.triggerDream());
  }),
);
