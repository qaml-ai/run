import { DurableObject } from "cloudflare:workers";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import { DoSqlite, SqlStorageError } from "./effect/do-sqlite.ts";
import { ConflictError, toApiError } from "./effect/errors.ts";
import type { SignupInvite } from "./signup-guard.ts";
import type { Env } from "./types.ts";

const pruneAttemptsSql = "DELETE FROM auth_attempts WHERE expires_at <= ?";

const createTables = Effect.fn("SignupGuard.createTables")(function*() {
  const db = yield* DoSqlite;
  yield* db.exec(`
      CREATE TABLE IF NOT EXISTS auth_attempts (id INTEGER PRIMARY KEY, at INTEGER NOT NULL, expires_at INTEGER NOT NULL);
      CREATE TABLE IF NOT EXISTS signup_invites (id TEXT PRIMARY KEY, code_hash TEXT UNIQUE NOT NULL, expires_at INTEGER NOT NULL, remaining_uses INTEGER NOT NULL, note TEXT, revoked INTEGER NOT NULL DEFAULT 0, created_at INTEGER NOT NULL, created_by TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS invite_claims (invite_id TEXT NOT NULL, claim_hash TEXT NOT NULL, PRIMARY KEY(invite_id, claim_hash));
      CREATE TABLE IF NOT EXISTS invite_audit (id INTEGER PRIMARY KEY, invite_id TEXT NOT NULL, action TEXT NOT NULL, actor TEXT NOT NULL, at INTEGER NOT NULL);
      CREATE TABLE IF NOT EXISTS signup_identity (id INTEGER PRIMARY KEY CHECK (id=1), tenant_id TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS signup_reservations (identity_hash TEXT PRIMARY KEY, tenant_id TEXT NOT NULL);
  `);
});

const SignupIdentityRow = Schema.Struct({ tenant_id: Schema.String });
const claimTenant = Effect.fn("SignupGuard.claimTenant")(function*(proposedTenantId: string) {
  const db = yield* DoSqlite;
  yield* db.exec("INSERT OR IGNORE INTO signup_identity(id, tenant_id) VALUES (1, ?)", proposedTenantId);
  const [row] = yield* db.queryDecoded(SignupIdentityRow, "SELECT tenant_id FROM signup_identity WHERE id=1");
  return row!.tenant_id;
});

const claimTenantIdentities = Effect.fn("SignupGuard.claimTenantIdentities")(function*(identityHashes: string[], proposedTenantId: string) {
  const db = yield* DoSqlite;
  return yield* db.transactionSync((sql) => {
    const keys = [...new Set(identityHashes)];
    let tenantId: string | undefined;
    for (const key of keys) {
      const row = sql.exec<{ tenant_id: string }>(
        "SELECT tenant_id FROM signup_reservations WHERE identity_hash = ?", key,
      ).toArray()[0];
      if (!row) continue;
      if (tenantId && tenantId !== row.tenant_id) {
        throw new ConflictError({
          code: "signup_identity_conflict",
          message: "These sign-in identities belong to different pending accounts. Retry with your original sign-in method or contact support.",
        });
      }
      tenantId = row.tenant_id;
    }
    tenantId ??= proposedTenantId;
    for (const key of keys) {
      sql.exec("INSERT OR IGNORE INTO signup_reservations(identity_hash, tenant_id) VALUES (?, ?)", key, tenantId);
    }
    return tenantId;
  });
});

const take = Effect.fn("SignupGuard.take")(function*(limit: number, windowMs: number) {
  if (!Number.isSafeInteger(limit) || limit < 1 || !Number.isSafeInteger(windowMs) || windowMs < 1) {
    return yield* Effect.die(new Error("Invalid limiter configuration"));
  }
  const db = yield* DoSqlite;
  const now = yield* Clock.currentTimeMillis;
  const alarmAt = now + windowMs;
  const result = yield* db.transactionSync((sql) => {
    sql.exec(pruneAttemptsSql, now);
    const row = sql.exec<{ n: number; oldest: number | null }>("SELECT COUNT(*) n, MIN(expires_at) oldest FROM auth_attempts").one();
    if (row.n >= limit) return { allowed: false, retryAfter: Math.max(1, Math.ceil(((row.oldest ?? now) - now) / 1000)) };
    sql.exec("INSERT INTO auth_attempts(at, expires_at) VALUES (?, ?)", now, alarmAt);
    return { allowed: true, retryAfter: 0 };
  });
  return { result, alarmAt };
});

const NextExpiryRow = Schema.Struct({ next: Schema.NullOr(Schema.Number) });
const expireAttempts = Effect.fn("SignupGuard.expireAttempts")(function*() {
  const db = yield* DoSqlite;
  const now = yield* Clock.currentTimeMillis;
  yield* db.exec(pruneAttemptsSql, now);
  const [row] = yield* db.queryDecoded(NextExpiryRow, "SELECT MIN(expires_at) next FROM auth_attempts");
  return row!.next;
});

type MintInvite = { id: string; codeHash: string; expiresAt: number; uses: number; note: string | null; actor: string };
function auditInvite(sql: SqlStorage, id: string, action: "mint" | "revoke", actor: string, at: number) {
  sql.exec("INSERT INTO invite_audit(invite_id, action, actor, at) VALUES (?, ?, ?, ?)", id, action, actor, at);
}

