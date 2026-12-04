import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import { legacy, runLegacy } from "./api/support.ts";
import { ForbiddenError, UnauthorizedError, runApiSync, type DomainError } from "./effect/errors.ts";
import {
  constantTimeEqual,
  parseAgentTokenIds,
  parseTenantApiKeyTenant,
  sha256Hex,
} from "./crypto.ts";
import {
  AGENT_TOKEN_SCOPES,
  assertScope,
  assertScopeEffect,
  canReceiveAgentToken,
  hasScope,
  scopeGrants,
} from "./lib/scopes.ts";
import { OAUTH_ACCESS_PREFIX, resolveOAuthAccessToken } from "./oauth.ts";
import { getTenantStub } from "./tenant-do.ts";
import type { AuthContext, Env } from "./types.ts";

export { assertScope, canReceiveAgentToken, hasScope, scopeGrants };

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

function adminCredentials(env: Env, req: Request, options?: CredentialOptions) {
  if (!options?.allowAdmin || !verifyAdminHeader(env, req)) return;
  return { kind: "admin" as const, tenantId: options.adminTenantId ?? req.headers.get("x-tenant-id") ?? "" };
}

const parseBearer = Effect.fnUntraced(function*(token: string | null): Effect.fn.Return<Exclude<ParsedRequestCredentials, { kind: "admin" }>, DomainError> {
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

const parseCredentials = Effect.fn("Auth.parseCredentials")(function*(env: Env, req: Request, options?: CredentialOptions) {
  return adminCredentials(env, req, options) ?? (yield* parseBearer(extractRawToken(req, options?.allowQueryToken)));
});

const authenticate = Effect.fn("Auth.authenticate")(function*(
  env: Env, req: Request, options?: CredentialOptions,
): Effect.fn.Return<AuthContext, DomainError> {
  const admin = adminCredentials(env, req, options);
  if (admin) return { ...admin, scopes: ["*"] };
  const token = extractRawToken(req, options?.allowQueryToken);
  if (token?.startsWith(OAUTH_ACCESS_PREFIX)) {
    const oauth = yield* legacy(() => resolveOAuthAccessToken(env, token));
    if (!oauth) return yield* unauthorized("Invalid or expired OAuth token");
    const tenant = getTenantStub(env, oauth.tenantId);
    const [profile] = yield* legacy(() => Promise.all([tenant.getProfile(), tenant.assertAccountAccess()]));
    if (!profile) return yield* unauthorized("Account no longer exists");
    return { kind: "oauth", tenantId: oauth.tenantId, keyId: oauth.grantId, scopes: oauth.scopes };
  }

  const creds = yield* parseBearer(token);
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
    scopes: [...AGENT_TOKEN_SCOPES],
  };
});

const tenantScopeCheck = Effect.fn("Auth.assertTenantScope")(function* (
  caller: AuthContext, required: string | readonly string[] = "*", options?: { disallowOAuth?: boolean },
) {
  if (caller.kind === "agent") {
    return yield* new ForbiddenError({ code: "forbidden", message: "Agent-scoped tokens cannot access tenant management routes" });
  }
  if (options?.disallowOAuth && caller.kind === "oauth") {
    return yield* new ForbiddenError({ code: "forbidden", message: "OAuth tokens cannot access this endpoint" });
  }
  yield* assertScopeEffect(caller, required);
});

const auth = {
  authenticate,
  parseCredentials,
  verifyAdmin: (env: Env, req: Request) => Effect.sync(() => verifyAdminHeader(env, req)),
  assertTenantScope: tenantScopeCheck,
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
  runApiSync(tenantScopeCheck(auth, requiredScope, options));
}

export const assertAgentAccess = Effect.fn("Auth.assertAgentAccess")(function*(
  auth: AuthContext,
  targetAgentId: string,
  operation: "read" | "run" | "input" | "admin",
) {
  if (auth.kind === "agent") {
    if (auth.agentId !== targetAgentId) {
      return yield* new ForbiddenError({ code: "forbidden", message: "Agent token is scoped to a different agent" });
    }
    if (operation === "admin") {
      return yield* new ForbiddenError({ code: "forbidden", message: "Agent token cannot modify configuration or delete agents" });
    }
  }
  yield* assertScopeEffect(auth, `agent:${operation}`);
});
