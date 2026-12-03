import * as ConfigProvider from "effect/ConfigProvider";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import { FindMyWay, HttpRouter, HttpServer, HttpServerError, HttpServerRequest, HttpServerResponse } from "effect/http";
import { HttpApiBuilder } from "effect/http-api";
import { AccountSettings } from "../account-settings.ts";
import { Auth } from "../auth.ts";
import { WorkerEnv, workerConfigProvider } from "../effect/config.ts";
import { domainErrorResponse } from "../effect/errors.ts";
import { ApiErrorEnvelope } from "../effect/http-api.ts";
import { DeepHealth } from "../health-deep.ts";
import { Models } from "../models.ts";
import type { Env } from "../types.ts";
import { CamelRunApi } from "./contract.ts";
import { accountHandlers } from "./groups/account.ts";
import { billingHandlers } from "./groups/billing.ts";
import { definitionsHandlers } from "./groups/definitions.ts";
import { healthHandlers } from "./groups/health.ts";
import { modelsHandlers } from "./groups/models.ts";
import { providersHandlers } from "./groups/providers.ts";
import { reposHandlers } from "./groups/repos.ts";
import { schedulesHandlers } from "./groups/schedules.ts";
import { skillsHandlers, skillsPath } from "./groups/skills.ts";
import { tokensHandlers } from "./groups/tokens.ts";
import { usageHandlers } from "./groups/usage.ts";
import { AdminAuthMiddleware, CamelRunAuthMiddleware } from "./middleware.ts";
import { domainFailure, webRequest } from "./support.ts";

export { CamelRunApi };

const openapiPath = "/v2/openapi.json";
const routeMissHeader = "x-camelrun-hybrid-route-miss";
const routeMiss = HttpServerResponse.empty({ status: 404, headers: { [routeMissHeader]: "1" } });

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

const requestRuntime = HttpRouter.middleware((next) => Effect.gen(function* () {
  const request = yield* HttpServerRequest.HttpServerRequest;
  const env = yield* WorkerEnv;
  const raw = webRequest(request);
  const url = new URL(raw.url);
  const path = routingPathname(url);
  // FindMyWay allows empty params in some routes and registers a wildcard's bare prefix.
  if (path === skillsPath && raw.method !== "GET" && raw.method !== "HEAD") return routeMiss;
  if (path.startsWith(`${skillsPath}/`)) {
    // The former Hono .+ wildcard requires a nonempty suffix without line terminators.
    const suffix = path.slice(skillsPath.length + 1);
    if (!suffix || /[\r\n\u2028\u2029]/.test(suffix)) return routeMiss;
  } else if (path.endsWith("/") || path.includes("//")) {
    return routeMiss;
  }
  return yield* next.pipe(
    Effect.provideService(HttpServerRequest.HttpServerRequest, request.modify({ url: routerPath(path) + url.search })),
    Effect.provide(ConfigProvider.layer(workerConfigProvider(env))),
    Effect.interruptible,
    Effect.catchDefect((cause) => Effect.succeed(domainErrorResponse(domainFailure(cause)))),
    Effect.map(HttpServerResponse.setHeader("access-control-allow-origin", "*")),
    Effect.catchIf(
      (error) => HttpServerError.isHttpServerError(error) && error.reason._tag === "RouteNotFound",
      () => Effect.succeed(routeMiss),
    ),
  );
}), { global: true });

const handlers = Layer.mergeAll(
  healthHandlers(CamelRunApi), accountHandlers(CamelRunApi), tokensHandlers(CamelRunApi),
  providersHandlers(CamelRunApi), modelsHandlers(CamelRunApi), usageHandlers(CamelRunApi),
  billingHandlers(CamelRunApi), definitionsHandlers(CamelRunApi), skillsHandlers(CamelRunApi),
  reposHandlers(CamelRunApi), schedulesHandlers(CamelRunApi),
);
const auth = Layer.merge(CamelRunAuthMiddleware.layer, AdminAuthMiddleware.layer).pipe(Layer.provide(Auth.layer));
const routes = HttpApiBuilder.layer(CamelRunApi, { openapiPath }).pipe(
  Layer.provide(handlers),
  Layer.provideMerge(Layer.mergeAll(HttpServer.layerServices, ApiErrorEnvelope.layer, auth,
    AccountSettings.layer, Models.layer, DeepHealth.layer)),
  Layer.merge(requestRuntime),
);

const { handler } = HttpRouter.toWebHandler<
  Layer.Success<typeof routes>, Layer.Error<typeof routes>, Layer.Services<typeof routes>, never, WorkerEnv, WorkerEnv
>(routes, {
  disableLogger: true,
  routerConfig: { ...FindMyWay.strictConfig, maxParamLength: Infinity },
});

/** undefined indicates that the Hono router should handle the request. */
export async function tryCamelRunApi(request: Request, env: Env): Promise<Response | undefined> {
  // Hono owns preflights, including the hosted MCP and OAuth options handlers.
  if (request.method === "OPTIONS" || request.method !== request.method.toUpperCase()) return undefined;
  const response = await handler(request, Context.make(WorkerEnv, env));
  if (response.headers.has(routeMissHeader)) return undefined;
  if (response.headers.get("content-type") === "application/json; charset=utf-8") {
    // Hono's API error envelopes leave Content-Length to the HTTP server.
    response.headers.delete("content-length");
  }
  return response;
}
