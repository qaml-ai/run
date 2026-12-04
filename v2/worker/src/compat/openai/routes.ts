/**
 * OpenAI Agents API compatibility layer (beta `agents=v1`), mounted at `/openai/v1/*`.
 *
 * Point the official SDK at camelRun and keep the rest of the code:
 *   new OpenAI({ baseURL: "https://run.camelai.com/openai/v1", apiKey: process.env.CAMELRUN_API_KEY })
 *   OpenAI(base_url="https://run.camelai.com/openai/v1", api_key=os.environ["CAMELRUN_API_KEY"])
 *
 * Coverage and mapping: v2/docs/compat/openai-agents.md. Writes that start or change work go through the worker's own
 * `/v2` routes (`internal`), so admission, billing, concurrency slots and validation stay in one place. Reads use the
 * Durable Object stubs of the tenant's own objects. Nothing returned here includes MCP credentials.
 */
import type { AgentDeletionStatus } from "../../agent-deletion.ts";
import { Buffer } from "node:buffer";
import * as Cause from "effect/Cause";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";
import { HttpRouter, HttpServerRequest, HttpServerResponse } from "effect/http";
import { domainFailure } from "../../api/support.ts";
import { isDomainError, toApiError } from "../../effect/errors.ts";
import { getAgentStub } from "../../agent-do.ts";
import { MAX_PARKED_RESULT_BYTES } from "../../pi/custom-tool-parks.ts";
import { CamelFsClient } from "../../camelfs.ts";
import { modelImageInput } from "../../pi/models.ts";
import { Auth } from "../../auth.ts";
import { mintTenantApiKey, openSecret, randomId, sealSecret, vaultSecret } from "../../crypto.ts";
import { computeNextScheduleDue, validateCronExpression, validateScheduleTimeZone } from "../../schedules.ts";
import { getTenantStub } from "../../tenant-do.ts";
import { isMissingRpcMethod } from "../../tenant-rpc.ts";
import { durableTask, durableTaskId } from "../../lib/durable-task.ts";
import { ApiError, extractApiError, type AgentUpsertInput, type Env, type RunFile, type RunRecord } from "../../types.ts";
import { attachImagesEffect, checkImage, fetchImageUrl, MAX_IMAGE_BYTES, type StoredImage } from "../anthropic/content.ts";
import { CompatError, runCompat } from "../anthropic/errors.ts";
import { ensureSandboxEnvironment, sandboxEnvironmentStatus } from "../../camelfs/environments.ts";
import type { SandboxEnvStatus } from "../../lib/sandbox-env.ts";
import { vmSizesSupported } from "../../lib/vm-size.ts";
import type { DirectHandlers } from "../anthropic/routes.ts";
import { errorHttpResponse, invalid, notFound, OpenAICompatError, typeForStatus, unsupported } from "./errors.ts";
import { deleteFileEffect, fileContentEffect, loadFileEffect, MAX_FILE_BYTES, NS_FILE, parseExpiresAfter, parseFilename, parsePurpose, putFileEffect, readFileBytesEffect, tooLarge, USABLE_PURPOSES, type OpenAIFileDoc } from "./files.ts";
import { importFromOpenAIEffect } from "./importer.ts";
import { expandEnvironmentTemplateEffect, registerTemplateEffectRoutes } from "./templates.ts";
import { combineSessionVaults, environmentVaultIds, registerVaultRoutes, sessionVaultIds, vaultBindingChanged, vaultEnvChangedEffect, withVaultEnv, withVaultOAuthRefs, withVaultSecrets, type SessionVaults } from "./vaults.ts";
import { assertEgressSecretsStored, egressSecretsKey, type EgressSecretBinding } from "../../lib/egress-secrets.ts";
import {
  applyConfig,
  buildTrace,
  camelAgentBody,
  camelModel,
  environmentNetworkPolicy,
  environmentSandbox,
  defaultConfig,
  environmentInfo,
  ItemBuilder,
  nowSec,
  normalizeHostedEnvironment,
  normalizeMetadata,
  pageOf,
  parseEnvironmentFile,
  parseEnvironmentFiles,
  parseInput,
  renderSubagent,
  requiredActions,
  requireModel,
  sumUsage,
  toolNameSets,
  turnAliases,
  parseToolOutput,
  toolOutputImagePath,
  turnFromHistory,
  turnFromRun,
  UPLOAD_PATH_PREFIX,
  UPLOAD_REF,
  type AgentConfigShape,
  type ChildAgentRow,
  type EnvironmentFilePut,
  type EnvironmentResource,
  type HistoryMessage,
  type InputImage,
  type Json,
  type McpSecrets,
  type TraceChild,
} from "./mapping.ts";
import { sessionEventStreamEffect, type StreamOptions, type StreamState } from "./stream.ts";

import {
  addRoute, AGENT_ID_RE, compatWebHandler, decodeJsonObject, deleteSessionAgent, facadeContext, getDoc, internalJson, limitQuery,
  listIds, putDoc, readAgentHistory, readAgentState, refillSpare, requestWithBearer, routeParams, ServerTiming, SPARE_ID, strictBearer,
  type FacadeContext, type InternalFetch, type TenantStub,
} from "../http.ts";
import { isCompatId, isNonEmptyString, isNumber, isObject, isString, stringOrNull } from "../schema.ts";

export type { InternalFetch } from "../http.ts";

const NS_AGENT = "oai.agent";
const NS_SESSION = "oai.session";
const NS_ENV = "oai.environment";
const NS_AUTOMATION = "oai.automation";
const NS_INVOCATION = "oai.automation_invocation";
/** `<environment id>:<session id>`, parent the environment id: which sessions run in an environment (environment files). */
const NS_ENV_SESSION = "oai.env_session";
const MAX_BODY_BYTES = 4 * 1024 * 1024;

const isName = Schema.is(Schema.String.check(Schema.isMaxLength(256)));
const isAutomationName = Schema.is(Schema.String.check(Schema.isMaxLength(256), Schema.makeFilter((name) => !!name.trim())));
const isAutomationInstructions = Schema.is(Schema.String.check(Schema.isMaxLength(100_000), Schema.makeFilter((text) => !!text.trim())));
const isSpendLimit = Schema.is(Schema.Finite.check(Schema.isBetween({ minimum: 0, maximum: 1_000_000 })));
const isInteger = Schema.is(Schema.Number.check(Schema.makeFilter(Number.isInteger)));
const isBoolean = Schema.is(Schema.Boolean);

// OpenAI list cursors name the last document of the previous page.
const docList = async (
  ctx: Ctx,
  namespace: string,
  opts: { parent?: string | null; after?: string | null; limit?: number; order?: "asc" | "desc" },
): Promise<{ docs: Array<Record<string, unknown>>; hasMore: boolean }> => {
  const page = await ctx.tenant.compatList(namespace, {
    parent: opts.parent ?? null,
    afterId: opts.after ?? null,
    limit: opts.limit ?? 20,
    order: opts.order ?? "desc",
  });
  return { docs: page.docs, hasMore: page.next !== null };
};
const MAX_EVENTS_PER_POST = 16;
const STREAM_MAX_MS = 30 * 60_000;
const MAX_ARTIFACT_BYTES = 25 * 1024 * 1024;

export type Ctx = FacadeContext;

class OpenAIRequestScope extends Context.Service<OpenAIRequestScope, { env: Env; exec: ExecutionContext }>()(
  "camelrun/OpenAIRequestScope",
) {}

export interface OpenAIRequest {
  env: Env;
  exec: ExecutionContext;
  request: Request;
  url: URL;
  http: HttpServerRequest.HttpServerRequest;
  params: Readonly<Record<string, string | undefined>>;
}

type HttpResponse = HttpServerResponse.HttpServerResponse;
type Method = "GET" | "POST" | "DELETE" | "*";
type Handler = (ctx: Ctx, c: OpenAIRequest) => Effect.Effect<HttpResponse, unknown>;
export type OpenAIRoute = (method: Method, path: HttpRouter.PathInput, handler: Handler) => void;

const json = (data: unknown, status = 200) => HttpServerResponse.jsonUnsafe(data, { status });
const incorrectApiKey = () =>
  new OpenAICompatError(401, "authentication_error", "Incorrect API key provided. Use a camelRun API key.", "invalid_api_key");

function compatFailure(cause: unknown) {
  if (cause instanceof OpenAICompatError) return cause;
  return domainFailure(cause);
}

function compatCall<A>(run: () => A | PromiseLike<A>) {
  return Effect.tryPromise({ try: async () => run(), catch: compatFailure });
}

function webResponse(response: Response): HttpResponse {
  return HttpServerResponse.raw(response.body, {
    status: response.status,
    statusText: response.statusText,
    headers: response.headers,
  });
}

function unwrapDefect(error: unknown) {
  return isDomainError(error) && error._tag === "InternalDefectError" && error.code === "internal_error" && error.legacyStatus === undefined
    ? error.cause
    : error;
}

function renderFailure(cause: Cause.Cause<unknown>): HttpResponse {
  const error = Cause.squash(cause);
  return errorHttpResponse(unwrapDefect(error));
}

// ---- Documents ----

export interface AgentDoc extends Json {
  id: string;
  name: string | null;
  metadata: Record<string, string>;
  config: AgentConfigShape;
  sealed: string | null;
  version: number;
  versions: Array<{ version: number; updated_at: number; config: AgentConfigShape }>;
  created_at: number;
  updated_at: number;
}

export interface SessionDoc extends Json {
  id: string;
  created_at: number;
  agent_id: string;
  agent_name: string | null;
  config: AgentConfigShape;
  sealed: string | null;
  environment: EnvironmentResource | { type: "none" };
  metadata: Record<string, string>;
  spend_limit: number | null;
  review: string;
  prompt_cache_options: Json | null;
  camel: { agentId: string; key: string };
  last_active_at: number;
  /** Costs of turns that ended, by run id (camelRun keeps a record of the last 64 runs; this keeps the sum). */
  costs: Record<string, number>;
  /** Recent `Idempotency-Key`s of tool results (the first one wins). */
  seen_keys: Array<[string, number]>;
  imported?: boolean;
  /** Steering messages by run id → the turn they joined (kept past camelRun's 64-run window; at most 200). */
  steered?: Record<string, string>;
  /** `vault_ids` and what the session's MCP tools are bound to (no secret): `compat/openai/vaults.ts`. */
  vaults?: SessionVaults;
}

// ---- Context and helpers ----

const context = Effect.fn("OpenAICompat.authenticate")(function*(c: OpenAIRequest, internal: InternalFetch) {
  const token = strictBearer(c.request);
  if (!token) {
    return yield* Effect.fail(new OpenAICompatError(401, "authentication_error", "You didn't provide an API key. Send a camelRun API key as `Authorization: Bearer cr_live_...`.", "invalid_api_key"));
  }
  // Only the bearer travels on: an X-Admin-Key or X-Tenant-Id sent to the facade is ignored.
  const authService = yield* Auth;
  const auth = yield* authService.authenticate(c.env, requestWithBearer(c.request, token)).pipe(
    Effect.mapError(incorrectApiKey),
  );
  if (auth.kind === "agent") {
    return yield* Effect.fail(new OpenAICompatError(403, "permission_error", "Use a tenant API key (cr_live_...); agent tokens cannot use the Agents API.", "insufficient_permissions"));
  }
  yield* authService.assertTenantScope(auth);
  return facadeContext(c, auth, token, internal);
});

export function v2<T = Json>(ctx: Ctx, method: string, path: string, body?: unknown): Promise<T> {
  return internalJson(ctx, method, path, body, (status, error) =>
    new OpenAICompatError(status, typeForStatus(status), error?.message ?? `camelRun returned ${status}`, error?.code ?? null));
}

const readBodyEffect = Effect.fn("OpenAICompat.readBody")(function*(c: OpenAIRequest, maxBytes = MAX_BODY_BYTES) {
  const tooLarge = () => new OpenAICompatError(413, "invalid_request_error", "Request body is too large.", "request_too_large");
  if (Number(c.request.headers.get("content-length") ?? 0) > maxBytes) return yield* Effect.fail(tooLarge());
  const text = yield* c.http.text.pipe(Effect.mapError((error) => domainFailure(error.cause ?? error)));
  if (text.length > maxBytes) return yield* Effect.fail(tooLarge());
  if (!text.trim()) return {};
  return yield* decodeJsonObject(text,
    () => invalid("We could not parse the JSON body of your request."),
    () => invalid("The request body must be a JSON object."));
});

function listQuery(c: OpenAIRequest): { after: string | null; limit: number; order: "asc" | "desc" } {
  return paginationParams(c.url.searchParams, 20, 100);
}

function paginationParams(params: URLSearchParams, fallback: number, max: number) {
  const limit = limitQuery(params.get("limit"), fallback, max, () => invalid(`\`limit\` must be an integer from 1 to ${max}.`, "limit"));
  const order = params.get("order") ?? "desc";
  if (order !== "asc" && order !== "desc") throw invalid("`order` must be asc or desc.", "order");
  return { after: params.get("after") || null, limit, order } as const;
}

function listOf(data: Json[], hasMore: boolean): Json {
  return {
    object: "list",
    data,
    ...listIds(data),
    has_more: hasMore,
  };
}

async function sealSecrets(ctx: Ctx, secrets: McpSecrets): Promise<string | null> {
  if (Object.keys(secrets).length === 0) return null;
  return sealSecret(JSON.stringify(secrets), vaultSecret(ctx.env));
}

async function openSecrets(ctx: Ctx, sealed: string | null): Promise<McpSecrets> {
  if (!sealed) return {};
  return JSON.parse(await openSecret(sealed, vaultSecret(ctx.env))) as McpSecrets;
}

// ---- Agents ----

export function renderAgent(doc: AgentDoc): Json {
  return {
    id: doc.id,
    object: "agent",
    created_at: nowSec(doc.created_at),
    updated_at: nowSec(doc.updated_at),
    name: doc.name,
    metadata: doc.metadata,
    ...doc.config,
  };
}

async function loadAgent(ctx: Ctx, id: string): Promise<AgentDoc> {
  const doc = await getDoc<AgentDoc>(ctx, NS_AGENT, id);
  if (!doc) throw notFound("agent", id);
  return doc;
}

function param(c: OpenAIRequest, name: string): string {
  const v = c.params[name];
  if (!v) throw invalid(`Missing path parameter ${name}.`);
  return v;
}

const RESERVED_AGENT_IDS = new Set(["sessions", "environments", "automations"]);

function agentParam(c: OpenAIRequest): string {
  const id = c.params.id ?? "";
  if (RESERVED_AGENT_IDS.has(id) || !isCompatId(id)) throw notFound("agent", id);
  return id;
}

function agentName(raw: unknown): string | null {
  if (raw === undefined || raw === null) return null;
  if (!isName(raw)) throw invalid("`name` must be a string of at most 256 characters.", "name");
  return raw;
}

export async function createAgentDoc(ctx: Ctx, body: Json, opts?: { id?: string; createdAtMs?: number }): Promise<{ doc: AgentDoc; written: boolean }> {
  const model = requireModel(body.model);
  const { config, secrets } = applyConfig(body, defaultConfig(model), {}, ctx.env);
  const now = Date.now();
  const doc: AgentDoc = {
    id: opts?.id ?? randomId("agent", 12),
    name: agentName(body.name),
    metadata: normalizeMetadata(body.metadata),
    config,
    sealed: await sealSecrets(ctx, secrets),
    version: 1,
    versions: [],
    created_at: opts?.createdAtMs ?? now,
    updated_at: opts?.createdAtMs ?? now,
  };
  const res = await putDoc(ctx, NS_AGENT, doc.id, doc, { ifAbsent: true, createdAt: doc.created_at });
  return { doc, written: res.written };
}

// ---- Environments ----

/**
 * `prefetched`: the `environment_id` document, already read (`compatAuthorize`); undefined reads it here. `vaults`
 * receives a stored environment's `vault_ids`.
 */
async function resolveEnvironment(
  ctx: Ctx,
  raw: unknown,
  param: string,
  prefetched?: Record<string, unknown> | null,
  vaults?: { ids: string[] },
): Promise<EnvironmentResource | { type: "none" }> {
  if (!isObject(raw)) throw invalid("`environment` is required: { type: 'none' } or { type: 'openai_hosted', ... }.", param);
  const env = raw;
  if (env.type === "none") return { type: "none" };
  if (env.type === "self_hosted") throw unsupported("self_hosted environments (camelRun runs tools in its own sandbox)", `${param}.type`);
  if (env.type !== "openai_hosted") throw invalid("`environment.type` must be none or openai_hosted.", `${param}.type`);
  if (isString(env.environment_id)) {
    if (Array.isArray(env.files) && env.files.length > 0) {
      throw unsupported("`files` alongside `environment_id` (pass inline files in an inline environment)", `${param}.files`);
    }
    const stored = prefetched !== undefined ? prefetched : await getDoc(ctx, NS_ENV, env.environment_id);
    if (!stored) throw notFound("environment", env.environment_id);
    if (vaults && Array.isArray(stored.vault_ids)) vaults.ids = stored.vault_ids as string[];
    return withContainerSize(ctx, stored.environment as EnvironmentResource, param);
  }
  return withContainerSize(ctx, normalizeHostedEnvironment(env, randomId("env", 12), param, { allowFiles: true }), param);
}

/**
 * The session's `container_size`: the tier asked for, which becomes the session agent's `sandbox.instanceType`
 * (`OPENAI_CONTAINER_INSTANCE_TYPES`: small → standard-2, medium → standard-3, large → standard-4). Omitted, the session
 * runs at camelRun's default (`standard-2`, 1 vCPU and 6 GiB): not OpenAI's default (`medium`), so it is reported as
 * `null` ("unknown or outside the public tiers", as OpenAI's type allows). A deployment that cannot size VMs
 * (`CAMELFS_VM_SIZES` off: a local or self-hosted daemon) refuses a tier with a 400, never runs it at another size.
 */
function withContainerSize(ctx: Ctx, env: EnvironmentResource, param: string): EnvironmentResource {
  if (env.type !== "openai_hosted") return env;
  const asked = (env.container_size as string | null | undefined) ?? null;
  if (asked && !vmSizesSupported(ctx.env)) {
    throw unsupported("`container_size` on this camelRun deployment (it needs Cloudflare Containers with CAMELFS_VM_SIZES=on)", `${param}.container_size`);
  }
  return { ...env, container_size: asked };
}

/** The inline `environment.files` of a session create body, ready to write (none for `environment_id` or `none`). */
function environmentFilePuts(body: Json): EnvironmentFilePut[] {
  const env = body.environment as Json | undefined;
  if (!env || env.type !== "openai_hosted" || isString(env.environment_id)) return [];
  return parseEnvironmentFiles(env.files, "environment.files").puts;
}

