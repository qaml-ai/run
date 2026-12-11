import { accountEmailProofs, ensureConsoleAccountTables, saveConsoleAccountSync, type ConsoleAccountInput } from "./accounts.ts";
import { normalizeConsoleEmail } from "../../../shared/console-email.ts";
import { primaryHostname } from "../../../shared/public-hosts.ts";
import { recordCamelRunAnalytics } from "../analytics.ts";
import { openSecretBound, randomId, sealSecretBound, sha256Hex, toBase64Url, vaultKeys } from "../crypto.ts";
import { emailConfigured } from "../email/outbox.ts";
import { recordTeamMemberJoined } from "../funnel-analytics.ts";
import { apiError } from "../lib/error-codes.ts";
import { logEvent } from "../lib/reliable.ts";
import { TEAM_LIMITS, type TeamRole } from "../teams.ts";
import type { Tenant } from "./context.ts";
import { backfill, changeMembershipSync, getMembership, listMemberships } from "./team-members.ts";

export const INVITE_EMAIL_JOB = "directory:team-invite-email";
const HOUR = 3_600_000;
const DAY = 24 * HOUR;
const INVITE_TTL = 7 * DAY;
const RETENTION = 90 * DAY;
const HOURLY_SENDS = 30;
const DAILY_SENDS = 200;
const GLOBAL_DAILY_SENDS = 1_000;

export type InviteRow = {
  id: string; tenant_id: string; email: string; email_norm: string; role: TeamRole;
  invited_by: string; inviter_name: string | null; created_at: number; expires_at: number;
  origin: string; token_hash: string; token_sealed: string; accepted_by: string | null;
  status: "pending" | "expired" | "revoked" | "accepted";
  email_status: "sending" | "sent" | "failed" | "not_configured"; email_attempts: number; last_send_at: number;
};
export const inviteSelect = "SELECT i.*, a.name AS inviter_name FROM team_invites i LEFT JOIN console_accounts a ON a.id=i.invited_by";

async function newToken(t: Tenant, id: string) {
  const token = toBase64Url(crypto.getRandomValues(new Uint8Array(32)));
  const [hash, sealed] = await Promise.all([sha256Hex(token), sealSecretBound(token, vaultKeys(t.env), id)]);
  return { id, token, hash, sealed };
}

export async function inviteUrl(t: Tenant, row: InviteRow) {
  const token = await openSecretBound(row.token_sealed, vaultKeys(t.env), row.id);
  return `${row.origin}/console/invite/${token}`;
}

async function inviteView(t: Tenant, row: InviteRow, admin: boolean, plainToken?: string) {
  const url = admin
    ? plainToken !== undefined
      ? `${row.origin}/console/invite/${plainToken}`
      : await inviteUrl(t, row)
    : undefined;
  return {
    id: row.id, email: row.email, role: row.role, invitedBy: { accountId: row.invited_by, name: row.inviter_name },
    createdAt: new Date(row.created_at).toISOString(), expiresAt: new Date(row.expires_at).toISOString(),
    emailStatus: row.email_status, status: row.status, ...(url !== undefined && { url }),
  };
}

function fetchInvite(t: Tenant, tenantId: string, id: string) {
  const row = t.ctx.storage.sql.exec<InviteRow>(`${inviteSelect} WHERE i.tenant_id=? AND i.id=?`, tenantId, id).toArray()[0];
  if (!row) throw apiError("team_invite_not_found", "Invite not found");
  return row;
}

function assertAdmin(t: Tenant, tenantId: string, actorId: string, trustedAdmin = false) {
  if (trustedAdmin) {
    backfill(t, "tenant", tenantId);
    return;
  }
  if (getMembership(t, tenantId, actorId)?.role !== "admin") throw apiError("forbidden", "Only a team admin can manage invites");
}

export function expireInvites(t: Tenant, now: number, tenantId?: string) {
  t.ctx.storage.sql.exec(`UPDATE team_invites SET status='expired', updated_at=expires_at, email_next_at=NULL,
    email_status=CASE WHEN email_status='sending' THEN 'failed' ELSE email_status END
    WHERE status='pending' AND expires_at<=? ${tenantId ? "AND tenant_id=?" : ""}`, now, ...(tenantId ? [tenantId] : []));
}

