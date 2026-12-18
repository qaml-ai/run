/**
 * `/v2/workflows`: start, watch, cancel and validate a workflow without managing an agent first. Thin routes over the
 * agent workflow engine (`POST /v2/agents/:idOrKey/workflows`, agent/workflows.ts): a workflow runs on a host agent the
 * route resolves or creates, and its handle is `workflow:<agentKey>:<workflowId>` (run-poll.ts `parseTaskId`).
 *
 * - **Host agents** (lib/workflow-host.ts): with `repo`, the repository's coding agent `coder-<owner>--<repo>` (the one
 *   Hosted MCP's `delegate_task` uses: its clone, stored GitHub credential, bash and branch isolation are reused);
 *   without, the account's `workflow-host` agent (`builtins: []`, so no VM starts unless a step needs one).
 * - **Auth**: API keys only (connected apps reach workflows through Hosted MCP). The first workflow creates its host
 *   agent (`agent:admin`); an existing host is never changed.
 * - **Budget**: `budgetUsd` is required (> 0) for scoped API keys; the account key may omit it. It counts `wf.run` and
 *   `wf.agent` spend. At the budget the workflow pauses (`idle`); at 2x it stops.
 * - **Watching**: `GET /v2/workflows/:handle?cursor=&waitSeconds=` waits at most run-poll.ts MAX_WAIT_SECONDS and pages
 *   the workflow's own events (`workflow_events`) after `cursor` in run-poll's compact form (50 events / 20 KB).
 * - **Notify**: `notify: { webhook }` POSTs one signed `task.*` event per terminal status and per budget pause.
 */
import type { Context, Hono } from "hono";
import type { ScheduleBody } from "./agent/schedules.ts";
import { assertScope } from "./lib/scopes.ts";
import type { AgentDO } from "./agent-do.ts";
import { checkWorkflowInput, WORKFLOW_CODE_MAX_BYTES, type RunWorkflowBody } from "./agent/workflows.ts";
import { assertMayRunDefinitionWorkers } from "./swarm/definition-access.ts";
import { WF_MAX_CHILDREN_HARD, workflowRunnerAuth } from "./swarm/workflow-step.ts";
import { isMissingRpcMethod } from "./tenant-rpc.ts";
import { normalizeTaskNotify } from "./lib/task-notify.ts";
import {
  normalizeWorkflowEntryBudget,
  WORKFLOW_DEFAULT_HOST_KEY,
  resolveWorkflowHost,
  workflowBudgetRequired,
  workflowEntryView,
  workflowEventsPage,
  type WorkflowBudgetPolicy,
  type WorkflowHostDeps,
} from "./lib/workflow-host.ts";
import { compileWorkflowCode, lintWorkflowCode, workflowBudgetPlan, type WorkflowIssue } from "./lib/workflow-validate.ts";
import { checkWorkflowModel, createWorkflowModelLookup } from "./lib/workflow-models.ts";
import { MAX_WAIT_SECONDS, parseTaskId, resolveWaitMs } from "./run-poll.ts";
import { hasInteractiveWait } from "./lib/codemode-park-policy.ts";
import { getTenantStub } from "./tenant-rpc.ts";
import { ApiError, extractApiError, type AgentUpsertInput, type AuthContext, type Env, type RpcStub } from "./types.ts";
import type { WorkflowPhaseSpec, WorkflowRecord } from "./workflows.ts";

type C = Context<{ Bindings: Env }>;
type TenantRouteFn = (
  scope: string | readonly string[],
  opts: { disallowOAuth?: boolean },
  fn: (c: C, auth: AuthContext) => Response | Promise<Response>,
) => (c: C) => Promise<Response>;

export interface WorkflowRouteDeps {
  tenantRoute: TenantRouteFn;
  /** index.ts `getAgentTarget`: authorizes the caller for `operation` on the agent and returns its stub. */
  agentStub: (c: C, agentKey: string, operation: "read" | "run") => Promise<RpcStub<AgentDO>>;
  /** index.ts `upsertKeyedAgent` with the request's credentials (`PUT /v2/agents/:key`). */
  upsertAgent: (c: C, key: string, input: AgentUpsertInput) => Promise<{ id: string }>;
}

