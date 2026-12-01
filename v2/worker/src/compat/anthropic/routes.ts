/**
 * Claude Managed Agents compatibility API, mounted at `/anthropic/v1/*`.
 *
 * Point the official SDK at camelRun and keep the rest of the code:
 *   new Anthropic({ baseURL: "https://run.camelai.com/anthropic", apiKey: process.env.CAMELAI_API_KEY })
 *
 * Mapping (details in v2/docs/compat/anthropic-managed-agents.md):
 *   agent (versioned)  → facade documents in TenantDO `compat_docs` ("cma.agent" + one "cma.agent_version" per version)
 *   environment        → facade document ("cma.env"); networking/packages recorded, NOT enforced
 *   session            → camelRun keyed agent `cma_<session id>` + facade document ("cma.session")
 *   user.message       → run (queue mode); custom tools → client tools parked on a pending input;
 *   always_ask tools   → `approvalRequired` gate; events are rebuilt from camelRun history, runs and inputs.
 *
 * Security:
 * - Every route takes a camelRun tenant key (`x-api-key` or `Authorization: Bearer`) and checks its scope; agent
 *   tokens, OAuth tokens and the admin key are refused. Only the bearer travels on to `/v2`.
 * - Facade documents live in the caller's own TenantDO and sessions are keyed agents of the caller's tenant, so no
 *   id resolves across tenants.
 * - Bodies are size-bounded before they are parsed; MCP URLs go through the runtime's SSRF guard on write.
 * - Reads never return a credential: stored objects keep only the Managed Agents fields, and MCP URLs have
 *   credential-looking query values masked.
 *
 * Writes that start work go through the worker's own `/v2` routes (`internal`) so admission, billing, slots and
 * validation stay in one place. Reads use the Durable Object stubs directly.
 */
import { Hono, type Context } from "hono";
import { getAgentStub } from "../../agent-do.ts";
import { assertTenantScope, authenticateRequest } from "../../auth.ts";
import { assertSafeWebhookUrl } from "../../lib/webhook-url.ts";
import { hasKnownModelPrice } from "../../pi/models.ts";
import { getTenantStub } from "../../tenant-do.ts";
import { ApiError, type AuthContext, type Env, type RunRecord } from "../../types.ts";
import { CompatError, errorResponse, invalid, notFound, notSupported, toErrorResponse, typeForStatus } from "./errors.ts";
import { anthropicApiOrigin, importFromAnthropic } from "./importer.ts";
import {
  advanceTail,
  buildSessionEvents,
  callIdFromEventId,
  camelConfigFor,
  MAX_TOOL_RESULT_CHARS,
  newId,
  normalizeMcpServers,
  normalizeMetadata,
  normalizeModel,
  normalizeSkills,
  normalizeTools,
  promptFromContent,
  redactAgentForRead,
  restoreRedactedMcpUrls,
  sessionActiveSeconds,
  sessionAgentSnapshot,
  sumUsage,
  toolResultAnswer,
  type HistoryMessage,
  type HistoryTail,
  type Json,
  type LoggedEvent,
  modelRouteFor,
  type ModelRoute,
  type PendingInput,
} from "./mapping.ts";

export type InternalFetch = (req: Request, env: Env, ctx: ExecutionContext) => Response | Promise<Response>;

const NS_AGENT = "cma.agent";
const NS_AGENT_VERSION = "cma.agent_version";
const NS_ENV = "cma.env";
const NS_SESSION = "cma.session";
const MAX_LOGGED_EVENTS = 500;
/** Request bodies: objects and events; the importer takes only a key and a few options. */
const MAX_BODY_BYTES = 2 * 1024 * 1024;
const MAX_IMPORT_BODY_BYTES = 64 * 1024;
const MAX_EVENTS_PER_SEND = 50;
/** `networking: limited` is stored for compatibility only: v2 containers have no egress control. */
const NETWORKING_WARNING = "networking.limited is recorded but not enforced: camelRun containers have unrestricted egress";

interface AgentDoc extends Json {
  agent: Json;
}

interface SessionDoc extends Json {
  session: Json;
  camelKey: string;
  camelAgentId: string;
  logged: LoggedEvent[];
}

interface Cma {
  env: Env;
  exec: ExecutionContext;
  auth: AuthContext;
  bearer: string;
  origin: string;
  tenant: ReturnType<typeof getTenantStub>;
  internal: InternalFetch;
}

type C = Context<{ Bindings: Env }>;

function bearerFrom(req: Request): string | null {
  const auth = req.headers.get("authorization");
  const m = auth ? /^Bearer\s+(.+)$/i.exec(auth) : null;
  if (m?.[1]) return m[1].trim();
  const key = req.headers.get("x-api-key");
  return key?.trim() || null;
}

async function cmaContext(c: C, internal: InternalFetch): Promise<Cma> {
  const token = bearerFrom(c.req.raw);
  if (!token) throw new CompatError(401, "authentication_error", "Send a camelRun API key as x-api-key or Authorization: Bearer");
  if (token.startsWith("agt_tok_")) {
    throw new CompatError(403, "permission_error", "Use a tenant API key (cr_live_…); agent tokens cannot use the Managed Agents API");
  }
  if (!token.startsWith("cr_live_")) {
    // Never echo the credential: an Anthropic key sent here by mistake is not repeated back or logged.
    throw new CompatError(401, "authentication_error", "Invalid API key: use a camelRun API key (cr_live_…)");
  }
  // Only the bearer travels on: an X-Admin-Key or X-Tenant-Id sent to the facade is ignored.
  const authed = new Request(c.req.url, { headers: { authorization: `Bearer ${token}` } });
  // Its errors (invalid key, suspended account) carry their status and never repeat the credential.
  const auth = await authenticateRequest(c.env, authed);
  if (auth.kind !== "tenant") throw new CompatError(403, "permission_error", "Use a tenant API key (cr_live_…)");
  return {
    env: c.env,
    exec: c.executionCtx as unknown as ExecutionContext,
    auth,
    bearer: token,
    origin: new URL(c.req.url).origin,
    tenant: getTenantStub(c.env, auth.tenantId),
    internal,
  };
}

/** Calls one of the worker's own `/v2` routes as the same tenant credential. */
async function v2<T = Json>(cma: Cma, method: string, path: string, body?: unknown): Promise<T> {
  const req = new Request(`${cma.origin}${path}`, {
    method,
    headers: {
      authorization: `Bearer ${cma.bearer}`,
      ...(body !== undefined ? { "content-type": "application/json" } : {}),
    },
    ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
  });
  const res = await cma.internal(req, cma.env, cma.exec);
  const text = await res.text();
  let parsed: unknown = null;
  try {
    parsed = text ? JSON.parse(text) : null;
  } catch {
    parsed = null;
  }
  if (!res.ok) {
    const err = (parsed as { error?: { code?: string; message?: string } } | null)?.error;
    const code = err?.code ? `${err.code}: ` : "";
    throw new CompatError(res.status, typeForStatus(res.status), `${code}${err?.message ?? `camelRun returned ${res.status}`}`);
  }
  return parsed as T;
}

