import * as ConfigProvider from "effect/ConfigProvider";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import { FindMyWay, HttpRouter, HttpServer, HttpServerError, HttpServerRequest, HttpServerResponse } from "effect/http";
import { HttpApiBuilder } from "effect/http-api";
import { SCAN_LOGIN_PATH } from "../../../shared/scan-login.ts";
import { AccountSettings } from "../account-settings.ts";
import { Auth } from "../auth.ts";
import { BillingControlsService } from "../billing-controls.ts";
import { handleAgentCore, isAgentCorePath } from "../compat/agentcore/routes.ts";
import { WorkerEnv, workerConfigProvider } from "../effect/config.ts";
import { domainErrorResponse, domainFailure } from "../effect/errors.ts";
import { ApiErrorEnvelope } from "../effect/http-api.ts";
import { withTelemetry } from "../effect/telemetry.ts";
import { DeepHealth } from "../health-deep.ts";
import { Models } from "../models.ts";
import { oauthRoutes } from "../oauth.ts";
import { opsRoutes } from "../ops-api.ts";
import { handleScanLogin, handleScanLoginAdmin, SCAN_LOGIN_ADMIN_PATH } from "../scan-login.ts";
import type { Env } from "../types.ts";
import { CamelRunApi } from "./contract.ts";
import { accountHandlers } from "./groups/account.ts";
import { agentRoutes } from "./groups/agents.ts";
import { billingHandlers } from "./groups/billing.ts";
import { camelfsInternalRoutes } from "./groups/camelfs-internal.ts";
import { channelsRoutes } from "./groups/channels.ts";
import { compatibilityRoutes } from "./groups/compatibility.ts";
import { consoleRoutes } from "./groups/console.ts";
import { definitionsHandlers } from "./groups/definitions.ts";
import { healthHandlers } from "./groups/health.ts";
import { mediaRoutes } from "./groups/media.ts";
import { modelsHandlers } from "./groups/models.ts";
import { providersHandlers } from "./groups/providers.ts";
import { reposHandlers } from "./groups/repos.ts";
import { statelessRunRoutes } from "./groups/runs.ts";
import { schedulesHandlers } from "./groups/schedules.ts";
import { skillsHandlers, skillsPath } from "./groups/skills.ts";
import { tenantRoutes } from "./groups/tenants.ts";
import { tokensHandlers } from "./groups/tokens.ts";
import { toolCallbacksRoutes } from "./groups/tool-callbacks.ts";
import { usageHandlers } from "./groups/usage.ts";
import { voiceHandlers } from "./groups/voice.ts";
import { webhooksRoutes } from "./groups/webhooks.ts";
import { AdminAuthMiddleware, CamelRunAuthMiddleware } from "./middleware.ts";
import { nativeResponse, WorkerExecutionContext, WorkerRequestState } from "./routes.ts";
import { webRequest } from "./support.ts";

export { CamelRunApi };

const openapiPath = "/v2/openapi.json";
const defaultOrigin = "access-control-allow-origin";
const authorizationServerMetadata = "/.well-known/oauth-authorization-server";
const protectedResourceMetadata = "/.well-known/oauth-protected-resource";
const oauthPaths = new Set([
  authorizationServerMetadata, protectedResourceMetadata, `${protectedResourceMetadata}/mcp`,
  "/oauth/authorize", "/oauth/register", "/oauth/token", "/oauth/revoke",
]);

function decodePercent(value: string, decode: (value: string) => string): string {
  try {
    return decode(value);
  } catch {
    return value.replace(/(?:%[\da-f]{2})+/gi, (run) => {
      try {
        return decode(run);
      } catch {
        return run;
      }
    });
  }
}

const decodePath = (value: string) => decodeURI(value.replaceAll("%25", "%2525"));
const strayPercent = /%(?![\da-f]{2})/gi;

function routingPathname(url: URL): string {
  const path = url.pathname;
  if (!path.includes("%")) return path;
  const decoded = decodePercent(path, decodePath);
  if (path.search(strayPercent) < 0) return decoded;

  // Decoding adjacent text can turn a stray percent into a new escape, such as %4%31 into %41.
  const rewritten = new URL(url.href);
  rewritten.pathname = decoded.replace(/[\\\t\n\r]/g, encodeURIComponent);
  return decodePercent(rewritten.pathname, decodePath) === decoded
    ? decoded
    : decodePercent(path.replace(strayPercent, "%25"), decodePath);
}

