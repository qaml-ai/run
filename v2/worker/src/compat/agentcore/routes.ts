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
 * Every other AgentCore operation is answered by name with an AWS-style `NotImplementedException`.
 * InvokeAgentRuntime is deliberately not emulated: AgentCore Runtime runs the customer's own container, and
 * camelRun runs camelRun agents. See v2/docs/compat/agentcore.md.
 */
import { assertTenantScope, authenticateRequest } from "../../auth.ts";
import { ApiError, errorResponse, extractApiError, type Env } from "../../types.ts";
import {
  agentCoreStub,
  identifyCaller,
  mintAccessKeyId,
  mintSecretAccessKey,
  requireAgentCoreScope,
  sealAccessKey,
} from "./caller.ts";
import { AwsError, awsErrorResponse, toAwsError } from "./errors.ts";
import { readImportBody, runAgentCoreImport, type InternalFetch } from "./importer.ts";
import { CONTROL_PLANE_HANDLERS, DATA_PLANE_HANDLERS, type OpContext } from "./memory.ts";
import { CONTROL_PLANE_OPERATIONS, DATA_PLANE_OPERATIONS } from "./operations.ts";
import { parseSigV4Authorization } from "./sigv4.ts";
import type { JsonObject } from "./store.ts";

export const DATA_PREFIX = "/agentcore";
export const CONTROL_PREFIX = "/agentcore/control";
const MAX_BODY = 2 * 1024 * 1024;

interface CompiledOp {
  name: string;
  method: string;
  re: RegExp;
  keys: string[];
  literals: number;
}

function compile(ops: ReadonlyArray<readonly [string, string, string]>): CompiledOp[] {
  return ops
    .map(([name, method, uri]) => {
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
      return { name, method, keys, literals, re: new RegExp(`^/${segs.join("/")}/?$`) };
    })
    .sort((a, b) => b.literals - a.literals);
}

const DATA_OPS = compile(DATA_PLANE_OPERATIONS);
const CONTROL_OPS = compile(CONTROL_PLANE_OPERATIONS);