export interface WorkflowEntryBody {
  input?: unknown;
  code?: unknown;
  repo?: unknown;
  credential?: unknown;
  model?: unknown;
  budgetUsd?: unknown;
  name?: string;
  description?: string | null;
  phases?: WorkflowPhaseSpec[];
  idempotencyKey?: unknown;
  timeoutSeconds?: number;
  maxChildren?: number;
  notify?: unknown;
  actor?: unknown;
  wait?: unknown;
  waitSeconds?: unknown;
}

export async function readWorkflowBody(c: C): Promise<WorkflowEntryBody> {
  const raw = await c.req.json().catch(() => {
    throw new ApiError(400, "invalid_json", "Request body must be valid JSON");
  });
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    throw new ApiError(400, "invalid_request", "Request body must be a JSON object");
  }
  return raw as WorkflowEntryBody;
}

function optionalString(raw: unknown, name: string, max = 200): string | undefined {
  if (raw === undefined || raw === null) return undefined;
  if (typeof raw !== "string" || !raw.trim() || raw.length > max) {
    throw new ApiError(400, "invalid_request", `\`${name}\` must be a non-empty string of at most ${max} characters`);
  }
  return raw.trim();
}

function waitMsOf(body: { wait?: unknown; waitSeconds?: unknown }): number {
  if (body.wait !== undefined && typeof body.wait !== "boolean") {
    throw new ApiError(400, "invalid_request", "`wait` must be a boolean");
  }
  if (body.waitSeconds !== undefined) {
    const n = body.waitSeconds;
    if (typeof n !== "number" || !Number.isInteger(n) || n < 0 || n > MAX_WAIT_SECONDS) {
      throw new ApiError(400, "invalid_request", `\`waitSeconds\` must be an integer from 0 to ${MAX_WAIT_SECONDS}`);
    }
  }
  return resolveWaitMs({ wait: body.wait as boolean | undefined, waitSeconds: body.waitSeconds as number | undefined }, 0);
}

function queryInt(c: C, name: string, min: number, max: number): number | undefined {
  const raw = c.req.query(name);
  if (raw === undefined || raw === "") return undefined;
  const n = Number(raw);
  if (!Number.isInteger(n) || n < min || n > max) {
    throw new ApiError(400, "invalid_request", `\`${name}\` must be an integer from ${min} to ${max}`);
  }
  return n;
}

/** `workflow:<agentKey>:<workflowId>` from the path (URL-decoded by the router). */
function workflowHandle(c: C): { agentKey: string; workflowId: string; taskId: string } {
  const raw = (c.req.param("handle") ?? "").trim();
  const handle = parseTaskId(raw);
  if (handle.kind !== "workflow") {
    throw new ApiError(400, "invalid_task_id", "Expected a workflow handle: workflow:<agentKey>:<workflowId>, as POST /v2/workflows returns it");
  }
  return { agentKey: handle.agentKey, workflowId: handle.workflowId, taskId: raw };
}

export function workflowFilters(c: C): { limit?: number; status?: WorkflowRecord["status"] } {
  const limitRaw = c.req.query("limit");
  const statusRaw = c.req.query("status");
  const limit = limitRaw !== undefined ? Number(limitRaw) : undefined;
  const status =
    statusRaw === "running" || statusRaw === "idle" || statusRaw === "parked" || statusRaw === "completed" || statusRaw === "stopped" || statusRaw === "failed"
      ? statusRaw
      : undefined;
  return { ...(Number.isFinite(limit) ? { limit } : {}), ...(status ? { status } : {}) };
}

export const workflowStatusCode = (status: WorkflowRecord["status"]): 200 | 202 | 422 =>
  status === "running" || status === "idle" || status === "parked" ? 202 : status === "failed" ? 422 : 200;

/** A call to an RPC this change adds: an object still on older code (deferred rollout) is `503 do_update_pending`. */
export async function newRpc<T>(method: string, call: () => T | Promise<T>): Promise<Awaited<T>> {
  try {
    return await call();
  } catch (err) {
    if (isMissingRpcMethod(err, method)) {
      throw new ApiError(503, "do_update_pending", "This agent is still running the previous release; retry in a minute");
    }
    throw err;
  }
}

/**
 * The start options the engine checks, checked here too so validate reports them (`POST /v2/workflows` answers 400).
 */