// FindMyWay requires valid escapes in the path parameters it decodes.
function routerPath(path: string): string {
  return path.includes("%") ? path.split("/").map((segment) => {
    try {
      decodeURIComponent(segment);
      return segment;
    } catch {
      return encodeURIComponent(decodePercent(segment, decodeURIComponent));
    }
  }).join("/") : path;
}

function isHostedMcpPath(path: string): boolean {
  return (
    path === "/mcp" ||
    path === "/v2/mcp" ||
    /^\/v2\/agents\/[^/]+\/mcp$/.test(path) ||
    path === authorizationServerMetadata ||
    path === protectedResourceMetadata ||
    path.startsWith(`${protectedResourceMetadata}/`) ||
    path === "/oauth" ||
    path.startsWith("/oauth/") ||
    path === "/v2/.well-known/oauth-protected-resource/mcp" ||
    /^\/v2\/\.well-known\/oauth-protected-resource\/agents\/[^/]+\/mcp$/.test(path)
  );
}

function preflight(request: Request) {
  const headers: Record<string, string> = {
    [defaultOrigin]: "*",
    "access-control-allow-methods": "GET,HEAD,PUT,POST,DELETE,PATCH,QUERY",
  };
  const requestedHeaders = request.headers.get("access-control-request-headers");
  if (requestedHeaders) {
    headers["access-control-allow-headers"] = requestedHeaders.split(",").map((header) => header.trim()).join(",");
    headers.vary = "Access-Control-Request-Headers";
  }
  return HttpServerResponse.empty({ status: 204, statusText: "No Content", headers });
}

function withDefaultOrigin(response: Response): Response {
  if (response.headers.get(defaultOrigin) === "*") return response;
  try {
    response.headers.set(defaultOrigin, "*");
    return response;
  } catch {
    // A proxied upgrade can have immutable headers, so its origin header is set at the AgentDO.
    if (response.status === 101) return response;
    const copy = new Response(response.body, response);
    copy.headers.set(defaultOrigin, "*");
    return copy;
  }
}

function canMatchRoute(path: string, method: string) {
  // FindMyWay allows empty params in some routes and registers a wildcard's bare prefix.
  if (path === skillsPath) return method === "GET" || method === "HEAD";
  if (path.startsWith(`${skillsPath}/`)) {
    // Skill routes require a nonempty suffix without line terminators.
    const suffix = path.slice(skillsPath.length + 1);
    return Boolean(suffix) && !/[\r\n\u2028\u2029]/.test(suffix);
  }
  // The protocol adapters own the entire suffix, including trailing and duplicate slashes.
  if (path.startsWith("/anthropic/") || path.startsWith("/openai/v1/")) return true;
  return !path.endsWith("/") && !path.includes("//");
}

// These routes dispatch on the original URL and own their response.
function entryResponse(request: Request, env: Env, ctx: ExecutionContext, dispatch: WorkerRequestState["Service"]["dispatch"]) {
  const { pathname } = new URL(request.url);
  if (pathname === SCAN_LOGIN_PATH) return handleScanLogin(request, env);
  if (pathname === SCAN_LOGIN_ADMIN_PATH) return handleScanLoginAdmin(request, env);
  if (isAgentCorePath(pathname)) return handleAgentCore(request, env, ctx, dispatch);
  return null;
}

