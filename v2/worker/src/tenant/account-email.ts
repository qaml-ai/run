// V2-L5: proof and recovery for password console accounts. Only token hashes enter the directory.
import { TOKEN_TTL_MS, type EmailPurpose } from "../account-email/tokens.ts";
import { accountAddressVerified, ensureConsoleAccountTables, readConsoleAccountById } from "./accounts.ts";
import { accountSessionsNotBefore, scheduleAccountSessionsEnd } from "./account-sessions.ts";
import type { Tenant } from "./context.ts";
import { pendingInvite } from "./team-invites.ts";
import { FREEBUFF_CONVERSION_JOB } from "./shared.ts";

type Account = NonNullable<ReturnType<typeof readConsoleAccountById>>;
export type PasswordAccount = Pick<Account, "id" | "tenantId" | "email" | "login" | "name" | "sealedConsoleKey">;
type Provider = "github" | "google";
type TokenRow = { account_id: string; email_norm: string; status: "used" | "replaced" | "live"; expires_at: number };
type InvalidStatus = "invalid" | "used" | "replaced" | "expired";
type AddressLookup = { kind: "password"; accountId: string; verified: boolean }
  | { kind: "oauth"; providers: Provider[] } | { kind: "none" };

export function ensureAccountEmailTables(sql: SqlStorage) {
  sql.exec(`CREATE TABLE IF NOT EXISTS account_email_tokens (
    token_hash TEXT PRIMARY KEY, account_id TEXT NOT NULL, purpose TEXT NOT NULL, email_norm TEXT NOT NULL,
    status TEXT NOT NULL, created_at INTEGER NOT NULL, expires_at INTEGER NOT NULL, used_at INTEGER);
    CREATE INDEX IF NOT EXISTS idx_account_email_tokens_account ON account_email_tokens(account_id, purpose, status);`);
}

function markAccountEmailVerified(t: Tenant, accountId: string, email: string, now: number) {
  t.ctx.storage.sql.exec("UPDATE console_accounts SET email_verified = ?, email_verified_at = ? WHERE id = ?", email, now, accountId);
  releaseFreebuffConversion(t, accountId, now);
}

/**
 * A password sign-up's Freebuff conversion waits for this (freebuff-conversions.ts): its body is built here, once, with
 * `occurredAt` the verification time, in the same transaction as the verification. The caller re-arms the alarm.
 */
function releaseFreebuffConversion(t: Tenant, accountId: string, now: number) {
  const sql = t.ctx.storage.sql;
  if (!sql.exec("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'freebuff_conversions'").toArray().length) return;
  const released = sql.exec("UPDATE freebuff_conversions SET status='pending', next_at=?1, created_at=?1, updated_at=?1, body=json_object(" +
    "'clickId', click_id, 'eventType', 'signup_completed', 'eventId', 'signup_completed:' || tenant_id, 'occurredAt', ?2) " +
    "WHERE account_id=?3 AND status='awaiting_verification'", now, new Date(now).toISOString(), accountId).rowsWritten;
  if (released > 0) {
    t.alarmJobs.pushSync({ id: FREEBUFF_CONVERSION_JOB, fn: FREEBUFF_CONVERSION_JOB,
      time: Math.min(now, t.alarmJobs.dueAt(FREEBUFF_CONVERSION_JOB) ?? Infinity), retry: "retry" });
  }
}

function transaction<T>(t: Tenant, fn: () => T): T {
  ensureConsoleAccountTables(t);
  return t.ctx.storage.transactionSync(fn);
}

function providersFor(t: Tenant, accountId: string): Provider[] {
  return t.ctx.storage.sql.exec<{ provider: Provider }>(
    `SELECT DISTINCT substr(identity_key, 1, instr(identity_key, ':') - 1) AS provider FROM console_identities
       WHERE account_id = ? AND (identity_key LIKE 'google:%' OR identity_key LIKE 'github:%') ORDER BY provider`, accountId,
  ).toArray().map(row => row.provider);
}