function startOptionProblems(body: WorkflowEntryBody): string[] {
  const out: string[] = [];
  const posNum = (v: unknown) => typeof v === "number" && Number.isFinite(v) && v > 0;
  if (body.timeoutSeconds !== undefined && !posNum(body.timeoutSeconds)) out.push("`timeoutSeconds` must be a positive number (at most 86400)");
  if (body.maxChildren !== undefined && !(Number.isInteger(body.maxChildren) && body.maxChildren! >= 1 && body.maxChildren! <= WF_MAX_CHILDREN_HARD)) {
    out.push(`\`maxChildren\` must be an integer from 1 to ${WF_MAX_CHILDREN_HARD}`);
  }
  if (body.name !== undefined && body.name !== null && (typeof body.name !== "string" || body.name.length > 128)) out.push("`name` must be a string of at most 128 characters");
  if (body.description !== undefined && body.description !== null && (typeof body.description !== "string" || body.description.length > 512)) out.push("`description` must be a string of at most 512 characters");
  if (body.phases !== undefined && body.phases !== null) {
    if (!Array.isArray(body.phases) || body.phases.length > 64) out.push("`phases` must be an array of at most 64 phases");
    else if (body.phases.some((p) => !p || typeof p !== "object" || typeof (p as { name?: unknown }).name !== "string" || !(p as { name: string }).name.trim() || (p as { name: string }).name.length > 128)) {
      out.push("each of `phases` must be an object with a `name` (1-128 characters)");
    }
  }
  if (body.idempotencyKey !== undefined && body.idempotencyKey !== null && (typeof body.idempotencyKey !== "string" || !body.idempotencyKey.trim() || body.idempotencyKey.length > 200)) {
    out.push("`idempotencyKey` must be a non-empty string of at most 200 characters");
  }
  try {
    waitMsOf(body);
  } catch (err) {
    out.push((err as Error).message);
  }
  return out;
}

/** What the workflow entry core needs from its caller (the REST routes here, Hosted MCP's run_workflow). */
export interface WorkflowEntryDeps {
  /** MCP waits can stop following without cancelling the durable workflow. */
  wait?: WorkflowWaitFn;
  env: Env;
  tenantStub: WorkflowHostDeps["tenantStub"];
  publicOrigin: string;
  /** `PUT /v2/agents/:key` with the caller's credentials. */
  upsertAgent: (key: string, input: AgentUpsertInput) => Promise<{ id: string }>;
  /** The host agent's stub, after checking the caller may `operation` it. */
  agentStub: (agentKey: string, operation: "read" | "run") => Promise<RpcStub<AgentDO>>;
}

