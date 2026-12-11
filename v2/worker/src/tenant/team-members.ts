import { recordCamelRunAnalytics } from "../analytics.ts";
import { apiError } from "../lib/error-codes.ts";
import { logEvent } from "../lib/reliable.ts";
import { applyTeamRevision, formatTeamAuditActor, type MembershipChange, type TeamRevision } from "../teams.ts";
import { getMemberMirror } from "./keys.ts";
import { recordOpsAuditSync } from "./ops.ts";
import { requireProfile, ensureConsoleAccountTables } from "./accounts.ts";
import type { Tenant } from "./context.ts";

export const TEAM_SYNC_JOB = "directory:team-sync";
type Membership = TeamRevision & { joinedAt: number; invitedBy: string | null; inviteId: string | null };
const columns = `tenant_id AS tenantId, account_id AS accountId, role, rev, joined_at AS joinedAt, invited_by AS invitedBy,
  invite_id AS inviteId, revoke_keys_rev AS revokeKeysRev, removed_grant_cutoff AS removedGrantCutoff, legacy_grant_cutoff AS legacyGrantCutoff`;

export function backfill(t: Tenant, by: "tenant" | "account", id: string) {
  ensureConsoleAccountTables(t);
  t.ctx.storage.sql.exec(`INSERT OR IGNORE INTO team_members (tenant_id, account_id, role, rev, joined_at)
    SELECT tenant_id, id, 'admin', 1, created_at FROM console_accounts
    WHERE tenant_id <> '' AND ${by === "tenant" ? "tenant_id" : "id"} = ?`, id);
}

export function listMemberships(t: Tenant, accountId: string) {
  backfill(t, "account", accountId);
  return t.ctx.storage.sql.exec<Membership>(`SELECT ${columns} FROM team_members
    WHERE account_id = ? AND role <> 'removed' ORDER BY joined_at, tenant_id`, accountId).toArray();
}

export function listTeamMembers(t: Tenant, tenantId: string) {
  backfill(t, "tenant", tenantId);
  return t.ctx.storage.sql.exec<Membership>(`SELECT ${columns} FROM team_members
    WHERE tenant_id = ? AND role <> 'removed' ORDER BY joined_at, account_id`, tenantId).toArray();
}

function membership(t: Tenant, tenantId: string, accountId: string) {
  return t.ctx.storage.sql.exec<Membership>(`SELECT ${columns} FROM team_members
    WHERE tenant_id = ? AND account_id = ?`, tenantId, accountId).toArray()[0] ?? null;
}

export function getMembership(t: Tenant, tenantId: string, accountId: string) {
  backfill(t, "tenant", tenantId);
  return membership(t, tenantId, accountId);
}

export function renameTeam(t: Tenant, actorId: string, name: string, opts?: { trustedAdmin?: boolean; auditActor?: string }) {
  const profile = requireProfile(t);
  if (!opts?.trustedAdmin && getMemberMirror(t, actorId)?.role !== "admin") throw apiError("forbidden", "Only a team admin can rename the team");
  if (!name || [...name].length > 60 || /:\/\/|[<>]/.test(name)) throw apiError("team_name_invalid", "Invalid team name");
  t.ctx.storage.transactionSync(() => {
    t.ctx.storage.sql.exec("UPDATE tenant_profile SET name=? WHERE id=1", name);
    recordOpsAuditSync(t, [{ action: "team_renamed", field: "name", oldValue: profile.name, newValue: name }], formatTeamAuditActor(opts?.auditActor ?? actorId), null);
  });
  return { id: profile.id, name, createdAt: new Date(profile.createdAt).toISOString() };
}

export function getAccountNames(t: Tenant, ids: string[]) {
  ensureConsoleAccountTables(t);
  return t.ctx.storage.sql.exec<{ accountId: string; name: string | null }>(
    "SELECT id AS accountId, name FROM console_accounts WHERE id IN (SELECT value FROM json_each(?))",
    JSON.stringify(ids)).toArray();
}