/** At most this many bytes of uploaded files (`file_id`) are copied into one session's environment. */
const MAX_ENVIRONMENT_FILE_ID_BYTES = 128 * 1024 * 1024;
/** One workspace commit holds at most this much base64 (a file larger than it is a commit of its own). */
const MAX_COMMIT_BASE64 = 8 * 1024 * 1024;

/**
 * Checks the `file_id` environment files of a new session before it exists (each file is the tenant's own, not
 * expired, within the total) and fills in their `size_bytes`. A missing file is OpenAI's 404, naming the file.
 */
async function resolveEnvironmentFileIds(ctx: Ctx, environment: SessionDoc["environment"], puts: EnvironmentFilePut[]): Promise<void> {
  const byPath = new Map(puts.map((p) => [p.path, p]));
  const files = environment.type === "openai_hosted" ? ((environment as EnvironmentResource).files as Json[]) : [];
  let total = 0;
  for (const [i, f] of files.entries()) {
    if (f.type !== "file_id") continue;
    const put = byPath.get(String(f.path).slice("/workspace/".length));
    if (!put || !("fileId" in put)) continue;
    let doc: OpenAIFileDoc;
    try {
      doc = await Effect.runPromise(loadFileEffect(ctx.tenant, put.fileId));
    } catch (err) {
      if (err instanceof OpenAICompatError && err.status === 404) {
        throw new OpenAICompatError(404, "invalid_request_error", err.message, "not_found", `environment.files[${i}].file_id`);
      }
      throw err;
    }
    const size = Number(doc.file.bytes) || 0;
    total += size;
    if (total > MAX_ENVIRONMENT_FILE_ID_BYTES) {
      throw invalid(`The environment's uploaded files exceed ${MAX_ENVIRONMENT_FILE_ID_BYTES} bytes in total.`, `environment.files[${i}].file_id`);
    }
    f.size_bytes = size;
  }
}

/**
 * Writes a new session's environment files into its workspace (the root of its camelRun repository, which the sandbox
 * mounts at `/workspace`) on the workspace branch, before its first turn starts: inline files and uploaded files
 * (`file_id`, read from the Files API storage), in commits of at most `MAX_COMMIT_BASE64`.
 */
async function writeEnvironmentFiles(
  ctx: Ctx,
  doc: SessionDoc,
  puts: EnvironmentFilePut[],
  fileIdParam: (i: number) => string = (i) => `environment.files[${i}].file_id`,
): Promise<void> {
  if (puts.length === 0) return;
  const stub = stubOf(ctx, doc);
  const repo = await stub.ensureAgentRepository();
  const cfs = new CamelFsClient(ctx.env, ctx.auth.tenantId);
  let batch: Array<{ path: string; base64: string }> = [];
  let batchBytes = 0;
  let commit: string | null = null;
  const flush = async () => {
    if (batch.length === 0) return;
    const out = await cfs.write(repo.lineage, {
      ref: repo.branch,
      holder: doc.camel.agentId,
      author: "openai-compat",
      message: `environment.files (${batch.length}) for session ${doc.id}`,
      puts: batch,
    });
    commit = out.commit;
    batch = [];
    batchBytes = 0;
  };
  for (const [i, put] of puts.entries()) {
    let base64: string;
    if ("fileId" in put) {
      const { bytes } = await Effect.runPromise(readFileBytesEffect(ctx.env, ctx.tenant, ctx.auth.tenantId, put.fileId, fileIdParam(i)));
      base64 = Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength).toString("base64");
    } else {
      base64 = put.base64;
    }
    if (batchBytes > 0 && batchBytes + base64.length > MAX_COMMIT_BASE64) await flush();
    batch.push({ path: put.path, base64 });
    batchBytes += base64.length;
  }
  await flush();
  if (commit) await ctx.tenant.updateRepoCommit(repo.repoId, commit).catch(() => {});
}

// ---- Environment files (`/agents/environments/{id}/files`) ----
//
// OpenAI's environment files API writes into, and lists, the live workspace of a session's execution environment. Here
// a session's environment is its camelRun agent's workspace (the root of its repository, mounted at `/workspace`), so
// the environment id resolves to the session that runs in it: `oai.env_session` documents (`<env>:<session>`, parent
// the environment) record that when a session is created; a session made before them is found by a scan, once.

/** An inline file is at most 5 MiB before base64, as at OpenAI (`data` holds at most 6,990,508 characters). */
const MAX_ENV_FILE_INLINE_BYTES = 5 * 1024 * 1024;
const MAX_ENV_FILE_INLINE_BASE64 = Math.ceil(MAX_ENV_FILE_INLINE_BYTES / 3) * 4;
/** The request body of `POST /agents/environments/{id}/files`: room for one 5 MiB inline file in base64. */
const MAX_ENV_FILE_BODY_BYTES = 8 * 1024 * 1024;
/** Sessions read at most by the scan that finds the session of an environment made before the index. */
const ENV_SESSION_SCAN_MAX = 2000;

/** Records that `doc` runs in its environment (a session with an `openai_hosted` environment). Best effort. */
async function indexSessionEnvironment(ctx: Ctx, doc: SessionDoc): Promise<void> {
  const envId = doc.environment.type === "openai_hosted" ? String((doc.environment as Json).id ?? "") : "";
  if (!envId) return;
  await putDoc(ctx, NS_ENV_SESSION, `${envId}:${doc.id}`, { environment_id: envId, session_id: doc.id }, { parent: envId, ifAbsent: true, createdAt: doc.created_at });
}

/** The sessions (at most `max`) that run in environment `envId`, oldest first. */
async function environmentSessions(ctx: Ctx, envId: string, max = 2, scanOld = true): Promise<SessionDoc[]> {
  const out: SessionDoc[] = [];
  const page = await docList(ctx, NS_ENV_SESSION, { parent: envId, limit: 50, order: "asc" });
  for (const entry of page.docs) {
    const session = await getDoc<SessionDoc>(ctx, NS_SESSION, String(entry.session_id));
    if (session && (session.environment as Json).id === envId) out.push(session);
    if (out.length >= max) return out;
  }
  if (page.docs.length > 0 || !scanOld) return out;
  // Nothing recorded: a session created before the index (or an imported one). Scan, and record what is found.
  let after: string | null = null;
  for (let read = 0; read < ENV_SESSION_SCAN_MAX; ) {
    const scan = await docList(ctx, NS_SESSION, { after, limit: 250, order: "asc" });
    for (const d of scan.docs) {
      const session = d as SessionDoc;
      if ((session.environment as Json | undefined)?.id === envId) {
        out.push(session);
        await indexSessionEnvironment(ctx, session).catch(() => {});
      }
    }
    read += scan.docs.length;
    if (!scan.hasMore || scan.docs.length === 0 || out.length >= max) break;
    after = String(scan.docs[scan.docs.length - 1]!.id);
  }
  return out.slice(0, max);
}

/**
 * The session whose live workspace is environment `envId`. A stored environment (`POST /agents/environments`) is a
 * configuration each session created from it copies (camelRun does not prewarm one sandbox per environment): its files
 * route works once exactly one session runs in it, and is a 400 before that or when several do. Unknown is a 404.
 */
async function liveEnvironmentSession(ctx: Ctx, envId: string): Promise<SessionDoc> {
  const sessions = await environmentSessions(ctx, envId);
  if (sessions.length === 1) return sessions[0]!;
  if (sessions.length > 1) {
    throw unsupported(
      `Environment files on environment '${envId}', which several sessions use (camelRun gives each session created from a stored environment its own workspace with the environment's id: upload with \`environment.files\` when creating the session, or create sessions with an inline \`environment\`, whose id is the session's own)`,
      "environment_id",
    );
  }
  if (await getDoc(ctx, NS_ENV, envId)) {
    throw unsupported(
      `Environment files on environment '${envId}' before a session uses it (camelRun does not prewarm a sandbox for a stored environment: create the session with \`environment_id\`, then upload to it)`,
      "environment_id",
    );
  }
  throw notFound("environment", envId);
}

/** A workspace path (`/workspace` or below), as a repo path ("" for the workspace itself). */
function workspaceDir(raw: string | undefined, param: string): string {
  if (raw === undefined || raw === "" || raw === "/workspace" || raw === "/workspace/") return "";
  if (!raw.startsWith("/workspace/")) throw invalid("`path` must be an absolute directory inside /workspace, such as /workspace/data.", param);
  const rel = raw.slice("/workspace/".length).replace(/\/+$/, "");
  if (rel.split("/").some((s) => s === "" || s === "." || s === ".." || /[\\\u0000-\u001f]/.test(s))) {
    throw invalid("`path` must be an absolute directory inside /workspace, without '.', '..', empty segments, backslashes or control characters.", param);
  }
  return rel;
}

/** Orders paths by their case-sensitive components, as OpenAI's list does. */
function comparePathComponents(a: string, b: string): number {
  const pa = a.split("/");
  const pb = b.split("/");
  for (let i = 0; i < Math.min(pa.length, pb.length); i++) {
    if (pa[i] !== pb[i]) return pa[i]! < pb[i]! ? -1 : 1;
  }
  return pa.length - pb.length;
}

/** Files the facade keeps in a workspace for itself, never shown as environment files. */
function hiddenWorkspacePath(rel: string): boolean {
  return rel === ".git" || rel.startsWith(".git/") || rel.startsWith(UPLOAD_PATH_PREFIX);
}

function envFileCursor(path: string): string {
  return Buffer.from(JSON.stringify({ p: path }), "utf8").toString("base64url");
}

function envFileCursorPath(raw: string): string {
  try {
    const parsed = JSON.parse(Buffer.from(raw, "base64url").toString("utf8")) as { p?: unknown };
    if (isString(parsed.p)) return parsed.p;
  } catch {}
  throw invalid("`page` is not a cursor this list returned.", "page");
}

/** `POST /agents/environments/{id}/files`: writes one file into the session's live workspace. */
async function createEnvironmentFile(ctx: Ctx, envId: string, body: Json): Promise<Json> {
  const { file, put } = parseEnvironmentFile({ ...body, type: body.type ?? (isString(body.file_id) ? "file_id" : "inline") }, null);
  if ("base64" in put && put.base64.length > MAX_ENV_FILE_INLINE_BASE64) {
    throw invalid(`An inline file is at most ${MAX_ENV_FILE_INLINE_BYTES} bytes before base64.`, "data");
  }
  const session = await liveEnvironmentSession(ctx, envId);
  let size = Number(file.size_bytes) || 0;
  if ("fileId" in put) {
    try {
      size = Number((await Effect.runPromise(loadFileEffect(ctx.tenant, put.fileId))).file.bytes) || 0;
    } catch (err) {
      if (err instanceof OpenAICompatError && err.status === 404) throw new OpenAICompatError(404, "invalid_request_error", err.message, "not_found", "file_id");
      throw err;
    }
  }
  // The write lands in the session's repository on its workspace branch, and in its running sandbox if one is up (the
  // session agent is the write's holder): the next turn sees it either way.
  await writeEnvironmentFiles(ctx, session, [put], () => "file_id");
  return { environment_id: envId, object: "agent.environment.file", path: String(file.path), size_bytes: size };
}

/** `GET /agents/environments/{id}/files`: the session's live workspace files, by path components, in token pages. */
async function listEnvironmentFiles(ctx: Ctx, envId: string, query: URLSearchParams): Promise<Json> {
  const rawLimit = query.get("limit");
  const limit = rawLimit === null || rawLimit === "" ? 20 : Number(rawLimit);
  if (!Number.isInteger(limit) || limit < 1 || limit > 100) throw invalid("`limit` must be an integer from 1 to 100.", "limit");
  const order = query.get("order") || "desc";
  if (order !== "asc" && order !== "desc") throw invalid("`order` must be asc or desc.", "order");
  const dir = workspaceDir(query.get("path") ?? undefined, "path");
  const page = query.get("page");
  const afterPath = page ? envFileCursorPath(page) : null;
  const session = await liveEnvironmentSession(ctx, envId);
  const repo = await stubOf(ctx, session).ensureAgentRepository();
  const cfs = new CamelFsClient(ctx.env, ctx.auth.tenantId);
  let entries: Array<{ path: string; type: string; size: number }> = [];
  try {
    entries = (await cfs.ls(repo.lineage, { at: repo.branch, path: dir, recursive: true })).entries;
  } catch (err) {
    // A directory that does not exist holds no files.
    if (extractApiError(err)?.status !== 404) throw err;
  }
  const sign = order === "asc" ? 1 : -1;
  const files = entries
    .filter((e) => e.type === "file" && !hiddenWorkspacePath(e.path) && (dir === "" || e.path.startsWith(`${dir}/`)))
    .sort((a, b) => sign * comparePathComponents(a.path, b.path))
    .filter((e) => afterPath === null || sign * comparePathComponents(e.path, afterPath) > 0);
  const data = files.slice(0, limit).map((e) => ({ environment_id: envId, object: "agent.environment.file", path: `/workspace/${e.path}`, size_bytes: e.size }));
  const hasMore = files.length > limit;
  return { object: "page", data, has_more: hasMore, next: hasMore ? envFileCursor(files[limit - 1]!.path) : null };
}

// ---- Image input ----

/**
 * A function result → the answer camelRun gives the model. Text stays text. `input_image` parts (data: or https URL,
 * or `file_id`) are read and checked as input images are; the answer is then `{ content }` with each image as a block
 * the model sees (the shape the Managed Agents facade answers with), and the images are kept on the session lineage's
 * upload ref so the `function_call_output` item shows them again.
 */
async function functionAnswer(ctx: Ctx, doc: SessionDoc, ev: Json, callId: string, param: string): Promise<unknown> {
  const parsed = parseToolOutput(ev, param);
  if ("answer" in parsed) return parsed.answer;
  const images = await readInputImages(ctx, camelModel(doc.config.model), parsed.images, param);
  const content: Json[] = [
    ...(parsed.text ? [{ type: "text", text: parsed.text }] : []),
    ...images.map((img) => ({ type: "image", data: Buffer.from(img.bytes.buffer, img.bytes.byteOffset, img.bytes.byteLength).toString("base64"), mimeType: img.mimeType })),
  ];
  const answer = { content, is_error: false };
  const size = JSON.stringify(answer).length;
  if (size > MAX_PARKED_RESULT_BYTES) {
    throw invalid(`A tool output with images is at most ${MAX_PARKED_RESULT_BYTES} bytes once encoded (this one is ${size}); send smaller images.`, param);
  }
  const repo = await stubOf(ctx, doc).ensureAgentRepository();
  await runCompat(attachImagesEffect(
    new CamelFsClient(ctx.env, ctx.auth.tenantId),
    repo,
    images.map((img, i) => ({ ...img, fileId: toolOutputImagePath(callId, i, img.mimeType).slice(UPLOAD_PATH_PREFIX.length).replace(/\.[a-z]+$/, "") })),
    doc.id,
    { ref: UPLOAD_REF, pathPrefix: UPLOAD_PATH_PREFIX, author: "openai-compat", message: `function_call_output images (${images.length}) for session ${doc.id}` },
  ));
  return answer;
}

/** An `input_image` CompatError (Anthropic's image checks) → this facade's 400. */
function imageError(err: unknown, param: string): never {
  if (err instanceof CompatError) throw invalid(err.message, param);
  throw err;
}

/**
 * Reads and checks each `input_image` before anything is stored, as the Managed Agents facade does: a data URL is
 * decoded, an https URL is fetched through the SSRF guard (15 s, at most 5 MB); the bytes must be a PNG, JPEG, GIF or
 * WebP whose header matches its declared type, intact, at most 5 MB. A model that takes no images is a 400 first.
 */
async function readInputImages(ctx: Ctx, model: string, images: InputImage[], param: string): Promise<StoredImage[]> {
  if (images.length === 0) return [];
  const providers = await ctx.tenant.listProviders().catch(() => []);
  const declared = Object.fromEntries(providers.map((p) => [p.provider, p.models]));
  const accepts = modelImageInput(model, ctx.env, declared);
  if (accepts === null) {
    throw invalid(`The session's model (${model}) is not in camelRun's catalog, so whether it takes images is unknown; declare it in your provider's \`models\` with its \`input\`.`, param);
  }
  if (!accepts) throw invalid(`The session's model (${model}) does not accept image input; send text, or use a model that takes images.`, param);
  const out: StoredImage[] = [];
  for (const [i, img] of images.entries()) {
    const where = `${param} image ${i}`;
    try {
      let bytes: Uint8Array;
      if (img.type === "base64") {
        if ((img.data.length * 3) / 4 > MAX_IMAGE_BYTES + 2) throw invalid(`${where}: image exceeds ${MAX_IMAGE_BYTES} bytes.`, param);
        bytes = new Uint8Array(Buffer.from(img.data, "base64"));
      } else if (img.type === "file") {
        // An uploaded file (`POST /files`): the tenant's own, not expired; its bytes are checked as any image's.
        bytes = (await Effect.runPromise(readFileBytesEffect(ctx.env, ctx.tenant, ctx.auth.tenantId, img.fileId, img.param))).bytes;
      } else {
        bytes = await fetchImageUrl(img.url, ctx.env);
      }
      out.push({ fileId: randomId("img", 10), bytes, mimeType: checkImage(bytes, img.type === "base64" ? img.mediaType : null, where) });
    } catch (err) {
      imageError(err, param);
    }
  }
  return out;
}

/** Writes checked images to the session lineage's upload ref (`UPLOAD_REF`; the workspace branch is untouched). */
async function attachInputImages(ctx: Ctx, doc: SessionDoc, images: StoredImage[]): Promise<RunFile[]> {
  if (images.length === 0) return [];
  const repo = await stubOf(ctx, doc).ensureAgentRepository();
  return runCompat(attachImagesEffect(new CamelFsClient(ctx.env, ctx.auth.tenantId), repo, images, doc.id, {
    ref: UPLOAD_REF,
    pathPrefix: UPLOAD_PATH_PREFIX,
    author: "openai-compat",
    message: `input_image (${images.length}) for session ${doc.id}`,
  }));
}

/**
 * Adds `content.imageUrls` to user messages that carried `input_image`s: each upload read back from the lineage at its
 * commit, as the data URL the items show (OpenAI's items return `image_url`, which may be a data URL).
 */
