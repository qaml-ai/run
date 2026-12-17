import type { Context } from "hono";
import { startAgentRun } from "../agent-run-start.ts";
import { getAgentStub } from "../agent/shared.ts";
import { readAgentView } from "../agent/view.ts";
import { assertTenantScope, authenticateRequest, parseRequestCredentials } from "../auth.ts";
import { randomId, sha256Hex } from "../crypto.ts";
import { upsertDefinitionFor } from "../definitions.ts";
import type { upsertKeyedAgent } from "../index.ts";
import { toApiErrorResponse } from "../lib/api-error-response.ts";
import { canonicalJson } from "../lib/config-hash.ts";
import { apiError } from "../lib/error-codes.ts";
import { mapWithConcurrency } from "../lib/reliable.ts";
import { publicRunRecord, redactDefinition } from "../lib/redact.ts";
import { assertScope } from "../lib/scopes.ts";
import { getTenantStub } from "../tenant-rpc.ts";
import { extractApiError, type AgentUpsertInput, type AuthContext, type Env, type StartRunInput } from "../types.ts";
import { v3Routes, type V3Operation } from "../v3-routes.ts";
import { AGENT_PREFIX, isInlineSession, STATUS, storedErrorCode, UNASSIGNED } from "./model.ts";
import { project, projectResponse } from "./wire.ts";

type Ctx = Context<{ Bindings: Env }>;
type Tenant = ReturnType<typeof getTenantStub>;
type Core = {
  upsertKeyedAgent: typeof upsertKeyedAgent;
  readOptionalJson<T extends object>(c: Context, required?: boolean): Promise<T>;
  assertPublicAgentConfig(config: AgentUpsertInput): void;
  dispatch(request: Request, oauth?: AuthContext): Response | Promise<Response>;
};

function invalid(message: string): never { throw apiError("invalid_request", message); }

function nonempty(value: unknown, field: string) {
  if (typeof value !== "string" || !value.trim()) invalid(`${field} must be a nonempty string`);
  return value.trim();
}

function segment(value: string) {
  if (!value || value === "." || value === ".." || /[/\\\x00-\x1f]/.test(value)) invalid("Invalid path parameter");
  return encodeURIComponent(value);
}

function agentPermission(auth: AuthContext, writing: boolean) {
  // The stored agent:* namespace always acts on a session. Never reinterpret it as definition rights.
  assertTenantScope(auth, auth.kind === "oauth" ? "agents" : "*");
  if (writing && auth.kind === "oauth") assertTenantScope(auth, "credential:write");
}

async function findAgent(tenant: Tenant, ref: string) {
  const agent = await tenant.getV3Agent(ref);
  if (!agent) throw apiError("definition_not_found", "Definition not found");
  return agent;
}

async function agents(c: Ctx, op: V3Operation, auth: AuthContext, tenant: Tenant, core: Core) {
  agentPermission(auth, c.req.method !== "GET");
  const ref = c.req.param("agent");
  if (op === "list_agents") return c.json({ agents: (await tenant.listV3Agents()).map(redactDefinition) });
  if (op === "get_agent") return c.json(redactDefinition(await findAgent(tenant, ref!)));
  if (op === "delete_agent") {
    if (!await tenant.deleteV3Agent(ref!)) throw apiError("definition_not_found", "Definition not found");
    return c.json({ deleted: true });
  }
  const { slug: alias, name, id, config, ...fields } = await core.readOptionalJson<Record<string, unknown>>(c, true);
  const previous = ref ? await findAgent(tenant, ref) : null;
  const slug = previous?.slug ?? nonempty(alias, "slug");
  segment(slug);
  if (!previous && (slug.startsWith(AGENT_PREFIX) || slug === UNASSIGNED)) invalid("Reserved slug");
  if (id !== undefined || (alias !== undefined && alias !== slug)) invalid("ID and slug are immutable");
  if (config !== undefined && (!config || typeof config !== "object" || Array.isArray(config) || Object.keys(fields).length)) {
    invalid("Supply defaults either as config or as top-level fields");
  }
  if (op === "update_agent" && previous && name !== undefined && !config && !Object.keys(fields).length) {
    return c.json(redactDefinition(await tenant.renameV3Agent(previous.id, nonempty(name, "name"))));
  }
  const input: AgentUpsertInput = {
    ...(op === "update_agent" ? previous?.config : {}),
    ...(config ?? fields),
  };
  if (input.definition !== undefined) invalid("Nested definitions are unsupported");
  core.assertPublicAgentConfig(input);
  const saved = await upsertDefinitionFor(c.env, auth, slug, input, {
    v3: { id: previous?.id, updatedAt: previous?.updatedAt, name: name === undefined ? undefined : nonempty(name, "name") },
  });
  return c.json(saved, previous ? 200 : 201);
}

