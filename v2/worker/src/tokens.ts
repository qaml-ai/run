import { recordCamelRunAnalytics } from "./analytics.ts";
import { assertCanMintScopes } from "./auth.ts";
import { mintRepoToken, mintTenantApiKey } from "./crypto.ts";
import { apiError, logEvent } from "./lib/reliable.ts";
import { parseRepoTokenCreateBody } from "./lib/repo-token-input.ts";
import { storeIssuedKey, teamRpc, teamsEnabled } from "./teams.ts";
import { getTenantStub } from "./tenant-rpc.ts";
import { CONSOLE_ACCOUNTS_DO_NAME } from "./tenant/shared.ts";
import { ApiError, isConsoleSignInKeyName, type AuthContext, type Env } from "./types.ts";

export interface CreateTenantTokenInput {
  name?: unknown;
  scopes?: unknown;
}

export async function createTenantToken(env: Env, auth: AuthContext, body: CreateTenantTokenInput) {
  let scopes: string[];
  if (body.scopes === undefined || (Array.isArray(body.scopes) && body.scopes.length === 0)) {
    scopes = auth.memberGrant && auth.scopes.includes("member") && !auth.scopes.includes("*") ? ["member"] : ["*"];
  } else if (
    Array.isArray(body.scopes) &&
    body.scopes.every((s): s is string => typeof s === "string" && s.trim().length > 0)
  ) {
    scopes = body.scopes.map((s) => s.trim());
  } else {
    throw new ApiError(400, "invalid_request", "`scopes` must be an array of non-empty strings");
  }
  assertCanMintScopes(auth, scopes);
  const name = (typeof body.name === "string" ? body.name.trim() : "") || "api-key";
  // The TenantDO tells the console's own keys apart by these names (a console run is not a run from code, V2-L20).
  if (name === "console-member" && teamsEnabled(env)) {
    throw apiError("invalid_request", "The name 'console-member' is reserved for console sign-in keys");
  }
  if (name !== "console-member" && isConsoleSignInKeyName(name)) {
    throw new ApiError(400, "invalid_request", "`name` can't be 'console-session' or 'scan-login-session': those name the console's own sign-in keys");
  }
  const minted = await mintTenantApiKey(auth.tenantId);
  const created = await storeIssuedKey(env, getTenantStub(env, auth.tenantId), auth, {
    id: minted.id,
    name,
    prefix: minted.prefix,
    keyHash: minted.keyHash,
    scopes,
  });
  return {
    id: created.id,
    name: created.name,
    token: minted.token,
    prefix: created.prefix,
    scopes: created.scopes,
    createdAt: created.createdAt,
  };
}

export async function listTenantTokens(env: Env, auth: AuthContext) {
  const tenant = getTenantStub(env, auth.tenantId);
  const enabled = teamsEnabled(env);
  const tokens = enabled ? await teamRpc(() => tenant.listVisibleTokens()) : await tenant.listApiKeys();
  const ids = [...new Set(tokens.flatMap((t) => (t.createdBy ? [t.createdBy.accountId] : [])))];
  const names =
    enabled && ids.length
      ? await teamRpc(() => getTenantStub(env, CONSOLE_ACCOUNTS_DO_NAME).getAccountNames(ids)).catch(() => {
          logEvent("team_token_creator_lookup_failed", { tenantId: auth.tenantId, accounts: ids.length });
          return [];
        })
      : [];
  const byId = new Map(names.map((row) => [row.accountId, row.name]));
  return {
    tokens: tokens.map((t) => ({
      ...t,
      createdBy: t.createdBy ? { accountId: t.createdBy.accountId, name: byId.get(t.createdBy.accountId) ?? null } : null,
      current: auth.kind === "tenant" && t.id === auth.keyId,
    })),
  };
}

export async function deleteTenantToken(env: Env, auth: AuthContext, id: string): Promise<{ deleted: true }> {
  const tenant = getTenantStub(env, auth.tenantId);
  if (teamsEnabled(env)) {
    if (!(await teamRpc(() => tenant.deleteVisibleToken(id, auth.keyId)))) {
      throw apiError("not_found", `Token '${id}' not found`);
    }
    return { deleted: true };
  }
  if (auth.kind === "tenant" && auth.keyId === id) {
    throw new ApiError(409, "cannot_revoke_active_key", "Cannot revoke the API key authenticating this request.");
  }
  if (!(await tenant.deleteApiKey(id))) {
    throw new ApiError(404, "not_found", `Token '${id}' not found`);
  }
  return { deleted: true };
}

export async function createRepoToken(env: Env, auth: AuthContext, repoId: string, body: unknown) {
  if (auth.kind !== "tenant") {
    throw new ApiError(403, "forbidden", "Only tenant API keys can manage repository tokens");
  }
  const parsed = parseRepoTokenCreateBody(body);
  const minted = await mintRepoToken(auth.tenantId);
  const created = await getTenantStub(env, auth.tenantId).createRepoToken({
    id: minted.id,
    repoId,
    tokenHash: minted.tokenHash,
    mode: parsed.mode,
    label: parsed.label,
    createdByKeyId: auth.keyId ?? null,
    ttlSeconds: parsed.ttlSeconds,
  });
  logEvent("repo_token_minted", {
    tenantId: auth.tenantId,
    repoId,
    tokenId: created.id,
    mode: created.mode,
    ttlSeconds: parsed.ttlSeconds,
    createdBy: auth.keyId ?? null,
  });
  recordCamelRunAnalytics(env, {
    event: "repo_token_minted",
    tenantId: auth.tenantId,
    agentId: `repo:${repoId}`,
    runId: created.id,
    model: created.mode,
    durationMs: parsed.ttlSeconds * 1000,
  });
  return {
    id: created.id,
    token: minted.token,
    repoId: created.repoId,
    mode: created.mode,
    label: created.label,
    createdAt: created.createdAt,
    expiresAt: created.expiresAt,
    createdBy: created.createdBy,
  };
}

export async function listRepoTokens(
  env: Env,
  auth: AuthContext,
  repoId: string,
  opts: { includeRevoked?: boolean } = {},
) {
  if (auth.kind !== "tenant") {
    throw new ApiError(403, "forbidden", "Only tenant API keys can manage repository tokens");
  }
  const tokens = await getTenantStub(env, auth.tenantId).listRepoTokens(repoId, {
    includeRevoked: Boolean(opts.includeRevoked),
  });
  return { tokens };
}

export async function revokeRepoToken(env: Env, auth: AuthContext, repoId: string, tokenId: string) {
  if (auth.kind !== "tenant") {
    throw new ApiError(403, "forbidden", "Only tenant API keys can manage repository tokens");
  }
  const result = await getTenantStub(env, auth.tenantId).revokeRepoToken(repoId, tokenId, auth.keyId ?? null);
  if (!result.alreadyRevoked) {
    logEvent("repo_token_revoked", {
      tenantId: auth.tenantId,
      repoId,
      tokenId: result.id,
      revokedBy: auth.keyId ?? null,
    });
    recordCamelRunAnalytics(env, {
      event: "repo_token_revoked",
      tenantId: auth.tenantId,
      agentId: `repo:${repoId}`,
      runId: result.id,
    });
  }
  return {
    id: result.id,
    repoId: result.repoId,
    revoked: result.revoked,
    revokedAt: result.revokedAt,
  };
}
