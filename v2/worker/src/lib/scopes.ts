import * as Effect from "effect/Effect";
import { ForbiddenError, toApiError } from "../effect/errors.ts";
import type { AuthContext } from "../types.ts";

export function scopeGrants(held: readonly string[], target: string): boolean {
  if (held.includes("*")) return true;
  if (target === "*") return false;
  if (held.includes(target)) return true;
  const colon = target.indexOf(":");
  if (colon <= 0) return false;
  const prefix = target.slice(0, colon);
  return held.includes(`${prefix}:*`) ||
    // OAuth/convenience plural alias: "agents" grants agent:* operations only, never tokens/billing/tenant admin.
    (prefix === "agent" && held.includes("agents"));
}

export function hasScope(auth: AuthContext, required: string | readonly string[]): boolean {
  if (auth.kind === "admin") return true;
  const held = auth.scopes ?? [];
  const needed = Array.isArray(required) ? required : [required];
  return needed.some((req) => scopeGrants(held, req));
}

export const AGENT_TOKEN_SCOPES = ["agent:run", "agent:read", "agent:input"] as const;

export function canReceiveAgentToken(auth: AuthContext): boolean {
  return AGENT_TOKEN_SCOPES.every((scope) => hasScope(auth, scope));
}

const forbidden = (message: string) => new ForbiddenError({ code: "forbidden", message });

export const assertScopeEffect = Effect.fn("Scopes.assertScope")(function*(
  auth: AuthContext, required: string | readonly string[], message?: string,
) {
  if (!hasScope(auth, required)) {
    const label = Array.isArray(required) ? required.join(" or ") : required;
    return yield* forbidden(message ?? `Missing required scope: ${label}`);
  }
});

export function assertScope(auth: AuthContext, required: string | readonly string[], message?: string): void {
  Effect.runSync(assertScopeEffect(auth, required, message).pipe(Effect.mapError(toApiError)));
}

export const assertCanMintScopesEffect = Effect.fn("Scopes.assertCanMintScopes")(function*(
  auth: AuthContext, requestedScopes: readonly string[],
) {
  if (auth.kind === "admin") return;
  if (auth.kind === "agent" || auth.kind === "oauth") {
    return yield* forbidden("Only tenant API keys can mint API tokens");
  }
  yield* assertScopeEffect(auth, ["tokens:write", "admin"], "Missing required scope to mint API tokens");
  const held = auth.scopes ?? [];
  if (held.includes("*")) return;
  for (const requested of requestedScopes) {
    if (requested === "*") return yield* forbidden("Scoped API keys cannot mint wildcard (*) tokens");
    const allowed = requested.endsWith(":*")
      ? held.includes(requested) || (requested === "agent:*" && held.includes("agents"))
      : scopeGrants(held, requested);
    if (!allowed) return yield* forbidden(`Cannot mint scope '${requested}' that is not granted to the caller`);
  }
});

export function assertCanMintScopes(auth: AuthContext, requestedScopes: readonly string[]): void {
  Effect.runSync(assertCanMintScopesEffect(auth, requestedScopes).pipe(Effect.mapError(toApiError)));
}
