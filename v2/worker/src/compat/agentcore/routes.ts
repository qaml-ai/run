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
import * as Cause from "effect/Cause";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import { Auth } from "../../auth.ts";
import { EgressHttpClient } from "../../effect/egress.ts";
import {
  BadRequestError, ConflictError, ForbiddenError, NotFoundError, PayloadTooLargeError,
} from "../../effect/errors.ts";
import { ApiError, errorResponse, type Env } from "../../types.ts";
import {
  agentCoreStub,
  identifyCallerEffect,
  mintAccessKeyId,
  mintSecretAccessKey,
  requireAgentCoreScope,
  sealAccessKey,
} from "./caller.ts";
import { BodyTooLargeError, readBytesLimitedEffect, readTextLimitedEffect } from "./body.ts";
import { AwsError, awsErrorResponse, compatFailure, extractCompatError, toAwsError } from "./errors.ts";
import { readImportBodyEffect, runAgentCoreImportEffect, type InternalFetch } from "./importer.ts";
import { CONTROL_PLANE_HANDLERS, DATA_PLANE_HANDLERS, type OpContext } from "./memory.ts";
import { CONTROL_PLANE_OPERATIONS, DATA_PLANE_OPERATIONS } from "./operations.ts";
import { keyManagerRefusal } from "./policy.ts";
import { parseSigV4Authorization } from "./sigv4.ts";
import type { JsonObject } from "./store.ts";

export const DATA_PREFIX = "/agentcore";
export const CONTROL_PREFIX = "/agentcore/control";
const MAX_BODY = 2 * 1024 * 1024;
/** POST /v2/agentcore/access-keys takes `{ name, scopes }`; nothing legitimate is near this. */
const MAX_ACCESS_KEY_BODY = 8 * 1024;

/** The kill switch for every AgentCore route. Unset (the default) means enabled. */
export function agentCoreEnabled(env: Env): boolean {
  const v = env.AGENTCORE_COMPAT_ENABLED;
  return v === undefined || !/^(false|0|off|no)$/i.test(v.trim());
}

/** True for every path the AgentCore compat layer owns. */
export function isAgentCorePath(pathname: string): boolean {
  return pathname === DATA_PREFIX || pathname.startsWith(`${DATA_PREFIX}/`) || pathname === "/v2/agentcore" ||
    pathname.startsWith("/v2/agentcore/") || pathname === "/v2/import/agentcore";
}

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

const decodeJson = Schema.decodeUnknownEffect(Schema.fromJsonString(Schema.Unknown));
const isObject = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === "object" && !Array.isArray(value);

const readBody = Effect.fn("AgentCore.readBody")((req: Request) => readBytesLimitedEffect(req, MAX_BODY).pipe(
  Effect.mapError((err) => err instanceof BodyTooLargeError
    ? new AwsError(413, "ValidationException", `Request body over ${MAX_BODY} bytes`, "FieldValidationFailed")
    : compatFailure(err)),
));

const handleAwsEffect = Effect.fn("AgentCore.handleAws")(function*(
  request: Request, env: Env, plane: "data" | "control", prefix: string, requestId: string,
) {
  const url = new URL(request.url);
  const path = url.pathname.slice(prefix.length) || "/";
  const body = yield* readBody(request);
  // Authenticate before revealing anything about the route.
  const caller = yield* identifyCallerEffect(env, request, url, body);
  const op = matchOperation(plane, request.method, path);
  if (!op) return yield* Effect.fail(new AwsError(404, "UnknownOperationException", `No AgentCore ${plane === "data" ? "" : "control "}operation matches ${request.method} ${path}`));
  const handlers = plane === "data" ? DATA_PLANE_HANDLERS : CONTROL_PLANE_HANDLERS;
  const handler = Object.hasOwn(handlers, op.name) ? handlers[op.name] : undefined;
  if (!handler) {
    const alt = Object.hasOwn(ALTERNATIVES, op.name) ? ALTERNATIVES[op.name] : undefined;
    return yield* Effect.fail(new AwsError(501, "NotImplementedException", `camelRun's AgentCore facade does not implement ${op.name}.${alt ? ` Instead, ${alt}.` : " See the camelRun guide docs/guides/migrate-from-bedrock-agentcore.md."}`));
  }
  requireAgentCoreScope(caller.auth, handler.write);
  let json: JsonObject = {};
  if (body.byteLength) {
    const malformed = () => new AwsError(400, "ValidationException", "Request body must be a JSON object", "CannotParse");
    const parsed = yield* decodeJson(new TextDecoder().decode(body)).pipe(Effect.mapError(malformed));
    if (!isObject(parsed)) return yield* Effect.fail(malformed());
    json = parsed as JsonObject;
  }
  const auth = request.headers.get("authorization") ?? "";
  const region = parseSigV4Authorization(auth)?.region ?? "us-east-1";
  const ctx: OpContext = {
    stub: agentCoreStub(env, caller.auth.tenantId),
    params: op.params,
    query: url.searchParams,
    body: json,
    region: /^[a-z0-9-]{1,32}$/.test(region) ? region : "us-east-1",
    accountId: yield* Effect.promise(() => accountIdFor(caller.auth.tenantId)),
  };
  const result = yield* handler.run(ctx);
  return new Response(JSON.stringify(result.body), {
    status: result.status,
    headers: { "content-type": "application/json", "x-amzn-requestid": requestId },
  });
});

