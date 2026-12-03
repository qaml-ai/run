import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import type { HttpServerRequest } from "effect/http";
import { HttpApiBuilder, HttpApiEndpoint, HttpApiGroup, HttpApiSchema } from "effect/http-api";
import { assertCanMintScopes } from "../../auth.ts";
import { mintTenantApiKey } from "../../crypto.ts";
import { WorkerEnv } from "../../effect/config.ts";
import { getTenantStub } from "../../tenant-rpc.ts";
import { ApiError, isConsoleSignInKeyName } from "../../types.ts";
import type { CamelRunApi } from "../contract.ts";
import { CamelRunAuthMiddleware, CurrentAuth, TenantScope } from "../middleware.ts";
import { apiErrors, json, legacy, readJson } from "../support.ts";

const token = {
  id: Schema.String, name: Schema.String, prefix: Schema.String, scopes: Schema.Array(Schema.String), createdAt: Schema.Number,
};
const payload = Schema.Struct({ name: Schema.optionalKey(Schema.String), scopes: Schema.optionalKey(Schema.Array(Schema.String)) });
const write = { scope: ["tokens:write", "admin"], disallowOAuth: true };

export const TokensGroup = HttpApiGroup.make("tokens").add(
  HttpApiEndpoint.post("create", "/v2/tokens", {
    payload, success: Schema.Struct({ ...token, token: Schema.String }).pipe(HttpApiSchema.status(201)), error: apiErrors(400, 500),
  }).annotate(TenantScope, write),
  HttpApiEndpoint.get("list", "/v2/tokens", {
    success: Schema.Struct({ tokens: Schema.Array(Schema.Struct({
      ...token, lastUsedAt: Schema.NullOr(Schema.Number), current: Schema.Boolean,
    })) }),
    error: apiErrors(500),
  }).annotate(TenantScope, { scope: ["tokens:read", "tokens:write", "admin"], disallowOAuth: true }),
  HttpApiEndpoint.delete("revoke", "/v2/tokens/:id", {
    params: { id: Schema.String }, success: Schema.Struct({ deleted: Schema.Literal(true) }), error: apiErrors(404, 409, 500),
  }).annotate(TenantScope, write),
).middleware(CamelRunAuthMiddleware);

export function tokensHandlers(api: typeof CamelRunApi) {
  return HttpApiBuilder.group(api, "tokens", (handlers) => handlers
    .handleRaw("create", Effect.fn("Tokens.create")(function*({ request }: { request: HttpServerRequest.HttpServerRequest }) {
      const env = yield* WorkerEnv;
      const auth = yield* CurrentAuth;
      return yield* legacy(async () => {
        const body = (await readJson(request).catch(() => ({}))) as { name?: string; scopes?: unknown };
        let scopes: string[];
        if (body.scopes === undefined || (Array.isArray(body.scopes) && body.scopes.length === 0)) {
          scopes = ["*"];
        } else if (Array.isArray(body.scopes) && body.scopes.every((s): s is string => typeof s === "string" && s.trim().length > 0)) {
          scopes = body.scopes.map((s) => s.trim());
        } else {
          throw new ApiError(400, "invalid_request", "`scopes` must be an array of non-empty strings");
        }
        assertCanMintScopes(auth, scopes);
        const name = body.name?.trim() || "api-key";
        // The TenantDO tells the console's own keys apart by these names (a console run is not a run from code, V2-L20).
        if (isConsoleSignInKeyName(name)) {
          throw new ApiError(400, "invalid_request", "`name` can't be 'console-session' or 'scan-login-session': those name the console's own sign-in keys");
        }
        const minted = await mintTenantApiKey(auth.tenantId);
        const created = await getTenantStub(env, auth.tenantId).createApiKey({
          id: minted.id, name, prefix: minted.prefix, keyHash: minted.keyHash, scopes,
        });
        return json({
          id: created.id, name: created.name, token: minted.token, prefix: created.prefix, scopes: created.scopes, createdAt: created.createdAt,
        }, 201);
      });
    }))
    .handleRaw("list", Effect.fn("Tokens.list")(function*() {
      const env = yield* WorkerEnv;
      const auth = yield* CurrentAuth;
      const tokens = yield* legacy(() => getTenantStub(env, auth.tenantId).listApiKeys());
      return json({ tokens: tokens.map(t => ({ ...t, current: auth.kind === "tenant" && t.id === auth.keyId })) });
    }))
    .handleRaw("revoke", Effect.fn("Tokens.revoke")(function*({ params: { id } }: { params: { id: string } }) {
      const env = yield* WorkerEnv;
      const auth = yield* CurrentAuth;
      return yield* legacy(async () => {
        if (auth.kind === "tenant" && auth.keyId === id) {
          throw new ApiError(409, "cannot_revoke_active_key", "Cannot revoke the API key authenticating this request.");
        }
        if (!(await getTenantStub(env, auth.tenantId).deleteApiKey(id))) {
          throw new ApiError(404, "not_found", `Token '${id}' not found`);
        }
        return json({ deleted: true });
      });
    })));
}