// Even a quiet team needs an alarm to expire its links and eventually delete them.
export function nextInviteJob(t: Tenant) {
  return t.ctx.storage.sql.exec<{ at: number | null }>(`SELECT MIN(at) AS at FROM (
    SELECT MIN(email_next_at) AS at FROM team_invites WHERE email_status='sending'
    UNION ALL SELECT MIN(expires_at) FROM team_invites WHERE status='pending'
    UNION ALL SELECT MIN(updated_at)+? FROM team_invites WHERE status<>'pending')`, RETENTION).one().at;
}

function scheduleInviteJob(t: Tenant) {
  const time = nextInviteJob(t);
  if (time !== null) t.alarmJobs.pushSync({ id: INVITE_EMAIL_JOB, fn: INVITE_EMAIL_JOB, time, retry: "retry" });
}

export function pruneEndedInvites(t: Tenant, now: number) {
  const sql = t.ctx.storage.sql;
  const ended = "SELECT id FROM team_invites WHERE status<>'pending' AND updated_at<=?";
  sql.exec(`DELETE FROM team_invite_old_tokens WHERE invite_id IN (${ended})`, now - RETENTION);
  sql.exec(`DELETE FROM team_invites WHERE id IN (${ended})`, now - RETENTION);
}

export function memberViews(t: Tenant, tenantId: string, viewer: string | null, target?: string) {
  backfill(t, "tenant", tenantId);
  const rows = t.ctx.storage.sql.exec<{ accountId: string; role: TeamRole; joinedAt: number; name: string | null;
    email: string | null; invitedEmail: string | null; login: string | null; provider: "google" | "github" | "password" | null }>(`
    SELECT m.account_id AS accountId, m.role, m.joined_at AS joinedAt, a.name, a.email, a.login, m.invited_email AS invitedEmail,
      CASE WHEN a.password_hash IS NOT NULL THEN 'password' ELSE
        (SELECT substr(identity_key,1,instr(identity_key,':')-1) FROM console_identities WHERE account_id=a.id
          AND (identity_key LIKE 'google:%' OR identity_key LIKE 'github:%') ORDER BY created_at, identity_key LIMIT 1) END AS provider
    FROM team_members m JOIN console_accounts a ON a.id=m.account_id
    WHERE m.tenant_id=? AND m.role<>'removed' ${target ? "AND m.account_id=?" : ""}
    ORDER BY m.joined_at, m.account_id`, tenantId, ...(target ? [target] : [])).toArray();
  return rows.map(({ invitedEmail, ...row }) => ({ ...row, joinedAt: new Date(row.joinedAt).toISOString(), you: row.accountId === viewer,
    ...(invitedEmail && invitedEmail.trim().toLowerCase() !== row.email?.trim().toLowerCase() && { invitedEmail }) }));
}

export async function teamRoster(t: Tenant, tenantId: string, viewer: string | null, canWrite: boolean) {
  const members = memberViews(t, tenantId, viewer);
  const person = members.find(m => m.you);
  if (viewer && !person) throw apiError("unauthorized", "Team membership is no longer active");
  expireInvites(t, Date.now(), tenantId);
  const rows = t.ctx.storage.sql.exec<InviteRow>(`${inviteSelect}
    WHERE i.tenant_id=? AND i.status IN ('pending','expired') ORDER BY i.created_at,i.id`, tenantId).toArray();
  return { members, you: person ? { accountId: person.accountId, role: person.role } : null,
    invites: await Promise.all(rows.map(row => inviteView(t, row, person?.role === "admin" && canWrite))) };
}

function sendBudget(t: Tenant, tenantId: string, now: number) {
  const sql = t.ctx.storage.sql;
  sql.exec("DELETE FROM team_email_sends WHERE at<=?", now - DAY);
  const times = sql.exec<{ at: number }>("SELECT at FROM team_email_sends WHERE tenant_id=? ORDER BY at", tenantId).toArray();
  const hour = times.filter(row => row.at > now - HOUR);
  const remaining = Math.min(DAILY_SENDS - times.length, HOURLY_SENDS - hour.length);
  const retryAt = Math.max((times[times.length - DAILY_SENDS]?.at ?? -DAY) + DAY,
    (hour[hour.length - HOURLY_SENDS]?.at ?? -HOUR) + HOUR);
  return { remaining, retryAt };
}

