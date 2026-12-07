import { ApiError, type AuthContext } from "../types.ts";

export function tenantKeyAuth(verified: Omit<AuthContext, "kind"> & { memberGrant?: true }): AuthContext {
  const { memberGrant, ...key } = verified;
  // An older DO can verify a key with a user-chosen "member" scope but cannot attest a Teams grant.
  return { ...key, kind: "tenant", ...(key.scopes.includes("member") && !memberGrant && { legacyMemberScope: true }) };
}

export function scopeGrants(held: readonly string[], target: string, legacyMemberScope = false): boolean {
  if (held.includes("*")) return true;
  if (!legacyMemberScope && held.includes("member") && !["admin", "billing:write", "team:write"].includes(target)) return true;
  if (target === "*") return false;
  if (held.includes(target)) return true;
  const colon = target.indexOf(":");
  if (colon > 0) {
    const prefix = target.slice(0, colon);
    if (held.includes(`${prefix}:*`)) return true;
    // OAuth/convenience plural alias: "agents" grants agent:* operations only, never tokens/billing/tenant admin.
    if (prefix === "agent" && held.includes("agents")) return true;
  }
  return false;
}

export function hasScope(auth: AuthContext, required: string | readonly string[]): boolean {
  if (auth.kind === "admin") return true;
  const held = auth.scopes ?? [];
  const needed = Array.isArray(required) ? required : [required];
  return needed.some((req) => scopeGrants(held, req, auth.legacyMemberScope));
}

export const AGENT_TOKEN_SCOPES = ["agent:run", "agent:read", "agent:input"] as const;

export function canReceiveAgentToken(auth: AuthContext): boolean {
  return AGENT_TOKEN_SCOPES.every((scope) => hasScope(auth, scope));
}

export function assertScope(
  auth: AuthContext,
  required: string | readonly string[],
  message?: string,
): void {
  if (!hasScope(auth, required)) {
    const label = Array.isArray(required) ? required.join(" or ") : required;
    throw new ApiError(403, "forbidden", message ?? `Missing required scope: ${label}`);
  }
}

export function assertCanMintScopes(auth: AuthContext, requestedScopes: readonly string[]): void {
  if (auth.kind === "admin") return;
  if (auth.kind === "agent" || auth.kind === "oauth") {
    throw new ApiError(403, "forbidden", "Only tenant API keys can mint API tokens");
  }
  assertScope(auth, ["tokens:write", "admin"], "Missing required scope to mint API tokens");
  const held = auth.scopes ?? [];
  if (held.includes("*")) return;
  for (const requested of requestedScopes) {
    if (!auth.legacyMemberScope && held.includes("member")) {
      if (["*", "admin", "billing:write", "team:write", "billing:*", "team:*"].includes(requested)) {
        throw new ApiError(403, "forbidden", `Members cannot mint scope '${requested}'`);
      }
      continue;
    }
    if (requested === "*") {
      throw new ApiError(403, "forbidden", "Scoped API keys cannot mint wildcard (*) tokens");
    }
    if (requested.endsWith(":*")) {
      const prefix = requested.slice(0, -2);
      const allowed = held.includes(requested) || (prefix === "agent" && held.includes("agents"));
      if (!allowed) {
        throw new ApiError(
          403,
          "forbidden",
          `Cannot mint scope '${requested}' that is not granted to the caller`,
        );
      }
      continue;
    }
    if (!scopeGrants(held, requested, auth.legacyMemberScope)) {
      throw new ApiError(
        403,
        "forbidden",
        `Cannot mint scope '${requested}' that is not granted to the caller`,
      );
    }
  }
}