async function withImageUrls(ctx: Ctx, doc: SessionDoc, messages: HistoryMessage[]): Promise<HistoryMessage[]> {
  const cfs = new CamelFsClient(ctx.env, ctx.auth.tenantId);
  let lineage: string | null = null;
  for (const m of messages) {
    if (m.role === "tool" && m.content.toolCallId && (m.content.toolImages?.length ?? 0) > 0 && !m.content.isError) {
      // A function output's images, stored by `agent.session.input.tool_result` (`toolOutputImagePath`).
      lineage ??= (await stubOf(ctx, doc).ensureAgentRepository()).lineage;
      const urls: string[] = [];
      for (const [i, img] of m.content.toolImages!.entries()) {
        const type = img.contentType ?? "application/octet-stream";
        const read = await cfs.read(lineage, { at: UPLOAD_REF, path: toolOutputImagePath(m.content.toolCallId, i, type) }).catch(() => null);
        if (read?.base64) urls.push(`data:${type};base64,${read.base64}`);
      }
      if (urls.length > 0) m.content = { ...m.content, toolImageUrls: urls };
      continue;
    }
    if (m.role !== "user") continue;
    const files = (m.content.files ?? []) as Array<{ path?: string; commit?: string; contentType?: string; lineage?: string; size?: number }>;
    const uploads = files.filter((f) => isString(f.path) && f.path.startsWith(UPLOAD_PATH_PREFIX) && f.lineage && f.commit);
    if (uploads.length === 0) continue;
    const urls: Record<string, string> = {};
    for (const f of uploads) {
      const read = await cfs.read(f.lineage!, { at: f.commit!, path: f.path!, ...(isNumber(f.size) ? { limit: f.size + 1 } : {}) });
      const b64 = read.base64 ?? (read.content !== null ? Buffer.from(read.content, "utf8").toString("base64") : null);
      if (b64) urls[f.path!] = `data:${f.contentType ?? "application/octet-stream"};base64,${b64}`;
    }
    m.content = { ...m.content, imageUrls: urls };
  }
  return messages;
}

/**
 * The build state of an environment's packages and setup commands (null: it has none, or none for this image yet).
 * `start` begins the build (and retries a failed one).
 */
async function environmentBuild(ctx: Ctx, env: EnvironmentResource, opts: { start?: boolean } = {}): Promise<SandboxEnvStatus | null> {
  const sandbox = environmentSandbox(env);
  if (!sandbox) return null;
  const network = environmentNetworkPolicy(env);
  return opts.start
    ? ensureSandboxEnvironment(ctx.env, ctx.auth.tenantId, sandbox, network, { retry: true })
    : sandboxEnvironmentStatus(ctx.env, ctx.auth.tenantId, sandbox, network);
}

// ---- Sessions ----

async function loadSession(ctx: Ctx, id: string): Promise<SessionDoc> {
  const doc = await getDoc<SessionDoc>(ctx, NS_SESSION, id);
  if (!doc) throw notFound("session", id);
  return doc;
}

async function saveSession(ctx: Ctx, doc: SessionDoc): Promise<void> {
  await putDoc(ctx, NS_SESSION, doc.id, doc, { parent: doc.agent_id, createdAt: doc.created_at });
}

function stubOf(ctx: Ctx, doc: SessionDoc) {
  return getAgentStub(ctx.env, doc.camel.agentId);
}

export function readState(ctx: Ctx, doc: SessionDoc): Promise<StreamState> {
  return readAgentState(stubOf(ctx, doc));
}

function consumedUsd(doc: SessionDoc, runs: RunRecord[]): number {
  const costs = { ...doc.costs };
  for (const r of runs) costs[r.id] = r.usage?.costUsd ?? 0;
  return Object.values(costs).reduce((a, b) => a + b, 0);
}

function busy(state: StreamState): boolean {
  return Boolean(state.activeRunId) || state.runs.some((r) => r.status === "running" || r.status === "queued");
}

export function renderSession(doc: SessionDoc, state: StreamState): Json {
  const actions = requiredActions(state.pending);
  const consumed = consumedUsd(doc, state.runs);
  let status = "idle";
  if (actions.length > 0) status = "requires_action";
  else if (busy(state)) status = "in_progress";
  else if (doc.spend_limit !== null && consumed >= doc.spend_limit) status = "budget_reached";
  const lastRun = state.runs.reduce((m, r) => Math.max(m, r.endedAt ?? r.startedAt), 0);
  return {
    id: doc.id,
    object: "agent.session",
    agent: {
      id: doc.agent_id,
      name: doc.agent_name,
      ...doc.config,
    },
    created_at: nowSec(doc.created_at),
    environment: doc.environment,
    error: null,
    last_active_at: nowSec(Math.max(doc.last_active_at, lastRun)),
    metadata: doc.metadata,
    required_actions: actions,
    spend_control: { consumed: Number(consumed.toFixed(6)), limit: doc.spend_limit },
    status,
    usage: sumUsage(state.runs),
    vault_ids: doc.vaults?.ids ?? [],
    review: doc.review,
    prompt_cache_options: doc.prompt_cache_options,
  };
}

/**
 * Records the cost of ended turns, so `spend_control.consumed` survives camelRun's 64-run window. `doc` can be a copy
 * read long ago (an open event stream holds one for up to 30 minutes), so the costs are merged by run id into the
 * session as TenantDO holds it now, and only `costs` changes: a spend-limit, metadata or tool-result update made since
 * stays. A cost already recorded is never counted again.
 */
async function settleCosts(ctx: Ctx, doc: SessionDoc, state: StreamState): Promise<void> {
  const ended = state.runs.filter((r) => r.status === "completed" || r.status === "failed" || r.status === "cancelled");
  if (!ended.some((r) => doc.costs[r.id] === undefined)) return;
  try {
    const current = await getDoc<SessionDoc>(ctx, NS_SESSION, doc.id);
    // A session deleted meanwhile stays deleted.
    if (!current) return;
    let changed = false;
    for (const r of ended) {
      if (current.costs[r.id] === undefined) {
        current.costs[r.id] = r.usage?.costUsd ?? 0;
        changed = true;
      }
    }
    if (changed) await saveSession(ctx, current);
    // The caller's copy learns the costs too, so what it renders next counts them.
    doc.costs = { ...current.costs };
  } catch (err) {
    // Not fatal to a read: the next read settles again (the runs are still in the window).
    console.warn(JSON.stringify({ event: "oai_settle_costs_failed", sessionId: doc.id, error: err instanceof Error ? err.message.slice(0, 300) : String(err).slice(0, 300) }));
  }
}

async function pushSessionAgent(ctx: Ctx, doc: SessionDoc, created: boolean, strictVaults = true): Promise<{ id: string }> {
  const secrets = await withVaultSecrets(ctx, doc, await openSecrets(ctx, doc.sealed), strictVaults);
  const body = withVaultOAuthRefs(camelAgentBody(doc.config, secrets, doc.environment as EnvironmentResource), doc.vaults);
  const res = await v2<{ id: string; created: boolean }>(ctx, "PUT", `/v2/agents/${encodeURIComponent(doc.camel.key)}`, body);
  if (created && !res.created) {
    throw new OpenAICompatError(409, "conflict_error", `Session '${doc.id}' already exists.`, "session_exists");
  }
  await syncAgentEgressSecrets(ctx, doc, res.id, strictVaults);
  return res;
}

/**
 * The session agent's `egressSecrets` (`environment_variable` credentials) set to what its vaults hold now, keeping
 * the placeholders of credentials it already had. Confirmed stored, as a sandbox policy is (a rollout).
 */
async function syncAgentEgressSecrets(ctx: Ctx, doc: SessionDoc, agentId: string, strict: boolean): Promise<void> {
  const stub = getAgentStub(ctx.env, agentId);
  const current = await stub.getState();
  const want = await withVaultEnv(ctx, doc, current.egressSecrets ?? [], strict);
  if (egressSecretsKey(want) === egressSecretsKey(current.egressSecrets)) return;
  const res = await stub.initAgent({ id: agentId, tenantId: ctx.auth.tenantId, key: doc.camel.key, egressSecrets: want });
  assertEgressSecretsStored(want, res.config.egressSecrets);
}

export async function readAllHistory(ctx: Ctx, doc: SessionDoc): Promise<HistoryMessage[]> {
  return (await readAgentHistory(stubOf(ctx, doc))) as HistoryMessage[];
}

/** The item builder of a session: its function and MCP names, its root agent id, whether it delegates, its steers. */
function itemBuilder(doc: SessionDoc, aliases: Map<string, string> = new Map()): ItemBuilder {
  const { functionNames, mcpLabels } = toolNameSets(doc.config.tools);
  return new ItemBuilder(functionNames, mcpLabels, {
    rootAgentId: doc.agent_id,
    delegation: doc.config.multi_agent.enabled,
    turnOf: (id) => aliases.get(id) ?? id,
  });
}

async function sessionItems(ctx: Ctx, doc: SessionDoc, known?: StreamState): Promise<{ items: Json[]; history: HistoryMessage[] }> {
  const [raw, state] = await Promise.all([readAllHistory(ctx, doc), known ? Promise.resolve(known) : readState(ctx, doc)]);
  const history = await withImageUrls(ctx, doc, raw);
  const builder = itemBuilder(doc, turnAliases(state.runs, doc.steered));
  for (const m of history) builder.add(m);
  return { items: builder.items.map((b) => b.item), history };
}

async function sessionTurns(ctx: Ctx, doc: SessionDoc): Promise<Json[]> {
  const [state, history] = await Promise.all([readState(ctx, doc), readAllHistory(ctx, doc)]);
  return turnsOf(doc.id, doc.agent_id, state.runs, history, null, turnAliases(state.runs, doc.steered));
}

/**
 * Turns from history and run records (`subagentId`: a subagent's own turns, named by it). A steer (`aliases`) joins
 * its turn; it is not a turn of its own.
 */
function turnsOf(
  sessionId: string,
  agentId: string,
  runs: RunRecord[],
  history: HistoryMessage[],
  subagentId: string | null,
  aliases: Map<string, string>,
): Json[] {
  const byId = new Map<string, Json>();
  const spans = new Map<string, { first: number; last: number }>();
  for (const m of history) {
    if (!m.runId) continue;
    const turnId = aliases.get(m.runId) ?? m.runId;
    const s = spans.get(turnId) ?? { first: m.createdAt, last: m.createdAt };
    s.first = Math.min(s.first, m.createdAt);
    s.last = Math.max(s.last, m.createdAt);
    spans.set(turnId, s);
  }
  for (const [id, s] of spans) byId.set(id, turnFromHistory(id, sessionId, agentId, s.first, s.last, subagentId));
  for (const r of runs) if (!aliases.has(r.id)) byId.set(r.id, turnFromRun(r, sessionId, agentId, subagentId));
  return [...byId.values()].sort((a, b) => Number(a.created_at) - Number(b.created_at) || String(a.id).localeCompare(String(b.id)));
}

async function startTurn(
  ctx: Ctx,
  doc: SessionDoc,
  state: StreamState,
  prompt: string,
  idempotencyKey: string | undefined,
  files: RunFile[] = [],
): Promise<RunRecord> {
  const consumed = consumedUsd(doc, state.runs);
  if (doc.spend_limit !== null && consumed >= doc.spend_limit) {
    throw invalid(`The session has reached its spend limit (${doc.spend_limit}).`, "spend_control", "session_budget_exceeded");
  }
  // A message sent during an active turn steers that turn, also while the turn waits for function results: it joins
  // the parked turn (never supersedes it) and the model reads it after the tool results, in the same turn.
  const parked = state.pending.length > 0 ? state.pending[0]!.runId : null;
  if (parked) {
    const support = await stubOf(ctx, doc).parkedSteerSupport().catch(() => null);
    if (!support || !(support.version >= 1)) {
      throw new OpenAICompatError(
        503,
        "server_error",
        "The session's agent runs code from before steering a turn that waits for function results (a rollout is in progress); nothing was sent. Retry shortly.",
        "steer_unsupported",
      );
    }
  }
  const steer = parked !== null || busy(state);
  const format = doc.config.text.format;
  const body: Json = {
    prompt,
    wait: false,
    whileRunning: steer ? "steer" : "queue",
    ...(parked ? { supersedeInputs: false } : {}),
    ...(idempotencyKey ? { idempotencyKey } : {}),
    ...(files.length > 0 ? { files } : {}),
    ...(!steer && format.type === "json_schema" ? { outputSchema: format.schema } : {}),
    ...(!steer && doc.spend_limit !== null ? { spendLimitUsd: Math.max(0, doc.spend_limit - consumed) } : {}),
  };
  const run = await v2<RunRecord>(ctx, "POST", `/v2/agents/${doc.camel.agentId}/runs`, body);
  if (parked && run.batchedInto !== parked) {
    // Not expected once the agent confirmed support; never leave it as a second turn without saying so.
    throw new OpenAICompatError(500, "server_error", `The steering message did not join turn ${parked}.`, "steer_not_applied");
  }
  if (run.batchedInto) {
    doc.steered = Object.fromEntries([...Object.entries(doc.steered ?? {}), [run.id, run.batchedInto]].slice(-200));
  }
  doc.last_active_at = Date.now();
  return run;
}

/** The parameters `POST /agents/sessions/{id}` takes (OpenAI's update reference). */
const SESSION_UPDATE_PARAMS = new Set(["access_programs", "agent", "metadata", "prompt_cache_options", "review", "spend_control", "vault_ids"]);
const SESSION_AGENT_PARAMS = new Set(["model", "reasoning", "service_tier", "tools"]);

/** OpenAI's error for a parameter a request does not take: `unknown_parameter`, naming it. */
function rejectUnknownParams(body: Json, allowed: ReadonlySet<string>, prefix = ""): void {
  for (const k of Object.keys(body)) {
    if (!allowed.has(k)) throw invalid(`Unknown parameter: '${prefix}${k}'.`, `${prefix}${k}`, "unknown_parameter");
  }
}

function parseEnvironmentAndAgent(body: Json) {
  if (body.review !== undefined && body.review !== "none") throw unsupported("review 'auto_review'", "review");
}

function spendLimitOf(raw: unknown): number | null {
  if (raw === undefined || raw === null) return null;
  const limit = (raw as Json).limit;
  if (limit === null || limit === undefined) return null;
  if (!isSpendLimit(limit)) {
    throw invalid("`spend_control.limit` must be a non-negative number (USD) or null.", "spend_control.limit");
  }
  return limit;
}

/** What `buildSessionDoc` can take already read (`compatAuthorize`); an absent field is read here. */
interface SessionPrefetch {
  agent?: Record<string, unknown> | null;
  environment?: Record<string, unknown> | null;
}

/** A new session's document and its MCP secrets (opened), validated; nothing is written. */
async function buildSessionDoc(
  ctx: Ctx,
  body: Json,
  opts?: { id?: string; createdAtMs?: number; imported?: boolean; agentId?: string; agentName?: string | null },
  prefetched: SessionPrefetch = {},
): Promise<{ doc: SessionDoc; secrets: McpSecrets; egressSecrets: EgressSecretBinding[] | null }> {
  parseEnvironmentAndAgent(body);
  // `environment_template_id`: the template's configuration, the request's fields over it. In place, so the files
  // written into the workspace (`environmentFilePuts`) are the expanded ones.
  body.environment = await Effect.runPromise(expandEnvironmentTemplateEffect(ctx, body.environment, "environment").pipe(
    Effect.mapError((error) => {
      const cause = unwrapDefect(error);
      return cause === error && isDomainError(error) ? toApiError(error) : cause;
    }),
  ));
  const envVaults = { ids: [] as string[] };
  const environment = await resolveEnvironment(ctx, body.environment, "environment", prefetched.environment, envVaults);
  let base: AgentConfigShape;
  let baseSecrets: McpSecrets = {};
  let agentId: string;
  let agentNameValue: string | null = null;
  if (opts?.agentId) {
    // An imported session keeps the id of the OpenAI agent it was created from; its config is its own copy.
    const inline = (body.agent ?? {}) as Json;
    base = defaultConfig(requireModel(inline.model, "agent.model"));
    agentId = opts.agentId;
    agentNameValue = opts.agentName ?? null;
  } else if (body.agent_id !== undefined) {
    if (!isString(body.agent_id)) throw invalid("`agent_id` must be a string.", "agent_id");
    const stored = prefetched.agent !== undefined ? prefetched.agent : await getDoc(ctx, NS_AGENT, body.agent_id);
    if (!stored) throw notFound("agent", body.agent_id);
    const agent = stored as AgentDoc;
    base = agent.config;
    baseSecrets = await openSecrets(ctx, agent.sealed);
    agentId = agent.id;
    agentNameValue = agent.name;
  } else {
    const inline = body.agent as Json | undefined;
    if (!inline || typeof inline !== "object") throw invalid("Pass `agent_id` or an inline `agent` with a `model`.", "agent");
    base = defaultConfig(requireModel(inline.model, "agent.model"));
    agentId = randomId("agent", 12);
  }
  let config = base;
  let secrets = baseSecrets;
  if (body.agent !== undefined && body.agent !== null) {
    if (!isObject(body.agent)) throw invalid("`agent` must be an object.", "agent");
    const applied = applyConfig(body.agent as Json, base, baseSecrets, ctx.env, "agent.");
    config = applied.config;
    secrets = applied.secrets;
  }
  // A stored agent saved before its model was retired: the session is refused (model_retired, with the
  // replacement) before it exists, not created to fail on its first turn.
  requireModel(config.model, body.agent_id !== undefined ? "agent_id" : "agent.model");
  const id = opts?.id ?? randomId("sess", 12);
  const now = opts?.createdAtMs ?? Date.now();
  const doc: SessionDoc = {
    id,
    created_at: now,
    agent_id: agentId,
    agent_name: agentNameValue,
    config,
    sealed: await sealSecrets(ctx, secrets),
    environment,
    metadata: normalizeMetadata(body.metadata),
    spend_limit: spendLimitOf(body.spend_control),
    review: "none",
    prompt_cache_options: (body.prompt_cache_options as Json | null | undefined) ?? null,
    camel: { agentId: "", key: `oai_${id}` },
    last_active_at: now,
    costs: {},
    seen_keys: [],
    ...(opts?.imported ? { imported: true } : {}),
  };
  // Vault credentials join the MCP credentials sent to the agent; the document keeps only the vault ids and binding.
  // A stored environment's vaults come first, then the session's own.
  const vaults = await combineSessionVaults(ctx, envVaults.ids, await sessionVaultIds(ctx, body.vault_ids), true);
  if (vaults) doc.vaults = vaults;
  const mcp = await withVaultSecrets(ctx, doc, secrets, true);
  // `environment_variable` credentials: placeholders in the sandbox, substituted by the egress gateway.
  return { doc, secrets: mcp, egressSecrets: await withVaultEnv(ctx, doc, [], true) };
}

/** Creates a session the slow way (the importer): its own reads, `PUT /v2/agents/:key`, then the document. */
export async function createSessionDoc(
  ctx: Ctx,
  body: Json,
  opts?: { id?: string; createdAtMs?: number; imported?: boolean; agentId?: string; agentName?: string | null },
): Promise<SessionDoc> {
  const { doc } = await buildSessionDoc(ctx, body, opts);
  if (await getDoc(ctx, NS_SESSION, doc.id)) {
    throw new OpenAICompatError(409, "conflict_error", `Session '${doc.id}' already exists.`, "session_exists");
  }
  const agent = await pushSessionAgent(ctx, doc, true);
  doc.camel.agentId = agent.id;
  await saveSession(ctx, doc);
  return doc;
}

