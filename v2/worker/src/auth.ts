import {
  constantTimeEqual,
  parseAgentTokenIds,
  parseRepoTokenTenant,
  parseTenantApiKeyTenant,
  REPO_TOKEN_PREFIX,
  sha256Hex,
} from "./crypto.ts";
import {
  tenantKeyAuth,
  assertCanMintScopes,
  assertScope,
  canReceiveAgentToken,
  hasScope,
  scopeGrants,
} from "./lib/scopes.ts";
import { OAUTH_ACCESS_PREFIX, resolveOAuthAccessToken } from "./oauth.ts";
import { getTenantStub } from "./tenant-rpc.ts";
import { ApiError, type AuthContext, type Env } from "./types.ts";

export { assertCanMintScopes, assertScope, canReceiveAgentToken, hasScope, scopeGrants };

function extractRawToken(
  req: Request,
  allowQueryToken = false,
): { token: string; source: "header" | "query" } | null {
  const authHeader = req.headers.get("authorization");
  if (authHeader) {
    const match = authHeader.match(/^Bearer\s+(.+)$/i);
    if (match?.[1]) {
      return { token: match[1].trim(), source: "header" };
    }
  }
  if (allowQueryToken) {
    const url = new URL(req.url);
    const q = url.searchParams.get("token");
    if (q) return { token: q.trim(), source: "query" };
  }
  return null;
}

export function verifyAdminHeader(env: Env, req: Request): boolean {
  const provided = req.headers.get("x-admin-key");
  if (!provided || !env.ADMIN_SECRET) return false;
  return constantTimeEqual(provided, env.ADMIN_SECRET);
}

export type ParsedRequestCredentials =
  | { kind: "admin"; tenantId: string }
  | { kind: "tenant"; tenantId: string; tokenHash: string }
  | { kind: "agent"; tenantId: string; agentId: string; tokenHash: string }
  | { kind: "repo"; tenantId: string; tokenHash: string };

async function parseExtractedCredentials(
  extracted: { token: string; source: "header" | "query" },
): Promise<Exclude<ParsedRequestCredentials, { kind: "admin" }>> {
  const { token, source } = extracted;

  if (source === "query" && token.startsWith(REPO_TOKEN_PREFIX)) {
    throw new ApiError(401, "unauthorized", "Repository tokens are not accepted in query parameters");
  }

  const tokenHash = await sha256Hex(token);

  if (token.startsWith("cr_live_")) {
    const tenantId = parseTenantApiKeyTenant(token);
    if (!tenantId) {
      throw new ApiError(401, "unauthorized", "Invalid API key");
    }
    return { kind: "tenant", tenantId, tokenHash };
  }

  if (token.startsWith("agt_tok_")) {
    const ids = parseAgentTokenIds(token);
    if (!ids) {
      throw new ApiError(401, "unauthorized", "Invalid agent token");
    }
    return { kind: "agent", tenantId: ids.tenantId, agentId: ids.agentId, tokenHash };
  }

  if (token.startsWith(REPO_TOKEN_PREFIX)) {
    const tenantId = parseRepoTokenTenant(token);
    if (!tenantId) {
      throw new ApiError(401, "unauthorized", "Invalid repo token");
    }
    return { kind: "repo", tenantId, tokenHash };
  }

  throw new ApiError(401, "unauthorized", "Unrecognized token format");
}

// OAuth is verified here before the TenantDO fast path. A connected app never receives the agent token.
export async function agentPutCredentials(env: Env, req: Request) {
  if (extractRawToken(req)?.token.startsWith(OAUTH_ACCESS_PREFIX)) {
    const auth = await authenticateRequest(env, req);
    assertTenantScope(auth, "agents");
    assertTenantScope(auth, "credential:write");
    return { kind: "oauth" as const, tenantId: auth.tenantId, grantId: auth.keyId };
  }
  return parseRequestCredentials(env, req, { allowAdmin: true });
}

