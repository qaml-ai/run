import type { Context } from "hono";
import { startAgentRun } from "../agent-run-start.ts";
import { getAgentStub } from "../agent/shared.ts";
import { readAgentView } from "../agent/view.ts";
import { assertTenantScope, authenticateRequest, parseRequestCredentials } from "../auth.ts";
import { putCredentialResponse } from "../credential-routes.ts";
import { assertCredentialConfig } from "../credentials/native.ts";
import { randomId, sha256Hex } from "../crypto.ts";
import { parseIfNoneMatch, upsertDefinitionFor } from "../definitions.ts";
import { cancelEvalRunForTenant, evalRunQuery, getEvalRunForTenant } from "../evals/routes.ts";
import { configureMcpAgent } from "../hosted-mcp-agent-config.ts";
import type { upsertKeyedAgent } from "../index.ts";
import { toApiErrorResponse } from "../lib/api-error-response.ts";
import { canonicalJson } from "../lib/config-hash.ts";
import { apiError } from "../lib/error-codes.ts";
import { referencesGitHubCredential } from "../lib/github-repos.ts";
import { mapWithConcurrency } from "../lib/reliable.ts";
import { publicRunRecord, REDACTED, redactV3Agent, restoreRedactedSecrets } from "../lib/redact.ts";
import { assertScope, hasScope } from "../lib/scopes.ts";
import { listV2Models, listV2ModelsPage, modelListOptions } from "../models.ts";
import { executeAnalyticsSql, SQL_HTTP_MAX_BYTES } from "../observability/sql-query.ts";
import { queryRuns, summarizeRuns } from "../runs-observability.ts";
import { callTenantRpcOrPending, getTenantStub, isMissingRpcMethod } from "../tenant-rpc.ts";
import { extractApiError, type AgentUpsertInput, type AuthContext, type Env, type StartRunInput } from "../types.ts";
import { accountRoutes, credentialRoutes, observabilityRoutes, v3Routes, webhookRoutes, type V3Operation } from "../v3-routes.ts";
import { readWorkflowBody, workflowFilters, workflowEntryResponse, type WorkflowEntryBody } from "../workflow-routes.ts";
import { managedMcpCalls, workflowStart } from "./workflows.ts";
import { createWebhookRecord } from "../webhooks.ts";
import { accountQuery, accountView } from "./account.ts";
import { observabilityQuery, observabilityView } from "./observability.ts";
import { personFilters, readMetadata } from "./reads.ts";
import { AGENT_PREFIX, isAgentId, isInlineSession, STATUS, storedErrorCode, UNASSIGNED, V3_SEGMENT } from "./model.ts";
import { resetSessionModels } from "./reset-models.ts";
import { sessionConfigPatch } from "./session-config.ts";
import { liveSessionStatus } from "./status-rpc.ts";
import { project, projectLocal, projectResponse } from "./wire.ts";

type Ctx = Context<{ Bindings: Env }>;
type Tenant = ReturnType<typeof getTenantStub>;
type Core = {
  upsertKeyedAgent: typeof upsertKeyedAgent;
  readOptionalJson<T extends object>(c: Context, required?: boolean, maxBytes?: number): Promise<T>;
  assertPublicAgentConfig(config: AgentUpsertInput): void;
  dispatch(request: Request, oauth?: AuthContext): Response | Promise<Response>;
};

function invalid(message: string): never { throw apiError("invalid_request", message); }

function validateHandoff({ handoffTools: names }: AgentUpsertInput) {
  if (names !== undefined && (!Array.isArray(names) || names.some(n => typeof n !== "string" || !/^[A-Za-z0-9_.:-]{1,128}$/.test(n))
    || new Set(names).size !== names.length)) invalid("handoffTools must contain unique tool names");
}

function nonempty(value: unknown, field: string) {
  if (typeof value !== "string" || !value.trim()) invalid(`${field} must be a nonempty string`);
  return value.trim();
}

function segment(value: string) {
  if (!V3_SEGMENT.test(value)) invalid("Invalid path parameter");
  return encodeURIComponent(value);
}

