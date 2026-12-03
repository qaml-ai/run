import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import { legacy, runLegacy } from "./api/support.ts";
import { UnauthorizedError, type DomainError } from "./effect/errors.ts";
import {
  constantTimeEqual,
  parseAgentTokenIds,
  parseTenantApiKeyTenant,
  sha256Hex,
} from "./crypto.ts";
import {
  assertCanMintScopes,
  assertScope,
  canReceiveAgentToken,
  hasScope,
  scopeGrants,
} from "./lib/scopes.ts";
import { OAUTH_ACCESS_PREFIX, resolveOAuthAccessToken } from "./oauth.ts";
import { getTenantStub } from "./tenant-do.ts";
import { ApiError, type AuthContext, type Env } from "./types.ts";

export { assertCanMintScopes, assertScope, canReceiveAgentToken, hasScope, scopeGrants };

function extractRawToken(req: Request, allowQueryToken = false): string | null {
  const authHeader = req.headers.get("authorization") ?? req.headers.get("Authorization");
  if (authHeader) {
    const match = authHeader.match(/^Bearer\s+(.+)$/i);
    if (match?.[1]) {
      return match[1].trim();
    }
  }
  if (allowQueryToken) {
    const url = new URL(req.url);
    const q = url.searchParams.get("token");
    if (q) return q.trim();
  }
  return null;
}

export function verifyAdminHeader(env: Env, req: Request): boolean {
  const provided = req.headers.get("x-admin-key") ?? req.headers.get("X-Admin-Key");
  if (!provided || !env.ADMIN_SECRET) return false;
  return constantTimeEqual(provided, env.ADMIN_SECRET);
}

export type ParsedRequestCredentials =
  | { kind: "admin"; tenantId: string }
  | { kind: "tenant"; tenantId: string; tokenHash: string }
  | { kind: "agent"; tenantId: string; agentId: string; tokenHash: string };

interface CredentialOptions {
  allowQueryToken?: boolean;
  allowAdmin?: boolean;
  adminTenantId?: string;
}

const unauthorized = (message: string) => new UnauthorizedError({ code: "unauthorized", message });

const parseCredentials = Effect.fn("Auth.parseCredentials")(function*(
  env: Env, req: Request, options?: CredentialOptions,
): Effect.fn.Return<ParsedRequestCredentials, DomainError> {
  if (options?.allowAdmin && verifyAdminHeader(env, req)) {
    return { kind: "admin", tenantId: options.adminTenantId ?? req.headers.get("x-tenant-id") ?? "" };
  }

  const token = extractRawToken(req, options?.allowQueryToken ?? false);
  if (!token) return yield* unauthorized("Missing Bearer token");
  const tokenHash = yield* legacy(() => sha256Hex(token));

  if (token.startsWith("cr_live_")) {
    const tenantId = parseTenantApiKeyTenant(token);
    if (!tenantId) return yield* unauthorized("Invalid API key");
    return { kind: "tenant", tenantId, tokenHash };
  }
  if (token.startsWith("agt_tok_")) {
    const ids = parseAgentTokenIds(token);
    if (!ids) return yield* unauthorized("Invalid agent token");
    return { kind: "agent", tenantId: ids.tenantId, agentId: ids.agentId, tokenHash };
  }
  return yield* unauthorized("Unrecognized token format");
});

const authenticate = Effect.fn("Auth.authenticate")(function*(
  env: Env, req: Request, options?: CredentialOptions,
): Effect.fn.Return<AuthContext, DomainError> {
  if (!(options?.allowAdmin && verifyAdminHeader(env, req))) {
    const raw = extractRawToken(req, options?.allowQueryToken ?? false);
    if (raw?.startsWith(OAUTH_ACCESS_PREFIX)) {
      const oauth = yield* legacy(() => resolveOAuthAccessToken(env, raw));
      if (!oauth) return yield* unauthorized("Invalid or expired OAuth token");
      const tenant = getTenantStub(env, oauth.tenantId);
      const [profile] = yield* legacy(() => Promise.all([tenant.getProfile(), tenant.assertAccountAccess()]));
      if (!profile) return yield* unauthorized("Account no longer exists");
      return { kind: "oauth", tenantId: oauth.tenantId, keyId: oauth.grantId, scopes: oauth.scopes };
    }
  }

  const creds = yield* parseCredentials(env, req, options);
  if (creds.kind === "admin") return { ...creds, scopes: ["*"] };
  const tenant = getTenantStub(env, creds.tenantId);
  if (creds.kind === "tenant") {
    const verified = yield* legacy(() => tenant.verifyApiKey(creds.tokenHash));
    if (!verified) return yield* unauthorized("Invalid API key");
    return {
      kind: "tenant", tenantId: verified.tenantId, keyId: verified.keyId, scopes: verified.scopes,
    };
  }

  const verified = yield* legacy(() => tenant.verifyAgentToken(creds.agentId, creds.tokenHash));
  if (!verified) return yield* unauthorized("Invalid agent token");
  return {
    kind: "agent",
    tenantId: verified.tenantId,
    agentId: verified.agentId,
    scopes: ["agent:run", "agent:read", "agent:input"],
  };
});

const auth = {
  authenticate,
  parseCredentials,
  verifyAdmin: Effect.fn("Auth.verifyAdmin")((env: Env, req: Request) =>
    Effect.sync(() => verifyAdminHeader(env, req))),
  assertTenantScope: Effect.fn("Auth.assertTenantScope")((...args: Parameters<typeof assertTenantScope>) =>
    legacy(() => assertTenantScope(...args))),
};

export class Auth extends Context.Service<Auth, typeof auth>()("camelrun/Auth") {
  static readonly layer = Layer.succeed(this, auth);
}

export function parseRequestCredentials(
  env: Env, req: Request, options?: CredentialOptions,
): Promise<ParsedRequestCredentials> {
  return runLegacy(parseCredentials(env, req, options));
}

export function authenticateRequest(
  env: Env, req: Request, options?: CredentialOptions,
): Promise<AuthContext> {
  return runLegacy(authenticate(env, req, options));
}

export function assertTenantScope(
  auth: AuthContext,
  requiredScope: string | readonly string[] = "*",
  options?: { disallowOAuth?: boolean },
): void {
  if (auth.kind === "agent") {
    throw new ApiError(403, "forbidden", "Agent-scoped tokens cannot access tenant management routes");
  }
  if (options?.disallowOAuth && auth.kind === "oauth") {
    throw new ApiError(403, "forbidden", "OAuth tokens cannot access this endpoint");
  }
  assertScope(auth, requiredScope);
}

export function assertAgentAccess(
  auth: AuthContext,
  targetAgentId: string,
  operation: "read" | "run" | "input" | "admin",
): void {
  if (auth.kind === "agent") {
    if (auth.agentId !== targetAgentId) {
      throw new ApiError(403, "forbidden", "Agent token is scoped to a different agent");
    }
    if (operation === "admin") {
      throw new ApiError(403, "forbidden", "Agent token cannot modify configuration or delete agents");
    }
  }
  assertScope(auth, `agent:${operation}`);
}