export function lookupAddress(t: Tenant, email: string): AddressLookup {
  const normalized = email.trim().toLowerCase();
  const rows = t.ctx.storage.sql.exec<{ id: string; has_password: number }>(
    `SELECT id, password_hash IS NOT NULL AS has_password FROM console_accounts WHERE email IS NOT NULL AND lower(trim(email)) = ?
     ORDER BY password_hash IS NULL, id IS NOT (SELECT account_id FROM console_identities WHERE identity_key = ?), id`,
    normalized, `email:${normalized}`,
  );
  const providers = new Set<Provider>();
  for (const row of rows) {
    if (row.has_password) return { kind: "password", accountId: row.id, verified: accountAddressVerified(t, row.id) };
    for (const provider of providersFor(t, row.id)) providers.add(provider);
  }
  return providers.size ? { kind: "oauth", providers: [...providers] } : { kind: "none" };
}

export function lookupAccountEmail(t: Tenant, email: string): AddressLookup {
  return transaction(t, () => lookupAddress(t, email));
}

type SessionAccount = { tenantId: string; accountId?: string; email?: string };

function readSessionAccount(t: Tenant, input: SessionAccount) {
  if (!input.accountId && !input.email) return null;
  const id = input.accountId ?? t.ctx.storage.sql.exec<{ account_id: string }>(
    "SELECT account_id FROM console_identities WHERE identity_key = ?", `email:${input.email?.trim().toLowerCase()}`,
  ).toArray()[0]?.account_id;
  const account = id && readConsoleAccountById(t, id);
  return account && (input.accountId || account.tenantId === input.tenantId) ? account : null;
}

export function accountEmailStatus(t: Tenant, input: SessionAccount) {
  return transaction(t, () => {
    const account = readSessionAccount(t, input);
    if (!account?.email) return null;
    const { id } = account;
    const method = account.passwordHash ? "password" : providersFor(t, id)[0];
    if (!method) return null;
    const { sentAt } = t.ctx.storage.sql.exec<{ sentAt: number | null }>(
      "SELECT max(created_at) AS sentAt FROM account_email_tokens WHERE account_id = ? AND purpose = 'verify'", id,
    ).one();
    return { accountId: id, email: account.email, method, verified: method !== "password" || accountAddressVerified(t, id), sentAt };
  });
}

export function passwordChangeAccount(t: Tenant, input: SessionAccount) {
  return transaction(t, () => {
    const account = readSessionAccount(t, input);
    if (!account?.email || !account.passwordHash || !account.passwordSalt) return null;
    const { id, tenantId, email, passwordHash, passwordSalt } = account;
    return { id, tenantId, email, passwordHash, passwordSalt, sessionsNotBefore: accountSessionsNotBefore(t, id) };
  });
}

type IssueToken = { accountId?: string; purpose: EmailPurpose; email: string; hash: string; includeAccountId?: boolean };
export function issueAccountEmailToken(t: Tenant, input: IssueToken, now = Date.now()) {
  return transaction(t, () => {
    const email = input.email.trim().toLowerCase();
    let id = input.accountId;
    if (id === undefined) {
      if (input.purpose !== "verify") return null;
      // A signed-out resend takes one directory round trip for every address.
      const recipient = lookupAddress(t, email);
      if (recipient.kind !== "password") return null;
      id = recipient.accountId;
    }
    const account = readConsoleAccountById(t, id);
    if (!account?.passwordHash || !email || email !== account.email?.trim().toLowerCase()) return null;
    if (input.purpose === "verify" && accountAddressVerified(t, id)) return null;
    const sql = t.ctx.storage.sql;
    sql.exec("DELETE FROM account_email_tokens WHERE account_id = ? AND created_at < ?", account.id, now - 7 * 86_400_000);
    sql.exec("UPDATE account_email_tokens SET status = 'replaced' WHERE account_id = ? AND purpose = ? AND status = 'live'", account.id, input.purpose);
    const expiresAt = now + TOKEN_TTL_MS[input.purpose];
    sql.exec(`INSERT INTO account_email_tokens(token_hash, account_id, purpose, email_norm, status, created_at, expires_at)
      VALUES (?, ?, ?, ?, 'live', ?, ?)`, input.hash, account.id, input.purpose, email, now, expiresAt);
    // Older Workers expect the expiry alone. New address-based resends also need the account for the invite lookup.
    return input.includeAccountId ? { accountId: account.id, expiresAt } : expiresAt;
  });
}

