import { DurableObject } from "cloudflare:workers";
import { recordCamelRunAnalytics } from "./analytics.ts";
import { newActivation } from "./lib/isolate-first.ts";
import { ApiError, type Env } from "./types.ts";
import type { SignupInvite } from "./signup-guard.ts";

/** V2-L5. Each rate-limit dimension has its own object. Invite administration and
 * atomic signup reservations use separate shared directories. SQLite, not
 * isolate memory, arbitrates admission.
 */
export class SignupGuardDO extends DurableObject<Env> {
  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    const { isolateFirst } = newActivation();
    recordCamelRunAnalytics(env, {
      event: "tenant_do_activation",
      tenantId: "",
      agentId: "signup_guard",
      isolateFirst,
      objectFirst: true,
    });
    ctx.storage.sql.exec(`
      CREATE TABLE IF NOT EXISTS auth_attempts (id INTEGER PRIMARY KEY, at INTEGER NOT NULL, expires_at INTEGER NOT NULL);
      CREATE TABLE IF NOT EXISTS signup_invites (id TEXT PRIMARY KEY, code_hash TEXT UNIQUE NOT NULL, expires_at INTEGER NOT NULL, remaining_uses INTEGER NOT NULL, note TEXT, revoked INTEGER NOT NULL DEFAULT 0, created_at INTEGER NOT NULL, created_by TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS invite_claims (invite_id TEXT NOT NULL, claim_hash TEXT NOT NULL, PRIMARY KEY(invite_id, claim_hash));
      CREATE TABLE IF NOT EXISTS invite_audit (id INTEGER PRIMARY KEY, invite_id TEXT NOT NULL, action TEXT NOT NULL, actor TEXT NOT NULL, at INTEGER NOT NULL);
      CREATE TABLE IF NOT EXISTS signup_identity (id INTEGER PRIMARY KEY CHECK (id=1), tenant_id TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS signup_reservations (identity_hash TEXT PRIMARY KEY, tenant_id TEXT NOT NULL);
    `);
  }

  async claimTenant(proposedTenantId: string): Promise<string> {
    this.ctx.storage.sql.exec("INSERT OR IGNORE INTO signup_identity(id, tenant_id) VALUES (1, ?)", proposedTenantId);
    return this.ctx.storage.sql.exec<{ tenant_id: string }>("SELECT tenant_id FROM signup_identity WHERE id=1").one().tenant_id;
  }

  async claimTenantIdentities(identityHashes: string[], proposedTenantId: string): Promise<string> {
    return this.ctx.storage.transactionSync(() => {
      const keys = [...new Set(identityHashes)];
      let tenantId: string | undefined;
      for (const key of keys) {
        const row = this.ctx.storage.sql.exec<{ tenant_id: string }>(
          "SELECT tenant_id FROM signup_reservations WHERE identity_hash = ?", key,
        ).toArray()[0];
        if (!row) continue;
        if (tenantId && tenantId !== row.tenant_id) {
          throw new ApiError(409, "signup_identity_conflict", "These sign-in identities belong to different pending accounts. Retry with your original sign-in method or contact support.");
        }
        tenantId = row.tenant_id;
      }
      tenantId ??= proposedTenantId;
      for (const key of keys) {
        this.ctx.storage.sql.exec("INSERT OR IGNORE INTO signup_reservations(identity_hash, tenant_id) VALUES (?, ?)", key, tenantId);
      }
      return tenantId;
    });
  }

  async take(limit: number, windowMs: number): Promise<{ allowed: boolean; retryAfter: number }> {
    if (!Number.isSafeInteger(limit) || limit < 1 || !Number.isSafeInteger(windowMs) || windowMs < 1) throw new Error("Invalid limiter configuration");
    const now = Date.now();
    const result = this.ctx.storage.transactionSync(() => {
      this.ctx.storage.sql.exec("DELETE FROM auth_attempts WHERE expires_at <= ?", now);
      const row = this.ctx.storage.sql.exec<{ n: number; oldest: number | null }>("SELECT COUNT(*) n, MIN(expires_at) oldest FROM auth_attempts").one();
      if (row.n >= limit) return { allowed: false, retryAfter: Math.max(1, Math.ceil(((row.oldest ?? now) - now) / 1000)) };
      this.ctx.storage.sql.exec("INSERT INTO auth_attempts(at, expires_at) VALUES (?, ?)", now, now + windowMs);
      return { allowed: true, retryAfter: 0 };
    });
    await this.ctx.storage.setAlarm(now + windowMs);
    return result;
  }

  async alarm(): Promise<void> {
    this.ctx.storage.sql.exec("DELETE FROM auth_attempts WHERE expires_at <= ?", Date.now());
    const row = this.ctx.storage.sql.exec<{ next: number | null }>("SELECT MIN(expires_at) next FROM auth_attempts").one();
    if (row.next !== null) await this.ctx.storage.setAlarm(row.next);
  }

  async mint(input: { id: string; codeHash: string; expiresAt: number; uses: number; note: string | null; actor: string }): Promise<SignupInvite> {
    const now = Date.now();
    this.ctx.storage.transactionSync(() => {
      this.ctx.storage.sql.exec("INSERT INTO signup_invites(id, code_hash, expires_at, remaining_uses, note, created_at, created_by) VALUES (?, ?, ?, ?, ?, ?, ?)", input.id, input.codeHash, input.expiresAt, input.uses, input.note, now, input.actor);
      this.ctx.storage.sql.exec("INSERT INTO invite_audit(invite_id, action, actor, at) VALUES (?, 'mint', ?, ?)", input.id, input.actor, now);
    });
    return { id: input.id, expiresAt: input.expiresAt, remainingUses: input.uses, note: input.note, revoked: false, createdAt: now, createdBy: input.actor };
  }

  async list(): Promise<SignupInvite[]> {
    return this.ctx.storage.sql.exec<{ id: string; expires_at: number; remaining_uses: number; note: string | null; revoked: number; created_at: number; created_by: string }>("SELECT id, expires_at, remaining_uses, note, revoked, created_at, created_by FROM signup_invites ORDER BY created_at DESC").toArray().map(r => ({ id: r.id, expiresAt: r.expires_at, remainingUses: r.remaining_uses, note: r.note, revoked: Boolean(r.revoked), createdAt: r.created_at, createdBy: r.created_by }));
  }

  async revoke(idOrHash: string, actor: string): Promise<boolean> {
    return this.ctx.storage.transactionSync(() => {
      const row = this.ctx.storage.sql.exec<{ id: string }>("SELECT id FROM signup_invites WHERE id = ? OR code_hash = ?", idOrHash, idOrHash).toArray()[0];
      if (!row) return false;
      this.ctx.storage.sql.exec("UPDATE signup_invites SET revoked = 1 WHERE id = ?", row.id);
      this.ctx.storage.sql.exec("INSERT INTO invite_audit(invite_id, action, actor, at) VALUES (?, 'revoke', ?, ?)", row.id, actor, Date.now());
      return true;
    });
  }

  async consume(codeHash: string, claimHash: string): Promise<boolean> {
    return this.ctx.storage.transactionSync(() => {
      const row = this.ctx.storage.sql.exec<{ id: string; remaining_uses: number; expires_at: number; revoked: number }>("SELECT id, remaining_uses, expires_at, revoked FROM signup_invites WHERE code_hash = ?", codeHash).toArray()[0];
      if (!row || row.revoked || row.expires_at <= Date.now()) return false;
      if (this.ctx.storage.sql.exec("SELECT 1 FROM invite_claims WHERE invite_id = ? AND claim_hash = ?", row.id, claimHash).toArray().length) return true;
      if (row.remaining_uses <= 0) return false;
      this.ctx.storage.sql.exec("UPDATE signup_invites SET remaining_uses = remaining_uses - 1 WHERE id = ?", row.id);
      this.ctx.storage.sql.exec("INSERT INTO invite_claims(invite_id, claim_hash) VALUES (?, ?)", row.id, claimHash);
      return true;
    });
  }
}
