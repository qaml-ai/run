import { getTenantStub } from "./tenant-rpc.ts";
import type { Env } from "./types.ts";

/** A console cookie as ingress describes it: its team, its account (none on a legacy cookie) and its key's SHA-256. */
export type ConsoleKeyClaim = { tenantId: string; accountId?: string | null; apiKeyHash?: string | null };

/**
 * Whether a console cookie still stands: its key exists on that team and is that account's key (a legacy cookie's key
 * belongs to no account). The same check an API call makes with the key, for routes that act on the cookie's team or
 * account instead (`/oauth/authorize`, v1 linking, verifying an address in the signed-in browser).
 */
export async function consoleKeyCurrent(env: Env, claim: ConsoleKeyClaim): Promise<boolean> {
  if (!claim.tenantId || typeof claim.apiKeyHash !== "string" || !/^[0-9a-f]{64}$/.test(claim.apiKeyHash)) return false;
  const key = await getTenantStub(env, claim.tenantId).verifyApiKey(claim.apiKeyHash);
  return !!key && key.tenantId === claim.tenantId && (key.accountId || undefined) === (claim.accountId || undefined);
}
