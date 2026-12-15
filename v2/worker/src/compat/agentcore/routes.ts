/**
 * AWS Bedrock AgentCore compatibility, mounted from the Worker's fetch handler:
 *
 *   /agentcore/*          AgentCore data plane (`bedrock-agentcore`): the Memory API. Point the SDK here:
 *                           AWS_ENDPOINT_URL_BEDROCK_AGENTCORE=https://run.camelai.com/agentcore
 *   /agentcore/control/*  AgentCore control plane (`bedrock-agentcore-control`): memory resources only.
 *                           AWS_ENDPOINT_URL_BEDROCK_AGENTCORE_CONTROL=https://run.camelai.com/agentcore/control
 *   /v2/agentcore/access-keys      mint/list/revoke SigV4 access keys (camelRun bearer auth)
 *   /v2/import/agentcore           the migration importer (camelRun bearer auth)
 *
 * `AGENTCORE_COMPAT_ENABLED=false` (also 0/off/no) answers 404 on all of these; unset means enabled. That is the
 * forward-recovery switch: AgentCoreDO's class export, binding and migration stay, only the routes go away
 * (v2/docs/compat/agentcore.md, "Recovery").
 *
 * Every other AgentCore operation is answered by name with an AWS-style `NotImplementedException`.
 * InvokeAgentRuntime is deliberately not emulated: AgentCore Runtime runs the customer's own container, and
 * camelRun runs camelRun agents. See v2/docs/compat/agentcore.md.
 */
import { authenticateRequest } from "../../auth.ts";
import { createTenantToken, deleteTenantToken } from "../../tokens.ts";
import { errorResponse } from "../../lib/api-error-response.ts";
import { ApiError, extractApiError, type AuthContext, type Env } from "../../types.ts";
import {
  agentCoreStub,
  identifyCaller,
  mintAccessKeyId,
  mintSecretAccessKey,
  requireAgentCoreScope,
  sealAccessKey,
} from "./caller.ts";
import { BodyTooLargeError, readBytesLimited } from "./body.ts";
import { AwsError, awsErrorResponse, toAwsError } from "./errors.ts";
import { readImportBody, runAgentCoreImport, type InternalFetch } from "./importer.ts";
import { CONTROL_PLANE_HANDLERS, DATA_PLANE_HANDLERS, type OpContext } from "./memory.ts";
import { CONTROL_PLANE_OPERATIONS, DATA_PLANE_OPERATIONS } from "./operations.ts";
import { keyManagerRefusal } from "./policy.ts";
import { parseSigV4Authorization } from "./sigv4.ts";
import type { JsonObject } from "./store.ts";

import { CONTROL_PREFIX, DATA_PREFIX, isAgentCorePath } from "./paths.ts";

export { CONTROL_PREFIX, DATA_PREFIX, isAgentCorePath };
const MAX_BODY = 2 * 1024 * 1024;
/** POST /v2/agentcore/access-keys takes `{ name, scopes }`; nothing legitimate is near this. */
const MAX_ACCESS_KEY_BODY = 8 * 1024;

/** The kill switch for every AgentCore route. Unset (the default) means enabled. */
export function agentCoreEnabled(env: Env): boolean {
  const v = env.AGENTCORE_COMPAT_ENABLED;
  return v === undefined || !/^(false|0|off|no)$/i.test(v.trim());
}

interface CompiledOp {
  name: string;
  method: string;
  re: RegExp;
  keys: string[];
  literals: number;
}

function compile(ops: ReadonlyArray<readonly [string, string, string]>): Map<string, CompiledOp[]> {
  const byMethod = new Map<string, CompiledOp[]>();
  for (const [name, method, uri] of ops) {
    const keys: string[] = [];
    let literals = 0;
    const segs = uri.replace(/\/+$/, "").split("/").filter(Boolean).map((seg) => {
      const m = /^\{([A-Za-z0-9_]+)(\+?)\}$/.exec(seg);
      if (m) {
        keys.push(m[1]!);
        return m[2] ? "(.+)" : "([^/]+)";
      }
      literals++;
      return seg.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    });
    const list = byMethod.get(method) ?? [];
    list.push({ name, method, keys, literals, re: new RegExp(`^/${segs.join("/")}/?$`) });
    byMethod.set(method, list);
  }
  for (const list of byMethod.values()) list.sort((a, b) => b.literals - a.literals);
  return byMethod;
}

let dataOps: Map<string, CompiledOp[]> | null = null;
let controlOps: Map<string, CompiledOp[]> | null = null;

