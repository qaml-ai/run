import { apiError, logEvent } from "../lib/reliable.ts";
import { getTenantStub } from "../tenant-rpc.ts";
import { passwordEmailVerified } from "./account-email.ts";
import { ensureConsoleAccountTables, readConsoleAccountById, saveConsoleAccount } from "./accounts.ts";
import type { Tenant } from "./context.ts";
import { mintTenantApiKey, sealSecret, vaultSecret } from "../crypto.ts";
import { STARTER_CREDIT_MODEL } from "../starter-credit.ts";
import { CONSOLE_SESSION_KEY_NAME } from "../types.ts";

export const END_SESSIONS_JOB = "directory:account-sessions-end";
export type SessionRotation = { accountId: string; tenantId: string; notBefore: number };

/** A dedicated object per tenant serializes signups and rotations while both the account
 * directory and the tenant holding api_keys can still be serving the previous version. */
export async function ensureConsoleSessionKey(t: Tenant, tenantId: string, name: string, credits: { initialStarterCreditUsd?: number; initialInfraCreditUsd?: number }, rotateThrough?: number): Promise<string> {
  return t.ctx.blockConcurrencyWhile(async () => {
    const tenant = getTenantStub(t.env, tenantId);
    const profile = await tenant.getProfile();
    const saved = t.ctx.storage.kv.get<{ id: string; sealed: string; rotatedThrough?: number }>("console_session_key");
    const keys = profile ? await tenant.listApiKeys() : [];
    const active = saved && keys.some(key => key.id === saved.id);
    const reuse = active && (rotateThrough === undefined || (saved.rotatedThrough ?? 0) >= rotateThrough);
    if (reuse) {
      for (const key of keys) {
        if (key.name === CONSOLE_SESSION_KEY_NAME && key.id !== saved.id) await tenant.deleteApiKey(key.id);
      }
      return saved.sealed;
    }
    if (rotateThrough !== undefined && !profile) throw apiError("tenant_not_found", "tenant_not_found");
    const key = await mintTenantApiKey(tenantId);
    const sealed = await sealSecret(key.token, vaultSecret(t.env));
    // Save first. After interruption, membership in api_keys decides whether this key was issued.
    t.ctx.storage.kv.put("console_session_key", { id: key.id, sealed, rotatedThrough: Math.max(saved?.rotatedThrough ?? 0, rotateThrough ?? 0) });
    if (profile) {
      await tenant.createApiKey({ id: key.id, name: CONSOLE_SESSION_KEY_NAME, prefix: key.prefix, keyHash: key.keyHash, scopes: ["*"] });
    } else {
      await tenant.initTenant({
        tenantId, name, tier: "pro", initialCreditsUsd: 0, ...credits, starterCreditModel: STARTER_CREDIT_MODEL,
        keyId: key.id, keyPrefix: key.prefix, keyHash: key.keyHash, consoleSession: true,
      });
    }
    for (const old of keys) {
      if (old.name === CONSOLE_SESSION_KEY_NAME) await tenant.deleteApiKey(old.id);
    }
    return sealed;
  });
}

export function rotateConsoleSessionKey(t: Tenant, tenantId: string, notBefore: number) {
  return ensureConsoleSessionKey(t, tenantId, tenantId, {}, notBefore);
}

// Commit the recovery intent with the password. Duplicate attempts share the same owner-side rotation.
export function scheduleAccountSessionsEnd(t: Tenant, accountId: string, tenantId: string, now: number) {
  const last = t.ctx.storage.kv.get<number>("account_sessions_end_sequence") ?? 0;
  const notBefore = Math.max(now, last + 1);
  t.ctx.storage.kv.put("account_sessions_end_sequence", notBefore);
  const payload: SessionRotation = { accountId, tenantId, notBefore };
  t.alarmJobs.pushSync({ id: `${END_SESSIONS_JOB}:${accountId}`, fn: END_SESSIONS_JOB, retry: "retry", time: now + 30_000, payload });
  return notBefore;
}

export async function finishAccountSessionsEnd(t: Tenant, rotation: SessionRotation) {
  ensureConsoleAccountTables(t);
  const { tenantId, accountId, notBefore } = rotation;
  const jobId = `${END_SESSIONS_JOB}:${accountId}`;
  const account = readConsoleAccountById(t, accountId);
  if (!account || account.tenantId !== tenantId) throw apiError("account_changed", "account_changed");
  if (account.email && passwordEmailVerified(account)) {
    await getTenantStub(t.env, tenantId).configureAbuseIdentity({
      kind: "self_serve", email: account.email, verified: true, provider: "password", existingOnly: true,
    });
  }
  const owner = getTenantStub(t.env, `__console_session_key__:${tenantId}`);
  const sealed = await owner.rotateConsoleSessionKey(tenantId, notBefore);
  // A newer reset can arrive while the owner is rotating. Its job owns the directory write.
  const pending = t.alarmJobs.get(jobId)?.payload as SessionRotation | undefined;
  if (pending?.notBefore === notBefore) {
    await saveConsoleAccount(t, { accountId, tenantId, identityKeys: [], sealedConsoleKey: sealed, replaceConsoleKey: true });
    if ((t.alarmJobs.get(jobId)?.payload as SessionRotation | undefined)?.notBefore === notBefore) await t.alarmJobs.cancel(jobId);
  }
  return sealed;
}

export async function retryAccountSessionsEnd(t: Tenant, rotation: SessionRotation) {
  try {
    await finishAccountSessionsEnd(t, rotation);
  } catch {
    logEvent("account_sessions_end_retry");
    throw new Error("account_sessions_end_retry");
  }
}