function agentPermission(auth: AuthContext) {
  // The stored agent:* namespace always acts on a session. Never reinterpret it as definition rights.
  assertTenantScope(auth, auth.kind === "oauth" ? "agents" : "*");
}

function withoutCredentials(auth: AuthContext) {
  return auth.kind === "oauth" && !hasScope(auth, "credential:write");
}

async function findAgent(tenant: Tenant, ref: string) {
  const agent = await tenant.getV3Agent(ref);
  if (!agent) throw apiError("definition_not_found", "Definition not found");
  return agent;
}

async function agents(c: Ctx, op: V3Operation, auth: AuthContext, tenant: Tenant, core: Core) {
  agentPermission(auth);
  const ref = c.req.param("agent");
  if (op === "list_agents") return c.json(readMetadata(op, c.req, { agents: (await tenant.listV3Agents()).map(redactV3Agent) }));
  if (op === "get_agent") return c.json(readMetadata(op, c.req, redactV3Agent(await findAgent(tenant, ref!))));
  if (op === "delete_agent") {
    if (!await tenant.deleteV3Agent(ref!, withoutCredentials(auth))) throw apiError("definition_not_found", "Definition not found");
    return c.json({ deleted: true });
  }
  const secretsFrom = c.req.query("secretsFrom");
  if (secretsFrom !== undefined && auth.kind === "oauth") assertTenantScope(auth, "credential:write");
  const { slug: alias, name, id, config, ...fields } = await core.readOptionalJson<Record<string, unknown>>(c, true);
  const previous = ref ? await findAgent(tenant, ref) : null;
  const slug = previous?.slug ?? nonempty(alias, "slug");
  if (typeof alias === "string" && alias.trim() !== alias) invalid("Slug cannot start or end with whitespace");
  segment(slug);
  if (!previous && (slug.startsWith(AGENT_PREFIX) || slug === UNASSIGNED)) invalid("Reserved slug");
  if (id !== undefined || (alias !== undefined && alias !== slug)) invalid("ID and slug are immutable");
  if (config !== undefined && (!config || typeof config !== "object" || Array.isArray(config) || Object.keys(fields).length)) {
    invalid("Supply defaults either as config or as top-level fields");
  }
  if (Object.hasOwn(config ?? fields, "secretsFrom")) invalid("Pass secretsFrom as a query parameter");
  if (op === "update_agent" && previous && name !== undefined && !config && !Object.keys(fields).length) {
    return c.json(redactV3Agent(await tenant.renameV3Agent(previous.id, nonempty(name, "name"))));
  }
  const input: AgentUpsertInput = {
    ...(op === "update_agent" ? previous?.config : {}),
    ...(config ?? fields),
  };
  if (input.definition !== undefined) invalid("Nested definitions are unsupported");
  validateHandoff(input);
  core.assertPublicAgentConfig(input);
  const saved = await upsertDefinitionFor(c.env, auth, slug, input, {
    secretsFrom,
    v3: {
      id: previous?.id, updatedAt: previous?.updatedAt, withoutCredentials: withoutCredentials(auth),
      name: name === undefined ? undefined : nonempty(name, "name"),
    },
  });
  return c.json(saved, previous ? 200 : 201);
}