export function matchOperation(plane: "data" | "control", method: string, path: string): { name: string; params: Record<string, string> } | null {
  const ops = plane === "data" ? (dataOps ??= compile(DATA_PLANE_OPERATIONS)) : (controlOps ??= compile(CONTROL_PLANE_OPERATIONS));
  for (const op of ops.get(method) ?? []) {
    const m = op.re.exec(path || "/");
    if (!m) continue;
    const params: Record<string, string> = {};
    op.keys.forEach((k, i) => {
      try {
        params[k] = decodeURIComponent(m[i + 1]!);
      } catch {
        params[k] = m[i + 1]!;
      }
    });
    return { name: op.name, params };
  }
  return null;
}

const ALTERNATIVES: Record<string, string> = {
  InvokeAgentRuntime: "AgentCore Runtime runs your container; camelRun runs camelRun agents. Import the runtime (POST /v2/import/agentcore) and call POST /v2/agents/:key/runs",
  InvokeAgentRuntimeCommand: "use a camelRun agent with the bash builtin",
  StopRuntimeSession: "use POST /v2/agents/:key/abort",
  InvokeHarness: "import the harness (POST /v2/import/agentcore) and call POST /v2/agents/:key/runs",
  InvokeCodeInterpreter: "use the camelRun bash/codemode builtins",
  StartCodeInterpreterSession: "use the camelRun bash/codemode builtins",
  StartBrowserSession: "use the camelRun browser builtin",
  InvokeBrowser: "use the camelRun browser builtin",
  GetResourceOauth2Token: "use MCP OAuth or camelRun provider keys",
  GetResourceApiKey: "use camelRun provider keys (PUT /v2/providers/:provider)",
  GetWorkloadAccessToken: "camelRun signs calls to MCP servers with auth: { type: \"runtime\" } with its tool identity (GET /v2/.well-known/jwks.json); webhook tools are not signed",
  StartMemoryExtractionJob: "camelRun does not run managed extraction; write records with BatchCreateMemoryRecords",
};

/** A stable, fake 12-digit account id per tenant so returned ARNs look like ARNs. */
async function accountIdFor(tenantId: string): Promise<string> {
  const d = new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(`agentcore-account:${tenantId}`)));
  let n = 0n;
  for (const b of d.slice(0, 8)) n = (n << 8n) | BigInt(b);
  return (n % 900_000_000_000n + 100_000_000_000n).toString();
}

async function readBody(req: Request): Promise<Uint8Array> {
  try {
    return await readBytesLimited(req, MAX_BODY);
  } catch (err) {
    if (err instanceof BodyTooLargeError) throw new AwsError(413, "ValidationException", `Request body over ${MAX_BODY} bytes`, "FieldValidationFailed");
    throw err;
  }
}

async function handleAws(request: Request, env: Env, plane: "data" | "control", prefix: string): Promise<Response> {
  const requestId = crypto.randomUUID();
  try {
    const url = new URL(request.url);
    const path = url.pathname.slice(prefix.length) || "/";
    const body = await readBody(request);
    // Authenticate before revealing anything about the route.
    const caller = await identifyCaller(env, request, url, body);
    const op = matchOperation(plane, request.method, path);
    if (!op) throw new AwsError(404, "UnknownOperationException", `No AgentCore ${plane === "data" ? "" : "control "}operation matches ${request.method} ${path}`);
    const handlers = plane === "data" ? DATA_PLANE_HANDLERS : CONTROL_PLANE_HANDLERS;
    const handler = Object.hasOwn(handlers, op.name) ? handlers[op.name] : undefined;
    if (!handler) {
      const alt = Object.hasOwn(ALTERNATIVES, op.name) ? ALTERNATIVES[op.name] : undefined;
      throw new AwsError(501, "NotImplementedException", `camelRun's AgentCore facade does not implement ${op.name}.${alt ? ` Instead, ${alt}.` : " See the camelRun guide docs/guides/migrate-from-bedrock-agentcore.md."}`);
    }
    requireAgentCoreScope(caller.auth, handler.write);
    let json: JsonObject = {};
    if (body.byteLength) {
      try {
        const parsed = JSON.parse(new TextDecoder().decode(body)) as unknown;
        if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) throw new Error("not an object");
        json = parsed as JsonObject;
      } catch {
        throw new AwsError(400, "ValidationException", "Request body must be a JSON object", "CannotParse");
      }
    }
    const auth = request.headers.get("authorization") ?? "";
    const region = parseSigV4Authorization(auth)?.region ?? "us-east-1";
    const ctx: OpContext = {
      stub: agentCoreStub(env, caller.auth.tenantId),
      params: op.params,
      query: url.searchParams,
      body: json,
      region: /^[a-z0-9-]{1,32}$/.test(region) ? region : "us-east-1",
      accountId: await accountIdFor(caller.auth.tenantId),
    };
    const result = await handler.run(ctx);
    return new Response(JSON.stringify(result.body), {
      status: result.status,
      headers: { "content-type": "application/json", "x-amzn-requestid": requestId },
    });
  } catch (err) {
    return awsErrorResponse(toAwsError(err), requestId);
  }
}