const requestRuntime = HttpRouter.middleware((next) => Effect.gen(function* () {
  const env = yield* WorkerEnv;
  return yield* withTelemetry(env, Effect.gen(function* () {
    const request = yield* HttpServerRequest.HttpServerRequest;
    const raw = webRequest(request);
    const state = yield* WorkerRequestState;
    const ctx = yield* WorkerExecutionContext;
    const entry = entryResponse(raw, env, ctx, state.dispatch);
    if (entry) return nativeResponse(state, yield* Effect.promise(() => entry));

    const url = new URL(raw.url);
    const path = routingPathname(url);
    const cors = !isHostedMcpPath(path);
    if (cors && raw.method === "OPTIONS") return preflight(raw);

    const notFound = () => HttpServerResponse.jsonUnsafe({
      error: { code: "not_found", message: `Route not found: ${raw.method} ${path}` },
    }, { status: 404, contentType: "application/json; charset=utf-8" });
    const response = canMatchRoute(path, raw.method)
      ? yield* next.pipe(
        Effect.provideService(HttpServerRequest.HttpServerRequest, request.modify({ url: routerPath(path) + url.search })),
        Effect.catchDefect((cause) => Effect.succeed(domainErrorResponse(domainFailure(cause)))),
        Effect.catchIf(
          (error) => HttpServerError.isHttpServerError(error) && error.reason._tag === "RouteNotFound",
          () => Effect.succeed(notFound()),
        ),
      )
      : notFound();

    if (!state.nativeResponse) return cors ? HttpServerResponse.setHeader(response, defaultOrigin, "*") : response;
    const native = cors ? withDefaultOrigin(state.nativeResponse) : state.nativeResponse;
    state.nativeResponse = raw.method === "HEAD" && native.status !== 101 ? new Response(null, native) : native;
    return response;
  }).pipe(
    Effect.provide(ConfigProvider.layer(workerConfigProvider(env))),
    Effect.withSpan("Worker.fetch"),
  ));
}), { global: true });

/**
 * The router, built on the first request and memoised: building it (the API groups' layers, the facades' routers,
 * `toWebHandler`) at module load made every isolate's cold start pay for it, request or not.
 */
let webHandler: ((request: Request, context: Context.Context<WorkerEnv | WorkerExecutionContext | WorkerRequestState>) => Promise<Response>) | undefined;
function camelRunWebHandler() {
  if (webHandler) return webHandler;
  const handlers = Layer.mergeAll(
    healthHandlers(CamelRunApi), accountHandlers(CamelRunApi), tokensHandlers(CamelRunApi),
    providersHandlers(CamelRunApi), modelsHandlers(CamelRunApi), usageHandlers(CamelRunApi),
    billingHandlers(CamelRunApi), definitionsHandlers(CamelRunApi), skillsHandlers(CamelRunApi), voiceHandlers(CamelRunApi),
    reposHandlers(CamelRunApi), schedulesHandlers(CamelRunApi),
  );
  const auth = Layer.merge(CamelRunAuthMiddleware.layer, AdminAuthMiddleware.layer).pipe(Layer.provideMerge(Auth.layer));
  const apiRoutes = HttpApiBuilder.layer(CamelRunApi, { openapiPath }).pipe(
    Layer.provide(handlers),
    Layer.provideMerge(Layer.mergeAll(HttpServer.layerServices, ApiErrorEnvelope.layer, auth,
      AccountSettings.layer, BillingControlsService.layer, Models.layer, DeepHealth.layer)),
  );
  const routes = Layer.mergeAll(
    apiRoutes, requestRuntime, oauthRoutes, opsRoutes,
    compatibilityRoutes(tryCamelRunApi), camelfsInternalRoutes, tenantRoutes, agentRoutes,
    statelessRunRoutes, consoleRoutes, channelsRoutes, toolCallbacksRoutes, mediaRoutes, webhooksRoutes,
  );
  const { handler } = HttpRouter.toWebHandler(routes, {
    disableLogger: true,
    routerConfig: { ...FindMyWay.strictConfig, maxParamLength: Infinity },
  });
  webHandler = handler as (request: Request, context: Context.Context<WorkerEnv | WorkerExecutionContext | WorkerRequestState>) => Promise<Response>;
  return webHandler;
}

/** Dispatches every Worker HTTP request, including preflights and route misses. */
export async function tryCamelRunApi(request: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
  const state: WorkerRequestState["Service"] = { dispatch: tryCamelRunApi };
  const response = await camelRunWebHandler()(request, Context.make(WorkerEnv, env).pipe(
    Context.add(WorkerExecutionContext, ctx),
    Context.add(WorkerRequestState, state),
  ));
  if (state.nativeResponse) return state.nativeResponse;
  if (response.headers.get("content-type") === "application/json; charset=utf-8" ||
    oauthPaths.has(routingPathname(new URL(request.url)))) {
    // Leave the transport to set Content-Length on API errors and OAuth responses.
    response.headers.delete("content-length");
  }
  return response;
}