async function listSessions(c: Ctx, auth: AuthContext, tenant: Tenant) {
  assertTenantScope(auth, "agent:read");
  const { limit, agent, cursor, includeSystem, status } = c.req.query();
  if (limit !== undefined && (!/^\d+$/.test(limit) || !Number.isSafeInteger(+limit) || +limit < 1)) invalid("Invalid limit");
  if (includeSystem !== undefined && !["true", "false", "1", "0"].includes(includeSystem)) invalid("Invalid includeSystem");
  if (status && !Object.values(STATUS).some(value => value === status)) invalid("Invalid status");
  const page = await tenant.listV3Sessions({
    agent, cursor, limit: limit ? Number(limit) : undefined, includeSystem: includeSystem === "true" || includeSystem === "1",
  });
  // Filter within the cursor window. Sparse matches can yield an empty page with a continuation.
  const sessions = await mapWithConcurrency(page.sessions, 6, async session => ({
    ...session, status: await getAgentStub(c.env, session.id).getSessionStatus(),
  }));
  return c.json({ sessions: sessions.filter(s => !status || s.status === status), nextCursor: page.nextCursor });
}

async function getSession(c: Ctx, auth: AuthContext, tenant: Tenant) {
  assertScope(auth, "agent:read");
  const row = await tenant.getV3Session(c.req.param("session")!);
  if (!row) throw apiError("agent_not_found", "Agent not found");
  if (auth.kind === "agent" && auth.agentId !== row.id) throw apiError("forbidden", "Agent token is scoped to a different agent");
  const { requestHash: _, ...session } = row;
  const stub = getAgentStub(c.env, row.id);
  const status = await stub.getSessionStatus();
  if (status === STATUS.deleting) return c.json({ ...session, status });
  const profile = await tenant.getProfile(row.id);
  const { definition: _slug, ...view } = await readAgentView(c.env, stub, {
    defaultModel: profile?.effectiveDefaultModel ?? profile?.defaultModel,
  });
  return c.json({ ...session, ...project(view), status });
}

async function createSession(c: Ctx, auth: AuthContext, tenant: Tenant, core: Core) {
  assertTenantScope(auth, "agent:admin");
  const body = await core.readOptionalJson<AgentUpsertInput & { key?: string; agent?: string }>(c);
  const { key: supplied, agent, ...input } = body;
  if (input.definition !== undefined) invalid("Specify a reusable configuration with the definition reference");
  if (isInlineSession(agent)) agentPermission(auth, true);
  if (auth.kind === "oauth") assertTenantScope(auth, "credential:write");
  if (input.prompt !== undefined) assertScope(auth, "agent:run");
  core.assertPublicAgentConfig(input);
  const retryKey = c.req.header("Idempotency-Key") ?? input.idempotencyKey;
  if (retryKey !== undefined) nonempty(retryKey, "Idempotency-Key");
  const key = supplied !== undefined ? nonempty(supplied, "key") :
    retryKey ? "session-" + await sha256Hex(retryKey) : randomId("session", 12);
  segment(key);
  const requestHash = await sha256Hex(canonicalJson(body));
  const parent = isInlineSession(agent) ? null : await findAgent(tenant, nonempty(agent, "agent"));
  if (parent) input.definition = parent.slug;
  const creds = auth.kind === "oauth"
    ? { kind: "oauth" as const, tenantId: auth.tenantId, grantId: auth.keyId! }
    : await parseRequestCredentials(c.env, c.req.raw);
  let created;
  try {
    created = await core.upsertKeyedAgent(c.env, c.executionCtx, creds, key, input, {
      createOnly: true, v3: { agentId: parent?.id, requestHash },
    });
  } catch (err) {
    // The claim and the inline parent are one TenantDO transaction. Never replay a prompt, mutate
    // a session, or re-export its token on a retry.
    if (extractApiError(err)?.code !== "agent_exists") throw err;
    const row = await tenant.getV3Session(key);
    if (!row || row.key !== key || row.requestHash !== requestHash || (parent && row.agent?.id !== parent.id)) {
      throw apiError("idempotency_conflict", "Key already used for another creation request");
    }
    const { requestHash: _, ...session } = row;
    return c.json({ ...session, status: await getAgentStub(c.env, row.id).getSessionStatus(), created: false });
  }
  const row = await tenant.getV3Session(created.body.id);
  if (!row) throw apiError("agent_not_found", "Agent not found");
  const { requestHash: _, ...session } = row;
  const status = await getAgentStub(c.env, row.id).getSessionStatus();
  return c.json({ ...session, ...project(created.body), status }, created.status);
}