function bearerOf(req: Request): string {
  const m = /^Bearer\s+(\S+)$/i.exec(req.headers.get("authorization") ?? "");
  if (!m) throw new ApiError(401, "unauthorized", "Missing Bearer token");
  return m[1]!;
}

function camelError(err: unknown): Response {
  if (err instanceof AwsError) return errorResponse(err.status, err.type === "ValidationException" ? "invalid_request" : err.type, err.message);
  const api = extractApiError(err);
  if (api) return errorResponse(api.status, api.code, api.message);
  return errorResponse(500, "internal_error", "Internal error");
}

function parseAccessKeyFields(body: Record<string, unknown>): { name: string; scopes: string[] } {
  let name = "agentcore-sigv4";
  if (body.name !== undefined) {
    if (typeof body.name !== "string" || !body.name.trim() || body.name.length > 100 || /[\u0000-\u001f]/.test(body.name)) throw new ApiError(400, "invalid_request", "`name` must be 1 to 100 printable characters");
    name = body.name.trim();
  }
  let scopes = ["agentcore:*"];
  if (body.scopes !== undefined) {
    if (!Array.isArray(body.scopes) || body.scopes.length === 0 || body.scopes.length > 32 || !body.scopes.every((x) => typeof x === "string" && /^[a-z*][a-z0-9:*_-]{0,63}$/i.test(x))) {
      throw new ApiError(400, "invalid_request", "`scopes` must be a list of 1 to 32 scope names");
    }
    scopes = body.scopes as string[];
  }
  return { name, scopes };
}

async function accessKeyBody(request: Request): Promise<{ name: string; scopes: string[] }> {
  let text: string;
  try {
    text = new TextDecoder().decode(await readBytesLimited(request, MAX_ACCESS_KEY_BODY));
  } catch (err) {
    if (err instanceof BodyTooLargeError) throw new ApiError(413, "payload_too_large", `Body over ${MAX_ACCESS_KEY_BODY} bytes`);
    throw err;
  }
  let body: Record<string, unknown> = {};
  if (text.trim()) {
    try {
      const parsed = JSON.parse(text) as unknown;
      if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) throw new Error("not an object");
      body = parsed as Record<string, unknown>;
    } catch {
      throw new ApiError(400, "invalid_request", "Body must be a JSON object");
    }
  }
  return parseAccessKeyFields(body);
}

function assertAgentCoreEnabled(env: Env): void {
  if (!agentCoreEnabled(env)) throw new ApiError(404, "not_found", "AgentCore compatibility is not enabled");
}

function assertAccessKeyScope(auth: AuthContext, required: readonly string[]): void {
  const why = keyManagerRefusal(auth, required);
  if (why) throw new ApiError(403, "forbidden", why);
}

export async function listAgentCoreAccessKeys(env: Env, auth: AuthContext) {
  assertAgentCoreEnabled(env);
  assertAccessKeyScope(auth, ["tokens:read", "tokens:write", "admin"]);
  return { accessKeys: await agentCoreStub(env, auth.tenantId).listAccessKeys() };
}

export async function createAgentCoreAccessKey(
  env: Env,
  auth: AuthContext,
  body: Record<string, unknown>,
  origin: string,
) {
  assertAgentCoreEnabled(env);
  assertAccessKeyScope(auth, ["tokens:write", "admin"]);
  const { name, scopes } = parseAccessKeyFields(body);
  const token = await createTenantToken(env, auth, { name: `agentcore-sigv4:${name}`, scopes });
  const accessKeyId = await mintAccessKeyId(env, auth.tenantId);
  const secretAccessKey = mintSecretAccessKey();
  const stub = agentCoreStub(env, auth.tenantId);
  try {
    await stub.putAccessKey({
      accessKeyId,
      name,
      apiKeyId: String(token.id),
      sealed: await sealAccessKey(env, auth.tenantId, accessKeyId, secretAccessKey, String(token.token)),
      createdAt: Date.now(),
      lastUsedAt: null,
    });
  } catch (err) {
    await deleteTenantToken(env, auth, String(token.id)).catch(() => {});
    if (err instanceof Error && err.message === "access_key_limit") {
      throw new ApiError(409, "access_key_limit", "At most 20 AgentCore access keys per tenant");
    }
    throw err;
  }
  return {
    accessKeyId,
    secretAccessKey,
    apiKeyId: token.id,
    scopes: token.scopes,
    name,
    endpoints: {
      AWS_ENDPOINT_URL_BEDROCK_AGENTCORE: `${origin}${DATA_PREFIX}`,
      AWS_ENDPOINT_URL_BEDROCK_AGENTCORE_CONTROL: `${origin}${CONTROL_PREFIX}`,
    },
  };
}