function streamDeps(ctx: Ctx, doc: SessionDoc) {
  const stub = stubOf(ctx, doc);
  return {
    sessionId: doc.id,
    facadeAgentId: doc.agent_id,
    newBuilder: (turnOf: (runId: string) => string) => {
      const { functionNames, mcpLabels } = toolNameSets(doc.config.tools);
      return new ItemBuilder(functionNames, mcpLabels, { rootAgentId: doc.agent_id, delegation: doc.config.multi_agent.enabled, turnOf });
    },
    connect: async () => {
      const res = await stub.fetch("https://agent.internal/ws", { headers: { Upgrade: "websocket" } });
      return res.status === 101 ? (res.webSocket ?? null) : null;
    },
    readState: () => readState(ctx, doc),
    steered: doc.steered ?? {},
    readHistory: async (opts: { after?: number; before?: number; limit: number }) => {
      const res = await stub.getHistory(opts);
      return { messages: await withImageUrls(ctx, doc, res.messages as unknown as HistoryMessage[]) };
    },
    renderSession: (state: StreamState) => renderSession(doc, state),
    settle: (state: StreamState) => settleCosts(ctx, doc, state),
    // The children the session agent delegates to, as subagents with their own turns (only its own `children` table).
    subagents: doc.config.multi_agent.enabled
      ? {
          list: () => childRows(ctx, doc),
          open: (row: ChildAgentRow) => {
            const child = getAgentStub(ctx.env, row.childAgentId);
            return {
              connect: async () => {
                const res = await child.fetch("https://agent.internal/ws", { headers: { Upgrade: "websocket" } });
                return res.status === 101 ? (res.webSocket ?? null) : null;
              },
              readRuns: async () => (await child.getRunState()).runs as RunRecord[],
              readHistory: async (opts: { after?: number; before?: number; limit: number }) => ({
                messages: (await child.getHistory(opts)).messages as unknown as HistoryMessage[],
              }),
            };
          },
          render: (row: ChildAgentRow, first: { text: string; at: number }) => renderSubagent(row, doc.id, doc.agent_id, first),
        }
      : undefined,
  };
}

// ---- Artifacts (immutable snapshots of /workspace/outputs at the end of each turn) ----
//
// OpenAI publishes the files under `/workspace/outputs` as immutable artifacts when a turn completes; a later turn that
// changes a file publishes a new artifact and the earlier one keeps its bytes. Here a turn's artifacts are the files
// under the workspace's `outputs/` that the turn changed, read at the commit the turn ended at. They are published
// once per turn, on the first artifact request after the turn ends, as documents (`oai.artifact`, parent the session)
// that hold that commit: an artifact id is bound to (turn, path, content hash) and always downloads those bytes.
// Files outside `outputs/` are never artifacts.

const NS_ARTIFACT = "oai.artifact";
/** One marker per published turn (`<session>:<turn>`), so a turn is published once and a deleted artifact stays deleted. */
const NS_ARTIFACT_TURN = "oai.artifact_turn";
const OUTPUTS_DIR = "outputs";
const TERMINAL_RUN = new Set(["completed", "failed", "cancelled"]);
const MAX_ARTIFACTS_PER_TURN = 500;

interface ArtifactDoc extends Json {
  artifact: Json;
  source: { repoId: string; commit: string; path: string; hash: string };
}

async function artifactId(sessionId: string, turnId: string, path: string, hash: string): Promise<string> {
  const digest = new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(`${sessionId}\n${turnId}\n${path}\n${hash}`)));
  return `artifact_${[...digest].map((b) => b.toString(16).padStart(2, "0")).join("")}`;
}

async function sessionRepo(ctx: Ctx, doc: SessionDoc): Promise<string> {
  const repo = await v2<{ repoId: string }>(ctx, "PUT", `/v2/agents/${doc.camel.agentId}/repo`);
  return repo.repoId;
}

function isOutputPath(path: string): boolean {
  return path.startsWith(`${OUTPUTS_DIR}/`) && !path.split("/").includes("..");
}

/** Publishes the artifacts of every ended turn not yet published. Idempotent; concurrent calls write the same ids. */
async function publishArtifacts(ctx: Ctx, doc: SessionDoc): Promise<void> {
  const state = await readState(ctx, doc);
  const ended = state.runs.filter((r) => TERMINAL_RUN.has(r.status));
  if (ended.length === 0) return;
  const pending: RunRecord[] = [];
  for (const r of ended) {
    if (!(await getDoc(ctx, NS_ARTIFACT_TURN, `${doc.id}:${r.id}`))) pending.push(r);
  }
  if (pending.length === 0) return;
  const withOutputs = pending.filter((r) => (r.filesChanged ?? []).some(isOutputPath));
  const commits = withOutputs.length > 0 ? await stubOf(ctx, doc).getRunRepoCommits(withOutputs.map((r) => r.id)) : {};
  const repoId = withOutputs.length > 0 ? await sessionRepo(ctx, doc) : "";
  const environmentId = String((doc.environment as Json).id ?? "none");
  for (const r of pending) {
    const changed = new Set((r.filesChanged ?? []).filter(isOutputPath));
    if (changed.size > 0) {
      const commit = commits[r.id];
      if (!commit) {
        // The turn changed outputs but recorded no end commit: there is no snapshot to bind ids to. Refuse rather than
        // publish the live (mutable) workspace.
        throw new OpenAICompatError(500, "server_error", `Turn ${r.id} has no recorded workspace commit; its artifacts cannot be published.`, "artifact_snapshot_unavailable");
      }
      const listed = await v2<{ commit: string; entries: Array<{ path: string; type: string; size: number; hash: string }> }>(
        ctx,
        "GET",
        `/v2/repos/${encodeURIComponent(repoId)}/ls?at=${encodeURIComponent(commit)}&path=${OUTPUTS_DIR}&recursive=1`,
      );
      const files = listed.entries.filter((e) => e.type === "file" && changed.has(e.path)).sort((a, b) => a.path.localeCompare(b.path));
      const endedAt = r.endedAt ?? r.startedAt;
      for (const [i, e] of files.slice(0, MAX_ARTIFACTS_PER_TURN).entries()) {
        const id = await artifactId(doc.id, r.id, e.path, e.hash);
        const artifact: Json = {
          id,
          object: "agent.session.artifact",
          created_at: nowSec(endedAt),
          environment_id: environmentId,
          path: `/workspace/${e.path}`,
          session_id: doc.id,
          size_bytes: e.size,
          turn_id: r.id,
        };
        const art: ArtifactDoc = { artifact, source: { repoId, commit: listed.commit, path: e.path, hash: e.hash } };
        // createdAt orders the list: by turn, then path.
        await putDoc(ctx, NS_ARTIFACT, id, art, { parent: doc.id, ifAbsent: true, createdAt: endedAt * 1000 + i });
      }
    }
    await putDoc(ctx, NS_ARTIFACT_TURN, `${doc.id}:${r.id}`, { session_id: doc.id, turn_id: r.id }, { parent: doc.id, ifAbsent: true });
  }
}

async function loadArtifactDoc(ctx: Ctx, doc: SessionDoc, id: string): Promise<ArtifactDoc> {
  if (/^artifact_[0-9a-f]{64}$/.test(id)) {
    const art = await getDoc<ArtifactDoc>(ctx, NS_ARTIFACT, id);
    if (art && (art.artifact as Json).session_id === doc.id) return art;
  }
  throw notFound("artifact", id);
}

// ---- Automations ----
//
// Each automation's timer is a TenantDO facade timer (`lib/compat-timers.ts`); each occurrence runs once as a durable
// task (`automation-workflow.ts`). An `existing_session` occurrence starts a turn on the target session's agent within
// the session's spend limit as it is then (one armed by older code was a camelRun schedule on that agent: TenantDO
// adopts it). A `new_session` automation creates a session on each occurrence: each fire calls `POST /agents/sessions` through the
// worker's own routes with the saved request, so a fired session is created exactly as one a client creates (agent
// config copied, environment, network policy, files, admission and billing). The fire authenticates with a tenant API
// key the automation owns (`openai-automation:<id>`, sealed in its document, deleted with it).

interface AutomationCamel {
  /** `existing_session`: the target session's camelRun agent and the schedule on it. */
  agentId: string | null;
  scheduleId: string | null;
  /** `new_session`: the automation's own tenant key (sealed), the saved session request (sealed), and the origin. */
  keyId?: string;
  keySealed?: string;
  requestSealed?: string;
  origin?: string;
}

interface AutomationDoc extends Json {
  automation: Json;
  camel: AutomationCamel;
  /**
   * Invocations recorded by code from before 2026-12-02, in the automation's own document. Later ones are documents
   * of their own (`oai.automation_invocation`, parent the automation): a snapshot of the automation per invocation
   * made the document outgrow TenantDO's 512 KiB limit (#1445). Reads merge both; nothing is added here.
   */
  invocations: Json[];
}

/** An automation's invocations, oldest first: the legacy ones in its document, then its own documents (the last 50). */
async function automationInvocations(tenant: TenantStub, d: AutomationDoc): Promise<Json[]> {
  const page = await tenant.compatList(NS_INVOCATION, { parent: String(d.automation.id), limit: 1000, order: "asc" });
  const own = page.docs as Json[];
  const ids = new Set(own.map((i) => i.id));
  return [...(d.invocations ?? []).filter((i) => !ids.has(i.id)), ...own].slice(-MAX_INVOCATIONS_KEPT);
}

/** Records an invocation as its own document (`ifAbsent`: a retried record keeps the first), keeping the last 50. */
async function putInvocation(tenant: TenantStub, automationId: string, inv: Json, opts: { ifAbsent?: boolean } = {}): Promise<void> {
  await tenant.compatPut(NS_INVOCATION, String(inv.id), inv, automationId, { ifAbsent: opts.ifAbsent });
  const page = await tenant.compatList(NS_INVOCATION, { parent: automationId, limit: 1000, order: "asc" });
  const extra = page.docs.length - MAX_INVOCATIONS_KEPT;
  for (const old of page.docs.slice(0, Math.max(0, extra))) await tenant.compatDelete(NS_INVOCATION, String(old.id));
}

/** Applies an outcome to an invocation, wherever it is recorded (its own document, or a legacy one in `d`). */
async function updateInvocation(tenant: TenantStub, d: AutomationDoc, invocationId: string, patch: Json): Promise<boolean> {
  const own = (await tenant.compatGet(NS_INVOCATION, invocationId)) as Json | null;
  if (own) {
    await tenant.compatPut(NS_INVOCATION, invocationId, { ...own, ...patch }, String(d.automation.id));
    return false;
  }
  if (!(d.invocations ?? []).some((i) => i.id === invocationId)) return false;
  d.invocations = d.invocations.map((i) => (i.id === invocationId ? { ...i, ...patch } : i));
  return true;
}

/** Whether the automation's scheduled invocation exists (a once automation's `run_at` is then fixed). */
async function hasScheduledInvocation(tenant: TenantStub, d: AutomationDoc): Promise<boolean> {
  return (await automationInvocations(tenant, d)).some((i) => (i.source as Json | undefined)?.type === "automation");
}
/** The parameters `POST /agents/automations/{id}` takes (the SDK's `AutomationUpdateParams`). */
const AUTOMATION_UPDATE_PARAMS = new Set(["expression", "metadata", "name", "run_at", "target", "timezone"]);
const NEW_SESSION_TARGET_PARAMS = new Set(["type", "agent", "agent_id", "environment", "input", "metadata", "vault_ids"]);
/** The saved session request of a `new_session` target (inline files and images count), so its document fits. */
const MAX_NEW_SESSION_REQUEST_BYTES = 300_000;
const MAX_INVOCATIONS_KEPT = 50;

/** Whether the tenant's TenantDO fires `existing_session` automations from facade timers (its code is from 2026-12-02 on). */
async function timersFireExistingSessions(ctx: Ctx): Promise<boolean> {
  try {
    return (await ctx.tenant.compatTimerFeatures()).version >= 2;
  } catch (error) {
    if (isMissingRpcMethod(error, "compatTimerFeatures")) return false;
    throw error;
  }
}

async function scheduleFor(ctx: Ctx, auto: Json, agentId: string): Promise<string> {
  const target = auto.target as Json;
  const body: Json = { prompt: target.instructions };
  if (auto.type === "periodic") {
    body.cron = auto.expression;
    if (auto.timezone) body.timeZone = auto.timezone;
  } else {
    body.runAt = Number(auto.run_at) * 1000;
  }
  const rec = await v2<{ id: string }>(ctx, "POST", `/v2/agents/${agentId}/schedules`, body);
  return rec.id;
}

/** When a `new_session` automation fires next after `from` (Unix ms), or null for a one-time one already past. */
function nextOccurrence(auto: Json, from: number): number | null {
  if (auto.type === "periodic") return computeNextScheduleDue(null, String(auto.expression), from, String(auto.timezone));
  const at = Number(auto.run_at) * 1000;
  return at > from ? at : null;
}

/** An error of the session request, named as the target's field it came from. */
function asTargetError(err: unknown): unknown {
  if (err instanceof OpenAICompatError && err.param && !err.param.startsWith("target.")) {
    return new OpenAICompatError(err.status, err.type, err.message.replace(/`(?=agent|environment|input|metadata|vault_ids)/g, "`target."), err.code, `target.${err.param}`);
  }
  return err;
}

/** The saved environment as OpenAI returns it: what was given, without setup commands, variables or file contents. */
function renderAutomationEnvironment(raw: Json, resolved: EnvironmentResource | { type: "none" }): Json {
  if (resolved.type === "none") return { type: "none" };
  const res = resolved as EnvironmentResource;
  const ref = isString(raw.environment_id);
  const given = (k: string) => !ref && raw[k] !== undefined && raw[k] !== null;
  const pk = (res.packages ?? {}) as Json;
  const net = (res.network ?? {}) as Json;
  return {
    type: "openai_hosted",
    capability_directories: null,
    container_size: given("container_size") ? (res.container_size ?? null) : null,
    desktop: null,
    environment_id: ref ? raw.environment_id : null,
    environment_template_id: stringOrNull(raw.environment_template_id),
    files: given("files") ? (res.files as Json[]).map((f) => ({ path: f.path, size_bytes: f.size_bytes, type: "inline" })) : null,
    network: given("network")
      ? { access: net.access, allowed_domains: net.allowed_domains ?? [], ...(Array.isArray(net.blocked_domains) && net.blocked_domains.length ? { blocked_domains: net.blocked_domains } : {}) }
      : null,
    packages: given("packages") ? { npm: pk.npm ?? [], python: pk.python ?? [], system: pk.system ?? [] } : null,
    plugins: null,
    skills: null,
  };
}

/**
 * A `new_session` target: checked now as `POST /agents/sessions` would check it (a session a fire cannot create is a
 * 400 here, not a failed invocation later), then saved two ways: the public target (OpenAI's `AutomationTarget`, with
 * no credentials, setup commands, variables or file contents) and the session request each fire sends.
 */
async function normalizeNewSessionTarget(ctx: Ctx, t: Json): Promise<{ target: Json; request: Json }> {
  rejectUnknownParams(t, NEW_SESSION_TARGET_PARAMS, "target.");
  const hasAgent = t.agent !== undefined && t.agent !== null;
  const hasId = t.agent_id !== undefined && t.agent_id !== null;
  if (hasAgent === hasId) throw invalid("Provide exactly one of `target.agent` and `target.agent_id`.", hasAgent ? "target.agent_id" : "target.agent");
  if (t.environment === undefined || t.environment === null) throw invalid("`target.environment` is required.", "target.environment");
  if (!Array.isArray(t.input) || t.input.length === 0) throw invalid("`target.input` must be a non-empty array of user messages.", "target.input");
  parseInput(t.input, "target.input");
  const request: Json = {
    ...(hasId ? { agent_id: t.agent_id } : { agent: t.agent }),
    environment: t.environment,
    input: t.input,
    ...(t.metadata !== undefined && t.metadata !== null ? { metadata: t.metadata } : {}),
    ...(t.vault_ids !== undefined ? { vault_ids: t.vault_ids } : {}),
  };
  let stored: Record<string, unknown> | null | undefined;
  if (hasId) {
    if (!isString(t.agent_id)) throw invalid("`target.agent_id` must be a string.", "target.agent_id");
    stored = await getDoc(ctx, NS_AGENT, t.agent_id);
    if (!stored) throw invalid(`No agent found with id '${t.agent_id}'.`, "target.agent_id");
  }
  let built: Awaited<ReturnType<typeof buildSessionDoc>>;
  try {
    // A copy: the saved request keeps `environment_template_id`, so each fire uses the template as it is then.
    const probe = structuredClone(request);
    built = await buildSessionDoc(ctx, probe, undefined, hasId ? { agent: stored } : {});
    environmentFilePuts(probe);
  } catch (err) {
    // The one lookup left is a stored environment (`environment_id`): a bad reference in a body is a 400, as above.
    // An unknown vault in `vault_ids` is the other.
    if (err instanceof OpenAICompatError && err.status === 404) {
      if (err.param === "environment.environment_template_id") throw invalid(err.message, "target.environment.environment_template_id");
      throw invalid(err.message, err.param !== "environment.environment_id" && /^No vault found/.test(err.message) ? "target.vault_ids" : "target.environment.environment_id");
    }
    throw asTargetError(err);
  }
  if (JSON.stringify(request).length > MAX_NEW_SESSION_REQUEST_BYTES) {
    throw invalid(`A new_session target is at most ${MAX_NEW_SESSION_REQUEST_BYTES} bytes of JSON (inline files and images count).`, "target");
  }
  const target: Json = {
    type: "new_session",
    agent: hasId ? null : structuredClone(built.doc.config),
    agent_id: hasId ? t.agent_id : null,
    environment: renderAutomationEnvironment(t.environment as Json, built.doc.environment),
    input: (t.input as Json[]).map((m) => ({ type: "message", role: "user", content: m.content })),
    metadata: built.doc.metadata,
    // The target's own vaults (a stored environment's are added when each session is created).
    vault_ids: Array.isArray(t.vault_ids) ? [...new Set(t.vault_ids as string[])] : [],
  };
  return { target, request };
}

/**
 * Validates a create (`base` null) or an update of an automation onto `base`. OpenAI's rules: `periodic` takes a
 * five-field cron `expression` and an IANA `timezone` and no `run_at`; `once` takes a future `run_at` (Unix seconds),
 * no `expression` or `timezone`, and its `run_at` changes only before its scheduled invocation exists; a `target`
 * replaces the whole target and keeps its type.
 */
async function normalizeAutomation(
  ctx: Ctx,
  body: Json,
  base: AutomationDoc | null,
): Promise<{ automation: Json; session: SessionDoc | null; request: Json | null }> {
  const prev = base?.automation ?? null;
  const merged: Json = { ...(prev ?? {}) };
  const type = prev ? prev.type : body.type;
  if (type !== "periodic" && type !== "once") throw invalid("`type` must be periodic or once.", "type");
  if (!prev || body.name !== undefined) {
    if (!isAutomationName(body.name)) throw invalid("`name` is required.", "name");
    merged.name = body.name;
  }
  const scheduleError = (err: unknown, param: string): never => {
    throw invalid(err instanceof Error ? err.message : String(err), param);
  };
  if (type === "periodic") {
    if (body.run_at !== undefined) throw invalid("`run_at` is only accepted for once automations.", "run_at");
    if (!prev || body.expression !== undefined) {
      if (!isString(body.expression) || !body.expression.trim()) throw invalid("`expression` (cron) is required.", "expression");
      try {
        merged.expression = validateCronExpression(body.expression);
      } catch (err) {
        scheduleError(err, "expression");
      }
    }
    if (!prev || body.timezone !== undefined) {
      if (!isString(body.timezone) || !body.timezone.trim()) throw invalid("`timezone` is required.", "timezone");
      try {
        validateScheduleTimeZone(body.timezone);
      } catch {
        throw invalid("`timezone` must be a valid IANA timezone.", "timezone");
      }
      merged.timezone = body.timezone;
    }
  } else {
    if (body.expression !== undefined) throw invalid("`expression` is only accepted for periodic automations.", "expression");
    if (body.timezone !== undefined) throw invalid("`timezone` is only accepted for periodic automations.", "timezone");
    if (!prev || body.run_at !== undefined) {
      if (!isInteger(body.run_at)) throw invalid("`run_at` (Unix seconds) is required.", "run_at");
      if (body.run_at * 1000 <= Date.now()) throw invalid("`run_at` must be in the future.", "run_at");
      if (base && (prev!.status === "completed" || (await hasScheduledInvocation(ctx.tenant, base)))) {
        throw invalid("`run_at` cannot change once the one-time automation's scheduled invocation exists.", "run_at");
      }
      merged.run_at = body.run_at;
    }
  }
  let request: Json | null = null;
  if (!prev || body.target !== undefined) {
    const t = body.target as Json | undefined;
    if (!isObject(t)) throw invalid("`target` is required.", "target");
    const prevType = prev ? (prev.target as Json).type : null;
    if (prevType && t.type !== prevType) throw invalid(`\`target.type\` must stay ${String(prevType)}: an update keeps the target's type.`, "target.type");
    if (t.type === "new_session") {
      const out = await normalizeNewSessionTarget(ctx, t);
      merged.target = out.target;
      request = out.request;
    } else if (t.type === "existing_session") {
      if (!isString(t.session_id)) throw invalid("`target.session_id` is required.", "target.session_id");
      if (!isAutomationInstructions(t.instructions)) {
        throw invalid("`target.instructions` is required.", "target.instructions");
      }
      merged.target = { type: "existing_session", session_id: t.session_id, instructions: t.instructions };
    } else {
      throw invalid("`target.type` must be new_session or existing_session.", "target.type");
    }
  }
  if (body.metadata !== undefined || !prev) merged.metadata = normalizeMetadata(body.metadata);
  merged.type = type;
  const target = merged.target as Json;
  const session = target.type === "existing_session" ? await loadSession(ctx, String(target.session_id)) : null;
  return { automation: merged, session, request };
}

/** The id of the scheduled invocation of `dueAt`: a fire retried for the same occurrence finds it and does not repeat. */
async function scheduledInvocationId(automationId: string, dueAt: number): Promise<string> {
  const digest = new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(`${automationId}:${dueAt}`)));
  return `inv_${[...digest.slice(0, 12)].map((b) => b.toString(16).padStart(2, "0")).join("")}`;
}

