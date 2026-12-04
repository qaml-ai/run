import * as Cause from "effect/Cause";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import { HttpRouter, HttpServerRequest, HttpServerResponse } from "effect/http";
import { Auth, verifyAdminHeader } from "../auth.ts";
import { WorkerEnv } from "../effect/config.ts";
import { isDomainError, runLegacy, unwrapDomainError } from "../effect/errors.ts";
import { ApiError, toApiErrorResponse, type AuthContext, type Env } from "../types.ts";
import { webRequest } from "./support.ts";

export class WorkerExecutionContext extends Context.Service<WorkerExecutionContext, ExecutionContext>()(
  "camelrun/WorkerExecutionContext",
) {}

type WorkerFetch = (request: Request, env: Env, ctx: ExecutionContext) => Promise<Response>;

export class WorkerRequestState extends Context.Service<WorkerRequestState, {
  readonly dispatch: WorkerFetch;
  nativeResponse?: Response;
}>()("camelrun/WorkerRequestState") {}

type RouteParams<Path extends string> =
  Path extends `${string}/:${infer Param}/${infer Rest}` ? Param | RouteParams<`/${Rest}`> :
  Path extends `${string}/:${infer Param}` ? Param : never;

export interface RouteInput<Path extends HttpRouter.PathInput = HttpRouter.PathInput> {
  readonly request: Request;
  readonly env: Env;
  readonly executionCtx: ExecutionContext;
  readonly params: Readonly<Record<RouteParams<Path>, string>>;
  readonly fetch: (request: Request, env?: Env, ctx?: ExecutionContext) => Promise<Response>;
}

type RouteResponse = Response | Promise<Response> | Effect.Effect<Response, unknown>;

function resolveResponse(handle: () => RouteResponse): Effect.Effect<Response, unknown> {
  return Effect.try({ try: handle, catch: (error) => error }).pipe(Effect.flatMap((response) => {
    if (Effect.isEffect(response)) return response;
    if (response instanceof Response) return Effect.succeed(response);
    return Effect.tryPromise({ try: () => response, catch: (error) => error });
  }));
}

/** Carry native responses through the router without re-encoding streams, cookies or workerd upgrades. */
export function nativeResponse(state: WorkerRequestState["Service"], response: Response) {
  state.nativeResponse = response;
  return HttpServerResponse.empty();
}

export function route<const Path extends HttpRouter.PathInput>(
  method: Parameters<typeof HttpRouter.add>[0],
  path: Path,
  handle: (input: RouteInput<Path>) => RouteResponse,
) {
  return HttpRouter.add(method, path, Effect.gen(function* () {
    const request = webRequest(yield* HttpServerRequest.HttpServerRequest);
    const env = yield* WorkerEnv;
    const executionCtx = yield* WorkerExecutionContext;
    const state = yield* WorkerRequestState;
    // These routes use required path segments, which are decoded by FindMyWay.
    const params = (yield* HttpRouter.params) as RouteInput<Path>["params"];
    const response = yield* resolveResponse(() => handle({
      request, env, executionCtx, params,
      fetch: (request, targetEnv = env, ctx = executionCtx) => state.dispatch(request, targetEnv, ctx),
    })).pipe(
      Effect.catchCause((cause) => {
        const error = Cause.squash(cause);
        return Effect.succeed(toApiErrorResponse(isDomainError(error) ? unwrapDomainError(error) : error));
      }),
    );
    return nativeResponse(state, response);
  }), { uninterruptible: true });
}

export function assertAdminRequest(env: Env, request: Request) {
  if (!verifyAdminHeader(env, request)) {
    throw new ApiError(401, "unauthorized", "Invalid or missing X-Admin-Key");
  }
}

export function adminRoute<const Path extends HttpRouter.PathInput>(
  method: Parameters<typeof HttpRouter.add>[0],
  path: Path,
  handle: (input: RouteInput<Path>) => RouteResponse,
) {
  return route(method, path, (input) => {
    assertAdminRequest(input.env, input.request);
    return handle(input);
  });
}

type TenantRouteOptions = NonNullable<Parameters<typeof Auth.Service.authenticate>[2]> &
  NonNullable<Parameters<typeof Auth.Service.assertTenantScope>[2]>;

const authorizeTenant = Effect.fn("Routes.authorizeTenant")(function*(
  env: Env, request: Request, scope?: string | readonly string[], options?: TenantRouteOptions,
) {
  const service = yield* Auth;
  const auth = yield* service.authenticate(env, request, options);
  yield* service.assertTenantScope(auth, scope, options);
  return auth;
});

export function tenantAuth(
  env: Env, request: Request, scope?: string | readonly string[], options?: TenantRouteOptions,
) {
  return runLegacy(authorizeTenant(env, request, scope, options).pipe(Effect.provide(Auth.layer)));
}

export function tenantRoute<const Path extends HttpRouter.PathInput>(
  method: Parameters<typeof HttpRouter.add>[0],
  path: Path,
  handle: (input: RouteInput<Path> & { auth: AuthContext }) => RouteResponse,
  scope?: string | readonly string[],
) {
  return route(method, path, (input) => authorizeTenant(input.env, input.request, scope).pipe(
    Effect.flatMap((auth) => resolveResponse(() => handle({ ...input, auth }))),
    Effect.provide(Auth.layer),
  ));
}