/** Reserve a send in the same transaction as the invite. sendBudget already pruned the rolling day. */
function queueInviteEmail(t: Tenant, tenantId: string, inviteId: string, now: number) {
  if (!emailConfigured(t.env)) return { status: "not_configured", error: null, next: null };
  const sql = t.ctx.storage.sql;
  if (sql.exec<{ n: number }>("SELECT COUNT(*) AS n FROM team_email_sends WHERE at>?", now - DAY).one().n >= GLOBAL_DAILY_SENDS) {
    logEvent("team_invite_email_global_cap", { tenantId, inviteId });
    return { status: "failed", error: "global_cap", next: null };
  }
  sql.exec("INSERT INTO team_email_sends(tenant_id,at) VALUES(?,?)", tenantId, now);
  return { status: "sending", error: null, next: now };
}

function inviteCapacity(t: Tenant, tenantId: string) {
  const sql = t.ctx.storage.sql;
  const pending = sql.exec<{ n: number }>("SELECT COUNT(*) AS n FROM team_invites WHERE tenant_id=? AND status='pending'", tenantId).one().n;
  const members = sql.exec<{ n: number }>("SELECT COUNT(*) AS n FROM team_members WHERE tenant_id=? AND role<>'removed'", tenantId).one().n;
  return Math.min(TEAM_LIMITS.maxPendingInvites - pending, TEAM_LIMITS.maxMembers - members - pending);
}

export async function createTeamInvites(t: Tenant, tenantId: string, actorId: string, emails: string[], role: TeamRole, opts?: { trustedAdmin?: boolean }) {
  if (!Array.isArray(emails) || emails.length > 50 || !emails.every(email => typeof email === "string")) {
    throw apiError("invalid_request", "Supply a list of up to 50 email addresses");
  }
  const host = primaryHostname(t.env);
  if (!host) throw apiError("invite_unavailable", "The deployment needs a primary public hostname");
  assertAdmin(t, tenantId, actorId, opts?.trustedAdmin);
  const unique = new Map<string, string>();
  for (const value of emails) {
    const email = value.trim();
    if (!unique.has(email.toLowerCase())) unique.set(email.toLowerCase(), email);
  }
  const candidates = await Promise.all([...unique.values()].map(async email => {
    const norm = normalizeConsoleEmail(email);
    return { email, norm, token: norm ? await newToken(t, randomId("tinv", 8)) : null };
  }));
  const validNorms = [...new Set(candidates.flatMap((c) => (c.norm ? [c.norm] : [])))];
  const origin = `https://${host}`;
  const sql = t.ctx.storage.sql;
  const { created, skipped } = t.ctx.storage.transactionSync(() => {
    assertAdmin(t, tenantId, actorId, opts?.trustedAdmin);
    const now = Date.now();
    expireInvites(t, now, tenantId);
    let slots = inviteCapacity(t, tenantId);
    let sends = sendBudget(t, tenantId, now).remaining;
    const validNormsJson = validNorms.length ? JSON.stringify(validNorms) : null;
    const memberEmails = new Set(
      validNormsJson
        ? sql.exec<{ email: string }>(
            `SELECT lower(trim(a.email)) AS email FROM team_members m
             JOIN console_accounts a ON a.id = m.account_id
             WHERE m.tenant_id = ?1 AND m.role <> 'removed'
               AND lower(trim(a.email)) IN (SELECT value FROM json_each(?2))`,
            tenantId, validNormsJson,
          ).toArray().map((r) => r.email)
        : [],
    );
    const pendingEmails = new Set(
      validNormsJson
        ? sql.exec<{ email: string }>(
            `SELECT email_norm AS email FROM team_invites
             WHERE tenant_id = ?1 AND status = 'pending'
               AND email_norm IN (SELECT value FROM json_each(?2))`,
            tenantId, validNormsJson,
          ).toArray().map((r) => r.email)
        : [],
    );
    const configured = emailConfigured(t.env);
    let globalRemaining = configured
      ? Math.max(0, GLOBAL_DAILY_SENDS - sql.exec<{ n: number }>("SELECT COUNT(*) AS n FROM team_email_sends WHERE at>?", now - DAY).one().n)
      : 0;
    const inviterName = candidates.some((c) => c.norm && c.token)
      ? sql.exec<{ name: string | null }>("SELECT name FROM console_accounts WHERE id = ?1", actorId).toArray()[0]?.name ?? null
      : null;
    const created: Array<{ row: InviteRow; token: string }> = [];
    const skipped: { email: string; reason: string }[] = [];
    for (const { email, norm, token } of candidates) {
      let reason: string | undefined;
      if (!norm || !token) reason = "invalid_email";
      else if (memberEmails.has(norm)) reason = "already_member";
      else if (pendingEmails.has(norm)) reason = "already_invited";
      else if (slots <= 0 || sends <= 0) reason = "limit";
      if (reason || !norm || !token) {
        skipped.push({ email, reason: reason ?? "invalid_email" });
        continue;
      }
      let delivery: { status: InviteRow["email_status"]; error: string | null; next: number | null };
      if (!configured) {
        delivery = { status: "not_configured", error: null, next: null };
      } else if (globalRemaining <= 0) {
        logEvent("team_invite_email_global_cap", { tenantId, inviteId: token.id });
        delivery = { status: "failed", error: "global_cap", next: null };
      } else {
        sql.exec("INSERT INTO team_email_sends(tenant_id,at) VALUES(?,?)", tenantId, now);
        globalRemaining--;
        delivery = { status: "sending", error: null, next: now };
      }
      const expiresAt = now + INVITE_TTL;
      sql.exec(`INSERT INTO team_invites(id,tenant_id,email,email_norm,role,invited_by,token_hash,token_sealed,origin,
        status,created_at,expires_at,updated_at,email_status,email_error,email_next_at,last_send_at)
        VALUES(?,?,?,?,?,?,?,?,?,'pending',?,?,?,?,?,?,?)`, token.id, tenantId, email, norm, role, actorId, token.hash, token.sealed,
        origin, now, expiresAt, now, delivery.status, delivery.error, delivery.next, now);
      pendingEmails.add(norm);
      if (delivery.status === "sending") sends--;
      created.push({
        token: token.token,
        row: {
          id: token.id,
          tenant_id: tenantId,
          email,
          email_norm: norm,
          role,
          invited_by: actorId,
          inviter_name: inviterName,
          created_at: now,
          expires_at: expiresAt,
          origin,
          token_hash: token.hash,
          token_sealed: token.sealed,
          accepted_by: null,
          status: "pending",
          email_status: delivery.status,
          email_attempts: 0,
          last_send_at: now,
        },
      });
      slots--;
    }
    if (created.length) scheduleInviteJob(t);
    return { created, skipped };
  });
  await t.alarmJobs.rearm();
  for (const { row } of created) recordCamelRunAnalytics(t.env, { event: "team_invite_created", tenantId, agentId: actorId, runId: row.id });
  return { invites: await Promise.all(created.map(({ row, token }) => inviteView(t, row, true, token))), skipped };
}