/**
 * Creates one session from a `new_session` automation's saved request, through the worker's own
 * `POST /openai/v1/agents/sessions` as the automation's key, and says how that went (OpenAI's invocation fields).
 */
async function deliverNewSession(
  env: Env,
  exec: ExecutionContext,
  internal: InternalFetch,
  d: AutomationDoc,
  invocationId: string,
  /** Throw `AutomationDeliveryRetry` on a 429 or 5xx instead of answering it as the outcome (the Workflow retries). */
  retryable = false,
): Promise<{ status: "completed" | "failed"; session_id: string | null; error: Json | null }> {
  const { keySealed, requestSealed, origin } = d.camel;
  if (!keySealed || !requestSealed || !origin) {
    return { status: "failed", session_id: null, error: { code: "automation_incomplete", message: "The automation's saved session request is missing; update its target." } };
  }
  const secret = vaultSecret(env);
  const [token, request] = await Promise.all([openSecret(keySealed, secret), openSecret(requestSealed, secret)]);
  const res = await internal(
    new Request(`${origin}/openai/v1/agents/sessions`, {
      method: "POST",
      headers: { authorization: `Bearer ${token}`, "content-type": "application/json", "idempotency-key": invocationId },
      body: request,
    }),
    env,
    exec,
  );
  const text = await res.text();
  let parsed: Json | null = null;
  try {
    parsed = text ? (JSON.parse(text) as Json) : null;
  } catch {
    parsed = null;
  }
  if (res.ok && isString(parsed?.id)) return { status: "completed", session_id: parsed.id, error: null };
  if (retryable && (res.status === 429 || res.status >= 500)) {
    throw new AutomationDeliveryRetry(`Session creation returned HTTP ${res.status}; retrying`);
  }
  if (res.status === 401) {
    return {
      status: "failed",
      session_id: null,
      error: { code: "automation_key_revoked", message: `The automation's camelRun API key (openai-automation:${String(d.automation.id)}) was deleted or the account is suspended; recreate the automation.` },
    };
  }
  const err = (parsed?.error ?? null) as Json | null;
  return {
    status: "failed",
    session_id: null,
    error: { code: stringOrNull(err?.code) ?? `http_${res.status}`, message: stringOrNull(err?.message) ?? `Session creation returned HTTP ${res.status}.` },
  };
}

/** The params of one occurrence's `OpenAIAutomationWorkflow` (`automation-workflow.ts`). */
export interface AutomationOccurrence {
  v: 1;
  tenantId: string;
  automationId: string;
  dueAt: number;
}

/** A session-creation answer worth retrying (the Workflow step retries it; anything else is the invocation's outcome). */
export class AutomationDeliveryRetry extends Error {}

/**
 * The facade timer of an automation fired (TenantDO's alarm, `registerCompatTimer` in index.ts). The alarm does no
 * delivery itself: it starts the occurrence's Workflow, `auto-<tenant>-<automation>-<dueAt>`, whose instance id makes
 * the occurrence run exactly once (a retried alarm finds `instance.already_exists`; TenantDO keeps `dueAt` across
 * retries), and says when the automation fires next. Without an engine for it this throws the engine's 503
 * (`workflows_not_configured`, `durable_task_engine_not_selected`, ...), and the alarm retries; nothing is delivered
 * inline.
 *
 * An `existing_session` automation armed by older code still has a camelRun schedule on its session's agent (TenantDO
 * adopts it with a timer due now): that fire removes the schedule and re-arms the automation here, delivering nothing.
 */
export async function fireOpenAIAutomation(env: Env, tenantId: string, id: string, dueAt: number): Promise<number | null> {
  const tenant = getTenantStub(env, tenantId);
  const d = (await tenant.compatGet(NS_AUTOMATION, id)) as AutomationDoc | null;
  if (!d || d.automation.status !== "active") return null;
  if (d.camel.scheduleId) {
    if (d.camel.agentId) await getAgentStub(env, d.camel.agentId).deleteSchedule(d.camel.scheduleId);
    d.camel.scheduleId = null;
    // The schedule ran a past `run_at` itself.
    const next = nextOccurrence(d.automation, Date.now());
    if (next === null && d.automation.type === "once") d.automation.status = "completed";
    await tenant.compatPut(NS_AUTOMATION, id, d, automationParent(d));
    return next;
  }
  const task = durableTask<AutomationOccurrence>(env, "openai_automation");
  const next = nextOccurrence(d.automation, Math.max(Date.now(), dueAt));
  await task.start(await automationOccurrenceId(tenantId, id, dueAt), { v: 1, tenantId, automationId: id, dueAt });
  // A one-time automation's single occurrence is the Workflow's now: it marks the automation completed.
  return d.automation.type === "once" ? null : next;
}

export const automationOccurrenceId = (tenantId: string, automationId: string, dueAt: number) =>
  durableTaskId("auto", tenantId, automationId, dueAt);

/** Workflow step 1: the occurrence's invocation, recorded `queued` once. Null: nothing to deliver (gone or paused). */
export async function recordAutomationQueued(env: Env, o: AutomationOccurrence): Promise<{ v: 1; invocationId: string | null }> {
  const tenant = getTenantStub(env, o.tenantId);
  const d = (await tenant.compatGet(NS_AUTOMATION, o.automationId)) as AutomationDoc | null;
  if (!d || d.automation.status !== "active") return { v: 1, invocationId: null };
  const invId = await scheduledInvocationId(o.automationId, o.dueAt);
  if ((d.invocations ?? []).some((i) => i.id === invId)) return { v: 1, invocationId: invId };
  const target = d.automation.target as Json;
  const inv: Json = {
    id: invId,
    object: "agent.automation.invocation",
    automation_id: o.automationId,
    created_at: nowSec(),
    error: null,
    scheduled_at: Math.floor(o.dueAt / 1000),
    session_id: target.type === "existing_session" ? String(target.session_id) : null,
    skip_reason: null,
    source: { type: "automation", automation: structuredClone(d.automation) },
    status: "queued",
  };
  await putInvocation(tenant, o.automationId, inv, { ifAbsent: true });
  return { v: 1, invocationId: invId };
}

/**
 * When step 1 cannot record the invocation (its retries ran out): the occurrence fails visibly, as an invocation
 * without the snapshot, and a one-time automation is finished; nothing is delivered.
 */
export async function recordAutomationRecordFailure(env: Env, o: AutomationOccurrence, message: string): Promise<{ v: 1; invocationId: string | null }> {
  const tenant = getTenantStub(env, o.tenantId);
  const d = (await tenant.compatGet(NS_AUTOMATION, o.automationId)) as AutomationDoc | null;
  if (!d) return { v: 1, invocationId: null };
  const invId = await scheduledInvocationId(o.automationId, o.dueAt);
  const inv: Json = {
    id: invId,
    object: "agent.automation.invocation",
    automation_id: o.automationId,
    created_at: nowSec(),
    error: { code: "invocation_record_failed", message: `The invocation could not be recorded, so nothing ran: ${message}`.slice(0, 500) },
    scheduled_at: Math.floor(o.dueAt / 1000),
    session_id: null,
    skip_reason: null,
    source: { type: "automation", automation: null },
    status: "failed",
  };
  await putInvocation(tenant, o.automationId, inv);
  await completeOnce(tenant, d, o);
  return { v: 1, invocationId: invId };
}

/** A one-time automation whose occurrence this was is `completed`. */
async function completeOnce(tenant: TenantStub, d: AutomationDoc, o: AutomationOccurrence, force = false): Promise<void> {
  if (d.automation.type !== "once" || Number(d.automation.run_at) * 1000 !== o.dueAt) {
    if (force) await tenant.compatPut(NS_AUTOMATION, o.automationId, d, automationParent(d));
    return;
  }
  d.automation.status = "completed";
  await tenant.compatPut(NS_AUTOMATION, o.automationId, d, automationParent(d));
}

function automationParent(d: AutomationDoc): string | null {
  const target = d.automation.target as Json;
  return target.type === "existing_session" ? String(target.session_id) : null;
}

/**
 * Starts the turn of an `existing_session` occurrence on its session's agent, as a manual invocation does: refused
 * when the session's spend limit is used up, else given the rest of it (`spendLimitUsd`). The invocation id is the
 * run's idempotency key, so a retried step finds the turn it started. Queued behind a running turn.
 */
async function deliverExistingSession(env: Env, o: AutomationOccurrence, d: AutomationDoc, invocationId: string): Promise<{ status: "completed" | "failed"; session_id: string | null; error: Json | null }> {
  const sessionId = String((d.automation.target as Json).session_id);
  const doc = (await getTenantStub(env, o.tenantId).compatGet(NS_SESSION, sessionId)) as SessionDoc | null;
  if (!doc) return { status: "failed", session_id: sessionId, error: { code: "session_not_found", message: `No session found with id '${sessionId}'.` } };
  const stub = getAgentStub(env, doc.camel.agentId);
  const runs = (await stub.getRunState()).runs as RunRecord[];
  if (runs.some((r) => r.idempotencyKey === invocationId)) return { status: "completed", session_id: sessionId, error: null };
  const consumed = consumedUsd(doc, runs);
  if (doc.spend_limit !== null && consumed >= doc.spend_limit) {
    return { status: "failed", session_id: sessionId, error: { code: "session_budget_exceeded", message: `The session has reached its spend limit (${doc.spend_limit}).` } };
  }
  const format = doc.config.text.format;
  try {
    await stub.startRun({
      prompt: String((d.automation.target as Json).instructions),
      wait: false,
      whileRunning: "queue",
      supersedeInputs: false,
      idempotencyKey: invocationId,
      ...(format.type === "json_schema" ? { outputSchema: format.schema as Record<string, unknown> } : {}),
      ...(doc.spend_limit !== null ? { spendLimitUsd: Math.max(0, doc.spend_limit - consumed) } : {}),
    });
  } catch (error) {
    const api = extractApiError(error);
    if (!api || api.status === 429 || api.status >= 500) {
      throw new AutomationDeliveryRetry(`Starting the turn failed (${api ? `HTTP ${api.status} ${api.code}` : error instanceof Error ? error.message : String(error)}); retrying`);
    }
    return { status: "failed", session_id: sessionId, error: { code: api.code, message: api.message } };
  }
  return { status: "completed", session_id: sessionId, error: null };
}

/**
 * Workflow step 2: delivers the occurrence, idempotent by the invocation id. `new_session` creates the session from
 * the saved request and starts its run (`POST /agents/sessions` with the request's input; the key names the session);
 * `existing_session` starts a turn on the target session. Throws `AutomationDeliveryRetry` on a 429 or 5xx, for the
 * step to retry; any other answer is the outcome.
 */
export async function deliverAutomationSession(
  env: Env,
  exec: ExecutionContext,
  internal: InternalFetch,
  o: AutomationOccurrence,
  invocationId: string,
): Promise<{ v: 1; status: "completed" | "failed"; session_id: string | null; error: Json | null }> {
  const d = (await getTenantStub(env, o.tenantId).compatGet(NS_AUTOMATION, o.automationId)) as AutomationDoc | null;
  if (!d) return { v: 1, status: "failed", session_id: null, error: { code: "automation_deleted", message: "The automation was deleted before it ran." } };
  if ((d.automation.target as Json).type === "existing_session") return { v: 1, ...(await deliverExistingSession(env, o, d, invocationId)) };
  return { v: 1, ...(await deliverNewSession(env, exec, internal, d, invocationId, true)) };
}

/** Workflow step 3: the invocation's outcome, and a one-time automation completed. */
export async function recordAutomationOutcome(
  env: Env,
  o: AutomationOccurrence,
  invocationId: string,
  outcome: { status: "completed" | "failed"; session_id: string | null; error: Json | null },
): Promise<{ v: 1; recorded: boolean }> {
  const tenant = getTenantStub(env, o.tenantId);
  // Read again: an update, pause or manual invocation may have landed while the session was being created.
  const latest = (await tenant.compatGet(NS_AUTOMATION, o.automationId)) as AutomationDoc | null;
  if (!latest) return { v: 1, recorded: false };
  const legacy = await updateInvocation(tenant, latest, invocationId, outcome);
  await completeOnce(tenant, latest, o, legacy);
  return { v: 1, recorded: true };
}

// ---- Session creation, the hot path ----

/**
 * One agent id per tenant whose Durable Object already exists: creating the object of a new name costs about 0.5 s in
 * production (a native PUT of a new agent 0.78 s p50, 2026-12-01), so each session takes the spare made after the
 * previous one and leaves a new one in `waitUntil`, as the Managed Agents facade does (`cma.spare_agent`).
 */
const NS_SPARE = "oai.spare_agent";
const EMPTY_STATE: StreamState = { runs: [], pending: [], activeRunId: null };

/**
 * The id of the session a create with this `Idempotency-Key` makes (#1445). A retried create therefore names the same
 * session and agent: it finds the session the first attempt made (and returns it) instead of creating a second one.
 */
async function idempotentSessionId(tenantId: string, key: string): Promise<string> {
  const digest = new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(`oai-session:${tenantId}:${key}`)));
  return `sess_${[...digest.slice(0, 12)].map((b) => b.toString(16).padStart(2, "0")).join("")}`;
}

function streamCreatedSession(
  ctx: Ctx,
  doc: SessionDoc,
  signal: AbortSignal,
  options: Pick<StreamOptions, "baseline" | "headers" | "start">,
) {
  return sessionEventStreamEffect(streamDeps(ctx, doc), {
    signal,
    endWhenIdle: true,
    maxMs: STREAM_MAX_MS,
    ...options,
    prelude: async (state) => [{ type: "agent.session.created", session: renderSession(doc, options.baseline ?? state) }],
  });
}

function replayFirstTurn(ctx: Ctx, prompt: string | null, idem: string | undefined, files: EnvironmentFilePut[], images: StoredImage[]) {
  if (prompt === null) return null;
  return async (doc: SessionDoc, state: StreamState) => {
    await writeEnvironmentFiles(ctx, doc, files);
    await startTurn(ctx, doc, state, prompt, idem, await attachInputImages(ctx, doc, images));
  };
}

function parseSessionInput(body: Json) {
  const input = body.input == null ? null : parseInput(body.input, "input");
  if (body.stream === true && input === null) throw invalid("`stream: true` needs an `input`.", "input");
  return { body, prompt: input?.prompt ?? null, images: input?.images ?? [] };
}

/**
 * A create whose `Idempotency-Key` session exists: that session, as a create returns it, and nothing new. If its first
 * turn never started (the first attempt failed between creating the session and starting it), `startFirstTurn` starts
 * it now, under the same key; a turn started with the key is never started again (the agent's run table refuses it).
 */
const replayIdempotentSession = Effect.fn("OpenAICompat.replayIdempotentSession")(function*(
  ctx: Ctx,
  doc: SessionDoc,
  idem: string,
  stream: { signal: AbortSignal } | null,
  startFirstTurn: ((doc: SessionDoc, state: StreamState) => Promise<unknown>) | null,
) {
  let state = yield* compatCall(() => readState(ctx, doc));
  if (startFirstTurn && !state.runs.some((r) => r.idempotencyKey === idem)) {
    yield* compatCall(() => startFirstTurn(doc, state));
    yield* compatCall(() => saveSession(ctx, doc));
    state = yield* compatCall(() => readState(ctx, doc));
  }
  if (stream) {
    // As the first create's stream: from the session's start.
    return yield* streamCreatedSession(ctx, doc, stream.signal, { baseline: EMPTY_STATE });
  }
  return json(renderSession(doc, state));
});