function queueRevision(t: Tenant, row: TeamRevision, now: number): TeamRevision {
  const { tenantId, accountId, rev } = row;
  t.ctx.storage.sql.exec(`INSERT INTO team_sync (tenant_id, account_id, rev, next_at) VALUES (?, ?, ?, ?)
    ON CONFLICT(tenant_id, account_id) DO UPDATE SET rev=excluded.rev, attempts=0, next_at=excluded.next_at
    WHERE team_sync.rev < excluded.rev`,
    tenantId, accountId, rev, now);
  // Persist the job with its work; rearm immediately after the transaction commits.
  t.alarmJobs.pushSync({ id: TEAM_SYNC_JOB, fn: TEAM_SYNC_JOB, time: now, retry: "retry" });
  return row;
}

/** Called inside the directory transaction, including the transaction that consumes an invite. */
function changeMembershipCoreSync(t: Tenant, change: MembershipChange): { revision: TeamRevision; removed: boolean } {
  const { tenantId, accountId } = change;
  const sql = t.ctx.storage.sql;
  backfill(t, "tenant", tenantId);
  const previous = membership(t, tenantId, accountId);
  const now = Date.now();
  const rev = (previous?.rev ?? 0) + 1;
  const purge = change.action === "remove" && change.revokeKeys === true;
  const revokeKeysRev = purge ? rev : previous?.revokeKeysRev;
  const role = change.action === "remove" ? "removed" : change.role;
  const removed = change.action === "remove" && previous?.role !== "removed";
  let legacyGrantCutoff = previous?.legacyGrantCutoff ?? null;
  let removedGrantCutoff = previous?.removedGrantCutoff ?? null;
  if (change.action === "add") {
    if (previous && previous.role !== "removed") return { revision: queueRevision(t, previous, now), removed: false };
    if (!sql.exec("SELECT 1 FROM console_accounts WHERE id = ?", accountId).toArray().length) {
      throw apiError("account_not_found", "Console account not found");
    }
    sql.exec(`INSERT INTO team_members (tenant_id, account_id, role, rev, joined_at, invited_by, invite_id, invited_email)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?) ON CONFLICT(tenant_id, account_id) DO UPDATE SET
      role=excluded.role, rev=excluded.rev, joined_at=excluded.joined_at, invited_by=excluded.invited_by,
      invite_id=excluded.invite_id, invited_email=excluded.invited_email, removed_at=NULL, removed_by=NULL`,
      tenantId, accountId, role, rev, now, change.invitedBy, change.inviteId, change.invitedEmail ?? null);
  } else {
    const leave = change.action === "remove" && change.selfLeave !== false && !change.trustedAdmin && change.actorId === accountId;
    if (!change.trustedAdmin && !leave && membership(t, tenantId, change.actorId)?.role !== "admin") {
      throw apiError("forbidden", "Only a team admin can change another membership");
    }
    if (!previous || (previous.role === "removed" && change.action !== "remove")) {
      throw apiError("team_member_not_found", "Team member not found");
    }
    if (previous.role === role && (!purge || previous.revokeKeysRev === previous.rev)) return { revision: queueRevision(t, previous, now), removed: false };
    if (previous.role === "admin" && !sql.exec(
      "SELECT 1 FROM team_members WHERE tenant_id = ? AND role = 'admin' AND account_id <> ? LIMIT 1",
      tenantId, accountId).toArray().length) {
      throw apiError("team_last_admin", "The team must keep at least one admin");
    }
    if (previous.role !== role && role !== "admin") {
      if (role === "removed") removedGrantCutoff = now;
      const founder = previous.invitedBy === null || sql.exec("SELECT 1 FROM console_accounts WHERE id=? AND tenant_id=?",
        accountId, tenantId).toArray().length > 0;
      if (founder) legacyGrantCutoff = now;
    }
    sql.exec(`UPDATE team_members SET removed_grant_cutoff=?, legacy_grant_cutoff=?, role=?, rev=?, revoke_keys_rev=?,
      removed_at=?, removed_by=? WHERE tenant_id=? AND account_id=?`, removedGrantCutoff, legacyGrantCutoff,
      role, rev, revokeKeysRev ?? null, role === "removed" ? now : null, role === "removed" ? change.actorId : null, tenantId, accountId);
    if (role === "removed") {
      sql.exec(`UPDATE console_accounts SET first_tenant_id=COALESCE(first_tenant_id, tenant_id), tenant_id=''
        WHERE id=? AND tenant_id=?`, accountId, tenantId);
      sql.exec("UPDATE console_accounts SET last_team_id=NULL WHERE id=? AND last_team_id=?", accountId, tenantId);
    }
  }
  return {
    revision: queueRevision(t, { tenantId, accountId, role, rev, revokeKeysRev, removedGrantCutoff, legacyGrantCutoff }, now),
    removed,
  };
}