/** The value of a settled promise, or its rejection rethrown. */
function settled<T>(r: PromiseSettledResult<T>): T {
  if (r.status === "rejected") throw r.reason;
  return r.value;
}

/** Elapsed ms per step for a `Server-Timing` response header (`load;dur=12, agent;dur=480`). */
class ServerTiming {
  private readonly steps: Array<[string, number]> = [];
  private last = Date.now();
  mark(name: string): void {
    const now = Date.now();
    this.steps.push([name, now - this.last]);
    this.last = now;
  }
  header(): string {
    return this.steps.map(([name, ms]) => `${name};dur=${ms}`).join(", ");
  }
}

const ID_RE = /^[A-Za-z0-9_-]{1,128}$/;

function pid(c: C, kind: string): string {
  const id = c.req.param("id") ?? "";
  if (!ID_RE.test(id)) throw notFound(kind, id);
  return id;
}

/** Reads a JSON object body, refusing more than `maxBytes` before parsing it. */
async function readJson(c: C, maxBytes = MAX_BODY_BYTES): Promise<Json> {
  const req = c.req.raw;
  const tooLarge = () => new CompatError(413, "request_too_large", `Request body exceeds ${maxBytes} bytes`);
  const declared = Number(req.headers.get("content-length"));
  if (Number.isFinite(declared) && declared > maxBytes) throw tooLarge();
  let text = "";
  if (req.body) {
    const reader = req.body.getReader();
    const chunks: Uint8Array[] = [];
    let total = 0;
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      total += value.byteLength;
      if (total > maxBytes) {
        await reader.cancel().catch(() => {});
        throw tooLarge();
      }
      chunks.push(value);
    }
    const buf = new Uint8Array(total);
    let off = 0;
    for (const ch of chunks) {
      buf.set(ch, off);
      off += ch.byteLength;
    }
    text = new TextDecoder().decode(buf);
  }
  let body: unknown;
  try {
    body = text ? JSON.parse(text) : undefined;
  } catch {
    body = undefined;
  }
  if (!body || typeof body !== "object" || Array.isArray(body)) throw invalid("Request body must be a JSON object");
  return body as Json;
}

function limitParam(c: C, def = 20, max = 1000): number {
  const raw = c.req.query("limit");
  if (raw === undefined) return def;
  const n = Number(raw);
  if (!Number.isInteger(n) || n < 1 || n > max) throw invalid(`limit must be 1..${max}`);
  return n;
}

function pageParam(c: C): string | undefined {
  const page = c.req.query("page");
  if (!page) return undefined;
  if (page.length > 300) throw invalid("Invalid page cursor");
  return page;
}

function boolParam(c: C, name: string): boolean {
  const v = c.req.query(name);
  return v === "true" || v === "1";
}

/** Where this tenant's `claude-*` models go (`modelRouteFor`). */
async function modelRoute(cma: Cma): Promise<ModelRoute> {
  // A failed lookup is not "no key": it would route a BYOK tenant onto the platform's key.
  const providers = await cma.tenant.listProviders().catch((error: unknown) => {
    console.error(JSON.stringify({ event: "provider_key_lookup_failed", source: "compat:anthropic", error: error instanceof Error ? error.message : String(error) }));
    throw new ApiError(503, "provider_key_lookup_failed", "Could not read this account's provider keys; try again");
  });
  return modelRouteFor({
    tenantHasKey: providers.some((p) => p.provider === "anthropic"),
    platformHasKey: Boolean(cma.env.ANTHROPIC_API_KEY),
    isPriced: hasKnownModelPrice,
  });
}

/** The runtime's SSRF guard for outbound URLs, applied to MCP server URLs when they are written. */
function mcpUrlGuard(env: Env): (url: string) => void {
  return (url) => {
    assertSafeWebhookUrl(url, env);
  };
}

// ---- Agents ----

const versionId = (agentId: string, version: number) => `${agentId}@${String(version).padStart(8, "0")}`;

async function loadAgent(cma: Cma, id: string): Promise<AgentDoc> {
  const doc = (await cma.tenant.compatGet(NS_AGENT, id)) as AgentDoc | null;
  if (!doc) throw notFound("Agent", id);
  return doc;
}

async function putAgent(cma: Cma, agent: Json): Promise<void> {
  const id = agent.id as string;
  await cma.tenant.compatPut(NS_AGENT_VERSION, versionId(id, agent.version as number), agent, id);
  await cma.tenant.compatPut(NS_AGENT, id, { agent });
}

function buildAgent(env: Env, body: Json, base: Json | null): Json {
  const merged: Json = { ...(base ?? {}) };
  if (body.multiagent !== undefined && body.multiagent !== null) {
    throw notSupported("multiagent (use camelRun's `delegate` builtin for sub-agents)");
  }
  if (body.execution_identity !== undefined && body.execution_identity !== null) {
    const t = (body.execution_identity as Json).type;
    if (t !== "service_account") throw notSupported(`execution_identity type '${String(t)}'`);
  }
  if (!base || body.name !== undefined) {
    if (typeof body.name !== "string" || !body.name.trim() || body.name.length > 256) throw invalid("name is required (1-256 characters)");
    merged.name = body.name;
  }
  if (!base || body.model !== undefined) merged.model = normalizeModel(body.model);
  for (const k of ["description", "system"] as const) {
    if (body[k] !== undefined || !base) {
      const v = body[k] ?? null;
      if (v !== null && typeof v !== "string") throw invalid(`${k}: expected a string`);
      if (typeof v === "string" && v.length > 200_000) throw invalid(`${k} is longer than 200000 characters`);
      merged[k] = v;
    }
  }
  if (body.mcp_servers !== undefined || !base) {
    merged.mcp_servers = normalizeMcpServers(restoreRedactedMcpUrls(body.mcp_servers, base?.mcp_servers), mcpUrlGuard(env));
  }
  if (body.tools !== undefined || body.mcp_servers !== undefined || !base) {
    const names = new Set(((merged.mcp_servers as Json[]) ?? []).map((s) => s.name as string));
    merged.tools = normalizeTools(body.tools === undefined ? (base?.tools ?? []) : body.tools, names);
  }
  if (body.skills !== undefined || !base) merged.skills = normalizeSkills(body.skills);
  merged.metadata = normalizeMetadata(body.metadata, (base?.metadata as Record<string, string>) ?? {});
  merged.multiagent = null;
  merged.execution_identity = { type: "service_account" };
  merged.type = "agent";
  return merged;
}

function agentChanged(a: Json, b: Json): boolean {
  const keys = ["name", "model", "description", "system", "mcp_servers", "tools", "skills", "metadata"];
  return keys.some((k) => JSON.stringify(a[k]) !== JSON.stringify(b[k]));
}

// ---- Environments ----