function assertUnused(status: InviteRow["status"]) {
  if (status === "accepted") throw apiError("team_invite_used", "Invite already accepted");
  if (status === "revoked") throw apiError("team_invite_revoked", "Invite has been revoked");
}

export async function resendTeamInvite(t: Tenant, tenantId: string, actorId: string, id: string, opts?: { trustedAdmin?: boolean }) {
  const token = await newToken(t, id);
  const result = t.ctx.storage.transactionSync(() => {
    assertAdmin(t, tenantId, actorId, opts?.trustedAdmin);
    const now = Date.now();
    expireInvites(t, now, tenantId);
    const row = fetchInvite(t, tenantId, id);
    assertUnused(row.status);
    const budget = sendBudget(t, tenantId, now);
    const retryAt = Math.max(row.last_send_at + 60_000, budget.retryAt);
    if (retryAt > now) return { retryAfter: Math.ceil((retryAt - now) / 1000) };
    const sql = t.ctx.storage.sql;
    if (row.status === "expired") {
      if (inviteCapacity(t, tenantId) <= 0) throw apiError("team_full", "Team invite limit reached");
      if (sql.exec("SELECT 1 FROM team_invites WHERE tenant_id=? AND status='pending' AND email_norm=? LIMIT 1", tenantId, row.email_norm).toArray().length) {
        throw apiError("conflict", "A pending invite already exists for this address");
      }
    }
    const delivery = queueInviteEmail(t, tenantId, id, now);
    sql.exec("INSERT INTO team_invite_old_tokens(token_hash,invite_id,replaced_at) VALUES(?,?,?)", row.token_hash, id, now);
    sql.exec(`UPDATE team_invites SET status='pending', token_hash=?,token_sealed=?,expires_at=?,updated_at=?,last_send_at=?,
      email_status=?,email_attempts=0,email_next_at=?,email_error=? WHERE id=?`, token.hash, token.sealed, now + INVITE_TTL, now, now,
      delivery.status, delivery.next, delivery.error, id);
    scheduleInviteJob(t);
    return { row: fetchInvite(t, tenantId, id) };
  });
  if (result.retryAfter !== undefined) return { retryAfter: result.retryAfter };
  await t.alarmJobs.rearm();
  return { invite: await inviteView(t, result.row, true, token.token) };
}