async function listSessions(c: Ctx, auth: AuthContext, tenant: Tenant) {
  assertTenantScope(auth, "agent:read");
  const { limit, agent, cursor, includeSystem, modelDiffers, state, status, order = "recent", prefix, channel, personId, person, email } = c.req.query();
  if (limit !== undefined && (!/^\d+$/.test(limit) || !Number.isSafeInteger(+limit) || +limit < 1)) invalid("Invalid limit");
  if (includeSystem !== undefined && !["true", "false", "1", "0"].includes(includeSystem)) invalid("Invalid includeSystem");
  if (modelDiffers !== undefined && !["true", "false", "1", "0"].includes(modelDiffers)) invalid("Invalid modelDiffers");
  if (status !== undefined) invalid("Use state to filter sessions");
  if (state !== undefined && !Object.values(STATUS).some(value => value === state)) invalid("Invalid state");
  if (order !== "id" && order !== "recent") invalid("Invalid order");
  if ([personId, person, email].filter(value => value !== undefined).length > 1) invalid("Specify one person filter");
  const participant = personId ?? person ?? email;
  const address = email ?? (person?.includes("@") ? person : undefined);
  if (participant !== undefined && (!participant.trim() || participant.trim().length > 200)) invalid("Invalid person");
  if (address !== undefined && !/^[^@\s]+@[^@\s]+$/.test(address.trim())) invalid("Invalid email");
  if (channel !== undefined && !channel.trim()) invalid("Invalid channel");
  const filters = {
    agent, includeSystem: includeSystem === "true" || includeSystem === "1",
    modelDiffers: modelDiffers === "true" || modelDiffers === "1",
    prefix: prefix?.trim(), channel: channel?.trim(),
    personId: address === undefined ? participant?.trim() : undefined, email: address?.trim(),
  };
  const { modelDiffers: applied, ...page } = await tenant.listV3Sessions({
    ...filters, order, cursor, limit: limit ? Number(limit) : undefined,
  });
  // A pre-parity TenantDO ignores the new filters. Never present its unfiltered rows as matches.
  if (!page.counts || (filters.modelDiffers && !applied)) throw apiError("do_update_pending", "Session index is updating");
  // Filter within the cursor window. Sparse matches can yield an empty page with a continuation.
  const sessions = await mapWithConcurrency(page.sessions, 6, async ({ live, ...session }) => ({
    ...session, state: live ? await liveSessionStatus(getAgentStub(c.env, session.id)) : STATUS.idle,
  }));
  return c.json({
    ...page, sessions: sessions.filter(s => !state || s.state === state), complete: !cursor && !page.nextCursor,
    scope: { tenantId: auth.tenantId, filters: { ...filters, state }, order },
    coverage: {
      source: "agents_index", sampled: false, truncated: page.nextCursor !== null,
      note: "Totals precede live state filtering. Counts exclude channel test sessions. failures24h covers the whole account.",
    },
  });
}

async function boundSession(tenant: Tenant, auth: AuthContext, ref: string) {
  // Resolve only the bearer's own row. A foreign key and a nonexistent key give the same answer.
  const row = await tenant.getV3Session(auth.kind === "agent" ? auth.agentId! : ref);
  if (auth.kind === "agent" && (row?.id !== auth.agentId || (row?.id !== ref && row?.key !== ref))) {
    throw apiError("forbidden", "Token is scoped to a different session");
  }
  if (!row) throw apiError("agent_not_found", "Agent not found");
  return row;
}

async function getSession(c: Ctx, auth: AuthContext, tenant: Tenant) {
  assertScope(auth, "agent:read");
  const row = await boundSession(tenant, auth, c.req.param("session")!);
  const { requestHash: _, ...session } = row;
  const stub = getAgentStub(c.env, row.id);
  const state = await liveSessionStatus(stub);
  if (state === STATUS.deleting) return c.json(readMetadata("get_session", c.req, { ...session, state }));
  const profile = await tenant.getProfile(row.id);
  const { definition: _slug, ...view } = await readAgentView(c.env, stub, {
    defaultModel: profile?.effectiveDefaultModel ?? profile?.defaultModel,
  });
  return c.json(readMetadata("get_session", c.req, { ...session, ...await projectLocal(c.env, view, session), state }));
}