export async function deleteAgentCoreAccessKey(env: Env, auth: AuthContext, id: string): Promise<{ deleted: true }> {
  assertAgentCoreEnabled(env);
  assertAccessKeyScope(auth, ["tokens:write", "admin"]);
  const cleanId = id.trim();
  if (!cleanId) throw new ApiError(400, "invalid_request", "`accessKeyId` is required");
  const removed = await agentCoreStub(env, auth.tenantId).deleteAccessKey(cleanId);
  if (!removed) throw new ApiError(404, "not_found", `Access key '${cleanId}' not found`);
  await deleteTenantToken(env, auth, removed.apiKeyId).catch(() => {});
  return { deleted: true };
}

export async function runAgentCoreImportForAuth(
  env: Env,
  ctx: ExecutionContext,
  auth: AuthContext,
  rawBody: unknown,
  origin: string,
  bearer: string,
  internal: InternalFetch,
) {
  assertAgentCoreEnabled(env);
  assertAccessKeyScope(auth, ["agentcore:write"]);
  return runAgentCoreImport({ env, exec: ctx, internal, origin, bearer, tenantId: auth.tenantId }, rawBody);
}

async function handleAccessKeys(request: Request, env: Env, id: string | null): Promise<Response> {
  try {
    const auth = await authenticateRequest(env, request);
    const origin = new URL(request.url).origin;
    if (request.method === "GET" && !id) {
      return Response.json(await listAgentCoreAccessKeys(env, auth));
    }
    if (request.method === "POST" && !id) {
      const { name, scopes } = await accessKeyBody(request);
      return Response.json(await createAgentCoreAccessKey(env, auth, { name, scopes }, origin), { status: 201 });
    }
    if (request.method === "DELETE" && id) {
      return Response.json(await deleteAgentCoreAccessKey(env, auth, id));
    }
    throw new ApiError(405, "method_not_allowed", "Method not allowed");
  } catch (err) {
    return camelError(err);
  }
}

async function handleImport(request: Request, env: Env, ctx: ExecutionContext, internal: InternalFetch): Promise<Response> {
  try {
    if (request.method !== "POST") throw new ApiError(405, "method_not_allowed", "Use POST");
    const auth = await authenticateRequest(env, request);
    const body = await readImportBody(request);
    const report = await runAgentCoreImportForAuth(env, ctx, auth, body, new URL(request.url).origin, bearerOf(request), internal);
    return new Response(JSON.stringify(report), { status: 200, headers: { "content-type": "application/json", "cache-control": "no-store" } });
  } catch (err) {
    return camelError(err);
  }
}

/** Returns a Response for AgentCore paths, or null to let the main app handle the request. */
export function handleAgentCore(request: Request, env: Env, ctx: ExecutionContext, internal: InternalFetch): Promise<Response> | null {
  const { pathname } = new URL(request.url);
  if (!isAgentCorePath(pathname)) return null;
  if (!agentCoreEnabled(env)) return Promise.resolve(errorResponse(404, "not_found", "Not found"));
  if (pathname === "/v2/import/agentcore") return handleImport(request, env, ctx, internal);
  if (pathname === "/v2/agentcore/access-keys") return handleAccessKeys(request, env, null);
  const key = /^\/v2\/agentcore\/access-keys\/([A-Za-z0-9_-]{1,128})$/.exec(pathname);
  if (key) return handleAccessKeys(request, env, key[1]!);
  if (pathname === CONTROL_PREFIX || pathname.startsWith(`${CONTROL_PREFIX}/`)) return handleAws(request, env, "control", CONTROL_PREFIX);
  if (pathname === DATA_PREFIX || pathname.startsWith(`${DATA_PREFIX}/`)) return handleAws(request, env, "data", DATA_PREFIX);
  return null;
}

/** Implemented AgentCore compat routes (excludes 501 NotImplementedException stubs; used by mcp-parity tests). */
export function registeredAgentCoreRoutes(): Array<{ method: string; path: string }> {
  const routes: Array<{ method: string; path: string }> = [
    { method: "POST", path: "/v2/import/agentcore" },
    { method: "GET", path: "/v2/agentcore/access-keys" },
    { method: "POST", path: "/v2/agentcore/access-keys" },
    { method: "DELETE", path: "/v2/agentcore/access-keys/:id" },
  ];
  for (const [name, method, uri] of DATA_PLANE_OPERATIONS) {
    if (Object.hasOwn(DATA_PLANE_HANDLERS, name)) routes.push({ method, path: `${DATA_PREFIX}${uri}` });
  }
  for (const [name, method, uri] of CONTROL_PLANE_OPERATIONS) {
    if (Object.hasOwn(CONTROL_PLANE_HANDLERS, name)) routes.push({ method, path: `${CONTROL_PREFIX}${uri}` });
  }
  return routes;
}