/** `POST /v2/workflows/validate`: compile, lint and preflight what a start would refuse. Creates and spends nothing. */
export async function validateWorkflowEntry(
  d: WorkflowEntryDeps, auth: AuthContext, body: WorkflowEntryBody, policy: WorkflowBudgetPolicy = {},
): Promise<Record<string, unknown>> {
  const tenantStub = d.tenantStub;
  const errors: WorkflowIssue[] = [];
  const warnings: WorkflowIssue[] = [];
  const code = body.code;
  let lint = {
    errors: [] as WorkflowIssue[],
    warnings: [] as WorkflowIssue[],
    wfRunCallSites: 0,
    methods: [] as string[],
    definitions: [] as string[],
    models: [] as Array<{ model: string; line: number }>,
  };
  if (typeof code !== "string" || !code.trim()) {
    errors.push({ code: "code_required", message: "`code` is required: the body of an async function with wf in scope", fixHint: "send the script as a string in `code`" });
  } else if (new TextEncoder().encode(code).byteLength > WORKFLOW_CODE_MAX_BYTES) {
    errors.push({ code: "code_too_large", message: `The script is over ${WORKFLOW_CODE_MAX_BYTES} bytes`, fixHint: "move data out of the script: pass it to workers as prompts or read it in a step" });
  } else {
    lint = lintWorkflowCode(code);
    errors.push(...lint.errors);
    warnings.push(...lint.warnings);
    const syntax = await compileWorkflowCode(d.env, code, `validate:${auth.tenantId}`);
    if (syntax) errors.unshift(syntax);
  }
  try {
    checkWorkflowInput(body.input);
  } catch (err) {
    errors.push({ code: "input_too_large", message: (err as Error).message, fixHint: "Pass smaller input or read a file in a step" });
  }
  // Preflight: what POST /v2/workflows would refuse.
  let budgetUsd: number | undefined;
  try {
    budgetUsd = normalizeWorkflowEntryBudget(body.budgetUsd, auth, policy);
  } catch (err) {
    errors.push({ code: extractApiError(err)?.code ?? "invalid_budget", message: (err as Error).message, fixHint: "set budgetUsd to the most this workflow may spend, in USD (> 0)" });
  }
  try {
    normalizeTaskNotify(d.env, body.notify);
  } catch (err) {
    errors.push({ code: extractApiError(err)?.code ?? "invalid_webhook_url", message: (err as Error).message, fixHint: "notify takes { webhook: \"https://...\" } with a public https URL" });
  }
  for (const message of startOptionProblems(body)) {
    errors.push({ code: "invalid_request", message, fixHint: "fix or leave out the option" });
  }
  // The host agent, as POST /v2/workflows would resolve it, creating nothing: credential use, an existing agent
  // camelRun would not change, and the agent:admin scope a first workflow needs.
  let hostKey: string | undefined;
  let hostModel: string | undefined;
  let hostKeyScope: string | null = null;
  try {
    hostModel = optionalString(body.model, "model");
    const host = await resolveWorkflowHost(d, auth, {
      repo: optionalString(body.repo, "repo"),
      credential: optionalString(body.credential, "credential", 128),
      model: hostModel,
    }, { dryRun: true });
    hostKey = host.agentKey;
    hostKeyScope = host.keyScope ?? null;
  } catch (err) {
    const e = extractApiError(err);
    const fixHint =
      e?.code === "github_credential_not_found" ? "a person stores the token with PUT /v2/credentials/<key> (never in the script or the request)"
      : e?.code === "workflow_host_conflict" ? "leave out the option, or run on that agent with POST /v2/agents/:key/workflows"
      : e?.status === 403 ? "use an API key with the scope the message names, or ask an account admin"
      : "repo is owner/name or https://github.com/owner/name; credential is a stored credential's key";
    errors.push({ code: e?.code ?? "invalid_request", message: (err as Error).message, fixHint });
  }
  const planWarnings: WorkflowIssue[] = [];
  if (hostKey === WORKFLOW_DEFAULT_HOST_KEY && lint.methods.includes("agent")) {
    planWarnings.push({
      code: "workflow_agent_no_tools",
      message: "camelrun.agent steps run with no tools on workflow-host (no web or shell).",
      fixHint: 'For lookups use camelrun.run({ config: { builtins: ["web_fetch", "web_search"] } }, prompt).',
    });
  }
  const modelsToCheck = new Map<string, number | undefined>();
  for (const m of lint.models) {
    if (!modelsToCheck.has(m.model)) modelsToCheck.set(m.model, m.line);
    if (modelsToCheck.size >= 50) break;
  }
  if (hostModel && !modelsToCheck.has(hostModel)) {
    modelsToCheck.set(hostModel, undefined);
  }
  if (modelsToCheck.size > 0) {
    const modelLookup = createWorkflowModelLookup(d.env, auth.tenantId);
    for (const [model, line] of modelsToCheck) {
      const res = await checkWorkflowModel(model, modelLookup, hostKeyScope);
      if (!res.ok) {
        errors.push({
          ...(line !== undefined ? { line } : {}),
          code: "unknown_model",
          message: res.message,
          fixHint: res.fixHint,
        });
      }
    }
  }
  for (const slug of lint.definitions.slice(0, 20)) {
    const def = await tenantStub.getDefinition(slug).catch(() => null);
    if (!def) {
      errors.push({ code: "definition_not_found", message: `wf.run target { definition: "${slug}" } does not exist on this account`, fixHint: `create it with PUT /v2/definitions/${slug}, or use { config: { model, instructions } }` });
      continue;
    }
    try {
      assertMayRunDefinitionWorkers(auth, slug, def.config as { credentials?: unknown });
    } catch (err) {
      errors.push({ code: extractApiError(err)?.code ?? "forbidden", message: (err as Error).message, fixHint: "use an API key with the credential:read scope, or a definition without credentials" });
    }
  }
  return {
    valid: errors.length === 0,
    errors,
    warnings,
    plan: {
      hostAgentKey: hostKey ?? null,
      ...(planWarnings.length ? { warnings: planWarnings } : {}),
      wfRunCallSites: lint.wfRunCallSites,
      methods: lint.methods,
      definitions: lint.definitions,
      models: [...new Set(lint.models.map((m) => m.model))],
      budget: workflowBudgetPlan(budgetUsd, Boolean(policy.requireBudget) || workflowBudgetRequired(auth), policy.maxBudgetUsd),
    },
  };
}

