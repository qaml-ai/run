import { emailConfigured, sendEmail, type SendResult } from "../email/index.ts";
import { renderTeamInviteEmail } from "../email/templates/team-invite.ts";
import { logEvent, withTimeout } from "../lib/reliable.ts";
import { getTenantStub } from "../tenant-rpc.ts";
import { ensureConsoleAccountTables } from "./accounts.ts";
import type { Tenant } from "./context.ts";
import { expireInvites, inviteSelect, inviteUrl, nextInviteJob, pruneEndedInvites, type InviteRow } from "./team-invites.ts";

const retryMinutes = [1, 5, 30, 120];

async function deliver(t: Tenant, row: InviteRow, signal: AbortSignal): Promise<SendResult | null> {
  if (!emailConfigured(t.env)) return { status: "not_configured" };
  const [profile, url] = await Promise.all([getTenantStub(t.env, row.tenant_id).getProfile(), inviteUrl(t, row)]);
  if (!profile) return { status: "failed", error: "tenant_not_found", retryable: false };
  const sql = t.ctx.storage.sql;
  // A linked provider ID alone does not prove this particular address.
  const proof = sql.exec<{ email: string }>(`SELECT a.email FROM console_accounts a JOIN console_identity_proofs p ON p.account_id=a.id
    JOIN json_each(p.verified_emails) e WHERE a.id=? AND a.password_hash IS NULL
    AND (p.identity_key LIKE 'google:%' OR p.identity_key LIKE 'github:%') AND lower(trim(a.email))=lower(trim(e.value)) LIMIT 1`,
    row.invited_by).toArray()[0];
  const message = renderTeamInviteEmail({ inviterName: row.inviter_name ?? "", inviterEmail: proof?.email,
    teamName: profile.name, role: row.role, url, expiresAt: new Date(row.expires_at).toISOString() });
  // Revoke, accept or resend may have run while reading the profile or opening the token.
  if (!sql.exec("SELECT 1 FROM team_invites WHERE id=? AND token_hash=? AND status='pending' AND expires_at>?",
    row.id, row.token_hash, Date.now()).toArray().length) return null;
  signal.throwIfAborted();
  return sendEmail(t.env, { ...message, to: row.email, tag: "team_invite", ...(proof && { replyTo: proof.email }) }, { signal });
}

async function sendOne(t: Tenant, row: InviteRow) {
  const start = Date.now();
  const attempt = row.email_attempts + 1;
  let result;
  try {
    result = await withTimeout(signal => deliver(t, row, signal), 15_000, "team invite delivery");
  } catch {
    result = { status: "failed", error: "delivery_unavailable", retryable: true } as const;
  }
  const delay = result?.status === "failed" && result.retryable ? retryMinutes[attempt - 1] : undefined;
  const status = delay ? "sending" : result?.status;
  const updated = result && t.ctx.storage.sql.exec(`UPDATE team_invites SET email_status=?, email_error=?, email_attempts=?,
    email_next_at=? WHERE id=? AND token_hash=? AND status='pending' AND email_status='sending' AND email_attempts=? AND expires_at>?`,
    status, result.status === "failed" ? result.error : null, attempt, delay ? Date.now() + delay * 60_000 : null,
    row.id, row.token_hash, row.email_attempts, Date.now()).rowsWritten;
  logEvent("team_invite_email", { inviteId: row.id, tenantId: row.tenant_id, attempt,
    status: updated ? status : "superseded", latencyMs: Date.now() - start });
}

export async function runInviteEmailJob(t: Tenant) {
  ensureConsoleAccountTables(t);
  const now = Date.now();
  t.ctx.storage.transactionSync(() => {
    expireInvites(t, now);
    t.ctx.storage.sql.exec(`UPDATE team_invites SET email_status='failed', email_next_at=NULL
      WHERE email_status='sending' AND status<>'pending'`);
    pruneEndedInvites(t, now);
  });
  const rows = t.ctx.storage.sql.exec<InviteRow>(`${inviteSelect}
    WHERE i.email_status='sending' AND i.status='pending' AND i.email_next_at<=? ORDER BY i.email_next_at,i.id LIMIT 25`, now).toArray();
  for (let i = 0; i < rows.length; i += 4) await Promise.all(rows.slice(i, i + 4).map(row => sendOne(t, row)));
  return nextInviteJob(t);
}