function handleAws(request: Request, env: Env, plane: "data" | "control", prefix: string): Promise<Response> {
  const requestId = crypto.randomUUID();
  return Effect.runPromise(handleAwsEffect(request, env, plane, prefix, requestId).pipe(
    Effect.provide(Auth.layer),
    Effect.catchCause((cause) => Effect.succeed(awsErrorResponse(toAwsError(Cause.squash(cause)), requestId))),
  ));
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
  const api = extractCompatError(err);
  if (api) return errorResponse(api.status, api.code, api.message);
  return errorResponse(500, "internal_error", "Internal error");
}

const accessKeyBody = Effect.fn("AgentCore.accessKeyBody")(function*(request: Request) {
  const text = yield* readTextLimitedEffect(request, MAX_ACCESS_KEY_BODY).pipe(Effect.mapError((err) =>
    err instanceof BodyTooLargeError
      ? new PayloadTooLargeError({ code: "payload_too_large", message: `Body over ${MAX_ACCESS_KEY_BODY} bytes` })
      : compatFailure(err),
  ));
  const invalid = (message: string) => new BadRequestError({ code: "invalid_request", message });
  let body: Record<string, unknown> = {};
  if (text.trim()) {
    const parsed = yield* decodeJson(text).pipe(Effect.mapError(() => invalid("Body must be a JSON object")));
    if (!isObject(parsed)) return yield* Effect.fail(invalid("Body must be a JSON object"));
    body = parsed;
  }
  let name = "agentcore-sigv4";
  if (body.name !== undefined) {
    if (typeof body.name !== "string" || !body.name.trim() || body.name.length > 100 || /[\u0000-\u001f]/.test(body.name)) return yield* Effect.fail(invalid("`name` must be 1 to 100 printable characters"));
    name = body.name.trim();
  }
  let scopes = ["agentcore:*"];
  if (body.scopes !== undefined) {
    if (!Array.isArray(body.scopes) || body.scopes.length === 0 || body.scopes.length > 32 || !body.scopes.every((x) => typeof x === "string" && /^[a-z*][a-z0-9:*_-]{0,63}$/i.test(x))) {
      return yield* Effect.fail(invalid("`scopes` must be a list of 1 to 32 scope names"));
    }
    scopes = body.scopes as string[];
  }
  return { name, scopes };
});