export type WorkflowWaitFn = (
  stub: RpcStub<AgentDO>, workflowId: string, waitMs: number, initial?: WorkflowRecord,
) => Promise<WorkflowRecord>;

/** Both schedule adapters already require agent:admin. Starting a workflow also needs run access. */
export function saveAgentSchedule(stub: RpcStub<AgentDO>, auth: AuthContext, body: ScheduleBody, policy?: WorkflowBudgetPolicy) {
  if (!body || typeof body !== "object") throw new ApiError(400, "invalid_request", "Expected a schedule");
  if (body.workflow === undefined) return stub.createSchedule(body);
  if (auth.kind !== "oauth") assertScope(auth, "agent:run");
  normalizeWorkflowEntryBudget(body.workflow?.budgetUsd, auth, policy);
  return newRpc("createWorkflowSchedule", () => stub.createWorkflowSchedule(body, workflowRunnerAuth(auth)));
}

export function startAgentWorkflow(stub: RpcStub<AgentDO>, body: RunWorkflowBody) {
  return body.input === undefined
    ? stub.runWorkflow(body)
    : newRpc("runWorkflowWithInput", () => stub.runWorkflowWithInput(body));
}

/** `POST /v2/workflows`: resolve (or create) the host agent, start the workflow, wait up to `waitSeconds`. */
export async function startWorkflowEntry(
  d: WorkflowEntryDeps, auth: AuthContext, body: WorkflowEntryBody, policy: WorkflowBudgetPolicy = {},
): Promise<{ record: WorkflowRecord; view: Record<string, unknown> }> {
  if (typeof body.code !== "string" || !body.code.trim()) throw new ApiError(400, "invalid_request", "`code` is required");
  checkWorkflowInput(body.input);
  const budgetUsd = normalizeWorkflowEntryBudget(body.budgetUsd, auth, policy);
  // Checked before a host agent is created or anything starts.
  const notify = normalizeTaskNotify(d.env, body.notify);
  const waitMs = waitMsOf(body);
  const problems = startOptionProblems(body);
  if (problems.length) throw new ApiError(400, "invalid_request", problems.join("; "));
  const idempotencyKey = optionalString(body.idempotencyKey, "idempotencyKey", 200);
  const actor = optionalString(body.actor, "actor", 200);
  if (actor !== undefined && auth.kind !== "tenant") {
    throw new ApiError(403, "forbidden", "A tenant credential is required to set the workflow actor");
  }
  const host = await resolveWorkflowHost(d, auth, {
    repo: optionalString(body.repo, "repo"),
    credential: optionalString(body.credential, "credential", 128),
    model: optionalString(body.model, "model"),
  });
  const stub = await d.agentStub(host.agentKey, "run");
  // An object still on the previous release would start the workflow without its notify and code hash: probe first.
  await newRpc("getWorkflowEventPage", () => stub.getWorkflowEventPage("wf_probe", 0)).catch((err: unknown) => {
    if (extractApiError(err)?.code !== "workflow_not_found") throw err;
  });
  let record = await startAgentWorkflow(stub, {
    code: body.code,
    input: body.input,
    wait: false,
    runnerAuth: workflowRunnerAuth(auth),
    ...(idempotencyKey ? { idempotencyKey } : {}),
    ...(actor ? { actor } : {}),
    ...(body.name !== undefined ? { name: body.name } : {}),
    ...(body.description !== undefined ? { description: body.description } : {}),
    ...(body.phases !== undefined ? { phases: body.phases } : {}),
    ...(budgetUsd !== undefined ? { budgetUsd } : {}),
    ...(body.timeoutSeconds !== undefined ? { timeoutSeconds: body.timeoutSeconds } : {}),
    ...(body.maxChildren !== undefined ? { maxChildren: body.maxChildren } : {}),
    ...(notify ? { notify } : {}),
  });
  if (waitMs > 0 && (record.status === "running" || (record.status === "parked" && !hasInteractiveWait(record.waiting)))) {
    const id = record.workflowId;
    record = d.wait
      ? await d.wait(stub, id, waitMs, record)
      : await newRpc("waitWorkflow", () => stub.waitWorkflow(id, waitMs));
  }
  const id = record.workflowId;
  const page = workflowEventsPage(await newRpc("getWorkflowEventPage", () => stub.getWorkflowEventPage(id, 0)), 0);
  const view = workflowEntryView(host.agentKey, record, page, waitMs, { hostCreated: host.created, ...(host.credential ? { credential: host.credential } : {}) });
  return { record, view };
}