const mint = Effect.fn("SignupGuard.mint")(function*(input: MintInvite) {
  const db = yield* DoSqlite;
  const now = yield* Clock.currentTimeMillis;
  const invite = { id: input.id, expiresAt: input.expiresAt, remainingUses: input.uses, note: input.note, revoked: false, createdAt: now, createdBy: input.actor };
  yield* db.transactionSync((sql) => {
    sql.exec("INSERT INTO signup_invites(id, code_hash, expires_at, remaining_uses, note, created_at, created_by) VALUES (?, ?, ?, ?, ?, ?, ?)",
      invite.id, input.codeHash, invite.expiresAt, invite.remainingUses, invite.note, invite.createdAt, invite.createdBy);
    auditInvite(sql, invite.id, "mint", invite.createdBy, invite.createdAt);
  });
  return invite;
});

const InviteRow = Schema.Struct({
  id: Schema.String, expires_at: Schema.Number, remaining_uses: Schema.Number,
  note: Schema.NullOr(Schema.String), revoked: Schema.Number, created_at: Schema.Number, created_by: Schema.String,
});
const list = Effect.fn("SignupGuard.list")(function*() {
  const db = yield* DoSqlite;
  const rows = yield* db.queryDecoded(
    InviteRow, "SELECT id, expires_at, remaining_uses, note, revoked, created_at, created_by FROM signup_invites ORDER BY created_at DESC",
  );
  return rows.map((r) => ({
    id: r.id, expiresAt: r.expires_at, remainingUses: r.remaining_uses, note: r.note,
    revoked: Boolean(r.revoked), createdAt: r.created_at, createdBy: r.created_by,
  }));
});

const revoke = Effect.fn("SignupGuard.revoke")(function*(idOrHash: string, actor: string) {
  const db = yield* DoSqlite;
  const clock = yield* Clock.Clock;
  return yield* db.transactionSync((sql) => {
    const row = sql.exec<{ id: string }>("SELECT id FROM signup_invites WHERE id = ? OR code_hash = ?", idOrHash, idOrHash).toArray()[0];
    if (!row) return false;
    sql.exec("UPDATE signup_invites SET revoked = 1 WHERE id = ?", row.id);
    auditInvite(sql, row.id, "revoke", actor, clock.currentTimeMillisUnsafe());
    return true;
  });
});

const consume = Effect.fn("SignupGuard.consume")(function*(codeHash: string, claimHash: string) {
  const db = yield* DoSqlite;
  const clock = yield* Clock.Clock;
  return yield* db.transactionSync((sql) => {
    const row = sql.exec<{ id: string; remaining_uses: number; expires_at: number; revoked: number }>("SELECT id, remaining_uses, expires_at, revoked FROM signup_invites WHERE code_hash = ?", codeHash).toArray()[0];
    if (!row || row.revoked || row.expires_at <= clock.currentTimeMillisUnsafe()) return false;
    if (sql.exec("SELECT 1 FROM invite_claims WHERE invite_id = ? AND claim_hash = ?", row.id, claimHash).toArray().length) return true;
    if (row.remaining_uses <= 0) return false;
    sql.exec("UPDATE signup_invites SET remaining_uses = remaining_uses - 1 WHERE id = ?", row.id);
    sql.exec("INSERT INTO invite_claims(invite_id, claim_hash) VALUES (?, ?)", row.id, claimHash);
    return true;
  });
});

/** V2-L5. Each rate-limit dimension has its own object. Invite administration and
 * atomic signup reservations use separate shared directories. SQLite, not
 * isolate memory, arbitrates admission.
 */
export class SignupGuardDO extends DurableObject<Env> {
  readonly #db: ReturnType<typeof DoSqlite.fromStorage>;

  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    this.#db = DoSqlite.fromStorage(ctx.storage);
    this.#run(createTables());
  }

  #run<A>(effect: Effect.Effect<A, SqlStorageError | Schema.SchemaError, DoSqlite>): A {
    return Effect.runSync(effect.pipe(
      Effect.provide(this.#db),
      Effect.mapError((error) => {
        const cause = error instanceof SqlStorageError ? error.cause : error;
        return cause instanceof ConflictError ? toApiError(cause) : cause;
      }),
    ));
  }

  async claimTenant(proposedTenantId: string): Promise<string> {
    return this.#run(claimTenant(proposedTenantId));
  }

  async claimTenantIdentities(identityHashes: string[], proposedTenantId: string): Promise<string> {
    return this.#run(claimTenantIdentities(identityHashes, proposedTenantId));
  }

  async take(limit: number, windowMs: number): Promise<{ allowed: boolean; retryAfter: number }> {
    const { result, alarmAt } = this.#run(take(limit, windowMs));
    await this.ctx.storage.setAlarm(alarmAt);
    return result;
  }

  async alarm(): Promise<void> {
    const next = this.#run(expireAttempts());
    if (next !== null) await this.ctx.storage.setAlarm(next);
  }

  async mint(input: MintInvite): Promise<SignupInvite> {
    return this.#run(mint(input));
  }

  async list(): Promise<SignupInvite[]> {
    return this.#run(list());
  }

  async revoke(idOrHash: string, actor: string): Promise<boolean> {
    return this.#run(revoke(idOrHash, actor));
  }

  async consume(codeHash: string, claimHash: string): Promise<boolean> {
    return this.#run(consume(codeHash, claimHash));
  }
}
