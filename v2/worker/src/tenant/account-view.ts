import { logEvent } from "../lib/reliable.ts";
import { getTenantStub } from "../tenant-rpc.ts";
import { teamRpc, teamsEnabled } from "../teams.ts";
import { CONSOLE_ACCOUNTS_DO_NAME } from "./shared.ts";
import { ApiError, type AuthContext, type Env } from "../types.ts";

export function parseProviderKeyScope(raw: string | undefined, maxLen?: number): string | undefined {
  if (raw === undefined) return undefined;
  const scope = raw.trim();
  if (!scope || (maxLen !== undefined && scope.length > maxLen)) {
    throw new ApiError(400, "invalid_request", maxLen ? `Key scope must be 1-${maxLen} characters` : "Key scope is required");
  }
  return scope;
}

export async function listTenantProviders(env: Env, tenantId: string, rawScope?: string) {
  const scope = parseProviderKeyScope(rawScope);
  const providers = await getTenantStub(env, tenantId).listProviders(scope);
  return scope !== undefined ? { scope, providers } : { providers };
}

export async function listTenantTokens(env: Env, auth: AuthContext) {
  const tenant = getTenantStub(env, auth.tenantId);
  const enabled = teamsEnabled(env);
  const tokens = enabled ? await teamRpc(() => tenant.listVisibleTokens()) : await tenant.listApiKeys();
  const ids = [...new Set(tokens.flatMap((t) => (t.createdBy ? [t.createdBy.accountId] : [])))];
  const names = enabled && ids.length
    ? await teamRpc(() => getTenantStub(env, CONSOLE_ACCOUNTS_DO_NAME).getAccountNames(ids)).catch(() => {
        logEvent("team_token_creator_lookup_failed", { tenantId: auth.tenantId, accounts: ids.length });
        return [];
      })
    : [];
  const byId = new Map(names.map((row) => [row.accountId, row.name]));
  return tokens.map((t) => ({
    ...t,
    createdBy: t.createdBy ? { accountId: t.createdBy.accountId, name: byId.get(t.createdBy.accountId) ?? null } : null,
    current: auth.kind === "tenant" && t.id === auth.keyId,
  }));
}

export async function getV1MigrationStatus(env: Env, tenantId: string) {
  const notice = await getTenantStub(env, tenantId).getV1MigrationNotice();
  return { notice: notice && !notice.dismissedAt && notice.entries.length ? notice : null };
}

export async function dismissV1Migration(env: Env, tenantId: string) {
  return { dismissed: await getTenantStub(env, tenantId).dismissV1MigrationNotice() };
}