function readToken(t: Tenant, purpose: EmailPurpose, hash: string) {
  const row = t.ctx.storage.sql.exec<TokenRow>(
    "SELECT account_id, email_norm, status, expires_at FROM account_email_tokens WHERE token_hash = ? AND purpose = ?", hash, purpose,
  ).toArray()[0];
  const account = row && readConsoleAccountById(t, row.account_id);
  return account?.passwordHash && account.email?.trim().toLowerCase() === row.email_norm ? { row, account } : null;
}

function tokenStatus(row: TokenRow, now: number) {
  return row.status !== "live" ? row.status : row.expires_at <= now ? "expired" : "valid";
}

/**
 * What shows the link was opened by whoever chose the account's password; without one, a click verifies nothing.
 * - `signupAccountId`: the signup cookie of the browser that signed up.
 * - `session`: a console session the Worker checked the key of, for that account (a legacy cookie: its team and
 *   address).
 * - `passwordHash`: the account's current hash, after the Worker checked the password typed on the verify page.
 */
export type VerifyBinding = {
  signupAccountId?: string;
  passwordHash?: string;
  session?: { tenantId: string; accountId?: string; email?: string | null };
};

function sessionIsAccount(session: VerifyBinding["session"], account: { id: string; tenantId: string }, email: string) {
  if (!session) return false;
  if (session.accountId) return session.accountId === account.id;
  return !!account.tenantId && session.tenantId === account.tenantId && session.email?.trim().toLowerCase() === email;
}

export function verifyTokenAccount(t: Tenant, hash: string) {
  ensureConsoleAccountTables(t);
  const token = readToken(t, "verify", hash);
  if (!token?.account.passwordHash || !token.account.passwordSalt) return null;
  const { id: accountId, passwordHash, passwordSalt } = token.account;
  return { accountId, email: token.row.email_norm, passwordHash, passwordSalt };
}

type Verification = {
  status: "verified" | "already_verified" | "expired" | "replaced" | "invalid" | "sign_in_required";
  bound?: boolean; inviteError?: "expired" | "revoked" | "accepted" | "not_found";
  accountId?: string; tenantId?: string; email?: string; login?: string | null; name?: string | null;
};
export function redeemAccountVerifyToken(t: Tenant, hash: string, binding: VerifyBinding = {}, now = Date.now()): Verification {
  return transaction(t, () => {
    const token = readToken(t, "verify", hash);
    if (!token) return { status: "invalid" as const };
    const { row, account } = token;
    const bound = (!!binding.signupAccountId && binding.signupAccountId === account.id) ||
      (!!binding.passwordHash && binding.passwordHash === account.passwordHash) ||
      sessionIsAccount(binding.session, account, row.email_norm);
    const person = { accountId: account.id, tenantId: account.tenantId, email: row.email_norm, bound };
    const verified = accountAddressVerified(t, account.id);
    const status = tokenStatus(row, now);
    const invite = pendingInvite(t, account.id);
    // Whoever signed up chose the password, and may not own the address: a click alone writes nothing, or the owner's
    // click would verify a stranger's account (which a Google or GitHub sign-in then links into, or a team joins).
    if (!bound && (invite.status === "pending" || !verified)) {
      if (!verified && (status === "expired" || status === "replaced")) return { status, ...person };
      if (!verified && status === "used") return { status: "invalid" as const, ...person };
      return { status: "sign_in_required" as const, ...person };
    }
    const identity = { login: account.login, name: account.name,
      ...(invite.status !== "pending" && invite.status !== "none" && { inviteError: invite.status }) };
    if (verified) return { status: "already_verified" as const, ...person, ...identity };
    if (status !== "valid") return { status: status === "used" ? "invalid" : status, ...person };
    markAccountEmailVerified(t, account.id, row.email_norm, now);
    t.ctx.storage.sql.exec("UPDATE account_email_tokens SET status = 'used', used_at = ? WHERE token_hash = ?", now, hash);
    return { status: "verified" as const, ...person, ...identity };
  });
}

