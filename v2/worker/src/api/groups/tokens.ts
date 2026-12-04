import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import type { HttpServerRequest } from "effect/http";
import { HttpApiBuilder, HttpApiEndpoint, HttpApiGroup, HttpApiSchema } from "effect/http-api";
import { assertCanMintScopes } from "../../lib/scopes.ts";
import { mintTenantApiKey } from "../../crypto.ts";
import { BadRequestError, ConflictError, fromPromise, fromSync, NotFoundError } from "../../effect/errors.ts";
import { isConsoleSignInKeyName } from "../../types.ts";
import type { CamelRunApi } from "../contract.ts";
import { CamelRunAuthMiddleware, TenantScope, tenantRequest, tenantRpc } from "../middleware.ts";
import { apiErrors, decodeRequest, json, readJson } from "../support.ts";

const token = {
  id: Schema.String, name: Schema.String, prefix: Schema.String, scopes: Schema.Array(Schema.String), createdAt: Schema.Number,
};
const payload = Schema.Struct({ name: Schema.optionalKey(Schema.String), scopes: Schema.optionalKey(Schema.Array(Schema.String)) });
const write = { scope: ["tokens:write", "admin"], disallowOAuth: true };
const normalizedScopes = Schema.mutable(Schema.Array(Schema.Trim.check(Schema.isNonEmpty())));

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
      const { auth } = yield* tenantRequest;
      const body = (yield* Effect.promise(() => readJson(request).catch(() => ({})))) as { name?: string; scopes?: unknown };
      const rawScopes = yield* fromSync(() => body.scopes);
      const requested = yield* decodeRequest(normalizedScopes, rawScopes === undefined ? [] : rawScopes,
        "`scopes` must be an array of non-empty strings");
      const scopes = requested.length ? requested : ["*"];
      yield* assertCanMintScopes(auth, scopes);
      const name = yield* fromSync(() => body.name?.trim() || "api-key");
      // The TenantDO distinguishes the console's own keys by name (V2-L20).
      if (isConsoleSignInKeyName(name)) {
        return yield* new BadRequestError({ code: "invalid_request",
          message: "`name` can't be 'console-session' or 'scan-login-session': those name the console's own sign-in keys" });
      }
      const minted = yield* fromPromise(() => mintTenantApiKey(auth.tenantId));
      const created = yield* tenantRpc((tenant) => tenant.createApiKey({
        id: minted.id, name, prefix: minted.prefix, keyHash: minted.keyHash, scopes,
      }));
      return json({
        id: created.id, name: created.name, token: minted.token, prefix: created.prefix, scopes: created.scopes, createdAt: created.createdAt,
      }, 201);
    }))
    .handleRaw("list", Effect.fn("Tokens.list")(function*() {
      const { auth } = yield* tenantRequest;
      const tokens = yield* tenantRpc((tenant) => tenant.listApiKeys());
      return json({ tokens: tokens.map(t => ({ ...t, current: auth.kind === "tenant" && t.id === auth.keyId })) });
    }))
    .handleRaw("revoke", Effect.fn("Tokens.revoke")(function*({ params: { id } }: { params: { id: string } }) {
      const { auth } = yield* tenantRequest;
      if (auth.kind === "tenant" && auth.keyId === id) {
        return yield* new ConflictError({ code: "cannot_revoke_active_key", message: "Cannot revoke the API key authenticating this request." });
      }
      const deleted = yield* tenantRpc((tenant) => tenant.deleteApiKey(id));
      if (!deleted) return yield* new NotFoundError({ code: "not_found", message: `Token '${id}' not found` });
      return json({ deleted: true });
    })));
}
