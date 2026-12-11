import { apiError, logEvent } from "../lib/reliable.ts";
import { getTenantStub } from "../tenant-rpc.ts";
import { teamsEnabled } from "../teams.ts";
import { accountAddressVerified, ensureConsoleAccountTables, readConsoleAccountById, saveConsoleAccount } from "./accounts.ts";
import type { Tenant } from "./context.ts";
import { mintTenantApiKey, sealSecret, vaultKeys } from "../crypto.ts";
import { CONSOLE_SESSION_KEY_NAME } from "../types.ts";

export const END_SESSIONS_JOB = "directory:account-sessions-end";
export type SessionRotation = { accountId: string; tenantId: string; notBefore: number };

export function rotateConsoleSessionKey(t: Tenant, tenantId: string, notBefore: number): Promise<string> {
  if (!tenantId) throw apiError("missing_tenant", "Missing tenant identifier");
  return t.ctx.blockConcurrencyWhile(async () => {
    const tenant = getTenantStub(t.env, tenantId);
    const keys = await tenant.listApiKeys();
    const saved = t.ctx.storage.kv.get<{ id: string; sealed: string; rotatedThrough?: number }>("console_session_key");
    let current: { id: string; sealed: string; rotatedThrough?: number };
    if (!saved || saved.rotatedThrough === undefined || saved.rotatedThrough < notBefore ||
        !keys.some(key => key.id === saved.id && key.name === CONSOLE_SESSION_KEY_NAME)) {
      const key = await mintTenantApiKey(tenantId);
      const sealed = await sealSecret(key.token, vaultKeys(t.env));
      current = { id: key.id, sealed, rotatedThrough: Math.max(saved?.rotatedThrough ?? 0, notBefore) };
      // A retry checks the tenant row before it reuses the saved key.
      t.ctx.storage.kv.put("console_session_key", current);
      await tenant.createApiKey({ id: key.id, name: CONSOLE_SESSION_KEY_NAME, prefix: key.prefix, keyHash: key.keyHash, scopes: ["*"] });
    } else {
      current = saved;
    }
    await Promise.all(
      keys
        .filter((key) => key.name === CONSOLE_SESSION_KEY_NAME && key.id !== current.id)
        .map((key) => tenant.deleteApiKey(key.id)),
    );
    return current.sealed;
  });
}

const sessionsNotBeforeKey = (accountId: string) => `account_sessions_not_before:${accountId}`;

/**
 * When the account's last password reset ended its sessions (0: never). Rotating keys ends API access; with Teams a
 * session can also act on its account ID alone (land in a team, switch, list, accept an invite), so those routes refuse
 * a session issued before this.
 */
export function accountSessionsNotBefore(t: Tenant, accountId: string): number {
  return t.ctx.storage.kv.get<number>(sessionsNotBeforeKey(accountId)) ?? 0;
}

// Commit the recovery intent with the password. Duplicate attempts share the same owner-side rotation.
export function scheduleAccountSessionsEnd(t: Tenant, accountId: string, tenantId: string, now: number) {
  const last = t.ctx.storage.kv.get<number>("account_sessions_end_sequence") ?? 0;
  const notBefore = Math.max(now, last + 1);
  t.ctx.storage.kv.put("account_sessions_end_sequence", notBefore);
  t.ctx.storage.kv.put(sessionsNotBeforeKey(accountId), notBefore);
  const payload: SessionRotation = { accountId, tenantId, notBefore };
  t.alarmJobs.pushSync({ id: `${END_SESSIONS_JOB}:${accountId}`, fn: END_SESSIONS_JOB, retry: "retry", time: now + 30_000, payload });
  return notBefore;
}

export async function finishAccountSessionsEnd(t: Tenant, rotation: SessionRotation) {
  ensureConsoleAccountTables(t);
  const { accountId, notBefore } = rotation;
  const jobId = `${END_SESSIONS_JOB}:${accountId}`;
  const account = readConsoleAccountById(t, accountId);
  if (!account) {
    await t.alarmJobs.cancel(jobId);
    return null;
  }
  const { tenantId } = account;
  if (tenantId && account.email && accountAddressVerified(t, accountId)) {
    await getTenantStub(t.env, tenantId).configureAbuseIdentity({
      kind: "self_serve", email: account.email, verified: true, provider: "password", existingOnly: true,
    });
  }
  let sealed: string | null = null;
  if (tenantId && (!teamsEnabled(t.env) || account.sealedConsoleKey)) {
    const owner = getTenantStub(t.env, `__console_session_key__:${tenantId}`);
    sealed = await owner.rotateConsoleSessionKey(tenantId, notBefore);
  }
  const memberships = t.ctx.storage.sql.exec<{ tenant_id: string }>(
    "SELECT tenant_id FROM team_members WHERE account_id=? AND role<>'removed'", accountId).toArray();
  const rotations = await Promise.allSettled(memberships.map(member =>
    getTenantStub(t.env, member.tenant_id).rotateMemberKey(accountId, notBefore)));
  for (const result of rotations) if (result.status === "rejected") throw result.reason;
  // A newer reset can arrive while the owner is rotating. Its job owns the directory write.
  const pending = t.alarmJobs.get(jobId)?.payload as SessionRotation | undefined;
  if (pending?.notBefore === notBefore) {
    const current = readConsoleAccountById(t, accountId);
    if (current && current.tenantId !== tenantId) throw apiError("account_changed", "account_changed");
    if (sealed && current) await saveConsoleAccount(t, { accountId, tenantId, identityKeys: [], sealedConsoleKey: sealed, replaceConsoleKey: true });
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