export function checkAccountResetToken(t: Tenant, hash: string, now = Date.now()) {
  return transaction(t, () => {
    const token = readToken(t, "reset", hash);
    if (!token) return { status: "invalid" as const };
    const status = tokenStatus(token.row, now);
    return status === "valid" ? { status, email: token.row.email_norm, expiresAt: token.row.expires_at } : { status };
  });
}

type NewPassword = { passwordHash: string; passwordSalt: string };

function writePasswordAndEndSessions(t: Tenant, account: Account, input: NewPassword, now: number) {
  const { id, tenantId, email, login, name, sealedConsoleKey } = account;
  t.ctx.storage.sql.exec("UPDATE console_accounts SET password_hash = ?, password_salt = ?, updated_at = ? WHERE id = ?",
    input.passwordHash, input.passwordSalt, now, id);
  return { account: { id, tenantId, email, login, name, sealedConsoleKey }, notBefore: scheduleAccountSessionsEnd(t, id, tenantId, now) };
}

export function changeAccountPassword(t: Tenant, input: NewPassword & { accountId: string; expectedHash: string }) {
  return transaction(t, () => {
    const account = readConsoleAccountById(t, input.accountId);
    if (!account || account.passwordHash !== input.expectedHash) return { status: "conflict" as const };
    return { status: "changed" as const, ...writePasswordAndEndSessions(t, account, input, Date.now()) };
  });
}

export function redeemAccountResetToken(t: Tenant, input: NewPassword & { hash: string }, now = Date.now()):
  { status: InvalidStatus } | { status: "reset"; account: PasswordAccount; notBefore: number; verifiedNow: boolean } {
  return transaction(t, () => {
    const token = readToken(t, "reset", input.hash);
    if (!token) return { status: "invalid" };
    const { account, row } = token;
    const status = tokenStatus(row, now);
    if (status !== "valid") return { status };
    const sql = t.ctx.storage.sql;
    const verifiedNow = !accountAddressVerified(t, account.id);
    markAccountEmailVerified(t, account.id, row.email_norm, now);
    sql.exec(`UPDATE account_email_tokens SET status = 'used', used_at = ? WHERE token_hash = ?
      OR (account_id = ? AND purpose = 'verify' AND status = 'live')`, now, input.hash, account.id);
    return { status: "reset", ...writePasswordAndEndSessions(t, account, input, now), verifiedNow };
  });
}

export function claimWelcomeEmail(t: Tenant, accountId: string, now = Date.now()): { claimed: boolean; email: string | null } {
  return transaction(t, () => {
    if (!accountAddressVerified(t, accountId)) return { claimed: false, email: null };
    const row = t.ctx.storage.sql.exec<{ email: string | null }>(
      `UPDATE console_accounts
          SET welcome_email_at = ?1
        WHERE id = ?2 AND welcome_email_at IS NULL AND email IS NOT NULL
        RETURNING email`,
      Math.max(1, now),
      accountId,
    ).toArray()[0];
    const email = row?.email?.trim() || null;
    return email ? { claimed: true, email } : { claimed: false, email: null };
  });
}
