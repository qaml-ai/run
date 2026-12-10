import { ApiError, type AuthContext } from "../types.ts";

export function tenantKeyAuth(verified: Omit<AuthContext, "kind">): AuthContext {
  return { ...verified, kind: "tenant" };
}

/**
 * What a team member's session key (`member`, memberGrant) does not hold: account administration, and native
 * credentials (`/v2/credentials`, attaching one), which only an admin's key or a key minted with them holds.
 */
const MEMBER_WITHHELD = new Set(["admin", "billing:write", "team:write", "credential:read", "credential:write", "credential:*"]);
const MEMBER_UNMINTABLE = new Set(["*", "admin", "billing:write", "team:write", "billing:*", "team:*", "credential:read", "credential:write", "credential:*"]);

/** The scopes that may manage or attach native credentials (either one). */
export const CREDENTIAL_SCOPES = ["credential:read", "credential:write"] as const;

export function scopeGrants(held: readonly string[], target: string, memberGrant = false): boolean {
  if (held.includes("*")) return true;
  if (memberGrant && held.includes("member") && !MEMBER_WITHHELD.has(target)) return true;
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
  return needed.some((req) => scopeGrants(held, req, auth.memberGrant));
}

/**
 * Intersect start-time scopes with current scopes on workflow resume so a downgraded key or
 * grant loses revoked privileges immediately while an upgraded key never gains more than it
 * started with.
 */
export function intersectScopes(
  startScopes: readonly string[],
  startMemberGrant: boolean,
  currentScopes: readonly string[],
  currentMemberGrant: boolean,
): { scopes: string[]; memberGrant?: true } {
  if (startScopes.includes("*")) {
    return {
      scopes: [...currentScopes],
      ...(currentMemberGrant ? { memberGrant: true as const } : {}),
    };
  }
  if (currentScopes.includes("*")) {
    return {
      scopes: [...startScopes],
      ...(startMemberGrant ? { memberGrant: true as const } : {}),
    };
  }
  const out: string[] = [];
  const seen = new Set<string>();
  const add = (scope: string) => {
    if (!seen.has(scope)) {
      seen.add(scope);
      out.push(scope);
    }
  };
  for (const s of startScopes) {
    if (s !== "*" && s !== "member" && scopeGrants(currentScopes, s, currentMemberGrant)) {
      add(s);
    }
  }
  for (const s of currentScopes) {
    if (s !== "*" && s !== "member" && scopeGrants(startScopes, s, startMemberGrant)) {
      add(s);
    }
  }
  const bothMember =
    startMemberGrant &&
    startScopes.includes("member") &&
    currentMemberGrant &&
    currentScopes.includes("member");
  if (bothMember) {
    add("member");
    return { scopes: out, memberGrant: true as const };
  }
  return { scopes: out };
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
  if (auth.kind === "agent" || auth.kind === "oauth" || auth.kind === "repo") {
    throw new ApiError(403, "forbidden", "Only tenant API keys can mint API tokens");
  }
  assertScope(auth, ["tokens:write", "admin"], "Missing required scope to mint API tokens");
  const held = auth.scopes ?? [];
  if (held.includes("*")) return;
  for (const requested of requestedScopes) {
    if (auth.memberGrant && held.includes("member")) {
      if (MEMBER_UNMINTABLE.has(requested)) {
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
    if (!scopeGrants(held, requested, auth.memberGrant)) {
      throw new ApiError(
        403,
        "forbidden",
        `Cannot mint scope '${requested}' that is not granted to the caller`,
      );
    }
  }
}