/**
 * `POST /agents/sessions`. It used to make about ten Durable Object round trips one after another (authenticate, read
 * the agent, check the id, an internal `PUT /v2/agents/:key` that authenticated again and created a new object, write
 * the document, read the state, then an internal `POST …/runs` and another write) before the stream sent
 * `agent.session.created`. Now:
 *
 * - one TenantDO call (`compatAuthorize`) verifies the key and its scope, reads the agent and the stored environment,
 *   and claims the tenant's spare agent id (whose object exists);
 * - `upsertKeyedAgent` runs without its HTTP pass: the session document is written in the transaction that indexes the
 *   agent, and the first turn (`input`) starts in the same AgentDO call that configures it;
 * - nothing is read back: a new session has no history, and the stream starts from that.
 *
 * Errors keep their order: the key first, then the body. A turn that cannot start fails the request and leaves no
 * session. A credential that is not a tenant API key takes the general path.
 */
const createSessionFast = Effect.fn("OpenAICompat.createSessionFast")(function*(c: OpenAIRequest, internal: InternalFetch, direct: DirectHandlers) {
  const timing = new ServerTiming();
  const token = strictBearer(c.request);
  if (!token?.startsWith("cr_live_")) return yield* createSessionSlow(yield* context(c, internal), c);
  const input = yield* Effect.result(readBodyEffect(c).pipe(Effect.flatMap((body) => compatCall(() => parseSessionInput(body)))));
  const authService = yield* Auth;
  const creds = yield* authService.parseCredentials(c.env, requestWithBearer(c.request, token)).pipe(
    Effect.mapError(incorrectApiKey),
  );
  if (creds.kind !== "tenant") return yield* createSessionSlow(yield* context(c, internal), c);
  const inputValue = Result.isSuccess(input) ? input.success : null;
  const body = inputValue?.body ?? {};
  const agentRef = isString(body.agent_id) ? body.agent_id : null;
  const envRaw = body.environment as Json | undefined;
  const envRef = isObject(envRaw) && envRaw.type === "openai_hosted" && isString(envRaw.environment_id) ? envRaw.environment_id : null;
  // The new agent's Durable Object: the spare, else a fresh id whose object starts being created now.
  const freshAgentId = randomId("agt", 8);
  const freshWarm = inputValue ? getAgentStub(c.env, freshAgentId).warm(false).catch(() => null) : null;
  const tenant = getTenantStub(c.env, creds.tenantId);
  // As `context`: an invalid, revoked or suspended key is a 401.
  const authorized = yield* Effect.tryPromise({
    try: () => tenant.compatAuthorize({
      tokenHash: creds.tokenHash,
      scope: "*",
      docs: inputValue
        ? [...(agentRef ? [{ namespace: NS_AGENT, id: agentRef }] : []), ...(envRef ? [{ namespace: NS_ENV, id: envRef }] : [])]
        : [],
      ...(inputValue ? { claim: { namespace: NS_SPARE, id: SPARE_ID } } : {}),
    }),
    catch: incorrectApiKey,
  });
  timing.mark("authorize");
  yield* authService.assertTenantScope(authorized.auth);
  const claimed = authorized.claimed?.agentId;
  const spare = isString(claimed) && AGENT_ID_RE.test(claimed) ? claimed : null;
  const ctx = facadeContext(c, authorized.auth, token, internal, tenant);
  if (inputValue) ctx.exec.waitUntil(refillSpare(ctx, NS_SPARE, spare ? freshAgentId : null, freshWarm, "oai_spare_agent_failed"));
  if (Result.isFailure(input)) return yield* Effect.fail(input.failure);
  const { prompt, images: inputImages } = input.success;
  const idem = c.request.headers.get("idempotency-key") || undefined;
  const idemId = idem ? yield* compatCall(() => idempotentSessionId(creds.tenantId, idem)) : null;
  const { doc, secrets, egressSecrets } = yield* compatCall(() => buildSessionDoc(ctx, body, idemId ? { id: idemId } : undefined, {
    ...(agentRef ? { agent: authorized.docs[0] ?? null } : {}),
    ...(envRef ? { environment: authorized.docs[agentRef ? 1 : 0] ?? null } : {}),
  }));
  const envFiles = environmentFilePuts(body);
  yield* compatCall(() => resolveEnvironmentFileIds(ctx, doc.environment, envFiles));
  // Images are read and checked before the session exists: a bad image leaves nothing behind.
  const images = yield* compatCall(() => readInputImages(ctx, camelModel(doc.config.model), inputImages, "input"));
  // Files and images go into the session's repository, which exists once its agent does: the first turn then starts
  // on its own, after them (not in the configuring call).
  const deferFirstTurn = prompt !== null && (envFiles.length > 0 || images.length > 0);
  const streamed = body.stream === true ? { signal: c.request.signal } : null;
  // A retried create (same key): the session the first attempt made, its first turn started if it never was.
  const replay = (existing: SessionDoc) =>
    replayIdempotentSession(ctx, existing, idem!, streamed, replayFirstTurn(ctx, prompt, idem, envFiles, images));
  if (idemId) {
    const existing = yield* compatCall(() => getDoc<SessionDoc>(ctx, NS_SESSION, idemId));
    if (existing) return yield* replay(existing);
  }
  const camelAgentId = spare ?? freshAgentId;
  doc.camel.agentId = camelAgentId;
  const format = doc.config.text.format;
  const upsert = {
    ...withVaultOAuthRefs(camelAgentBody(doc.config, secrets, doc.environment as EnvironmentResource), doc.vaults),
    ...(prompt !== null && !deferFirstTurn
      ? {
          prompt,
          wait: false,
          whileRunning: "queue" as const,
          ...(idem ? { idempotencyKey: idem } : {}),
          ...(format.type === "json_schema" ? { outputSchema: format.schema as Record<string, unknown> } : {}),
        }
      : {}),
  } as unknown as AgentUpsertInput;
  const configured = yield* Effect.result(compatCall(() =>
    direct.upsertKeyedAgent(c.env, ctx.exec, { kind: "tenant", tenantId: creds.tenantId, tokenHash: creds.tokenHash }, doc.camel.key, upsert, {
      candidateAgentId: camelAgentId,
      compatPut: { namespace: NS_SESSION, id: doc.id, parent: doc.agent_id, doc, agentIdField: "camel.agentId" },
      mark: (step) => timing.mark(step),
      ...(prompt !== null && !deferFirstTurn && doc.spend_limit !== null ? { initialRunSpendLimitUsd: doc.spend_limit } : {}),
      ...(egressSecrets ? { egressSecrets } : {}),
    }),
  ));
  if (Result.isFailure(configured)) {
    const err = configured.failure;
    const api = extractApiError(isDomainError(err) ? toApiError(err) : err);
    if (api?.code === "agent_exists" && idemId) {
      // A concurrent create with the same key made this session first; its document is not this attempt's to delete.
      const existing = yield* compatCall(() => getDoc<SessionDoc>(ctx, NS_SESSION, idemId));
      if (existing) return yield* replay(existing);
      return yield* Effect.fail(new OpenAICompatError(503, "server_error", "An earlier create with this Idempotency-Key failed and is still being removed. Retry shortly.", "idempotent_create_in_progress"));
    }
    // The document is written with the agent's index row: if the agent's object refused its config or its first turn,
    // the session does not exist.
    yield* compatCall(() => tenant.compatDelete(NS_SESSION, doc.id).catch(() => false));
    if (api?.code === "agent_exists") {
      return yield* Effect.fail(new OpenAICompatError(409, "conflict_error", `Session '${doc.id}' already exists.`, "session_exists"));
    }
    return yield* Effect.fail(err);
  }
  doc.camel.agentId = configured.success.body.id;
  let run = configured.success.body.run as RunRecord | undefined;
  if (envFiles.length > 0 || deferFirstTurn) {
    yield* compatCall(async () => {
      try {
        await writeEnvironmentFiles(ctx, doc, envFiles);
        if (deferFirstTurn) {
          const files = await attachInputImages(ctx, doc, images);
          run = await startTurn(ctx, doc, EMPTY_STATE, prompt!, idem, files);
        }
        timing.mark("files");
      } catch (err) {
        // As a first turn that cannot start: the session does not exist.
        await removeSession(ctx, doc);
        throw err;
      }
    });
  }
  // Which session the environment id names (environment files), off the response's path.
  ctx.exec.waitUntil(indexSessionEnvironment(ctx, doc).catch(() => {}));
  if (streamed) {
    return yield* streamCreatedSession(ctx, doc, streamed.signal, { baseline: EMPTY_STATE, headers: timing.headers() });
  }
  const state = run ? yield* compatCall(() => readState(ctx, doc)) : EMPTY_STATE;
  timing.mark("state");
  return HttpServerResponse.jsonUnsafe(renderSession(doc, state), { headers: timing.headers() });
});

/** A session that failed to start: its camelRun agent and its document go. */
async function removeSession(ctx: Ctx, doc: SessionDoc): Promise<void> {
  await v2(ctx, "DELETE", `/v2/agents/${doc.camel.agentId}`).catch(() => {});
  await ctx.tenant.compatDelete(NS_SESSION, doc.id).catch(() => false);
}

/** `POST /agents/sessions` for a credential that is not a tenant API key: the general path. */
const createSessionSlow = Effect.fn("OpenAICompat.createSessionSlow")(function*(ctx: Ctx, c: OpenAIRequest) {
  const { body, prompt, images: inputImages } = parseSessionInput(yield* readBodyEffect(c));
  const idem = c.request.headers.get("idempotency-key") || undefined;
  const idemId = idem ? yield* compatCall(() => idempotentSessionId(ctx.auth.tenantId, idem)) : null;
  const { doc: draft } = yield* compatCall(() => buildSessionDoc(ctx, body));
  const images = yield* compatCall(() => readInputImages(ctx, camelModel(draft.config.model), inputImages, "input"));
  const envFiles = environmentFilePuts(body);
  yield* compatCall(() => resolveEnvironmentFileIds(ctx, draft.environment, envFiles));
  if (idemId) {
    const existing = yield* compatCall(() => getDoc<SessionDoc>(ctx, NS_SESSION, idemId));
    if (existing) {
      const stream = body.stream === true ? { signal: c.request.signal } : null;
      return yield* replayIdempotentSession(ctx, existing, idem!, stream, replayFirstTurn(ctx, prompt, idem, envFiles, images));
    }
  }
  const doc = yield* compatCall(() => createSessionDoc(ctx, body, idemId ? { id: idemId } : undefined));
  const files = yield* compatCall(async () => {
    try {
      if (envFiles.some((f) => "fileId" in f)) {
        await resolveEnvironmentFileIds(ctx, doc.environment, envFiles);
        await saveSession(ctx, doc);
      }
      await writeEnvironmentFiles(ctx, doc, envFiles);
      return await attachInputImages(ctx, doc, images);
    } catch (err) {
      await removeSession(ctx, doc);
      throw err;
    }
  });
  ctx.exec.waitUntil(indexSessionEnvironment(ctx, doc).catch(() => {}));
  const start = async () => {
    await startTurn(ctx, doc, await readState(ctx, doc), prompt!, idem, files);
    await saveSession(ctx, doc);
  };
  if (body.stream === true) return yield* streamCreatedSession(ctx, doc, c.request.signal, { start });
  if (prompt !== null) yield* compatCall(start);
  return json(renderSession(doc, yield* compatCall(() => readState(ctx, doc))));
});

// ---- Subagents and traces ----

/** The children the session's agent delegated to (its own `children` table: another session's are not reachable). */
async function childRows(ctx: Ctx, doc: SessionDoc): Promise<ChildAgentRow[]> {
  return (await stubOf(ctx, doc).listChildAgents()) as ChildAgentRow[];
}

async function loadSubagent(ctx: Ctx, doc: SessionDoc, subId: string): Promise<{ row: ChildAgentRow }> {
  const row = (await childRows(ctx, doc)).find((r) => r.id === subId);
  if (!row) throw notFound("subagent", subId);
  return { row };
}

/**
 * A child's first task and when it was given: its first history message (the delegated prompt). A child whose run
 * never started has none; it shows the start of the run that delegated to it, and no instructions.
 */
async function childFirstTask(ctx: Ctx, doc: SessionDoc, row: ChildAgentRow, state?: StreamState): Promise<{ text: string; at: number }> {
  const res = await getAgentStub(ctx.env, row.childAgentId).getHistory({ after: 0, limit: 1 });
  const first = (res.messages as unknown as HistoryMessage[])[0];
  if (first && first.role === "user") return { text: stringOrNull(first.content.text) ?? "", at: first.createdAt };
  const runs = (state ?? (await readState(ctx, doc))).runs;
  const parent = runs.find((r) => r.id === row.parentRunId);
  return { text: "", at: parent?.startedAt ?? doc.created_at };
}

async function listSubagents(ctx: Ctx, doc: SessionDoc): Promise<Json[]> {
  const rows = await childRows(ctx, doc);
  if (rows.length === 0) return [];
  const state = await readState(ctx, doc);
  return Promise.all(rows.map(async (row) => renderSubagent(row, doc.id, doc.agent_id, await childFirstTask(ctx, doc, row, state))));
}

async function childHistory(ctx: Ctx, row: ChildAgentRow): Promise<HistoryMessage[]> {
  return (await readAgentHistory(getAgentStub(ctx.env, row.childAgentId))) as HistoryMessage[];
}

/** A subagent's own items: its history, as the session's items are built (its tools are camelRun builtins). */
async function subagentItems(ctx: Ctx, row: ChildAgentRow): Promise<Json[]> {
  const stub = getAgentStub(ctx.env, row.childAgentId);
  const [runState, history] = await Promise.all([stub.getRunState(), childHistory(ctx, row)]);
  // A message steered into a child's running turn (`send_message` with `steer`) belongs to that turn.
  const aliases = turnAliases(runState.runs as RunRecord[]);
  const builder = new ItemBuilder(new Set(), new Set(), { rootAgentId: row.id, turnOf: (id) => aliases.get(id) ?? id });
  for (const m of history) builder.add(m);
  return builder.items.map((b) => b.item);
}

async function subagentTurns(ctx: Ctx, doc: SessionDoc, row: ChildAgentRow): Promise<Json[]> {
  const stub = getAgentStub(ctx.env, row.childAgentId);
  const [runState, history] = await Promise.all([stub.getRunState(), childHistory(ctx, row)]);
  return turnsOf(doc.id, row.id, runState.runs as RunRecord[], history, row.id, turnAliases(runState.runs as RunRecord[]));
}

/**
 * One trace per root turn that ended (camelRun's recent-run window), oldest first: OTLP JSON built from the run, its
 * history and the runs of the children its delegate calls started (`buildTrace`).
 */
async function sessionTraces(ctx: Ctx, doc: SessionDoc): Promise<Json[]> {
  const stub = stubOf(ctx, doc);
  const [state, history, rows] = await Promise.all([
    readState(ctx, doc),
    readAgentHistory(stub, 0, true) as Promise<HistoryMessage[]>,
    doc.config.multi_agent.enabled ? childRows(ctx, doc) : Promise.resolve([] as ChildAgentRow[]),
  ]);
  const { functionNames, mcpLabels } = toolNameSets(doc.config.tools);
  const known = new Map(rows.map((r) => [r.id, r]));
  // Delegate results name the child (`id`) and its run (`runId`); only children in this agent's table are followed.
  const delegated = new Map<string, { sub: ChildAgentRow; runId: string }>();
  if (known.size > 0) {
    const byRef = (ref: unknown) =>
      isString(ref) ? (known.get(ref) ?? rows.find((r) => r.childAgentId === ref || r.childAgentKey === ref)) : undefined;
    const callArgs = new Map<string, Record<string, unknown>>();
    for (const m of history) {
      if (m.role === "assistant") for (const call of m.content.toolCalls ?? []) callArgs.set(call.id, call.args ?? {});
      if (m.role !== "tool" || !m.content.toolCallId || m.content.isError === true) continue;
      const name = String(m.content.toolName);
      if (name !== "delegate" && name !== "wait_agent") continue;
      let res: { id?: unknown; runId?: unknown };
      try {
        res = JSON.parse(String(m.content.text ?? "")) as { id?: unknown; runId?: unknown };
      } catch {
        continue;
      }
      // `delegate` answers with the child's handle and run; `wait_agent` with the run record of the child it named.
      const sub = name === "delegate" ? byRef(res.id) : byRef(callArgs.get(m.content.toolCallId)?.childId);
      const runId = name === "delegate" ? res.runId : res.id;
      if (sub && isString(runId)) delegated.set(m.content.toolCallId, { sub, runId });
    }
  }
  // A steering run is folded into its turn: no trace of its own, and its messages are in its turn's trace.
  const aliases = turnAliases(state.runs, doc.steered);
  const folded = history.map((m) => (m.runId && aliases.has(m.runId) ? { ...m, runId: aliases.get(m.runId)! } : m));
  const ended = state.runs.filter((r) => (r.status === "completed" || r.status === "failed" || r.status === "cancelled") && !aliases.has(r.id));
  const out: Json[] = [];
  for (const run of ended) {
    const children: TraceChild[] = [];
    for (const m of folded) {
      if (m.runId !== run.id || m.role !== "tool" || !m.content.toolCallId) continue;
      const d = delegated.get(m.content.toolCallId);
      if (!d) continue;
      const childRun = await getAgentStub(ctx.env, d.sub.childAgentId).getRun(d.runId).catch(() => null);
      children.push({ callId: m.content.toolCallId, subagentId: d.sub.id, run: childRun as RunRecord | null });
    }
    out.push(buildTrace({ run, history: folded, sessionId: doc.id, agentId: doc.agent_id, model: doc.config.model, children, functionNames, mcpLabels }));
  }
  return out.sort((a, b) => Number(a.created_at) - Number(b.created_at) || String(a.id).localeCompare(String(b.id)));
}

// ---- The app ----