export function matchOperation(plane: "data" | "control", method: string, path: string): { name: string; params: Record<string, string> } | null {
  for (const op of plane === "data" ? DATA_OPS : CONTROL_OPS) {
    if (op.method !== method) continue;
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
  GetWorkloadAccessToken: "camelRun signs tool calls with its tool identity (GET /v2/.well-known/jwks.json)",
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
  const declared = Number(req.headers.get("content-length") ?? 0);
  if (declared > MAX_BODY) throw new AwsError(413, "ValidationException", `Request body over ${MAX_BODY} bytes`, "FieldValidationFailed");
  if (!req.body) return new Uint8Array();
  const reader = req.body.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    size += value.byteLength;
    if (size > MAX_BODY) {
      await reader.cancel().catch(() => {});
      throw new AwsError(413, "ValidationException", `Request body over ${MAX_BODY} bytes`, "FieldValidationFailed");
    }
    chunks.push(value);
  }
  const out = new Uint8Array(size);
  let o = 0;
  for (const c of chunks) { out.set(c, o); o += c.byteLength; }
  return out;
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
    const handler = (plane === "data" ? DATA_PLANE_HANDLERS : CONTROL_PLANE_HANDLERS)[op.name];
    if (!handler) {
      const alt = ALTERNATIVES[op.name];
      throw new AwsError(501, "NotImplementedException", `camelRun's AgentCore facade does not implement ${op.name}.${alt ? ` Instead, ${alt}.` : " See https://run.camelai.com docs: guides/migrate-from-bedrock-agentcore."}`);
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

async function internalJson(internal: InternalFetch, env: Env, ctx: ExecutionContext, origin: string, bearer: string, method: string, path: string, body?: unknown) {
  const res = await internal(new Request(`${origin}${path}`, {
    method,
    headers: { authorization: `Bearer ${bearer}`, "content-type": "application/json" },
    body: body === undefined ? undefined : JSON.stringify(body),
  }), env, ctx);
  const json = (await res.json().catch(() => ({}))) as Record<string, unknown>;
  if (!res.ok) {
    const e = (json.error ?? {}) as { code?: string; message?: string };
    throw new ApiError(res.status, e.code ?? "error", e.message ?? "Request failed");
  }
  return json;
}

function camelError(err: unknown): Response {
  if (err instanceof AwsError) return errorResponse(err.status, err.type === "ValidationException" ? "invalid_request" : err.type, err.message);
  const api = extractApiError(err);
  if (api) return errorResponse(api.status, api.code, api.message);
  return errorResponse(500, "internal_error", "Internal error");
}

async function handleAccessKeys(request: Request, env: Env, ctx: ExecutionContext, internal: InternalFetch, id: string | null): Promise<Response> {
  try {
    const auth = await authenticateRequest(env, request);
    if (auth.kind !== "tenant" && auth.kind !== "admin") throw new ApiError(403, "forbidden", "A tenant API key is required");
    const origin = new URL(request.url).origin;
    const stub = agentCoreStub(env, auth.tenantId);
    if (request.method === "GET" && !id) {
      assertTenantScope(auth, ["tokens:read", "tokens:write", "admin"], { disallowOAuth: true });
      return Response.json({ accessKeys: await stub.listAccessKeys() });
    }
    if (request.method === "POST" && !id) {
      const body = (await request.json().catch(() => ({}))) as { name?: unknown; scopes?: unknown };
      const name = typeof body.name === "string" && body.name.trim() ? body.name.trim().slice(0, 100) : "agentcore-sigv4";
      const scopes = body.scopes === undefined ? ["agentcore:*"] : body.scopes;
      // POST /v2/tokens enforces tokens:write and that the caller may grant these scopes.
      const token = await internalJson(internal, env, ctx, origin, bearerOf(request), "POST", "/v2/tokens", { name: `agentcore-sigv4:${name}`, scopes });
      const accessKeyId = mintAccessKeyId(auth.tenantId);
      const secretAccessKey = mintSecretAccessKey();
      try {
        await stub.putAccessKey({ accessKeyId, name, apiKeyId: String(token.id), sealed: await sealAccessKey(env, secretAccessKey, String(token.token)), createdAt: Date.now(), lastUsedAt: null });
      } catch (err) {
        await internalJson(internal, env, ctx, origin, bearerOf(request), "DELETE", `/v2/tokens/${encodeURIComponent(String(token.id))}`).catch(() => {});
        if (err instanceof Error && err.message === "access_key_limit") throw new ApiError(409, "access_key_limit", "At most 20 AgentCore access keys per tenant");
        throw err;
      }
      return Response.json({
        accessKeyId, secretAccessKey, apiKeyId: token.id, scopes: token.scopes, name,
        endpoints: { AWS_ENDPOINT_URL_BEDROCK_AGENTCORE: `${origin}${DATA_PREFIX}`, AWS_ENDPOINT_URL_BEDROCK_AGENTCORE_CONTROL: `${origin}${CONTROL_PREFIX}` },
      }, { status: 201 });
    }
    if (request.method === "DELETE" && id) {
      assertTenantScope(auth, ["tokens:write", "admin"], { disallowOAuth: true });
      const removed = await stub.deleteAccessKey(id);
      if (!removed) throw new ApiError(404, "not_found", `Access key '${id}' not found`);
      await internalJson(internal, env, ctx, origin, bearerOf(request), "DELETE", `/v2/tokens/${encodeURIComponent(removed.apiKeyId)}`).catch(() => {});
      return Response.json({ deleted: true });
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
    if (auth.kind !== "tenant") throw new ApiError(403, "forbidden", "The importer needs a tenant API key");
    assertTenantScope(auth, ["agentcore:write"]);
    const body = await readImportBody(request);
    const report = await runAgentCoreImport({ env, exec: ctx, internal, origin: new URL(request.url).origin, bearer: bearerOf(request), tenantId: auth.tenantId }, body);
    return new Response(JSON.stringify(report), { status: 200, headers: { "content-type": "application/json", "cache-control": "no-store" } });
  } catch (err) {
    return camelError(err);
  }
}

/** Returns a Response for AgentCore paths, or null to let the main app handle the request. */
export function handleAgentCore(request: Request, env: Env, ctx: ExecutionContext, internal: InternalFetch): Promise<Response> | null {
  const { pathname } = new URL(request.url);
  if (pathname === "/v2/import/agentcore") return handleImport(request, env, ctx, internal);
  if (pathname === "/v2/agentcore/access-keys") return handleAccessKeys(request, env, ctx, internal, null);
  const key = /^\/v2\/agentcore\/access-keys\/([A-Za-z0-9_-]{1,128})$/.exec(pathname);
  if (key) return handleAccessKeys(request, env, ctx, internal, key[1]!);
  if (pathname === CONTROL_PREFIX || pathname.startsWith(`${CONTROL_PREFIX}/`)) return handleAws(request, env, "control", CONTROL_PREFIX);
  if (pathname === DATA_PREFIX || pathname.startsWith(`${DATA_PREFIX}/`)) return handleAws(request, env, "data", DATA_PREFIX);
  return null;
}