/** Called inside the directory transaction, including the transaction that consumes an invite. */
export function changeMembershipSync(t: Tenant, change: MembershipChange): TeamRevision {
  return changeMembershipCoreSync(t, change).revision;
}

export async function changeMembership(t: Tenant, input: MembershipChange) {
  ensureConsoleAccountTables(t);
  const { revision, removed } = t.ctx.storage.transactionSync(() => changeMembershipCoreSync(t, input));
  if (removed) recordCamelRunAnalytics(t.env, { event: "team_member_removed", tenantId: input.tenantId, agentId: input.accountId });
  await t.alarmJobs.rearm();
  return revision;
}

export function ackTeamSync(t: Tenant, tenantId: string, accountId: string, rev: number) {
  ensureConsoleAccountTables(t);
  t.ctx.storage.sql.exec("DELETE FROM team_sync WHERE tenant_id=? AND account_id=? AND rev=?", tenantId, accountId, rev);
}

export async function replayTeamSync(t: Tenant): Promise<number | null> {
  // Already-committed changes must finish even if the Worker flag is subsequently switched off.
  ensureConsoleAccountTables(t);
  const sql = t.ctx.storage.sql;
  // A row whose rev no longer matches its membership can never be replayed; left alone it would keep the alarm due.
  const orphans = sql.exec(`DELETE FROM team_sync WHERE NOT EXISTS (SELECT 1 FROM team_members m
    WHERE m.tenant_id = team_sync.tenant_id AND m.account_id = team_sync.account_id AND m.rev = team_sync.rev)`).rowsWritten;
  if (orphans) logEvent("team_sync_orphan_dropped", { count: orphans });
  const due = sql.exec<TeamRevision>(`SELECT s.tenant_id AS tenantId, s.account_id AS accountId, m.role, s.rev, m.revoke_keys_rev AS revokeKeysRev,
    m.removed_grant_cutoff AS removedGrantCutoff, m.legacy_grant_cutoff AS legacyGrantCutoff
    FROM team_sync s JOIN team_members m USING (tenant_id, account_id, rev)
    WHERE s.next_at <= ? ORDER BY s.next_at LIMIT 20`, Date.now()).toArray();
  for (const row of due) {
    try {
      await applyTeamRevision(t.env, row);
      ackTeamSync(t, row.tenantId, row.accountId, row.rev);
    } catch {
      sql.exec(`UPDATE team_sync SET attempts=attempts+1, next_at=? WHERE tenant_id=? AND account_id=? AND rev=?`,
        Date.now() + 60_000, row.tenantId, row.accountId, row.rev);
      logEvent("team_sync_retry", { tenantId: row.tenantId, accountId: row.accountId, rev: row.rev });
    }
  }
  return sql.exec<{ at: number | null }>("SELECT MIN(next_at) AS at FROM team_sync").one().at;
}