function normalizeEnvConfig(raw: unknown): Json {
  if (raw === undefined || raw === null) {
    return { networking: { type: "unrestricted" }, packages: emptyPackages(), type: "cloud" };
  }
  const cfg = raw as Json;
  if (cfg.type === "self_hosted") throw notSupported("self_hosted environments (camelRun runs tools in its own containers)");
  if (cfg.type !== "cloud") throw invalid("config.type must be 'cloud'");
  const net = (cfg.networking ?? { type: "unrestricted" }) as Json;
  let networking: Json;
  if (net.type === "unrestricted") networking = { type: "unrestricted" };
  else if (net.type === "limited") {
    const hosts = Array.isArray(net.allowed_hosts) ? net.allowed_hosts.filter((h): h is string => typeof h === "string") : [];
    if (hosts.length > 256 || hosts.some((h) => h.length > 253)) throw invalid("config.networking.allowed_hosts: at most 256 host names");
    networking = {
      allow_mcp_servers: Boolean(net.allow_mcp_servers),
      allow_package_managers: Boolean(net.allow_package_managers),
      allowed_hosts: hosts,
      type: "limited",
    };
  } else throw invalid("config.networking.type must be 'unrestricted' or 'limited'");
  const pk = (cfg.packages ?? {}) as Json;
  const packages = emptyPackages();
  for (const k of ["apt", "cargo", "gem", "go", "npm", "pip"] as const) {
    if (Array.isArray(pk[k])) packages[k] = (pk[k] as unknown[]).filter((p): p is string => typeof p === "string").slice(0, 500);
  }
  return { networking, packages, type: "cloud" };
}

function emptyPackages(): Json & Record<"apt" | "cargo" | "gem" | "go" | "npm" | "pip", string[]> {
  return { apt: [], cargo: [], gem: [], go: [], npm: [], pip: [], type: "packages" };
}

/** Imported environments keep their recorded config even when it names features we do not run. */
function normalizeEnvConfigLenient(raw: unknown): Json {
  try {
    return normalizeEnvConfig(raw);
  } catch {
    return { networking: { type: "unrestricted" }, packages: emptyPackages(), type: "cloud" };
  }
}

async function loadEnv(cma: Cma, id: string): Promise<Json> {
  const doc = await cma.tenant.compatGet(NS_ENV, id);
  if (!doc) throw notFound("Environment", id);
  return doc.environment as Json;
}

/** An environment response; `limited` networking says, in a header, that it is not enforced. */
function envResponse(c: C, environment: Json): Response {
  const limited = ((environment.config as Json | undefined)?.networking as Json | undefined)?.type === "limited";
  return c.json(environment, 200, limited ? { "x-camelrun-warning": NETWORKING_WARNING } : {});
}

// ---- Sessions ----

async function loadSession(cma: Cma, id: string): Promise<SessionDoc> {
  const doc = (await cma.tenant.compatGet(NS_SESSION, id)) as SessionDoc | null;
  // A session document only ever names the keyed agent of its own id in this tenant.
  if (!doc || doc.camelKey !== `cma_${id}` || typeof doc.camelAgentId !== "string") throw notFound("Session", id);
  return doc;
}

async function saveSession(cma: Cma, doc: SessionDoc): Promise<void> {
  await cma.tenant.compatPut(NS_SESSION, doc.session.id as string, doc, (doc.session.agent as Json).id as string);
}

interface SessionState {
  runs: RunRecord[];
  pending: PendingInput[];
  activeRunId: string | null;
}

async function readSessionState(cma: Cma, doc: SessionDoc): Promise<SessionState> {
  const stub = getAgentStub(cma.env, doc.camelAgentId);
  const [runState, pendingRuns] = await Promise.all([stub.getRunState(), stub.getRunsWithPendingInputs()]);
  const pending: PendingInput[] = [];
  for (const run of pendingRuns) {
    for (const inp of run.inputs ?? []) {
      if (inp.status === "pending") {
        pending.push({ id: inp.id, runId: inp.runId, toolCallId: inp.toolCallId, kind: inp.kind, prompt: inp.prompt });
      }
    }
  }
  return { runs: runState.runs, pending, activeRunId: runState.activeRunId };
}

const HISTORY_PAGE = 500;
/** A listing reads at most this many history pages (100k messages); past it the oldest are left out. */
const MAX_HISTORY_PAGES = 200;

async function readHistory(cma: Cma, doc: SessionDoc, after = 0): Promise<{ messages: HistoryMessage[]; maxSeq: number }> {
  const stub = getAgentStub(cma.env, doc.camelAgentId);
  const messages: HistoryMessage[] = [];
  let cursor = after;
  for (let page = 0; page < MAX_HISTORY_PAGES; page++) {
    const res = await stub.getHistory({ after: cursor, limit: HISTORY_PAGE, usage: true });
    for (const m of res.messages) messages.push(m as HistoryMessage);
    if (res.messages.length < HISTORY_PAGE || res.nextAfter <= cursor) break;
    cursor = res.nextAfter;
  }
  const maxSeq = messages.length > 0 ? messages[messages.length - 1]!.seq : after;
  return { messages, maxSeq };
}

/** Where the history ends now: enough of its newest messages to know the open tool calls of the last turn. */
async function historyTail(cma: Cma, doc: SessionDoc): Promise<HistoryTail | null> {
  const res = await getAgentStub(cma.env, doc.camelAgentId).getHistory({ before: Number.MAX_SAFE_INTEGER, limit: 50 });
  return advanceTail(null, res.messages as HistoryMessage[]);
}

function isActive(state: SessionState): boolean {
  return Boolean(state.activeRunId) || state.runs.some((r) => r.status === "running" || r.status === "queued");
}

function renderSession(doc: SessionDoc, state: SessionState): Json {
  const s = doc.session;
  const created = Date.parse(s.created_at as string);
  const active = sessionActiveSeconds(state.runs);
  return {
    id: s.id,
    agent: redactAgentForRead(s.agent as Json),
    archived_at: s.archived_at ?? null,
    budget: s.budget ?? null,
    created_at: s.created_at,
    environment_id: s.environment_id,
    metadata: s.metadata ?? {},
    outcome_evaluations: [],
    resources: [],
    stats: { active_seconds: active, duration_seconds: Math.round((Date.now() - created) / 1000) },
    // A run waiting on a custom tool result or a confirmation reads `input_required`: the session is idle.
    status: isActive(state) ? "running" : "idle",
    title: s.title ?? null,
    type: "session",
    updated_at: s.updated_at,
    usage: sumUsage(state.runs),
    vault_ids: s.vault_ids ?? [],
  };
}

function resolveAgentVersion(cma: Cma, doc: AgentDoc, version: unknown): Promise<Json> | Json {
  if (version === undefined || version === null || version === doc.agent.version) return doc.agent;
  if (typeof version !== "number" || !Number.isInteger(version) || version < 1) throw invalid("version must be a positive integer");
  return cma.tenant.compatGet(NS_AGENT_VERSION, versionId(doc.agent.id as string, version)).then((v) => {
    if (!v) throw new CompatError(404, "not_found_error", `Agent '${String(doc.agent.id)}' has no version ${version}`);
    return v;
  });
}