export async function parseRequestCredentials(
  env: Env,
  req: Request,
  options?: { allowQueryToken?: boolean; allowAdmin?: boolean; adminTenantId?: string },
): Promise<ParsedRequestCredentials> {
  if (options?.allowAdmin && verifyAdminHeader(env, req)) {
    return {
      kind: "admin",
      tenantId: options.adminTenantId ?? req.headers.get("x-tenant-id") ?? "",
    };
  }

  const extracted = extractRawToken(req, options?.allowQueryToken ?? false);
  if (!extracted) {
    throw new ApiError(401, "unauthorized", "Missing Bearer token");
  }
  return parseExtractedCredentials(extracted);
}

export async function rejectRepoToken(
  env: Env,
  creds: Extract<ParsedRequestCredentials, { kind: "repo" }>,
  message = "Repository-scoped tokens cannot access this endpoint",
): Promise<never> {
  const verified = await getTenantStub(env, creds.tenantId).verifyRepoToken(creds.tokenHash);
  if (!verified) {
    throw new ApiError(401, "unauthorized", "Invalid, expired, or revoked repo token");
  }
  throw new ApiError(403, "forbidden", message);
}

export async function authenticateRequest(
  env: Env,
  req: Request,
  options?: { allowQueryToken?: boolean; allowAdmin?: boolean; adminTenantId?: string },
): Promise<AuthContext> {
  if (options?.allowAdmin && verifyAdminHeader(env, req)) {
    return {
      kind: "admin",
      tenantId: options.adminTenantId ?? req.headers.get("x-tenant-id") ?? "",
      scopes: ["*"],
    };
  }

  const extracted = extractRawToken(req, options?.allowQueryToken ?? false);
  if (!extracted) {
    throw new ApiError(401, "unauthorized", "Missing Bearer token");
  }

  if (extracted.token.startsWith(OAUTH_ACCESS_PREFIX)) {
    const oauth = await resolveOAuthAccessToken(env, extracted.token);
    if (!oauth) {
      throw new ApiError(401, "unauthorized", "Invalid or expired OAuth token");
    }
    return {
      kind: "oauth",
      tenantId: oauth.tenantId,
      // The grant's account: assertMayUseStoredCredentials checks a team member's grant against it.
      ...(oauth.accountId ? { accountId: oauth.accountId } : {}),
      keyId: oauth.grantId,
      scopes: oauth.scopes,
    };
  }

  const creds = await parseExtractedCredentials(extracted);

  if (creds.kind === "tenant") {
    const verified = await getTenantStub(env, creds.tenantId).verifyApiKey(creds.tokenHash);
    if (!verified) {
      throw new ApiError(401, "unauthorized", "Invalid API key");
    }
    return tenantKeyAuth(verified);
  }

  if (creds.kind === "repo") {
    const verified = await getTenantStub(env, creds.tenantId).verifyRepoToken(creds.tokenHash);
    if (!verified) {
      throw new ApiError(401, "unauthorized", "Invalid, expired, or revoked repo token");
    }
    return {
      kind: "repo",
      tenantId: verified.tenantId,
      keyId: verified.id,
      repoId: verified.repoId,
      repoMode: verified.mode,
      scopes: [],
    };
  }

  const verified = await getTenantStub(env, creds.tenantId).verifyAgentToken(
    creds.agentId,
    creds.tokenHash,
  );
  if (!verified) {
    throw new ApiError(401, "unauthorized", "Invalid agent token");
  }
  return {
    kind: "agent",
    tenantId: verified.tenantId,
    agentId: verified.agentId,
    agentTokenHash: creds.tokenHash,
    scopes: ["agent:run", "agent:read", "agent:input"],
  };
}

export function assertTenantScope(
  auth: AuthContext,
  requiredScope: string | readonly string[] = "*",
  options?: { disallowOAuth?: boolean },
): void {
  if (auth.kind === "agent") {
    throw new ApiError(403, "forbidden", "Agent-scoped tokens cannot access tenant management routes");
  }
  if (auth.kind === "repo") {
    throw new ApiError(403, "forbidden", "Repository-scoped tokens cannot access this endpoint");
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
  if (auth.kind === "repo") {
    throw new ApiError(403, "forbidden", "Repository-scoped tokens cannot access agent endpoints");
  }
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