const handleAccessKeys = Effect.fn("AgentCore.handleAccessKeys")(function*(
  request: Request, env: Env, ctx: ExecutionContext, internal: InternalFetch, id: string | null,
) {
  const authService = yield* Auth;
  const auth = yield* authService.authenticate(env, request);
  const refuse = (required: readonly string[]) => {
    const why = keyManagerRefusal(auth, required);
    if (why) throw new ForbiddenError({ code: "forbidden", message: why });
  };
  const origin = new URL(request.url).origin;
  if (request.method === "GET" && !id) {
    refuse(["tokens:read", "tokens:write", "admin"]);
    const accessKeys = yield* Effect.tryPromise({ try: () => agentCoreStub(env, auth.tenantId).listAccessKeys(), catch: compatFailure });
    return Response.json({ accessKeys });
  }
  if (request.method === "POST" && !id) {
    refuse(["tokens:write", "admin"]);
    const { name, scopes } = yield* accessKeyBody(request);
    const bearer = bearerOf(request);
    // POST /v2/tokens enforces tokens:write and that the caller may grant these scopes (no escalation).
    const token = yield* Effect.tryPromise({
      try: () => internalJson(internal, env, ctx, origin, bearer, "POST", "/v2/tokens", { name: `agentcore-sigv4:${name}`, scopes }),
      catch: compatFailure,
    });
    const accessKeyId = yield* Effect.tryPromise({ try: () => mintAccessKeyId(env, auth.tenantId), catch: compatFailure });
    const secretAccessKey = mintSecretAccessKey();
    const stub = agentCoreStub(env, auth.tenantId);
    const discardToken = Effect.tryPromise({
      try: () => internalJson(internal, env, ctx, origin, bearer, "DELETE", `/v2/tokens/${encodeURIComponent(String(token.id))}`),
      catch: compatFailure,
    }).pipe(Effect.ignore);
    const putKey = Effect.gen(function*() {
      const sealed = yield* Effect.tryPromise({
        try: () => sealAccessKey(env, auth.tenantId, accessKeyId, secretAccessKey, String(token.token)),
        catch: compatFailure,
      });
      const createdAt = yield* Clock.currentTimeMillis;
      yield* Effect.tryPromise({
        try: () => stub.putAccessKey({ accessKeyId, name, apiKeyId: String(token.id), sealed, createdAt, lastUsedAt: null }),
        catch: (err) => err instanceof Error && err.message === "access_key_limit"
          ? new ConflictError({ code: "access_key_limit", message: "At most 20 AgentCore access keys per tenant" })
          : compatFailure(err),
      });
    });
    yield* putKey.pipe(Effect.onError(() => discardToken));
    return Response.json({
      accessKeyId, secretAccessKey, apiKeyId: token.id, scopes: token.scopes, name,
      endpoints: { AWS_ENDPOINT_URL_BEDROCK_AGENTCORE: `${origin}${DATA_PREFIX}`, AWS_ENDPOINT_URL_BEDROCK_AGENTCORE_CONTROL: `${origin}${CONTROL_PREFIX}` },
    }, { status: 201 });
  }
  if (request.method === "DELETE" && id) {
    refuse(["tokens:write", "admin"]);
    const removed = yield* Effect.tryPromise({ try: () => agentCoreStub(env, auth.tenantId).deleteAccessKey(id), catch: compatFailure });
    if (!removed) return yield* Effect.fail(new NotFoundError({ code: "not_found", message: `Access key '${id}' not found` }));
    const bearer = bearerOf(request);
    yield* Effect.tryPromise({
      try: () => internalJson(internal, env, ctx, origin, bearer, "DELETE", `/v2/tokens/${encodeURIComponent(removed.apiKeyId)}`),
      catch: compatFailure,
    }).pipe(Effect.ignore);
    return Response.json({ deleted: true });
  }
  return yield* Effect.fail(compatFailure(new ApiError(405, "method_not_allowed", "Method not allowed")));
});

const handleImport = Effect.fn("AgentCore.handleImport")(function*(request: Request, env: Env, ctx: ExecutionContext, internal: InternalFetch) {
  if (request.method !== "POST") return yield* Effect.fail(compatFailure(new ApiError(405, "method_not_allowed", "Use POST")));
  const authService = yield* Auth;
  const auth = yield* authService.authenticate(env, request);
  const why = keyManagerRefusal(auth, ["agentcore:write"]);
  if (why) return yield* Effect.fail(new ForbiddenError({ code: "forbidden", message: why }));
  const body = yield* readImportBodyEffect(request);
  const report = yield* runAgentCoreImportEffect({ env, exec: ctx, internal, origin: new URL(request.url).origin, bearer: bearerOf(request), tenantId: auth.tenantId }, body)
    .pipe(Effect.provide(EgressHttpClient.layer));
  return new Response(JSON.stringify(report), { status: 200, headers: { "content-type": "application/json", "cache-control": "no-store" } });
});

function runCamel(effect: Effect.Effect<Response, unknown, Auth>): Promise<Response> {
  return Effect.runPromise(effect.pipe(
    Effect.provide(Auth.layer),
    Effect.catchCause((cause) => Effect.succeed(camelError(Cause.squash(cause)))),
  ));
}

/** Returns a Response for AgentCore paths, or null to let the main app handle the request. */
export function handleAgentCore(request: Request, env: Env, ctx: ExecutionContext, internal: InternalFetch): Promise<Response> | null {
  const { pathname } = new URL(request.url);
  if (!isAgentCorePath(pathname)) return null;
  if (!agentCoreEnabled(env)) return Promise.resolve(errorResponse(404, "not_found", "Not found"));
  if (pathname === "/v2/import/agentcore") return runCamel(handleImport(request, env, ctx, internal));
  if (pathname === "/v2/agentcore/access-keys") return runCamel(handleAccessKeys(request, env, ctx, internal, null));
  const key = /^\/v2\/agentcore\/access-keys\/([A-Za-z0-9_-]{1,128})$/.exec(pathname);
  if (key) return runCamel(handleAccessKeys(request, env, ctx, internal, key[1]!));
  if (pathname === CONTROL_PREFIX || pathname.startsWith(`${CONTROL_PREFIX}/`)) return handleAws(request, env, "control", CONTROL_PREFIX);
  if (pathname === DATA_PREFIX || pathname.startsWith(`${DATA_PREFIX}/`)) return handleAws(request, env, "data", DATA_PREFIX);
  return null;
}