function budgetToUsd(budget: unknown): number | undefined {
  if (budget === undefined || budget === null) return undefined;
  const amt = (budget as { max_list_cost?: { amount?: unknown; currency?: unknown } }).max_list_cost;
  if (!amt || amt.currency !== "USD" || typeof amt.amount !== "string" || !/^\d{1,12}$/.test(amt.amount)) {
    throw invalid('budget.max_list_cost must be { amount: "<cents>", currency: "USD" }');
  }
  return Number(amt.amount) / 100;
}

async function sendEvents(cma: Cma, doc: SessionDoc, events: unknown): Promise<Json[]> {
  if (!Array.isArray(events) || events.length === 0) throw invalid("events must be a non-empty array");
  if (events.length > MAX_EVENTS_PER_SEND) throw invalid(`At most ${MAX_EVENTS_PER_SEND} events per request`);
  const out: Json[] = [];
  const key = encodeURIComponent(doc.camelKey);
  let logChanged = false;
  for (const raw of events) {
    const ev = (raw && typeof raw === "object" ? raw : {}) as Json;
    const now = new Date().toISOString();
    switch (ev.type) {
      case "user.message": {
        const prompt = promptFromContent(ev.content);
        // A session budget is cumulative; camelRun limits each run, so each run gets what is left.
        const budgetUsd = budgetToUsd(doc.session.budget);
        let spendLimitUsd: number | undefined;
        if (budgetUsd !== undefined) {
          const { runs } = await readSessionState(cma, doc);
          const spent = runs.reduce((acc, r) => acc + (r.usage?.costUsd ?? 0), 0);
          spendLimitUsd = Math.max(0, budgetUsd - spent);
        }
        const run = await v2<RunRecord>(cma, "POST", `/v2/agents/${key}/runs`, {
          prompt,
          whileRunning: "queue",
          wait: false,
          ...(spendLimitUsd !== undefined ? { spendLimitUsd } : {}),
        });
        out.push({ id: `sevt_u_${run.id}`, content: ev.content, processed_at: now, type: "user.message" });
        break;
      }
      case "user.interrupt": {
        await v2(cma, "POST", `/v2/agents/${key}/abort`, {});
        const logged: LoggedEvent = { id: newId("sesn").replace(/^sesn_/, "sevt_i"), processed_at: now, type: "user.interrupt" };
        doc.logged.push(logged);
        logChanged = true;
        out.push({ ...logged });
        break;
      }
      case "user.custom_tool_result":
      case "user.tool_confirmation": {
        const ref = ev.type === "user.custom_tool_result" ? ev.custom_tool_use_id : ev.tool_use_id;
        const callId = typeof ref === "string" ? callIdFromEventId(ref) : null;
        if (!callId) throw invalid(`Unknown tool use event '${String(ref).slice(0, 128)}'`);
        const { runs } = await v2<{ runs: RunRecord[] }>(cma, "GET", `/v2/agents/${key}/inputs`);
        const input = runs.flatMap((r) => r.inputs ?? []).find((i) => i.toolCallId === callId && i.status === "pending");
        const what = ev.type === "user.custom_tool_result" ? "result" : "confirmation";
        if (!input) throw invalid(`Tool use '${String(ref)}' is not waiting for a ${what}`);
        const isClient = (input.prompt as Json | undefined)?.clientTool === true;
        if (ev.type === "user.custom_tool_result") {
          if (!isClient) throw invalid(`'${String(ref)}' is not a custom tool use`);
          const answer = toolResultAnswer(ev.content, ev.is_error);
          if (JSON.stringify(answer).length > MAX_TOOL_RESULT_CHARS) {
            throw new CompatError(413, "request_too_large", `A custom tool result may be at most ${MAX_TOOL_RESULT_CHARS} bytes`);
          }
          await v2(cma, "POST", `/v2/agents/${key}/inputs/${encodeURIComponent(input.id)}`, { answer, wait: false });
          out.push({
            id: `sevt_r${(ref as string).slice("sevt_t".length)}`,
            content: Array.isArray(ev.content) ? ev.content : [],
            custom_tool_use_id: ref,
            is_error: ev.is_error === true,
            processed_at: now,
            type: "user.custom_tool_result",
          });
        } else {
          if (ev.result !== "allow" && ev.result !== "deny") throw invalid("result must be 'allow' or 'deny'");
          if (ev.deny_message !== undefined && ev.deny_message !== null) {
            if (ev.result !== "deny") throw invalid("deny_message is only allowed when result is 'deny'");
            if (typeof ev.deny_message !== "string" || ev.deny_message.length > 4000) throw invalid("deny_message must be a string of at most 4000 characters");
          }
          if (isClient || input.kind !== "approval") throw invalid(`'${String(ref)}' does not need confirmation`);
          const denyMessage = typeof ev.deny_message === "string" && ev.deny_message ? ev.deny_message : undefined;
          await v2(cma, "POST", `/v2/agents/${key}/inputs/${encodeURIComponent(input.id)}`, {
            approved: ev.result === "allow",
            wait: false,
            ...(denyMessage ? { message: denyMessage } : {}),
          });
          const logged: LoggedEvent = {
            id: `sevt_c${(ref as string).slice("sevt_t".length)}`,
            processed_at: now,
            result: ev.result,
            tool_use_id: ref as string,
            type: "user.tool_confirmation",
            ...(denyMessage ? { deny_message: denyMessage } : {}),
          };
          doc.logged.push(logged);
          logChanged = true;
          out.push({ ...logged });
        }
        break;
      }
      case "user.define_outcome":
        throw notSupported("user.define_outcome (outcomes and graders; camelRun's outputSchema grader is the nearest feature)");
      case "user.tool_result":
        throw notSupported("user.tool_result (self-hosted tool execution)");
      case "system.message":
        throw notSupported("system.message events");
      default:
        throw invalid(`Unknown event type '${String(ev.type).slice(0, 64)}'`);
    }
  }
  if (logChanged) {
    doc.logged = doc.logged.slice(-MAX_LOGGED_EVENTS);
    doc.session.updated_at = new Date().toISOString();
    await saveSession(cma, doc);
  }
  return out;
}

function filterEvents(c: C, events: Json[]): Json[] {
  const url = new URL(c.req.url);
  const types = [...url.searchParams.getAll("types"), ...url.searchParams.getAll("types[]")].flatMap((t) => t.split(","));
  let out = types.length > 0 ? events.filter((e) => types.includes(e.type as string)) : events;
  const bounds: Array<[string, (t: number, b: number) => boolean]> = [
    ["created_at[gt]", (t, b) => t > b],
    ["created_at[gte]", (t, b) => t >= b],
    ["created_at[lt]", (t, b) => t < b],
    ["created_at[lte]", (t, b) => t <= b],
  ];
  for (const [name, cmp] of bounds) {
    const v = url.searchParams.get(name);
    if (v) {
      const b = Date.parse(v);
      if (Number.isFinite(b)) out = out.filter((e) => cmp(Date.parse(e.processed_at as string), b));
    }
  }
  return c.req.query("order") === "desc" ? [...out].reverse() : out;
}