const stopSending = "email_next_at=NULL, email_status=CASE WHEN email_status='sending' THEN 'failed' ELSE email_status END";

export async function revokeTeamInvite(t: Tenant, tenantId: string, actorId: string, id: string, opts?: { trustedAdmin?: boolean }) {
  t.ctx.storage.transactionSync(() => {
    assertAdmin(t, tenantId, actorId, opts?.trustedAdmin);
    const row = fetchInvite(t, tenantId, id);
    if (row.status === "revoked") return;
    assertUnused(row.status);
    const now = Date.now();
    t.ctx.storage.sql.exec(`UPDATE team_invites SET status='revoked', revoked_by=?, revoked_at=?, updated_at=?, ${stopSending} WHERE id=?`, actorId, now, now, id);
    scheduleInviteJob(t);
  });
  await t.alarmJobs.rearm();
}

function byHash(t: Tenant, hash: string) {
  const sql = t.ctx.storage.sql;
  const current = sql.exec<InviteRow>(`${inviteSelect} WHERE i.token_hash=?`, hash).toArray()[0];
  if (current) {
    if (current.status === "pending" && current.expires_at <= Date.now()) current.status = "expired";
    return current;
  }
  const old = sql.exec<InviteRow>(`${inviteSelect} JOIN team_invite_old_tokens o ON o.invite_id=i.id WHERE o.token_hash=?`, hash).toArray()[0];
  return old ? { ...old, status: "revoked" as const } : null;
}

function inviteOwnership(t: Tenant, accountId: string, emailNorm: string) {
  const account = accountEmailProofs(t, accountId);
  if (!account) return null;
  const verified = account.verified.has(emailNorm);
  return { name: account.name, email: account.email, verified, matches: verified || (account.password && account.emailNorm === emailNorm) };
}

export async function lookupInvite(t: Tenant, token: string, accountId?: string) {
  ensureConsoleAccountTables(t);
  const row = byHash(t, await sha256Hex(token));
  if (!row) return { status: "not_found" as const };
  const inviter = { name: row.inviter_name };
  if (row.status !== "pending") return { status: row.status, inviter };
  return { status: "valid" as const, tenantId: row.tenant_id, inviter, email: row.email, role: row.role,
    signedIn: accountId ? inviteOwnership(t, accountId, row.email_norm) : null,
    expiresAt: new Date(row.expires_at).toISOString() };
}

function requirePending(row: InviteRow | null): asserts row is InviteRow {
  if (!row) throw apiError("team_invite_not_found", "Invite not found");
  assertUnused(row.status);
  if (row.status === "expired" || row.expires_at <= Date.now()) throw apiError("team_invite_expired", "Invite has expired");
}

function acceptInviteSync(t: Tenant, row: InviteRow | null, accountId: string) {
  if (!row) throw apiError("team_invite_not_found", "Invite not found");
  const tenantId = row.tenant_id;
  const previous = getMembership(t, tenantId, accountId);
  if (row.status === "accepted" && row.accepted_by === accountId && previous && previous.role !== "removed") {
    return { ...previous, joined: false, consumed: false };
  }
  requirePending(row);
  const ownership = inviteOwnership(t, accountId, row.email_norm);
  if (!ownership?.matches) throw apiError("team_invite_wrong_account", "The invite belongs to a different email address");
  if (!ownership.verified) throw apiError("team_invite_email_unverified", "Verify the invited email address to join");
  const joined = !previous || previous.role === "removed";
  if (joined) {
    const members = t.ctx.storage.sql.exec<{ n: number }>("SELECT COUNT(*) AS n FROM team_members WHERE tenant_id=? AND role<>'removed'", tenantId).one().n;
    if (members >= TEAM_LIMITS.maxMembers) throw apiError("team_full", "Team member limit reached");
    if (listMemberships(t, accountId).length >= 50) throw apiError("team_membership_limit", "Account belongs to 50 teams");
  }
  const membership = changeMembershipSync(t, { tenantId, accountId, action: "add", role: row.role, invitedBy: row.invited_by, inviteId: row.id, invitedEmail: row.email });
  const now = Date.now();
  t.ctx.storage.sql.exec(`UPDATE team_invites SET status='accepted', accepted_by=?, accepted_at=?, updated_at=?, ${stopSending} WHERE id=?`,
    accountId, now, now, row.id);
  t.ctx.storage.sql.exec("UPDATE console_accounts SET pending_invite_id=NULL WHERE id=? AND pending_invite_id=?", accountId, row.id);
  scheduleInviteJob(t);
  return { ...membership, joined, consumed: true };
}

