import * as Cause from "effect/Cause";
import * as ConfigProvider from "effect/ConfigProvider";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import { Etag, FetchHttpClient, HttpBody, HttpPlatform, HttpRouter, HttpServerResponse } from "effect/http";
import { HttpApi, HttpApiBuilder, HttpApiEndpoint, HttpApiError, HttpApiGroup, HttpApiMiddleware } from "effect/http-api";
import type { Env } from "../types.ts";
import { WorkerEnv, workerConfigProvider } from "./config.ts";
import { domainErrorResponse, isDomainError } from "./errors.ts";

const workerServices = Layer.mergeAll(
  Etag.layer,
  Layer.provideMerge(HttpPlatform.layer, FileSystem.layerNoop({})),
  Path.layer,
  FetchHttpClient.layer,
);

const json = "application/json; charset=utf-8";
const tooLargeBody = HttpBody.jsonUnsafe({ error: { code: "payload_too_large", message: "Request too large" } }, json);

function renderErrors<E, R>(effect: Effect.Effect<HttpServerResponse.HttpServerResponse, E, R>) {
  return Effect.catchCause(effect, (cause) => {
    const error = Cause.squash(cause);
    if (isDomainError(error)) return Effect.succeed(domainErrorResponse(error));

    if (HttpApiError.HttpApiSchemaError.is(error)) {
      const encoding = error.kind === "Body" || error.kind === "ResponseHeaders";
      return Effect.succeed(HttpServerResponse.jsonUnsafe({
        error: encoding
          ? { code: "internal_error", message: "Internal server error" }
          : { code: "invalid_request", message: "Invalid request" },
      }, { status: encoding ? 500 : 400, contentType: json }));
    }
    if (HttpApiError.HttpApiPayloadTooLarge.is(error)) {
      return Effect.succeed(HttpServerResponse.jsonUnsafe({
        error: { code: "payload_too_large", message: error.message },
      }, { status: 413, contentType: json }));
    }
    return Effect.failCause(cause);
  });
}

// Attach to the API before building its groups so declared errors bypass the default encoder.
export class ApiErrorEnvelope extends HttpApiMiddleware.Service<ApiErrorEnvelope>()("camelrun/ApiErrorEnvelope") {
  static readonly layer = Layer.succeed(ApiErrorEnvelope, renderErrors);
}

const apiServices = Layer.merge(workerServices, ApiErrorEnvelope.layer);

const requestRuntime = HttpRouter.middleware(
  (effect) => renderErrors(Effect.flatMap(WorkerEnv, (env) =>
    Effect.provide(Effect.interruptible(effect), ConfigProvider.layer(workerConfigProvider(env))),
  )).pipe(Effect.map((response) => response.status === 413 && response.body._tag === "Empty"
    ? HttpServerResponse.setBody(response, tooLargeBody)
    : response)),
  { global: true },
);

type StaticServices = Layer.Success<typeof apiServices> | HttpRouter.HttpRouter;
type RequestServices<R> = HttpRouter.Request<"Requires", R> | HttpRouter.Request<"GlobalRequires", R>;
type RequestErrors = HttpRouter.Request<"Error", unknown> | HttpRouter.Request<"GlobalError", unknown>;
type ApiHandlers<Id extends string, Groups extends HttpApiGroup.Constraint, Extra = never> = Layer.Layer<
  HttpApiGroup.ToService<Id, Groups>, unknown, StaticServices | Extra | RequestServices<WorkerEnv | Extra>
>;
type ApiExtra<Extra> = Layer.Layer<Extra, unknown, StaticServices | RequestServices<WorkerEnv | Extra> | RequestErrors>;
type WorkerApiHandler = (request: Request, env: Env, ctx?: ExecutionContext) => Promise<Response>;

export function makeWorkerApiHandler<Id extends string, Groups extends HttpApiGroup.Constraint>(
  api: HttpApi.HttpApi<Id, Groups>,
  handlersLayer: ApiHandlers<Id, Groups>,
  extraLayer?: undefined,
): WorkerApiHandler;
export function makeWorkerApiHandler<Id extends string, Groups extends HttpApiGroup.Constraint, Extra>(
  api: HttpApi.HttpApi<Id, Groups>,
  handlersLayer: ApiHandlers<Id, Groups, Extra>,
  extraLayer: ApiExtra<Extra>,
): WorkerApiHandler;
export function makeWorkerApiHandler<Id extends string, Groups extends HttpApiGroup.Constraint, Extra>(
  api: HttpApi.HttpApi<Id, Groups>,
  handlersLayer: ApiHandlers<Id, Groups, Extra>,
  extraLayer?: ApiExtra<Extra>,
): WorkerApiHandler {
  const extra = extraLayer ? Layer.provide(extraLayer, apiServices) : Layer.empty;
  const routes = HttpApiBuilder.layer(api).pipe(
    Layer.provide(handlersLayer),
    Layer.provideMerge([apiServices, extra]),
    Layer.merge(requestRuntime),
  );
  const { handler } = HttpRouter.toWebHandler<
    Layer.Success<typeof routes>, Layer.Error<typeof routes>, Layer.Services<typeof routes>, never, WorkerEnv, WorkerEnv
  >(routes, { disableLogger: true });
  return (request, env) => handler(request, Context.make(WorkerEnv, env));
}

const health = Schema.Struct({ ok: Schema.Literal(true), service: Schema.Literal("camelrun-worker-v2") });

export const HealthGroup = HttpApiGroup.make("health").add(
  HttpApiEndpoint.get("health", "/v2/health", { success: health }),
  HttpApiEndpoint.get("healthz", "/healthz", { success: health }),
);

export const HealthApi = HttpApi.make("health").add(HealthGroup).middleware(ApiErrorEnvelope);

const healthy = Effect.succeed({ ok: true, service: "camelrun-worker-v2" } as const);
export const HealthHandlers = HttpApiBuilder.group(HealthApi, "health", (handlers) => handlers
  .handle("health", () => healthy)
  .handle("healthz", () => healthy));