function offsetPage<T>(items: T[], page: string | undefined, limit: number): { data: T[]; next_page: string | null } {
  const offset = page && /^o\d{1,7}$/.test(page) ? Number(page.slice(1)) : 0;
  const data = items.slice(offset, offset + limit);
  return { data, next_page: offset + limit < items.length ? `o${offset + limit}` : null };
}

async function allSessionEvents(cma: Cma, doc: SessionDoc): Promise<Json[]> {
  // Runs first, then history: a run that reads as finished already has its messages persisted.
  const state = await readSessionState(cma, doc);
  const { messages } = await readHistory(cma, doc);
  return buildSessionEvents({
    history: messages,
    runs: state.runs,
    pending: state.pending,
    logged: doc.logged,
    agent: doc.session.agent as Json,
    sessionId: doc.session.id as string,
  });
}

// ---- Live stream ----

const encoder = new TextEncoder();
/** Ping cadence (SSE comment-level keepalive the SDK ignores). */
const STREAM_PING_MS = 15_000;
/** Safety re-read while the session is idle and the agent's event socket is up: only a missed frame needs it. */
const STREAM_IDLE_POLL_MS = 30_000;
/** Re-read while a run is active, or while the event socket is down (also the reconnect cadence). */
const STREAM_ACTIVE_POLL_MS = 5_000;
/** A second read this long after a wake, for writes that land just after the event that woke us. */
const STREAM_SETTLE_MS = 600;
/** Reads never come closer together than this, however many frames arrive. */
const STREAM_MIN_GAP_MS = 250;
/** Agent events that can change what the session's event list shows. Deltas are not among them. */
const LIVE_TRIGGERS = new Set([
  "run_queued", "run_started", "run_resumed", "run_completed", "run_failed", "run_cancelled",
  "input_required", "input_resolved", "tool_call_start", "tool_call_end", "context_compacted", "output_graded",
]);

/**
 * Live `GET /v1/sessions/:id/events/stream`: new events only, as SSE (`event: <type>`).
 *
 * The stream subscribes to the agent's own event WebSocket (the same hibernatable socket `/v2/agents/:id/events`
 * bridges) and rebuilds the session's events only when a frame says something changed: a run, tool or input event.
 * Each rebuild reads the history written since the last one (a cursor), the run list and the pending inputs: one
 * TenantDO and three AgentDO reads, coalesced to at most one per 250 ms plus one settle read 600 ms after a wake.
 * The agent socket carries the deltas, but Managed Agents events are whole messages built from persisted history,
 * so the socket is used to wake the stream, not as the event source. A safety re-read covers a frame lost in
 * transit: every 30 s while the session is idle, every 5 s while a run is active or the socket is down.
 */
async function streamSession(c: C, cma: Cma, doc: SessionDoc): Promise<Response> {
  const sessionId = doc.session.id as string;
  const stub = getAgentStub(cma.env, doc.camelAgentId);
  const sinceMs = Date.now();
  const [initialState, startTail] = await Promise.all([readSessionState(cma, doc), historyTail(cma, doc)]);
  // What already happened is not replayed: seed with every event derivable now without new history (including a
  // model request already in flight).
  const seen = new Set(
    buildSessionEvents({
      history: [],
      runs: initialState.runs,
      pending: initialState.pending,
      logged: doc.logged,
      agent: doc.session.agent as Json,
      sessionId,
      sinceMs: 0,
      tail: startTail,
    }).map((e) => e.id as string),
  );
  let tail = startTail;
  let cursor = startTail?.seq ?? 0;
  let active = isActive(initialState);

  const { readable, writable } = new TransformStream<Uint8Array, Uint8Array>();
  const writer = writable.getWriter();
  let ended = false;
  let wake: (() => void) | null = null;
  let dirty = false;
  let settleAt = 0;
  const signal = c.req.raw.signal;
  let socket: WebSocket | null = null;
  let lastConnectAttempt = 0;

  const connect = async () => {
    lastConnectAttempt = Date.now();
    try {
      const up = await stub.fetch("https://agent.internal/ws", { headers: { Upgrade: "websocket" } });
      const ws = up.status === 101 ? up.webSocket : null;
      if (!ws) return;
      ws.addEventListener("message", ({ data }) => {
        try {
          const frame = JSON.parse(String(data)) as { type?: string; event?: { type?: string } };
          if (frame.type === "event" && LIVE_TRIGGERS.has(frame.event?.type ?? "")) {
            dirty = true;
            wake?.();
          }
        } catch {
          // ignore malformed frames
        }
      });
      ws.addEventListener("close", () => {
        if (socket === ws) socket = null;
      });
      ws.accept();
      socket = ws;
    } catch {
      socket = null;
    }
  };
  const finish = () => {
    if (ended) return;
    ended = true;
    wake?.();
    try {
      socket?.close(1000, "stream closed");
    } catch {
      // already closed
    }
    void writer.close().catch(() => {});
  };
  signal.addEventListener("abort", finish);
  void writer.closed.catch(finish);
  await connect();

  const write = (chunk: string) => writer.write(encoder.encode(chunk));
  const refresh = async (): Promise<boolean> => {
    const fresh = (await cma.tenant.compatGet(NS_SESSION, sessionId)) as SessionDoc | null;
    if (!fresh) {
      const ev = { id: `sevt_d_${sessionId}`, processed_at: new Date().toISOString(), type: "session.deleted" };
      await write(`event: session.deleted\ndata: ${JSON.stringify(ev)}\n\n`);
      return false;
    }
    const [state, history] = await Promise.all([readSessionState(cma, fresh), readHistory(cma, fresh, cursor)]);
    active = isActive(state);
    cursor = history.maxSeq;
    const events = buildSessionEvents({
      history: history.messages,
      runs: state.runs,
      pending: state.pending,
      logged: fresh.logged,
      agent: fresh.session.agent as Json,
      sessionId,
      sinceMs,
      tail,
    });
    tail = advanceTail(tail, history.messages);
    for (const ev of events) {
      const id = ev.id as string;
      if (seen.has(id)) continue;
      seen.add(id);
      await write(`event: ${String(ev.type)}\ndata: ${JSON.stringify(ev)}\n\n`);
    }
    return true;
  };

  const loop = async () => {
    await write(": connected\n\n");
    let lastPing = Date.now();
    let lastRead = 0;
    while (!ended) {
      const now = Date.now();
      const pollMs = active || !socket ? STREAM_ACTIVE_POLL_MS : STREAM_IDLE_POLL_MS;
      let due = lastRead + pollMs;
      if (settleAt) due = Math.min(due, settleAt);
      if (dirty) due = Math.min(due, lastRead + STREAM_MIN_GAP_MS);
      const waitMs = Math.max(0, Math.min(due, lastPing + STREAM_PING_MS) - now);
      if (waitMs > 0) {
        await new Promise<void>((resolve) => {
          const t = setTimeout(resolve, waitMs);
          wake = () => {
            clearTimeout(t);
            resolve();
          };
        });
        wake = null;
      }
      if (ended) break;
      const t = Date.now();
      if (t - lastPing >= STREAM_PING_MS) {
        lastPing = t;
        await write(`event: ping\ndata: {"type":"ping"}\n\n`);
      }
      const wasDirty = dirty;
      const readDue = t >= lastRead + pollMs || (settleAt && t >= settleAt) || (dirty && t >= lastRead + STREAM_MIN_GAP_MS);
      if (!readDue) continue;
      dirty = false;
      settleAt = wasDirty ? t + STREAM_SETTLE_MS : 0;
      lastRead = t;
      if (!(await refresh())) break;
      if (!socket && t - lastConnectAttempt >= STREAM_ACTIVE_POLL_MS) await connect();
    }
    finish();
  };
  loop().catch((err) => {
    if (ended) return;
    void toErrorResponse(err)
      .json()
      .then((body) => write(`event: error\ndata: ${JSON.stringify(body)}\n\n`))
      .catch(() => {})
      .finally(finish);
  });
  return new Response(readable, {
    headers: {
      "content-type": "text/event-stream; charset=utf-8",
      "cache-control": "no-cache",
      connection: "keep-alive",
    },
  });
}

