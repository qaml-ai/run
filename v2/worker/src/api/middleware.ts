import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import { HttpServerRequest } from "effect/http";
import { HttpApiMiddleware, HttpApiSecurity } from "effect/http-api";
import { Auth } from "../auth.ts";
import { WorkerEnv } from "../effect/config.ts";
import { ForbiddenError, UnauthorizedError } from "../effect/errors.ts";
import { getTenantStub } from "../tenant-rpc.ts";
import type { AuthContext } from "../types.ts";
import { apiErrors, legacy, webRequest } from "./support.ts";

export class CurrentAuth extends Context.Service<CurrentAuth, AuthContext>()("camelrun/CurrentAuth") {}

export const tenantRequest = Effect.all({ env: WorkerEnv, auth: CurrentAuth });

export const tenantRpc = <A>(run: (tenant: ReturnType<typeof getTenantStub>) => Promise<A>) =>
  Effect.flatMap(tenantRequest, ({ env, auth }) => legacy(() => run(getTenantStub(env, auth.tenantId))));

export class TenantScope extends Context.Service<TenantScope, {
  scope: string | readonly string[];
  disallowOAuth?: boolean;
  allowAdmin?: boolean;
}>()("camelrun/TenantScope") {}

export class AdminFailure extends Context.Service<AdminFailure, {
  status: 401 | 403;
  code: string;
  message: string;
}>()("camelrun/AdminFailure") {}

// The router supplies WorkerEnv per request. HttpApiBuilder treats middleware requirements as static layer inputs.
const workerEnv = Effect.flatMap(Effect.context<never>(), (context) => {
  const env = Context.getOrUndefined(context, WorkerEnv);
  return env === undefined ? Effect.die(new Error("Missing WorkerEnv")) : Effect.succeed(env);
});

export class CamelRunAuthMiddleware extends HttpApiMiddleware.Service<CamelRunAuthMiddleware, {
  provides: CurrentAuth;
}>()("camelrun/AuthMiddleware", {
  security: { bearer: HttpApiSecurity.bearer },
  error: apiErrors(401, 403),
}) {
  static readonly layer = Layer.effect(this, Effect.map(Auth, (auth): CamelRunAuthMiddleware["Service"] => ({
    bearer: (next, { endpoint, group }) => Effect.gen(function* () {
      const env = yield* workerEnv;
      const request = webRequest(yield* HttpServerRequest.HttpServerRequest);
      const access = Context.getOrUndefined(endpoint.annotations, TenantScope)
        ?? Context.getOrUndefined(group.annotations, TenantScope);
      const caller = yield* auth.authenticate(env, request, { allowAdmin: access?.allowAdmin });
      yield* auth.assertTenantScope(caller, access?.scope, { disallowOAuth: access?.disallowOAuth });
      return yield* Effect.provideService(next, CurrentAuth, caller);
    }),
  })));
}

export const adminKey = HttpApiSecurity.apiKey({ in: "header", key: "X-Admin-Key" });

export class AdminAuthMiddleware extends HttpApiMiddleware.Service<AdminAuthMiddleware>()("camelrun/AdminAuthMiddleware", {
  security: { adminKey },
  error: apiErrors(401, 403),
}) {
  static readonly layer = Layer.effect(this, Effect.map(Auth, (auth): AdminAuthMiddleware["Service"] => ({
    adminKey: (next, { endpoint }) => Effect.gen(function* () {
      const env = yield* workerEnv;
      const request = webRequest(yield* HttpServerRequest.HttpServerRequest);
      if (yield* auth.verifyAdmin(env, request)) return yield* next;
      const failure = Context.getOrUndefined(endpoint.annotations, AdminFailure);
      return yield* (failure?.status === 403
        ? new ForbiddenError({ code: failure.code, message: failure.message })
        : new UnauthorizedError({ code: "unauthorized", message: "Invalid or missing X-Admin-Key" }));
    }),
  })));
}