async function createSession(c: Ctx, auth: AuthContext, tenant: Tenant, core: Core) {
  assertTenantScope(auth, "agent:admin");
  const body = await core.readOptionalJson<AgentUpsertInput & { key?: string; agent?: string }>(c);
  const { key: supplied, agent, ...input } = body;
  if (input.definition !== undefined) invalid("Specify a reusable configuration with the definition reference");
  if (isInlineSession(agent)) agentPermission(auth);
  if (input.prompt !== undefined) assertScope(auth, "agent:run");
  core.assertPublicAgentConfig(input);
  if (auth.kind === "oauth") {
    assertCredentialConfig(auth, input);
    if (referencesGitHubCredential(input.githubRepos)) assertTenantScope(auth, "credential:write");
  }
  const retryKey = c.req.header("Idempotency-Key") ?? input.idempotencyKey;
  if (retryKey !== undefined) nonempty(retryKey, "Idempotency-Key");
  const key = supplied !== undefined ? nonempty(supplied, "key") :
    retryKey ? "session-" + await sha256Hex(retryKey) : randomId("session", 12);
  segment(key);
  const requestHash = await sha256Hex(canonicalJson(body));
  const parent = isInlineSession(agent) ? null : await findAgent(tenant, nonempty(agent, "agent"));
  const handoffTools = input.handoffTools === undefined ? parent?.config.handoffTools : input.handoffTools;
  validateHandoff({ handoffTools });
  if (handoffTools?.length) await requireHandoff(tenant);
  if (parent) input.definition = parent.slug;
  const creds = auth.kind === "oauth"
    ? { kind: "oauth" as const, tenantId: auth.tenantId, grantId: auth.keyId! }
    : await parseRequestCredentials(c.env, c.req.raw);
  let created;
  try {
    created = await core.upsertKeyedAgent(c.env, c.executionCtx, creds, key, input, {
      createOnly: true, v3: { agentId: parent?.id, requestHash, withoutCredentials: withoutCredentials(auth) },
    });
  } catch (err) {
    // The claim and the inline parent are one TenantDO transaction. Never replay a prompt, mutate
    // a session, or re-export its token on a retry.
    if (extractApiError(err)?.code !== "agent_exists") throw err;
    const row = await tenant.getV3Session(key);
    if (!row || row.key !== key || row.requestHash !== requestHash || (parent && row.agentId !== parent.id)) {
      throw apiError("idempotency_conflict", "Key already used for another creation request");
    }
    const { requestHash: _, ...session } = row;
    return c.json({ ...session, state: await liveSessionStatus(getAgentStub(c.env, row.id)), created: false });
  }
  const row = await tenant.getV3Session(created.body.id);
  if (!row) throw apiError("agent_not_found", "Agent not found");
  const { requestHash: _, ...session } = row;
  const state = await liveSessionStatus(getAgentStub(c.env, row.id));
  return c.json({ ...session, ...await projectLocal(c.env, created.body, session), state }, created.status);
}

// A deferred TenantDO could silently ignore a new snapshot field or filter.
function requireHandoff(tenant: Tenant) {
  return callTenantRpcOrPending("v3HandoffReady", () => tenant.v3HandoffReady());
}

async function indexedRuns(c: Ctx, auth: AuthContext, summary: boolean) {
  assertTenantScope(auth, "agent:read");
  const { session, agent, agentSlug, agentId, handedOff, ...filters } = c.req.query();
  if (handedOff !== undefined && handedOff !== "true" && handedOff !== "false") invalid("Invalid handedOff");
  if (handedOff !== undefined) await requireHandoff(getTenantStub(c.env, auth.tenantId));
  if (filters.definitionSlug !== undefined || filters.groupBy === "agent") invalid("Use session for a run's owner and agent for the slug");
  if (agent !== undefined && agentSlug !== undefined && agent !== agentSlug) invalid("Conflicting slug filters");
  if (agentId !== undefined && !isAgentId(agentId)) invalid("Invalid agent ID");
  if (session !== undefined) filters.agent = session;
  if (agent !== undefined || agentSlug !== undefined) filters.definitionSlug = agent ?? agentSlug!;
  if (filters.errorCode) filters.errorCode = storedErrorCode(filters.errorCode);
  if (filters.groupBy === "session") filters.groupBy = "agent";
  const byPerson = personFilters(filters);
  if (byPerson === null) invalid("Conflicting person filters");
  const read = summary ? summarizeRuns : queryRuns;
  const v3 = { agentId, handedOff: handedOff === undefined ? undefined : handedOff === "true" };
  const result = project(await read(c.env, auth.tenantId, filters, { publicOrigin: c.req.url, v3 }));
  if (byPerson) {
    result.groupBy = "personId";
    (result.scope as Record<string, unknown>).groupBy = "personId";
  }
  return c.json(readMetadata(summary ? "summarize_runs" : "list_runs", c.req, result));
}