// ---- App ----

export function createAnthropicCompatApp(internal: InternalFetch): Hono<{ Bindings: Env }> {
  const app = new Hono<{ Bindings: Env }>();
  type Handler = (c: C, cma: Cma) => Promise<Response>;
  const route = (scope: string | readonly string[], handler: Handler) => async (c: C) => {
    try {
      const cma = await cmaContext(c, internal);
      try {
        assertTenantScope(cma.auth, scope);
      } catch {
        throw new CompatError(403, "permission_error", `This API key lacks the ${Array.isArray(scope) ? scope.join(" or ") : scope} scope`);
      }
      return await handler(c, cma);
    } catch (err) {
      return toErrorResponse(err);
    }
  };
  const READ = "agent:read";
  const RUN = ["agent:run"];
  const WRITE = "agent:admin";
  const IMPORT = "*";
  const unsupported = (what: string) => () => toErrorResponse(notSupported(what));

  // Agents
  app.post("/v1/agents", route(WRITE, async (c, cma) => {
    const body = await readJson(c);
    const now = new Date().toISOString();
    const agent = { ...buildAgent(cma.env, body, null), id: newId("agent"), version: 1, created_at: now, updated_at: now, archived_at: null };
    await putAgent(cma, agent);
    return c.json(redactAgentForRead(agent));
  }));
  app.get("/v1/agents", route(READ, async (c, cma) => {
    const limit = limitParam(c, 20, 100);
    const includeArchived = boolParam(c, "include_archived");
    const data: Json[] = [];
    let after = pageParam(c);
    // Archived agents are filtered after the page read, so keep reading until the page is full.
    for (let i = 0; i < 20 && data.length < limit; i++) {
      const page = await cma.tenant.compatList(NS_AGENT, { limit: limit - data.length, after, order: "desc" });
      for (const d of page.docs) if (includeArchived || !(d.agent as Json).archived_at) data.push(redactAgentForRead(d.agent as Json));
      after = page.next ?? undefined;
      if (!page.next) break;
    }
    return c.json({ data, next_page: data.length >= limit ? (after ?? null) : null });
  }));
  app.get("/v1/agents/:id", route(READ, async (c, cma) => {
    const doc = await loadAgent(cma, pid(c, "Agent"));
    const v = c.req.query("version");
    return c.json(redactAgentForRead(await resolveAgentVersion(cma, doc, v === undefined ? undefined : Number(v))));
  }));
  app.post("/v1/agents/:id", route(WRITE, async (c, cma) => {
    const doc = await loadAgent(cma, pid(c, "Agent"));
    const body = await readJson(c);
    if (doc.agent.archived_at) throw invalid("Archived agents cannot be updated");
    if (body.version !== undefined && body.version !== doc.agent.version) {
      throw new CompatError(409, "invalid_request_error", `Agent is at version ${String(doc.agent.version)}, not ${String(body.version)}`);
    }
    const next = buildAgent(cma.env, body, doc.agent);
    if (!agentChanged(next, doc.agent)) return c.json(redactAgentForRead(doc.agent));
    const now = new Date().toISOString();
    const agent = { ...next, id: doc.agent.id, version: (doc.agent.version as number) + 1, created_at: doc.agent.created_at, updated_at: now, archived_at: null };
    await putAgent(cma, agent);
    return c.json(redactAgentForRead(agent));
  }));
  app.post("/v1/agents/:id/archive", route(WRITE, async (c, cma) => {
    const doc = await loadAgent(cma, pid(c, "Agent"));
    if (!doc.agent.archived_at) {
      doc.agent = { ...doc.agent, archived_at: new Date().toISOString() };
      await cma.tenant.compatPut(NS_AGENT, doc.agent.id as string, doc);
    }
    return c.json(redactAgentForRead(doc.agent));
  }));
  app.get("/v1/agents/:id/versions", route(READ, async (c, cma) => {
    const doc = await loadAgent(cma, pid(c, "Agent"));
    const page = await cma.tenant.compatList(NS_AGENT_VERSION, {
      parent: doc.agent.id as string,
      limit: limitParam(c, 20, 100),
      after: pageParam(c),
      order: "desc",
    });
    return c.json({ data: page.docs.map((v) => redactAgentForRead(v)), next_page: page.next });
  }));

  // Environments
  app.post("/v1/environments", route(WRITE, async (c, cma) => {
    const body = await readJson(c);
    if (typeof body.name !== "string" || !body.name.trim() || body.name.length > 256) throw invalid("name is required (1-256 characters)");
    if (body.description !== undefined && body.description !== null && typeof body.description !== "string") throw invalid("description: expected a string");
    const now = new Date().toISOString();
    const environment = {
      id: newId("env"),
      archived_at: null,
      config: normalizeEnvConfig(body.config),
      created_at: now,
      description: (body.description as string | null | undefined) ?? null,
      metadata: normalizeMetadata(body.metadata),
      name: body.name,
      scope: body.scope === "account" ? "account" : "organization",
      type: "environment",
      updated_at: now,
    };
    await cma.tenant.compatPut(NS_ENV, environment.id, { environment });
    return envResponse(c, environment);
  }));
  app.get("/v1/environments", route(READ, async (c, cma) => {
    const limit = limitParam(c, 20, 100);
    const includeArchived = boolParam(c, "include_archived");
    const page = await cma.tenant.compatList(NS_ENV, { limit, after: pageParam(c), order: "desc" });
    const data = page.docs.map((d) => d.environment as Json).filter((e) => includeArchived || !e.archived_at);
    return c.json({ data, next_page: page.next });
  }));
  app.get("/v1/environments/:id", route(READ, async (c, cma) => envResponse(c, await loadEnv(cma, pid(c, "Environment")))));
  app.post("/v1/environments/:id", route(WRITE, async (c, cma) => {
    const env = await loadEnv(cma, pid(c, "Environment"));
    const body = await readJson(c);
    if (env.archived_at) throw invalid("Archived environments cannot be updated");
    const next: Json = { ...env, updated_at: new Date().toISOString() };
    if (typeof body.name === "string" && body.name.trim() && body.name.length <= 256) next.name = body.name;
    if (body.description !== undefined) next.description = typeof body.description === "string" ? body.description : null;
    if (body.config !== undefined && body.config !== null) next.config = normalizeEnvConfig(body.config);
    if (body.metadata !== undefined) next.metadata = normalizeMetadata(body.metadata, env.metadata as Record<string, string>);
    await cma.tenant.compatPut(NS_ENV, env.id as string, { environment: next });
    return envResponse(c, next);
  }));
  app.delete("/v1/environments/:id", route(WRITE, async (c, cma) => {
    const id = pid(c, "Environment");
    if (!(await cma.tenant.compatDelete(NS_ENV, id))) throw notFound("Environment", id);
    return c.json({ id, type: "environment_deleted" });
  }));
  app.post("/v1/environments/:id/archive", route(WRITE, async (c, cma) => {
    const env = await loadEnv(cma, pid(c, "Environment"));
    const next = env.archived_at ? env : { ...env, archived_at: new Date().toISOString() };
    await cma.tenant.compatPut(NS_ENV, env.id as string, { environment: next });
    return envResponse(c, next);
  }));
  app.all("/v1/environments/:id/work/*", unsupported("self-hosted environment work queues"));
  app.all("/v1/environments/:id/work", unsupported("self-hosted environment work queues"));

  // Sessions
  app.post("/v1/sessions", route(WRITE, async (c, cma) => {
    const body = await readJson(c);
    const ref = body.agent;
    let agentId: string;
    let version: unknown;
    let overrides: Json | null = null;
    if (typeof ref === "string") agentId = ref;
    else if (ref && typeof ref === "object" && typeof (ref as Json).id === "string") {
      const r = ref as Json;
      agentId = r.id as string;
      version = r.version;
      if (r.type === "agent_with_overrides") overrides = r;
      else if (r.type !== "agent") throw invalid("agent.type must be 'agent' or 'agent_with_overrides'");
    } else throw invalid("agent is required");
    if (!ID_RE.test(agentId)) throw notFound("Agent", agentId);
    if (typeof body.environment_id !== "string" || !ID_RE.test(body.environment_id)) throw invalid("environment_id is required");
    if (Array.isArray(body.resources) && body.resources.length > 0) {
      throw notSupported("session resources (files, GitHub repositories, memory stores); use camelRun repos via /v2/repos");
    }
    if (Array.isArray(body.vault_ids) && body.vault_ids.length > 0) {
      throw notSupported("vaults; set MCP credentials with camelRun MCP headers or `auth: runtime` on /v2 agents");
    }
    if (body.deployment_id !== undefined && body.deployment_id !== null) throw notSupported("deployments");
    if (body.title !== undefined && body.title !== null && (typeof body.title !== "string" || body.title.length > 1000)) {
      throw invalid("title must be a string of at most 1000 characters");
    }
    const timing = new ServerTiming();
    // Independent reads, each a TenantDO round trip: fetch them together, then report errors in the old order
    // (the agent's before the environment's).
    const [agentRes, envRes, routeRes] = await Promise.allSettled([
      loadAgent(cma, agentId),
      loadEnv(cma, body.environment_id),
      modelRoute(cma),
    ]);
    timing.mark("load");
    const agentDoc = settled(agentRes);
    if (agentDoc.agent.archived_at) throw invalid(`Agent '${agentId}' is archived`);
    const env = settled(envRes);
    if (env.archived_at) throw invalid(`Environment '${String(env.id)}' is archived`);
    let agent = await resolveAgentVersion(cma, agentDoc, version);
    if (overrides) {
      const patch: Json = {};
      for (const k of ["mcp_servers", "model", "skills", "system", "tools"]) if (overrides[k] !== undefined) patch[k] = overrides[k];
      agent = { ...buildAgent(cma.env, patch, agent), id: agent.id, version: agent.version };
    }
    const snapshot = sessionAgentSnapshot(agent);
    budgetToUsd(body.budget); // validates
    const id = newId("sesn");
    const camelKey = `cma_${id}`;
    const config = camelConfigFor(snapshot, { model: settled(routeRes) });
    const created = await v2<{ id: string }>(cma, "PUT", `/v2/agents/${encodeURIComponent(camelKey)}`, config);
    timing.mark("agent");
    // A session's first message usually follows at once: start booting its workspace VM now, so a container cold start
    // (2–12 s) overlaps the client's round trips and the first model call instead of the first bash command.
    if (config.builtins?.includes("bash")) {
      cma.exec.waitUntil(
        getAgentStub(cma.env, created.id).prewarmWorkspace().catch((err: unknown) => {
          console.warn(JSON.stringify({
            event: "cma_session_prewarm_failed",
            sessionId: id,
            error: err instanceof Error ? err.message.slice(0, 300) : String(err).slice(0, 300),
          }));
        }),
      );
    }
    const now = new Date().toISOString();
    const doc: SessionDoc = {
      session: {
        id,
        agent: snapshot,
        archived_at: null,
        budget: body.budget ?? null,
        created_at: now,
        environment_id: env.id,
        metadata: normalizeMetadata(body.metadata),
        title: (body.title as string | null | undefined) ?? null,
        updated_at: now,
        vault_ids: [],
      },
      camelKey,
      camelAgentId: created.id,
      logged: [],
    };
    await saveSession(cma, doc);
    timing.mark("save");
    const hasInitialEvents = Array.isArray(body.initial_events) && body.initial_events.length > 0;
    if (hasInitialEvents) {
      await sendEvents(cma, doc, body.initial_events as Json[]);
      timing.mark("events");
    }
    // The agent was created by this request; without initial events it has no runs and no inputs to read back.
    const state: SessionState = hasInitialEvents ? await readSessionState(cma, doc) : { runs: [], pending: [], activeRunId: null };
    if (hasInitialEvents) timing.mark("state");
    return c.json(renderSession(doc, state), 200, { "Server-Timing": timing.header() });
  }));
  app.get("/v1/sessions", route(READ, async (c, cma) => {
    const limit = limitParam(c, 20, 100);
    const includeArchived = boolParam(c, "include_archived");
    const agentId = c.req.query("agent_id");
    const order = c.req.query("order") === "asc" ? "asc" : "desc";
    const page = await cma.tenant.compatList(NS_SESSION, { limit, after: pageParam(c), order, ...(agentId ? { parent: agentId } : {}) });
    const docs = (page.docs as SessionDoc[]).filter((d) => includeArchived || !d.session.archived_at);
    const sessions = await Promise.all(docs.map(async (d) => renderSession(d, await readSessionState(cma, d))));
    const url = new URL(c.req.url);
    const statuses = [...url.searchParams.getAll("statuses"), ...url.searchParams.getAll("statuses[]")].flatMap((s) => s.split(","));
    const data = statuses.length > 0 ? sessions.filter((s) => statuses.includes(s.status as string)) : sessions;
    return c.json({ data, next_page: page.next, prev_page: null });
  }));
  app.get("/v1/sessions/:id", route(READ, async (c, cma) => {
    const doc = await loadSession(cma, pid(c, "Session"));
    return c.json(renderSession(doc, await readSessionState(cma, doc)));
  }));
  app.post("/v1/sessions/:id", route(WRITE, async (c, cma) => {
    const doc = await loadSession(cma, pid(c, "Session"));
    const body = await readJson(c);
    if (body.agent !== undefined) throw notSupported("updating a session's agent (create a new session or agent version)");
    if (Array.isArray(body.vault_ids) && body.vault_ids.length > 0) throw notSupported("vaults");
    if (body.title !== undefined) {
      if (body.title !== null && (typeof body.title !== "string" || body.title.length > 1000)) throw invalid("title must be a string of at most 1000 characters");
      doc.session.title = body.title ?? null;
    }
    if (body.metadata !== undefined) doc.session.metadata = normalizeMetadata(body.metadata, doc.session.metadata as Record<string, string>);
    if (body.budget !== undefined) {
      if (body.budget !== null && !doc.session.budget) throw invalid("A budget cannot be added to a session created without one");
      budgetToUsd(body.budget); // validates; applied to each later run
      doc.session.budget = body.budget;
    }
    doc.session.updated_at = new Date().toISOString();
    await saveSession(cma, doc);
    return c.json(renderSession(doc, await readSessionState(cma, doc)));
  }));
  app.delete("/v1/sessions/:id", route(WRITE, async (c, cma) => {
    const doc = await loadSession(cma, pid(c, "Session"));
    await v2(cma, "DELETE", `/v2/agents/${encodeURIComponent(doc.camelKey)}`).catch((err: unknown) => {
      if ((err as CompatError).status !== 404) throw err;
    });
    await cma.tenant.compatDelete(NS_SESSION, doc.session.id as string);
    return c.json({ id: doc.session.id, type: "session_deleted" });
  }));
  app.post("/v1/sessions/:id/archive", route(WRITE, async (c, cma) => {
    const doc = await loadSession(cma, pid(c, "Session"));
    if (!doc.session.archived_at) {
      doc.session.archived_at = new Date().toISOString();
      doc.session.updated_at = doc.session.archived_at;
      await saveSession(cma, doc);
    }
    return c.json(renderSession(doc, await readSessionState(cma, doc)));
  }));

  // Session events
  app.post("/v1/sessions/:id/events", route(RUN, async (c, cma) => {
    const doc = await loadSession(cma, pid(c, "Session"));
    if (doc.session.archived_at) throw invalid("Archived sessions do not accept events");
    const body = await readJson(c);
    return c.json({ data: await sendEvents(cma, doc, body.events) });
  }));
  app.get("/v1/sessions/:id/events", route(READ, async (c, cma) => {
    const doc = await loadSession(cma, pid(c, "Session"));
    const events = filterEvents(c, await allSessionEvents(cma, doc));
    return c.json(offsetPage(events, pageParam(c), limitParam(c, 100, 1000)));
  }));
  app.get("/v1/sessions/:id/events/stream", route(READ, async (c, cma) => {
    const doc = await loadSession(cma, pid(c, "Session"));
    return streamSession(c, cma, doc);
  }));
  app.all("/v1/sessions/:id/resources/*", unsupported("session resources"));
  app.all("/v1/sessions/:id/resources", unsupported("session resources"));
  app.all("/v1/sessions/:id/threads/*", unsupported("multi-agent session threads"));
  app.all("/v1/sessions/:id/threads", unsupported("multi-agent session threads"));

  // camelRun extension: copy agents, environments and sessions from Anthropic into this tenant.
  app.post("/v1/_camelrun/import", route(IMPORT, async (c, cma) => {
    const body = await readJson(c, MAX_IMPORT_BODY_BYTES);
    const assertMcpUrl = mcpUrlGuard(cma.env);
    const report = await importFromAnthropic(body, {
      putAgentVersions: async (agent, versions) => {
        for (const v of versions) {
          await cma.tenant.compatPut(NS_AGENT_VERSION, versionId(agent.id as string, v.version as number), v, agent.id as string);
        }
        await cma.tenant.compatPut(NS_AGENT_VERSION, versionId(agent.id as string, agent.version as number), agent, agent.id as string);
        await cma.tenant.compatPut(NS_AGENT, agent.id as string, { agent });
      },
      createEnvironment: async (environment) => {
        await cma.tenant.compatPut(NS_ENV, environment.id as string, {
          environment: {
            id: environment.id,
            archived_at: environment.archived_at ?? null,
            config: normalizeEnvConfigLenient(environment.config),
            created_at: environment.created_at ?? new Date().toISOString(),
            description: typeof environment.description === "string" ? environment.description : null,
            metadata: normalizeMetadata(environment.metadata ?? {}),
            name: typeof environment.name === "string" ? environment.name : String(environment.id),
            scope: environment.scope === "account" ? "account" : "organization",
            type: "environment",
            updated_at: environment.updated_at ?? new Date().toISOString(),
          },
        });
      },
      createSession: async (session, messages) => {
        const camelKey = `cma_${session.id as string}`;
        const config = camelConfigFor(session.agent as Json, { model: await modelRoute(cma) });
        const created = await v2<{ id: string }>(cma, "PUT", `/v2/agents/${encodeURIComponent(camelKey)}`, config);
        if (messages.length > 0) {
          await v2(cma, "POST", `/v2/agents/${encodeURIComponent(camelKey)}/import-history`, { messages });
        }
        await saveSession(cma, { session, camelKey, camelAgentId: created.id, logged: [] });
      },
      exists: async (kind, id) => Boolean(await cma.tenant.compatGet(kind === "agent" ? NS_AGENT : kind === "environment" ? NS_ENV : NS_SESSION, id)),
    }, { origin: anthropicApiOrigin(cma.env), assertMcpUrl });
    return c.json(report);
  }));

  app.all("/v1/vaults", unsupported("vaults"));
  app.all("/v1/vaults/*", unsupported("vaults"));
  app.all("/v1/memory_stores", unsupported("memory stores (camelRun agents keep /workspace/MEMORY.md via dreaming)"));
  app.all("/v1/memory_stores/*", unsupported("memory stores"));
  app.all("/v1/files", unsupported("the Files API (use /v2/repos)"));
  app.all("/v1/files/*", unsupported("the Files API (use /v2/repos)"));
  app.all("/v1/skills", unsupported("the Skills API (use PUT /v2/skills/:slug; reference skills as type 'custom')"));
  app.all("/v1/skills/*", unsupported("the Skills API (use /v2/skills)"));
  app.all("/v1/deployments", unsupported("deployments"));
  app.all("/v1/deployments/*", unsupported("deployments"));
  app.all("/v1/deployment_runs", unsupported("deployment runs"));
  app.all("/v1/deployment_runs/*", unsupported("deployment runs"));
  app.all("*", (c) => errorResponse(404, "not_found_error", `Route not found: ${c.req.method} ${c.req.path.slice(0, 200)}`));
  return app;
}