export function createOpenAICompatHandler(internal: InternalFetch, direct: DirectHandlers) {
  const routes: Array<HttpRouter.Route<never, Auth | OpenAIRequestScope>> = [];
  const add = (
    method: Method,
    path: HttpRouter.PathInput,
    handle: (c: OpenAIRequest) => Effect.Effect<HttpResponse, unknown, Auth>,
  ) => {
    const run = Effect.fn("OpenAICompat.route")(function*() {
      const { env, exec } = yield* OpenAIRequestScope;
      const { http, params } = yield* routeParams;
      const request = yield* HttpServerRequest.toWeb(http);
      return yield* handle({ env, exec, http, request, params, url: new URL(request.url) });
    });
    const effect = run().pipe(Effect.catchCause((cause) => Effect.succeed(renderFailure(cause))));
    addRoute(routes, method, path, effect);
  };
  const authenticatedRoute: OpenAIRoute = (method, path, handle) =>
    add(method, path, (c) => Effect.flatMap(context(c, internal), (ctx) => handle(ctx, c)));
  const route = (method: Method, path: HttpRouter.PathInput, handle: (ctx: Ctx, c: OpenAIRequest) => Effect.fn.Return<HttpResponse, unknown>) =>
    authenticatedRoute(method, path, (ctx, c) => Effect.gen(() => handle(ctx, c)));
  const legacyRoute = (method: Method, path: HttpRouter.PathInput, handle: (ctx: Ctx, c: OpenAIRequest) => Promise<HttpResponse>) =>
    authenticatedRoute(method, path, (ctx, c) => compatCall(() => handle(ctx, c)));

  // -- Agents --
  route("POST", "/agents", function*(ctx, c) {
    const body = yield* readBodyEffect(c);
    const { doc } = yield* compatCall(() => createAgentDoc(ctx, body));
    return json(renderAgent(doc));
  });
  route("GET", "/agents", function*(ctx, c) {
    const q = listQuery(c);
    const page = yield* compatCall(() => docList(ctx, NS_AGENT, q));
    return json(listOf(page.docs.map((d) => renderAgent(d as AgentDoc)), page.hasMore));
  });
  // -- Environments --
  route("POST", "/agents/environments", function*(ctx, c) {
    const body = yield* readBodyEffect(c);
    const given = body.environment as Json | undefined;
    if (!given || given.type !== "openai_hosted") throw invalid("`environment.type` must be openai_hosted.", "environment.type");
    const env = (yield* expandEnvironmentTemplateEffect(ctx, given, "environment")) as Json;
    if (env !== given && Array.isArray(env.files) && env.files.length > 0 && !(Array.isArray(given.files) && given.files.length > 0)) {
      throw unsupported(
        "An environment template with `files` on a stored environment (camelRun writes files into one session's workspace: name the template in the session's inline `environment`)",
        "environment.environment_template_id",
      );
    }
    if (Array.isArray(env.files) && env.files.length > 0) {
      throw unsupported(
        "`files` on a stored environment (camelRun writes inline files into one session's workspace: pass them in the session's inline `environment`)",
        "environment.files",
      );
    }
    const resource = normalizeHostedEnvironment(env, randomId("env", 12), "environment");
    // Checked now (a size on a deployment without sizes is a 400); applied per session, as the session's.
    withContainerSize(ctx, resource, "environment");
    // Up to 10 vaults: every session created from the environment gets them (with its own `vault_ids`).
    const vaultIds = yield* compatCall(() => environmentVaultIds(ctx, body.vault_ids));
    yield* compatCall(() => putDoc(ctx, NS_ENV, String(resource.id), { environment: resource, ...(vaultIds.length > 0 ? { vault_ids: vaultIds } : {}) }));
    // Packages and setup commands build once, now: the environment is `pending` until then.
    return json(environmentInfo(resource, yield* compatCall(() => environmentBuild(ctx, resource, { start: true }))));
  });
  route("GET", "/agents/environments", function*(ctx, c) {
    const page = yield* compatCall(() => docList(ctx, NS_ENV, listQuery(c)));
    const infos = yield* compatCall(() => Promise.all(page.docs.map(async (d) => environmentInfo(d.environment as EnvironmentResource, await environmentBuild(ctx, d.environment as EnvironmentResource)))));
    return json(listOf(infos, page.hasMore));
  });
  // Before `/agents/environments/:id`, which would take `templates` for an id.
  registerTemplateEffectRoutes(authenticatedRoute, readBodyEffect, listQuery, listOf);
  route("POST", "/agents/environments/:id/files", function*(ctx, c) {
    const id = param(c, "id");
    const body = yield* readBodyEffect(c, MAX_ENV_FILE_BODY_BYTES);
    const file = yield* compatCall(() => createEnvironmentFile(ctx, id, body));
    return json(file, 201);
  });
  route("GET", "/agents/environments/:id/files", function*(ctx, c) {
    return json(yield* compatCall(() => listEnvironmentFiles(ctx, param(c, "id"), c.url.searchParams)));
  });
  route("GET", "/agents/environments/:id", function*(ctx, c) {
    const id = param(c, "id");
    const doc = yield* compatCall(() => getDoc(ctx, NS_ENV, id));
    // A session's own (inline) environment is retrievable by its id too, as at OpenAI.
    const env = doc
      ? doc.environment as EnvironmentResource
      : (yield* compatCall(() => environmentSessions(ctx, id, 1, false)))[0]?.environment as EnvironmentResource | undefined;
    if (!env) throw notFound("environment", id);
    return json(environmentInfo(env, yield* compatCall(() => environmentBuild(ctx, env))));
  });

  // -- Sessions --
  add("POST", "/agents/sessions", (c) => createSessionFast(c, internal, direct));
  route("GET", "/agents/sessions", function*(ctx, c) {
    const q = listQuery(c);
    const agentId = c.url.searchParams.get("agent_id") || null;
    const metaFilter: Record<string, string> = {};
    for (const key of new Set(c.url.searchParams.keys())) {
      const m = /^metadata\[(.+)\]$/.exec(key);
      if (m?.[1]) metaFilter[m[1]] = c.url.searchParams.get(key)!;
    }
    const filters = Object.entries(metaFilter);
    if (filters.length === 0) {
      // Unfiltered: one storage page of exactly `limit`, and its continuation is `has_more`.
      const page = yield* compatCall(() => docList(ctx, NS_SESSION, { ...q, parent: agentId }));
      const out: Json[] = [];
      for (const d of page.docs) out.push(renderSession(d as SessionDoc, yield* compatCall(() => readState(ctx, d as SessionDoc))));
      return json(listOf(out, page.hasMore));
    }
    // Filtered by metadata: scan storage pages of 100 until `limit` matches, then look ahead for one more match before
    // calling the page final. The scan reads at most 20 storage pages (2,000 sessions) per request; when it stops
    // there with storage left, `has_more` is true (the next page continues after the last session returned).
    const out: Json[] = [];
    let after = q.after;
    let hasMore = false;
    let exhausted = false;
    scan: for (let scan = 0; scan < 20; scan++) {
      const page = yield* compatCall(() => docList(ctx, NS_SESSION, { ...q, after, parent: agentId, limit: 100 }));
      for (const d of page.docs) {
        const doc = d as SessionDoc;
        after = doc.id;
        if (filters.some(([k, v]) => doc.metadata[k] !== v)) continue;
        if (out.length >= q.limit) {
          hasMore = true;
          break scan;
        }
        out.push(renderSession(doc, yield* compatCall(() => readState(ctx, doc))));
      }
      if (!page.hasMore) {
        exhausted = true;
        break;
      }
    }
    if (!hasMore && !exhausted && out.length > 0) hasMore = true;
    return json(listOf(out, hasMore));
  });
  route("GET", "/agents/sessions/:id", function*(ctx, c) {
    const doc = yield* compatCall(() => loadSession(ctx, param(c, "id")));
    return json(renderSession(doc, yield* compatCall(() => readState(ctx, doc))));
  });
  route("POST", "/agents/sessions/:id", function*(ctx, c) {
    const doc = yield* compatCall(() => loadSession(ctx, param(c, "id")));
    const body = yield* readBodyEffect(c);
    // As OpenAI: a field the update does not take is an unknown parameter (also agent fields fixed for the session,
    // such as `agent.instructions`), never ignored.
    rejectUnknownParams(body, SESSION_UPDATE_PARAMS);
    if (body.access_programs !== undefined && body.access_programs !== null) throw unsupported("Access programs (access_programs)", "access_programs");
    parseEnvironmentAndAgent(body);
    let pushAgent = false;
    if (body.agent === null) throw invalid("`agent` cannot be null.", "agent");
    if (body.agent !== undefined) {
      if (!isObject(body.agent)) throw invalid("`agent` must be an object.", "agent");
      const a = body.agent as Json;
      rejectUnknownParams(a, SESSION_AGENT_PARAMS, "agent.");
      const applied = applyConfig(a, doc.config, yield* compatCall(() => openSecrets(ctx, doc.sealed)), ctx.env, "agent.");
      doc.config = applied.config;
      doc.sealed = yield* compatCall(() => sealSecrets(ctx, applied.secrets));
      pushAgent = true;
    }
    // As OpenAI: replaces the session's vaults; null or [] clears them. Its stored environment's vaults stay.
    if (body.vault_ids !== undefined) {
      const own = yield* compatCall(() => sessionVaultIds(ctx, body.vault_ids));
      const vaults = yield* compatCall(() => combineSessionVaults(ctx, doc.vaults?.environment_ids ?? [], own, false));
      if (vaults) doc.vaults = vaults;
      else delete doc.vaults;
      pushAgent = true;
    }
    if (body.metadata !== undefined) doc.metadata = normalizeMetadata(body.metadata);
    if (body.spend_control !== undefined) doc.spend_limit = spendLimitOf(body.spend_control);
    if (body.prompt_cache_options !== undefined) doc.prompt_cache_options = (body.prompt_cache_options as Json | null) ?? null;
    if (pushAgent) yield* compatCall(() => pushSessionAgent(ctx, doc, false));
    yield* compatCall(() => saveSession(ctx, doc));
    return json(renderSession(doc, yield* compatCall(() => readState(ctx, doc))));
  });
  route("DELETE", "/agents/sessions/:id", function*(ctx, c) {
    const doc = yield* compatCall(() => loadSession(ctx, param(c, "id")));
    yield* compatCall(() => deleteSessionAgent(
      (method, path) => v2<AgentDeletionStatus>(ctx, method, path),
      `/v2/agents/${doc.camel.agentId}`,
      (error) => error instanceof OpenAICompatError && error.status === 404,
      (message) => new OpenAICompatError(503, "server_error", message, "deletion_failed"),
    ));
    yield* compatCall(() => ctx.tenant.compatDelete(NS_SESSION, doc.id));
    return json({ id: doc.id, deleted: true, object: "agent.session.deleted" });
  });

  // -- Events --
  route("POST", "/agents/sessions/:id/events", function*(ctx, c) {
    const doc = yield* compatCall(() => loadSession(ctx, param(c, "id")));
    const body = yield* readBodyEffect(c);
    const events = body.events;
    if (!Array.isArray(events) || events.length === 0 || events.length > MAX_EVENTS_PER_POST) {
      throw invalid(`\`events\` must be an array of 1 to ${MAX_EVENTS_PER_POST} events.`, "events");
    }
    const idem = c.request.headers.get("idempotency-key") ?? undefined;
    if (idem !== undefined && idem.length > 256) throw invalid("Idempotency-Key is at most 256 characters.");
    if (idem && doc.seen_keys.some(([k]) => k === idem)) return HttpServerResponse.empty({ status: 202 });
    // A rotated, added or deleted vault credential takes effect at the next turn (`compat/openai/vaults.ts`).
    if ((yield* compatCall(() => vaultBindingChanged(ctx, doc))) || (yield* vaultEnvChangedEffect(ctx, doc))) {
      yield* compatCall(() => pushSessionAgent(ctx, doc, false, false));
    }
    let state = yield* compatCall(() => readState(ctx, doc));
    let index = 0;
    for (const raw of events) {
      const ev = raw as Json;
      const param = `events[${index}]`;
      if (!ev || typeof ev !== "object") throw invalid("Each event is an object.", param);
      switch (ev.type) {
        case "agent.session.input.message": {
          const { prompt, images } = parseInput(ev.input, `${param}.input`);
          const inputImages = yield* compatCall(() => readInputImages(ctx, camelModel(doc.config.model), images, `${param}.input`));
          const files = yield* compatCall(() => attachInputImages(ctx, doc, inputImages));
          yield* compatCall(() => startTurn(ctx, doc, state, prompt, idem ? (events.length > 1 ? `${idem}:${index}` : idem) : undefined, files));
          state = yield* compatCall(() => readState(ctx, doc));
          break;
        }
        case "agent.session.input.cancel": {
          yield* compatCall(() => v2(ctx, "POST", `/v2/agents/${doc.camel.agentId}/abort`, {}));
          state = yield* compatCall(() => readState(ctx, doc));
          break;
        }
        case "agent.session.input.tool_result": {
          if (!isNonEmptyString(ev.call_id)) throw invalid("`call_id` is required.", `${param}.call_id`);
          if (!isBoolean(ev.success)) throw invalid("`success` must be a boolean.", `${param}.success`);
          const input = state.pending.find((p) => p.toolCallId === ev.call_id && p.prompt.clientTool === true);
          if (!input || (isNonEmptyString(ev.turn_id) && ev.turn_id !== input.runId)) {
            throw invalid(`Unknown pending tool call: ${ev.call_id}`, `${param}.call_id`);
          }
          const answer = yield* compatCall(() => functionAnswer(ctx, doc, ev, input.toolCallId, `${param}.output`));
          yield* compatCall(() =>
            v2(ctx, "POST", `/v2/agents/${doc.camel.agentId}/inputs/${encodeURIComponent(input.id)}`, { answer, wait: false }),
          ).pipe(
            Effect.mapError((err) => err instanceof OpenAICompatError && err.code === "input_already_resolved"
              ? invalid(`Unknown pending tool call: ${ev.call_id}`, `${param}.call_id`)
              : err),
          );
          state = yield* compatCall(() => readState(ctx, doc));
          break;
        }
        case "agent.session.input.mcp_approval_request_result":
        case "agent.session.input.computer_use_approval_request_result":
          throw invalid(`Unknown approval request: ${String(ev.request_id)}`, `${param}.request_id`);
        default:
          throw invalid(`Unknown event type '${String(ev.type)}'.`, `${param}.type`);
      }
      index++;
    }
    if (idem) doc.seen_keys = [...doc.seen_keys, [idem, yield* Clock.currentTimeMillis] as [string, number]].slice(-100);
    doc.last_active_at = yield* Clock.currentTimeMillis;
    yield* compatCall(() => saveSession(ctx, doc));
    return HttpServerResponse.empty({ status: 202 });
  });
  authenticatedRoute("GET", "/agents/sessions/:id/events", (ctx, c) =>
    Effect.flatMap(compatCall(() => loadSession(ctx, param(c, "id"))), (doc) =>
      sessionEventStreamEffect(streamDeps(ctx, doc), { signal: c.request.signal, endWhenIdle: false, maxMs: STREAM_MAX_MS })));

  // Query validation precedes the session lookup for paged reads.
  const sessionPage = (ctx: Ctx, c: OpenAIRequest, read: (doc: SessionDoc) => Promise<Json[]>) => compatCall(async () => {
    const q = listQuery(c);
    return json(pageOf(await read(await loadSession(ctx, param(c, "id"))), q));
  });
  const subagentPage = (ctx: Ctx, c: OpenAIRequest, read: (doc: SessionDoc, row: ChildAgentRow) => Promise<Json[]>) =>
    sessionPage(ctx, c, async (doc) => read(doc, (await loadSubagent(ctx, doc, param(c, "subId"))).row));
  const turnById = (turns: Json[], id: string) => {
    const turn = turns.find((candidate) => candidate.id === id);
    if (!turn) throw notFound("turn", id);
    return json(turn);
  };

  // -- History: items, turns --
  authenticatedRoute("GET", "/agents/sessions/:id/items", (ctx, c) =>
    sessionPage(ctx, c, async (doc) => (await sessionItems(ctx, doc)).items));
  authenticatedRoute("GET", "/agents/sessions/:id/turns", (ctx, c) =>
    sessionPage(ctx, c, (doc) => sessionTurns(ctx, doc)));
  legacyRoute("GET", "/agents/sessions/:id/turns/:turnId", async (ctx, c) => {
    const doc = await loadSession(ctx, param(c, "id"));
    return turnById(await sessionTurns(ctx, doc), param(c, "turnId"));
  });
  route("GET", "/agents/sessions/:id/turns/:turnId/items", function*(ctx, c) {
    const q = listQuery(c);
    const doc = yield* compatCall(() => loadSession(ctx, param(c, "id")));
    const { items } = yield* compatCall(() => sessionItems(ctx, doc));
    const turnItems = items.filter((i) => i.turn_id === param(c, "turnId"));
    if (turnItems.length === 0) {
      const state = yield* compatCall(() => readState(ctx, doc));
      if (!state.runs.some((r) => r.id === param(c, "turnId"))) throw notFound("turn", param(c, "turnId"));
    }
    return json(pageOf(turnItems, q));
  });

  // -- Artifacts --
  route("GET", "/agents/sessions/:id/artifacts", function*(ctx, c) {
    const q = listQuery(c);
    const doc = yield* compatCall(() => loadSession(ctx, param(c, "id")));
    const environmentId = c.url.searchParams.get("environment_id");
    yield* compatCall(() => publishArtifacts(ctx, doc));
    if (environmentId && environmentId !== String((doc.environment as Json).id ?? "none")) return json(listOf([], false));
    const after = q.after;
    if (after) yield* compatCall(() => loadArtifactDoc(ctx, doc, after));
    const page = yield* compatCall(() => docList(ctx, NS_ARTIFACT, { parent: doc.id, after, limit: q.limit, order: q.order }));
    return json(listOf(page.docs.map((d) => (d as ArtifactDoc).artifact), page.hasMore));
  });
  const loadArtifact = async (ctx: Ctx, c: OpenAIRequest) => {
    const doc = await loadSession(ctx, param(c, "id"));
    await publishArtifacts(ctx, doc);
    return { doc, art: await loadArtifactDoc(ctx, doc, param(c, "artifactId")) };
  };
  route("GET", "/agents/sessions/:id/artifacts/:artifactId", function*(ctx, c) {
    return json((yield* compatCall(() => loadArtifact(ctx, c))).art.artifact);
  });
  route("GET", "/agents/sessions/:id/artifacts/:artifactId/content", function*(ctx, c) {
    const { art } = yield* compatCall(() => loadArtifact(ctx, c));
    const size = Number(art.artifact.size_bytes);
    if (size > MAX_ARTIFACT_BYTES) throw invalid(`Artifacts larger than ${MAX_ARTIFACT_BYTES} bytes cannot be downloaded here.`);
    const { repoId, commit, path } = art.source;
    // The commit the turn ended at, never the live workspace: the bytes this id was published with.
    const file = yield* compatCall(() => v2<{ size: number; content: string | null; base64: string | null }>(
      ctx,
      "GET",
      `/v2/repos/${encodeURIComponent(repoId)}/files?path=${encodeURIComponent(path)}&at=${encodeURIComponent(commit)}&limit=${size + 1}`,
    ));
    const bytes = file.base64 !== null && file.base64 !== undefined
      ? Uint8Array.from(atob(file.base64), (ch) => ch.charCodeAt(0))
      : new TextEncoder().encode(file.content ?? "");
    if (bytes.byteLength !== size) {
      throw new OpenAICompatError(500, "server_error", `Artifact ${String(art.artifact.id)}: read ${bytes.byteLength} bytes, expected ${size}.`, "artifact_snapshot_mismatch");
    }
    return HttpServerResponse.uint8Array(bytes, { contentType: "application/octet-stream" });
  });
  route("DELETE", "/agents/sessions/:id/artifacts/:artifactId", function*(ctx, c) {
    const { art } = yield* compatCall(() => loadArtifact(ctx, c));
    // The turn's marker stays, so the artifact is not published again; the file stays in the workspace, as at OpenAI.
    yield* compatCall(() => ctx.tenant.compatDelete(NS_ARTIFACT, String(art.artifact.id)));
    return json({ id: art.artifact.id, deleted: true, object: "agent.session.artifact.deleted" });
  });

  // -- Subagents (the children the session agent delegated to) and traces (one per ended root turn) --
  authenticatedRoute("GET", "/agents/sessions/:id/traces", (ctx, c) =>
    sessionPage(ctx, c, (doc) => sessionTraces(ctx, doc)));
  authenticatedRoute("GET", "/agents/sessions/:id/subagents", (ctx, c) =>
    sessionPage(ctx, c, (doc) => listSubagents(ctx, doc)));
  route("GET", "/agents/sessions/:id/subagents/:subId", function*(ctx, c) {
    const doc = yield* compatCall(() => loadSession(ctx, param(c, "id")));
    const { row } = yield* compatCall(() => loadSubagent(ctx, doc, param(c, "subId")));
    return json(renderSubagent(row, doc.id, doc.agent_id, yield* compatCall(() => childFirstTask(ctx, doc, row))));
  });
  authenticatedRoute("GET", "/agents/sessions/:id/subagents/:subId/items", (ctx, c) =>
    subagentPage(ctx, c, (_doc, row) => subagentItems(ctx, row)));
  authenticatedRoute("GET", "/agents/sessions/:id/subagents/:subId/turns", (ctx, c) =>
    subagentPage(ctx, c, (doc, row) => subagentTurns(ctx, doc, row)));
  legacyRoute("GET", "/agents/sessions/:id/subagents/:subId/turns/:turnId", async (ctx, c) => {
    const doc = await loadSession(ctx, param(c, "id"));
    const { row } = await loadSubagent(ctx, doc, param(c, "subId"));
    return turnById(await subagentTurns(ctx, doc, row), param(c, "turnId"));
  });
  route("GET", "/agents/sessions/:id/subagents/:subId/turns/:turnId/items", function*(ctx, c) {
    const q = listQuery(c);
    const doc = yield* compatCall(() => loadSession(ctx, param(c, "id")));
    const sub = yield* compatCall(() => loadSubagent(ctx, doc, param(c, "subId")));
    const turnId = param(c, "turnId");
    const items = (yield* compatCall(() => subagentItems(ctx, sub.row))).filter((i) => i.turn_id === turnId);
    if (items.length === 0 && !(yield* compatCall(() => subagentTurns(ctx, doc, sub.row))).some((t) => t.id === turnId)) throw notFound("turn", turnId);
    return json(pageOf(items, q));
  });
  route("*", "/agents/sessions/:id/subagents/:subId/*", function*(ctx, c) {
    yield* compatCall(() => loadSession(ctx, param(c, "id")));
    throw new OpenAICompatError(404, "invalid_request_error", `Unknown route: ${c.request.method} ${c.url.pathname}.`, "unknown_url");
  });

  // -- Automations --
  const renderAutomation = (d: AutomationDoc) => d.automation;
  const loadAutomation = async (ctx: Ctx, id: string) => {
    const d = await getDoc<AutomationDoc>(ctx, NS_AUTOMATION, id);
    if (!d) throw notFound("automation", id);
    return d;
  };
  const isNewSession = (d: AutomationDoc) => (d.automation.target as Json).type === "new_session";
  const saveAutomation = (ctx: Ctx, d: AutomationDoc) => {
    return putDoc(ctx, NS_AUTOMATION, String(d.automation.id), d, {
      parent: automationParent(d),
      createdAt: Number(d.automation.created_at) * 1000,
    });
  };
  /**
   * Starts (or stops) what fires an automation: its facade timer, whose occurrences run as durable tasks. A TenantDO
   * still on code from before 2026-12-02 (a deferred update) cannot fire an `existing_session` timer: there the
   * automation stays a camelRun schedule on its session's agent, which that object adopts onto a timer once it updates.
   */
  const arm = async (ctx: Ctx, d: AutomationDoc) => {
    const active = d.automation.status === "active";
    const legacySchedule = !isNewSession(d) && !(await timersFireExistingSessions(ctx));
    if (active && !legacySchedule) {
      // A deployment without an engine for the occurrences refuses the automation rather than never firing it (the
      // engine's own 503: workflows_not_configured, durable_task_engine_not_selected, ...).
      try {
        durableTask(ctx.env, "openai_automation");
      } catch (error) {
        if (!(error instanceof ApiError)) throw error;
        throw new OpenAICompatError(503, "server_error", `Automations cannot run here: ${error.message}`, error.code);
      }
    }
    if (d.camel.scheduleId && d.camel.agentId) await v2(ctx, "DELETE", `/v2/agents/${d.camel.agentId}/schedules/${d.camel.scheduleId}`).catch(() => {});
    d.camel.scheduleId = null;
    if (legacySchedule) {
      await ctx.tenant.compatTimerSet(NS_AUTOMATION, String(d.automation.id), null);
      d.camel.scheduleId = active && d.camel.agentId ? await scheduleFor(ctx, d.automation, d.camel.agentId) : null;
      return;
    }
    await ctx.tenant.compatTimerSet(NS_AUTOMATION, String(d.automation.id), active ? nextOccurrence(d.automation, Date.now()) : null);
  };
  const sealRequest = async (ctx: Ctx, d: AutomationDoc, request: Json) => {
    d.camel.requestSealed = await sealSecret(JSON.stringify(request), vaultSecret(ctx.env));
    d.camel.origin = ctx.origin;
  };
  legacyRoute("POST", "/agents/automations", async (ctx, c) => {
    const { automation, session, request } = await normalizeAutomation(ctx, await Effect.runPromise(readBodyEffect(c)), null);
    const id = randomId("auto", 12);
    automation.id = id;
    automation.object = "agent.automation";
    automation.created_at = nowSec();
    automation.created_by = { type: "developer" };
    automation.status = "active";
    automation.pause_reason = null;
    const d: AutomationDoc = { automation, camel: { agentId: session?.camel.agentId ?? null, scheduleId: null }, invocations: [] };
    if (request) {
      // The automation's own key: each fire creates its session as a request would, after this request's key is gone.
      const key = await mintTenantApiKey(ctx.auth.tenantId);
      await ctx.tenant.createApiKey({ id: key.id, name: `openai-automation:${id}`, prefix: key.prefix, keyHash: key.keyHash, scopes: ["*"] });
      d.camel.keyId = key.id;
      d.camel.keySealed = await sealSecret(key.token, vaultSecret(ctx.env));
      await sealRequest(ctx, d, request);
    }
    try {
      await saveAutomation(ctx, d);
      await arm(ctx, d);
      await saveAutomation(ctx, d);
    } catch (err) {
      if (d.camel.keyId) await ctx.tenant.deleteApiKey(d.camel.keyId).catch(() => false);
      await ctx.tenant.compatDelete(NS_AUTOMATION, id).catch(() => false);
      throw err;
    }
    return json(renderAutomation(d));
  });
  legacyRoute("GET", "/agents/automations", async (ctx, c) => {
    const page = await docList(ctx, NS_AUTOMATION, { ...listQuery(c), parent: c.url.searchParams.get("session_id") || null });
    return json(listOf(page.docs.map((d) => renderAutomation(d as AutomationDoc)), page.hasMore));
  });
  legacyRoute("GET", "/agents/automations/:id", async (ctx, c) => json(renderAutomation(await loadAutomation(ctx, param(c, "id")))));
  legacyRoute("POST", "/agents/automations/:id", async (ctx, c) => {
    const d = await loadAutomation(ctx, param(c, "id"));
    const body = await Effect.runPromise(readBodyEffect(c));
    rejectUnknownParams(body, AUTOMATION_UPDATE_PARAMS);
    const { automation, session, request } = await normalizeAutomation(ctx, body, d);
    d.automation = automation;
    if (session && session.camel.agentId !== d.camel.agentId) {
      // Another target session: the schedule on the previous one's agent goes first.
      if (d.camel.scheduleId && d.camel.agentId) await v2(ctx, "DELETE", `/v2/agents/${d.camel.agentId}/schedules/${d.camel.scheduleId}`).catch(() => {});
      d.camel = { ...d.camel, agentId: session.camel.agentId, scheduleId: null };
    }
    if (request) await sealRequest(ctx, d, request);
    // A one-time automation that already fired is finished: nothing to arm.
    if (automation.status !== "completed") await arm(ctx, d);
    await saveAutomation(ctx, d);
    return json(renderAutomation(d));
  });
  legacyRoute("POST", "/agents/automations/:id/pause", async (ctx, c) => {
    const d = await loadAutomation(ctx, param(c, "id"));
    if (d.automation.status === "completed") throw invalid("A completed one-time automation cannot be paused.", null, "automation_completed");
    d.automation.status = "paused";
    await arm(ctx, d);
    await saveAutomation(ctx, d);
    return json(renderAutomation(d));
  });
  legacyRoute("POST", "/agents/automations/:id/resume", async (ctx, c) => {
    const d = await loadAutomation(ctx, param(c, "id"));
    if (d.automation.status === "completed") throw invalid("A completed one-time automation cannot be resumed.", null, "automation_completed");
    if (d.automation.type === "once" && Number(d.automation.run_at) * 1000 <= Date.now()) {
      throw invalid("This one-time automation's `run_at` has passed: update it to a future `run_at` before resuming.", "run_at");
    }
    d.automation.status = "active";
    d.automation.pause_reason = null;
    await arm(ctx, d);
    await saveAutomation(ctx, d);
    return json(renderAutomation(d));
  });
  legacyRoute("DELETE", "/agents/automations/:id", async (ctx, c) => {
    const d = await loadAutomation(ctx, param(c, "id"));
    d.automation.status = "paused";
    await arm(ctx, d);
    if (d.camel.keyId) await ctx.tenant.deleteApiKey(d.camel.keyId).catch(() => false);
    await ctx.tenant.compatDelete(NS_AUTOMATION, String(d.automation.id));
    await ctx.tenant.compatDeleteByParent(NS_INVOCATION, String(d.automation.id));
    return json({ id: d.automation.id, deleted: true, object: "agent.automation.deleted" });
  });
  legacyRoute("POST", "/agents/automations/:id/invocations", async (ctx, c) => {
    const d = await loadAutomation(ctx, param(c, "id"));
    const inv: Json = {
      id: randomId("inv", 12),
      object: "agent.automation.invocation",
      automation_id: d.automation.id,
      created_at: nowSec(),
      error: null,
      scheduled_at: null,
      session_id: null,
      skip_reason: null,
      source: { type: "manual" },
      status: "queued",
    };
    if (isNewSession(d)) {
      // As a scheduled fire, now: a manual invocation leaves the schedule (and a one-time run) as it is.
      Object.assign(inv, await deliverNewSession(ctx.env, ctx.exec, ctx.internal, d, String(inv.id)));
    } else {
      const session = await loadSession(ctx, String((d.automation.target as Json).session_id));
      inv.session_id = session.id;
      try {
        await startTurn(ctx, session, await readState(ctx, session), String((d.automation.target as Json).instructions), undefined);
        await saveSession(ctx, session);
        inv.status = "completed";
      } catch (err) {
        inv.status = "failed";
        inv.error = { code: err instanceof OpenAICompatError ? (err.code ?? "failed") : "failed", message: err instanceof Error ? err.message : String(err) };
      }
    }
    if (await getDoc(ctx, NS_AUTOMATION, String(d.automation.id))) await putInvocation(ctx.tenant, String(d.automation.id), inv);
    return json(inv);
  });
  legacyRoute("GET", "/agents/automations/:id/invocations", async (ctx, c) => {
    const d = await loadAutomation(ctx, param(c, "id"));
    return json(pageOf(await automationInvocations(ctx.tenant, d), listQuery(c)));
  });
  legacyRoute("GET", "/agents/automations/:id/invocations/:invId", async (ctx, c) => {
    const d = await loadAutomation(ctx, param(c, "id"));
    const inv = (await automationInvocations(ctx.tenant, d)).find((i) => i.id === param(c, "invId"));
    if (!inv) throw notFound("invocation", param(c, "invId"));
    return json(inv);
  });

  // -- Vaults: static bearer credentials for MCP servers (`compat/openai/vaults.ts`). --
  registerVaultRoutes(authenticatedRoute, readBodyEffect);
  route("*", "/assistants", function*() {
    throw new OpenAICompatError(410, "invalid_request_error", "The Assistants API was shut down on 2026-08-26; use the Agents API.", "gone");
  });
  route("*", "/assistants/*", function*() {
    throw new OpenAICompatError(410, "invalid_request_error", "The Assistants API was shut down on 2026-08-26; use the Agents API.", "gone");
  });

  // -- Files (`files.ts`): uploads that input_image, environment files and function outputs name by `file_id` --
  route("POST", "/files", function*(ctx, c) {
    const declared = Number(c.request.headers.get("content-length"));
    if (Number.isFinite(declared) && declared > MAX_FILE_BYTES + 64 * 1024) throw tooLarge();
    const form = yield* Effect.tryPromise({
      try: () => c.request.formData(),
      catch: () => invalid("Send the file as multipart/form-data with `file` and `purpose` fields.", "file"),
    });
    const purpose = parsePurpose(form.get("purpose"));
    const expiresInS = parseExpiresAfter(form.get("expires_after[anchor]"), form.get("expires_after[seconds]"));
    const part = form.get("file");
    if (!part || typeof part === "string") throw invalid("`file` is required: the file's bytes as a multipart file part.", "file");
    const blob = part as File;
    if (blob.size > MAX_FILE_BYTES) throw tooLarge();
    const bytes = new Uint8Array((yield* compatCall(() => blob.arrayBuffer())));
    const { file } = yield* putFileEffect(ctx.env, ctx.tenant, ctx.auth.tenantId, {
      bytes,
      filename: parseFilename(blob.name),
      purpose,
      mimeType: blob.type || "application/octet-stream",
      expiresInS,
    }).pipe(Effect.mapError(compatFailure));
    return json(file);
  });
  route("GET", "/files", function*(ctx, c) {
    const { after, limit, order } = paginationParams(c.url.searchParams, 10_000, 10_000);
    const purpose = c.url.searchParams.get("purpose");
    if (purpose !== null && !USABLE_PURPOSES.has(purpose)) return json(listOf([], false));
    // A page holds at most 1000 files (camelRun's document page); `has_more` and `after` page on, as the SDK does.
    const page = yield* compatCall(() => ctx.tenant.compatList(NS_FILE, {
      parent: purpose ?? null,
      afterId: after,
      limit: Math.min(limit, 1000),
      order,
    }));
    const now = Math.floor((yield* Clock.currentTimeMillis) / 1000);
    const data = page.docs.map((d) => (d as OpenAIFileDoc).file).filter((f) => !(isNumber(f.expires_at) && f.expires_at <= now));
    return json(listOf(data, page.next !== null));
  });
  route("GET", "/files/:id", function*(ctx, c) {
    return json((yield* loadFileEffect(ctx.tenant, param(c, "id")).pipe(Effect.mapError(compatFailure))).file);
  });
  route("GET", "/files/:id/content", function*(ctx, c) {
    return webResponse(yield* fileContentEffect(ctx.env, ctx.tenant, ctx.auth.tenantId, param(c, "id")).pipe(Effect.mapError(compatFailure)));
  });
  route("DELETE", "/files/:id", function*(ctx, c) {
    return json(yield* deleteFileEffect(ctx.env, ctx.tenant, ctx.auth.tenantId, param(c, "id")).pipe(Effect.mapError(compatFailure)));
  });

  // -- Import from OpenAI --
  route("POST", "/_camelrun/import", function*(ctx, c) {
    const body = yield* readBodyEffect(c);
    return json(yield* importFromOpenAIEffect(ctx, body).pipe(Effect.mapError(compatFailure)));
  });

  // -- Agents by id (after every /agents/<word> route above) --
  route("GET", "/agents/:id", function*(ctx, c) {
    const agent = yield* compatCall(() => loadAgent(ctx, agentParam(c)));
    return json(renderAgent(agent));
  });
  route("POST", "/agents/:id", function*(ctx, c) {
    const doc = yield* compatCall(() => loadAgent(ctx, agentParam(c)));
    const body = yield* readBodyEffect(c);
    const { config, secrets } = applyConfig(body, doc.config, yield* compatCall(() => openSecrets(ctx, doc.sealed)), ctx.env);
    const name = body.name !== undefined ? agentName(body.name) : doc.name;
    const metadata = body.metadata !== undefined ? normalizeMetadata(body.metadata) : doc.metadata;
    if (JSON.stringify([config, name, metadata]) !== JSON.stringify([doc.config, doc.name, doc.metadata]) || body.tools !== undefined) {
      doc.versions = [...doc.versions, { version: doc.version, updated_at: doc.updated_at, config: doc.config }].slice(-20);
      doc.version += 1;
      doc.config = config;
      doc.name = name;
      doc.metadata = metadata;
      doc.sealed = yield* compatCall(() => sealSecrets(ctx, secrets));
      doc.updated_at = yield* Clock.currentTimeMillis;
      yield* compatCall(() => putDoc(ctx, NS_AGENT, doc.id, doc, { createdAt: doc.created_at }));
    }
    return json(renderAgent(doc));
  });
  route("DELETE", "/agents/:id", function*(ctx, c) {
    const id = agentParam(c);
    if (!(yield* compatCall(() => ctx.tenant.compatDelete(NS_AGENT, id)))) throw notFound("agent", id);
    return json({ id, deleted: true, object: "agent.deleted" });
  });

  route("*", "*", function*(_ctx, c) {
    throw new OpenAICompatError(404, "invalid_request_error", `Unknown route: ${c.request.method} ${c.url.pathname}. camelRun serves the OpenAI Agents API (beta agents=v1) here.`, "unknown_url");
  });
  const layer = HttpRouter.addAll(routes, { prefix: "/openai/v1" }).pipe(Layer.provideMerge(Auth.layer));
  return compatWebHandler(layer, OpenAIRequestScope, (_request, env, exec) => ({ env, exec }), { decodeStaticPath: true });
}