async function indexedFallback(c: Ctx, tenant: Tenant, runId: string, session: string, calls: boolean) {
  const page = await callTenantRpcOrPending("v3QueryRuns", () => tenant.v3QueryRuns({ exactRunId: runId, limit: 1 }));
  // A deferred TenantDO may still ignore exactRunId. Never substitute its latest run.
  const row = page.runs.find(r => r.runId === runId && r.agentId === session);
  if (!row) throw apiError("run_not_found", "Run not found");
  return c.json(readMetadata(calls ? "list_calls" : "get_run", c.req, {
    title: null, ...project(row), id: runId, indexedOnly: true, ...(calls && { calls: [] }),
    coverage: { source: "runs_index", sampled: false, truncated: true, note: "Only indexed run data is available." },
  }));
}

async function perform(c: Ctx, op: V3Operation, core: Core): Promise<Response> {
  const auth = await authenticateRequest(c.env, c.req.raw);
  // Like v2 evals, these are tenant resources with explicit read/run scopes.
  if (op === "get_replay" || op === "cancel_replay") {
    const cancel = op === "cancel_replay";
    assertTenantScope(auth, cancel ? "agent:run" : "agent:read");
    const id = c.req.param("id")!;
    const run = await getEvalRunForTenant(c.env, auth.tenantId, id, cancel ? { results: false } : evalRunQuery(c.req.query()));
    // Eval IDs and set membership are immutable. Check before any cancellation.
    if (run.evalSet !== "@replay") throw apiError("eval_run_not_found", `Eval run '${id.slice(0, 80)}' not found`);
    if (cancel) return c.json(await cancelEvalRunForTenant(c.env, auth.tenantId, id));
    return c.json(readMetadata(op, c.req, { ...run, nextCursor: run.resultsNextCursor ?? null }));
  }
  // v2 tenant keys scoped to agent:* have no session binding. They cannot select an
  // arbitrary session in v3. OAuth's explicit team grant and verified team keys retain access.
  if (auth.kind === "repo") throw apiError("forbidden", "Repository tokens cannot access this endpoint");
  if (auth.kind === "tenant" && op !== "run_stateless" && !hasScope(auth, "*")) {
    throw apiError("forbidden", "Use a team key or a token bound to the requested session");
  }
  const tenant = getTenantStub(c.env, auth.tenantId);
  // Normalize v2 tool arguments before selecting the route. Never forward a validation request to a paid start.
  let start: WorkflowEntryBody | undefined;
  if (op === "start_workflow" || op === "start_workflow_entry") {
    const { body, validateOnly } = workflowStart(await readWorkflowBody(c));
    if (validateOnly) op = "validate_workflow";
    start = body;
  }
  const [method, template] = v3Routes[op];
  const managed = managedMcpCalls.get(c.req.raw);
  if (managed && template.startsWith("/v3/workflows")) {
    assertTenantScope(auth, auth.kind === "oauth" ? ["agents", "mcp"] : method === "GET" ? "agent:read" : "agent:run");
    const action = op === "validate_workflow" ? "validate" : op === "start_workflow_entry" ? "start"
      : op === "cancel_workflow_entry" ? "cancel" : "get";
    const response = await workflowEntryResponse(c, action, managed.deps, auth, managed.policy, start);
    return projectResponse(response, undefined, false, undefined,
      method === "GET" ? async data => readMetadata(op, c.req, data) : undefined);
  }
  if (op === "list_workflows") {
    assertScope(auth, "agent:read");
    const owner = await boundSession(tenant, auth, c.req.param("session")!);
    const filters = workflowFilters(c);
    const cursor = c.req.query("cursor") || undefined;
    const page = await getAgentStub(c.env, owner.id).listWorkflows({ ...filters, cursor, readOnly: true });
    return c.json(readMetadata(op, c.req, { ...project(page), scope: {
      resource: template, filters: { ...c.req.param(), ...filters, ...(cursor && { cursor }) },
    } }));
  }
  if (op === "put_credential") {
    assertTenantScope(auth, "credential:write");
    return putCredentialResponse(c, auth, "v3", parseIfNoneMatch(c.req.header("if-none-match")));
  }
  if (op === "list_models" || op === "get_model") {
    assertTenantScope(auth, ["models:read", "agent:read"]);
    if (op === "list_models") {
      return c.json(readMetadata(op, c.req, await listV2ModelsPage(c.env, auth.tenantId, modelListOptions(c.req.query()))));
    }
    const [model] = await listV2Models(c.env, auth.tenantId, {
      exactId: c.req.param("id")!, keyScope: c.req.query("keyScope"),
    });
    if (!model) throw apiError("not_found", "Model not found");
    return c.json(readMetadata(op, c.req, model));
  }
  if (op === "get_slot_history") {
    assertTenantScope(auth, "agent:read");
    // Hono's query object has a null prototype. Send only the supported fields over RPC.
    const { since, until, bucketMs, groupBy, agent, cursor } = c.req.query();
    const data = await callTenantRpcOrPending("getSlotHistory", () =>
      tenant.getSlotHistory({ since, until, bucketMs, groupBy, agent, cursor }));
    return c.json(readMetadata(op, c.req, data));
  }
  if (op === "query_sql") {
    assertTenantScope(auth, "agent:read");
    const result = await executeAnalyticsSql(c.env, auth.tenantId, await c.req.json().catch(() => null), {
      publicOrigin: c.req.url, oauth: auth.kind === "oauth", defaultSchemaVersion: "v3",
      maxBytes: SQL_HTTP_MAX_BYTES - ',"nextCursor":null'.length,
    });
    return c.json(readMetadata(op, c.req, result));
  }
  if (op === "create_webhook") {
    assertTenantScope(auth);
    const input = await core.readOptionalJson<Parameters<typeof createWebhookRecord>[2]>(c, true);
    const { created, ...hook } = await createWebhookRecord(c.env, auth.tenantId, input, "v3");
    return c.json({ schemaVersion: "v2", ...hook }, created === false ? 200 : 201);
  }
  if (template.startsWith("/v3/agents")) return agents(c, op, auth, tenant, core);
  if (op === "reset_session_models") {
    agentPermission(auth);
    if (new URL(c.req.url).search) invalid("Put reset options in the JSON body");
    return c.json(await resetSessionModels(c.env, tenant, await core.readOptionalJson(c, true)));
  }
  if (op === "list_sessions") return listSessions(c, auth, tenant);
  if (op === "update_session_config") {
    // Match PUT's OAuth grants, but never enter its key-claim path.
    agentPermission(auth);
    if (auth.kind === "oauth") assertTenantScope(auth, "credential:write");
    const { requestHash: _, ...session } = await boundSession(tenant, auth, c.req.param("session")!);
    const patch = sessionConfigPatch.safeParse(await core.readOptionalJson(c, true));
    if (!patch.success) invalid("Invalid session configuration field or value");
    core.assertPublicAgentConfig(patch.data as AgentUpsertInput);
    const stub = getAgentStub(c.env, session.id);
    const { tools, ...fields } = patch.data;
    const sessionTools = tools && JSON.stringify(tools).includes(REDACTED)
      ? restoreRedactedSecrets({ tools }, [{ tools: (await stub.getState()).tools }], { onlyMaskedFields: true }).tools
      : tools;
    const { definition: _slug, ...view } = await configureMcpAgent(
      { env: c.env, auth, tenantStub: tenant, publicOrigin: new URL(c.req.url).origin },
      { entry: session, stub }, fields, sessionTools,
    );
    return c.json({ ...session, ...await projectLocal(c.env, view, session), state: await liveSessionStatus(stub) });
  }
  if (op === "get_session") return getSession(c, auth, tenant);
  if (op === "create_session") return createSession(c, auth, tenant, core);

  if (op === "list_issues" || op === "get_issue" || op === "update_issue") {
    const write = op === "update_issue";
    assertTenantScope(auth, write ? ["agent:write", "agent:admin"] : "agent:read");
    const { issues } = await import("./issues.ts");
    const result = await issues(c.env, auth, c.req.url, c.req.param("id"), write ? await core.readOptionalJson(c, true) : undefined);
    return c.json(write ? result : readMetadata(op, c.req, result));
  }
  if (op === "list_runs" || op === "summarize_runs") return indexedRuns(c, auth, op === "summarize_runs");

  let session = c.req.param("session");
  if (op === "upload_files") {
    assertScope(auth, "agent:run");
    const owner = await boundSession(tenant, auth, session!);
    const { REPO_WRITE_JSON_MAX_BYTES } = await import("../camelfs/write-size.ts");
    const { files } = await core.readOptionalJson<{ files?: unknown }>(c, true, REPO_WRITE_JSON_MAX_BYTES);
    const { uploadFiles } = await import("./upload.ts");
    return c.json(await uploadFiles(c.env, owner.id, files));
  }
  const runId = c.req.param("runId");
  const calls = op === "list_calls" || op === "list_session_calls";
  const flat = op === "get_run" || op === "list_calls";
  const fallback = flat && auth.kind !== "agent";
  if (!session && runId) {
    assertScope(auth, method === "GET" ? "agent:read" : "agent:run");
    // A session bearer never uses the tenant-wide index, even to discover a sibling's run.
    session = (auth.kind === "agent" ? auth.agentId : await callTenantRpcOrPending("v3RunSession", () => tenant.v3RunSession(runId))) ?? undefined;
    if (!session) throw apiError("run_not_found", "Run not found");
  }
  const returnsRun = op === "start_run" || op === "send_message" || op === "list_session_runs"
    || op === "list_session_calls" || op === "get_session_run" || op === "cancel_run" || op === "cancel_session_run"
    || op === "list_inputs" || op === "answer_input";
  const owner = flat && session
    ? await callTenantRpcOrPending("getV3Session", () => tenant.getV3Session(session!)) ?? undefined
    : session && (returnsRun || (auth.kind === "agent" && session !== auth.agentId))
    ? await boundSession(tenant, auth, session) : undefined;
  if (flat && owner?.id !== session) {
    if (fallback) return indexedFallback(c, tenant, runId!, session!, calls);
    throw apiError("run_not_found", "Run not found");
  }
  if (owner) session = owner.id;
  if (op === "start_run" || op === "send_message") {
    assertScope(auth, "agent:run");
    const input = await core.readOptionalJson<StartRunInput>(c, true);
    if (input.origin !== undefined || input.channelWatch !== undefined) invalid("Channel fields are internal");
    const creds = auth.kind === "oauth"
      ? { kind: "oauth" as const, tenantId: auth.tenantId, grantId: auth.keyId! }
      : await parseRequestCredentials(c.env, c.req.raw);
    if (creds.kind === "admin" || creds.kind === "repo") throw apiError("forbidden", "A session or tenant bearer is required");
    const run = await startAgentRun(c.env, c.executionCtx, creds, session!, input);
    return c.json(await projectLocal(c.env, publicRunRecord(run), owner), run.status === "queued" && run.queuedAt !== undefined ? 202 : 200);
  }

  // Reuse the v2 handlers with a fixed route template and the original bearer. Never forward
  // arbitrary paths, query tokens, or unlisted headers to the inner request.
  const url = new URL(c.req.url);
  const account = Object.hasOwn(accountRoutes, op);
  const obs = Object.hasOwn(observabilityRoutes, op);
  const webhook = Object.hasOwn(webhookRoutes, op);
  const tenantOnly = account || obs || webhook || Object.hasOwn(credentialRoutes, op);
  if (tenantOnly && auth.kind === "agent") throw apiError("forbidden", "A tenant token is required");
  const path = tenantOnly
    ? template.replace("/v3/people", "/v2/users").replace("/v3/limits", "/v2/billing").replace("/v3/", "/v2/")
    : template.replace("/v3/sessions/:session", "/v2/agents/:session")
    .replace("/v3/runs/:runId", "/v2/agents/:session/runs/:runId")
    .replace("/v3/runs", "/v2/runs")
    .replace("/v3/workflows", "/v2/workflows");
  url.pathname = (calls ? path.slice(0, -"/calls".length) : path)
    .replace(/:(\w+)/g, (_, name) => segment(name === "session" ? session! : c.req.param(name)!));
  const q = url.searchParams;
  q.delete("token");
  if (flat) q.delete("by");
  if (op === "get_run" && !q.has("include")) q.set("include", "responses");
  if (calls) q.set("include", "responses");
  if (obs) observabilityQuery(op, q);
  if (account) accountQuery(op, q);
  if (op === "get_limits") url.search = "?detail=false";
  const headers = new Headers({ authorization: c.req.header("authorization")!, "content-type": "application/json" });
  if (op === "list_events") {
    q.set("schema", "v3");
    if (c.req.header("accept")?.includes("text/event-stream")) {
      headers.set("accept", "text/event-stream");
      const last = c.req.header("last-event-id");
      if (last) headers.set("last-event-id", last);
    }
  }
  const dispatch = () => core.dispatch(new Request(url, {
    method, headers, signal: c.req.raw.signal, body: method === "GET" ? undefined : start ? JSON.stringify(start) : c.req.raw.body,
  }), auth.kind === "oauth" ? auth : undefined);
  const response = await dispatch();
  if (tenantOnly && response.ok) {
    const data = await response.json<Record<string, unknown>>();
    if (op === "list_webhooks") {
      data.webhooks = (data.webhooks as object[]).map(hook => ({ schemaVersion: "v2", ...hook }));
    }
    if (op === "update_webhook") return c.json({ schemaVersion: "v2", ...data });
    if (method !== "GET") return c.json(data);
    const view = account ? accountView(op, data) : observabilityView(op, data);
    return c.json(readMetadata(op, c.req, view));
  }
  async function read(data: object) {
    const page = readMetadata(op, c.req, data);
    // nextAfter is a polling position, even on an exactly full final page. Check
    // only full forward windows, retaining the bearer and any run filter.
    if (page.nextCursor && !("nextBefore" in data) && (op === "get_history" || op === "list_events")) {
      q.set("after", op === "list_events" ? "latest" : page.nextCursor);
      q.set("limit", "1");
      const more = await dispatch();
      if (!more.ok) return projectResponse(more);
      if ((await more.json<{ nextAfter: number }>()).nextAfter <= Number(page.nextCursor)) {
        return readMetadata(op, c.req, { ...data, nextCursor: null });
      }
    }
    return page;
  }
  if (fallback && response.status === 404) return indexedFallback(c, tenant, runId!, session!, calls);
  const titles = owner && (op === "get_run" || op === "get_session_run" || op === "list_session_runs")
    ? async (ids: string[]) => {
      try {
        return await getAgentStub(c.env, owner.id).v3RunTitles(ids);
      } catch (error) {
        if (!isMissingRpcMethod(error, "v3RunTitles")) throw error;
        return [];
      }
    } : undefined;
  return projectResponse(response, calls ? Number(q.get("responseOffset")) : undefined, auth.kind === "oauth", owner,
    method === "GET" ? read : undefined, titles, c.env);
}

export async function handleV3(c: Ctx, op: V3Operation, core: Core) {
  try {
    return await perform(c, op, core);
  } catch (error) {
    if (!(error instanceof Error)) throw error;
    return projectResponse(toApiErrorResponse(error));
  }
}
