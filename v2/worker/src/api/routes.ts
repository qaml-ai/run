import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import { HttpRouter, HttpServerRequest, HttpServerResponse } from "effect/http";
import { assertTenantScope, authenticateRequest, verifyAdminHeader } from "../auth.ts";
import { WorkerEnv } from "../effect/config.ts";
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

/** Carry native responses through the router without re-encoding streams, cookies or workerd upgrades. */
export function nativeResponse(state: WorkerRequestState["Service"], response: Response) {
  state.nativeResponse = response;
  return HttpServerResponse.empty();
}

export function route<const Path extends HttpRouter.PathInput>(
  method: Parameters<typeof HttpRouter.add>[0],
  path: Path,
  handle: (input: RouteInput<Path>) => Response | Promise<Response>,
) {
  return HttpRouter.add(method, path, Effect.gen(function* () {
    const request = webRequest(yield* HttpServerRequest.HttpServerRequest);
    const env = yield* WorkerEnv;
    const executionCtx = yield* WorkerExecutionContext;
    const state = yield* WorkerRequestState;
    // These routes use required path segments, which are decoded by FindMyWay.
    const params = (yield* HttpRouter.params) as RouteInput<Path>["params"];
    const response = yield* Effect.tryPromise({
      try: async () => handle({
        request, env, executionCtx, params,
        fetch: (request, targetEnv = env, ctx = executionCtx) => state.dispatch(request, targetEnv, ctx),
      }),
      catch: toApiErrorResponse,
    }).pipe(Effect.catch((response) => Effect.succeed(response)));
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
  handle: (input: RouteInput<Path>) => Response | Promise<Response>,
) {
  return route(method, path, (input) => {
    assertAdminRequest(input.env, input.request);
    return handle(input);
  });
}

type TenantRouteOptions = NonNullable<Parameters<typeof authenticateRequest>[2]> &
  NonNullable<Parameters<typeof assertTenantScope>[2]>;

export async function tenantAuth(
  env: Env, request: Request, scope?: string | readonly string[], options?: TenantRouteOptions,
) {
  const auth = await authenticateRequest(env, request, options);
  assertTenantScope(auth, scope, options);
  return auth;
}

export function tenantRoute<const Path extends HttpRouter.PathInput>(
  method: Parameters<typeof HttpRouter.add>[0],
  path: Path,
  handle: (input: RouteInput<Path> & { auth: AuthContext }) => Response | Promise<Response>,
  scope?: string | readonly string[],
) {
  return route(method, path, async (input) =>
    handle({ ...input, auth: await tenantAuth(input.env, input.request, scope) }));
}