/** `GET /v2/workflows/:handle`: the record after an optional wait, and the events after `cursor` (or the latest cursor). */
export async function readWorkflowEntry(
  d: Pick<WorkflowEntryDeps, "agentStub" | "wait">, handle: { agentKey: string; workflowId: string }, cursor: number | undefined, waitMs: number,
): Promise<{ record: WorkflowRecord; view: Record<string, unknown> }> {
  const { agentKey, workflowId } = handle;
  const stub = await d.agentStub(agentKey, "read");
  const record = waitMs <= 0 ? await stub.getWorkflow(workflowId)
    : d.wait ? await d.wait(stub, workflowId, waitMs)
    : await newRpc("waitWorkflow", () => stub.waitWorkflow(workflowId, waitMs));
  const events = await newRpc("getWorkflowEventPage", () => stub.getWorkflowEventPage(workflowId, cursor));
  const page = cursor === undefined ? { cursor: events.latestSeq } : workflowEventsPage(events, cursor);
  return { record, view: workflowEntryView(agentKey, record, page, waitMs) };
}

/**
 * `POST /v2/workflows/:handle/cancel`: stops it (notified once) without resuming an evicted one first; a workflow
 * already ended is answered as it is, with `cancelled: false`.
 */
export async function cancelWorkflowEntry(
  d: Pick<WorkflowEntryDeps, "agentStub">, handle: { agentKey: string; workflowId: string },
): Promise<{ record: WorkflowRecord; view: Record<string, unknown> }> {
  const stub = await d.agentStub(handle.agentKey, "run");
  const { record, cancelled } = await newRpc("stopWorkflow", () => stub.stopWorkflow(handle.workflowId));
  return { record, view: { ...workflowEntryView(handle.agentKey, record, undefined, 0), cancelled } };
}

export function registerWorkflowRoutes(app: Hono<{ Bindings: Env }>, deps: WorkflowRouteDeps): void {
  const entryDeps = (c: C, auth: AuthContext): WorkflowEntryDeps => ({
    env: c.env,
    tenantStub: getTenantStub(c.env, auth.tenantId),
    publicOrigin: new URL(c.req.url).origin,
    upsertAgent: (key, input) => deps.upsertAgent(c, key, input),
    agentStub: (agentKey, operation) => deps.agentStub(c, agentKey, operation),
  });
  // API keys only: a connected app (OAuth) reaches workflows through Hosted MCP, which resolves its own grant.
  const route = (scope: string, fn: (c: C, auth: AuthContext) => Promise<Response>) =>
    deps.tenantRoute(scope, { disallowOAuth: true }, fn);

  app.post("/v2/workflows/validate", route("agent:run", (c, auth) => workflowEntryResponse(c, "validate", entryDeps(c, auth), auth)));
  app.post("/v2/workflows", route("agent:run", (c, auth) => workflowEntryResponse(c, "start", entryDeps(c, auth), auth)));
  app.get("/v2/workflows/:handle", route("agent:read", (c, auth) => workflowEntryResponse(c, "get", entryDeps(c, auth), auth)));
  app.post("/v2/workflows/:handle/cancel", route("agent:run", (c, auth) => workflowEntryResponse(c, "cancel", entryDeps(c, auth), auth)));
}

export async function workflowEntryResponse(
  c: C, action: "validate" | "start" | "get" | "cancel", deps: WorkflowEntryDeps, auth: AuthContext, policy?: WorkflowBudgetPolicy,
  body?: WorkflowEntryBody,
) {
  if (action === "validate") return c.json(await validateWorkflowEntry(deps, auth, body ?? await readWorkflowBody(c), policy));
  if (action === "start") {
    const { record, view } = await startWorkflowEntry(deps, auth, body ?? await readWorkflowBody(c), policy);
    return c.json(view, workflowStatusCode(record.status));
  }
  const handle = workflowHandle(c);
  if (action === "cancel") return c.json((await cancelWorkflowEntry(deps, handle)).view);
  const cursor = queryInt(c, "cursor", 0, Number.MAX_SAFE_INTEGER);
  const waitSeconds = queryInt(c, "waitSeconds", 0, MAX_WAIT_SECONDS);
  return c.json((await readWorkflowEntry(deps, handle, cursor, (waitSeconds ?? 0) * 1000)).view);
}