/** Select the landing membership and its revision in one directory read. */
export function landingMembership(t: Tenant, accountId: string) {
  const members = listMemberships(t, accountId);
  const account = t.ctx.storage.sql.exec<{ home: string; last: string | null }>(
    "SELECT tenant_id AS home, last_team_id AS last FROM console_accounts WHERE id=?", accountId).toArray()[0];
  return members.find(row => row.tenantId === account?.last) ?? members.find(row => row.tenantId === account?.home) ?? members[0] ?? null;
}

export function rememberTeam(t: Tenant, tenantId: string, accountId: string, rev: number) {
  const member = getMembership(t, tenantId, accountId);
  if (!member || member.role === "removed" || member.rev !== rev) return false;
  t.ctx.storage.sql.exec("UPDATE console_accounts SET last_team_id=? WHERE id=?", tenantId, accountId);
  return true;
}

export function reservePersonalTeam(t: Tenant, accountId: string, proposed: string, email: string) {
  if (landingMembership(t, accountId)) return null;
  const sql = t.ctx.storage.sql;
  const row = sql.exec<{ id: string; first: string | null }>(`UPDATE console_accounts
    SET pending_tenant_id=COALESCE(pending_tenant_id, ?) WHERE id=? AND tenant_id=''
    RETURNING pending_tenant_id AS id, first_tenant_id AS first`, proposed, accountId).toArray()[0];
  if (!row) throw apiError("account_changed", "Account changed during sign-in");
  const otherEmail = sql.exec(`SELECT 1 FROM console_accounts WHERE id<>? AND lower(trim(email))=?
    UNION ALL SELECT 1 FROM console_identities WHERE account_id<>? AND identity_key IN (?,?) LIMIT 1`,
    accountId, email, accountId, `email:${email}`, `oauth_email:${email}`).toArray().length > 0;
  return { ...row, otherEmail };
}

export function commitPersonalTeam(t: Tenant, accountId: string, tenantId: string) {
  ensureConsoleAccountTables(t);
  const sql = t.ctx.storage.sql;
  return t.ctx.storage.transactionSync(() => {
    const changed = sql.exec(`UPDATE console_accounts SET tenant_id=?, first_tenant_id=COALESCE(first_tenant_id, ?),
      pending_tenant_id=NULL WHERE id=? AND tenant_id='' AND pending_tenant_id=?`, tenantId, tenantId, accountId, tenantId).rowsWritten;
    if (!changed && !sql.exec("SELECT 1 FROM console_accounts WHERE id=? AND tenant_id=?", accountId, tenantId).toArray().length) {
      throw apiError("account_changed", "Personal team changed during sign-in");
    }
    backfill(t, "account", accountId);
    return changed > 0;
  });
}

export function listAccountTeams(t: Tenant, accountId: string) {
  const memberships = listMemberships(t, accountId);
  if (memberships.length === 0) return [];
  const tenantIdsJson = JSON.stringify(memberships.map((m) => m.tenantId));
  const sql = t.ctx.storage.sql;
  sql.exec(
    `INSERT OR IGNORE INTO team_members (tenant_id, account_id, role, rev, joined_at)
       SELECT tenant_id, id, 'admin', 1, created_at FROM console_accounts
       WHERE tenant_id <> '' AND tenant_id IN (SELECT value FROM json_each(?1))`,
    tenantIdsJson,
  );
  const counts = new Map(
    sql.exec<{ tenantId: string; memberCount: number }>(
      `SELECT tenant_id AS tenantId, COUNT(*) AS memberCount
         FROM team_members
         WHERE tenant_id IN (SELECT value FROM json_each(?1)) AND role <> 'removed'
         GROUP BY tenant_id`,
      tenantIdsJson,
    ).toArray().map((r) => [r.tenantId, r.memberCount]),
  );
  return memberships.map(({ tenantId: id, role }) => ({
    id,
    role,
    memberCount: counts.get(id) ?? 0,
  }));
}