export async function acceptVerifiedInvite(t: Tenant, token: string, accountId: string) {
  ensureConsoleAccountTables(t);
  const hash = await sha256Hex(token);
  const membership = t.ctx.storage.transactionSync(() => acceptInviteSync(t, byHash(t, hash), accountId));
  await t.alarmJobs.rearm();
  return membership;
}

export async function createAccountFromEmailInvite(t: Tenant, token: string, input: ConsoleAccountInput) {
  const hash = await sha256Hex(token);
  ensureConsoleAccountTables(t);
  const result = t.ctx.storage.transactionSync(() => {
    const row = byHash(t, hash);
    requirePending(row);
    const account = saveConsoleAccountSync(t, { ...input, tenantId: "", requireNewEmail: true });
    if (input.passwordHash) {
      if (normalizeConsoleEmail(input.email) !== row.email_norm) {
        throw apiError("team_invite_wrong_account", "Sign up with the invited email address");
      }
      t.ctx.storage.sql.exec("UPDATE console_accounts SET pending_invite_id=? WHERE id=?", row.id, account.id);
      return { account, membership: null };
    }
    const membership = acceptInviteSync(t, row, account.id);
    return { account, membership };
  });
  await t.alarmJobs.rearm();
  return result;
}

// Resolve the current invite by ID so a resend keeps the pending signup attached to the new link.
export function pendingInvite(t: Tenant, accountId: string, clearEnded = false) {
  const sql = t.ctx.storage.sql;
  const id = sql.exec<{ id: string | null }>("SELECT pending_invite_id AS id FROM console_accounts WHERE id=?", accountId).toArray()[0]?.id;
  if (!id) return { status: "none" as const };
  const row = sql.exec<InviteRow>(`${inviteSelect} WHERE i.id=?`, id).toArray()[0];
  if (row?.status === "pending" && row.expires_at > Date.now()) return { status: "pending", row } as const;
  if (clearEnded) sql.exec("UPDATE console_accounts SET pending_invite_id=NULL WHERE id=?", accountId);
  return { status: row?.status === "pending" ? "expired" : row?.status ?? "not_found" } as const;
}

export function pendingAccountEmailInvite(t: Tenant, accountId: string) {
  ensureConsoleAccountTables(t);
  const invite = pendingInvite(t, accountId);
  return invite.status === "pending" ? { tenantId: invite.row.tenant_id, inviterName: invite.row.inviter_name } : null;
}

export async function pendingPasswordInviteToken(t: Tenant, accountId: string) {
  ensureConsoleAccountTables(t);
  const pending = pendingInvite(t, accountId, true);
  if (pending.status !== "pending" || listMemberships(t, accountId).length) return null;
  return openSecretBound(pending.row.token_sealed, vaultKeys(t.env), pending.row.id);
}

export async function acceptPendingInviteOnVerified(t: Tenant, accountId: string) {
  ensureConsoleAccountTables(t);
  const result = t.ctx.storage.transactionSync(() => {
    const pending = pendingInvite(t, accountId, true);
    if (pending.status !== "pending") return { status: pending.status };
    if (!inviteOwnership(t, accountId, pending.row.email_norm)?.verified) return { status: "unverified" as const };
    const { tenantId, role, rev } = acceptInviteSync(t, pending.row, accountId);
    return { status: "joined", tenantId, role: role as TeamRole, rev } as const;
  });
  if (result.status === "joined") {
    recordTeamMemberJoined(t.env, { tenantId: result.tenantId, accountId, newAccount: true, method: "password" });
    await t.alarmJobs.rearm();
  }
  return result;
}