async function perform(c: Ctx, op: V3Operation, core: Core): Promise<Response> {
  const auth = await authenticateRequest(c.env, c.req.raw);
  const tenant = getTenantStub(c.env, auth.tenantId);
  const [method, template] = v3Routes[op];
  if (template.startsWith("/v3/agents")) return agents(c, op, auth, tenant, core);
  if (op === "list_sessions") return listSessions(c, auth, tenant);
  if (op === "get_session") return getSession(c, auth, tenant);
  if (op === "create_session") return createSession(c, auth, tenant, core);

  let session = c.req.param("session");
  const runId = c.req.param("runId");
  if (!session && runId) {
    assertScope(auth, method === "GET" ? "agent:read" : "agent:run");
    // A session bearer never uses the tenant-wide index, even to discover a sibling's run.
    session = (auth.kind === "agent" ? auth.agentId : await tenant.v3RunSession(runId)) ?? undefined;
    if (!session) throw apiError("run_not_found", "Run not found");
  }
  if (op === "fork_session" && auth.kind === "oauth") assertTenantScope(auth, "credential:write");
  if (op === "start_run" || op === "send_message") {
    assertScope(auth, "agent:run");
    const input = await core.readOptionalJson<StartRunInput>(c, true);
    if (input.origin !== undefined || input.channelWatch !== undefined) invalid("Channel fields are internal");
    const creds = auth.kind === "oauth"
      ? { kind: "oauth" as const, tenantId: auth.tenantId, grantId: auth.keyId! }
      : await parseRequestCredentials(c.env, c.req.raw);
    if (creds.kind === "admin" || creds.kind === "repo") throw apiError("forbidden", "A session or tenant bearer is required");
    const run = await startAgentRun(c.env, c.executionCtx, creds, session!, input);
    return c.json(project(publicRunRecord(run)), run.status === "queued" && run.queuedAt !== undefined ? 202 : 200);
  }

  // Reuse the v2 handlers with a fixed route template and the original bearer. Never forward
  // arbitrary paths, operator headers, query tokens, or stream negotiation to the inner request.
  const url = new URL(c.req.url);
  const calls = op === "list_calls" || op === "list_session_calls";
  const path = template.replace("/v3/sessions/:session", "/v2/agents/:session")
    .replace("/v3/runs/:runId", "/v2/agents/:session/runs/:runId")
    .replace("/v3/runs", "/v2/runs");
  url.pathname = (calls ? path.slice(0, -"/calls".length) : path)
    .replace(/:(\w+)/g, (_, name) => segment(name === "session" ? session! : c.req.param(name)!));
  const q = url.searchParams;
  q.delete("token");
  if (calls) q.set("include", "responses");
  if (op === "list_runs" || op === "summarize_runs") {
    if (q.has("agent") || q.get("groupBy") === "agent") invalid("Use session for a run's owner or agentSlug for the recorded slug");
    if (q.has("session")) { q.set("agent", q.get("session")!); q.delete("session"); }
    if (q.has("agentSlug")) { q.set("definitionSlug", q.get("agentSlug")!); q.delete("agentSlug"); }
    if (q.has("errorCode")) q.set("errorCode", storedErrorCode(q.get("errorCode")!));
    if (q.get("groupBy") === "session") q.set("groupBy", "agent");
  }
  const headers = { authorization: c.req.header("authorization")!, "content-type": "application/json" };
  const response = await core.dispatch(new Request(url, {
    method, headers, signal: c.req.raw.signal, body: method === "GET" ? undefined : c.req.raw.body,
  }), auth.kind === "oauth" ? auth : undefined);
  return projectResponse(response, calls ? Number(q.get("responseOffset")) : undefined, auth.kind === "oauth");
}

export async function handleV3(c: Ctx, op: V3Operation, core: Core) {
  try {
    return await perform(c, op, core);
  } catch (error) {
    if (!(error instanceof Error)) throw error;
    return projectResponse(toApiErrorResponse(error));
  }
}
